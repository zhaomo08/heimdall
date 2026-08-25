#!/usr/bin/env bash
# kb-health.sh — Heimdall / @nanonets/graft health check.
# Verifies: graft CLI present, per-repo graphs built, search smoke passes.
# Exit 0 = healthy.
set -u
GRAFT="${GRAFT:-$(command -v graft 2>/dev/null || echo "$HOME/.local/bin/graft")}"
VERBOSE=0; [ "${1:-}" = "-v" ] && VERBOSE=1


# macOS 不带 GNU coreutils：没有 timeout 也没有 gtimeout。缺了它下面每个
# `timeout N ...` 都直接 command-not-found 返回非 0，会把好端端的后端误判成挂了。
if ! command -v timeout >/dev/null 2>&1; then
	if command -v gtimeout >/dev/null 2>&1; then
		timeout() { gtimeout "$@"; }
	else
		# exec 失败时 perl 不会自己退出非 0（会继续跑到脚本末尾 exit 0），
		# 那会把"后端根本不存在"伪装成健康。必须显式 exit 127。
		timeout() { local t="$1"; shift; perl -e 'alarm shift; exec @ARGV; exit 127' "$t" "$@"; }
	fi
fi

# 本地部署跑 sqlite 后端（bin/graft-lite.mjs，跨仓库单一索引），不是上游的
# 每仓库一张 graft 图。两条路的健康标准完全不同，在这里分岔。
BACKEND="${HEIMDALL_BACKEND:-}"
if [ -z "$BACKEND" ] && [ -f "$HOME/.heimdall/config.json" ]; then
	BACKEND=$(python3 -c 'import json,os;
try: print(json.load(open(os.path.expanduser("~/.heimdall/config.json"))).get("backend","graft"))
except Exception: print("graft")' 2>/dev/null || echo graft)
fi
BACKEND="${BACKEND:-graft}"

fail() { echo "FAIL: $1"; exit 1; }
ok() { [ "$VERBOSE" = 1 ] && echo "ok: $1"; }

if [ "$BACKEND" = "sqlite" ]; then
	[ -x "$GRAFT" ] || { echo "SETUP NEEDED: $GRAFT 不存在（应软链到 bin/graft-lite.mjs）"; exit 1; }
	timeout 10 "$GRAFT" stats >/dev/null 2>&1 || fail "graft-lite stats 无响应"
	ok "graft-lite 就绪 ($GRAFT)"
	# 冒烟查询的词从索引里现取，不硬编码某个人库里的短语，否则换台机器必然假红。
	PROBE=$(timeout 15 "$GRAFT" retrieve "readme config src main index" --top-k 1 2>/dev/null \
		| python3 -c "import json,sys,re;r=(json.load(sys.stdin).get('result') or {}).get('results') or [];print(re.findall(r'[A-Za-z]{4,}',r[0]['title'])[-1] if r else '')" 2>/dev/null)
	if [ -z "$PROBE" ]; then
		echo "WARN: 索引为空 — 先跑 heimdall daemon --once --scan"
	else
		HIT=$(timeout 15 "$GRAFT" query "$PROBE" 2>/dev/null | grep -c '"hit"')
		[ "${HIT:-0}" -gt 0 ] 2>/dev/null || fail "冒烟查询失败 (\"$PROBE\")"
		ok "冒烟查询命中 ($PROBE)"
	fi
	echo "HEALTHY"
	exit 0
fi


# 1. graft CLI present
if [ ! -x "$GRAFT" ]; then
  echo "SETUP NEEDED: graft binary not found at $GRAFT."
  echo "  Install: npm i -g @nanonets/graft"
  echo "  Then re-run: heimdall init"
  exit 1
fi
ok "graft CLI present ($GRAFT)"

# 2. version
V="$("$GRAFT" version 2>/dev/null | head -1)"
ok "graft $V"

# 3. at least one repo graph exists under ~/Repos
COUNT=0
for d in "$HOME"/Repos/*/; do
  [ -d "${d%/}/graft" ] && COUNT=$((COUNT+1))
done
if [ "$COUNT" -eq 0 ]; then
  echo "SETUP NEEDED: no repo graphs found under ~/Repos. For each repo: cd <repo> && graft build"
  exit 1
fi
ok "$COUNT repo graph(s) under ~/Repos"

# 4. search smoke: ask the first repo graph
FIRST="$(for d in "$HOME"/Repos/*/; do [ -d "${d%/}/graft" ] && echo "${d%/}" && break; done)"
if timeout 15 "$GRAFT" ask "function" "$FIRST" --json >/dev/null 2>&1; then
  ok "search smoke (graft ask)"
else
  fail "search smoke (graft ask) on $FIRST"
fi

echo "HEALTHY"
