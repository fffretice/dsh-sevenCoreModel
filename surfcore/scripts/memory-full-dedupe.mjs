#!/usr/bin/env node
/**
 * 全量记忆归档（memory-card-full.jsonl）重复行 dry-run / 安全去重（2026-12-15，task-26）
 *
 * 背景（12-14 记忆审计 + 12-15 dry-run）：
 *   · 全量归档是 append-only JSONL；同一条记录可能被重复 archive，或因 bridge evict hook
 *     把已经归档过的记录再追加一行 `evictedAt` 双胞胎。
 *   · 重复行里 `text / title / createdAt / source / speaker / conversationKey` 等**内容字段全部一致**，
 *     差异只在 archivedAt/evictedAt/status/... 等元数据与少量 botReply/media 等补充字段。
 *
 * 安全策略（默认 --policy merge）：
 *   1) 同 id 组内保留「非 evicted」行；没有非 evicted 才在 evicted 行里选；
 *   2) 非 evicted 中保留 archivedAt 最新的一行（相同时保留首行）；evicted 中保留 evictedAt 最新；
 *      即：非 evicted > 最新 archivedAt > 首行。
 *   3) 以保留行为基线，把被删行里**独占的非空字段**补进来（只补空位，不覆盖基线）：
 *      botReply / media / status / statusSource / originKind / tags(并集) / importanceReasons(并集) /
 *      importance(取大) / isInitial(或) 等；archivedAt、evictedAt、lastSeenAt、recallCount、
 *      clarity、decaySteps 等冲突元数据保留基线（不合成）。
 *   4) 若同 id 组的**内容字段**不一致（text/title/createdAt/source/speaker/conversationKey/
 *      groupId/isSelf/private 等），整组不自动去重（保留全部行并报告），绝不丢内容。
 *   5) 非法 JSON / 空行原样保留；绝不删除无法解析的行。
 *
 * 安全默认：
 *   · 默认 dry-run（只读、只打印/可选写报告），不写任何文件；
 *   · --apply 必须同时给 --yes；改前备份 full.jsonl + stats，写 manifest（含前后 hash/决策/回滚路径）；
 *   · --rollback <manifest> 可回滚（校验备份 hash 与当前文件仍是 apply 后状态，否则拒绝；--yes 可选）；
 *   · --policy winner 可改为严格保留原始保留行（不补字段；manifest 会报告会丢哪些字段）。
 *
 * 用法：
 *   node scripts/memory-full-dedupe.mjs [--file PATH] [--stats PATH] [--policy merge|winner]
 *        [--backup-dir DIR] [--manifest PATH] [--json]
 *   node scripts/memory-full-dedupe.mjs --apply --yes [--manifest PATH]
 *   node scripts/memory-full-dedupe.mjs --rollback MANIFEST
 *
 *   默认目标 = 当前角色 memory-card-full.jsonl；--file 可指向 /tmp 副本/夹具。
 *   本脚本不修改生产之外的任何文件；apply 只写目标 jsonl、stats、备份文件与 manifest。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = process.env.HOME || os.homedir();
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh');
const TOOL = 'memory-full-dedupe';
const VERSION = 1;
const KEEP_RULE = 'non-evicted > latest archivedAt > first line';
const CONTENT_FIELDS = [
  'text', 'title', 'detail', 'createdAt', 'source', 'speaker', 'conversationKey',
  'groupId', 'isSelf', 'private', 'scope', 'platform', 'sourceId',
];
// 被删行独占的非空字段 → 补进保留行（只补空位；冲突不覆盖）。
const FILL_FIELDS = [
  'botReply', 'originKind', 'status', 'statusSource', 'verifiedAt',
  'refRecordId', 'supersededBy', 'supersededAt', 'topicKey', 'stance', 'conflictWith',
  'detail', 'title', 'text',
];
const ARRAY_UNION_FIELDS = ['tags', 'importanceReasons'];
// 冲突字段（保留基线，不做合成/覆盖；winner-only 会报告损失）。
const CONFLICT_FIELDS = ['archivedAt', 'evictedAt', 'fullArchivedAt', 'lastSeenAt', 'recallCount', 'clarity', 'decaySteps', 'initialTier', 'initialProbability', 'isInitial', 'importance', 'tags', 'media', 'botReply', 'status', 'statusSource', 'originKind'];
// winner-only 会丢的“数据字段”（不含 archivedAt/evictedAt 这类去重本身要清理的元数据）。
const DATA_FIELDS = ['botReply', 'media', 'originKind', 'status', 'statusSource', 'verifiedAt', 'refRecordId', 'supersededBy', 'supersededAt', 'topicKey', 'stance', 'conflictWith', 'detail', 'title', 'text', 'tags', 'importanceReasons', 'importance', 'isInitial'];

function usage() {
  console.log(`用法：
  node scripts/memory-full-dedupe.mjs [--file PATH] [--stats PATH] [--backup-dir DIR]
       [--policy merge|winner] [--manifest PATH] [--json]           # 默认 dry-run
  node scripts/memory-full-dedupe.mjs --apply --yes [--manifest PATH]
  node scripts/memory-full-dedupe.mjs --rollback MANIFEST [--yes]

默认目标：当前角色 memory-card-full.jsonl（--file 可指向 /tmp 副本或夹具）。
--apply 必须带 --yes；不加 = 拒绝且不写任何文件。--rollback 可带 --yes（可选）。`);
}

function parseArgs(argv) {
  const out = { apply: false, yes: false, json: false, policy: 'merge', file: '', stats: '', backupDir: '', manifest: '', rollback: '', help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => { const v = argv[i + 1]; i += 1; return v ?? ''; };
    if (a === '--apply') out.apply = true;
    else if (a === '--yes') out.yes = true;
    else if (a === '--json') out.json = true;
    else if (a === '--dry-run') { /* 默认就是 dry-run；显式接受 */ }
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--file') out.file = next();
    else if (a === '--stats') out.stats = next();
    else if (a === '--backup-dir') out.backupDir = next();
    else if (a === '--manifest') out.manifest = next();
    else if (a === '--rollback') {
      const v = argv[i + 1];
      if (v && !String(v).startsWith('--')) { out.rollback = v; i += 1; } else out.rollback = true;
    }
    else if (a === '--policy') out.policy = next();
    else throw new Error(`未知参数：${a}`);
  }
  if (!['merge', 'winner'].includes(out.policy)) throw new Error(`--policy 只支持 merge / winner，收到：${out.policy}`);
  return out;
}

