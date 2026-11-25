/**
 * 时间流逝感（底层感知 B，2026-11-24，PM3-fix7 交付）
 *
 * 她原来没有「过了多久」这个知觉：醒来只看到「有新消息」，不知道上一句是十分钟前
 * 还是三小时前；人不用看表也知道这个差。这个模块只做一件事——算出此刻最值得知道的
 * 那一条时间差，给成一行中文，由桥接在唤醒 prompt 里注入。
 *
 * 为什么只给一行：时间差是背景信息，给多了就变成一张「距 X 多少」的表，反而要她挑。
 * 为什么 <2 分钟不写：刚说过话/刚醒来时这个数字没有信息量，写了只是噪音。
 * 为什么不解释机制、不加指令：她该看到的是「过了多久」这个事实，不是一段功能说明。
 *
 * 数据来源（本模块**只读**，不写任何文件、不碰网络）：
 *   · recentMessages：state/social-v2.json → conversations[key].recentMessages[]，
 *     每条带 time（毫秒）和 isSelf（是不是她自己发的）；取最后一条 isSelf 的时间 =「上次说话」
 *   · mood：state/mood.json（桥接 loadMood()）；lastWakeUpAt =「上次从睡着里醒来」的时刻。
 *     只有 asleep !== true 时才算（人还睡着，不能说「刚睡醒」）
 *   · lastWakeAt：桥接内存里的唤醒时间，要传**上一次**醒来的时间（本次唤醒之前的值）。
 *     桥接侧现成来源：st.wakeTimes[st.wakeTimes.length - 2]（本次唤醒时间刚被 push 到末位，
 *     buildWakePromptV2 跑的时候它一定在）。没传时回退读 state/last-wake.json —— 这个文件
 *     桥接现在不写，读不到就静默跳过，不影响其他两条。
 *
 * 不做：不读表、不打日志、不改状态。dry 只是接口对齐（本模块天然无副作用）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_STATE_DIR = path.resolve(MODULE_DIR, '..', 'state');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const TIME_GAP_DEFAULTS = Object.freeze({
  minGapMs: 2 * MINUTE,      // <2 分钟不写：刚说过话不用报
  sleepFreshMs: 2 * HOUR,    // 「刚睡醒」只在 2 小时内算刚；再久这么说不像人话
  dayMs: DAY,                // >24h 一律写「一天多」
  lastWakeFile: 'last-wake.json',
  moodFile: 'mood.json',
});

function readJson(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);   // 兼容 Windows 记事本 BOM
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 时间戳归一化。
 * 秒级时间戳（10 位）如果当毫秒用，会算出「一天多」这个错答案，所以按量级补到毫秒。
 * 非数字/0/负数 → 0（当成「没有这个数据」）。
 */
function toMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e11 ? n * 1000 : n;
}

function resolveStateDir(opts = {}) {
  const dir = opts?.stateDir ? String(opts.stateDir) : '';
  return dir ? path.resolve(dir) : DEFAULT_STATE_DIR;
}

/** state/last-wake.json 里的「上次醒来」：兼容 扁平 map / keys 子表 / 单记录 三种写法。 */
function lookupLastWake(data, key) {
  if (!data || typeof data !== 'object') return 0;
  const pick = (v) => {
    if (typeof v === 'number') return toMs(v);
    if (v && typeof v === 'object') return toMs(v.at ?? v.lastWakeAt ?? v.time);
    return 0;
  };
  const direct = key ? pick(data[key]) : 0;
  if (direct) return direct;
  if (data.keys && typeof data.keys === 'object' && key) {
    const byKey = pick(data.keys[key]);
    if (byKey) return byKey;
  }
  if (!data.key || String(data.key) === String(key)) {
    return pick(data.at ?? data.lastWakeAt);
  }
  return 0;
}

/** 她在这个会话里最后一条自己说的话（recentMessages 里 isSelf 的最大 time）。 */
function lastSelfTime(recentMessages) {
  if (!Array.isArray(recentMessages)) return 0;
  let max = 0;
  for (const m of recentMessages) {
    if (!m || typeof m !== 'object' || m.isSelf !== true) continue;
    const t = toMs(m.time ?? m.at);
    if (t > max) max = t;
  }
  return max;
}

/** 毫秒差 → 中文短语：5 分钟 / 3 小时 20 分钟 / 一天多。 */
export function formatTimeSpan(gapMs, dayMs = DAY) {
  const gap = Math.max(0, Number(gapMs) || 0);
  const d = Math.max(1, Number(dayMs) || DAY);
  if (gap >= d) return '一天多';
  const totalMinutes = Math.floor(gap / MINUTE);
  if (totalMinutes < 60) return `${Math.max(1, totalMinutes)} 分钟`;
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
}

