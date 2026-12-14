#!/usr/bin/env node
// P1-promptcache：唤醒 prompt 四层排序（L0 全局 → L1 场景 → L2 日/时 → L3 每轮）
// 的 A/B 证明 + 静态检查。
//
// 做法（不是「同一份代码开关两次」那种自证）：
//   A = 改动前的 bridge.js 快照（src/bridge.js.bak-pre-promptcache-*）在临时仓库里跑；
//   B = 改动后 + config.socialV2.promptCacheOrder.enabled=false（killswitch）；
//   C = 改动后 + enabled=true（新顺序）；
//   B0 = 改动后 + config 里根本没有 promptCacheOrder（默认值）。
//   · A/B/B0 必须**逐字节相等**（含换行、顺序）——killswitch 能完全回滚；
//     基线快照是 2026-12-08（promptCacheOrder 实现前）。之后**与排序无关**的已批准文案变更
//     登记在 POST_BASELINE_PROMPT_DELTAS（目前只有 12-14「最近做过的事」去处提示）：
//     先把当前输出里的已知增量精确剥掉、并要求它恰好出现 1 次，再与基线逐字节比对。
//     若以后改文案/回退改动，请同步更新这个清单（缺了或重复都会直接红）。
//   · B/C 的块快照（id + text）必须完全一致：只换顺序，块内容一个都不丢；
//   · C 的输出必须等于「按 L0→L1→L2→L3 重排块文本」——证明排序真的生效；
//   · 同会话两次唤醒：C 的 L0+L1 段（稳定前缀）字节相同、hash 相同；A 的公共前缀极短；
//   · 跨会话：C 的 L0 段完全相同（跨群共享前缀），A 的公共前缀 ≈ 0；
//   · L0/L1 段做动态值静态断言（令牌/时间/数字/费用等一个都不许出现）；
//   · 全部块都在 WAKE_PROMPT_BLOCK_LAYERS 里显式登记（默认落 L3，漏登记会被这条抓住）。
//
// 运行：node scripts/test-prompt-cache-order.mjs
// 依赖：src/bridge.js.bak-pre-promptcache-*（实现这个功能时留的基线快照）。
// 安全：所有 harness 都跑在临时目录（config/state/DSH_HOME 全在 mkdtemp 里），
//       不碰真实数据、不启动服务、不发消息。

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as realCrypto from 'node:crypto';

const root = fileURLToPath(new URL('..', import.meta.url));
const FIXED_NOW = 1765000000000; // 2025-12-06T08:26:40Z，避开跨天边界（L2 的日/时块稳定）
const SECOND_WAKE_DELTA = 7 * 60 * 1000; // 7 分钟后（跨一个 5 分钟桶，但不跨小时）

// ── 确定性运行环境：固定时间 / 随机数 / token ────────────────────────────────
let seedState = 42;
const seededRandom = () => { seedState = (seedState * 1664525 + 1013904223) >>> 0; return seedState / 4294967296; };
const resetSeed = (seed = 42) => { seedState = seed; };
Math.random = seededRandom;

function deterministicGlobals(nowMs) {
  class FixedDate extends Date {
    constructor(...args) { if (args.length === 0) super(nowMs); else super(...args); }
    static now() { return nowMs; }
  }
  const vmMath = Object.create(Math);
  vmMath.random = seededRandom;
  const detCrypto = new Proxy({}, {
    get(_t, p) {
      if (p === 'randomBytes') return (n) => Buffer.alloc(Number(n) || 0, 0x42);
      if (p === 'randomUUID') return () => '00000000-0000-4000-8000-000000000000';
      return realCrypto[p];
    },
  });
  return { Date: FixedDate, Math: vmMath, crypto: detCrypto };
}

const BASE_CONFIG = {
  ownerQQ: 123,
  allow: { private: ['123'], groups: ['456'] },
  socialV2: { tokenGuard: { enabled: false } },
  // 与基线快照对齐：经验核心 / 感知层都关掉，A/B 的差异只来自 promptCacheOrder。
  experience: { enabled: false, mode: 'shadow' },
  perception: { environmentTimeline: { enabled: false }, timeGap: { enabled: false }, ailments: { enabled: false } },
};
const KEYS = ['group:456', 'private:123'];
const REASONS = ['message', 'probability'];