function fmtBytes(n) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}
function sha256Text(text) { return crypto.createHash('sha256').update(text).digest('hex'); }
function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
function writeTextAtomic(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}
function writeJsonAtomic(file, obj) { writeTextAtomic(file, `${JSON.stringify(obj, null, 2)}\n`); }
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function isPlainObject(v) { return Boolean(v) && typeof v === 'object' && !Array.isArray(v); }
function isEmpty(v) {
  if (v === null || v === undefined) return true;
  if (typeof v === 'string') return v.trim() === '';
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'object') return Object.keys(v).length === 0;
  return false;
}
function canonical(v) { return JSON.stringify(v ?? null); }
function tsOf(v) { const t = Date.parse(String(v ?? '')); return Number.isFinite(t) ? t : -Infinity; }
function clip(s, n = 120) { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; }
function sectionOf(record) {
  if (record.platform === 'pet') return 'pet';
  if (Array.isArray(record.tags) && record.tags.includes('owner')) return 'owner';
  if (record.platform === 'bili') return 'bili';
  if (record.platform === 'qq') return 'qq';
  return 'other';
}

function resolveDefaultTargets() {
  const current = path.join(DSH_HOME, 'surfcore', 'characters', 'current.json');
  let charDir = path.join(DSH_HOME, 'surfcore', 'characters', 'char-example');
  try {
    const cur = JSON.parse(fs.readFileSync(current, 'utf8'));
    if (cur && cur.dir) charDir = String(cur.dir);
  } catch {}
  return { charDir, file: path.join(charDir, 'memory', 'memory-card-full.jsonl') };
}

function groupWinner(variants) {
  const nonEv = variants.filter((v) => isEmpty(v.record.evictedAt));
  const pool = nonEv.length ? nonEv : variants;
  const stamp = (v) => tsOf(nonEv.length ? v.record.archivedAt : v.record.evictedAt);
  // 非 evicted > 最新 archivedAt/evictedAt > 首行（同时间取行号小）
  return [...pool].sort((a, b) => (stamp(b) - stamp(a)) || (a.index - b.index))[0];
}

function contentIdentity(variants) {
  for (const f of CONTENT_FIELDS) {
    const first = canonical(variants[0].record[f]);
    if (variants.some((v) => canonical(v.record[f]) !== first)) return { identical: false, field: f };
  }
  return { identical: true, field: '' };
}

