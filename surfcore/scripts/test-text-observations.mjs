#!/usr/bin/env node
// P1-textobs（2026-12-09）：文本观察（她提问 → 别人回答）离线测试
// 覆盖：写入字段/隐私折叠、去重（证据/内容）、上限、保留期、低置信度只存不提炼、
//       同一实体多次证据 → concept 候选（现有归纳阈值/证据链）、judge 失败降级、
//       shadow（textDerived 概念不 live 召回）、开关关闭零写、模块级导出。
// 全离线：不联网、不调真模型（judge 用注入 mock；callDeepJudge 走注入 fetchImpl）。
// 运行：node scripts/test-text-observations.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  initExperienceCore, resetExperienceCore,
  recordTextObservation, isTextObservationsEnabled, getTextObservationStats,
  normalizeExperienceConfig, EXPERIENCE_DEFAULTS,
} from '../src/experience-core.js';

const AT = Date.UTC(2026, 2, 20, 12, 0, 0);
let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'textobs-'));
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const jsonResponse = (obj) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(obj) } }], usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } }) });
const goodJudge = (extra = {}) => async () => ({ answerResponsive: true, newInformation: true, confidence: 0.86, entity: '阿福', meaning: '管理员网名', reason: '直接解释', ...extra });

function makeCore({ dir = tmp(), cfg = {}, now = () => AT } = {}) {
  resetExperienceCore();
  const core = initExperienceCore({
    cfg: {
      enabled: true, mode: 'shadow', api: { apiKey: 'x' },
      deepJudge: { autoRun: false, enabled: false },
      lessons: { enabled: false },
      perception: { enabled: true, textObservations: { enabled: true } },
      ...cfg,
    },
    paths: { stateDir: dir },
    log: () => {},
    now,
  });
  return { core, dir, exp: path.join(dir, 'experience') };
}

// ── 0. 配置默认值：文本观察默认开启（shadow），字段齐全 ────────────────────────
{
  const d = EXPERIENCE_DEFAULTS.perception.textObservations;
  assert.equal(d.enabled, false, 'textObservations.enabled 默认关（显式配置才产生调用）');
  assert.equal(d.recall, false, 'shadow：默认不允许 live 召回文本概念');
  assert.equal(d.promote, false, 'shadow：默认不自动晋升 stable');
  assert.ok(d.max > 0 && d.retentionDays > 0 && typeof d.dedupeHours === 'number');
  const norm = normalizeExperienceConfig({});
  assert.equal(norm.perception.textObservations.enabled, false);
  assert.equal(norm.perception.textObservations.recall, false);
  assert.equal(norm.perception.textObservations.judge.enabled, true);
  // 字符串 "false" 也必须真的关（fail-closed 口径同其他开关）
  const off = normalizeExperienceConfig({ perception: { textObservations: { enabled: 'false' } } });
  assert.equal(off.perception.textObservations.enabled, false);
  ok('配置：textObservations 默认关、显式开启后 shadow、recall/promote 默认关、字符串 false 可关');
}

