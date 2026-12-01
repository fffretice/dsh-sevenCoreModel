#!/usr/bin/env node
// 2026-11-30（P1-concepts-live）：概念召回 live 注入 + 自动归纳 + 压缩 + 媒体身份回填回归。
// 覆盖：
//   1. 精确媒体身份命中（candidate/stable）→ 1 行「你以前见过…」≤100 字；variant 优先于 entity；
//   2. name 整词兜底（仅无媒体命中时）；「群友A子」不算命中；
//   3. env/visibility 严格：A 群概念不进 B 群、私聊概念不进公开环境；
//   4. disputed/archived/invalidated/低置信 永不注入；每轮最多 1 行；prompt 增量 ≤120；
//   5. recall.jsonl：只在命中且非 dry 时写一行（含 conceptId/env/matchReason/text hash），不写 preview；
//   6. killswitch：recall.live=false → 不注入、不写盘（回滚 shadow）；
//   7. 媒体身份落盘（mediaIds）：观察被清理后仍能精确命中；
//   8. 自动归纳：mock 时钟 → 新观察被处理、不重复、成本进 concept-ledger、preview 零新增；
//   9. 失败重试 ≤2（前两次失败、第三次成功）；
//  10. 压缩：concepts.jsonl append 残留 → 压成每 id 最新一行；recall.jsonl 超限裁剪；
//  11. backfillConceptMediaIds 幂等。
// 运行：node scripts/test-experience-concepts-live.mjs（全部在 mkdtemp，不碰生产 state）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  initExperienceCore, resetExperienceCore,
  recallConceptLineForWake, maybeAutoInduceConcepts, maybeCompactConcepts,
  backfillConceptMediaIds, getConceptRecallStats,
} from '../src/experience-core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const T0 = Date.UTC(2026, 10, 30, 4, 0, 0);   // 2026-11-30 12:00 +08
const ENV_A = 'env:aaaaaaaaaaaaaaaa';
const ENV_B = 'env:bbbbbbbbbbbbbbbb';
const ENV_PRIV = 'env:cccccccccccccccc';
let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'concepts-live-'));

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
}
function readJsonl(file) {
  try { return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []; } catch { return []; }
}
function obs(over = {}) {
  return {
    id: 'obs_a1', kind: 'image', envKey: ENV_A, at: T0 - 3600e3,
    caption: 'A cartoon character with blue hair and a flower', context: '',
    sourceRef: 'media:md5:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:1:0', sourceRefHash: 'h1',
    visibility: 'public', mediaId: 'md5:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    tags: ['md5:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'], untrusted: true, ...over,
  };
}
function concept(over = {}) {
  return {
    id: 'concept_a', topic: '蓝发戴花的角色', summary: '蓝色短发、花朵发饰的虚构角色形象。',
    nameGuess: '群友A',
    attributes: [
      { key: '发色', value: '蓝色短发', evidenceIds: [] },
      { key: '配饰', value: '花朵发饰', evidenceIds: [] },
      { key: '服饰', value: '浅色上衣', evidenceIds: [] },
      { key: '表情', value: '微笑', evidenceIds: [] },
      { key: '眼睛', value: '闭着', evidenceIds: [] },
      { key: '姿态', value: '双手合十', evidenceIds: [] },
    ],
    observationRefs: ['obs_a1'], mediaIds: ['md5:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
    envKeys: [ENV_A], visibility: 'public', everPrivate: false, multiEnv: false,
    independentSources: 1, independentOrigins: 1, confidence: 0.9,
    status: 'candidate', version: 1, createdAt: T0 - 7200e3, updatedAt: T0 - 3600e3, lastSeenAt: T0 - 3600e3,
    corrections: [], ...over,
  };
}
const MEDIA_A = [{ kind: 'image', file: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg', summary: '动画表情' }];
const MEDIA_NONE = [{ kind: 'image', file: 'ffffffffffffffffffffffffffffffff.jpg', summary: '照片' }];
const ENVOBJ_A = { key: 'group:100', platform: 'qq', visibility: 'public' };
const ENVOBJ_B = { key: 'group:200', platform: 'qq', visibility: 'public' };
const ENVOBJ_PRIV = { key: 'private:9', platform: 'qq', visibility: 'private' };

function makeCore({ observations = [obs()], concepts = [concept()], recall = {}, auto = {}, now = () => T0, dir = tmp() } = {}) {
  resetExperienceCore();
  const exp = path.join(dir, 'experience');
  writeJsonl(path.join(exp, 'observations.jsonl'), observations);
  writeJsonl(path.join(exp, 'concepts.jsonl'), concepts);
  const cfg = {
    enabled: true, mode: 'live', api: { apiKey: 'fixture-key' }, deepJudge: { enabled: false },
    perception: { enabled: true, concepts: { enabled: true, batchMax: 12, dailyTokenCap: 120000, recall, auto: { enabled: true, retryDelayMs: 1, ...auto } } },
  };
  const core = initExperienceCore({ cfg, paths: { stateDir: dir }, log: () => {}, now });
  return { core, dir, exp };
}
function envKeyed(envKey, envObj) {
  // 测试用：env key 直接传已经哈希过的 envKey（core 对 env:<16hex> 原样保留）
  return { ...envObj, key: envKey };
}

// ── 1. 精确媒体命中 + 行格式/长度 + recall.jsonl ─────────────────────────────
{
  const { core, dir, exp } = makeCore();
  const media = MEDIA_A;
  const priv = envKeyed(ENV_A, { platform: 'qq', visibility: 'public' });
  const r = recallConceptLineForWake({ key: 'group:100', env: priv, mediaList: media, contextText: '' });
  assert.equal(r.mode, 'live');
  assert.equal(r.hit.conceptId, 'concept_a');
  assert.equal(r.hit.matchReason, 'media');
  assert.ok(r.line.startsWith('【你以前见过】'), `line 应以「你以前见过」开头：${r.line}`);
  assert.ok(r.line.includes('群友A'), 'line 应带名字');
  assert.ok(r.line.length <= 100, `line ≤100（实际 ${r.line.length}）：${r.line}`);
  assert.ok(r.line.length + 2 <= 120, 'prompt 增量（含换行）≤120');
  assert.equal(/\b(不要|必须|禁止|规则)\b/.test(r.line), false, '注入是描述不是指令');
  // dry：有行但不写 recall.jsonl
  const rd = recallConceptLineForWake({ key: 'group:100', env: priv, mediaList: media, contextText: '', dry: true });
  assert.equal(rd.line, r.line);
  await core.drain();
  assert.equal(readJsonl(path.join(exp, 'recall.jsonl')).length, 1, 'dry 不写；非 dry 命中写 1 行');
  const row = readJsonl(path.join(exp, 'recall.jsonl'))[0];
  assert.equal(row.conceptId, 'concept_a');
  assert.equal(row.env.key, ENV_A);
  assert.equal(row.matchReason, 'media');
  assert.ok(row.injectedHash && row.injectedChars === r.line.length, '只记 hash/字数，不记正文');
  assert.equal(JSON.stringify(row).includes(r.line), false, 'recall.jsonl 不含注入正文');
  assert.equal(fs.existsSync(path.join(exp, 'preview.jsonl')), false, 'live 不写 preview.jsonl');
  ok(`媒体精确命中：1 行「${r.line}」（${r.line.length} 字），dry 不写、非 dry 写 recall.jsonl（只记 hash）`);
}

// ── 2. variant 优先于 entity（同媒体身份） ──────────────────────────────────
{
  const entity = concept({ id: 'concept_entity', level: 'entity', nameGuess: '群友A', attributes: [{ key: '画面主体', value: '蓝发少女', evidenceIds: [] }, { key: '发色', value: '蓝色头发', evidenceIds: [] }], topic: '群友A（蓝发少女）' });
  const variant = concept({ id: 'concept_variant', level: 'variant', familyId: 'concept_entity', attributes: [{ key: '发色', value: '蓝色短发', evidenceIds: [] }, { key: '配饰', value: '花朵发饰', evidenceIds: [] }] });
  const { core } = makeCore({ concepts: [entity, variant] });
  const r = recallConceptLineForWake({ key: 'group:100', env: envKeyed(ENV_A, { platform: 'qq', visibility: 'public' }), mediaList: MEDIA_A });
  assert.equal(r.hit.conceptId, 'concept_variant', '同媒体命中时变体优先');
  ok(`variant 优先于 entity：命中 ${r.hit.conceptId}（${r.line}）`);
}

// ── 3. entity 身份行（无变体时） ───────────────────────────────────────────
{
  const entity = concept({ id: 'concept_entity', level: 'entity', nameGuess: '群友A', attributes: [{ key: '画面主体', value: '蓝发少女', evidenceIds: [] }, { key: '发色', value: '蓝色头发', evidenceIds: [] }], topic: '群友A（蓝发少女）' });
  const { core } = makeCore({ concepts: [entity] });
  const r = recallConceptLineForWake({ key: 'group:100', env: envKeyed(ENV_A, { platform: 'qq', visibility: 'public' }), mediaList: MEDIA_A });
  assert.equal(r.hit.level, 'entity');
  assert.ok(r.line.includes('蓝发少女') || r.line.includes('蓝色头发'), `entity 身份行：${r.line}`);
  ok(`entity 身份行兜底：${r.line}`);
}

// ── 4. name 整词兜底：仅无媒体命中时；「群友A子」不算 ────────────────────────
{
  const { core } = makeCore();
  const env = envKeyed(ENV_A, { platform: 'qq', visibility: 'public' });
  const hit = recallConceptLineForWake({ key: 'group:100', env, mediaList: MEDIA_NONE, contextText: '这是群友A，你见过的' });
  assert.equal(hit.hit.matchReason, 'name');
  assert.equal(hit.hit.conceptId, 'concept_a');
  const miss = recallConceptLineForWake({ key: 'group:100', env, mediaList: MEDIA_NONE, contextText: '群友A子今天没来' });
  assert.equal(miss.hit, null, '「群友A子」不是整词命中');
  // 媒体命中时不走 name 通道（matchReason 仍是 media）
  const mediaHit = recallConceptLineForWake({ key: 'group:100', env, mediaList: MEDIA_A, contextText: '群友A' });
  assert.equal(mediaHit.hit.matchReason, 'media');
  ok('name 整词兜底：无媒体命中才用；「群友A子」不算');
}

// ── 5. env / visibility 严格隔离 ───────────────────────────────────────────
{
  // A 群概念不进 B 群；私聊概念不进公开；公开概念可进私聊
  const { core } = makeCore({ concepts: [concept({ envKeys: [ENV_A] })] });
  const rB = recallConceptLineForWake({ key: 'group:200', env: envKeyed(ENV_B, { platform: 'qq', visibility: 'public' }), mediaList: MEDIA_A });
  assert.equal(rB.hit, null, 'A 群概念不进 B 群');
  const pub = makeCore({ concepts: [concept({ visibility: 'private', everPrivate: true, envKeys: [ENV_PRIV] })] });
  const rPub = recallConceptLineForWake({ key: 'group:100', env: envKeyed(ENV_A, { platform: 'qq', visibility: 'public' }), mediaList: MEDIA_A });
  assert.equal(rPub.hit, null, '私聊概念不进公开环境（即使媒体命中）');
  const rPriv = recallConceptLineForWake({ key: 'private:9', env: envKeyed(ENV_PRIV, { platform: 'qq', visibility: 'private' }), mediaList: MEDIA_A });
  assert.equal(rPriv.mode, 'live');
  ok('env/visibility 隔离：A 群不进 B 群、私聊概念不进公开环境');
}

// ── 6. 状态门槛：disputed/archived/invalidated/低置信 永不注入；每轮最多 1 行 ─
{
  for (const status of ['disputed', 'archived', 'invalidated']) {
    const { core } = makeCore({ concepts: [concept({ status })] });
    const r = recallConceptLineForWake({ key: 'group:100', env: envKeyed(ENV_A, { platform: 'qq', visibility: 'public' }), mediaList: MEDIA_A });
    assert.equal(r.hit, null, `${status} 不注入`);
  }
  const { core } = makeCore({ concepts: [concept({ confidence: 0.3 })] });
  assert.equal(recallConceptLineForWake({ key: 'group:100', env: envKeyed(ENV_A, { platform: 'qq', visibility: 'public' }), mediaList: MEDIA_A }).hit, null, '低置信不注入');
  // 两条都能命中 → 只出 1 行
  const c2 = concept({ id: 'concept_b', mediaIds: ['md5:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'], nameGuess: '旧名' });
  const { core: core2 } = makeCore({ concepts: [concept(), c2] });
  const r2 = recallConceptLineForWake({ key: 'group:100', env: envKeyed(ENV_A, { platform: 'qq', visibility: 'public' }), mediaList: MEDIA_A });
  assert.ok(r2.line && typeof r2.line === 'string');
  assert.equal(r2.line.split('【你以前见过】').length - 1, 1, '每轮最多 1 行');
  ok('disputed/archived/invalidated/低置信不注入；每轮最多 1 行');
}

// ── 7. killswitch：recall.live=false → 回滚 shadow（不注入、不写盘） ────────
{
  const { core, exp } = makeCore({ recall: { live: false } });
  const r = recallConceptLineForWake({ key: 'group:100', env: envKeyed(ENV_A, { platform: 'qq', visibility: 'public' }), mediaList: MEDIA_A });
  assert.equal(r.mode, 'shadow');
  assert.equal(r.line, '', 'live=false 不注入');
  await core.drain();
  assert.equal(fs.existsSync(path.join(exp, 'recall.jsonl')), false, 'shadow 不写 recall');
  assert.equal(fs.existsSync(path.join(exp, 'preview.jsonl')), false, 'shadow 也不写 preview（preview 路径已关）');
  ok('killswitch recall.live=false：不注入、不写 recall/preview（可回滚 shadow）');
}

// ── 8. 媒体身份落盘：观察被清理后仍精确命中 ────────────────────────────────
{
  const c = concept({ observationRefs: ['obs_pruned'], mediaIds: ['md5:dddddddddddddddddddddddddddddddd'], envKeys: [ENV_A] });
  const { core } = makeCore({ observations: [obs()], concepts: [c] });
  const media = [{ kind: 'image', file: 'dddddddddddddddddddddddddddddddd.jpg' }];
  const r = recallConceptLineForWake({ key: 'group:100', env: envKeyed(ENV_A, { platform: 'qq', visibility: 'public' }), mediaList: media });
  assert.equal(r.hit.conceptId, 'concept_a');
  ok('媒体身份落盘 mediaIds：观察被清理后仍能精确命中');
}

// ── 9. 自动归纳：mock 时钟跑一次 → 新观察处理、不重复、成本进 ledger、preview 零新增 ─
{
  const dir = tmp();
  const exp = path.join(dir, 'experience');
  const observations = [
    obs({ id: 'obs_i1', at: T0 - 1800e3, context: '这是群友A' }),
    obs({ id: 'obs_i2', at: T0 - 1700e3, context: '又是群友A' }),
    obs({ id: 'obs_i3', at: T0 - 1600e3, context: '群友A的表情' }),
  ];
  let clock = T0;
  const { core } = makeCore({ observations, concepts: [], dir, now: () => clock, auto: { retryDelayMs: 1 } });
  let calls = 0;
  let mockRefs = ['obs_i1', 'obs_i2', 'obs_i3'];
  const fetchImpl = async () => {
    calls += 1;
    const payload = { concepts: [{ action: 'create', topic: '蓝发戴花角色「群友A」', summary: '蓝色短发、花朵发饰的卡通角色。', nameGuess: '群友A', attributes: [{ key: '发色', value: '蓝色短发', evidenceIds: [mockRefs[0]] }], observationRefs: mockRefs.slice(), confidence: 0.9 }] };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(payload) } }], usage: { prompt_tokens: 1200, completion_tokens: 200, total_tokens: 1400 } }) };
  };
  const r1 = await maybeAutoInduceConcepts({ fetchImpl });
  assert.equal(r1.ok, true);
  assert.ok(r1.batches >= 1, `应跑至少 1 批：${JSON.stringify(r1)}`);
  assert.ok(r1.created >= 1, `created≥1：${JSON.stringify(r1)}`);
  assert.ok(r1.tokens > 0 && r1.costCny > 0, `成本记账：${r1.tokens} tokens / ¥${r1.costCny}`);
  await core.drain();
  const processed = JSON.parse(fs.readFileSync(path.join(exp, 'concept-processed.json'), 'utf8')).ids || [];
  for (const id of ['obs_i1', 'obs_i2', 'obs_i3']) assert.ok(processed.includes(id), `processed 含 ${id}`);
  const ledger = JSON.parse(fs.readFileSync(path.join(exp, 'concept-ledger.json'), 'utf8'));
  assert.ok(Number(ledger.tokens) > 0 && Number(ledger.costCny) > 0, `concept-ledger 有成本：tokens=${ledger.tokens} cost=${ledger.costCny}`);
  assert.equal(fs.existsSync(path.join(exp, 'preview.jsonl')), false, '自动归纳不写 preview');
  // 同一时钟再跑：不重复处理
  const callsBefore = calls;
  const r2 = await maybeAutoInduceConcepts({ fetchImpl });
  await core.drain();
  assert.equal(r2.batches || 0, 0, `第二次不重复跑批：${JSON.stringify(r2)}`);
  assert.equal(calls, callsBefore, '第二次没新模型调用');
  assert.equal(r2.tokens || 0, 0, '第二次无额外 token');
  // 推进 6h+ 加新观察：会再处理新观察（按时间闸 due）
  clock = T0 + 7 * 3600e3;
  const added = await core.observePerception({ kind: 'image', envKey: 'group:100', caption: '蓝发戴花卡通角色', context: '还是群友A', sourceRef: 'media:md5:eeee|1', at: clock - 60e3 });
  assert.equal(added.ok, true, `新增观察成功：${JSON.stringify(added)}`);
  mockRefs = [added.id];
  const r3 = await maybeAutoInduceConcepts({ fetchImpl });
  assert.ok(r3.batches >= 1, `新观察会被处理：${JSON.stringify(r3)}`);
  assert.ok(r3.created >= 1, '新观察产生新 concept');
  ok('自动归纳：mock 时钟跑一次处理 pending、processed 落盘、成本进 ledger、不写 preview、不重复；6h 后新观察会再跑');
}

