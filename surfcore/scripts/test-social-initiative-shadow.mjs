// 2026-12-18（task-61 follow-up v2）：bridge shadow 适配层测试（含三审 P0/P1 回归）。
// 全 mock bridge 依赖；只写 /tmp 临时目录，不碰生产 state。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSocialInitiativeShadow, STORE_SCHEMA, actionForSend, sharesAnchor } from '../src/social-initiative-shadow.js';

let pass = 0; let fail = 0;
function check(name, fn) { try { fn(); pass += 1; console.log('ok -', name); } catch (e) { fail += 1; console.log('FAIL -', name, '|', e?.message || e); } }
const T = (min = 0) => Date.parse('2026-12-18T12:00:00+08:00') + min * 60_000;
function makeHarness(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'si-shadow-'));
  let clock = T(0);
  let mode = opts.mode ?? 'shadow';
  let policy = opts.policy ?? {};
  let evidenceMode = opts.evidenceMode ?? 'minimal';
  let auditMaxBytes = opts.auditMaxBytes ?? 2 * 1024 * 1024;
  let stateFile = path.join(dir, 'social-initiative.json');
  let auditFile = path.join(dir, 'social-initiative-audit.jsonl');
  let rawSettings = null; // 若设置则优先于 mode 派生（用于 enabled:true 无 mode 等）
  const loadSettings = () => {
    if (rawSettings) return { ...rawSettings, policy, stateFile, auditFile, evidenceMode, auditMaxBytes };
    return { enabled: mode !== 'off', mode, effectiveMode: mode === 'off' ? 'off' : 'shadow', policy, stateFile, auditFile, evidenceMode, auditMaxBytes };
  };
  const isDirectedText = (info) => {
    if (!info) return false;
    if (info.kind === 'private') return true;
    if (info.quoteTargetIsSelf) return true;
    return /角色|帮我看看|在吗/.test(String(info.text || ''));
  };
  const logs = [];
  const make = () => createSocialInitiativeShadow({ stateDir: dir, loadSettings, isDirectedText, now: () => clock, log: (m) => logs.push(String(m)) });
  let shadow = make();
  return {
    dir, get stateFile() { return stateFile; }, set stateFile(v) { stateFile = v; }, get auditFile() { return auditFile; },
    logs, get clock() { return clock; }, set clock(v) { clock = v; }, set mode(v) { mode = v; }, get mode() { return mode; },
    set policy(v) { policy = v; }, set evidenceMode(v) { evidenceMode = v; }, set auditMaxBytes(v) { auditMaxBytes = v; },
    set rawSettings(v) { rawSettings = v; },
    get shadow() { return shadow; }, reload() { shadow = make(); return shadow; },
    auditRows() { try { return fs.readFileSync(auditFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } },
    stateStore() { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return null; } },
    stateText() { try { return fs.readFileSync(stateFile, 'utf8'); } catch { return ''; } },
    auditText() { try { return fs.readFileSync(auditFile, 'utf8'); } catch { return ''; } },
    cleanup() { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} },
  };
}
const G = 'group:1000000002';
const P = 'private:1000000005';
const envOf = (h, key = G) => h.stateStore()?.envs?.[key] || null;

// ===========================================================================
// 1. 开关 / 模式 / 默认
// ===========================================================================
check('off：不读不写 state/audit；enabled:true 无 mode 默认 shadow（不静默 off）', () => {
  const h = makeHarness({ mode: 'off' });
  try {
    assert.equal(h.shadow.inbound(G, { text: '你闭嘴', isOwner: true, kind: 'group' }), null);
    assert.equal(h.shadow.sendOutcome(G, { messages: ['x'], rawText: 'x' }), null);
    assert.equal(h.shadow.evaluateOpportunity(G, 'proactiveCheck', 0.5), null);
    assert.equal(h.shadow.tick(), 0);
    assert.equal(fs.existsSync(h.stateFile), false);
    assert.equal(fs.existsSync(h.auditFile), false);
    // 兼容：enabled:true 但没写 mode/effectiveMode → 默认 shadow，不静默关掉
    h.rawSettings = { enabled: true, policy: {} };
    h.shadow.noteIntent(G, { action: 'reply', source: 'test' });
    h.shadow.sendOutcome(G, { messages: ['嗨'], rawText: '嗨' });
    assert.equal(fs.existsSync(h.stateFile), true);
    assert.equal(h.auditRows().at(-1).effectiveMode, 'shadow');
  } finally { h.cleanup(); }
});