function mergeMissingInto(base, variants, stats) {
  const out = { ...base };
  let changed = false;
  // 先填充缺失标量/数组；按 archivedAt 新→旧（非 evicted 优先）处理，避免旧值抢位。
  const ordered = [...variants].sort((a, b) => {
    const ea = isEmpty(a.record.evictedAt) ? 0 : 1;
    const eb = isEmpty(b.record.evictedAt) ? 0 : 1;
    const ta = tsOf(a.record.archivedAt ?? a.record.evictedAt);
    const tb = tsOf(b.record.archivedAt ?? b.record.evictedAt);
    return (ea - eb) || (tb - ta) || (b.index - a.index);
  });
  for (const v of ordered) {
    const o = v.record;
    for (const f of FILL_FIELDS) {
      if (isEmpty(out[f]) && !isEmpty(o[f])) {
        out[f] = o[f];
        stats.mergedFields[f] = (stats.mergedFields[f] || 0) + 1;
        changed = true;
      } else if (!isEmpty(out[f]) && !isEmpty(o[f]) && canonical(out[f]) !== canonical(o[f])) {
        // 冲突：保留基线；记录（botReply/status 等一般不会冲突；media/标签由下方并集处理）。
        if (!ARRAY_UNION_FIELDS.includes(f) && f !== 'media') {
          stats.mergeConflicts[f] = (stats.mergeConflicts[f] || 0) + 1;
        }
      }
    }
    for (const f of ARRAY_UNION_FIELDS) {
      if (!Array.isArray(o[f])) continue;
      const cur = Array.isArray(out[f]) ? [...out[f]] : [];
      const extra = o[f].filter((x) => !cur.includes(x));
      if (extra.length) {
        out[f] = [...cur, ...extra];
        stats.mergedFields[f] = (stats.mergedFields[f] || 0) + 1;
        changed = true;
      }
    }
    if (isPlainObject(out.media) && isPlainObject(o.media)) {
      // 不合并对象形态（当前 media 是数组或 null）；保守跳过
    } else if (isEmpty(out.media) && !isEmpty(o.media)) {
      out.media = o.media;
      stats.mergedFields.media = (stats.mergedFields.media || 0) + 1;
      changed = true;
    }
    if (typeof o.importance === 'number' && o.importance > (Number(out.importance) || 0)) {
      out.importance = o.importance;
      stats.mergedFields.importance = (stats.mergedFields.importance || 0) + 1;
      changed = true;
    }
    if (o.isInitial === true && out.isInitial !== true) {
      out.isInitial = true;
      stats.mergedFields.isInitial = (stats.mergedFields.isInitial || 0) + 1;
      changed = true;
    }
  }
  return { record: out, changed };
}

function winnerOnlyLoss(base, variants) {
  const loss = {};
  const recordLoss = (f) => { loss[f] = (loss[f] || 0) + 1; };
  for (const v of variants) {
    const o = v.record;
    for (const f of DATA_FIELDS) {
      if (isEmpty(o[f])) continue;
      if (f === 'tags' || f === 'importanceReasons') {
        const cur = Array.isArray(base[f]) ? base[f] : [];
        if (o[f].some((x) => !cur.includes(x))) recordLoss(f);
      } else if (f === 'importance') {
        if (Number(o[f]) > (Number(base[f]) || 0)) recordLoss(f);
      } else if (typeof o[f] === 'boolean') {
        if (o[f] === true && base[f] !== true) recordLoss(f);
      } else if (canonical(base[f]) !== canonical(o[f])) {
        recordLoss(f);
      }
    }
  }
  return loss;
}

function buildOutputStats(records) {
  const counts = { owner: 0, bili: 0, qq: 0, other: 0, pet: 0 };
  let chars = 0;
  for (const r of records) {
    chars += String(r.text ?? '').length;
    const sec = sectionOf(r);
    counts[sec] = (counts[sec] || 0) + 1;
  }
  return { records: records.length, chars, counts };
}