// ── 1. 写入：字段齐全 + 隐私折叠 + jsonl 落盘 ────────────────────────────────
{
  const { core, exp } = makeCore();
  let judgeCalls = 0;
  const judge = async (x) => { judgeCalls += 1; assert.equal(x.question.includes('阿福'), true); return goodJudge()(); };
  const r = await core.recordTextObservation({
    envKey: 'group:123456', at: AT,
    question: '阿福 是谁（电话 13800138000 @小明）',
    answer: '管理员网名，看 https://x.test/a',
    answerer: '真名不该落盘',
    conversationKey: 'group:123456',
    evidenceRef: { questionId: 1001, answerId: 1002 },
    judge,
  });
  assert.equal(r.ok, true);
  assert.equal(r.judged, true);
  assert.equal(r.refineEligible, true);
  assert.equal(judgeCalls, 1);
  const o = r.observation;
  assert.equal(o.kind, 'text');
  assert.equal(o.subkind, 'qa');
  assert.match(o.envKey, /^env:[a-f0-9]{16}$/, 'envKey 落盘 hash（不落原始群号）');
  assert.equal(o.at, AT);
  assert.equal(o.question.includes('阿福'), true);
  assert.equal(/13800138000|@小明|https?:/.test(JSON.stringify(o)), false, '问题里的手机号/@/链接必须脱敏');
  assert.equal(o.answer.includes('管理员网名'), true);
  assert.equal(/https?:/.test(o.answer), false, '回答里的链接必须脱敏');
  assert.equal(o.answerer, '某位群友', '公开/群环境 answerer 折叠成「某位群友」');
  assert.equal(JSON.stringify(o).includes('真名不该落盘'), false, '昵称原文不落盘');
  assert.match(o.conversationKey, /^env:[a-f0-9]{16}$/, 'conversationKey 同样 hash');
  assert.equal(o.evidenceRef, '1001>1002', 'evidenceRef 归一化可回查');
  assert.ok(o.evidenceRefHash);
  assert.equal(o.confidence, 0.86);
  assert.equal(o.refineEligible, true);
  assert.equal(o.entity, '阿福');
  assert.equal(o.meaning, '管理员网名');
  assert.equal(o.judgment.ok, true);
  assert.equal(o.untrusted, true);
  assert.equal(o.visibility, 'public');
  await core.drain();
  const rows = readJsonl(path.join(exp, 'observations.jsonl'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'text');
  assert.equal(rows[0].id, o.id);
  // 私密环境：answerer 折叠成「某位参与者」
  const rp = await core.recordTextObservation({ envKey: 'private:1000000001', at: AT + 10, question: '在吗', answer: '在', answerer: '管理员', evidenceRef: 'n2001>n2002', judge: goodJudge({ entity: '', meaning: '' }) });
  assert.equal(rp.ok, true);
  assert.equal(rp.observation.answerer, '某位参与者');
  assert.equal(rp.observation.visibility, 'private');
  ok('写入：kind/text 字段齐全、env/conversation hash、PII 脱敏、answerer 群/私折叠、jsonl 落盘');
}

// ── 2. 去重：同 evidenceRef；同内容窗口内；窗口外可再写 ──────────────────────
{
  const { core } = makeCore({ cfg: { perception: { textObservations: { enabled: true, dedupeHours: 1 } } } });
  let calls = 0;
  const judge = async () => { calls += 1; return goodJudge()(); };
  const base = { envKey: 'group:7', question: '阿福 是谁', answer: '管理员网名', answerer: '某人', conversationKey: 'group:7' };
  const a = await core.recordTextObservation({ ...base, at: AT, evidenceRef: 'n1>n2', judge });
  assert.equal(a.ok, true);
  const b = await core.recordTextObservation({ ...base, at: AT + 1000, evidenceRef: 'n1>n2', judge });
  assert.equal(b.skipped, true);
  assert.equal(b.reason, 'duplicate_evidence');
  const c = await core.recordTextObservation({ ...base, at: AT + 2000, evidenceRef: 'n3>n4', judge });
  assert.equal(c.skipped, true);
  assert.equal(c.reason, 'duplicate_content');
  assert.equal(calls, 1, '重复观察不应再调 judge（省 token）');
  const d = await core.recordTextObservation({ ...base, at: AT + 2 * 3600 * 1000, evidenceRef: 'n5>n6', judge });
  assert.equal(d.ok, true, '去重窗口外同内容可以再写（答案可能更新）');
  assert.equal(calls, 2);
  // 无 evidenceRef 时按内容去重
  const e = await core.recordTextObservation({ envKey: 'group:7', at: AT + 10, question: '另一个问题', answer: '另一个回答', judge });
  const f = await core.recordTextObservation({ envKey: 'group:7', at: AT + 20, question: '另一个问题', answer: '另一个回答', judge });
  assert.equal(e.ok, true);
  assert.equal(f.skipped, true);
  // 无 evidenceRef 时去重键就是内容 hash，所以走的是 duplicate_evidence 分支（语义仍是「同内容重复」）
  assert.equal(f.reason, 'duplicate_evidence');
  assert.equal(calls, 3, '无证据的冷重复同样不调 judge');
  ok('去重：同 evidenceRef / 同内容窗口 / 无证据按内容去重；窗口外可再写；重复不调 judge');
}

// ── 3. 上限：textObservations.max 单独生效，文件同步压缩 ─────────────────────
{
  const { core, exp } = makeCore({ cfg: { perception: { textObservations: { enabled: true, max: 10 }, observations: { max: 100 } } } });
  for (let i = 0; i < 12; i += 1) {
    const r = await core.recordTextObservation({ envKey: 'group:9', at: AT + i, question: `问题${i}`, answer: `回答${i}`, evidenceRef: `n${i * 2}>n${i * 2 + 1}`, judge: goodJudge({ entity: '', meaning: '' }) });
    assert.equal(r.ok, true);
  }
  await core.drain();
  const stats = core.getTextObservationStats();
  assert.equal(stats.count, 10, 'text max=10 生效');
  const textRows = readJsonl(path.join(exp, 'observations.jsonl')).filter((o) => o.kind === 'text');
  assert.equal(textRows.length, 10, '超限后 jsonl 重写为上限内');
  assert.deepEqual(textRows.map((o) => o.question).sort(), ['问题10', '问题11', '问题2', '问题3', '问题4', '问题5', '问题6', '问题7', '问题8', '问题9'], '淘汰最旧、保留最新');
  ok('上限：kind=text 单独 max 生效，超限淘汰最旧并重写 observations.jsonl');
}

// ── 4. 保留期：超期文本观察在加载时清理 ─────────────────────────────────────
{
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'experience'), { recursive: true });
  const old = { id: 'obs_old', kind: 'text', envKey: 'env:' + 'a'.repeat(16), at: AT - 61 * 86400000, question: '旧问题', answer: '旧回答', answerer: '某位群友', conversationKey: 'env:' + 'a'.repeat(16), evidenceRef: 'n1>n2', confidence: 0.9, refineEligible: true, caption: '旧问题', context: '旧回答', sourceRef: 'textqa:ev:old', tags: ['qa'], untrusted: true };
  const recent = { ...old, id: 'obs_recent', at: AT - 86400000, sourceRef: 'textqa:ev:recent' };
  fs.writeFileSync(path.join(dir, 'experience', 'observations.jsonl'), `${JSON.stringify(old)}\n${JSON.stringify(recent)}\n`);
  const { core } = makeCore({ dir });
  const stats = core.getTextObservationStats();
  assert.equal(stats.count, 1, '61 天前的文本观察被清理，1 天前的保留');
  ok('保留期：文本观察沿用 retentionDays，加载时清理超期行');
}