check('模式语义：soft/live 也只按 shadow 记录；off 缓存由 bridge 负责；热切 off 立即停写', () => {
  const h = makeHarness({ mode: 'soft' });
  try {
    h.shadow.sendOutcome(G, { messages: ['主动说一句'], rawText: '主动说一句' });
    let row = h.auditRows().at(-1);
    assert.equal(row.requestedMode, 'soft'); assert.equal(row.effectiveMode, 'shadow'); assert.equal(row.shadowOnly, true);
    h.mode = 'live'; h.clock = T(1);
    h.shadow.sendOutcome(G, { messages: ['再说一句'], rawText: '再说一句', replyToMessageId: '2' });
    row = h.auditRows().at(-1);
    assert.equal(row.requestedMode, 'live'); assert.equal(row.effectiveMode, 'shadow');
    const n = h.auditRows().length;
    h.mode = 'off'; h.clock = T(2);
    assert.equal(h.shadow.inbound(G, { text: '你闭嘴', isOwner: true, kind: 'group' }), null);
    assert.equal(h.shadow.sendOutcome(G, { messages: ['x'], rawText: 'x' }), null);
    assert.equal(h.auditRows().length, n);
  } finally { h.cleanup(); }
});

// ===========================================================================
// 2. P0-1/ P0-2：followsSelf 用最近发言时间；无证据不建 pending；private 恒 reply
// ===========================================================================
check('P0-2 followsSelf：用最近自己发言时间；卡死 pending 不会让 followsSelf 永久为真', () => {
  const h = makeHarness();
  try {
    // 起题 → 建 pending；12 分钟没人接后（pending 还在盘上），再收到「你闭嘴」不应因 pending 而算 followsSelf
    h.shadow.noteIntent(G, { action: 'initiate', source: 'test' });
    h.shadow.sendOutcome(G, { messages: ['有人吗'], rawText: '有人吗' });
    assert.ok(envOf(h).openInitiative);
    h.clock = T(12); // 超过 120s 跟进窗；pending 还没被 tick
    const r = h.shadow.inbound(G, { text: '你闭嘴', isOwner: true, kind: 'group' });
    assert.equal(r, null, '超过 120s 且非 direct/cue 跟随 → 不应发 boundary');
    // 但同一时刻的丢弃已让 pending 被结算为 ignored（过期先结算）
    assert.equal(envOf(h).openInitiative, null);
    assert.equal(envOf(h).lastInitiative.outcome, 'ignored');
    // 刚说过话（2 分钟内）→ 跟随成立
    h.clock = T(13);
    h.shadow.sendOutcome(G, { messages: ['嗯'], rawText: '嗯', replyToMessageId: '1' });
    h.clock = T(13.5);
    const r2 = h.shadow.inbound(G, { text: '你闭嘴', isOwner: true, kind: 'group' });
    assert.equal(r2?.event?.type, 'boundary');
  } finally { h.cleanup(); }
});

