/**
 * 2026-12-09 唤醒/检索链路修复回归（15:03 860 群事故）—— A / B / C 最小回归。
 *
 * 事故：15:03:43 角色在 860 群问「阿福是谁（」→ 15:03:46 qq_close_conversation 收尾
 * （顺手把发送时安排的 10 分钟回复检查也取消了）→ 15:05:34 群友 oua 回「管理员网名」
 * 只进 inbox、没叫醒她，她永远没看到，也没进经验核心。
 *
 * A（明确 bug）：close 不再无条件取消「她刚说过话、且之后有人回」时的 reply check。
 * B（回答要能叫醒）：inbox 路径上用一次 LLM 判断「这条新消息是不是在回答/接她刚才的话」，
 *    命中排 answer 唤醒；默认 shadow（只写 state/answer-wake.jsonl，不真唤醒）。
 * C（发前查长期记忆）：发送前 LLM 判断「有没有我不确定/记忆里没有的名字、人物、旧事、承诺、专名」，
 *    有就查长期记忆库；默认 shadow（只写 state/presend-check.jsonl，不拦不改），live 才 hold。
 *
 * 全部在 fixture 里跑：假网关 / 临时目录 / 注入式假「深度判断」，不联网、不发真 QQ、不重启。
 * 运行：node scripts/test-answer-wake.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE_SRC = fs.readFileSync(path.join(ROOT, 'src/bridge.js'), 'utf8');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('PASS', name);
  } catch (error) {
    failed += 1;
    console.error('FAIL', name);
    console.error('    ', String(error?.message ?? error).split('\n').slice(0, 6).join('\n     '));
    process.exitCode = 1;
  }
}

const GROUP_KEY = 'group:456';

/** 群消息事件（与 test-blacklist 同形状；不连真 QQ）。 */
const groupEvent = (userId, text, messageId = 3000 + (Number(userId) % 900)) => ({
  post_type: 'message',
  message_type: 'group',
  group_id: 456,
  user_id: userId,
  self_id: 1,
  message_id: messageId,
  time: Math.floor(Date.now() / 1000),
  sender: { user_id: userId, nickname: `fixture-${userId}` },
  message: [{ type: 'text', data: { text } }],
});

/** 关掉所有普通唤醒触发，只观察我们新加的链路。 */
function silenceWakeTriggers(st) {
  st.bootstrapSent = true;
  st.wakeConfig.confirmedBy = 'self';
  st.wakeConfig.triggers = {
    atMention: false, nameMention: false, speakerIds: [], keywords: [],
    question: false, poke: false, anyMessage: false, probability: 0,
  };
}

/** 造一条「她自己说过的话」；recordSentMessagesV2 写的是当前时间，这里改成指定年龄。 */
function seedSelfMessage(h, key, text, ageMs) {
  h.recordSentMessagesV2(key, [text]);
  const st = h.getSocialV2State(key);
  const last = st.recentMessages[st.recentMessages.length - 1];
  if (last) last.time = Date.now() - Math.max(0, ageMs);
  return st;
}

/** 造一条「别人回她的话」（走真实 appendSocialV2Message 入库路径）。 */
function seedOtherMessage(h, key, text, ageMs) {
  h.appendSocialV2Message(key, 'fixture-person', text, text, false, false, `fixture-${Date.now()}`, [], '789', []);
  const st = h.getSocialV2State(key);
  const last = st.recentMessages[st.recentMessages.length - 1];
  if (last) last.time = Date.now() - Math.max(0, ageMs);
  return st;
}

async function httpJson(h, key, route, body, st) {
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  try {
    return await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: server.address().port,
        path: `/api/socialV2/${route}`,
        method: 'POST',
        headers: {
          'x-console-token': 'fixture-console-token',
          'x-agent-token': st.agentToken,
          'content-type': 'application/json',
        },
      }, (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          let data = raw;
          try { data = JSON.parse(raw); } catch {}
          resolve({ status: res.statusCode, data });
        });
      });
      req.on('error', reject);
      req.setTimeout(8000, () => req.destroy(new Error('fixture http timeout')));
      req.end(JSON.stringify({ key, ...body }));
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/** 真实发送计数：桥接经 OneBot HTTP 发（fixture 里是记录型 fetch），不是 bot 方法。 */
function sendGroupCalls(h) {
  return h.calls.http.filter((item) => String(item.url).includes('send_group_msg'));
}