// ── 5. 低置信度：只存观察、不提炼；归纳批次看不到它 ─────────────────────────
{
  const { core, exp } = makeCore();
  const r = await core.recordTextObservation({
    envKey: 'group:11', at: AT, question: '阿福 是谁', answer: '可能是管理员吧', answerer: '某人', evidenceRef: 'n10>n11',
    judge: async () => ({ answerResponsive: true, newInformation: true, confidence: 0.3, entity: '阿福', meaning: '', reason: '不确定' }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.judged, true);
  assert.equal(r.refineEligible, false, '低置信度 → 只存不提炼');
  assert.equal(r.observation.refineEligible, false);
  await core.drain();
  assert.equal(readJsonl(path.join(exp, 'observations.jsonl')).length, 1, '观察本身仍然落盘（信息不丢）');
  const stats = core.getTextObservationStats();
  assert.equal(stats.count, 1);
  assert.equal(stats.refinable, 0);
  assert.equal(stats.storedOnly, 1);
  let fetchCalled = false;
  const ind = await core.induceConceptsBatch({ force: true, fetchImpl: async () => { fetchCalled = true; return jsonResponse({ concepts: [] }); } });
  assert.equal(fetchCalled, false, '不可提炼的文本观察不进概念归纳批次');
  assert.equal(ind.observations, 0);
  assert.equal(core.getConceptStats().concepts, 0);
  ok('低置信度：观察落盘但 refineEligible=false，概念归纳不消费（不调模型）');
}

// ── 6. 同一实体多次证据 → concept 候选（沿用现有归纳阈值/证据链）─────────────
{
  const { core, dir, exp } = makeCore();
  const qa = [
    { q: '阿福 是谁（', a: '管理员网名', ev: 'n1001>n1002', at: AT },
    { q: '阿福 这个称呼哪来的', a: '是管理员网名，群友都这么叫他', ev: 'n1003>n1004', at: AT + 1000 },
    { q: '你们说的 阿福 到底是谁啊', a: '就是管理员呀，他的网名是 阿福', ev: 'n1005>n1006', at: AT + 2000 },
  ];
  const ids = [];
  for (const x of qa) {
    const r = await core.recordTextObservation({ envKey: 'group:123', at: x.at, question: x.q, answer: x.a, answerer: '群友A', evidenceRef: x.ev, judge: goodJudge() });
    assert.equal(r.ok, true);
    ids.push(r.observation.id);
  }
  // 无法提炼的干扰项：不得进批次
  await core.recordTextObservation({ envKey: 'group:123', at: AT + 3000, question: '今天吃啥', answer: '随便', answerer: '群友B', evidenceRef: 'n1007>n1008', judge: async () => ({ answerResponsive: true, newInformation: false, confidence: 0.9, entity: '', meaning: '', reason: '寒暄' }) });
  let promptBatch = null;
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const user = JSON.parse(body.messages[1].content);
    promptBatch = user.observations;
    const batchIds = user.observations.map((o) => o.id);
    return jsonResponse({ concepts: [{ action: 'create', topic: '阿福 的指代', summary: '阿福 是管理员网名', attributes: [{ key: '指代', value: '管理员网名', evidenceIds: batchIds }], nameGuess: '阿福', observationRefs: batchIds, confidence: 0.85 }] });
  };
  const ind = await core.induceConceptsBatch({ force: true, fetchImpl });
  assert.equal(ind.ok, true);
  assert.equal(ind.observations, 3, '只有 3 条可提炼问答进批次（寒暄那条被排除）');
  assert.equal(ind.created, 1);
  assert.ok(Array.isArray(promptBatch));
  assert.equal(promptBatch.every((o) => o.kind === 'text' && o.question && o.answer && o.answerer), true, '归纳 prompt 带 question/answer/answerer');
  assert.equal(promptBatch.every((o) => o.entity === '阿福'), true, '归纳 prompt 带 LLM 抽出的 entity');
  const concepts = readJsonl(path.join(exp, 'concepts.jsonl'));
  assert.equal(concepts.length, 1);
  const c = concepts[0];
  assert.equal(c.nameGuess, '阿福');
  assert.equal(c.status, 'candidate', 'shadow：先停在 candidate');
  assert.equal(c.textDerived, true, '标记文本推导，供 live 召回门控');
  assert.ok(c.observationRefs.length >= 3, '带完整证据链（observationRefs）');
  assert.ok(new Set(c.observationRefs).size === c.observationRefs.length, '证据 id 不重复');
  const attr = c.attributes.find((a) => a.value === '管理员网名');
  assert.ok(attr, '沉淀出「阿福 → 管理员网名」属性');
  assert.ok(Array.isArray(attr.evidenceIds) && attr.evidenceIds.length >= 3, '属性带 evidenceIds');
  for (const id of ids) assert.equal(c.observationRefs.includes(id), true, `证据链包含 ${id}`);
  // 读接口能拿到该候选
  const scene = core.getConceptsForScene({ caption: '阿福 是谁', envKey: 'group:123' });
  assert.equal(scene.length, 1);
  assert.equal(scene[0].nameGuess, '阿福');
  // shadow：默认不 live 召回（哪怕 contextText 里出现 阿福）
  const shadow = core.recallConceptLineForWake({ key: 'group:123', env: { key: 'group:123', visibility: 'public' }, mediaList: [{ md5: 'deadbeef' }], contextText: '阿福 是谁', dry: true });
  assert.equal(shadow.line, '', 'shadow：文本观察归纳的概念不进 live 召回');
  assert.equal(shadow.hit, null);
  // 显式 recall=true 后同一份 state 可召回（证明门是开关而不是坏掉）
  resetExperienceCore();
  const core2 = initExperienceCore({ cfg: { enabled: true, mode: 'shadow', api: { apiKey: 'x' }, deepJudge: { autoRun: false, enabled: false }, lessons: { enabled: false }, perception: { enabled: true, textObservations: { recall: true } } }, paths: { stateDir: dir }, log: () => {}, now: () => AT });
  const live = core2.recallConceptLineForWake({ key: 'group:123', env: { key: 'group:123', visibility: 'public' }, mediaList: [{ md5: 'deadbeef' }], contextText: '阿福 是谁', dry: true });
  assert.ok(live.line.includes('阿福'), `recall=true 时可召回文本概念：${live.line}`);
  assert.equal(live.hit.matchReason, 'name');
  ok('同一实体多次证据 → concept 候选（证据链/entity 属性/textDerived）；shadow 不召回，recall=true 才召回');
}

// ── 7. judge 失败降级：不阻断写入，只存观察；之后还能恢复 ────────────────────
{
  const { core, exp } = makeCore();
  // 7a：judge 抛异常
  const failed = await core.recordTextObservation({
    envKey: 'group:21', at: AT, question: '阿福 是谁', answer: '管理员网名', evidenceRef: 'n20>n21',
    judge: async () => { throw new Error('judge boom'); },
  });
  assert.equal(failed.ok, true, 'judge 失败不能影响主流程');
  assert.equal(failed.judged, false);
  assert.equal(failed.refineEligible, false);
  assert.equal(failed.observation.judgment.ok, false);
  assert.equal(failed.observation.refineEligible, false);
  assert.match(failed.judgeReason, /judge boom/);
  assert.equal(core.getTextObservationStats().judge.failed >= 1, true);
  // 7b：模型通道返回非 JSON → 同样降级，不抛
  const badModel = await core.recordTextObservation({
    envKey: 'group:21', at: AT + 10, question: '阿福 是谁呀', answer: '管理员网名', evidenceRef: 'n22>n23',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '这不是 JSON' } }] }) }),
  });
  assert.equal(badModel.ok, true);
  assert.equal(badModel.judged, false);
  // 7c：失败之后正常观察仍然工作
  const recovered = await core.recordTextObservation({ envKey: 'group:21', at: AT + 20, question: '阿福 是谁（再问）', answer: '管理员网名', evidenceRef: 'n24>n25', judge: goodJudge() });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.refineEligible, true);
  await core.drain();
  assert.equal(readJsonl(path.join(exp, 'observations.jsonl')).length, 3, '三条观察都落盘（失败也留证据）');
  ok('judge 失败/坏 JSON：降级为只存观察（refineEligible=false）、不抛异常，后续观察照常工作');
}