check('P0-2 归因：显式 action 优先；private 恒 reply；无证据 unknown 不建 pending；不靠 3min directed 反推', () => {
  const h = makeHarness();
  try {
    // 显式 interject：即使刚被 direct，也不改成 reply（由工具入口显式给 reply）
    h.shadow.inbound(G, { text: '角色在吗', isOwner: false, kind: 'group' });
    h.shadow.noteIntent(G, { action: 'interject', source: 'test' });
    h.shadow.sendOutcome(G, { messages: ['这个我也觉得'], rawText: '这个我也觉得' });
    let row = h.auditRows().at(-1);
    assert.equal(row.action, 'interject'); assert.equal(row.eventType, 'initiative');
    assert.equal(envOf(h).openInitiative.action, 'interject');
    // 工具入口带 replyTarget → reply（即使 wakeReason 是 proactive 也以参数为准？显式 reply 优先）
    h.clock = T(11); h.shadow.tick();
    h.shadow.noteIntent(G, { action: actionForSend({ kind: 'group', wakeReason: 'proactiveCheck', hasReplyTarget: true }), source: 'tool' });
    h.shadow.sendOutcome(G, { messages: ['回你'], rawText: '回你', replyToMessageId: '123', wakeReason: 'proactiveCheck' });
    row = h.auditRows().at(-1);
    assert.equal(row.action, 'reply'); assert.equal(row.eventType, 'reply');
    // 私聊恒 reply（即使显式 initiate / 主动 reason）
    h.clock = T(12);
    h.shadow.noteIntent(P, { action: 'initiate', source: 'test' });
    h.shadow.sendOutcome(P, { messages: ['在吗'], rawText: '在吗', wakeReason: 'proactiveCheck' });
    row = h.auditRows().at(-1);
    assert.equal(row.action, 'reply'); assert.equal(row.eventType, 'reply');
    assert.equal(envOf(h, P).openInitiative, null);
    // 无 intent、无 wakeReason、无回复目标、无最近入站 → unknown；不建 pending、不建 state env
    const G2 = 'group:1000000004';
    h.clock = T(13);
    h.shadow.sendOutcome(G2, { messages: ['我也想问这个（'], rawText: '我也想问这个（' });
    row = h.auditRows().at(-1);
    assert.equal(row.action, 'unknown'); assert.equal(row.eventType, 'none'); assert.equal(row.verdict, 'unknown');
    assert.equal(row.note.includes('no_evidence_no_pending'), true);
    assert.equal(envOf(h, G2), null, 'unknown 不应建空 env/pending');
    // 有最近入站（≤90s）无 wake 证据 → 低置信 reply（仍不建 pending）
    h.clock = T(14);
    h.shadow.inbound(G2, { text: '有人吗', isOwner: false, kind: 'group' });
    h.clock = T(14.5);
    h.shadow.sendOutcome(G2, { messages: ['在'], rawText: '在' });
    row = h.auditRows().at(-1);
    assert.equal(row.action, 'reply'); assert.equal(row.confidence, 'recent_inbound'); assert.equal(row.eventType, 'reply');
  } finally { h.cleanup(); }
});

check('actionForSend：显式 > private/replyTarget > wake reason（主动类/回应类）> unknown', () => {
  assert.equal(actionForSend({ explicitAction: 'interject', wakeReason: 'atMention' }), 'interject');
  assert.equal(actionForSend({ kind: 'private', wakeReason: 'proactiveCheck' }), 'reply');
  assert.equal(actionForSend({ kind: 'group', hasReplyTarget: true, wakeReason: 'proactiveCheck' }), 'reply');
  assert.equal(actionForSend({ kind: 'group', wakeReason: 'proactiveCheck' }), 'initiate');
  assert.equal(actionForSend({ kind: 'group', wakeReason: 'drive' }), 'initiate');
  assert.equal(actionForSend({ kind: 'group', wakeReason: 'atMention' }), 'reply');
  assert.equal(actionForSend({ kind: 'group', wakeReason: 'probability' }), 'reply');
  assert.equal(actionForSend({ kind: 'group', wakeReason: 'question:foo' }), 'reply');
  assert.equal(actionForSend({ kind: 'group', wakeReason: '' }), 'unknown');
  assert.equal(actionForSend({ kind: 'group', wakeReason: 'weird-reason' }), 'unknown');
});

check('intent 生命周期：clearIntent / 过期（5min）→ 无 intent 回退；unknown 不建 pending', () => {
  const h = makeHarness();
  try {
    h.shadow.inbound(G, { text: '在吗', isOwner: false, kind: 'group' });
    h.shadow.noteIntent(G, { action: 'interject', source: 'test' });
    h.shadow.clearIntent(G);
    h.clock = T(0.5);
    h.shadow.sendOutcome(G, { messages: ['嗯'], rawText: '嗯' });
    let row = h.auditRows().at(-1);
    assert.equal(row.action, 'reply'); assert.equal(row.confidence, 'recent_inbound');
    // 过期 intent：等到 >5min（且无最近入站）→ unknown
    h.clock = T(1);
    h.shadow.noteIntent(G, { action: 'interject', source: 'test' });
    h.clock = T(7);
    h.shadow.sendOutcome(G, { messages: ['嗯嗯'], rawText: '嗯嗯' });
    row = h.auditRows().at(-1);
    assert.equal(row.action, 'unknown'); assert.equal(envOf(h).openInitiative, null);
  } finally { h.cleanup(); }
});

