#!/usr/bin/env node
// 经验核心（第七核）生产态自验 —— 用**真实数据副本**跑一遍完整链路。
//
// 为什么不能只跑夹具：夹具的 prompt/记忆卡/会话状态都是假的，容易「夹具全绿、生产出鬼」。
// 这里：
//   1) 复制真实角色的记忆卡（memory-card.json / memory-card-prompt-qq*.md / memory-inbox.jsonl）
//   2) 复制真实 state/social-v2.json（会话状态、最近消息）
//   3) 在临时目录里起一个**真 bridge**（VM harness，不连 QQ/DSH），模拟 20 条消息：
//      「她开口（causalSpoke）→ 若干条入站反应（handleIncoming）」跑完经验核心的 3 处接线
//   4) 检查终态文件（records/scenes/preview）正确、日志无异常、关闭时 prompt 与开启 shadow 逐字节一致
//   5) 再拿这份真实产出的经验数据起一个 live 会话，验证真注入块 ≤300 字、无祈使句
//
// 全部在 mkdtemp 里做，不碰真实 state、不连服务。运行：node scripts/verify-experience-prod.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as realCrypto from 'node:crypto';

const root = fileURLToPath(new URL('..', import.meta.url));
const FIXED_NOW = 1765000000000;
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
      return realCrypto[p];
    },
  });
  return { Date: FixedDate, Math: vmMath, crypto: detCrypto };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const pass = (m) => { passed += 1; console.log(`✅ ${m}`); };

// ── 1) 找真实数据副本 ────────────────────────────────────────────────────────
const realConfigPath = path.join(root, 'config.json');
const realConfig = JSON.parse(fs.readFileSync(realConfigPath, 'utf8'));
const surfcoreHome = path.join(os.homedir(), '.dsh', 'surfcore');
let realMemoryDir = path.join(surfcoreHome, 'memory');
try {
  const cur = JSON.parse(fs.readFileSync(path.join(surfcoreHome, 'characters', 'current.json'), 'utf8'));
  if (cur?.id) realMemoryDir = path.join(surfcoreHome, 'characters', cur.id, 'memory');
} catch {}
if (!fs.existsSync(realMemoryDir)) realMemoryDir = path.join(surfcoreHome, 'memory');

function readReal(rel) {
  try { return fs.readFileSync(path.join(realMemoryDir, rel), 'utf8'); } catch { return null; }
}
const realMemoryFiles = {};
for (const f of ['memory-card.json', 'memory-card.md', 'memory-card-prompt-qq.md', 'memory-card-prompt-qq-group.md', 'memory-inbox.jsonl']) {
  const content = readReal(f);
  if (content != null) realMemoryFiles[`dsh/surfcore/memory/${f}`] = content;
}
assert.ok(realMemoryFiles['dsh/surfcore/memory/memory-card-prompt-qq-group.md'] || realMemoryFiles['dsh/surfcore/memory/memory-card-prompt-qq.md'], `真实记忆卡副本缺失：${realMemoryDir}`);
const realSocial = JSON.parse(fs.readFileSync(path.join(root, 'state', 'social-v2.json'), 'utf8'));
const realKeys = Object.keys(realSocial?.conversations || {}).filter((k) => /^group:\d+$/.test(k));
const ownerQQ = String(realConfig.ownerQQ || '');
const allowGroups = (Array.isArray(realConfig.allow?.groups) ? realConfig.allow.groups : []).map(String);
// 选 2 个「真实状态里有、config 白名单里也有」的群
const simGroups = realKeys.filter((k) => allowGroups.includes(k.slice(6))).slice(0, 2);
assert.equal(simGroups.length, 2, `找不到足够的真实群做模拟（state 里有 group:${realKeys.length} 个，config 白名单 ${allowGroups.length} 个）`);
const realSocialCopy = JSON.stringify(realSocial);
console.log(`真实数据副本：记忆卡 dir=${realMemoryDir}（${Object.keys(realMemoryFiles).length} 个文件）；social-v2 ${(realSocialCopy.length / 1024).toFixed(0)}KB；模拟环境 ${simGroups.join(', ')}`);

