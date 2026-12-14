#!/usr/bin/env node
/**
 * 角色「功能体检」（feature-health）
 * ------------------------------------------------------------------
 * 目的（2026-11-25）：除了「服务还活着」，没人知道每个功能到底能不能用。
 * 本脚本把 13 个功能面的「能用证据」收成一份结构化清单 + 一行汇总，
 * 挂进每小时自检；FAIL 时退出码 1，方便自检/看门狗判。
 * （规则核心 / 注入完整性不在这里重复跑：PM 小时 runbook 第 4/5 步每轮都跑，
 *   体检再跑一遍等于每小时两遍子进程 + 两处口径，2026-11-25 复审后移出。）
 *
 * 硬边界（别越线）：
 *   · 默认无副作用：除了 state/feature-health*（.json / .jsonl / -last.json / .log）
 *     不写任何文件；不执行会写状态的外部命令；不改配置、不发消息、不重启任何服务。
 *     - TTS heavy 只读 /v1/voices + 核对引擎资源，不做真实合成；
 *     - bili heavy 只做 CLI 静态校验（node --check + 插件布局），不运行 look.mjs；
 *     - 视觉 heavy 仍会真调一次本机 /describe（服务只回 HTTP response，不落盘）。
 *   · 显式副作用开关（默认关）：config.json 的 featureHealth.allowRealCalls=true
 *     （测试可用环境变量 FEATURE_HEALTH_ALLOW_SIDE_EFFECTS=1）才会 TTS 真实合成 / 真跑 bili CLI；
 *     副作用清单见 README「只读承诺与副作用」一节。
 *   · 网络探测只打本机端口（127.0.0.1），不请求外网。
 *   · 不 import bridge.js / experience-core.js / src 下任何模块（另一个开发在改它们），
 *     需要它们的结论时只读它们落下的 state/日志，或用子进程调它们自己的只读审计脚本。
 *
 * 分档：
 *   · light —— 端口/文件/心跳/最近活动，每小时跑，秒级。
 *   · heavy —— 视觉真调一次 /describe；TTS/bili 做无副作用深度校验。每 6 小时轮转一次，
 *     上次重检时间记在 state/feature-health-last.json；单次总预算 20s，超时项记 WARN。
 *     **跳过的 heavy 项不推进时间戳**（下次仍到期，避免「没验过却当验过」）。
 *
 * 输出：
 *   · state/feature-health.json       最后一次结构化结果（含功能清单 manifest）
 *   · state/feature-health.jsonl      每次一行摘要（追加）
 *   · state/feature-health-last.json  light/heavy 分档时间戳
 *   · state/feature-health.log        人读日志（追加）
 *   · stdout 一行：功能体检：PASS n / WARN m / FAIL k（FAIL: ids）
 *   · 退出码：有 FAIL → 1，否则 0（脚本自身错误 → 2）；自身状态落盘失败按一项 WARN 计入汇总
 *
 * 所有阈值/端口/路径/超时集中在下面的 CONFIG 常量表，代码中间不再出现魔法数。
 * 加新功能见 scripts/README-feature-health.md 的「如何加新功能」。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..');
const DEFAULT_HOME = os.homedir();

export const STATUS = { PASS: 'PASS', WARN: 'WARN', FAIL: 'FAIL' };
const SEVERITY = { PASS: 0, WARN: 1, FAIL: 2 };

// ============================================================================
// 常量表：端口 / 路径 / 阈值 / 超时 / 命令
// 每一项都写「为什么是这个值」。改行为只改这里，别在探测代码里散落魔法数。
// ============================================================================
export const CONFIG = {
  // 2：2026-11-25 复审修复后 schema 变化（13 项；heavy 增加 skipped/静态校验；
  //    新增 policy.allowRealCalls；summary 可能含 persistWarn）。旧 last.json 只读 atEpoch，兼容。
  version: 2,

  // ── 副作用开关（默认关）────────────────────────────────────────────────
  // 默认 false = heavy 只探可用性，不产生任何外部写（TTS 不合成、bili 不跑 CLI）。
  // 打开方式：config.json 的 featureHealth.allowRealCalls=true；或环境变量
  // FEATURE_HEALTH_ALLOW_SIDE_EFFECTS=1（测试用）。副作用清单见 README。
  sideEffects: {
    allowRealCalls: false,
  },

  // ── 分档与预算 ─────────────────────────────────────────────────────────
  // heavy 每 6 小时轮转：4 次/天，足以发现视觉/TTS/bili 的功能性坏死，
  // 又不会每天 24 次真的去加载模型/合成语音。
  heavyIntervalMs: 6 * 60 * 60 * 1000,
  // 单次总耗时上限（交付要求 20s）：light 通常 1~2s；heavy 三项串行也留够了。
  // 超预算的项记 WARN，不 FAIL（避免慢机器把「功能能用的」误判成坏）。
  totalBudgetMs: 20000,

  // ── 本机端口（只打 127.0.0.1，不碰外网）────────────────────────────────
  ports: {
    bridge: 3100,    // QQ 桥接控制台 /api/status
    snowluma: 3000,  // SnowLuma OneBot HTTP（get_login_info 兜底）
    vision: 8768,    // 视觉服务缺省端口（实际以 config.vision.endpoint 为准；2026-12-14 生产=8769）
    memory: 8080,    // dsh-remembers（cmem）记忆服务
    tts: 8766,       // GPT-SoVITS 微调 TTS 服务（gsvft）
    room: 5180,      // 角色的 3D 房间（roomlab）
    comfyui: 5190,   // 交付规格里写的 ComfyUI 端口（配置优先，见下）
    voxd: 8765,      // 旧 TTS（仅作参考，不单独判定）
  },

  // ── 路径 ───────────────────────────────────────────────────────────────
  paths: {
    config: 'config.json',
    bridgeLog: 'bridge.log',
    bridgeLog1: 'bridge.log.1',
    toolCalls: 'tool-calls.jsonl',
    toolCalls1: 'tool-calls.jsonl.1',
    consoleToken: 'console-token',
    stickers: 'stickers.json',
    draws: 'draws',
    drawQuota: 'draw-quota.json',
    diary: 'diary',
    narrative: 'narrative.jsonl',
    albumIndex: 'album/index.json',
    albumDir: 'album',
    experience: 'experience',
    memoryDigest: 'memory-digest.json',
    memoryDigestRuns: 'memory-digest-runs.jsonl',
    voiceTranscripts: 'voice-transcripts.json',
    // 下面这些在 ~/.dsh 下（用户级），用 homeDir 拼
    dsh: '.dsh',
    schedule: '.dsh/storages/schedule.json',
    biliCreds: '.dsh/surfcore/bili/credentials.json',
    characters: '.dsh/surfcore/characters',
    backups: '.dsh/surfcore/backups',
    whisperBin: '/opt/homebrew/bin/whisper-cli',
    whisperModel: '.cache/whisper/ggml-small.bin',
    // TTS 引擎资源核对（heavy，默认不合成）：服务脚本里写着模型/参考音频/ffmpeg 的绝对路径，
    // 直接读脚本解析（不复制一份路径表，避免服务改路径后体检跟着漂）；脚本找不到时只 WARN。
    ttsServer: 'voice-lab/gsv-ft-server.py',
    // bili heavy 静态校验要看的插件布局（tools/look.mjs 的上一级）
    biliPluginDepth: 2,
  },

  // ── 新鲜度阈值（小时）──────────────────────────────────────────────────
  // 全部按「这个功能正常情况下最慢多久一定会有一次活动」倒推，不是拍脑袋。
  fresh: {
    // 自动看图：她一天内基本都会收到图；48h 没成功过说明链路可能断了，但先 WARN 不 FAIL
    visionCaptionWarnHours: 48,
    // 语音样本：一星期没语音很正常（群里发语音少），按「无样本」WARN 是交付明确要求
    hearingTranscriptWarnHours: 7 * 24,
    // bili_watch 调用：她可能几天不翻 B 站，24h 内算活跃，超过 7 天 WARN
    biliRecentCallHours: 24,
    biliStaleCallHours: 7 * 24,
    // 记忆 digest 每天 05:30 跑：30h 内安全（多给 25% 缓冲），54h（连丢两天）FAIL
    memoryDigestPassHours: 30,
    memoryDigestFailHours: 54,
    // 记忆卡 prompt 每次唤醒都会重写：26h 没更新说明桥接可能没醒过；72h 才 FAIL
    memoryPromptWarnHours: 26,
    memoryPromptFailHours: 72,
    // 记忆卡备份约每 10 分钟一次：30h 没备份说明备份事务停了；72h 才 FAIL
    memoryBackupWarnHours: 30,
    memoryBackupFailHours: 72,
    // 记忆卡 lastMaintenanceAt：维护循环正常 1h 内会更新；48h 没动 WARN
    memoryCardMaintWarnHours: 48,
    // 叙事每天 23:50 写：36h 容忍一次漏写；72h 说明叙事核心没跑
    narrativeWarnHours: 36,
    narrativeFailHours: 72,
    // 经验核心 enabled 时，48h 没任何落盘说明链路没跑（也可能她一直没说话，只 WARN）
    experienceStaleWarnHours: 48,
    // 表情库标注率：90% 以上健康；50%~90% 需补标注；<50% 算不可用（她发不出去合适的表情）
    stickerAnnotateWarnRate: 0.9,
    stickerAnnotateFailRate: 0.5,
    // QQ 发送失败：24h 内 1~2 次偶发 WARN；>=3 次或失败率 >20% 算链路异常 FAIL。
    // 但失败率分支必须够样本才敢判（复审 P1-2：1 失败/2 发送=50% 曾把重启后的低样本期打成 FAIL）；
    // total < 10 时只按「1~2 次 WARN」处理，detail 里写明样本不足。
    qqFailWarnCount: 1,
    qqFailFailCount: 3,
    qqFailFailRatio: 0.2,
    qqFailRatioMinSamples: 10,
    // 队列积压（bridge.log「补发繁忙期间积压的唤醒」）：1~2 次是正常繁忙，>=3 次 WARN
    qqBacklogWarnCount: 3,
    // 生图产物：ComfyUI 按需拉起，最近 30 天没出图也允许（手工功能），只记录
    drawRecentWarnDays: 30,
    // 日记：连续 2 天没有 = FAIL（一天没写可能只是还没到 23:30 的最后一段）
    diaryMissingFailDays: 2,
    // 日记第一段 09:30 才写：在它之前「今天没日记」是正常的，不参与「连续 2 天」判定
    // （复审 P2：凌晨 00:00~09:29 会提前把「今天+昨天都缺」判成 FAIL）
    diaryFirstSlotMinuteOfDay: 9 * 60 + 30,
    // TTS 引擎资源最小字节数：只做「文件不是空壳/占位」的粗判，不校验权重格式
    ttsMinResourceBytes: 1024,
  },

  // ── 子进程超时（毫秒）──────────────────────────────────────────────────
  timeouts: {
    httpHealth: 2500,      // 本机健康端点：2.5s 足够，超时按「挂起」FAIL（见 httpVerdict）
    httpStatus: 3000,      // 桥接 /api/status 稍大
    visionHeavy: 8000,     // 视觉描述：模型已常驻时约 1~2s，冷加载最多几秒
    ttsHeavy: 7000,        // TTS 真实合成（仅副作用开关打开时用）：常驻约 1s，冷启动可能几秒
    ttsVoices: 2500,       // TTS /v1/voices 只读端点（heavy 默认用它替代真实合成）
    biliHeavy: 6000,       // bili CLI 静态校验 node --check（实测 ~65ms）；真实执行（开关打开）也用它
    comfyProbe: 1500,      // ComfyUI /system_stats 或 / 的端口探测
    whisperVersion: 2500,  // whisper-cli --version
    petLookup: 2500,       // pgrep
  },

  // ── 其它判定常量 ───────────────────────────────────────────────────────
  limits: {
    // bridge.log 只回溯 24h；日志时间戳没有日期，靠文件 mtime 推断（见 README 已知限制）
    qqWindowHours: 24,
    // bili 凭据只判断 sessdata 非空且长度合理（B 站 SESSDATA 通常 ~200 字符；
    // 这里只做「明显没登录」的粗判，不做合法性校验，避免读凭据内容）
    biliSessdataMinLength: 20,
    // 日记文件至少这么多字符才算「今天写了」
    diaryMinChars: 50,
    // 健康端点返回体最多读多少字节（防止误连到静态站点读整页）
    maxHealthBodyBytes: 64 * 1024,
    // 功能体检自己的日志/jsonl 超过这个大小就裁剪，避免无限增长
    selfLogRotateBytes: 512 * 1024,
    selfLogKeepLines: 500,
  },
};

// ============================================================================
// 小工具（全部只读 / 纯函数）
// ============================================================================
function readText(file, maxBytes = 4 * 1024 * 1024) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return '';
    const fd = fs.openSync(file, 'r');
    try {
      const len = Math.min(st.size, maxBytes);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, 0);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

// JSON 状态文件可能很大（记忆卡 7~8MB），readJson 不走 readText 的日志上限
function readJson(file, fallback = null) {
  try {
    const st = statSafe(file);
    if (!st || !st.isFile()) return fallback;
    const raw = fs.readFileSync(file, 'utf8');
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function statSafe(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

function isFile(file) {
  const st = statSafe(file);
  return Boolean(st && st.isFile());
}

function toMs(value) {
  if (value == null) return 0;
  if (typeof value === 'number') return value > 1e12 ? value : value > 1e9 ? value * 1000 : 0;
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n > 1e9 ? n * 1000 : 0;
  const t = Date.parse(String(value));
  return Number.isFinite(t) ? t : 0;
}

function ageHours(atMs, nowMs) {
  if (!atMs) return null;
  return (nowMs - atMs) / 3600_000;
}

function fmtAgeFromHours(hours) {
  if (hours == null || !Number.isFinite(hours)) return '未知';
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 48) return `${hours.toFixed(1)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

function fmtAgeMs(atMs, nowMs) {
  return fmtAgeFromHours(ageHours(atMs, nowMs));
}

function localDateString(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function localTimeString(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${localDateString(ms)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fmtHHMMSS(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function worstStatus(...statuses) {
  let out = null;
  for (const s of statuses) {
    if (!s || !(s in SEVERITY)) continue;
    if (out == null || SEVERITY[s] > SEVERITY[out]) out = s;
  }
  return out || STATUS.PASS;
}

function latestFileIn(dir, predicate = () => true, maxEntries = 5000) {
  let best = null;
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of names.slice(0, maxEntries)) {
    if (!predicate(name)) continue;
    const file = path.join(dir, name);
    const st = statSafe(file);
    if (!st || !st.isFile()) continue;
    if (!best || st.mtimeMs > best.mtimeMs) best = { file, mtimeMs: st.mtimeMs, size: st.size, name };
  }
  return best;
}

function readJsonlRows(file, maxBytes = 4 * 1024 * 1024) {
  const text = readText(file, maxBytes);
  if (!text) return [];
  const rows = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      rows.push(JSON.parse(t));
    } catch {
      /* 坏行忽略：日志/状态文件允许有一行半行 */
    }
  }
  return rows;
}

