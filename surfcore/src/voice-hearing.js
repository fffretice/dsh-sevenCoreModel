// 听觉自动转写（感知层，不是工具调用）
//
// 2026-11-24 管理员拍板：群友发语音时，她不该只看到 `[语音]` 两个字。语音到达 →
// 本地 whisper.cpp 自动转文字 → 写进缓存 → 她醒来时 prompt 里就有「某人（语音）：…」。
// 和视觉自动描述（vision-autocaption.js）同一套思路：
//   · 这是**底层感知**，不是她可选调用的工具——她不需要决定「要不要听」，也不需要
//     先调 qq_get_message_images 之类的工具才知道语音说了什么；
//   · 到达即转（异步、fire-and-forget）：入站 record 段 enqueueTranscribe() 入队，
//     后台串行下载音频 → ffmpeg 转 16k mono wav → whisper-cli 转写 → 写缓存；
//   · 醒来即有（同步、只读缓存）：buildWakePromptV2 拼 prompt 时 buildHearingBlock()
//     从缓存取本轮语音，注入【你听到的语音】块；缓存没有就返回空串，不阻塞、不调服务。
//
// 硬约束（任何一条被破坏都算 bug）：
//   · 队列并发 1、上限 100、单条总超时 60s、失败最多重试 1 次；**绝不阻塞**入站/唤醒主流程；
//   · 服务/文件/ASR 任何异常只写一行日志（`[听觉] …`），绝不抛错、绝不影响桥接收发消息；
//   · 音频 > maxAudioSeconds（默认 60s）直接跳过（whisper small 在 M 系约 1~2s/10s 音频，
//     60s≈6-12s；更长的转写会拖住队列，而且群聊语音本来就短）；
//   · 音频只落在 stateDir/voice-cache/ 里（白名单路径），过期自动清理（7 天 / 最多 200 个）；
//   · 转写文本单条 ≤200 字、一轮注入 ≤2 条、总字符 ≤400（防止一条长语音把 prompt 撑爆）；
//   · buildHearingBlock 的 dry 模式只读：不写任何文件（唤醒预览会被 nightly-audit 每天调用，
//     预览不能产生副作用）；
//   · 模型路径 / 可执行文件路径 / 语言 / 初始提示词都可配，不写死（换机器只改 config）。
//
// 依赖注入是为了能测：桥接把 cfg.hearing / 日志 / 下载器 / state 目录传进来；
// 测试脚本可以传假下载器 + 临时 stateDir，不起真桥接、不碰生产 state。
//
// 下载器契约（由桥接注入，模块不直接碰 OneBot）：
//   downloadRecord({ file, url, messageId, key, outFormat, timeoutMs })
//     → Buffer | base64 字符串 | { buffer } | { base64 } | { data: <base64> } |
//       { path }（本地路径，必须落在 stateDir/voice-cache/ 内）| { ok:false, error }
//   为什么不在模块里自己调 OneBot：SnowLuma 跑在 Docker 里（远端的 3000/3001 端口转发），
//   它返回的本地 file 路径在宿主机上不存在，必须用 `get_record` + `out_format` 让服务端转码
//   再带 base64 回来（或走 http(s) url 兜底）。这段网关细节留在 bridge 里，和 get_image 同一条路。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

// 默认值（config.json 的 hearing.autoTranscribe 缺省时按这份走）。
// 改默认值前先想清楚：这份是「没有配置也要能工作」的兜底，不是建议值。
export const AUTO_TRANSCRIBE_DEFAULTS = Object.freeze({
  enabled: true,
  maxPerWake: 2,            // 一次唤醒最多注入几条语音
  maxCharsPerWake: 400,     // 一次唤醒注入的语音文本总字符上限
  maxAudioSeconds: 60,      // 超过这个时长直接跳过（不下载完成后再判断）
  timeoutMs: 60000,         // 单条语音「下载→转码→转写」总预算
  queueMax: 100,            // 后台排队上限
  maxCharsPerTranscript: 200, // 单条转写文本上限
  windowMinutes: 0,         // >0 时只认最近 N 分钟内的语音；0=不按时间过滤（由调用方给「本轮」列表）
  retryDelayMs: 600,        // 失败重试前等多久
  cacheMaxFiles: 200,       // 音频缓存最多留几个文件
  cacheMaxAgeDays: 7,       // 音频缓存最多留几天
  whisperBin: '/opt/homebrew/bin/whisper-cli',
  modelPath: '',            // 空=自动探测可用的 ggml 模型
  ffmpegBin: '/opt/homebrew/bin/ffmpeg',
  ffprobeBin: '/opt/homebrew/bin/ffprobe',
  language: 'zh',
  // whisper 默认常把中文吐成繁体；用初始提示词把它拉回简体（和 voice-lab/asr.py 同口径）。
  initialPrompt: '以下是普通话的句子，请用简体中文输出。',
  maxAudioBytes: 25 * 1024 * 1024,
});

// 硬上限：规格里的数字，配置只能往小调，不能突破。
const HARD_MAX_PER_WAKE = 2;
const HARD_MAX_CHARS_PER_WAKE = 400;
const HARD_MAX_TRANSCRIPT_CHARS = 200;
const HARD_MAX_AUDIO_SECONDS = 60;
const HARD_MAX_TIMEOUT_MS = 60000;
const HARD_MAX_QUEUE = 100;
const HARD_MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MIN_TIMEOUT_MS = 1000;
const CACHE_SUBDIR = 'voice-cache';
const TRANSCRIPTS_FILE = 'voice-transcripts.json';
const TRANSCRIPTS_MAX_ENTRIES = 1000;