// ===========================================================================
// 3. 入站事件 / answered 收紧 / 去重
// ===========================================================================
check('入站边界/拒绝/直接找/重入：followsSelf + cue；directed 必回信号；reengage 解除 owner 边界', () => {
  const h = makeHarness();
  try {
    assert.equal(h.shadow.inbound(G, { text: '你闭嘴', isOwner: true, kind: 'group' }), null, '无跟随不猜');
    h.shadow.sendOutcome(G, { messages: ['嗯'], rawText: '嗯', replyToMessageId: '1' });
    let r = h.shadow.inbound(G, { text: '你闭嘴', isOwner: true, kind: 'group' });
    assert.equal(r?.event?.type, 'boundary'); assert.equal(r.event.actor.role, 'owner');
    h.clock = T(1);
    h.shadow.sendOutcome(G, { messages: ['要的'], rawText: '要的', replyToMessageId: '2' });
    r = h.shadow.inbound(G, { text: '没问你', isOwner: true, kind: 'group' });
    assert.equal(r?.event?.type, 'rejection');
    h.clock = T(2);
    h.shadow.sendOutcome(G, { messages: ['好'], rawText: '好', replyToMessageId: '3' });
    r = h.shadow.inbound(G, { text: '别搞', isOwner: false, kind: 'group' });
    assert.equal(r?.event?.type, 'rejection'); assert.equal(r.event.actor.role, 'other');
    h.clock = T(3);
    r = h.shadow.inbound(G, { text: '角色帮我看看', isOwner: false, kind: 'group' });
    assert.equal(r?.event?.type, 'directed');
    // reengage：先有 owner 边界，再说「你说吧」
    h.clock = T(4);
    h.shadow.sendOutcome(G, { messages: ['嗯'], rawText: '嗯', replyToMessageId: '4' });
    h.shadow.inbound(G, { text: '你闭嘴', isOwner: true, kind: 'group' });
    assert.ok(envOf(h).restraint.length >= 1);
    const re = h.shadow.inbound(G, { text: '行了你说吧', isOwner: true, kind: 'group' });
    assert.equal(re?.event?.type, 'reengage');
    assert.equal(envOf(h).restraint.filter((x) => x.actorRole === 'owner').length, 0);
  } finally { h.cleanup(); }
});

check('P1 answered 收紧：短窗/同主题才 answered；无关跟进留观察窗；超窗迟到不算 answered', () => {
  const h = makeHarness();
  try {
    // 起题（主动）→ pending
    h.shadow.noteIntent(G, { action: 'initiate', source: 'test' });
    h.shadow.sendOutcome(G, { messages: ['今天天气不错'], rawText: '今天天气不错' });
    assert.ok(envOf(h).openInitiative);
    // 2 分钟后无关消息（>60s 短窗、无共同锚点）→ 不 answered，pending 保留
    h.clock = T(2);
    const un = h.shadow.inbound(G, { text: '刚吃完饭', isOwner: false, kind: 'group' });
    assert.equal(un, null);
    assert.ok(envOf(h).openInitiative, '无关跟进不应结算 pending');
    // 4 分钟后同主题弱接话（共享「天气/不错」锚点）→ answered
    h.clock = T(4);
    const rel = h.shadow.inbound(G, { text: '天气确实不错', isOwner: false, kind: 'group' });
    assert.equal(rel?.event?.type, 'answered');
    assert.equal(envOf(h).lastInitiative.outcome, 'answered');
    // 短窗（≤60s）内任意跟进 → answered
    h.clock = T(12);
    h.shadow.noteIntent(G, { action: 'initiate', source: 'test' });
    h.shadow.sendOutcome(G, { messages: ['有人在吗'], rawText: '有人在吗' });
    h.clock = T(12.5);
    const short = h.shadow.inbound(G, { text: '咋了', isOwner: false, kind: 'group' });
    assert.equal(short?.event?.type, 'answered');
    // 超窗（>10min）迟到：先结算 ignored，再来消息不算 answered
    h.clock = T(25);
    h.shadow.noteIntent(G, { action: 'initiate', source: 'test' });
    h.shadow.sendOutcome(G, { messages: ['今天天气不错'], rawText: '今天天气不错' });
    h.clock = T(36); // 11 分钟后
    const late = h.shadow.inbound(G, { text: '天气确实不错', isOwner: false, kind: 'group' });
    assert.equal(late, null, '超窗迟到消息不应 answered');
    assert.equal(envOf(h).openInitiative, null);
    assert.equal(envOf(h).lastInitiative.outcome, 'ignored');
  } finally { h.cleanup(); }
});

