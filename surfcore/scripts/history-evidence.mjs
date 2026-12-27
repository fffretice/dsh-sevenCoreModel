// History index and both search paths share identity and eligibility.
// A source only validates an indexed excerpt. Never substitute its raw text.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function resolveDefaultMemoryDir(DSH_HOME) {
  try {
    const cur = JSON.parse(fs.readFileSync(path.join(DSH_HOME, 'surfcore', 'characters', 'current.json'), 'utf8'));
    const dir = String(cur?.dir || '').trim();
    if (dir) {
      const mem = path.join(dir, 'memory');
      if (fs.existsSync(path.join(mem, 'memory-card-full.jsonl')) || fs.existsSync(path.join(mem, 'memory-inbox.jsonl'))) return mem;
    }
  } catch { /* 没有角色系统就走旧布局 */ }
  return path.join(DSH_HOME, 'surfcore', 'memory');
}
/** 契约定死的 conv 只有 private:<qq> / group:<群号> / unknown；其它一律归 unknown。 */
export function normalizeConv(conv) {
  const c = String(conv ?? '').trim();
  return /^(private|group):\d+$/.test(c) ? c : 'unknown';
}

export function hashId(srcTag, parts) {
  const h = crypto.createHash('sha1').update(parts.map((x) => String(x ?? '')).join('\u0000')).digest('hex');
  return `${srcTag}:${h.slice(0, 20)}`;
}

export function toMs(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v) : 0;
  const n = Number(v);
  if (Number.isFinite(n) && n > 1e11) return Math.round(n);
  const p = Date.parse(String(v));
  return Number.isFinite(p) ? p : 0;
}

export function isCorrection(rec) {
  const fb = rec?.outcome?.feedback;
  const value = typeof fb?.valence === 'string' ? Number(fb.valence) : fb?.valence;
  return Number.isFinite(value) && value < 0;
}

// Visibility conflicts must not surface even as annotated archive text.
export function restrictedGroup(row, conv) {
  if (!String(conv).startsWith('group:')) return false;
  return Boolean(row?.private || row?.sensitive || row?.source?.private || row?.source?.sensitive ||
    (row?.env?.visibility && row.env.visibility !== 'public') ||
    (row?.visibility && row.visibility !== 'public' && row.visibility !== conv) ||
    String(row?.conversationKey || row?.env?.key || '').startsWith('private:'));
}

// Match experience-core cold load: the last append for a given ID wins.
// A damaged or moving source cannot positively validate an earlier revision.
function stableRead(file, bounded = true, encoding = 'utf8') {
  const a = fs.statSync(file, { bigint: true });
  if (!a.isFile() || (bounded && a.size > 64n * 1024n * 1024n)) throw new Error('历史来源不可核');
  const body = fs.readFileSync(file, encoding);
  const b = fs.statSync(file, { bigint: true });
  if (a.ino !== b.ino || a.dev !== b.dev || a.ctimeNs !== b.ctimeNs || a.size !== b.size)
    throw new Error('历史来源变动，稍后复核');
  return body;
}

export function readExperience(file, visit) {
  const latest = new Map();
  let complete = true;
  for (const line of stableRead(file, !visit).split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { complete = false; }
    visit?.(rec, line);
    if (rec?.id) latest.set(String(rec.id), rec);
  }
  if (!complete) latest.incomplete = true;
  return latest;
}

function sameScope(row, conv, at) {
  const visibility = /^group:\d+$/.test(conv) ? conv : 'private';
  return conv === row.conv && row.visibility === visibility && at > 0 && at === row.at;
}

function archived(reason) {
  return { kind: 'archive', label: '【' + reason + '】' };
}

export function projectExperience(row, latest) {
  if (latest.incomplete) return { kind: 'withheld' };
  const rec = latest.get(row.srcRef);
  if (restrictedGroup(rec, row.conv)) return { kind: 'withheld' };
  if (!rec) return archived('旧判待核，缺现行原件');
  const env = rec.env;
  const conv = String(env?.key ?? '').trim() || 'unknown';
  const at = toMs(rec.at) || toMs(rec.observedAt) || toMs(rec.updatedAt);
  const text = String(rec.situation || '').trim();
  const group = /^group:\d+$/.test(conv);
  if (!sameScope(row, conv, at) || (!group && !/^private:\d+$/.test(conv))
      || (env?.visibility && env.visibility !== (group ? 'public' : 'private'))
      || !text || hashId('experience', ['correction', rec.id, conv, at, text]) !== row.id)
    return archived('旧判待核，来源版本不符');
  const fb = rec.outcome?.feedback;
  const legacy = !rec.status && rec.kind === 'self' && fb?.direct === true;
  if (!(legacy || rec.status === 'finalized') || !fb)
    return archived('旧判尚未确认');
  if (fb.disputed || fb.type === 'disputed') return archived('旧判有争议，不再算纠正');
  if (isCorrection(rec)) return { kind: 'correction' };
  return archived(Number.isFinite(fb.valence) && rec.status === 'finalized'
    ? '已改判，不再算纠正' : '旧判尚未确认');
}

function readHot(memoryDir) {
  if (!memoryDir) return new Map();
  const rows = JSON.parse(stableRead(path.join(memoryDir, 'memory-card.json'))).records;
  if (!Array.isArray(rows)) throw new Error('热卡不可核');
  const keys = new Map();
  for (const rec of rows) {
    if (rec?.id) keys.set(String(rec.id), keys.has(String(rec.id)) ? null : rec);
  }
  return keys;
}

function retired(rec) {
  return rec.superseded === true || rec.supersededAt || rec.supersededBy || rec.status === 'superseded';
}