/** 解析 + 规划；返回完整 plan（含 outputText / decisions）。不写任何文件。 */
function buildPlan(file, policy, statsPath = '') {
  const raw = fs.readFileSync(file, 'utf8');
  const trailingNewline = raw.endsWith('\n');
  const rawLines = raw.split('\n');
  if (trailingNewline) rawLines.pop();
  const physicalLines = rawLines.length;
  const entries = [];
  let blankLines = 0;
  let invalidLines = 0;
  const groups = new Map();
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (!line.trim()) { blankLines += 1; entries.push({ index: i, line, kind: 'blank' }); continue; }
    let record;
    try { record = JSON.parse(line); } catch { record = null; }
    if (!record || typeof record !== 'object' || !String(record.id ?? '').trim()) {
      invalidLines += 1;
      entries.push({ index: i, line, kind: 'invalid' });
      continue;
    }
    const entry = { index: i, line, record, id: String(record.id) };
    entries.push(entry);
    if (!groups.has(entry.id)) groups.set(entry.id, []);
    groups.get(entry.id).push(entry);
  }
  const counts = {
    physicalLines, blankLines, invalidLines,
    validLines: entries.filter((e) => e.record).length,
    uniqueIds: groups.size,
    duplicateIds: 0, duplicateLines: 0, duplicateGroupSizes: {},
    duplicateGroups: 0,
    exactDuplicateLines: 0,
    evictedLines: 0, evictedIds: 0, evictedGroups: 0,
    evictedTwinGroups: 0, evictedOnlyGroups: 0, evictedTwinExtraLines: 0,
    archivedAtTwiceGroups: 0, nonEvDuplicateGroups: 0, nonEvDuplicateExtraLines: 0,
    contentConflictGroups: 0,
  };
  const outEntry = new Map(); // index -> output line
  const droppedIndexes = new Set();
  const decisions = [];
  const contentConflicts = [];
  const mergeStats = { mergedLines: 0, mergedFields: {}, mergeConflicts: {} };
  const lossStats = {};
  const samples = { archivedTwice: null, evictedTwin: null, triple: null, exact: null, contentConflict: null };

  for (const [id, variants] of groups) {
    const evicted = variants.filter((v) => !isEmpty(v.record.evictedAt));
    if (evicted.length) {
      counts.evictedGroups += 1;
      counts.evictedLines += evicted.length;
      counts.evictedIds += 1;
    }
    if (variants.length <= 1) { outEntry.set(variants[0].index, variants[0].line); continue; }
    counts.duplicateIds += 1;
    counts.duplicateGroups += 1;
    counts.duplicateLines += variants.length - 1;
    counts.duplicateGroupSizes[String(variants.length)] = (counts.duplicateGroupSizes[String(variants.length)] || 0) + 1;

    const rawUniq = new Set(variants.map((v) => v.line));
    counts.exactDuplicateLines += variants.length - rawUniq.size;
    if (!samples.exact && rawUniq.size < variants.length) samples.exact = { id, lines: variants.map((v) => v.index + 1), bytes: variants[0].line.length };

    const nonEv = variants.filter((v) => isEmpty(v.record.evictedAt));
    if (nonEv.length >= 2) {
      counts.archivedAtTwiceGroups += 1;
      counts.nonEvDuplicateGroups += 1;
      counts.nonEvDuplicateExtraLines += nonEv.length - 1;
      if (!samples.archivedTwice) {
        const sorted = [...nonEv].sort((a, b) => tsOf(a.record.archivedAt) - tsOf(b.record.archivedAt));
        samples.archivedTwice = {
          id,
          lines: sorted.map((v) => ({ line: v.index + 1, archivedAt: v.record.archivedAt || null })),
          keptLine: null,
        };
      }
    }
    if (evicted.length) {
      if (nonEv.length) { counts.evictedTwinGroups += 1; counts.evictedTwinExtraLines += evicted.length; }
      else counts.evictedOnlyGroups += 1;
      if (!samples.evictedTwin && nonEv.length) {
        samples.evictedTwin = {
          id,
          evictedLines: evicted.map((v) => ({ line: v.index + 1, evictedAt: v.record.evictedAt || null, fullArchivedAt: v.record.fullArchivedAt || null })),
          nonEvictedLines: nonEv.map((v) => ({ line: v.index + 1, archivedAt: v.record.archivedAt || null })),
        };
      }
      if (variants.length >= 3 && !samples.triple) samples.triple = { id, lines: variants.map((v) => ({ line: v.index + 1, archivedAt: v.record.archivedAt || null, evictedAt: v.record.evictedAt || null })) };
    }

    const identity = contentIdentity(variants);
    if (!identity.identical) {
      counts.contentConflictGroups += 1;
      contentConflicts.push({ id, field: identity.field, lines: variants.map((v) => v.index + 1) });
      if (!samples.contentConflict) samples.contentConflict = { id, field: identity.field, lines: variants.map((v) => v.index + 1) };
      for (const v of variants) outEntry.set(v.index, v.line); // 整组保留，绝不丢内容
      continue;
    }

    const winner = groupWinner(variants);
    const dropped = variants.filter((v) => v.index !== winner.index);
    for (const v of dropped) droppedIndexes.add(v.index);
    let outputLine = winner.line;
    let mergedFields = [];
    if (policy === 'merge') {
      const m = mergeMissingInto(winner.record, dropped, mergeStats);
      if (m.changed) {
        outputLine = JSON.stringify(m.record);
        mergedFields = [];
        // 逐字段判断该组是否发生填充（简单：对比输出与 winner 的 JSON 差异）
        for (const k of new Set([...Object.keys(winner.record), ...Object.keys(m.record)])) {
          if (canonical(winner.record[k]) !== canonical(m.record[k])) mergedFields.push(k);
        }
        mergeStats.mergedLines += 1;
      }
    }
    const loss = winnerOnlyLoss(winner.record, dropped);
    for (const [f, n] of Object.entries(loss)) lossStats[f] = (lossStats[f] || 0) + n;
    outEntry.set(winner.index, outputLine);
    decisions.push({
      id,
      text: clip(winner.record.text, 80),
      keptLine: winner.index + 1,
      keptKind: isEmpty(winner.record.evictedAt) ? 'archived' : 'evicted',
      keptArchivedAt: winner.record.archivedAt || null,
      keptEvictedAt: winner.record.evictedAt || null,
      droppedLines: dropped.map((v) => v.index + 1),
      droppedKinds: dropped.map((v) => (isEmpty(v.record.evictedAt) ? 'archived' : 'evicted')),
      groupSize: variants.length,
      mergedFields,
      winnerOnlyLoss: loss,
    });
    if (samples.archivedTwice && samples.archivedTwice.id === id) samples.archivedTwice.keptLine = winner.index + 1;
    if (samples.evictedTwin && samples.evictedTwin.id === id) samples.evictedTwin.keptLine = winner.index + 1;
  }

  const outputLines = [];
  const outputRecords = [];
  let keptValid = 0;
  for (const e of entries) {
    if (droppedIndexes.has(e.index)) continue;
    const line = outEntry.has(e.index) ? outEntry.get(e.index) : e.line;
    outputLines.push(line);
    if (e.record) {
      const rec = outEntry.has(e.index) && outEntry.get(e.index) !== e.line ? JSON.parse(line) : e.record;
      outputRecords.push(rec);
      keptValid += 1;
    } else if (e.kind === 'invalid') {
      // invalid line preserved as raw text; not counted as record
    }
  }
  const outputText = `${outputLines.join('\n')}${trailingNewline ? '\n' : ''}`;
  const afterStats = buildOutputStats(outputRecords);
  const afterBytes = Buffer.byteLength(outputText, 'utf8');
  counts.droppedLines = droppedIndexes.size;
  counts.keptLines = outputLines.length;
  const beforeStats = readJson(statsPath || path.join(path.dirname(file), path.basename(file).replace(/\.jsonl$/i, '-stats.json'))) || null;
  return {
    file, raw, rawLines, outputLines, outputText, outputRecords,
    counts, decisions, contentConflicts, mergeStats, lossStats, samples,
    before: { physicalLines, bytes: Buffer.byteLength(raw, 'utf8'), sha256: sha256Text(raw), stats: beforeStats },
    after: { lines: outputLines.length, bytes: afterBytes, chars: afterStats.chars, counts: afterStats.counts, records: afterStats.records, sha256: sha256Text(outputText) },
    keptValid,
    trailingNewline,
  };
}