function countLines(file, maxBytes = 4 * 1024 * 1024) {
  const text = readText(file, maxBytes);
  if (!text) return 0;
  let n = 0;
  for (const line of text.split('\n')) if (line.trim()) n += 1;
  return n;
}

/** 递归数目录里的文件数 + 最近写入时间（只读；限制深度防止误扫大目录） */
function dirStats(dir, maxDepth = 2) {
  let files = 0;
  let latestMs = 0;
  const walk = (current, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(current, ent.name);
      if (ent.isDirectory()) {
        if (depth < maxDepth) walk(full, depth + 1);
        continue;
      }
      if (!ent.isFile()) continue;
      files += 1;
      const st = statSafe(full);
      if (st && st.mtimeMs > latestMs) latestMs = st.mtimeMs;
    }
  };
  walk(dir, 0);
  return { files, latestMs };
}

/** 在 PATH 里找可执行文件（不 fork 子进程，零依赖） */
function whichSync(binName, envPath = process.env.PATH || '') {
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, binName);
    const st = statSafe(full);
    if (st && st.isFile()) {
      try {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {
        /* 不可执行继续找 */
      }
    }
  }
  return null;
}

/** fetch 探测：统一返回 { ok,status,json,text,buffer,ms,error,timeout }，永不抛 */
async function probeHttp(url, opts = {}) {
  const started = Date.now();
  const timeoutMs = Math.max(200, Number(opts.timeoutMs) || CONFIG.timeouts.httpHealth);
  const headers = { ...(opts.headers || {}) };
  let body = opts.body;
  if (opts.json !== undefined) {
    body = JSON.stringify(opts.json);
    headers['content-type'] = 'application/json';
  }
  try {
    const res = await fetch(url, {
      method: opts.method || 'GET',
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    });
    let text = '';
    let buffer = null;
    let json = null;
    if (opts.wantBuffer) {
      buffer = Buffer.from(await res.arrayBuffer());
    } else {
      const raw = await res.text();
      text = raw.length > (opts.maxBodyBytes || CONFIG.limits.maxHealthBodyBytes) ? raw.slice(0, opts.maxBodyBytes || CONFIG.limits.maxHealthBodyBytes) : raw;
    }
    const contentType = String(res.headers.get('content-type') || '');
    if (!opts.wantBuffer && (contentType.includes('json') || /^[\s]*[[{]/.test(text))) {
      try {
        json = JSON.parse(text);
      } catch {
        /* 不是 JSON 就算了 */
      }
    }
    return {
      ok: res.ok,
      status: res.status,
      json,
      text,
      buffer,
      contentType,
      ms: Date.now() - started,
      error: null,
      timeout: false,
    };
  } catch (error) {
    const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError' || /timed? out|timeout/i.test(String(error?.message || ''));
    return {
      ok: false,
      status: 0,
      json: null,
      text: '',
      buffer: null,
      contentType: '',
      ms: Date.now() - started,
      error: timeout ? 'timeout' : String(error?.message || error),
      timeout,
    };
  }
}

/** execFile 的 Promise 包装：带超时，永不抛 */
function runCmd(command, args = [], opts = {}) {
  const timeoutMs = Math.max(200, Number(opts.timeoutMs) || 3000);
  return new Promise((resolve) => {
    const started = Date.now();
    try {
      execFile(
        command,
        args,
        {
          timeout: timeoutMs,
          cwd: opts.cwd,
          maxBuffer: opts.maxBuffer || 4 * 1024 * 1024,
          encoding: 'utf8',
          env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', ...(opts.env || {}) },
        },
        (error, stdout, stderr) => {
          const timedOut = Boolean(error && (error.killed === true || error.signal === 'SIGTERM') && !String(error.code || '').match(/^E/));
          resolve({
            ok: !error,
            code: error ? error.code ?? -1 : 0,
            signal: error?.signal ?? null,
            timedOut,
            stdout: stdout || '',
            stderr: stderr || '',
            error: error ? String(error.message || error) : null,
            ms: Date.now() - started,
          });
        },
      );
    } catch (error) {
      resolve({ ok: false, code: -1, timedOut: false, stdout: '', stderr: '', error: String(error?.message || error), ms: Date.now() - started });
    }
  });
}

/** 从旧到新扫 bridge.log / bridge.log.1，按「文件 mtime 推断日期」统计 24h 发送情况 */
function scanBridgeLogSends(ctx) {
  const now = ctx.now;
  const windowMs = CONFIG.limits.qqWindowHours * 3600_000;
  const cutoff = now - windowMs;
  const files = [ctx.paths.bridgeLog1, ctx.paths.bridgeLog];
  let success = 0;
  let fail = 0;
  let backlog = 0;
  let linesInWindow = 0;
  let lastSendAt = 0;
  let filesRead = 0;
  let coveredFrom = Infinity;
  let coveredTo = 0;
  for (const file of files) {
    const st = statSafe(file);
    if (!st) continue;
    filesRead += 1;
    const text = readText(file, 8 * 1024 * 1024);
    if (!text) continue;
    const dayBase = new Date(st.mtimeMs);
    dayBase.setHours(0, 0, 0, 0);
    const baseMs = dayBase.getTime();
    for (const line of text.split('\n')) {
      const m = /^(\d{1,2}):(\d{2}):(\d{2})\s/.exec(line);
      if (!m) continue;
      let ts = baseMs + (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000;
      // 日志不带日期：行内时间晚于文件 mtime 的「今天」→ 视为前一天（跨午夜轮转）
      if (ts > st.mtimeMs + 60_000) ts -= 86_400_000;
      if (ts < cutoff || ts > now + 60_000) continue;
      linesInWindow += 1;
      if (ts < coveredFrom) coveredFrom = ts;
      if (ts > coveredTo) coveredTo = ts;
      const successFraction = /工具统一发送[^\n]*?成功\s+(\d+)\/(\d+)\s*条/.exec(line);
      if (successFraction) {
        const okN = Number(successFraction[1]);
        const totalN = Number(successFraction[2]);
        success += okN;
        fail += Math.max(0, totalN - okN);
        if (okN > 0 && ts > lastSendAt) lastSendAt = ts;
        continue;
      }
      if (/QQ 发送失败|发送失败[:：]/.test(line)) {
        fail += 1;
        continue;
      }
      if (/工具已发送消息，跳过自动转发/.test(line)) {
        success += 1;
        if (ts > lastSendAt) lastSendAt = ts;
      }
      if (/补发繁忙期间积压/.test(line)) backlog += 1;
    }
  }
  return {
    success,
    fail,
    total: success + fail,
    backlog,
    lastSendAt,
    linesInWindow,
    filesRead,
    coveredFrom: Number.isFinite(coveredFrom) ? coveredFrom : 0,
    coveredTo,
  };
}

/** 读 tool-calls 日志，拿最近一次 bili_watch 结果（只看 result 行，避免把 args 里的 token 读进来） */
function scanBiliCalls(ctx) {
  const now = ctx.now;
  const files = [ctx.paths.toolCalls1, ctx.paths.toolCalls];
  let lastAt = 0;
  let lastOk = null;
  let count = 0;
  for (const file of files) {
    const text = readText(file, 8 * 1024 * 1024);
    if (!text) continue;
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (!t || !t.includes('bili_watch')) continue;
      let row;
      try {
        row = JSON.parse(t);
      } catch {
        continue;
      }
      if (row?.type !== 'result' || row?.tool !== 'bili_watch') continue;
      const ts = toMs(row.time);
      if (!ts || ts > now + 60_000) continue;
      count += 1;
      if (ts > lastAt) {
        lastAt = ts;
        lastOk = row.ok === true;
      }
    }
  }
  return { lastAt, lastOk, count };
}

/** 找 bili-watch CLI：dsh-bili-watch 插件带的 look.mjs（工具 bili_watch 的本地入口） */
function resolveBiliCli(ctx) {
  const candidates = [];
  if (process.env.BILI_WATCH_BIN) candidates.push(process.env.BILI_WATCH_BIN);
  const profilesDir = path.join(ctx.paths.dsh, 'profiles');
  try {
    for (const name of fs.readdirSync(profilesDir)) {
      candidates.push(path.join(profilesDir, name, 'node_modules', 'dsh-bili-watch', 'tools', 'look.mjs'));
      candidates.push(path.join(profilesDir, name, 'node_modules', '.bin', 'bili-watch'));
    }
  } catch {
    /* 没有 profiles 目录：装没装插件的问题，交给调用方判 */
  }
  const fromPath = whichSync('bili-watch');
  if (fromPath) candidates.push(fromPath);
  for (const candidate of candidates) {
    try {
      const real = fs.realpathSync(candidate);
      const st = fs.statSync(real);
      if (!st.isFile()) continue;
      const viaNode = /\.(mjs|cjs|js)$/i.test(real);
      return { path: real, command: viaNode ? process.execPath : real, args: viaNode ? [real] : [] };
    } catch {
      /* 下一个候选 */
    }
  }
  return null;
}

/** 找当前角色的记忆卡目录（不 import character-persona，只读 current.json / 目录名） */
function resolveCharacterMemory(ctx) {
  const roots = [];
  const current = readJson(path.join(ctx.paths.characters, 'current.json'), null);
  if (current?.dir) roots.push(current.dir);
  try {
    for (const name of fs.readdirSync(ctx.paths.characters)) {
      if (name === 'current.json' || name === 'index.json') continue;
      roots.push(path.join(ctx.paths.characters, name));
    }
  } catch {
    /* ignore */
  }
  const memoryDirs = roots.map((root) => path.join(root, 'memory'));
  let promptFile = null;
  let promptMtime = 0;
  let cardFile = null;
  let cardMtime = 0;
  for (const dir of memoryDirs) {
    for (const variant of ['memory-card-prompt-qq.md', 'memory-card-prompt-qq-group.md', 'memory-card-prompt-bili.md']) {
      const file = path.join(dir, variant);
      const st = statSafe(file);
      if (st && st.isFile() && st.mtimeMs > promptMtime) {
        promptFile = file;
        promptMtime = st.mtimeMs;
      }
    }
    const card = path.join(dir, 'memory-card.json');
    const st = statSafe(card);
    if (st && st.isFile() && st.mtimeMs > cardMtime) {
      cardFile = card;
      cardMtime = st.mtimeMs;
    }
  }
  return { promptFile, promptMtime, cardFile, cardMtime };
}

function latestBackup(ctx) {
  return latestFileIn(ctx.paths.backups, (name) => /^memory-card-.*\.json$/.test(name));
}

function findAlbumImage(ctx) {
  let best = null;
  let names = [];
  try {
    names = fs.readdirSync(ctx.paths.albumDir);
  } catch {
    return null;
  }
  for (const name of names) {
    if (!/\.(jpe?g|png|webp|gif)$/i.test(name)) continue;
    const file = path.join(ctx.paths.albumDir, name);
    const st = statSafe(file);
    if (!st || !st.isFile() || st.size <= 0) continue;
    if (!best || st.mtimeMs > best.mtimeMs) best = { file, mtimeMs: st.mtimeMs, size: st.size };
  }
  return best;
}

function isDir(target) {
  const st = statSafe(target);
  return Boolean(st && st.isDirectory());
}

/**
 * 本机健康端点的统一判定。
 * 「连不上」（ECONNREFUSED / 无监听）和「能连但不回」（TCP 建连后超时 = 假活/挂起）都算 FAIL：
 * 本机 127.0.0.1 的健康端点 2.5s 都不回，服务已经不能用，不该只记 WARN（复审 P2）。
 */
function httpVerdict(probe, label) {
  if (probe.ok && probe.status >= 200 && probe.status < 400) return { status: STATUS.PASS, detail: `${label} 健康（HTTP ${probe.status}，${probe.ms}ms）` };
  if (probe.timeout) return { status: STATUS.FAIL, detail: `${label} 端口能连但不响应（探测超时 >${probe.ms}ms，疑似挂起）` };
  if (probe.status === 0) return { status: STATUS.FAIL, detail: `${label} 不可达：${probe.error || '连接失败'}` };
  return { status: STATUS.FAIL, detail: `${label} 返回 HTTP ${probe.status}` };
}

/**
 * heavy 是否允许真实调用（默认关）。打开后 TTS 会真实合成、bili 会真跑 CLI，均有副作用。
 * 三处来源（任一为真即开）：环境变量（测试用）> CONFIG.sideEffects.allowRealCalls > config.json.featureHealth.allowRealCalls。
 */
function sideEffectsAllowed(ctx) {
  if (process.env.FEATURE_HEALTH_ALLOW_SIDE_EFFECTS === '1') return true;
  if (CONFIG.sideEffects.allowRealCalls === true) return true;
  const cfg = readJson(ctx.paths.config, {}) || {};
  return cfg?.featureHealth?.allowRealCalls === true;
}

/**
 * 从 TTS 服务脚本里解析引擎资源路径（GPT/SOVITS 权重、参考音频、ffmpeg）并核对存在性。
 * 只读脚本源码、不执行；脚本找不到就返回 serverReadable=false（由调用方降级 WARN，不 FAIL）。
 */
function discoverTtsResources(ctx) {
  const serverFile = ctx.paths.ttsServer;
  const source = isFile(serverFile) ? readText(serverFile, 512 * 1024) : '';
  const grab = (name) => {
    const m = new RegExp(`^${name}\\s*=\\s*(['"])([^'"]+)\\1`, 'm').exec(source);
    return m ? m[2] : null;
  };
  const mapping = [
    ['gptWeights', 'GPT'],
    ['sovitsWeights', 'SOVITS'],
    ['refAudio', 'REF_AUDIO'],
    ['ffmpeg', 'FFMPEG'],
  ];
  const resources = {};
  for (const [key, varName] of mapping) {
    const file = grab(varName);
    const st = file ? statSafe(file) : null;
    resources[key] = {
      file,
      exists: Boolean(st && st.isFile() && st.size >= CONFIG.fresh.ttsMinResourceBytes),
      size: st?.size ?? null,
    };
  }
  return { serverFile, serverReadable: Boolean(source), resources };
}

/**
 * bili CLI 的无副作用深度校验（替代「真跑一次 look.mjs」）：
 *   · 文件可读；
 *   · JS 入口用 node --check 做语法校验（不执行、不加载依赖 —— 实测 look.mjs 一加载就会
 *     在 ~/.dsh/bili-watch/cache 建目录/写 marker，所以绝不能执行它）；
 *   · 插件布局：package.json 可解析 + deps 目录在（抽帧/ASR 子命令要靠它）。
 */
async function checkBiliCliStatic(ctx, cli) {
  const notes = [];
  let status = STATUS.PASS;
  const data = { path: cli.path };
  const st = statSafe(cli.path);
  data.readable = Boolean(st && st.isFile() && st.size > 0);
  if (!data.readable) {
    return { status: STATUS.FAIL, detail: `CLI 文件不可读：${cli.path}`, data };
  }
  if (/\.(mjs|cjs|js)$/i.test(cli.path)) {
    const r = await runCmd(process.execPath, ['--check', cli.path], { timeoutMs: CONFIG.timeouts.biliHeavy });
    data.syntaxOk = r.ok;
    data.checkMs = r.ms;
    if (r.timedOut) {
      status = worstStatus(status, STATUS.WARN);
      notes.push('CLI 语法校验超时（node --check）');
    } else if (!r.ok) {
      status = STATUS.FAIL;
      notes.push(`CLI 语法校验失败：exit=${r.code} ${String(r.stderr || r.error || '').slice(0, 100)}`);
    } else {
      notes.push(`CLI 语法校验通过（node --check，${r.ms}ms，未执行）`);
    }
  } else {
    try {
      fs.accessSync(cli.path, fs.constants.X_OK);
      data.executable = true;
      notes.push('CLI 可执行位正常');
    } catch {
      status = STATUS.FAIL;
      notes.push('CLI 无执行权限');
    }
  }
  // 插件布局：look.mjs 在 <plugin>/tools/ 下，package.json / deps 在上一级
  const pluginDir = path.resolve(path.dirname(cli.path), '..');
  data.pluginDir = pluginDir;
  const pkg = readJson(path.join(pluginDir, 'package.json'), null);
  data.packageJson = Boolean(pkg);
  if (!pkg) {
    status = worstStatus(status, STATUS.WARN);
    notes.push('插件 package.json 缺失或解析失败');
  }
  data.depsDir = isDir(path.join(pluginDir, 'deps'));
  if (!data.depsDir) {
    status = worstStatus(status, STATUS.WARN);
    notes.push('插件 deps 目录缺失（抽帧/ASR 子命令会不可用）');
  } else {
    notes.push('插件 deps 目录在');
  }
  return { status, detail: notes.join('；'), data };
}

// ============================================================================
// 视觉端点解析（2026-12-14）：体检必须探「生产正在用的那个视觉服务」。
// 原来硬编码 8768（旧 500M 回滚实例），而生产 config.vision.endpoint=8769（Qwen3-VL-2B）
// —— 生产 8769 挂了体检仍 PASS，8768 还因为每 6h 被体检 /describe 而停不掉。
// 与桥接同源读 config.vision.endpoint；缺省/非法时回退 ctx.ports.vision（默认 8768，测试可 --ports 覆盖）。
// ============================================================================
export function resolveVisionEndpoint(cfg, fallbackPort = CONFIG.ports.vision) {
  const fallbackBase = `http://127.0.0.1:${fallbackPort}`;
  const raw = String(cfg?.vision?.endpoint ?? '').trim();
  if (!raw) return { base: fallbackBase, source: 'default', raw: '' };
  try {
    const u = new URL(raw);
    if (!['http:', 'https:'].includes(u.protocol) || !u.hostname) return { base: fallbackBase, source: 'invalid-fallback', raw };
    // 保留路径（与桥接 visionEndpoint() 拼 `/health` 的口径一致），只去掉尾斜杠/查询串。
    const base = `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
    return { base, source: 'config', raw };
  } catch {
    return { base: fallbackBase, source: 'invalid-fallback', raw };
  }
}

// ============================================================================
// 功能清单 & 探测（每条：id / 名称 / 探测方式 / 频率档 / 最近活动来源 / 判定规则）
// ============================================================================
export const CHECKS = [
  // ── 1. 视觉 ────────────────────────────────────────────────────────────
  {
    id: 'vision',
    name: '视觉服务（自动看图/描述）',
    tier: 'light+heavy',
    probe: {
      light: 'GET <config.vision.endpoint，缺省 http://127.0.0.1:8768>/health + 读 state/album/index.json 最近 captionAt',
      heavy: '用相册里最新一张图 POST <config.vision.endpoint>/describe 真跑一次描述',
    },
    activitySource: 'state/album/index.json 的 captionAt（桥接自动看图成功后写）',
    rule: '服务不可达=FAIL（配置关闭=WARN）；健康且最近 48h 有成功看图=PASS，48h 无记录=WARN；heavy 实调失败=FAIL、超时=WARN；无样本图/预算不足跳过=WARN 且不计入 6h 轮转',
    async run(ctx) {
      const cfg = readJson(ctx.paths.config, {}) || {};
      const autoCaption = cfg?.vision?.autoCaption || {};
      let status;
      let detail;
      const visionTarget = resolveVisionEndpoint(cfg, ctx.ports.vision);
      const visionBase = visionTarget.base;
      const visionLabel = visionBase.replace(/^https?:\/\//, '');
      const health = await probeHttp(`${visionBase}/health`, { timeoutMs: CONFIG.timeouts.httpHealth });
      const healthOk = health.ok && health.json?.ok !== false;
      const album = readJson(ctx.paths.albumIndex, null);
      let captionCount = 0;
      let lastCaptionAt = 0;
      if (Array.isArray(album)) {
        for (const item of album) {
          const at = toMs(item?.captionAt);
          if (!at) continue;
          captionCount += 1;
          if (at > lastCaptionAt) lastCaptionAt = at;
        }
      }
      const captionAge = ageHours(lastCaptionAt, ctx.now);
      const enabled = autoCaption.enabled !== false;
      let data = { up: healthOk, endpoint: visionBase, endpointSource: visionTarget.source, loaded: health.json?.loaded ?? null, captionCount, lastCaptionAt: lastCaptionAt || null, captionAgeHours: captionAge };
      if (!healthOk) {
        status = enabled ? STATUS.FAIL : STATUS.WARN;
        detail = enabled ? `视觉服务 ${visionLabel} 不可用：${health.timeout ? '探测超时' : health.error || `HTTP ${health.status}`}` : `自动看图已关闭（配置），且视觉服务 ${visionLabel} 不可达`;
      } else if (!enabled) {
        status = STATUS.WARN;
        detail = `视觉服务 ${visionLabel} 健康，但 config.vision.autoCaption.enabled=false（按未启用记 WARN）`;
      } else if (!lastCaptionAt) {
        status = STATUS.WARN;
        detail = `视觉服务 ${visionLabel} 健康，但相册里没有成功看图记录（可能还没收到图）`;
      } else if (captionAge > CONFIG.fresh.visionCaptionWarnHours) {
        status = STATUS.WARN;
        detail = `视觉服务 ${visionLabel} 健康；最近一次自动看图在 ${fmtAgeFromHours(captionAge)} 前（>${CONFIG.fresh.visionCaptionWarnHours}h）`;
      } else {
        status = STATUS.PASS;
        detail = `视觉服务 ${visionLabel} 健康；最近自动看图 ${fmtAgeFromHours(captionAge)} 前（累计 ${captionCount} 条 caption）`;
      }
      // heavy：真跑一次 /describe（只读相册文件，不写任何东西）
      const heavy = { due: ctx.heavyItemDue('vision'), ran: false, skipped: false, status: null, detail: null, ms: 0 };
      if (ctx.heavyItemDue('vision') && status !== STATUS.FAIL) {
        const started = Date.now();
        const img = findAlbumImage(ctx);
        const timeoutMs = Math.max(500, Math.min(CONFIG.timeouts.visionHeavy, ctx.remainingBudgetMs() - 500));
        if (!img) {
          heavy.skipped = true;
          heavy.status = STATUS.WARN;
          heavy.detail = '相册里没有可用的样本图，跳过实调（不推进 heavy 时间戳）';
        } else if (ctx.remainingBudgetMs() < 1200) {
          heavy.skipped = true;
          heavy.status = STATUS.WARN;
          heavy.detail = '总预算不足，跳过视觉实调（不推进 heavy 时间戳）';
        } else {
          // 只有真正发起实调才计入 heavyExecuted（buildPayload 据此推进 6h 时间戳）；
          // 跳过/预算不足不计，避免「没验过却当验过」，把真实验证推迟 6h（复审 P2）。
          heavy.ran = true;
          ctx.heavyExecuted.add('vision');
          const probe = await probeHttp(`${visionBase}/describe`, {
            method: 'POST',
            json: { images: [path.resolve(img.file)], question: 'Describe this image in one short sentence.' },
            timeoutMs,
            wantBuffer: false,
          });
          const text = String(probe.json?.text || '').trim();
          if (probe.timeout) {
            heavy.status = STATUS.WARN;
            heavy.detail = `视觉实调超时（>${timeoutMs}ms，${visionLabel}）`;
          } else if (probe.ok && probe.json?.ok !== false && text) {
            heavy.status = STATUS.PASS;
            heavy.detail = `视觉实调成功（${visionLabel}，${probe.ms}ms）：${text.slice(0, 40)}`;
          } else {
            heavy.status = STATUS.FAIL;
            heavy.detail = `视觉实调失败（${visionLabel}）：${probe.json?.error || probe.error || `HTTP ${probe.status}`}`;
          }
        }
        heavy.ms = Date.now() - started;
        data = { ...data, heavyMs: heavy.ms, heavyText: heavy.detail };
      }
      const finalStatus = heavy.status ? worstStatus(status, heavy.status) : status;
      return { status: finalStatus, detail: heavy.detail ? `${detail}；heavy：${heavy.detail}` : detail, data, heavy };
    },
  },

  // ── 2. 听觉 ────────────────────────────────────────────────────────────
  {
    id: 'hearing',
    name: '听觉（whisper 转写）',
    tier: 'light',
    probe: {
      light: 'whisper-cli --version 可执行；~/.cache/whisper/ggml-small.bin 存在；state/voice-transcripts.json 最近活动',
      heavy: '无（转写一次音频太慢，且没有稳定样本；只验 CLI+模型+最近活动）',
    },
    activitySource: 'state/voice-transcripts.json（没有样本时按 WARN，不算 FAIL）',
    rule: 'CLI 不可执行或模型文件缺失=FAIL；没有语音样本=WARN「无样本」；有样本且 7 天内转写过=PASS，超过 7 天=WARN',
    async run(ctx) {
      const bin = ctx.paths.whisperBin;
      const binSt = statSafe(bin);
      let binExecutable = false;
      if (binSt && binSt.isFile()) {
        try {
          fs.accessSync(bin, fs.constants.X_OK);
          binExecutable = true;
        } catch {
          /* not executable */
        }
      }
      let version = '';
      if (binExecutable) {
        const ver = await runCmd(ctx.commands.whisperVersion[0], ctx.commands.whisperVersion.slice(1), { timeoutMs: CONFIG.timeouts.whisperVersion });
        if (ver.ok) version = (ver.stdout || ver.stderr).split('\n')[0].trim();
        else if (ver.timedOut) version = 'timeout';
        else version = `error:${ver.error || ver.code}`;
      }
      const model = ctx.paths.whisperModel;
      const modelSt = statSafe(model);
      const modelOk = Boolean(modelSt && modelSt.isFile() && modelSt.size > 0);
      let transcriptAge = null;
      let transcriptCount = 0;
      let sampleNote = '';
      const transcriptsFile = ctx.paths.voiceTranscripts;
      if (!isFile(transcriptsFile)) {
        sampleNote = '无语音样本（voice-transcripts.json 不存在）';
      } else {
        const raw = readJson(transcriptsFile, null);
        let lastAt = 0;
        if (Array.isArray(raw)) {
          for (const row of raw) {
            const at = toMs(row?.at ?? row?.time ?? row?.ts);
            if (at) {
              transcriptCount += 1;
              if (at > lastAt) lastAt = at;
            }
          }
        } else if (raw && typeof raw === 'object') {
          for (const row of Object.values(raw)) {
            const at = toMs(row?.at ?? row?.time ?? row?.ts);
            if (at) {
              transcriptCount += 1;
              if (at > lastAt) lastAt = at;
            }
          }
        }
        if (!lastAt) {
          const st = statSafe(transcriptsFile);
          lastAt = st ? st.mtimeMs : 0;
        }
        transcriptAge = ageHours(lastAt, ctx.now);
      }
      let status;
      let detail;
      if (!binExecutable) {
        status = STATUS.FAIL;
        detail = `whisper-cli 不可执行（${bin}）${version && version !== 'timeout' ? `：${version}` : ''}`;
      } else if (version === 'timeout') {
        status = STATUS.WARN;
        detail = 'whisper-cli --version 超时';
      } else if (!version || /^error:/.test(version)) {
        status = STATUS.FAIL;
        detail = `whisper-cli 执行失败：${version || '无输出'}`;
      } else if (!modelOk) {
        status = STATUS.FAIL;
        detail = `whisper 模型文件缺失：${model}`;
      } else if (!isFile(transcriptsFile)) {
        status = STATUS.WARN;
        detail = `whisper 可执行、模型在（${version}）；但无语音样本（WARN，不算 FAIL）`;
      } else if (transcriptAge != null && transcriptAge <= CONFIG.fresh.hearingTranscriptWarnHours) {
        status = STATUS.PASS;
        detail = `whisper ${version}；模型在；最近转写 ${fmtAgeFromHours(transcriptAge)} 前（${transcriptCount} 条样本）`;
      } else {
        status = STATUS.WARN;
        detail = `whisper/模型正常，但 ${fmtAgeFromHours(transcriptAge)} 没有转写记录（可能最近没语音）`;
      }
      return {
        status,
        detail,
        data: { bin, binExecutable, version, model, modelOk, transcripts: transcriptCount, transcriptAgeHours: transcriptAge, sampleNote: sampleNote || undefined },
      };
    },
  },

  // ── 3. B 站链路 ────────────────────────────────────────────────────────
  {
    id: 'bili',
    name: 'B站链路（bili_watch）',
    tier: 'light+heavy',
    probe: {
      light: '解析 dsh-bili-watch 的 bili-watch CLI 可执行；~/.dsh/surfcore/bili/credentials.json 的 sessdata 非空；tool-calls 里最近 bili_watch',
      heavy: '无副作用深度校验：node --check 校验 CLI 语法（不执行：look.mjs 一加载就会写 ~/.dsh/bili-watch/cache）、插件 package.json/deps 布局；开关打开才真跑 CLI',
    },
    activitySource: 'state/tool-calls.jsonl(.1) 里 tool=bili_watch 的 result 行',
    rule: 'CLI 缺失/不可执行、凭据缺失或 sessdata 空=FAIL；最近 24h 调用=PASS，24h~7d=WARN，>7d=WARN；heavy 静态校验失败=FAIL、布局缺件=WARN、超时=WARN；跳过不计入 6h 轮转',
    async run(ctx) {
      const cli = resolveBiliCli(ctx);
      const creds = readJson(ctx.paths.biliCreds, null) || {};
      const sessdata = String(creds?.sessdata || '').trim();
      const hasCreds = sessdata.length >= CONFIG.limits.biliSessdataMinLength;
      const calls = scanBiliCalls(ctx);
      const lastAge = ageHours(calls.lastAt, ctx.now);
      let status;
      let detail;
      if (!cli) {
        status = STATUS.FAIL;
        detail = 'bili-watch CLI 不可执行（dsh-bili-watch 插件的 tools/look.mjs 没找到）';
      } else if (!hasCreds) {
        status = STATUS.FAIL;
        detail = `B站凭据缺失或 sessdata 为空（${ctx.paths.biliCreds}）`;
      } else if (!calls.lastAt) {
        status = STATUS.WARN;
        detail = 'CLI/凭据正常，但没有 bili_watch 调用记录（她可能还没用过）';
      } else if (lastAge <= CONFIG.fresh.biliRecentCallHours) {
        status = STATUS.PASS;
        detail = `bili-watch 可用、凭据在；最近 bili_watch 调用 ${fmtAgeFromHours(lastAge)} 前（${calls.lastOk ? '成功' : '失败'}）`;
      } else if (lastAge <= CONFIG.fresh.biliStaleCallHours) {
        status = STATUS.WARN;
        detail = `bili-watch 可用、凭据在；但最近一次 bili_watch 在 ${fmtAgeFromHours(lastAge)} 前（>24h）`;
      } else {
        status = STATUS.WARN;
        detail = `bili-watch 可用、凭据在；但超过 7 天没有 bili_watch 调用（${fmtAgeFromHours(lastAge)}）`;
      }
      const heavy = { due: ctx.heavyItemDue('bili'), ran: false, skipped: false, status: null, detail: null, ms: 0, data: null };
      if (ctx.heavyItemDue('bili') && status !== STATUS.FAIL) {
        const started = Date.now();
        if (ctx.remainingBudgetMs() < 600) {
          heavy.skipped = true;
          heavy.status = STATUS.WARN;
          heavy.detail = '总预算不足，跳过 bili 深度校验（不推进 heavy 时间戳）';
        } else if (sideEffectsAllowed(ctx)) {
          // 显式副作用开关：真实跑一次 CLI（会写 ~/.dsh/bili-watch/cache 的 marker/runs.jsonl，见 README）
          heavy.ran = true;
          ctx.heavyExecuted.add('bili');
          const timeoutMs = Math.max(500, Math.min(CONFIG.timeouts.biliHeavy, ctx.remainingBudgetMs() - 300));
          const r = await runCmd(cli.command, [...(cli.args || [])], { timeoutMs, cwd: ctx.root });
          const out = `${r.stdout}\n${r.stderr}`;
          if (r.timedOut) {
            heavy.status = STATUS.WARN;
            heavy.detail = `真实执行超时（>${timeoutMs}ms）`;
          } else if (r.ok && /用法|usage/i.test(out)) {
            heavy.status = STATUS.PASS;
            heavy.detail = `真实执行通过（${r.ms}ms，只打印用法，未发网络请求；副作用开关已开）`;
          } else {
            heavy.status = STATUS.FAIL;
            heavy.detail = `真实执行失败：exit=${r.code} ${String(r.error || '').slice(0, 80)}`;
          }
        } else {
          // 默认：无副作用深度校验（不执行 look.mjs，避免它加载时写 cache）
          heavy.ran = true;
          ctx.heavyExecuted.add('bili');
          const check = await checkBiliCliStatic(ctx, cli);
          heavy.status = check.status;
          heavy.detail = check.detail;
          heavy.data = check.data;
        }
        heavy.ms = Date.now() - started;
      }
      const finalStatus = heavy.status ? worstStatus(status, heavy.status) : status;
      return {
        status: finalStatus,
        detail: heavy.detail ? `${detail}；heavy：${heavy.detail}` : detail,
        data: { cli: cli?.path || null, hasCreds, lastCallAt: calls.lastAt || null, lastCallAgeHours: lastAge, lastCallOk: calls.lastOk, calls: calls.count },
        heavy,
      };
    },
  },

  // ── 4. 生图 ────────────────────────────────────────────────────────────
  {
    id: 'draw',
    name: '生图（ComfyUI + 出图记录）',
    tier: 'light',
    probe: {
      light: '探测配置里的 ComfyUI 端口（config.socialV2.draw.comfyUrl，规格端口 5190 也探）；必须看到 ComfyUI 特征（/system_stats 的 system/devices，或首页 HTML 含 ComfyUI）才算活；读 state/draws 最近出图 + draw-quota',
      heavy: '无（真正生成一张图要几十秒且占 GPU，不适合自检；只做端口/记录）',
    },
    activitySource: 'state/draws/ 最新文件 mtime + state/draw-quota.json',
    rule: 'draw.enabled=false=WARN「已关闭」；端口确认是 ComfyUI=PASS（最近出图只记录不算证据）；端口被非 ComfyUI 服务占用=WARN「不能证明生图可用」；未启动=WARN；最近 30 天没出图只记录不判错',
    async run(ctx) {
      const cfg = readJson(ctx.paths.config, {}) || {};
      const drawCfg = cfg?.socialV2?.draw || {};
      const enabled = drawCfg.enabled !== false;
      const ports = [];
      try {
        const url = new URL(String(drawCfg.comfyUrl || ''));
        if (url.port) ports.push(Number(url.port));
      } catch {
        /* 配置里没有合法 URL */
      }
      ports.push(CONFIG.ports.comfyui);
      const uniquePorts = [...new Set(ports.filter((p) => Number.isInteger(p) && p > 0))];
      // 只回 HTTP 不够：8188/5190 可能被别的服务占用（复审 P2「假 PASS」）。
      // ComfyUI 特征：/system_stats 返回 {system,devices}，或首页 HTML 含 "ComfyUI"。
      const probeComfy = async (port) => {
        const stats = await probeHttp(`http://127.0.0.1:${port}/system_stats`, { timeoutMs: CONFIG.timeouts.comfyProbe });
        if (stats.ok && stats.json && (stats.json.system || stats.json.devices)) return { verified: true, evidence: '/system_stats' };
        const root = await probeHttp(`http://127.0.0.1:${port}/`, { timeoutMs: CONFIG.timeouts.comfyProbe });
        const text = String(root.text || '');
        if (root.status > 0 && root.status < 500) {
          return { verified: /comfyui/i.test(text), evidence: /comfyui/i.test(text) ? '首页 HTML 含 ComfyUI' : `HTTP ${root.status} 但不是 ComfyUI` };
        }
        if (stats.status > 0 && stats.status < 500) return { verified: false, evidence: `HTTP ${stats.status} 但不是 ComfyUI` };
        return { verified: false, evidence: null };
      };
      let alivePort = 0;
      let aliveEvidence = '';
      let foreignPort = 0;
      let foreignEvidence = '';
      for (const port of uniquePorts) {
        const r = await probeComfy(port);
        if (r.verified) {
          alivePort = port;
          aliveEvidence = r.evidence;
          break;
        }
        if (r.evidence && !foreignPort) {
          foreignPort = port;
          foreignEvidence = r.evidence;
        }
      }
      const latestDraw = latestFileIn(ctx.paths.draws, (name) => /\.(png|jpe?g|webp)$/i.test(name));
      const drawAgeDays = latestDraw ? (ctx.now - latestDraw.mtimeMs) / 86_400_000 : null;
      const quota = readJson(ctx.paths.drawQuota, null);
      const drawNote = `最近出图${latestDraw ? ` ${fmtAgeFromHours(ageHours(latestDraw.mtimeMs, ctx.now))} 前` : '无记录'}${quota?.day ? `；配额 ${quota.used ?? 0}/${quota.limit ?? '?'}（${quota.day}）` : ''}`;
      let status;
      let detail;
      if (!enabled) {
        status = STATUS.WARN;
        detail = `生图已关闭（config.socialV2.draw.enabled=false）${alivePort ? `；端口 :${alivePort} 其实在，但按设计不启用` : ''}`;
      } else if (alivePort) {
        status = STATUS.PASS;
        detail = `ComfyUI 在 :${alivePort}（${aliveEvidence}）；${drawNote}`;
      } else if (foreignPort) {
        status = STATUS.WARN;
        detail = `端口 :${foreignPort} 有 HTTP 服务但不是 ComfyUI（${foreignEvidence}），不能证明生图可用${drawAgeDays != null ? `；最近出图 ${drawAgeDays.toFixed(1)} 天前` : ''}`;
      } else {
        status = STATUS.WARN;
        detail = `ComfyUI 未启动（探测端口 ${uniquePorts.join('/')}；按需拉起，不算 FAIL）${drawAgeDays != null ? `；最近出图 ${drawAgeDays.toFixed(1)} 天前` : '；无出图记录'}`;
      }
      return {
        status,
        detail,
        data: {
          enabled,
          configuredUrl: drawCfg.comfyUrl || null,
          ports: uniquePorts,
          alivePort,
          aliveEvidence: aliveEvidence || null,
          foreignPort: foreignPort || null,
          lastDrawAt: latestDraw?.mtimeMs || null,
          lastDrawAgeDays: drawAgeDays,
          quotaDay: quota?.day || null,
          quotaUsed: quota?.used ?? null,
        },
      };
    },
  },

  // ── 5. 记忆 ────────────────────────────────────────────────────────────
  {
    id: 'memory',
    name: '记忆（8080 服务 + digest + 记忆卡 + 备份）',
    tier: 'light',
    probe: {
      light: 'GET :8080/health；state/memory-digest-runs.jsonl 最近运行；记忆卡 prompt 文件 mtime；记忆卡 JSON 完整性；~/.dsh/surfcore/backups 最新备份',
      heavy: '无（记忆整理/写卡是桥接插件的事，自检只读它们落下的状态）',
    },
    activitySource: 'state/memory-digest-runs.jsonl、角色 memory/ 下 memory-card-prompt-qq*.md 与 memory-card.json、~/.dsh/surfcore/backups/',
    rule: '8080 不可用=FAIL；digest >54h=FAIL、>30h=WARN；prompt >72h=FAIL、>26h=WARN；记忆卡 JSON 解析失败=FAIL、维护 >48h=WARN；备份 >72h=FAIL、>30h=WARN',
    async run(ctx) {
      const health = await probeHttp(`http://127.0.0.1:${ctx.ports.memory}/health`, { timeoutMs: CONFIG.timeouts.httpHealth });
      const memoryOk = health.ok && health.json?.ok !== false;
      const digestRows = readJsonlRows(ctx.paths.memoryDigestRuns, 256 * 1024);
      let digestAt = 0;
      for (const row of digestRows) {
        const at = toMs(row?.at ?? row?.time);
        if (at > digestAt) digestAt = at;
      }
      const digestJson = readJson(ctx.paths.memoryDigest, null);
      const digestJsonAt = toMs(digestJson?.at);
      if (digestJsonAt > digestAt) digestAt = digestJsonAt;
      const digestAge = ageHours(digestAt, ctx.now);
      const char = resolveCharacterMemory(ctx);
      const promptAge = ageHours(char.promptMtime, ctx.now);
      let card = null;
      let cardParseOk = false;
      let cardMaintAge = null;
      if (char.cardFile) {
        card = readJson(char.cardFile, null);
        cardParseOk = Boolean(card && typeof card === 'object');
        if (cardParseOk) cardMaintAge = ageHours(toMs(card.lastMaintenanceAt ?? card.updatedAt), ctx.now);
      }
      const backup = latestBackup(ctx);
      const backupAge = backup ? ageHours(backup.mtimeMs, ctx.now) : null;
      const notes = [];
      let status = memoryOk ? STATUS.PASS : STATUS.FAIL;
      notes.push(memoryOk ? `8080 健康（记忆 ${health.json?.stats?.memories ?? '?'} 条）` : `8080 不可用：${health.timeout ? '超时' : health.error || `HTTP ${health.status}`}`);
      // digest
      if (!digestAt) {
        status = worstStatus(status, STATUS.WARN);
        notes.push('digest 无运行记录');
      } else if (digestAge > CONFIG.fresh.memoryDigestFailHours) {
        status = worstStatus(status, STATUS.FAIL);
        notes.push(`digest ${fmtAgeFromHours(digestAge)} 前（>${CONFIG.fresh.memoryDigestFailHours}h）`);
      } else if (digestAge > CONFIG.fresh.memoryDigestPassHours) {
        status = worstStatus(status, STATUS.WARN);
        notes.push(`digest ${fmtAgeFromHours(digestAge)} 前（>${CONFIG.fresh.memoryDigestPassHours}h）`);
      } else {
        notes.push(`digest ${fmtAgeFromHours(digestAge)} 前`);
      }
      // 记忆卡 prompt
      if (!char.promptFile) {
        status = worstStatus(status, STATUS.WARN);
        notes.push('未找到记忆卡 prompt 文件');
      } else if (promptAge > CONFIG.fresh.memoryPromptFailHours) {
        status = worstStatus(status, STATUS.FAIL);
        notes.push(`记忆卡 prompt ${fmtAgeFromHours(promptAge)} 未更新（>${CONFIG.fresh.memoryPromptFailHours}h）`);
      } else if (promptAge > CONFIG.fresh.memoryPromptWarnHours) {
        status = worstStatus(status, STATUS.WARN);
        notes.push(`记忆卡 prompt ${fmtAgeFromHours(promptAge)} 未更新`);
      } else {
        notes.push(`记忆卡 prompt ${fmtAgeFromHours(promptAge)} 前`);
      }
      // 记忆卡完整性
      if (!char.cardFile) {
        status = worstStatus(status, STATUS.WARN);
        notes.push('未找到 memory-card.json');
      } else if (!cardParseOk) {
        status = worstStatus(status, STATUS.FAIL);
        notes.push('memory-card.json 解析失败（可能损坏）');
      } else if (cardMaintAge != null && cardMaintAge > CONFIG.fresh.memoryCardMaintWarnHours) {
        status = worstStatus(status, STATUS.WARN);
        notes.push(`记忆卡维护 ${fmtAgeFromHours(cardMaintAge)} 前（>${CONFIG.fresh.memoryCardMaintWarnHours}h）`);
      }
      // 备份（交付里的「事务/备份状态」：只读最新备份是否还在按时落）
      if (!backup) {
        status = worstStatus(status, STATUS.WARN);
        notes.push('没有找到记忆卡备份');
      } else if (backupAge > CONFIG.fresh.memoryBackupFailHours) {
        status = worstStatus(status, STATUS.FAIL);
        notes.push(`最新备份 ${fmtAgeFromHours(backupAge)} 前（>${CONFIG.fresh.memoryBackupFailHours}h）`);
      } else if (backupAge > CONFIG.fresh.memoryBackupWarnHours) {
        status = worstStatus(status, STATUS.WARN);
        notes.push(`最新备份 ${fmtAgeFromHours(backupAge)} 前（>${CONFIG.fresh.memoryBackupWarnHours}h）`);
      } else {
        notes.push(`备份 ${fmtAgeFromHours(backupAge)} 前`);
      }
      if (cardParseOk) notes.push(`卡内 ${Array.isArray(card.records) ? card.records.length : 0} 条热记录`);
      return {
        status,
        detail: notes.join('；'),
        data: {
          up: memoryOk,
          memories: health.json?.stats?.memories ?? null,
          digestAt: digestAt || null,
          digestAgeHours: digestAge,
          promptFile: char.promptFile,
          promptAgeHours: promptAge,
          cardFile: char.cardFile,
          cardParseOk,
          cardRecords: cardParseOk && Array.isArray(card.records) ? card.records.length : null,
          cardMaintAgeHours: cardMaintAge,
          backupFile: backup?.file || null,
          backupAgeHours: backupAge,
        },
      };
    },
  },

  // ── 6. 日记 / 叙事 ─────────────────────────────────────────────────────
  {
    id: 'diary',
    name: '日记 / 叙事',
    tier: 'light',
    probe: {
      light: 'state/diary/<今天>.md 是否存在且有内容；state/narrative.jsonl 最近一条的 date/at',
      heavy: '无（写日记/叙事由桥接定时器负责，自检只验产物）',
    },
    activitySource: 'state/diary/ 今日文件 + state/narrative.jsonl 最后一行',
    rule: '今天有日记=PASS；09:30 第一段写入时间前「今天没日记」算正常（不升级 FAIL）；过 09:30 后今天缺=WARN；今天+昨天都缺且已过 09:30=FAIL；叙事 36h 内=PASS、72h 内=WARN、>72h=FAIL',
    async run(ctx) {
      const today = localDateString(ctx.now);
      const diaryFile = path.join(ctx.paths.diary, `${today}.md`);
      const diaryText = readText(diaryFile, 256 * 1024);
      const diaryOk = diaryText.trim().length >= CONFIG.limits.diaryMinChars;
      // 第一段 09:30 才写：在它之前今天缺不算缺（复审 P2：凌晨 00:00~09:29 会提前判「连续 2 天缺」FAIL）
      const minuteOfDay = new Date(ctx.now).getHours() * 60 + new Date(ctx.now).getMinutes();
      const todayDue = minuteOfDay >= CONFIG.fresh.diaryFirstSlotMinuteOfDay;
      const yesterday = localDateString(ctx.now - 86_400_000);
      let yesterdayMissing = false;
      if (!diaryOk) {
        const yText = readText(path.join(ctx.paths.diary, `${yesterday}.md`), 256 * 1024);
        yesterdayMissing = yText.trim().length < CONFIG.limits.diaryMinChars;
      }
      const narrativeRows = readJsonlRows(ctx.paths.narrative, 512 * 1024);
      let narrativeAt = 0;
      let narrativeDate = '';
      for (const row of narrativeRows) {
        const at = toMs(row?.at ?? row?.time ?? row?.date);
        if (at > narrativeAt) {
          narrativeAt = at;
          narrativeDate = String(row?.date || '');
        }
      }
      const narrativeAge = ageHours(narrativeAt, ctx.now);
      let status = STATUS.PASS;
      const notes = [];
      if (diaryOk) {
        notes.push(`今天日记 ${diaryText.trim().length} 字`);
      } else if (!todayDue) {
        // 第一段还没到点：今天缺是正常的，最多提示昨天也缺（等今天到点再判，不升级）
        if (yesterdayMissing) {
          status = worstStatus(status, STATUS.WARN);
          notes.push(`今天第 1 段（09:30）还没到写入时间；昨天日记也缺，等今天到点后再判`);
        } else {
          notes.push('今天第 1 段日记还没到写入时间（09:30）');
        }
      } else if (yesterdayMissing) {
        status = worstStatus(status, STATUS.FAIL);
        notes.push('今天和昨天都没有日记（日记链路可能断了）');
      } else {
        status = worstStatus(status, STATUS.WARN);
        notes.push('今天还没有日记');
      }
      if (!narrativeAt) {
        status = worstStatus(status, STATUS.WARN);
        notes.push('没有叙事记录');
      } else if (narrativeAge > CONFIG.fresh.narrativeFailHours) {
        status = worstStatus(status, STATUS.FAIL);
        notes.push(`叙事 ${fmtAgeFromHours(narrativeAge)} 前（>${CONFIG.fresh.narrativeFailHours}h）`);
      } else if (narrativeAge > CONFIG.fresh.narrativeWarnHours) {
        status = worstStatus(status, STATUS.WARN);
        notes.push(`叙事 ${fmtAgeFromHours(narrativeAge)} 前（>${CONFIG.fresh.narrativeWarnHours}h）`);
      } else {
        notes.push(`叙事 ${fmtAgeFromHours(narrativeAge)} 前（${narrativeDate || '无日期'}）`);
      }
      return {
        status,
        detail: notes.join('；'),
        data: { diaryFile, diaryChars: diaryText.trim().length, todayDue, minuteOfDay, yesterdayMissing, narrativeAt: narrativeAt || null, narrativeAgeHours: narrativeAge, narrativeDate },
      };
    },
  },

  // ── 7. QQ ──────────────────────────────────────────────────────────────
  {
    id: 'qq',
    name: 'QQ（SnowLuma 在线 + 发送成功率 + 队列积压）',
    tier: 'light',
    probe: {
      light: 'GET :3100/api/status 看 snowluma 快照（兜底 POST :3000/get_login_info）；扫 state/bridge.log(.1) 24h 的发送成功/失败/积压补发行',
      heavy: '无（发消息会打扰用户，违反只读约束；发送证据从桥接日志拿）',
    },
    activitySource: 'state/bridge.log / bridge.log.1（桥接发送日志）+ :3100/api/status 的 snowluma 快照',
    rule: 'SnowLuma/桥接不可达或账号不在线=FAIL；24h 发送失败 >=3 次，或（24h 发送样本 >=10 且失败率 >20%）=FAIL；1~2 次=WARN（样本 <10 时只按偶发 WARN，不按比率判）；积压补发 >=3 次=WARN；24h 无发送样本=WARN；其余 PASS',
    async run(ctx) {
      const token = readText(ctx.paths.consoleToken, 4096).trim();
      const bridge = await probeHttp(`http://127.0.0.1:${ctx.ports.bridge}/api/status`, {
        timeoutMs: CONFIG.timeouts.httpStatus,
        headers: token ? { 'x-console-token': token } : {},
      });
      let online = null;
      let degraded = null;
      let bridgeReachable = bridge.status > 0;
      let lastPacketAgoMs = null;
      let hint = '';
      if (bridge.ok && bridge.json?.snowluma) {
        const snap = bridge.json.snowluma;
        online = snap.accountOnline === true || snap.connected === true;
        degraded = snap.degraded === true;
        lastPacketAgoMs = snap.lastPacketAgoMs ?? null;
        hint = String(snap.hint || '');
      } else {
        const cfg = readJson(ctx.paths.config, {}) || {};
        const slToken = String(cfg?.snowluma?.accessToken || '');
        const sl = await probeHttp(`http://127.0.0.1:${ctx.ports.snowluma}/get_login_info`, {
          method: 'POST',
          json: {},
          headers: slToken ? { authorization: `Bearer ${slToken}` } : {},
          timeoutMs: 2000,
        });
        online = sl.ok && sl.json?.status === 'ok';
        bridgeReachable = bridgeReachable || sl.status > 0;
      }
      const sends = scanBridgeLogSends(ctx);
      const failRatio = sends.total > 0 ? sends.fail / sends.total : 0;
      let status = STATUS.PASS;
      const notes = [];
      if (!bridgeReachable) {
        status = STATUS.FAIL;
        notes.push(`桥接 3100 不可达：${bridge.timeout ? '超时' : bridge.error || `HTTP ${bridge.status}`}`);
      } else if (online === false) {
        status = STATUS.FAIL;
        notes.push('SnowLuma/QQ 账号不在线');
      } else if (online == null) {
        status = STATUS.WARN;
        notes.push('拿不到 SnowLuma 在线状态');
      } else {
        notes.push(`SnowLuma 在线${degraded ? '（降级：上游接收链路异常）' : ''}${lastPacketAgoMs != null ? `，最近事件包 ${Math.round(lastPacketAgoMs / 1000)}s 前` : ''}`);
      }
      if (degraded) status = worstStatus(status, STATUS.WARN);
      // 最小样本闸：失败率分支只在样本 >= qqFailRatioMinSamples 时才用。
      // 复审 P1-2：桥接重启后 bridge.log 从零开始，1 失败/2 发送 = 50% 曾被判 FAIL（与 README「1~2 次=WARN」矛盾）。
      const ratioApplies = sends.total >= CONFIG.fresh.qqFailRatioMinSamples;
      const failByCount = sends.fail >= CONFIG.fresh.qqFailFailCount;
      const failByRatio = ratioApplies && failRatio > CONFIG.fresh.qqFailFailRatio;
      if (failByCount || failByRatio) {
        status = worstStatus(status, STATUS.FAIL);
        notes.push(`24h 发送失败 ${sends.fail}/${sends.total}（${(failRatio * 100).toFixed(0)}%，${failByRatio ? '失败率超阈值' : '失败次数超阈值'}）`);
      } else if (sends.fail >= CONFIG.fresh.qqFailWarnCount) {
        status = worstStatus(status, STATUS.WARN);
        notes.push(`24h 发送失败 ${sends.fail}/${sends.total}${ratioApplies ? '' : `（样本不足 ${CONFIG.fresh.qqFailRatioMinSamples} 条，按偶发 WARN，不按比率判）`}`);
      } else {
        notes.push(`24h 发送成功 ${sends.success} 失败 ${sends.fail}`);
      }
      if (sends.total === 0) {
        status = worstStatus(status, STATUS.WARN);
        notes.push('24h 内没有发送样本（不能证明发送链路可用）');
      }
      if (sends.backlog >= CONFIG.fresh.qqBacklogWarnCount) {
        status = worstStatus(status, STATUS.WARN);
        notes.push(`24h 内积压补发 ${sends.backlog} 次`);
      } else if (sends.backlog > 0) {
        notes.push(`积压补发 ${sends.backlog} 次（轻微，不判错）`);
      }
      if (hint) notes.push(`桥接提示：${hint.slice(0, 80)}`);
      return {
        status,
        detail: notes.join('；'),
        data: {
          online,
          degraded,
          bridgeReachable,
          lastPacketAgoMs,
          success: sends.success,
          fail: sends.fail,
          total: sends.total,
          failRatio,
          ratioApplies,
          minSamples: CONFIG.fresh.qqFailRatioMinSamples,
          backlog: sends.backlog,
          lastSendAt: sends.lastSendAt || null,
          logFilesRead: sends.filesRead,
          windowHours: CONFIG.limits.qqWindowHours,
        },
      };
    },
  },

  // ── 8. 定时任务 ────────────────────────────────────────────────────────
  {
    id: 'schedule',
    name: '定时任务（DSH schedule）',
    tier: 'light',
    probe: {
      light: '读 ~/.dsh/storages/schedule.json 的 tables.tasks，统计 active 数量与最近的任务名',
      heavy: '无（不调 DSH，避免和正在跑的会话抢资源）',
    },
    activitySource: '~/.dsh/storages/schedule.json（DSH 的定时任务存储，只读）',
    rule: '文件解析失败=FAIL；没有 active 任务=WARN；至少有 1 个 active=PASS',
    async run(ctx) {
      const st = statSafe(ctx.paths.schedule);
      const data = readJson(ctx.paths.schedule, null);
      if (!st) {
        return { status: STATUS.WARN, detail: '没有 schedule.json（可能从未建过定时任务）', data: { exists: false } };
      }
      if (!data || !data.tables || !data.tables.tasks) {
        return { status: STATUS.FAIL, detail: 'schedule.json 解析失败或结构异常', data: { exists: true } };
      }
      const tasks = Object.values(data.tables.tasks);
      const active = tasks.filter((t) => t && t.status === 'active');
      const titles = active.map((t) => String(t?.record?.title || '')).filter(Boolean).slice(0, 5);
      if (!active.length) {
        return { status: STATUS.WARN, detail: `定时任务 ${tasks.length} 个，但没有 active 的`, data: { total: tasks.length, active: 0, titles } };
      }
      return {
        status: STATUS.PASS,
        detail: `active ${active.length}/${tasks.length}${titles.length ? `：${titles.join(' / ')}` : ''}`,
        data: { total: tasks.length, active: active.length, titles },
      };
    },
  },

  // ── 9. 3D 房间 ─────────────────────────────────────────────────────────
  {
    id: 'room',
    name: '3D 房间（roomlab :5180）',
    tier: 'light',
    probe: { light: 'GET http://127.0.0.1:5180/，200 且返回 HTML 页面', heavy: '无（页面是 WebGL 场景，自检不跑浏览器）' },
    activitySource: '端口 HTTP 响应（roomlab/server.mjs）',
    rule: 'HTTP 200=PASS；连不上/非 200/端口能连但不回（挂起）=FAIL（本机 2.5s 不响应即假活）',
    async run(ctx) {
      const probe = await probeHttp(`http://127.0.0.1:${ctx.ports.room}/`, { timeoutMs: CONFIG.timeouts.httpHealth });
      if (probe.status === 200 && probe.text) {
        return { status: STATUS.PASS, detail: `房间页面可访问（HTTP 200，${probe.text.length} 字节）`, data: { status: probe.status, ms: probe.ms } };
      }
      const verdict = httpVerdict(probe, '3D 房间 5180');
      return { ...verdict, data: { status: probe.status, ms: probe.ms } };
    },
  },

  // ── 10. 桌宠 ───────────────────────────────────────────────────────────
  {
    id: 'pet',
    name: '桌宠进程（桌宠 pid）',
    tier: 'light',
    probe: { light: 'pgrep -f "pet/app/data/profile"（和 selfcheck.py 同口径），有 pid 即活', heavy: '无' },
    activitySource: '进程表',
    rule: '有 pid=PASS；没在跑=WARN「按未启用处理」（桌宠是可选的具身玩具，自检不擅自拉起）；pgrep 不可用=WARN',
    async run(ctx) {
      const r = await runCmd(ctx.commands.pet[0], ctx.commands.pet.slice(1), { timeoutMs: CONFIG.timeouts.petLookup });
      if (r.timedOut) return { status: STATUS.WARN, detail: 'pgrep 超时', data: { running: null } };
      if (!r.ok && r.code === 1) return { status: STATUS.WARN, detail: '桌宠没在跑（按未启用处理，不擅自拉起）', data: { running: false, pid: null } };
      if (!r.ok) return { status: STATUS.WARN, detail: `pgrep 不可用：${r.error || r.code}`, data: { running: null } };
      const pids = r.stdout.split(/\s+/).filter((x) => /^\d+$/.test(x));
      if (!pids.length) return { status: STATUS.WARN, detail: '桌宠没在跑（按未启用处理）', data: { running: false, pid: null } };
      return { status: STATUS.PASS, detail: `桌宠在跑（pid ${pids[0]}）`, data: { running: true, pid: Number(pids[0]) } };
    },
  },

  // ── 11. TTS ────────────────────────────────────────────────────────────
  {
    id: 'tts',
    name: 'TTS（语音合成 :8766）',
    tier: 'light+heavy',
    probe: {
      light: 'GET http://127.0.0.1:8766/health',
      heavy: '无副作用：GET /v1/voices 验引擎音色表 + 解析服务脚本核对 GPT/SoVITS 权重、参考音频、ffmpeg 都在（不合成）；开关打开才真合成',
    },
    activitySource: 'TTS 服务健康端点 + /v1/voices + 服务脚本里的引擎资源路径',
    rule: '健康端点不可用/挂起=FAIL；heavy：引擎资源缺失=FAIL、音色表异常=WARN（旧版 404 不算坏）、超时=WARN；不产生副作用（开关打开才真实合成）',
    async run(ctx) {
      const health = await probeHttp(`http://127.0.0.1:${ctx.ports.tts}/health`, { timeoutMs: CONFIG.timeouts.httpHealth });
      const healthOk = health.ok && health.json?.ok !== false;
      let status;
      let detail;
      if (healthOk) {
        status = STATUS.PASS;
        detail = `TTS 健康（${health.json?.voice || '未知音色'}）`;
      } else if (health.timeout) {
        // 端口能连但不回 = 假活/挂起，不是「慢」：与 vision/memory 口径一致记 FAIL（复审 P2）
        status = STATUS.FAIL;
        detail = `TTS 健康端点能连但不响应（探测超时 >${health.ms}ms，疑似挂起）`;
      } else {
        status = STATUS.FAIL;
        detail = `TTS 8766 不可用：${health.error || `HTTP ${health.status}`}`;
      }
      const heavy = { due: ctx.heavyItemDue('tts'), ran: false, skipped: false, status: null, detail: null, ms: 0, data: null };
      if (ctx.heavyItemDue('tts') && status !== STATUS.FAIL) {
        const started = Date.now();
        if (ctx.remainingBudgetMs() < 800) {
          heavy.skipped = true;
          heavy.status = STATUS.WARN;
          heavy.detail = '总预算不足，跳过 TTS 深度校验（不推进 heavy 时间戳）';
        } else if (sideEffectsAllowed(ctx)) {
          // 显式副作用开关：真实合成一次（服务会写 state/voice-prosody.json，见 README）
          heavy.ran = true;
          ctx.heavyExecuted.add('tts');
          const timeoutMs = Math.max(500, Math.min(CONFIG.timeouts.ttsHeavy, ctx.remainingBudgetMs() - 400));
          const probe = await probeHttp(`http://127.0.0.1:${ctx.ports.tts}/tts`, {
            method: 'POST',
            json: { text: '体检', voice: 'xiaoman' },
            timeoutMs,
            wantBuffer: true,
          });
          const buf = probe.buffer;
          const isWav = Boolean(buf && buf.length > 4096 && buf.subarray(0, 4).toString('ascii') === 'RIFF');
          if (probe.timeout) {
            heavy.status = STATUS.WARN;
            heavy.detail = `真实合成超时（>${timeoutMs}ms）`;
          } else if (probe.ok && isWav) {
            heavy.status = STATUS.PASS;
            heavy.detail = `真实合成成功（${probe.ms}ms，${buf.length} 字节 WAV；副作用开关已开，服务写了 voice-prosody.json）`;
          } else {
            heavy.status = STATUS.FAIL;
            heavy.detail = `真实合成失败：${probe.json?.error || probe.error || `HTTP ${probe.status}`}${buf ? `，${buf.length} 字节` : ''}`;
          }
        } else {
          // 默认：只探可用性，不合成、不产生副作用
          heavy.ran = true;
          ctx.heavyExecuted.add('tts');
          const notes = [];
          let hStatus = STATUS.PASS;
          const voices = await probeHttp(`http://127.0.0.1:${ctx.ports.tts}/v1/voices`, { timeoutMs: CONFIG.timeouts.ttsVoices });
          const voiceList = Array.isArray(voices.json?.voices) ? voices.json.voices : null;
          if (voices.timeout) {
            hStatus = worstStatus(hStatus, STATUS.WARN);
            notes.push('/v1/voices 探测超时');
          } else if (voices.ok && voiceList && voiceList.length) {
            notes.push(`引擎音色表可读（${voiceList.length} 个音色：${voiceList.map((v) => v?.name).filter(Boolean).slice(0, 3).join('/')}）`);
          } else if (voices.status === 404) {
            hStatus = worstStatus(hStatus, STATUS.WARN);
            notes.push('服务未提供 /v1/voices（旧版），以引擎资源核对为准');
          } else {
            hStatus = worstStatus(hStatus, STATUS.WARN);
            notes.push(`/v1/voices 异常（HTTP ${voices.status}）`);
          }
          const res = discoverTtsResources(ctx);
          const keys = Object.keys(res.resources);
          const missing = keys.filter((k) => !res.resources[k].exists);
          const okCount = keys.length - missing.length;
          if (!res.serverReadable) {
            hStatus = worstStatus(hStatus, STATUS.WARN);
            notes.push(`找不到 TTS 服务脚本（${res.serverFile}），跳过引擎资源核对`);
          } else if (missing.length) {
            hStatus = STATUS.FAIL;
            notes.push(`引擎资源缺失：${missing.map((k) => `${k}(${res.resources[k].file || '未在脚本里找到'})`).join('、')}`);
          } else if (keys.length) {
            notes.push(`引擎资源齐（GPT/SoVITS/ref/ffmpeg ${okCount}/${keys.length}，未执行真实合成）`);
          }
          heavy.status = hStatus;
          heavy.detail = notes.join('；');
          heavy.data = {
            voices: voiceList ? voiceList.length : null,
            resources: Object.fromEntries(keys.map((k) => [k, { file: res.resources[k].file, exists: res.resources[k].exists }])),
            realSynth: false,
          };
        }
        heavy.ms = Date.now() - started;
      }
      const finalStatus = heavy.status ? worstStatus(status, heavy.status) : status;
      return {
        status: finalStatus,
        detail: heavy.detail ? `${detail}；heavy：${heavy.detail}` : detail,
        data: { up: healthOk, voice: health.json?.voice ?? null, heavyMs: heavy.ms || null, realCalls: sideEffectsAllowed(ctx) },
        heavy,
      };
    },
  },

  // ── 12. 表情库 ─────────────────────────────────────────────────────────
  {
    id: 'stickers',
    name: '表情库（数量/标注率）',
    tier: 'light',
    probe: { light: '读 state/stickers.json：数量、有 content/localNote 且带 emotion 的比例', heavy: '无' },
    activitySource: 'state/stickers.json',
    rule: '文件缺失=WARN「未初始化」；0 张=FAIL；标注率 >=90%=PASS、50%~90%=WARN、<50%=FAIL',
    async run(ctx) {
      const file = ctx.paths.stickers;
      if (!isFile(file)) return { status: STATUS.WARN, detail: '表情库文件不存在（未初始化，允许）', data: { exists: false } };
      let list = null;
      try {
        list = JSON.parse(readText(file, 8 * 1024 * 1024));
      } catch {
        return { status: STATUS.FAIL, detail: 'stickers.json 解析失败', data: { exists: true, parseOk: false } };
      }
      if (!Array.isArray(list)) return { status: STATUS.FAIL, detail: 'stickers.json 不是数组', data: { exists: true, parseOk: false } };
      if (!list.length) return { status: STATUS.FAIL, detail: '表情库是空的', data: { count: 0, annotated: 0, rate: 0 } };
      let annotated = 0;
      for (const item of list) {
        const hasDesc = Boolean(String(item?.content || item?.localNote || '').trim());
        const hasEmotion = Boolean(String(item?.emotion || item?.emotionLabel || '').trim());
        if (hasDesc && hasEmotion) annotated += 1;
      }
      const rate = annotated / list.length;
      let status;
      if (rate >= CONFIG.fresh.stickerAnnotateWarnRate) status = STATUS.PASS;
      else if (rate >= CONFIG.fresh.stickerAnnotateFailRate) status = STATUS.WARN;
      else status = STATUS.FAIL;
      return {
        status,
        detail: `${list.length} 张，标注 ${annotated}（${(rate * 100).toFixed(0)}%）`,
        data: { count: list.length, annotated, rate, warnRate: CONFIG.fresh.stickerAnnotateWarnRate, failRate: CONFIG.fresh.stickerAnnotateFailRate },
      };
    },
  },

  // ── 13. 经验核心（只读配置和落盘，不调用内部）──────────────────────────
  {
    id: 'experience',
    name: '经验核心（experience-core，只读）',
    tier: 'light',
    probe: {
      light: '读 config.experience 的 enabled/mode；state/experience 下的文件数、最近写入时间、preview 行数',
      heavy: '无（不 import experience-core.js、不调用其内部；另一个开发在改它）',
    },
    activitySource: 'config.experience + state/experience/（preview.jsonl / scenes.json 等）',
    rule: '未配置=WARN；enabled=false=WARN「按设计未启用」；enabled=true 但 state/experience 不存在=FAIL；有落盘但 48h 没写入=WARN；shadow/live 都算 PASS',
    async run(ctx) {
      const cfg = readJson(ctx.paths.config, {}) || {};
      const exp = cfg?.experience;
      if (!exp || typeof exp !== 'object') {
        return { status: STATUS.WARN, detail: 'config.experience 未配置（经验核心未启用）', data: { configured: false } };
      }
      const enabled = exp.enabled === true;
      const mode = String(exp.mode || '');
      const dir = ctx.paths.experience;
      const st = statSafe(dir);
      if (!enabled) {
        return { status: STATUS.WARN, detail: `经验核心未启用（enabled=${exp.enabled}，按设计跳过）`, data: { configured: true, enabled: false, mode } };
      }
      if (!st || !st.isDirectory()) {
        return { status: STATUS.FAIL, detail: '经验核心 enabled=true 但 state/experience 目录不存在', data: { configured: true, enabled: true, mode, dirExists: false } };
      }
      const stats = dirStats(dir, 2);
      const latestAge = stats.latestMs ? ageHours(stats.latestMs, ctx.now) : null;
      const previewRows = countLines(path.join(dir, 'preview.jsonl'), 512 * 1024);
      let status = STATUS.PASS;
      const notes = [`enabled=true / mode=${mode || '?'}`, `落盘 ${stats.files} 个文件`];
      if (!stats.files) {
        status = STATUS.WARN;
        notes.push('目录是空的（可能刚启用还没写入）');
      } else if (latestAge != null && latestAge > CONFIG.fresh.experienceStaleWarnHours) {
        status = STATUS.WARN;
        notes.push(`最近写入 ${fmtAgeFromHours(latestAge)} 前（>${CONFIG.fresh.experienceStaleWarnHours}h）`);
      } else if (latestAge != null) {
        notes.push(`最近写入 ${fmtAgeFromHours(latestAge)} 前`);
      }
      if (mode === 'shadow') notes.push('shadow（只记录不注入）');
      else if (mode !== 'live') notes.push(`未知模式 ${mode || '(空)'}`);
      if (previewRows) notes.push(`preview ${previewRows} 行`);
      return {
        status,
        detail: notes.join('；'),
        data: { configured: true, enabled, mode, dirExists: true, fileCount: stats.files, lastWriteAt: stats.latestMs || null, lastWriteAgeHours: latestAge, previewRows },
      };
    },
  },

];

