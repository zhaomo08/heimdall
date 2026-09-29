#!/usr/bin/env bash
# rotate-log.sh — reconciler 日志轮转（copytruncate）。由 launchd com.heimdall.logrotate 每天跑。
#
# launchd 以 O_APPEND 打开 StandardOutPath，所以原地截断安全：daemon 不用重启，
# 下一行从文件头写，不会留稀疏空洞（2026-09-30 实测）。
# ponytail: 压缩和截断之间写入的几行会丢，日志只是运行记录，可接受。
set -eu
LOG="${1:-$HOME/.heimdall/logs/reconciler.log}"
MAX_BYTES="${MAX_BYTES:-5242880}"   # 超过 5MB 才轮转
KEEP="${KEEP:-3}"                   # 保留 .1.gz ~ .KEEP.gz

[ -f "$LOG" ] || exit 0
[ "$(stat -f%z "$LOG")" -gt "$MAX_BYTES" ] || exit 0

rm -f "$LOG.$KEEP.gz"
for ((i = KEEP - 1; i >= 1; i--)); do
	[ -f "$LOG.$i.gz" ] && mv "$LOG.$i.gz" "$LOG.$((i + 1)).gz"
done
gzip -c "$LOG" > "$LOG.1.gz"
: > "$LOG"
