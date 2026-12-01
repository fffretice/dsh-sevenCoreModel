#!/usr/bin/env node
// 经验核心（第七核）A/B 证明：**关闭时唤醒 prompt 逐字节不变**。
//
// 做法（不是「同一份代码开关两次」那种自证）：
//   1) A = 改动前的 bridge.js 快照（src/bridge.js.bak-pre-experience-*）在临时仓库里跑；
//   2) B = 改动后的 bridge.js（experience.enabled=false）跑；
//   3) C = 改动后 + experience.enabled=true / mode=shadow（有数据也不准注入）；
//   4) D = 改动后 + mode=live（正对照：必须能拼出经验块 → prompt 必须不同）。
// A/B/C 的 buildWakePromptV2 输出必须**逐字节相等**（含 '\n'、空格、顺序）；
// D 用来证明这套 A/B 装置确实能看见「prompt 被经验块改动了」，不是两根同样的字符串在对拍。
//
// 运行：node scripts/test-experience-ab.mjs
// 依赖：src/bridge.js.bak-pre-experience-*（实现这个功能时自动留的基线快照）。
// 安全：所有 harness 都跑在临时目录（config/state/DSH_HOME 全在 mkdtemp 里），不碰真实数据、不启动服务。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as realCrypto from 'node:crypto';

const root = fileURLToPath(new URL('..', import.meta.url));
const FIXED_NOW = 1765000000000; // 2025-12-06T08:26:40Z，避开跨天/跨小时边界

// ── 确定性运行环境：固定时间 / 随机数 / token ────────────────────────────────
// 唤醒 prompt 里有【你现在的状态】（由 mood 的随机特质决定）和【会话令牌】（随机生成），
// 不固定住就没法逐字节对比。mood 等模块跑在 harness 主 realm，所以主 realm 的 Math.random
// 也要接到同一个伪随机序列上。
let seedState = 42;
const seededRandom = () => { seedState = (seedState * 1664525 + 1013904223) >>> 0; return seedState / 4294967296; };
const resetSeed = () => { seedState = 42; };
Math.random = seededRandom; // 仅本测试进程；不写盘、不影响桥接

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
      return realCrypto[p];
    },
  });
  return { Date: FixedDate, Math: vmMath, crypto: detCrypto };
}

const BASE_CONFIG = {
  ownerQQ: 123,
  allow: { private: ['123'], groups: ['456'] },
  socialV2: { tokenGuard: { enabled: false } },
  // 2026-11-25：环境时间线是常驻注入块（默认开），旧 bridge 快照里没有它。
  // 这个 A/B 证明的是「经验核心关闭时 prompt 逐字节不变」，所以要把别的常驻注入一起关掉；
  // 关的是环境时间线，不是经验核心。
  perception: { environmentTimeline: { enabled: false } },
};