/** 跑一份 bridge，返回 buildWakePromptV2 的结果与分块快照。 */
async function render(rootDir, { config = BASE_CONFIG, nowMs = FIXED_NOW, seed = 42, capture = false } = {}) {
  const harnessUrl = pathToFileURL(path.join(rootDir, 'scripts/audit-bridge-harness.mjs')).href;
  const { bridgeHarness } = await import(harnessUrl);
  resetSeed(seed);
  const h = await bridgeHarness({ config, globals: deterministicGlobals(nowMs) });
  const out = { prompts: {}, blocks: {}, cacheTest: h.wakePromptCacheTest || null };
  try {
    for (const key of KEYS) {
      for (const reason of REASONS) {
        const id = `${key}|${reason}`;
        if (capture) {
          // 一次构建同时拿正文 + 分块快照：避免二次构建消费一次性注入（selfReview 等）导致对不上。
          out.prompts[id] = h.buildWakePromptV2(key, reason, 0, [], { dry: true, captureBlocks: true });
          out.blocks[id] = h.wakePromptCacheTest.takeBlocks();
        } else {
          out.prompts[id] = h.buildWakePromptV2(key, reason, 0, [], { dry: true });
        }
      }
    }
  } finally {
    await h.close();
  }
  return out;
}

// ── 找改动前快照，拼一个只含 src/ + scripts/ 的临时基线仓库 ────────────────────
function findBaseline() {
  return path.join(root, 'src', fs.readdirSync(path.join(root, 'src'))
    .filter((f) => /^bridge\.js\.bak-pre-promptcache-\d{8}-\d{6}$/.test(f))
    .sort()
    .pop() || '');
}

async function makeBaselineRepo(baselineFile) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'promptcache-ab-baseline-'));
  fs.mkdirSync(path.join(base, 'src'));
  fs.mkdirSync(path.join(base, 'scripts'));
  fs.copyFileSync(path.join(root, 'package.json'), path.join(base, 'package.json'));
  for (const f of fs.readdirSync(path.join(root, 'src'))) {
    if (!/\.(js|mjs)$/.test(f) || f.includes('.bak')) continue;
    fs.copyFileSync(path.join(root, 'src', f), path.join(base, 'src', f));
  }
  fs.copyFileSync(path.join(root, 'scripts/audit-bridge-harness.mjs'), path.join(base, 'scripts/audit-bridge-harness.mjs'));
  try {
    const nm = path.join(root, 'node_modules');
    if (fs.existsSync(nm)) fs.symlinkSync(nm, path.join(base, 'node_modules'), 'dir');
  } catch {}
  fs.copyFileSync(baselineFile, path.join(base, 'src/bridge.js'));
  return base;
}

const sha = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
const commonPrefixLen = (a, b) => {
  let i = 0;
  const n = Math.min(a.length, b.length);
  while (i < n && a[i] === b[i]) i += 1;
  return i;
};
const withOrder = (enabled) => ({ ...BASE_CONFIG, socialV2: { ...BASE_CONFIG.socialV2, promptCacheOrder: { enabled, timeBucketMs: 300000 } } });

let ok = 0;
const pass = (message) => { ok += 1; console.log(`✅ ${message}`); };

// L0/L1 里绝不允许出现的「每轮动态值」标记（来自 prompt 自己的固定标题 + 数值形态）。
const DYNAMIC_MARKERS = [
  ['会话令牌', /【会话令牌】/],
  ['此刻状态', /【此刻状态】/],
  ['今日额度', /【今天的额度】/],
  ['钱包/花费', /【你的钱包】|今天花了/],
  ['当前唤醒', /【当前唤醒】/],
  ['环境时间线', /【环境时间线】/],
  ['上次醒来时间差', /距你上次醒来/],
  ['首回复节奏', /【首回复节奏】/],
  ['参与度参考', /【参与度参考】/],
  ['上次做过的事', /【上次你自己做过的事/],
  ['环境合并槽 pattern', /【环境模式】/],
  ['时间点 HH:MM', /\b\d{1,2}:\d{2}\b/],
  ['金额小数', /¥\d+\.\d+/],
];

