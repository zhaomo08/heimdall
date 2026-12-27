// cli-main.mjs — heimdall CLI dispatch. Thin wrappers over existing scripts.
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import os from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url)); // bin/lib
const ROOT = dirname(dirname(HERE)); // repo root
const BIN = (n) => join(ROOT, "bin", n);
const USAGE = `usage: heimdall <command>

  version [--json]                                            显示包版本与本机运行目录的 Git 提交
  init [--harness pi|claude-code|codex|cursor|opencode|gemini-cli|deepseek|all]   configure backend + harness hooks
  setup [--model ID | --model-path F] [--threads N] [--instances N]      hardware-fit graft config + daemon
        [--accel auto|metal|cuda|cpu] [--graftd PATH] [--skip-daemon] [--detect-only]
  search "<query>" [-n N] [--scope S] [--workspace] [--functions] [--json]     ranked + verified knowledge search
  vector-index DIR [--functions]                              构建或刷新本机代码向量缓存\n  context "<query>" [--relative]                              前置 Hook 专用，返回最多两个可信路径
  insert --title T --body B [--keywords k1,k2]                record reusable knowledge
  ingest-email [--accounts a,b] [--limit N] [--root DIR]      index mailbox (read-only via cli-email)
  doctor                                                      daemon + index health check

  backup | restore SNAPSHOT NEW_HOME                          备份两库或恢复到全新目录
  daemon [--once] [--scan] [--dry-run]                        run the single-writer reconciler
  reconcile [PATH ...] [--all]                                converge the graph now (holds the lock)
  verify [--deep] [--json]                                    report drift; exit 1 if any. read-only
  history PATH                                                archived fact rows for PATH, newest first. READ-ONLY
                                                              record: not advice — every row is already invalidated
  score [--count-only]                                        graded health 0-100 from drift + stale counts; exit 1 if critical
  depth [PATH]                                                show requested/effective depth
  hint PATH ... | hint --stdin                                mark paths dirty (no lock needed)
`;

const sh = (script, args) =>
  spawnSync("/bin/bash", [script, ...args], { stdio: "inherit" }).status ?? 1;

// Expand a leading ~/ — resolve() alone yields a literal "$HOME/~" path, which
// reconcile then records absent even though the real file exists.
const expandPath = (p) =>
  p.startsWith("~/") ? join(os.homedir(), p.slice(2)) : p;

// Reject flags a subcommand does not know. Silent acceptance turned
// `verify --deeph` into a plain `verify` — the user thinks deep audit ran.
function checkFlags(cmd, args, allowed) {
  const bad = args.filter((a) => a.startsWith("--") && !allowed.includes(a));
  if (!bad.length) return 0;
  for (const b of bad) console.error(`unknown option for ${cmd}: ${b}`);
  console.error(USAGE);
  return 2;
}

