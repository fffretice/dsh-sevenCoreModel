#!/bin/bash
# 给管理员推 QQ 私聊（文字 / 图片）。用法：
#   notify-owner.sh "文字内容"
#   notify-owner.sh "文字内容" /path/to/image.png
#   notify-owner.sh --flush-outbox [--max-age-hours N] [--limit N] [--quiet]
#
# 失败时不丢消息：写进 state/assistant-outbox.jsonl，下一轮自检可以重试。
# 2026-12-14（审计 F3 整改）：补上「重试」——
#   · 本脚本每次成功发送后，会异步安全补发 outbox（最多 3 条/次、超过 24h 的过期不补发、flock 防重复）；
#   · 也可以显式跑 `notify-owner.sh --flush-outbox`（幂等；定时任务/自检/runbook 都可调）。
# 默认路径/OWNER 与旧版完全一致；可用 NOTIFY_* 环境变量覆盖（仅测试/多实例用）。
set -uo pipefail

BASE=/Users/{{USER}}/SurfCore
STATE_DIR="${NOTIFY_STATE_DIR:-$BASE/state}"
LOG="${NOTIFY_LOG:-$STATE_DIR/assistant-notify.log}"
OUTBOX="${NOTIFY_OUTBOX:-$STATE_DIR/assistant-outbox.jsonl}"
CONFIG_FILE="${NOTIFY_CONFIG:-$BASE/config.json}"
OWNER="${NOTIFY_OWNER:-1000000001}"
HTTP_URL="${NOTIFY_HTTP_URL:-http://127.0.0.1:3000}"
ALERT_SCRIPT="${NOTIFY_ALERT_SCRIPT:-$BASE/scripts/qq-exit/alert.mjs}"

# ── 安全补发 outbox（2026-12-14）───────────────────────────────────────────
# 规则：
#   · 成功删行、失败保留、过期丢弃（不把 10 天前的旧告警当新闻再发）；坏行丢弃并留痕；
#   · 同一时刻只允许一路补发（flock，拿不到锁静默跳过）；每次最多发 NOTIFY_OUTBOX_LIMIT（默认 3）条；
#   · 补发文本统一「【助手】【补发】…」；超过 NOTIFY_OUTBOX_MAX_AGE_H（默认 24h）或时间不可解析的不发送，
#     写一行 `[outbox-expired]` 到 notify 日志后移除（原文截断，可审计；以 `[` 开头，
#     不会被「今天已报几条」的 `grep -c "^$(date +%F)"` 误算成已发送）；
#   · 只动 state 下的 outbox / notify 日志 / 两个锁文件；不碰配置、不重启任何服务。
# 退出码：0=没有发送失败（空/过期/跳过都算 0）；1=有补发失败（对应条目已保留）。
if [ "${1:-}" = "--flush-outbox" ]; then
  shift
  exec /opt/homebrew/bin/python3.12 - "$@" <<'PY'
import fcntl, json, os, sys, time
from datetime import datetime
from urllib.request import Request, urlopen

args = sys.argv[1:]


def arg_value(name, default=None):
    if name in args:
        i = args.index(name)
        return args[i + 1] if i + 1 < len(args) else None
    return default


def env_or(name, default):
    v = os.environ.get(name)
    return v if v not in (None, '') else default


def parse_pos_float(v, default):
    try:
        n = float(v)
        return n if n >= 0 else default
    except Exception:
        return default


def parse_pos_int(v, default):
    try:
        n = int(float(v))
        return n if n >= 1 else default
    except Exception:
        return default


base = '/Users/{{USER}}/SurfCore'
state_dir = env_or('NOTIFY_STATE_DIR', os.path.join(base, 'state'))
outbox = env_or('NOTIFY_OUTBOX', os.path.join(state_dir, 'assistant-outbox.jsonl'))
log_path = env_or('NOTIFY_LOG', os.path.join(state_dir, 'assistant-notify.log'))
config_path = env_or('NOTIFY_CONFIG', os.path.join(base, 'config.json'))
owner = env_or('NOTIFY_OWNER', '1000000001')
http_base = env_or('NOTIFY_HTTP_URL', 'http://127.0.0.1:3000').rstrip('/')
max_age_h = parse_pos_float(arg_value('--max-age-hours', os.environ.get('NOTIFY_OUTBOX_MAX_AGE_H', '24')), 24.0)
limit = parse_pos_int(arg_value('--limit', os.environ.get('NOTIFY_OUTBOX_LIMIT', '3')), 3)
quiet = '--quiet' in args


