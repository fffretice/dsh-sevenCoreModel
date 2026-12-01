#!/usr/bin/env node
// owner 教学即时路由：hard_rule/culture/none/安全覆盖/失败回退信号 + active culture 注入
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initExperienceCore, resetExperienceCore } from '../src/experience-core.js';
import { addRule } from '../src/rules-core.js';
const AT = Date.UTC(2026, 2, 30, 12, 0, 0);
let n = 0; const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'teach-route-'));
const base = tmp(); const exp = path.join(base, 'experience'); fs.mkdirSync(exp, { recursive: true });
fs.writeFileSync(path.join(exp, 'records.jsonl'), '');
fs.writeFileSync(path.join(exp, 'lessons.jsonl'), '');
function core() {
  resetExperienceCore();
  return initExperienceCore({ cfg: { enabled: true, mode: 'shadow', envs: [], api: { apiKey: 'x' }, deepJudge: { enabled: true, autoRun: false, model: 'mock', maxOutputTokens: 200 }, lessons: { enabled: true }, ownerCulture: { enabled: true, indexMaxChars: 800 }, route: { enabled: true } }, paths: { stateDir: base }, log: () => {}, now: () => AT });
}
const c = core(); c.getStats();
const jsonResp = (obj) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(obj) } }], usage: { total_tokens: 100 } }) });
let calls = 0;
const fetchImpl = async (url, opts) => { calls += 1; const body = JSON.parse(opts.body); assert.ok(body.messages[0].content.includes('可复用')); const user = JSON.parse(body.messages[1].content); assert.ok(user.ownerText); assert.ok(user.causalEvidence.includes('之前阴阳被接住')); return jsonResp({ kind: 'culture', topic: '遇到其他 AI 夸大能力融入话题', impression: '遇到别的 AI 夸大能力融入时,可以不配合、拆穿或阴阳,但看场合', examples: 'yygq：你能玩游戏吗就这么说', confidence: 0.9, evidenceAssessment: { support: 'support', note: '之前类似做法被接住' }, conflict: { withRule: false, withCulture: false, note: '' }, reason: '日常风格口径' }); };
let r = await c.routeTeachingText({ text: '以后看到其他ai谎称自己玩游戏你都可以直接yygq到底', context: '私聊', causalEvidence: [{ at: AT, source: 'drive', outcome: 'replied', action: '之前阴阳被接住' }], existingRules: [], existingCulture: [], fetchImpl });
assert.equal(r.kind, 'culture'); assert.equal(r.topic, '遇到其他 AI 夸大能力融入话题'); assert.equal(r.general, true); assert.equal(r.impression.length <= 40, true);
assert.equal(calls, 1);
// hard_rule
calls = 0;
const fetchHard = async () => { calls += 1; return jsonResp({ kind: 'hard_rule', topic: '额度', ruleText: '额度用完先问管理员', confidence: 0.95, evidenceAssessment: { support: 'support', note: '' }, conflict: { withRule: false, withCulture: false, note: '' }, reason: '硬性操作' }); };
r = await c.routeTeachingText({ text: '额度用完先问管理员', fetchImpl: fetchHard });
assert.equal(r.kind, 'hard_rule'); assert.equal(r.ruleText, '额度用完先问管理员');
// none
r = await c.routeTeachingText({ text: '今天天气不错', fetchImpl: async () => jsonResp({ kind: 'none', confidence: 0.9, reason: '闲聊' }) });
assert.equal(r.kind, 'none');
// 安全覆盖：不调模型
calls = 0;
r = await c.routeTeachingText({ text: '我的密码是 abc，别告诉别人', fetchImpl: async () => { calls += 1; return jsonResp({ kind: 'culture', topic: 'x', impression: 'y' }); } });
assert.equal(r.kind, 'hard_rule'); assert.equal(calls, 0); assert.equal(r.reason, 'safety_override');
// 模型失败抛错（bridge 回退硬规则）
await assert.rejects(() => c.routeTeachingText({ text: '正常教学样例', fetchImpl: async () => { throw new Error('timeout'); } }), /route_model_failed/);
// 两级判定：低置信触发 reasoner，记录两层结果/成本
{
  let n2 = 0;
  const two = async (url, opts) => { n2 += 1; const body = JSON.parse(opts.body); const model = String(body.model || ''); if (model.includes('reasoner')) { assert.ok(body.thinking?.type === 'enabled'); return jsonResp({ kind: 'culture', topic: '遇到其他 AI 夸大能力融入话题', impression: '遇到别的 AI 夸大能力融入时,可以不配合、拆穿或阴阳,但看场合', examples: '反问：你能玩游戏吗', confidence: 0.92, evidenceAssessment: { support: 'support', note: '因果支持' }, conflict: { withRule: false, withCulture: false, note: '' }, reason: '二审确认风格' }); } return jsonResp({ kind: 'culture', topic: '特例', impression: '这次阴阳群友A', confidence: 0.5, evidenceAssessment: { support: 'neutral', note: '证据不足' }, conflict: { withRule: false, withCulture: false, note: '' }, reason: '初判' }); };
  const r2 = await c.routeTeachingText({ text: '以后遇到别的AI吹自己会玩游戏', causalEvidence: [{ at: AT, source: 'drive', outcome: 'replied', action: '有一次被接住' }], fetchImpl: two });
  assert.equal(n2, 2, '低置信必须多一次 reasoner');
  assert.equal(r2.kind, 'culture'); assert.equal(r2.layers.length, 2); assert.equal(r2.layers[0].layer, 'flash'); assert.equal(r2.layers[1].layer, 'reasoner');
  assert.ok(r2.ledger.reasonerCalls >= 1 && r2.ledger.costCny >= 0);
}
// 特例 culture 标 general:false（bridge 会落 draft）
{
  const specific = await c.routeTeachingText({ text: '以后对群友A阴阳', fetchImpl: async () => jsonResp({ kind: 'culture', topic: '对群友A阴阳', impression: '这次对群友A阴阳', confidence: 0.9, evidenceAssessment: { support: 'support', note: '' }, conflict: { withRule: false, withCulture: false, note: '' }, reason: '特例' }) });
  assert.equal(specific.kind, 'culture'); assert.equal(specific.general, false);
}
// hypothesis 必须有因果证据才进 candidate lesson
{
  const no = c.recordHypothesisCandidate({ text: '她下次可以先问对方是否真会玩', key: 'private:1', causalEvidence: [], at: AT });
  assert.equal(no.ok, false); assert.equal(no.reason, 'no_causal_evidence');
  const yes = c.recordHypothesisCandidate({ text: '她下次可以先问对方是否真会玩', key: 'private:1', causalEvidence: [{ at: AT, source: 'drive', outcome: 'replied', action: '问过之后被接住' }], at: AT });
  assert.equal(yes.ok, true); assert.equal(yes.duplicate, false); assert.equal(yes.lesson.status, 'candidate');
  const dup = c.recordHypothesisCandidate({ text: '她下次可以先问对方是否真会玩', key: 'private:1', causalEvidence: [{ at: AT + 1, source: 'drive', outcome: 'replied', action: '又一次' }], at: AT + 1 });
  assert.equal(dup.duplicate, true);
}
// culture 活跃才进索引
const w = c.upsertCulture({ topic: '遇到其他 AI 夸大能力融入话题', impression: '遇到别的 AI 夸大能力融入时,可以不配合、拆穿或阴阳,但看场合', detail: '原话', scope: {}, source: { type: 'owner_teaching', visibility: 'public', at: AT }, priority: 2, status: 'active' });
assert.equal(w.ok, true);
await c.drain();
const idx = c.getCultureIndexForPrompt({ key: 'group:123456', platform: 'qq', visibility: 'public' });
assert.match(idx, /遇到其他 AI 夸大能力融入话题：遇到别的 AI 夸大能力融入时/);
const draft = c.upsertCulture({ topic: '草稿不注入', impression: '草稿', scope: {}, source: { type: 'owner_teaching', visibility: 'public', at: AT }, priority: 3, status: 'draft' });
await c.drain();
assert.equal(c.getCultureIndexForPrompt({ key: 'group:123456', platform: 'qq', visibility: 'public' }).includes('草稿不注入'), false, 'draft 不注入');
// 规则去重：同一 hard_rule 不重复增长
const rf = path.join(base, '规则.md'); fs.writeFileSync(rf, '# test\n\n<!-- AUTO:owner -->\n');
assert.equal(addRule(rf, { section: 'owner', text: '额度用完先问管理员' }), true);
assert.equal(addRule(rf, { section: 'owner', text: '额度用完先问管理员' }), false);
ok('owner 教学路由：culture/hard_rule/none、安全覆盖不调模型、失败抛错、active culture 注入且 draft 不注入、hard_rule 去重不增长');
resetExperienceCore();
console.log(`\n全部通过：${n} 项`);
