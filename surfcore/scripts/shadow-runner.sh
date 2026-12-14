#!/bin/bash
# 每小时 shadow 统一入口（2026-11-10）：L1 v1/v2 + pushcount + conflict + rest，只写 state、不注入、不改 bridge。
# 由 launchd com.fretice.shadows 每 15 分钟调用；单个脚本失败不影响其它脚本。
set -u
cd "$(dirname "$0")/.." || exit 1
NODE=/opt/homebrew/opt/node@22/bin/node
LOG=state/shadow-runner.log
# 轻量日志轮转（2026-12-15，task-25）：之前只追加不轮转（实测 12.8MB / 17 万行，含私聊原文）。
# 规则：本次运行开始前量一次大小，>5MB 才轮转；保留 .1 + .2 两份（旧的 .1 → .2，当前 → .1，再开新日志）。
# 不依赖 logrotate/cron，launchd 每 15 分钟重跑本脚本即可生效；阈值可用 SHADOW_RUNNER_LOG_MAX_BYTES 覆盖（测试/排查用）。
LOG_MAX_BYTES=${SHADOW_RUNNER_LOG_MAX_BYTES:-5242880}
rotate_log() {
  [ -f "$LOG" ] || return 0
  local size
  size=$(wc -c < "$LOG" 2>/dev/null | tr -d ' ') || return 0
  [ "${size:-0}" -gt "$LOG_MAX_BYTES" ] || return 0
  rm -f "$LOG.2"
  [ -f "$LOG.1" ] && mv -f "$LOG.1" "$LOG.2"
  mv -f "$LOG" "$LOG.1"
  : > "$LOG"
}
mkdir -p state
rotate_log
{
  echo "=== $(date '+%Y-%m-%d %H:%M:%S') shadow-runner start ==="
  for cmd in \
    "scripts/l1-shadow.mjs" \
    "scripts/l1-shadow.mjs --engine v2" \
    "scripts/pushcount-shadow.mjs" \
    "scripts/memory-conflict-shadow.mjs --apply" \
    "scripts/rest-replay-shadow.mjs --apply" \
    "scripts/precheck-shadow.mjs --apply" \
    "scripts/handoff-shadow.mjs --apply" \
    "scripts/writeback-shadow.mjs --incremental --apply"; do
    echo "--- $cmd"
    "$NODE" $cmd 2>&1 | tail -6 || echo "[shadow-runner] $cmd 失败（继续）"
  done
  echo "=== $(date '+%Y-%m-%d %H:%M:%S') shadow-runner done ==="
} >> "$LOG" 2>&1
