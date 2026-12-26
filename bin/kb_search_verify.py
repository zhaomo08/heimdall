#!/usr/bin/env python3
"""kb_search_verify.py — verify + enrich graft retrieve results so agents can trust them.
Input: argv[1]=retrieve JSON  [2]=label  [3]=scope  [4]=N  [5]=query
Per candidate: fetch full node (body), lexical coverage vs query tokens, path existence.
Output: ranked lines — verdict (STRONG/WEAK/STALE/NOPATH), coverage %, path, title, score.
"""
import hashlib
import json, os, re, subprocess, sys, tempfile, time

STOP = {
    "the", "and", "for", "with", "from", "that", "this", "have", "are", "was",
    "you", "your", "not", "but", "its", "all", "can", "has", "had", "she",
    "her", "him", "his", "our", "their", "them", "who", "whom", "which",
    "what", "when", "where", "why", "how", "into", "than", "then", "they",
}


# 上游的分词只认 ASCII：中文查询提取出空集合 → cov 恒为 0、content_score 直接
# 返回 None → 一律判 WEAK，STRONG/WEAK 这个核心信号对中文彻底失效。
# 和索引侧一样切 CJK bigram（"玄鸟熔断" → 玄鸟 鸟熔 熔断），两侧口径才一致。
CJK = r"[\u3040-\u30ff\u4e00-\u9fff\uf900-\ufaff]"
_CJK_RUN = re.compile(CJK + "{2,}")


def _bigrams(m):
    w = m.group(0)
    return " " + " ".join(w[i:i + 2] for i in range(len(w) - 1)) + " "


def toks(s):
    text = _CJK_RUN.sub(_bigrams, (s or "").lower())
    return set(
        t for t in re.findall(r"[a-zA-Z0-9_\-\./]{3,}|" + CJK + "{2}", text)
        if t not in STOP
    )


def get_node(id_hex):
    # selftest:<path> ids bypass the daemon: body is read straight from disk so
    # content-aware verdicts are testable without graft running.
    if id_hex.startswith("selftest:"):
        path = id_hex[len("selftest:"):].rsplit(":", 1)[0]
        try:
            with open(path, "r", errors="replace") as f:
                return {"body": f.read(262144), "title": os.path.basename(path)}
        except Exception:
            return {"body": "", "title": ""}
    try:
        out = subprocess.run(
            [GRAFT, "get", id_hex], capture_output=True, text=True, timeout=15
        ).stdout
        return (json.loads(out).get("result") or {})
    except Exception:
        return {}


HOME = os.path.expanduser("~")
# Home-anchored forms: ~/... shorthand and the /Users/<name>/... absolute form
# (macOS layout; on Linux HOME itself is the anchor, e.g. /home/runner).
# The older "~?/Users/..." pattern could never match "~/..." because a literal
# tilde sits where the optional prefix expects the abs prefix.
_HOME_ABS = "/Users/" if os.path.isdir("/Users") else HOME + "/"
HOME_RE = re.compile(r"~/[^\s\"]+|" + re.escape(_HOME_ABS) + r"[^\s\"]+")
# graft via absolute path (env-overridable) — never PATH-resolved: a shadowed
# graft binary could delete memory nodes from inside a search (supply-chain guard)
GRAFT = os.environ.get("GRAFT", os.path.join(HOME, ".local", "bin", "graft"))