/** 需要 6h 轮转的 heavy 项 id（逐项记时间戳：跳过某一项不会连累别的项，也不会被别的项连累） */
export const HEAVY_IDS = CHECKS.filter((c) => c.tier === 'light+heavy').map((c) => c.id);

// ============================================================================
// 执行 / 汇总 / 落盘
// ============================================================================
function makeContext(options = {}) {
  const root = path.resolve(options.root || process.env.FEATURE_HEALTH_ROOT || DEFAULT_ROOT);
  const stateDir = path.resolve(options.stateDir || process.env.FEATURE_HEALTH_STATE_DIR || path.join(root, 'state'));
  const homeDir = path.resolve(options.homeDir || process.env.FEATURE_HEALTH_HOME || DEFAULT_HOME);
  let nowMs = Date.now();
  if (options.now instanceof Date) nowMs = options.now.getTime();
  else if (options.now != null && options.now !== '') {
    const asNum = Number(options.now);
    if (Number.isFinite(asNum) && asNum > 0) nowMs = asNum < 1e12 ? asNum * 1000 : asNum;
    else {
      const parsed = Date.parse(String(options.now));
      if (Number.isFinite(parsed)) nowMs = parsed;
    }
  }
  const mergedPorts = { ...CONFIG.ports, ...(options.ports || {}) };
  const p = (rel) => path.join(root, rel);
  const s = (rel) => path.join(stateDir, rel);
  const h = (rel) => path.join(homeDir, rel);
  const paths = {
    root,
    stateDir,
    homeDir,
    config: p(CONFIG.paths.config),
    bridgeLog: s(CONFIG.paths.bridgeLog),
    bridgeLog1: s(CONFIG.paths.bridgeLog1),
    toolCalls: s(CONFIG.paths.toolCalls),
    toolCalls1: s(CONFIG.paths.toolCalls1),
    consoleToken: s(CONFIG.paths.consoleToken),
    stickers: s(CONFIG.paths.stickers),
    draws: s(CONFIG.paths.draws),
    drawQuota: s(CONFIG.paths.drawQuota),
    diary: s(CONFIG.paths.diary),
    narrative: s(CONFIG.paths.narrative),
    albumIndex: s(CONFIG.paths.albumIndex),
    albumDir: s(CONFIG.paths.albumDir),
    experience: s(CONFIG.paths.experience),
    memoryDigest: s(CONFIG.paths.memoryDigest),
    memoryDigestRuns: s(CONFIG.paths.memoryDigestRuns),
    voiceTranscripts: s(CONFIG.paths.voiceTranscripts),
    healthJson: s('feature-health.json'),
    healthJsonl: s('feature-health.jsonl'),
    healthLast: s('feature-health-last.json'),
    healthLog: s('feature-health.log'),
    dsh: h(CONFIG.paths.dsh),
    schedule: h(CONFIG.paths.schedule),
    biliCreds: h(CONFIG.paths.biliCreds),
    characters: h(CONFIG.paths.characters),
    backups: h(CONFIG.paths.backups),
    whisperBin: CONFIG.paths.whisperBin,
    whisperModel: h(CONFIG.paths.whisperModel),
    ttsServer: h(CONFIG.paths.ttsServer),
  };
  const commands = {
    whisperVersion: [paths.whisperBin, '--version'],
    pet: ['pgrep', '-f', 'pet/app/data/profile'],
    ...(options.commands || {}),
  };
  const last = readJson(paths.healthLast, null) || {};
  const lastHeavyAt = Number(last?.heavy?.atEpoch) || 0;
  const lastLightAt = Number(last?.light?.atEpoch) || 0;
  const forceHeavy = options.forceHeavy === true;
  const lightOnly = options.lightOnly === true;
  // heavy 逐项时间戳（state/feature-health-last.json 的 heavy.items）。
  // 旧 version=1 只有全局 heavy.atEpoch：迁移时把全局戳套给所有项，避免升级后立刻多跑一遍。
  const lastHeavyItems = {};
  const storedItems = last?.heavy?.items;
  if (storedItems && typeof storedItems === 'object') {
    for (const [id, value] of Object.entries(storedItems)) {
      const at = Number(value?.atEpoch) || 0;
      if (at) lastHeavyItems[id] = { atEpoch: at };
    }
  } else if (lastHeavyAt) {
    for (const id of HEAVY_IDS) lastHeavyItems[id] = { atEpoch: lastHeavyAt };
  }
  const heavyItemAt = (id) => Number(lastHeavyItems[id]?.atEpoch) || 0;
  const heavyItemDue = (id) => {
    if (lightOnly) return false;
    if (forceHeavy) return true;
    const at = heavyItemAt(id);
    return !at || nowMs - at >= CONFIG.heavyIntervalMs;
  };
  const heavyDue = HEAVY_IDS.some(heavyItemDue);
  const startedAt = Date.now();
  return {
    root,
    stateDir,
    homeDir,
    now: nowMs,
    ports: mergedPorts,
    paths,
    commands,
    options,
    heavyDue,
    heavyItemDue,
    heavyItemAt,
    lastHeavyItems,
    forceHeavy,
    lightOnly,
    lastHeavyAt,
    lastLightAt,
    startedAt,
    deadlineAt: startedAt + (Number(options.totalBudgetMs) || CONFIG.totalBudgetMs),
    heavyExecuted: new Set(),
    remainingBudgetMs() {
      return this.deadlineAt - Date.now();
    },
  };
}