function makeStats(oldStats, plan, meta) {
  const after = plan.after;
  const base = {
    version: oldStats?.version ?? 2,
    kind: 'full',
    createdAt: oldStats?.createdAt ?? new Date().toISOString(),
    lastArchiveAt: oldStats?.lastArchiveAt ?? null,
    lastMigratedAt: oldStats?.lastMigratedAt ?? null,
  };
  const dedupeEntry = {
    at: meta.at,
    keep: meta.policy === 'merge' ? 'non-evicted > latest archivedAt > first line; merge missing fields' : 'non-evicted > latest archivedAt > first line',
    fromLines: plan.before.physicalLines,
    fromBytes: plan.before.bytes,
    keptLines: after.lines,
    keptBytes: after.bytes,
    droppedLines: plan.counts.droppedLines,
    backup: meta.backupFile,
    manifest: meta.manifestPath,
  };
  const history = [...(Array.isArray(oldStats?.dedupeHistory) ? oldStats.dedupeHistory : []), ...(oldStats?.dedupe ? [oldStats.dedupe] : [])];
  return {
    ...(oldStats || {}),
    ...base,
    updatedAt: meta.at,
    records: after.records,
    chars: after.chars,
    bytes: after.bytes,
    counts: { ...(oldStats?.counts || {}), ...after.counts },
    ...(history.length ? { dedupeHistory: history } : {}),
    dedupe: dedupeEntry,
  };
}

function reportSummary(plan, opts) {
  return {
    tool: TOOL, version: VERSION, at: new Date().toISOString(), mode: opts.mode, policy: opts.policy,
    file: plan.file, statsPath: opts.statsPath,
    before: plan.before,
    counts: plan.counts,
    policyResult: {
      keepRule: KEEP_RULE,
      mergedLines: plan.mergeStats.mergedLines,
      mergedFields: plan.mergeStats.mergedFields,
      mergeConflicts: plan.mergeStats.mergeConflicts,
      winnerOnlyWouldLose: plan.lossStats,
      contentConflicts: plan.contentConflicts,
    },
    projection: {
      lines: plan.after.lines,
      bytes: plan.after.bytes,
      records: plan.after.records,
      chars: plan.after.chars,
      counts: plan.after.counts,
      delta: {
        lines: plan.after.lines - plan.before.physicalLines,
        bytes: plan.after.bytes - plan.before.bytes,
        records: plan.after.records - (plan.before.stats?.records ?? NaN),
        chars: plan.after.chars - (plan.before.stats?.chars ?? NaN),
      },
    },
    samples: plan.samples,
  };
}

