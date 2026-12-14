#!/usr/bin/env node
/**
 * scripts/test-notify-outbox.mjs
 * ------------------------------------------------------------------
 * 验证 notify-owner.sh 的安全补发（2026-12-14 审计 F3 整改）：
 *   1) 失败保留 / 成功删行 / 过期或坏行丢弃（不发送）并记日志
 *   2) 每次 limit、幂等（再跑不重复发）、补发前缀统一为「【助手】【补发】」
 *   3) flock 互斥：另一路补发在跑时跳过（不发、不删）
 *   4) 主消息失败仍写 outbox（不丢）；主消息成功后异步自动补发（不阻塞、失败不影响退出码）
 * 全部只写临时目录 + 本地 mock HTTP；不碰生产 state、不发真实 QQ。
 * 运行：node scripts/test-notify-outbox.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'notify-owner.sh');
const PY = '/opt/homebrew/bin/python3.12';
const TOKEN = 'test-snowluma-token';
const OWNER = '10001';

const cleanups = [];
const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function mkTmp(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `notify-outbox-${tag}-`));
  cleanups.push(dir);
  return dir;
}

function atStr(msAgo) {
  const d = new Date(Date.now() - msAgo);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeoutMs = 6000, stepMs = 40 } = {}) {
  const start = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - start > timeoutMs) return false;
    await sleep(stepMs);
  }
}

/** mock SnowLuma send_private_msg；mode: ok | fail | ok_then_fail */
function startMock() {
  const state = { calls: [], mode: 'ok' };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    let json = null;
    try { json = JSON.parse(body); } catch {}
    state.calls.push({ url: req.url, method: req.method, auth: req.headers.authorization, json });
    const fail = state.mode === 'fail' || (state.mode === 'ok_then_fail' && state.calls.length > 1);
    if (fail) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"status":"failed","retcode":1200}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"status":"ok","retcode":0,"data":{"message_id":1}}');
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({
      state,
      port: server.address().port,
      calls: () => state.calls,
      reset() { state.calls.length = 0; },
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}

function makeFixture(world, entries, { tag = 'fx', config = true } = {}) {
  const dir = mkTmp(tag);
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const configFile = path.join(dir, 'config.json');
  if (config) {
    fs.writeFileSync(configFile, JSON.stringify({ snowluma: { accessToken: TOKEN, httpUrl: `http://127.0.0.1:${world.port}` } }, null, 2));
  }
  const outbox = path.join(stateDir, 'assistant-outbox.jsonl');
  const log = path.join(stateDir, 'assistant-notify.log');
  if (entries.length) {
    fs.writeFileSync(outbox, entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n');
  }
  const env = {
    ...process.env,
    NOTIFY_STATE_DIR: stateDir,
    NOTIFY_CONFIG: configFile,
    NOTIFY_OWNER: OWNER,
    NOTIFY_HTTP_URL: `http://127.0.0.1:${world.port}`,
    NOTIFY_ALERT_SCRIPT: path.join(dir, 'no-such-alert.mjs'),   // 测试里不触发真实本地告警
    NOTIFY_NO_AUTOFLUSH: '1',
  };
  return { dir, stateDir, configFile, outbox, log, env };
}

// 注意：mock HTTP server 跑在本进程的事件循环里，不能用 spawnSync（会卡死事件循环 → 假超时）。
function runCmd(args, env) {
  return new Promise((resolve) => {
    const child = spawn('bash', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 30000);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ status: -1, stdout, stderr: stderr + String(e) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
  });
}
async function runFlush(fx, extra = []) {
  return runCmd([SCRIPT, '--flush-outbox', ...extra], fx.env);
}
async function runNotify(fx, text, extraEnv = {}) {
  return runCmd([SCRIPT, text], { ...fx.env, ...extraEnv });
}
function readEntries(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
function readLog(fx) {
  if (!fs.existsSync(fx.log)) return [];
  return fs.readFileSync(fx.log, 'utf8').split('\n').filter(Boolean);
}
function sentTexts(world, from = 0) {
  return world.calls().slice(from).map((c) => c.json?.message?.[0]?.data?.text ?? '');
}

// ════════════════════════════════════════════════════════════════════════
let world;

test('空/不存在的 outbox：直接成功、不发请求', async () => {
  world.reset();
  const fx = makeFixture(world, [], { tag: 'empty' });
  const r = await runFlush(fx);
  assert.equal(r.status, 0, `应退出 0：${r.stderr}`);
  assert.match(r.stdout, /outbox 空/);
  assert.equal(world.calls().length, 0);
});

test('失败保留 + 过期/坏行丢弃（不发送）+ 成功删行 + 前缀/鉴权正确', async () => {
  world.reset();
  const fx = makeFixture(world, [
    { at: atStr(5 * 60e3), text: '【助手】告警 A' },
    { at: atStr(48 * 3600e3), text: '【助手】两天前的旧告警 B' },
    { at: atStr(10 * 60e3), text: '[助手]告警 C' },
    '{not-json-坏行',
    { at: 'not-a-date', text: '时间不可解析 D' },
  ], { tag: 'mixed' });

  // 1) 通道失败：A/C 各试一次后保留；B/D/坏行过期移除
  world.state.mode = 'fail';
  const r1 = await runFlush(fx);
  assert.equal(r1.status, 1, `有补发失败应退出 1，实际 ${r1.status}：${r1.stderr}`);
  assert.deepEqual(sentTexts(world), ['【助手】【补发】告警 A', '【助手】【补发】告警 C']);
  const c0 = world.calls()[0];
  assert.equal(c0.url, '/send_private_msg');
  assert.equal(c0.method, 'POST');
  assert.equal(c0.auth, `Bearer ${TOKEN}`);
  assert.equal(String(c0.json.user_id), OWNER);
  const left1 = readEntries(fx.outbox);
  assert.deepEqual(left1.map((e) => e.text), ['【助手】告警 A', '[助手]告警 C'], '失败的 A/C 必须原样保留');
  const log1 = readLog(fx);
  assert.ok(log1.some((l) => l.startsWith('[outbox-expired]') && l.includes('旧告警 B')), '旧告警应记 [outbox-expired]');
  assert.equal(log1.filter((l) => l.startsWith('[outbox-expired]')).length, 3, 'B + 坏行 + D 三条 expired');
  assert.equal(log1.filter((l) => l.includes('\tfail\t')).length, 2, 'A/C 两条 fail');
  // 过期行不能以日期开头：否则 PM 的 `grep -c "^(date)"` 会把过期当「今天已报」。
  assert.equal(log1.filter((l) => /^\d{4}-\d{2}-\d{2} /.test(l) && l.includes('补发过期')).length, 0, '过期行不应以日期开头');

  // 2) 通道恢复：A/C 成功补发并删行；再跑一次幂等（不重复发）
  world.reset();
  world.state.mode = 'ok';
  const r2 = await runFlush(fx);
  assert.equal(r2.status, 0, `恢复后应退出 0：${r2.stderr}`);
  assert.deepEqual(sentTexts(world), ['【助手】【补发】告警 A', '【助手】【补发】告警 C']);
  assert.equal(readEntries(fx.outbox).length, 0, '成功后 outbox 应清空');
  const log2 = readLog(fx);
  assert.equal(log2.filter((l) => l.includes('\tok\t') && l.includes('【助手】【补发】')).length, 2);
  const r3 = await runFlush(fx);
  assert.equal(r3.status, 0);
  assert.equal(world.calls().length, 2, '幂等：outbox 空后再跑不应重复发');
});

test('limit 分批 + 顺序 + 幂等', async () => {
  world.reset();
  world.state.mode = 'ok';
  const entries = [1, 2, 3, 4, 5].map((i) => ({ at: atStr((10 - i) * 60e3), text: `【助手】批量 ${i}` }));
  const fx = makeFixture(world, entries, { tag: 'limit' });
  const r1 = await runFlush(fx, ['--limit', '2']);
  assert.equal(r1.status, 0);
  assert.deepEqual(sentTexts(world), ['【助手】【补发】批量 1', '【助手】【补发】批量 2']);
  assert.deepEqual(readEntries(fx.outbox).map((e) => e.text), ['【助手】批量 3', '【助手】批量 4', '【助手】批量 5']);
  const r2 = await runFlush(fx, ['--limit', '2']);
  assert.equal(r2.status, 0);
  assert.deepEqual(sentTexts(world), ['【助手】【补发】批量 1', '【助手】【补发】批量 2', '【助手】【补发】批量 3', '【助手】【补发】批量 4']);
  const r3 = await runFlush(fx, ['--limit', '2']);
  assert.equal(r3.status, 0);
  assert.equal(sentTexts(world).length, 5);
  assert.deepEqual(sentTexts(world).slice(4), ['【助手】【补发】批量 5']);
  assert.equal(readEntries(fx.outbox).length, 0);
});

test('年龄上限：--max-age-hours 1 → 2h 前过期不补发，30min 前正常发', async () => {
  world.reset();
  world.state.mode = 'ok';
  const fx = makeFixture(world, [
    { at: atStr(30 * 60e3), text: '【助手】半小时前' },
    { at: atStr(2 * 3600e3), text: '【助手】两小时前' },
  ], { tag: 'age' });
  const r = await runFlush(fx, ['--max-age-hours', '1']);
  assert.equal(r.status, 0);
  assert.deepEqual(sentTexts(world), ['【助手】【补发】半小时前']);
  assert.equal(readEntries(fx.outbox).length, 0);
  const ageLog = readLog(fx);
  assert.ok(ageLog.some((l) => l.startsWith('[outbox-expired]') && l.includes('两小时前')));
  assert.equal(ageLog.filter((l) => /^\d{4}-\d{2}-\d{2} /.test(l) && l.includes('补发过期')).length, 0, '过期行不应以日期开头');
  assert.equal(ageLog.filter((l) => /^\d{4}-\d{2}-\d{2} .*\tok\t/.test(l)).length, 1, '成功补发应记一条日期开头的 ok');
});

test('flock：另一路补发在跑时静默跳过，不发不删；释放后可正常补发', async () => {
  world.reset();
  world.state.mode = 'ok';
  const fx = makeFixture(world, [{ at: atStr(3 * 60e3), text: '【助手】锁测试' }], { tag: 'lock' });
  const lockPath = path.join(fx.stateDir, 'assistant-outbox.flush.lock');
  const holder = spawn(PY, ['-c', 'import fcntl,sys,time\nf=open(sys.argv[1],"a+")\nfcntl.flock(f,fcntl.LOCK_EX)\nprint("LOCKED",flush=True)\ntime.sleep(15)\n', lockPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  const locked = await new Promise((resolve) => {
    let buf = '';
    holder.stdout.on('data', (d) => { buf += d; if (buf.includes('LOCKED')) resolve(true); });
    setTimeout(() => resolve(false), 4000);
  });
  assert.equal(locked, true, '测试锁进程应拿到锁');
  try {
    const r = await runFlush(fx);
    assert.equal(r.status, 0, `拿不到锁应静默跳过并退出 0：${r.stderr}`);
    assert.match(r.stdout, /另一路正在补发/);
    assert.equal(world.calls().length, 0, '拿不到锁不应发送');
    assert.equal(readEntries(fx.outbox).length, 1, '拿不到锁不应删行');
  } finally {
    holder.kill('SIGKILL');
    await new Promise((r) => holder.once('exit', r));
  }
  const r2 = await runFlush(fx);
  assert.equal(r2.status, 0);
  assert.deepEqual(sentTexts(world), ['【助手】【补发】锁测试']);
  assert.equal(readEntries(fx.outbox).length, 0);
});

test('配置缺失：不发送、不删条、退出 0（等配置修好再补发）', async () => {
  world.reset();
  const fx = makeFixture(world, [{ at: atStr(5 * 60e3), text: '【助手】待补发' }], { tag: 'nocfg', config: false });
  const r = await runFlush(fx);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /读配置失败/);
  assert.equal(world.calls().length, 0);
  assert.equal(readEntries(fx.outbox).length, 1);
});

test('主消息失败：写 outbox（带【助手】前缀、不丢）；不触发自动补发', async () => {
  world.reset();
  world.state.mode = 'fail';
  const fx = makeFixture(world, [], { tag: 'primary-fail' });
  const r = await runNotify(fx, '失败的告警', { NOTIFY_NO_AUTOFLUSH: '0' });
  assert.notEqual(r.status, 0, '主消息失败应返回非 0');
  assert.equal(world.calls().length, 1, '只应有一次主消息尝试');
  const entries = readEntries(fx.outbox);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].text, '【助手】失败的告警');
  assert.ok(entries[0].at, '应带 at 时间戳');
  const st = fs.statSync(fx.outbox);
  assert.equal(st.mode & 0o777, 0o600, 'outbox 应写成 600');
  assert.ok(readLog(fx).some((l) => l.includes('\tfail\t') && l.includes('失败的告警')));
});

test('主消息成功：异步自动补发 outbox（主消息不被改写；失败不影响主消息退出码）', async () => {
  // 场景 A：主消息 + outbox 都成功 → 主消息先发，随后补发，outbox 清空
  world.reset();
  world.state.mode = 'ok';
  const fx = makeFixture(world, [{ at: atStr(4 * 60e3), text: '【助手】之前没发出去的告警' }], { tag: 'auto-ok' });
  const r = await runNotify(fx, '主消息 OK', { NOTIFY_NO_AUTOFLUSH: '0' });
  assert.equal(r.status, 0, `主消息应成功：${r.stderr}`);
  assert.ok(sentTexts(world)[0].includes('主消息 OK'));
  assert.ok(!sentTexts(world)[0].includes('补发'), '主消息不应被加【补发】');
  const drained = await waitFor(() => world.calls().length >= 2 && readEntries(fx.outbox).length === 0);
  assert.equal(drained, true, `应异步补发并清空 outbox：calls=${JSON.stringify(sentTexts(world))}`);
  assert.ok(sentTexts(world).includes('【助手】【补发】之前没发出去的告警'));
  assert.ok(readLog(fx).some((l) => l.includes('\tok\t') && l.includes('【助手】【补发】')));

  // 场景 B：主消息成功、补发失败 → 主消息仍退出 0，outbox 条目保留
  world.reset();
  world.state.mode = 'ok_then_fail';
  const fx2 = makeFixture(world, [{ at: atStr(4 * 60e3), text: '【助手】补发会失败' }], { tag: 'auto-fail' });
  const r2 = await runNotify(fx2, '主消息仍然成功', { NOTIFY_NO_AUTOFLUSH: '0' });
  assert.equal(r2.status, 0, `补发失败不应影响主消息退出码：${r2.stderr}`);
  const attempted = await waitFor(() => world.calls().length >= 2);
  assert.equal(attempted, true, '应尝试补发一次');
  await sleep(150);
  assert.equal(readEntries(fx2.outbox).length, 1, '补发失败的条目应保留');
  assert.equal(world.calls().length, 2, '不应死循环重试');

  // 场景 C：NOTIFY_NO_AUTOFLUSH=1 时只发主消息
  world.reset();
  world.state.mode = 'ok';
  const fx3 = makeFixture(world, [{ at: atStr(4 * 60e3), text: '【助手】不该被自动补发' }], { tag: 'auto-off' });
  const r3 = await runNotify(fx3, '主消息 不自动补发', { NOTIFY_NO_AUTOFLUSH: '1' });
  assert.equal(r3.status, 0);
  await sleep(300);
  assert.equal(world.calls().length, 1, 'NOTIFY_NO_AUTOFLUSH=1 不应补发');
  assert.equal(readEntries(fx3.outbox).length, 1);
});

// ── 跑测试 ──────────────────────────────────────────────────────────────
(async () => {
  world = await startMock();
  let passed = 0;
  let failed = 0;
  try {
    for (const t of tests) {
      try {
        await t.fn();
        console.log(`PASS  ${t.name}`);
        passed += 1;
      } catch (error) {
        console.error(`FAIL  ${t.name}`);
        console.error(`      ${error?.stack || error}`);
        failed += 1;
      }
    }
  } finally {
    await world.close();
    for (const dir of cleanups) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }
  console.log(`\ntest-notify-outbox：${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
