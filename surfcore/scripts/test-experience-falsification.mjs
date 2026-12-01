#!/usr/bin/env node
// P1 阶段 2：教训证据台账 + Beta 后验 + 反证生命周期（数据层 shadow，不注入）
// 运行：node scripts/test-experience-falsification.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  initExperienceCore, resetExperienceCore, buildExperienceBlock, recordLessonEvidence,
  rankLessons, listLessons, getLessonStats,
} from '../src/experience-core.js';

const AT = Date.UTC(2026, 0, 10, 12, 0, 0);
let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p2-falsify-'));
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const jsonResponse = (obj, usage = {}) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(obj) } }], usage: { prompt_tokens: 100, completion_tokens: 60, total_tokens: 160, ...usage } }) });

function record(id, envKey, extra = {}) {
  return {
    id, kind: 'self', experienceType: 'episodic', at: AT,
    env: { key: envKey, platform: 'qq', visibility: envKey.startsWith('private:') ? 'private' : 'public', people: [], selfNames: [] },
    action: { type: 'speak', steps: [{ type: 'speak', what: '说话' }] },
    context: { before: [], after: [{ at: AT + 1000, personId: 'p', name: '群友', text: '嗯', isSelf: false }] },
    outcome: { goalReached: null, feedback: { direct: true, valence: 0, type: 'ambiguous', evidence: [], confidence: 0.3, judge: 'pending_deep' }, cost: {} },
    evaluation: extra.evaluation || null,
    schema: { status: 'pending', text: '', updatedAt: AT }, status: 'finalized', judge: 'pending_deep', deepJudgeStatus: 'pending', updatedAt: AT,
  };
}

function lessonRow({ id = 'lesson_test', envKey = 'group:A', contextId = 'ctx', goalId = 'goal', strategy = 'speak', text = '测试教训', evidence = [] } = {}) {
  return {
    id, kind: 'lesson', v: 2, source: 'deepJudge', text, claim: text,
    envKey, scope: { envKey, contextId, goalId, strategy },
    confidence: 0.9, status: 'candidate', evidence,
    at: AT, createdAt: AT, updatedAt: AT, validFrom: AT, validTo: null,
  };
}

