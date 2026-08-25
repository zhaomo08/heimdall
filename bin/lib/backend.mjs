// backend.mjs — 后端选择的唯一出处。
// 优先级和 kb-search.sh / kb-health.sh 保持一致：
//   $HEIMDALL_BACKEND > ~/.heimdall/config.json 的 "backend" > "graft"
import { loadConfig } from "./depth.mjs";

export function resolveBackend(env = process.env, cfg = null) {
  return env.HEIMDALL_BACKEND || (cfg ?? loadConfig()).backend || "graft";
}