function printHuman(report, plan) {
  const c = report.counts;
  console.log(`# ${TOOL}（${report.mode}${report.mode === 'dry-run' ? '' : ` / policy=${report.policy}`}）`);
  console.log(`文件：${report.file}`);
  console.log(`大小：${fmtBytes(report.before.bytes)}  行数 ${c.physicalLines}（有效 ${c.validLines} / 空行 ${c.blankLines} / 坏行 ${c.invalidLines}）`);
  console.log(`唯一 id ${c.uniqueIds}  同 id 多行 ${c.duplicateIds} 组 / 多出 ${c.duplicateLines} 行（组大小：${JSON.stringify(c.duplicateGroupSizes)}）`);
  console.log(`完全同行 ${c.exactDuplicateLines} 行；evicted 行 ${c.evictedLines}（${c.evictedIds} 个 id：有非 evicted 双胞胎 ${c.evictedTwinGroups} 组，纯 evicted ${c.evictedOnlyGroups} 组）`);
  console.log(`archivedAt 两次以上（非 evicted 重复）${c.archivedAtTwiceGroups} 组 / 多出 ${c.nonEvDuplicateExtraLines} 行；内容冲突组 ${c.contentConflictGroups}（保留不删）`);
  if (report.mode !== 'rollback') {
    console.log(`保留规则：${KEEP_RULE}；实际删除 ${c.droppedLines} 行，保留 ${c.keptLines} 行`);
    console.log(`补字段（${{ merge: 'merge', winner: 'winner' }[report.policy] || report.policy}）：mergedLines ${report.policyResult.mergedLines}；字段 ${JSON.stringify(report.policyResult.mergedFields)}；冲突 ${JSON.stringify(report.policyResult.mergeConflicts)}`);
    console.log(`winner-only 会丢：${JSON.stringify(report.policyResult.winnerOnlyWouldLose)}`);
    console.log(`去重后：lines ${report.projection.lines} / bytes ${fmtBytes(report.projection.bytes)} / stats.records ${report.projection.records} / chars ${report.projection.chars} / counts ${JSON.stringify(report.projection.counts)}`);
    console.log(`变化：lines ${report.projection.delta.lines} / bytes ${fmtBytes(report.projection.delta.bytes)} / records ${report.projection.delta.records} / chars ${report.projection.delta.chars}`);
  }
}