// ── 8. 开关关闭：零写盘、模块级 API 返回 disabled ───────────────────────────
{
  const { core, dir } = makeCore({ cfg: { perception: { textObservations: { enabled: false } } } });
  const r = await core.recordTextObservation({ envKey: 'group:31', at: AT, question: '在吗', answer: '在', judge: goodJudge() });
  assert.equal(r.ok, false);
  assert.equal(r.disabled, true);
  await core.drain();
  assert.equal(fs.existsSync(path.join(dir, 'experience', 'observations.jsonl')), false, '关闭时不能写 observations.jsonl');
  assert.equal(isTextObservationsEnabled(), false, '模块级 isTextObservationsEnabled 跟随开关');
  ok('开关关闭：不判、不写盘、模块级 API 返回 disabled');
}

// ── 9. 模块级导出（桥接接线用的那套 API）────────────────────────────────────
{
  const { core } = makeCore({ dir: tmp() });
  assert.equal(isTextObservationsEnabled(), true);
  const r = await recordTextObservation({ envKey: 'group:41', at: AT, question: '阿福 是啥', answer: '管理员网名', answerer: '某群友', conversationKey: 'group:41', evidenceRef: 'n40>n41', judge: goodJudge() });
  assert.equal(r.ok, true);
  const stats = getTextObservationStats();
  assert.equal(stats.enabled, true);
  assert.equal(stats.count, 1);
  assert.equal(stats.refinable, 1);
  assert.equal(stats.byVisibility.public, 1);
  assert.equal(typeof stats.judge.cap, 'number');
  assert.equal(core.getTextObservationStats().count, 1);
  ok('模块级导出：recordTextObservation / isTextObservationsEnabled / getTextObservationStats 可用');
}