// 自动探测可用的 whisper.cpp ggml 模型（按优先级）。
// 注意：whisper.cpp **读不了** OpenAI/PyTorch 的 .pt（那是一个 zip），所以探测时跳过 .pt。
const MODEL_CANDIDATES = [
  path.join(process.env.HOME || '', '.cache', 'whisper', 'ggml-small.bin'),
  path.join(process.env.HOME || '', '.cache', 'whisper', 'ggml-base.bin'),
  path.join(process.env.HOME || '', 'voice-lab', 'models', 'ggml-base.bin'),
  path.join(process.env.HOME || '', '.cache', 'whisper', 'ggml-medium.bin'),
  path.join(process.env.HOME || '', '.cache', 'whisper', 'ggml-small.en.bin'),
];

function safeMessage(error) {
  try { return String(error?.message ?? error ?? '').slice(0, 200); } catch { return '未知错误'; }
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampNum(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

/**
 * 转写文本归一化：单行 + 去掉 whisper 的非语音标记 + 截断。
 * whisper 对静音/音乐/空白会吐 `[BLANK_AUDIO]`、`[MUSIC]`、`[音乐]`、`(掌声)` 之类，
 * 直接塞进 prompt 会让她以为「有人发出了这种声音」，所以只保留真正的话。
 */
export function normalizeTranscript(text, maxChars = AUTO_TRANSCRIBE_DEFAULTS.maxCharsPerTranscript) {
  let out = String(text || '')
    .replace(/\r/g, '\n')
    .replace(/\[(BLANK_AUDIO|MUSIC|音乐|掌声|Applause|LAUGHTER|笑声|SOUND|噪音|Silence|silence)\]/gi, ' ')
    .replace(/\((音乐|掌声|笑声|噪音|静音|silence)\)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // 去掉首尾孤立的标点/空白（whisper 偶尔给一个「。」或「、」）
  out = out.replace(/^[\s，。、；：,.;:!！?？-]+/, '').replace(/[\s，、；：,;:-]+$/, '');
  if (!out) return '';
  const max = clampInt(maxChars, HARD_MAX_TRANSCRIPT_CHARS, 20, HARD_MAX_TRANSCRIPT_CHARS);
  if (out.length <= max) return out;
  return `${out.slice(0, max - 1).replace(/\s+$/, '')}…`;
}

/**
 * 语音文件引用安全校验（和 bridge 的 isProbablySafeImageFileRef 同口径）：
 * OneBot 的 record.file 只该是网关缓存里的简单文件名；拒绝路径/URL/协议前缀，
 * 防止把任意本地路径交给网关的 get_record 造成任意文件读取。
 * url 字段单独放行 http(s)（那是网关给的 CDN 地址，下载器会再做域名/大小限制）。
 */
function isSafeRecordFileRef(file) {
  const s = String(file ?? '').trim();
  if (!s || s.length > 512) return false;
  if (/[\u0000-\u001f\u007f]/.test(s)) return false;
  if (/[\\/]/.test(s)) return false;
  if (/^[a-zA-Z]:/.test(s)) return false;
  if (/^(file|https?|data):/i.test(s)) return false;
  if (s.includes('..')) return false;
  return /^[\w.+=@-]+$/.test(s);
}

function isHttpUrl(value) {
  const s = String(value ?? '').trim();
  return /^https?:\/\//i.test(s) && s.length <= 2048;
}

/** 按音频文件头猜扩展名（仅用于落盘命名，ffmpeg/whisper 自己认容器）。 */
function sniffAudioExt(buf) {
  try {
    const head = buf.subarray(0, 12).toString('latin1');
    if (head.startsWith('#!AMR')) return '.amr';
    if (head.startsWith('RIFF')) return '.wav';
    if (head.startsWith('OggS')) return '.ogg';
    if (head.startsWith('fLaC')) return '.flac';
    if (head.startsWith('ID3')) return '.mp3';
    if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return '.mp3';
    if (head.startsWith('SILK')) return '.silk';
  } catch {}
  return '.bin';
}

/**
 * 把注入的下载结果归一化成 { buffer } / { path } / { error }。
 * 兼容桥接那边几种常见写法（Buffer / base64 / {base64} / {data} / {file: 'base64://…'}），
 * 这样 bridge 里只要拿到网关返回对象直接 return 就行，不用在两侧各写一份解析。
 */
function normalizeDownloadResult(result) {
  if (Buffer.isBuffer(result)) return result.length ? { buffer: result } : { error: '下载结果为空' };
  if (result instanceof Uint8Array) return result.length ? { buffer: Buffer.from(result) } : { error: '下载结果为空' };
  if (typeof result === 'string') {
    const s = result.trim();
    if (!s) return { error: '下载结果为空' };
    if (/^base64:\/\//i.test(s)) return { base64: s.slice('base64://'.length).replace(/\s/g, '') };
    // 纯 base64：长度较长且字符集像 base64；否则当本地路径处理（由调用方白名单校验）
    if (s.length > 256 && /^[A-Za-z0-9+/=\s]+$/.test(s)) return { base64: s.replace(/\s/g, '') };
    return { path: s };
  }
  if (result && typeof result === 'object') {
    if (result.ok === false) return { error: String(result.error || result.wording || '下载失败') };
    const raw = result.buffer ?? result.bytes ?? result.data?.buffer;
    if (Buffer.isBuffer(raw)) return raw.length ? { buffer: raw } : { error: '下载结果为空' };
    if (raw instanceof Uint8Array) return raw.length ? { buffer: Buffer.from(raw) } : { error: '下载结果为空' };
    const b64 = (() => {
      if (typeof result.base64 === 'string') return result.base64;
      if (typeof result.data === 'string') return result.data;
      if (typeof result.data?.base64 === 'string') return result.data.base64;
      // 网关 get_record 成功时数据形态也可能放在 file 里（base64://，和 bridge getImage 同口径）
      if (typeof result.file === 'string' && /^base64:\/\//i.test(result.file)) return result.file.slice('base64://'.length);
      return '';
    })();
    if (b64) return { base64: String(b64).replace(/^base64:\/\//i, '').replace(/\s/g, '') };
    if (typeof result.path === 'string' && result.path) return { path: result.path };
    if (typeof result.file === 'string' && result.file) return { path: result.file };
    return { error: '下载器返回了无法识别的结构' };
  }
  return { error: '下载器没有返回内容' };
}

/**
 * 给任意 Promise 套一层超时（下载器是外部注入的，不保证守时）。
 * 超时只做 reject，不取消底层 promise——底层最多多跑一会儿，不会影响主流程。
 */
function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}超时（>${ms}ms）`)), Math.max(50, Number(ms) || 1000));
    timer.unref?.();
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

/** 起一个子进程并等它结束；超时直接 SIGKILL。永不 reject，最坏返回 { ok:false }。 */
function runCommand(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ ok: false, code: null, timedOut: false, stdout: '', stderr: '', error: safeMessage(e) });
      return;
    }
    const MAX_OUT = 64 * 1024;
    let stdout = '';
    let stderr = '';
    let code = null;
    let done = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, Math.max(200, Number(timeoutMs) || 1000));
    timer.unref?.();
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({
        ok: !error && !timedOut && code === 0,
        code,
        timedOut,
        stdout,
        stderr,
        error: error ? safeMessage(error) : '',
      });
    };
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_OUT) stdout += String(chunk).slice(0, MAX_OUT - stdout.length);
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_OUT) stderr += String(chunk).slice(0, MAX_OUT - stderr.length);
    });
    child.on('error', (error) => finish(error));
    child.on('close', (exitCode) => { code = exitCode; finish(null); });
  });
}

/**
 * 创建听觉转写器。
 *
 * @param {object} deps
 * @param {() => object} deps.getConfig   返回 cfg.hearing（{ autoTranscribe, ... }）
 * @param {(line: string) => void} [deps.log]
 * @param {Function} [deps.downloadRecord] 下载器（契约见文件头注释）；缺失时只记日志、不转写
 * @param {string} deps.stateDir          状态目录（音频缓存 = stateDir/voice-cache，转写缓存 = stateDir/voice-transcripts.json）
 * @param {() => number} [deps.now]
 */
export function createVoiceHearing(deps = {}) {
  const {
    getConfig = () => ({}),
    log = () => {},
    downloadRecord = null,
    stateDir = '',
    now = () => Date.now(),
  } = deps || {};

  const safeLog = (line) => {
    try { log(String(line)); } catch {}
  };

  // ── 目录 / 路径（白名单：只允许落在 stateDir 之内） ──────────────────────
  const stateRoot = (() => {
    try { return stateDir ? fs.realpathSync(path.resolve(String(stateDir))) : ''; } catch { return path.resolve(String(stateDir || '')); }
  })();
  const cacheDir = stateRoot ? path.join(stateRoot, CACHE_SUBDIR) : '';
  const transcriptsPath = stateRoot ? path.join(stateRoot, TRANSCRIPTS_FILE) : '';
  try { if (cacheDir) fs.mkdirSync(cacheDir, { recursive: true }); } catch {}

  /** 校验一个路径确实在音频缓存目录内（下载器给本地路径时用）。 */
  function safeCachePath(p) {
    try {
      if (!cacheDir || !p) return '';
      const real = fs.realpathSync(path.resolve(String(p)));
      const root = fs.realpathSync(cacheDir);
      if (real !== root && !real.startsWith(root + path.sep)) return '';
      return fs.statSync(real).isFile() ? real : '';
    } catch { return ''; }
  }

  // ── 配置 ────────────────────────────────────────────────────────────────
  // 配置读取失败时按「关闭」处理：宁可不听，也不能因为读配置异常影响唤醒。
  function resolveCfg() {
    try {
      const raw = getConfig() || {};
      // 容忍两种传法：getConfig 返回 cfg.hearing（含 autoTranscribe），或直接返回 autoTranscribe
      const node = raw && typeof raw.autoTranscribe === 'object' && !Array.isArray(raw.autoTranscribe)
        ? raw.autoTranscribe
        : (raw && typeof raw === 'object' ? raw : {});
      return {
        enabled: node.enabled !== false && raw?.enabled !== false,
        maxPerWake: clampInt(node.maxPerWake, AUTO_TRANSCRIBE_DEFAULTS.maxPerWake, 0, HARD_MAX_PER_WAKE),
        maxCharsPerWake: clampInt(node.maxCharsPerWake, AUTO_TRANSCRIBE_DEFAULTS.maxCharsPerWake, 40, HARD_MAX_CHARS_PER_WAKE),
        maxAudioSeconds: clampNum(node.maxAudioSeconds, AUTO_TRANSCRIBE_DEFAULTS.maxAudioSeconds, 1, HARD_MAX_AUDIO_SECONDS),
        timeoutMs: clampInt(node.timeoutMs, AUTO_TRANSCRIBE_DEFAULTS.timeoutMs, MIN_TIMEOUT_MS, HARD_MAX_TIMEOUT_MS),
        queueMax: clampInt(node.queueMax, AUTO_TRANSCRIBE_DEFAULTS.queueMax, 1, HARD_MAX_QUEUE),
        maxCharsPerTranscript: clampInt(node.maxCharsPerTranscript, AUTO_TRANSCRIBE_DEFAULTS.maxCharsPerTranscript, 20, HARD_MAX_TRANSCRIPT_CHARS),
        windowMinutes: clampNum(node.windowMinutes, AUTO_TRANSCRIBE_DEFAULTS.windowMinutes, 0, 24 * 60),
        retryDelayMs: clampInt(node.retryDelayMs, AUTO_TRANSCRIBE_DEFAULTS.retryDelayMs, 0, 5000),
        cacheMaxFiles: clampInt(node.cacheMaxFiles, AUTO_TRANSCRIBE_DEFAULTS.cacheMaxFiles, 1, 1000),
        cacheMaxAgeDays: clampNum(node.cacheMaxAgeDays, AUTO_TRANSCRIBE_DEFAULTS.cacheMaxAgeDays, 0.1, 90),
        whisperBin: String(node.whisperBin || AUTO_TRANSCRIBE_DEFAULTS.whisperBin),
        modelPath: String(node.modelPath || AUTO_TRANSCRIBE_DEFAULTS.modelPath || ''),
        ffmpegBin: String(node.ffmpegBin || AUTO_TRANSCRIBE_DEFAULTS.ffmpegBin),
        ffprobeBin: String(node.ffprobeBin || AUTO_TRANSCRIBE_DEFAULTS.ffprobeBin),
        language: String(node.language || AUTO_TRANSCRIBE_DEFAULTS.language),
        initialPrompt: node.initialPrompt === '' ? '' : String(node.initialPrompt ?? AUTO_TRANSCRIBE_DEFAULTS.initialPrompt),
        maxAudioBytes: clampInt(node.maxAudioBytes, AUTO_TRANSCRIBE_DEFAULTS.maxAudioBytes, 64 * 1024, HARD_MAX_AUDIO_BYTES),
      };
    } catch {
      return { ...AUTO_TRANSCRIBE_DEFAULTS, enabled: false };
    }
  }

  // 模型只探测一次：每次转写都 stat 一遍没必要，而且探测结果不会变（换模型要重启桥接）。
  let _modelResolved = false;
  let _modelPath = '';
  function resolveModelPath(cfg) {
    if (_modelResolved) return _modelPath;
    _modelResolved = true;
    try {
      const configured = String(cfg.modelPath || '').trim();
      const candidates = configured ? [configured] : MODEL_CANDIDATES.slice();
      for (const candidate of candidates) {
        if (!candidate) continue;
        // PyTorch 的 .pt 是 zip，whisper.cpp 加载会报 “failed to load model”，提前跳过并提示
        if (/\.pt$/i.test(candidate)) {
          safeLog(`[听觉] 跳过 ${candidate}：这是 PyTorch(.pt) 格式，whisper.cpp 需要 ggml(.bin) 模型`);
          continue;
        }
        try {
          const st = fs.statSync(candidate);
          if (st.isFile() && st.size > 1024 * 1024) { _modelPath = candidate; break; }
        } catch {}
      }
      if (_modelPath) safeLog(`[听觉] 使用模型 ${_modelPath}`);
      else safeLog('[听觉] 没找到可用的 ggml 模型（配置 hearing.autoTranscribe.modelPath，或放 ~/.cache/whisper/ggml-small.bin）');
    } catch (e) {
      safeLog(`[听觉] 模型探测异常：${safeMessage(e)}`);
    }
    return _modelPath;
  }

  // ── 转写缓存（state/voice-transcripts.json，键 = messageId） ─────────────
  function readTranscripts() {
    try {
      if (!transcriptsPath || !fs.existsSync(transcriptsPath)) return {};
      const raw = JSON.parse(fs.readFileSync(transcriptsPath, 'utf8'));
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch { return {}; }
  }

  function writeJsonAtomic(file, value) {
    const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, file);
  }

  function cacheEntry(messageId) {
    try {
      if (!transcriptsPath) return null;
      const all = readTranscripts();
      const e = all[String(messageId)];
      return e && typeof e === 'object' ? e : null;
    } catch { return null; }
  }

  /** 写一条转写（非 dry 才走这里）。失败只记日志，绝不影响调用方。 */
  function writeCacheEntry(messageId, entry) {
    try {
      if (!transcriptsPath) return false;
      const mid = String(messageId || '');
      if (!mid) return false;
      const all = readTranscripts();
      all[mid] = entry;
      // 缓存清理：先按时间丢过期，再按条数留最新的（转写文件很小，留久一点无妨）
      const maxAgeMs = AUTO_TRANSCRIBE_DEFAULTS.cacheMaxAgeDays * 24 * 3600 * 1000;
      const rows = Object.entries(all)
        .map(([k, v]) => [k, v, Number(v?.at || 0)])
        .filter(([, , at]) => !at || now() - at <= maxAgeMs)
        .sort((a, b) => b[2] - a[2])
        .slice(0, TRANSCRIPTS_MAX_ENTRIES);
      const pruned = {};
      for (const [k, v] of rows) pruned[k] = v;
      writeJsonAtomic(transcriptsPath, pruned);
      return true;
    } catch (e) {
      safeLog(`[听觉] 写转写缓存失败（已忽略）：${safeMessage(e)}`);
      return false;
    }
  }

  // ── 音频缓存清理（7 天 / 最多 200 个） ───────────────────────────────────
  let lastCleanupAt = 0;
  function cleanupAudioCache(cfg, force = false) {
    try {
      if (!cacheDir) return;
      if (!force && now() - lastCleanupAt < 60 * 1000) return;
      lastCleanupAt = now();
      const names = fs.readdirSync(cacheDir).filter((n) => !n.endsWith('.json') && !n.includes('.tmp-'));
      const rows = [];
      for (const name of names) {
        try {
          const full = safeCachePath(path.join(cacheDir, name));
          if (!full) continue;
          rows.push({ full, mtimeMs: fs.statSync(full).mtimeMs });
        } catch {}
      }
      const maxAgeMs = Number(cfg?.cacheMaxAgeDays ?? AUTO_TRANSCRIBE_DEFAULTS.cacheMaxAgeDays) * 24 * 3600 * 1000;
      const maxFiles = Number(cfg?.cacheMaxFiles ?? AUTO_TRANSCRIBE_DEFAULTS.cacheMaxFiles);
      rows.sort((a, b) => b.mtimeMs - a.mtimeMs); // 新的在前
      let removed = 0;
      for (let i = 0; i < rows.length; i += 1) {
        const tooOld = maxAgeMs > 0 && now() - rows[i].mtimeMs > maxAgeMs;
        const tooMany = i >= maxFiles;
        if (!tooOld && !tooMany) continue;
        try { fs.unlinkSync(rows[i].full); removed += 1; } catch {}
      }
      if (removed) safeLog(`[听觉] 清理音频缓存 ${removed} 个（上限 ${maxFiles} 个 / ${Math.round(maxAgeMs / 86400000)} 天）`);
    } catch (e) {
      safeLog(`[听觉] 清理音频缓存异常（已忽略）：${safeMessage(e)}`);
    }
  }

  // ── 队列（并发 1、上限 100、失败重试 1 次、单条 60s） ────────────────────
  const queue = [];              // [{ messageId, key, sender, file, url, at, attempt }]
  const queuedIds = new Set();
  const inflightIds = new Set();
  let pumping = false;

  function audioFileStem(messageId) {
    const mid = String(messageId || '');
    const safe = mid.replace(/[^\w.-]/g, '_').slice(0, 40) || 'voice';
    const hash = crypto.createHash('sha1').update(mid).digest('hex').slice(0, 8);
    return `${safe}_${hash}`;
  }

  /** 测试用/排查用：等队列彻底空（只给测试脚本用，生产别 await）。 */
  function drain() {
    return new Promise((resolve) => {
      const tick = () => {
        if (!pumping && queue.length === 0 && inflightIds.size === 0) resolve();
        else setTimeout(tick, 50);
      };
      tick();
    });
  }

  /** 下载一条音频到缓存目录（返回本地 raw 文件路径）。任何失败都返回 { error }。 */
  async function downloadToCache(job, cfg, budgetMs) {
    if (typeof downloadRecord !== 'function') return { error: '桥接没有注入 downloadRecord（听觉得到但听不见）' };
    const file = String(job.file || '');
    const url = String(job.url || '');
    // 安全边界：file 只接受网关缓存文件名（拒绝路径/内网 URL）；url 只接受 http(s) 给下载器兜底
    const safeFile = isSafeRecordFileRef(file) ? file : '';
    const safeUrl = isHttpUrl(url) ? url : '';
    if (!safeFile && !safeUrl) return { error: 'record 段没有可用的 file/url 字段（或字段不安全）' };
    let result;
    try {
      // 超时闸：下载器无论卡住/挂起，都不能把队列（并发 1）永远占着
      result = await withTimeout(Promise.resolve(downloadRecord({
        file: safeFile,
        url: safeUrl,
        messageId: String(job.messageId || ''),
        key: String(job.key || ''),
        outFormat: 'wav',   // 让网关服务端转码并带 base64：SnowLuma 在 Docker 里，本地路径拿不到
        timeoutMs: Math.max(1000, budgetMs),
      })), Math.max(1000, budgetMs), '下载');
    } catch (e) {
      return { error: `下载器异常：${safeMessage(e)}` };
    }
    const normalized = normalizeDownloadResult(result);
    let buffer = null;
    if (normalized.buffer) buffer = normalized.buffer;
    else if (normalized.base64) {
      try { buffer = Buffer.from(normalized.base64, 'base64'); } catch { buffer = null; }
    } else if (normalized.path) {
      const local = safeCachePath(normalized.path);
      if (local) return { path: local };
      return { error: '下载器返回的本地路径不在白名单缓存目录内' };
    }
    if (!normalized.error && !buffer) return { error: normalized.error || '下载结果为空' };
    if (normalized.error) return { error: normalized.error };
    if (!buffer.length) return { error: '下载结果为空' };
    if (buffer.length > cfg.maxAudioBytes) {
      return { error: `音频超限（${Math.round(buffer.length / 1024)}KB > ${Math.round(cfg.maxAudioBytes / 1024)}KB）` };
    }
    try {
      const ext = sniffAudioExt(buffer);
      const rawPath = path.join(cacheDir, `${audioFileStem(job.messageId)}${ext}`);
      fs.writeFileSync(rawPath, buffer);
      return { path: rawPath };
    } catch (e) {
      return { error: `写音频缓存失败：${safeMessage(e)}` };
    }
  }

  /** ffprobe 探测时长（秒）；失败返回 null（调用方保守跳过，不冒险把超长音频丢给 whisper）。 */
  async function probeDurationSec(file, cfg, budgetMs) {
    const r = await runCommand(cfg.ffprobeBin, [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file,
    ], Math.max(1000, budgetMs));
    if (!r.ok) return null;
    const n = Number(String(r.stdout || '').trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  async function transcribeWav(wavPath, cfg, budgetMs) {
    const model = resolveModelPath(cfg);
    if (!model) return { error: '没有可用的 ggml 模型' };
    const outBase = wavPath.replace(/\.wav$/i, '') + '.asr';
    const args = [
      '-m', model,
      '-f', wavPath,
      '-l', cfg.language || 'zh',
      '-nt',            // 不要时间戳
      '-otxt',          // 写 <outBase>.txt
      '-of', outBase,
      '-np',            // 少打闲聊日志（只留结果与错误）
      '-t', '4',
    ];
    if (cfg.initialPrompt) args.push('--prompt', cfg.initialPrompt);
    const r = await runCommand(cfg.whisperBin, args, Math.max(1500, budgetMs));
    let text = '';
    try {
      if (fs.existsSync(`${outBase}.txt`)) text = fs.readFileSync(`${outBase}.txt`, 'utf8');
    } catch {}
    try { fs.unlinkSync(`${outBase}.txt`); } catch {}
    if (!r.ok && !text) {
      const err = r.timedOut
        ? `whisper 超时（>${Math.round(budgetMs / 1000)}s）`
        : `whisper 失败：${(r.stderr || r.error || `退出码 ${r.code}`).replace(/\s+/g, ' ').trim().slice(0, 160)}`;
      return { error: err };
    }
    // 没写 txt 时从 stdout 兜底解析（去掉 [00:00.000 --> 00:02.000] 之类前缀）
    if (!text) {
      text = String(r.stdout || '')
        .split('\n')
        .map((line) => line.replace(/^\s*\[[^\]]*\]\s*/, '').trim())
        .filter(Boolean)
        .join(' ');
    }
    return { text, model: path.basename(model) };
  }

  /** 单条语音的后台任务：下载 → 探时长 → 转 16k mono wav → whisper → 写缓存。不抛。 */
  async function transcribeJob(job) {
    const cfg = resolveCfg();
    if (!cfg.enabled) return;
    // 同一条消息可能被入站路径重复调；缓存里已有（含空转写）就跳过
    if (cacheEntry(job.messageId)) return;
    cleanupAudioCache(cfg);
    const deadline = now() + cfg.timeoutMs;
    const remain = () => deadline - now();
    let lastError = '';
    const tmpFiles = [];
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const attemptBudget = Math.max(1000, remain());
        if (attempt > 0 && remain() < 1500) { lastError = lastError || '超时预算不足，放弃重试'; break; }
        if (attempt > 0 && cfg.retryDelayMs > 0) {
          await new Promise((resolve) => { const t = setTimeout(resolve, cfg.retryDelayMs); t.unref?.(); });
        }
        let rawPath = '';
        let wavPath = '';
        try {
          // 1) 下载（网关服务端转码成 wav，带 base64 回来；或下载器直接给本地缓存路径）
          const dl = await downloadToCache(job, cfg, Math.min(attemptBudget, Math.max(1000, remain())));
          if (dl.error) { lastError = dl.error; continue; }
          rawPath = dl.path;
          if (!tmpFiles.includes(rawPath)) tmpFiles.push(rawPath);
          // 2) 时长：> maxAudioSeconds 直接跳过（按真实探测，不信 record 段的 duration 字段）
          const durationSec = await probeDurationSec(rawPath, cfg, Math.min(attemptBudget, Math.max(1000, remain())));
          if (durationSec == null) { lastError = '探测音频时长失败'; continue; }
          if (durationSec > cfg.maxAudioSeconds) {
            lastError = `音频 ${durationSec.toFixed(1)}s 超过上限 ${cfg.maxAudioSeconds}s`;
            safeLog(`[听觉] 跳过 messageId=${job.messageId}（${lastError}）`);
            return; // 超长不算失败，不重试
          }
          // 3) 统一转 16k mono wav（whisper.cpp 最爱这个格式，也避免采样率/声道问题）
          wavPath = rawPath.replace(/\.[a-z0-9]+$/i, '') + '.16k.wav';
          const ff = await runCommand(cfg.ffmpegBin, [
            '-y', '-hide_banner', '-loglevel', 'error',
            '-i', rawPath,
            '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le',
            wavPath,
          ], Math.min(attemptBudget, Math.max(1000, remain())));
          tmpFiles.push(wavPath);
          if (!ff.ok) {
            lastError = ff.timedOut ? 'ffmpeg 转码超时' : `ffmpeg 转码失败：${(ff.stderr || ff.error || `退出码 ${ff.code}`).replace(/\s+/g, ' ').slice(0, 140)}`;
            continue;
          }
          // 4) whisper 转写
          const asr = await transcribeWav(wavPath, cfg, Math.min(attemptBudget, Math.max(1500, remain())));
          if (asr.error) { lastError = asr.error; continue; }
          const text = normalizeTranscript(asr.text, cfg.maxCharsPerTranscript);
          if (!text) {
            // 没人说话（纯静音/纯音乐）：缓存一条空文本，避免同一条语音被反复转写
            writeCacheEntry(job.messageId, {
              text: '',
              model: asr.model || '',
              at: Number(job.at) || now(),
              sender: String(job.sender || ''),
              key: String(job.key || ''),
              durationSec: Number(durationSec.toFixed(1)),
              empty: true,
            });
            safeLog(`[听觉] messageId=${job.messageId} 没识别出文字（时长 ${durationSec.toFixed(1)}s）`);
            return;
          }
          const wrote = writeCacheEntry(job.messageId, {
            text,
            model: asr.model || path.basename(resolveModelPath(cfg) || ''),
            at: Number(job.at) || now(),
            sender: String(job.sender || ''),
            key: String(job.key || ''),
            durationSec: Number(durationSec.toFixed(1)),
          });
          safeLog(`[听觉] 转写 messageId=${job.messageId} sender=${String(job.sender || '').slice(0, 12)}`
            + ` 时长=${durationSec.toFixed(1)}s 字数=${text.length}${wrote ? '' : '（缓存写入失败）'}`);
          return;
        } catch (e) {
          lastError = safeMessage(e);
        } finally {
          // 中间产物（raw / 16k.wav）转写完就删，只留转写缓存；失败也清，避免缓存目录堆积
          for (const p of [rawPath, wavPath].filter(Boolean)) {
            try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {}
          }
        }
      }
      safeLog(`[听觉] 转写失败 messageId=${job.messageId}：${lastError || '未知错误'}（已重试 1 次，放弃；不缓存失败）`);
    } catch (e) {
      safeLog(`[听觉] 转写外层异常 messageId=${job.messageId}：${safeMessage(e)}`);
    } finally {
      for (const p of tmpFiles) {
        try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {}
      }
    }
  }

  function pumpQueue() {
    if (pumping) return;
    const job = queue.shift();
    if (!job) return;
    queuedIds.delete(job.messageId);
    inflightIds.add(job.messageId);
    pumping = true;
    Promise.resolve()
      .then(() => transcribeJob(job))
      .catch((e) => safeLog(`[听觉] 后台任务异常 messageId=${job.messageId}：${safeMessage(e)}`))
      .finally(() => {
        inflightIds.delete(job.messageId);
        pumping = false;
        pumpQueue();
      });
  }

  /**
   * 到达即听入口：入站 record 段解析出 file/url 后 fire-and-forget 调这里。
   * 并发 1、排队上限 queueMax（默认 100）、单条 timeoutMs（默认 60s）、失败最多重试 1 次。
   * 返回 false 只表示「没入队」（关了/已在队里/队列满/没音频），调用方不需要处理。
   */
  function enqueueTranscribe(input = {}) {
    try {
      const cfg = resolveCfg();
      if (!cfg.enabled) return false;
      const messageId = String(input?.messageId ?? '').trim();
      if (!messageId) return false;
      const file = String(input?.file ?? input?.filename ?? '');
      const url = String(input?.url ?? '');
      if (!file && !url) return false;
      if (cacheEntry(messageId)) return false;                       // 已经转写过（含空转写）
      if (queuedIds.has(messageId) || inflightIds.has(messageId)) return false;
      // record 段自带的时长只用于**提前跳过**，且只认显式带单位的字段：
      // OneBot/SnowLuma 的 record 段其实只有 file/url（SDK 类型里没有 duration），
      // 不同实现塞进来的 `duration` 单位可能是秒也可能是毫秒，猜错会把正常语音全跳过。
      // 所以：durationSec/duration_seconds（秒）或 durationMs（毫秒）才信；裸 duration 忽略，
      // 真实时长一律以下载后的 ffprobe 为准。
      const secHint = Number(input?.durationSec ?? input?.duration_seconds ?? NaN);
      const msHint = Number(input?.durationMs ?? NaN);
      let hintSec = NaN;
      if (Number.isFinite(secHint) && secHint > 0) hintSec = secHint;
      else if (Number.isFinite(msHint) && msHint > 0) hintSec = msHint / 1000;
      if (Number.isFinite(hintSec) && hintSec > cfg.maxAudioSeconds) {
        safeLog(`[听觉] 跳过 messageId=${messageId}（record 段时长 ${hintSec.toFixed(0)}s > ${cfg.maxAudioSeconds}s）`);
        return false;
      }
      if (queue.length >= cfg.queueMax) {
        safeLog(`[听觉] 转写排队已满（上限 ${cfg.queueMax}），跳过 messageId=${messageId}`);
        return false;
      }
      queue.push({
        messageId,
        key: String(input?.key || ''),
        sender: String(input?.sender || ''),
        file,
        url,
        at: Number(input?.at) || now(),
        attempt: 0,
      });
      queuedIds.add(messageId);
      pumpQueue();
      return true;
    } catch (e) {
      safeLog(`[听觉] 入队异常（已忽略）：${safeMessage(e)}`);
      return false;
    }
  }

  /**
   * 醒来即有：从缓存构建【你听到的语音】块。
   *
   * 只读缓存、绝不调服务、绝不阻塞；缓存没有就返回 ''（调用方直接拼空串，不影响原 prompt）。
   *
   * 调用方给「本轮语音」有三种写法（任选其一，和 vision-autocaption 的 mediaList/srcList 同形）：
   *   ① buildHearingBlock([], srcList, { dry, key })           —— srcList[i].messageId 是语音消息
   *   ② buildHearingBlock(mediaList, [], { dry, key })         —— mediaList 里 kind='record'/'voice' 的项
   *   ③ buildHearingBlock([], [], { dry, key, messages: st.unread }) —— 直接给未读/最近消息数组，
   *      模块自己按 messageId 查缓存（非语音消息查不到就跳过）。**这是最省事的接法**。
   *
   * @param {Array} mediaList 本轮媒体（和唤醒附上的顺序一致）
   * @param {Array} srcList   与 mediaList 一一对应的来源（sender/messageId/time）
   * @param {{dry?: boolean, key?: string, messages?: Array}} [opts]
   * @returns {string} 没有缓存时返回 ''
   */
  function buildHearingBlock(mediaList, srcList, opts = {}) {
    const dry = opts?.dry === true;
    try {
      const cfg = resolveCfg();
      if (!cfg.enabled || cfg.maxPerWake <= 0) return '';
      const wantedKey = String(opts?.key || '');
      const list = Array.isArray(mediaList) ? mediaList : [];
      const srcs = Array.isArray(srcList) ? srcList : [];

      // 1) 收集候选 messageId（去重、保序）
      const candidates = [];
      const seen = new Set();
      const push = (messageId, sender, time) => {
        const mid = String(messageId ?? '').trim();
        if (!mid || seen.has(mid)) return;
        seen.add(mid);
        candidates.push({ messageId: mid, sender: String(sender || ''), time: Number(time) || 0 });
      };
      if (Array.isArray(opts?.messages)) {
        for (const m of opts.messages) push(m?.messageId, m?.sender, m?.time ?? m?.at);
      }
      for (let i = 0; i < srcs.length; i += 1) {
        const s = srcs[i];
        if (s?.voice === false) continue;
        push(s?.messageId ?? list[i]?.messageId, s?.sender ?? list[i]?.sender, s?.time ?? list[i]?.time);
      }
      for (let i = 0; i < list.length; i += 1) {
        const kind = String(list[i]?.kind ?? '');
        if (kind && kind !== 'record' && kind !== 'voice' && kind !== 'audio') continue; // 图片等不是语音
        push(list[i]?.messageId, list[i]?.sender, list[i]?.time);
      }
      if (!candidates.length) return '';

      // 2) 查缓存（只读）
      const all = readTranscripts();
      const windowMs = cfg.windowMinutes > 0 ? cfg.windowMinutes * 60 * 1000 : 0;
      const found = [];
      for (const c of candidates) {
        const e = all[c.messageId];
        if (!e || typeof e !== 'object') continue;
        const text = normalizeTranscript(e.text, cfg.maxCharsPerTranscript);
        if (!text) continue;   // 空转写（静音/音乐）不注入
        // 防止串会话：缓存里记了 key 就必须对得上（老缓存没 key，放行）
        if (wantedKey && e.key && String(e.key) !== wantedKey) continue;
        const at = Number(e.at) || c.time || 0;
        if (windowMs > 0 && at > 0 && now() - at > windowMs) continue;
        found.push({ messageId: c.messageId, sender: c.sender || String(e.sender || ''), at, text });
      }
      if (!found.length) return '';

      // 3) 取最近的 maxPerWake 条，按时间旧→新排（读起来像「刚才依次听到的」）
      let picked;
      if (found.some((f) => f.at > 0)) {
        picked = found.slice().sort((a, b) => b.at - a.at).slice(0, cfg.maxPerWake).sort((a, b) => a.at - b.at);
      } else {
        picked = found.slice(-cfg.maxPerWake);
      }

      // 4) 组装 + 字符预算（总字符 ≤ maxCharsPerWake，超出截断最后一条）
      const lines = [];
      let used = 0;
      for (const p of picked) {
        const who = String(p.sender || '').replace(/\s+/g, ' ').trim().slice(0, 20) || '某人';
        const head = `- 语音${lines.length + 1}（${who}）：`;
        const room = cfg.maxCharsPerWake - used - head.length - 1; // 1 = 换行
        if (room < 8) break;
        const text = p.text.length > room
          ? `${p.text.slice(0, Math.max(1, room - 1)).replace(/\s+$/, '')}…`
          : p.text;
        lines.push(head + text);
        used += head.length + text.length + 1;
      }
      if (!lines.length) return '';
      // 只给「听到了什么」，不给指令：听是她的感知，不是任务。
      void dry; // 本块全程只读，dry 与非 dry 返回一致；保留参数只为和视觉块同形、将来加写侧时有区分
      return `\n【你听到的语音】（你的听觉，不是别人转述的）\n${lines.join('\n')}\n`;
    } catch (e) {
      // 唤醒侧最后一道兜底：任何异常只记一行日志，返回空串（保留原 prompt）。
      safeLog(`[听觉] 构建语音块异常（已静默降级）：${safeMessage(e)}`);
      return '';
    }
  }

  // 引擎启动时顺手清一次缓存（不阻塞：只 readdir/stat，不进主流程）
  try { cleanupAudioCache(resolveCfg(), true); } catch {}

  return {
    enqueueTranscribe,
    buildHearingBlock,
    // 给测试/排查用的只读快照
    stats() {
      return {
        queued: queue.length,
        inflight: inflightIds.size,
        queuedIds: [...queuedIds],
        inflightIds: [...inflightIds],
        cacheDir,
        transcriptsPath,
        model: _modelPath,
      };
    },
    // 测试脚本用：等队列跑空
    _drain: drain,
  };
}
