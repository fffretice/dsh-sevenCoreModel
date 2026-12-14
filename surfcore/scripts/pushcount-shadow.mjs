#!/usr/bin/env node
/**
 * pushCount 相对基线 shadow 采集（task-23-B，2026-11-08，bugfix 移交）
 *
 * 目标：只采不改，给「pushCount 恒 0 / p-steeper / relative-baseline」的决策提供真实数据：
 *   · 每次**真实唤醒**（不是 dry 预览、不是计划/跳过/带图重复行）追加一行到
 *     `state/behavior-baseline.jsonl`；
 *   · 每行记录当时的 patience/energy、最近 7 天 patience 中位数/标准差/z 分数，
 *     以及 current / p-steeper / shifted 三个公式在该点的**实际抽样值**；
 *   · 行为四字段（procrastinate/talky/initiate/terse）由脚本独立抽样，
 *     行里标 `source:"script"`（bridge 侧 task-23-A 修好后其 lastBehavior 才是注入那份，
 *     本脚本无法回溯历史 lastBehavior，故不与 bridge 混）。
 *
 * 零注入、零行为风险：只读 `state/bridge.log`/`bridge.log.1`/`state/mood-history.jsonl`，
 * 只写 `state/behavior-baseline.jsonl` 与 `state/pushcount-shadow-cursor.json`。
 *
 * 用法：
 *   node scripts/pushcount-shadow.mjs               # 增量：处理游标之后的新唤醒
 *   node scripts/pushcount-shadow.mjs --bootstrap   # 首次：回填两个日志文件里能看到的唤醒
 *   node scripts/pushcount-shadow.mjs --dry         # 只打印，不写
 *   node scripts/pushcount-shadow.mjs --report      # 3 天对比报告（读已采集数据）
 *   node scripts/pushcount-shadow.mjs --report --json
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = process.env.HOME || process.cwd();
const STATE_DIR = path.join(ROOT, 'state');
const LOG_FILES = [path.join(STATE_DIR, 'bridge.log'), path.join(STATE_DIR, 'bridge.log.1')];
const MOOD_HISTORY = path.join(STATE_DIR, 'mood-history.jsonl');
const OUT_FILE = path.join(STATE_DIR, 'behavior-baseline.jsonl');
const CURSOR_FILE = path.join(STATE_DIR, 'pushcount-shadow-cursor.json');
const DAY = 86400000;

// ── 纯函数（单测直接 import）──────────────────────────────────────────────

/** 解析 bridge.log 里的「真实唤醒」行：`HH:MM:SS [bridge] [reserved2] 唤醒 group:…（reason）` */
export function parseWakeLines(text, { fileMtimeMs = Date.now() } = {}) {
  const mtime = new Date(fileMtimeMs);
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    const m = line.match(/^(\d{2}):(\d{2}):(\d{2}) \[bridge\] \[reserved2\] 唤醒 ((?:group|private):\d+)（([^（）]*)）/);
    if (!m) continue;
    const [, hh, mm, ss, key, reason] = m;
    const lineMinutes = Number(hh) * 60 + Number(mm);
    const base = new Date(mtime.getFullYear(), mtime.getMonth(), mtime.getDate());
    // 日志行只有时分秒：以文件 mtime 那天为基准；行时间明显晚于 mtime（跨零点/轮转）则算前一天
    if (lineMinutes > mtime.getHours() * 60 + mtime.getMinutes() + 2) base.setDate(base.getDate() - 1);
    base.setHours(Number(hh), Number(mm), Number(ss), 0);
    out.push({ at: base.getTime(), key, reason, line: line.slice(0, 120) });
  }
  return out;
}

export function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base + 1] !== undefined ? sorted[base] + rest * (sorted[base + 1] - sorted[base]) : sorted[base];
}

/** 最近 7 天 patience 中位数/标准差（样本 <minSamples 返回 null）。 */
export function baselineStats(samples, at, { windowMs = 7 * DAY, minSamples = 30 } = {}) {
  const values = [];
  for (const row of samples) {
    const t = Number(row?.at);
    if (!Number.isFinite(t) || t > at || t < at - windowMs) continue;
    const p = Number(row?.dims?.patience);
    if (Number.isFinite(p)) values.push(p);
  }
  values.sort((a, b) => a - b);
  if (values.length < minSamples) {
    return { median: null, sd: null, n: values.length, minSamples };
  }
  const median = quantile(values, 0.5);
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
  return { median: Math.round(median * 1000) / 1000, sd: Math.round(Math.sqrt(variance) * 1000) / 1000, n: values.length, minSamples };
}

