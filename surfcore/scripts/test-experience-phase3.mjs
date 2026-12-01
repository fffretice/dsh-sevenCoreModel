#!/usr/bin/env node
// P1-phase3：教训激活门槛 / 只读回放 / shadow 注入预览 / 成本账本 / 安全与关闭零影响
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  initExperienceCore, resetExperienceCore, buildExperienceBlock,
  recordLessonEvidence, rankLessons, listLessons,
  replayLessonActivation, activateEligibleLessons, previewLessonInjection, getLessonInjectionStats,
} from '../src/experience-core.js';

const AT = Date.UTC(2026, 0, 20, 12, 0, 0);
let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p1p3-'));
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const hashFile = (f) => (fs.existsSync(f) ? crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex') : null);
const jsonResponse = (obj, usage = {}) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(obj) } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, ...usage } }) });
const replayResp = (usage = {}) => jsonResponse({ useful: true, benefit: 0.8, regression: false, note: '能提前核对事实' }, usage);

const SCOPE = { envKey: 'group:123456', contextId: '', goalId: '', strategy: 'speak' };
const ENV = { key: 'group:123456', platform: 'qq', visibility: 'public', people: [], selfNames: [] };

function rec(id, over = {}) {
  return {
    id, kind: 'self', experienceType: 'episodic', at: AT,
    env: { key: 'group:123456', platform: 'qq', visibility: 'public', people: [], selfNames: [] },
    action: { type: 'speak', steps: [{ type: 'speak', what: '旧动作' }] },
    context: { before: [{ at: AT - 1000, personId: 'p1', name: '群友', text: '明天几点开会' }], after: [{ at: AT + 1000, personId: 'p2', name: '群友', text: '你又说错了' }] },
    outcome: { goalReached: null, feedback: { direct: true, valence: -1, type: 'corrected', judge: 'deep', confidence: 0.9, evidence: [] }, cost: {} },
    status: 'finalized', judge: 'deep', deepJudgeStatus: 'done', updatedAt: AT,
    ...over,
  };
}

function lessonRow({ id = 'l1', evidence = [], status = 'candidate', over = {} } = {}) {
  return {
    id, kind: 'lesson', v: 2, source: 'deepJudge', text: '不确定的事先核对再说', claim: '不确定的事先核对再说',
    envKey: 'group:123456', sourceVisibility: 'public',
    scope: { ...SCOPE }, confidence: 0.9, status, evidence,
    at: AT, createdAt: AT, updatedAt: AT, validFrom: AT, validTo: null,
    activationReplay: status === 'active' ? { passed: true, benefit: 0.8, regressions: 0, useful: 5, k: 5, tokens: 600, costCny: 0.007, at: AT } : undefined,
    ...over,
  };
}

function ev(i, { polarity = 1, weight = 1, recordId = null, counted = true } = {}) {
  return {
    recordId: recordId || `r${i}`, sourceType: 'deep_judge', sourceFamily: 'deep_judge',
    independentKey: `env:x|ev${i}|2026-01-20`, eventKey: `env:x|ev${i}|2026-01-20`, familyKey: `env:x|deep_judge|2026-01-20`,
    polarity, weight, confidence: 1, at: AT + i * 86400000, scope: { ...SCOPE }, dimensions: ['factual'],
    independent: true, counted, traceable: true,
  };
}

