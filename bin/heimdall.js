#!/usr/bin/env node
// heimdall.js — npm CLI entrypoint. Wraps the repo's bin/ scripts; wraps, does
// not rewrite. Subcommands: init, daemon, reconcile, verify, depth, hint, search, insert, doctor.
import { main } from "./lib/cli-main.mjs";

function finish(code) {
  // ONNX Runtime 需要在事件循环自然结束时释放原生线程。
  if (process.argv[2] === "vector-index") process.exitCode = code;
  else process.exit(code);
}

main(process.argv.slice(2)).then(
  finish,
  (err) => {
    console.error(String(err && err.message || err));
    finish(1);
  },
);