check('P1 纠正去重：不再因 matchWeakCue 直接丢；同句 cue/causal 只记一次；不同句/过窗再记', () => {
  const h = makeHarness();
  try {
    h.shadow.sendOutcome(G, { messages: ['我觉得是这样'], rawText: '我觉得是这样', replyToMessageId: '1' });
    // 既有因果检测先到（cue 未覆盖的「你认错人了」）→ 记 correction
    const c1 = h.shadow.observeCorrection(G, { text: '你认错人了', isOwner: false, eventId: 'm1' });
    assert.equal(c1?.event?.type, 'correction');
    // 同句同 eventId 的入站 cue（这里用不同文本模拟同条）不再重复
    h.shadow.sendOutcome(G, { messages: ['嗯'], rawText: '嗯', replyToMessageId: '2' });
    const c2 = h.shadow.observeCorrection(G, { text: '不是这个意思', isOwner: true, eventId: 'm2' });
    assert.equal(c2?.event?.type, 'correction');
    const dup = h.shadow.inbound(G, { text: '不是这个意思', isOwner: true, kind: 'group', eventId: 'm2' });
    assert.equal(dup, null, '同句同 eventId 的入站 cue 不重复记');
    // 不同句（即使 cue 覆盖）仍记
    h.clock = T(1);
    h.shadow.sendOutcome(G, { messages: ['嗯嗯'], rawText: '嗯嗯', replyToMessageId: '3' });
    const c3 = h.shadow.observeCorrection(G, { text: '你看错了', isOwner: true, eventId: 'm3' });
    assert.equal(c3?.event?.type, 'correction');
    // 同句过窗（>60s）再记
    h.clock = T(70);
    h.shadow.sendOutcome(G, { messages: ['嗯嗯嗯'], rawText: '嗯嗯嗯', replyToMessageId: '4' });
    const c4 = h.shadow.observeCorrection(G, { text: '你看错了', isOwner: true, eventId: 'm4' });
    assert.equal(c4?.event?.type, 'correction');
    assert.equal(h.auditRows().filter((r) => r.eventType === 'correction').length, 4);
  } finally { h.cleanup(); }
});

// ===========================================================================
// 4. 反馈闭环/持久化/热切/坏 state/轮转
// ===========================================================================
check('反馈闭环：起题→answered；起题→观察窗 tick→ignored；重启后恢复 pending 并结算；tick 批量 save', () => {
  const h = makeHarness();
  try {
    h.shadow.noteIntent(G, { action: 'initiate', source: 'test' });
    h.shadow.sendOutcome(G, { messages: ['今天天气不错'], rawText: '今天天气不错' });
    h.clock = T(0.5);
    assert.equal(h.shadow.inbound(G, { text: '是挺好的', isOwner: false, kind: 'group' })?.event?.type, 'answered');
    assert.equal(envOf(h).lastInitiative.outcome, 'answered');
    // pending → 观察窗 tick
    h.clock = T(2);
    h.shadow.noteIntent(G, { action: 'initiate', source: 'test' });
    h.shadow.sendOutcome(G, { messages: ['有人吗'], rawText: '有人吗' });
    h.clock = T(7);
    assert.equal(h.shadow.tick(), 0);
    h.clock = T(12.1);
    h.reload(); // 模拟重启：从盘恢复 pending
    assert.equal(h.shadow.tick(), 1, '重启后 tick 应结算');
    assert.equal(envOf(h).lastInitiative.outcome, 'ignored');
    assert.ok(h.auditRows().some((r) => r.kind === 'resolved' && r.eventType === 'ignored'));
  } finally { h.cleanup(); }
});

