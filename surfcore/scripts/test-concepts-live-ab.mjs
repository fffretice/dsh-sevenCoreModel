#!/usr/bin/env node
// 2026-11-30（P1-concepts-live）bridge 级验收：
//   A. 真实生产 state 副本（只读复制到 mkdtemp）带图唤醒 → prompt 含 1 行「你以前见过…」；
//   B. 无关图 / disputed / 私聊概念进群 / A 群概念进 B 群 → prompt 与「关闭 live」逐字节一致；
//   C. 注入行增量 ≤120 字（去掉这一行后与无命中版逐字节一致）；
//   D. dry 预览不写 recall.jsonl、不新增 preview.jsonl；真实投递（非 dry）命中写 1 行 recall。
// 做法：真实 src/bridge.js + scripts/audit-bridge-harness.mjs（VM 夹具，临时目录，不碰生产 state/QQ/DSH），
//      生产数据（concepts/observations/.mask-key）只做**只读复制**。
// 运行：node scripts/test-concepts-live-ab.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXED_NOW = 1796020800000; // 2026-11-30 12:00:00 +08（避开跨天/跨小时边界）
const LIVE = path.join(root, 'state', 'experience');

// ── 确定性环境（同 test-experience-ab：固定时间/随机/token）──────────────────
let seedState = 42;
const seededRandom = () => { seedState = (seedState * 1664525 + 1013904223) >>> 0; return seedState / 4294967296; };
const resetSeed = () => { seedState = 42; };
Math.random = seededRandom;
function deterministicGlobals() {
  class FixedDate extends Date {
    constructor(...args) { if (args.length === 0) super(FIXED_NOW); else super(...args); }
    static now() { return FIXED_NOW; }
  }
  const vmMath = Object.create(Math);
  vmMath.random = seededRandom;
  const detCrypto = new Proxy({}, {
    get(_t, p) {
      if (p === 'randomBytes') return (n) => Buffer.alloc(Number(n) || 0, 0x42);
      if (p === 'randomUUID') return () => '00000000-0000-4000-8000-000000000000';
      return crypto[p];
    },
  });
  return { Date: FixedDate, Math: vmMath, crypto: detCrypto };
}

const OWNER = String(process.env.TEST_OWNER_QQ || '1000000001');
const KEY_PRIV = `private:${OWNER}`;
const KEY_GROUP_18E6 = 'group:1000000002';   // env:18e635f9e706eb58
const KEY_GROUP_EB8D = 'group:1000000003';  // env:eb8d9aa513fb965e
const KEY_GROUP_3FC4 = 'group:1000000004';   // env:3fc46a694fb7362c

const BASE_CONFIG = {
  ownerQQ: OWNER,
  allow: { private: [OWNER], groups: ['1000000002', '1000000003', '1000000004'] },
  socialV2: { tokenGuard: { enabled: false } },
  // 环境时间线常驻注入与本次无关，关掉减少噪音（和 test-experience-ab 同一口径）
  perception: { environmentTimeline: { enabled: false } },
  webSearch: {},
};
const EXP_ON = { enabled: true, mode: 'live', perception: { enabled: true, concepts: { enabled: true, recall: { live: true }, auto: { enabled: false } } } };
const EXP_OFF = { enabled: true, mode: 'live', perception: { enabled: true, concepts: { enabled: true, recall: { live: false }, auto: { enabled: false } } } };

// 生产 state 只读复制（没有 live 数据时跳过真实回放段）
const liveFiles = (() => {
  const out = {};
  if (!fs.existsSync(LIVE)) return null;
  for (const f of ['concepts.jsonl', 'observations.jsonl', 'concept-processed.json', 'concept-ledger.json', 'media-links.jsonl', '.mask-key', 'preview.jsonl']) {
    const p = path.join(LIVE, f);
    if (fs.existsSync(p)) out[`state/experience/${f}`] = fs.readFileSync(p, 'utf8');
  }
  if (!out['state/experience/concepts.jsonl']) return null;
  return out;
})();

const mediaOf = (md5, summary = '动画表情') => ({ kind: 'image', file: `${md5}.jpg`, summary });
const sourcesOf = (mid = '1000000008') => [{ sender: '主人 F', messageId: mid, mediaIndex: 0, time: FIXED_NOW - 60e3 }];