// 预置一份「经验数据」，给 shadow/live 用（live 正对照必须拼得出块；shadow 必须不注入）。
// 注意：记录时间相对**真实当前时间**——经验核心内部用真实时钟做保留期/画像窗口；
// prompt 的确定性由 VM 里注入的 FrozenDate 保证，两者互不干扰。
const NOW_REAL = Date.now();
const SEEDED_EXPERIENCE_FILES = {
  // v0.7 记录结构：env + action{type,steps} + outcome{goalReached,feedback,cost} + experienceType
  'state/experience/records.jsonl': [
    JSON.stringify({
      id: 'seed-1', experienceType: 'episodic', kind: 'self', v: 2, at: NOW_REAL - 3600e3,
      env: { key: 'group:456', platform: 'qq', visibility: 'public', place: '', people: [], objects: [], bodyState: {}, selfNames: [] },
      situation: '环境在聊晚饭',
      action: { actor: 'self', type: 'speak', steps: [{ type: 'speak', what: '好麻烦啊…不想动' }], isQuestion: false },
      context: {
        before: [{ at: NOW_REAL - 3660e3, personId: '9', name: '小明', text: '晚饭吃啥', isSelf: false, atHer: false, quoteTargetIsSelf: false }],
        after: [
          { at: NOW_REAL - 3540e3, personId: '9', name: '小明', text: '哈哈哈确实', isSelf: false, atHer: false, quoteTargetIsSelf: false },
          { at: NOW_REAL - 3480e3, personId: '10', name: '阿蓝', text: '懒死你算了', isSelf: false, atHer: false, quoteTargetIsSelf: false },
        ],
      },
      outcome: { goalReached: true, feedback: { direct: true, valence: 1, type: 'engaged', evidence: [{ at: NOW_REAL - 3540e3, personId: '9', name: '小明', text: '哈哈哈确实' }], confidence: 0.7, judge: 'heuristic' }, cost: {} },
      schema: { status: 'pending', text: '', updatedAt: NOW_REAL },
      status: 'finalized',
    }),
    JSON.stringify({
      id: 'seed-2', experienceType: 'episodic', kind: 'self', v: 2, at: NOW_REAL - 7200e3,
      env: { key: 'group:456', platform: 'qq', visibility: 'public', place: '', people: [], objects: [], bodyState: {}, selfNames: [] },
      situation: '',
      action: { actor: 'self', type: 'speak', steps: [{ type: 'speak', what: '有人吗' }], isQuestion: true },
      context: { before: [], after: [] },
      outcome: { goalReached: false, feedback: { direct: false, valence: -1, type: 'dismissed', evidence: [], confidence: 0.45, judge: 'heuristic' }, cost: {} },
      schema: { status: 'pending', text: '', updatedAt: NOW_REAL },
      status: 'finalized',
    }),
  ].join('\n') + '\n',
};

const REASONS = ['message', 'bootstrap', 'drive', 'selfTime', 'history'];
const KEYS = ['group:456', 'private:123'];

async function render(rootDir, { config = BASE_CONFIG, files = {}, sharedFiles = {}, post } = {}) {
  const harnessUrl = pathToFileURL(path.join(rootDir, 'scripts/audit-bridge-harness.mjs')).href;
  const { bridgeHarness } = await import(harnessUrl);
  resetSeed();
  const h = await bridgeHarness({ config, files: { ...sharedFiles, ...files }, globals: deterministicGlobals() });
  const out = {};
  try {
    for (const key of KEYS) {
      for (const reason of REASONS) {
        out[`${key}|${reason}`] = h.buildWakePromptV2(key, reason, 0, [], { dry: true });
      }
    }
    out.__temp = h.temp;
    out.__cfg = h.cfg;
    // 可选：比较完 dry prompt 后再跑一次真实唤醒（非 dry），让 shadow 预览/频率闸真的落盘
    if (typeof post === 'function') {
      await post(h);
      // 经验核心的落盘在异步队列里：等一拍再读文件（不会真等 IO，只是让 microtask/fs 完成）
      await new Promise((r) => setTimeout(r, 120));
    }
  } finally {
    // close 会删 temp；先把要检查的文件读出来
    try {
      for (const rel of ['state/experience/preview.jsonl', 'state/experience/records.jsonl']) {
        const f = path.join(h.temp, rel);
        out[`__file:${rel}`] = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
      }
    } catch {}
    await h.close();
  }
  return out;
}

function compare(name, a, b) {
  let same = 0;
  const diffs = [];
  for (const key of Object.keys(a)) {
    if (key.startsWith('__')) continue;
    if (a[key] === b[key]) same += 1;
    else diffs.push(key);
  }
  if (diffs.length) {
    const k = diffs[0];
    let i = 0;
    while (i < Math.min(a[k].length, b[k].length) && a[k][i] === b[k][i]) i += 1;
    throw new Error(`${name}: prompt 不一致 ${diffs.length}/${same + diffs.length} 条；首个差异 ${k} @${i}\nA: ${JSON.stringify(a[k].slice(Math.max(0, i - 80), i + 120))}\nB: ${JSON.stringify(b[k].slice(Math.max(0, i - 80), i + 120))}`);
  }
  return same;
}

