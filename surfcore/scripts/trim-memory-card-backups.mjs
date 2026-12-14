#!/usr/bin/env node
/**
 * 裁剪 ~/.dsh/surfcore/backups 里的 memory-card 冗余副本（task-18 / 2026-12-15）。
 *
 * 规则（用户授权）：
 *   · 只处理备份目录**顶层**的 `memory-card-*.json` 与 `memory-card-full-stats-*.json`；
 *   · 保留最近 3 个本地日（今天 + 前 2 天）的全部副本；
 *   · 更早的本地日：每种类型每天只保留最新 1 份；
 *   · 关键节点（文件名含 pre-/manual/forceDecay/before/restore… 或不是标准时间戳命名）一律保留；
 *   · 其他备份（子目录、非 memory-card 文件）、记忆本体一律不碰。
 *
 * 用法：
 *   node scripts/trim-memory-card-backups.mjs --dry-run [--out-dir DIR] [--json]
 *   node scripts/trim-memory-card-backups.mjs --apply --yes [--out-dir DIR] [--json]
 *
 * 安全：
 *   · 默认 dry-run；--apply 必须同时 --yes；
 *   · 仅 unlink 计划内、通过了「更早日 + 非关键节点」判定的顶层普通文件；
 *   · 删除前写 manifest，删除后复核受保护文件（记忆本体、其他备份、子目录）大小/mtime 未变；
 *   · 不跟随符号链接，不删除目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = process.env.HOME || os.homedir();
const DEFAULT_BACKUP_DIR = path.join(HOME, '.dsh', 'surfcore', 'backups');
const DEFAULT_KEEP_DAYS = 3;
const KEY_WORD_RE = /(?:^|[-_])(pre(?:compact)?|manual|forcedecay|force[-_]?decay|force|decay|before|restore|rollback|snapshot|milestone|key|important|backup)(?:[-_]|$)/i;
const TS_RE = /(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/;

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const argVal = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const mode = has('--apply') ? 'apply' : 'dry-run';
const backupDir = path.resolve(argVal('--dir', DEFAULT_BACKUP_DIR));
const keepDays = Math.max(1, Number(argVal('--keep-days', String(DEFAULT_KEEP_DAYS))) || DEFAULT_KEEP_DAYS);
const pad2 = (n) => String(n).padStart(2, '0');
const stamp = (() => {
  const d = new Date();
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
})();
const outDir = path.resolve(argVal('--out-dir', path.join(ROOT, 'state', 'backups', `trim-memory-card-${stamp}`)));

if (has('--help') || has('-h')) {
  console.log('用法: node scripts/trim-memory-card-backups.mjs [--dry-run|--apply --yes] [--dir DIR] [--out-dir DIR] [--keep-days 3] [--json]');
  process.exit(0);
}
if (mode === 'apply' && !has('--yes')) {
  console.error('--apply 需要 --yes 确认（先跑 --dry-run 看 manifest）');
  process.exit(2);
}
if (!fs.existsSync(backupDir) || !fs.statSync(backupDir).isDirectory()) {
  console.error(`备份目录不存在：${backupDir}`);
  process.exit(2);
}
if (path.resolve(backupDir) === path.resolve(outDir)) {
  console.error('输出目录不能等于备份目录');
  process.exit(2);
}

const now = new Date();
const dayKey = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const todayKey = dayKey(now);
const recentDays = new Set();
for (let i = 0; i < keepDays; i += 1) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
  recentDays.add(dayKey(d));
}
const recentDaysList = [...recentDays].sort();
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
const tzOffsetMin = -now.getTimezoneOffset();

const readJsonSafe = (file, fallback = null) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
};
const statSafe = (file) => {
  try {
    const st = fs.statSync(file);
    return { exists: true, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
  } catch { return { exists: false, size: 0, mtimeMs: 0 }; }
};

/** 解析文件名里的 UTC 时间戳；非法/缺时间返回 null。 */
function parseUtcTimestamp(name) {
  const m = TS_RE.exec(name);
  if (!m) return null;
  const [_, y, mo, d, h, mi, s, ms] = m;
  const msEpoch = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), Number(ms));
  const dt = new Date(msEpoch);
  if (dt.getUTCFullYear() !== Number(y) || dt.getUTCMonth() + 1 !== Number(mo) || dt.getUTCDate() !== Number(d)
      || dt.getUTCHours() !== Number(h) || dt.getUTCMinutes() !== Number(mi) || dt.getUTCSeconds() !== Number(s)) return null;
  return { ms: msEpoch, iso: m[0], localDay: dayKey(dt) };
}