def say(msg):
    if not quiet:
        print(msg)


def log_line(status, text):
    one = str(text or '').replace('\n', ' ')[:100]
    try:
        os.makedirs(os.path.dirname(log_path), exist_ok=True)
        with open(log_path, 'a', encoding='utf-8') as f:
            f.write('%s\t%s\t%s\n' % (time.strftime('%Y-%m-%d %H:%M:%S'), status, one))
    except Exception:
        pass


def log_expired(why, text):
    # 过期/坏行不是「发给管理员的消息」：不走日期开头的 TSV，避免被「今天已报几条」计数误算；
    # 但仍留在 notify 日志里可审计（以 [outbox-expired] 开头，排查时一眼能认出来）。
    one = str(text or '').replace('\n', ' ')[:100]
    try:
        os.makedirs(os.path.dirname(log_path), exist_ok=True)
        with open(log_path, 'a', encoding='utf-8') as f:
            f.write('[outbox-expired] %s\t【助手】【补发过期】%s：%s\n' % (time.strftime('%Y-%m-%d %H:%M:%S'), why, one))
    except Exception:
        pass


if not os.path.exists(outbox) or os.path.getsize(outbox) == 0:
    say('outbox 空：无需补发')
    sys.exit(0)

# 配置读不到/读坏时不发送也不删条目（等修好再补发），避免把待发告警丢掉。
try:
    with open(config_path, encoding='utf-8') as f:
        cfg = json.load(f)
    token = str((cfg.get('snowluma') or {}).get('accessToken') or '')
except Exception as e:
    say('outbox 补发跳过：读配置失败：%s' % str(e)[:120])
    sys.exit(0)

os.makedirs(state_dir, exist_ok=True)
# 1) 全局补发锁：拿不到就说明另一路正在补发，静默跳过（防两个进程同时发同一条）。
flush_lock = open(os.path.join(state_dir, 'assistant-outbox.flush.lock'), 'a+')
try:
    fcntl.flock(flush_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    say('outbox 补发跳过：另一路正在补发')
    sys.exit(0)

lock_path = os.path.join(state_dir, 'assistant-outbox.lock')


def rewrite_without(targets):
    """按原始行精确移除 targets（各移除一次）；拿短锁 + 原子替换，保留并发新 append 的行。"""
    targets = [t for t in targets if t]
    if not targets:
        return 0
    with open(lock_path, 'a+') as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        try:
            with open(outbox, encoding='utf-8') as f:
                remaining = f.readlines()
            removed = 0
            for t in targets:
                try:
                    remaining.remove(t)
                    removed += 1
                except ValueError:
                    pass
            if removed:
                tmp = '%s.%s.tmp' % (outbox, os.getpid())
                with open(tmp, 'w', encoding='utf-8') as f:
                    f.writelines(remaining)
                try:
                    os.chmod(tmp, 0o600)
                except Exception:
                    pass
                os.replace(tmp, outbox)
            return removed
        finally:
            fcntl.flock(lk, fcntl.LOCK_UN)


with open(outbox, encoding='utf-8') as f:
    raw_lines = [ln for ln in f.readlines() if ln.strip()]

now_dt = datetime.now()
expired = 0
expired_lines = []
candidates = []
for raw in raw_lines:
    try:
        obj = json.loads(raw)
    except Exception:
        expired += 1
        expired_lines.append(raw)
        log_expired('坏行已丢弃（非 JSON）', raw.strip()[:80])
        continue
    at_s = str(obj.get('at', ''))
    text = str(obj.get('text', ''))
    try:
        age_h = (now_dt - datetime.strptime(at_s, '%Y-%m-%d %H:%M:%S')).total_seconds() / 3600.0
    except Exception:
        age_h = None
    if age_h is None or age_h > max_age_h:
        expired += 1
        expired_lines.append(raw)
        why = '时间不可解析' if age_h is None else '%.1fh > %gh' % (age_h, max_age_h)
        log_expired(why, text[:90])
        continue
    candidates.append({'raw': raw, 'text': text, 'ageH': age_h})

# 过期行先清掉（不发送），再按文件顺序发未过期的；每次最多 limit 条。
rewrite_without(expired_lines)

sent = 0
failed = 0
attempted = 0
for item in candidates:
    if attempted >= limit:
        say('达到本轮上限 %d 条，剩余留待下次' % limit)
        break
    attempted += 1
    t = item['text'].strip()
    for p in ('【助手】', '[助手]'):
        if t.startswith(p):
            t = t[len(p):]
            break
    resend = '【助手】【补发】' + t
    payload = {'user_id': int(owner), 'message': [{'type': 'text', 'data': {'text': resend}}]}
    req = Request(
        http_base + '/send_private_msg',
        data=json.dumps(payload).encode('utf-8'),
        headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'},
        method='POST',
    )
    ok = False
    err = ''
    try:
        with urlopen(req, timeout=30) as r:
            r.read()
            ok = True
    except Exception as e:
        err = str(e)[:120]
    if ok:
        # 成功立刻单独删这一行（即使后面进程被杀，已发条目也不会重复）。
        rewrite_without([item['raw']])
        sent += 1
        log_line('ok', '【助手】【补发】' + t)
        say('补发成功：%s' % t[:60])
    else:
        # 失败保留原行，下次再试。
        failed += 1
        log_line('fail', '【助手】【补发】' + t)
        say('补发失败（保留）：%s — %s' % (t[:60], err))

say('outbox 补发完成：sent=%d failed=%d expired=%d' % (sent, failed, expired))
sys.exit(1 if failed else 0)
PY
fi

MSG="$1"
# 助手发给管理员的话，一律带【助手】前缀（管理员 2026-10-29 定的规矩）
case "$MSG" in
  【助手】*|[助手]*) ;;
  *) MSG="【助手】$MSG" ;;