// ── 找改动前快照，拼一个只含 src/ + scripts/ 的临时基线仓库 ────────────────
function findBaseline() {
  // review-hardcode P2-4：优先用仓库内 fixture（换机器 / 清掉本地 .bak 也能复现 A/B）
  //
  // ⚠️ 2026-11-25：这个基线快照已**同步两处事故后的永久文案修改**（不是经验核心的改动）：
  //   ① 冷群段：删掉「去干自己的事（翻翻热门…）/ 丢一张图当路过」这类软建议，只留事实；
  //   ② proactiveCheck：删掉「这是一次你可以主动冒泡的机会 / 大胆开口」。
  //   这两处是 群友B 群事故后永久生效的文案（与时间线开关无关），基线必须包含它们，
  //   否则 A/B 会因为无关改动而失败。以后若再有意修改这些文案，同步改 fixture 并记在这里。
  const fixture = path.join(root, 'scripts', 'fixtures', 'experience-ab', 'bridge-before.js');
  if (fs.existsSync(fixture)) return fixture;
  const cands = fs.readdirSync(path.join(root, 'src'))
    .filter((f) => /^bridge\.js\.bak-pre-experience-\d{8}-\d{6}$/.test(f))
    .sort();
  if (!cands.length) return null;
  return path.join(root, 'src', cands[cands.length - 1]);
}

async function makeBaselineRepo(baselineFile) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-ab-baseline-'));
  fs.mkdirSync(path.join(base, 'src'));
  fs.mkdirSync(path.join(base, 'scripts'));
  fs.copyFileSync(path.join(root, 'package.json'), path.join(base, 'package.json'));
  for (const f of fs.readdirSync(path.join(root, 'src'))) {
    if (!/\.(js|mjs)$/.test(f) || f.includes('.bak')) continue;
    fs.copyFileSync(path.join(root, 'src', f), path.join(base, 'src', f));
  }
  fs.copyFileSync(path.join(root, 'scripts/audit-bridge-harness.mjs'), path.join(base, 'scripts/audit-bridge-harness.mjs'));
  // 本地模块会 import 外部依赖（js-yaml 等）：软链真实 node_modules，别复制 33MB
  try {
    const nm = path.join(root, 'node_modules');
    if (fs.existsSync(nm)) fs.symlinkSync(nm, path.join(base, 'node_modules'), 'dir');
  } catch {}
  fs.copyFileSync(baselineFile, path.join(base, 'src/bridge.js'));
  return base;
}

const baselineFile = findBaseline();
assert.ok(baselineFile, '找不到改动前基线 src/bridge.js.bak-pre-experience-*（A/B 需要它）；请确认实现时留了快照');

const baselineRoot = await makeBaselineRepo(baselineFile);
// review-reg P2-2：A/B 两份 root 的 state 必须一致——recent-events.firstTurn 切 inject 时，
// 有没有 state/recent-events.json 会让 prompt 差 1000+ 字（不是代码差异）。这里统一喂同一份。
const sharedFiles = (() => {
  const out = { 'state/recent-events.json': '{}\n' };
  try {
    const real = path.join(root, 'state', 'recent-events.json');
    if (fs.existsSync(real)) out['state/recent-events.json'] = fs.readFileSync(real, 'utf8');
  } catch {}
  try {
    const ip = path.join(root, 'state', 'initial-prompts.json');
    if (fs.existsSync(ip)) out['state/initial-prompts.json'] = fs.readFileSync(ip, 'utf8');
  } catch {}
  return out;
})();
let ok = 0;
const pass = (m) => { ok += 1; console.log(`✅ ${m}`); };

