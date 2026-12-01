// 语言核心 · 发送前 hold 的 bridge 接线回归（真实发送端点 + 假 checker）：
//  · hold 必须回 HTTP 200（不 500），并且回滚端点预占的 sendTimes（否则 burst 8 条被 hold 后 60s 都 429）
//  · 放行时正常发送、额度正常消耗
import assert from 'node:assert/strict';
import http from 'node:http';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const CONSOLE = { 'x-console-token': 'fixture-console-token' };
function call(port, pathname, { method = 'GET', headers = {}, body, token } = {}) {
  const h = { 'content-type': 'application/json', ...CONSOLE, ...headers };
  if (token) h['x-agent-token'] = token;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: h }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, json, body: data });
      });
    });
    req.on('error', reject);
    req.requestTimeout = 15000;
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
async function withServer(h, run) {
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  try { await run(server.address().port); } finally { await new Promise((r) => server.close(r)); }
}

const h = await bridgeHarness();
let failures = 0;
try {
  h.setMode('reserved2');
  const key = 'group:456';
  const st = h.getSocialV2State(key);
  const fakeHold = { presendFactCheck: async () => ({ action: 'revise', wouldRevise: true, mode: 'live', kind: 'fact_question', confidence: 0.95, reason: '记忆里有答案', evidence: [{ date: '2026-11-16', text: '音箱已经接通' }] }) };
  const fakePass = { presendFactCheck: async () => ({ action: 'pass', wouldRevise: false, mode: 'live', evidence: [], tokens: 0, calls: 0 }) };

  await withServer(h, async (port) => {
    // ① hold：burst 2 条 → 200 + hold，sendTimes 不变
    h.setLanguagePrefetchForTest(fakeHold);
    const before = st.sendTimes.length;
    const res = await call(port, '/api/socialV2/send-burst', { method: 'POST', token: st.agentToken, body: { key, messages: ['a', 'b'] } });
    assert.equal(res.status, 200, `hold 应回 200，实际 ${res.status} ${res.body}`);
    assert.equal(res.json?.ok, false);
    assert.equal(res.json?.hold, true);
    assert.match(String(res.json?.error || ''), /开口前核对|记忆里有/);
    assert.equal(st.sendTimes.length, before, `hold 后必须回滚预占额度（before=${before} after=${st.sendTimes.length}）`);
    console.log('PASS hold → HTTP 200 且 sendTimes 回滚', before, '→', st.sendTimes.length);

    // ② 放行：同一端点正常发送，额度正常消耗
    h.setLanguagePrefetchForTest(fakePass);
    const before2 = st.sendTimes.length;
    const ok = await call(port, '/api/socialV2/send-message', { method: 'POST', token: st.agentToken, body: { key, messages: ['你好'] } });
    assert.equal(ok.status, 200, `放行应 200，实际 ${ok.status} ${ok.body}`);
    assert.equal(ok.json?.ok, true);
    assert.ok(ok.json?.sent >= 1, '应真的发出至少 1 条');
    assert.ok(st.sendTimes.length > before2, '放行后应正常消耗发送额度');
    console.log('PASS pass → 正常发送，sendTimes', before2, '→', st.sendTimes.length);
  });
} catch (error) {
  failures += 1;
  console.error('FAIL', error?.stack || error);
} finally {
  await h.close();
}
if (failures) process.exitCode = 1; else console.log('\n全部通过：hold 额度回滚 ✅');