export function computeSummary(checks) {
  let pass = 0;
  let warn = 0;
  let fail = 0;
  const failIds = [];
  for (const c of checks) {
    if (c.status === STATUS.FAIL) {
      fail += 1;
      failIds.push(c.id);
    } else if (c.status === STATUS.WARN) warn += 1;
    else pass += 1;
  }
  return { pass, warn, fail, total: checks.length, failIds };
}

export function summaryLine(summary) {
  return `功能体检：PASS ${summary.pass} / WARN ${summary.warn} / FAIL ${summary.fail}（FAIL: ${summary.failIds.length ? summary.failIds.join(',') : '-'}）`;
}

export function shouldRunHeavy({ lastHeavyAt = 0, now = Date.now(), force = false, lightOnly = false, intervalMs = CONFIG.heavyIntervalMs } = {}) {
  if (lightOnly) return false;
  if (force) return true;
  return !lastHeavyAt || now - lastHeavyAt >= intervalMs;
}

function writeAtomic(file, text) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function appendRotating(file, line, { rotateBytes = CONFIG.limits.selfLogRotateBytes, keepLines = CONFIG.limits.selfLogKeepLines } = {}) {
  let existing = '';
  const st = statSafe(file);
  if (st && st.size > rotateBytes) {
    const text = readText(file, 8 * 1024 * 1024);
    const lines = text.split('\n').filter((x) => x.length > 0);
    existing = lines.slice(-keepLines).join('\n') + '\n';
  } else if (st) {
    existing = readText(file, 8 * 1024 * 1024);
  }
  writeAtomic(file, existing + line + '\n');
}

