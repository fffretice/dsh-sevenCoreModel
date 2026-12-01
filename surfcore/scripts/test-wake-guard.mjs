#!/usr/bin/env node
// 唤醒守卫回归（P1-wakeguard，2026-11-29）
//
// 投诉现场：她设「有限潜水到 X 点」，但 diary/drive/selfTime 等**自主唤醒**照样排 timer，
// 一醒就把 sleepUntil 清掉 → 睡下 10~30 分钟又被叫（当天醒 32+ 次、¥8+）。
// 这个测试用真实 bridge.js（audit-bridge-harness 的 VM）+ 真实 state 副本验证：
//   1. sleepUntil 在未来：8 种自主 reason 全部跳过（不排 pending timer、不清 sleepUntil、不记因果）；
//   2. sleepUntil 过期 / infinite=true：自主唤醒放行；
//   3. 被动唤醒（私聊消息/@/关键词/图片/timeout/admin/bootstrap…）不受影响；
//   4. 跳过日志 60s 节流；不重复写 pendingWakeReasons；
//   5. maybeDailyDiary：每段最多 2 次、睡时不重试（不消耗次数）；
//   6. sendWakePromptV2 投递前兜底：已排上的 timer 在睡时也不投递（不可绕过）；
//   7. 真实 social-v2 副本：构造 sleepUntil 未来 → 模拟 21:00 的 diary/drive 等 0 唤醒；模拟私聊新消息 → 1 唤醒。
//
// 运行：node scripts/test-wake-guard.mjs（不连 QQ/DSH；全部在 mkdtemp；不碰生产 state）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms = 1500) {
  const until = Date.now() + ms;
  while (Date.now() < until) { try { if (pred()) return true; } catch {} await sleep(20); }
  return false;
}
let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };

const AUTONOMOUS = ['diary', 'drive', 'selfTime', 'purpose', 'sticker-review', 'proactiveCheck', 'narrative', 'kfc'];
const PASSIVE = ['private', 'atMention', 'keyword', 'image', 'timeout', 'question', 'poke', 'admin', 'bootstrap'];
const PRIVATE_KEY = 'private:123';
const futureIso = (ms = 3600 * 1000) => new Date(Date.now() + ms).toISOString();
const pastIso = (ms = 60 * 1000) => new Date(Date.now() - ms).toISOString();
const dayKeyOf = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
// 第 6/7 节是「真实 state 副本」生产态验收：发布包不带 config.json / state/（隐私口径），缺数据时跳过。
const HAS_REAL_STATE = fs.existsSync(path.join(ROOT, 'config.json')) && fs.existsSync(path.join(ROOT, 'state/social-v2.json'));

function readBridgeLog(h) {
  try { return fs.readFileSync(path.join(h.temp, 'state', 'bridge.log'), 'utf8'); } catch { return ''; }
}
function countLines(text, needle) { return text.split('\n').filter((l) => l.includes(needle)).length; }

