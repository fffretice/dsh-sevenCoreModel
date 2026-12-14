#!/usr/bin/env bash
# 早检/每日维护用：重建她的历史索引（记忆Wiki P0）
#
# 做什么：
#   node scripts/build-history-index.mjs --quiet
#   → 读 ~/.dsh/sessions/... 会话日志 + memory-card-full/inbox + experience/diary/room/讲述（全部只读）
#   → 增量写 state/history-index.sqlite（索引本身只写这一个文件）
#   → 构建统计落 state/history-index-build.json
#   → 本脚本再把输出追加到 state/history-index-build.log（轮转到 .1）
#
# 纪律：
#   · 失败不阻塞早检 —— 本脚本永远 exit 0；失败只写日志/打印一行提示（旧索引继续可用）。
#   · 同一时间只跑一个构建：state/.locks/history-index-build.lock 目录锁，锁内写
#     pid（真正干活的 node 子进程）+ started（epoch 秒）。
#        - 拿不到锁：若锁里 node pid 还活着 → 跳过本轮；
#        - 锁超过 30 分钟（LOCK_TTL_SEC）→ 认为失效，清掉重跑；
#        - pid 文件缺失/进程不存在 → 清掉重跑。
#     这样 bridge 60s 超时 SIGKILL bash 后，即使 node 子进程短暂存活、trap 没跑，
#     锁也不会永久残留（下一次构建能自愈）。
#   · 只读生产数据：不碰 memory-card / rules / experience；索引重建前由 build 脚本自行备份旧库，
#     --rebuild 失败时 build 脚本会用临时副本自动回滚旧索引（本脚本失败时打印手动恢复命令兜底）。
#
# 用法：bash scripts/morning-history-index.sh [--rebuild 等额外参数透传]
set -u
cd "$(dirname "$0")/.." || exit 0

NODE="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE" ]; then
  for cand in /opt/homebrew/bin/node /usr/local/bin/node /opt/homebrew/opt/node@22/bin/node; do
    if [ -x "$cand" ]; then NODE="$cand"; break; fi
  done
fi
if [ -z "$NODE" ]; then
  echo "history-index: 找不到 node（跳过，不阻塞早检）"
  exit 0
fi

# DSH 注入的 NODE_USE_ENV_PROXY=1 会让 node 启动打实验特性告警；早检输出保持干净
unset NODE_USE_ENV_PROXY
# node:sqlite 的 ExperimentalWarning 会进 stderr：日志只留我们自己拼的行
export NODE_NO_WARNINGS=1

LOG="state/history-index-build.log"
LOCK_DIR="state/.locks"
LOCK="$LOCK_DIR/history-index-build.lock"
LOCK_TTL_SEC=1800 # 30 分钟
mkdir -p "$LOCK_DIR" 2>/dev/null || true

lock_started() { [ -f "$LOCK/started" ] && cat "$LOCK/started" 2>/dev/null || true; }
lock_pid() { [ -f "$LOCK/pid" ] && cat "$LOCK/pid" 2>/dev/null || true; }

# 拿锁成功返回 0；已有活构建/抢锁失败返回 1。
acquire_lock() {
  if [ -d "$LOCK" ]; then
    local age="" pid="" started=""
    started="$(lock_started)"
    pid="$(lock_pid)"
    case "$started" in
      '' | *[!0-9]*) age="" ;;
      *) age="$(( $(date +%s) - started ))" ;;
    esac
    if [ -n "$age" ] && [ "$age" -ge "$LOCK_TTL_SEC" ]; then
      echo "history-index: 旧锁超过 $((LOCK_TTL_SEC / 60)) 分钟（started=${started}），清掉重跑"
      rm -rf "$LOCK" 2>/dev/null || true
    elif [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      echo "history-index: 已有构建在跑（pid=${pid}，${LOCK}），跳过本轮"
      return 1
    else
      echo "history-index: 锁没有活进程（pid=${pid:-?}），清掉重跑"
      rm -rf "$LOCK" 2>/dev/null || true
    fi
  fi
  if ! mkdir "$LOCK" 2>/dev/null; then
    echo "history-index: 抢锁失败（别的构建刚抢到），跳过本轮"
    return 1
  fi
  echo "$$" >"$LOCK/pid" 2>/dev/null || true
  date +%s >"$LOCK/started" 2>/dev/null || true
  return 0
}