function harnessConfig(experience) {
  return {
    ownerQQ: Number(ownerQQ),
    allow: { private: [Number(ownerQQ)].filter(Boolean), groups: allowGroups.map(Number) },
    socialV2: { tokenGuard: { enabled: false } },
    experience,
    _prodVerify: true,
  };
}
const groupEvent = (gid, userId, text, extra = {}) => ({
  post_type: 'message',
  message_type: 'group',
  group_id: Number(gid),
  user_id: Number(userId),
  self_id: 1,
  message_id: Number(`${gid}`.slice(-4)) * 100 + (Number(userId) % 100),
  sender: { user_id: Number(userId), nickname: `fx-${userId}` },
  message: [{ type: 'text', data: { text } }],
  ...extra,
});

async function openHarness({ experience, extraFiles = {} }) {
  resetSeed();
  const { bridgeHarness } = await import(pathToFileURL(path.join(root, 'scripts/audit-bridge-harness.mjs')).href);
  const h = await bridgeHarness({
    config: harnessConfig(experience),
    files: {
      ...realMemoryFiles,
      'state/social-v2.json': realSocialCopy,
      ...extraFiles,
    },
    globals: deterministicGlobals(),
  });
  return h;
}

// 20 条消息：两个真实群，各「她开口 1 次 + 入站反应 9 条」= 20 条入站事件
const HER_TEXTS = [
  '学马的新活动你们看了吗，感觉好麻烦啊…不想动',
  '今天好累，先趴一会儿',
];
const REACTIONS = [
  ['学马的新活动我看了，挺有意思的', 9101, { atHer: false }],
  ['哈哈哈确实麻烦', 9102, { atHer: false }],
  ['你又在说啥', 9103, { atHer: true }],        // 明确 @她 → 被嫌（B2：第三方不算）
  ['不是这样吧，你说错了', 9104, { atHer: true }], // 明确 @她 → 被纠正
  ['？', 9105, { atHer: false }],               // 裸问号 → 敷衍
  ['更了更了', 9106, { atHer: true }],           // @她 → 正向
  ['我也觉得', 9107, { atHer: false }],
  ['晚上吃啥', 9108, { atHer: false }],          // 场子自热
  ['散了散了', 9109, { atHer: false }],
];