function classifyEntry(entry) {
  const name = entry.name;
  if (!entry.isFile() || !/^memory-card-.*\.json$/.test(name)) return null;
  const type = name.startsWith('memory-card-full-stats-') ? 'memory-card-full-stats' : 'memory-card';
  const parsed = parseUtcTimestamp(name);
  const canonical = Boolean(parsed) && name === `${type}-${parsed.iso}.json`;
  const descriptor = name.startsWith(`${type}-`) ? name.slice(type.length + 1, -'.json'.length) : name;
  const keyByWord = KEY_WORD_RE.test(descriptor);
  const keyNode = !canonical || keyByWord;
  const st = statSafe(path.join(backupDir, name));
  return {
    name,
    type,
    bytes: st.size,
    mtimeMs: st.mtimeMs,
    parsed,
    localDay: parsed ? parsed.localDay : '',
    timestampMs: parsed ? parsed.ms : 0,
    keyNode,
    keyReason: !parsed ? 'no-valid-timestamp' : (!canonical ? 'non-canonical-name' : (keyByWord ? 'key-word' : '')),
  };
}

function plan() {
  const entries = fs.readdirSync(backupDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const candidates = [];
  const otherFiles = [];
  const dirs = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const st = statSafe(path.join(backupDir, entry.name));
      dirs.push({ name: entry.name, bytes: st.size, mtimeMs: st.mtimeMs });
      continue;
    }
    const c = classifyEntry(entry);
    if (c) { candidates.push(c); continue; }
    if (entry.isFile() || entry.isSymbolicLink()) {
      const st = statSafe(path.join(backupDir, entry.name));
      otherFiles.push({ name: entry.name, bytes: st.size, mtimeMs: st.mtimeMs });
    }
  }

  // 先标 key / 最近 N 天 / 未来（安全保留）
  for (const c of candidates) {
    if (c.keyNode) { c.action = 'keep'; c.reason = `key-node${c.keyReason ? `:${c.keyReason}` : ''}`; continue; }
    if (!c.localDay) { c.action = 'keep'; c.reason = 'no-local-day'; continue; }
    if (recentDays.has(c.localDay)) { c.action = 'keep'; c.reason = `recent-${keepDays}-days`; continue; }
    if (c.localDay > todayKey) { c.action = 'keep'; c.reason = 'future-safety'; continue; }
    c.action = 'candidate-older'; c.reason = '';
  }
  // 更早的本地日：每种类型每天保留最新 1 份
  const groups = new Map();
  for (const c of candidates) {
    if (c.action !== 'candidate-older') continue;
    const key = `${c.type}|${c.localDay}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => (b.timestampMs - a.timestampMs) || (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
    list.forEach((c, i) => {
      if (i === 0) { c.action = 'keep'; c.reason = 'daily-latest'; }
      else { c.action = 'delete'; c.reason = 'older-redundant'; }
    });
  }

  const kept = candidates.filter((c) => c.action === 'keep');
  const del = candidates.filter((c) => c.action === 'delete');
  const sum = (arr) => arr.reduce((n, x) => n + (Number(x.bytes) || 0), 0);
  const byType = {};
  for (const c of candidates) {
    byType[c.type] ||= { before: 0, beforeBytes: 0, keep: 0, keepBytes: 0, delete: 0, deleteBytes: 0 };
    const t = byType[c.type];
    t.before += 1; t.beforeBytes += c.bytes;
    if (c.action === 'keep') { t.keep += 1; t.keepBytes += c.bytes; }
    else { t.delete += 1; t.deleteBytes += c.bytes; }
  }
  return {
    candidates, kept, delete: del, otherFiles, dirs, byType,
    totals: {
      candidates: candidates.length,
      candidateBytes: sum(candidates),
      keep: kept.length,
      keepBytes: sum(kept),
      delete: del.length,
      deleteBytes: sum(del),
      otherFiles: otherFiles.length,
      otherFilesBytes: sum(otherFiles),
      dirs: dirs.length,
    },
  };
}

function protectedMemory() {
  const cur = readJsonSafe(path.join(HOME, '.dsh', 'surfcore', 'characters', 'current.json'), {});
  const charDir = cur && cur.id ? path.join(HOME, '.dsh', 'surfcore', 'characters', String(cur.id)) : '';
  const files = ['memory/memory-card.json', 'memory/memory-card-full.jsonl', 'memory/memory-card-full-stats.json',
    'memory/memory-card-prompt-qq.md', 'memory/memory-card-prompt-qq-group.md', 'memory/memory-card.md'];
  const out = {};
  for (const rel of files) {
    const p = charDir ? path.join(charDir, rel) : '';
    out[rel] = p ? statSafe(p) : { exists: false, size: 0, mtimeMs: 0 };
  }
  return { charId: cur?.id || '', charDir, files: out };
}

function sameList(a, b, keys = ['name', 'bytes', 'mtimeMs']) {
  const norm = (arr) => arr.map((x) => keys.map((k) => `${k}:${x[k]}`).join('|')).sort().join('\n');
  return norm(a) === norm(b);
}

function renderMarkdown(manifest) {
  const m = manifest;
  const lines = [];
  lines.push(`# memory-card 备份裁剪 · ${m.mode === 'apply' ? '执行结果' : 'dry-run 清单'}`);
  lines.push('');
  lines.push(`- 生成时间：${m.generatedAt}`);
  lines.push(`- 备份目录：\`${m.backupDir}\``);
  lines.push(`- 时区：${m.timezone || '(unknown)'}（UTC${m.tzOffsetMin >= 0 ? '+' : ''}${m.tzOffsetMin} 分）；本地今天：${m.todayLocal}`);
  lines.push(`- 保留最近 ${m.keepDays} 个本地日（全部）：${m.recentDays.join('、')}`);
  lines.push(`- 清单/输出目录：\`${m.outDir}\``);
  lines.push(`- 脚本：\`scripts/trim-memory-card-backups.mjs\``);
  lines.push('');
  lines.push('## 一、统计');
  lines.push('');
  lines.push(`- 裁剪前：memory-card 候选 **${m.totals.candidates}** 份 / **${m.totals.candidateBytes}** bytes（${(m.totals.candidateBytes / 1024 / 1024).toFixed(1)} MB）`);
  lines.push(`- ${m.mode === 'apply' ? '实际删除' : '计划删除'}：**${m.totals.delete}** 份 / **${m.totals.deleteBytes}** bytes（${(m.totals.deleteBytes / 1024 / 1024).toFixed(1)} MB）`);
  lines.push(`- 保留：**${m.totals.keep}** 份 / **${m.totals.keepBytes}** bytes（${(m.totals.keepBytes / 1024 / 1024).toFixed(1)} MB）`);
  lines.push(`- 非 memory-card 顶层文件（不动）：${m.totals.otherFiles} 个；子目录（不动）：${m.totals.dirs} 个`);
  lines.push('');
  lines.push('| 类型 | 裁剪前 | 保留 | 删除 | 释放字节 |');
  lines.push('|---|---|---|---|---|');
  for (const [type, t] of Object.entries(m.byType)) lines.push(`| ${type} | ${t.before} | ${t.keep} | ${t.delete} | ${t.deleteBytes} |`);
  lines.push('');
  lines.push('## 二、保留原因分布');
  lines.push('');
  const reasons = {};
  for (const c of m.files.filter((x) => x.action === 'keep')) reasons[c.reason] = (reasons[c.reason] || 0) + 1;
  for (const [k, v] of Object.entries(reasons)) lines.push(`- ${k}：${v} 份`);
  lines.push('');
  lines.push('## 三、保留清单（按本地日倒序，最多展示全部保留项数）');
  lines.push('');
  lines.push('| 本地日 | 类型 | 文件 | 字节 | 原因 |');
  lines.push('|---|---|---|---|---|');
  for (const c of [...m.files.filter((x) => x.action === 'keep')].sort((a, b) => (b.localDay || '').localeCompare(a.localDay || '') || b.timestampMs - a.timestampMs || b.name.localeCompare(a.name))) {
    lines.push(`| ${c.localDay || '(无时间)'} | ${c.type} | ${c.name} | ${c.bytes} | ${c.reason} |`);
  }
  lines.push('');
  lines.push('## 四、删除清单');
  lines.push('');
  lines.push(m.mode === 'apply' ? '实际删除项见 `manifest-apply.json` / `delete-list-apply.txt`；' : '计划删除项见 `manifest-dry-run.json` / `delete-list-dry-run.txt`。');
  lines.push('');
  lines.push('## 五、受保护对象复核');
  lines.push('');
  lines.push(`- 记忆本体未变：${m.verification.memoryUnchanged ? '是' : '否（请核对）'}`);
  lines.push(`- 其他顶层备份未变：${m.verification.otherUnchanged ? '是' : '否（请核对）'}`);
  lines.push(`- 子目录未变：${m.verification.dirsUnchanged ? '是' : '否（请核对）'}`);
  lines.push(`- 删除仅限顶层 memory-card 候选：${m.verification.deleteScopeOk ? '是' : '否'}`);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function writeArtifacts(manifest) {
  fs.mkdirSync(outDir, { recursive: true });
  const suffix = manifest.mode === 'apply' ? 'apply' : 'dry-run';
  fs.writeFileSync(path.join(outDir, `manifest-${suffix}.json`), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, `manifest-${suffix}.md`), renderMarkdown(manifest));
  fs.writeFileSync(path.join(outDir, `delete-list-${suffix}.txt`),
    manifest.files.filter((x) => x.action === 'delete').map((x) => `${x.name}\t${x.bytes}\t${x.localDay}\t${x.type}`).join('\n') + (manifest.totals.delete ? '\n' : ''));
  fs.writeFileSync(path.join(outDir, `keep-list-${suffix}.txt`),
    manifest.files.filter((x) => x.action === 'keep').map((x) => `${x.name}\t${x.bytes}\t${x.localDay}\t${x.type}\t${x.reason}`).join('\n') + '\n');
}