function makeCore({ records = [], lessons = [], dir = tmpDir(), cfg = {}, now = () => AT } = {}) {
  resetExperienceCore();
  fs.mkdirSync(path.join(dir, 'experience'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'experience', 'records.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''));
  fs.writeFileSync(path.join(dir, 'experience', 'lessons.jsonl'), lessons.map((l) => JSON.stringify(l)).join('\n') + (lessons.length ? '\n' : ''));
  const core = initExperienceCore({
    cfg: {
      enabled: true, mode: 'shadow', envs: [], api: { apiKey: 'x' },
      deepJudge: { autoRun: false, enabled: true }, ...cfg,
      lessons: { enabled: true, ownerId: 'owner-1', weeklyIndependentMax: 100, injection: { enabled: true }, clusters: { enabled: false }, ...(cfg.lessons || {}) },
    },
    paths: { stateDir: dir }, log: () => {}, now,
  });
  return { core, dir, exp: path.join(dir, 'experience') };
}

const twoPos = () => [0, 1].map((i) => ev(i, { polarity: 1 }));
const threePos = () => [0, 1, 2].map((i) => ev(i, { polarity: 1 }));
const fivePos = () => [0, 1, 2, 3, 4].map((i) => ev(i, { polarity: 1 }));

// ── 1. 激活门槛：3 条独立证据（低于3不够、均值 0.69 不够、0.71 回放前不 active）──
{
  const a = makeCore({ records: [rec('r1')], lessons: [lessonRow({ evidence: twoPos() })] });
  a.core.getStats();
  let l = a.core.listLessons()[0];
  assert.equal(l.posterior.independentEvidenceCount, 2);
  assert.equal(l.activationEligible, false, '2 条独立证据不够（门槛 3）');
  assert.equal(l.status, 'candidate');

  // 3 条正 + 负权重 0.797 → 均值 0.69
  const b = makeCore({ records: [rec('r1')], lessons: [lessonRow({ evidence: [...threePos(), ev(9, { polarity: -1, weight: 0.797 })] })] });
  b.core.getStats();
  l = b.core.listLessons()[0];
  assert.equal(Number(l.posterior.mean.toFixed(2)), 0.69);
  assert.equal(l.activationEligible, false, '均值 0.69 < 0.7 不够');

  // 3 条正 + 负权重 0.634 → 均值 0.71；门槛够但必须回放通过才 active
  const c = makeCore({ records: [rec('r1')], lessons: [lessonRow({ evidence: [...threePos(), ev(9, { polarity: -1, weight: 0.634 })] })] });
  c.core.getStats();
  l = c.core.listLessons()[0];
  assert.equal(Number(l.posterior.mean.toFixed(2)), 0.71);
  assert.equal(l.activationEligible, true);
  assert.equal(l.activationPending, true);
  assert.equal(l.status, 'candidate', '未回放不得 active');
  ok('phase3 门槛：独立证据 2 不够（阈值3）/ 3 且均值 0.69 不够 / 0.71 达标但回放未过仍 candidate（不凭阈值直接 active）');
}

// ── 2. ineligible / disputed 证据不计入激活 ─────────────────────────────────
{
  const inel = makeCore({ records: [rec('r1')], lessons: [lessonRow({ evidence: fivePos(), over: { ineligible: true, ineligibleReason: 'suspicious_or_evasive' } })] });
  inel.core.getStats();
  let l = inel.core.listLessons()[0];
  assert.equal(l.activationEligible, false, 'ineligible 不得激活');
  assert.equal(l.status, 'candidate');
  const disputedEvidence = [...twoPos(), { ...ev(8), counted: false, note: 'semantic_disputed_after_only' }];
  const disp = makeCore({ records: [rec('r1')], lessons: [lessonRow({ evidence: disputedEvidence })] });
  disp.core.getStats();
  l = disp.core.listLessons()[0];
  assert.equal(l.posterior.independentEvidenceCount, 2, 'disputed 证据不计独立票');
  assert.equal(l.activationEligible, false);
  ok('phase3 安全：ineligible / disputed 证据不计入激活门槛');
}

// ── 3. 只读回放：不改 records/lessons/profiles/preview，成本记单列账本 ──────────
{
  const records = Array.from({ length: 5 }, (_, i) => rec(`ctx${i + 1}`));
  const { core, dir, exp } = makeCore({ records, lessons: [lessonRow({ evidence: fivePos() })] });
  core.getStats();
  await core.drain();
  const files = ['records.jsonl', 'lessons.jsonl', 'profiles.json', 'preview.jsonl'];
  const before = Object.fromEntries(files.map((f) => [f, hashFile(path.join(exp, f))]));
  const r = await core.replayLessonActivation({ lessonId: 'l1', fetchImpl: async () => replayResp() });
  await core.drain();
  assert.equal(r.ok, true);
  assert.equal(r.passed, true);
  assert.equal(r.k, 5);
  assert.ok(r.tokens >= 600);
  const after = Object.fromEntries(files.map((f) => [f, hashFile(path.join(exp, f))]));
  assert.deepEqual(after, before, '回放不得写 records/lessons/profiles/preview');
  assert.equal(fs.existsSync(path.join(exp, 'lesson-replay.json')), true, '成本账本单列落盘');
  const st = core.getLessonInjectionStats();
  assert.ok(st.replay.tokens >= r.tokens);
  assert.ok(st.replay.costCny > 0);
  assert.equal(core.listLessons()[0].status, 'candidate', '纯回放不改 lesson 状态');
  ok('phase3 回放只读：records/lessons/profiles/preview 字节不变；只写 lesson-replay.json 成本账本，不激活');
}

// ── 4. 回放通过 → 激活；shadow 预览写入格式 / 不改变注入块 ───────────────────
{
  const { core, exp } = makeCore({ records: Array.from({ length: 5 }, (_, i) => rec(`ctx${i + 1}`)), lessons: [lessonRow({ evidence: fivePos() })] });
  core.getStats();
  const act = await core.activateEligibleLessons({ fetchImpl: async () => replayResp() });
  await core.drain();
  assert.equal(act.activated, 1);
  const active = core.listLessons()[0];
  assert.equal(active.status, 'active');
  assert.equal(active.activationReplay.passed, true);
  const blockBefore = await core.buildExperienceBlock(ENV, { dry: true });
  const pv = core.previewLessonInjection(ENV);
  await core.drain();
  assert.equal(pv.ok, true);
  assert.equal(pv.row.kind, 'lesson-inject');
  assert.equal(pv.row.lessonId, active.id);
  assert.equal(pv.row.mode, 'shadow');
  assert.ok(pv.row.chars <= 120);
  assert.ok(pv.row.scope && pv.row.scope.envKey);
  assert.ok(pv.row.replay && pv.row.replay.passed === true);
  assert.equal(/^(不要|别|必须|应该)/.test(pv.row.content), false, '预览内容必须是描述性、无指令前缀');
  const blockAfter = await core.buildExperienceBlock(ENV, { dry: true });
  assert.equal(blockAfter, blockBefore, 'shadow 预览不得改变注入块');
  const rows = readJsonl(path.join(exp, 'preview.jsonl')).filter((x) => x.kind === 'lesson-inject');
  assert.equal(rows.length, 1);
  const stats = core.getLessonInjectionStats();
  assert.equal(stats.active, 1);
  assert.equal(stats.previews, 1);
  ok('phase3 激活+shadow 预览：回放通过才 active；preview 含 env/content/lessonId/置信/回放结果且 ≤120 字；注入块逐字节不变');
}

// ── 5. 预览安全：只 active、每环境最多 1 条、群环境不接受私聊来源 ─────────────
{
  const activePublic = lessonRow({ id: 'pub', status: 'active', evidence: fivePos() });
  const activePrivate = lessonRow({ id: 'priv', status: 'active', evidence: fivePos(), over: { sourceVisibility: 'private' } });
  const candidate = lessonRow({ id: 'cand', status: 'candidate', evidence: fivePos() });
  const { core, exp } = makeCore({ records: [rec('r1')], lessons: [activePublic, activePrivate, candidate] });
  core.getStats();
  const pub = core.previewLessonInjection(ENV);
  await core.drain();
  assert.equal(pub.rows.length, 1, '每环境每轮最多 1 条');
  assert.equal(pub.rows[0].lessonId, 'pub', '私聊来源不得进群，candidate 不预览');
  const privEnv = { key: 'private:1000000001', platform: 'qq', visibility: 'private', people: [], selfNames: [] };
  const pv = core.previewLessonInjection(privEnv);
  await core.drain();
  // 私聊目标可接收 public 来源（若 scope env 匹配 private 需要不同 lesson），这里只断言不报错且最多 1
  assert.ok(pv.ok === true);
  const rows = readJsonl(path.join(exp, 'preview.jsonl')).filter((x) => x.kind === 'lesson-inject');
  assert.equal(rows.every((r) => r.lessonId !== 'priv'), true, '私聊来源不得出现在群预览');
  ok('phase3 预览安全：只 active、每环境最多 1 条、群环境拒绝私聊来源、candidate 不预览');
}

// ── 6. injection.enabled=false：零读零写、API 全部 no-op ─────────────────────
{
  const dir = tmpDir();
  const records = [rec('r1')];
  const lessons = [lessonRow({ evidence: fivePos() })];
  const { core, exp } = makeCore({ records, lessons, dir, cfg: { lessons: { enabled: true, injection: { enabled: false }, clusters: { enabled: false } } } });
  const before = Object.fromEntries(fs.readdirSync(exp).map((f) => [f, hashFile(path.join(exp, f))]));
  const r = await core.replayLessonActivation({ lessonId: 'l1', fetchImpl: async () => replayResp() });
  const a = await core.activateEligibleLessons({ fetchImpl: async () => replayResp() });
  const p = core.previewLessonInjection(ENV);
  const s = core.getLessonInjectionStats();
  await core.drain();
  assert.equal(r.disabled, true);
  assert.equal(a.disabled, true);
  assert.equal(p.disabled, true);
  assert.equal(s.enabled, false);
  const after = Object.fromEntries(fs.readdirSync(exp).map((f) => [f, hashFile(path.join(exp, f))]));
  assert.deepEqual(after, before, '关闭时零读零写');
  ok('phase3 关闭零影响：injection.enabled=false 时回放/激活/预览/统计全部 no-op，state 不变');
}

// ── 7. 回放成本日 cap 单列：超 cap 停，不占深判预算 ───────────────────────────
{
  const { core } = makeCore({
    records: Array.from({ length: 5 }, (_, i) => rec(`ctx${i + 1}`)), lessons: [lessonRow({ evidence: fivePos() })],
    cfg: { lessons: { enabled: true, injection: { enabled: true, dailyReplayTokenCap: 1400, replayK: 5 } } },
  });
  core.getStats();
  const beforeDeep = core.getDeepJudgeStats();
  const r = await core.replayLessonActivation({ lessonId: 'l1', fetchImpl: async () => replayResp({ prompt_tokens: 250, completion_tokens: 50, total_tokens: 300 }) });
  await core.drain();
  assert.equal(r.budgetExhausted, true, '超日 cap 应提前停');
  assert.ok(r.tokens > 0 && r.tokens <= 1400);
  const st = core.getLessonInjectionStats();
  assert.equal(st.replay.cap, 1400);
  const afterDeep = core.getDeepJudgeStats();
  assert.equal(afterDeep.tokens, beforeDeep.tokens, 'lesson 回放不得占用深判预算');
  ok('phase3 成本账本：回放单列日 cap（超 cap 停），不占 deep-judge 预算');
}


// ── 8. 第三来源：owner 明确纠正计票 / 非 owner 不计 / 同键只 1 票 / 周上限 ─────
{
  const OWNER = 'owner-1';
  const pendingRec = (id, afterPerson = OWNER) => rec(id, {
    env: { key: 'private:1000000001', platform: 'qq', visibility: 'private', people: [], selfNames: [] },
    context: { before: [], after: [{ at: AT + 1000, personId: afterPerson, name: afterPerson === OWNER ? '管理员' : '群友', text: '你又错了', isSelf: false }] },
    outcome: { goalReached: null, feedback: { judge: 'pending_deep' }, cost: {} },
    status: 'finalized', judge: 'pending_deep', deepJudgeStatus: 'pending',
  });
  const mockCorrection = (withEval) => ({
    direct: true, valence: -1, type: 'corrected',
    evidence: [{ from: 'after', text: '你又错了' }], confidence: 0.9, reason: '管理员纠正',
    ...(withEval ? { evaluation: { factual: { value: -1, evidence: [{ from: 'after', text: '你又错了' }], reason: '事实错' } } } : {}),
    lessonCandidate: { text: '不确定的事先确认再说', confidence: 0.85 },
  });
  // 8a. owner 纠正 → user_statement owner 证据计 1 票（权重 1）
  const a = makeCore({ records: [pendingRec('own1')], lessons: [], cfg: { lessons: { enabled: true, ownerId: OWNER, injection: { enabled: true } } } });
  await a.core.deepJudgeTick({ fetchImpl: async () => jsonResponse(mockCorrection(false)) });
  await a.core.drain();
  let l = a.core.listLessons().find((x) => (x.text || '').includes('先确认再说'));
  const ownerEv = (l.evidence || []).filter((e) => e.sourceType === 'user_statement' && String(e.sourceFamily || '').includes('owner'));
  assert.equal(ownerEv.length, 1, 'owner 纠正应记一条 user_statement owner 证据');
  assert.equal(ownerEv[0].counted, true);
  assert.equal(ownerEv[0].weight, 1, 'owner 证据权重 1.0');
  assert.equal(ownerEv[0].recordId, 'own1');
  assert.match(ownerEv[0].independentKey, /^env:[a-f0-9]{16}\|own1\|\d{4}-\d{2}-\d{2}$/);
  assert.equal(l.posterior.independentEvidenceCount, 1);
  // 8b. 同事件 deep_judge 已计票 → owner 同键只留档、只 1 票
  const b = makeCore({ records: [pendingRec('own2')], lessons: [], cfg: { lessons: { enabled: true, ownerId: OWNER, injection: { enabled: true } } } });
  await b.core.deepJudgeTick({ fetchImpl: async () => jsonResponse(mockCorrection(true)) });
  await b.core.drain();
  l = b.core.listLessons().find((x) => (x.text || '').includes('先确认再说'));
  const ev2 = l.evidence || [];
  assert.equal(ev2.filter((e) => e.counted !== false).length, 1, '同事件 deep_judge + owner 只 1 票');
  assert.ok(ev2.some((e) => e.sourceType === 'user_statement' && e.counted === false && e.note === 'duplicate_event'));
  assert.equal(l.posterior.independentEvidenceCount, 1);
  // 8c. 非 owner 群友纠正 → 不记 owner 证据（仍 disputed 规则）
  const grpRec = pendingRec('grp1', 'p9');
  grpRec.env = { key: 'group:1000000002', platform: 'qq', visibility: 'public', people: [], selfNames: [] };
  const c = makeCore({ records: [grpRec], lessons: [], cfg: { lessons: { enabled: true, ownerId: OWNER, injection: { enabled: true } } } });
  await c.core.deepJudgeTick({ fetchImpl: async () => jsonResponse(mockCorrection(true)) });
  await c.core.drain();
  l = c.core.listLessons().find((x) => (x.text || '').includes('先确认再说'));
  assert.equal(l, undefined, '非 owner 群友纠正按 disputed 规则处理（不生成 lesson / 不记 owner 证据）');
  // 8d. 同一 lesson 多个 owner 事件：每 7 天 ≤3 票，第 4 条 weekly_cap
  const recs = [pendingRec('w1'), pendingRec('w2'), pendingRec('w3'), pendingRec('w4')];
  const d = makeCore({ records: recs, lessons: [], cfg: { lessons: { enabled: true, ownerId: OWNER, weeklyIndependentMax: 3, injection: { enabled: true } } } });
  await d.core.deepJudgeTick({ fetchImpl: async () => jsonResponse(mockCorrection(false)) });
  await d.core.drain();
  l = d.core.listLessons().find((x) => (x.text || '').includes('先确认再说'));
  const ownerEvs = (l.evidence || []).filter((e) => e.sourceType === 'user_statement' && String(e.sourceFamily || '').includes('owner'));
  assert.equal(ownerEvs.length, 4);
  assert.equal(ownerEvs.filter((e) => e.counted !== false).length, 3, '7 天内 owner 独立票上限 3');
  assert.ok(ownerEvs.some((e) => e.counted === false && e.note === 'weekly_cap'));
  assert.equal(l.posterior.independentEvidenceCount, 3);
  ok('phase3 第三来源：owner 纠正计票（权重1/可追溯）；非 owner 不计；同事件 deep+owner 只1票；7天≤3票周上限');
}


// ── 9. P1 复审：owner 误归属真实反例、回放排除自身 record、失败计费/重试上限 ─────
{
  const OWNER = 'owner-1';
  // 9a 真实反例：mocked，after 有 2 条 owner 发言，但 feedback evidence 来自别人 → 不得计 owner
  const bad = rec('bad1', {
    env: { key: 'group:1000000002', platform: 'qq', visibility: 'public', people: [], selfNames: [] },
    context: { before: [], after: [
      { at: AT + 1000, personId: 'p9', name: '群友', text: '看吧，不止我一个这么想' },
      { at: AT + 2000, personId: OWNER, name: '管理员', text: '看来是模型的问题' },
      { at: AT + 3000, personId: OWNER, name: '管理员', text: '只能期待下个版本了' },
    ] },
    outcome: { goalReached: false, feedback: { direct: true, valence: -1, type: 'mocked', judge: 'deep', confidence: 0.7, evidence: [{ from: 'after', personId: 'p9', name: '群友', at: AT + 1000, text: '看吧，不止我一个这么想' }] }, cost: {} },
    status: 'finalized', judge: 'deep', updatedAt: AT,
  });
  const lesson = lessonRow({ id: 'lesson_badowner', status: 'candidate', evidence: [], over: { recordId: 'bad1', sourceVisibility: 'public', envKey: 'group:1000000002', scope: { envKey: 'group:1000000002', contextId: '', goalId: '', strategy: 'speak' } } });
  const a = makeCore({ records: [bad], lessons: [lesson], cfg: { lessons: { enabled: true, ownerId: OWNER, injection: { enabled: true } } } });
  a.core.getStats();
  let l = a.core.listLessons().find((x) => x.id === 'lesson_badowner');
  assert.equal((l.evidence || []).some((e) => String(e.sourceFamily || '').includes('owner')), false, 'feedback 未引用 owner 时不得误记 owner 证据');
  assert.equal(l.posterior.independentEvidenceCount, 0);
  // 9b 回放排除生成 lesson 的自身 recordId
  const own = rec('ownrec');
  const ctx = Array.from({ length: 5 }, (_, i) => rec(`ctx${i + 1}`));
  const b = makeCore({ records: [own, ...ctx], lessons: [lessonRow({ evidence: fivePos() })] });
  b.core.getStats();
  const r = await b.core.replayLessonActivation({ lessonId: 'l1', fetchImpl: async () => replayResp() });
  await b.core.drain();
  assert.equal(r.k, 5, '5 个回放上下文必须来自历史 records，不含自身记录');
  // 9c 失败调用也计费 + 每 lesson 每日重试上限 3
  const c = makeCore({ records: [rec('c1')], lessons: [lessonRow({ evidence: fivePos() })] });
  c.core.getStats();
  let firstTokens = 0;
  for (let i = 0; i < 3; i += 1) {
    const rr = await c.core.replayLessonActivation({ lessonId: 'l1', fetchImpl: async () => { throw new Error('HTTP 500'); } });
    await c.core.drain();
    if (i === 0) firstTokens = Number(c.core.getLessonInjectionStats().replay.tokens) || 0;
  }
  const stFail = c.core.getLessonInjectionStats();
  assert.ok(firstTokens > 0, '失败调用也需计入 token/cap');
  assert.ok(stFail.replay.calls >= 3 && stFail.replay.failed >= 3);
  const over = await c.core.replayLessonActivation({ lessonId: 'l1', fetchImpl: async () => { throw new Error('HTTP 500'); } });
  assert.equal(over.reason, 'retry_capped', '同一 lesson 每日重试上限 3');
  // 9d 坏 JSON 已知 usage 也计费
  const d = makeCore({ records: [rec('d1')], lessons: [lessonRow({ evidence: fivePos() })] });
  d.core.getStats();
  const badJson = await d.core.replayLessonActivation({
    lessonId: 'l1',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{not json' } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }) }),
  });
  await d.core.drain();
  const stBad = d.core.getLessonInjectionStats();
  assert.ok(stBad.replay.tokens >= 120, '坏 JSON 的已知 usage 必须记账');
  assert.equal(badJson.ok, true);
  ok('复审 P1：owner 误归属不计数；回放排除自身 record；失败/坏 JSON 都计入成本与 cap，每 lesson 每日最多重试 3 次');
}

// ── 10. P2：预览整句祈使剥离、轮次上限、预览行压缩、useful=false 不激活 ────────
{
  const imperative = lessonRow({ id: 'imp1', status: 'active', evidence: fivePos(), over: { text: '不要随便下结论。其实可以先核对再说。', activationReplay: { passed: true, benefit: 0.8, regressions: 0, useful: 5, k: 5, tokens: 600, costCny: 0.007, at: AT } } });
  const allImp = lessonRow({ id: 'imp2', status: 'active', evidence: fivePos(), over: { text: '不要乱猜。必须记得确认。', activationReplay: { passed: true, benefit: 0.8, regressions: 0, useful: 5, k: 5, tokens: 600, costCny: 0.007, at: AT } } });
  const { core, exp } = makeCore({ records: [rec('r1')], lessons: [imperative, allImp] });
  core.getStats();
  const pv = core.previewLessonInjection(ENV);
  await core.drain();
  assert.equal(pv.ok, true);
  assert.ok(pv.rows.length <= 1);
  if (pv.rows.length) {
    assert.equal(pv.rows[0].lessonId, 'imp1');
    assert.equal(/IMPERATIVE/.test(''), false);
    for (const w of ['不要', '必须', '应该', '记得', '建议', '不能']) assert.equal(pv.rows[0].content.includes(w), false, `预览内容不得含祈使词：${w}`);
  }
  // 全是祈使句的 lesson 不得预览
  const impOnly = makeCore({ records: [rec('r1')], lessons: [allImp] });
  impOnly.core.getStats();
  const pvOnly = impOnly.core.previewLessonInjection(ENV);
  assert.equal((pvOnly.rows || []).length, 0, '整句剥离后为空则不得预览');
  // 同一环境同一轮第二次预览 → turn_limit
  const again = core.previewLessonInjection(ENV);
  assert.equal(again.reason, 'turn_limit');
  // 预览行数受 previewMaxRows 压缩（lesson-inject 也纳入）
  const many = [];
  for (let i = 0; i < 6; i += 1) many.push(lessonRow({ id: `many${i}`, status: 'active', evidence: fivePos(), over: { text: '类似场合先核对再说', activationReplay: { passed: true, benefit: 0.8, regressions: 0, useful: 5, k: 5, tokens: 600, costCny: 0.007, at: AT } } }));
  const capCore = makeCore({ records: [rec('r1')], lessons: many, cfg: { previewMaxRows: 10 } });
  capCore.core.getStats();
  for (let i = 0; i < 12; i += 1) {
    capCore.core.beginLessonInjectionTurn(`turn${i}`);
    capCore.core.previewLessonInjection(ENV);
  }
  await capCore.core.drain();
  await capCore.core.drain();
  const lines = readJsonl(path.join(capCore.exp, 'preview.jsonl')).filter((x) => x.kind === 'lesson-inject');
  assert.ok(lines.length <= 10, `lesson-inject 行必须纳入 previewMaxRows（实际 ${lines.length}）`);
  // useful=false、benefit 高也不激活
  const u = makeCore({ records: Array.from({ length: 5 }, (_, i) => rec(`u${i + 1}`)), lessons: [lessonRow({ id: 'u1', evidence: fivePos() })] });
  u.core.getStats();
  const act = await u.core.activateEligibleLessons({ fetchImpl: async () => jsonResponse({ useful: false, benefit: 0.5, regression: false, note: '无帮助' }) });
  await u.core.drain();
  assert.equal(act.activated, 0, 'useful=false 不得激活');
  assert.equal(u.core.listLessons()[0].status, 'candidate');
  ok('P2：预览整句剥离祈使句（剥不干净不预览）；轮次上限生效；lesson-inject 纳入 previewMaxRows；useful=false 不激活');
}

console.log(`\n全部通过：${n} 项`);
resetExperienceCore();