/**
 * 唤醒时被动注入的一行时间差。
 *
 * @param {object} opts
 * @param {number} [opts.now]            当前时间（ms），缺省 Date.now()
 * @param {string} [opts.key]            会话 key（group:xxx / private:xxx），用于回退读 last-wake.json
 * @param {Array}  [opts.recentMessages] 该会话 recentMessages[]（含 isSelf/time）
 * @param {object} [opts.mood]           state/mood.json 的内容（asleep/lastWakeUpAt/...）
 * @param {number} [opts.lastWakeAt]     **上一次**醒来的时间（不是本次）
 * @param {number} [opts.lastSpokeAt]    她上次说话的时间；不传则从 recentMessages 推
 * @param {string} [opts.stateDir]       覆盖 state 目录（单测用；默认仓库内 state/）
 * @param {boolean}[opts.dry]            接口对齐用；本函数只读，天然无副作用
 * @returns {string} 最多一行；没有值得说的（<2 分钟 / 缺数据 / 时间在未来）返回 ''
 */
export function buildTimeGapLine({
  now,
  key,
  recentMessages,
  mood,
  lastWakeAt,
  lastSpokeAt,
  stateDir,
  dry = false,   // 接口对齐用；本函数只读，dry 不影响输出
  minGapMs = TIME_GAP_DEFAULTS.minGapMs,
  sleepFreshMs = TIME_GAP_DEFAULTS.sleepFreshMs,
  dayMs = TIME_GAP_DEFAULTS.dayMs,
} = {}) {
  try {
    const at = toMs(now) || Date.now();
    const floorMs = Number.isFinite(Number(minGapMs)) && Number(minGapMs) >= 0
      ? Number(minGapMs)
      : TIME_GAP_DEFAULTS.minGapMs;
    const freshMs = Number.isFinite(Number(sleepFreshMs)) && Number(sleepFreshMs) >= 0
      ? Number(sleepFreshMs)
      : TIME_GAP_DEFAULTS.sleepFreshMs;
    const dir = resolveStateDir({ stateDir });

    const candidates = [];
    /** 同一个来源只判断一次；未来时间（时钟漂移）算出来是负数 → 直接不写，不崩。 */
    const consider = (refAt, makeText, maxGapMs = Infinity) => {
      const ref = toMs(refAt);
      if (!ref) return;
      const gap = at - ref;
      if (!(gap >= floorMs)) return;
      if (gap > maxGapMs) return;
      candidates.push({ gap, text: makeText(gap) });
    };

    // ①「你刚睡醒 5 分钟」：mood.lastWakeUpAt 是 moodWakeUp() 写下的醒来时刻。
    const moodObj = (mood && typeof mood === 'object')
      ? mood
      : readJson(path.join(dir, TIME_GAP_DEFAULTS.moodFile));
    if (moodObj && moodObj.asleep !== true) {
      consider(
        moodObj.lastWakeUpAt ?? moodObj.lastWakeUp,
        (gap) => `你刚睡醒 ${formatTimeSpan(gap, dayMs)}`,
        freshMs,
      );
    }

    // ②「距你上次说话 3 小时 20 分钟」
    const spokeRef = toMs(lastSpokeAt) || lastSelfTime(recentMessages);
    consider(spokeRef, (gap) => `距你上次说话 ${formatTimeSpan(gap, dayMs)}`);

    // ③「距你上次醒来 45 分钟」：桥接传的是本次唤醒之前的那次醒来。
    const wakeRef = toMs(lastWakeAt)
      || lookupLastWake(readJson(path.join(dir, TIME_GAP_DEFAULTS.lastWakeFile)), key);
    consider(wakeRef, (gap) => `距你上次醒来 ${formatTimeSpan(gap, dayMs)}`);

    if (!candidates.length) return '';
    // 只留最有信息量的一条：取「离现在最近」的那个时间点——最近发生的变化，最能解释
    // 她此刻的处境（离得越近，越能改变她对眼前这句话的理解）。
    candidates.sort((a, b) => a.gap - b.gap);
    return String(candidates[0].text).replace(/\s*\n\s*/g, ' ').trim();
  } catch {
    // 唤醒路径上的感知块，宁可不写也不能让 prompt 构建崩掉。
    return '';
  }
}
