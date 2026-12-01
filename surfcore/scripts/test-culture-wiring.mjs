#!/usr/bin/env node
// P1-culture 接线验收：wake prompt Tier1 索引（4 环境/过滤/≤800/开关零影响）+ import CLI 由单独测试覆盖。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as realCrypto from 'node:crypto';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { resetExperienceCore, getCultureIndexForPrompt, getCultureStats } from '../src/experience-core.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const FIXED_NOW = 1765000000000;
let seedState = 42;
const seededRandom = () => { seedState = (seedState * 1664525 + 1013904223) >>> 0; return seedState / 4294967296; };
const resetSeed = () => { seedState = 42; };
Math.random = seededRandom;
function deterministicGlobals() {
  class FixedDate extends Date { constructor(...args) { if (!args.length) super(FIXED_NOW); else super(...args); } static now() { return FIXED_NOW; } }
  const vmMath = Object.create(Math); vmMath.random = seededRandom;
  const detCrypto = new Proxy({}, { get(_t, p) {
    if (p === 'randomBytes') return (n) => Buffer.alloc(Number(n) || 0, 0x42);
    if (p === 'randomUUID') return () => '00000000-0000-4000-8000-000000000000';
    return realCrypto[p];
  } });
  return { Date: FixedDate, Math: vmMath, crypto: detCrypto };
}
const KEYS = ['private:123', 'group:456', 'group:789', 'private:999'];
const AT = FIXED_NOW;
let n = 0; const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
function entry(topic, envKey, visibility, priority = 1) {
  return { id: `culture_${topic}`, topic, impression: `风格口径：${topic}`, detail: `详情：${topic}`, scope: { envKey, contextId: '', goalId: '', strategy: '' }, source: { type: 'owner_teaching', visibility, at: AT }, priority, status: 'active', createdAt: AT, updatedAt: AT };
}
const entries = [];
for (let i = 0; i < 5; i += 1) {
  entries.push(entry(`私人A${i}`, 'private:123', 'private', 1));
  entries.push(entry(`群B${i}`, 'group:456', 'public', 2));
  entries.push(entry(`群C${i}`, 'group:789', 'public', 3));
  entries.push(entry(`私人D${i}`, 'private:999', 'private', 1));
  entries.push(entry(`别处${i}`, 'group:888', 'public', 1));
}
const cultureText = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
const config = (ownerCulture) => ({
  ownerQQ: 123, allow: { private: ['123'], groups: ['456', '789'] },
  experience: { enabled: true, mode: 'shadow', envs: KEYS, lessons: { enabled: true, ownerId: '123' }, ownerCulture, culture: { enabled: true }, route: { enabled: false } },
  perception: { environmentTimeline: { enabled: false } },
});
async function mk(ownerCulture, fileText = null) {
  resetSeed();
  const files = fileText == null ? {} : { 'state/experience/culture.jsonl': fileText };
  return bridgeHarness({ config: config(ownerCulture), files, globals: deterministicGlobals() });
}
function prompts(h) { const out = {}; for (const key of KEYS) out[key] = h.buildWakePromptV2(key, 'audit', 0, [], { dry: true }); return out; }

// A/B/C：关闭 vs 开启但空 → 逐字节相同；开启有 25 条 → 出现且按 env 过滤
const off = await mk({ enabled: false }, cultureText);
const pOff = prompts(off);
await off.close();
resetExperienceCore();
const empty = await mk({ enabled: true });
const pEmpty = prompts(empty);
await empty.close();
resetExperienceCore();
const active = await mk({ enabled: true }, cultureText);
const pActive = prompts(active);
await active.close();

for (const key of KEYS) {
  assert.equal(pOff[key], pEmpty[key], `ownerCulture disabled vs enabled-empty 必须逐字节相同：${key}`);
}
for (const key of KEYS) {
  assert.notEqual(pActive[key], pEmpty[key], `有 active 条目时 prompt 必须出现新增块：${key}`);
}
assert.ok(pActive['private:123'].includes('私人A0'), '私聊 123 索引包含本 env 条目');
assert.equal(pActive['private:123'].includes('群B0'), false, '私聊 123 索引不得包含群条目');
assert.equal(pActive['private:123'].includes('私人D0'), false, '私聊 123 索引不得包含别的私聊条目');
assert.ok(pActive['group:456'].includes('群B0'), 'group456 索引包含本 env 条目');
assert.equal(pActive['group:456'].includes('私人A0'), false, 'group456 不得包含私聊来源条目');
assert.equal(pActive['group:456'].includes('别处0'), false, 'group456 不得包含别的 env 条目');
const idxPriv = getCultureIndexForPrompt({ key: 'private:123', platform: 'qq', visibility: 'private' });
const idxGroup = getCultureIndexForPrompt({ key: 'group:456', platform: 'qq', visibility: 'public' });
const metrics = Object.fromEntries(KEYS.map((k) => [k, { emptyLen: pEmpty[k].length, activeLen: pActive[k].length, delta: pActive[k].length - pEmpty[k].length, indexLen: getCultureIndexForPrompt({ key: k, platform: 'qq', visibility: k.startsWith('private:') ? 'private' : 'public' }).length }]));
console.log('WIRE_METRICS', JSON.stringify(metrics));
assert.ok(idxPriv.length <= 800 && idxGroup.length <= 800, 'Tier1 索引≤800 字');
assert.ok(idxPriv.includes('私人A0') && !idxPriv.includes('群B0'));
assert.ok(idxGroup.includes('群B0') && !idxGroup.includes('私人A0'));
ok('wake culture 接线：disabled vs enabled-empty 4 环境逐字节相同；active 25 条出现且私聊/群按 env 过滤；索引≤800');
console.log(`\n全部通过：${n} 项`);
resetExperienceCore();