// 基线（2026-12-08）之后批准过的、与 prompt 排序无关的文案增量。
// 2026-12-14：outcomesPromptLine 从「逐条行动/后果」改成一句去处提示；此前在测试夹具里
// 旧版返回空串（causal 日志为空），所以基线 A 没有这一行，而当前 B/B0 恒有。
// A/B 仍要求逐字节一致：精确剥掉已知增量（并断言恰好出现一次）后再比。
const POST_BASELINE_PROMPT_DELTAS = [
  {
    id: '2026-12-14 去处提示（outcomesPromptLine）',
    text: '\n【你最近自己做过的事】不逐条摆在这儿了；想回看就自己翻：房间笔记（qq_room_read）、记忆库（memory_db_quickSearch）。\n',
  },
];
function alignToBaseline(prompt) {
  let out = String(prompt);
  for (const delta of POST_BASELINE_PROMPT_DELTAS) {
    const first = out.indexOf(delta.text);
    assert.ok(first >= 0, `当前 prompt 缺少已知 post-baseline 增量「${delta.id}」（改文案/回退时请同步更新 POST_BASELINE_PROMPT_DELTAS）`);
    assert.equal(out.indexOf(delta.text, first + 1), -1, `已知 post-baseline 增量「${delta.id}」出现了多次，A/B 对齐不再可靠`);
    out = out.slice(0, first) + out.slice(first + delta.text.length);
  }
  return out;
}

const baselineFile = findBaseline();
if (!baselineFile || !fs.existsSync(baselineFile) || !fs.statSync(baselineFile).isFile()) {
  // 发布包不携带实现期 .bak 快照（隐私口径），A/B 部分按 skip 处理。
  console.log('skip: 发布包不含改动前快照 src/bridge.js.bak-pre-promptcache-*（A/B 部分跳过）');
  process.exit(0);
}
const baselineRoot = await makeBaselineRepo(baselineFile);