def extract_paths(text):
    """All home-anchored paths (~/... or /Users/<name>/...; the /var/folders
    temp-tree is excluded — it is not home-anchored) in prose, resolved to
    existing paths only. Handles: prose labels before paths ("Package
    '~/a/b'", cprune preview=\"/a/b ...\"), spaces inside dir names
    ("Shepherd Ventures", "burner (Sep 2024)"), apostrophes, brace groups
    ("~/.pi/x.{md,yaml}"), and trailing punctuation after the path."""
    paths = []
    for m in HOME_RE.finditer(text):
        tok = os.path.expanduser(m.group(0)).rstrip(".,;:\"").rstrip("'")
        # symbol 节点的锚点是 "file.py:31"（renderNode 写的 path:line）。行号不是
        # 路径的一部分：不剥掉 exists() 永远 False → 误判 STALE → handle_stale 把
        # 正确的节点删了。只在剥掉后确实存在时才剥，文件名里真带 ":12" 的不受影响。
        if not os.path.exists(tok):
            stripped = re.sub(r":\d+(:\d+)?$", "", tok)
            if stripped != tok and os.path.exists(stripped):
                tok = stripped
        # brace groups: ~/x.{md,yaml} -> each alternative tried separately
        cands = [tok]
        if "{" in tok:
            pre, _, post = tok.partition("{")
            inner, _, rest = post.partition("}")
            cands = [pre + alt + rest for alt in inner.split(",")]
        for base in cands:
            # extend across spaces while the extended path exists (dir names
            # with spaces: "TypeE Winners Package - George 08-15") — longest
            # existing wins, prose never gets glued on.  No per-word rstrip:
            # ")" / "." are part of real names ("burner (Sep 2024)").
            rest_text = text[m.end():]
            words = rest_text.split()
            best = base
            for k in range(1, min(len(words), 8) + 1):
                cand = (base + " " + " ".join(words[:k])).rstrip(".,;:")
                if os.path.exists(cand):
                    best = cand
                # no break: "Connections Enrichment KB" needs k=3 but k=1..2
                # don't exist — only a longest-existing match wins
            if os.path.exists(best):
                if best not in paths:
                    paths.append(best)
            elif base not in paths:
                # unresolvable token (reorg'd-away / case-variant): return it so
                # the stale scan can flag/rehome/remove it
                paths.append(base)
    # absolute fallback: any home-anchored token (e.g. quoted inside JSON, or
    # a path under a different home root than this machine's HOME) not already
    # caught by HOME_RE. The whole-token rstrip is safe here because the loop
    # above already extended through spaces when the long form resolved.
    if not paths:
        for m in re.finditer(re.escape(_HOME_ABS) + r"[^\s\"]+", text):
            tok = m.group(0).rstrip(".,;:")
            if tok.startswith(_HOME_ABS) and tok not in paths:
                paths.append(tok)
    return paths


def handle_stale(id_hex, title, path, body):
    """STALE node: anchor path is gone. Desktop gets reorganized aggressively, so
    first try a deterministic rehome (kb-rehome.sh — bounded basename search in
    known roots; exactly one hit → rebuild the node with the corrected path).
    If truly gone or ambiguous: append the full node to stale-removals.log
    (recoverable), then delete it so dead anchors stop ranking.
    Returns (verdict, path_or_newpath)."""
    bodyf = None
    try:
        with tempfile.NamedTemporaryFile("w", suffix=".body", delete=False) as f:
            f.write(body or "")
            bodyf = f.name
        r = subprocess.run(
            [os.path.join(os.path.dirname(os.path.realpath(__file__)), "kb-rehome.sh"),
             id_hex, path, title or "", bodyf],
            capture_output=True, text=True, timeout=25,
        )
        out = r.stdout.strip()
    except Exception:
        out = "NOTFOUND"
    finally:
        if bodyf:
            try:
                os.unlink(bodyf)
            except OSError:
                pass
    if out.startswith("REBUILT "):
        return "REBUILT", out.split(" ", 1)[1]
    log = os.path.expanduser("~/knowledge-base/stale-removals.log")
    try:
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with open(log, "a") as f:
            f.write(f"{stamp} | {id_hex} | {path} | {out}\n  title: {title}\n  body: {(body or '').replace(chr(10), ' ⏎ ')}\n")
    except Exception:
        pass
    try:
        subprocess.run([GRAFT, "delete", id_hex], capture_output=True, text=True, timeout=15)
        return "REMOVED", path
    except Exception:
        return "STALE", path


