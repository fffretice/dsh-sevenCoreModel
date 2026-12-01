// 语言核心（预取/发送前核对）接线回归：
//  · bridge 只在「开口前拼 prompt」「真发送前」两处调用；块进 L3；空块时 prompt 逐字节不变
//  · purpose 回合 prompt 支持 prefetchBlock，空串时输出与改前一致
//  · 关闭（enabled=false / killSwitch）时模块零模型调用、空块
//  · 静态断言三个调用点存在（防止以后重构把接线拆掉）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { bridgeHarness } from './audit-bridge-harness.mjs';
import { buildPurposePrompt } from '../src/purpose-engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bridgeSrc = fs.readFileSync(path.join(ROOT, 'src/bridge.js'), 'utf8');
let failures = 0;
function pass(name) { console.log(` ✅ ${name}`); }
function fail(name, extra = '') { failures += 1; console.error(` ❌ ${name}${extra ? `：${extra}` : ''}`); }
function check(name, fn) {
  try { fn(); pass(name); } catch (error) { fail(name, String(error?.message || error)); }
}

// 1) 静态接线：bridge 只在三处（deliverPromptNow / runPurpose / sendMessagesV2）调用
check('bridge import 了语言核心模块', () => {
  assert.match(bridgeSrc, /from '\.\/language-prefetch\.js'/);
  assert.match(bridgeSrc, /createLanguagePrefetch/);
  assert.match(bridgeSrc, /renderHoldMessage/);
});
check('唤醒 prompt 前预取（deliverPromptNow）', () => {
  assert.match(bridgeSrc, /languagePrefetch\.prefetchForPrompt\(\{[\s\S]{0,400}?reason: opts\.wakeReason/);
  assert.match(bridgeSrc, /prefetchBlock,/);
});
check('目的回合 prompt 前预取（runPurpose）', () => {
  assert.match(bridgeSrc, /reason: 'purpose'[\s\S]{0,300}?purpose: selection\.purpose/);
  assert.match(bridgeSrc, /prefetchBlock: purposePrefetchBlock/);
});
check('发送前事实核对（sendMessagesV2，真发送前）', () => {
  const sendStart = bridgeSrc.indexOf('async function sendMessagesV2(');
  const fn = bridgeSrc.slice(sendStart, sendStart + 12000);
  assert.match(fn, /languagePrefetch\.presendFactCheck\(/);
  assert.match(fn, /holdError\.code = 'LANGUAGE_PREFETCH_HOLD'/);
  assert.ok(fn.indexOf('presendFactCheck') < fn.indexOf('captureSendGuard(key)'), '核对必须在真正入发送链之前');
});
check('发送前退回走 200（不抛 500）', () => {
  assert.match(bridgeSrc, /hold: true/);
  assert.match(bridgeSrc, /action: 'revise' \}, 200\)/);
});
check('预取块登记为 L3（动态区）', () => {
  assert.match(bridgeSrc, /prefetchHint: 'L3'/);
  assert.match(bridgeSrc, /id: 'prefetchHint'/);
});
check('默认开 + killswitch 配置在示例里可查', () => {
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  const pf = example?.language?.prefetch;
  assert.equal(pf?.enabled, true);
  assert.equal(pf?.presendCheck, true);
  assert.equal(pf?.onProactive, true);
  assert.equal(pf?.onReply, true);
  assert.equal(pf?.group, true);
  assert.ok(pf?.prefetchTokenCap <= 120000);
  assert.ok(pf?.presendTokenCap <= 60000);
  assert.equal(pf?.deterministicFallback, false);
  assert.equal(pf?.presendMode, 'auto');
});

// 2) 空块不改变 prompt 字节（用真实 bridge 夹具：captureBlocks + composeLegacy 证明）
const h = await bridgeHarness({ config: { language: { prefetch: { enabled: false } } } });
const KEY = 'private:123';
h.buildWakePromptV2(KEY, 'message', 0, [], { dry: true, captureBlocks: true });
const blocks = h.wakePromptCacheTest.takeBlocks();
const pfBlock = blocks.find((b) => b.id === 'prefetchHint');
check('空块进 prompt 的是空串（L3）', () => {
  assert.ok(pfBlock, 'wakePromptBlocks 里没有 prefetchHint');
  assert.equal(pfBlock.text, '');
  assert.equal(pfBlock.layer, 'L3');
});
check('空块时 prompt 与「没有这个块」逐字节一致', () => {
  const compose = h.wakePromptCacheTest.composeLegacy;
  const withEmpty = compose(blocks);
  const without = compose(blocks.filter((b) => b.id !== 'prefetchHint'));
  assert.equal(withEmpty, without);
});
check('非空块会真实插入 prompt', () => {
  const p = h.buildWakePromptV2(KEY, 'message', 0, [], { dry: true, prefetchBlock: '【开口前先看一眼】\n- 2026-11-16 测试事实' });
  assert.ok(p.includes('【开口前先看一眼】'));
  assert.ok(p.includes('2026-11-16 测试事实'));
});

// 3) purpose prompt：prefetchBlock 空串时与改前一致；非空时插入
check('purpose prompt：空块输出与不传参数完全一致', () => {
  const base = buildPurposePrompt({ now: Date.now(), contextBlocks: [], selected: { text: 'test' }, materials: [] });
  const empty = buildPurposePrompt({ now: Date.now(), contextBlocks: [], selected: { text: 'test' }, materials: [], prefetchBlock: '' });
  assert.equal(base, empty);
});
check('purpose prompt：非空块真的进 prompt', () => {
  const p = buildPurposePrompt({ now: Date.now(), contextBlocks: [], selected: { text: 'test' }, prefetchBlock: '【开口前先看一眼】\n- 2026-11-14 测试' });
  assert.ok(p.includes('【开口前先看一眼】'));
  assert.ok(p.includes('2026-11-14'));
});

// 4) 关闭时零模型调用（模块工厂级，假 fetch 一旦被调用就报错）
const { createLanguagePrefetch, DEFAULT_LANGUAGE_PREFETCH } = await import('../src/language-prefetch.js');
let modelCalls = 0;
const lp = createLanguagePrefetch({
  memoryDir: '/nonexistent', stateDir: fs.mkdtempSync('/tmp/lp-wire-'),
  config: { ...DEFAULT_LANGUAGE_PREFETCH, enabled: false },
  loadCard: () => ({ records: [] }),
  recallFullMemory: () => [],
  originKindOf: () => 'private', canEnterGroupView: () => false,
  getApiKey: () => 'k', fetchImpl: async () => { modelCalls += 1; throw new Error('should not call'); },
});
const pf = await lp.prefetchForPrompt({ key: 'private:123', reason: 'purpose', recentMessages: [{ who: 'a', text: 'b' }], force: true });
const pc = await lp.presendFactCheck({ key: 'private:123', messages: ['咖啡机到了没'] });
check('关闭时零模型调用、空块、pass', () => {
  assert.equal(modelCalls, 0);
  assert.equal(pf.block, '');
  assert.equal(pc.action, 'pass');
});

console.log(failures ? `\n${failures} 项失败` : '\n全部通过：语言核心接线 ✅');
if (failures) process.exitCode = 1;