check('热切 stateFile 重载：改 stateFile 后读新文件；opportunity 不建空 env', () => {
  const h = makeHarness();
  try {
    const G2 = 'group:1000000003';
    const r = h.shadow.evaluateOpportunity(G2, 'proactiveCheck', 0.5);
    assert.ok(r);
    assert.equal(fs.existsSync(h.stateFile), false, '机会评估不应建 state');
    assert.equal(h.shadow.status().envs.includes(G2), false);
    assert.equal(h.auditRows().at(-1).opportunity, 'proactiveCheck');
    // 旧文件写一个 boundary；切 stateFile 后应读新文件（空），不串数据
    h.shadow.sendOutcome(G, { messages: ['嗯'], rawText: '嗯', replyToMessageId: '1' });
    h.shadow.inbound(G, { text: '你闭嘴', isOwner: true, kind: 'group' });
    assert.ok(envOf(h).restraint.length >= 1);
    const second = path.join(h.dir, 'social-initiative-2.json');
    h.stateFile = second;
    h.shadow.noteIntent(G, { action: 'reply', source: 'test' });
    h.shadow.sendOutcome(G, { messages: ['换个文件'], rawText: '换个文件' });
    const store2 = JSON.parse(fs.readFileSync(second, 'utf8'));
    assert.equal(store2.schema, STORE_SCHEMA);
    assert.equal((store2.envs[G]?.restraint || []).length, 0, '新 stateFile 不应带入旧边界');
  } finally { h.cleanup(); }
});

check('坏 state 不覆盖：坏 JSON/schema 先备份并拒绝写盘；正常后不破坏原文件', () => {
  const h = makeHarness();
  try {
    const bad = path.join(h.dir, 'bad.json');
    fs.writeFileSync(bad, '{not-json', 'utf8');
    h.stateFile = bad;
    h.shadow.noteIntent(G, { action: 'reply', source: 'test' });
    h.shadow.sendOutcome(G, { messages: ['嗯'], rawText: '嗯' });
    assert.equal(fs.readFileSync(bad, 'utf8'), '{not-json', '坏文件不应被覆盖');
    assert.equal(h.shadow.status().saveBlocked, true);
    assert.ok(h.shadow.status().corruptBackup.startsWith('bad.json.bad-'));
    assert.ok(fs.readdirSync(h.dir).some((f) => f.startsWith('bad.json.bad-')));
    // 另一实例写正常文件
    const h2 = makeHarness({ mode: 'shadow' });
    try {
      h2.shadow.noteIntent(G, { action: 'reply', source: 'test' });
      h2.shadow.sendOutcome(G, { messages: ['好'], rawText: '好' });
      assert.equal(JSON.parse(fs.readFileSync(h2.stateFile, 'utf8')).schema, STORE_SCHEMA);
    } finally { h2.cleanup(); }
  } finally { h.cleanup(); }
});

