#!/usr/bin/env node
// 2026-11-30（P1-concepts-live）：bridge 带图唤醒「概念召回」接线回归（原 shadow preview 测试升级为 live）。
//
// 旧行为（本文件 11-29 版）：带图唤醒命中概念 → 只写 preview.jsonl，不注入。
// 新行为（11-30 管理员拍板 live）：
//   · recall.live=true（默认）→ prompt 注入 1 行「你以前见过…」；每轮最多 1 行、≤100 字；
//   · recall.live=false → 回滚 shadow：不注入、prompt 与关掉功能逐字节一致；
//   · 不再写 preview.jsonl（preview 路径已关）；只有真实投递（delivery=true）命中写 recall.jsonl；
//   · 私聊概念不进群、A 环境概念不进 B 环境 → 无命中时 prompt 逐字节不变。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as realCrypto from 'node:crypto';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { resetExperienceCore } from '../src/experience-core.js';

const FIXED_NOW = 1796020800000; // 2026-11-30 12:00 +08
let seed = 42;
const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
Math.random = rand;
function detGlobals() {
  class FixedDate extends Date { constructor(...a) { if (!a.length) super(FIXED_NOW); else super(...a); } static now() { return FIXED_NOW; } }
  const m = Object.create(Math); m.random = rand;
  const c = new Proxy({}, { get(_t, p) { if (p === 'randomBytes') return (n) => Buffer.alloc(Number(n) || 0, 0x42); if (p === 'randomUUID') return () => '00000000-0000-4000-8000-000000000000'; return realCrypto[p]; } });
  return { Date: FixedDate, Math: m, crypto: c };
}
const maskKey = 'a'.repeat(64);
const envPriv = 'env:' + realCrypto.createHmac('sha256', maskKey).update('private:123').digest('hex').slice(0, 16);
const envGroup456 = 'env:' + realCrypto.createHmac('sha256', maskKey).update('group:456').digest('hex').slice(0, 16);
const obsRow = { id: 'obs_live_1', kind: 'image', envKey: envPriv, at: FIXED_NOW - 3600e3, caption: '蓝色短发、花朵发饰的卡通角色', context: '这是群友A', sourceRef: 'live:1', sourceRefHash: 'hlive', visibility: 'private', mediaId: 'md5:deadbeefdeadbeefdeadbeefdeadbeef', tags: ['md5:deadbeefdeadbeefdeadbeefdeadbeef'], untrusted: true };
const conceptRow = {
  id: 'c_grp', topic: '蓝发戴花角色「群友A」', summary: '蓝色短发、花朵发饰的卡通角色，被称为群友A。', nameGuess: '群友A',
  attributes: [{ key: '发色', value: '蓝色短发' }, { key: '配饰', value: '花朵发饰' }, { key: '表情', value: '微笑' }],
  observationRefs: [obsRow.id], mediaIds: ['md5:deadbeefdeadbeefdeadbeefdeadbeef'], envKeys: [envPriv], visibility: 'private', everPrivate: true,
  independentSources: 1, confidence: 0.92, status: 'candidate', version: 1, createdAt: FIXED_NOW - 7200e3, updatedAt: FIXED_NOW - 3600e3, lastSeenAt: FIXED_NOW - 3600e3,
};
const files = { 'state/experience/.mask-key': maskKey + '\n', 'state/experience/observations.jsonl': JSON.stringify(obsRow) + '\n', 'state/experience/concepts.jsonl': JSON.stringify(conceptRow) + '\n' };
const expCfg = (live) => ({ enabled: true, mode: 'live', envs: ['private:123', 'group:456'], lessons: { enabled: false }, deepJudge: { enabled: false }, perception: { enabled: true, mediaLinks: { enabled: true }, observations: { enabled: true }, concepts: { enabled: true, batchMax: 12, dailyTokenCap: 120000, preview: { enabled: false }, recall: { live }, auto: { enabled: false } } } });
const baseConfig = (live) => ({ ownerQQ: 123, allow: { private: ['123'], groups: ['456', '789'] }, experience: expCfg(live), perception: { environmentTimeline: { enabled: false } } });
const mediaList = [{ kind: 'image', md5: 'deadbeefdeadbeefdeadbeefdeadbeef', file: 'x.jpg', summary: '动画表情' }];
const sources = [{ sender: '主人 F', messageId: '1000000008', mediaIndex: 0, time: FIXED_NOW - 60e3 }];
const KEYS = ['private:123', 'group:456', 'group:789', 'private:999'];