async function runSearch(args) {
  const explicit = args.slice(1).includes("--workspace");
  const functions = args.indexOf("--functions", 1);
  if (functions !== -1) {
    if (explicit) throw Error("--workspace 只检索当前工作区，不能同时使用 --functions");
    process.env.HEIMDALL_VECTOR = "functions";
    args.splice(functions, 1);
  }
  if (!args[0]) return sh(BIN("kb-search.sh"), args);
  const { resolveBackend } = await import("./backend.mjs");
  const { checkout, workspaceSearch } = await import("./workspace-search.mjs");
  let view;
  if (explicit) view = checkout();
  else if (resolveBackend() === "sqlite") {
    const { watchRoots } = await import("./depth.mjs");
    const roots = watchRoots();
    if (roots.length) {
      try {
        const c = checkout();
        if (c.root !== c.primary && roots.some(r => c.primary === r || c.primary.startsWith(r + "/"))) view = c;
      } catch { /* 当前目录可以在 Git 仓库外 */ }
    }
  }
  if (!view) return sh(BIN("kb-search.sh"), args);
  const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
  const limit = Number(option("-n", 6));
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw Error("-n 需要 1–50");
  let globalHits = null;
  if (!explicit) {
    const global = spawnSync("/bin/bash", [BIN("kb-search.sh"), ...args, "--json"], {encoding:"utf8"});
    if (global.status !== 0) throw Error(global.stderr || global.stdout || "跨仓库查询失败");
    globalHits = JSON.parse(global.stdout).results;
  }
  const report = workspaceSearch(args[0], limit, option("--scope", "") || "", view, globalHits);
  if (args.includes("--json")) console.log(JSON.stringify(report));
  else {
    console.log(report.workspace, report.branch);
    for (const hit of report.results) {
      const location = hit.path || hit.title;
      console.log(`[${hit.verdict}] ${location}${hit.line ? ":" + hit.line : ""}  ${hit.symbol ? hit.symbol + "  " : ""}${hit.snippet || ""}`);
    }
  }
  return 0;
}
async function runInsert(args) {
  const get = (f) => {
    const i = args.indexOf(f);
    return i >= 0 ? args[i + 1] : "";
  };
  const title = get("--title");
  const body = get("--body");
  const kws = (get("--keywords") || "").split(",").filter(Boolean);
  if (!title || !body) {
    console.error("usage: heimdall insert --title T --body B [--keywords k1,k2]");
    return 1;
  }
  // sqlite 后端有真正的 insert，直接写进检索索引。知识条目不对应任何文件，
  // 走不了「reconciler 从磁盘重读」那条路 —— 下面上游的 hint 分支会造一个
  // 不存在的 <cwd>/<title>.fact.md，reconciler 见路径不存在就撤销，等于没写。
  const { resolveBackend } = await import("./backend.mjs");
  if (resolveBackend() === "sqlite") {
    try {
      const { SqliteSink } = await import("./sink.mjs");
      const id = new SqliteSink().insert({
        title, body, keywords: kws.length ? kws : ["heimdall", "fact"],
      });
      console.log(id);
      return 0;
    } catch (e) {
      console.error(`ERROR: insert failed: ${e.message?.split("\n")[0] ?? e}`);
      return 1;
    }
  }

  // Materialize the fact where retrieval can see it: a markdown card under
  // ~/heimdall-notes/facts/ (inside $HOME, outside any repo source tree, so
  // graft builds and the embed walker both pick it up). The journal hint is
  // still emitted for reconciliation, but the file IS the durable record —
  // the old cwd-relative .fact.md target was never written by anything.
  const FACTS_DIR = join(os.homedir(), "heimdall-notes", "facts");
  let factPath = "";
  try {
    mkdirSync(FACTS_DIR, { recursive: true });
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
    const stamp = new Date().toISOString().slice(0, 10);
    factPath = join(FACTS_DIR, `${stamp}-${slug || "fact"}.md`);
    const kw = kws.length ? `keywords: ${kws.join(", ")}\n` : "";
    const card = `# ${title}\n\n${kw}\n${body}\n\n(recorded ${new Date().toISOString()})\n`;
    writeFileSync(factPath, card, "utf8");
    console.log(`fact recorded: ${factPath}`);
    // Immediate semantic visibility: upsert just this card into the live
    // index (cheap single encode). Venv absence (Linux/0.7.0, issue #7) must
    // never lose the fact — the file above is already durable; this only
    // accelerates retrieval.
    const venvPy = join(os.homedir(), ".heimdall", "venv", "bin", "python3");
    if (existsSync(venvPy)) {
      try {
        spawnSync(venvPy,
                  [BIN("embed-index.py"), "insert-card", factPath], { stdio: "ignore", timeout: 120_000 });
      } catch (e) {
        console.error(`WARN: semantic indexing of fact deferred (lands on next embed build): ${e.message?.split("\n")[0] ?? e}`);
      }
    } else {
      console.log("note: no ~/.heimdall venv — fact saved to disk; it will be indexed on the next embed build");
    }
  } catch (e) {
    console.error(`ERROR: could not write fact: ${e.message?.split("\n")[0] ?? e}`);
    return 1;
  }
  // Journal intent for the reconciler (unchanged contract).
  try {
    const { emitHint } = await import("./hints.mjs");
    const { queueHintPath } = await import("./depth.mjs");
    const hintFile = queueHintPath();
    emitHint(hintFile, factPath, "insert:" + title);
  } catch (e) {
    console.error(`ERROR: hint failed: ${e.message?.split("\n")[0] ?? e}`);
    return 1;
  }
  return 0;
}

