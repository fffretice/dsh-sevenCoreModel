/**
 * 痛觉（发送失败感知 C，2026-11-24，PM3-fix7 交付）
 *
 * 她不知道「刚才那句没发出去」：发送失败大多只落进桥接日志，或者工具回执一闪而过；
 * 下一次醒来时，她已经忘了自己想说那句话，也不知道群里其实没收到——于是要么重复说，
 * 要么永远不说了。这个模块把「一次发送失败」记成一个小伤口，下次醒来给她一行事实 +
 * 一个自然出口（「想再说一遍就再说」），然后由投递侧在 prompt 真正送进模型后清掉。
 *
 * 存储：state/body-ailments.json（原子写、最多 5 条、24h 过期、同 key+kind 5 分钟去重）。
 * 只记事实，不加指令：她看到的是「你上一句没送到」，不是「请重发」。
 *
 * 设计取舍：
 *   · 为什么只留 5 条：痛觉是「最近一次」的提醒，不是失败台账；攒多了会变成待办清单。
 *   · 为什么 24h 过期：昨天的发送失败今天已经没有补救意义，说了只会让她困惑。
 *   · 为什么去重：一次 burst 分 3 条发，全失败会连写 3 条——她只需要知道「刚才那段没送到」。
 *   · 为什么 build 不写非 dry 清理：过期条目要顺手收掉，否则文件只增不减；dry 预览必须零副作用。
 *   · 永不抛错：调用方是发送链的 catch，感知写盘失败绝不能反过来弄断发送/日志。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_STATE_DIR = path.resolve(MODULE_DIR, '..', 'state');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const STATE_VERSION = 1;

export const AILMENT_DEFAULTS = Object.freeze({
  enabled: true,
  maxItems: 5,                 // 最多 5 条，超出丢最旧
  ttlMs: DAY,                  // 24h 过期
  dedupeMs: 5 * MINUTE,        // 同 key+kind 5 分钟内合并
  file: 'body-ailments.json',
  textMaxChars: 200,           // 存原文片段的上限（只供未来扩展，行里不带原文）
  futureToleranceMs: 5 * MINUTE, // 时间戳比 now 还晚：小漂移当「刚刚」，超了就不渲染
});

/** 能渲染成行的 kind（以后加新痛觉就加 label；未知 kind 只存不显示，不崩）。 */
const KIND_LABEL = Object.freeze({
  send_failed: '你上一句想说的话没送到',
});

function resolveFile(opts = {}) {
  if (opts?.file) return path.resolve(String(opts.file));
  const dir = opts?.stateDir ? path.resolve(String(opts.stateDir)) : DEFAULT_STATE_DIR;
  return path.join(dir, AILMENT_DEFAULTS.file);
}

function readState(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object') return { version: STATE_VERSION, items: [] };
    const items = Array.isArray(data.items) ? data.items : [];
    return { version: Number(data.version) || STATE_VERSION, items };
  } catch {
    // 文件不存在 / 空文件 / 坏 JSON 一律当空——不能因为一个坏文件让她失去感知。
    return { version: STATE_VERSION, items: [] };
  }
}

/** 原子写：同目录临时文件 + rename，避免进程中途退出留下半个 JSON。 */
function writeState(file, items) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  try {
    fs.writeFileSync(
      tmp,
      JSON.stringify({ version: STATE_VERSION, items }, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o600 },
    );
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function toMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e11 ? n * 1000 : n;   // 秒级时间戳按毫秒纠正
}

