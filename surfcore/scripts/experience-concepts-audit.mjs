#!/usr/bin/env node
// 概念巡检：archived/低质量/重名/重复 topic/可疑名字/无独立媒体/env 哈希；--archive-bad 备份后标 archived。
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const opt = { stateDir: null, root: null, archiveBad: false };
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--archive-bad') opt.archiveBad = true;
  else if (a === '--state-dir') opt.stateDir = argv[++i];
  else if (a === '--root') opt.root = argv[++i];
  else { console.error(`未知参数：${a}`); process.exit(2); }
}
const root = path.resolve(opt.root || path.join(path.dirname(new URL(import.meta.url).pathname), '..'));
const stateDir = path.resolve(opt.stateDir || path.join(root, 'state'));
const exp = path.join(stateDir, 'experience');
const cfile = path.join(exp, 'concepts.jsonl');
const ofile = path.join(exp, 'observations.jsonl');
const readJsonl = (f) => { try { return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []; } catch { return []; } };
const obsRows = readJsonl(ofile); const obs = new Map(obsRows.map((o) => [String(o.id), o]));
const rows = readJsonl(cfile); const latest = new Map(); for (const c of rows) if (c && c.id) latest.set(String(c.id), c);
const mediaOf = (o) => { const tags = Array.isArray(o?.tags) ? o.tags : []; return (tags.find((t) => /^(md5|emoji|album):/i.test(String(t))) || o?.mediaId || o?.sourceRef || o?.id || '').toString(); };
const nameSuspect = (name) => {
  if (!name) return false;
  const t = String(name).trim();
  if (!t) return false;
  if (/[?？!！]$/.test(t)) return true;
  if (/^(这|那|哪|谁|什么|怎么|为什么|可以|能|我|你|他|她|它|这个|那个|图|图片|表情|角色)/.test(t)) return true;
  if (/(吗|呢|吧|么|啊|呀)$/.test(t)) return true;
  if (/env:[a-z0-9]{6,}/i.test(t)) return true;
  return false;
};
const stats = { total: latest.size, archived: 0, lowQuality: 0, noIndependentMedia: 0, duplicateNames: 0, duplicateTopics: 0, suspiciousNames: 0, envHashInText: 0, splitConcepts: 0, badIds: [] };
const topicMap = new Map(); const nameMap = new Map();
for (const c of latest.values()) {
  if (String(c.status || '') === 'archived') stats.archived += 1;
  const refs = Array.isArray(c.observationRefs) ? c.observationRefs : [];
  const media = new Set(refs.map((id) => mediaOf(obs.get(String(id)))).filter(Boolean));
  if (media.size < 2) stats.noIndependentMedia += 1;
  const name = String(c.nameGuess || '').trim();
  const text = JSON.stringify([c.topic, c.summary, c.nameGuess, c.attributes]);
  const envHash = /env:[a-z0-9]{6,}/i.test(text);
  if (envHash) stats.envHashInText += 1;
  if (nameSuspect(name)) stats.suspiciousNames += 1;
  if (media.size < 2 && !name) stats.lowQuality += 1;
  const topic = String(c.topic || '').trim();
  if (topic) topicMap.set(topic, (topicMap.get(topic) || 0) + 1);
  if (name) nameMap.set(name, (nameMap.get(name) || 0) + 1);
  // 2026-11-30（P1-concepts-live）：按图拆出来的变体（splitFrom/level）是**有意单媒体**，
  // 不是垃圾；不参与 --archive-bad，否则会把刚建好的逐图变体归档掉。
  const isSplit = Boolean(c.splitFrom) || ['entity', 'variant'].includes(String(c.level || '')) || String(c.archiveReason || '') === 'concept_split';
  if (isSplit) stats.splitConcepts += 1;
  if (!isSplit && ((media.size < 2 && !name) || envHash || nameSuspect(name))) stats.badIds.push(String(c.id));
}
stats.duplicateTopics = [...topicMap.values()].filter((n) => n > 1).length;
stats.duplicateNames = [...nameMap.values()].filter((n) => n > 1).length;
stats.badIds = [...new Set(stats.badIds)];
let backupFile = '';
const archiveable = stats.badIds.filter((id) => String(latest.get(id)?.status || '') !== 'archived');
if (opt.archiveBad) {
  if (archiveable.length) {
    backupFile = `${cfile}.bak-pre-audit-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`;
    fs.copyFileSync(cfile, backupFile);
    const bad = new Set(archiveable);
    for (const id of bad) { const c = latest.get(id); if (c) { c.status = 'archived'; c.archivedAt = Date.now(); c.updatedAt = Date.now(); c.archiveReason = 'concepts_audit'; } }
    const tmp = `${cfile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, [...latest.values()].map((c) => JSON.stringify(c)).join('\n') + (latest.size ? '\n' : ''));
    fs.renameSync(tmp, cfile);
  }
}
console.log(JSON.stringify({ ok: true, file: cfile, archiveBad: opt.archiveBad, backupFile, archivedNow: opt.archiveBad ? archiveable.length : 0, ...stats, samples: [...latest.values()].filter((c) => stats.badIds.includes(String(c.id))).slice(0, 5).map((c) => ({ id: c.id, topic: c.topic, nameGuess: c.nameGuess, refs: (c.observationRefs || []).length })) }, null, 2));
