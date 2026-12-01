#!/usr/bin/env node
// 2026-11-30（P1-concepts-live）：disputed 概念「同一实体多图属性冲突」拆分。
//
// 背景：归纳会把「同一角色的不同 md5 表情变体」并进一个 concept，逐图属性互相覆盖 →
// 同 key 不同值被标成 attribute_conflict → status=disputed → live 召回永不注入（规格要求）。
// 这里按管理员 11-30 拍板的口径做**确定性拆分**（不调模型、零 API 成本）：
//   · 实体层（level=entity）：只留身份层——nameGuess + 跨图稳定特征（发色、画面主体），status=candidate；
//   · 逐图变体（level=variant）：每个媒体身份（md5/emoji/album）一个概念，属性只来自**该图的观察**
//     （优先 2B 结构化 caption2b），status=candidate，各自独立不互相覆盖；
//   · 原 concept：status=archived / archiveReason=concept_split，保留全部 attributes/corrections（冲突历史不删）；
//   · observations 一律不动（历史不删）。
// 只拆「有 nameGuess 且 refs 覆盖 ≥2 个不同媒体身份」的 disputed；身份没把握的保持 disputed。
//
// 用法（默认 dry-run，只打印方案不写盘）：
//   node scripts/experience-concepts-split.mjs --all-disputed
//   node scripts/experience-concepts-split.mjs --id concept_u0nif0 --yes
// 选项：--state-dir DIR / --root DIR / --id ID（可重复或逗号分隔）/ --all-disputed / --yes / --json
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const argv = process.argv.slice(2);
const opt = { stateDir: null, root: null, ids: [], allDisputed: false, yes: false, json: false };
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--state-dir') opt.stateDir = argv[++i];
  else if (a === '--root') opt.root = argv[++i];
  else if (a === '--id') opt.ids.push(...String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean));
  else if (a === '--all-disputed') opt.allDisputed = true;
  else if (a === '--yes') opt.yes = true;
  else if (a === '--json') opt.json = true;
  else if (a === '--help' || a === '-h') { console.log('用法：experience-concepts-split.mjs [--id concept_x] [--all-disputed] [--yes] [--state-dir DIR]'); process.exit(0); }
  else { console.error(`未知参数：${a}`); process.exit(2); }
}
const root = path.resolve(opt.root || path.join(path.dirname(new URL(import.meta.url).pathname), '..'));
const stateDir = path.resolve(opt.stateDir || path.join(root, 'state'));
const exp = path.join(stateDir, 'experience');
const cfile = path.join(exp, 'concepts.jsonl');
const ofile = path.join(exp, 'observations.jsonl');

