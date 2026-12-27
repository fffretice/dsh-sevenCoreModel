#!/usr/bin/env node
// task-60：通用 prompt 编排层（跨块近重复句合并 + 稳定层/重要度重排）的回归与真实数据回放。
//
// 运行：
//   node scripts/test-prompt-compose.mjs                       # 纯函数 + bridge 夹具（不读真实数据）
//   node scripts/test-prompt-compose.mjs --real /tmp/cap60/out # 额外跑 4 会话真实块快照对比
//
// 安全：纯函数测试不碰磁盘；夹具用 audit-bridge-harness（临时目录）；--real 只读用户给的 JSON，
//       不启动服务、不写生产 state、不发消息。

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  PROMPT_COMPOSE_VERSION,
  BLOCK_KINDS,
  KIND_DEFAULT_PRIORITY,
  ORDER_BANDS,
  DEFAULT_WAKE_BLOCK_PROFILES,
  normalizeBlocks,
  normalizePromptComposeConfig,
  normalizeForMatch,
  factTokens,
  dedupeBlocks,
  orderBlocks,
  legacyConcat,
  composePrompt,
  formatComposeReport,
} from '../src/prompt-compose.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const sha = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex').slice(0, 16);
let ok = 0;
const pass = (msg) => { ok += 1; console.log(`✅ ${msg}`); };
const section = (title) => console.log(`\n── ${title} ──`);

// ── 1) 纯函数：块模型 ────────────────────────────────────────────────────────
section('块模型（平台无关）');
{
  assert.equal(BLOCK_KINDS.identity, 'identity');
  assert.ok(KIND_DEFAULT_PRIORITY.safety > KIND_DEFAULT_PRIORITY.style);
  const blocks = normalizeBlocks([
    { id: 'a', kind: 'identity', text: '我是谁', layer: 'L0', priority: 99, stability: 'static' },
    '裸字符串块',
    { id: 'c', kind: 'made-up-kind', text: '未知类型', layer: 'L2' },
    { id: 'd', kind: 'memory', text: '记忆', dedupe: 'authority', orderBand: ORDER_BANDS.MEMORY },
  ]);
  assert.equal(blocks[0].kind, 'identity');
  assert.equal(blocks[0].priority, 99);
  assert.equal(blocks[0].stability, 'static');
  assert.equal(blocks[1].id, 'block-1');
  assert.equal(blocks[1].text, '裸字符串块');
  assert.equal(blocks[2].kind, 'other'); // 未登记 kind → other
  assert.equal(blocks[2].layer, 'L2');
  assert.equal(blocks[2].priority, KIND_DEFAULT_PRIORITY.other);
  assert.equal(blocks[3].dedupe, 'authority');
  assert.equal(blocks[3].orderBand, ORDER_BANDS.MEMORY);
  assert.equal(blocks[3].index, 3);

  // 自定义 profile 覆盖默认；调用方只给通用字段也能跑（不依赖任何块 id 表）
  const custom = normalizeBlocks(
    [{ id: 'x', text: 'x' }, { id: 'y', text: 'y' }],
    { profiles: { x: { kind: 'rule', priority: 77, layer: 'L0', orderBand: ORDER_BANDS.CORE, dedupe: 'authority' } } },
  );
  assert.equal(custom[0].kind, 'rule');
  assert.equal(custom[0].priority, 77);
  assert.equal(custom[0].layer, 'L0');
  assert.equal(custom[1].priority, KIND_DEFAULT_PRIORITY.other);
  pass('归一化：kind/priority/layer/stability/dedupe/orderBand 缺省与调用方覆盖');
}

