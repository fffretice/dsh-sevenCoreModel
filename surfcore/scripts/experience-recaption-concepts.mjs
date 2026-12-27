#!/usr/bin/env node
// 保留概念重看补细：8769 Qwen3-VL 结构化重看 + 仅目标观察定向归纳（shadow，不接 prompt）。
// 用法：experience-recaption-concepts.mjs [--yes] [--force] [--state-dir DIR] [--config FILE] [--endpoint URL] [--mock-fetch MODULE] [--max-images N]
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { initExperienceCore, resetExperienceCore, getConceptStats } from '../src/experience-core.js';

const PROMPT_VERSION = 'structured-v1';
const QUESTION = '用JSON描述图中可见内容：hair(发色)、eyes(瞳色)、outfit(服饰)、accessories(配饰，字符串或数组)、expression(表情)、posture(姿态)、subject(画面主体)、animated(是否动图：是/否)。每个值必须是画面里实际看到的具体内容，不要重复格式示例。只输出JSON。';
const argv = process.argv.slice(2);
const opt = { yes: false, force: false, stateDir: null, config: null, endpoint: 'http://127.0.0.1:8769', maxImages: 300, mockFetch: null, albumDir: null };
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--yes') opt.yes = true;
  else if (a === '--force') opt.force = true;
  else if (a === '--state-dir') opt.stateDir = argv[++i];
  else if (a === '--config') opt.config = argv[++i];
  else if (a === '--endpoint') opt.endpoint = argv[++i];
  else if (a === '--mock-fetch') opt.mockFetch = argv[++i];
  else if (a === '--max-images') opt.maxImages = Number(argv[++i]) || 300;
  else if (a === '--album-dir') opt.albumDir = argv[++i];
  else { console.error(`未知参数：${a}`); process.exit(2); }
}
const root = path.resolve(path.join(path.dirname(new URL(import.meta.url).pathname), '..'));
const stateDir = path.resolve(opt.stateDir || path.join(root, 'state'));
const exp = path.join(stateDir, 'experience');
const obsFile = path.join(exp, 'observations.jsonl');
const conceptFile = path.join(exp, 'concepts.jsonl');
const albumFile = path.join(stateDir, 'album', 'index.json');
const albumDir = path.resolve(opt.albumDir || path.join(stateDir, 'album'));
const readJsonl = (f) => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
const writeJsonl = (f, rows) => { const tmp = `${f}.${process.pid}.tmp`; fs.writeFileSync(tmp, rows.map((x) => JSON.stringify(x)).join('\n') + (rows.length ? '\n' : '')); fs.renameSync(tmp, f); };
const mask = (t) => String(t || '').replace(/(?:https?:\/\/|www\.)\S+/gi, '[链接]').replace(/\b1[3-9]\d{9}\b/g, '[号码]').replace(/@[\w\u4e00-\u9fa5·.-]{1,32}/g, '@某人').replace(/\s+/g, ' ').trim();
const parseJsonText = (text) => {
  const s = String(text || '').replace(/```json/gi, '```').replace(/```/g, '').trim();
  const a = s.indexOf('{'); const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
};

let obsRows = readJsonl(obsFile);
const obs = new Map(); for (const o of obsRows) if (o?.id) obs.set(String(o.id), o);
let conceptRows = readJsonl(conceptFile);
const concepts = new Map(); for (const c of conceptRows) if (c?.id) concepts.set(String(c.id), c);
const retained = [...concepts.values()].filter((c) => String(c.status || '') !== 'archived');
const targetConceptIds = retained.map((c) => String(c.id));
const targetObsIds = [...new Set(retained.flatMap((c) => Array.isArray(c.observationRefs) ? c.observationRefs.map(String) : []))].filter((id) => obs.has(id));
const targetObs = targetObsIds.map((id) => obs.get(id)).filter(Boolean);
const mediaKey = (o) => { const tags = Array.isArray(o?.tags) ? o.tags : []; return String((tags.find((t) => /^(md5|emoji|album):/i.test(String(t))) || o?.mediaId || o?.sourceRef || o?.id || '')); };
const albumIndex = (() => { try { return JSON.parse(fs.readFileSync(albumFile, 'utf8')); } catch { return []; } })();
const albumById = new Map((Array.isArray(albumIndex) ? albumIndex : []).map((x) => [String(x.id), x]));
function fileForObs(o) {
  const tags = Array.isArray(o?.tags) ? o.tags : [];
  const albumTag = tags.find((t) => String(t).startsWith('album:'));
  if (albumTag) { const a = albumById.get(String(albumTag).slice(6)); if (a?.file) { const p = path.join(albumDir, a.file); if (fs.existsSync(p)) return p; } }
  const md5Tag = tags.find((t) => String(t).startsWith('md5:'));
  if (md5Tag) {
    const md5 = String(md5Tag).slice(4);
    try { for (const a of albumIndex) { if (!a?.file) continue; const p = path.join(albumDir, a.file); if (fs.existsSync(p) && requireHash(p) === md5) return p; } } catch {}
  }
  return '';
}
const crypto = await import('node:crypto');
function requireHash(p) { return crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex'); }
const byMedia = new Map();
for (const o of targetObs) { const k = mediaKey(o); if (!byMedia.has(k)) byMedia.set(k, []); byMedia.get(k).push(o); }
const mediaList = [...byMedia.entries()].slice(0, Math.max(1, opt.maxImages));
const images = mediaList.map(([k, list]) => ({ key: k, list, file: fileForObs(list[0]) })).filter((x) => x.file);
const needRecap = images.filter((x) => opt.force || !x.list.every((o) => o.caption2b && o.recaptionPromptVersion === PROMPT_VERSION && o.recaptionModel));
const chunks = []; for (let i = 0; i < targetObsIds.length; i += 12) chunks.push(targetObsIds.slice(i, i + 12));

if (!opt.yes) {
  console.log(JSON.stringify({ dryRun: true, retainedConcepts: retained.length, targetObservations: targetObsIds.length, uniqueMedia: byMedia.size, imagesWithFile: images.length, needRecaption: needRecap.length, inductionChunks: chunks.length, estimate: { vlCalls: needRecap.length, inductionCalls: chunks.length, maxInductionCostCny: 0.2 } }, null, 2));
  process.exit(0);
}

if (!needRecap.length && !opt.force) {
  console.log(JSON.stringify({ ok: true, skipped: true, reason: 'already_recaptioned', retainedConcepts: retained.length, targetObservations: targetObsIds.length, uniqueMedia: byMedia.size }, null, 2));
  process.exit(0);
}
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
let obsBackup = ''; let conceptBackup = '';
if (needRecap.length) { obsBackup = `${obsFile}.bak-pre-recaption-${stamp}`; fs.copyFileSync(obsFile, obsBackup); }
const modelInfo = await (async () => { try { const r = await fetch(`${opt.endpoint}/health`); const j = await r.json(); return String(j?.model || 'qwen3-vl-2b'); } catch { return 'qwen3-vl-2b'; } })();
const recapResults = [];
for (const item of needRecap) {
  try {
    const r = await fetch(`${opt.endpoint}/describe`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ images: [item.file], question: QUESTION }) });
    const data = await r.json().catch(() => ({}));
    if (data?.ok !== true) { recapResults.push({ key: item.key, ok: false, error: String(data?.error || r.status) }); continue; }
    const parsed = parseJsonText(data.text) || { raw: String(data.text || '').slice(0, 400) };
    const caption2b = mask(JSON.stringify(parsed).slice(0, 800));
    const at = Date.now();
    for (const o of item.list) {
      Object.assign(o, { caption2b, recaptionAt: at, recaptionModel: modelInfo, recaptionPromptVersion: PROMPT_VERSION, recaptionKey: `${item.key}|${PROMPT_VERSION}|${modelInfo}` });
    }
    recapResults.push({ key: item.key, ok: true, model: modelInfo, parsed });
  } catch (e) { recapResults.push({ key: item.key, ok: false, error: String(e?.message ?? e) }); }
}
if (needRecap.length) {
  const latest = new Map(); for (const o of obsRows) if (o?.id) latest.set(String(o.id), o);
  for (const o of targetObs) latest.set(String(o.id), o);
  obsRows = [...latest.values()];
  writeJsonl(obsFile, obsRows);
}

