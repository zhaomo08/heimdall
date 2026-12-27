import { createHash } from "node:crypto";
import { relative, join } from "node:path";
import { loadConfig, watchRoots } from "./depth.mjs";
import { acceptsHint } from "./edit-events.mjs";
import { checkout, workspaceSearch } from "./workspace-search.mjs";

// 前置 Hook 只接收已复核的定位信息，不传源码、历史事实或命令。
export function codeContext(query, retrieve, { relativeToCwd = false } = {}) {
  const config = loadConfig();
  if (!watchRoots(config).length) return { results: [] };
  let view;
  try { view = checkout(); } catch { return { results: [] }; }
  const { primary, root } = view;
  if (!acceptsHint(primary, config, true)) return { results: [] };
  const hits = retrieve(query);
  const ranked = root === primary ? hits : workspaceSearch(query, 8, "", view, hits).results;
  const prefix = process.cwd() + "/";
  const results = [];
  const seen = new Set();
  for (const hit of ranked) {
    const path = hit.path;
    if (hit.verdict !== "STRONG" || !path || seen.has(path)) continue;
    const mapped = path.startsWith(root + "/") ? join(primary, relative(root, path)) : path;
    if (!acceptsHint(mapped, config)) continue;
    const line = hit.line ?? Number(hit.title?.match(/:(\d+)$/)?.[1]);
    // 只缩短调用目录下的路径。父目录及其他仓库继续返回绝对路径。
    const display = relativeToCwd && path.startsWith(prefix) ? "./" + path.slice(prefix.length) : path;
    results.push({ path: display, line: Number.isSafeInteger(line) && line > 0 ? line : undefined, verdict: "STRONG" });
    seen.add(path);
    if (results.length === 2) break;
  }
  return { repositoryId: createHash("sha256").update(primary).digest("hex").slice(0,16), results };
}