function makeCore({ records = [], lessons = [], dir = tmpDir(), clock = { t: AT }, cfg = {} } = {}) {
  resetExperienceCore();
  fs.mkdirSync(path.join(dir, 'experience'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'experience', 'records.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''));
  fs.writeFileSync(path.join(dir, 'experience', 'lessons.jsonl'), lessons.map((l) => JSON.stringify(l)).join('\n') + (lessons.length ? '\n' : ''));
  const core = initExperienceCore({
    cfg: { enabled: true, mode: 'shadow', envs: [], deepJudge: { autoRun: false }, ...cfg, lessons: { enabled: true, injection: { enabled: false }, clusters: { enabled: false }, ...(cfg.lessons || {}) } },
    paths: { stateDir: dir }, log: () => {}, now: () => clock.t,
  });
  return { core, dir, clock, exp: path.join(dir, 'experience') };
}

const SCOPE_A = { envKey: 'group:A', contextId: 'ctx', goalId: 'goal', strategy: 'speak' };
const SCOPE_B = { envKey: 'group:B', contextId: 'ctx', goalId: 'goal', strategy: 'speak' };
const baseRecords = () => [
  record('r1', 'group:A'),
  ...Array.from({ length: 8 }, (_, i) => record(`rA${i + 2}`, 'group:A')),
  ...Array.from({ length: 4 }, (_, i) => record(`rN${i + 1}`, 'group:A')),
  record('rB1', 'group:B'),
];

// ── 1. 同 independentKey 只算 1 票；同事件同日多转述不涨分 ─────────────────────
{
  const { core, exp } = makeCore({ records: baseRecords(), lessons: [lessonRow()] });
  const r1 = await recordLessonEvidence({ lessonId: 'lesson_test', recordId: 'r1', sourceType: 'deep_judge', polarity: 1, confidence: 1, scope: SCOPE_A, eventRoot: 'event-X', dimensions: ['factual'] });
  assert.equal(r1.ok, true);
  const alpha1 = r1.posterior.alpha;
  for (let i = 0; i < 3; i += 1) {
    const rr = await recordLessonEvidence({ lessonId: 'lesson_test', recordId: 'r1', sourceType: i === 0 ? 'adapter_verified' : 'model_inference', polarity: 1, confidence: 1, scope: SCOPE_A, eventRoot: 'event-X' });
    assert.equal(rr.ok, true);
    assert.equal(rr.posterior.alpha, alpha1, '同 independentKey 重复转述不涨 α');
    assert.equal(rr.evidence.counted, false);
    assert.equal(rr.evidence.deduped, true);
  }
  await core.drain();
  const row = readJsonl(path.join(exp, 'lessons.jsonl')).filter((l) => l.id === 'lesson_test').pop();
  assert.ok(row.evidence.length >= 5, '重复证据保留审计但标记 deduped');
  assert.equal(row.evidence.filter((e) => e.counted !== false).length, 1, '只有第一条独立证据计入 α/β');
  ok('证据去重：同一 independentKey（同环境+同事件根+同日）多条转述只算 1 票，不涨分；重复证据留档可审计');
}

// ── 2. social_reaction 永不进 α/β ────────────────────────────────────────────
{
  const { core } = makeCore({ records: baseRecords(), lessons: [lessonRow()] });
  const before = core.listLessons()[0].posterior;
  for (const polarity of [1, -1, 1]) {
    const r = await recordLessonEvidence({ lessonId: 'lesson_test', recordId: 'r1', sourceType: 'social_reaction', polarity, confidence: 1, scope: SCOPE_A, eventRoot: `social-${polarity}` });
    assert.equal(r.ok, true);
    assert.equal(r.posterior.alpha, before.alpha);
    assert.equal(r.posterior.beta, before.beta);
    assert.equal(r.evidence.note, 'social_not_counted');
  }
  const after = core.listLessons()[0].posterior;
  assert.deepEqual(after, before);
  // model_inference：权重低、不计入独立性（只当假设生成器，不当独立票）
  const mi = await recordLessonEvidence({ lessonId: 'lesson_test', recordId: 'r1', sourceType: 'model_inference', polarity: 1, confidence: 1, scope: SCOPE_A, eventRoot: 'mi-1', dimensions: ['factual'] });
  assert.equal(mi.evidence.independent, false);
  assert.ok(mi.posterior.alpha > before.alpha, 'model_inference 低权重计入 α');
  assert.equal(mi.posterior.independentEvidenceCount, before.independentEvidenceCount, 'model_inference 不计入独立性');
  ok('社交附和（social_reaction）：只记录、永不改 α/β；model_inference 低权重但不计独立票（只当假设生成器）');
}

// ── 3. 跨环境反例不使原经验 invalidated，只记旁证 ─────────────────────────────
{
  const { core, exp } = makeCore({ records: baseRecords(), lessons: [lessonRow()] });
  const base = (await recordLessonEvidence({ lessonId: 'lesson_test', recordId: 'r1', sourceType: 'deep_judge', polarity: 1, confidence: 1, scope: SCOPE_A, eventRoot: 'e1', dimensions: ['factual'] })).posterior;
  for (let i = 0; i < 3; i += 1) {
    const r = await recordLessonEvidence({ lessonId: 'lesson_test', recordId: 'rB1', sourceType: 'deep_judge', polarity: -1, confidence: 1, scope: SCOPE_B, eventRoot: `cross-${i}`, dimensions: ['factual'] });
    assert.equal(r.ok, true);
    assert.equal(r.evidence.counted, false);
    assert.equal(r.evidence.note, 'cross_env');
    assert.equal(r.status, 'candidate', '跨环境反例不能推进生命周期');
    assert.deepEqual(r.posterior, base, '跨环境反例不更新 α/β');
  }
  await core.drain();
  const row = readJsonl(path.join(exp, 'lessons.jsonl')).filter((l) => l.id === 'lesson_test').pop();
  assert.ok(row.evidence.some((e) => e.note === 'cross_env'), '跨环境反例作为旁证保留');
  ok('跨环境反例：环境不一致 → 不生效、只记旁证，原经验 posterior/status 不变');
}

// ── 4. active（≥5 独立证据且均值≥0.7）→ challenged（独立反证权重≥2）───────────
{
  const { core } = makeCore({ records: baseRecords(), lessons: [lessonRow()], cfg: { lessons: { enabled: true, weeklyIndependentMax: 100 } } });
  let last = null;
  for (let i = 0; i < 5; i += 1) {
    last = await recordLessonEvidence({ lessonId: 'lesson_test', recordId: `rA${i + 2}`, sourceType: 'deep_judge', polarity: 1, confidence: 1, scope: SCOPE_A, eventRoot: `pos-${i}`, dimensions: ['factual'], at: AT + i * 86400000 });
  }
  assert.equal(last.status, 'active', '5 条独立正证据 → active');
  assert.ok(last.posterior.mean >= 0.7);
  assert.ok(last.posterior.independentEvidenceCount >= 5);
  // 2 条同 scope 独立反例，每条权重 1 → challenged
  await recordLessonEvidence({ lessonId: 'lesson_test', recordId: 'rN1', sourceType: 'deep_judge', polarity: -1, confidence: 1, scope: SCOPE_A, eventRoot: 'neg-1', dimensions: ['factual'], at: AT + 5 * 86400000 });
  const c = await recordLessonEvidence({ lessonId: 'lesson_test', recordId: 'rN2', sourceType: 'deep_judge', polarity: -1, confidence: 1, scope: SCOPE_A, eventRoot: 'neg-2', dimensions: ['factual'], at: AT + 6 * 86400000 });
  assert.equal(c.status, 'challenged', '独立反证权重 ≥2 → challenged');
  assert.ok(c.posterior.independentNegativeWeight >= 2);
  assert.equal(c.posterior.independentEvidenceCount >= 5, true);
  ok('生命周期：独立证据≥5 且均值≥0.7 → active；同 scope 独立反证权重≥2 → challenged');
}

// ── 5. 反例足够 + 均值低 → invalidated；只失效不硬删、反例可查 ──────────────────
{
  const { core } = makeCore({ records: baseRecords(), lessons: [lessonRow()], cfg: { lessons: { enabled: true, weeklyIndependentMax: 100 } } });
  for (let i = 0; i < 5; i += 1) await recordLessonEvidence({ lessonId: 'lesson_test', recordId: `rA${i + 2}`, sourceType: 'deep_judge', polarity: 1, confidence: 1, scope: SCOPE_A, eventRoot: `pos-${i}`, dimensions: ['factual'], at: AT + i * 86400000 });
  for (let i = 0; i < 2; i += 1) await recordLessonEvidence({ lessonId: 'lesson_test', recordId: `rN${i + 1}`, sourceType: 'deep_judge', polarity: -1, confidence: 1, scope: SCOPE_A, eventRoot: `neg-${i}`, dimensions: ['factual'], at: AT + (5 + i) * 86400000 });
  let last = null;
  for (let i = 0; i < 10; i += 1) {
    last = await recordLessonEvidence({ lessonId: 'lesson_test', recordId: `rA${(i % 5) + 2}`, sourceType: 'deep_judge', polarity: -1, confidence: 1, scope: SCOPE_A, eventRoot: `negx-${i}`, dimensions: ['factual'], at: AT + (7 + i) * 86400000 });
  }
  assert.equal(last.status, 'invalidated', 'α+β≥10 且均值≤0.35 → invalidated');
  assert.equal(last.validTo !== null, true, 'validTo 必须落双时间');
  const row = core.listLessons().find((l) => l.id === 'lesson_test');
  assert.equal(row.status, 'invalidated');
  assert.ok(row.evidence.filter((e) => e.polarity === -1).length >= 10, '反例保留可审计');
  assert.equal(row.validFrom > 0 && row.validTo >= row.validFrom, true);
  // rankLessons 默认排除失效；显式 includeInvalidated 仍可查到
  assert.equal(rankLessons(SCOPE_A, {}).some((x) => x.id === 'lesson_test'), false);
  const all = rankLessons(SCOPE_A, { includeInvalidated: true });
  assert.ok(all.some((x) => x.id === 'lesson_test' && x.status === 'invalidated'));
  ok('invalidated：α+β≥10 且均值≤0.35 → 失效（validTo 落盘）；只失效不硬删，反例/rank(includeInvalidated) 仍可查');
}

// ── 6. 重启/重放幂等：从 lessons.jsonl 重建，不依赖内存；重复证据不再涨分 ─────
{
  const dir = tmpDir();
  const { core } = makeCore({ records: baseRecords(), lessons: [lessonRow()], dir, cfg: { lessons: { enabled: true, weeklyIndependentMax: 100 } } });
  for (let i = 0; i < 2; i += 1) await recordLessonEvidence({ lessonId: 'lesson_test', recordId: `rA${i + 2}`, sourceType: 'deep_judge', polarity: 1, confidence: 1, scope: SCOPE_A, eventRoot: `ev-${i}`, dimensions: ['factual'], at: AT + i * 86400000 });
  await core.drain();
  const before = core.listLessons().find((l) => l.id === 'lesson_test');
  assert.ok(before.evidence.length >= 3);
  // 直接重开指向同一目录（不覆盖文件）→ 从 lessons.jsonl 重建
  resetExperienceCore();
  const reopened = initExperienceCore({ cfg: { enabled: true, mode: 'shadow', envs: [], deepJudge: { autoRun: false }, lessons: { enabled: true, weeklyIndependentMax: 100 } }, paths: { stateDir: dir }, log: () => {}, now: () => AT + 2 * 86400000 });
  const after = reopened.listLessons().find((l) => l.id === 'lesson_test');
  assert.equal(after.posterior.alpha, before.posterior.alpha);
  assert.equal(after.posterior.beta, before.posterior.beta);
  assert.equal(after.status, before.status);
  // 重启后同一 independentKey 再次记录 → 仍然 deduped，不涨分
  const dup = await reopened.recordLessonEvidence({ lessonId: 'lesson_test', recordId: 'rA2', sourceType: 'deep_judge', polarity: 1, confidence: 1, scope: SCOPE_A, eventRoot: 'ev-0', dimensions: ['factual'], at: AT });
  assert.equal(dup.evidence.counted, false);
  assert.equal(dup.evidence.deduped, true);
  assert.equal(dup.posterior.alpha, before.posterior.alpha);
  ok('重启/重放幂等：lessons.jsonl 重建 posterior/status 一致；重复 evidenceKey 重启后仍不涨分');
}

// ── 7. evidence 可追溯（recordId 存在）+ 旧 lesson 迁移 + 社交不进 β ───────────
{
  const legacy = { id: 'lesson_legacy', kind: 'lesson', source: 'deepJudge', at: AT, envKey: 'group:A', recordId: 'r1', text: '旧教训', confidence: 0.8, status: 'candidate' };
  const { core } = makeCore({ records: baseRecords(), lessons: [legacy] });
  const l = core.listLessons().find((x) => x.id === 'lesson_legacy');
  assert.equal(l.v, 2);
  assert.ok(Array.isArray(l.evidence) && l.evidence.length >= 1, '旧 lesson 自动补 evidence[]');
  assert.equal(l.evidence[0].recordId, 'r1');
  assert.ok(Number(l.evidence[0].at) > 0);
  assert.equal(typeof l.posterior.alpha, 'number');
  assert.equal(l.status, 'candidate');
  // 证据 recordId 可追溯：不存在的 recordId 直接拒绝
  const evr = await recordLessonEvidence({ lessonId: 'lesson_legacy', recordId: 'missing-record', sourceType: 'deep_judge', polarity: 1, scope: SCOPE_A });
  assert.equal(evr.ok, false);
  assert.equal(evr.reason, 'record_not_found', '不存在的 recordId 不能当证据（可追溯性）');
  ok('证据可追溯：recordId 必须存在于 records；旧 lesson 自动升级 evidence[]/Beta schema');
}

// ── 8. shadow：buildExperienceBlock 不读 lessons，注入块逐字节不变 ─────────────
{
  const recs = baseRecords();
  const plain = makeCore({ records: recs, lessons: [] });
  const withLessons = makeCore({ records: recs, lessons: [lessonRow({ text: '注入无关的教训' })] });
  const env = { key: 'group:A', platform: 'qq', visibility: 'public', people: [], selfNames: [] };
  const b1 = await plain.core.buildExperienceBlock(env, { dry: true });
  const b2 = await withLessons.core.buildExperienceBlock(env, { dry: true });
  assert.equal(b2, b1, 'lessons 数据不能影响注入块（逐字节）');
  // 非 dry 同 prompt 字节也由 A/B 回归保证；这里再断言块内无教训文本
  const blockWith = await withLessons.core.buildExperienceBlock(env);
  assert.equal(String(blockWith).includes('注入无关的教训'), false);
  ok('shadow：buildExperienceBlock 不读 lessons，教训不影响注入块（逐字节相同）');
}


// ── 9. P1-1 生产路径（upsertLessonFromDeepJudge）跨环境不计数 ──────────────────
{
  const recs = [record('uA', 'group:A'), record('uB', 'group:B')];
  for (const r of recs) { r.context.after[0].text = '你答错了'; r.context.after[0].personId = 'owner-1'; }
  const { core } = makeCore({
    records: recs, lessons: [],
    cfg: { api: { apiKey: 'x' }, deepJudge: { autoRun: false, enabled: true }, lessons: { enabled: true, weeklyIndependentMax: 100, ownerId: 'owner-1' } },
  });
  const mock = {
    direct: true, valence: -1, type: 'corrected',
    evidence: [{ from: 'after', text: '你答错了' }], confidence: 0.9, reason: '被纠正',
    evaluation: { factual: { value: -1, evidence: [{ from: 'after', text: '你答错了' }], reason: '事实错' } },
    lessonCandidate: { text: '统一教训文本：不要答错', confidence: 0.85 },
  };
  const fetchImpl = async (url, opts) => {
    const prompt = JSON.parse(opts.body).messages[1].content;
    return jsonResponse(mock);
  };
  const out = await core.deepJudgeTick({ fetchImpl });
  assert.equal(out.judged, 2);
  await core.drain();
  const ls = core.listLessons().filter((l) => (l.text || '').includes('统一教训文本'));
  assert.equal(ls.length, 1, '同文本只保留一条 lesson（按 claim 去重）');
  const evs = ls[0].evidence || [];
  const counted = evs.filter((e) => e.counted !== false);
  assert.equal(counted.length, 1, '只有第一环境的记录计入 α/β');
  assert.ok(evs.some((e) => e.counted === false && ['cross_env', 'cross_scope', 'cross_goal'].includes(e.note)), '另一环境的证据记旁证');
  assert.equal(ls[0].posterior.independentEvidenceCount, 1);
  assert.equal(core.rankLessons({ envKey: 'group:B' }, { includeChallenged: true }).some((x) => x.id === ls[0].id), false, 'rankLessons(B) 不应返回 A 环境的经验');
  ok('P1-1：生产写入口 upsertLessonFromDeepJudge 做 scope 匹配；跨环境只记 cross_env 旁证、不计数、rank(B) 查不到');
}

// ── 10. P1-2 prune 不能丢刚写入的证据（单 record tick 必现用例）───────────────
{
  const recs = [record('p1', 'group:A')];
  recs[0].context.after[0].text = '你答错了';
  recs[0].context.after[0].personId = 'owner-1';
  const { core } = makeCore({
    records: recs, lessons: [], clock: { t: AT },
    cfg: { api: { apiKey: 'x' }, deepJudge: { autoRun: false, enabled: true }, lessons: { enabled: true, weeklyIndependentMax: 100, ownerId: 'owner-1' } },
  });
  const mock = {
    direct: true, valence: -1, type: 'corrected', evidence: [{ from: 'after', text: '你答错了' }], confidence: 0.9, reason: '被纠正',
    evaluation: { factual: { value: -1, evidence: [{ from: 'after', text: '你答错了' }], reason: '事实错' } },
    lessonCandidate: { text: '不要答错（prune 用例）', confidence: 0.85 },
  };
  await core.deepJudgeTick({ fetchImpl: async () => jsonResponse(mock) });
  // 立刻跑维护（内部 pruneLessons 会读 lessons.jsonl；之前 append 未落盘会把新 lesson 从内存删掉）
  await core.updateSceneProfiles();
  await core.drain();
  const row = core.listLessons().find((l) => (l.text || '').includes('不要答错'));
  assert.ok(row, 'prune 不能把刚写入的 lesson 从内存删掉');
  assert.ok((row.evidence || []).length >= 1, 'prune 不能丢证据');
  assert.ok((row.evidence || []).some((e) => e.counted !== false), '证据仍可计数');
  ok('P1-2：updateSceneProfiles→pruneLessons 先 await 待写 append；单 record tick 后 lesson/evidence 不丢');
}

// ── 11. P1-3 maxEvidencePerLesson 消费 + invalidated 终态保护 ─────────────────
{
  const { core } = makeCore({ records: baseRecords(), lessons: [lessonRow({ id: 'lesson_cap' })], cfg: { lessons: { enabled: true, maxEvidencePerLesson: 10, weeklyIndependentMax: 100 } } });
  for (let i = 0; i < 15; i += 1) {
    await recordLessonEvidence({ lessonId: 'lesson_cap', recordId: `rA${(i % 5) + 2}`, sourceType: 'deep_judge', polarity: 1, confidence: 1, scope: SCOPE_A, eventRoot: `cap-${i}`, dimensions: ['factual'], at: AT + i * 3600e3 });
  }
  await core.drain();
  const l = core.listLessons().find((x) => x.id === 'lesson_cap');
  assert.ok((l.evidence || []).length <= 10, `evidence 上限 10 生效（实际 ${l.evidence.length}）`);
  assert.ok(l.evidenceTrimmed && l.evidenceTrimmed.evicted.length >= 1, '淘汰留审计 evidenceTrimmed');
  // invalidated 终态不淘汰：直接构造一条 invalidated lesson 15 条证据
  const inv = lessonRow({ id: 'lesson_inv' });
  inv.status = 'invalidated';
  inv.evidence = Array.from({ length: 15 }, (_, i) => ({ recordId: `r${i}`, sourceType: 'deep_judge', sourceFamily: 'deep_judge', independentKey: `group:A|e${i}|2026-01-10`, eventKey: `group:A|e${i}|2026-01-10`, familyKey: `group:A|deep_judge|2026-01-10`, polarity: i % 2 ? -1 : 1, weight: 1, confidence: 1, at: AT + i, scope: SCOPE_A, dimensions: ['factual'], independent: true, counted: true }));
  inv.posterior = { alpha: 1, beta: 1, mean: 0.5 };
  const core2 = makeCore({ records: baseRecords(), lessons: [inv], cfg: { lessons: { enabled: true, maxEvidencePerLesson: 10 } } });
  const invRow = core2.core.listLessons().find((x) => x.id === 'lesson_inv');
  assert.equal(invRow.status, 'invalidated');
  assert.equal((invRow.evidence || []).length, 15, 'invalidated 终态不淘汰证据（保留反例/审计）');
  assert.ok(invRow.evidenceOversize && invRow.evidenceOversize.note === 'invalidated_terminal_protected');
  ok('P1-3：maxEvidencePerLesson 真正消费（非终态淘汰最旧+审计）；invalidated 终态不淘汰、标记 oversize');
}

// ── 12. P1-4 默认 scope 严格 + P1-5 user_statement 门槛 + P1-6 族/周上限 ──────
{
  const lesson = lessonRow({ id: 'lesson_scope' });
  const { core } = makeCore({
    records: baseRecords(), lessons: [lesson],
    cfg: { lessons: { enabled: true, ownerId: 'owner-1', weeklyIndependentMax: 100 } },
  });
  // 默认从 record.env.key 取：A 记录 → 计数
  let r = await recordLessonEvidence({ lessonId: 'lesson_scope', recordId: 'r1', sourceType: 'deep_judge', polarity: 1, confidence: 1, dimensions: ['factual'], eventRoot: 'scope-a' });
  assert.equal(r.evidence.counted, true);
  assert.match(r.evidence.scope.envKey, /^env:[a-f0-9]{16}$/, '默认 scope 从 record.env.key 取并做 HMAC 掩码');
  // B 记录默认 scope → 跨环境不计数（不是静默回落到 lesson envKey）
  r = await recordLessonEvidence({ lessonId: 'lesson_scope', recordId: 'rB1', sourceType: 'deep_judge', polarity: 1, confidence: 1, dimensions: ['factual'], eventRoot: 'scope-b' });
  assert.equal(r.evidence.counted, false);
  assert.equal(r.evidence.note, 'cross_env');
  // 显式 scope:{} → 缺 envKey，不计数
  r = await recordLessonEvidence({ lessonId: 'lesson_scope', recordId: 'r1', sourceType: 'deep_judge', polarity: 1, confidence: 1, dimensions: ['factual'], eventRoot: 'scope-empty', scope: {} });
  assert.equal(r.evidence.counted, false);
  assert.equal(r.evidence.note, 'missing_scope');
  // user_statement：非 owner / 不可追溯 / owner+可追溯
  r = await recordLessonEvidence({ lessonId: 'lesson_scope', recordId: 'r1', sourceType: 'user_statement', polarity: 1, personId: '999', scope: SCOPE_A, eventRoot: 'us-1' });
  assert.equal(r.evidence.counted, false);
  assert.equal(r.evidence.note, 'user_statement_not_owner');
  r = await recordLessonEvidence({ lessonId: 'lesson_scope', sourceType: 'user_statement', polarity: 1, personId: 'owner-1', scope: SCOPE_A, eventRoot: 'us-2' });
  assert.equal(r.evidence.counted, false);
  assert.equal(r.evidence.note, 'user_statement_untraceable');
  r = await recordLessonEvidence({ lessonId: 'lesson_scope', recordId: 'r1', sourceType: 'user_statement', polarity: 1, personId: 'owner-1', scope: SCOPE_A, eventRoot: 'us-3' });
  assert.equal(r.evidence.counted, true, 'owner 本人 + 可追溯 record 的 user_statement 才计票');
  // P1-6：同族同日去重 / 周上限（独立来源）
  const core2 = makeCore({ records: baseRecords(), lessons: [lessonRow({ id: 'lesson_ind' })], cfg: { lessons: { enabled: true, ownerId: 'o', weeklyIndependentMax: 3 } } });
  const e1 = await core2.core.recordLessonEvidence({ lessonId: 'lesson_ind', recordId: 'r1', sourceType: 'deep_judge', polarity: 1, confidence: 1, dimensions: ['factual'], scope: SCOPE_A, eventRoot: 'ind-a', at: AT });
  assert.equal(e1.evidence.counted, true);
  const e2 = await core2.core.recordLessonEvidence({ lessonId: 'lesson_ind', recordId: 'rA2', sourceType: 'deep_judge', polarity: 1, confidence: 1, dimensions: ['factual'], scope: SCOPE_A, eventRoot: 'ind-b', at: AT });
  assert.equal(e2.evidence.counted, false);
  assert.ok(['duplicate_family_day', 'duplicate_event'].includes(e2.evidence.note), '同来源族同日只算 1 票');
  for (let i = 0; i < 4; i += 1) {
    await core2.core.recordLessonEvidence({ lessonId: 'lesson_ind', recordId: `rA${i + 2}`, sourceType: 'deep_judge', polarity: 1, confidence: 1, dimensions: ['factual'], scope: SCOPE_A, eventRoot: `ind-day${i}`, at: AT + (i + 1) * 86400000 });
  }
  const indRow = core2.core.listLessons().find((l) => l.id === 'lesson_ind');
  const weeklyBlocked = (indRow.evidence || []).filter((e) => e.note === 'weekly_cap');
  assert.ok(weeklyBlocked.length >= 1, '同一 claim 每 7 天最多 3 票，超出标 weekly_cap');
  // P1-7 rank 默认只 active（阈值3下这条已达 active；candidate 仍不得返回）
  const ranked = core2.core.rankLessons(SCOPE_A, {});
  assert.ok(ranked.every((l) => l.status === 'active'), 'rankLessons 默认不返回 candidate');
  assert.ok(ranked.length >= 1, 'rankLessons 返回 active');
  ok('P1-4/5/6/7：默认 scope 严格、user_statement 仅 owner+可追溯、族/周上限去重、rank 默认只 active');
}

console.log(`\n全部通过：${n} 项`);
resetExperienceCore();
