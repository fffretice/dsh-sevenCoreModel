#!/usr/bin/env node
// 静默失效日常体检（2026-11-22 PM3，管理员要求：把「静默坏掉」的 6 类问题加进每日自检）
//
// 背景：11-22「记忆带图」功能从代码冻结到生产可用，中间 5 个问题全部「不报错、日志正常、夹具全绿，
// 但功能是空的」。代码审查看不见它们，只能靠真实数据主动核对。这脚本就是这层核对：
//   ① 图到达了但没写进记忆（bridge 早退/旧码）
//   ② 写进 inbox 了但没落卡（ingest 门/满卡淘汰）
//   ③ 相册收错图 / 多图塌缩（mediaIndex 错位）
//   ④ 满卡把带图记录挤掉（纯图 importance 最低，当日被淘汰）
//   ⑤ prune/淘汰误删锚点（pinned / isInitial / 最初记忆）
//   ⑥ 代码改了但进程没重启（宿主/桥接/MCP 仍加载旧模块）
//
// 只读：只读 state/ 与日志；唯一写的是它自己的基线文件 state/silent-audit-baseline.json。
// 退出码：0 = 全部 PASS/WARN；1 = 有 FAIL（早报要标 P1）。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HOME = process.env.HOME || '';
const SURF = path.join(HOME, 'SurfCore');
const STATE = path.join(SURF, 'state');
const memCandidates = [
  path.join(HOME, '.dsh/surfcore/characters/char-mvrmbhii/memory'),
];
function resolveMemDir() {
  for (const d of memCandidates) if (fs.existsSync(path.join(d, 'memory-card.json'))) return d;
  return null;
}
const MEM = resolveMemDir();
const BASELINE = path.join(STATE, 'silent-audit-baseline.json');
const DAY = 24 * 3600 * 1000;
const now = Date.now();
const results = [];
const add = (level, name, detail) => results.push({ level, name, detail });

function readJson(p, fb = null) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fb; } }
function readText(p) { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } }
function stat(p) { try { return fs.statSync(p); } catch { return null; } }
function logLines(p) { return readText(p).split('\n').filter(Boolean); }
function procStartMs(pid) {
  try { const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', LANG: 'C' } }).trim(); return out ? Date.parse(out) : 0; } catch { return 0; }
}
function findPids(pattern) {
  try {
    const out = execFileSync('ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8' });
    return out.split('\n').filter((l) => pattern.test(l)).map((l) => Number(l.trim().split(/\s+/)[0])).filter(Boolean);
  } catch { return []; }
}

if (!MEM) { console.log('FAIL 记忆目录不存在'); process.exit(1); }
const cardPath = path.join(MEM, 'memory-card.json');
const card = readJson(cardPath, null);
const inboxPath = path.join(MEM, 'memory-inbox.jsonl');
// 2026-11-22（轻档审查 P1）：日志/inbox 会轮转（bridge.log 2000 行 → .1；inbox 1MB → .1），
// 只读当前文件会在轮转瞬间误报或把真故障掩盖到下个轮转。两处都读 .1 + 当前。
const inboxLines = [...logLines(inboxPath + '.1'), ...logLines(inboxPath)];
const albumRaw = readJson(path.join(STATE, 'album/index.json'), null);
const albumBroken = !Array.isArray(albumRaw);
const album = Array.isArray(albumRaw) ? albumRaw : [];
const bridgeLog = [...logLines(path.join(STATE, 'bridge.log.1')), ...logLines(path.join(STATE, 'bridge.log'))];
const baseline = readJson(BASELINE, null) || { firstRunAt: now, cardMedia: null, inboxMedia: null, bridgeMediaWrites: null, albumCount: null };

// ── ① 图到达 vs 写进 inbox（用相册时间戳，轮转安全）─────────────────
const bridgeMediaWrites = bridgeLog.filter((l) => l.includes('纯媒体写记忆')).length;
const albumCollected24h = album.filter((x) => Number(x.at) > now - DAY).length;
const mediaEvents24h = inboxLines.filter((l) => { try { const j = JSON.parse(l); return Array.isArray(j.media) && j.media.length && (now - Date.parse(j.at) < DAY); } catch { return false; } }).length;
if (albumCollected24h >= 3 && mediaEvents24h === 0) {
  add('FAIL', '近 24h 相册收过图，但记忆 inbox 一条带图事件都没有（写侧早退/旧码）', `相册 ${albumCollected24h} 张 · inbox 带 media 0 条`);
} else {
  // 注：相册收图包含「表情/唤醒补收/旧图补收」，本来就不都该写记忆，所以只有「一条都没有」才 FAIL，
  // 其余只报数字（2026-11-22 轻档审查 P1-1：避免把正常形态差异误报成写侧坏了）。

  add('PASS', '写侧：相册收图与 inbox 带 media 事件计数正常', `近24h 相册 ${albumCollected24h} 张 · inbox ${mediaEvents24h} 条 · 日志收图累计 ${bridgeLog.filter((l) => l.includes('[相册] 收了一张')).length}`);
}

