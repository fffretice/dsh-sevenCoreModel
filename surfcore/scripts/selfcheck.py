#!/usr/bin/env python3
"""助手定时自检：新指令 + 服务健康 + 距上次自检多久。
输出人读摘要，并把结构化结果写到 state/selfcheck-last.json。
"""
import json, os, shutil, subprocess, sys, time, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE = os.path.join(ROOT, "state")
INBOX = os.path.join(STATE, "assistant-inbox.jsonl")
CURSOR = os.path.join(STATE, "assistant-inbox-cursor.json")
OUT = os.path.join(STATE, "selfcheck-last.json")
FEATURE_HEALTH = os.path.join(ROOT, "scripts", "feature-health.mjs")


def read_json(path, fallback):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return fallback


def http_code(url, token=None, timeout=4, method="GET", body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("x-console-token", token)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "ignore")
    except Exception as e:
        return 0, str(e)


def find_node():
    """找 node（PM 的 shell PATH 不一定包含 Homebrew，launchd 下 PATH 更短）。"""
    found = shutil.which("node")
    if found:
        return found
    for cand in ("/opt/homebrew/bin/node", "/usr/local/bin/node", "/opt/homebrew/opt/node@22/bin/node"):
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return ""


def _feature_health_counts():
    """读 feature-health 自己落的 state/feature-health.json，拿结构化计数（只读；失败返回 None）。

    selfcheck 的 stdout 只保留一行汇总，JSON 里只塞 ok/code/line 会让「有 FAIL」变成
    ok:false 一句话（2026-11-25 复审 P2：FAIL 不升级、静默失效靠人看日志）。
    这里把计数/failIds 一并带进 selfcheck-last.json，并让 stdout 多打一行明确告警。
    """
    try:
        data = read_json(os.path.join(STATE, "feature-health.json"), {}) or {}
        summary = data.get("summary") or {}
        return {
            "pass": int(summary.get("pass") or 0),
            "warn": int(summary.get("warn") or 0),
            "fail": int(summary.get("fail") or 0),
            "failIds": [str(x) for x in (summary.get("failIds") or [])],
            "persistWarn": bool(summary.get("persistWarn")),
        }
    except Exception:
        return None


def run_feature_health():
    """追加「功能体检」（2026-11-25）：除了服务存活，验每个功能到底能不能用。

    轻耦合：逻辑在独立脚本 scripts/feature-health.mjs；这里只跑它、取最后一行汇总。
    25s 超时，失败/超时都不阻塞自检其它项；脚本自己写 state/feature-health.{json,jsonl,log}，
    这一行会被 PM 汇总进 state/assistant-selfcheck.log。
    返回 {ok, code, line, status, pass, warn, fail, failIds}：status=FAIL 时 main() 会多打一行
    显式告警，JSON 里也能直接读到 failIds（不再只有 ok:false）。
    """
    if not os.path.isfile(FEATURE_HEALTH):
        return {"ok": False, "code": None, "status": "ERROR", "line": "功能体检: 脚本缺失（scripts/feature-health.mjs）"}
    node = find_node()
    if not node:
        return {"ok": False, "code": None, "status": "ERROR", "line": "功能体检: 未找到 node，本轮跳过"}
    env = dict(os.environ)
    # DSH 注入的 NODE_USE_ENV_PROXY=1 是 Node 22 实验特性（启动会打一条 undici 告警）；
    # 体检只打本机端口，去掉它让 stderr 干净些。
    env.pop("NODE_USE_ENV_PROXY", None)
    fh_state = os.path.join(STATE, "feature-health.json")
    try:
        state_mtime_before = os.path.getmtime(fh_state)
    except OSError:
        state_mtime_before = 0
    try:
        proc = subprocess.run(
            [node, FEATURE_HEALTH],
            capture_output=True, text=True, timeout=25, cwd=ROOT, env=env,
        )
        lines = [ln.strip() for ln in (proc.stdout or "").splitlines() if ln.strip()]
        line = lines[-1] if lines else ""
        if not line:
            line = f"功能体检: 无输出（exit={proc.returncode}）"
        elif proc.returncode not in (0, 1):
            line += f"（exit={proc.returncode}）"
        # 只信任「本轮新写出来的」结构化结果；读不到就退化为看退出码/汇总行
        try:
            state_mtime_after = os.path.getmtime(fh_state)
        except OSError:
            state_mtime_after = 0
        counts = _feature_health_counts() if state_mtime_after and state_mtime_after != state_mtime_before else None
        result = {"ok": proc.returncode == 0, "code": proc.returncode, "line": line}
        if counts:
            result.update(counts)
        if proc.returncode not in (0, 1):
            result["status"] = "ERROR"
        elif (counts and counts["fail"] > 0) or proc.returncode == 1:
            result["status"] = "FAIL"
        else:
            result["status"] = "PASS"
        return result
    except subprocess.TimeoutExpired:
        return {"ok": False, "code": None, "status": "ERROR", "line": "功能体检: 超时（>25s，已跳过，不影响其它项）"}
    except Exception as e:  # 附加项：任何异常都不能影响自检主线
        return {"ok": False, "code": None, "status": "ERROR", "line": f"功能体检: 运行失败（{str(e)[:120]}）"}