function runIndexCmd(args) {
  const json = args.includes("--json");
  const rootIdx = args.indexOf("--root");
  const root = rootIdx >= 0 ? args[rootIdx + 1] : undefined;
  return import("./index-bootstrap.mjs").then(({ runIndex }) => {
    const { repos, embed } = runIndex({ root });
    if (json) {
      console.log(JSON.stringify({ repos, embed }, null, 2));
      return 0;
    }
    for (const r of repos) console.log(`  ${r.status.padEnd(7)} ${r.repo}${r.detail ? ` — ${r.detail}` : ""}`);
    console.log(embed);
    if (!repos.length) console.log("(no git repos found)");
    return 0;
  });
}

function runDoctor() {
  return sh(BIN("kb-health.sh"), []);
}

function writeConfig(harness) {
  mkdirSync(dirname(configPath()), { recursive: true });
  const cfg = existsSync(configPath())
    ? JSON.parse(readFileSync(configPath(), "utf8"))
    : { version: 1, backend: "sqlite" };
  cfg.harness = harness;
  writeFileSync(configPath(), JSON.stringify(cfg, null, 2) + "\n");
}

import { installAdapter, detectHarnesses, KNOWN_HARNESSES } from "./adapters.mjs";
import { configPath } from "./depth.mjs";

function runInit(args) {
  if (args.includes("--detect")) {
    const found = detectHarnesses();
    console.log(found.length ? found.join("\n") : "(no harness configs found)");
    return 0;
  }
  const i = args.indexOf("--harness");
  const harness = i >= 0 ? args[i + 1] : "pi";
  const valid = [...KNOWN_HARNESSES, "all"];
  if (!valid.includes(harness)) {
    console.error(`invalid --harness ${harness} (choose: ${valid.join("|")})`);
    return 1;
  }
  const quiet = args.includes("--quiet");
  const existed = existsSync(configPath());
  writeConfig(harness);
  const installed = installAdapter(harness);
  if (quiet) {
    // one name per line, machine-readable for postinstall
    const names = Array.isArray(installed) ? installed : [installed];
    console.log(names.map((r) => String(r).split(" ")[0]).join("\n"));
    return 0;
  }
  console.log(
    existed
      ? `ok: config already present, harness set to ${harness}`
      : `ok: wrote ${configPath()} (harness: ${harness})`,
  );
  console.log(`adapter: ${JSON.stringify(installed)}`);
  console.log(
    "请在 ~/.heimdall/config.json 中配置 roots，然后运行 heimdall daemon --once --scan 和 heimdall doctor",
  );
  return 0;
}

// ── self-healing surface ───────────────────────────────────────────────────
// Every one of these goes through the same reconcile path the daemon uses.
// There is deliberately no "update node X" command: the only way to change the
// graph is to change a file and let the reconciler observe it.

async function runDaemon(args) {
  const { runDaemon: run } = await import("../heimdall-reconciler.mjs");
  return run(args, { log: console.error });
}

