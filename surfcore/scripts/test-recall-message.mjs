// 「撤回自己刚发出的消息」回归测试（2026-12-08 管理员需求）。
//
// 覆盖（对应需求验收点）：
//   R1 登记纯函数：id 归一化 / 文本截断 / 500 条上界 / 同 id 去重 / 坏行降级 / recalledAt / 时间窗判定；
//   R2 记录 id：真实 bridge.js 发送链路（VM 夹具 + 假 OneBot HTTP）把 message_id 写进
//      state/sent-message-ids.jsonl，且发送端点把 messageIds 回给模型；
//   R3 只撤自己：跨 key / 令牌不属于该会话 / 未知 id 一律 403，且不会真的调 delete_msg；
//   R4 时间窗：默认 2 分钟；超窗 403；config.socialV2.recall.windowMs 可调（窗口内仍可撤）；
//   R5 OneBot 失败：delete_msg 返回失败 → 500 + 可读错误，登记表不打 recalledAt；
//   R6 成功标记：200 + recalledAt 落盘；同一条重复撤回 400；
//   R7 无 token / 模式不对 / 功能关闭 / messageId 非法：全部拒绝；
//   R8 图片发送路径同样登记 kind='image'；
//   R9 MCP 静态注册：qq_recall_message 存在，描述含「只撤自己」，参数含 messageId/key/token。
//
// 全部离线：VM 夹具桥接 + 假 OneBot HTTP（fetch 桩）+ 临时目录；不发真 QQ、不连 DSH、不用真令牌。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import {
  DEFAULT_RECALL_WINDOW_MS, SENT_MESSAGE_IDS_FILE, SENT_MESSAGE_IDS_MAX,
  findSentMessage, markSentMessageRecalled, normalizeMessageId, normalizeRecallWindowMs,
  readSentMessages, recallEligibility, recordSentMessageId, sanitizeSentText, sentMessageIdsPath,
} from '../src/sent-message-ids.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE_TOKEN = 'fixture-console-token';
// 1×1 PNG（和 audit-bridge-harness 里的夹具一致；只用于验证图片路径登记 kind）。
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=', 'base64');

let failures = 0;
async function test(name, run) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failures += 1; console.error(`FAIL ${name} —`, error?.stack ?? error); }
}

/** 读登记表原始行（临时目录 fixture）。 */
function readRows(stateDir) {
  try {
    return fs.readFileSync(sentMessageIdsPath(stateDir), 'utf8')
      .split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
}

/**
 * 假 OneBot HTTP 网关：只实现本测试用到的两个动作。
 *   · send_group_msg / send_private_msg → 递增 message_id；
 *   · delete_msg → 可配置成功/失败（默认失败文案模拟「已过窗口」）。
 * 同时记录调用（含 Authorization 头）供断言。
 */
function createGateway({ deleteResult = 'ok' } = {}) {
  const calls = { send: [], delete: [], deleteAuth: [], all: [] };
  let nextMessageId = 900000;
  const fetchImpl = async (url, init = {}) => {
    const action = String(url).split('/').pop();
    let body = {};
    try { body = JSON.parse(init.body ?? '{}'); } catch {}
    calls.all.push({ action, url: String(url), body });
    if (action === 'send_group_msg' || action === 'send_private_msg') {
      nextMessageId += 1;
      calls.send.push({ action, body, messageId: nextMessageId });
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: nextMessageId } }) };
    }
    if (action === 'delete_msg') {
      calls.delete.push(body);
      calls.deleteAuth.push(String(init.headers?.authorization ?? ''));
      if (deleteResult === 'ok') {
        return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: null }) };
      }
      return { ok: true, status: 200, json: async () => ({ status: 'failed', retcode: 100, wording: '消息不存在或不可撤回' }) };
    }
    // 其它动作一律回成功（少一个桩会让整条发送链路报奇怪的错）。
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: nextMessageId } }) };
  };
  return { fetch: fetchImpl, calls };
}