function buildPayload(ctx, results, durationMs) {
  const summary = computeSummary(results);
  // heavy 逐项时间戳：只有**真正执行过**的项才推进（无样本/预算不足/light FAIL 跳过 = 没验过，
  // 下次仍到期，不会因为跳过被推迟 6h；也不会因为别的项跑了而连带被推迟）。
  const executed = [...ctx.heavyExecuted];
  const items = { ...ctx.lastHeavyItems };
  for (const id of executed) items[id] = { atEpoch: ctx.now };
  const itemStamps = HEAVY_IDS.map((id) => Number(items[id]?.atEpoch) || 0).filter(Boolean);
  const heavyLastAt = itemStamps.length ? Math.max(...itemStamps) : 0;
  const nextDueList = itemStamps.map((at) => at + CONFIG.heavyIntervalMs);
  const nextDueAt = nextDueList.length ? Math.min(...nextDueList) : null;
  const heavyItems = {};
  for (const id of HEAVY_IDS) {
    if (!items[id]) continue;
    heavyItems[id] = { at: localTimeString(items[id].atEpoch), atEpoch: items[id].atEpoch };
  }
  return {
    version: CONFIG.version,
    at: localTimeString(ctx.now),
    atEpoch: ctx.now,
    durationMs,
    // 透明可见：本轮是否允许了有副作用的真实调用（默认 false）
    policy: {
      allowRealCalls: sideEffectsAllowed(ctx),
      switch: 'config.json 的 featureHealth.allowRealCalls（或环境变量 FEATURE_HEALTH_ALLOW_SIDE_EFFECTS=1）',
    },
    summary,
    tiers: {
      light: { ran: true, atEpoch: ctx.now },
      heavy: {
        due: ctx.heavyDue,
        ran: executed.length > 0,
        intervalHours: CONFIG.heavyIntervalMs / 3600_000,
        lastAtEpoch: heavyLastAt || null,
        nextDueAt,
        executed,
        items: heavyItems,
      },
    },
    checks: results.map((r) => ({
      id: r.id,
      name: r.name,
      tier: r.tier,
      probe: r.probe,
      activitySource: r.activitySource,
      rule: r.rule,
      status: r.status,
      detail: r.detail,
      data: r.data,
      heavy: r.heavy || null,
      ms: r.ms,
    })),
  };
}