async function runReconcile(args) {
  // Paths and --all/--dry-run only. A typo'd --alll must not silently become a
  // full deep audit + repair.
  const bad = checkFlags("reconcile", args, ["--all", "--dry-run"]);
  if (bad) return bad;
  const [{ Journal }, { Lock }, { drain, audit, skipPath }, { SqliteSink, MemorySink },
    { capability, journalPath, loadConfig, lockPath, queueHintPath }, { ingestHints }] =
    await Promise.all([
      import("./journal.mjs"), import("./lock.mjs"), import("./reconcile.mjs"),
      import("./sink.mjs"), import("./depth.mjs"), import("./hints.mjs"),
    ]);
  const all = args.includes("--all");
  const dry = args.includes("--dry-run");
  const paths = args.filter((a) => !a.startsWith("--")).map((p) => resolve(process.cwd(), expandPath(p)));

  const code = await Lock.withLock(lockPath(), () => {
    const journal = new Journal(journalPath());
    const ctx = {
      journal, config: loadConfig(), cap: capability(),
      sink: dry ? new MemorySink() : new SqliteSink(),
    };
    try {
      // Drain whatever hooks and scripts have hinted since the last pass. A
      // one-shot run is the whole self-healing story on a machine with no
      // daemon, so it must consume the same inbox the daemon does.
      ingestHints(queueHintPath(), journal, { config: ctx.config, skip: (p) => skipPath(p, os.homedir()) });
      if (all) audit(ctx, { deep: true });
      for (const p of paths) {
        if (skipPath(p, os.homedir())) { console.error(`skip ${p}`); continue; }
        journal.enqueue(p, "cli");
      }
      let total = 0;
      for (;;) {
        const { processed } = drain(ctx);
        if (!processed) break;
        total += processed;
      }
      console.log(`reconciled ${total} path(s); ${JSON.stringify(journal.stats())}`);
      return 0;
    } finally {
      journal.close();
    }
  });
  if (code === null) {
    // 锁被常驻 daemon 持有 = 它正在持续收敛，这是正常状态不是故障。
    // 报 exit 1 会让 MCP 的 kb_sync 一律返回 isError（stdout 空 + 非 0）。
    // 只有在没有活着的 daemon 时才算真出错。
    const alive = (() => {
      try {
        const pid = Number.parseInt(readFileSync(lockPath(), "utf8").trim(), 10);
        if (!Number.isInteger(pid) || pid <= 0) return false;
        process.kill(pid, 0);
        return true;
      } catch { return false; }
    })();
    if (alive) {
      console.log("reconciler daemon 正在运行，索引由它持续收敛，无需手工 sync。");
      return 0;
    }
    console.error("锁存在但没有活着的 daemon —— 残留锁，删掉后重试：rm ~/.heimdall/reconciler.lock");
    return 1;
  }
  return code;
}

async function runVerify(args) {
  const bad = checkFlags("verify", args, ["--deep", "--json"]);
  if (bad) return bad;
  const [{ Journal }, { audit }, { MemorySink }, { capability, journalPath, loadConfig }] =
    await Promise.all([
      import("./journal.mjs"), import("./reconcile.mjs"),
      import("./sink.mjs"), import("./depth.mjs"),
    ]);
  const journal = new Journal(journalPath());
  try {
    // Read-only: never enqueues, never writes the sink. Safe to run alongside
    // the daemon, and safe to put in CI.
    const drift = audit(
      { journal, sink: new MemorySink(), config: loadConfig(), cap: capability() },
      { deep: args.includes("--deep"), enqueue: false },
    );
    const stats = journal.stats();
    const oldest = journal.db.prepare("SELECT min(enqueued_at) AS t FROM queue").get().t;
    stats.oldestQueuedSeconds = oldest == null ? null : Math.max(0, Math.floor((Date.now() - oldest) / 1000));
    let reconciler = null;
    try { reconciler = JSON.parse(readFileSync(join(dirname(journalPath()), "reconciler-status.json"), "utf8")); }
    catch (err) { if (err.code !== "ENOENT") throw err; }
    if (args.includes("--json")) {
      console.log(JSON.stringify({ ok: drift.length === 0, drift, stats, reconciler }, null, 2));
    } else if (drift.length) {
      for (const d of drift) console.log(`DRIFT ${d.why}\t${d.path}`);
      console.log(`\n${drift.length} drifted path(s) of ${stats.paths}. Run: heimdall reconcile --all`);
    } else {
      console.log(`ok: ${stats.paths} paths, ${stats.nodes} nodes, ${stats.edges} edges, ` +
        `${stats.pending} pending, ${stats.queued} queued — no drift`);
    }
    if (!args.includes("--json")) {
      if (stats.oldestQueuedSeconds !== null) console.log(`最早队列记录距今 ${stats.oldestQueuedSeconds}s`);
      if (reconciler) {
        console.log(`最近审计 ${reconciler.lastAudit} (PID ${reconciler.pid})`);
        if (reconciler.lastError) console.log("最近记录的错误", reconciler.lastError);
      }
    }
    return drift.length ? 1 : 0;
  } finally {
    journal.close();
  }
}