function clip(value, max) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function newId(at) {
  return `ail-${at.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 过滤出结构正常的条目（坏条目留在文件里也不影响其他条目）。 */
function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const at = toMs(raw.at);
  if (!at) return null;
  const kind = String(raw.kind ?? '').trim();
  if (!kind) return null;
  const id = String(raw.id ?? '').trim() || newId(at);
  return {
    id,
    kind,
    key: String(raw.key ?? '').trim(),
    at,
    text: String(raw.text ?? ''),
    error: String(raw.error ?? ''),
    count: Math.max(1, Math.round(Number(raw.count) || 1)),
  };
}

function expireItems(items, now, ttlMs) {
  const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : AILMENT_DEFAULTS.ttlMs;
  return items.filter((x) => {
    const gap = now - x.at;
    return gap <= ttl;   // 未来时间（gap<0）保留，交给渲染侧跳过；不在这里因漂移删数据
  });
}

/** 她「上次说话」这类长期感知的入口：发送失败记一笔。永不抛错。 */
export function noteAilment({
  kind = 'send_failed',
  key = '',
  text = '',
  at,
  error = '',
  stateDir,
  file,
  now,
  maxItems = AILMENT_DEFAULTS.maxItems,
  ttlMs = AILMENT_DEFAULTS.ttlMs,
  dedupeMs = AILMENT_DEFAULTS.dedupeMs,
} = {}) {
  try {
    const target = resolveFile({ stateDir, file });
    const t = toMs(at ?? now) || Date.now();
    const cap = Math.max(1, Math.round(Number(maxItems) || AILMENT_DEFAULTS.maxItems));
    const dedupe = Number.isFinite(Number(dedupeMs)) && Number(dedupeMs) >= 0
      ? Number(dedupeMs)
      : AILMENT_DEFAULTS.dedupeMs;
    const kd = String(kind ?? '').trim() || 'send_failed';
    const k = clip(key, 64);

    const state = readState(target);
    const items = (state.items || []).map(normalizeItem).filter(Boolean);
    const alive = expireItems(items, t, ttlMs);

    // 同 key+kind 5 分钟内去重：合并成一条，刷新时间/错误，count+1。
    const dup = alive.find((x) => x.kind === kd && x.key === k && t - x.at < dedupe);
    if (dup) {
      dup.at = t;
      dup.text = clip(text, AILMENT_DEFAULTS.textMaxChars);
      dup.error = clip(error, AILMENT_DEFAULTS.textMaxChars);
      dup.count = Math.max(1, Number(dup.count) || 1) + 1;
      writeState(target, alive.slice(-cap));
      return { ok: true, id: dup.id, deduped: true, count: dup.count };
    }

    const item = {
      id: newId(t),
      kind: kd,
      key: k,
      at: t,
      text: clip(text, AILMENT_DEFAULTS.textMaxChars),
      error: clip(error, AILMENT_DEFAULTS.textMaxChars),
      count: 1,
    };
    alive.push(item);
    writeState(target, alive.slice(-cap));
    return { ok: true, id: item.id, deduped: false, count: 1 };
  } catch (err) {
    // 发送链的 catch 里调用：这里绝不能把异常抛回去。
    return { ok: false, error: String(err?.message ?? err) };
  }
}

function agoText(gapMs) {
  const gap = Math.max(0, Number(gapMs) || 0);
  if (gap < MINUTE) return '刚刚';
  if (gap < HOUR) return `${Math.floor(gap / MINUTE)} 分钟前`;
  if (gap < DAY) return `${Math.floor(gap / HOUR)} 小时前`;
  return '一天多前';
}

function shortKey(key) {
  const k = String(key ?? '').replace(/\s+/g, ' ').trim();
  return k.length > 28 ? `${k.slice(0, 28)}…` : k;
}

function renderLine(item, now) {
  const label = KIND_LABEL[item.kind];
  if (!label) return '';
  const ago = agoText(now - item.at);
  const key = shortKey(item.key);
  const where = key ? `（${key}，${ago}）` : `（${ago}）`;
  return `【刚才没发出去】${label}${where}——想再说一遍就再说。`;
}

/**
 * 取出要注入的那一条（最多 1 条，取最近；未知 kind 跳过）。
 *
 * 注入方需要 id 才能在投递成功后调 clearAilment(id)；只要行不需要 id 就用 buildAilmentLine。
 * dry=true 时绝对不写（过期条目不清理）。
 *
 * @returns {{id:string,line:string,item:object}|null}
 */
export function pickAilment({
  key,
  now,
  stateDir,
  file,
  dry = false,
  ttlMs = AILMENT_DEFAULTS.ttlMs,
  maxItems = AILMENT_DEFAULTS.maxItems,
  futureToleranceMs = AILMENT_DEFAULTS.futureToleranceMs,
} = {}) {
  try {
    const target = resolveFile({ stateDir, file });
    const t = toMs(now) || Date.now();
    const cap = Math.max(1, Math.round(Number(maxItems) || AILMENT_DEFAULTS.maxItems));
    const tolerance = Number.isFinite(Number(futureToleranceMs)) && Number(futureToleranceMs) >= 0
      ? Number(futureToleranceMs)
      : AILMENT_DEFAULTS.futureToleranceMs;

    const state = readState(target);
    const all = (state.items || []).map(normalizeItem).filter(Boolean);
    const alive = expireItems(all, t, ttlMs);

    // 非 dry：顺手收掉过期条目（文件只增不减会越来越脏）；dry 预览一个字节都不写。
    if (!dry && alive.length !== all.length) {
      try { writeState(target, alive.slice(-cap)); } catch {}
    }

    const candidates = alive.filter((x) => {
      if (key && x.key && x.key !== key) return false;
      if (!KIND_LABEL[x.kind]) return false;        // 未来加的 kind：只存不显示
      if (x.at - t > tolerance) return false;       // 时间戳明显在未来（时钟漂移）→ 跳过，不崩
      return true;
    });
    if (!candidates.length) return null;
    candidates.sort((a, b) => b.at - a.at);
    const item = candidates[0];
    return { id: item.id, line: renderLine(item, t), item };
  } catch {
    return null;
  }
}

/** 只要一行用于注入（不需要 clear 时用这个）。 */
export function buildAilmentLine(opts = {}) {
  const picked = pickAilment(opts);
  return picked ? picked.line : '';
}

/** 注入成功（prompt 真的被 DSH 接受）后调用，把这一条清掉 = 她已经知道了。 */
export function clearAilment(id, { stateDir, file, expected } = {}) {
  try {
    const target = String(id ?? '').trim();
    if (!target) return false;
    const resolved = resolveFile({ stateDir, file });
    const state = readState(resolved);
    const items = (state.items || []).map(normalizeItem).filter(Boolean);
    const next = items.filter(x => x.id !== target ||
      (expected && JSON.stringify(x) !== JSON.stringify(expected)));
    if (next.length === items.length) return false;
    writeState(resolved, next);
    return true;
  } catch {
    return false;
  }
}

/** 只读查看（排查/单测用）。 */
export function loadAilments({ stateDir, file } = {}) {
  try {
    const state = readState(resolveFile({ stateDir, file }));
    return (state.items || []).map(normalizeItem).filter(Boolean);
  } catch {
    return [];
  }
}