function persist(ctx, payload) {
  const result = { ok: true, errors: [], writes: [] };
  if (!fs.existsSync(ctx.stateDir)) {
    result.ok = false;
    result.errors.push(`state 目录不存在：${ctx.stateDir}`);
    payload.writes = result;
    return result;
  }
  // 先写三件轻的，最后写 json（把 writes 结果一并带进去，方便排查落盘问题）
  try {
    const heavyAt = payload.tiers?.heavy?.lastAtEpoch || 0;
    const heavyItems = payload.tiers?.heavy?.items || {};
    const last = {
      version: CONFIG.version,
      light: { at: payload.at, atEpoch: payload.atEpoch },
      // heavy 逐项戳：items 是事实源，at/atEpoch 只是最近一次（人读/老版本兼容）
      heavy: heavyAt ? { at: localTimeString(heavyAt), atEpoch: heavyAt, items: heavyItems } : null,
    };
    writeAtomic(ctx.paths.healthLast, JSON.stringify(last, null, 2) + '\n');
    result.writes.push(ctx.paths.healthLast);
  } catch (error) {
    result.ok = false;
    result.errors.push(`last 写失败：${error?.message || error}`);
  }
  try {
    const statuses = {};
    for (const c of payload.checks) statuses[c.id] = c.status;
    const row = {
      at: payload.at,
      atEpoch: payload.atEpoch,
      durationMs: payload.durationMs,
      heavy: Boolean(payload.tiers?.heavy?.ran),
      pass: payload.summary.pass,
      warn: payload.summary.warn,
      fail: payload.summary.fail,
      failIds: payload.summary.failIds,
      statuses,
    };
    appendRotating(ctx.paths.healthJsonl, JSON.stringify(row));
    result.writes.push(ctx.paths.healthJsonl);
  } catch (error) {
    result.ok = false;
    result.errors.push(`jsonl 写失败：${error?.message || error}`);
  }
  try {
    const line = `[${payload.at}] ${summaryLine(payload.summary)} 耗时 ${(payload.durationMs / 1000).toFixed(1)}s heavy=${payload.tiers?.heavy?.ran ? 'ran' : 'skip'}`;
    appendRotating(ctx.paths.healthLog, line);
    result.writes.push(ctx.paths.healthLog);
  } catch (error) {
    result.ok = false;
    result.errors.push(`log 写失败：${error?.message || error}`);
  }
  payload.writes = result;
  try {
    writeAtomic(ctx.paths.healthJson, JSON.stringify(payload, null, 2) + '\n');
    result.writes.push(ctx.paths.healthJson);
  } catch (error) {
    result.ok = false;
    result.errors.push(`json 写失败：${error?.message || error}`);
  }
  return result;
}