if ! acquire_lock; then
  exit 0
fi

OUT_FILE="$LOCK_DIR/history-index-build.out.$$"
NODE_PID=""
cleanup() {
  rm -f "$OUT_FILE" 2>/dev/null || true
  rm -rf "$LOCK" 2>/dev/null || true
}
# SIGTERM/SIGINT/HUP：先停 node 子进程再清锁，避免锁没了但构建还在写
on_signal() {
  if [ -n "${NODE_PID:-}" ]; then
    kill "$NODE_PID" 2>/dev/null || true
  fi
  cleanup
  exit 0
}
trap cleanup EXIT
trap on_signal INT TERM HUP

STAMP="$(date '+%Y-%m-%dT%H:%M:%S%z')"
# 后台起 node，并把「真正干活的 node pid」写进锁：
# bash 被 SIGKILL 后下一次能通过 kill -0 判断 node 是否还活着（锁不会永久残留）。
"$NODE" scripts/build-history-index.mjs --quiet "$@" >"$OUT_FILE" 2>&1 &
NODE_PID=$!
echo "$NODE_PID" >"$LOCK/pid" 2>/dev/null || true
date +%s >"$LOCK/started" 2>/dev/null || true
wait "$NODE_PID"
RC=$?
OUT="$(cat "$OUT_FILE" 2>/dev/null || true)"

# 日志轮转：>2MB 就挪成 .1（只留一份旧日志，避免无限增长）
if [ -f "$LOG" ] && [ "$(wc -c <"$LOG" 2>/dev/null || echo 0)" -gt 2097152 ]; then
  mv -f "$LOG" "$LOG.1" 2>/dev/null || true
fi
{
  echo "=== ${STAMP} rc=${RC}"
  printf '%s\n' "$OUT" | tail -n 20
} >>"$LOG" 2>/dev/null || true

if [ "$RC" -ne 0 ]; then
  echo "history-index: 构建失败（exit=${RC}，不阻塞早检；详见 ${LOG}，旧索引继续可用）"
  echo "history-index: --rebuild 失败 build 会自动回滚；如确认需要手动恢复：cp \"state/backups/history-index-<时间戳>/history-index.sqlite\" state/history-index.sqlite && chmod 600 state/history-index.sqlite"
  printf '%s\n' "$OUT" | tail -n 3
  exit 0
fi

# 成功：从统计 JSON 里挑一行摘要给早报（python/node 都可能不在 PATH 的特殊场景就算了）
SUMMARY="$(HISTORY_INDEX_BUILD_JSON=state/history-index-build.json "$NODE" -e '
try {
  const fs = require("node:fs");
  const r = JSON.parse(fs.readFileSync(process.env.HISTORY_INDEX_BUILD_JSON, "utf8"));
  const rows = r?.rows?.total ?? "?";
  const cov = r?.coverage || {};
  const raw = "ok=" + (r.ok === true ? "true" : "false") + " rows=" + rows +
    " " + (cov.minDay || "?") + "→" + (cov.maxDay || "?") +
    " tookMs=" + (r.tookMs ?? "?") +
    " errors=" + ((r.errors || []).length);
  process.stdout.write(raw);
} catch { process.stdout.write("统计缺失"); }
' 2>/dev/null || echo '统计缺失')"
echo "history-index: ${SUMMARY}（不阻塞早检）"
# 成功摘要也写进日志，方便事后对「每天到底重建成功没有」
echo "summary: ${SUMMARY}" >>"$LOG" 2>/dev/null || true
exit 0