// conflictWith is directional only on a current, explicitly marked correction.
// Retain only target IDs and times. Never join a correction's text or origin
// onto the withdrawn item, even if the two are in different conversations.
function correctionLinks(rec) {
  if (!rec || rec.source !== 'correction' || rec.status !== 'checked' || rec.sensitive ||
      !(rec.pinned === true || rec.anchor === true) || retired(rec) || !rec.id ||
      !Array.isArray(rec.conflictWith) || !String(rec.text || '').trim()) return null;
  const conv = String(rec.conversationKey || (rec.groupId ? 'group:' + rec.groupId : ''));
  const at = toMs(rec.createdAt);
  if (restrictedGroup(rec, conv) || !(at > 0 && at <= Date.now()) ||
      !rec.conflictWith.length || rec.conflictWith.some(id =>
        typeof id !== 'string' || !id.trim() || id === rec.id)) return null;
  return { targets: rec.conflictWith, at };
}

function withdrawnFact(rec) {
  if (retired(rec)) return archived('旧摘录，已被替代');
  if ((Array.isArray(rec.conflictWith) ? rec.conflictWith.length : rec.conflictWith) &&
      !correctionLinks(rec)) return archived('旧摘录，存在冲突');
  if (rec.status && rec.status !== 'checked') return archived('摘录待核');
}

// Cold excerpts predate privacy flags in the SQL schema. Retain only exceptions,
// never copy the source text to the results. Parse one UTF-8 row at a time.
function readColdRestrictions(dir, hot) {
  const flags = new Map(), corrections = new Map(), accepted = new Set();
  if (!dir) return { flags, corrections, accepted };
  const times = new Map(), links = new Map();
  function remember(id, rec) {
    times.set(id, toMs(rec?.createdAt) || toMs(rec?.lastSeenAt));
    const link = correctionLinks(rec);
    if (link) links.set(id, link);
  }
  const bytes = stableRead(path.join(dir, 'memory-card-full.jsonl'), true, null);
  for (let start = 0; start < bytes.length;) {
    const eol = bytes.indexOf(10, start);
    const line = bytes.toString('utf8', start, eol < 0 ? bytes.length : eol);
    start = eol < 0 ? bytes.length : eol + 1;
    if (!line.trim()) continue;
    const rec = JSON.parse(line);
    if (!rec?.id) continue;
    const id = String(rec.id);
    // The archive is append-once by ID. Do not guess revision order if
    // an imported or damaged archive breaks that invariant.
    if (times.has(id)) {
      flags.set(id, { duplicate: true });
      links.delete(id);
      times.set(id, 0);
      continue;
    }
    const conv = String(rec.conversationKey || '');
    const hidden = restrictedGroup(rec, conv.startsWith('group:') ? conv : 'group:unknown');
    const revoked = withdrawnFact(rec);
    if (hot.has(id)) times.set(id, 0);
    else remember(id, rec);
    if (hidden || revoked) flags.set(id, { hidden, revoked });
  }
  for (const [id, rec] of hot) if (!flags.get(id)?.duplicate) remember(id, rec);
  for (const [id, link] of links) {
    if (!link.targets.every(target => times.get(target) > 0 && times.get(target) < link.at)) {
      const entry = flags.get(id) || {};
      flags.set(id, { ...entry, revoked: archived('旧摘录，存在冲突') });
      continue;
    }
    accepted.add(id);
    for (const target of link.targets)
      corrections.set(target, Math.max(link.at, corrections.get(target) || 0));
  }
  return { flags, corrections, accepted, times };
}

function projectFact(row, hot, cold) {
  const group = row.conv?.startsWith('group:');
  const old = cold?.flags.get(row.srcRef);
  if (!cold || old?.duplicate || (cold.times && !cold.times.has(row.srcRef)) || (group && old?.hidden)) return { kind: 'withheld' };
  const rec = hot.get(row.srcRef);
  if (hot.has(row.srcRef) && (!rec || restrictedGroup(rec, row.conv))) return { kind: 'withheld' };
  if (cold.corrections.get(row.srcRef) > row.at) return archived('仅作历史摘录');
  if (!rec) return old?.revoked || { kind: 'fact', label: '【归档摘录，现状未核】' };
  const conv = String(rec.conversationKey || '').trim() || (rec.groupId ? 'group:' + rec.groupId : 'unknown');
  const at = toMs(rec.createdAt) || toMs(rec.lastSeenAt);
  if (!sameScope(row, normalizeConv(conv), at)
      || hashId('memory-full', ['fact', rec.id, conv, at, rec.text]) !== row.id)
    return archived('旧摘录，版本待核');
  if (!rec.status) return archived('摘录待核');
  if (correctionLinks(rec) && !cold.accepted.has(row.srcRef)) return archived('旧摘录，存在冲突');
  return withdrawnFact(rec) || { kind: 'fact', label: rec.verifiedAt ? '【仅引文已核】' : '【原记录，非事实核验】' };
}

// Resolve lazily after SQL visibility filtering, once per source in this CLI call.
export function projection(stateDir, memoryDir) {
  function once(load) {
    let result;
    return () => {
      if (result === undefined) {
        try { result = load(); } catch { result = null; }
      }
      return result;
    };
  }
  const dir = once(() => memoryDir?.() || null);
  const latest = once(() => readExperience(path.join(stateDir, 'experience', 'records.jsonl')));
  const hot = once(() => readHot(dir()));
  const cold = once(() => readColdRestrictions(dir(), hot()));
  return row => {
    let tag;
    if (row.src === 'experience') {
      if (!latest()) return null;
      tag = projectExperience(row, latest());
    } else if (row.src === 'memory-full') {
      if (!hot()) return null;
      tag = projectFact(row, hot(), cold());
    } else return row;
    if (tag.kind === 'withheld') return null;
    return { ...row, kind: tag.kind, text: (tag.label || '') + row.text };
  };
}
