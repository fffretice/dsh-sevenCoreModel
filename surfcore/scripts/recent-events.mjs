#!/usr/bin/env node
/**
 * recent-events 提取器（task-26，2026-11-09，只写 state/recent-events.json，不注入）
 *
 * 数据源：memory-inbox.jsonl(.1)（11-03 起全量入站/出站）+ social-v2 recentMessages（最近窗口），
 * 合并去重后按「专名 + 重复提及 + 多人参与 + 事件关键词」提取最近 48h 事件。
 *
 * 用法：
 *   node scripts/recent-events.mjs                 # 提取并写 state/recent-events.json
 *   node scripts/recent-events.mjs --dry/--json    # 只打印
 *   node scripts/recent-events.mjs --hours 72
 *   node scripts/recent-events.mjs --check 香名江  # 验证事件是否存在 + 打印各会话渲染行
 *   node scripts/recent-events.mjs --sample 20     # 抽 20 个真实唤醒轮，生成人工噪音评分表
 *   node scripts/recent-events.mjs --stats         # 数据概况
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  extractRecentEvents, renderRecentEventsLine, renderRecentEventsLineFor, recentEventsLineFor,
  EVENT_ALIASES, aliasesFor, eventMatchesText, imageFallbackDecision, firstTurnFallbackDecision, FIRSTTURN_TYPE_WEIGHT, FIRSTTURN_RULES, IMAGE_FALLBACK, FRESH_EVENT_HOURS,
  RECENT_EVENTS_VERSION, DEFAULT_HOURS, DEFAULT_FILE,
} from '../src/recent-events.js';
import { parseWakeLines } from './pushcount-shadow.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = process.env.HOME || process.cwd();
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh');
const STATE_DIR = path.join(ROOT, 'state');
const IMAGE_SHADOW_FILE = path.join(STATE_DIR, 'recent-events-image-shadow.jsonl');
const IMAGE_CURSOR_FILE = path.join(STATE_DIR, 'recent-events-image-cursor.json');
const IMAGE_STATE_FILE = path.join(STATE_DIR, 'recent-events-image-state.json');
const FIRSTTURN_SHADOW_FILE = path.join(STATE_DIR, 'recent-events-firstturn-shadow.jsonl');
const FIRSTTURN_STATE_FILE = path.join(STATE_DIR, 'recent-events-firstturn-state.json');
const LOCK_FILE = path.join(STATE_DIR, 'recent-events.lock');
const args = new Set(process.argv.slice(2));
const argValue = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : ''; };
const hours = Number(argValue('--hours')) || DEFAULT_HOURS;

function readJson(file, fallback = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function readLines(file) { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return []; } }
function defaultMemoryDir() {
  try {
    const list = fs.readdirSync(path.join(DSH_HOME, 'surfcore', 'characters'));
    const char = process.env.SURFCORE_CHARACTER || list[0];
    return path.join(DSH_HOME, 'surfcore', 'characters', char, 'memory');
  } catch { return ''; }
}
const MEM_DIR = defaultMemoryDir();

/**
 * 轻量日志自轮转（2026-12-15，task-25）：
 * recent-events 的 stdout 由 launchd `StandardOutPath` 重定向到 state/recent-events-cron.log（追加模式）。
 * 这里**只在 stdout 确实指向该日志文件时**（fstat(1) 与 stat(log) 同 dev/ino）才轮转：
 *   - 旧的 .1 → .2，当前内容复制到 .1，然后 truncate 原文件；保留 .1/.2 两份（默认 5MB 阈值）；
 *   - 为什么不能 rename：launchd 的 stdout fd 还指着旧 inode，rename 后本次输出会继续写进 .1，
 *     新路径反而没有内容；copy+truncate 后 fd 仍是同一个 inode，后续写入从文件头开始（O_APPEND）。
 *   - 手动跑（stdout 是终端/管道/测试）自动 no-op；不删/不换正在写的 fd，不依赖外部工具。
 * 阈值可用 RECENT_EVENTS_LOG_MAX_BYTES 覆盖（测试/排查用）。
 * @returns {{rotated:boolean, reason:string}}
 */
export function maybeRotateOwnStdoutLog(logFile, { maxBytes = 5 * 1024 * 1024, keep = 2 } = {}) {
  try {
    if (!logFile) return { rotated: false, reason: 'no-log-file' };
    const st = fs.statSync(logFile);
    if (!st.isFile() || st.size <= maxBytes) return { rotated: false, reason: 'below-threshold' };
    const out = fs.fstatSync(1);
    if (out.dev !== st.dev || out.ino !== st.ino) return { rotated: false, reason: 'stdout-not-log' };
    const n = Math.max(1, Math.min(2, Math.floor(Number(keep) || 2)));
    for (let i = n; i >= 2; i -= 1) {
      const src = `${logFile}.${i - 1}`;
      if (fs.existsSync(src)) {
        try { fs.rmSync(`${logFile}.${i}`, { force: true }); } catch {}
        try { fs.renameSync(src, `${logFile}.${i}`); } catch {}
      }
    }
    fs.copyFileSync(logFile, `${logFile}.1`);
    fs.truncateSync(logFile, 0);
    return { rotated: true, reason: 'rotated' };
  } catch {
    return { rotated: false, reason: 'error' };
  }
}