check('审计轮转：超过 auditMaxBytes 后旧文件转 .1，新审计继续写；文件仍 0600', () => {
  const h = makeHarness({ auditMaxBytes: 600 });
  try {
    h.shadow.evaluateOpportunity(G, 'proactiveCheck', 0.5);
    h.shadow.evaluateOpportunity(G, 'proactiveCheck', 0.5);
    h.shadow.evaluateOpportunity(G, 'proactiveCheck', 0.5);
    h.shadow.evaluateOpportunity(G, 'proactiveCheck', 0.5);
    assert.ok(fs.existsSync(h.auditFile + '.1'), '应有轮转文件 .1');
    assert.equal(fs.statSync(h.auditFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(h.auditFile + '.1').mode & 0o777, 0o600);
  } finally { h.cleanup(); }
});

// ===========================================================================
// 5. P1 隐私：私聊不存原文；群最小化；hash/len/cue 可解释
// ===========================================================================
check('P1 隐私：私聊原文不出现在 state/audit；群默认最小化（只 cue/长度/哈希）；cue 短词可留', () => {
  const h = makeHarness();
  try {
    const secret = '这是私聊里非常私密的一句话_不许落进状态文件';
    h.shadow.inbound(P, { text: secret, isOwner: true, kind: 'private' });
    h.shadow.sendOutcome(P, { messages: [secret + '_回复'], rawText: secret + '_回复', replyToMessageId: '1' });
    // 私聊发一句 boundary cue（也要脱敏）
    h.shadow.inbound(P, { text: '你闭嘴', isOwner: true, kind: 'private' });
    assert.equal(h.stateText().includes(secret), false, 'state 不应含私聊原文');
    assert.equal(h.auditText().includes(secret), false, 'audit 不应含私聊原文');
    assert.equal(h.auditText().includes('你闭嘴'), false, '私聊 cue 原文也不应进 audit');
    const pRow = h.auditRows().find((r) => r.key === P && r.eventType === 'directed');
    assert.ok(pRow); assert.equal(pRow.evidence, ''); assert.equal(pRow.evidenceMode, 'private_redacted');
    assert.ok(pRow.evidenceLen > 0 && /^[0-9a-f]{12}$/.test(pRow.evidenceHash));
    // 群：默认最小化；长句原文不进 state/audit；cue 短词可留
    const long = '这是一段很长的群聊普通消息不应该整句落进审计' + '啊'.repeat(40);
    h.shadow.sendOutcome(G, { messages: ['嗯'], rawText: '嗯', replyToMessageId: '1' });
    h.shadow.inbound(G, { text: long, isOwner: false, kind: 'group' }); // 无 cue → 仅 len/hash
    h.shadow.sendOutcome(G, { messages: ['嗯嗯'], rawText: '嗯嗯', replyToMessageId: '2' });
    h.shadow.inbound(G, { text: '你闭嘴', isOwner: true, kind: 'group' });
    assert.equal(h.stateText().includes(long), false, '群 state 不应含长句原文');
    assert.equal(h.auditText().includes(long), false, '群 audit 不应含长句原文');
    const gRow = h.auditRows().find((r) => r.eventType === 'boundary' && r.key === G);
    assert.equal(gRow.evidence, '闭嘴'); assert.equal(gRow.evidenceMode, 'group_minimal');
    assert.ok(gRow.evidenceLen > 0 && gRow.evidenceHash);
    // 群 full 模式（开关）才存整句
    const h2 = makeHarness({ evidenceMode: 'full' });
    try {
      h2.shadow.sendOutcome(G, { messages: ['嗯'], rawText: '嗯', replyToMessageId: '1' });
      h2.shadow.inbound(G, { text: '你闭嘴', isOwner: true, kind: 'group' });
      assert.equal(h2.auditRows().find((r) => r.eventType === 'boundary').evidenceMode, 'group_full');
    } finally { h2.cleanup(); }
  } finally { h.cleanup(); }
});

check('sharesAnchor / 提示字段：同主题弱接话有锚点；纯无关句不命中', () => {
  assert.equal(sharesAnchor('今天天气不错', '天气确实不错'), true);
  assert.equal(sharesAnchor('今天天气不错', '刚吃完饭'), false);
  assert.equal(sharesAnchor('', '随便'), false);
  assert.equal(sharesAnchor('QQ 还在装死', 'QQ 这边还没动静'), true);
});

check('写失败/不可写不抛（shadow 不影响主流程）：stateFile 指向目录 → 仅记日志，audit 仍写', () => {
  const h = makeHarness();
  try {
    h.stateFile = h.dir; // 目标路径是目录 → 原子写必然失败
    let threw = false;
    try {
      h.shadow.noteIntent(G, { action: 'initiate', source: 'test' });
      h.shadow.sendOutcome(G, { messages: ['写不进去也要继续'], rawText: '写不进去也要继续' });
      h.shadow.tick();
    } catch { threw = true; }
    assert.equal(threw, false, '写失败不应抛出（不能影响 bridge 主流程）');
    assert.ok(h.auditRows().length >= 1, 'state 写失败时 audit 仍应记录');
    assert.ok(h.logs.some((x) => x.includes('写 state 失败')), '应留下写失败日志');
  } finally { h.cleanup(); }
});

console.log(`\n${pass}/${pass + fail} passed${fail ? `, ${fail} failed` : ''}`);
if (fail) process.exit(1);