function call(port, pathname, { method = 'GET', headers = {}, body, token } = {}) {
  const h = { 'content-type': 'application/json', 'x-console-token': CONSOLE_TOKEN, ...headers };
  if (token) h['x-agent-token'] = token;
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: h }, (response) => {
      let data = '';
      response.on('data', (chunk) => { data += chunk; });
      response.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: response.statusCode, json, body: data });
      });
    });
    request.on('error', reject);
    request.setTimeout(15000, () => request.destroy(new Error('request hung')));
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function withServer(h, run) {
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  try { await run(server.address().port); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

/** 起一个 reserved2 + 假网关的桥接夹具。 */
async function makeBridge({ gateway = createGateway(), config = {} } = {}) {
  const h = await bridgeHarness({
    config: {
      snowluma: { accessToken: 'fixture-snowluma-token' },
      socialV2: { fishtalk: { enabled: false }, ...(config.socialV2 ?? {}) },
      ...(config ?? {}),
    },
    globals: { fetch: gateway.fetch },
  });
  h.setMode('reserved2');
  return { h, gateway, stateDir: path.join(h.temp, 'state') };
}

// ── R1. 登记纯函数 ──────────────────────────────────────────────────────────
await test('R1 登记纯函数：id/文本/500 上界/去重/坏行/recalledAt/时间窗', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-registry-'));
  try {
    // id 归一化：负数保留、去前导零、0/非整数/超长非法
    assert.equal(normalizeMessageId(9001), '9001');
    assert.equal(normalizeMessageId('-9001'), '-9001');
    assert.equal(normalizeMessageId('007'), '7');
    assert.equal(normalizeMessageId('0'), null);
    assert.equal(normalizeMessageId('-0'), null);
    assert.equal(normalizeMessageId('abc'), null);
    assert.equal(normalizeMessageId('123456789012345678901'), null, '超过 20 位不接受');
    assert.equal(normalizeMessageId(undefined), null);

    // 文本：压成单行 + 40 码点截断（不切开代理对）
    assert.equal(sanitizeSentText('  你好\n 世界  '), '你好 世界');
    const emojiText = '😀'.repeat(50);
    assert.equal(Array.from(sanitizeSentText(emojiText)).length, 40);
    assert.ok(!/[\uD800-\uDBFF]$/.test(sanitizeSentText(emojiText)), '不能把代理对切一半');

    // 记录 + 反查
    assert.equal(recordSentMessageId({ stateDir: dir, id: 9001, key: 'group:456', text: '说错的话', kind: 'text', at: 1700000000000 }), true);
    const rec = findSentMessage(dir, '9001');
    assert.ok(rec, '应能按字符串 id 反查到');
    assert.deepEqual(
      { id: rec.id, key: rec.key, at: rec.at, text: rec.text, kind: rec.kind },
      { id: '9001', key: 'group:456', at: 1700000000000, text: '说错的话', kind: 'text' }
    );
    assert.equal(findSentMessage(dir, '999999'), null);

    // 非法参数不落盘
    assert.equal(recordSentMessageId({ stateDir: dir, id: 'abc', key: 'group:456', text: 'x' }), false);
    assert.equal(recordSentMessageId({ stateDir: dir, id: 9002, key: '', text: 'x' }), false);
    assert.equal(findSentMessage(dir, '9002'), null);

    // kind 非法回落 text；同 id 去重（以最新一次为准）
    assert.equal(recordSentMessageId({ stateDir: dir, id: 9002, key: 'group:456', text: 'kind 测试', kind: 'weird' }), true);
    assert.equal(findSentMessage(dir, '9002').kind, 'text');
    assert.equal(recordSentMessageId({ stateDir: dir, id: 9001, key: 'group:456', text: '改过的话', kind: 'text' }), true);
    assert.equal(readRows(dir).filter((r) => r.id === '9001').length, 1);

    // 500 条上界：最旧记录被淘汰
    for (let i = 0; i < SENT_MESSAGE_IDS_MAX + 20; i += 1) {
      recordSentMessageId({ stateDir: dir, id: 100000 + i, key: 'group:456', text: `第 ${i} 条` });
    }
    const capped = readRows(dir);
    assert.equal(capped.length, SENT_MESSAGE_IDS_MAX);
    assert.equal(capped.at(-1).text, `第 ${SENT_MESSAGE_IDS_MAX + 19} 条`);
    assert.ok(!capped.some((r) => r.id === '9001'), '最旧记录应被淘汰');

    // 坏行 / 缺字段行降级跳过，不影响正常记录
    fs.appendFileSync(sentMessageIdsPath(dir), 'not-json\n{"id":"abc","key":"group:456"}\n{"id":"1"}\n');
    assert.equal(readSentMessages(dir).length, SENT_MESSAGE_IDS_MAX, '坏行/缺字段行必须被跳过');
    assert.deepEqual(findSentMessage(path.join(dir, 'no-such-dir'), '1'), null, '读失败要静默返回 null');

    // recalledAt：只改目标行，历史保留
    const lastId = String(100000 + SENT_MESSAGE_IDS_MAX + 19);
    assert.equal(markSentMessageRecalled(dir, lastId, 1700000009999), true);
    const marked = findSentMessage(dir, lastId);
    assert.equal(marked.recalledAt, 1700000009999);
    assert.equal(marked.text, capped.at(-1).text);
    assert.equal(markSentMessageRecalled(dir, 'no-such-id'), false);

    // 时间窗归一化 + 判定
    assert.equal(normalizeRecallWindowMs(undefined), DEFAULT_RECALL_WINDOW_MS);
    assert.equal(normalizeRecallWindowMs(0), DEFAULT_RECALL_WINDOW_MS);
    assert.equal(normalizeRecallWindowMs(-5), DEFAULT_RECALL_WINDOW_MS);
    assert.equal(normalizeRecallWindowMs('60000'), 60000);
    assert.equal(normalizeRecallWindowMs(30 * 24 * 3600 * 1000), 24 * 3600 * 1000, '上限 24h');
    const now = 1700000000000;
    assert.equal(recallEligibility({ id: '1', key: 'group:456', at: now - 1000 }, { now, windowMs: 120000 }).ok, true);
    assert.equal(recallEligibility({ id: '1', key: 'group:456', at: now - 130000 }, { now, windowMs: 120000 }).code, 'window_expired');
    assert.equal(recallEligibility({ id: '1', key: 'group:456', at: now - 1000, recalledAt: now }, { now }).code, 'already_recalled');
    assert.equal(recallEligibility({ id: '1', key: 'group:456', at: 'bad' }, { now }).code, 'bad_record');
    assert.equal(recallEligibility(null, { now }).code, 'not_found');
    assert.equal(recallEligibility({ id: '1', key: 'group:456', at: now - 500 }, { now, windowMs: 1000 }).remainingMs, 500);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── R2. 真实发送链路记录 message_id + 端点回 messageIds ─────────────────────
await test('R2 发送端点回 messageIds，并写进 state/sent-message-ids.jsonl', async () => {
  const gateway = createGateway();
  const { h, stateDir } = await makeBridge({ gateway });
  try {
    const st = h.getSocialV2State('group:456');
    await withServer(h, async (port) => {
      assert.equal(readRows(stateDir).length, 0, '还没发送时登记表应为空');
      const res = await call(port, '/api/socialV2/send-message', {
        method: 'POST',
        token: st.agentToken,
        body: { key: 'group:456', messages: ['你好', '第二句'], gapMode: 'fixed', gapMs: 0 },
      });
      assert.equal(res.status, 200, `发送应成功：${res.body}`);
      assert.equal(res.json?.sent, 2);
      assert.equal(res.json?.messageIds?.length, 2, '发送响应必须把 messageIds 回给模型');
      const rows = readRows(stateDir);
      assert.equal(rows.length, 2, '两条都要登记');
      assert.equal(rows[0].id, String(res.json.messageIds[0]));
      assert.equal(rows[1].id, String(res.json.messageIds[1]));
      assert.equal(rows[0].key, 'group:456');
      assert.equal(rows[0].kind, 'text');
      assert.equal(rows[0].text, '你好');
      assert.equal(rows[1].text, '第二句');
      assert.ok(Date.now() - rows[0].at < 60_000, 'at 应是当前时间');
      // 她自己也要能看到刚发那条的 id（qq_get_my_recent_messages 的数据源），否则 2 分钟内想撤也找不到 id。
      const recent = await call(port, `/api/socialV2/my-recent?key=${encodeURIComponent('group:456')}&limit=10`, {
        headers: { 'x-agent-token': st.agentToken },
      });
      assert.equal(recent.status, 200, `my-recent 应成功：${recent.body}`);
      const mine = (recent.json?.messages ?? []).filter((m) => m.isSelf);
      assert.ok(mine.some((m) => String(m.messageId) === String(res.json.messageIds[0])), '自己最近消息里应带刚发出的 messageId');
    });
  } finally { await h.close(); }
});

// ── R3. 成功撤回 + recalledAt + Bearer 头 + 重复撤回 ─────────────────────────
await test('R3 撤回成功：200、delete_msg 带 Bearer、登记表打 recalledAt、重复撤回 400', async () => {
  const gateway = createGateway();
  const { h, stateDir } = await makeBridge({ gateway });
  try {
    const st = h.getSocialV2State('group:456');
    recordSentMessageId({ stateDir, id: 777001, key: 'group:456', text: '说错的话', kind: 'text', at: Date.now() });
    await withServer(h, async (port) => {
      const res = await call(port, '/api/socialV2/recall-message', {
        method: 'POST', token: st.agentToken, body: { messageId: 777001, key: 'group:456' },
      });
      assert.equal(res.status, 200, `撤回应成功：${res.body}`);
      assert.equal(res.json?.recalled, true);
      assert.equal(res.json?.marked, true);
      assert.equal(res.json?.key, 'group:456');
      assert.equal(res.json?.text, '说错的话');
      assert.equal(gateway.calls.delete.length, 1, '必须真的调 delete_msg');
      assert.equal(gateway.calls.delete[0].message_id, 777001);
      assert.equal(gateway.calls.deleteAuth[0], 'Bearer fixture-snowluma-token', 'delete_msg 要带 OneBot Bearer');  // release-audit: allow（测试夹具里的假密钥/假令牌，非真实凭据）
      assert.ok(findSentMessage(stateDir, '777001').recalledAt > 0, '登记表要打 recalledAt');
      // 同一段音频/消息不写空转：重复撤回必须拒绝
      const again = await call(port, '/api/socialV2/recall-message', {
        method: 'POST', token: st.agentToken, body: { messageId: 777001, key: 'group:456' },
      });
      assert.equal(again.status, 400, `重复撤回应 400：${again.body}`);
      assert.match(String(again.json?.error ?? ''), /撤回过了/, '错误文案要可读');
      assert.equal(gateway.calls.delete.length, 1, '重复撤回不能再次调 delete_msg');
    });
  } finally { await h.close(); }
});

// ── R4. 只撤自己：未知 id / 跨 key / 令牌不属于该会话 ───────────────────────
await test('R4 只撤自己：未知 id、跨 key、令牌不匹配一律 403 且不调 delete_msg', async () => {
  const gateway = createGateway();
  const { h, stateDir } = await makeBridge({ gateway });
  try {
    const groupSt = h.getSocialV2State('group:456');
    const pvSt = h.getSocialV2State('private:123');
    // 别人的消息 id 根本不在登记表里
    recordSentMessageId({ stateDir, id: 600001, key: 'private:123', text: '私聊里的话', kind: 'text', at: Date.now() });
    await withServer(h, async (port) => {
      // 未知 id（可能来自别人）：403
      const unknown = await call(port, '/api/socialV2/recall-message', {
        method: 'POST', token: groupSt.agentToken, body: { messageId: 424242, key: 'group:456' },
      });
      assert.equal(unknown.status, 403, `未知 id 应 403：${unknown.body}`);
      assert.match(String(unknown.json?.error ?? ''), /没有找到|别人的消息/, '要说明只能撤自己发过的');

      // 跨 key：body 说 group:456，记录其实在 private:123
      const cross = await call(port, '/api/socialV2/recall-message', {
        method: 'POST', token: groupSt.agentToken, body: { messageId: 600001, key: 'group:456' },
      });
      assert.equal(cross.status, 403, `跨 key 应 403：${cross.body}`);
      assert.match(String(cross.json?.error ?? ''), /不属于当前会话/, '要明确拒绝跨会话');

      // 令牌归属：拿私聊令牌撤私聊消息但 body 说 group（跨会话），仍拒绝
      const wrongToken = await call(port, '/api/socialV2/recall-message', {
        method: 'POST', token: pvSt.agentToken, body: { messageId: 600001, key: 'group:456' },
      });
      assert.equal(wrongToken.status, 403, `令牌/会话不匹配应 403：${wrongToken.body}`);
      assert.equal(gateway.calls.delete.length, 0, '被拒绝的撤回一条都不能真发 delete_msg');
    });
  } finally { await h.close(); }
});

// ── R5. 时间窗：默认 2 分钟 / config 可调 ──────────────────────────────────
await test('R5 时间窗：默认 120s 超窗拒绝；config 改小后窗口内仍可撤、超窗拒绝', async () => {
  // 默认窗口：2 分钟前的消息
  let gateway = createGateway();
  let { h, stateDir } = await makeBridge({ gateway });
  try {
    const st = h.getSocialV2State('group:456');
    recordSentMessageId({ stateDir, id: 500001, key: 'group:456', text: '两分钟前的', kind: 'text', at: Date.now() - 3 * 60 * 1000 });
    await withServer(h, async (port) => {
      const res = await call(port, '/api/socialV2/recall-message', {
        method: 'POST', token: st.agentToken, body: { messageId: 500001, key: 'group:456' },
      });
      assert.equal(res.status, 403, `超窗应 403：${res.body}`);
      assert.match(String(res.json?.error ?? ''), /撤回时间窗|2 分钟|超出/, '要提示时间窗');
      assert.equal(gateway.calls.delete.length, 0, '超窗不得调 delete_msg');
    });
  } finally { await h.close(); }

  // 自定义窗口：1 秒
  gateway = createGateway();
  ({ h, stateDir } = await makeBridge({ gateway, config: { socialV2: { recall: { windowMs: 1000 } } } }));
  try {
    const st = h.getSocialV2State('group:456');
    recordSentMessageId({ stateDir, id: 500002, key: 'group:456', text: '刚发的', kind: 'text', at: Date.now() - 200 });
    recordSentMessageId({ stateDir, id: 500003, key: 'group:456', text: '发了两秒', kind: 'text', at: Date.now() - 3000 });
    await withServer(h, async (port) => {
      const expired = await call(port, '/api/socialV2/recall-message', {
        method: 'POST', token: st.agentToken, body: { messageId: 500003, key: 'group:456' },
      });
      assert.equal(expired.status, 403, `自定义 1s 窗口下 3s 前应拒绝：${expired.body}`);
      assert.match(String(expired.json?.error ?? ''), /1 秒|超出/, '提示要用配置的窗口秒数');
      const ok = await call(port, '/api/socialV2/recall-message', {
        method: 'POST', token: st.agentToken, body: { messageId: 500002, key: 'group:456' },
      });
      assert.equal(ok.status, 200, `窗口内应可撤：${ok.body}`);
      assert.equal(gateway.calls.delete.length, 1);
      assert.equal(gateway.calls.delete[0].message_id, 500002);
    });
  } finally { await h.close(); }
});

// ── R6. OneBot 失败：原样报错、不打 recalledAt ─────────────────────────────
await test('R6 OneBot 失败：500 + 可读错误，登记表不标 recalledAt（可重试）', async () => {
  const gateway = createGateway({ deleteResult: 'fail' });
  const { h, stateDir } = await makeBridge({ gateway });
  try {
    const st = h.getSocialV2State('group:456');
    recordSentMessageId({ stateDir, id: 400001, key: 'group:456', text: '失败的撤回', kind: 'text', at: Date.now() });
    await withServer(h, async (port) => {
      const res = await call(port, '/api/socialV2/recall-message', {
        method: 'POST', token: st.agentToken, body: { messageId: 400001, key: 'group:456' },
      });
      assert.equal(res.status, 500, `网关拒绝应 500：${res.body}`);
      assert.match(String(res.json?.error ?? ''), /delete_msg|不可撤回/, '要原样带出网关错误');
      assert.equal(findSentMessage(stateDir, '400001').recalledAt, undefined, '失败不能标记已撤回（否则没法重试）');
      assert.equal(gateway.calls.delete.length, 1);
    });
  } finally { await h.close(); }
});

// ── R7. 鉴权/开关：无 token、令牌错、模式不对、功能关闭、messageId 非法 ──────
await test('R7 无 token / 令牌错 / 模式不对 / 功能关闭 / messageId 非法都被拒绝', async () => {
  const gateway = createGateway();
  const { h, stateDir } = await makeBridge({ gateway });
  try {
    const st = h.getSocialV2State('group:456');
    recordSentMessageId({ stateDir, id: 300001, key: 'group:456', text: '待撤', kind: 'text', at: Date.now() });
    await withServer(h, async (port) => {
      const noToken = await call(port, '/api/socialV2/recall-message', {
        method: 'POST', body: { messageId: 300001, key: 'group:456' },
      });
      assert.equal(noToken.status, 403, `无 token 应 403：${noToken.body}`);
      assert.match(String(noToken.json?.error ?? ''), /agent token/, '要明确说缺会话令牌');

      const badToken = await call(port, '/api/socialV2/recall-message', {
        method: 'POST', token: 'not-a-real-token', body: { messageId: 300001, key: 'group:456' },
      });
      assert.equal(badToken.status, 403, `令牌错应 403：${badToken.body}`);

      const badId = await call(port, '/api/socialV2/recall-message', {
        method: 'POST', token: st.agentToken, body: { messageId: 'abc', key: 'group:456' },
      });
      assert.equal(badId.status, 400, `messageId 非法应 400：${badId.body}`);
      assert.match(String(badId.json?.error ?? ''), /messageId/, '要说明 messageId 格式');

      h.setMode('chat');
      const wrongMode = await call(port, '/api/socialV2/recall-message', {
        method: 'POST', token: st.agentToken, body: { messageId: 300001, key: 'group:456' },
      });
      assert.equal(wrongMode.status, 403, `非 reserved2 应 403：${wrongMode.body}`);
      assert.match(String(wrongMode.json?.error ?? ''), /reserved2/, '要说明仅 reserved2');
      assert.equal(gateway.calls.delete.length, 0);
    });
  } finally { await h.close(); }

  // 功能关闭：enabled=false
  const offGateway = createGateway();
  const off = await makeBridge({ gateway: offGateway, config: { socialV2: { recall: { enabled: false } } } });
  try {
    const st = off.h.getSocialV2State('group:456');
    recordSentMessageId({ stateDir: off.stateDir, id: 300002, key: 'group:456', text: '关掉之后', kind: 'text', at: Date.now() });
    await withServer(off.h, async (port) => {
      const res = await call(port, '/api/socialV2/recall-message', {
        method: 'POST', token: st.agentToken, body: { messageId: 300002, key: 'group:456' },
      });
      assert.equal(res.status, 403);
      assert.match(String(res.json?.error ?? ''), /已关闭/, '要说明功能被关闭');
      assert.equal(offGateway.calls.delete.length, 0);
    });
  } finally { await off.h.close(); }
});

// ── R8. 图片路径也登记 kind='image' ────────────────────────────────────────
await test("R8 图片发送路径登记 kind='image'（撤回覆盖到图片）", async () => {
  const gateway = createGateway();
  const { h, stateDir } = await makeBridge({ gateway });
  try {
    const st = h.getSocialV2State('group:456');
    await withServer(h, async (port) => {
      const res = await call(port, '/api/socialV2/send-image', {
        method: 'POST',
        token: st.agentToken,
        body: { key: 'group:456', source: `data:image/png;base64,${PNG_1X1.toString('base64')}`, message: '发错的图' },
      });
      // 图片链路的假网关（send_group_msg 分支）会回 message_id；若某个环节不通过也应给出可读错误
      assert.equal(res.status, 200, `图片发送应成功：${res.body}`);
      assert.ok(res.json?.messageId, '图片发送响应要带 messageId');
      const rows = readRows(stateDir).filter((r) => r.kind === 'image');
      assert.equal(rows.length, 1, '图片必须登记一条');
      assert.equal(rows[0].id, String(res.json.messageId));
      assert.equal(rows[0].key, 'group:456');
      assert.match(rows[0].text, /发错的图/, '登记文本应带图片说明');
    });
  } finally { await h.close(); }
});

// ── R9. MCP 静态注册 ────────────────────────────────────────────────────────
await test('R9 MCP qq_recall_message 已注册、描述含「只撤自己」、参数含 messageId/key/token', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'src/mcp-snowluma-safe.js')],
    cwd: ROOT,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'dsh-mcp-recall-probe', version: '0.0.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'qq_recall_message');
    assert.ok(tool, `qq_recall_message 应已注册（现有工具 ${tools.length} 个）`);
    assert.match(tool.name, /^[A-Za-z0-9_-]{1,64}$/, '要符合 DSH 工具名契约');
    const desc = String(tool.description ?? '');
    assert.ok(desc.includes('只撤自己'), '描述必须写清只撤自己');
    assert.match(desc, /2 分钟/, '描述必须提醒 QQ 一般只允许 2 分钟内撤回');
    assert.match(desc, /message id/i, '描述必须说明按 message id 撤');
    const props = tool.inputSchema?.properties ?? {};
    for (const key of ['messageId', 'key', 'token']) {
      assert.ok(props[key], `参数要有 ${key}`);
    }
    const required = tool.inputSchema?.required ?? [];
    for (const key of ['messageId', 'key', 'token']) {
      assert.ok(required.includes(key), `${key} 应为必填`);
    }
  } finally {
    try { await client.close(); } catch {}
    try { transport.close?.(); } catch {}
  }
});

// ── 汇总 ───────────────────────────────────────────────────────────────────
if (failures > 0) {
  console.error(`\nFAILED: ${failures} 组用例未通过`);
  process.exit(1);
}
console.log('\n全部撤回用例通过（覆盖：记录 id / 只撤自己 / 时间窗 / 未知 id / OneBot 失败 / recalledAt / 无 token / MCP 注册）');