/** 临时记忆库 fixture：记忆卡 + 全量档案（群来源，群视图可见）。 */
function writeMemoryFixture(h, records) {
  const dir = path.join(h.temp, 'dsh', 'surfcore', 'memory');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'memory-card.json'), JSON.stringify({ records }), 'utf8');
  fs.writeFileSync(path.join(dir, 'memory-card-full.jsonl'), records.map((r) => `${JSON.stringify(r)}\n`).join(''), 'utf8');
  return dir;
}

const FUFU_RECORD = {
  id: 'fixture-阿福-1',
  title: '管理员',
  text: '阿福是说 阿福 吧？那是我呀',
  createdAt: '2026-10-28T12:00:00.000Z',
  originKind: 'group',
  conversationKey: 'group:1000000002',
  importance: 8,
};

// ════════════════════════════════════════════════════════════════════════════
// A：close 时 reply check 保留 / 取消
// ════════════════════════════════════════════════════════════════════════════
await test('A1 纯判断：她 10 分钟内说过话且之后有人回 → 保留（index/time 判断）', async () => {
  const h = await bridgeHarness({});
  try {
    const st = h.getSocialV2State(GROUP_KEY);
    seedSelfMessage(h, GROUP_KEY, '阿福是谁（', 2 * 60 * 1000);
    seedOtherMessage(h, GROUP_KEY, '管理员网名', 60 * 1000);
    assert.equal(h.replyCheckSurvivesClose(st.recentMessages), true, '有人回她 → 应保留回复检查');
    // 她的消息之后没有别人：取消
    const st2 = h.getSocialV2State('group:457');
    seedSelfMessage(h, 'group:457', '在吗', 60 * 1000);
    assert.equal(h.replyCheckSurvivesClose(st2.recentMessages), false, '没人回 → 维持取消');
    // 超过 10 分钟：取消
    const st3 = h.getSocialV2State('group:458');
    seedSelfMessage(h, 'group:458', '旧话', 20 * 60 * 1000);
    seedOtherMessage(h, 'group:458', '迟到的回复', 15 * 60 * 1000);
    assert.equal(h.replyCheckSurvivesClose(st3.recentMessages), false, '她 20 分钟前说的 → 不再为它保留');
  } finally { await h.close(); }
});