async function runDryOrApply(opts) {
  if (!opts.file) {
    const def = resolveDefaultTargets();
    opts.file = def.file;
  }
  opts.file = path.resolve(opts.file);
  if (!fs.existsSync(opts.file)) throw new Error(`归档不存在：${opts.file}`);
  opts.statsPath = path.resolve(opts.stats || opts.file.replace(/\.jsonl$/i, '-stats.json'));
  if (opts.apply && !opts.yes) {
    throw new Error('--apply 必须同时加 --yes（不会写任何文件）');
  }
  const plan = buildPlan(opts.file, opts.policy, opts.statsPath);
  const mode = opts.apply ? 'apply' : 'dry-run';
  const report = reportSummary(plan, { mode, policy: opts.policy, statsPath: opts.statsPath });
  if (opts.manifest) report.manifestPath = path.resolve(opts.manifest);

  if (!opts.apply) {
    if (opts.manifest) writeJsonAtomic(path.resolve(opts.manifest), { ...report, samples: plan.samples });
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else {
      printHuman(report, plan);
      console.log('dry-run：不写任何文件。加 --apply --yes 执行（会先备份 full.jsonl + stats，并写 manifest）。');
    }
    return report;
  }

  // ── apply ──────────────────────────────────────────────────────────────
  const now = new Date().toISOString();
  const stamp = now.replace(/[:.]/g, '-');
  const backupDir = path.resolve(opts.backupDir || path.join(path.dirname(opts.file), 'backups'));
  fs.mkdirSync(backupDir, { recursive: true });
  const backupFile = path.join(backupDir, `${path.basename(opts.file)}.bak-dedupe-${stamp}`);
  const statsExistedBefore = fs.existsSync(opts.statsPath);
  const backupStats = statsExistedBefore ? path.join(backupDir, `${path.basename(opts.statsPath)}.bak-dedupe-${stamp}`) : '';
  const manifestPath = path.resolve(opts.manifest || path.join(backupDir, `memory-full-dedupe-${stamp}.manifest.json`));

  // 备份（先备份，后替换）；校验备份字节/hash 与原文件一致
  const beforeSha = sha256File(opts.file);
  const beforeBytes = fs.statSync(opts.file).size;
  fs.copyFileSync(opts.file, backupFile);
  fs.chmodSync(backupFile, 0o600);
  if (fs.statSync(backupFile).size !== beforeBytes || sha256File(backupFile) !== beforeSha) {
    throw new Error('备份校验失败（大小/hash 不一致），未替换原文件');
  }
  let statsBackupMeta = null;
  const beforeStatsRaw = statsExistedBefore ? fs.readFileSync(opts.statsPath, 'utf8') : null;
  if (statsExistedBefore) {
    fs.copyFileSync(opts.statsPath, backupStats);
    fs.chmodSync(backupStats, 0o600);
    const statsSha = sha256Text(beforeStatsRaw);
    if (sha256File(backupStats) !== statsSha) throw new Error('stats 备份校验失败，未替换原文件');
    statsBackupMeta = { file: backupStats, sha256: statsSha, bytes: Buffer.byteLength(beforeStatsRaw, 'utf8') };
  }

  const manifest = {
    tool: TOOL, version: VERSION, at: now, mode: 'apply', policy: opts.policy, keepRule: KEEP_RULE,
    file: opts.file, statsPath: opts.statsPath,
    backup: {
      dir: backupDir,
      file: backupFile, sha256: beforeSha, bytes: beforeBytes,
      stats: statsBackupMeta,
      statsExistedBefore,
    },
    before: { ...plan.before, sha256: beforeSha },
    after: { ...plan.after },
    counts: plan.counts,
    policyResult: {
      keepRule: KEEP_RULE,
      mergedLines: plan.mergeStats.mergedLines,
      mergedFields: plan.mergeStats.mergedFields,
      mergeConflicts: plan.mergeStats.mergeConflicts,
      winnerOnlyWouldLose: plan.lossStats,
      contentConflicts: plan.contentConflicts,
    },
    checks: {
      linesAfter: plan.after.lines,
      uniqueIdsBefore: plan.counts.uniqueIds,
      droppedLines: plan.counts.droppedLines,
      contentConflictsKept: plan.counts.contentConflictGroups,
      sha256Before: beforeSha,
      sha256After: plan.after.sha256,
    },
    decisions: plan.decisions,
    manifestPath,
    rollbackCommand: `node scripts/memory-full-dedupe.mjs --rollback ${manifestPath}`,
  };
  // 先写 manifest（即使随后替换失败，也能凭 backup 回滚）。
  writeJsonAtomic(manifestPath, manifest);

  const tmpFile = `${opts.file}.dedupe-${process.pid}.${Date.now()}.tmp`;
  let replaced = false;
  try {
    fs.writeFileSync(tmpFile, plan.outputText, { encoding: 'utf8', mode: 0o600 });
    if (sha256File(tmpFile) !== plan.after.sha256) throw new Error('去重临时文件 hash 不一致，未替换');
    const oldMode = fs.statSync(opts.file).mode & 0o777;
    fs.chmodSync(tmpFile, oldMode || 0o600);
    fs.renameSync(tmpFile, opts.file);
    replaced = true;
    if (sha256File(opts.file) !== plan.after.sha256) throw new Error('替换后 hash 不一致，尝试回滚');
    const newStats = makeStats(plan.before.stats, plan, {
      at: now, policy: opts.policy, backupFile, manifestPath,
    });
    writeJsonAtomic(opts.statsPath, newStats);
    // 回读 stats 校验
    const readBack = readJson(opts.statsPath);
    if (!readBack || readBack.records !== plan.after.records || readBack.bytes !== plan.after.bytes) {
      throw new Error('stats 回读校验失败，尝试回滚');
    }
    const appliedAt = new Date().toISOString();
    manifest.appliedAt = appliedAt;
    manifest.after.stats = { records: newStats.records, chars: newStats.chars, bytes: newStats.bytes, counts: newStats.counts };
    manifest.checks.verifiedAfterApply = true;
    writeJsonAtomic(manifestPath, manifest);
    report.mode = 'apply';
    report.manifestPath = manifestPath;
    report.backup = manifest.backup;
    report.after = { ...plan.after, stats: manifest.after.stats };
    report.checks = manifest.checks;
    report.appliedAt = appliedAt;
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else {
      printHuman(report, plan);
      console.log(`已备份：${backupFile}${backupStats ? `；${backupStats}` : ''}`);
      console.log(`manifest：${manifestPath}`);
      console.log(`回滚：node scripts/memory-full-dedupe.mjs --rollback ${manifestPath}`);
      console.log('apply 完成。');
    }
    return report;
  } catch (e) {
    // 自愈：替换/校验失败时用备份恢复，避免半截状态。
    try { if (fs.existsSync(tmpFile)) fs.rmSync(tmpFile, { force: true }); } catch {}
    if (replaced) {
      try {
        fs.copyFileSync(backupFile, opts.file);
        if (statsBackupMeta) fs.copyFileSync(backupStats, opts.statsPath);
      } catch {}
    }
    throw e;
  }
}