function buildManifest(planResult, { phase, beforeMemory, beforeOther, beforeDirs, deleteResults = null, afterState = null } = {}) {
  const files = planResult.candidates.map((c) => ({
    name: c.name, type: c.type, localDay: c.localDay, timestampMs: c.timestampMs, bytes: c.bytes, mtimeMs: c.mtimeMs,
    keyNode: c.keyNode, keyReason: c.keyReason, action: c.action, reason: c.reason,
    ...(deleteResults && deleteResults.has(c.name) ? { deleted: deleteResults.get(c.name).ok, deleteError: deleteResults.get(c.name).error || '' } : {}),
  }));
  const afterMem = phase === 'apply' ? protectedMemory() : beforeMemory;
  return {
    version: 1,
    task: 'task-18 / 整改 J',
    mode,
    phase,
    generatedAt: new Date().toISOString(),
    backupDir,
    outDir,
    timezone: tz,
    tzOffsetMin,
    todayLocal: todayKey,
    keepDays,
    recentDays: recentDaysList,
    policy: `只裁顶层 memory-card-*.json 与 memory-card-full-stats-*.json：保留最近 ${keepDays} 个本地日全部 + 每个更早本地日每种类型最新 1 份 + 关键节点；其他文件/子目录/记忆本体不动。`,
    keyWordRegex: KEY_WORD_RE.source,
    totals: {
      ...planResult.totals,
      ...(afterState ? {
        candidatesAfter: afterState.candidates,
        candidateBytesAfter: afterState.candidateBytes,
        otherFilesAfter: afterState.otherFiles,
        dirsAfter: afterState.dirs,
      } : {}),
    },
    byType: planResult.byType,
    files,
    untouched: {
      otherFiles: planResult.otherFiles,
      dirs: planResult.dirs,
      ...(afterState ? { otherFilesAfter: afterState.otherFilesList, dirsAfter: afterState.dirsList } : {}),
    },
    protectedMemory: { before: beforeMemory, after: afterMem },
    verification: {
      memoryUnchanged: JSON.stringify(beforeMemory.files) === JSON.stringify(afterMem.files),
      otherUnchanged: afterState ? sameList(beforeOther, afterState.otherFilesList) : true,
      dirsUnchanged: afterState ? sameList(beforeDirs, afterState.dirsList) : true,
      deleteScopeOk: (deleteResults ? [...deleteResults.keys()].every((n) => files.some((f) => f.name === n && f.action === 'delete' && f.reason === 'older-redundant')) : true),
    },
  };
}

