import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { matchRoot } from "./depth.mjs";
import { isCredentialPath, skipPath } from "./reconcile.mjs";

// 只信任编辑工具输入中的文件字段，响应、正文和 cwd 不能成为独立提示。
export function editPaths(raw) {
  let event;
  try { event = JSON.parse(raw); } catch { return []; }
  if (!event || event.is_error || event.tool_response?.is_error || event.success === false) return [];
  const tool = (event.tool_name ?? event.toolName ?? "").toString().toLowerCase();
  const input = event.tool_input ?? event.toolInput ?? event.input ?? event;
  const cwd = typeof event.cwd === "string" ? event.cwd : process.cwd();
  const paths = new Set();
  const add = path => {
    if (typeof path !== "string" || !path.trim() || path.includes("\0")) return;
    paths.add(path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(cwd, path));
  };
  if (!tool || ["write", "edit", "multiedit", "write_file", "edit_file", "hashline_edit"].includes(tool)) {
    add(input?.file_path ?? input?.filePath ?? input?.path ?? input?.target_file ?? input?.targetFile ?? input?.TargetFile);
  }
  if (!tool || tool === "apply_patch") {
    const patch = typeof input === "string" ? input : input?.patch ?? input?.command ?? input?.input;
    if (typeof patch === "string") {
      for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) add(match[1]);
    }
  }
  return [...paths];
}

export function acceptsHint(path, config, directory = false) {
  const roots = config.watch_roots?.length ? config.watch_roots : Object.keys(config.roots ?? {});
  if (!roots.length) return !isCredentialPath(path);
  if (!path.startsWith("/") || resolve(path) !== path || skipPath(path, homedir(), config)) return false;
  if (!roots.some(root => matchRoot(root, path))) return false;
  // 删除事件可以指向缺失路径。沿父目录检查，防止通过软链读到根目录之外。
  for (let p = path; p !== dirname(p); p = dirname(p)) {
    try {
      const st = lstatSync(p);
      if (p === path && !(directory ? st.isDirectory() : st.isFile())) return false;
      return !st.isSymbolicLink() && realpathSync(p) === p;
    } catch (err) {
      if (err.code !== "ENOENT") return false;
    }
  }
  return false;
}