/** 合并 inbox + social-v2 的消息（按 会话+时间(秒)+文本 去重）。 */
export function loadMessages({ hoursWindow = hours, now = Date.now() } = {}) {
  const out = [];
  const seen = new Set();
  const add = (m) => {
    const at = typeof m.at === 'number' ? m.at : Date.parse(String(m.at));
    const key = String(m.conversationKey || '');
    const text = String(m.text || '').trim();
    if (!Number.isFinite(at) || !key || !text) return;
    const dedupe = `${key}|${Math.round(at / 1000)}|${text.slice(0, 32)}`;
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    out.push({ at, conversationKey: key, sender: String(m.sender || ''), isSelf: m.isSelf === true, isOwner: m.isOwner === true, text });
  };
  for (const file of [path.join(MEM_DIR, 'memory-inbox.jsonl.1'), path.join(MEM_DIR, 'memory-inbox.jsonl')]) {
    for (const line of readLines(file)) { try { add(JSON.parse(line)); } catch {} }
  }
  const social = readJson(path.join(STATE_DIR, 'social-v2.json'), { conversations: {} });
  for (const [key, c] of Object.entries(social?.conversations || {})) {
    for (const m of Array.isArray(c?.recentMessages) ? c.recentMessages : []) {
      add({ at: Number(m.time), conversationKey: key, sender: m.sender, isSelf: m.isSelf === true, isOwner: m.isOwner === true, text: m.text || m.plain || '' });
    }
  }
  return out.filter((m) => m.at >= now - hoursWindow * 3600_000 && m.at <= now + 60_000).sort((a, b) => a.at - b.at);
}

function knownNames() {
  const names = new Set();
  const slang = readJson(path.join(STATE_DIR, 'slang.json'), {});
  for (const v of Object.values(slang || {})) {
    const c = String(v?.content || '').trim();
    if (c.length >= 2 && c.length <= 10 && /^[\u4e00-\u9fa5\u30a0-\u30ffーA-Za-z0-9]{2,10}$/.test(c)) names.add(c);
  }
  try {
    const topics = fs.readdirSync(path.join(MEM_DIR, 'topics')).filter((f) => f.endsWith('.md') && !f.startsWith('_'));
    for (const f of topics) names.add(f.replace(/\.md$/, '').replace(/^规则-/, ''));
  } catch {}
  return [...names].slice(0, 400);
}