const simHarness = await openHarness({
  experience: {
    enabled: true, mode: 'shadow',
    injectMaxChars: 300, perSessionMax: 1, retentionDays: 60, perSessionRecordsMax: 500,
    sources: { enabled: true },
  },
});
let exceptions = 0;
try {
  for (let g = 0; g < simGroups.length; g += 1) {
    const key = simGroups[g];
    const gid = key.slice(6);
    // 先让它「看到」群里的上下文（她开口前 6 条）
    for (let i = 0; i < 3; i += 1) {
      await simHarness.handleIncoming('group', gid, groupEvent(gid, 9000 + i, `模拟上下文 ${i}`), simHarness.cfg);
    }
    // ① 输入侧：她开口（真链路入口 causalSpoke）
    simHarness.causalSpoke(key, HER_TEXTS[g]);
    await sleep(30);
    // ② 结算侧：之后 9 条入站反应，窗口满 8 条即判定
    for (const [text, uid, extra] of REACTIONS) {
      const ev = groupEvent(gid, uid, text);
      if (extra.atHer) ev.message.push({ type: 'at', data: { qq: '1' } });
      await simHarness.handleIncoming('group', gid, ev, simHarness.cfg);
    }
    await sleep(30);
    const before = simHarness.buildWakePromptV2(key, 'message', 0, [], { dry: true });
    assert.ok(typeof before === 'string' && before.length > 1000, `${key} 真实唤醒 prompt 组装失败`);
  }
  // 触发一次画像维护（生产里由 finalizeDue 每 N 条/每 6h 自动跑；这里显式跑一次看终态）
  await simHarness.experienceUpdateSceneProfiles();
  await sleep(250);
  const expDir = path.join(simHarness.temp, 'state', 'experience');
  const records = fs.readFileSync(path.join(expDir, 'records.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const finalized = records.filter((r) => r.status === 'finalized');
  const opens = records.filter((r) => r.status === 'open');
  assert.equal(finalized.length, 2, `两个群各 1 条判定落盘（实际 ${finalized.length}）`);
  for (const r of finalized) {
    assert.ok(r.context.before.length > 0, `${r.env?.key} 必须存「之前 6 条」上下文`);
    assert.ok(r.context.after.length === 8, `${r.env?.key} 之后窗口 8 条（实际 ${r.context.after.length}）`);
    const fb = r.outcome?.feedback || {};
    assert.ok(['corrected', 'mocked', 'dismissed', 'engaged', 'answered', 'ambient', 'called_out', 'ambiguous'].includes(fb.type), `非法 type：${fb.type}`);
    assert.ok([-1, 0, 1].includes(fb.valence), `非法 valence：${fb.valence}`);
    assert.ok(typeof fb.direct === 'boolean');
    assert.ok(typeof fb.confidence === 'number');
    assert.ok(['heuristic', 'pending_deep', 'deep', 'adapter'].includes(fb.judge), `非法 judge：${fb.judge}`);
    assert.ok(Array.isArray(fb.evidence) && fb.evidence.length <= 2, 'evidence ≤2 且可空');
    assert.equal(r.experienceType, 'episodic', '生产记录要带 v0.7 experienceType');
    assert.ok(r.env && r.env.key, '生产记录要带 env.key');
    assert.ok(r.action && r.action.type && Array.isArray(r.action.steps), '生产记录要带 action{type,steps}');
    assert.ok(r.outcome && 'goalReached' in r.outcome && 'feedback' in r.outcome, 'outcome{goalReached,feedback}');
  }
  // v0.9：启发式不再产极性；没有深度判定（本自验无 API key）时全部 pending_deep，只保留 direct 事实
  const pending = finalized.filter((r) => r.outcome?.feedback?.judge === 'pending_deep');
  assert.ok(pending.length >= 1, '无模型时判定必须标 pending_deep');
  assert.equal(finalized.some((r) => r.outcome?.feedback?.judge === 'heuristic' && (Number(r.outcome?.feedback?.valence) !== 0 || r.outcome?.feedback?.type !== 'ambiguous')), false, '不能落启发式极性');
  assert.ok(finalized.every((r) => ['ambiguous', 'engaged', 'answered', 'corrected', 'mocked', 'called_out', 'dismissed', 'ambient'].includes(r.outcome?.feedback?.type)), 'type 必须在 schema 枚举内');
  assert.ok(opens.length >= 0, 'open 记录是允许的（窗口未满）');
  const profiles = JSON.parse(fs.readFileSync(path.join(expDir, 'profiles.json'), 'utf8'));
  assert.ok(Object.keys(profiles.profiles || {}).length >= 1, 'profiles.json 至少有一个环境画像');
  for (const [key, p] of Object.entries(profiles.profiles)) {
    assert.ok(typeof p.noFeedbackRate === 'number');
    assert.ok(p.responders && typeof p.responders === 'object');
    assert.ok(Array.isArray(p.topicTop));
    assert.ok(Array.isArray(p.effectiveApproaches));
    assert.ok(typeof p.killSwitch === 'boolean');
    if (key) assert.equal(typeof p.key, 'string');
  }
  // 唤醒一次 → shadow 预览落盘（这里用非 dry，模拟真实唤醒）
  simHarness.buildWakePromptV2(simGroups[0], 'message', 0, [], {});
  await sleep(250);
  const preview = fs.readFileSync(path.join(expDir, 'preview.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(preview.length >= 1, 'shadow 应写 preview.jsonl');
  const row = preview[preview.length - 1];
  assert.ok(row.block.includes('【以前类似情境】'));
  assert.ok(row.block.length <= 300);
  assert.ok(row.judgments.length >= 1 && row.judgments.every((j) => j.outcome?.judge === 'pending_deep' || j.outcome?.judge === 'adapter'), '无模型时预览判定为 pending_deep（深判后才回填依据）');
  // v0.5：唤醒时采集的「她看到的」观察样本
  const records2 = fs.readFileSync(path.join(expDir, 'records.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const observed = records2.filter((r) => r.kind === 'observed');
  assert.ok(observed.length >= 1, '唤醒时应从真实窗口抽到「她看到的」观察样本');
  assert.ok(observed.length <= 30, '观察样本每日上限 30');
  assert.ok(observed.every((o) => ['observed_pending', 'pending_judge'].includes(o.status) && o.observedPending === true && o.judge === 'pending_deep' && String(o.observation?.what || '').length <= 120 && o.env?.key), '观察样本：observed_pending 标记 + env.key + ≤120 字摘要');
  assert.ok(Array.isArray(row.observed) && row.observed.length >= 1, 'shadow 预览要展示「抽到了什么」观察样本');
  assert.equal(JSON.stringify(row.block).includes('模拟上下文'), false, '观察样本原话不能进注入块');
  assert.ok(Array.isArray(row.culture), 'v0.6：shadow 预览要有 culture 一栏');
  // 日志：有 [经验]，且没有「失败/异常」
  const logText = fs.existsSync(path.join(simHarness.temp, 'state', 'bridge.log')) ? fs.readFileSync(path.join(simHarness.temp, 'state', 'bridge.log'), 'utf8') : '';
  const expLines = logText.split('\n').filter((l) => l.includes('[经验]'));
  assert.equal(expLines.some((l) => /失败|异常|Error/.test(l)), false, `[经验] 日志里出现异常：${expLines.filter((l) => /失败|异常/.test(l)).join(' | ')}`);
  pass(`生产数据：20 条消息跑通 3 处接线，${finalized.length} 条判定落盘（pending_deep ${pending.length} 条）、profiles 画像正确、preview 含判定/依据、[经验] 日志无异常`);

  // ── 真实数据下关闭 vs shadow：prompt 逐字节一致 ─────────────────────────
  const finalExpFiles = {
    'state/experience/records.jsonl': fs.readFileSync(path.join(expDir, 'records.jsonl'), 'utf8'),
    'state/experience/scenes.json': fs.readFileSync(path.join(expDir, 'profiles.json'), 'utf8'),
  };
  async function renderPrompt(experience, extraFiles = {}) {
    const h = await openHarness({ experience, extraFiles });
    try {
      const out = {};
      for (const key of simGroups) out[key] = h.buildWakePromptV2(key, 'message', 0, [], { dry: true });
      return out;
    } finally { await h.close(); }
  }
  const offPrompts = await renderPrompt({ enabled: false });
  const shadowPrompts = await renderPrompt({ enabled: true, mode: 'shadow', injectMaxChars: 300 }, finalExpFiles);
  for (const key of simGroups) {
    assert.equal(offPrompts[key], shadowPrompts[key], `${key} 真实数据下 shadow 仍不得改动 prompt`);
  }
  pass('真实数据下：experience 关闭 vs shadow 的唤醒 prompt 逐字节一致（不注入）');

  // ── 用真实的经验产出开 live，验证注入块 ─────────────────────────────────
  const liveHarness = await openHarness({
    experience: { enabled: true, mode: 'live', injectMaxChars: 300, perSessionMax: 1, retentionDays: 60 },
    extraFiles: finalExpFiles,
  });
  try {
    const offKeyPrompt = offPrompts[simGroups[0]];
    const livePrompt = liveHarness.buildWakePromptV2(simGroups[0], 'message', 0, [], { dry: true });
    assert.ok(livePrompt.length > offKeyPrompt.length, 'live 模式应拼出经验块');
    assert.ok(livePrompt.includes('【以前类似情境】'), 'live prompt 缺经验块标题');
    const added = livePrompt.length - offKeyPrompt.length;
    assert.ok(added > 0 && added < 320, `live 新增体积应在 300 字级别（实际 ${added}）`);
    const blockStart0 = livePrompt.indexOf('【以前类似情境】');
    const blockText0 = livePrompt.slice(blockStart0);
    assert.equal(/手机号|家庭住址|不是这样|你又在说啥/.test(blockText0), false, '经验块不能回显群友敏感原话（基线 prompt 的记忆卡内容不在本检查范围）');
    const blockStart = livePrompt.indexOf('【以前类似情境】');
    const block = livePrompt.slice(blockStart, blockStart + 400).split('\n\n')[0];
    assert.ok(block.length <= 300, `注入块 ≤300 字（实际 ${block.length}）`);
    assert.equal(/应该|必须|不要|记住|务必|一定要|别忘了/.test(block), false, '注入块不能有祈使句/规则口吻');
    pass(`真实经验数据 live 注入：新增 ${added} 字，块 ≤300 字且无祈使句（${simGroups[0]}）`);
  } finally {
    await liveHarness.close();
  }
} catch (error) {
  exceptions += 1;
  throw error;
} finally {
  await simHarness.close();
  if (exceptions) console.error('生产态自验失败');
}

console.log(`\n生产态自验全部通过：${passed} 项`);