// ── 2) 纯函数：去重（不删记忆/不丢事实/不改安全关键句）──────────────────────
section('跨块近重复句合并');
const PRIVACY = '不要在公开场合说出私密内容，需要时只做泛化表达。';
{
  const raw = [
    {
      id: 'safety-core', kind: 'safety', priority: 95, layer: 'L0', dedupe: 'authority',
      text: `安全边界：${PRIVACY}\n不确定的事先核实。`,
    },
    { id: 'ctx-1', kind: 'context', priority: 60, layer: 'L3', text: '【回忆一】我想起一件事；不要在公开场合说出私密内容，需要时只做泛化表达。\n我 2026-12-18 花了 42 元。' },
    { id: 'ctx-2', kind: 'context', priority: 55, layer: 'L3', text: '不要在公开场合说出私密内容，需要时只做泛化表达。' },
    { id: 'ctx-3', kind: 'memory', priority: 50, layer: 'L2', text: '每次分享前都提醒自己：不要在公开场合说出私密内容，需要时只做泛化表达。' },
  ];
  const r1 = dedupeBlocks(normalizeBlocks(raw), { dedupeNear: 0.80, dedupeContain: 0.94, minUnitChars: 14 });
  const out = new Map(r1.blocks.map((b) => [b.id, b.text]));
  assert.ok(r1.removed.length >= 2, `应合并重复安全句（实际 ${r1.removed.length}）`);
  assert.ok(out.get('safety-core').includes(PRIVACY), '权威安全句必须保留');
  assert.equal((out.get('ctx-2').match(/公开场合/g) || []).length, 0, '低优先级重复句应被合并');
  assert.ok(out.get('ctx-1').includes('我 2026-12-18 花了 42 元'), '独有事实不得丢');
  assert.ok(out.get('ctx-1').includes('我想起一件事'), '同句里的独有前缀不得丢');
  assert.equal(out.get('ctx-1').match(/公开场合/g), null, 'ctx-1 里的重复政策句应去掉');
  assert.equal(r1.removed.every((x) => x.score >= 0.8 && x.matchedBlock), true);
  pass('跨块政策句：高优先级留一份、低优先级重复合并、独有事实/前缀保留');
}

{
  // 2026-12-18 三审 P0/P1：语义反转/中文日期/未知安全块/单块重复/记忆保护
  const n = (blocks) => normalizeBlocks(blocks).map((b) => ({ id: b.id, dedupe: b.dedupe, kind: b.kind }));
  assert.equal(n([{ id: 'new', kind: 'safety', text: '安全句' }])[0].dedupe, 'authority', 'safety 默认权威');
  assert.equal(n([{ id: 'new2', kind: 'memory', text: '记忆句' }])[0].dedupe, 'authority', 'memory 默认权威');
  assert.equal(n([{ id: 'new3', text: '未知' }])[0].dedupe, 'authority', '未知块默认保守（不可删）');
  const deny = dedupeBlocks(normalizeBlocks([
    { id: 'r', kind: 'rule', priority: 95, layer: 'L0', dedupe: 'authority', text: '群里要主动问，别硬撑。' },
    { id: 'c', kind: 'context', priority: 50, layer: 'L3', text: '群里不要主动问，要硬撑。' },
  ]), { minUnitChars: 8 });
  assert.equal(deny.removed.length, 0, '否定/语义相反句不得合并');
  const date = dedupeBlocks(normalizeBlocks([
    { id: 'a', kind: 'context', priority: 60, layer: 'L3', text: '这件事十二月十八日做。' },
    { id: 'b', kind: 'context', priority: 50, layer: 'L3', text: '这件事十二月十九日做。' },
  ]), { minUnitChars: 8 });
  assert.equal(date.removed.length, 0, '中文日期不同不得合并');
  const single = dedupeBlocks(normalizeBlocks([
    { id: 's', kind: 'rule', layer: 'L0', dedupe: 'authority', text: '遇到不确定的事先核实。\n遇到不确定的事先核实。' },
  ]), { minUnitChars: 8 });
  assert.equal(single.removed.length, 1, '单块内的完全重复应去重');
  pass('语义守护：否定翻转/中文日期/未知安全/记忆保护/单块重复');
}

{
  const raw = [
    { id: 'a', kind: 'memory', priority: 90, layer: 'L2', dedupe: 'authority', text: '会议改到 2026-12-18 14:30，地点 A 室。\n他说「明天会下雨」。\n#13 发过 1 次、20 次有人接；' },
    { id: 'b', kind: 'context', priority: 50, layer: 'L3', text: '会议改到 2026-12-19 09:00，地点 A 室。\n他说「明天会放晴」。\n#18 发过 1 次、20 次有人接；' },
    { id: 'c', kind: 'context', priority: 40, layer: 'L3', text: '对方最后一句：有实际内容；\n我最后一句：有实际内容。' },
  ];
  const r = dedupeBlocks(normalizeBlocks(raw), { dedupeNear: 0.80, dedupeContain: 0.94, minUnitChars: 14 });
  const out = new Map(r.blocks.map((b) => [b.id, b.text]));
  assert.ok(out.get('b').includes('2026-12-19 09:00'), '不同时间不得被当成重复');
  assert.ok(out.get('b').includes('明天会放晴'), '不同引号原话不得被当成重复');
  assert.ok(out.get('b').includes('#18'), '不同编号不得被当成重复');
  assert.ok(out.get('c').includes('对方最后一句') && out.get('c').includes('我最后一句'), '主语不同的短句不得误删');
  pass('事实签名：数字/日期/英文标识/引号原话/不同主语 不被误合并');
}

