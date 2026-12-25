import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { homedir } from "node:os";
import { skipPath } from "./reconcile.mjs";
import { queryTokens, retrievalPenalty } from "./kb-store.mjs";
import { expandQuery } from "./query-expansion.mjs";

function git(...args) {
  return execFileSync("git", args, {
    encoding: "utf8", maxBuffer: 32 << 20, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
}

export function checkout() {
  const root = git("rev-parse", "--show-toplevel").trimEnd();
  const primary = git("worktree", "list", "--porcelain", "-z").split("\0")[0].slice(9);
  const branch = git("branch", "--show-current").trim() || git("rev-parse", "--short", "HEAD").trim();
  return { root, primary, branch };
}

function changedFiles({root, primary}) {
  const base = git("-C", primary, "rev-parse", "HEAD").trim();
  const paths = new Set();
  for (const dir of [root, primary]) {
    const diff = git("-C", dir, "diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", base, "--");
    for (const path of diff.split("\0")) if (path) paths.add(path);
  }
  const added = git("-C", root, "ls-files", "-z", "--others", "--exclude-standard");
  for (const path of added.split("\0")) if (path) paths.add(path);
  return paths;
}

function readSource(path) {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > 262144 || realpathSync(path) !== path) return null;
    const bytes = readFileSync(path);
    return bytes.includes(0) ? null : bytes;
  } catch (err) {
    if (["ENOENT", "ENOTDIR", "EACCES", "ELOOP"].includes(err.code)) return null;
    throw err;
  }
}

export function workspaceSearch(query, limit, scope, view = checkout(), globalHits = null) {
  const { root, primary, branch } = view;
  const tokens = queryTokens(query);
  const expanded = queryTokens(expandQuery(query));
  const changes = globalHits ? changedFiles(view) : new Set(
    git("-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0")
  );
  const allowed = rel => rel && !skipPath(join(root, rel), homedir()) &&
    !skipPath(join(primary, rel), homedir());
  const ranked = [];
  const seen = new Set();
  for (const hit of globalHits ?? []) {
    if (!hit.path?.startsWith(primary + "/") && !hit.path?.startsWith(root + "/")) {
      ranked.push(hit);
      continue;
    }
    const rel = relative(hit.path.startsWith(primary + "/") ? primary : root, hit.path);
    if (!allowed(rel) || seen.has(rel) || changes.has(rel)) continue;
    const path = join(root, rel);
    const local = readSource(path);
    if (!local) continue;
    const original = readSource(hit.path);
    if (!original || !local.equals(original)) {
      changes.add(rel);
      continue;
    }
    seen.add(rel);
    ranked.push({ ...hit, path, title: hit.title?.replace(hit.path, path) });
  }

  const fresh = [];
  for (const rel of changes) {
    if (!allowed(rel) || !tokens.length) continue;
    const path = join(root, rel);
    if (![path, join(primary, rel)].some(p => p.toLowerCase().includes(scope.toLowerCase()))) continue;
    const text = readSource(path)?.toString("utf8");
    if (!text) continue;
    const body = text.toLowerCase();
    const matched = tokens.filter(t => body.includes(t));
    const terms = expanded.filter(t => body.includes(t));
    if (!terms.length) continue;
    const lines = text.split(/\r?\n/);
    const line = lines.findIndex(s => terms.some(t => s.toLowerCase().includes(t)));
    const coverage = matched.length / tokens.length;
    const hit = { path, line: line + 1, snippet: lines[line].trim().slice(0, 160), matched,
      contentCoverage: coverage, verdict: coverage >= 0.5 ? "STRONG" : "WEAK" };
    fresh.push({ hit, weight: (coverage + terms.length / expanded.length) * retrievalPenalty(path, query) });
  }
  fresh.sort((a,b) => b.weight - a.weight || a.hit.path.localeCompare(b.hit.path));
  // 只提升一个高置信变更，同等覆盖率优先本地。保留覆盖更完整的全局结果。
  if (fresh[0]?.hit.verdict === "STRONG" && fresh[0].weight >= 1) {
    const { hit } = fresh.shift();
    const at = ranked.findIndex(row => (row.contentCoverage ?? 0) <= hit.contentCoverage);
    ranked.splice(at < 0 ? ranked.length : at, 0, hit);
  }
  return { workspace: root, branch, results: [...ranked, ...fresh.map(row => row.hit)].slice(0, limit) };
}