async function render({ live, files, config = BASE_CONFIG, delivery = false } = {}) {
  resetSeed();
  const { bridgeHarness } = await import(pathToFileURL(path.join(root, 'scripts/audit-bridge-harness.mjs')).href);
  const h = await bridgeHarness({ config: { ...config, experience: live ? EXP_ON : EXP_OFF }, files: files || {}, globals: deterministicGlobals() });
  const out = { temp: h.temp };
  const build = (key, media, sources, dry = true) => h.buildWakePromptV2(key, 'image', Array.isArray(media) ? media.length : 0, media || [], { dry, mediaSources: sources || [], delivery: dry !== true });
  out.groupmatePrivate = build(KEY_PRIV, [mediaOf('deadbeefdeadbeefdeadbeefdeadbeef')], sourcesOf());
  out.unrelatedPrivate = build(KEY_PRIV, [mediaOf('0123456789abcdef0123456789abcdef')], sourcesOf('1000000031'));
  out.groupmateGroup = build(KEY_GROUP_18E6, [mediaOf('deadbeefdeadbeefdeadbeefdeadbeef')], sourcesOf());
  out.variantBGroup18E6 = build(KEY_GROUP_18E6, [mediaOf('ec7fa5b8965d27db8873ab1e1d89abde')], sourcesOf('1000000028'));
  out.variantBGroupEb8D = build(KEY_GROUP_EB8D, [mediaOf('ec7fa5b8965d27db8873ab1e1d89abde')], sourcesOf('1000000028'));
  out.candidateGroupEb8D = build(KEY_GROUP_EB8D, [mediaOf('2cefd03e2d2544a8b80049bc0a0d3b3a')], sourcesOf('1'));
  out.disputedGroup18E6 = build(KEY_GROUP_18E6, [mediaOf('e95ed5e27205a15f08f13fe745315906')], sourcesOf('2'));
  out.privateMediaInGroup = build(KEY_GROUP_18E6, [mediaOf('796104b16c579879da86c00eb17e06d2')], sourcesOf('3')); // 男娘餐厅概念属 group:1000000004
  // 真实投递路径（非 dry）：命中应写 recall.jsonl（只在 delivery 模式跑，避免影响 dry 断言）
  if (delivery) out.deliveryPrompt = build(KEY_PRIV, [mediaOf('deadbeefdeadbeefdeadbeefdeadbeef')], sourcesOf(), false);
  // close 会删 temp，先把要断言的文件读出来（经验核心的 append 走异步写队列，等一拍落盘）
  await new Promise((res) => setTimeout(res, 150));
  for (const rel of ['state/experience/recall.jsonl', 'state/experience/preview.jsonl', 'state/experience/concepts.jsonl']) {
    const f = path.join(out.temp, rel);
    try { out[`__file:${rel}`] = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null; } catch { out[`__file:${rel}`] = null; }
  }
  try { await h.close(); } catch {}
  return out;
}

let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
const countLine = (p) => (String(p || '').split('【你以前见过】').length - 1);
function conceptLineOf(prompt) {
  const m = /^【你以前见过】[^\n]*$/m.exec(String(prompt || ''));
  return m ? m[0] : '';
}

if (!liveFiles) {
  console.error(`找不到真实 state 副本（${LIVE}）；这个验收脚本需要生产 state 的只读副本`);
  process.exit(2);
}

// ── A. live 打开：私聊带群友A图 → 注入 1 行；无关图/群/其他环境零增量 ────────
const ON = await render({ live: true, files: liveFiles });
const OFF = await render({ live: false, files: liveFiles });
const DELI = await render({ live: true, files: liveFiles, delivery: true });

