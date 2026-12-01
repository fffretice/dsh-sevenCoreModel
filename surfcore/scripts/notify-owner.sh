#!/bin/bash
# 给管理员推 QQ 私聊（文字 / 图片）。用法：
#   notify-owner.sh "文字内容"
#   notify-owner.sh "文字内容" /path/to/image.png
#
# 失败时不丢消息：写进 state/assistant-outbox.jsonl，下一轮自检可以重试。
set -uo pipefail
MSG="$1"
# 助手发给管理员的话，一律带【助手】前缀（管理员 2026-10-29 定的规矩）
case "$MSG" in
  【助手】*|[助手]*) ;;
  *) MSG="【助手】$MSG" ;;
esac
IMG="${2:-}"
LOG=/Users/{{USER}}/SurfCore/state/assistant-notify.log
OUTBOX=/Users/{{USER}}/SurfCore/state/assistant-outbox.jsonl
CT=$(/opt/homebrew/bin/python3.12 -c 'import json;print(json.load(open("/Users/{{USER}}/SurfCore/config.json",encoding="utf-8"))["snowluma"]["accessToken"])')
OWNER=1000000001

OUT=$(/opt/homebrew/bin/python3.12 - "$MSG" "$IMG" "$CT" "$OWNER" <<'PY'
import base64, json, sys, urllib.request
msg, img, token, owner = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
segs = [{"type": "text", "data": {"text": msg}}]
if img:
    with open(img, "rb") as f:
        b64 = base64.b64encode(f.read()).decode()
    segs.append({"type": "image", "data": {"file": "base64://" + b64}})
req = urllib.request.Request(
    "http://127.0.0.1:3000/send_private_msg",
    data=json.dumps({"user_id": int(owner), "message": segs}).encode(),
    headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    method="POST",
)
print(urllib.request.urlopen(req, timeout=30).read().decode()[:120])
PY
)
STATUS=$?
ONE_LINE=$(printf '%s' "$MSG" | tr '\n' ' ' | cut -c1-100)

if [ "$STATUS" -eq 0 ]; then
  printf '%s\tok\t%s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$ONE_LINE" >> "$LOG" 2>/dev/null || true
  printf '%s\n' "$OUT"
else
  printf '%s\tfail\t%s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$ONE_LINE" >> "$LOG" 2>/dev/null || true
  /opt/homebrew/bin/python3.12 - "$MSG" <<'PY'
import json, sys, time
p = '/Users/{{USER}}/SurfCore/state/assistant-outbox.jsonl'
with open(p, 'a', encoding='utf-8') as f:
    f.write(json.dumps({'at': time.strftime('%Y-%m-%d %H:%M:%S'), 'text': sys.argv[1]}, ensure_ascii=False) + '\n')
PY
  # QQ 发送失败 → 独立于 QQ 的本地告警（2026-11-13 阶段0）
  if [ -x /Users/{{USER}}/SurfCore/scripts/qq-exit/alert.mjs ]; then
    /opt/homebrew/bin/node /Users/{{USER}}/SurfCore/scripts/qq-exit/alert.mjs --title "QQ 告警发送失败" --level p0 --message "$MSG" >/dev/null 2>&1 || true
  fi
  printf '%s\n' "$OUT" >&2
  exit "$STATUS"
fi