/**
 * Count index rows whose path holds credential material.
 *
 * Read-only. Exists because credential-bearing cards are invisible to every
 * other gate: `verify` reports ok:true and `score` reports 100/healthy while
 * ssh private keys, auth.json API keys and real .env files are all RETRIEVABLE,
 * because a secret-bearing card is not drift — it is a row doing exactly what
 * the index was built to do. `kb-health` calls this so the condition is at least
 * not silent.
 *
 * Shares the policy with discovery (`isCredentialPath`) so the count and the
 * exclusion rule can never disagree about what "credential material" means.
 */
async function runCredentials(args) {
  const { isCredentialPath } = await import("./reconcile.mjs");
  const { DatabaseSync } = await import("node:sqlite");
  // The INDEX, not the journal. "Retrievable" means a card exists in global.db,
  // because that is the table `kb_search` and every semantic query read. Counting
  // journal rows undercounts badly (52 vs 231 measured 2026-10-15): the journal is
  // path bookkeeping and holds no card bodies.
  const dbPath = process.env.HEIMDALL_DB
    || join(os.homedir(), ".heimdall", "global.db");
  if (!existsSync(dbPath)) {
    if (args.includes("--count")) console.log("0");
    return 0;
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    // Columns are read via `SELECT path` only: this command must never load a
    // card BODY into memory, or it would itself be the leak it is reporting.
    const hits = [];
    for (const row of db.prepare("SELECT path FROM cards").all()) {
      if (isCredentialPath(row.path)) hits.push(row.path);
    }
    if (args.includes("--count")) console.log(String(hits.length));
    else for (const h of hits) console.log(`CREDENTIAL\t${h}`);
    return 0;
  } finally {
    db.close();
  }
}

// Graded health score (C4, scoring half): pure arithmetic over issue counts.
// Read-only like verify — no repair gating, no deletion decisions. Exit 1 only
// when the band is critical, so CI can alert without any auto-repair loop.
async function runScore(args) {
  const bad = checkFlags("score", args, ["--count-only"]);
  if (bad) return bad;
  const { computeHealthScore, classifyDrift } = await import("./health-score.mjs");
  const [{ Journal }, { audit }, { MemorySink }, { capability, journalPath, loadConfig }] =
    await Promise.all([
      import("./journal.mjs"), import("./reconcile.mjs"),
      import("./sink.mjs"), import("./depth.mjs"),
    ]);
  const journal = new Journal(journalPath());
  try {
    // Same read-only audit shape as `verify`: stat-only unless --deep is ever
    // added; never enqueues, never writes the sink.
    const drift = audit(
      { journal, sink: new MemorySink(), config: loadConfig(), cap: capability() },
      { deep: false, enqueue: false },
    );
    const stale = countStale();
    const counts = classifyDrift(drift);
    // Fail-CLOSED on sensor loss (C4 review F1): a dead stale-scan must NOT
    // raise the score by dropping its warnings. Count the missing reading as
    // one warning and surface it explicitly.
    const staleWarn = stale ? stale.stale : 0;
    const staleIssue = stale ? 0 : 1;
    const { score, band } = computeHealthScore({
      errors: counts.errors,
      warnings: counts.warnings + staleWarn + staleIssue,
      infos: counts.infos,
    });
    const out = {
      score, band,
      issues: { ...counts, staleNodesPending: stale?.stale ?? null, staleNodesTotal: stale?.nodes ?? null,
        staleScanFailed: !stale },
    };
    console.log(JSON.stringify(out, null, 2));
    return band === "critical" ? 1 : 0;
  } finally {
    journal.close();
  }
}