async function runOneCheck(check, ctx) {
  const started = Date.now();
  const base = {
    id: check.id,
    name: check.name,
    tier: check.tier,
    probe: check.probe,
    activitySource: check.activitySource,
    rule: check.rule,
  };
  if (ctx.remainingBudgetMs() <= 0) {
    return { ...base, status: STATUS.WARN, detail: '总耗时超预算（20s），本项未执行', data: null, heavy: null, ms: 0 };
  }
  try {
    const result = await check.run(ctx);
    return {
      ...base,
      status: result?.status || STATUS.WARN,
      detail: result?.detail || '',
      data: result?.data ?? null,
      heavy: result?.heavy || null,
      ms: Date.now() - started,
    };
  } catch (error) {
    return {
      ...base,
      status: STATUS.WARN,
      detail: `探测异常（不影响其它项）：${String(error?.message || error)}`,
      data: null,
      heavy: null,
      ms: Date.now() - started,
    };
  }
}

/**
 * 跑一轮功能体检。
 * @param {object} options {root,stateDir,homeDir,ports,now,forceHeavy,lightOnly,write,commands,totalBudgetMs}
 * @returns {object} payload（同时按 options.write!==false 落盘）
 */
export async function runHealth(options = {}) {
  const ctx = makeContext(options);
  const started = Date.now();
  const results = [];
  for (const check of CHECKS) {
    results.push(await runOneCheck(check, ctx));
  }
  const durationMs = Date.now() - started;
  const payload = buildPayload(ctx, results, durationMs);
  if (options.write !== false) {
    const persisted = persist(ctx, payload);
    payload.writes = persisted;
    if (!persisted.ok) {
      // 自身状态落盘失败 = 体检降级（状态目录不可写/磁盘满），
      // 以前只进 writes.errors（--verbose 才可见），selfcheck 又把 stderr 丢掉 → 静默失效。
      // 现在按一项 WARN 计入 summary，stdout 汇总行能直接看见（复审 P2）。
      payload.summary.warn += 1;
      payload.summary.total += 1;
      payload.summary.persistWarn = true;
      payload.summary.persistErrors = persisted.errors;
    }
  }
  return payload;
}

