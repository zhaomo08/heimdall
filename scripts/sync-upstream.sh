#!/usr/bin/env bash
# sync-upstream.sh — 跟进上游 ArihantDeva/heimdall，但不让它覆盖本地改动。
#
# 分支约定：
#   main     纯镜像 upstream/main，只快进，不放任何本地提交
#   develop  本地二开，唯一的开发分支
#   sync/*   临时合并分支，冲突在这里解决，验过了再并回 develop
#
#   sync-upstream.sh            看落后多少、哪些本地补丁会被波及（只读）
#   sync-upstream.sh --prepare  快进 main，拉 sync/ 分支并把 main 合进去
set -euo pipefail
cd "$(dirname "$0")/.."

MODE="${1:-check}"
git rev-parse --verify -q develop >/dev/null || { echo "缺 develop 分支"; exit 1; }

git fetch upstream --tags --quiet
BASE=$(git merge-base develop upstream/main)
BEHIND=$(git rev-list --count "$BASE"..upstream/main)

# 本地补丁清单从 git 现算，不维护手写列表——加了新补丁自动进这份报告。
MINE=$(git diff --name-only "$BASE" develop | grep -v '^develop\.md$' || true)

echo "上游 $(git log --oneline -1 upstream/main)"
echo "本地 $(git log --oneline -1 develop)"
echo "落后 $BEHIND 个提交"
[ "$BEHIND" -eq 0 ] && { echo "已是最新。"; exit 0; }

echo
echo "── 本地补丁 vs 上游改动 ──"
CLASH=0
while read -r f; do
  [ -z "$f" ] && continue
  if ! git cat-file -e "upstream/main:$f" 2>/dev/null; then
    if git cat-file -e "$BASE:$f" 2>/dev/null; then
      printf "  ⚠ %-34s 上游删掉了这个文件，本地补丁悬空\n" "$f"; CLASH=$((CLASH+1))
    else
      printf "  ✓ %-34s 本地新增，上游没有，不会冲突\n" "$f"
    fi
    continue
  fi
  N=$(git diff --numstat "$BASE" upstream/main -- "$f" | awk '{print $1"+/"$2"-"}')
  if [ -n "$N" ]; then
    printf "  ⚠ %-34s 上游改了 %s\n" "$f" "$N"; CLASH=$((CLASH+1))
  else
    printf "  ✓ %-34s 上游未动\n" "$f"
  fi
done <<< "$MINE"
echo "  共 $CLASH 处需人工确认"

# 只值得 cherry-pick 的：改了两边共用核心的提交（语义层/graft 本机不用）。
# merge-base 不会因 cherry-pick 前移，所以用 -x 留下的 "cherry picked from" 去掉已挑过的。
CORE=(bin/heimdall-reconciler.mjs bin/lib/journal.mjs bin/lib/reconcile.mjs
      bin/lib/extract.mjs bin/lib/lock.mjs bin/lib/hints.mjs bin/kb-health.sh)
PICKED=$(git log develop --format=%b | awk '/cherry picked from commit/{print $NF}' | tr -d ')')
# 评估过、决定不挑的（2026-11-04）：测试隔离依赖未挑的 setup 改动；Pi session 事实抽取；--kind/journal v4
PICKED+=$'\n'"$(printf '%s\n' 7831c7d208c259f6c07d2d6c66bd14a2c7caa924 53a02059fa455415432579570e1c2cf9499f3a6c 67c1e66344baeaa8e4d6024314afb63bf342a858 )"
echo
echo "── 改了共用核心、尚未挑过的上游提交（候选 cherry-pick）──"
git log --format='%H %ad %s' --date=short --no-merges "$BASE"..upstream/main -- "${CORE[@]}" |
  while read -r sha rest; do
    grep -qx "$sha" <<< "$PICKED" || echo "  ${sha:0:7} $rest"
  done

if [ "$MODE" != "--prepare" ]; then
  echo
  echo "按 develop.md「跟上游同步」：逐个 git cherry-pick -x <sha>；--prepare（整体合并）一般不用"
  exit 0
fi

# --prepare 从这里开始改动仓库
[ -z "$(git status --porcelain)" ] || { echo "工作区不干净，先提交或 stash"; exit 1; }

SHA=$(git rev-parse --short upstream/main)
BR="sync/upstream-$SHA"
git rev-parse --verify -q "$BR" >/dev/null && { echo "分支 $BR 已存在，先处理掉它"; exit 1; }

# main 只允许快进：有本地提交混进去就报错，绝不强推覆盖
# 用 fetch 快进 main，不切走当前分支
git fetch -q . upstream/main:main || { echo "main 无法快进（混入了本地提交？）"; exit 1; }

# 合并放到独立 worktree：本目录是 MCP / daemon 正在跑的代码，在这里切分支、
# 留冲突标记，现役检索当场就坏。也不能放 ~/AI、~/Code 下：那是 daemon 的
# 监听根，整份代码会被索引进来、删掉后再撤一遍（0.12.4 同步时踩过）。
WT="${TMPDIR:-/tmp}/heimdall-sync"
[ -e "$WT" ] && { echo "$WT 已存在，先处理掉它"; exit 1; }
git worktree add -q -b "$BR" "$WT" develop
ln -s "$PWD/node_modules" "$WT/node_modules" 2>/dev/null || true
echo "已建 ${BR}（worktree: ${WT}），开始合并 main…"
if git -C "$WT" merge main --no-edit -q; then
  echo "✅ 自动合并成功，无冲突"
else
  echo "⚠️  有冲突，文件如下（在 $WT 里解决后 git add + git commit）："
  git -C "$WT" diff --name-only --diff-filter=U | sed 's/^/     /'
fi
cat <<TIP

验证清单（在 $WT 里跑，全过了再并回 develop）：
  node --test tests/                         # 上游测试写死 /usr/bin/python3，本机失败先排除环境原因
  HEIMDALL_BACKEND=sqlite node bin/heimdall.js doctor                        # HEALTHY
  HEIMDALL_BACKEND=sqlite node bin/heimdall.js search "语音转写 生成字幕" -n 3   # 有 STRONG
  insert 一条 → search 读回来 → graft delete <id>                             # 写入不丢
  cd $PWD && git merge $BR && git worktree remove $WT && git branch -d $BR
  launchctl kickstart -k gui/\$(id -u)/com.heimdall.reconciler             # daemon 换新代码
TIP