/** 固定种子 rng（mulberry32），同一 (at,key) 可复现。 */
export function seededRng(...parts) {
  let a = 0;
  for (const part of parts) {
    const s = String(part);
    for (let i = 0; i < s.length; i += 1) a = (a * 31 + s.charCodeAt(i)) >>> 0;
  }
  return () => {
    a += 0x6D2B79F5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const soft = (x, k) => 1 / (1 + Math.exp(-k * x));

/** 生成一行 baseline 数据（纯函数）。 */
export function buildBaselineRow({ at, key, reason = '', dims = {}, asleep = false, baseline, rng }) {
  const p = Number(dims.patience);
  const e = Number(dims.energy);
  const mood = Number(dims.mood);
  const social = Number(dims.social);
  if (!Number.isFinite(p) || !Number.isFinite(e)) return null;
  const draw = typeof rng === 'function' ? rng : seededRng(at, key);
  const u = draw(); // 三个 pushCount 公式共用这一次随机（同一条随机源）
  const pushCountCurrent = Math.max(0, Math.round((0.55 - p) * 6 + (0.6 - e) * 3 + u));
  const pushCountPSteeper = Math.max(0, Math.round((0.62 - p) * 10 + (0.6 - e) * 3 + u));
  const pushCountShifted = Math.max(0, Math.round((0.7 - p) * 6 + (0.7 - e) * 3 + u));
  const sd = Number(baseline?.sd);
  const median = Number(baseline?.median);
  const patienceZ = Number.isFinite(sd) && sd > 0.001 && Number.isFinite(median)
    ? Math.round(((p - median) / sd) * 100) / 100 : null;
  // 行为四字段：脚本侧独立抽样（与 mood.js 概率公式一致），标记 source=script
  const procrastinate = draw() < soft((0.45 - p) * 2.2 + (0.5 - e) * 0.9, 1.8);
  const talky = draw() < soft((mood - 0.5) * 1.8 + (social - 0.45) * 1.6 + (p - 0.4) * 1.4, 1.6);
  const initiate = draw() < soft((social - 0.4) * 1.8 + (e - 0.4) * 1.0, 1.6);
  const terse = draw() < soft((0.45 - e) * 2.0 + (0.4 - p) * 1.4, 1.6);
  return {
    at,
    key,
    reason: String(reason || ''),
    patience: Math.round(p * 1000) / 1000,
    energy: Math.round(e * 1000) / 1000,
    patienceMedian7d: Number.isFinite(median) ? median : null,
    patienceSd7d: Number.isFinite(sd) ? sd : null,
    patienceZ,
    baselineSamples: Number(baseline?.n) || 0,
    pushCountCurrent,
    pushCountPSteeper,
    pushCountShifted,
    procrastinate,
    terse,
    initiate,
    talky,
    asleep: asleep === true,
    source: 'script',
    behaviorSource: 'script',
    note: '行为四字段为脚本侧独立抽样，不是 bridge 注入的那份（task-23-A 生效后 bridge lastBehavior 才是真值）',
  };
}

/**
 * 合并两个唤醒事件源：
 *   · social-v2 各会话的 wakeTimes（持久、跨日志轮转，但只有时间没有 reason）；
 *   · bridge.log 的真实唤醒行（带 reason，但日志 2000 行就轮转，小时级采集会漏）。
 * 用「同 key ±10 秒」把两者的 reason 对上；日志里没有的保持 reason=''。
 */
export function mergeWakeEvents({ wakeTimesByKey = {}, logEvents = [] } = {}) {
  const merged = new Map(); // `${key}|${第二}`
  for (const [key, times] of Object.entries(wakeTimesByKey || {})) {
    for (const t of Array.isArray(times) ? times : []) {
      const at = Number(t);
      if (!Number.isFinite(at)) continue;
      merged.set(`${key}|${Math.round(at / 1000)}`, { at, key, reason: '' });
    }
  }
  for (const e of Array.isArray(logEvents) ? logEvents : []) {
    if (!e || !Number.isFinite(Number(e.at)) || !e.key) continue;
    const at = Number(e.at);
    const slot = Math.round(at / 1000);
    let matched = false;
    // 同 key 前后 10 秒内匹配（同一秒优先）
    for (let d = 0; d <= 10 && !matched; d += 1) {
      for (const s of (d === 0 ? [slot] : [slot - d, slot + d])) {
        const hit = merged.get(`${e.key}|${s}`);
        if (hit) { hit.reason = e.reason || hit.reason; matched = true; break; }
      }
    }
    if (!matched) merged.set(`${e.key}|${slot}`, { at, key: e.key, reason: e.reason || '' });
  }
  return [...merged.values()].sort((a, b) => a.at - b.at);
}

/** 读 mood-history 为数组（导出便于测试/report）。 */
export function parseMoodHistory(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (Number.isFinite(Number(row?.at))) out.push(row);
    } catch {}
  }
  return out.sort((a, b) => Number(a.at) - Number(b.at));
}