// ============================================================================
// CLI
// ============================================================================
function printUsage() {
  const lines = [
    '功能体检（默认无副作用：只探可用性、只写 state/feature-health*）',
    '',
    '用法：node scripts/feature-health.mjs [选项]',
    '  --force-heavy    忽略 6h 轮转，强制跑 heavy（视觉真调 /describe；TTS 引擎资源校验、bili CLI 静态校验，均不产生副作用）',
    '  --light-only     只跑 light，不跑 heavy，也不更新 heavy 时间戳',
    '  --verbose        把每项明细打到 stderr（stdout 仍只有一行汇总）',
    '  --root <dir>     项目根目录（默认脚本上一级）',
    '  --state-dir <dir> state 目录（默认 <root>/state）',
    '  --home <dir>     用户主目录（默认 os.homedir()，读取 ~/.dsh 下的状态）',
    '  --ports <json>   覆盖端口，例如 \'{"vision":18768}\'',
    '  --now <时间>     覆盖当前时间（ISO 或 epoch ms，测试用）',
    '  --no-write       不写 state/feature-health*（测试/预演用；不改变副作用开关）',
    '  --help           显示本帮助',
    '',
    '副作用开关（默认关）：config.json 的 featureHealth.allowRealCalls=true，',
    '  或环境变量 FEATURE_HEALTH_ALLOW_SIDE_EFFECTS=1 → TTS 真实合成、bili 真跑 CLI（副作用清单见 README）。',
    '',
    '退出码：0=无 FAIL；1=有 FAIL；2=脚本自身错误',
  ];
  process.stdout.write(lines.join('\n') + '\n');
}

function parseArgv(argv) {
  const out = { write: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = () => {
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--force-heavy':
        out.forceHeavy = true;
        break;
      case '--light-only':
        out.lightOnly = true;
        break;
      case '--verbose':
        out.verbose = true;
        break;
      case '--no-write':
        out.write = false;
        break;
      case '--root':
        out.root = take();
        break;
      case '--state-dir':
        out.stateDir = take();
        break;
      case '--home':
        out.homeDir = take();
        break;
      case '--ports': {
        const raw = take();
        try {
          out.ports = JSON.parse(raw);
        } catch {
          throw new Error(`--ports 不是合法 JSON：${raw}`);
        }
        break;
      }
      case '--now':
        out.now = take();
        break;
      case '--help':
      case '-h':
        out.help = true;
        break;
      default:
        throw new Error(`未知参数：${arg}（--help 看用法）`);
    }
  }
  return out;
}

async function main() {
  const args = parseArgv(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return 0;
  }
  const payload = await runHealth(args);
  process.stdout.write(summaryLine(payload.summary) + '\n');
  if (payload.summary.persistWarn) {
    // 落盘失败已按 WARN 计入汇总；stderr 补一条原因（stdout 仍保持恰好一行，不破坏自检解析）
    for (const err of payload.summary.persistErrors || []) process.stderr.write(`WRITE-ERROR\t${err}\n`);
  }
  if (args.verbose) {
    for (const check of payload.checks) {
      process.stderr.write(`${check.status}\t${check.id}\t${check.detail}\n`);
    }
    if (payload.writes && payload.writes.errors) {
      for (const err of payload.writes.errors) process.stderr.write(`WRITE-ERROR\t${err}\n`);
    }
  }
  return payload.summary.fail > 0 ? 1 : 0;
}

const isDirectRun = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(fs.realpathSync(entry)).href === pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href;
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      process.stdout.write(`功能体检：ERROR ${String(error?.message || error)}\n`);
      process.exit(2);
    });
}