async function render(live, { delivery = false } = {}) {
  seed = 42; resetExperienceCore();
  const h = await bridgeHarness({ config: baseConfig(live), files, globals: detGlobals() });
  const prompts = {};
  for (const k of KEYS) prompts[k] = h.buildWakePromptV2(k, 'message', mediaList.length, mediaList, { dry: true, mediaSources: sources });
  let deliveryPrompt = '';
  if (delivery) deliveryPrompt = h.buildWakePromptV2('private:123', 'message', mediaList.length, mediaList, { dry: false, mediaSources: sources, delivery: true });
  await new Promise((r) => setTimeout(r, 150));
  const readFile = (name) => { const p = path.join(h.temp, 'state', 'experience', name); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null; };
  const out = { prompts, deliveryPrompt, preview: readFile('preview.jsonl'), recall: readFile('recall.jsonl') };
  await h.close();
  return out;
}
const countLine = (p) => (String(p || '').split('【你以前见过】').length - 1);
let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };

const on = await render(true);
const off = await render(false);

// 1. live 注入：私聊环境命中 1 行；group:456（不同 env）/group:789/private:999 不命中
const line = /^【你以前见过】[^\n]*$/m.exec(on.prompts['private:123'])?.[0] || '';
assert.ok(line && line.includes('群友A'), `私聊带图应注入 1 行「你以前见过…」：${line}`);
assert.ok(line.length <= 100 && line.length + 2 <= 120, `行≤100、prompt 增量≤120：${line.length}`);
assert.equal(countLine(on.prompts['private:123']), 1, '每轮最多 1 行');
for (const k of ['group:456', 'group:789', 'private:999']) {
  assert.equal(countLine(on.prompts[k]), 0, `${k}：私聊概念/跨环境不注入`);
  assert.equal(on.prompts[k], off.prompts[k], `${k}：无命中时 prompt 与 live 关闭版逐字节一致`);
}
assert.equal(on.prompts['private:123'].replace(`\n${line}\n`, ''), off.prompts['private:123'], '去掉注入行后与 live 关闭版逐字节一致');
ok(`live 注入：私聊 1 行「${line}」（${line.length} 字）；群/A 环境无命中且 prompt 逐字节不变`);

// 2. 不再写 preview.jsonl（开/关 live 都零写；经验核心初始化可能建空文件，断言 0 行）
const rowsOf = (text) => String(text || '').split('\n').filter(Boolean).length;
assert.equal(rowsOf(on.preview), 0, 'live 不写 preview.jsonl');
assert.equal(rowsOf(off.preview), 0, 'shadow 回滚也不写 preview.jsonl（preview 路径已关）');
ok('preview.jsonl 零写（live 与 shadow 回滚都不再写）');

// 3. dry 不写 recall；真实投递（delivery=true）命中写 1 行 recall
assert.equal(rowsOf(on.recall), 0, 'dry 预览不写 recall.jsonl');
const deli = await render(true, { delivery: true });
assert.ok(deli.deliveryPrompt.includes('【你以前见过】'), '真实投递 prompt 含注入行');
const rows = String(deli.recall || '').split('\n').filter(Boolean).map(JSON.parse);
assert.equal(rows.length, 1, `真实投递命中写 1 行 recall（实际 ${rows.length}）`);
assert.equal(rows[0].kind, 'concept-recall-live');
assert.equal(rows[0].conceptId, 'c_grp');
assert.equal(rows[0].env.key, 'private:123');
assert.equal(String(rows[0].injectedHash || '').length > 0, true);
assert.equal(JSON.stringify(rows[0]).includes(line), false, 'recall.jsonl 只记 hash，不记正文');
ok('dry 零写；真实投递命中写 1 行 recall（只记 hash）');

console.log(`全部通过：${n} 项`);