try {
  console.log(`基线：${path.relative(root, baselineFile)}（${fs.statSync(baselineFile).size} 字节）`);

  // A：改动前代码
  const A = await render(baselineRoot, { sharedFiles });
  // B：改动后 + experience.enabled=false
  const B = await render(root, {
    config: { ...BASE_CONFIG, experience: { enabled: false, mode: 'shadow' } },
    sharedFiles,
  });
  const n1 = compare('A(改动前) vs B(改动后，enabled=false)', A, B);
  pass(`关闭时逐字节不变：A/B 共 ${n1} 条 prompt（2 会话 × 5 种唤醒原因）完全相同`);
  assert.equal(B['__file:state/experience/preview.jsonl'], null, '关闭时不应写 preview.jsonl');
  assert.equal(B['__file:state/experience/records.jsonl'], null, '关闭时不应写 records.jsonl');
  pass('关闭时零写盘（preview/records 都不存在）');

  // C：改动后 + enabled=true / shadow（并且预置了经验数据）：必须仍然不注入，只写 preview
  const C = await render(root, {
    config: { ...BASE_CONFIG, experience: { enabled: true, mode: 'shadow', injectMaxChars: 300, perSessionMax: 1, retentionDays: 60 } },
    files: SEEDED_EXPERIENCE_FILES,
    sharedFiles,
    post: async (h) => { h.buildWakePromptV2('group:456', 'message', 0, [], {}); },
  });
  const n2 = compare('B(enabled=false) vs C(shadow)', B, C);
  pass(`shadow 模式：${n2} 条 prompt 仍逐字节不变（不注入）`);
  assert.ok(C['__file:state/experience/preview.jsonl'], 'shadow 应写 preview.jsonl');
  const previewRows = C['__file:state/experience/preview.jsonl'].trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(previewRows.length >= 1, 'shadow 预览至少 1 条');
  const previewRow = previewRows[previewRows.length - 1];
  assert.equal(previewRow.mode, 'shadow');
  assert.ok(previewRow.block.includes('以前类似情境'), '预览块应包含「以前类似情境」');
  assert.ok(previewRow.block.length <= 300, `预览块 ≤300 字（实际 ${previewRow.block.length}）`);
  assert.ok(Array.isArray(previewRow.judgments) && previewRow.judgments.length >= 1, 'v0.2：预览要能看出每条判定');
  assert.ok(previewRow.judgments[0].outcome.type, '预览判定要带 type');
  // v0.9：启发式不再产极性；无模型时一律 pending_deep（深判后才回填类型/依据）
  assert.ok(previewRow.judgments.every((j) => j.outcome?.judge === 'pending_deep' || j.outcome?.judge === 'adapter'), '无模型时判定应为 pending_deep（不落启发式极性）');
  pass(`shadow 预览写下「如果开 live 会注入什么」+ 判定：${previewRow.block.length} 字，${previewRow.env.key}，判定=${previewRow.judgments[0].outcome.type}/${previewRow.judgments[0].outcome.judge}`);

  // D：改动后 + live（正对照）：prompt 必须变化，且差异只来自经验块
  const D = await render(root, {
    config: { ...BASE_CONFIG, experience: { enabled: true, mode: 'live', injectMaxChars: 300, perSessionMax: 1, retentionDays: 60 } },
    files: SEEDED_EXPERIENCE_FILES,
    sharedFiles,
  });
  const liveKey = 'group:456|message';
  assert.notEqual(D[liveKey], B[liveKey], 'live 模式应把经验块拼进 prompt');
  assert.ok(D[liveKey].includes('【以前类似情境】'), 'live prompt 应含经验块标题');
  const diffChars = D[liveKey].length - B[liveKey].length;
  assert.ok(diffChars > 0 && diffChars <= 320, `live 新增体积合理（${diffChars} 字，含换行）`);
  // 其他会话（私聊）没有经验数据 → 不应变化
  assert.equal(D['private:123|message'], B['private:123|message'], '没有数据的会话不应出现经验块');
  pass(`正对照：live 模式 prompt 变化 +${diffChars} 字，且只影响有数据的会话`);

  console.log(`\n全部通过：${ok} 项`);
} finally {
  fs.rmSync(baselineRoot, { recursive: true, force: true });
}
