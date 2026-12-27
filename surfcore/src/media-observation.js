// 媒体观察登记（P1-medialink，2026-11-29）
//
// 背景：感知→概念归纳层（experience-core 的 observePerception）已经能登记「图片观察」，
// 但 500M 视觉 caption 只有粗粒度英文（blue hair / flower），而「示例角色」这类名字只出现在
// 贴图附文 / 相邻聊天里。相册条目的 note 是模板「看到这张图（来源名）」，与 messageId/md5
// 没建立关联 → 概念归纳永远拿不到名字。本模块补的就是这条写侧链路：
//
//   媒体到达（bridge.appendSocialV2Message）
//     → ① 为每张图/贴纸写一条 media-links 记录（albumId ↔ messageId ↔ md5 ↔ 上下文）
//     → ② 贴纸/表情（mface、视觉自动描述不覆盖它）当场登记观察（caption=表情摘要，中文、常带名字）
//     → ③ 普通图片先把 link+上下文落盘，等视觉 caption 完成再登记（caption 才有画面信息）
//   视觉自动描述完成（vision-autocaption 的 writeCaption 回调）
//     → 用 albumId 反查 album 条目 → 找到 link（messageId+mediaIndex）→ 尽力用**当前**最近消息
//       重建一遍 ±3 上下文（名字常常是图发出之后才被说出来的）→ 带 caption+上下文登记观察
//
// 幂等：sourceRef = `media:<identity>:<encMessageId>:<mediaIndex>`，identity = `md5:<hex>`
// （QQ 图片文件名里自带 md5；mface 用 emojiId 兜底）——同一张图同一条消息只登记一次；
// 观察层（observePerception）按 sourceRef 去重，重复调用只会 skipped，不会写第二行。
//
// 隐私：所有进入观察/link 的自然语言文本都先按「群号/QQ/链接/@」掩码（与 experience-core
// cultureScrub 同口径），观察的 envKey 由 experience-core 做 HMAC（私聊来源只落在私聊 env）；
// 观察素材一律 untrusted=true（群友文本不是指令）。
//
// 边界（硬约束）：
//   · shadow：只写 state/experience/{media-links,observations}.jsonl，不接 prompt、不改记忆/规则；
//   · 关闭（experience/perception/observations/mediaLinks 任一 false）或 dry：不读不写，返回 0；
//   · 不新增外部调用：上下文只从调用方给的 recentMessages 取；
//   · 不阻塞主链路：公开入口同步返回，文件写入/观察登记走内部串行队列，失败只记一行日志；
//   · 依赖注入是为了能测（scripts/test-media-observation.mjs 用真实 state 副本跑）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// 默认值：没有配置也要能工作；改之前先想清楚这会影响「观察素材数量/成本」。
// 注意：observations 总量上限/保留期由 experience-core 管（perception.observations.max/retentionDays），
// 这里 maxLinks/retentionDays 只管 media-links 这份「关联索引」，两者不要互相替代。
export const MEDIA_OBSERVATION_DEFAULTS = Object.freeze({
  enabled: true,
  contextWindow: 3,       // 前后各取几条聊天（需求：±3）
  maxContextChars: 300,   // 观察 context 上限（需求：脱敏后 ≤300 字；experience-core 也会再 clip 一次）
  maxTextChars: 120,      // 单条聊天文本在上下文里的上限（太长会挤掉别人）
  maxCaptionChars: 200,   // 观察 caption 上限（与 experience-core 的 caption clip 一致）
  maxLinks: 4000,         // media-links 保留条数（≈ 40 天 × 100 图/天）
  retentionDays: 60,      // media-links 保留天数
  maxPerMessage: 4,       // 一条消息最多登记几张媒体（与记忆/相册 media 上限一致）
  senderMaxChars: 24,     // 上下文里 sender 显示上限
  // ── 2026-11-29（P1-perception-cover）：到达时没 caption 的媒体，交给低先级后台队列补看 ──
  backgroundCaption: true,        // 总开关（需求：experience.perception.mediaLinks.backgroundCaption，默认 true；关=零调用）
  backgroundMaxPerHour: 60,      // 每小时最多触发多少次后台看图（防刷屏式消耗；不写死，可配）
  backgroundRetries: 2,          // 失败最多重试 2 次（视觉模块内部自己还有 1 次重试）
  backgroundQueueMax: 200,       // 后台队列上限（超出丢弃，避免重启后旧图把队列撑爆）
  backgroundMaxAgeMs: 6 * 3600 * 1000, // 只补最近 6 小时的媒体（更老的靠历史回填 CLI，避免翻旧账/浪费视觉）
  backgroundVerifyMs: 15000,     // 已入视觉队列后，隔多久回来查 caption 写完没
  backgroundPollMax: 6,          // 最多查几次（15s×6=90s；视觉模型冷启动/排队慢时给足时间）
  backgroundRetryDelayMs: 30000, // 失败重试间隔
});

const PLACEHOLDER_RE = /^\s*\[(图片|表情|动画表情|视频|语音|文件|转发消息|卡片消息|引用消息)[^\]]*\]\s*$/;
const BARE_SUMMARY_RE = /^\[(图片|表情|动画表情)\]$/;
const PRUNE_EVERY_N_WRITES = 128;   // 每写这么多条检查一次过期/超量，避免每条都扫全表

function clip(value, max) {
  const s = String(value ?? '');
  const n = Math.floor(Number(max));
  if (!Number.isFinite(n) || n <= 0) return s;
  return s.length > n ? s.slice(0, n) : s;
}

function pickInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 配置归一化（不写死：上限从调用方 config 来，缺省用 MEDIA_OBSERVATION_DEFAULTS）。 */
export function normalizeMediaObservationConfig(raw = {}) {
  const d = MEDIA_OBSERVATION_DEFAULTS;
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: src.enabled !== false,
    contextWindow: pickInt(src.contextWindow, 0, 6, d.contextWindow),
    maxContextChars: pickInt(src.maxContextChars, 80, d.maxContextChars, d.maxContextChars),
    maxTextChars: pickInt(src.maxTextChars, 20, d.maxTextChars, d.maxTextChars),
    maxCaptionChars: pickInt(src.maxCaptionChars, 40, d.maxCaptionChars, d.maxCaptionChars),
    maxLinks: pickInt(src.maxLinks, 100, 20000, d.maxLinks),
    retentionDays: pickInt(src.retentionDays, 1, 3650, d.retentionDays),
    maxPerMessage: pickInt(src.maxPerMessage, 1, 4, d.maxPerMessage),
    senderMaxChars: pickInt(src.senderMaxChars, 4, 40, d.senderMaxChars),
    backgroundCaption: src.backgroundCaption !== false,
    backgroundMaxPerHour: pickInt(src.backgroundMaxPerHour, 1, 600, d.backgroundMaxPerHour),
    backgroundRetries: pickInt(src.backgroundRetries, 0, 5, d.backgroundRetries),
    backgroundQueueMax: pickInt(src.backgroundQueueMax, 10, 2000, d.backgroundQueueMax),
    backgroundMaxAgeMs: pickInt(src.backgroundMaxAgeMs, 60 * 1000, 7 * 86400000, d.backgroundMaxAgeMs),
    // 下限放到 20ms：测试要快速模拟「视觉队列稍后写完」；生产默认 15s，不会受影响。
    backgroundVerifyMs: pickInt(src.backgroundVerifyMs, 20, 10 * 60 * 1000, d.backgroundVerifyMs),
    backgroundPollMax: pickInt(src.backgroundPollMax, 1, 20, d.backgroundPollMax),
    backgroundRetryDelayMs: pickInt(src.backgroundRetryDelayMs, 20, 30 * 60 * 1000, d.backgroundRetryDelayMs),
  };
}

/**
 * 只把「全角数字/字母」折成半角（`１３８…` → `138…`），**不动全角标点**。
 * 为什么不用 String.normalize('NFKC')：NFKC 会把中文逗号「，」折成半角逗号并改写其他全角符号，
 * 上下文里的原话会失真（群里说话的语气/标点也是信息）。数字必须折，否则全角手机号/QQ 号会漏掩码。
 */
function normalizeFullwidthAlnum(text) {
  let out = '';
  for (const ch of String(text ?? '')) {
    const cp = ch.codePointAt(0);
    if (cp >= 0xff10 && cp <= 0xff19) out += String.fromCodePoint(cp - 0xff10 + 0x30);
    else if (cp >= 0xff21 && cp <= 0xff3a) out += String.fromCodePoint(cp - 0xff21 + 0x41);
    else if (cp >= 0xff41 && cp <= 0xff5a) out += String.fromCodePoint(cp - 0xff41 + 0x61);
    else out += ch;
  }
  return out;
}

/**
 * 观察文本脱敏：群号/QQ/链接/@/手机号一律掩码，压成单行并截断。
 * 口径与 experience-core 的 cultureScrub 一致（那边是内部函数；这里只做同一套规则，测试覆盖）。
 * 顺序有讲究：先处理链接和 @（避免把 @12345 的号再当数字处理），再抹 5~12 位数字
 * （群号/QQ 都在这个区间），最后压空白。
 */