// ── 10. 失败重试 ≤2（前两次失败、第三次成功） ────────────────────────────────
{
  const dir = tmp();
  let attempts = 0;
  const fetchImpl = async () => {
    attempts += 1;
    if (attempts <= 2) return { ok: false, status: 502, json: async () => ({}) };
    const payload = { concepts: [{ action: 'create', topic: '蓝发戴花角色「群友A」', summary: '蓝色短发。', nameGuess: '群友A', attributes: [{ key: '发色', value: '蓝色短发', evidenceIds: ['obs_r1'] }], observationRefs: ['obs_r1', 'obs_r2'], confidence: 0.9 }] };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(payload) } }], usage: { total_tokens: 800 } }) };
  };
  const { core } = makeCore({ observations: [obs({ id: 'obs_r1', context: '这是群友A' }), obs({ id: 'obs_r2', context: '又是群友A', sourceRef: 'media:md5:bbbb', tags: ['md5:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'], mediaId: 'md5:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', at: T0 - 1700e3 })], concepts: [], dir, auto: { retryDelayMs: 1, retries: 2 } });
  const r = await maybeAutoInduceConcepts({ fetchImpl });
  assert.equal(attempts, 3, `失败 2 次后第 3 次成功（实际 ${attempts} 次）`);
  assert.ok(r.batches >= 1 && r.created >= 1, `失败重试后成功：${JSON.stringify(r)}`);
  assert.ok(r.failed >= 2, `failed 记账≥2：${r.failed}`);
  ok('自动归纳失败重试 ≤2（前两次 502、第三次成功，成本记账）');
}