def main():
    argv = sys.argv[1:]
    # 开关：~/.dsh/selfcheck.json 里 enabled=false 时，自检直接跳过（不检查、不发消息）
    ctl_path = os.path.expanduser("~/.dsh/selfcheck.json")
    ctl = read_json(ctl_path, {"enabled": True})
    if ctl.get("enabled", True) is False:
        print("DISABLED 自检已关闭（~/.dsh/selfcheck.json），本轮跳过")
        return

    token = ""
    try:
        token = open(os.path.join(STATE, "console-token"), encoding="utf-8").read().strip()
    except Exception:
        pass

    # 1) 新指令
    total = 0
    try:
        with open(INBOX, encoding="utf-8") as f:
            lines = [l for l in f.read().splitlines() if l.strip()]
        total = len(lines)
    except Exception:
        lines = []
    seen = int(read_json(CURSOR, {}).get("lines", 0) or 0)
    if "--init" in argv or "--ack" in argv:
        # 把已读水位推到当前末尾（初始化 / 处理完后确认）
        with open(CURSOR, "w", encoding="utf-8") as f:
            json.dump({"lines": total, "at": time.strftime("%Y-%m-%d %H:%M:%S")}, f, ensure_ascii=False)
        seen = total
    new_rows = []
    for line in lines[seen:]:
        try:
            d = json.loads(line)
        except Exception:
            continue
        text = str(d.get("text", ""))
        # inbox 里的东西默认就是指令：桥接在写入时已经把【助手指令】前缀剥掉了，
        # 只有她主动留的「留言」才带 kind=note。以前按前缀过滤会漏掉真指令（踩过）。
        if d.get("kind") == "note":
            continue
        new_rows.append({"at": d.get("at", ""), "key": d.get("key", ""), "text": text[:300]})

    # 2) 服务
    code, body = http_code("http://127.0.0.1:3100/api/status", token)
    dsh_ready = False
    try:
        dsh_ready = bool(json.loads(body).get("dshReady"))
    except Exception:
        pass
    voxd = http_code("http://127.0.0.1:8765/v1/health")[0]
    gsv = http_code("http://127.0.0.1:8766/health")[0]  # 2026-11-07：当前 TTS 是 gsvft(8766)；旧 GPT-SoVITS 9880 已停用
    try:
        with open(os.path.join(ROOT, "config.json"), encoding="utf-8") as f:
            sl_token = (json.load(f).get("snowluma") or {}).get("accessToken", "")
    except Exception:
        sl_token = ""
    snow = 0
    try:
        req = urllib.request.Request("http://127.0.0.1:3000/get_login_info", data=b"{}", method="POST")
        req.add_header("Content-Type", "application/json")
        if sl_token:
            req.add_header("Authorization", f"Bearer {sl_token}")
        with urllib.request.urlopen(req, timeout=4) as r:
            ok = json.loads(r.read().decode("utf-8", "ignore")).get("status") == "ok"
            snow = 200 if ok else r.status
    except Exception:
        snow = 0
    pet_pid = ""
    pet_alive = False
    try:
        out = subprocess.run(["pgrep", "-f", "pet/app/data/profile"], capture_output=True, text=True, timeout=5).stdout
        pids = [x for x in out.split() if x.isdigit()]
        if pids:
            pet_pid = pids[0]
            pet_alive = True
    except Exception:
        pass

    # 3) 距上次
    now = int(time.time())
    prev = int(read_json(OUT, {}).get("atEpoch", 0) or 0)
    gap = int((now - prev) / 60) if prev else -1

    # 4) 功能体检（附加项：只读、25s 超时；脚本自己落 state/feature-health*）
    feature_health = run_feature_health()

    result = {
        "atEpoch": now,
        "at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "inbox": {"total": total, "seen": seen, "new": len(new_rows)},
        "newInstructions": new_rows,
        "services": {
            "bridge": 3100 if code == 200 else code,
            "dshReady": dsh_ready,
            "voxd": voxd,
            "gsv": gsv,
            "snowluma": snow,
            "petPid": pet_pid,
            "petAlive": pet_alive,
        },
        "gapMinutes": gap,
        "featureHealth": feature_health,
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)

    print(f"自检 {result['at']}")
    print(f"  新指令: {len(new_rows)} 条（inbox {total} 行，已读到 {seen}）")
    print(f"  服务: dshReady={dsh_ready} voxd={voxd} gsv={gsv} snowluma={snow} 桌宠={pet_alive}({pet_pid or '-'})")
    print(f"  距上次自检: {gap} 分钟")
    print(f"  {feature_health['line']}")
    if feature_health.get("status") == "FAIL":
        fail_ids = ",".join(feature_health.get("failIds") or []) or "?"
        print(f"  ⚠ 功能体检有 FAIL：{fail_ids}（明细看 state/feature-health.json）")
    elif feature_health.get("status") == "ERROR":
        print("  ⚠ 功能体检本轮没跑成（脚本缺失/超时/异常），不能当作健康")
    # 群额度动态分配（2026-11-01）：读 bridge 每小时写下的 caps
    try:
        q = json.load(open(os.path.expanduser("~/SurfCore/state/quota-rebalance.json"), encoding="utf-8"))
        if q.get("caps"):
            today = __import__("datetime").datetime.now().strftime("%Y-%m-%d")
            tag = "已重置" if q.get("day") == today else f"旧数据 {q.get('day')}"
            # 对齐监控台：这里显示的是「基础上限 + 当日加餐」，和 app / web 看到的一致
            try:
                pat = json.load(open(os.path.expanduser("~/SurfCore/state/patron.json"), encoding="utf-8"))
                bonus = int((pat.get("bonus") or {}).get("wakes") or 0) if (pat.get("bonus") or {}).get("day") == today else 0
            except Exception:
                bonus = 0
            pairs = " · ".join(f"{k} {v}+{bonus}={v + bonus}" for k, v in q["caps"].items())
            print(f"  群额度({tag}): {pairs}")
        else:
            print("  群额度: 尚未分配（等 bridge 首次重算）")
    except Exception:
        print("  群额度: 无分配文件")
    for r in new_rows:
        print(f"  ---- 未处理: [{r['at'][:16]}] {r['text'][:160]}")
    # 机器可读一行，方便我一眼看
    print("JSON=" + json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