/** 防并发踩写：launchd 每 15 分钟 / 手动 runbook 可能同时跑；拿不到锁就安静退出（上次结果已够新）。 */
function acquireLock({ staleMs = 10 * 60_000 } = {}) {
  try {
    const fd = fs.openSync(LOCK_FILE, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return () => { try { fs.unlinkSync(LOCK_FILE); } catch {} };
  } catch {
    try {
      const st = fs.statSync(LOCK_FILE);
      if (Date.now() - st.mtimeMs > staleMs) { fs.unlinkSync(LOCK_FILE); return acquireLock({ staleMs }); }
    } catch {}
    return null;
  }
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** 图片/表情唤醒兜底 shadow：只写日志，不注入。默认随 extracting 一起增量跑（runbook 已有每小时调用）。 */
export function runImageShadow({ now = Date.now(), messages = [], hoursWindow = hours } = {}) {
  const cursor = readJson(IMAGE_CURSOR_FILE, { lastAt: 0 });
  const wakes = [];
  for (const file of [path.join(STATE_DIR, 'bridge.log'), path.join(STATE_DIR, 'bridge.log.1')]) {
    try {
      const mtimeMs = fs.statSync(file).mtimeMs;
      wakes.push(...parseWakeLines(fs.readFileSync(file, 'utf8'), { fileMtimeMs: mtimeMs }));
    } catch {}
  }
  const imageWakes = wakes
    .filter((w) => /image/i.test(String(w.reason || '')) && w.at > Number(cursor.lastAt || 0) && w.at <= now && w.key.startsWith('group:'))
    .sort((a, b) => a.at - b.at);
  const state = readJson(IMAGE_STATE_FILE, { fallbacks: {} });
  const rows = [];
  for (const w of imageWakes) {
    const ctxMsgs = messages.filter((m) => m.conversationKey === w.key && m.at <= w.at && m.at >= w.at - 3 * 60_000).slice(-3);
    const ctxText = ctxMsgs.map((m) => String(m.text || '')).join(' ');
    const asOf = messages.filter((m) => m.at <= w.at && m.at >= w.at - 24 * 3600_000);
    const snap = extractRecentEvents(asOf, { now: w.at, hours: 24, knownNames: knownNames() });
    const decision = imageFallbackDecision({ data: snap, convKey: w.key, text: ctxText, now: w.at, lastFallbackAt: state.fallbacks?.[w.key] || 0, lastFallbackDay: state.days?.[w.key] || '' });
    const row = {
      at: w.at,
      key: w.key,
      reason: w.reason,
      ctx: ctxText.slice(0, 160),
      decision: decision.reason,
      injected: Boolean(decision.line),
      line: decision.line,
      event: decision.event ? { text: decision.event.text, participants: decision.event.participants, eventType: decision.event.eventType, timeLabel: decision.event.timeLabel, ageH: Math.round(((w.at - decision.event.time) / 3600_000) * 10) / 10 } : null,
      shadow: true,
      injectedToPrompt: false,
    };
    rows.push(row);
    if (row.injected) {
      state.fallbacks[w.key] = w.at;
      if (!state.days) state.days = {};
      state.days[w.key] = new Date(w.at).toLocaleDateString('sv-SE');
    }
  }
  return { rows, wakes: imageWakes, state };
}

function appendImageShadow({ rows, wakes, state, dry = false }) {
  if (dry) return;
  if (rows.length) {
    const add = rows.map((r) => `${JSON.stringify(r)}\n`).join('');
    fs.appendFileSync(IMAGE_SHADOW_FILE, add);
  }
  // 即使本轮没有新 image 唤醒也刷新 updatedAt：让 continuity-check 能判断每小时任务活着
  const prev = Number(readJson(IMAGE_CURSOR_FILE, { lastAt: 0 }).lastAt || 0);
  const maxAt = wakes.length ? Math.max(...wakes.map((w) => w.at)) : prev;
  writeAtomic(IMAGE_CURSOR_FILE, `${JSON.stringify({ version: 1, lastAt: maxAt, updatedAt: new Date().toISOString() }, null, 2)}\n`);
  writeAtomic(IMAGE_STATE_FILE, `${JSON.stringify({ version: 1, fallbacks: state.fallbacks || {}, days: state.days || {}, updatedAt: new Date().toISOString() }, null, 2)}\n`);
}

/** 首轮兜底 shadow：各会话每天第一条真实唤醒 → 本会话 24h 热度最高 1 条 active 事件（只写日志）。 */
export function runFirstTurnShadow({ now = Date.now(), messages = [], hoursWindow = hours } = {}) {
  const social = readJson(path.join(STATE_DIR, 'social-v2.json'), { conversations: {} });
  const state = readJson(FIRSTTURN_STATE_FILE, { days: {} });
  // 记忆卡笔记（as-of 由 createdAt 过滤）：用于「同专名已在记忆卡/摘要里出现 → 首轮不重复注入」
  const card = (() => { try { return JSON.parse(fs.readFileSync(path.join(MEM_DIR, 'memory-card.json'), 'utf8')); } catch { return null; } })();
  const noteRecords = (() => {
    const notes = [];
    for (const r of Array.isArray(card?.records) ? card.records : []) {
      const src = String(r?.source || '');
      const tags = Array.isArray(r?.tags) ? r.tags : [];
      const title = String(r?.title || '');
      const isNote = src === 'manual' || src === 'digest' || tags.includes('回顾') || /最近回顾|昨天你们聊过|资料源|她做过|每日回顾/.test(title);
      if (!isNote || !r?.text) continue;
      const t = Date.parse(String(r.createdAt || ''));
      if (Number.isFinite(t)) notes.push({ at: t, text: String(r.text) });
    }
    return notes;
  })();
  // 已经写过的首轮注入（用于「同一事件连续 2 天不进首轮」）
  const existingRows = readLines(FIRSTTURN_SHADOW_FILE).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const injectedByKeyDay = new Map();
  for (const r of existingRows.filter((x) => x.injected)) {
    if (!injectedByKeyDay.has(r.key)) injectedByKeyDay.set(r.key, new Map());
    injectedByKeyDay.get(r.key).set(r.day, (r.event?.token || (r.line.match(/】([^（]+)/) || [])[1] || '').trim());
  }
  const rows = [];
  const days = { ...(state.days || {}) };
  for (const [key, c] of Object.entries(social?.conversations && typeof social.conversations === 'object' ? social.conversations : {})) {
    if (!key.startsWith('group:') && !key.startsWith('private:')) continue;
    const wakes = (Array.isArray(c?.wakeTimes) ? c.wakeTimes : []).map(Number).filter((t) => Number.isFinite(t) && t <= now && t >= now - 14 * 86400_000).sort((a, b) => a - b);
    const firstByDay = {};
    for (const at of wakes) {
      const day = new Date(at).toLocaleDateString('sv-SE'); // local YYYY-MM-DD
      if (!firstByDay[day]) firstByDay[day] = at;
    }
    for (const [day, at] of Object.entries(firstByDay)) {
      if ((days[key] || []).includes(day)) continue;
      const asOf = messages.filter((m) => m.at <= at && m.at >= at - 24 * 3600_000);
      const snap = extractRecentEvents(asOf, { now: at, hours: 24, knownNames: knownNames() });
      // 前 2 天（不含当天）该会话首轮注入过的 token
      const history = injectedByKeyDay.get(key) || new Map();
      const recentTokens = [1, 2].map((d) => {
        const dt = new Date(new Date(`${day}T00:00:00`).getTime() - d * 86400_000);
        return history.get(dt.toLocaleDateString('sv-SE')) || '';
      }).filter(Boolean);
      const memoryTexts = noteRecords.filter((n) => n.at <= at).map((n) => n.text);
      const recentForTurn = messages.filter((m) => m.conversationKey === key && m.at <= at).slice(-120);
      const decision = firstTurnFallbackDecision({ data: snap, convKey: key, now: at, recentMessages: recentForTurn, memoryTexts, recentInjectedTokens: recentTokens });
      const ev = decision.event;
      const row = {
        at, key, day,
        decision: decision.reason,
        injected: Boolean(decision.line),
        line: decision.line,
        event: ev ? { token: (ev.tokens || [])[0] || '', text: ev.text, participants: ev.participants, timeLabel: ev.timeLabel, ageH: Math.round(((at - ev.time) / 3600_000) * 10) / 10, eventType: ev.eventType } : null,
        typeWeight: ev ? (FIRSTTURN_TYPE_WEIGHT[ev.eventType] || 0) : 0,
        dedupHit: decision.dedupHit === true,
        recentSkip: decision.recentSkip === true,
        memoryNotesAsOf: memoryTexts.length,
        recentAnchorCount: recentForTurn.length,
        silenceH: decision.silenceH,
        anchorRequired: decision.anchorRequired,
        alternatives: (decision.alternatives || []).map((e) => e.text),
        shadow: true,
        injectedToPrompt: false,
      };
      rows.push(row);
      if (row.injected && ev) {
        if (!injectedByKeyDay.has(key)) injectedByKeyDay.set(key, new Map());
        injectedByKeyDay.get(key).set(day, (ev.tokens || [])[0] || '');
      }
      days[key] = [...(days[key] || []), day].slice(-14);
    }
  }
  return { rows, days };
}

function appendFirstTurnShadow({ rows, days, dry = false }) {
  if (dry) return;
  if (rows.length) fs.appendFileSync(FIRSTTURN_SHADOW_FILE, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  writeAtomic(FIRSTTURN_STATE_FILE, `${JSON.stringify({ version: 1, days, updatedAt: new Date().toISOString() }, null, 2)}\n`);
}

function summarize(events, messages) {
  const byConv = events.conversations || {};
  const all = Object.values(byConv).flatMap((v) => v.events || []);
  return {
    generatedAt: new Date(events.generatedAt).toLocaleString('zh-CN', { hour12: false }),
    messages: messages.length,
    conversations: Object.keys(byConv).length,
    events: all.length,
    byType: all.reduce((a, e) => { a[e.eventType] = (a[e.eventType] || 0) + 1; return a; }, {}),
    multiPerson: all.filter((e) => e.participants >= 2).length,
    top: all.slice(0, 6).map((e) => ({ text: e.text, participants: e.participants, type: e.eventType, mentions: e.mentions })),
  };
}

async function main() {
  // 2026-12-15（task-25）：launchd 的 stdout 日志超过 5MB 时先轮转（仅当 stdout 就是该日志文件；手动跑 no-op）。
  const cronLogFile = path.join(STATE_DIR, 'recent-events-cron.log');
  const maxBytesRaw = Number(process.env.RECENT_EVENTS_LOG_MAX_BYTES);
  const rotate = maybeRotateOwnStdoutLog(cronLogFile, {
    maxBytes: Number.isFinite(maxBytesRaw) && maxBytesRaw > 0 ? maxBytesRaw : 5 * 1024 * 1024,
    keep: 2,
  });
  if (rotate.rotated && !args.has('--json') && !args.has('--dry')) {
    console.log(`[recent-events] 日志超过阈值，已轮转：${path.basename(cronLogFile)} → .1/.2`);
  }
  const now = Date.now();
  const messages = loadMessages({ hoursWindow: Math.max(hours, 14 * 24), now });
  const data = extractRecentEvents(messages, { now, hours, knownNames: knownNames() });

  if (args.has('--stats')) {
    console.log(JSON.stringify(summarize(data, messages), null, 2));
    return;
  }
  if (args.has('--check')) {
    const term = String(argValue('--check') || '').trim();
    if (!term) { console.error('--check 需要关键词，如 --check 香名江'); process.exit(2); }
    const hits = Object.entries(data.conversations).flatMap(([key, v]) => (v.events || []).filter((e) => e.text.includes(term) || (e.tokens || []).some((t) => t.includes(term))).map((e) => ({ key, e })));
    console.log(`# 检查「${term}」：${hits.length} 条事件（窗口 ${hours}h / 消息 ${messages.length}）`);
    for (const { key, e } of hits) console.log(`- ${key}：${e.text}（${e.participants} 人 / ${e.mentions} 次 / active=${e.active} / heat6h=${e.heat6h}）\n  别名：${e.aliases.join(' / ')}\n  sample：${e.sample.slice(0, 70)}`);
    if (!hits.length) console.log('❌ 未提取到该事件');
    // 锚点触发自检：用「包含别名的一句话」当输入
    for (const key of Object.keys(data.conversations)) {
      const lineFor = renderRecentEventsLineFor(data, key, `${term}怎么样了？`, 120);
      if (lineFor) console.log(`\n[${key}] 锚点输入「${term}…」→ ${lineFor}`);
    }
    console.log('\n常驻行（仅对比用，B+ 不采用）：');
    for (const key of Object.keys(data.conversations)) {
      const line = renderRecentEventsLine(data, key, 120);
      if (line) console.log(`- ${key}: ${line}`);
    }
    process.exit(hits.length ? 0 : 1);
  }
  if (args.has('--sample-firstturn')) {
    const n = Number(argValue('--sample-firstturn')) || 20;
    const wantDays = Number(argValue('--days')) || 0;
    let rows = readLines(FIRSTTURN_SHADOW_FILE).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    if (wantDays > 0) {
      const days = [...new Set(rows.map((r) => r.day))].sort().reverse().slice(0, wantDays);
      rows = rows.filter((r) => days.includes(r.day)).sort((a, b) => String(a.day).localeCompare(String(b.day)) || String(a.key).localeCompare(String(b.key)));
    }
    const pick = rows.length <= n ? rows : Array.from({ length: n }, (_, i) => rows[Math.floor((i * (rows.length - 1)) / Math.max(1, n - 1))]);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const out = path.join(STATE_DIR, `recent-events-firstturn-sample-${stamp}.md`);
    const cell = (v) => String(v || '').replace(/\s+/g, ' ').replace(/\|/g, '/').slice(0, 150);
    const L = [];
    L.push(`# 首轮兜底 shadow 评分表（${new Date().toLocaleString('zh-CN', { hour12: false })}）`);
    L.push('');
    L.push('规则：每会话每天第一条真实 prompt；注入本会话 24h 热度最高 1 条 active 事件（participants≥3、最近 12h 被提到）；只 shadow。');
    L.push('评分：这一行对「当天第一轮」是否有帮助；相关=1，不相关=0，空=skip。目标 ≥70%。');
    L.push('');
    L.push('| index | 日期 | 会话 | 会注入的行 | 事件信息 | 相关? |');
    L.push('|---|---|---|---|---|---|');
    pick.forEach((r, i) => L.push(`| ${i} | ${cell(r.day)} | ${cell(r.key)} | ${cell(r.line || '（空）')} | ${cell(r.event ? `${r.event.timeLabel} / ${r.event.participants}人 / ${r.event.ageH}h` : '')} |  |`));
    L.push('');
    L.push('评完写 JSONL `{"index":0,"hit":1}` 后跑 `node scripts/recent-events.mjs --score ratings.jsonl`。');
    writeAtomic(out, `${L.join('\n')}\n`);
    console.log(`首轮样本 ${pick.length} 条 → ${out}`);
    return;
  }
  if (args.has('--probe-live')) {
    const n = Number(argValue('--probe-live')) || 15;
    const consoleToken = (() => { try { return fs.readFileSync(path.join(STATE_DIR, 'console-token'), 'utf8').trim(); } catch { return ''; } })();
    const targets = [
      ['group:1000000002', 'keyword'], ['group:1000000002', 'image'], ['group:1000000002', 'probability'],
      ['group:1000000003', 'keyword'], ['group:1000000003', 'image'],
      ['group:1000000004', 'keyword'], ['private:1000000001', 'private'], ['private:1000000001', 'selfTime'],
    ];
    const cells = [];
    for (let i = 0; i < n; i += 1) {
      const [key, reason] = targets[i % targets.length];
      try {
        const res = await fetch(`http://127.0.0.1:3100/api/socialV2/wake-prompt?key=${encodeURIComponent(key)}&reason=${reason}&dry=1`, { headers: { 'x-console-token': consoleToken } });
        const json = await res.json();
        const prompt = String(json.prompt || '');
        const start = prompt.indexOf('【新旧消息】');
        const end = start >= 0 ? prompt.indexOf('\n【', start + 6) : -1;
        const block = start >= 0 ? prompt.slice(start, end > start ? end : start + 1500) : prompt.slice(-1500);
        const line = renderRecentEventsLineFor(data, key, block, 120, { now });
        cells.push({ key, reason, block: block.slice(0, 200), line });
      } catch (error) {
        cells.push({ key, reason, block: `ERR ${error?.message || error}`, line: '' });
      }
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const out = path.join(STATE_DIR, `recent-events-live-probe-${stamp}.md`);
    const cellf = (v) => String(v || '').replace(/\s+/g, ' ').replace(/\|/g, '/').slice(0, 180);
    const L = [];
    L.push(`# 真实 bridge 传参复测（${new Date().toLocaleString('zh-CN', { hour12: false })}，${cells.length} 条）`);
    L.push('');
    L.push('输入 = 当前 dry wake-prompt 里【新旧消息】块（桥接接入时传的就是最近消息文本）；只模拟。');
    L.push('');
    L.push('| index | 会话/原因 | 输入片段（旧→新） | 会注入的行 | 相关? |');
    L.push('|---|---|---|---|---|');
    cells.forEach((c, i) => L.push(`| ${i} | ${cellf(c.key)}（${c.reason}） | ${cellf(c.block)} | ${cellf(c.line || '（空）')} |  |`));
    writeAtomic(out, `${L.join('\n')}\n`);
    console.log(`${cells.length} 条 → ${out}`);
    cells.forEach((c, i) => { if (c.line) console.log(`${i}. ${c.key}(${c.reason}) → ${c.line}`); });
    return;
  }
  if (args.has('--image-stats')) {
    const rows = readLines(IMAGE_SHADOW_FILE).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const injected = rows.filter((r) => r.injected);
    const byReason = rows.reduce((a, r) => { a[r.decision] = (a[r.decision] || 0) + 1; return a; }, {});
    const lastDays = Number(argValue('--days')) || 3;
    const recent = rows.filter((r) => r.at >= now - lastDays * 86400_000);
    const recentInjected = recent.filter((r) => r.injected);
    console.log(JSON.stringify({
      total: rows.length,
      injected: injected.length,
      injectionRatePct: rows.length ? Math.round((injected.length / rows.length) * 1000) / 10 : 0,
      lastDays,
      recentTotal: recent.length,
      recentInjected: recentInjected.length,
      recentInjectionRatePct: recent.length ? Math.round((recentInjected.length / recent.length) * 1000) / 10 : 0,
      byReason,
      gate: { maxInjectionRatePct: 20, minRelevancePct: 70 },
      recentInjectedSamples: recentInjected.slice(0, 10).map((r) => ({ at: new Date(r.at).toLocaleString('zh-CN', { hour12: false }), key: r.key, line: r.line, ctx: r.ctx.slice(0, 60) })),
    }, null, 2));
    return;
  }
  if (args.has('--sample-image')) {
    const n = Number(argValue('--sample-image')) || 20;
    const rows = readLines(IMAGE_SHADOW_FILE).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).filter((r) => r.injected);
    const pick = rows.length <= n ? rows : Array.from({ length: n }, (_, i) => rows[Math.floor((i * (rows.length - 1)) / Math.max(1, n - 1))]);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const out = path.join(STATE_DIR, `recent-events-image-sample-${stamp}.md`);
    const L = [];
    L.push(`# 图片唤醒兜底 shadow 评分表（${new Date().toLocaleString('zh-CN', { hour12: false })}）`);
    L.push('');
    L.push(`注入率门槛 ≤20%；相关性门槛 ≥70%。本表只含「兜底会注入」的 ${pick.length} 条（共 ${rows.length} 条注入日志）。`);
    L.push('评分：注入的事件和图/上下文相关=1，不相关=0，空=skip。');
    L.push('');
    L.push('| index | 时间 | 会话 | 当时上下文（最近 3 条） | 会注入的事件行 | 相关? |');
    L.push('|---|---|---|---|---|---|');
    const cell = (v) => String(v || '').replace(/\s+/g, ' ').replace(/\|/g, '/').slice(0, 150);
    pick.forEach((r, i) => L.push(`| ${i} | ${new Date(r.at).toLocaleString('zh-CN', { hour12: false })} | ${cell(r.key)} | ${cell(r.ctx || '（无文本）')} | ${cell(r.line)} |  |`));
    L.push('');
    L.push('评完写 JSONL：`{"index":0,"hit":1}`，再跑 `node scripts/recent-events.mjs --score ratings.jsonl`（噪音=1-命中率）。');
    writeAtomic(out, `${L.join('\n')}\n`);
    console.log(`图片兜底样本 ${pick.length} 条 → ${out}`);
    return;
  }

  if (args.has('--sample-anchor')) {
    const n = Number(argValue('--sample-anchor')) || 20;
    // 找「24h 内文本提到任一事件别名」的入站消息（锚点样本），按时间均匀抽
    // 只看「当前事件条目自带的别名」：这样抽到的是「应该触发注入」的锚点，而不是所有疑似专名。
    const aliasPairs = [];
    for (const v of Object.values(data.conversations)) for (const e of v.events || []) for (const a of e.aliases || []) aliasPairs.push({ token: (e.tokens || [])[0] || '', alias: a });
    const seenAlias = new Set();
    const uniquePairs = aliasPairs.filter((p) => { const k = p.alias.toLowerCase(); if (seenAlias.has(k)) return false; seenAlias.add(k); return true; });
    const seenMsg = new Set();
    const anchors = messages.filter((m) => {
      if (m.isSelf) return false;
      if (m.at < now - 24 * 3600_000) return false;
      const text = String(m.text || '');
      if (!uniquePairs.some((p) => text.toLowerCase().includes(p.alias.toLowerCase()))) return false;
      const dedupe = `${m.conversationKey}|${text.replace(/\s+/g, '').slice(0, 120)}`;
      if (seenMsg.has(dedupe)) return false;
      seenMsg.add(dedupe);
      return true;
    });
    const pick = [];
    const stride = Math.max(1, Math.floor(anchors.length / Math.max(1, n)));
    for (let i = 0; i < anchors.length && pick.length < n; i += stride) pick.push(anchors[i]);
    const rows = [];
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const out = path.join(STATE_DIR, `recent-events-anchor-sample-${stamp}.md`);
    for (const m of pick) {
      const snapNow = m.at + 60_000;
      const asOf = messages.filter((x) => x.at <= snapNow && x.at >= snapNow - hours * 3600_000);
      const snap = extractRecentEvents(asOf, { now: snapNow, hours, knownNames: knownNames() });
      // 用「该消息 + 同会话最近 1 条」当本轮输入文本（模拟 bridge 传进来的文本）
      const ctxMsgs = asOf.filter((x) => x.conversationKey === m.conversationKey && x.at <= snapNow && x.at >= snapNow - 5 * 60_000).slice(-2);
      const inputText = ctxMsgs.map((x) => String(x.text || '')).join(' ') || String(m.text || '');
      const line = renderRecentEventsLineFor(snap, m.conversationKey, inputText, 120);
      // 标注来源：锚点（文本命中别名） vs 热度兜底（群聊无锚点、≥4人 & heat6h≥3）
      const convEvents = (snap.conversations[m.conversationKey]?.events || []).filter((e) => e.active !== false);
      const anchorMatched = convEvents.some((e) => eventMatchesText(e, inputText));
      const source = !line ? '' : (anchorMatched ? 'anchor' : 'heat-fallback');
      rows.push({ at: m.at, key: m.conversationKey, sender: m.sender, text: String(m.text || '').slice(0, 80), input: inputText.slice(0, 80), line, source, hit: line ? 1 : 0 });
    }
    const L = [];
    L.push(`# recent-events 锚点样本评分表（${new Date().toLocaleString('zh-CN', { hour12: false })}）`);
    L.push('');
    L.push('说明：本表是**生成时点**的 as-of 回放快照（后续事件文件会继续变化，评分以本表冻结为准）；每行「输入」= 当时窗口内最近 2 条消息。');
    L.push('问题：这一行是在「当前聊天提到事件别名」时注入的；请评「这一行与输入相关/能帮到回复吗」。');
    L.push('评分：相关=1，不相关=0，空行=skip；**有锚点相关性目标 ≥70%**（PASS 线）。');
    L.push('');
    L.push('| index | 时间 | 会话 | 输入（本轮上下文） | 会注入的行 | 来源 | 相关? |');
    L.push('|---|---|---|---|---|---|---|');
    const cell = (v) => String(v || '').replace(/\s+/g, ' ').replace(/\|/g, '/').slice(0, 160);
    rows.forEach((r, i) => L.push(`| ${i} | ${new Date(r.at).toLocaleString('zh-CN', { hour12: false })} | ${cell(r.key)}（${cell(r.sender)}） | ${cell(r.input)} | ${cell(r.line || '（空）')} | ${r.source || ''} |  |`));
    L.push('');
    L.push(`评完写 JSONL：{"index":0,"hit":1}，再跑 \`node scripts/recent-events.mjs --score ratings.jsonl\`。`);
    writeAtomic(out, `${L.join('\n')}\n`);
    console.log(`锚点样本 ${rows.length} 条 → ${out}`);
    rows.slice(0, 8).forEach((r, i) => console.log(`${i}. ${r.key} 输入=${r.text.slice(0, 36)} → ${r.line || '（空）'}`));
    return;
  }

  if (args.has('--sample')) {
    const n = Number(argValue('--sample')) || 20;
    // 真实唤醒轮（bridge.log），取最近 24h，均匀抽样
    const files = [path.join(STATE_DIR, 'bridge.log'), path.join(STATE_DIR, 'bridge.log.1')];
    const wakes = [];
    for (const file of files) {
      try {
        const mtimeMs = fs.statSync(file).mtimeMs;
        wakes.push(...parseWakeLines(fs.readFileSync(file, 'utf8'), { fileMtimeMs: mtimeMs }));
      } catch {}
    }
    const recent = wakes.filter((w) => w.at >= now - 24 * 3600_000 && w.at <= now).sort((a, b) => a.at - b.at);
    const pick = [];
    const stride = Math.max(1, Math.floor(recent.length / n));
    for (let i = 0; i < recent.length && pick.length < n; i += stride) pick.push(recent[i]);
    const rows = [];
    for (const w of pick) {
      const asOf = messages.filter((m) => m.at <= w.at && m.at >= w.at - hours * 3600_000);
      const snap = extractRecentEvents(asOf, { now: w.at, hours, knownNames: knownNames() });
      const line = renderRecentEventsLine(snap, w.key, 120);
      // B+ 锚点版：输入 = 唤醒前 2 分钟内该会话最近 2 条消息
      const ctxMsgs = asOf.filter((m) => m.conversationKey === w.key && m.at >= w.at - 2 * 60_000 && m.at <= w.at).slice(-2);
      const context = ctxMsgs.map((m) => String(m.text || '')).join(' ');
      const gatedLine = renderRecentEventsLineFor(snap, w.key, context, 120);
      const near = [...asOf].reverse().find((m) => m.conversationKey === w.key);
      rows.push({ at: w.at, key: w.key, reason: w.reason, context: near ? `${near.sender}：${String(near.text).slice(0, 46)}` : '', line, gatedLine, events: Object.keys(snap.conversations).length ? (snap.conversations[w.key]?.events || []).length : 0 });
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const out = path.join(STATE_DIR, `recent-events-sample-${stamp}.md`);
    const L = [];
    L.push(`# recent-events 20 轮抽样（B+ 锚点形态；${new Date().toLocaleString('zh-CN', { hour12: false })}）`);
    L.push('');
    L.push('评分方法：看「如果注入这行，对当时这轮有没有帮助」；相关=1，不相关/噪音=0，空=skip。');
    L.push('噪音率 = 不相关 / 非空 行；≥30% 不上线。');
    L.push('');
    L.push('| index | 唤醒时间 | 会话 | 当时最近消息 | 常驻整行（仅对比） | B+ 锚点行（当前文本匹配才出） | 锚点相关? |');
    L.push('|---|---|---|---|---|---|---|');
    rows.forEach((r, i) => L.push(`| ${i} | ${new Date(r.at).toLocaleString('zh-CN', { hour12: false })} | ${r.key}（${r.reason}） | ${r.context.replace(/\|/g, '/')} | ${(r.line || '（空）').replace(/\|/g, '/')} | ${(r.gatedLine || '（空）').replace(/\|/g, '/')} |  |`));
    L.push('');
    L.push('评完写 JSONL：`{"index":0,"hit":1}`，再跑 `node scripts/recent-events.mjs --score ratings.jsonl`。');
    writeAtomic(out, `${L.join('\n')}\n`);
    console.log(`抽样 ${rows.length} 轮 → ${out}`);
    console.log(rows.slice(0, 5).map((r, i) => `${i}. ${new Date(r.at).toLocaleTimeString('zh-CN', { hour12: false })} ${r.key}：常驻=${r.line || '（空）'} / 门控=${r.gatedLine || '（空）'}`).join('\n'));
    return;
  }
  if (args.has('--score')) {
    const file = String(argValue('--score') || '').trim();
    const lines = readLines(file).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const rated = lines.filter((r) => r.hit === 1 || r.hit === 0);
    const hits = rated.filter((r) => r.hit === 1).length;
    const emptySkipped = lines.filter((r) => r.hit === null || r.hit === 'skip').length;
    const noise = rated.length ? Math.round((1 - hits / rated.length) * 1000) / 10 : 0;
    console.log(`样本 ${lines.length} 条（评分 ${rated.length}，skip/空 ${emptySkipped}）→ 相关 ${hits}，**噪音率 ${noise}%**（门槛：噪音 ≥30% 不上线）`);
    process.exit(noise < 30 ? 0 : 1);
  }

  // 默认：提取并写 state/recent-events.json
  const payload = { ...data, source: { inbox: 'memory-inbox.jsonl(.1)', socialV2: true }, generatedAtLabel: new Date(data.generatedAt).toLocaleString('zh-CN', { hour12: false }) };
  if (args.has('--json')) { console.log(JSON.stringify(payload, null, 2)); return; }
  if (args.has('--dry')) { console.log(JSON.stringify(summarize(data, messages), null, 2)); return; }
  if (args.has('--dry')) {
    const ft = runFirstTurnShadow({ now, messages, hoursWindow: hours });
    console.log(JSON.stringify({ ...summarize(data, messages), firstTurn: { rows: ft.rows.length, injected: ft.rows.filter((r) => r.injected).length, samples: ft.rows.slice(-3) } }, null, 2));
    return;
  }
  const release = acquireLock();
  if (!release) { console.log('[recent-events] 另一个实例正在写，本次退出（launchd 15min 内会再跑）'); return; }
  try {
    writeAtomic(DEFAULT_FILE, `${JSON.stringify(payload, null, 2)}\n`);
    // 口径快照：memory-watch 用机器可读基线判断前后数字是否可比
    writeAtomic(path.join(STATE_DIR, 'recent-events-criteria.json'), `${JSON.stringify({
      version: '2026-11-09T10:37+08:00',
      frozenAt: '2026-11-09T10:37:00+08:00',
      note: 'shadow 基线：类型权重 / 静默≥2h 免锚点 / 全路径 12h fresh / 首轮每天1次 / 图片兜底 4h+每天1次；变更需通知 memory-watch 重基线',
      firstTurn: { ...FIRSTTURN_RULES, typeWeight: FIRSTTURN_TYPE_WEIGHT },
      imageFallback: { ...IMAGE_FALLBACK },
      freshEventHours: FRESH_EVENT_HOURS,
      updatedAt: new Date().toISOString(),
    }, null, 2)}\n`);
    console.log(`写入 ${DEFAULT_FILE}`);
    console.log(JSON.stringify(summarize(data, messages), null, 2));
    console.log('\n各会话渲染行（maxChars=120）：');
    for (const key of Object.keys(data.conversations)) {
      const line = renderRecentEventsLine(data, key, 120);
      if (line) console.log(`- ${key}: ${line}`);
    }
    // 图片唤醒兜底 shadow（增量、只写日志不注入）
    if (!args.has('--no-image-shadow')) {
      const shadow = runImageShadow({ now, messages, hoursWindow: hours });
      appendImageShadow(shadow);
      const injected = shadow.rows.filter((r) => r.injected);
      console.log(`\n[image-wake shadow] 新处理 image 唤醒 ${shadow.rows.length} 条 → 兜底会注入 ${injected.length} 条（${shadow.rows.length ? Math.round((injected.length / shadow.rows.length) * 1000) / 10 : 0}%）`);
      for (const r of injected.slice(-3)) console.log(`- ${new Date(r.at).toLocaleString('zh-CN', { hour12: false })} ${r.key}：${r.line}（${r.event?.participants}人 / ${r.event?.ageH}h）`);
    }
    // 首轮兜底 shadow（每天每会话第一条 prompt）
    const ft = runFirstTurnShadow({ now, messages, hoursWindow: hours });
    appendFirstTurnShadow(ft);
    const ftInj = ft.rows.filter((r) => r.injected);
    console.log(`\n[first-turn shadow] 新处理首轮 ${ft.rows.length} 条 → 会注入 ${ftInj.length} 条`);
    for (const r of ftInj.slice(-4)) console.log(`- ${r.day} ${r.key}：${r.line}（${r.event?.participants}人 / 事件 ${r.event?.timeLabel}）`);
  } finally {
    release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error('[recent-events] 失败：', error?.stack || error); process.exit(1); });
}