await test('A2 纯判断：实现里没有关键词/正则判断（只看 recentMessages 的 index/time）', async () => {
  const h = await bridgeHarness({});
  try {
    const fn = String(h.replyCheckSurvivesClose);
    assert.doesNotMatch(fn, /\.test\s*\(|\.match\s*\(|includes\s*\(/, 'A 的保留判断必须只按 index/time，不做关键词/正则');
  } finally { await h.close(); }
});

await test('A3 close 接口：条件成立时保留已排的 reply check（15:03 事故的反向场景）', async () => {
  const h = await bridgeHarness({ config: { socialV2: { wake: { recommendedProbability: 0 } } } });
  try {
    h.setMode('reserved2');
    const st = seedSelfMessage(h, GROUP_KEY, '阿福是谁（', 2 * 60 * 1000);
    seedOtherMessage(h, GROUP_KEY, '管理员网名', 60 * 1000);
    const marker = setTimeout(() => {}, 600000);
    st.replyCheckTimer = marker;
    const result = await httpJson(h, GROUP_KEY, 'close', { summary: 'fixture close' }, st);
    assert.equal(result.status, 200, `close 应成功：${JSON.stringify(result.data).slice(0, 160)}`);
    assert.equal(st.replyCheckTimer, marker, '已排的 reply check 不能被 close 取消');
    clearTimeout(marker);
  } finally { await h.close(); }
});

await test('A4 close 接口：她刚说过话但还没人回 → 保留已排 timer（答案可能稍后才到）；没有 timer 时不补排', async () => {
  const h = await bridgeHarness({ config: { socialV2: { wake: { recommendedProbability: 0 } } } });
  try {
    h.setMode('reserved2');
    const st = seedSelfMessage(h, GROUP_KEY, '阿福是谁（', 2 * 60 * 1000);
    const marker = setTimeout(() => {}, 600000);
    st.replyCheckTimer = marker;
    const result = await httpJson(h, GROUP_KEY, 'close', { summary: 'fixture close' }, st);
    assert.equal(result.status, 200);
    assert.equal(st.replyCheckTimer, marker, '她刚说过话：已排的 timer 必须保留，否则群友 2 分钟后回答就没人看');
    clearTimeout(marker);
    st.replyCheckTimer = null;
  } finally { await h.close(); }
});

await test('A5 close 接口：条件成立但没有 timer → 补排 reply check', async () => {
  const h = await bridgeHarness({ config: { socialV2: { wake: { recommendedProbability: 0 } } } });
  try {
    h.setMode('reserved2');
    const st = seedSelfMessage(h, GROUP_KEY, '阿福是谁（', 2 * 60 * 1000);
    seedOtherMessage(h, GROUP_KEY, '管理员网名', 60 * 1000);
    assert.equal(st.replyCheckTimer, null);
    const result = await httpJson(h, GROUP_KEY, 'close', { summary: 'fixture close' }, st);
    assert.equal(result.status, 200);
    assert.ok(st.replyCheckTimer, '条件成立且没有 timer → 应补排');
    clearTimeout(st.replyCheckTimer);
    st.replyCheckTimer = null;
  } finally { await h.close(); }
});

// ════════════════════════════════════════════════════════════════════════════
// B：inbox 里「别人在回答她刚说的话」→ shadow 只记录 / live 才唤醒
// ════════════════════════════════════════════════════════════════════════════
const judgeAnswer = () => async () => ({
  ok: true,
  parsed: { isAnswer: true, confidence: 0.92, reason: '在回答「阿福 是谁」' },
  usage: { total_tokens: 42 },
});

await test('B1 shadow 默认：判断命中只写 state/answer-wake.jsonl，不排唤醒、不动状态计数', async () => {
  const h = await bridgeHarness({ config: { socialV2: { wake: { recommendedProbability: 0, answerWake: { enabled: 'shadow' } } } } });
  try {
    h.setMode('reserved2');
    const st = seedSelfMessage(h, GROUP_KEY, '阿福是谁（', 2 * 60 * 1000);
    silenceWakeTriggers(st);
    h.saveSocialV2State();
    h.setDeepJudgeForTest(judgeAnswer());
    await h.handleIncoming('group', '456', groupEvent(777, '管理员网名'), h.cfg);
    await h.flushAnswerWake();
    assert.equal(st.pendingWakeTimer, null, 'shadow 不能真排唤醒');
    assert.equal(Number(st.answerWake?.count || 0), 0, 'shadow 不能写 live 计数');
    const file = path.join(h.temp, 'state', 'answer-wake.jsonl');
    assert.ok(fs.existsSync(file), 'shadow 应写 state/answer-wake.jsonl');
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const row = rows.find((r) => r.action === 'judge');
    assert.ok(row, '要有判断记录');
    assert.equal(row.mode, 'shadow');
    assert.equal(row.isAnswer, true);
    assert.equal(row.confidence, 0.92);
    assert.equal(row.scheduled, false);
    assert.equal(row.text, '管理员网名');
  } finally { await h.close(); }
});

await test('B2 live：inbox 消息被判断为「在回答她」→ 排 answer 唤醒（每天/每问 1 次）', async () => {
  const h = await bridgeHarness({ config: { socialV2: { wake: { recommendedProbability: 0, batchWindowMs: 60000, answerWake: { enabled: 'live' } } } } });
  try {
    h.setMode('reserved2');
    const st = seedSelfMessage(h, GROUP_KEY, '阿福是谁（', 2 * 60 * 1000);
    silenceWakeTriggers(st);
    h.saveSocialV2State();
    h.setDeepJudgeForTest(judgeAnswer());
    await h.handleIncoming('group', '456', groupEvent(777, '管理员网名'), h.cfg);
    await h.flushAnswerWake();
    assert.equal(st.pendingWakeReason, 'answer', 'live 命中应排 answer 唤醒');
    assert.ok(st.pendingWakeTimer, '要有待投递的唤醒 timer');
    assert.equal(Number(st.answerWake?.count || 0), 1, '记一次 answer 唤醒');
    // 记账必须落盘（否则重启后同一天还能再叫一次；echoWake 踩过同款坑）。
    const persisted = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'social-v2.json'), 'utf8'));
    assert.equal(persisted.conversations[GROUP_KEY].answerWake?.count, 1, 'answerWake 记账要跨重启保留');
    assert.equal(persisted.conversations[GROUP_KEY].answerWake?.day, st.answerWake.day);
    const rows = fs.readFileSync(path.join(h.temp, 'state', 'answer-wake.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const row = rows.find((r) => r.action === 'judge');
    assert.equal(row.scheduled, true);
    assert.equal(row.mode, 'live');
    // 同一问题的第二条回复：不再连环叫醒（每问/每天 1 次）
    await h.handleIncoming('group', '456', groupEvent(778, '就是管理员的网名啊'), h.cfg);
    await h.flushAnswerWake();
    const rows2 = fs.readFileSync(path.join(h.temp, 'state', 'answer-wake.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(rows2.filter((r) => r.action === 'judge').length, rows.filter((r) => r.action === 'judge').length, '同一问题不能连环判断/唤醒');
  } finally { await h.close(); }
});

await test('B3 live：判断不是回答 → 不唤醒，只记录', async () => {
  const h = await bridgeHarness({ config: { socialV2: { wake: { recommendedProbability: 0, batchWindowMs: 60000, answerWake: { enabled: 'live' } } } } });
  try {
    h.setMode('reserved2');
    const st = seedSelfMessage(h, GROUP_KEY, '今天好热（', 2 * 60 * 1000);
    silenceWakeTriggers(st);
    h.saveSocialV2State();
    h.setDeepJudgeForTest(async () => ({ ok: true, parsed: { isAnswer: false, confidence: 0.9, reason: '别人之间的闲聊' }, usage: {} }));
    await h.handleIncoming('group', '456', groupEvent(777, '是啊热死了'), h.cfg);
    await h.flushAnswerWake();
    assert.equal(st.pendingWakeTimer, null, '不是回答就不能叫醒');
    assert.equal(Number(st.answerWake?.count || 0), 0);
  } finally { await h.close(); }
});

await test('B4 live：置信度不够 → 不唤醒（fail-safe，不硬凑）', async () => {
  const h = await bridgeHarness({ config: { socialV2: { wake: { recommendedProbability: 0, batchWindowMs: 60000, answerWake: { enabled: 'live' } } } } });
  try {
    h.setMode('reserved2');
    const st = seedSelfMessage(h, GROUP_KEY, '阿福是谁（', 2 * 60 * 1000);
    silenceWakeTriggers(st);
    h.saveSocialV2State();
    h.setDeepJudgeForTest(async () => ({ ok: true, parsed: { isAnswer: true, confidence: 0.3, reason: '像是在回答' }, usage: {} }));
    await h.handleIncoming('group', '456', groupEvent(777, '管理员网名'), h.cfg);
    await h.flushAnswerWake();
    assert.equal(st.pendingWakeTimer, null);
    assert.equal(Number(st.answerWake?.count || 0), 0);
  } finally { await h.close(); }
});

await test('B5 live：answer 唤醒真的投递出「有人接你话了」提示词（不是 replyCheck 文案）', async () => {
  const h = await bridgeHarness({ config: { socialV2: { wake: { recommendedProbability: 0, batchWindowMs: 1000, answerWake: { enabled: 'live' } } } } });
  try {
    h.setMode('reserved2');
    const st = seedSelfMessage(h, GROUP_KEY, '阿福是谁（', 2 * 60 * 1000);
    silenceWakeTriggers(st);
    h.saveSocialV2State();
    h.setDeepJudgeForTest(judgeAnswer());
    await h.handleIncoming('group', '456', groupEvent(777, '管理员网名'), h.cfg);
    await h.flushAnswerWake();
    assert.equal(st.pendingWakeReason, 'answer');
    await new Promise((resolve) => setTimeout(resolve, 2200)); // 等 batchWindow(1s) 投递
    const promptText = h.calls.prompts.map((p) => JSON.stringify(p)).join('\n');
    assert.ok(promptText.includes('有人接你话了'), 'answer 唤醒应带专门的提示词');
    assert.ok(!promptText.includes('【回复检查】'), '不能退化成普通回复检查文案');
  } finally { await h.close(); }
});

// ════════════════════════════════════════════════════════════════════════════
// C：发送前「不认得的名字/实体/旧事」→ 查长期记忆（shadow 只记录；live hold）
// ════════════════════════════════════════════════════════════════════════════
function lookupJudge(calls = []) {
  return async ({ system, user }) => {
    calls.push({ system, user });
    if (String(system).includes('旧记忆核对器')) {
      return {
        ok: true,
        parsed: { hasEvidence: true, confidence: 0.9, summary: '阿福 是管理员以前的网名', refs: [{ index: 1, source: 'archive' }], reason: '记忆里有原话' },
        usage: { total_tokens: 20 },
      };
    }
    return {
      ok: true,
      parsed: { needLookup: true, confidence: 0.88, queries: [{ q: '阿福', source: 'memory' }], reason: '她不认识 阿福 这个称呼' },
      usage: { total_tokens: 30 },
    };
  };
}

await test('C1 shadow：needLookup 命中会查长期记忆库，结果写 presend-check.jsonl（不拦不改）', async () => {
  const h = await bridgeHarness({});
  try {
    h.setMode('reserved2');
    writeMemoryFixture(h, [FUFU_RECORD]);
    const st = h.getSocialV2State(GROUP_KEY);
    const calls = [];
    h.setDeepJudgeForTest(lookupJudge(calls));
    const result = await h.presendLookupCheck(GROUP_KEY, ['阿福是谁（'], { mode: 'shadow' });
    assert.equal(result.needLookup, true);
    assert.equal(JSON.stringify(result.queries.map((q) => q.q)), JSON.stringify(['阿福']), 'query 必须是实体/主题，不是整句');
    assert.ok(result.hits.length >= 1, `应查到长期记忆；hits=${JSON.stringify(result.hits)}`);
    assert.match(result.hits[0].text, /阿福/, '查到的证据里应有这个实体');
    assert.equal(result.hasEvidence, true);
    assert.equal(result.holdMessage, '', 'shadow 不得 hold');
    assert.equal(result.applied, false);
    // 两轮：①判断要不要查 ②判断旧记忆算不算证据
    assert.equal(calls.length, 2);
    assert.match(calls[1].user, /阿福/, '第二轮应把查到的旧记忆交给 LLM 判断');
    const file = path.join(h.temp, 'state', 'presend-check.jsonl');
    assert.ok(fs.existsSync(file), 'shadow 应写 state/presend-check.jsonl');
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const row = rows.find((r) => r.source === 'presend-lookup');
    assert.ok(row, '要有 lookup 记录行');
    assert.equal(row.mode, 'shadow');
    assert.equal(row.draft[0], '阿福是谁（');
    assert.equal(row.needLookup, true);
    assert.equal(row.queries[0].q, '阿福');
    assert.equal(row.evidenceCount, 1);
    assert.equal(row.lookupSummary, '阿福 是管理员以前的网名');
    assert.equal(row.hasEvidence, true);
    assert.equal(row.applied, false, 'shadow 不能改变发送');
    assert.equal(st.pendingWakeTimer, null);
  } finally { await h.close(); }
});

await test('C2 shadow：判断不需要查 → 不检索、不改发送，但仍留下判断记录', async () => {
  const h = await bridgeHarness({});
  try {
    h.setMode('reserved2');
    h.setDeepJudgeForTest(async () => ({ ok: true, parsed: { needLookup: false, confidence: 0.9, queries: [], reason: '普通闲聊' }, usage: {} }));
    const result = await h.presendLookupCheck(GROUP_KEY, ['哈哈哈'], { mode: 'shadow' });
    assert.equal(result.needLookup, false);
    assert.equal(result.hits.length, 0, '判断不需要查时不能检索');
    const rows = fs.readFileSync(path.join(h.temp, 'state', 'presend-check.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const row = rows.find((r) => r.source === 'presend-lookup');
    assert.equal(row.needLookup, false);
    assert.equal(row.evidenceCount, 0);
  } finally { await h.close(); }
});

await test('C3 live：查到证据 → 走现有 revise/hold 通道退回让她重写（不发 QQ）', async () => {
  const h = await bridgeHarness({ config: { languageCore: { presendLookup: { enabled: 'live' } } } });
  try {
    h.setMode('reserved2');
    writeMemoryFixture(h, [FUFU_RECORD]);
    const st = h.getSocialV2State(GROUP_KEY);
    h.setDeepJudgeForTest(lookupJudge());
    const result = await httpJson(h, GROUP_KEY, 'send-message', { messages: ['阿福是谁（'] }, st);
    assert.equal(result.status, 200);
    assert.equal(result.data.ok, false, `应被 hold：${JSON.stringify(result.data).slice(0, 200)}`);
    assert.equal(result.data.hold, true);
    assert.equal(result.data.action, 'revise');
    assert.match(result.data.error, /阿福/, 'hold 信息里应带查到的旧记忆');
    assert.equal(sendGroupCalls(h).length, 0, 'live hold 后不能发出去');
    const rows = fs.readFileSync(path.join(h.temp, 'state', 'presend-check.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const row = rows.find((r) => r.source === 'presend-lookup');
    assert.equal(row.mode, 'live');
    assert.equal(row.applied, true);
  } finally { await h.close(); }
});

await test('C4 live：needLookup 但查不到证据 → fail-open 照常发送', async () => {
  const h = await bridgeHarness({ config: { languageCore: { presendLookup: { enabled: 'live' } } } });
  try {
    h.setMode('reserved2');
    writeMemoryFixture(h, []); // 空记忆库
    const st = h.getSocialV2State(GROUP_KEY);
    h.setDeepJudgeForTest(async ({ system }) => {
      if (String(system).includes('旧记忆核对器')) return { ok: true, parsed: { hasEvidence: false, confidence: 0.8, summary: '', refs: [] }, usage: {} };
      return { ok: true, parsed: { needLookup: true, confidence: 0.88, queries: [{ q: '阿福', source: 'memory' }], reason: '不认识' }, usage: {} };
    });
    const result = await httpJson(h, GROUP_KEY, 'send-message', { messages: ['阿福是谁（'] }, st);
    assert.equal(result.status, 200);
    assert.equal(result.data.ok, true, `查不到证据应放行：${JSON.stringify(result.data).slice(0, 200)}`);
    assert.equal(sendGroupCalls(h).length, 1, 'fail-open 应照常发送');
  } finally { await h.close(); }
});

await test('C5 源码闸：没有针对名字/疑问词的关键词表（判断全在 LLM / 检索全在实体查询）', async () => {
  // 允许注释里出现事故原句；禁止代码里按「阿福/名字/是谁」这类词做包含/正则匹配。
  assert.doesNotMatch(BRIDGE_SRC, /includes\s*\(\s*['"](?:阿福|名字|是谁|网名)['"]/i, '不能有 阿福/名字/是谁 的关键词表匹配');
  assert.doesNotMatch(BRIDGE_SRC, /\.test\s*\(\s*['"](?:阿福|名字|是谁|网名)['"]/i, '不能有关键词正则匹配');
  // A 的保留判断同样不许用关键词（A2 已从函数体层面断言，这里再从源码层钉一遍）。
  assert.doesNotMatch(BRIDGE_SRC, /replyCheckSurvivesClose[\s\S]{0,800}\.test\s*\(/, 'A 的实现不能靠正则判断');
  // 文本观察接线 P0：模块级函数不能用 main() 闭包里的 getSocialV2State，必须走 socialV2StateAccessor。
  const collIdx = BRIDGE_SRC.indexOf('function collectTextObservationsFor');
  assert.ok(collIdx >= 0, 'collectTextObservationsFor 必须存在');
  const collBody = BRIDGE_SRC.slice(collIdx, collIdx + 1400);
  assert.match(collBody, /socialV2StateAccessor/, 'collect 必须走 socialV2StateAccessor');
  assert.doesNotMatch(collBody, /getSocialV2State\s*\(/, 'collect 不能直接调闭包里的 getSocialV2State');
  // B/C 的默认值必须是 off（显式开才生效）。
  const h = await bridgeHarness({});
  try {
    assert.equal(h.answerWakeConfig().enabled, 'off', 'answerWake 默认必须 off（显式开才生效）');
    assert.equal(h.presendLookupConfig().enabled, 'off', 'presendLookup 默认必须 off（显式开才生效）');
  } finally { await h.close(); }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