{
  // 权威块不被跨块删；同块重复可合并；never 事件流不动；括号碎片不删。
  const raw = [
    { id: 'auth', kind: 'rule', priority: 96, layer: 'L0', dedupe: 'authority', text: '第一条规则：遇到不确定的事先核实。\n第一条规则：遇到不确定的事先核实。\n另一条规则 2026-01-01。' },
    { id: 'low', kind: 'context', priority: 40, layer: 'L3', text: '第一条规则：遇到不确定的事先核实。' },
    { id: 'events', kind: 'context', priority: 90, layer: 'L3', dedupe: 'never', text: '- 10:00 你 好\n- 10:00 你 好\n- 10:00 你 好' },
    { id: 'quote', kind: 'context', priority: 30, layer: 'L3', text: '先看「这句话」\n」——情境：含义明确，只在对应场合用（用过1次）\n」——情境：含义明确，只在对应场合用（用过1次）' },
  ];
  const r = dedupeBlocks(normalizeBlocks(raw), { dedupeNear: 0.80, dedupeContain: 0.94, minUnitChars: 14 });
  const out = new Map(r.blocks.map((b) => [b.id, b.text]));
  assert.equal((out.get('auth').match(/第一条规则/g) || []).length, 1, '权威块同块重复只留一份');
  assert.ok(out.get('auth').includes('另一条规则 2026-01-01'), '权威块独有内容保留');
  assert.ok(out.get('low').length === 0 || r.removed.some((x) => x.block === 'low'), '低优先级副本被合并');
  assert.equal((out.get('events').match(/你 好/g) || []).length, 3, '普通事件流 never 不动');
  assert.equal((out.get('quote').match(/情境：含义明确/g) || []).length, 2, '引号碎片不得当重复删掉');
  pass('权威保护 / 同块去重 / never 事件流 / 引号碎片保护');
}

{
  // 幂等 + 确定性
  const raw = [
    { id: 's', kind: 'safety', priority: 95, layer: 'L0', dedupe: 'authority', text: '安全提醒：不要在公开场合说出私密内容。' },
    { id: 'm', kind: 'memory', priority: 60, layer: 'L2', text: '不要在公开场合说出私密内容。\n2026-12-18 发生的事。' },
  ];
  const blocks = normalizeBlocks(raw);
  const r1 = dedupeBlocks(blocks, {});
  const r2 = dedupeBlocks(r1.blocks, {});
  assert.equal(r2.removed.length, 0, '第二次运行不应再删');
  assert.equal(r2.blocks.map((b) => b.text).join(''), r1.blocks.map((b) => b.text).join(''));
  const c1 = composePrompt(raw, { enabled: true });
  const c2 = composePrompt(raw, { enabled: true });
  assert.equal(sha(c1.text), sha(c2.text), '同输入同输出（确定性）');
  assert.equal(JSON.stringify(c1.report), JSON.stringify(c2.report));
  pass('幂等 + 确定性');
}