// ── 11. 压缩 concepts.jsonl / recall.jsonl 裁剪 ─────────────────────────────
{
  const { core, exp } = makeCore();
  const cfile = path.join(exp, 'concepts.jsonl');
  const c1 = concept();
  const c2 = { ...concept({ id: 'concept_b' }), version: 2, updatedAt: T0 };
  writeJsonl(cfile, [c1, c1, c2]);   // append 残留
  const before = readJsonl(cfile).length;
  const r = await maybeCompactConcepts({ force: true });
  await core.drain();
  assert.equal(r.compacted, true);
  const afterRows = readJsonl(cfile);
  assert.equal(afterRows.length, 2, `压缩为每个 id 最新一行（${before} → ${afterRows.length}）`);
  assert.deepEqual(afterRows.map((x) => x.id).sort(), ['concept_a', 'concept_b']);
  // recall.jsonl：超过 logMaxRows 时命中写入会触发裁剪，只留最近 N 行
  const d2 = tmp();
  const r2 = makeCore({ recall: { logMaxRows: 100 }, dir: d2 });
  const exp2 = path.join(d2, 'experience');
  writeJsonl(path.join(exp2, 'recall.jsonl'), Array.from({ length: 120 }, (_, i) => ({ kind: 'concept-recall-live', at: T0 + i, conceptId: 'x', injectedHash: `h${i}` })));
  // 重新加载（core 已初始化，行数由 record 时懒数）→ 触发一次命中写入后裁剪到 100
  recallConceptLineForWake({ key: 'group:100', env: envKeyed(ENV_A, { platform: 'qq', visibility: 'public' }), mediaList: MEDIA_A });
  await r2.core.drain();
  const recallRows = readJsonl(path.join(exp2, 'recall.jsonl'));
  assert.equal(recallRows.length, 100, `recall.jsonl 超限裁剪到 100（实际 ${recallRows.length}）`);
  assert.ok(String(recallRows[recallRows.length - 1].injectedHash || '').length > 0);
  const stats = getConceptRecallStats();
  assert.equal(stats.enabled, true);
  ok('concepts.jsonl 压缩：append 残留 → 每个 id 最新一行；recall.jsonl 超限裁剪到 logMaxRows');
}

// ── 12. backfillConceptMediaIds 幂等 ───────────────────────────────────────
{
  const { core, exp } = makeCore({ concepts: [concept({ mediaIds: undefined })] });
  const b1 = backfillConceptMediaIds();
  await core.drain();
  assert.equal(b1.updated, 1);
  const b2 = backfillConceptMediaIds();
  await core.drain();
  assert.equal(b2.updated, 0, '第二次回填 0（幂等）');
  const rows = readJsonl(path.join(exp, 'concepts.jsonl'));
  assert.ok(rows[0].mediaIds.includes('md5:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'));
  ok('backfillConceptMediaIds 幂等，mediaIds 落盘');
}

resetExperienceCore();
console.log(`\n全部通过：${n} 项`);
