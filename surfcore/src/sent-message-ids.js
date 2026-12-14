// 自己发出的消息 id 登记（QQ 撤回用，2026-12-08 管理员需求）。
//
// 背景：她在群里说错话后没有任何收回余地。QQ 撤回只能按 message id，且只能撤
// **自己账号发出的**消息；桥接以前把 OneBot 返回的 message_id 丢了（只有文本进
// social-v2 的 recentMessages），所以事后根本不知道自己那条消息的 id 是多少。
//
// 这个模块只做「登记 + 反查」的纯文件逻辑：
//   · recordSentMessageId：发送成功后把 {id,key,at,text,kind} 追加进
//     state/sent-message-ids.jsonl（保留最近 500 条）；
//   · findSentMessage / readSentMessages：撤回端点按 id 反查归属；
//   · markSentMessageRecalled：撤回成功后给该条打 recalledAt（历史保留，便于审计）；
//   · recallEligibility：时间窗 / 已撤回过 / 记录损坏的纯判定。
//
// 为什么单独一个模块：发送路径有好几条（文字/图片/表情/语音），每条都要落一笔；
// 撤回还要按 id 反查、跑时间窗。纯文件逻辑放在这里，bridge 只负责接线，
// 单测只要一个临时目录，不用起桥接、不连 QQ、不用真令牌。
//
// 硬约束（别在 bridge 里再复制一份判断）：
//   · 任何读写失败都必须静默降级——登记失败绝不能影响发送；
//   · 只记录 AI 自己发出的消息（调用方只在发送成功后调用），用户/群友消息永不登记；
//   · 缓存文件是 JSONL，一行一条；坏行跳过，不抛错。
import fs from 'node:fs';
import path from 'node:path';

export const SENT_MESSAGE_IDS_FILE = 'sent-message-ids.jsonl';
/** 只保留最近 N 条：撤回窗口只有两分钟，留太多只是白占盘。 */
export const SENT_MESSAGE_IDS_MAX = 500;
/** 登记文本只留前 40 个字符：够认出「是哪句」，又不会把聊天内容整段落盘。 */
export const SENT_MESSAGE_TEXT_MAX = 40;
/** 默认撤回时间窗：QQ 普通消息通常只允许 2 分钟内撤回。 */
export const DEFAULT_RECALL_WINDOW_MS = 120000;
/** 合法 kind：与工具面一致（文字/图片/表情/语音）。 */
export const SENT_MESSAGE_KINDS = Object.freeze(['text', 'image', 'sticker', 'voice']);
const KIND_SET = new Set(SENT_MESSAGE_KINDS);

/** 登记文件路径（stateDir 由桥接传入；测试给临时目录）。 */
export function sentMessageIdsPath(stateDir) {
  return path.join(String(stateDir ?? ''), SENT_MESSAGE_IDS_FILE);
}

/**
 * 归一化 QQ 消息 id：只接受非零整数（可为负，腾讯系 id 常见负数），返回十进制字符串。
 * 用 BigInt 是为了不丢精度（16 位以上的 id 用 Number 会变科学计数法）。
 * 非法值返回 null——调用方据此静默跳过，绝不把任意字符串写进登记表。
 */
export function normalizeMessageId(value) {
  if (value === undefined || value === null) return null;
  const raw = String(value).trim();
  if (!/^-?\d{1,20}$/.test(raw)) return null;
  let big;
  try { big = BigInt(raw); } catch { return null; }
  if (big === 0n) return null;
  return big.toString();
}

/** 登记文本：压成单行、按码点截断（不切开代理对，见 PITFALLS #R13）。 */
export function sanitizeSentText(text, max = SENT_MESSAGE_TEXT_MAX) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return Array.from(flat).slice(0, Math.max(0, max)).join('');
}

/** 归一化撤回时间窗：非法/≤0 回落默认 2 分钟，上限 24 小时（防手写一个超大值等于关窗）。 */
export function normalizeRecallWindowMs(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_RECALL_WINDOW_MS;
  return Math.min(n, 24 * 60 * 60 * 1000);
}

/**
 * 读全部登记记录（从旧到新）。文件不存在/损坏 → 返回空数组，不抛错。
 * 坏行跳过；缺 id/key 的行也跳过（写入侧保证两者都有）。
 */