// ── ② inbox 有 media 但卡里没有 → 满卡淘汰/ingest 门 ────────────────
const cardMedia = (card?.records || []).filter((r) => Array.isArray(r.media) && r.media.length);
const cardMediaCount = cardMedia.length;
const hasMediaField = (card?.records || []).filter((r) => Object.prototype.hasOwnProperty.call(r, 'media')).length;
// 只看最近 24h：老事件可能是旧 ingest（会丢）的历史，用 24h 口径避免误报
const cardMedia24h = cardMedia.filter((r) => { const t = Date.parse(r.createdAt); return Number.isFinite(t) && now - t < DAY; }).length;
if (mediaEvents24h >= 5 && cardMedia24h === 0) {
  add('FAIL', '近 24h 带图事件进了 inbox，但卡里一条都没落（ingest 门/满卡全淘汰）', `inbox ${mediaEvents24h} 条 vs 卡 ${cardMedia24h} 条`);
} else if (mediaEvents24h >= 5 && cardMedia24h < Math.max(1, Math.floor(mediaEvents24h * 0.3))) {
  add('WARN', '近 24h 带图事件大多没落卡（疑似满卡淘汰）', `inbox ${mediaEvents24h} → 卡 ${cardMedia24h}`);
} else if (baseline.cardMedia !== null && cardMediaCount < baseline.cardMedia) {
  add('WARN', '卡里带图记录比上次体检少了（被淘汰）', `${baseline.cardMedia} → ${cardMediaCount}`);
} else {
  add('PASS', '落卡：带图记录计数正常', `近24h inbox ${mediaEvents24h} → 卡 ${cardMedia24h}；累计卡内 ${cardMediaCount} / inbox ${mediaEvents24h}`);
}

// ── ③ 相册完整性 / 多图错位 ────────────────────────────────────────
if (albumBroken) add('WARN', '相册索引读不出来（不存在或 JSON 坏）', path.join(STATE, 'album/index.json'));
const albumMissing = album.filter((x) => !x.file || !fs.existsSync(path.join(STATE, 'album', String(x.file))));
const albumDup = new Map();
for (const x of album) { const k = `${x.messageId || ''}#${x.mediaIndex ?? 0}`; if (x.messageId) albumDup.set(k, (albumDup.get(k) || 0) + 1); }
const dupKeys = [...albumDup.entries()].filter(([, n]) => n > 1);
if (albumMissing.length) add('FAIL', '相册索引有记录但文件缺失', `${albumMissing.length} 条，例：${albumMissing[0]?.file}`);
else if (dupKeys.length) add('WARN', '相册有重复条目（同消息同下标）', `${dupKeys.length} 组，例：${dupKeys[0][0]} ×${dupKeys[0][1]}`);
else add('PASS', '相册：文件齐全 / 无重复', `共 ${album.length} 条`);

// ── ④/⑤ 满卡淘汰 & 锚点完整性 ─────────────────────────────────────
const cfg = readJson(path.join(SURF, 'config.json'), {}) || {};
const maxRecords = Number(cfg?.memoryCard?.maxRecords) || 0;
const pinned = (card?.records || []).filter((r) => r.pinned || r.isInitial);
const pinnedWithMedia = pinned.filter((r) => Array.isArray(r.media) && r.media.length);
const ids = new Set((card?.records || []).map((r) => String(r.id)));
const dangling = [];
try {
  const meta = card?.meta || {};
  // 2026-11-22（轻档审查 P2）：firstMetEventId 实际存的是 record id，不是 event id；为空串跳过。
  for (const k of ['firstOwnerRecordId', 'firstMetEventId']) {
    const v = String(meta[k] || '');
    if (v && !ids.has(v)) dangling.push(k);
  }
  for (const id of Array.isArray(meta.firstMetRecordIds) ? meta.firstMetRecordIds : []) if (id && !ids.has(String(id))) dangling.push(`firstMetRecordIds:${id}`);
} catch {}
if (maxRecords && (card?.records || []).length >= maxRecords && mediaEvents24h > 0 && cardMediaCount === 0) {
  add('FAIL', '满卡（5000）且带图记录为 0，疑似被普通淘汰挤掉', `records=${card?.records?.length}/${maxRecords}`);
} else if (dangling.length) {
  add('WARN', '锚点字段悬空（指向不存在的记录；合并记忆后可能合法）', dangling.slice(0, 3).join(', '));
} else {
  add('PASS', '满卡/锚点：正常', `records=${(card?.records || []).length}/${maxRecords || '?'} · 保护记录 ${pinned.length}（其中带图 ${pinnedWithMedia.length}）`);
}

