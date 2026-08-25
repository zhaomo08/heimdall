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

if [ "$MODE" != "--prepare" ]; then
  echo
  echo "下一步：$0 --prepare"
  exit 0
fi

# --prepare 从这里开始改动仓库
[ -z "$(git status --porcelain)" ] || { echo "工作区不干净，先提交或 stash"; exit 1; }

SHA=$(git rev-parse --short upstream/main)
BR="sync/upstream-$SHA"
git rev-parse --verify -q "$BR" >/dev/null && { echo "分支 $BR 已存在，先处理掉它"; exit 1; }

# main 只允许快进：有本地提交混进去就报错，绝不强推覆盖
git checkout main -q
git merge --ff-only upstream/main -q || { echo "main 无法快进（混入了本地提交？）"; git checkout develop -q; exit 1; }

git checkout -b "$BR" develop -q
echo "已建 ${BR}，开始合并 main…"
if git merge main --no-edit -q; then
  echo "✅ 自动合并成功，无冲突"
else
  echo "⚠️  有冲突，文件如下（解决后 git add + git commit）："
  git diff --name-only --diff-filter=U | sed 's/^/     /'
fi
cat <<TIP

验证清单（全过了再并回 develop）：
  node --test "tests/**/*.test.mjs"          # 必须全绿，尤其 graft-lite 契约那 8 个
  heimdall doctor                            # HEALTHY
  heimdall search "语音转写 生成字幕" -n 3   # 有 STRONG 结果
  git checkout develop && git merge $BR && git branch -d $BR
TIP