function scanAfter() {
  const entries = fs.readdirSync(backupDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const candidates = [];
  const otherFilesList = [];
  const dirsList = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const st = statSafe(path.join(backupDir, entry.name));
      dirsList.push({ name: entry.name, bytes: st.size, mtimeMs: st.mtimeMs });
      continue;
    }
    const c = classifyEntry(entry);
    if (c) { candidates.push(c); continue; }
    if (entry.isFile() || entry.isSymbolicLink()) {
      const st = statSafe(path.join(backupDir, entry.name));
      otherFilesList.push({ name: entry.name, bytes: st.size, mtimeMs: st.mtimeMs });
    }
  }
  return {
    candidates: candidates.length,
    candidateBytes: candidates.reduce((n, c) => n + c.bytes, 0),
    otherFiles: otherFilesList.length,
    otherFilesList,
    dirs: dirsList.length,
    dirsList,
  };
}

// ── 主流程 ─────────────────────────────────────────────────────
const planResult = plan();
const beforeMemory = protectedMemory();
const beforeOther = planResult.otherFiles;
const beforeDirs = planResult.dirs;
const baseManifest = buildManifest(planResult, { phase: mode === 'apply' ? 'planned' : 'dry-run', beforeMemory, beforeOther, beforeDirs });
writeArtifacts(baseManifest);