// 定向归纳：只传目标 observationIds，reinduce 绕过全局 processed；focus 现有 concepts
let fetchImpl = null;
if (opt.mockFetch) { try { fetchImpl = (await import(pathToFileURL(path.resolve(opt.mockFetch)).href)).default; } catch (e) { console.error(`mock fetch 加载失败：${e.message}`); process.exit(2); } }
let config = {}; try { config = JSON.parse(fs.readFileSync(opt.config || path.join(root, 'config.json'), 'utf8')); } catch {}
const expCfg = { ...(config.experience || {}) }; expCfg.api = { apiKey: String(config.webSearch?.apiKey || '') }; expCfg.ownerId = String(config.ownerQQ || '');
if (needRecap.length) { conceptBackup = `${conceptFile}.bak-pre-recaption-${stamp}`; try { fs.copyFileSync(conceptFile, conceptBackup); } catch {} }
resetExperienceCore();
const core = initExperienceCore({ cfg: expCfg, paths: { stateDir }, log: () => {} });
const before = new Map(retained.map((c) => [String(c.id), { version: c.version, attributes: c.attributes, summary: c.summary, nameGuess: c.nameGuess, status: c.status, refs: (c.observationRefs || []).length }]));
const batchResults = [];
for (const chunk of chunks) {
  const r = await core.induceConceptsBatch({ force: true, fetchImpl, reinduce: true, focusConceptIds: targetConceptIds, observationIds: chunk, limit: chunk.length });
  await core.drain(); batchResults.push(r);
  if (!r.ok) break;
}
await core.drain();
const afterRows = readJsonl(conceptFile); const after = new Map(); for (const c of afterRows) if (c?.id) after.set(String(c.id), c);
const changed = targetConceptIds.map((id) => { const a = before.get(String(id)); const b = after.get(String(id)); if (!a || !b) return { id, missing: true }; return { id, topic: b.topic, nameGuess: b.nameGuess, fromVersion: a.version, toVersion: b.version, status: [a.status, b.status], refs: [a.refs, (b.observationRefs || []).length], attributesBefore: (a.attributes || []).length, attributesAfter: (b.attributes || []).length, summaryBefore: String(a.summary || '').slice(0, 160), summaryAfter: String(b.summary || '').slice(0, 260) }; });
const targetChanged = changed.filter((x) => !x.missing && x.toVersion !== x.fromVersion);
const stats = core.getConceptStats();
console.log(JSON.stringify({ ok: true, dryRun: false, retainedConcepts: retained.length, targetObservations: targetObsIds.length, uniqueMedia: byMedia.size, imagesWithFile: images.length, needRecaption: needRecap.length, vlResults: recapResults.map((x) => ({ key: x.key, ok: x.ok, error: x.error, model: x.model })), obsBackup, conceptBackup, batches: batchResults.map((r) => ({ ok: r.ok, observations: r.observations, created: r.created, updated: r.updated, conflicts: r.conflicts, tokens: r.tokens, costCny: r.costCny })), totalCostCny: Math.round(batchResults.reduce((n, r) => n + (Number(r.costCny) || 0), 0) * 1e6) / 1e6, totalTokens: batchResults.reduce((n, r) => n + (Number(r.tokens) || 0), 0), changed: targetChanged, groupmate: changed.find((x) => /群友A|示例角色/.test(JSON.stringify(x))), stats: { concepts: stats.concepts, byStatus: stats.byStatus, ledger: stats.ledger } }, null, 2));
resetExperienceCore();