esac
IMG="${2:-}"
CT=$(/opt/homebrew/bin/python3.12 -c 'import json,sys;print(json.load(open(sys.argv[1],encoding="utf-8"))["snowluma"]["accessToken"])' "$CONFIG_FILE")

OUT=$(/opt/homebrew/bin/python3.12 - "$MSG" "$IMG" "$CT" "$OWNER" "$HTTP_URL" <<'PY'
import base64, json, sys, urllib.request
msg, img, token, owner, http_base = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5].rstrip('/')
segs = [{"type": "text", "data": {"text": msg}}]
if img:
    with open(img, "rb") as f:
        b64 = base64.b64encode(f.read()).decode()
    segs.append({"type": "image", "data": {"file": "base64://" + b64}})
req = urllib.request.Request(
    http_base + "/send_private_msg",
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
  # 主消息已发成功：若 outbox 还有待补发条目，异步安全补发（不阻塞/不拖垮调用方；
  # 最多 3 条、24h 过期、flock 防重复；失败不影响本次退出码）。可用 NOTIFY_NO_AUTOFLUSH=1 关闭。
  if [ "${NOTIFY_NO_AUTOFLUSH:-0}" != "1" ] && [ -s "$OUTBOX" ]; then
    nohup "$0" --flush-outbox --quiet >/dev/null 2>&1 &
  fi
  printf '%s\n' "$OUT"
else
  printf '%s\tfail\t%s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$ONE_LINE" >> "$LOG" 2>/dev/null || true
  # 追加 outbox 时与 flush 的「读-删-写」共用一把短锁，避免并发时互相覆盖/丢行。
  /opt/homebrew/bin/python3.12 - "$OUTBOX" "$MSG" <<'PY'
import fcntl, json, os, sys, time
p, msg = sys.argv[1], sys.argv[2]
os.makedirs(os.path.dirname(p), exist_ok=True)
lock = open(os.path.join(os.path.dirname(p), 'assistant-outbox.lock'), 'a+')
with lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    with open(p, 'a', encoding='utf-8') as f:
        f.write(json.dumps({'at': time.strftime('%Y-%m-%d %H:%M:%S'), 'text': msg}, ensure_ascii=False) + '\n')
    try:
        os.chmod(p, 0o600)
    except Exception:
        pass
PY
  # QQ 发送失败 → 独立于 QQ 的本地告警（2026-11-13 阶段0）
  if [ -x "$ALERT_SCRIPT" ]; then
    /opt/homebrew/bin/node "$ALERT_SCRIPT" --title "QQ 告警发送失败" --level p0 --message "$MSG" >/dev/null 2>&1 || true
  fi
  printf '%s\n' "$OUT" >&2
  exit "$STATUS"
fi