const summary = {
  mode,
  backupDir,
  outDir,
  todayLocal: todayKey,
  recentDays: recentDaysList,
  candidates: planResult.totals.candidates,
  candidateBytes: planResult.totals.candidateBytes,
  keep: planResult.totals.keep,
  keepBytes: planResult.totals.keepBytes,
  delete: planResult.totals.delete,
  deleteBytes: planResult.totals.deleteBytes,
  otherFiles: planResult.totals.otherFiles,
  dirs: planResult.totals.dirs,
  manifest: path.join(outDir, `manifest-${mode === 'apply' ? 'apply' : 'dry-run'}.json`),
  deleteList: path.join(outDir, `delete-list-${mode === 'apply' ? 'apply' : 'dry-run'}.txt`),
};

if (mode === 'dry-run') {
  if (has('--json')) console.log(JSON.stringify({ ...summary, dryRun: true }, null, 2));
  else {
    console.log(`[trim-memory-backups] dry-run ${backupDir}`);
    console.log(`  候选 ${summary.candidates} 份 / ${(summary.candidateBytes / 1024 / 1024).toFixed(1)} MB；保留 ${summary.keep} 份 / ${(summary.keepBytes / 1024 / 1024).toFixed(1)} MB；计划删除 ${summary.delete} 份 / ${(summary.deleteBytes / 1024 / 1024).toFixed(1)} MB`);
    console.log(`  最近 ${keepDays} 个本地日（全部保留）：${recentDaysList.join('、')}；其他顶层文件 ${summary.otherFiles} 个、子目录 ${summary.dirs} 个不动`);
    console.log(`  清单：${summary.manifest}`);
    console.log(`  下一步：确认后 node scripts/trim-memory-card-backups.mjs --apply --yes --out-dir ${outDir}`);
  }
  process.exit(0);
}