// ── ⑥ 代码改了但进程没重启（静默旧码） ─────────────────────────────
// 2026-11-22（轻档审查 P1）：桥接也 import src/memory-card.js 等核心模块，不能只比 bridge.js；
// 宿主同理。ps -o lstart 受 locale 影响，固定 LC_ALL=C 才能 Date.parse。
const coreModules = ['memory-card.js', 'memory-topics.js', 'memory-media.js', 'memory-digest.js'].map((f) => path.join(SURF, 'src', f));
function newestMtime(files) { let m = 0, who = ''; for (const f of files) { const st = stat(f); if (st && st.mtimeMs > m) { m = st.mtimeMs; who = f; } } return { m, who }; }
const checks = [
  { name: '桥接', files: [path.join(SURF, 'src/bridge.js'), ...coreModules], pattern: /node .*bridge\.js|SurfCore\/src\/bridge\.js/i },
  { name: 'MCP', files: [path.join(SURF, 'src/mcp-snowluma-safe.js'), path.join(SURF, 'src/memory-media.js'), path.join(SURF, 'src/memory-topics.js')], pattern: /mcp-snowluma-safe\.js/i },
  { name: 'DSH 宿主', files: [path.join(SURF, 'plugins/surfcore/lib/memory-card.js'), ...coreModules], pattern: /DeepSeek Harness\.app\/Contents\/MacOS\/DeepSeek Harness$/ },
];
const stale = [];
for (const c of checks) {
  const { m, who } = newestMtime(c.files);
  const pids = findPids(c.pattern);
  if (!pids.length) { stale.push(`${c.name}:进程未找到`); continue; }
  const start = procStartMs(pids[0]);
  if (!start) { stale.push(`${c.name}:进程启动时间解析失败`); continue; }
  if (m > start + 60 * 1000) stale.push(`${c.name}:${path.basename(who)} 比进程新 ${Math.round((m - start) / 60000)} 分钟（改完没重启）`);
}
if (!hasMediaField && cardMediaCount === 0 && (card?.records || []).length > 0) {
  stale.push('宿主：卡里 5000 条都没有 media 字段（旧 module 仍生效）');
}
if (stale.length) add('WARN', '有改动未生效（需重启）', stale.join('；'));
else add('PASS', '进程新鲜度：没有「改完没重启」', checks.map((c) => c.name).join('/') + ' 均新于文件');

// ── 基线更新 + 输出 ────────────────────────────────────────────────
// 2026-11-22（轻档审查 P1）：原来无条件覆盖基线（FAIL 也覆盖）→ 同一份数据连跑两次 WARN 会消失。
// 现在：FAIL 时只记 at 不更新数值基线；记录 warnings 连续天数（同一天只算一次）。
const dayKey = new Date(now).toLocaleDateString('sv-SE');
const prevStreak = (baseline.warnStreak && typeof baseline.warnStreak === 'object') ? baseline.warnStreak : {};
const warnStreak = {};
for (const r of results.filter((x) => x.level !== 'PASS')) {
  const old = prevStreak[r.name];
  const sameDay = old && old.lastDay === dayKey;
  // 只有「昨天」出现过才累加；中间漏跑/断档则重新从 1 算（避免误标连续 N 天）
  let adjacent = false;
  if (old?.lastDay) {
    const gap = Math.round((Date.parse(dayKey + 'T00:00:00+08:00') - Date.parse(old.lastDay + 'T00:00:00+08:00')) / 86400000);
    adjacent = gap === 1;
  }
  warnStreak[r.name] = { days: sameDay ? (old?.days || 1) : (adjacent ? (old?.days || 1) + 1 : 1), lastDay: dayKey, detail: r.detail };
  if (warnStreak[r.name].days >= 2) r.detail += `（连续 ${warnStreak[r.name].days} 天）`;
}
const failCount = results.filter((r) => r.level === 'FAIL').length;
const nextBaseline = {
  firstRunAt: baseline.firstRunAt || now,
  at: now,
  cardMedia: failCount ? (baseline.cardMedia ?? cardMediaCount) : cardMediaCount,
  inboxMedia: failCount ? (baseline.inboxMedia ?? mediaEvents24h) : mediaEvents24h,
  bridgeMediaWrites: failCount ? (baseline.bridgeMediaWrites ?? bridgeMediaWrites) : bridgeMediaWrites,
  albumCount: album.length,
  warnStreak,
};
try {
  const tmp = `${BASELINE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(nextBaseline, null, 2));
  fs.renameSync(tmp, BASELINE);
} catch {}
console.log(`静默失效体检 · ${new Date(now).toLocaleString('zh-CN', { hour12: false })} · ${MEM}`);
for (const r of results) console.log(`[${r.level}] ${r.name} —— ${r.detail}`);
const warns = results.filter((r) => r.level === 'WARN');
console.log(`\n结论：FAIL ${failCount} · WARN ${warns.length} · PASS ${results.filter((r) => r.level === 'PASS').length}`);
process.exit(failCount ? 1 : 0);
