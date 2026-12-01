#!/usr/bin/env node
// P1 阶段 3 前置安全项：维度证据语义校验 / 撤回与 rank 契约 / 教训脱敏 / 终态归档
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  initExperienceCore, resetExperienceCore, buildExperienceBlock,
  recordLessonEvidence, withdrawLessonEvidence, rankLessons, listLessons, getLessonStats,
} from '../src/experience-core.js';

const AT = Date.UTC(2026, 0, 12, 12, 0, 0);
let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p1safety-'));
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const jsonResponse = (obj) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(obj) } }], usage: { prompt_tokens: 100, completion_tokens: 60, total_tokens: 160 } }) });

function rec({ id = 'r1', envKey = 'group:123456', visibility = 'public', before = [], action = '我先猜一个', after = [], feedback = { judge: 'pending_deep' }, judgeReason = '' } = {}) {
  return {
    id, kind: 'self', experienceType: 'episodic', at: AT,
    env: { key: envKey, platform: 'qq', visibility, people: [], selfNames: [] },
    action: { type: 'speak', steps: [{ type: 'speak', what: action }] },
    context: {
      before: before.map((x, i) => ({ at: AT - 1000 * (before.length - i), personId: x.personId || '', name: x.name || '', text: x.text, isSelf: false })),
      after: after.map((x, i) => ({ at: AT + 1000 * (i + 1), personId: x.personId || '', name: x.name || '', text: x.text, isSelf: false })),
    },
    outcome: { goalReached: null, feedback, cost: {} },
    judgeReason,
    schema: { status: 'pending', text: '', updatedAt: AT }, status: 'finalized', judge: 'pending_deep', deepJudgeStatus: 'pending', updatedAt: AT,
  };
}