// Stale-node counters via kb-stale-scan.py --count-only (read-only sweep, no
// find/rehome/delete). Absent DB → zero stale nodes counted, daemon liveness
// must not masquerade as graph decay. Returns null when the scan itself fails
// — caller scores that fail-closed (C4 review F1).
function countStale() {
  const r = spawnSync(
    "python3", [BIN("kb-stale-scan.py"), "--count-only"],
    { encoding: "utf8", timeout: 120_000 },
  );
  if (r.status !== 0) {
    console.error(`WARN: stale scan unavailable (${(r.stderr || "").trim().split("\n")[0]}); scoring drift rows only (+1 warning for the dead sensor)`);
    return null;
  }
  try { return JSON.parse(r.stdout); } catch { return null; }
}

async function runIngestEmail(args) {
  const get = (f, dflt) => {
    const i = args.indexOf(f);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : dflt;
  };
  const accounts = get("--accounts", "").split(",").filter(Boolean);
  const limit = Number(get("--limit", "50"));
  const root = resolve(process.cwd(), expandPath(get("--root", join("Repos", "email-archive"))));
  const { ingestEmail, EMAIL_CLI } = await import("./ingest-email.mjs");
  // Read-only boundary: only list/show ever reach cli-email.
  const run = (sub, subArgs) => {
    const r = spawnSync(EMAIL_CLI, [sub, ...subArgs], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (r.error) throw r.error;
    return r.stdout ?? "";
  };
  try {
    const summary = await ingestEmail({ accounts, limit, root, run });
    console.log(`ingest-email: fetched ${summary.fetched}, wrote ${summary.written} card(s) under ${join(root, "graft")}`);
    console.log("next: heimdall index   # embed cards into the global semantic layer (CPU-only)");
    return 0;
  } catch (e) {
    console.error(`ingest-email failed: ${e.message?.split("\n")[0] ?? e}`);
    return 1;
  }
}

// ── fact history (C3) ──────────────────────────────────────────────────────
// Read-only audit surface over the journal's fact_history table. This is a
// RECORD of invalidated beliefs, not advice: every row printed here has been
// retracted from the live graph. The [INVALIDATED] prefix and the footer make
// that output contract unmissable — never act on these as current state.
async function runHistory(args) {
  const bad = checkFlags("history", args, []);
  if (bad) return bad;
  const target = args.find((a) => !a.startsWith("--"));
  if (!target) {
    console.error("usage: heimdall history PATH");
    return 1;
  }
  const path = resolve(process.cwd(), expandPath(target));
  const { Journal } = await import("./journal.mjs");
  const { journalPath } = await import("./depth.mjs");
  const journal = new Journal(journalPath());
  try {
    const rows = journal.factHistory(path);
    if (!rows.length) {
      console.log(`no fact history for ${path}`);
      return 0;
    }
    for (const r of rows) {
      const sup = r.superseded_by ? ` (superseded by ${r.superseded_by})` : "";
      console.log(`[INVALIDATED] ${r.invalidated_at}\t${r.node_id}\tline ${r.line ?? "?"}${sup}`);
      // v3 journals archive the fact text (C3 review B1); pre-v3 rows have
      // nothing to show — the opaque id is all that survives.
      if (r.fact_title) console.log(`  was: ${r.fact_title}`);
      if (r.fact_body) console.log(`  ${r.fact_body.replace(/\n/g, " ⏎ ").slice(0, 300)}`);
    }
    // The output contract, stated where it cannot be skipped:
    console.log(`\n${rows.length} archived row(s) for ${path} — history is a record, not advice; none of the above is currently believed.`);
    return 0;
  } finally {
    journal.close();
  }
}

async function runDepth(args) {
  const bad = checkFlags("depth", args, []);
  if (bad) return bad;
  const target = args.find((a) => !a.startsWith("--"));
  if (!target) return 0;
  const p = resolve(process.cwd(), expandPath(target));
  const { capability, depthFor, loadConfig } = await import("./depth.mjs");
  const cap = capability();
  console.log(`capability: ${cap.max} (${cap.reason})`);
  const d = depthFor(p, loadConfig(), cap);
  console.log(`${p}\n  requested: ${d.requested}\n  effective: ${d.effective}${d.clamped ? "  (clamped by capability)" : ""}`);
  return 0;
}

async function runHint(args) {
  const [{ emitHint }, { queueHintPath }] = await Promise.all([
    import("./hints.mjs"), import("./depth.mjs"),
  ]);
  const paths = args.filter((a) => !a.startsWith("--"));
  if (args.includes("--stdin")) {
    const { editPaths, acceptsHint } = await import("./edit-events.mjs");
    const { loadConfig } = await import("./depth.mjs");
    const config = loadConfig();
    const raw = readFileSync(0, "utf8");
    paths.push(...editPaths(raw).filter(path => acceptsHint(path, config)));
  }
  if (!paths.length) {
    if (args.includes("--stdin")) return 0; // nothing path-like; not an error
    console.error("usage: heimdall hint PATH ... | heimdall hint --stdin");
    return 1;
  }
  const hintFile = queueHintPath();
  const seen = new Set();
  for (const p of paths) {
    const abs = resolve(process.cwd(), expandPath(p));
    if (seen.has(abs)) continue;
    seen.add(abs);
    if (!existsSync(abs)) {
      // Advisory by design — the reconciler will record it absent. But silence
      // reads like success on a typo'd path, so say what will happen.
      console.error(`hinted: ${abs} (path does not exist — will reconcile as absent)`);
    }
    emitHint(hintFile, abs, args.includes("--stdin") ? "hook" : "cli");
  }
  return 0;
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "--version":
    case "version": {
      if (checkFlags(cmd, rest, ["--json"])) return 2;
      const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
      // npm 安装目录可能位于别的项目内，不借用宿主项目的提交号。
      const env = { ...process.env };
      delete env.GIT_DIR;
      delete env.GIT_WORK_TREE;
      const rev = existsSync(join(ROOT, ".git"))
        ? spawnSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: ROOT, env, encoding: "utf8" }) : null;
      const commit = rev?.status === 0 ? rev.stdout.trim() : null;
      console.log(rest.includes("--json") ? JSON.stringify({ version, commit, root: ROOT })
        : [version, commit?.slice(0, 12)].filter(Boolean).join(" "));
      return 0;
    }
    case "backup": case "restore": return (await import("./snapshot.mjs")).runSnapshot(cmd, rest);
    case "init": return runInit(rest);
    case "setup": return (await import("./setup.mjs")).runSetup(rest);
    case "daemon": return runDaemon(rest);
    case "reconcile": return runReconcile(rest);
    case "verify": return runVerify(rest);
    case "credentials": return await runCredentials(rest);
    case "history": return await runHistory(rest);
    case "score": return await runScore(rest);
    case "depth": return runDepth(rest);
    case "hint": return runHint(rest);
    case "vector-index": {
      const { buildVectors } = await import("./vector-search.mjs");
      const dirs = rest.filter(arg => arg !== "--functions");
      if (dirs.length !== 1 || dirs[0].startsWith("-")) throw Error("用法 vector-index DIR [--functions]");
      console.log(JSON.stringify(await buildVectors(dirs[0], { functions: rest.includes("--functions") })));
      return 0;
    }
    case "context": {
      const { codeContext } = await import("./code-context.mjs");
      if (!rest[0] || rest[0].startsWith("-")) throw Error("需要检索关键词");
      console.log(JSON.stringify(codeContext(rest[0], query => {
        const proc = spawnSync("/bin/bash", [BIN("kb-search.sh"), query, "-n", "8", "--json"], {
          env: { ...process.env, HEIMDALL_BACKEND: "sqlite", HEIMDALL_VECTOR: "0" }, encoding: "utf8", timeout: 3000
        });
        if (proc.status !== 0) throw Error("检索失败");
        return JSON.parse(proc.stdout).results;
      }, { relativeToCwd: rest.includes("--relative", 1) })));
      return 0;
    }
    case "search": return runSearch(rest);
    case "insert": return await runInsert(rest);
    case "ingest-email": return await runIngestEmail(rest);
    case "doctor": return runDoctor();
    case "index": return runIndexCmd(rest);
    case "mcp": return (await import("./mcp-server.mjs")).serveMcp().then(() => 0);
    case undefined:
    case "--help":
    case "-h":
      console.log(USAGE);
      return 0;
    default:
      console.error(`unknown command: ${cmd}\n${USAGE}`);
      return 1;
  }
}