/** 找 <= at 且最近的 mood 采样（最多回看 15 分钟）。 */
export function nearestMood(samples, at, { maxLookbackMs = 15 * 60000 } = {}) {
  let lo = 0;
  let hi = samples.length - 1;
  let best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (Number(samples[mid].at) <= at) { best = samples[mid]; lo = mid + 1; } else hi = mid - 1;
  }
  if (!best || at - Number(best.at) > maxLookbackMs) return null;
  return best;
}

// ── 主流程 ────────────────────────────────────────────────────────────────
function readFileSafe(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } }
function readJson(file, fallback = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
function rotateIfBig(file, maxBytes = 5 * 1024 * 1024) {
  try {
    if (fs.statSync(file).size <= maxBytes) return;
    try { fs.rmSync(`${file}.1`, { force: true }); } catch {}
    fs.renameSync(file, `${file}.1`);
  } catch {}
}

export function report(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const n = list.length;
  const withZ = list.filter((r) => Number.isFinite(Number(r.patienceZ)));
  const lowZ = withZ.filter((r) => Number(r.patienceZ) < -1);
  const dayKey = (at) => new Date(Number(at)).toLocaleDateString('sv-SE');
  const days = new Map();
  for (const r of list) {
    const d = dayKey(r.at);
    const cur = days.get(d) || { n: 0, current: 0, pSteeper: 0, shifted: 0, zLow: 0 };
    cur.n += 1;
    cur.current += Number(r.pushCountCurrent) > 0 ? 1 : 0;
    cur.pSteeper += Number(r.pushCountPSteeper) > 0 ? 1 : 0;
    cur.shifted += Number(r.pushCountShifted) > 0 ? 1 : 0;
    if (Number.isFinite(Number(r.patienceZ)) && Number(r.patienceZ) < -1) cur.zLow += 1;
    days.set(d, cur);
  }
  const perDay = [...days.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, v]) => ({ day, ...v, diffPSteeperVsCurrent: v.pSteeper - v.current }));
  const avg = (key) => (n ? Math.round((list.reduce((a, r) => a + Number(r[key] || 0), 0) / n) * 100) / 100 : 0);
  return {
    n,
    firstAt: n ? Math.min(...list.map((r) => Number(r.at))) : null,
    lastAt: n ? Math.max(...list.map((r) => Number(r.at))) : null,
    days: perDay.length,
    patienceZ: {
      samples: withZ.length,
      lowMinus1Pct: withZ.length ? Math.round((lowZ.length / withZ.length) * 1000) / 10 : 0,
      lowMinus1Count: lowZ.length,
    },
    pushCount: {
      currentAvg: avg('pushCountCurrent'),
      pSteeperAvg: avg('pushCountPSteeper'),
      shiftedAvg: avg('pushCountShifted'),
      currentTriggerRatePct: n ? Math.round((list.filter((r) => Number(r.pushCountCurrent) > 0).length / n) * 1000) / 10 : 0,
      pSteeperTriggerRatePct: n ? Math.round((list.filter((r) => Number(r.pushCountPSteeper) > 0).length / n) * 1000) / 10 : 0,
      shiftedTriggerRatePct: n ? Math.round((list.filter((r) => Number(r.pushCountShifted) > 0).length / n) * 1000) / 10 : 0,
    },
    perDay,
    wakeReasons: list.reduce((a, r) => { const k = r.reason || '?'; a[k] = (a[k] || 0) + 1; return a; }, {}),
    lowZReasons: lowZ.reduce((a, r) => { const k = r.reason || '?'; a[k] = (a[k] || 0) + 1; return a; }, {}),
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dry = args.has('--dry');
  const bootstrap = args.has('--bootstrap');
  const wantReport = args.has('--report');
  const wantJson = args.has('--json');

  const moodSamples = parseMoodHistory(readFileSafe(MOOD_HISTORY));

  if (wantReport) {
    const rows = readFileSafe(OUT_FILE).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    if (!rows.length) { console.log('还没有 baseline 数据（先跑 node scripts/pushcount-shadow.mjs --bootstrap）'); process.exit(2); }
    const rep = report(rows);
    if (wantJson) console.log(JSON.stringify(rep, null, 2));
    else {
      const L = [];
      L.push(`# pushCount 相对基线 shadow 报告（${new Date().toLocaleString('zh-CN', { hour12: false })}）`);
      L.push(`样本：${rep.n} 次真实唤醒 / ${rep.days} 天（${new Date(rep.firstAt).toLocaleString('zh-CN', { hour12: false })} → ${new Date(rep.lastAt).toLocaleString('zh-CN', { hour12: false })}）`);
      L.push(`patienceZ：可算 ${rep.patienceZ.samples} 条中 z<-1 占 ${rep.patienceZ.lowMinus1Pct}%（${rep.patienceZ.lowMinus1Count} 条）`);
      L.push(`pushCount 触发率：current ${rep.pushCount.currentTriggerRatePct}% / p-steeper ${rep.pushCount.pSteeperTriggerRatePct}% / shifted ${rep.pushCount.shiftedTriggerRatePct}%`);
      L.push(`期望值：current ${rep.pushCount.currentAvg} / p-steeper ${rep.pushCount.pSteeperAvg} / shifted ${rep.pushCount.shiftedAvg}`);
      L.push(`唤醒原因：${JSON.stringify(rep.wakeReasons)}`);
      L.push(`z<-1 时的唤醒原因：${JSON.stringify(rep.lowZReasons)}`);
      L.push('按天：');
      for (const d of rep.perDay) L.push(`- ${d.day}: ${d.n} 次；current 触发 ${d.current} / p-steeper ${d.pSteeper} / shifted ${d.shifted}；z<-1 ${d.zLow}`);
      console.log(L.join('\n'));
    }
    process.exit(0);
  }

  // 事件源 1：social-v2 的 wakeTimes（持久，跨日志轮转）
  const socialState = readJson(path.join(STATE_DIR, 'social-v2.json'), { conversations: {} });
  const wakeTimesByKey = {};
  for (const [key, c] of Object.entries(socialState?.conversations && typeof socialState.conversations === 'object' ? socialState.conversations : {})) {
    if (Array.isArray(c?.wakeTimes) && c.wakeTimes.length) wakeTimesByKey[key] = c.wakeTimes;
  }
  // 事件源 2：bridge.log 的真实唤醒行（带 reason）
  const logEvents = [];
  for (const file of LOG_FILES) {
    const text = readFileSafe(file);
    if (!text) continue;
    const mtimeMs = (() => { try { return fs.statSync(file).mtimeMs; } catch { return Date.now(); } })();
    logEvents.push(...parseWakeLines(text, { fileMtimeMs: mtimeMs }));
  }
  const uniq = mergeWakeEvents({ wakeTimesByKey, logEvents });

  const cursor = readJson(CURSOR_FILE, null);
  const lastAt = Number(cursor?.lastAt) || 0;
  const now = Date.now();
  const candidates = uniq.filter((e) => e.at <= now + 60_000 && (bootstrap || e.at > lastAt));
  const rows = [];
  let skippedNoMood = 0;
  for (const e of candidates) {
    const mood = nearestMood(moodSamples, e.at);
    if (!mood) { skippedNoMood += 1; continue; }
    const baseline = baselineStats(moodSamples, e.at);
    const row = buildBaselineRow({
      at: e.at, key: e.key, reason: e.reason, dims: mood.dims || {}, asleep: mood.asleep === true,
      baseline, rng: seededRng(e.at, e.key),
    });
    if (row) rows.push(row);
  }
  rows.sort((a, b) => a.at - b.at);

  if (wantJson) console.log(JSON.stringify(rows, null, 2));
  else {
    const withReason = uniq.filter((e) => e.reason).length;
    console.log(`唤醒事件 ${uniq.length} 条（带 reason ${withReason} / 无 reason ${uniq.length - withReason}，无 reason 的多是日志轮转前的旧唤醒）；本次处理 ${candidates.length} 条；写入 ${rows.length} 条（跳过无 mood 采样 ${skippedNoMood} 条）`);
    for (const r of rows.slice(-5)) {
      console.log(`- ${new Date(r.at).toLocaleString('zh-CN', { hour12: false })} ${r.key}（${r.reason}）p=${r.patience} z=${r.patienceZ} cur=${r.pushCountCurrent} pSteep=${r.pushCountPSteeper} shifted=${r.pushCountShifted}`);
    }
  }

  if (!dry) {
    if (rows.length) {
      rotateIfBig(OUT_FILE);
      let prev = '';
      try { prev = fs.readFileSync(OUT_FILE, 'utf8'); } catch {}
      const add = rows.map((r) => `${JSON.stringify(r)}\n`).join('');
      writeAtomic(OUT_FILE, `${prev && !prev.endsWith('\n') ? `${prev}\n` : prev}${add}`);
    }
    if (candidates.length) {
      const maxAt = Math.max(...candidates.map((e) => e.at));
      writeAtomic(CURSOR_FILE, `${JSON.stringify({ version: 1, lastAt: Math.max(lastAt, maxAt), updatedAt: new Date().toISOString() }, null, 2)}\n`);
    }
    console.log(`写入 ${OUT_FILE}（source=script，零注入）`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error('[pushcount-shadow] 失败：', error?.stack || error); process.exit(1); });
}
