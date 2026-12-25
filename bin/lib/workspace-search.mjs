// 在当前 Git checkout 上核实文件，包含尚未提交的源码。
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { skipPath } from "./reconcile.mjs";
import { queryTokens } from "./kb-store.mjs";

export function checkout() {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 << 20, stdio: ["ignore", "pipe", "pipe"] });
  const root = git("rev-parse", "--show-toplevel").trimEnd();
  const primary = git("worktree", "list", "--porcelain", "-z").split("\0")[0].slice(9);
  const branch = git("branch", "--show-current").trim() || git("rev-parse", "--short", "HEAD").trim();
  return { root, primary, branch };
}

export function workspaceSearch(query, limit, scope, view = checkout()) {
  const {root, primary, branch} = view;
  const tokens = queryTokens(query);
  const hits = [];
  const files = execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {encoding: "utf8", maxBuffer: 32 << 20});
  for (const rel of new Set(files.split("\0"))) {
    const path = join(root, rel);
    if (!rel || !tokens.length || !path.toLowerCase().includes(scope.toLowerCase()) ||
        skipPath(path, homedir()) || skipPath(join(primary, rel), homedir())) continue;
    try {
      const st = lstatSync(path);
      if (!st.isFile() || st.size > 262144 || realpathSync(path) !== path) continue;
      const bytes = readFileSync(path);
      if (bytes.includes(0)) continue;
      const lines = bytes.toString("utf8").split(/\r?\n/);
      const body = lines.join("\n").toLowerCase();
      const matched = tokens.filter(t => body.includes(t));
      if (!matched.length) continue;
      const line = lines.findIndex(s => matched.some(t => s.toLowerCase().includes(t)));
      const coverage = matched.length / tokens.length;
      hits.push({ path, line: line + 1, snippet: lines[line].trim().slice(0, 160), matched,
        contentCoverage: coverage, verdict: coverage >= 0.5 ? "STRONG" : "WEAK" });
    } catch (err) {
      if (!["ENOENT", "ENOTDIR", "EACCES"].includes(err.code)) throw err;
    }
  }
  hits.sort((a,b) => b.contentCoverage - a.contentCoverage || a.path.localeCompare(b.path));
  return { workspace: root, branch, results: hits.slice(0, limit) };
}