try {
  console.log(`基线：${path.relative(root, baselineFile)}（${fs.statSync(baselineFile).size} 字节）`);

  // ── 1) A/B 逐字节：killswitch 关闭时 = 改前（+ 已登记的 post-baseline 文案增量）────
  const A = await render(baselineRoot);
  const B = await render(root, { config: withOrder(false) });
  const B0 = await render(root); // 默认（config 里没有 promptCacheOrder）
  for (const id of Object.keys(A.prompts)) {
    assert.equal(alignToBaseline(B.prompts[id]), A.prompts[id], `A/B 不一致：${id}（开关关闭时应逐字节等于改前；已剥离 ${POST_BASELINE_PROMPT_DELTAS.length} 处已知 post-baseline 增量）`);
    assert.equal(alignToBaseline(B0.prompts[id]), A.prompts[id], `A/B0 不一致：${id}（配置缺省时应等于关闭；已剥离已知增量）`);
  }
  pass(`killswitch：改前 vs enabled=false / 缺省配置，${Object.keys(A.prompts).length} 条 prompt 剥离 ${POST_BASELINE_PROMPT_DELTAS.length} 处已知 post-baseline 增量后逐字节相同`);

  // ── 2) 内容集合一致 + 新顺序真的是分层拼接 ────────────────────────────────
  const C = await render(root, { config: withOrder(true), capture: true });
  const D = await render(root, { config: withOrder(false), capture: true });
  const cacheTest = C.cacheTest;
  assert.ok(cacheTest && cacheTest.layers && cacheTest.composeByLayer, '缺少 wakePromptCacheTest 测试接口');
  const blockIds = new Set();
  for (const id of Object.keys(C.blocks)) {
    const c = C.blocks[id];
    const d = D.blocks[id];
    assert.equal(c.length, d.length, `${id}：开/关两态分块数量不同`);
    for (let i = 0; i < c.length; i += 1) {
      assert.equal(c[i].id, d[i].id, `${id}：第 ${i} 块的 id 不同`);
      assert.equal(c[i].text, d[i].text, `${id}：块 ${c[i].id} 的内容在开/关两态下不同`);
      blockIds.add(c[i].id);
    }
    assert.notEqual(C.prompts[id], D.prompts[id], `${id}：开关打开后顺序应至少有一处变化（正对照）`);
  }
  pass(`内容集合一致：开关两态的 ${Object.keys(C.blocks).length} 条 prompt × 全部块（id+text）完全相同，只有顺序变`);

  // 新顺序 = 按层重排块文本；旧顺序 = 原始顺序；两种拼法都能精确复现正文
  // 正文 = base + reason 专属尾段；base 必须精确等于按层重排 / 旧顺序拼接的块文本。
  for (const id of Object.keys(C.prompts)) {
    const byLayer = cacheTest.composeByLayer(C.blocks[id]);
    const legacy = cacheTest.composeLegacy(D.blocks[id]);
    assert.ok(C.prompts[id].startsWith(byLayer), `${id}：正文开头 ≠ 分层重排块文本（差在 ${commonPrefixLen(C.prompts[id], byLayer)} 字处）`);
    assert.ok(D.prompts[id].startsWith(legacy), `${id}：正文开头 ≠ 旧顺序拼接块文本（差在 ${commonPrefixLen(D.prompts[id], legacy)} 字处）`);
  }
  pass('新顺序可复现：enabled 正文 = L0→L1→L2→L3 拼接；disabled 正文 = 原始顺序拼接');

  // ── 3) 静态检查：层级登记 + L0/L1 不含动态值 ──────────────────────────────
  const layerOf = cacheTest.layerOf;
  const order = cacheTest.order;
  const missing = [...blockIds].filter((bid) => !Object.prototype.hasOwnProperty.call(cacheTest.layers, bid));
  assert.deepEqual(missing, [], `以下块没有在 WAKE_PROMPT_BLOCK_LAYERS 里登记：${missing.join(', ')}`);
  for (const bid of blockIds) {
    const layer = cacheTest.layers[bid];
    assert.ok(Object.prototype.hasOwnProperty.call(order, layer), `块 ${bid} 的层不合法：${layer}`);
    assert.equal(typeof layerOf(bid), 'string');
  }
  const L01_IDS = [...blockIds].filter((bid) => cacheTest.layers[bid] === 'L0' || cacheTest.layers[bid] === 'L1');
  let scanned = 0;
  for (const id of Object.keys(C.blocks)) {
    const segments = cacheTest.layerSegments(C.blocks[id]);
    for (const layer of ['L0', 'L1']) {
      for (const [name, re] of DYNAMIC_MARKERS) {
        const hit = re.exec(segments[layer]);
        assert.equal(hit, null, `${id}：${layer} 段出现动态值「${name}」→ ${hit && hit[0]}`);
      }
    }
    scanned += 1;
  }
  pass(`静态检查：${blockIds.size} 个块全部显式登记层；${scanned} 条 prompt 的 L0/L1 段（${L01_IDS.length} 个块）无任何动态值标记`);

  // 会话令牌只能出现在 L3
  for (const id of Object.keys(C.prompts)) {
    const segments = cacheTest.layerSegments(C.blocks[id]);
    assert.ok(!segments.L0.includes('【会话令牌】') && !segments.L1.includes('【会话令牌】'), `${id}：L0/L1 出现会话令牌`);
    assert.ok(!segments.L2.includes('【会话令牌】'), `${id}：L2 出现会话令牌（应只在 L3）`);
  }
  pass('会话令牌只出现在 L3 段');

  // ── 4) 同会话两次唤醒：稳定前缀 L0+L1 字节相同（hash 相同）────────────────
  const C2 = await render(root, { config: withOrder(true), capture: true, nowMs: FIXED_NOW + SECOND_WAKE_DELTA, seed: 777 });
  const D2 = await render(root, { config: withOrder(false), nowMs: FIXED_NOW + SECOND_WAKE_DELTA, seed: 777 });
  for (const key of KEYS) {
    const id = `${key}|message`;
    const s1 = cacheTest.layerSegments(C.blocks[id]);
    const s2 = cacheTest.layerSegments(C2.blocks[id]);
    assert.equal(s1.L0, s2.L0, `${key}：两次唤醒的 L0 段应完全相同`);
    assert.equal(s1.L1, s2.L1, `${key}：两次唤醒的 L1 段应完全相同`);
    assert.equal(sha(s1.L0 + s1.L1), sha(s2.L0 + s2.L1), `${key}：稳定前缀 hash 应相同`);
    const newPrefix = commonPrefixLen(C.prompts[id], C2.prompts[id]);
    const oldPrefix = commonPrefixLen(D.prompts[id], D2.prompts[id]);
    assert.ok(newPrefix >= (s1.L0 + s1.L1).length, `${key}：新顺序公共前缀 ${newPrefix} < L0+L1 ${(s1.L0 + s1.L1).length}`);
    assert.ok(newPrefix > oldPrefix, `${key}：稳定前缀没有变长（新 ${newPrefix} vs 旧 ${oldPrefix}）`);
    console.log(`   · ${key} 两次唤醒公共前缀：旧顺序 ${oldPrefix} 字 → 新顺序 ${newPrefix} 字（+${newPrefix - oldPrefix}），sha=${sha(s1.L0 + s1.L1)}`);
  }
  pass('同会话两次唤醒：L0/L1 段字节相同、hash 相同，公共前缀显著变长');

  // ── 5) 跨会话：L0 相同（可跨群共享），前缀比旧顺序长 ─────────────────────
  const sGroup = cacheTest.layerSegments(C.blocks['group:456|message']);
  const sPrivate = cacheTest.layerSegments(C.blocks['private:123|message']);
  assert.equal(sGroup.L0, sPrivate.L0, '跨会话的 L0 段应完全相同（全局恒定）');
  assert.equal(sha(sGroup.L0), sha(sPrivate.L0), '跨会话 L0 hash 应相同');
  const crossNew = commonPrefixLen(C.prompts['group:456|message'], C.prompts['private:123|message']);
  const crossOld = commonPrefixLen(D.prompts['group:456|message'], D.prompts['private:123|message']);
  assert.ok(crossNew > crossOld, `跨群公共前缀没有变长（新 ${crossNew} vs 旧 ${crossOld}）`);
  assert.ok(crossNew >= sGroup.L0.length, `跨群公共前缀 ${crossNew} < L0 ${sGroup.L0.length}`);
  console.log(`   · 跨群公共前缀：旧顺序 ${crossOld} 字 → 新顺序 ${crossNew} 字，L0=${sGroup.L0.length} L1=${sGroup.L1.length}`);
  pass('跨群：L0 段相同（可共享缓存前缀），公共前缀显著变长');

  // ── 6) 体积占比 + 配置归一化 ─────────────────────────────────────────────
  const seg = cacheTest.layerSegments(C.blocks['group:456|message']);
  console.log(`   · group:456 分层体积：L0=${seg.L0.length} L1=${seg.L1.length} L2=${seg.L2.length} L3=${seg.L3.length}（L3 占比 ${(100 * seg.L3.length / (seg.L0.length + seg.L1.length + seg.L2.length + seg.L3.length)).toFixed(1)}%）`);
  assert.equal(cacheTest.normalizeOrder(null).enabled, false, '缺省配置应关闭');
  assert.equal(cacheTest.normalizeOrder({ enabled: true }).timeBucketMs, 300000, 'timeBucketMs 缺省 300000');
  assert.equal(cacheTest.normalizeOrder({ enabled: true, timeBucketMs: 1000 }).timeBucketMs, 60000, 'timeBucketMs 下限 60000');
  assert.equal(cacheTest.normalizeOrder({ enabled: true, timeBucketMs: 99999999 }).timeBucketMs, 3600000, 'timeBucketMs 上限 3600000');
  assert.equal(cacheTest.normalizeOrder({ enabled: 'yes' }).enabled, false, 'enabled 必须显式 true');
  pass('配置归一化：缺省关闭 / 默认桶 300000 / 上下限生效');

  console.log(`\n全部通过：${ok} 组断言 ✅`);
} finally {
  try { fs.rmSync(baselineRoot, { recursive: true, force: true }); } catch {}
}