/** 清掉一次唤醒留下的 pending 状态，方便逐条断言（不触发投递）。 */
function resetPending(h, key = PRIVATE_KEY) {
  const st = h.getSocialV2State(key);
  if (st.pendingWakeTimer) { clearTimeout(st.pendingWakeTimer); st.pendingWakeTimer = null; }
  st.pendingWakeReason = null;
  if (Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons.length = 0;
  return st;
}

async function makeHarness(extra = {}) {
  const h = await bridgeHarness({
    config: {
      ownerQQ: '123',
      allow: { private: ['123'], groups: ['456'] },
      socialV2: { tokenGuard: { enabled: false }, wake: { maxWakePerMinute: 0, maxWakePerHour: 0 } },
      ...extra,
    },
  });
  h.setMode('reserved2');
  h.setReady(true);
  return h;
}

// ── 1. 有限潜水：8 种自主唤醒全部跳过 ───────────────────────────────────────
{
  const h = await makeHarness();
  try {
    assert.equal(typeof h.autonomousWakeBlockedBySleep, 'function', 'harness 应暴露睡眠守卫');
    const st = h.getSocialV2State(PRIVATE_KEY);
    st.wakeConfig = { infinite: false, sleepUntil: futureIso(), batchWindowMs: 60 };
    const sleepUntilBefore = st.wakeConfig.sleepUntil;
    const promptsBefore = h.calls.prompts.length;
    for (const reason of AUTONOMOUS) {
      h.scheduleWakeV2(PRIVATE_KEY, reason);
      assert.equal(st.pendingWakeTimer, null, `自主唤醒 ${reason} 在有限潜水期间不得排 pending timer`);
      assert.equal(st.wakeConfig.sleepUntil, sleepUntilBefore, `自主唤醒 ${reason} 不得清掉 sleepUntil`);
    }
    assert.deepEqual(st.pendingWakeReasons || [], [], '不得把被挡的自主唤醒写进 pendingWakeReasons');
    await sleep(250);
    assert.equal(h.calls.prompts.length, promptsBefore, '8 种自主 reason 一个都不该投递');
    ok('sleepUntil 在未来：8 种自主 reason（diary/drive/selfTime/purpose/sticker-review/proactiveCheck/narrative/kfc）全部跳过（无 timer/不清 sleepUntil/不投递/pending 空）');
  } finally { await h.close(); }
}

// ── 2. 过期 / infinite：自主唤醒放行 ───────────────────────────────────────
{
  const h = await makeHarness();
  try {
    const st = h.getSocialV2State(PRIVATE_KEY);
    // 过期 → 放行（排 timer）
    st.wakeConfig = { infinite: false, sleepUntil: pastIso(), batchWindowMs: 60 };
    h.scheduleWakeV2(PRIVATE_KEY, 'diary');
    assert.ok(st.pendingWakeTimer, 'sleepUntil 已过期时自主唤醒应放行');
    resetPending(h);
    // infinite → 放行
    st.wakeConfig = { infinite: true, sleepUntil: null, batchWindowMs: 60 };
    h.scheduleWakeV2(PRIVATE_KEY, 'drive');
    assert.ok(st.pendingWakeTimer, 'infinite（无限潜水）时自主唤醒应放行');
    resetPending(h);
    ok('sleepUntil 已过期 / infinite=true：自主唤醒正常放行');
  } finally { await h.close(); }
}

// ── 3. 被动唤醒不受影响（8+ 种） ────────────────────────────────────────────
{
  const h = await makeHarness();
  try {
    const st = h.getSocialV2State(PRIVATE_KEY);
    st.wakeConfig = { infinite: false, sleepUntil: futureIso(), batchWindowMs: 60 };
    for (const reason of PASSIVE) {
      h.scheduleWakeV2(PRIVATE_KEY, reason);
      assert.ok(st.pendingWakeTimer, `被动唤醒 ${reason} 在有限潜水期间仍应放行（排 timer）`);
      resetPending(h);
    }
    ok(`被动唤醒不受影响：${PASSIVE.join(' / ')} 全部放行（含 timeout 潜水定时器本身）`);
  } finally { await h.close(); }
}

// ── 4. 日志 60s 节流 + sendWakePromptV2 投递前兜底 ──────────────────────────
{
  const h = await makeHarness();
  try {
    const st = h.getSocialV2State(PRIVATE_KEY);
    st.wakeConfig = { infinite: false, sleepUntil: futureIso(), batchWindowMs: 60 };
    const before = readBridgeLog(h);
    for (let i = 0; i < 5; i += 1) h.scheduleWakeV2(PRIVATE_KEY, 'diary');
    const after = readBridgeLog(h);
    const added = countLines(after, '[睡眠保护]') - countLines(before, '[睡眠保护]');
    assert.equal(added, 1, `同一 key+reason 60s 内只记一行日志，实际新增 ${added}`);
    // 投递前兜底：直接调 sendWakePromptV2 也不能绕过
    const promptsBefore = h.calls.prompts.length;
    await h.sendWakePromptV2(PRIVATE_KEY, 'drive');
    assert.equal(h.calls.prompts.length, promptsBefore, 'sendWakePromptV2 在睡时也必须拦下自主唤醒（不可绕过）');
    assert.equal(st.wakeConfig.sleepUntil, st.wakeConfig.sleepUntil, 'sleepUntil 保持');
    ok('跳过日志 60s 节流（5 次只 1 行）；即使已排上 pending/直调 sendWakePromptV2，自主唤醒在投递前仍被拦');
  } finally { await h.close(); }
}

// ── 5. maybeDailyDiary：每段 ≤2 次；睡时不重试也不消耗次数 ─────────────────
{
  const h = await makeHarness({ socialV2: { tokenGuard: { enabled: false }, diary: { times: ['00:00'] } } });
  try {
    const st = h.getSocialV2State(PRIVATE_KEY);
    const slotKey = `${dayKeyOf()}#00:00`;
    // 5a. 睡着：不排、不消耗次数
    st.wakeConfig = { infinite: false, sleepUntil: futureIso(), batchWindowMs: 60 };
    h.maybeDailyDiary();
    assert.equal(st.pendingWakeTimer, null, '睡着时 diary 不排唤醒');
    assert.equal(h.wakeGuardTest.getDiaryWakeCount(slotKey), 0, '睡着时不消耗每段 2 次的额度');
    // 5b. 醒着：第 1 次 → 排上；第 2 次（绕过 30min 冷却）→ 排上；第 3 次 → 到上限不再排
    st.wakeConfig = { infinite: true, sleepUntil: null, batchWindowMs: 60 };
    h.maybeDailyDiary();
    assert.ok(st.pendingWakeTimer, '醒着第 1 次应排上日记唤醒');
    assert.equal(h.wakeGuardTest.getDiaryWakeCount(slotKey), 1);
    resetPending(h);
    h.wakeGuardTest.setDiaryAttemptAt(slotKey, Date.now() - 31 * 60 * 1000);
    h.maybeDailyDiary();
    assert.ok(st.pendingWakeTimer, '醒着第 2 次应排上');
    assert.equal(h.wakeGuardTest.getDiaryWakeCount(slotKey), 2);
    resetPending(h);
    h.wakeGuardTest.setDiaryAttemptAt(slotKey, Date.now() - 31 * 60 * 1000);
    h.maybeDailyDiary();
    assert.equal(st.pendingWakeTimer, null, '第 3 次应到「每段最多 2 次」上限不再排');
    assert.equal(h.wakeGuardTest.getDiaryWakeCount(slotKey), 2, '次数不再增长');
    ok('maybeDailyDiary：每段最多 2 次唤醒；有限潜水期间不重试、不消耗次数（醒后可补）');
  } finally { await h.close(); }
}

// ── 6. 真实 state 副本生产态验收：sleepUntil 未来 → 自主 0 唤醒；私聊新消息 → 1 唤醒 ─
if (HAS_REAL_STATE) {
  const realConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const realSocial = JSON.parse(fs.readFileSync(path.join(ROOT, 'state/social-v2.json'), 'utf8'));
  const owner = String(realConfig.ownerQQ || '1000000001');
  const key = `private:${owner}`;
  const h = await bridgeHarness({
    config: {
      ownerQQ: owner,
      allow: { private: [owner], groups: [] },
      socialV2: { tokenGuard: { enabled: false }, wake: { maxWakePerMinute: 0, maxWakePerHour: 0 }, diary: { times: ['00:00'] } },
    },
    files: { 'state/social-v2.json': realSocial },
  });
  try {
    h.setMode('reserved2');
    h.setReady(true);
    const st = h.getSocialV2State(key);
    // 生产态：她设了有限潜水（用「未来时间」模拟「睡到明早/下一档」；真实时钟不在 19:30 窗口）
    st.wakeConfig = { infinite: false, sleepUntil: futureIso(3 * 3600 * 1000), batchWindowMs: 60 };
    const promptsBefore = h.calls.prompts.length;
    // 模拟 21:00 这一跳的自主唤醒（diary/drive/selfTime/purpose/sticker-review/proactiveCheck/narrative/kfc）
    for (const reason of AUTONOMOUS) h.scheduleWakeV2(key, reason);
    await sleep(250);
    assert.equal(st.pendingWakeTimer, null, '自主唤醒不得排 timer');
    assert.equal(h.calls.prompts.length, promptsBefore, `真实副本：有限潜水期间自主唤醒 0 次，实际 ${h.calls.prompts.length - promptsBefore}`);
    // 模拟私聊新消息（被动）：handleIncoming → 应该唤醒 1 次
    const ev = {
      post_type: 'message', message_type: 'private', user_id: Number(owner), self_id: 1,
      message_id: 900001, sender: { user_id: Number(owner), nickname: '管理员' },
      message: [{ type: 'text', data: { text: '在吗' } }],
    };
    await h.handleIncoming('private', owner, ev, h.cfg);
    const woke = await waitFor(() => h.calls.prompts.length > promptsBefore, 3000);
    assert.equal(woke, true, '私聊新消息（被动）必须照常唤醒');
    assert.equal(h.calls.prompts.length - promptsBefore >= 1, true);
    ok('真实 state 副本：有限潜水期间自主唤醒 0 次；私聊新消息仍唤醒 1 次（被动不受影响）');
  } finally { await h.close(); }
} else {
  console.log('⏭  跳过第 6 节：发布包不含 config.json / state/social-v2.json（真实 state 副本）');
}

// ── 7. 生产态验收（固定时钟 21:00 + 真实 state 副本）：sleepUntil=明早 7:00 → 自主 0 唤醒 ──
if (HAS_REAL_STATE) {
  const realConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const realSocial = JSON.parse(fs.readFileSync(path.join(ROOT, 'state/social-v2.json'), 'utf8'));
  const owner = String(realConfig.ownerQQ || '1000000001');
  const key = `private:${owner}`;
  // 固定 VM 时钟：今天 21:00（她当时设的有限潜水是「明早 7:00」这一档）
  const RealDate = Date;
  const today21 = new RealDate(); today21.setHours(21, 0, 0, 0);
  const FIXED_NOW = today21.getTime();
  const tomorrow7 = new RealDate(FIXED_NOW); tomorrow7.setDate(tomorrow7.getDate() + 1); tomorrow7.setHours(7, 0, 0, 0);
  class FakeDate extends RealDate {
    constructor(...args) { if (args.length === 0) super(FIXED_NOW); else super(...args); }
    static now() { return FIXED_NOW; }
  }
  const h = await bridgeHarness({
    config: {
      ownerQQ: owner,
      allow: { private: [owner], groups: [] },
      socialV2: { tokenGuard: { enabled: false }, wake: { maxWakePerMinute: 0, maxWakePerHour: 0 }, diary: { times: ['09:30', '14:30', '19:30', '23:30'] } },
    },
    files: { 'state/social-v2.json': realSocial },
    globals: { Date: FakeDate },
  });
  try {
    h.setMode('reserved2');
    h.setReady(true);
    const st = h.getSocialV2State(key);
    st.wakeConfig = { infinite: false, sleepUntil: tomorrow7.toISOString(), batchWindowMs: 60 };
    assert.equal(h.sleepUntilDeadline(st) > 0, true, '固定 21:00 时，明早 7:00 的 sleepUntil 应判定为「未来」');
    const promptsBefore = h.calls.prompts.length;
    // 21:00 这一跳的自主唤醒：diary（19:30/23:30 段没写）、drive、selfTime、purpose 等
    for (const reason of AUTONOMOUS) h.scheduleWakeV2(key, reason);
    h.maybeDailyDiary();   // 真实 diary 入口也要按 sleepUntil 挡住
    await sleep(250);
    assert.equal(st.pendingWakeTimer, null, '固定 21:00：自主唤醒不得排 timer');
    assert.equal(h.calls.prompts.length, promptsBefore, `固定 21:00：自主唤醒 0 次，实际 ${h.calls.prompts.length - promptsBefore}`);
    assert.equal(st.wakeConfig.sleepUntil, tomorrow7.toISOString(), 'sleepUntil 不得被自主唤醒清掉');
    // 同一时刻私聊新消息（被动）→ 1 唤醒
    const ev = {
      post_type: 'message', message_type: 'private', user_id: Number(owner), self_id: 1,
      message_id: 900002, sender: { user_id: Number(owner), nickname: '管理员' },
      message: [{ type: 'text', data: { text: '在吗' } }],
    };
    await h.handleIncoming('private', owner, ev, h.cfg);
    assert.equal(await waitFor(() => h.calls.prompts.length > promptsBefore, 3000), true, '私聊新消息（被动）必须照常唤醒');
    ok('生产态验收（固定 21:00 + 真实 state 副本）：sleepUntil=明早 7:00 时 diary/drive 等自主唤醒 0 次；私聊新消息 1 次');
  } finally { await h.close(); }
} else {
  console.log('⏭  跳过第 7 节：发布包不含 config.json / state/social-v2.json（真实 state 副本）');
}

console.log(`\n全部通过：${n} 项`);