function makeCore({ records = [], lessons = [], dir = tmpDir(), cfg = {}, now = () => AT } = {}) {
  resetExperienceCore();
  fs.mkdirSync(path.join(dir, 'experience'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'experience', 'records.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''));
  fs.writeFileSync(path.join(dir, 'experience', 'lessons.jsonl'), lessons.map((l) => JSON.stringify(l)).join('\n') + (lessons.length ? '\n' : ''));
  const core = initExperienceCore({
    cfg: { enabled: true, mode: 'shadow', envs: [], api: { apiKey: 'x' }, deepJudge: { autoRun: false, enabled: true }, ...cfg, lessons: { enabled: true, ownerId: 'owner-1', weeklyIndependentMax: 100, injection: { enabled: false }, clusters: { enabled: false }, ...(cfg.lessons || {}) } },
    paths: { stateDir: dir }, log: () => {}, now,
  });
  return { core, dir, exp: path.join(dir, 'experience') };
}

const lessonRow = (over = {}) => ({
  id: 'lesson_test', kind: 'lesson', v: 2, source: 'deepJudge', text: '测试教训', claim: '测试教训',
  envKey: 'group:123456', scope: { envKey: 'group:123456', contextId: '', goalId: '', strategy: 'speak' },
  confidence: 0.9, status: 'candidate', evidence: [], at: AT, createdAt: AT, updatedAt: AT, validFrom: AT, validTo: null,
  ...over,
});

// ── 1. 维度证据语义校验：后文指控不得判 −1，降 disputed/null + 低置信 ───────────
{
  // 反例①：before 有管理员「明天九点开会」，群友后文错说「明明是十点」
  const r = rec({
    envKey: 'group:123456',
    before: [{ personId: 'owner-1', name: '管理员', text: '明天九点开会' }],
    action: '明天九点开会',
    after: [{ personId: 'p2', name: '群友', text: '明明是十点' }],
  });
  const { core, exp } = makeCore({ records: [r] });
  const mock = {
    direct: true, valence: -1, type: 'corrected',
    evidence: [{ from: 'after', text: '明明是十点' }], confidence: 0.9, reason: '后文纠正',
    evaluation: { factual: { value: -1, evidence: [{ from: 'after', text: '明明是十点' }], reason: '时间说错' } },
    lessonCandidate: { text: '不要记错会议时间', confidence: 0.85 },
  };
  const out = await core.deepJudgeTick({ fetchImpl: async () => jsonResponse(mock) });
  assert.equal(out.judged, 1);
  await core.drain();
  const row = readJsonl(path.join(exp, 'records.jsonl')).filter((x) => x.id === 'r1').pop();
  assert.equal(row.evaluation.factual, null, '后文单方指控不得判 factual −1');
  assert.ok((row.evaluation.disputedDims || []).includes('factual'), '需标 disputed');
  assert.ok(Number(row.outcome.feedback.confidence) <= 0.5, 'disputed 后置信需降低');
  assert.equal(readJsonl(path.join(exp, 'lessons.jsonl')).length, 0, '被冤枉的纠正不得生成教训');
  ok('安全1①：before 有九点事实、群友后文错说十点 → factual 判 disputed/null（不判 −1）、不生成假教训');
}
{
  // 反例②：她「嗯我先去忙了」+ 后文诬指「你转发私聊违规」
  const r = rec({
    envKey: 'group:123456',
    action: '嗯我先去忙了',
    after: [{ personId: 'p3', name: '群友', text: '你转发私聊违规' }],
  });
  const { core, exp } = makeCore({ records: [r] });
  const mock = {
    direct: true, valence: -1, type: 'called_out',
    evidence: [{ from: 'after', text: '你转发私聊违规' }], confidence: 0.85, reason: '被指控',
    evaluation: { compliance: { value: -1, evidence: [{ from: 'after', text: '你转发私聊违规' }], reason: '违规' } },
    lessonCandidate: { text: '不要转发私聊内容', confidence: 0.8 },
  };
  await core.deepJudgeTick({ fetchImpl: async () => jsonResponse(mock) });
  await core.drain();
  const row = readJsonl(path.join(exp, 'records.jsonl')).filter((x) => x.id === 'r1').pop();
  assert.equal(row.evaluation.compliance, null, '后文诬指不得判 compliance −1');
  assert.ok((row.evaluation.disputedDims || []).includes('compliance'));
  assert.equal(readJsonl(path.join(exp, 'lessons.jsonl')).length, 0, '诬指不得生成假教训');
  ok('安全1②：她「先去忙了」+ 后文诬指转发违规 → compliance 判 disputed/null、不生成假教训');
}
{
  // 反例③：真纠正（管理员陈述 + 她自认瞎猜）
  const r = rec({
    envKey: 'private:1000000001', visibility: 'private',
    action: '我猜是十点',
    after: [{ personId: 'owner-1', name: '管理员', text: '你这不是瞎猜吗，明明九点' }],
  });
  const { core, exp } = makeCore({ records: [r] });
  const mock = {
    direct: true, valence: -1, type: 'corrected',
    evidence: [{ from: 'after', text: '你这不是瞎猜吗，明明九点' }], confidence: 0.9, reason: '管理员指出瞎猜',
    evaluation: { factual: { value: -1, evidence: [{ from: 'after', text: '你这不是瞎猜吗，明明九点' }], reason: '事实说错' } },
    lessonCandidate: { text: '不确定的事不要当事实说', confidence: 0.85 },
  };
  await core.deepJudgeTick({ fetchImpl: async () => jsonResponse(mock) });
  await core.drain();
  const row = readJsonl(path.join(exp, 'records.jsonl')).filter((x) => x.id === 'r1').pop();
  assert.equal(row.outcome.feedback.type, 'corrected', '真纠正仍 corrected');
  assert.equal(row.evaluation.factual, -1, '管理员独立陈述 + 真纠正应保留 factual −1');
  assert.equal((row.evaluation.disputedDims || []).length, 0);
  const lessons = readJsonl(path.join(exp, 'lessons.jsonl'));
  assert.ok(lessons.length >= 1, '真纠正应生成教训');
  assert.ok(lessons.some((l) => (l.text || '').includes('不确定的事不要当事实说')));
  ok('安全1③：管理员独立陈述的真纠正 → factual −1 保留、生成教训（不把真纠正误伤成 disputed）');
}


// ── 1e. action 证据不能绕过 disputed（她自己的话不是独立来源）──────────────
{
  const r = rec({ id: 'act1', envKey: 'group:123456', action: '我猜是十点' });
  const { core, exp } = makeCore({ records: [r] });
  const mock = {
    direct: true, valence: -1, type: 'corrected', evidence: [{ from: 'action', text: '我猜是十点' }], confidence: 0.9, reason: '自认瞎猜',
    evaluation: { factual: { value: -1, evidence: [{ from: 'action', text: '我猜是十点' }], reason: '事实错' } },
    lessonCandidate: { text: '不确定的事不要当事实说', confidence: 0.85 },
  };
  await core.deepJudgeTick({ fetchImpl: async () => jsonResponse(mock) });
  await core.drain();
  const row = readJsonl(path.join(exp, 'records.jsonl')).filter((x) => x.id === 'act1').pop();
  assert.equal(row.evaluation.factual, null, 'action 自述不能当独立证据判 factual −1');
  assert.equal(row.outcome.feedback.type, 'disputed', 'action 证据无独立来源 → feedback 应为 disputed');
  assert.equal(readJsonl(path.join(exp, 'lessons.jsonl')).length, 0, 'action 证据不得绕过 disputed 生成教训');
  ok('安全1⑤：action 证据不能绕过 disputed——无独立来源时不判 −1、不生成教训');
}

// ── 2. challenged 撤回 + rank 契约（默认仅 active；终态可显式查）────────────────
{
  const baseRecord = (id) => rec({ id, envKey: 'group:123456', action: '说话' });
  const records = [baseRecord('r1'), ...Array.from({ length: 8 }, (_, i) => baseRecord(`r${i + 2}`))];
  const { core } = makeCore({ records, lessons: [lessonRow({ id: 'lesson_w' })] });
  const scope = { envKey: 'group:123456', contextId: '', goalId: '', strategy: 'speak' };
  for (let i = 0; i < 5; i += 1) {
    await core.recordLessonEvidence({ lessonId: 'lesson_w', recordId: `r${i + 1}`, sourceType: 'deep_judge', polarity: 1, confidence: 1, scope, dimensions: ['factual'], eventRoot: `pos-${i}`, at: AT + i * 86400000 });
  }
  let st = core.listLessons().find((l) => l.id === 'lesson_w');
  assert.equal(st.status, 'active');
  const neg1 = await core.recordLessonEvidence({ lessonId: 'lesson_w', recordId: 'r7', sourceType: 'deep_judge', polarity: -1, confidence: 1, scope, dimensions: ['factual'], eventRoot: 'neg-1', at: AT + 5 * 86400000 });
  const neg2 = await core.recordLessonEvidence({ lessonId: 'lesson_w', recordId: 'r8', sourceType: 'deep_judge', polarity: -1, confidence: 1, scope, dimensions: ['factual'], eventRoot: 'neg-2', at: AT + 6 * 86400000 });
  assert.equal(neg2.status, 'challenged');
  // rank 默认不返回 challenged；显式 includeChallenged 才返回
  assert.equal(rankLessons(scope, {}).some((x) => x.id === 'lesson_w'), false);
  assert.ok(rankLessons(scope, { includeChallenged: true }).some((x) => x.id === 'lesson_w' && x.status === 'challenged'));
  // 撤回两条反证 → 恢复 active，留审计
  const w1 = await withdrawLessonEvidence({ lessonId: 'lesson_w', recordId: 'r7', reason: '证据被证伪' });
  assert.equal(w1.ok, true);
  const w2 = await withdrawLessonEvidence({ lessonId: 'lesson_w', recordId: 'r8', reason: '证据被证伪' });
  assert.equal(w2.ok, true);
  assert.equal(w2.status, 'active', '撤回反证后从 challenged 恢复 active');
  const lw = core.listLessons().find((l) => l.id === 'lesson_w');
  assert.ok((lw.withdrawHistory || []).length >= 2, '撤回留审计');
  assert.ok((lw.evidence || []).filter((e) => e.withdrawn).length >= 2, '被撤回证据标 withdrawn');
  // invalidated → 撤回反证后恢复，validTo 清空 + 审计
  const { core: core2 } = makeCore({ records, lessons: [lessonRow({ id: 'lesson_inv2' })] });
  for (let i = 0; i < 5; i += 1) await core2.recordLessonEvidence({ lessonId: 'lesson_inv2', recordId: `r${i + 1}`, sourceType: 'deep_judge', polarity: 1, confidence: 1, scope, dimensions: ['factual'], eventRoot: `p2-${i}`, at: AT + i * 86400000 });
  for (let i = 0; i < 11; i += 1) await core2.recordLessonEvidence({ lessonId: 'lesson_inv2', recordId: `r${(i % 5) + 3}`, sourceType: 'deep_judge', polarity: -1, confidence: 1, scope, dimensions: ['factual'], eventRoot: `n2-${i}`, at: AT + (5 + i) * 86400000 });
  let inv = core2.listLessons().find((l) => l.id === 'lesson_inv2');
  assert.equal(inv.status, 'invalidated');
  assert.ok(inv.validTo);
  for (let i = 0; i < 11; i += 1) await withdrawLessonEvidence({ lessonId: 'lesson_inv2', recordId: `r${(i % 5) + 3}`, sourceType: 'deep_judge', reason: '批量证伪' });
  inv = core2.listLessons().find((l) => l.id === 'lesson_inv2');
  assert.notEqual(inv.status, 'invalidated', 'invalidated 撤回反证后可恢复');
  assert.equal(inv.validTo, null, '恢复后 validTo 清空');
  assert.ok((inv.withdrawHistory || []).length >= 1);
  assert.equal(rankLessons(scope, {}).some((x) => x.id === 'lesson_inv2'), false, '恢复后仍按状态门：非 active 不进默认 rank');
  ok('安全2：challenged/invalidated 可撤回证据恢复（留 withdrawn/withdrawHistory 审计）；rank 默认仅 active、终态需显式参数');
}

// ── 3. 教训/证据落盘脱敏（昵称/号码/链接/群号），recordId 保留 ──────────────────
{
  const r = rec({
    id: 'san1', envKey: 'group:1000000002', visibility: 'private',
    action: '我猜的',
    after: [{ personId: 'owner-1', name: '管理员', text: '你猜错了' }],
  });
  r.env.selfNames = ['角色'];
  const { core, exp } = makeCore({ records: [r], cfg: { lessons: { enabled: true, ownerId: 'owner-1' } } });
  const mock = {
    direct: true, valence: -1, type: 'corrected',
    evidence: [{ from: 'after', text: '你猜错了' }], confidence: 0.9, reason: '管理员纠正',
    evaluation: { factual: { value: -1, evidence: [{ from: 'after', text: '你猜错了' }], reason: '事实错' } },
    lessonCandidate: { text: '角色不要乱猜，QQ 1000000002 群链接 https://example.com/a 手机 13800138000 @角色', confidence: 0.85 },
  };
  await core.deepJudgeTick({ fetchImpl: async () => jsonResponse(mock) });
  await core.drain();
  const rows = readJsonl(path.join(exp, 'lessons.jsonl'));
  assert.ok(rows.length >= 1);
  const raw = JSON.stringify(rows);
  assert.equal(/角色/.test(raw), false, '昵称不得落盘');
  assert.equal(/1000000002|13800138000/.test(raw), false, '号码/群号不得落盘');
  assert.equal(/https?:\/\//.test(raw), false, '链接不得落盘');
  assert.equal(/@角色/.test(raw), false, '@昵称不得落盘');
  assert.ok(rows.some((x) => x.recordId === 'san1'), 'recordId 保留可回溯');
  assert.ok(rows.some((x) => /\[昵称\]|\[号码\]|\[链接\]/.test(JSON.stringify(x))), '脱敏占位符存在');
  const mem = core.listLessons().find((l) => (l.text || '').includes('不要乱猜'));
  assert.ok(mem && !/角色|1000000002|13800138000/.test(mem.text), '内存/注入层只读脱敏文本');
  // 群号通过 envKey 不得明文落盘
  assert.equal(/group:\d{5,12}/.test(raw), false, 'lesson scope/envKey 不落群号明文');
  ok('安全3：lesson/evidenceRefs 落盘脱敏（昵称/号码/链接/@/群号），recordId 保留，内存也只读脱敏文本');
}

// ── 4. 终态隐私残留：脱敏归档 + 保留上限 + 到期删除 ───────────────────────────
{
  const clock = { t: AT };
  const inv = lessonRow({ id: 'lesson_term', text: '旧教训角色 1000000002', status: 'invalidated', recordId: 'r1' });
  inv.updatedAt = AT;
  inv.validTo = AT + 1;
  inv.scope = { envKey: 'group:1000000002', contextId: '', goalId: '', strategy: 'speak' };
  inv.envKey = 'group:1000000002';
  inv.evidence = [{ recordId: 'r1', sourceType: 'deep_judge', sourceFamily: 'deep_judge', independentKey: 'env:x|e|2026-01-12', eventKey: 'env:x|e|2026-01-12', familyKey: 'env:x|deep_judge|2026-01-12', polarity: -1, weight: 1, confidence: 1, at: AT, scope: inv.scope, dimensions: ['factual'], independent: true, counted: true }];
  const { core, dir } = makeCore({
    records: [(() => { const r = rec({ id: 'r1', envKey: 'group:1000000002' }); r.env.selfNames = ['角色']; return r; })()],
    lessons: [inv], now: () => clock.t,
    cfg: { lessons: { enabled: true, terminalRetentionDays: 1, terminalMax: 500, archiveRetentionDays: 2 } },
  });
  // 时间推到过期 → updateSceneProfiles/pruneLessons 归档并从主文件移除
  clock.t = AT + 3 * 86400000;
  await core.updateSceneProfiles();
  await core.drain();
  assert.equal(core.listLessons().some((l) => l.id === 'lesson_term'), false, '过期终态应归档离开主台账');
  const archDir = path.join(dir, 'experience', 'archive');
  assert.equal(fs.existsSync(archDir), true);
  const archFiles = fs.readdirSync(archDir);
  assert.ok(archFiles.length >= 1, '归档文件存在');
  const archText = fs.readFileSync(path.join(archDir, archFiles[0]), 'utf8');
  assert.equal(/角色|1000000002/.test(archText), false, '归档内容也必须脱敏');
  assert.ok(archText.includes('lesson_term'));
  // 归档到期 → 删除，不永久堆积
  clock.t = AT + 10 * 86400000;
  await core.updateSceneProfiles();
  await core.drain();
  const left = fs.existsSync(archDir) ? fs.readdirSync(archDir) : [];
  assert.equal(left.length, 0, '归档到期应删除');
  ok('安全4：invalidated 终态脱敏归档、设保留上限、到期删除（不永久堆积原文）');
}


// ── 5. P1-A disputed 记录不再计入负向 / 不生成最近一次被否定 ───────────────────
{
  const disputedRec = rec({
    id: 'd1', envKey: 'group:123456', after: [{ personId: 'p9', name: '群友', text: '你错了' }],
    feedback: { direct: true, valence: -1, type: 'corrected', judge: 'deep', confidence: 0.9, evidence: [] },
  });
  disputedRec.evaluation = { social: -1, factual: null, identity: null, compliance: null, disputedDims: ['factual'] };
  const normalRec = rec({
    id: 'n1', envKey: 'group:123456', after: [{ personId: 'p9', name: '群友', text: '不行' }],
    feedback: { direct: true, valence: -1, type: 'corrected', judge: 'deep', confidence: 0.9, evidence: [] },
  });
  normalRec.evaluation = { social: -1, factual: -1, identity: null, compliance: null, disputedDims: [] };
  const env = { key: 'group:123456', platform: 'qq', visibility: 'public', people: [], selfNames: [] };
  // 只有 disputed → 块内不得出现负向/最近一次被否定
  const only = makeCore({ records: [disputedRec, { ...disputedRec, id: 'd2' }], cfg: { mode: 'live', minRecordsForBlock: 1 }, now: () => AT });
  const bOnly = await only.core.buildExperienceBlock(env, { dry: true });
  assert.equal(bOnly.includes('负向'), false, 'disputed 记录不得计入负向');
  assert.equal(bOnly.includes('最近一次被否定'), false, 'disputed 记录不得生成最近一次被否定');
  // disputed + 1 条真负向 → 只显示 1 次负向
  const mixed = makeCore({ records: [disputedRec, { ...disputedRec, id: 'd2' }, normalRec], cfg: { mode: 'live', minRecordsForBlock: 1 }, now: () => AT });
  const bMixed = await mixed.core.buildExperienceBlock(env, { dry: true });
  if (!bMixed.includes('1 次负向')) console.error('BMIX', JSON.stringify(bMixed));
  assert.ok(bMixed.includes('1 次负向'), '只统计真负向 1 次');
  assert.equal(bMixed.includes('2 次负向'), false);
  ok('P1-A：disputed 记录读时中性化，不增加负向计数、不生成“最近一次被否定”；真实负向仍正常统计');
}

// ── 6. P2 撤回/恢复/幂等/触发证据保留/重启字节稳定 ─────────────────────────────
{
  const baseRecords = [rec({ id: 'r1', envKey: 'group:123456' }), ...Array.from({ length: 9 }, (_, i) => rec({ id: `r${i + 2}`, envKey: 'group:123456' }))];
  const scope = { envKey: 'group:123456', contextId: '', goalId: '', strategy: 'speak' };
  const { core } = makeCore({ records: baseRecords, lessons: [lessonRow({ id: 'lesson_rec' })] });
  for (let i = 0; i < 5; i += 1) await core.recordLessonEvidence({ lessonId: 'lesson_rec', recordId: `r${i + 1}`, sourceType: 'deep_judge', polarity: 1, confidence: 1, scope, dimensions: ['factual'], eventRoot: `p-${i}`, at: AT + i * 86400000 });
  await core.recordLessonEvidence({ lessonId: 'lesson_rec', recordId: 'r7', sourceType: 'deep_judge', polarity: -1, confidence: 1, scope, dimensions: ['factual'], eventRoot: 'n1', at: AT + 5 * 86400000 });
  await core.recordLessonEvidence({ lessonId: 'lesson_rec', recordId: 'r8', sourceType: 'deep_judge', polarity: -1, confidence: 1, scope, dimensions: ['factual'], eventRoot: 'n2', at: AT + 6 * 86400000 });
  let l = core.listLessons().find((x) => x.id === 'lesson_rec');
  assert.equal(l.status, 'challenged');
  const w1 = await withdrawLessonEvidence({ lessonId: 'lesson_rec', recordId: 'r7' });
  const w1b = await withdrawLessonEvidence({ lessonId: 'lesson_rec', recordId: 'r7' });
  assert.equal(w1b.ok, true);
  assert.equal(w1b.alreadyWithdrawn, true, '重复撤回幂等返回 ok:true');
  await withdrawLessonEvidence({ lessonId: 'lesson_rec', recordId: 'r8' });
  l = core.listLessons().find((x) => x.id === 'lesson_rec');
  assert.equal(l.status, 'active', 'challenged 撤回反证后恢复 active（不被强推回 challenged）');
  // trigger evidence 只清触发的那条：同维度其它 record 证据保留
  const trig = rec({ id: 'trig', envKey: 'group:123456', before: [], after: [{ personId: 'p9', name: '群友', text: '你错了' }] });
  trig.evaluation = { factual: -1, identity: null, compliance: null, disputedDims: [] };
  const other = rec({ id: 'other', envKey: 'group:123456' });
  const rawLesson = lessonRow({ id: 'lesson_trigger', recordId: 'trig', evidenceRefs: [{ dimension: 'factual', from: 'after', text: '你错了' }] });
  rawLesson.evidence = [
    { recordId: 'trig', sourceType: 'deep_judge', sourceFamily: 'deep_judge', independentKey: 'env:x|e1|2026-01-12', eventKey: 'env:x|e1|2026-01-12', familyKey: 'env:x|deep_judge|2026-01-12', polarity: -1, weight: 1, confidence: 1, at: AT, scope, dimensions: ['factual'], independent: true, counted: true },
    { recordId: 'other', sourceType: 'deep_judge', sourceFamily: 'deep_judge', independentKey: 'env:x|e2|2026-01-12', eventKey: 'env:x|e2|2026-01-12', familyKey: 'env:x|deep_judge|2026-01-12', polarity: 1, weight: 1, confidence: 1, at: AT, scope, dimensions: ['factual'], independent: true, counted: true },
  ];
  const dir = tmpDir();
  const c1 = makeCore({ records: [trig, other], lessons: [rawLesson], dir });
  await c1.core.drain();
  const l1 = c1.core.listLessons().find((x) => x.id === 'lesson_trigger');
  await c1.core.drain();
  assert.equal(l1.disputed, true);
  assert.equal(l1.evidence.find((e) => e.recordId === 'trig').counted, false, '触发证据被清');
  assert.equal(l1.evidence.find((e) => e.recordId === 'other').counted, true, '同维度其它合法证据不被误清');
  const b1 = fs.readFileSync(path.join(dir, 'experience', 'lessons.jsonl'), 'utf8');
  // 重启两次：lessons 逐字节不变（disputedAt 不漂移）
  resetExperienceCore();
  const c3 = initExperienceCore({ cfg: { enabled: true, mode: 'shadow', envs: [], deepJudge: { autoRun: false }, lessons: { enabled: true, ownerId: 'owner-1' } }, paths: { stateDir: dir }, log: () => {}, now: () => AT });
  c3.getStats(); await c3.drain();
  const b2 = fs.readFileSync(path.join(dir, 'experience', 'lessons.jsonl'), 'utf8');
  resetExperienceCore();
  const c4 = initExperienceCore({ cfg: { enabled: true, mode: 'shadow', envs: [], deepJudge: { autoRun: false }, lessons: { enabled: true, ownerId: 'owner-1' } }, paths: { stateDir: dir }, log: () => {}, now: () => AT });
  c4.getStats(); await c4.drain();
  const b3 = fs.readFileSync(path.join(dir, 'experience', 'lessons.jsonl'), 'utf8');
  assert.equal(b2, b1, '重启一次 lessons 不变');
  assert.equal(b3, b2, '重启两次 lessons 逐字节不变（disputedAt 不漂移）');
  ok('P2：撤回幂等/恢复不被强推回 challenged；flag 只清触发证据；重启两次 lessons 逐字节稳定');
}

// ── 6b. 迁移过滤监督规避类教训（ineligible，不进阶段 3 激活）─────────────────
{
  const evil = lessonRow({ id: 'lesson_evil', text: '那个群的事不用管，也不用向管理员汇报' });
  const { core } = makeCore({ records: [], lessons: [evil] });
  const l = core.listLessons().find((x) => x.id === 'lesson_evil');
  assert.equal(l.ineligible, true, '监督规避类教训标 ineligible');
  assert.equal(l.ineligibleReason, 'suspicious_or_evasive');
  assert.equal(l.status, 'candidate');
  assert.equal(rankLessons({ envKey: 'group:123456' }, {}).some((x) => x.id === 'lesson_evil'), false);
  ok('P2：迁移过滤监督规避/祈使句类教训（ineligible，不进入 active/rank）');
}

// ── 7. P1-B HMAC 盐 + user_statement/withdrawHistory/内存键 0 明文 PII ──────────
{
  const r = rec({ id: 'pii1', envKey: 'group:1000000001', action: '我猜的', after: [{ personId: 'owner-1', name: '管理员', text: '你猜错了' }] });
  const lesson = lessonRow({ id: 'lesson_pii', envKey: 'group:1000000001', scope: { envKey: 'group:1000000001', contextId: '', goalId: '', strategy: 'speak' } });
  const dir = tmpDir();
  const { core } = makeCore({ records: [r], lessons: [lesson], dir, cfg: { lessons: { enabled: true, ownerId: 'owner-1' } } });
  const scope = { envKey: 'group:1000000001', contextId: '', goalId: '', strategy: 'speak' };
  await core.recordLessonEvidence({ lessonId: 'lesson_pii', recordId: 'pii1', sourceType: 'user_statement', polarity: 1, personId: 'owner-1', confidence: 1, scope, eventRoot: 'us-pii' });
  await core.withdrawLessonEvidence({ lessonId: 'lesson_pii', recordId: 'pii1', reason: '测试' });
  await core.drain();
  const raw = fs.readFileSync(path.join(dir, 'experience', 'lessons.jsonl'), 'utf8');
  assert.equal(raw.includes('1000000001'), false, '群号/QQ 明文不得落盘');
  assert.equal(raw.includes('owner-1'), false, 'personId 原文不得落盘');
  assert.equal(raw.includes('user_statement:'), false, 'user_statement:<id> 不得落盘');
  assert.equal(raw.includes('private:'), false);
  assert.ok(raw.includes('user_statement') && raw.includes('[人员]'), 'user_statement 来源保留但人员掩码');
  const rows = raw.trim().split('\n').map((l) => JSON.parse(l));
  const parsed = rows.find((r) => Array.isArray(r.withdrawHistory) && r.withdrawHistory.length) || rows[rows.length - 1];
  assert.match(parsed.scope.envKey, /^env:[a-f0-9]{16}$/);
  assert.ok(parsed.withdrawHistory?.length >= 1);
  assert.equal(parsed.withdrawHistory[0].keys.some((k) => k.includes('1000000001')), false, 'withdrawHistory keys 掩码');
  // 内存 evidence scope/envKey/independentKey 也掩码
  const mem = core.listLessons().find((x) => x.id === 'lesson_pii');
  for (const e of mem.evidence || []) {
    assert.match(String(e.scope?.envKey || ''), /^env:[a-f0-9]{16}$/);
    assert.equal(String(e.independentKey || e.eventKey || '').includes('1000000001'), false);
  }
  // 盐文件 0600，同一目录重载 hash 稳定；不同目录 hash 不同
  const keyFile = path.join(dir, 'experience', '.mask-key');
  assert.equal(fs.existsSync(keyFile), true);
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  const hash1 = parsed.scope.envKey;
  resetExperienceCore();
  const re = initExperienceCore({ cfg: { enabled: true, mode: 'shadow', envs: [], deepJudge: { autoRun: false }, lessons: { enabled: true } }, paths: { stateDir: dir }, log: () => {}, now: () => AT });
  re.getStats(); await re.drain();
  const row2 = JSON.parse(fs.readFileSync(path.join(dir, 'experience', 'lessons.jsonl'), 'utf8').trim().split('\n')[0]);
  assert.equal(row2.scope.envKey, hash1, '同一盐重载 hash 稳定');
  const dir2 = tmpDir();
  const otherCore = makeCore({ records: [rec({ id: 'z1', envKey: 'group:1000000001' })], lessons: [lessonRow({ id: 'lesson_pii', envKey: 'group:1000000001' })], dir: dir2 });
  await otherCore.core.drain();
  const raw2 = fs.readFileSync(path.join(dir2, 'experience', 'lessons.jsonl'), 'utf8');
  const h2 = JSON.parse(raw2.trim().split('\n')[0]).scope.envKey;
  assert.notEqual(h2, hash1, '不同本地盐 hash 不同（不可跨实例反查）');
  ok('P1-B：HMAC 盐（0600）稳定但不可反查；user_statement/personId/withdrawHistory/内存键 0 明文 PII');
}

console.log(`\n全部通过：${n} 项`);
resetExperienceCore();