def identifier_pattern(aliases):
    if not isinstance(aliases, list):
        return None
    words = [a for a in aliases[:20] if isinstance(a, str) and re.fullmatch(r"[a-z0-9_]{2,64}", a)]
    if not words:
        return None
    compounds = {w.replace("_", "") for w in words if "_" in w}
    patterns = [w if "_" in w or w in compounds else w + r"(?![a-z0-9])" for w in words]
    return re.compile(r"(?<![a-z0-9])(?:" + "|".join(patterns) + ")", re.I | re.ASCII)


def content_evidence(path, query_tokens, alias_pattern=None, anchor=None):
    """Lexical coverage of query tokens against the anchored file's content.
    None = cannot read (binary/missing/oversized) -> fall back to path+body
    verdict only. Caps read at 256KB."""
    if not path or not query_tokens:
        return None, None, None
    try:
        if os.path.getsize(path) > 262144:
            return None, None, None
        with open(path, "rb") as f:
            raw = f.read(262144)
        if b"\x00" in raw[:1024]:
            return None, None, None
        # 向量只提供候选位置。用同一次磁盘读取验证快照并在函数范围内计算原词覆盖。
        location = None
        if isinstance(anchor, dict) and hashlib.sha256(raw).hexdigest() == anchor.get("hash"):
            start, end = anchor.get("start"), anchor.get("end")
            symbol = anchor.get("symbol")
            if (type(start) is int and type(end) is int and 0 <= start < end <= len(raw)
                    and isinstance(symbol, str) and symbol and symbol.encode() in raw[start:end]):
                location = dict(symbol=symbol, line=raw.count(b"\n", 0, start) + 1,
                                endLine=raw.count(b"\n", 0, end) + 1)
                raw = raw[start:end]
        text = raw.decode("utf-8", errors="replace")
        lines = text.splitlines()
        snippet = next((line.strip()[:160] for line in lines if any(t in line.lower() for t in query_tokens)), None)
        # 仅用磁盘上仍存在的英文标识符补全定位片段。扩展词永远不计入覆盖率。
        if not snippet and alias_pattern:
            snippet = next((line.strip()[:160] for line in lines if alias_pattern.search(line)), None)
        text = text.lower()
        return sum(1 for t in query_tokens if t in text) / len(query_tokens), snippet, location
    except OSError:
        return None, None, None