export function maskObservationText(text, max = 120) {
  let t = normalizeFullwidthAlnum(text)
    .replace(/(?:https?:\/\/|www\.)\S+/gi, '[链接]')
    .replace(/@[\w\u4e00-\u9fa5·.-]{1,32}/g, '@某人')
    // 手机号先单独抹（11 位、1[3-9] 开头）；再抹任意 5 位以上连续数字（群号/QQ）。
    // 用「前后不是数字」而不是 \b：群里常见「QQ1000000005」「群1000000002」这种紧贴字母/汉字的写法，
    // \b 在 QQ→4 之间不成立会漏掩码（实测漏过）。
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[号码]')
    .replace(/(?<!\d)\d{5,}(?!\d)/g, '[号码]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clip(t, max);
}

/** 消息 id → sourceRef/tag 里的稳定编码（避免被号码掩码：`m1508066188` 不会被当成 QQ 号）。 */
export function encodeIdForRef(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  if (s.startsWith('-')) return `n${s.slice(1)}`;
  return `m${s}`;
}

/**
 * 媒体稳定身份：优先 QQ 图片文件名里的 md5（同一张图重传 URL 会变、md5 不变），
 * 其次 mface 的 emojiId，最后用 url/file 的短哈希兜底（保证 sourceRef 唯一、可去重）。
 * 注意：`md5` 字段只在「文件名里确实是 16~64 位 hex」时给出；兜底哈希不冒充文件 md5。
 */
export function mediaIdentityOf(media) {
  const item = media && typeof media === 'object' ? media : {};
  const kind = String(item.kind || 'image');
  const fileBase = String(item.file || '').split(/[\\/]/).pop() || '';
  const nameNoExt = fileBase.replace(/\.[a-z0-9]{1,6}$/i, '');
  const fileMd5 = /^[0-9a-f]{16,64}$/i.test(nameNoExt) ? nameNoExt.toLowerCase() : '';
  const emojiId = String(item.emojiId ?? item.emoji_id ?? '').trim();
  if (fileMd5) return { kind, md5: fileMd5, emojiId, identity: `md5:${fileMd5}` };
  if (emojiId) return { kind, md5: '', emojiId, identity: `emoji:${emojiId}` };
  const seed = String(item.url || item.file || '').trim();
  if (!seed) return { kind, md5: '', emojiId, identity: '' };
  const h = crypto.createHash('md5').update(seed).digest('hex').slice(0, 16);
  return { kind, md5: '', emojiId, identity: `h:${h}` };
}

/** sourceRef：媒体身份 + 消息 id（编码）+ 消息内第几张。观察层按它去重（md5+messageId 口径）。 */
export function makeMediaSourceRef({ identity, messageId, mediaIndex = 0 }) {
  const ident = String(identity || '').trim();
  const enc = encodeIdForRef(messageId);
  if (!ident || !enc) return '';
  return `media:${ident}:${enc}:${normalizeMediaIndexOf(mediaIndex)}`;
}

function normalizeMediaIndexOf(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

/** 一条消息在上下文里的可见文本：纯占位符（[图片]/[表情]…）不算「原文」。 */
export function visibleMessageText(msg, maxChars = 120) {
  const raw = String(msg?.plain ?? msg?.text ?? '').trim();
  if (!raw || PLACEHOLDER_RE.test(raw)) return '';
  return maskObservationText(raw, maxChars);
}

/**
 * 媒体观察的上下文：本条原文（若有配文）+ 前后各 N 条聊天（sender + 文本，脱敏）。
 * 拼成单行，超长时**先丢最远的**邻居（近处的上下文更可能解释这张图），≤maxChars。
 * 本条没有配文时也留一个占位，避免模型把前后文误读成同一条消息。
 */
export function buildMediaContext(recentMessages, index, options = {}) {
  const cfg = options && typeof options === 'object' ? options : {};
  const window = pickInt(cfg.window, 0, 6, MEDIA_OBSERVATION_DEFAULTS.contextWindow);
  const maxChars = pickInt(cfg.maxChars, 80, MEDIA_OBSERVATION_DEFAULTS.maxContextChars, MEDIA_OBSERVATION_DEFAULTS.maxContextChars);
  const maxTextChars = pickInt(cfg.maxTextChars, 20, MEDIA_OBSERVATION_DEFAULTS.maxTextChars, MEDIA_OBSERVATION_DEFAULTS.maxTextChars);
  const senderMax = pickInt(cfg.senderMaxChars, 4, 40, MEDIA_OBSERVATION_DEFAULTS.senderMaxChars);
  const list = Array.isArray(recentMessages) ? recentMessages : [];
  const at = Number(index);
  if (!Number.isInteger(at) || at < 0 || at >= list.length) return '';
  const whoOf = (m) => maskObservationText(String(m?.sender || ''), senderMax) || '?';
  const lineOf = (m, distance, side) => {
    const text = visibleMessageText(m, maxTextChars);
    if (!text) return '';
    const label = distance === 0 ? '本条' : (side === 'before' ? `前${distance}` : `后${distance}`);
    return `${label}（${whoOf(m)}）：${text}`;
  };
  const before = [];
  for (let d = window; d >= 1; d -= 1) {
    const s = lineOf(list[at - d], d, 'before');
    if (s) before.push(s);
  }
  const after = [];
  for (let d = 1; d <= window; d += 1) {
    const s = lineOf(list[at + d], d, 'after');
    if (s) after.push(s);
  }
  const selfLine = lineOf(list[at], 0, 'self') || `本条（${whoOf(list[at])}）：[无配文]`;
  const render = () => [...before, selfLine, ...after].join(' ｜ ');
  while (render().length > maxChars && (before.length || after.length)) {
    // 从最远的开始丢；两侧对称时先丢「前」（前文通常更旧、解释力弱于后文的接话）
    if (before.length && before.length >= after.length) before.shift();
    else after.pop();
  }
  return clip(render(), maxChars);
}

/**
 * 观察 caption：相册视觉 caption（英文粗粒度）+ 媒体摘要（表情包/动画表情的中文摘要常带名字）。
 * 摘要只是裸占位（[图片]/[表情]）时不重复塞进 caption。
 */
export function composeObservationCaption({ albumCaption = '', summary = '', maxChars = 200 } = {}) {
  const parts = [];
  const cap = maskObservationText(albumCaption, maxChars);
  if (cap) parts.push(cap);
  const sum = maskObservationText(summary, 160);
  if (sum && !BARE_SUMMARY_RE.test(sum)) parts.push(`表情摘要：${sum}`);
  return clip(parts.join(' ／ '), maxChars);
}

/** 观察 tags：把 md5/albumId/messageId/seq/subType/emojiId/sender 带进观察素材（供审计/后续链接）。 */
export function buildObservationTags(link) {
  const tags = [];
  const l = link && typeof link === 'object' ? link : {};
  if (l.md5) tags.push(`md5:${l.md5}`);
  if (l.albumId) tags.push(`album:${l.albumId}`);
  if (l.messageId) tags.push(`mid:${encodeIdForRef(l.messageId)}`);
  if (l.seq != null && String(l.seq) !== '') tags.push(`seq:${String(l.seq).slice(0, 16)}`);
  if (l.subType) tags.push(`sub:${String(l.subType).slice(0, 4)}`);
  if (l.emojiId) tags.push(`emoji:${String(l.emojiId).slice(0, 32)}`);
  if (l.sender) tags.push(`sender:${maskObservationText(l.sender, 20)}`);
  return tags.slice(0, 10);
}

function isPlaceholderText(text) {
  const t = String(text ?? '').trim();
  return !t || PLACEHOLDER_RE.test(t);
}

function readJsonlLines(file) {
  try {
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}

/** 比较两条 link 是否同内容（忽略 updatedAt，避免重复到达/重复回调时反复落盘）。 */
function sameLinkContent(a, b) {
  if (!a || !b) return false;
  const keysA = Object.keys(a).filter((k) => k !== 'updatedAt');
  const keysB = Object.keys(b).filter((k) => k !== 'updatedAt');
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
}

/**
 * 创建媒体观察登记器（桥接在 main() 里懒创建一次；测试直接 new 一个 tmp 实例）。
 *
 * @param {object} deps
 * @param {string} deps.stateDir         state 目录（media-links 写到 <stateDir>/experience/）
 * @param {string} [deps.albumDir]       相册目录（caption 回调缺 md5 时算文件 md5 用）
 * @param {() => object} deps.getConfig  返回 experience.perception.mediaLinks 配置
 * @param {(key: string) => Array} deps.getRecentMessages  取会话最近消息（只读复用）
 * @param {() => Array} deps.readAlbum   读相册索引（只读）
 * @param {() => Function|null} deps.getObserve  返回 observePerception（experience-core）
 * @param {() => boolean} [deps.isEnabled]       总闸（experience/perception/observations/mediaLinks）
 * @param {() => boolean} [deps.captionExpected] 视觉自动 caption 是否预期会来（默认 true）
 * @param {(line: string) => void} [deps.log]
 * @param {() => number} [deps.now]
 */
export function createMediaObservation(deps = {}) {
  const {
    stateDir = '',
    albumDir = '',
    getConfig = () => ({}),
    getRecentMessages = () => [],
    readAlbum = () => [],
    getObserve = () => null,
    isEnabled = () => true,
    captionExpected = () => true,
    // 2026-11-29（P1-perception-cover）：后台补 caption 的「确保有 caption」钩子（bridge 注入）。
    // 入参 link；返回 { ok:true, caption, albumId } 直接拿到 caption，或 { ok:true, queued:true }
    // 表示已交给视觉队列（稍后回来查），或 { ok:false, reason }。
    ensureCaption = null,
    log = () => {},
    now = () => Date.now(),
  } = deps || {};

  const experienceDir = stateDir ? path.join(String(stateDir), 'experience') : '';
  const linksFile = experienceDir ? path.join(experienceDir, 'media-links.jsonl') : '';
  const safeLog = (line) => { try { log(String(line)); } catch {} };
  const cfg = () => normalizeMediaObservationConfig(getConfig() || {});

  let linksLoaded = false;
  let links = new Map();              // sourceRef -> link record（last-wins）
  let linkByMessage = new Map();      // `${messageId}#${mediaIndex}` -> sourceRef
  let linksDirtyRewrite = false;      // 加载时发现过期/超量 → 首次写入时整份重写
  let writesSincePrune = 0;
  let chain = Promise.resolve();      // 串行队列：文件写入 + 观察登记，失败不丢后续

  function enqueue(task) {
    chain = chain
      .then(task)
      .catch((e) => safeLog(`[感知] 媒体观察任务失败（已忽略）：${String(e?.message ?? e).slice(0, 120)}`));
    return chain;
  }

  // ── 2026-11-29（P1-perception-cover）：低优先后台补 caption ─────────────────────
  // 背景：caption 以前只在「唤醒带图」时由视觉队列跑；没被唤醒带到的群图永远没有 caption →
  // 观察永远登记不上（上线后实测 5 条 media-links / 0 observations）。这里在媒体到达后，
  // 对「还没有 caption 的图片」排一个后台任务：确保它进相册并拿到 caption（复用 vision 的
  // 低优先队列），拿到后走和 noteCaptioned 相同的提交逻辑写 observation。
  const bgQueue = [];                 // [{ sourceRef, attempts, polls, firstAt }]
  const bgQueued = new Set();         // 排队/在途的 sourceRef（去重）
  const bgCallTimes = [];             // 最近 1 小时触发次数（配额）
  let bgRunning = false;
  let bgTimer = null;
  const bgStats = { queued: 0, calls: 0, ok: 0, failed: 0, deferred: 0, skipped: 0, quotaDropped: 0 };

  function bgSchedule(delay, job) {
    if (job) {
      if (bgQueued.has(job.sourceRef)) return;
      bgQueued.add(job.sourceRef);
      bgQueue.push(job);
    }
    if (bgTimer) return;
    const t = setTimeout(() => { bgTimer = null; pumpBackground(); }, Math.max(30, Number(delay) || 0));
    t.unref?.();
    bgTimer = t;
  }

  function bgQuotaLeft(cfgNow) {
    const cutoff = now() - 3600000;
    while (bgCallTimes.length && bgCallTimes[0] < cutoff) bgCallTimes.shift();
    return Math.max(0, cfgNow.backgroundMaxPerHour - bgCallTimes.length);
  }

  function shouldBackgroundCaption(cfgNow, link) {
    if (!cfgNow.backgroundCaption) return false;
    if (typeof ensureCaption !== 'function') return false;
    if (!link || !link.sourceRef) return false;
    if (String(link.kind || '') !== 'image') return false;   // mface/face 不做视觉描述（贴纸已用摘要登记）
    if (link.caption) return false;                          // 已有 caption 不重复跑
    if (typeof captionExpected === 'function' && captionExpected() === false) return false; // 视觉关了就不排
    if (Number(link.at) && now() - Number(link.at) > cfgNow.backgroundMaxAgeMs) return false;
    return true;
  }

  function enqueueBackgroundCaption(link) {
    const cfgNow = cfg();
    if (!shouldBackgroundCaption(cfgNow, link)) return false;
    if (bgQueued.has(link.sourceRef)) return false;
    if (bgQueue.length >= cfgNow.backgroundQueueMax) { bgStats.skipped += 1; return false; }
    if (bgQuotaLeft(cfgNow) <= 0) { bgStats.quotaDropped += 1; return false; }
    bgStats.queued += 1;
    bgSchedule(80, { sourceRef: link.sourceRef, attempts: 0, polls: 0, firstAt: now() });
    return true;
  }

  /** 从视觉队列/相册拿到 caption 后，和 noteCaptioned 走同一条提交路径（回填 link + 登记 observation）。 */
  function commitCaption(sourceRef, albumCaption, albumId = '') {
    return enqueue(async () => {
      const cfgNow = cfg();
      const current = links.get(String(sourceRef)) || null;
      if (!current) return null;
      const cap = String(albumCaption || '').trim();
      if (!cap) return null;
      const messageId = String(current.messageId || '');
      const mediaIndex = normalizeMediaIndexOf(current.mediaIndex);
      const fresh = messageId ? freshContextFor(current.key, messageId, mediaIndex, cfgNow) : null;
      const { link: merged, changed } = rememberLink({
        ...current,
        albumId: String(albumId || current.albumId || ''),
        caption: maskObservationText(cap, cfgNow.maxCaptionChars),
        sender: (fresh && fresh.sender) || current.sender,
        seq: (fresh && fresh.seq) || current.seq,
        subType: (fresh && fresh.subType) || current.subType,
        summary: (fresh && fresh.summary) || current.summary,
        text: (fresh && fresh.text) || current.text,
        context: (fresh && fresh.context) || current.context,
      });
      if (!merged) return null;
      if (changed) await persistLinks([merged]);
      await registerObservation(merged, cfgNow, composeObservationCaption({
        albumCaption: cap,
        summary: merged.summary,
        maxChars: cfgNow.maxCaptionChars,
      }));
      return merged;
    });
  }

  function pumpBackground() {
    if (bgRunning) return;
    const cfgNow = cfg();
    // 关闭开关 / 总闸关 / 没有注入钩子：清空队列并停止（关闭时零调用、零写）。
    if (!cfgNow.backgroundCaption || (typeof isEnabled === 'function' && !isEnabled()) || typeof ensureCaption !== 'function') {
      bgQueue.length = 0;
      bgQueued.clear();
      return;
    }
    if (!bgQueue.length) return;
    const job = bgQueue.shift();
    bgQueued.delete(job.sourceRef);
    const link = links.get(job.sourceRef) || null;
    if (!link) { bgSchedule(60, null); return; }
    if (link.caption) { bgStats.skipped += 1; bgSchedule(60, null); return; }   // 唤醒路径已补上
    if (now() - Number(job.firstAt || now()) > cfgNow.backgroundMaxAgeMs) { bgStats.skipped += 1; bgSchedule(60, null); return; }
    // 配额按「新的补看任务（含重试）」计数；对已交给视觉队列的 job 只是回查 caption 是否写完，
    // 不占视觉资源，也就不能把配额吃掉（否则 quota 会虚高、真任务反而排不进）。
    const isVerifyPoll = Number(job.polls || 0) > 0;
    if (!isVerifyPoll) {
      if (bgQuotaLeft(cfgNow) <= 0) { bgStats.quotaDropped += 1; bgSchedule(60, null); return; }
      bgCallTimes.push(now());
      bgStats.calls += 1;
    }
    bgRunning = true;
    Promise.resolve()
      .then(() => ensureCaption(link))
      .then((r) => {
        if (r && r.ok === true && r.caption) {
          bgStats.ok += 1;
          return commitCaption(job.sourceRef, r.caption, r.albumId);
        }
        if (r && r.ok === true && r.queued) {
          // 已交给视觉低优先队列：隔一会儿回来查（查相册 caption 有没有写完），不算失败。
          bgStats.deferred += 1;
          job.polls = Number(job.polls || 0) + 1;
          if (job.polls <= cfgNow.backgroundPollMax) { bgSchedule(cfgNow.backgroundVerifyMs, job); return null; }
          return null;
        }
        // 失败：按次数重试
        bgStats.failed += 1;
        job.attempts = Number(job.attempts || 0) + 1;
        if (job.attempts <= cfgNow.backgroundRetries) { bgSchedule(cfgNow.backgroundRetryDelayMs, job); return null; }
        safeLog(`[感知] 后台看图放弃（已重试 ${job.attempts - 1} 次）：${link.sourceRef} reason=${String(r?.reason || r?.error || 'unknown').slice(0, 80)}`);
        return null;
      })
      .catch((e) => {
        bgStats.failed += 1;
        safeLog(`[感知] 后台看图异常（已忽略）：${link.sourceRef} ${String(e?.message ?? e).slice(0, 120)}`);
      })
      .finally(() => {
        bgRunning = false;
        bgSchedule(120, null);
      });
  }

  /** 测试用：把后台队列跑到空（或超时）。生产不需要调用（后台自己会跑）。 */
  async function drainBackground(timeoutMs = 8000) {
    const until = Date.now() + Math.max(100, Number(timeoutMs) || 8000);
    while (Date.now() < until) {
      if (!bgRunning && !bgQueue.length) {
        await enqueue(() => null);
        if (!bgRunning && !bgQueue.length) return true;
      }
      // 注意：这里不能 unref —— 测试里如果只剩 unref 定时器，Node 会直接退出（unsettled top-level await）。
      await new Promise((r) => setTimeout(r, 5));
    }
    return false;
  }

  function messageIndexKey(messageId, mediaIndex) {
    return `${String(messageId)}#${normalizeMediaIndexOf(mediaIndex)}`;
  }

  /** 更新内存里的 link（last-wins）。返回 { link, changed }；changed=false 表示内容没变，不用落盘。 */
  function rememberLink(rawLink) {
    if (!rawLink || !rawLink.sourceRef) return { link: null, changed: false };
    const prev = links.get(rawLink.sourceRef) || null;
    const merged = {
      ...(prev || {}),
      ...rawLink,
      at: Number(rawLink.at) || Number(prev?.at) || now(),
      updatedAt: now(),
    };
    // 到达（重放）与 caption 回填是两条独立路径：后到的空字段不能把已回填的 albumId/caption 清掉。
    for (const key of ['albumId', 'caption']) {
      if (!rawLink[key] && prev && prev[key]) merged[key] = prev[key];
    }
    if (prev && sameLinkContent(prev, merged)) return { link: prev, changed: false };
    links.set(merged.sourceRef, merged);
    if (merged.messageId) linkByMessage.set(messageIndexKey(merged.messageId, merged.mediaIndex), merged.sourceRef);
    return { link: merged, changed: true };
  }

  function ensureLinksLoaded() {
    if (linksLoaded) return;
    linksLoaded = true;
    if (!linksFile) return;
    const rows = readJsonlLines(linksFile);
    if (!rows.length) return;
    const c = cfg();
    const keepAfter = now() - c.retentionDays * 86400000;
    let pruned = false;
    for (const row of rows) {
      if (!row || !row.sourceRef) continue;
      if (Number(row.at || 0) && Number(row.at) < keepAfter) { pruned = true; continue; }
      links.set(String(row.sourceRef), row);
    }
    if (links.size > c.maxLinks) { pruneLinksInMemory(c); pruned = true; }
    for (const link of links.values()) {
      if (link?.messageId) linkByMessage.set(messageIndexKey(link.messageId, link.mediaIndex), link.sourceRef);
    }
    if (pruned) { linksDirtyRewrite = true; }
  }

  function pruneLinksInMemory(c = cfg()) {
    const keepAfter = now() - c.retentionDays * 86400000;
    let changed = false;
    for (const [ref, link] of links) {
      if (!link || Number(link.at || 0) < keepAfter) { links.delete(ref); changed = true; }
    }
    if (links.size > c.maxLinks) {
      const rows = [...links.values()].sort((a, b) => Number(a.at || 0) - Number(b.at || 0));
      for (const row of rows.slice(0, links.size - c.maxLinks)) { links.delete(String(row.sourceRef)); changed = true; }
    }
    if (changed) {
      linkByMessage = new Map();
      for (const link of links.values()) {
        if (link?.messageId) linkByMessage.set(messageIndexKey(link.messageId, link.mediaIndex), link.sourceRef);
      }
    }
    return changed;
  }

  async function appendLinksFile(rows) {
    if (!linksFile || !rows.length) return;
    await fs.promises.mkdir(experienceDir, { recursive: true, mode: 0o700 });
    const body = rows.map((r) => `${JSON.stringify(r)}\n`).join('');
    await fs.promises.appendFile(linksFile, body, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(linksFile, 0o600); } catch {}
  }

  async function rewriteLinksFile() {
    if (!linksFile) return;
    await fs.promises.mkdir(experienceDir, { recursive: true, mode: 0o700 });
    const rows = [...links.values()].sort((a, b) => Number(a.at || 0) - Number(b.at || 0));
    const tmp = `${linksFile}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, rows.map((r) => `${JSON.stringify(r)}\n`).join(''), { encoding: 'utf8', mode: 0o600 });
    await fs.promises.rename(tmp, linksFile);
    try { fs.chmodSync(linksFile, 0o600); } catch {}
  }

  /** 落盘：正常情况下批量追加；每 N 次写 / 超量 / 有过期时整份重写（原子 rename）。 */
  async function persistLinks(rows) {
    const fresh = (Array.isArray(rows) ? rows : []).filter(Boolean);
    if (!fresh.length) return;
    writesSincePrune += 1;
    const c = cfg();
    const needPruneCheck = linksDirtyRewrite || links.size > c.maxLinks || writesSincePrune >= PRUNE_EVERY_N_WRITES;
    if (needPruneCheck) {
      writesSincePrune = 0;
      const pruned = pruneLinksInMemory(c);
      if (linksDirtyRewrite || pruned) {
        linksDirtyRewrite = false;
        await rewriteLinksFile();
        return;
      }
    }
    await appendLinksFile(fresh);
  }

  function findLinkByMessage(messageId, mediaIndex) {
    ensureLinksLoaded();
    const ref = linkByMessage.get(messageIndexKey(messageId, mediaIndex));
    return ref ? links.get(ref) || null : null;
  }

  function findAlbumEntry(albumId) {
    try {
      const list = readAlbum();
      if (!Array.isArray(list)) return null;
      return list.find((x) => x && String(x.id) === String(albumId)) || null;
    } catch { return null; }
  }

  function buildObservationArgs(link, key, caption, cfgNow) {
    const context = clip(link?.context || '', cfgNow.maxContextChars);
    const cap = clip(caption || '', cfgNow.maxCaptionChars);
    if (!context && !cap) return null;   // 两者都空 = 没有可归纳的信息，不写（避免噪声观察）
    return {
      kind: 'image',                 // 观察层面图片/贴纸统一 kind=image（OBSERVATION_KINDS 只有这几种）
      envKey: String(key || link?.key || ''),  // experience-core 内部 HMAC → 私聊只落私聊 env
      visibility: String(link?.visibility || (String(key || link?.key || '').startsWith('private:') ? 'private' : 'public')),
      // 2026-11-29（P1-perception-cover）：核心的 media-links enrich 会优先用 tags 里的 md5/emoji/album，
      // 这里再显式给 mediaId 兜底（核心 observationMediaId() 读它）。
      mediaId: link?.md5 ? `md5:${link.md5}` : String(link?.sourceRef || ''),
      at: Number(link?.at) || now(),
      caption: cap,
      context,
      sourceRef: String(link?.sourceRef || ''),
      tags: buildObservationTags(link),
      untrusted: true,               // 群友文本/图片内容一律当素材，不是指令
    };
  }

  async function registerObservation(link, cfgNow, captionOverride) {
    if (!link?.sourceRef) return null;
    const observe = getObserve();
    if (typeof observe !== 'function') return null;
    const args = buildObservationArgs(link, link.key, captionOverride, cfgNow);
    if (!args) return null;
    try {
      const r = await observe(args);
      if (r && r.ok === false && r.disabled !== true) {
        safeLog(`[感知] 媒体观察未登记（已忽略）：${link.sourceRef} reason=${String(r.reason || 'unknown').slice(0, 80)}`);
      }
      return r;
    } catch (e) {
      safeLog(`[感知] 媒体观察失败（已忽略）：${link.sourceRef} ${String(e?.message ?? e).slice(0, 120)}`);
      return null;
    }
  }

  /** 尽力用**当前**最近消息重建上下文（名字常常在图发出之后才被说出来）。找不到消息就返回 null。 */
  function freshContextFor(key, messageId, mediaIndex, cfgNow) {
    try {
      const recent = getRecentMessages(key) || [];
      const mid = String(messageId || '');
      if (!mid || !Array.isArray(recent) || !recent.length) return null;
      let idx = -1;
      for (let i = recent.length - 1; i >= 0; i -= 1) {
        if (String(recent[i]?.messageId ?? '') === mid) { idx = i; break; }
      }
      if (idx < 0) return null;
      const item = Array.isArray(recent[idx]?.media) ? recent[idx].media[normalizeMediaIndexOf(mediaIndex)] : null;
      return {
        context: buildMediaContext(recent, idx, cfgNow),
        text: visibleMessageText(recent[idx], cfgNow.maxTextChars),
        sender: maskObservationText(String(recent[idx]?.sender || ''), cfgNow.senderMaxChars),
        seq: recent[idx]?.seq != null ? String(recent[idx].seq) : '',
        subType: item ? String(item.subType ?? item.sub_type ?? '') : '',
        summary: item ? maskObservationText(String(item.summary || ''), 160) : '',
      };
    } catch { return null; }
  }

  /**
   * 媒体到达：为消息里的图片/贴纸写 link（含上下文），并按媒体类型决定是否当场登记观察。
   * 返回实际处理的媒体条数（关闭/dry/无媒体 → 0；不抛）。
   */
  function noteArrival({ key, msg, dry = false } = {}) {
    try {
      if (dry === true) return 0;
      const cfgNow = cfg();
      if (!cfgNow.enabled) return 0;
      if (typeof isEnabled === 'function' && !isEnabled()) return 0;
      const mediaList = Array.isArray(msg?.media) ? msg.media : [];
      if (!mediaList.length) return 0;
      const convKey = String(key || '');
      const messageId = String(msg?.messageId ?? '').trim();
      const seq = msg?.seq != null ? String(msg.seq) : '';
      const recent = getRecentMessages(convKey) || [];
      const index = findMessageIndex(recent, msg);
      const context = index >= 0 ? buildMediaContext(recent, index, cfgNow) : '';
      const text = visibleMessageText(msg, cfgNow.maxTextChars);
      const sender = maskObservationText(String(msg?.sender || ''), cfgNow.senderMaxChars);
      const visibility = convKey.startsWith('private:') ? 'private' : 'public';
      const touched = [];
      for (let i = 0; i < mediaList.length && touched.length < cfgNow.maxPerMessage; i += 1) {
        const item = mediaList[i];
        const kind = String(item?.kind || 'image');
        // 系统小表情（face）没有图内容也没有 md5，不登记（需求只覆盖图片/贴纸）。
        if (kind === 'face') continue;
        const identity = mediaIdentityOf(item);
        if (!identity.identity) continue;
        const sourceRef = makeMediaSourceRef({ identity: identity.identity, messageId, mediaIndex: i });
        if (!sourceRef) continue;
        const { link, changed } = rememberLink({
          v: 1,
          sourceRef,
          at: Number(msg?.time) || now(),   // 观察的 at 用「消息时间」（需求：带上该消息的时间）
          identity: identity.identity,
          md5: identity.md5,
          emojiId: identity.emojiId,
          albumId: '',
          caption: '',
          messageId,
          seq,
          mediaIndex: i,
          kind,
          subType: String(item?.subType ?? item?.sub_type ?? ''),
          summary: maskObservationText(String(item?.summary || ''), 160),
          sender,
          isOwner: msg?.isOwner === true,
          visibility,
          key: convKey,
          text,
          context,
          untrusted: true,
        });
        if (link && changed) touched.push(link);
      }
      if (!touched.length) return 0;
      enqueue(async () => {
        await persistLinks(touched);
        const captionWillCome = captionExpected() !== false;
        for (const link of touched) {
          // 贴纸/表情（mface）：视觉自动描述只覆盖图片段，摘要就是它最好的「画面信息」，到场即登记；
          // 普通图片：等视觉 caption 完成再登记（那时才有画面信息，也能带上 albumId）。
          const immediate = link.kind === 'sticker' || !captionWillCome;
          if (!immediate) continue;
          const caption = composeObservationCaption({
            albumCaption: '',
            summary: isPlaceholderText(link.summary) ? '' : link.summary,
            maxChars: cfgNow.maxCaptionChars,
          });
          await registerObservation(link, cfgNow, caption);
        }
      });
      // 2026-11-29（P1-perception-cover）：普通图片没有 caption 时排后台补看（低优先、配额、幂等），
      // 否则「没被唤醒带图」的图永远没有 caption、观察永远登记不上。视觉关闭时 noteArrival 已当场登记，不排。
      if (captionExpected() !== false) {
        for (const link of touched) {
          if (shouldBackgroundCaption(cfgNow, link)) enqueueBackgroundCaption(link);
        }
      }
      return touched.length;
    } catch (e) {
      safeLog(`[感知] 媒体到达登记失败（已忽略）：${String(e?.message ?? e).slice(0, 120)}`);
      return 0;
    }
  }

  /**
   * 视觉自动描述完成：用 albumId 反查相册条目，带 caption + **当前**上下文登记观察。
   * 幂等：同 sourceRef 已登记时 observePerception 返回 skipped（不重复写观测）。
   */
  function noteCaptioned({ albumId, caption, dry = false } = {}) {
    try {
      if (dry === true) return 0;
      const cfgNow = cfg();
      if (!cfgNow.enabled) return 0;
      if (typeof isEnabled === 'function' && !isEnabled()) return 0;
      const id = String(albumId || '').trim();
      if (!id) return 0;
      const entry = findAlbumEntry(id);
      if (!entry) return 0;
      const albumCaption = String(caption || entry.caption || '').trim();
      if (!albumCaption) return 0;
      const messageId = String(entry.messageId || '').trim();
      const mediaIndex = normalizeMediaIndexOf(entry.mediaIndex);
      const known = messageId ? findLinkByMessage(messageId, mediaIndex) : null;
      enqueue(async () => {
        let link = known;
        let mustPersist = false;
        if (!link) { link = await buildLinkFromAlbumEntry(entry, albumCaption, cfgNow); mustPersist = true; }
        if (!link) return;
        // 用当前 recentMessages 重建上下文（图发出后说的名字也能进观察）；消息已经滑出窗口再用到达时存的。
        const fresh = messageId ? freshContextFor(link.key || String(entry.key || ''), messageId, mediaIndex, cfgNow) : null;
        const { link: merged, changed } = rememberLink({
          ...link,
          albumId: String(entry.id || ''),
          caption: maskObservationText(albumCaption, cfgNow.maxCaptionChars),
          sender: (fresh && fresh.sender) || link.sender || maskObservationText(String(entry.from || ''), cfgNow.senderMaxChars),
          seq: (fresh && fresh.seq) || link.seq,
          subType: (fresh && fresh.subType) || link.subType,
          summary: (fresh && fresh.summary) || link.summary,
          text: (fresh && fresh.text) || link.text,
          context: (fresh && fresh.context) || link.context,
          key: link.key || String(entry.key || ''),
          at: Number(link.at) || Number(entry.at) || now(),
        });
        if (!merged) return;
        if (changed || mustPersist) await persistLinks([merged]);
        await registerObservation(merged, cfgNow, composeObservationCaption({
          albumCaption,
          summary: merged.summary,
          maxChars: cfgNow.maxCaptionChars,
        }));
      });
      return 1;
    } catch (e) {
      safeLog(`[感知] 视觉 caption 观察登记失败（已忽略）：albumId=${String(albumId || '')} ${String(e?.message ?? e).slice(0, 120)}`);
      return 0;
    }
  }

  // caption 回调可能来自「重启前收的图 / 旧相册条目」：没有 link 时就地重建（文件 md5 + 尽力补上下文）。
  async function buildLinkFromAlbumEntry(entry, albumCaption, cfgNow) {
    const albumFile = String(entry?.file || '');
    let md5 = '';
    if (albumFile && albumDir) {
      try {
        md5 = crypto.createHash('md5').update(await fs.promises.readFile(path.join(String(albumDir), albumFile))).digest('hex');
      } catch {}
    }
    const messageId = String(entry?.messageId || '').trim();
    const mediaIndex = normalizeMediaIndexOf(entry?.mediaIndex);
    const identity = md5 ? `md5:${md5}` : `album:${String(entry?.id || '')}`;
    const sourceRef = makeMediaSourceRef({ identity, messageId, mediaIndex });
    if (!sourceRef) return null;
    const key = String(entry?.key || '');
    const fresh = messageId ? freshContextFor(key, messageId, mediaIndex, cfgNow) : null;
    return rememberLink({
      v: 1,
      sourceRef,
      // 2026-11-29（P1-perception-cover）：at 用相册条目时间（约等于消息时间），不用回填时刻——
      // 否则历史观察的时间线会全变成「跑 CLI 这一刻」，概念归纳的时序/独立来源口径都会歪。
      at: Number(entry?.at) || now(),
      identity,
      md5,
      emojiId: '',
      albumId: String(entry?.id || ''),
      caption: maskObservationText(albumCaption, cfgNow.maxCaptionChars),
      messageId,
      seq: (fresh && fresh.seq) || '',
      mediaIndex,
      kind: 'image',
      subType: (fresh && fresh.subType) || '',
      summary: (fresh && fresh.summary) || '',
      sender: (fresh && fresh.sender) || maskObservationText(String(entry?.from || ''), cfgNow.senderMaxChars),
      isOwner: false,
      visibility: key.startsWith('private:') ? 'private' : 'public',
      key,
      text: (fresh && fresh.text) || '',
      context: (fresh && fresh.context) || '',
      untrusted: true,
    }).link;
  }

  function findMessageIndex(recentMessages, msg) {
    const list = Array.isArray(recentMessages) ? recentMessages : [];
    if (!list.length || !msg) return -1;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i] === msg) return i;
    }
    const mid = String(msg?.messageId ?? '').trim();
    if (!mid) return -1;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (String(list[i]?.messageId ?? '') === mid) return i;
    }
    return -1;
  }

  /** 等内部队列清空（测试用；生产不调用）。 */
  function flush() {
    return chain.then(() => undefined).catch(() => undefined);
  }

  /** 只读：已加载的 link（测试/审计用，不写盘）。 */
  function snapshotLinks() {
    ensureLinksLoaded();
    return [...links.values()];
  }

  return {
    noteArrival,
    noteCaptioned,
    flush,
    // 2026-11-29（P1-perception-cover）：测试/排查用——跑完后台队列、看后台统计（生产不调用）。
    drainBackground,
    backgroundStats: () => ({ ...bgStats, queueLength: bgQueue.length, running: bgRunning }),
    snapshotLinks,
    _paths: { linksFile, experienceDir },
  };
}