// ── 3) 纯函数：重排（attention / layer）与 killswitch ────────────────────────
section('重排、缓存前缀与 killswitch');
const ORDER_RAW = [
  { id: 'sticker', kind: 'habit', priority: 32, layer: 'L2', text: 'STICKER' },
  { id: 'memoryCard', kind: 'memory', priority: 94, layer: 'L2', text: 'MEMORY' },
  { id: 'rules', kind: 'rule', priority: 98, layer: 'L0', text: 'RULES' },
  { id: 'persona', kind: 'identity', priority: 99, layer: 'L0', text: 'PERSONA' },
  { id: 'sessionGuard', kind: 'context', priority: 101, layer: 'L1', text: 'SESSION' },
  { id: 'env', kind: 'context', priority: 98, layer: 'L3', text: 'ENV' },
  { id: 'toolGuide', kind: 'tool', priority: 96, layer: 'L1', text: 'TOOLS' },
  { id: 'task', kind: 'context', priority: 82, layer: 'L2', text: 'TASK' },
];
{
  const att = composePrompt(ORDER_RAW, { enabled: true, cacheOrder: false });
  const ids = att.blocks.map((b) => b.id);
  assert.equal(ids[0], 'sessionGuard', 'sessionGuard 必须在最前');
  assert.ok(ids.indexOf('env') < ids.indexOf('rules'), '当下情境先于长规矩');
  assert.ok(ids.indexOf('rules') < ids.indexOf('persona'), 'L0 相对顺序保持（rules 在 persona 前）');
  assert.ok(ids.indexOf('persona') < ids.indexOf('memoryCard'), '身份/规矩先于记忆');
  assert.ok(ids.indexOf('memoryCard') < ids.indexOf('sticker'), '记忆先于表情/习惯背景');
  assert.ok(ids.indexOf('task') < ids.indexOf('memoryCard'), '待办属于当下情境，靠前');
  assert.equal(att.report.mode, 'attention');
  pass('attention 顺序：当下情境 → 身份/规矩(L0 原序) → 工具/记忆 → 背景；关键块靠前');
}
{
  const layer = composePrompt(ORDER_RAW, { enabled: true, cacheOrder: true });
  const ids = layer.blocks.map((b) => b.id);
  assert.deepEqual(ids, ['rules', 'persona', 'sessionGuard', 'toolGuide', 'sticker', 'memoryCard', 'task', 'env'], 'cacheOrder=true 必须严格 L0→L1→L2→L3 且层内原序');
  const manual = ['rules', 'persona', 'sessionGuard', 'toolGuide', 'sticker', 'memoryCard', 'task', 'env'].map((id) => ORDER_RAW.find((b) => b.id === id).text).join('');
  assert.equal(layer.text, manual, 'layer 模式逐字节 = 按层重排');
  assert.equal(layer.report.mode, 'layer');
  // 只改 L3 动态块：L0+L1 前缀字节相同
  const a = composePrompt([...ORDER_RAW], { enabled: true, cacheOrder: true });
  const raw2 = ORDER_RAW.map((b) => (b.id === 'env' ? { ...b, text: 'ENV-CHANGED' } : b));
  const b = composePrompt(raw2, { enabled: true, cacheOrder: true });
  const prefix = (c) => c.blocks.filter((x) => x.layer === 'L0' || x.layer === 'L1').map((x) => x.text).join('');
  assert.equal(prefix(a), prefix(b), 'L0+L1 前缀不受 L3 变化影响');
  assert.equal(sha(prefix(a)), sha(prefix(b)));
  pass('cacheOrder/layer 兼容：L0→L1→L2→L3、层内原序、L0/L1 前缀稳定');
}
{
  const raw = [{ id: 'a', text: 'AAA' }, { id: 'b', text: 'BBB' }, { id: 'c', text: '' }];
  const legacy = composePrompt(raw, { enabled: false });
  assert.equal(legacy.text, 'AAABBB', 'killswitch：enabled=false 逐字节回旧顺序拼接');
  assert.equal(legacy.text, legacyConcat(raw));
  assert.equal(legacy.report.enabled, false);
  const cfg0 = normalizePromptComposeConfig({});
  const cfg1 = normalizePromptComposeConfig({ enabled: true });
  const cfg2 = normalizePromptComposeConfig(undefined);
  assert.equal(cfg0.enabled, false);
  assert.equal(cfg2.enabled, false, '缺省配置 = 关闭');
  assert.equal(cfg1.enabled, true);
  assert.equal(cfg1.order, 'attention');
  assert.equal(normalizePromptComposeConfig({ enabled: true, order: 'layer', dedupeNear: 5, minUnitChars: 1 }).dedupeNear, 1);
  assert.equal(normalizePromptComposeConfig({ enabled: true, minUnitChars: 1 }).minUnitChars, 8);
  pass('killswitch：缺省关闭、enabled=false 逐字节回旧输出；配置归一化夹取');
}
{
  const raw = [{ id: 'a', kind: 'context', priority: 50, layer: 'L3', text: 'x'.repeat(100) }];
  const r = composePrompt(raw, { enabled: true, budget: { targetChars: 10, warnChars: 20 } });
  assert.equal(r.text.length, 100, '预算只报告，不截断');
  assert.ok(r.report.warnings.includes('over-target-chars'));
  assert.ok(r.report.warnings.includes('over-warn-chars'));
  assert.equal(r.report.budget.overTarget, 90);
  assert.ok(formatComposeReport(r.report, { key: 'x' }).includes('[promptcompose]'));
  pass('预算只告警/报告、不截断（不删记忆的底线）');
}

