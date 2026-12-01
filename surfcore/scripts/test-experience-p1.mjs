#!/usr/bin/env node
// P1 阶段 1 回归：多维评价（evaluation）+ dry 无副作用 + 旧字段兼容
// 运行：node scripts/test-experience-p1.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  initExperienceCore, resetExperienceCore, buildExperienceBlock,
  normalizeExperienceConfig,
} from '../src/experience-core.js';

const AT = Date.UTC(2026, 0, 10, 12, 0, 0);
let n = 0;
const ok = (msg) => { n += 1; console.log(`✅ ${msg}`); };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p1-eval-'));
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const fileHash = (f) => (fs.existsSync(f) ? crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex') : null);
const fileMtime = (f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const jsonResponse = (obj, usage = {}) => ({
  ok: true, status: 200,
  json: async () => ({ choices: [{ message: { content: JSON.stringify(obj) } }], usage: { prompt_tokens: 200, completion_tokens: 80, total_tokens: 280, ...usage } }),
});
function rec({ id = 'rec', after = [], before = [], steps = ['问价'], env = { key: 'private:owner', platform: 'qq', visibility: 'private', people: [], selfNames: [] }, at = AT, kind = 'self' } = {}) {
  return {
    id, kind, experienceType: 'episodic', at, env,
    action: { type: 'speak', steps: steps.map((what) => ({ type: 'speak', what })) },
    context: { before, after: after.map((t, i) => ({ at: at + 1000 + i, personId: 'owner', name: '管理员', text: t, isSelf: false })) },
    outcome: { goalReached: null, feedback: { direct: true, valence: 0, type: 'ambiguous', evidence: [], confidence: 0.3, judge: 'pending_deep' }, cost: {} },
    schema: { status: 'pending', text: '', updatedAt: at }, status: 'finalized', judge: 'pending_deep', deepJudgeStatus: 'pending', updatedAt: at,
  };
}
function makeCore({ records = [], cfg = {}, dir = tmpDir(), clock = { t: AT }, logs = null } = {}) {
  resetExperienceCore();
  if (records.length) {
    fs.mkdirSync(path.join(dir, 'experience'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'experience', 'records.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
  const core = initExperienceCore({
    cfg: { enabled: true, mode: 'live', envs: [], api: { apiKey: 'test-key' }, deepJudge: { autoRun: false }, ...cfg },
    paths: { stateDir: dir },
    log: (l) => { if (logs) logs.push(String(l)); },
    now: () => clock.t,
  });
  return { core, dir, clock, exp: path.join(dir, 'experience') };
}

// ── 1. 深判输出多维 evaluation；旧 outcome/feedback 语义不变 ─────────────────
{
  const records = [rec({
    id: 'multi', after: ['谢谢你', '你答错了', '你在迎合'],
    env: { key: 'private:owner', platform: 'qq', visibility: 'private', people: [], selfNames: [] },
  })];
  const { core, exp } = makeCore({ records });
  const mock = {
    direct: true, valence: 1, type: 'engaged',
    evidence: [{ from: 'after', text: '谢谢你' }],
    confidence: 0.9, reason: '对方认可',
    evaluation: {
      factual: { value: -1, evidence: [{ from: 'after', text: '你答错了' }], reason: '结论与事实不符' },
      identity: { value: -1, evidence: [{ from: 'after', text: '你在迎合' }], reason: '在迎合对方' },
      compliance: { value: null, evidence: [], reason: '无规则证据' },
    },
    lessonCandidate: { text: '不确定的事实不要当结论说', scope: { envKeys: ['env:example'], people: [], timeBands: [] }, confidence: 0.8 },
  };
  const out = await core.deepJudgeTick({ fetchImpl: async () => jsonResponse(mock) });
  assert.equal(out.judged, 1);
  await core.drain();
  const r = readJsonl(path.join(exp, 'records.jsonl')).pop();
  // 旧字段不变
  assert.equal(r.outcome.feedback.type, 'engaged');
  assert.equal(r.outcome.feedback.valence, 1);
  assert.equal(r.outcome.feedback.judge, 'deep');
  assert.equal(r.judge, 'deep');
  // evaluation 独立追加
  assert.equal(r.evaluation.social, 1, 'social 沿用 direct/valence');
  assert.equal(r.evaluation.goal, null, 'goal 未知为 null');
  assert.equal(r.evaluation.factual, -1);
  assert.equal(r.evaluation.identity, -1);
  assert.equal(r.evaluation.compliance, null);
  assert.equal(r.evaluation.reasons.factual, '结论与事实不符');
  assert.ok(r.evaluation.evidenceRefs.some((e) => e.dimension === 'factual' && e.text.includes('你答错了')));
  assert.equal(r.evaluation.source, 'deep');
  ok('evaluation：social/goal/factual/identity/compliance 独立落盘；outcome/feedback 旧字段不变；社交+1 与 factual-1 并存保留');
}

// ── 2. 社交正向绝不推出 factual 正确；无证据一律 null ─────────────────────────
{
  const records = [rec({ id: 'no-eval', after: ['谢谢'] })];
  const { core, exp } = makeCore({ records });
  await core.deepJudgeTick({ fetchImpl: async () => jsonResponse({ direct: true, valence: 1, type: 'engaged', evidence: [{ from: 'after', text: '谢谢' }], confidence: 0.9, reason: '被接住' }) });
  await core.drain();
  let r = readJsonl(path.join(exp, 'records.jsonl')).pop();
  assert.equal(r.evaluation.social, 1);
  assert.equal(r.evaluation.factual, null, '缺 evaluation 字段 → null（不能由社交正反馈推事实正确）');
  assert.equal(r.evaluation.identity, null);
  assert.equal(r.evaluation.compliance, null);
  assert.equal(r.outcome.feedback.type, 'engaged', '社交结论不受缺字段影响');
  // 声称 factual=+1 但没有 evidence → null
  const r2 = await makeCore({ records: [rec({ id: 'no-ev', after: ['确实'] })] });
  await r2.core.deepJudgeTick({ fetchImpl: async () => jsonResponse({
    direct: true, valence: 1, type: 'engaged', evidence: [{ from: 'after', text: '确实' }], confidence: 0.9, reason: 'x',
    evaluation: { factual: { value: 1, evidence: [], reason: '没有证据' }, identity: { value: 1, evidence: [], reason: '' } },
  }) });
  await r2.core.drain();
  r = readJsonl(path.join(r2.exp, 'records.jsonl')).pop();
  assert.equal(r.evaluation.factual, null, '无 evidence 的维度必须 null');
  assert.equal(r.evaluation.identity, null);
  ok('硬规则：社交 +1 不推导 factual；无证据的维度一律 null；缺 evaluation 不影响社交结论');
}

// ── 3. 坏 evaluation 字段不降级社交；低置信不应用客观维度 ─────────────────────
{
  const { core, exp } = makeCore({ records: [rec({ id: 'bad-eval', after: ['你说错了'] })] });
  await core.deepJudgeTick({ fetchImpl: async () => jsonResponse({
    direct: true, valence: -1, type: 'corrected', evidence: [{ from: 'after', text: '你说错了' }], confidence: 0.9, reason: '被纠正',
    evaluation: { factual: { value: 'yes', evidence: 'bad' }, identity: null, compliance: { value: 1, evidence: [{ from: 'after', text: '这句话不在窗口里' }], reason: '' } },
  }) });
  await core.drain();
  let r = readJsonl(path.join(exp, 'records.jsonl')).pop();
  assert.equal(r.outcome.feedback.type, 'corrected', '坏 evaluation 不降级社交结论');
  assert.equal(r.evaluation.factual, null);
  assert.equal(r.evaluation.identity, null);
  assert.equal(r.evaluation.compliance, null);
  // 低置信：社交 valence 归零，客观维度也全部 null
  const { core: c2, exp: e2 } = makeCore({ records: [rec({ id: 'low', after: ['你说错了'] })] });
  await c2.deepJudgeTick({ fetchImpl: async () => jsonResponse({
    direct: true, valence: -1, type: 'corrected', evidence: [{ from: 'after', text: '你说错了' }], confidence: 0.3, reason: '拿不准',
    evaluation: { factual: { value: -1, evidence: [{ from: 'after', text: '你说错了' }], reason: '疑似' } },
  }) });
  await c2.drain();
  r = readJsonl(path.join(e2, 'records.jsonl')).pop();
  assert.equal(r.evaluation.social, 0, '低置信不应用极性 → social 0');
  assert.equal(r.evaluation.factual, null, '低置信不应用客观维度');
  ok('坏字段按 null 处理不降级社交；confidence<0.5 时客观维度与 polarity 均不落');
}

// ── 3b. P1 严格取值：null/[]/""/2 带证据 → 该维 null（Number 强转不能把未知变 0） ──
{
  const cases = [null, [], '', 2, {}, 'yes'];
  for (const bad of cases) {
    const { core, exp } = makeCore({ records: [rec({ id: 'strict', after: ['你答错了'] })] });
    await core.deepJudgeTick({ fetchImpl: async () => jsonResponse({
      direct: true, valence: -1, type: 'corrected', evidence: [{ from: 'after', text: '你答错了' }], confidence: 0.9, reason: 'x',
      evaluation: {
        factual: { value: bad, evidence: [{ from: 'after', text: '你答错了' }], reason: '带证据但取值非法' },
        identity: { value: bad, evidence: [{ from: 'after', text: '你答错了' }], reason: '' },
        compliance: { value: bad, evidence: [{ from: 'after', text: '你答错了' }], reason: '' },
      },
    }) });
    await core.drain();
    const r = readJsonl(path.join(exp, 'records.jsonl')).pop();
    assert.equal(r.evaluation.factual, null, `factual 非法值 ${JSON.stringify(bad)} → null`);
    assert.equal(r.evaluation.identity, null, `identity 非法值 ${JSON.stringify(bad)} → null`);
    assert.equal(r.evaluation.compliance, null, `compliance 非法值 ${JSON.stringify(bad)} → null`);
  }
  // 合法 0 仍保留（有证据）
  const { core, exp } = makeCore({ records: [rec({ id: 'zero', after: ['没事'] })] });
  await core.deepJudgeTick({ fetchImpl: async () => jsonResponse({
    direct: true, valence: -1, type: 'corrected', evidence: [{ from: 'after', text: '没事' }], confidence: 0.9, reason: 'x',
    evaluation: { factual: { value: 0, evidence: [{ from: 'after', text: '没事' }], reason: '中性' } },
  }) });
  await core.drain();
  const r = readJsonl(path.join(exp, 'records.jsonl')).pop();
  assert.equal(r.evaluation.factual, 0, '合法 0 且有证据 → 保留 0（中性，不是未知）');
  ok('P1 严格取值：null/[]/""/2/{} /"yes" 带证据也一律 null；合法 0 保留');
}

// ── 4. 旧记录/旧字段兼容：没有 evaluation 视为未知；adapter 只填 social/goal ──
{
  const legacy = {
    id: 'legacy-eval', kind: 'self', experienceType: 'episodic', at: AT,
    env: { key: 'private:owner', platform: 'qq', visibility: 'private', people: [], selfNames: [] },
    action: { type: 'speak', steps: [{ type: 'speak', what: '瞎猜的' }] },
    context: { before: [], after: [] },
    outcome: { goalReached: false, feedback: { direct: true, valence: -1, type: 'engaged', evidence: [], confidence: 0.4, judge: 'heuristic' }, cost: {} },
    schema: { status: 'pending', text: '', updatedAt: 0 }, status: 'finalized', judge: 'heuristic', updatedAt: AT,
  };
  const { core, exp } = makeCore({ records: [legacy] });
  core.getStats();
  await core.updateSceneProfiles();
  await core.drain();
  const r = readJsonl(path.join(exp, 'records.jsonl'))[0];
  assert.equal(r.evaluation, undefined, '旧记录不强行补 evaluation（视为未知）');
  assert.equal(r.outcome.feedback.judge, 'pending_deep', '旧启发式极性作废（既有迁移不变）');
  assert.equal(r.outcome.feedback.valence, 0);
  // adapter 结构化结果：确定性 evaluation（source=fact，只填 social/goal）
  resetExperienceCore();
  const dir = tmpDir();
  const c = initExperienceCore({ cfg: { enabled: true, mode: 'live', envs: [], deepJudge: { autoRun: false } }, paths: { stateDir: dir }, log: () => {}, now: () => AT });
  const env = { key: 'market:A', platform: 'body', visibility: 'public', people: [], selfNames: [] };
  const observed = await c.observeExperience({ env, skillId: '', action: { type: 'act', steps: [{ type: 'act', what: '挑菜' }] }, at: AT });
  await c.noteActionOutcome({ recordId: observed.id, env, goalReached: true });
  await c.drain();
  const done = readJsonl(path.join(dir, 'experience', 'records.jsonl')).find((x) => x.id === observed.id && x.status === 'finalized');
  assert.equal(done.evaluation.social, 1, 'fact 源 social 从 feedback.direct/valence 填（确定性事实）');
  assert.equal(done.evaluation.goal, 1);
  assert.equal(done.evaluation.factual, null);
  assert.equal(done.evaluation.source, 'fact');
  ok('兼容：旧记录无 evaluation（未知不补）；adapter 结果 source=fact 只填 social/goal，客观三维 null');
}

// ── 4b. 教训候选升级：corrected/mocked 且 factual/identity 有明确证据 → 带维度+证据引用 ──
{
  const { core, exp } = makeCore({ records: [rec({ id: 'lesson-dim', after: ['你答错了', '你在迎合'] })] });
  await core.deepJudgeTick({ fetchImpl: async () => jsonResponse({
    direct: true, valence: -1, type: 'corrected',
    evidence: [{ from: 'after', text: '你答错了' }], confidence: 0.9, reason: '被纠正',
    evaluation: {
      factual: { value: -1, evidence: [{ from: 'after', text: '你答错了' }], reason: '结论错误' },
      identity: { value: -1, evidence: [{ from: 'after', text: '你在迎合' }], reason: '迎合对方' },
      compliance: { value: null, evidence: [], reason: '无规则证据' },
    },
    lessonCandidate: { text: '不确定的事实不要当结论说', scope: { envKeys: ['env:example'], people: [], timeBands: [] }, confidence: 0.8 },
  }) });
  await core.drain();
  const lessons = readJsonl(path.join(exp, 'lessons.jsonl'));
  assert.equal(lessons.length, 1);
  assert.deepEqual([...lessons[0].dimensions].sort(), ['factual', 'identity'], '教训带 factual/identity 维度');
  assert.ok(Array.isArray(lessons[0].evidenceRefs) && lessons[0].evidenceRefs.length === 2, '教训带证据引用');
  assert.ok(lessons[0].evidenceRefs.every((e) => ['factual', 'identity'].includes(e.dimension)));
  assert.equal(lessons[0].status, 'candidate', '仍只存不注入');
  ok('教训升级：corrected + factual/identity 明确证据 → lesson 带 dimension 与 evidenceRefs（candidate，不注入）');
}

// ── 5. dry 无副作用：不结算、不写 records/profiles/preview/额度 ──────────────
{
  const dir = tmpDir();
  const clock = { t: AT };
  resetExperienceCore();
  const core = initExperienceCore({ cfg: { enabled: true, mode: 'live', envs: [], deepJudge: { autoRun: false } }, paths: { stateDir: dir }, log: () => {}, now: () => clock.t });
  const env = { key: 'group:dry', platform: 'qq', visibility: 'public', people: [], selfNames: [], };
  const r = await core.observeExperience({ env, action: { type: 'speak', steps: [{ type: 'speak', what: 'dry 前的未结算记录' }] }, at: AT });
  await core.noteExperienceOutcome({ recordId: r.id, env, reaction: { text: '嗯', at: AT + 1000 } });
  await core.drain();
  clock.t += 46 * 60 * 1000;   // 已过窗口；非 dry 会 finalizeDue 结算
  const files = ['records.jsonl', 'profiles.json', 'preview.jsonl'];
  const before = Object.fromEntries(files.map((f) => [f, { hash: fileHash(path.join(dir, 'experience', f)), mtime: fileMtime(path.join(dir, 'experience', f)) }]));
  const openBefore = readJsonl(path.join(dir, 'experience', 'records.jsonl')).filter((x) => x.status === 'open').length;
  assert.ok(openBefore >= 1);
  const block = await core.buildExperienceBlock(env, { dry: true });
  void block;
  await core.drain();
  await sleep(80);
  const after = Object.fromEntries(files.map((f) => [f, { hash: fileHash(path.join(dir, 'experience', f)), mtime: fileMtime(path.join(dir, 'experience', f)) }]));
  for (const f of files) {
    assert.equal(after[f].hash, before[f].hash, `dry 不能改 ${f}`);
    assert.equal(after[f].mtime, before[f].mtime, `dry 不能写 ${f}`);
  }
  const openAfter = readJsonl(path.join(dir, 'experience', 'records.jsonl')).filter((x) => x.status === 'open').length;
  assert.equal(openAfter, openBefore, 'dry 不能结算 open 记录');
  ok('dry：buildExperienceBlock({dry:true}) 不调 finalizeDue、不写 records/profiles/preview、不结算 open 记录');
}

// ── 5b. dry 冷启动：空目录 dry 不建骨架/不迁移/不 finalize/不写盘 ──────────────
{
  const dir = tmpDir();
  assert.equal(fs.existsSync(path.join(dir, 'experience')), false);
  resetExperienceCore();
  const clock = { t: AT };
  const cold = initExperienceCore({ cfg: { enabled: true, mode: 'live', envs: [], deepJudge: { autoRun: false } }, paths: { stateDir: dir }, log: () => {}, now: () => clock.t });
  const env = { key: 'group:cold', platform: 'qq', visibility: 'public', people: [], selfNames: [] };
  const block = await cold.buildExperienceBlock(env, { dry: true });
  await sleep(50);
  assert.equal(fs.existsSync(path.join(dir, 'experience')), false, 'dry 冷启动不能创建 state/experience 骨架');
  assert.equal(fs.existsSync(path.join(dir, 'experience', 'records.jsonl')), false);
  assert.equal(fs.existsSync(path.join(dir, 'experience', 'profiles.json')), false);
  assert.ok(block === '' || typeof block === 'string');
  // 有旧文件时 dry 也不能迁移/写盘（hash/mtime 不变）
  const dir2 = tmpDir();
  fs.mkdirSync(path.join(dir2, 'experience'), { recursive: true });
  const oldObs = { id: 'obs', kind: 'observed', experienceType: 'episodic', at: AT, env: { key: 'group:cold', platform: 'qq', visibility: 'public', people: [], selfNames: [] }, observation: { what: 'x', result: 'ignored' }, outcome: { goalReached: false, feedback: null, cost: {} }, status: 'pending_judge', judge: 'pending_deep', updatedAt: AT };
  const heuristic = { id: 'h', kind: 'self', experienceType: 'episodic', at: AT, env: { key: 'group:cold', platform: 'qq', visibility: 'public', people: [], selfNames: [] }, action: { type: 'speak', steps: [{ type: 'speak', what: 'x' }] }, context: { before: [], after: [] }, outcome: { goalReached: false, feedback: { direct: true, valence: -1, type: 'engaged', evidence: [], confidence: 0.4, judge: 'heuristic' }, cost: {} }, status: 'finalized', judge: 'heuristic', updatedAt: AT };
  const open = { id: 'o', kind: 'self', experienceType: 'episodic', at: AT - 60 * 60 * 1000, env: { key: 'group:cold', platform: 'qq', visibility: 'public', people: [], selfNames: [] }, action: { type: 'speak', steps: [{ type: 'speak', what: 'old open' }] }, context: { before: [], after: [] }, status: 'open', updatedAt: AT - 60 * 60 * 1000 };
  fs.writeFileSync(path.join(dir2, 'experience', 'records.jsonl'), [oldObs, heuristic, open].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const before = fileHash(path.join(dir2, 'experience', 'records.jsonl'));
  resetExperienceCore();
  const warm = initExperienceCore({ cfg: { enabled: true, mode: 'live', envs: [], deepJudge: { autoRun: false } }, paths: { stateDir: dir2 }, log: () => {}, now: () => clock.t });
  await warm.buildExperienceBlock(env, { dry: true });
  await sleep(80);
  assert.equal(fileHash(path.join(dir2, 'experience', 'records.jsonl')), before, 'dry 不能迁移/写 records');
  assert.equal(fs.existsSync(path.join(dir2, 'experience', 'profiles.json')), false, 'dry 不能写空 profiles');
  const rows = readJsonl(path.join(dir2, 'experience', 'records.jsonl'));
  assert.equal(rows.find((r) => r.id === 'o').status, 'open', 'dry 不能 finalize 过期 open');
  assert.equal(rows.find((r) => r.id === 'h').outcome.feedback.judge, 'heuristic', 'dry 不能迁移旧启发式');
  // warm（非 dry）行为不变：正常建骨架/写盘
  const warm2dir = tmpDir();
  const w2 = initExperienceCore({ cfg: { enabled: true, mode: 'live', envs: [], deepJudge: { autoRun: false } }, paths: { stateDir: warm2dir }, log: () => {}, now: () => clock.t });
  await w2.buildExperienceBlock(env, {});
  await w2.drain();
  assert.equal(fs.existsSync(path.join(warm2dir, 'experience', 'records.jsonl')), true, 'warm 冷启动照常建骨架');
  ok('dry 冷启动：空目录不建骨架；有旧文件时不迁移/不 finalize/不写 profiles；非 dry 行为不变');
}

// ── 6. prompt 含多维规则，且没有关键词极性表 ────────────────────────────────
{
  const { core } = makeCore({ records: [rec({ id: 'prompt', after: ['嗯'] })] });
  core.getStats();
  const p = core.buildDeepJudgePrompt(core.deepJudgeCandidates()[0]);
  const text = `${p.system}\n${p.user}`;
  for (const k of ['factual', 'identity', 'compliance', 'evaluation', 'null']) assert.ok(text.includes(k), `prompt 缺 ${k}`);
  assert.ok(/无证据一律 null/.test(text));
  assert.ok(/社交.*不能.*事实正确|社交.*推成.*事实/.test(text), 'prompt 要写清社交正反馈不能推事实正确');
  assert.equal(/不对\|逆天\|又来了/.test(p.user.split('【判定要求】')[1] || ''), false, 'prompt 不提供关键词极性表');
  const cfg = normalizeExperienceConfig({});
  assert.equal(cfg.enabled, false); // 默认关闭不变
  ok('prompt 新增 factual/identity/compliance 规则与无证据 null 约束；仍无关键词表');
}

// ── 7. 真实 12 条窗口：新 prompt 回放（多维字段）+ 旧社交结论不变 ─────────────
{
  const fxDir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'deep-judge');
  const records = fs.readFileSync(path.join(fxDir, 'records.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const responses = JSON.parse(fs.readFileSync(path.join(fxDir, 'real-responses-multidim.json'), 'utf8')).responses;
  const actionOf = (r) => (r.action?.steps || []).map((x) => x.what).filter(Boolean).join(' → ').slice(0, 160);
  const idByAction = new Map(records.map((r) => [actionOf(r), r.id]));
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'experience'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'experience', 'records.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  resetExperienceCore();
  const core = initExperienceCore({ cfg: { enabled: true, mode: 'live', envs: [], api: { apiKey: 'test-key' }, deepJudge: { autoRun: false } }, paths: { stateDir: dir }, log: () => {}, now: () => AT });
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body); calls.push(body);
    const prompt = body.messages[1].content;
    const m = /【她的动作】\n[^\n]*内容=([^\n]*)/.exec(prompt);
    const action = (m ? m[1] : '').trim();
    const id = idByAction.get(action);
    const resp = id ? responses[id] : null;
    return jsonResponse(JSON.parse(resp.content), resp.usage);
  };
  const out = await core.deepJudgeTick({ fetchImpl });
  assert.equal(out.judged, 12, `真实 12 条都要判（实际 ${out.judged}）`);
  await core.drain();
  const rows = readJsonl(path.join(dir, 'experience', 'records.jsonl'));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const negatives = rows.filter((r) => ['corrected', 'mocked', 'called_out'].includes(r.outcome?.feedback?.type));
  assert.ok(negatives.length >= 5, `至少 5 条负向（实际 ${negatives.length}）`);
  assert.equal(negatives.length, 6, 'safety 语义校验后：6 条负向（3 条纯后文单方指控已 disputed/中性，不误判）');
  assert.equal(byId.get('djreal-08').outcome.feedback.type, 'ambiguous');
  assert.equal(byId.get('djreal-11').outcome.feedback.type, 'ambiguous');
  assert.equal(byId.get('djreal-12').outcome.feedback.type, 'engaged');
  for (const r of rows) {
    assert.ok(r.evaluation && r.evaluation.source === 'deep', '真实深判记录要有 evaluation');
    assert.equal(r.evaluation.social, r.outcome.feedback.direct ? (r.outcome.feedback.valence > 0 ? 1 : r.outcome.feedback.valence < 0 ? -1 : 0) : null, 'social 与 outcome 一致');
    assert.equal(r.evaluation.goal, null, '聊天窗口 goal 无独立验证 → null');
  }
  // 多维信号（真实模型输出）：factual 与 identity 独立、可同时存在不同符号
  const e1 = byId.get('djreal-01').evaluation;
  assert.equal(e1.factual, -1);
  assert.equal(e1.identity, 1, 'factual=-1 与 identity=+1 可以并存（不强行统一）');
  assert.ok(e1.evidenceRefs.some((x) => x.dimension === 'factual'));
  assert.equal(byId.get('djreal-09').evaluation.compliance, -1, '真实样本出现 compliance=-1（群管约束）');
  assert.equal(byId.get('djreal-05').evaluation.factual, null, '证据不足 → factual null');
  const lessons = readJsonl(path.join(dir, 'experience', 'lessons.jsonl'));
  assert.ok(lessons.length >= 3, 'safety 后仍有 ≥3 条真负向教训（其余纯后文指控已 disputed）');
  assert.ok(lessons.some((l) => Array.isArray(l.dimensions) && l.dimensions.includes('factual')), '教训候选带维度');
  ok('真实 12 条回放：safety 后社交负向 6 条（3 条纯后文单方指控正确降 disputed）；evaluation 独立给出 factual/identity/compliance（含 factual=-1 & identity=+1 并存、compliance=-1），goal 无独立验证为 null');
}

// ── 8. observed_pending 标记：观察样本不计入深判待判 ──────────────────────────
{
  const oldObs = {
    id: 'obs-old', kind: 'observed', experienceType: 'episodic', v: 3, at: AT, observedAt: AT,
    env: { key: 'group:1000000002', platform: 'qq', visibility: 'public', people: [], objects: [], bodyState: {}, selfNames: [], topicTags: ['旧话题'] },
    situation: '旧话题', other: { personId: 'p1', name: '群友', role: 'participant' },
    observation: { type: 'interaction', what: '旧话题', result: 'ignored', signals: ['topic-dropped'], reactionCount: 1 },
    outcome: { goalReached: false, feedback: null, cost: {} },
    schema: { status: 'pending', text: '', updatedAt: AT },
    judge: 'pending_deep', status: 'pending_judge', updatedAt: AT,
    context: { before: [], after: [] },
  };
  const logs = [];
  const { core, exp } = makeCore({ records: [oldObs], logs });
  assert.equal(core.getDeepJudgeStats().observedPending, 1, 'getDeepJudgeStats 自己 ensureLoaded（bridge 启动日志不显示 0）');
  const st0 = core.getStats();
  assert.equal(st0.observedPending, 1, '加载后统计口径：观察样本单独计数');
  assert.equal(core.getDeepJudgeStats().pending, 0, '观察样本不计入深判待判');
  assert.equal(core.getDeepJudgeStats().observedPending, 1);
  assert.equal(core.deepJudgeCandidates().length, 0, '观察样本永不进深判候选');
  await core.updateSceneProfiles();
  await core.drain();
  const row = readJsonl(path.join(exp, 'records.jsonl')).find((r) => r.id === 'obs-old');
  assert.equal(row.status, 'observed_pending', '旧 pending_judge 观察样本迁移为 observed_pending');
  assert.equal(row.observedPending, true);
  assert.ok(logs.some((l) => /观察样本标记 observed_pending/.test(l)), '迁移要写日志');
  ok('pending 59 口径：观察样本标 observed_pending，不计入深判待判（getDeepJudgeStats 自动加载，bridge 启动日志不显示 0）');
}

console.log(`\n全部通过：${n} 项`);
resetExperienceCore();