// ── apply ──────────────────────────────────────────────────────
// 安全断言：只允许删除计划内的 older-redundant 顶层文件
const delList = planResult.delete;
for (const c of delList) {
  if (c.action !== 'delete' || c.reason !== 'older-redundant') throw new Error(`内部安全断言失败：${c.name} 不是 older-redundant`);
  if (path.basename(c.name) !== c.name || c.name.includes('/') || c.name.includes('\\')) throw new Error(`非法文件名：${c.name}`);
  if (recentDays.has(c.localDay)) throw new Error(`内部安全断言失败：${c.name} 在最近 ${keepDays} 天内`);
  if (c.keyNode) throw new Error(`内部安全断言失败：${c.name} 是 key node`);
}

const deleteResults = new Map();
let deletedOk = 0;
let deletedErr = 0;
for (const c of delList) {
  const full = path.join(backupDir, c.name);
  try {
    const st = fs.lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error('不是普通文件');
    if (path.dirname(path.resolve(full)) !== backupDir) throw new Error('路径越界');
    fs.unlinkSync(full);
    deleteResults.set(c.name, { ok: true });
    deletedOk += 1;
  } catch (error) {
    deleteResults.set(c.name, { ok: false, error: String(error?.message ?? error) });
    deletedErr += 1;
    console.error(`删除失败 ${c.name}: ${error?.message ?? error}`);
  }
}

const afterState = scanAfter();
const applyManifest = buildManifest(planResult, {
  phase: 'applied',
  beforeMemory,
  beforeOther,
  beforeDirs,
  deleteResults,
  afterState,
});
applyManifest.actual = { deletedOk, deletedErr, finishedAt: new Date().toISOString() };
writeArtifacts(applyManifest);

const out = {
  ...summary,
  actualDeleted: deletedOk,
  failedDeletes: deletedErr,
  candidatesAfter: afterState.candidates,
  candidateBytesAfter: afterState.candidateBytes,
  manifest: path.join(outDir, 'manifest-apply.json'),
  deleteList: path.join(outDir, 'delete-list-apply.txt'),
  verification: applyManifest.verification,
};
if (has('--json')) console.log(JSON.stringify({ ...out, applied: true }, null, 2));
else {
  console.log(`[trim-memory-backups] apply ${backupDir}`);
  console.log(`  实际删除 ${deletedOk} 份 / ${(planResult.totals.deleteBytes / 1024 / 1024).toFixed(1)} MB；失败 ${deletedErr}`);
  console.log(`  剩余候选 ${afterState.candidates} 份 / ${(afterState.candidateBytes / 1024 / 1024).toFixed(1)} MB；保留清单见 ${path.join(outDir, 'keep-list-apply.txt')}`);
  console.log(`  受保护复核：记忆本体未变=${applyManifest.verification.memoryUnchanged}；其他顶层备份未变=${applyManifest.verification.otherUnchanged}；子目录未变=${applyManifest.verification.dirsUnchanged}；删除范围合规=${applyManifest.verification.deleteScopeOk}`);
  console.log(`  清单：${path.join(outDir, 'manifest-apply.json')}`);
}
process.exit(deletedErr ? 1 : 0);