// ── 10. 混合批次回归：图片观察照旧可归纳，文本概念不误标 textDerived ─────────
{
  const { core } = makeCore();
  // 图片观察（走原 observePerception 路径）
  for (let i = 0; i < 2; i += 1) {
    const r = await core.observePerception({ kind: 'image', caption: `蓝发角色图${i}`, context: '群里发的图', envKey: 'group:51', sourceRef: `img:${i}`, tags: [`md5:img${i}`], at: AT + i });
    assert.equal(r.ok, true);
  }
  const fetchImpl = async (url, opts) => {
    const user = JSON.parse(JSON.parse(opts.body).messages[1].content);
    const batchIds = user.observations.map((o) => o.id);
    return jsonResponse({ concepts: [{ action: 'create', topic: '蓝发角色', summary: '蓝发角色形象', attributes: [{ key: '发色', value: '蓝发', evidenceIds: batchIds }], nameGuess: '示例角色', observationRefs: batchIds, confidence: 0.8 }] });
  };
  const ind = await core.induceConceptsBatch({ force: true, fetchImpl });
  assert.equal(ind.ok, true);
  assert.equal(ind.created, 1);
  const c = core.getConceptStats();
  assert.equal(c.concepts, 1);
  // 图片概念不带 textDerived，原有召回不受影响
  const scene = core.getConceptsForScene({ caption: '蓝发角色', envKey: 'group:51' });
  assert.equal(scene.length, 1);
  assert.notEqual(scene[0].textDerived, true);
  ok('回归：图片观察照旧走概念归纳，图片概念不被误标 textDerived');
}

console.log(`\n全部通过：${n} 组`);