def main():
    try:
        r_ = (json.load(sys.stdin) if sys.argv[1] == "-" else json.loads(sys.argv[1])).get("result") or {}
        res = r_.get("results") or r_.get("nodes") or []
    except Exception:
        if sys.argv[1] == "-":
            raise
        r_, res = {}, []
    label = sys.argv[2]
    scope = sys.argv[3]
    try:
        N = max(0, int(sys.argv[4]))
    except ValueError:
        N = 6
    query = sys.argv[5] if len(sys.argv) > 5 else ""
    json_output = sys.argv[6:7] == ["json"]
    qt = toks(query)
    alias_pattern = identifier_pattern(r_.get("aliases"))

    if scope:
        res = [r for r in res if scope.lower() in ((r.get("title") or "") + " " + (r.get("body") or "")).lower()]
    clean = [r for r in res if "unclassified" not in (r.get("title") or "").lower()
             and "auto-sync" not in (r.get("title") or "").lower()]
    if clean:
        res = clean
    if res:
        top = max(abs(r.get("score", 0)) for r in res)
        res = [r for r in res if abs(r.get("score", 0)) >= top * 0.3]
    if N == 0 or not res:
        print(json.dumps({"results": []}) if json_output else "  (no %s)" % label)
        return

    rows = []
    for r in res[: max(N * 2, 8)]:
        # sqlite 后端的 retrieve 已带 title/body，不必每条再 spawn 一次 `graft get`
        # （12 条候选 = 12 个 node 进程，占了检索延迟的大头）。
        node = dict(r) if "body" in r else {**get_node(r.get("id_hex") or ""), **r}
        title = node.get("title") or ""
        body = node.get("body") or ""
        hay = (title + " " + body).lower()
        cov = (sum(1 for t in qt if t in hay) / len(qt)) if qt else 0.0
        paths = extract_paths(body or title)
        # selftest ids anchor the path explicitly — trust it over prose extraction
        if (r.get("id_hex") or "").startswith("selftest:"):
            paths = [r["id_hex"][len("selftest:"):].rsplit(":", 1)[0]]
        alive = [p for p in paths if os.path.exists(p)]
        path = alive[0] if alive else (paths[0] if paths else "")
        snippet = location = None
        if alive:
            cs, snippet, location = content_evidence(path, qt, alias_pattern, r.get("anchor"))
            eff = cs if cs is not None else cov
            # 0.5 threshold: heuristic, uncalibrated — half the query tokens must
            # appear in file content. Tune only with a labeled hit set.
            verdict = "STRONG" if cs is not None and eff >= 0.5 else "WEAK"
        elif paths:
            verdict = "STALE"
        else:
            verdict = "NOPATH"
        if verdict == "STALE" and r.get("id_hex") and len(sys.argv) < 7:
            # Deterministic self-heal: rehome if the file moved, else log + delete.
            verdict, path = handle_stale(r["id_hex"], title, path, body)
        vrank = {"STRONG": 0, "REBUILT": 0, "WEAK": 1, "STALE": 2, "REMOVED": 2, "NOPATH": 3}[verdict]
        # Sort primarily by the daemon's semantic score (it already captures semantic
        # similarity; cov/verdict is a trust label, not a relevance ranking). Verdict
        # only breaks ties. This keeps the true STRONG hit on top instead of burying
        # it under a junk node whose tokens happen to lexically overlap.
        rows.append((-(r.get("score") or 0), vrank, verdict, cov, path, title, cs if alive else None, snippet, location))

    # dedupe by path — prefer the non-auto-sync ("edited") node for the same path
    seen = {}
    for row in rows:
        key = row[4] or row[5]
        if key not in seen:
            seen[key] = row
        elif "edited" not in row[5].lower() and "edited" in seen[key][5].lower():
            seen[key] = row
    rows = sorted(seen.values(), key=lambda x: (x[0], x[1]))[:N]

    # 每条一行：判定 + 一个分数 + 路径 [+ 符号名]。分数优先用正文覆盖率
    # （cov 只看标题摘要，对 file 节点恒 0，并排显示只会误导）；文件节点的
    # 标题就是路径，不再重复打印。
    if json_output:
        results = []
        for _, _, verdict, cov, path, title, cs, snippet, location in rows:
            results.append(dict(path=path or None, title=title, verdict=verdict,
                                snippet=snippet, contentCoverage=cs, metadataCoverage=cov, **(location or {})))
        print(json.dumps({"results": results}, ensure_ascii=False))
        return
    print("  [%s]  STRONG=正文已核实可直接用  WEAK=未核实先看  NOPATH=手工笔记" % label)
    for i, (vrank, nsc, verdict, cov, path, title, cs, snippet, location) in enumerate(rows):
        pct = int((cs if cs is not None else cov) * 100)
        name = title
        if path:
            # 符号节点标题是 "name() — /path:line"：只留 name 和行号
            m = re.match(r"^(.*?) — (%s)(:\d+)?$" % re.escape(path), title)
            name = (m.group(1) + (m.group(3) or "")) if m else ("" if title.startswith(path) else title)
        if location:
            name = "%s:%d" % (location["symbol"], location["line"])
        tail = ("  " + name[:100]) if name else ""
        print("  %2d. [%-6s] %3d%%  %s%s" % (i + 1, verdict, pct, path or "-", tail))

if __name__ == "__main__":
    main()