const readJsonl = (f) => {
  try { return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []; } catch { return []; }
};
const shortHash = (text) => { let h = 0; const t = String(text || ''); for (let i = 0; i < t.length; i += 1) h = ((h * 31) + t.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };
const clip = (s, n) => (String(s || '').length > n ? String(s).slice(0, n) : String(s || ''));
const nowAt = Date.now();
const stamp = new Date(nowAt).toISOString().replace(/[-:T]/g, '').slice(0, 14);

const rows = readJsonl(cfile);
const latest = new Map();
for (const c of rows) if (c && c.id) latest.set(String(c.id), c);
const obsRows = readJsonl(ofile);
const obsById = new Map(obsRows.map((o) => [String(o.id), o]));

// ── 观察/媒体身份 ────────────────────────────────────────────────────────────
function mediaOf(o) {
  if (!o) return '';
  for (const t of Array.isArray(o.tags) ? o.tags : []) { const s = String(t || ''); if (/^(md5|emoji|album):/i.test(s)) return s.toLowerCase(); }
  if (o.mediaId) return String(o.mediaId).toLowerCase();
  return '';
}
function mediaLabel(mediaKey) {
  const m = /^(md5|emoji|album):(.+)$/.exec(String(mediaKey || ''));
  if (!m) return String(mediaKey || '');
  return `${m[1]}:${m[2]}`;
}

// ── 文本/属性清洗 ────────────────────────────────────────────────────────────
function cleanVal(v, max = 40) {
  let t = String(v || '').replace(/\s+/g, ' ').trim();
  t = t.split(/[（(]/)[0].trim();
  t = t.replace(/^(?:是|为|约|有)/, '').trim();
  return t.slice(0, max);
}
const SUSPECT_RE = /冲突|此前观察|疑为|未记录|未知|不确定|存疑|无法确认|待确认/;
function cleanName(raw) {
  const t = cleanVal(raw, 20).replace(/^[「『"']|[」』"']$/g, '').trim();
  if (t.length < 2 || t.length > 12) return '';
  if (/[?？!！]$/.test(t)) return '';
  if (/^(这|那|哪|谁|什么|怎么|为什么|可以|能|我|你|他|她|它|图|图片|表情|角色|这个|那个)/.test(t)) return '';
  return t;
}
function catOfKey(key) {
  const k = String(key || '');
  if (/发色\/瞳色/i.test(k)) return 'hair';   // 「发色/瞳色」当发色类处理（2B 会把眼睛拆开）
  if (/发色|头发|hair/i.test(k)) return 'hair';
  if (/配饰|发饰|头饰|头部装饰|accessor/i.test(k)) return 'accessory';
  if (/服饰|服装|穿着|outfit/i.test(k)) return 'outfit';
  if (/眼睛|瞳色|eyes/i.test(k)) return 'eyes';
  if (/表情|神态|expression/i.test(k)) return 'expression';
  if (/姿态|动作|posture/i.test(k)) return 'posture';
  if (/画面主体|主体|subject/i.test(k)) return 'subject';
  if (/角色称呼|称呼|名字|名称|called/i.test(k)) return 'called';
  return '';
}
const CAT_LABEL = { hair: '发色', accessory: '配饰', outfit: '服饰', eyes: '眼睛', expression: '表情', posture: '姿态', subject: '画面主体', called: '角色称呼' };
function parse2b(raw) {
  try { const s = String(raw || '').trim(); if (!s) return null; const o = JSON.parse(s); return o && typeof o === 'object' ? o : null; } catch { return null; }
}
function colorToken(v) {
  const m = /(蓝|紫|粉|金|银|白|黑|棕|橙|绿|灰|红|黄)(?:色)?/.exec(String(v || ''));
  return m ? `${m[1]}色` : '';
}
function wholeNameInText(text, name) {
  const t = String(text || ''); const n = String(name || '').trim();
  if (!t || n.length < 2) return false;
  let idx = t.indexOf(n);
  while (idx >= 0) {
    const after = t[idx + n.length] || '';
    const before = t[idx - 1] || '';
    const beforeOk = /^[A-Za-z0-9]/.test(n) ? !/[A-Za-z0-9]/.test(before) : true;
    if (beforeOk && !/[\u4e00-\u9fa5A-Za-z0-9]/.test(after)) return true;
    idx = t.indexOf(n, idx + n.length);
  }
  return false;
}

// ── 按媒体分组 + 逐图属性 ────────────────────────────────────────────────────
function groupByMedia(c) {
  const groups = new Map();
  for (const id of Array.isArray(c.observationRefs) ? c.observationRefs : []) {
    const o = obsById.get(String(id)); if (!o) continue;
    const mediaKey = mediaOf(o); if (!mediaKey) continue;
    if (!groups.has(mediaKey)) groups.set(mediaKey, { mediaKey, ids: [], idSet: new Set(), obs: [], envKeys: new Set(), hasPrivate: false });
    const g = groups.get(mediaKey);
    g.ids.push(String(id)); g.idSet.add(String(id)); g.obs.push(o);
    if (o.envKey) g.envKeys.add(String(o.envKey));
    if (String(o.visibility || 'public') === 'private') g.hasPrivate = true;
  }
  return [...groups.values()];
}
function groupAttrs(c, group) {
  const out = []; const byCat = Object.create(null); const extraKeys = new Set();
  const push = (key, value, evidenceIds) => {
    const v = cleanVal(value); if (!v || SUSPECT_RE.test(v)) return;
    const cat = catOfKey(key);
    if (cat) { if (byCat[cat]) return; byCat[cat] = v; out.push({ key: CAT_LABEL[cat], value: v, evidenceIds: (evidenceIds || group.ids).slice(0, 3), cat }); return; }
    const k = clip(String(key || ''), 20);
    if (!k || extraKeys.has(k) || out.length >= 18) return;
    extraKeys.add(k);
    out.push({ key: k, value: v, evidenceIds: (evidenceIds || group.ids).slice(0, 3), cat: '' });
  };
  // ① 2B 结构化重看（最具体、逐图；优先）
  for (const o of group.obs) {
    const p = parse2b(o.caption2b); if (!p) continue;
    push('发色', p.hair, [o.id]);
    push('眼睛', p.eyes, [o.id]);
    push('服饰', p.outfit, [o.id]);
    if (Array.isArray(p.accessories)) push('配饰', p.accessories.filter(Boolean).join('、'), [o.id]);
    else if (typeof p.accessories === 'string') push('配饰', p.accessories, [o.id]);
    push('表情', p.expression, [o.id]);
    push('姿态', p.posture, [o.id]);
    push('画面主体', p.subject, [o.id]);
  }
  // ② 现有概念属性里「证据落在本组」的，补 2B 没覆盖的类（first-wins 不互相覆盖）
  for (const a of Array.isArray(c.attributes) ? c.attributes : []) {
    const ev = Array.isArray(a.evidenceIds) ? a.evidenceIds.map(String) : [];
    if (ev.length && !ev.some((id) => group.idSet.has(id))) continue;
    push(a.key, a.value, ev);
  }
  return { attrs: out, byCat };
}
function shortAttr(v, max = 12) {
  let t = cleanVal(v, max);
  // topic 里不重复「蓝色的」这类颜色前缀（发色本身要保留颜色）
  t = t.replace(/^(?:蓝色|黑色|白色|红色|紫色|金色|银色|绿色|粉色|棕色|灰色|橙色|黄色|蓝|黑|白|红|紫|金|银|绿|粉|棕|灰|橙|黄)的?/, '');
  return t;
}
function orderedVariantTopic(name, byCat) {
  const hair = cleanVal(byCat.hair, 12);
  const acc = shortAttr(String(byCat.accessory || '').split('、')[0], 10);
  const subj = cleanVal(byCat.subject, 10);
  const head = name ? `${name}：` : '';
  const bits = [hair, acc].filter(Boolean);
  const body = bits.length ? bits.join('、') : (shortAttr(byCat.outfit, 12) || '');
  const tail = subj && subj.length >= 2 ? `的${subj}` : '卡通角色';
  return clip(`${head}${body}${tail}`, 40);
}
function variantSummary(byCat) {
  const parts = [byCat.hair, byCat.eyes, byCat.outfit, byCat.accessory, byCat.expression, byCat.posture].filter(Boolean).map((s) => cleanVal(s, 20));
  const subj = cleanVal(byCat.subject, 12) || '角色';
  return clip(`同一张图里的${subj}：${parts.length ? parts.join('，') : '外观细节见属性'}。`, 300);
}
function stableEntityCats(groupsAttrs) {
  const out = {};
  for (const cat of ['hair', 'subject']) {
    const values = groupsAttrs.map((g) => cleanVal(g.byCat[cat], 40)).filter(Boolean);
    if (values.length !== groupsAttrs.length || !values.length) continue;
    if (values.every((v) => v === values[0])) { out[cat] = values[0]; continue; }
    if (cat === 'hair') {
      const colors = values.map(colorToken);
      if (colors.every((c) => c && c === colors[0])) out[cat] = colors[0];
    }
  }
  return out;
}

// ── 单个概念的拆分方案 ──────────────────────────────────────────────────────
function planSplit(c) {
  const name = cleanName(c.nameGuess);
  if (!name) return { ok: false, reason: 'no_identity_name' };
  const groups = groupByMedia(c);
  if (groups.length < 2) return { ok: false, reason: `single_media(${groups.length})` };
  const groupsAttrs = groups.map((g) => groupAttrs(c, g));
  const stable = stableEntityCats(groupsAttrs);
  const descriptor = cleanVal(stable.subject, 12) || cleanVal(stable.hair, 12) || '';
  const entityId = `concept_${shortHash(`split|entity|${c.id}|${name}|${nowAt}`)}`;
  const nameEvidence = [...new Set((Array.isArray(c.attributes) ? c.attributes : []).filter((a) => /角色称呼|称呼|名字|名称/.test(String(a.key || ''))).flatMap((a) => a.evidenceIds || []))];
  const entityAttrs = [];
  const entityEvidence = groups.flatMap((g) => g.ids).slice(0, 3);
  if (stable.hair) entityAttrs.push({ key: '发色', value: /^(?:蓝|紫|粉|金|银|白|黑|棕|橙|绿|灰|红|黄)色$/.test(cleanVal(stable.hair, 16)) ? `${cleanVal(stable.hair, 16)}头发` : cleanVal(stable.hair, 16), evidenceIds: entityEvidence });
  if (stable.subject) entityAttrs.push({ key: '画面主体', value: cleanVal(stable.subject, 16), evidenceIds: entityEvidence });
  entityAttrs.push({ key: '角色称呼', value: `被叫做「${name}」`, evidenceIds: nameEvidence.length ? nameEvidence.slice(0, 3) : [...groups[0].ids].slice(0, 3) });
  const entityEnvKeys = [...new Set(groups.flatMap((g) => [...g.envKeys]))];
  const entityHasPrivate = groups.some((g) => g.hasPrivate) || c.everPrivate === true || String(c.visibility || '') === 'private';
  const entity = {
    id: entityId, level: 'entity', splitFrom: String(c.id), splitAt: nowAt, splitReason: 'same_entity_multi_media_attribute_conflict',
    topic: clip(`${name}${descriptor ? `（${descriptor}）` : '（角色身份）'}`, 40),
    summary: clip(`被反复发来的同一个${descriptor || '角色'}：身份层只留跨图稳定的特征（发色、画面主体、称呼）。不同图片的服饰/配饰/动作不同，逐图属性在各自的变体概念里。`, 300),
    nameGuess: name,
    attributes: entityAttrs,
    observationRefs: [...new Set(groups.flatMap((g) => g.ids))],
    mediaIds: groups.map((g) => g.mediaKey),
    linkRefs: Array.isArray(c.linkRefs) ? c.linkRefs.slice(-50) : [],
    envKeys: entityEnvKeys,
    visibility: entityHasPrivate ? 'private' : 'public',
    everPrivate: entityHasPrivate,
    multiEnv: entityEnvKeys.length > 1,
    independentSources: groups.length,
    independentOrigins: new Set(groups.flatMap((g) => g.obs.map((o) => `${o.envKey || ''}|${o.visibility || 'public'}|${new Date(Number(o.at) || 0).toISOString().slice(0, 10)}`))).size,
    confidence: Math.min(0.95, Math.max(0.85, Number(c.confidence) || 0.85)),
    status: 'candidate', version: 1, createdAt: nowAt, updatedAt: nowAt, lastSeenAt: Math.max(0, ...groups.flatMap((g) => g.obs.map((o) => Number(o.at) || 0))),
    corrections: [],
  };
  const variants = groups.map((g, i) => {
    const ga = groupsAttrs[i];
    const variantName = g.obs.some((o) => wholeNameInText(o.context, name) || wholeNameInText(o.caption, name)) ? name : '';
    const envKeys = [...g.envKeys];
    const hasPrivate = g.hasPrivate;
    const vid = `concept_${shortHash(`split|variant|${c.id}|${g.mediaKey}|${nowAt}`)}`;
    return {
      id: vid, level: 'variant', familyId: entityId, splitFrom: String(c.id), splitAt: nowAt, splitReason: 'per_image_variant_of_entity',
      mediaId: g.mediaKey,
      topic: orderedVariantTopic(variantName, ga.byCat),
      summary: variantSummary(ga.byCat),
      nameGuess: variantName,
      attributes: ga.attrs.filter((a) => a.key !== '角色称呼').slice(0, 24),
      observationRefs: g.ids.slice(),
      mediaIds: [g.mediaKey],
      linkRefs: [],
      envKeys,
      visibility: hasPrivate ? 'private' : 'public',
      everPrivate: hasPrivate,
      multiEnv: envKeys.length > 1,
      independentSources: 1,
      independentOrigins: new Set(g.obs.map((o) => `${o.envKey || ''}|${o.visibility || 'public'}|${new Date(Number(o.at) || 0).toISOString().slice(0, 10)}`)).size,
      confidence: 0.8,
      status: 'candidate', version: 1, createdAt: nowAt, updatedAt: nowAt, lastSeenAt: Math.max(0, ...g.obs.map((o) => Number(o.at) || 0)),
      corrections: [],
    };
  });
  entity.variantIds = variants.map((v) => v.id);
  return { ok: true, concept: c, name, groups, entity, variants, stable };
}

// ── 选目标 ──────────────────────────────────────────────────────────────────
function isAlreadySplit(c) {
  return String(c.archiveReason || '') === 'concept_split' || Boolean(c.splitInto) || Boolean(c.splitFrom);
}
let targets = [];
if (opt.ids.length) {
  targets = opt.ids.map((id) => latest.get(id)).filter(Boolean);
} else if (opt.allDisputed) {
  targets = [...latest.values()].filter((c) => String(c.status || '') === 'disputed' && !isAlreadySplit(c));
} else {
  targets = [...latest.values()].filter((c) => String(c.status || '') === 'disputed' && !isAlreadySplit(c));
}
if (!targets.length) { console.error('[split] 没有找到可拆的 disputed 概念'); process.exit(1); }

const plans = []; const skipped = [];
for (const c of targets) {
  if (isAlreadySplit(c)) { skipped.push({ id: c.id, reason: 'already_split' }); continue; }
  const plan = planSplit(c);
  if (!plan.ok) { skipped.push({ id: c.id, topic: c.topic, reason: plan.reason }); continue; }
  plans.push(plan);
}

const report = {
  ok: true, dryRun: !opt.yes, stateDir, targets: targets.length, plans: plans.length, skipped,
  planned: plans.map((p) => ({
    from: p.concept.id, name: p.name, groups: p.groups.length,
    entity: { id: p.entity.id, topic: p.entity.topic, attrs: p.entity.attributes.map((a) => `${a.key}=${a.value}`), visibility: p.entity.visibility, status: p.entity.status },
    variants: p.variants.map((v) => ({ id: v.id, mediaId: v.mediaId, topic: v.topic, nameGuess: v.nameGuess, visibility: v.visibility, status: v.status, attrs: v.attributes.map((a) => `${a.key}=${a.value}`) })),
  })),
};
if (!opt.json) {
  console.log(`[split] ${opt.yes ? '写入模式' : 'DRY-RUN'} state=${stateDir} 目标=${targets.length} 可拆=${plans.length} 跳过=${skipped.length}`);
  for (const s of skipped) console.log(`  - 跳过 ${s.id || ''} ${s.topic || ''}：${s.reason}`);
  for (const p of report.planned) {
    console.log(`\n== 拆 ${p.from} → ${p.name}（${p.groups} 个媒体身份）`);
    console.log(`  实体 ${p.entity.id} [${p.entity.status}/${p.entity.visibility}] 「${p.entity.topic}」 ${p.entity.attrs.join('；')}`);
    for (const v of p.variants) console.log(`  变体 ${v.id} [${v.visibility}] ${v.mediaId} 「${v.topic}」 name=${v.nameGuess || '-'} ${v.attrs.join('；')}`);
  }
  console.log(`\n[split] ${opt.yes ? '' : 'DRY-RUN：未写盘（加 --yes 才写，自动备份 concepts.jsonl）'}`);
}

// ── 写入 ────────────────────────────────────────────────────────────────────
if (opt.yes && plans.length) {
  const backupDir = path.join(stateDir, `experience.bak-pre-conceptsplit-${stamp}`);
  fs.mkdirSync(backupDir, { recursive: true });
  fs.copyFileSync(cfile, path.join(backupDir, 'concepts.jsonl'));
  const beforeHashes = crypto.createHash('sha256').update(fs.readFileSync(ofile)).digest('hex');
  for (const p of plans) {
    const orig = p.concept;
    orig.status = 'archived';
    orig.archivedAt = nowAt;
    orig.updatedAt = nowAt;
    orig.archiveReason = 'concept_split';
    orig.splitInto = [p.entity.id, ...p.variants.map((v) => v.id)];
    // 冲突历史保留在 archived 原概念上（corrections/attributes 不动）
    latest.set(String(p.entity.id), p.entity);
    for (const v of p.variants) latest.set(String(v.id), v);
  }
  const tmp = `${cfile}.${process.pid}.tmp`;
  const body = [...latest.values()].map((c) => JSON.stringify(c)).join('\n') + '\n';
  fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, cfile);
  const afterHashes = crypto.createHash('sha256').update(fs.readFileSync(ofile)).digest('hex');
  report.backupDir = backupDir;
  report.written = true;
  report.observationsUnchanged = beforeHashes === afterHashes;
  report.conceptsAfter = latest.size;
  // 划分报告留档（审计用；含冲突历史引用但不含原始观察正文）
  try {
    fs.writeFileSync(path.join(backupDir, 'split-report.json'), JSON.stringify({ at: nowAt, plans: report.planned, observationsUnchanged: report.observationsUnchanged }, null, 2));
  } catch {}
  if (!opt.json) console.log(`[split] 已写入 concepts.jsonl（${latest.size} 条）；备份 ${backupDir}；observations 未改=${report.observationsUnchanged}`);
}
if (opt.json) console.log(JSON.stringify(report, null, 2));
