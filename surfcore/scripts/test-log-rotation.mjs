#!/usr/bin/env node
/**
 * scripts/test-log-rotation.mjs
 * ------------------------------------------------------------------
 * 2026-12-15（task-25）：验证 shadow-runner / recent-events 的轻量日志轮转。
 *   1) shadow-runner.sh：沙箱副本（stub 脚本），>阈值才轮转；保留 .1/.2；不轮转时不动旧日志；
 *   2) recent-events.mjs 的 maybeRotateOwnStdoutLog：
 *        - stdout 不是该日志文件（手动/测试）→ no-op；
 *        - stdout 被重定向到该日志（模拟 launchd StandardOutPath 的 O_APPEND fd）→
 *          旧内容进 .1、原文件 truncate 后继续写新内容；第二次轮转把旧 .1 推到 .2；
 *        - 不 rename 正在写的 inode（否则新输出会写进 .1，新日志为空）。
 * 全部在临时目录/子进程里跑；不碰生产 state、不依赖 launchd 触发。
 * 运行：node scripts/test-log-rotation.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { maybeRotateOwnStdoutLog } from './recent-events.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SHADOW_RUNNER = path.join(HERE, 'shadow-runner.sh');
const RECENT_EVENTS = path.join(HERE, 'recent-events.mjs');

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
const tmpDirs = [];
function tmpDir(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `log-rotation-${tag}-`));
  tmpDirs.push(d);
  return d;
}

// ── shadow-runner 沙箱 ───────────────────────────────────────────────────
const STUB_SCRIPTS = [
  'l1-shadow.mjs', 'pushcount-shadow.mjs', 'memory-conflict-shadow.mjs',
  'rest-replay-shadow.mjs', 'precheck-shadow.mjs', 'handoff-shadow.mjs', 'writeback-shadow.mjs',
];
function makeShadowSandbox(tag) {
  const dir = tmpDir(tag);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  const copy = path.join(dir, 'scripts', 'shadow-runner.sh');
  fs.copyFileSync(SHADOW_RUNNER, copy);
  fs.chmodSync(copy, 0o755);
  for (const name of STUB_SCRIPTS) {
    fs.writeFileSync(path.join(dir, 'scripts', name), `console.log('stub ${name}');\n`);
  }
  return { dir, script: copy, log: path.join(dir, 'state', 'shadow-runner.log') };
}
function runShadow(sb, maxBytes) {
  const env = { ...process.env, SHADOW_RUNNER_LOG_MAX_BYTES: String(maxBytes) };
  // 沙箱里去掉 DSH 注入的 NODE_USE_ENV_PROXY（否则每个 node 子进程会往 stderr 打一条实验特性警告，
  // 污染日志体积；launchd 环境下没有这个变量）。
  delete env.NODE_USE_ENV_PROXY;
  return spawnSync('bash', [sb.script], { encoding: 'utf8', timeout: 30000, env });
}

test('shadow-runner：低于阈值不轮转；旧内容保留、正常追加本次输出', () => {
  const sb = makeShadowSandbox('small');
  fs.writeFileSync(sb.log, 'OLD-SMALL-LINE\n');
  const r = runShadow(sb, 1000);
  assert.equal(r.status, 0, `shadow-runner 应退出 0：${r.stderr}`);
  assert.equal(fs.existsSync(`${sb.log}.1`), false, '低于阈值不应生成 .1');
  const body = fs.readFileSync(sb.log, 'utf8');
  assert.ok(body.includes('OLD-SMALL-LINE'), '旧内容应保留');
  assert.ok(body.includes('shadow-runner start') && body.includes('shadow-runner done'), '本次运行应写入日志');
  assert.ok(body.includes('stub l1-shadow.mjs'), 'stub 脚本输出应进日志');
});

test('shadow-runner：>阈值轮转到 .1；第二次轮转把旧 .1 推到 .2', () => {
  const sb = makeShadowSandbox('rotate');
  const old = 'OLD-'.repeat(800) + '\n'; // 3200 bytes
  fs.writeFileSync(sb.log, old);
  const r1 = runShadow(sb, 1000);
  assert.equal(r1.status, 0, `第一次轮转运行应退出 0：${r1.stderr}`);
  assert.equal(fs.existsSync(`${sb.log}.1`), true, '应生成 .1');
  assert.equal(fs.readFileSync(`${sb.log}.1`, 'utf8'), old, '.1 应是轮转前的完整旧日志');
  const cur1 = fs.readFileSync(sb.log, 'utf8');
  assert.ok(!cur1.includes('OLD-OLD-'), '当前日志不应再含旧内容');
  assert.ok(cur1.includes('shadow-runner start') && cur1.includes('shadow-runner done'), '新日志应含本次运行');
  assert.ok(Buffer.byteLength(cur1) < 1000, `新日志应小于阈值（实际 ${Buffer.byteLength(cur1)}）`);

  // 第二次：把当前日志撑过阈值再跑 → 旧 .1 变 .2，当前变 .1，新日志重新开始
  fs.appendFileSync(sb.log, `MID-${'x'.repeat(1500)}\n`);
  const r2 = runShadow(sb, 1000);
  assert.equal(r2.status, 0, `第二次轮转运行应退出 0：${r2.stderr}`);
  assert.equal(fs.existsSync(`${sb.log}.2`), true, '应生成 .2');
  assert.equal(fs.readFileSync(`${sb.log}.2`, 'utf8'), old, '.2 应是上一轮的 .1（最旧一份）');
  const rotated1 = fs.readFileSync(`${sb.log}.1`, 'utf8');
  assert.ok(rotated1.includes('shadow-runner start') && rotated1.includes('MID-xxxx'), '.1 应是上一轮的新日志（含 MID 标记）');
  const cur2 = fs.readFileSync(sb.log, 'utf8');
  assert.ok(cur2.includes('shadow-runner done') && !cur2.includes('MID-xxxx'), '当前日志应是新一轮输出');
});

// ── recent-events 自轮转 ─────────────────────────────────────────────────
test('recent-events：stdout 不是日志文件时 no-op（手动跑/测试不误删日志）', () => {
  const dir = tmpDir('re-noop');
  const log = path.join(dir, 'recent-events-cron.log');
  fs.writeFileSync(log, `KEEP-${'y'.repeat(2000)}\n`);
  const r = maybeRotateOwnStdoutLog(log, { maxBytes: 100, keep: 2 });
  assert.equal(r.rotated, false);
  assert.equal(r.reason, 'stdout-not-log');
  assert.equal(fs.existsSync(`${log}.1`), false, '不应生成 .1');
  assert.ok(fs.readFileSync(log, 'utf8').startsWith('KEEP-yyy'), '日志应原样不动');
  // 不存在的日志：安全 no-op
  const r2 = maybeRotateOwnStdoutLog(path.join(dir, 'nope.log'), { maxBytes: 100 });
  assert.equal(r2.rotated, false);
  assert.equal(r2.reason, 'error');
});

test('recent-events：模拟 launchd stdout 追加 fd → copy+truncate 轮转，新输出写在当前日志', () => {
  const dir = tmpDir('re-stdout');
  const log = path.join(dir, 'recent-events-cron.log');
  const old = `OLD-RE-${'z'.repeat(2500)}\n`;
  fs.writeFileSync(log, old);

  // 子进程：stdout 用 O_APPEND fd 指向 log（与 launchd StandardOutPath 同语义），
  // import 真实模块的 helper → 轮转 → 再 console.log（应落在新日志里）。
  const childCode = (marker) => [
    `import { maybeRotateOwnStdoutLog } from ${JSON.stringify(pathToFileURL(RECENT_EVENTS).href)};`,
    `const r = maybeRotateOwnStdoutLog(${JSON.stringify(log)}, { maxBytes: 1000, keep: 2 });`,
    `console.log('ROTATE ' + JSON.stringify(r));`,
    `console.log(${JSON.stringify(marker)});`,
  ].join('\n');
  function runWithStdoutToLog(code) {
    const fd = fs.openSync(log, 'a');
    try {
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
        stdio: ['ignore', fd, 'pipe'],
        encoding: 'utf8',
        timeout: 30000,
      });
      return { status: res.status, stderr: res.stderr || '' };
    } finally {
      fs.closeSync(fd);
    }
  }

  const run1 = runWithStdoutToLog(childCode('NEW-A'));
  assert.equal(run1.status, 0, `子进程应退出 0：${run1.stderr}`);
  assert.equal(fs.existsSync(`${log}.1`), true, '应生成 .1');
  assert.equal(fs.readFileSync(`${log}.1`, 'utf8'), old, '.1 应是旧日志全文');
  const cur1 = fs.readFileSync(log, 'utf8');
  assert.ok(cur1.includes('"rotated":true'), '当前日志应含本次 helper 返回');
  assert.ok(cur1.includes('NEW-A'), '轮转后的新输出应写入当前日志（不是 .1）');
  assert.ok(!cur1.includes('OLD-RE-'), '当前日志不应含旧内容');
  assert.ok(Buffer.byteLength(cur1) < 1000, '当前日志应远小于阈值');

  // 第二次：先把当前日志撑大，再跑 → .1 推到 .2
  fs.appendFileSync(log, `MID-RE-${'m'.repeat(1500)}\n`);
  const run2 = runWithStdoutToLog(childCode('NEW-B'));
  assert.equal(run2.status, 0, `第二次子进程应退出 0：${run2.stderr}`);
  assert.equal(fs.existsSync(`${log}.2`), true, '应生成 .2');
  assert.equal(fs.readFileSync(`${log}.2`, 'utf8'), old, '.2 应是最旧一份（原 .1）');
  const rotated1 = fs.readFileSync(`${log}.1`, 'utf8');
  assert.ok(rotated1.includes('NEW-A') && rotated1.includes('MID-RE-'), '.1 应是上一轮当前日志（含 NEW-A 与 MID 标记）');
  const cur2 = fs.readFileSync(log, 'utf8');
  assert.ok(cur2.includes('NEW-B') && !cur2.includes('MID-RE-'), '当前日志应是第二次轮转后的新输出');
});

test('recent-events：helper 可被安全 import/复用（不触发 main、不写生产 state）', () => {
  assert.equal(typeof maybeRotateOwnStdoutLog, 'function');
  const dir = tmpDir('re-import');
  const log = path.join(dir, 'x.log');
  fs.writeFileSync(log, 'small-'.repeat(40));
  const r = maybeRotateOwnStdoutLog(log, { maxBytes: 100 });
  assert.equal(r.rotated, false);
  assert.equal(r.reason, 'stdout-not-log');
});

// ── 跑测试 ──────────────────────────────────────────────────────────────
(async () => {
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
    for (const dir of tmpDirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }
  console.log(`\ntest-log-rotation：${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