export function readSentMessages(stateDir) {
  let raw;
  try { raw = fs.readFileSync(sentMessageIdsPath(stateDir), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    let rec;
    try { rec = JSON.parse(text); } catch { continue; }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
    const id = normalizeMessageId(rec.id);
    const key = String(rec.key ?? '').trim();
    if (!id || !key) continue;
    out.push({ ...rec, id, key });
  }
  return out;
}

/** 原子写：先写临时文件再 rename，避免进程被杀时留下半截 JSONL。 */
function writeRecords(stateDir, records) {
  const file = sentMessageIdsPath(stateDir);
  const tmp = `${file}.tmp-${process.pid}`;
  const body = records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    return false;
  }
}

/**
 * 登记一条「AI 刚发出去的消息」。
 * 返回 true = 已落盘；false = 参数不合法或读写失败（调用方**不得**因此报错/影响发送）。
 */
export function recordSentMessageId({ stateDir, id, key, text = '', kind = 'text', at = Date.now() } = {}) {
  try {
    const mid = normalizeMessageId(id);
    const convKey = String(key ?? '').trim();
    if (!mid || !convKey || !stateDir) return false;
    const when = Number(at);
    const record = {
      id: mid,
      key: convKey,
      at: Number.isFinite(when) && when > 0 ? Math.round(when) : Date.now(),
      text: sanitizeSentText(text),
      kind: KIND_SET.has(kind) ? kind : 'text'
    };
    // 同 id 只留一条（正常不会重复，重复时以最新一次为准）。
    const records = readSentMessages(stateDir).filter((r) => r.id !== mid);
    records.push(record);
    const capped = records.length > SENT_MESSAGE_IDS_MAX ? records.slice(-SENT_MESSAGE_IDS_MAX) : records;
    return writeRecords(stateDir, capped);
  } catch {
    return false;
  }
}

/** 按 id 反查（同 id 取最后一条）。找不到返回 null。 */
export function findSentMessage(stateDir, id) {
  const mid = normalizeMessageId(id);
  if (!mid) return null;
  const records = readSentMessages(stateDir);
  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (records[i].id === mid) return records[i];
  }
  return null;
}

/**
 * 撤回成功后标记 recalledAt（历史保留、不删行，便于审计「她撤过哪条」）。
 * 只改这一条的 recalledAt，其它行原样写回。返回 true=已标记；false=找不到/写失败。
 */
export function markSentMessageRecalled(stateDir, id, recalledAt = Date.now()) {
  try {
    const mid = normalizeMessageId(id);
    if (!mid) return false;
    const records = readSentMessages(stateDir);
    let hit = false;
    const at = Number(recalledAt);
    for (const rec of records) {
      if (rec.id !== mid) continue;
      rec.recalledAt = Number.isFinite(at) && at > 0 ? Math.round(at) : Date.now();
      hit = true;
    }
    if (!hit) return false;
    return writeRecords(stateDir, records);
  } catch {
    return false;
  }
}

/**
 * 纯判定：这条记录现在能不能撤回。
 * 返回 { ok:true, ageMs, windowMs, remainingMs } 或 { ok:false, code, ... }。
 * code：not_found / already_recalled / bad_record / window_expired
 * —— 桥接按 code 映射 HTTP 状态与中文提示，别在端点里重写一套时间窗。
 */
export function recallEligibility(record, { now = Date.now(), windowMs = DEFAULT_RECALL_WINDOW_MS } = {}) {
  if (!record || typeof record !== 'object') return { ok: false, code: 'not_found' };
  if (record.recalledAt) return { ok: false, code: 'already_recalled', recalledAt: record.recalledAt };
  const window = normalizeRecallWindowMs(windowMs);
  const at = Number(record.at);
  const age = Number(now) - at;
  if (!Number.isFinite(at) || at <= 0 || !Number.isFinite(age)) return { ok: false, code: 'bad_record' };
  if (age < 0) return { ok: false, code: 'bad_record' };
  if (age > window) return { ok: false, code: 'window_expired', ageMs: age, windowMs: window };
  return { ok: true, ageMs: age, windowMs: window, remainingMs: window - age };
}