// ── 4) 模块纯度：不依赖平台/QQ/群号/关键词 ─────────────────────────────────
section('模块纯度');
{
  const src = fs.readFileSync(path.join(root, 'src/prompt-compose.js'), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/^\s*import\s/m.test(code), false, '不得 import 任何模块');
  assert.equal(/\brequire\s*\(/.test(code), false, '不得 require');
  assert.equal(/\b(?:QQ|qq_|qq[A-Z])\b/.test(code), false, '代码里不得出现 QQ/qq_ 平台耦合');
  assert.equal(/\b(?:1000000002|1000000005|1000000003|1000000004)\b/.test(code), false, '不得写死群号/QQ号');
  assert.equal(/私聊|群号|群规|泛化|旁敲侧击|不接不点评/.test(code), false, '不得写死中文关键词/句子');
  pass('prompt-compose.js：无 import/require、无 QQ/群号/中文关键词/句子');
}

// ── 5) bridge 夹具集成（真实 buildWakePromptV2 分块 → 编排）─────────────────
section('bridge 夹具集成（不读真实数据）');
{
  const harnessUrl = pathToFileURL(path.join(root, 'scripts/audit-bridge-harness.mjs')).href;
  const { bridgeHarness } = await import(harnessUrl);
  const config = {
    ownerQQ: 123,
    allow: { private: ['123'], groups: ['456'] },
    socialV2: { tokenGuard: { enabled: false }, quietHours: { enabled: false } },
    experience: { enabled: false, mode: 'shadow' },
    perception: { environmentTimeline: { enabled: false }, timeGap: { enabled: false }, ailments: { enabled: false } },
    slang: { enabled: false },
  };
  const h = await bridgeHarness({ config });
  try {
    const key = 'private:123';
    const rawPrompt = h.buildWakePromptV2(key, 'probability', 0, [], { dry: true, captureBlocks: true });
    const blocks = h.wakePromptCacheTest.takeBlocks();
    assert.ok(Array.isArray(blocks) && blocks.length > 20, `夹具应产出多块（实际 ${blocks?.length}）`);
    const r = composePrompt(blocks, { enabled: true, cacheOrder: false });
    assert.ok(r.text.length <= rawPrompt.length, '编排后不应变长');
    assert.equal(r.report.beforeChars, blocks.reduce((a, b) => a + (b.text || '').length, 0));
    assert.equal(r.text.length, r.report.afterChars);
    assert.equal(r.blocks[0].id, 'sessionGuard', '夹具：sessionGuard 应在最前');
    assert.ok(r.blocks.find((b) => b.id === 'rules') || !blocks.some((b) => b.id === 'rules' && b.text), 'rules 块在');
    // 所有非空块都在编排结果里（去重只删句，不整块丢；空块可无）
    const beforeNonEmpty = blocks.filter((b) => b.text).length;
    assert.ok(r.blocks.filter((b) => b.text).length <= beforeNonEmpty);
    // 层模式与 attention 模式都可用；关键块不丢
    const layer = composePrompt(blocks, { enabled: true, cacheOrder: true });
    assert.equal(layer.report.mode, 'layer');
    const ids = new Set(layer.blocks.filter((b) => b.text).map((b) => b.id));
    assert.ok(ids.has('sessionGuard') || !blocks.some((b) => b.id === 'sessionGuard' && b.text));
    pass(`夹具集成：${blocks.filter((b) => b.text).length} 个非空块 → 去重 ${r.report.dedupe.removedCount} 句 / 省 ${r.report.savedChars} 字`);
  } finally {
    await h.close();
  }
}

// ── 6) 真实 4 会话块快照对比（--real；只读用户目录）──────────────────────────
const realIdx = process.argv.indexOf('--real');
const realDir = realIdx >= 0 ? process.argv[realIdx + 1] : '/tmp/cap60/out';
if (fs.existsSync(realDir)) {
  section(`真实 4 会话对比（${realDir}）`);
  const files = fs.readdirSync(realDir).filter((f) => f.endsWith('.json') && !f.endsWith('.composed.json')).sort();
  assert.ok(files.length >= 4, `真实快照应至少 4 个会话（实际 ${files.length}）`);
  const IDENTITY_PROBES = ['1000000006', '1000000005', '1000000007', 'User', '角色'];
  const SAFETY_PROBES = ['群里不能说私聊里的具体事情', '群里说话别把私聊具体事情', '不接不点评', '不是管理员的群', 'Token 防爆破', '沉睡前强制等待', '管理员'];
  const rows = [];
  for (const file of files) {
    const j = JSON.parse(fs.readFileSync(path.join(realDir, file), 'utf8'));
    assert.ok(Array.isArray(j.blocks) && j.blocks.length, `${file} 缺 blocks`);
    const concat = j.blocks.map((b) => b.text || '').join('');
    assert.ok(j.prompt.startsWith(concat), `${file}: 块拼接应等于 prompt 前缀（真实快照自检）`);
    const suffix = j.prompt.slice(concat.length);
    const r = composePrompt(j.blocks, {
      ...normalizePromptComposeConfig({ enabled: true }),
      cacheOrder: false,
      budget: { targetChars: 28000, warnChars: 26000 },
    });
    const after = r.text + suffix;
    const before = j.prompt;

    // 1) 长度：只减不增
    assert.ok(after.length <= before.length, `${file}: 编排后不应变长（${before.length}→${after.length}）`);
    assert.ok(r.report.savedChars > 0, `${file}: 应至少合并一处重复`);

    // 2) 身份/安全关键事实仍在
    for (const probe of IDENTITY_PROBES) {
      if (before.includes(probe)) assert.ok(after.includes(probe), `${file}: 身份事实丢失「${probe}」`);
    }
    for (const probe of SAFETY_PROBES) {
      if (before.includes(probe)) assert.ok(after.includes(probe), `${file}: 安全/规矩关键句丢失「${probe}」`);
    }

    // 3) 隐私红线：规则正文 + 记忆卡正文仍在；重复次数下降但不少于 2 个独立来源
    const beforePriv = before.split('私聊具体').length - 1;
    const afterPriv = after.split('私聊具体').length - 1;
    assert.ok(afterPriv <= beforePriv, `${file}: 隐私句不应变多`);
    assert.ok(afterPriv >= 2, `${file}: 隐私红线至少应保留 memoryCard + 上下文两份（实际 ${afterPriv}）`);
    // 2026-12-18 三审收紧后：安全/规矩/记忆块只做完全重复去重，语义相同的改写不再自动删；
    // 因此不再强求「只留一份」，只要求不增、且关键原句仍在（宁可多留，不误删）。
    const beforeGroupPriv = before.split('群里说时别把私聊').length - 1;
    const afterGroupPriv = after.split('群里说时别把私聊').length - 1;
    assert.ok(afterGroupPriv <= beforeGroupPriv && afterGroupPriv >= 1, `${file}: 群边界隐私句不能丢也不能变多（${beforeGroupPriv}→${afterGroupPriv}）`);
    const beforeBoundary = before.split('不接不点评').length - 1;
    const afterBoundary = after.split('不接不点评').length - 1;
    assert.ok(afterBoundary <= beforeBoundary && afterBoundary >= 1, `${file}: 群边界句不能丢也不能变多（${beforeBoundary}→${afterBoundary}）`);
    assert.ok(after.includes('群里不能说私聊里的具体事情'), `${file}: 规则正文里的隐私红线必须保留`);

    // 4) 记忆卡本体只做了同块去重，不整块删；规则/人格/教学/工具块都在
    const beforeIds = new Set(j.blocks.filter((b) => b.text).map((b) => b.id));
    const afterIds = new Set(r.blocks.filter((b) => b.text).map((b) => b.id));
    for (const must of ['rules', 'persona', 'memoryCard', 'toolGuide', 'importantRecall']) {
      if (beforeIds.has(must)) assert.ok(afterIds.has(must), `${file}: 关键块被整块删掉 ${must}`);
    }
    const cardBefore = j.blocks.find((b) => b.id === 'memoryCard')?.text || '';
    const cardAfter = r.blocks.find((b) => b.id === 'memoryCard')?.text || '';
    assert.ok(cardAfter.length >= Math.floor(cardBefore.length * 0.9), `${file}: 记忆卡不应被大幅删减（${cardBefore.length}→${cardAfter.length}）`);

    // 5) 去重项都有保留代表，且保留代表更高优先级/同块更靠前
    for (const rm of r.report.dedupe.removed) {
      assert.ok(rm.matchedBlock && rm.score >= 0.8, `${file}: 去重项缺代表 ${JSON.stringify(rm)}`);
      const rb = j.blocks.find((b) => b.id === rm.matchedBlock);
      const cb = j.blocks.find((b) => b.id === rm.block);
      assert.ok(rb && cb);
      if (rm.block === rm.matchedBlock) assert.ok(rb.text.includes(rm.matchedText) || rm.matchedText.length >= 8);
      else {
        const rp = DEFAULT_WAKE_BLOCK_PROFILES[rm.matchedBlock]?.priority ?? 0;
        const cp = DEFAULT_WAKE_BLOCK_PROFILES[rm.block]?.priority ?? 0;
        assert.ok(rp >= cp, `${file}: 去重代表优先级低于被删块（${rm.block}->${rm.matchedBlock}）`);
      }
    }

    // 6) 重排：当下/规矩/身份靠前；记忆早于背景；表情/习惯在尾部
    const pos = {};
    let cursor = 0;
    for (const b of r.blocks) { if (b.text) pos[b.id] = cursor; cursor += b.text.length; }
    const order = r.blocks.filter((b) => b.text).map((b) => b.id);
    assert.equal(order[0], 'sessionGuard', `${file}: sessionGuard 应在最前`);
    for (const early of ['rules', 'persona', 'memoryCard', 'toolGuide']) {
      if (!(early in pos)) continue;
      assert.ok(pos[early] < after.length * 0.72, `${file}: ${early} 应在 72% 之前（实际 ${(pos[early] / after.length * 100).toFixed(0)}%）`);
    }
    if ('memoryCard' in pos && 'sticker' in pos) {
      assert.ok(pos.memoryCard < pos.sticker, `${file}: 记忆卡应早于表情策略`);
    }
    if ('rules' in pos) assert.ok(pos.rules < after.length * 0.2, `${file}: 规矩应在前 20%（实际 ${(pos.rules / after.length * 100).toFixed(0)}%）`);
    if ('memoryCard' in pos) assert.ok(pos.memoryCard < after.length * 0.6, `${file}: 记忆卡应在前 60%（实际 ${(pos.memoryCard / after.length * 100).toFixed(0)}%）`);

    // 7) 回放可复现
    const r2 = composePrompt(j.blocks, { ...normalizePromptComposeConfig({ enabled: true }), cacheOrder: false, budget: { targetChars: 28000, warnChars: 26000 } });
    assert.equal(sha(r.text), sha(r2.text), `${file}: 回放不可复现`);

    rows.push({
      key: j.key || file,
      before: before.length,
      after: after.length,
      saved: before.length - after.length,
      removed: r.report.dedupe.removedCount,
      rulesPct: pos.rules != null ? Math.round((pos.rules / after.length) * 100) : null,
      memoryPct: pos.memoryCard != null ? Math.round((pos.memoryCard / after.length) * 100) : null,
      stickerPct: pos.sticker != null ? Math.round((pos.sticker / after.length) * 100) : null,
      savedChars: r.report.dedupe.savedChars,
    });
  }
  const avg = Math.round(rows.reduce((a, r) => a + r.after, 0) / rows.length);
  console.log('会话\t改前\t改后\t省\t合并句\t规矩位置\t记忆卡位置\t表情位置');
  for (const r of rows) console.log(`${r.key}\t${r.before}\t${r.after}\t${r.saved}\t${r.removed}\t${r.rulesPct ?? '-'}%\t${r.memoryPct ?? '-'}%\t${r.stickerPct ?? '-'}%`);
  console.log(`4 会话均值：${avg} 字（目标带 27000–28000）`);
  pass(`真实 4 会话：${rows.length} 会话只减不增、关键事实/隐私红线保留、关键块前移、回放可复现`);
} else {
  console.log(`\n（未找到真实快照目录 ${realDir}，跳过 --real 对比；可用 --real <dir> 指定）`);
}

console.log(`\n全部通过：${ok} 组断言 ✅（prompt-compose v${PROMPT_COMPOSE_VERSION}）`);