function runRollback(opts) {
  if (!opts.rollback) throw new Error('--rollback 需要 manifest 路径');
  const rollbackTarget = opts.rollback === true ? opts.manifest : opts.rollback;
  if (!rollbackTarget) throw new Error('--rollback 需要 manifest 路径（或配 --manifest 路径）');
  const manifestPath = path.resolve(rollbackTarget);
  const manifest = readJson(manifestPath);
  if (!manifest || manifest.tool !== TOOL || manifest.mode !== 'apply' || !manifest.backup?.file) {
    throw new Error(`不是有效的 apply manifest：${manifestPath}`);
  }
  const file = manifest.file;
  const statsPath = manifest.statsPath;
  const backupFile = manifest.backup.file;
  const statsBackup = manifest.backup.stats?.file || '';
  if (!fs.existsSync(file)) throw new Error(`目标归档不存在：${file}`);
  if (!fs.existsSync(backupFile)) throw new Error(`备份文件不存在：${backupFile}`);
  if (manifest.backup.sha256 && sha256File(backupFile) !== manifest.backup.sha256) {
    throw new Error('备份文件 sha256 与 manifest 不一致，拒绝回滚');
  }
  const curSha = sha256File(file);
  if (manifest.after?.sha256 && curSha === manifest.after.sha256) {
    // 正常回滚
  } else if (manifest.before?.sha256 && curSha === manifest.before.sha256) {
    const already = { ok: true, mode: 'rollback', alreadyRolledBack: true, file, manifestPath, sha256: curSha };
    if (opts.json) console.log(JSON.stringify(already, null, 2));
    else console.log('已处于回滚前（原文件）状态，无需重复回滚。');
    return already;
  } else {
    throw new Error(`当前文件 sha256=${curSha} 与 apply 后记录不一致（可能 apply 后又被追加/改写）；拒绝覆盖，请先人工核对（backup: ${backupFile}）`);
  }
  // 备份当前（apply 后）状态？不覆盖原备份；直接恢复。
  const tmpFile = `${file}.rollback-${process.pid}.${Date.now()}.tmp`;
  try {
    fs.copyFileSync(backupFile, tmpFile);
    fs.chmodSync(tmpFile, 0o600);
    fs.renameSync(tmpFile, file);
  } catch (e) {
    try { fs.rmSync(tmpFile, { force: true }); } catch {}
    throw e;
  }
  if (manifest.before?.sha256 && sha256File(file) !== manifest.before.sha256) {
    throw new Error('回滚后 full.jsonl sha256 与 manifest.before 不一致（备份文件已保留）');
  }
  let statsRestored = false;
  if (manifest.backup.statsExistedBefore) {
    if (!statsBackup || !fs.existsSync(statsBackup)) throw new Error('stats 备份缺失，无法完整回滚（full.jsonl 已恢复）');
    if (manifest.backup.stats?.sha256 && sha256File(statsBackup) !== manifest.backup.stats.sha256) {
      throw new Error('stats 备份 sha256 不一致（full.jsonl 已恢复）');
    }
    const tmpStats = `${statsPath}.rollback-${process.pid}.${Date.now()}.tmp`;
    try {
      fs.copyFileSync(statsBackup, tmpStats);
      fs.chmodSync(tmpStats, 0o600);
      fs.renameSync(tmpStats, statsPath);
    } catch (e) {
      try { fs.rmSync(tmpStats, { force: true }); } catch {}
      throw e;
    }
    statsRestored = true;
  } else if (fs.existsSync(statsPath)) {
    // apply 前没有 stats：移除 apply 新建的 stats，恢复到“无 stats”状态
    fs.rmSync(statsPath, { force: true });
  }
  manifest.rolledBackAt = new Date().toISOString();
  manifest.rollback = { ok: true, restoredSha256: sha256File(file), statsRestored, backupFile, statsBackup };
  writeJsonAtomic(manifestPath, manifest);
  const out = {
    ok: true, mode: 'rollback', file, statsPath, manifestPath,
    restored: { sha256: manifest.rollback.restoredSha256, bytes: fs.statSync(file).size },
    statsRestored, backupFile, statsBackup,
  };
  if (opts.json) console.log(JSON.stringify(out, null, 2));
  else {
    console.log(`已回滚：${file} ← ${backupFile}`);
    console.log(`stats：${statsRestored ? `← ${statsBackup}` : (manifest.backup.statsExistedBefore ? '未恢复' : '已移除（apply 前不存在）')}`);
    console.log(`manifest 已记录 rolledBackAt：${manifestPath}`);
  }
  return out;
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(String(e.message || e)); return 2; }
  if (opts.help) { usage(); return 0; }
  try {
    if (opts.rollback) {
      if (opts.apply) throw new Error('--rollback 不能与 --apply 同时使用');
      await runRollback(opts);
      return 0;
    }
    await runDryOrApply(opts);
    return 0;
  } catch (e) {
    console.error(`${TOOL}: ${String(e?.message || e)}`);
    return 1;
  }
}

main().then((code) => { process.exitCode = code; }).catch((e) => { console.error(`${TOOL}: 崩溃 ${String(e?.stack || e)}`); process.exitCode = 1; });
