#!/usr/bin/env node
// 房间/日记自反思 → candidate culture（不入 active 索引）；证据升级；幂等；PII
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractSelfReflectionCandidates } from '../src/experience-self-reflection.js';
import { initExperienceCore, resetExperienceCore } from '../src/experience-core.js';
const AT = Date.UTC(2026, 2, 30, 6, 0, 0);
let n = 0; const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
const texts = [
  { source: 'room', file: '2026-11-30.md', at: AT, text: '# 房间\n\n以后遇到别的 AI 装玩游戏，可以阴阳两句；但自己不能跟着演。\n今天吃了面，味道还行。\n经验：看视频要先看画面再评价，不能只读弹幕。\n' },
];
const cs = extractSelfReflectionCandidates({ texts, now: AT, max: 8 });
assert.equal(cs.length, 2, '只提取明确的以后/经验句，闲聊不算');
assert.ok(cs.some((c) => c.detail.includes('装玩游戏')));
assert.ok(cs.every((c) => c.detail.length <= 160 && c.impression.length <= 40));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'selfref-')); fs.mkdirSync(path.join(tmp, 'experience'));
fs.writeFileSync(path.join(tmp, 'experience', 'records.jsonl'), '');
fs.writeFileSync(path.join(tmp, 'experience', 'lessons.jsonl'), '');
resetExperienceCore();
const core = initExperienceCore({ cfg: { enabled: true, mode: 'shadow', envs: [], api: { apiKey: 'x' }, deepJudge: { enabled: false, autoRun: false }, lessons: { enabled: true }, ownerCulture: { enabled: true, indexMaxChars: 800 } }, paths: { stateDir: tmp }, log: () => {}, now: () => AT });
core.getStats();
const c = cs[0];
let w = core.recordSelfReflectionCulture({ topic: c.topic, impression: c.impression, detail: c.detail, evidence: [{ source: 'room', file: '2026-11-30.md', at: AT, text: c.detail }], at: AT });
assert.equal(w.ok, true); assert.equal(w.duplicate, false);
let stats = core.getCultureStats();
assert.equal(stats.active, 0, 'candidate 不 active');
assert.equal(stats.candidate, 1);
assert.equal(core.getCultureIndexForPrompt({ key: 'group:456', platform: 'qq', visibility: 'public' }), '', 'candidate 不进索引');
const list = core.listCulture().filter((x) => x.reflectionKey);
assert.equal(list.length, 1); assert.equal(list[0].source.type, 'self_reflection'); assert.equal(list[0].status, 'candidate');
// 证据不足不升级（初始只有 1 条）
let p = core.promoteSelfReflectionCulture({ id: list[0].id, evidence: [], at: AT + 2 });
assert.equal(p.ok, false); assert.equal(p.reason, 'insufficient_evidence');
// 幂等：重复写同一条不新增行，只补证据
w = core.recordSelfReflectionCulture({ topic: c.topic, impression: c.impression, detail: c.detail, evidence: [{ source: 'room', file: '2026-11-30.md', at: AT + 1, text: c.detail }], at: AT + 1 });
assert.equal(w.duplicate, true); assert.equal(core.listCulture().filter((x) => x.reflectionKey).length, 1);
await core.drain();
// 证据够 2 条后升级 active → 进索引
p = core.promoteSelfReflectionCulture({ id: list[0].id, evidence: [], at: AT + 3 });
assert.equal(p.ok, true); assert.equal(p.entry.status, 'active');
stats = core.getCultureStats(); assert.equal(stats.active, 1); assert.equal(stats.candidate, 0);
assert.ok(core.getCultureIndexForPrompt({ key: 'group:456', platform: 'qq', visibility: 'public' }).includes('以后遇到别的 AI 装玩游戏'));
const u = core.recordCultureUsage({ id: p.entry.id, outcome: 'used', key: 'group:456', at: AT + 4 });
assert.equal(u.ok, true); assert.equal(u.entry.usageCount, 1); assert.ok(Array.isArray(u.entry.usage) && u.entry.usage[0].outcome === 'used');
const ut = core.recordCultureUsageForText('以后遇到别的 AI 装玩游戏，可以阴阳两句', { key: 'group:456', at: AT + 5 });
assert.ok(ut.matched >= 1, '用到 active culture 时留字段/link');
ok('自反思：明确句式提取、candidate 不 active/不进索引、幂等、证据不足不升级、2 条证据后 active 进索引、使用回写字段');
// PII 提取脱敏
const pii = extractSelfReflectionCandidates({ texts: [{ text: '以后要给管理员打电话 13800138000 记得。', source: 'room', at: AT }], now: AT });
assert.equal(/13800138000/.test(JSON.stringify(pii)), false);
ok('自反思提取 PII 脱敏');
resetExperienceCore();
console.log(`\n全部通过：${n} 项`);
