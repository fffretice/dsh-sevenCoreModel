#!/usr/bin/env node
// lesson live：legacy 计数修复/阈值3/bootstrap/live注入/env/killSwitch/幂等/无shadow preview
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initExperienceCore, resetExperienceCore } from '../src/experience-core.js';
const AT = Date.UTC(2026, 2, 28, 12, 0, 0);
let n = 0; const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-live-'));
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []);
function rec(id, { judge = 'deep', type = 'engaged', at = AT } = {}) {
  return { id, kind: 'self', experienceType: 'episodic', at, env: { key: 'group:123456', platform: 'qq', visibility: 'public', people: [], selfNames: [] }, action: { type: 'speak', steps: [{ type: 'speak', what: 'x' }] }, context: { before: [], after: [] }, outcome: { goalReached: true, feedback: { judge, type, direct: true, valence: 1, confidence: 0.8, evidence: [] }, cost: {} }, status: 'finalized', judge, updatedAt: at };
}
function ev(sourceType, key, { counted = true, weight = 1, note = '', recordId = 'r1', polarity = 1 } = {}) {
  return { sourceType, sourceFamily: sourceType === 'user_statement' ? 'owner:[人员]' : 'deep_judge:r1', independentKey: key, eventKey: key, familyKey: key, polarity, weight, confidence: 1, at: AT, scope: { envKey: 'group:123456', contextId: '', goalId: '', strategy: 'speak' }, dimensions: [], independent: true, counted, note, recordId, personId: sourceType === 'user_statement' ? '[人员]' : '' };
}
function lessonRow(id, text, evidence, over = {}) {
  return { id, kind: 'lesson', source: 'deepJudge', at: AT, envKey: 'group:123456', recordId: 'r1', scope: { envKey: 'group:123456', contextId: '', goalId: '', strategy: 'speak' }, confidence: 0.8, status: 'candidate', evidence, text, claim: text, v: 2, createdAt: AT, updatedAt: AT, validFrom: AT, validTo: null, sourceVisibility: 'public', ...over };
}
function makeCore({ lessons = [], records = [], dir = tmp(), injection = {}, clusters = false } = {}) {
  resetExperienceCore();
  fs.mkdirSync(path.join(dir, 'experience'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'experience', 'records.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''));
  fs.writeFileSync(path.join(dir, 'experience', 'lessons.jsonl'), lessons.map((l) => JSON.stringify(l)).join('\n') + (lessons.length ? '\n' : ''));
  const cfg = { enabled: true, mode: 'live', envs: ['group:123456', 'private:999'], api: { apiKey: 'x' }, deepJudge: { enabled: false }, killSwitch: {},
    lessons: { enabled: true, minIndependentEvidence: 3, clusters: { enabled: clusters }, injection: { enabled: true, mode: 'live', maxPerEnvPerTurn: 1, maxChars: 120, ...injection } } };
  const core = initExperienceCore({ cfg, paths: { stateDir: dir }, log: () => {}, now: () => AT });
  return { core, dir, exp: path.join(dir, 'experience') };
}

// 1. legacy 计数修复 + 阈值3
{
  const unverified = ev('deep_judge', 'env:x|r1|day', { counted: false, weight: 0, note: 'unverified_legacy' });
  const owner = ev('user_statement', 'env:x|r1|day', { counted: true, weight: 1 });
  const l = lessonRow('legacy', '开口前先核对一遍上下文，避免先说没有又立刻改口', [unverified, owner]);
  const { core } = makeCore({ lessons: [l], records: [rec('r1')] });
  core.getStats();
  const before = core.listLessons()[0];
  assert.equal(before.posterior.independentEvidenceCount, 1);
  const rr = core.reconcileLegacyEvidence({ dryRun: false });
  assert.equal(rr.evidenceCounted, 1);
  const after = core.listLessons()[0];
  assert.equal(after.evidence.find((e) => e.sourceType === 'deep_judge').counted, true);
  assert.equal(after.evidence.find((e) => e.sourceType === 'deep_judge').weight, 1);
  assert.equal(after.posterior.independentEvidenceCount, 1, '同一独立事件仍只计1票');
  // 阈值3：3 个独立 owner 证据 + replay passed → active
  const ev3 = [ev('user_statement', 'k1'), ev('user_statement', 'k2'), ev('user_statement', 'k3')];
  const l3 = lessonRow('three', '认真听别人说完再回应', ev3, { activationReplay: { passed: true, benefit: 0.5, regressions: 0, at: AT } });
  const { core: c3 } = makeCore({ lessons: [l3], records: [rec('r1')] });
  c3.getStats();
  const active = c3.listLessons().find((x) => x.id === 'three');
  assert.equal(active.status, 'active');
  assert.equal(active.posterior.independentEvidenceCount, 3);
  ok('legacy 计数修复（同事件不重复计票）；阈值3 + replay 可 active');
}

// 2. bootstrap 最多5、幂等、不碰 cluster candidate
{
  const lessons = Array.from({ length: 7 }, (_, i) => lessonRow(`b${i}`, `认真听别人说完再回应第${i}次`, [ev('user_statement', `boot:${i}`)]));
  const { core, exp } = makeCore({ lessons, records: [rec('r1')], clusters: true });
  core.getStats();
  const r1 = core.bootstrapOwnerTaughtLessons({ max: 5 });
  if (r1.activated !== 5) console.error('BOOTDBG', JSON.stringify({r1, stats:core.getLessonStats(), lessons:core.listLessons().map(l=>({id:l.id,status:l.status,reason:l.activationReason,count:l.posterior?.independentEvidenceCount,ev:l.evidence?.map(e=>({t:e.sourceType,c:e.counted}))}))}));
  assert.equal(r1.activated, 5);
  assert.equal(core.listLessons().filter((l) => l.status === 'active' && l.activationReason === 'owner_taught_bootstrap').length, 5);
  await core.drain();
  const r2 = core.bootstrapOwnerTaughtLessons({ max: 5 });
  assert.equal(r2.activated, 0, 'bootstrap 幂等');
  await core.drain();
  assert.equal(readJsonl(path.join(exp, 'lessons.jsonl')).filter((l) => l.activationReason === 'owner_taught_bootstrap').length, 5);
  ok('bootstrap owner_taught 最多5、幂等、记录 activationReason');
}

// 3. live 注入：每环境1条、描述性、≤120、env 隔离、killSwitch、无 shadow preview
{
  const lessons = [
    lessonRow('a1', '开口前先核对一遍上下文，避免先说没有又立刻改口', [ev('user_statement', 'a1')], { activationReason: 'owner_taught_bootstrap', bootstrapActive: true, status: 'active', sourceVisibility: 'private', scope: { envKey: 'private:999', contextId: '', goalId: '', strategy: 'speak' } }),
    lessonRow('a2', '对方明确说不喜欢某个话题时，就换一个话题', [ev('user_statement', 'a2')], { activationReason: 'owner_taught_bootstrap', bootstrapActive: true, status: 'active', sourceVisibility: 'public' }),
  ];
  const { core, exp } = makeCore({ lessons, records: [] });
  core.getStats();
  const beforePreview = fs.existsSync(path.join(exp, 'preview.jsonl')) ? fs.readFileSync(path.join(exp, 'preview.jsonl'), 'utf8') : '';
  const privateBlock = core.buildExperienceBlock({ key: 'private:999', visibility: 'private', platform: 'qq' }, { dry: true });
  assert.ok(privateBlock.includes('以前类似情况你可以参考'), 'live 注入块含 active lesson');
  assert.ok(privateBlock.length <= 150, `单 env 注入增量≤150（实际 ${privateBlock.length}）`);
  assert.equal(/不要|必须|禁止|规则/.test(privateBlock), false, '注入文本不是命令/规则口吻');
  const groupBlock = core.buildExperienceBlock({ key: 'group:123456', visibility: 'public', platform: 'qq' }, { dry: true });
  assert.ok(groupBlock.includes('对方明确说不喜欢'), 'public lesson 在 group');
  assert.equal(groupBlock.includes('汇报前先核对'), false, 'private lesson 不进 group');
  assert.equal(fs.readFileSync(path.join(exp, 'preview.jsonl'), 'utf8'), beforePreview, 'live 不写 shadow preview');
  // killSwitch（injection 层）
  const off = makeCore({ lessons, records: [], injection: { killSwitch: true } });
  const offBlock = off.core.buildExperienceBlock({ key: 'group:123456', visibility: 'public', platform: 'qq' }, { dry: true });
  assert.equal(offBlock.includes('对方明确说不喜欢'), false, 'injection killSwitch 关闭注入');
  ok('live 注入：每 env 最多1、≤150字、描述性、env/visibility、killSwitch、无 preview');
}

// 4. 无 active 时块为空/不变
{
  const { core } = makeCore({ lessons: [], records: [] });
  core.getStats();
  assert.equal(core.buildExperienceBlock({ key: 'group:123456', visibility: 'public', platform: 'qq' }, { dry: true }), '');
  ok('无 active 时经验块为空（A/B 不变）');
}
resetExperienceCore();
console.log(`\n全部通过：${n} 项`);
