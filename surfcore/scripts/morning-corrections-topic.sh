#!/usr/bin/env bash
# 早检用：生成/更新她的「我犯过的错」主题页（P2）
#
# 做什么：
#   node scripts/build-corrections-topic.mjs
#   → 读 ~/SurfCore/state/experience/records.jsonl 的负向反馈 + 日记/房间/叙事自述（只读）
#   → 写 <memory>/topics/我犯过的错.md、在 _index.md 补/更新一行（改前备份到 state/backups/）
#   → 统计 JSON 落 state/corrections-topic-last.json（早报可直接引用）
#
# 纪律：只读生成，失败不阻塞早检——本脚本永远 exit 0，输出最后一行是「主题数/事件数/覆盖日期」。
# 用法：bash scripts/morning-corrections-topic.sh [--json 等额外参数透传]
set -u
cd "$(dirname "$0")/.." || exit 0

NODE="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE" ]; then
  for cand in /opt/homebrew/bin/node /usr/local/bin/node /opt/homebrew/opt/node@22/bin/node; do
    if [ -x "$cand" ]; then NODE="$cand"; break; fi
  done
fi
if [ -z "$NODE" ]; then
  echo "corrections-topic: 找不到 node（跳过，不阻塞早检）"
  exit 0
fi

# DSH 注入的 NODE_USE_ENV_PROXY=1 会让 node 启动打实验特性告警；早检输出保持干净
unset NODE_USE_ENV_PROXY

OUT="$("$NODE" scripts/build-corrections-topic.mjs --stats-out state/corrections-topic-last.json "$@" 2>&1)"
RC=$?
printf '%s\n' "$OUT" | tail -n 8
if [ "$RC" -ne 0 ]; then
  echo "corrections-topic: 生成失败（exit=${RC}，不阻塞早检；详见上面输出）"
fi
exit 0