const groupmateLine = conceptLineOf(ON.groupmatePrivate);
assert.ok(groupmateLine, `私聊带群友A图应注入 1 行，实际 prompt 无「你以前见过」`);
assert.ok(groupmateLine.includes('群友A'), `注入行应带「群友A」：${groupmateLine}`);
assert.ok(groupmateLine.length + 2 <= 120, `prompt 增量（行+2换行）≤120：${groupmateLine.length}`);
assert.equal(countLine(ON.groupmatePrivate), 1, '每轮最多 1 行');
assert.equal(ON.groupmatePrivate.replace(`\n${groupmateLine}\n`, ''), OFF.groupmatePrivate, '去掉这一行后与关闭 live 版逐字节一致');
ok(`真实回放：私聊带群友A图 md5 deadbeef… → 1 行「${groupmateLine}」（${groupmateLine.length} 字，prompt 增量 ${groupmateLine.length + 2}）`);

// ── B. 无命中/被过滤时 prompt 逐字节不变 ────────────────────────────────────
for (const [label, prompt] of [
  ['无关图', ON.unrelatedPrivate],
  ['私聊概念进群（群友A图发到群）', ON.groupmateGroup],
  ['disputed 概念（蓝发白围裙，md5 精确命中）', ON.disputedGroup18E6],
  ['A 群概念进 B 群（18e6 的变体 B 图发到 eb8d 群）', ON.variantBGroupEb8D],
  ['他群概念（男娘餐厅图发到 18e6 群）', ON.privateMediaInGroup],
]) {
  assert.equal(countLine(prompt), 0, `${label}：不应注入`);
}
// 与「关闭 live」逐字节对齐：同一 key/media 的无命中版本
{
  assert.equal(ON.unrelatedPrivate, OFF.unrelatedPrivate, '无关图：prompt 逐字节不变');
  assert.equal(ON.groupmateGroup, OFF.groupmateGroup, '私聊概念进群：prompt 逐字节不变');
  assert.equal(ON.disputedGroup18E6, OFF.disputedGroup18E6, 'disputed 不注入：prompt 逐字节不变');
  assert.equal(ON.variantBGroupEb8D, OFF.variantBGroupEb8D, 'A 群概念不进 B 群：prompt 逐字节不变');
  assert.equal(ON.privateMediaInGroup, OFF.privateMediaInGroup, '他群概念不进本群：prompt 逐字节不变');
  ok('无命中/被过滤时 prompt 与关闭 live 逐字节一致（无关图 / 私聊概念进群 / disputed / A群进B群 / 他群概念）');
}

// ── C. 正对照：公开 candidate 在同环境群命中；variant B 在所属群命中 ──────
{
  const g = conceptLineOf(ON.candidateGroupEb8D);
  assert.ok(g && g.includes('紫色'), `公开 candidate（紫发手办）应在 eb8d 群命中：${g}`);
  const vb = conceptLineOf(ON.variantBGroup18E6);
  assert.ok(vb, '变体 B（public，env:18e6）应在 18e6 群命中');
  assert.ok(vb.length + 2 <= 120);
  ok(`正对照：candidate 在同环境群命中「${g}」；变体 B 在所属群命中「${vb}」`);
}

// ── D. dry 无写；真实投递命中写 1 行 recall；preview 不新增 ────────────────
{
  assert.equal(ON['__file:state/experience/recall.jsonl'], null, 'dry 预览不写 recall.jsonl');
  const livePreview = liveFiles['state/experience/preview.jsonl'] ?? null;
  assert.equal(ON['__file:state/experience/preview.jsonl'], livePreview, 'preview.jsonl 不新增（原样）');
  assert.ok(DELI.deliveryPrompt.includes('【你以前见过】'), '真实投递（非 dry）prompt 含注入行');
  const recallRows = String(DELI['__file:state/experience/recall.jsonl'] || '').split('\n').filter(Boolean);
  assert.equal(recallRows.length, 1, `真实投递命中写 1 行 recall（实际 ${recallRows.length}）`);
  const row = JSON.parse(recallRows[0]);
  assert.equal(row.kind, 'concept-recall-live');
  assert.equal(row.env.key, KEY_PRIV);
  assert.equal(row.matchReason, 'media');
  assert.ok(row.injectedHash && row.injectedChars > 0);
  assert.equal(JSON.stringify(row).includes(groupmateLine), false, 'recall.jsonl 只记 hash，不记注入正文');
  ok(`dry 零写；真实投递写 1 行 recall（conceptId=${row.conceptId}，${row.injectedChars} 字，只记 hash）`);
}

console.log(`\n全部通过：${n} 项`);
