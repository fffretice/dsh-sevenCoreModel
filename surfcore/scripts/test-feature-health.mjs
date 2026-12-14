#!/usr/bin/env node
/**
 * scripts/test-feature-health.mjs
 * ------------------------------------------------------------------
 * feature-health 的单元 + 集成测试（零依赖）：
 *   1) 纯函数：汇总/一行文案/分档轮转判定
 *   2) 集成 PASS：mock 本机端口 + temp 文件，13 项全 PASS；heavy 只有视觉真调，
 *      TTS/bili 走无副作用校验（不合成 / 不执行 look.mjs）
 *   3) 集成 WARN：去掉语音样本、ComfyUI 未启、经验核心关闭、积压等，检查 WARN 集合
 *   4) 集成 FAIL：端口关闭/凭据空/卡损坏/日记缺/定时任务坏，检查 FAIL 集合
 *   5) 分档轮转：heavy 逐项 6h、--light-only 不动 heavy 时间戳
 *   6) 复审回归：QQ 小样本、hung 端口、heavy 跳过不推进/逐项补验、draw 假 PASS、
 *      日记夜间、persist WARN、副作用开关、selfcheck FAIL 显式升级
 *   7) CLI：stdout 恰好一行汇总，FAIL 时退出码 1
 *
 * 运行：node scripts/test-feature-health.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runHealth, computeSummary, summaryLine, shouldRunHeavy, resolveVisionEndpoint, CONFIG, CHECKS } from './feature-health.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'feature-health.mjs');
const TOKEN = 'test-console-token';
// 固定到「今天 15:00」：跨午夜测试时日记/日历口径稳定；测试只关心相对新鲜度
const BASE_NOW = (() => {
  const d = new Date();
  d.setHours(15, 0, 0, 0);
  return d.getTime();
})();
const HOUR = 3600_000;
const DAY = 24 * HOUR;

// ── 通用小工具 ──────────────────────────────────────────────────────────
function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `feature-health-${prefix}-`));
}

function writeAt(file, content, mtimeMs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mtimeMs) fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
}

function writeJsonAt(file, obj, mtimeMs) {
  writeAt(file, JSON.stringify(obj, null, 2) + '\n', mtimeMs);
}

function localDate(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function hhmmss(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function listen(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function closedPort() {
  const { port, close } = await listen((req, res) => res.end('closed'));
  await close();
  return port;
}

function jsonRes(res, obj, code = 200) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': body.length });
  res.end(body);
}

async function readBody(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body ? JSON.parse(body) : {};
}

// ── mock 本机服务（全部 127.0.0.1 随机端口）────────────────────────────
async function startMockWorld() {
  const state = { describeCalls: 0, ttsCalls: 0, ttsVoicesCalls: 0 };
  const servers = [];
  const add = async (handler) => {
    const s = await listen(handler);
    servers.push(s);
    return s;
  };

  const vision = await add(async (req, res) => {
    if (req.url === '/health') return jsonRes(res, { ok: true, model: 'mock-vlm', loaded: true });
    if (req.url === '/describe' && req.method === 'POST') {
      state.describeCalls += 1;
      const body = await readBody(req);
      if (!Array.isArray(body.images) || !body.images.length) return jsonRes(res, { ok: false, error: 'images 不能为空' }, 400);
      return jsonRes(res, { ok: true, text: 'mock description of an image', ms: 3, images: 1 });
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const memory = await add((req, res) => {
    if (req.url === '/health') return jsonRes(res, { ok: true, db: '/tmp/mock.db', stats: { memories: 42 } });
    res.statusCode = 404;
    res.end('{}');
  });

  const tts = await add(async (req, res) => {
    if (req.url === '/health') return jsonRes(res, { ok: true, status: 'ok', voice: 'mock-voice' });
    // heavy（默认无副作用）会读这个只读端点，不合成
    if (req.url === '/v1/voices') {
      state.ttsVoicesCalls += 1;
      return jsonRes(res, { ok: true, voices: [{ name: 'xiaoman', label: '角色（微调）' }, { name: 'assistant', label: '助手（微调）' }] });
    }
    if (req.url === '/tts' && req.method === 'POST') {
      state.ttsCalls += 1;
      const body = await readBody(req);
      if (!String(body.text || '').trim()) return jsonRes(res, { ok: false, error: 'text 为空' }, 500);
      const wav = Buffer.alloc(8192);
      wav.write('RIFF', 0, 'ascii');
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length });
      res.end(wav);
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const room = await add((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><title>mock room</title></html>');
  });

  const comfy = await add((req, res) => {
    // ComfyUI 特征端点：/system_stats 返回 {system, devices}
    if (req.url === '/system_stats') return jsonRes(res, { system: { os: 'mock', ram_total: 1 }, devices: [{ name: 'mock-gpu' }] });
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><title>mock comfyui</title></html>');
  });

  // 「端口被占但不是 ComfyUI」的外部服务（draw 假 PASS 用例）
  const foreign = await add((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><title>some other service</title></html>');
  });

  // 「TCP 能连但永不回」的挂起端口（hung 用例）
  const hung = await add(() => {
    /* 接受连接、不回响应：模拟假活/挂起 */
  });

  const bridge = await add((req, res) => {
    if (req.url === '/api/status') {
      if (req.headers['x-console-token'] !== TOKEN) return jsonRes(res, { ok: false, error: 'forbidden' }, 403);
      return jsonRes(res, {
        snowluma: {
          connected: true,
          accountOnline: true,
          good: true,
          degraded: false,
          lastPacketAgoMs: 1500,
        },
      });
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const snowluma = await add((req, res) => {
    if (req.url === '/get_login_info' && req.method === 'POST') return jsonRes(res, { status: 'ok', data: { user_id: 1 } });
    res.statusCode = 404;
    res.end('{}');
  });

  return {
    state,
    describeCalls: () => state.describeCalls,
    ttsCalls: () => state.ttsCalls,
    ttsVoicesCalls: () => state.ttsVoicesCalls,
    ports: {
      bridge: bridge.port,
      snowluma: snowluma.port,
      vision: vision.port,
      memory: memory.port,
      tts: tts.port,
      room: room.port,
      comfyui: comfy.port,
      foreign: foreign.port,
      hung: hung.port,
    },
    async close() {
      for (const s of servers) await s.close();
    },
  };
}

// ── 文件夹具（12 个功能面需要的状态全用它造）──────────────────────────
/**
 * @param {object} world mock 端口
 * @param {'pass'|'warn'|'fail'} mode
 */
async function buildFixture(world, mode) {
  const base = mkTmp(mode);
  const root = path.join(base, 'root');
  const home = path.join(base, 'home');
  const stateDir = path.join(root, 'state');
  const now = BASE_NOW;
  const f = (rel) => path.join(root, rel);
  const s = (rel) => path.join(stateDir, rel);
  const h = (rel) => path.join(home, rel);

  // 关键端口：FAIL 模式全部换成关闭端口（连接拒绝）；WARN 模式的 ComfyUI 也关闭
  const ports = { ...world.ports };
  if (mode === 'fail') {
    for (const name of ['bridge', 'snowluma', 'vision', 'memory', 'tts', 'room']) {
      ports[name] = await closedPort();
    }
  }
  let comfyPort = world.ports.comfyui;
  if (mode !== 'pass') {
    comfyPort = await closedPort();
    ports.comfyui = comfyPort;
  }

  // config.json
  const config = {
    vision: { autoCaption: { enabled: true } },
    narrative: { enabled: true, at: '23:50' },
    experience: { enabled: mode !== 'warn', mode: 'shadow' },
    socialV2: { draw: { enabled: mode !== 'warn' ? true : true, comfyUrl: `http://127.0.0.1:${comfyPort}` } },
  };
  writeJsonAt(f('config.json'), config, now);
  writeAt(s('console-token'), TOKEN, now);

  // bridge.log：24h 内发送成功 3 次；WARN 模式再加 3 次积压补发
  const bridgeLines = [
    `${hhmmss(now - 3600_000)} [bridge] [reserved2] 工具统一发送 group:1: 成功 2/2 条`,
    `${hhmmss(now - 3500_000)} [bridge] 工具已发送消息，跳过自动转发 (private:1)`,
    `${hhmmss(now - 3400_000)} [bridge] [reserved2] 工具统一发送 private:1: 成功 1/1 条`,
  ];
  if (mode === 'warn') {
    for (let i = 0; i < 3; i += 1) {
      bridgeLines.push(`${hhmmss(now - 1800_000 + i * 1000)} [bridge] [reserved2] group:1 补发繁忙期间积压的唤醒：probability@seq${i}`);
    }
  }
  writeAt(s('bridge.log'), bridgeLines.join('\n') + '\n', now);

  // tool-calls：bili_watch 最近一次；WARN 模式放到 2 天前（>24h 但 <7d）
  const biliCallAt = mode === 'warn' ? now - 2 * DAY : now - 1800_000;
  writeAt(
    s('tool-calls.jsonl'),
    [
      JSON.stringify({ type: 'result', time: iso(biliCallAt), key: 'private:1', tool: 'bili_watch', ok: true, error: null }),
      JSON.stringify({ type: 'call', time: iso(now - 1000_000), key: 'private:1', tool: 'bili_watch', args: '{}' }),
    ].join('\n') + '\n',
    now,
  );

  // 视觉：相册 caption；WARN 模式 60h 前（>48h）
  const captionAt = mode === 'warn' ? now - 60 * HOUR : now - HOUR;
  writeJsonAt(s('album/index.json'), [{ id: 'x', file: 'sample.jpg', captionAt, caption: 'mock' }], now);
  writeAt(s('album/sample.jpg'), 'fake-jpeg-bytes', now);

  // 日记/叙事：FAIL 模式删掉今天和昨天的日记；WARN 模式叙事 40h 前
  if (mode !== 'fail') {
    writeAt(s(`diary/${localDate(now)}.md`), '今天写了一点东西，做功能体检测试用的。'.repeat(4), now);
  }
  const narrativeAt = mode === 'warn' ? now - 40 * HOUR : now - HOUR;
  writeAt(
    s('narrative.jsonl'),
    JSON.stringify({ date: localDate(narrativeAt), text: 'mock narrative', mood: 'ok', at: String(narrativeAt) }) + '\n',
    now,
  );

  // 表情库：PASS 3/3；WARN 3/5；FAIL 空数组
  const sticker = (i) => ({ id: String(i), content: '表情描述', localNote: '备注', emotion: 'happy' });
  const stickers = mode === 'fail' ? [] : mode === 'warn' ? [sticker(1), sticker(2), sticker(3), { id: '4', content: '', localNote: '', emotion: '' }, { id: '5', content: '', localNote: '', emotion: '' }] : [sticker(1), sticker(2), sticker(3)];
  writeJsonAt(s('stickers.json'), stickers, now);

  // 记忆 digest：WARN 模式 40h 前（>30h）
  const digestAt = mode === 'warn' ? now - 40 * HOUR : now - 2 * HOUR;
  writeAt(s('memory-digest-runs.jsonl'), JSON.stringify({ at: digestAt, day: localDate(digestAt), result: 'ok' }) + '\n', now);
  writeJsonAt(s('memory-digest.json'), { lastDay: localDate(digestAt), at: digestAt }, now);

  // 经验核心：FAIL 模式不建 state/experience
  if (mode !== 'fail') {
    writeAt(s('experience/preview.jsonl'), '{"id":"mock"}\n', now);
    writeJsonAt(s('experience/scenes.json'), { scenes: [] }, now);
  }

  // 生图记录
  writeAt(s('draws/draw-1.png'), 'fake-png', now - 2 * DAY);
  writeJsonAt(s('draw-quota.json'), { day: localDate(now), used: 0 }, now);

  // 记忆卡 / 备份 / 角色指针
  const charDir = h('.dsh/surfcore/characters/char-test');
  writeJsonAt(h('.dsh/surfcore/characters/current.json'), { id: 'char-test', dir: charDir }, now);
  const cardText =
    mode === 'fail'
      ? '{ this is not json'
      : JSON.stringify({ version: 1, lastMaintenanceAt: iso(now - HOUR), updatedAt: iso(now - HOUR), records: [], stats: {} });
  writeAt(path.join(charDir, 'memory/memory-card.json'), cardText, now);
  writeAt(path.join(charDir, 'memory/memory-card-prompt-qq.md'), 'mock prompt', now);
  writeAt(h('.dsh/surfcore/backups/memory-card-test.json'), '{}', now);

  // B 站凭据：FAIL 模式 sessdata 空；CLI 用 mock look.mjs
  // 注意：heavy 默认只做静态校验（node --check），不会执行 look.mjs；
  // 若被执行（副作用开关用例），它会写 marker，测试据此断言「没被跑」。
  writeJsonAt(h('.dsh/surfcore/bili/credentials.json'), { sessdata: mode === 'fail' ? '' : 'x'.repeat(200), bili_jct: 'y'.repeat(32), buvid3: 'z'.repeat(40) }, now);
  const biliPlugin = h('.dsh/profiles/desktop/node_modules/dsh-bili-watch');
  const biliMarker = path.join(base, 'bili-executed.marker');
  writeAt(
    path.join(biliPlugin, 'tools/look.mjs'),
    `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(biliMarker)}, 'executed')\nconsole.log('用法: mock bili-watch')\nprocess.exit(0)\n`,
    now,
  );
  writeJsonAt(path.join(biliPlugin, 'package.json'), { name: 'dsh-bili-watch', version: '0.0.0-test', bin: { 'bili-watch': 'tools/look.mjs' } }, now);
  writeAt(path.join(biliPlugin, 'deps', 'yt-dlp'), 'mock-deps', now);

  // TTS 引擎资源（heavy 无副作用核对）：mock 服务脚本 + 权重/参考音频/ffmpeg 文件
  const ttsLab = h('voice-lab');
  const ttsFiles = {
    gpt: path.join(ttsLab, 'dataset/kkr_out/s1_weights/kkr-e12.ckpt'),
    sovits: path.join(ttsLab, 'dataset/kkr_out/logs_s2_v2/G_233333333333.pth'),
    refAudio: path.join(ttsLab, 'refs/kkr-a.wav'),
    ffmpeg: path.join(base, 'bin', 'ffmpeg-mock'),
  };
  for (const file of Object.values(ttsFiles)) writeAt(file, 'x'.repeat(2048), now);
  fs.chmodSync(ttsFiles.ffmpeg, 0o755);
  writeAt(
    path.join(ttsLab, 'gsv-ft-server.py'),
    [
      `GPT = ${JSON.stringify(ttsFiles.gpt)}`,
      `SOVITS = ${JSON.stringify(ttsFiles.sovits)}`,
      `REF_AUDIO = ${JSON.stringify(ttsFiles.refAudio)}`,
      `FFMPEG = ${JSON.stringify(ttsFiles.ffmpeg)}`,
      '',
    ].join('\n'),
    now,
  );

  // whisper：mock 可执行 + 模型文件；FAIL 模式用不存在的路径
  const whisperBin = path.join(base, 'bin', 'whisper-cli');
  if (mode !== 'fail') {
    writeAt(whisperBin, '#!/bin/sh\necho "whisper.cpp version: 9.9.9-test"\n', now);
    fs.chmodSync(whisperBin, 0o755);
  }
  writeAt(h('.cache/whisper/ggml-small.bin'), 'x', now);
  // 语音样本：WARN/FAIL 模式不写 → 听觉 WARN / FAIL
  if (mode === 'pass') writeJsonAt(s('voice-transcripts.json'), { m1: { at: now - HOUR, text: '测试语音' } }, now);

  // 定时任务：FAIL 模式写坏 JSON
  if (mode === 'fail') writeAt(h('.dsh/storages/schedule.json'), '{ broken json', now);
  else writeJsonAt(h('.dsh/storages/schedule.json'), { tables: { tasks: { t1: { status: 'active', record: { title: '测试任务', kind: 'rrule', scheduledAt: iso(now) } } } } }, now);

  const commands = {
    whisperVersion: [mode === 'fail' ? path.join(base, 'bin', 'no-such-whisper') : whisperBin, '--version'],
    pet: mode === 'warn' ? ['sh', '-c', 'exit 1'] : ['sh', '-c', 'echo 4242'],
  };

  return {
    base,
    root,
    home,
    stateDir,
    ports,
    commands,
    biliMarker,
    ttsFiles,
    biliPlugin,
    configFile: f('config.json'),
    albumImage: s('album/sample.jpg'),
    options: {
      root,
      stateDir,
      homeDir: home,
      ports,
      now: now,
      commands,
    },
  };
}

// ── 测试壳 ──────────────────────────────────────────────────────────────
const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function statusMap(payload) {
  const out = {};
  for (const check of payload.checks) out[check.id] = check.status;
  return out;
}

function assertNoFail(payload, label) {
  assert.equal(payload.summary.fail, 0, `${label}: 不应有 FAIL，实际 ${payload.summary.fail}（${payload.summary.failIds.join(',')}）`);
}

/** 改夹具里的 config.json（就地打补丁），返回改后的对象 */
function patchConfig(fixture, mutate) {
  const cfg = JSON.parse(fs.readFileSync(fixture.configFile, 'utf8'));
  mutate(cfg);
  fs.writeFileSync(fixture.configFile, JSON.stringify(cfg, null, 2) + '\n');
  return cfg;
}

/** 覆写 bridge.log（QQ 发送统计夹具） */
function writeBridgeLog(fixture, okN, totalN) {
  writeAt(
    path.join(fixture.stateDir, 'bridge.log'),
    `${hhmmss(BASE_NOW - 1800_000)} [bridge] [reserved2] 工具统一发送 group:1: 成功 ${okN}/${totalN} 条\n`,
    BASE_NOW,
  );
}

function checkById(payload, id) {
  return payload.checks.find((c) => c.id === id);
}


// ════════════════════════════════════════════════════════════════════════
// 1) 纯函数
// ════════════════════════════════════════════════════════════════════════
test('清单包含 13 个功能，字段齐全（id/名称/探测方式/频率档/活动来源/判定规则）', () => {
  assert.equal(CHECKS.length, 13);
  const ids = CHECKS.map((c) => c.id);
  for (const id of ['vision', 'hearing', 'bili', 'draw', 'memory', 'diary', 'qq', 'schedule', 'room', 'pet', 'tts', 'stickers', 'experience']) {
    assert.ok(ids.includes(id), `缺少功能 ${id}`);
  }
  // rules / injection 由 PM 小时 runbook 第 4/5 步每轮跑，体检不再重复（复审 P2）
  for (const id of ['rules', 'injection']) assert.ok(!ids.includes(id), `不应再包含 ${id}（与 PM runbook 重复）`);
  for (const check of CHECKS) {
    assert.ok(check.id && check.name && check.tier && check.probe?.light && check.activitySource && check.rule, `${check.id} 清单字段不全`);
  }
  assert.deepEqual(
    CHECKS.filter((c) => c.tier === 'light+heavy').map((c) => c.id).sort(),
    ['bili', 'tts', 'vision'],
  );
});

test('computeSummary：PASS/WARN/FAIL 计数与 failIds', () => {
  const summary = computeSummary([
    { id: 'a', status: 'PASS' },
    { id: 'b', status: 'WARN' },
    { id: 'c', status: 'FAIL' },
    { id: 'd', status: 'FAIL' },
  ]);
  assert.deepEqual(summary, { pass: 1, warn: 1, fail: 2, total: 4, failIds: ['c', 'd'] });
});

test('summaryLine：一行汇总格式（FAIL 列表 / 无 FAIL 用 -）', () => {
  assert.equal(summaryLine({ pass: 1, warn: 1, fail: 2, failIds: ['c', 'd'], total: 4 }), '功能体检：PASS 1 / WARN 1 / FAIL 2（FAIL: c,d）');
  assert.equal(summaryLine({ pass: 13, warn: 0, fail: 0, failIds: [], total: 13 }), '功能体检：PASS 13 / WARN 0 / FAIL 0（FAIL: -）');
});

test('shouldRunHeavy：缺失/超 6h/强制 才跑；lightOnly 永不跑', () => {
  const now = BASE_NOW;
  assert.equal(shouldRunHeavy({ lastHeavyAt: 0, now }), true);
  assert.equal(shouldRunHeavy({ lastHeavyAt: now - HOUR, now }), false);
  assert.equal(shouldRunHeavy({ lastHeavyAt: now - 7 * HOUR, now }), true);
  assert.equal(shouldRunHeavy({ lastHeavyAt: now - HOUR, now, force: true }), true);
  assert.equal(shouldRunHeavy({ lastHeavyAt: 0, now, lightOnly: true }), false);
  assert.equal(CONFIG.heavyIntervalMs, 6 * HOUR);
});

test('resolveVisionEndpoint：config.vision.endpoint 优先；缺省/非法回退 ports.vision', () => {
  // 缺省 → 8768（旧默认，测试可用 --ports 覆盖）
  assert.equal(resolveVisionEndpoint({}, 8768).base, 'http://127.0.0.1:8768');
  assert.equal(resolveVisionEndpoint({}, 8768).source, 'default');
  // 生产口径：config.vision.endpoint=8769（带不带尾斜杠都归一）
  assert.equal(resolveVisionEndpoint({ vision: { endpoint: 'http://127.0.0.1:8769' } }, 8768).base, 'http://127.0.0.1:8769');
  assert.equal(resolveVisionEndpoint({ vision: { endpoint: 'http://127.0.0.1:8769/' } }, 8768).base, 'http://127.0.0.1:8769');
  assert.equal(resolveVisionEndpoint({ vision: { endpoint: 'http://127.0.0.1:8769' } }, 8768).source, 'config');
  // 带路径保留路径（和桥接拼 /health 的口径一致）；查询串/尾斜杠丢掉
  assert.equal(resolveVisionEndpoint({ vision: { endpoint: 'http://127.0.0.1:8769/api/?x=1' } }, 8768).base, 'http://127.0.0.1:8769/api');
  // 空串/非法/非 http(s) → 回退 ports.vision，绝不静默指向奇怪地址
  assert.equal(resolveVisionEndpoint({ vision: { endpoint: '   ' } }, 8768).source, 'default');
  assert.equal(resolveVisionEndpoint({ vision: { endpoint: 'not-a-url' } }, 8768).base, 'http://127.0.0.1:8768');
  assert.equal(resolveVisionEndpoint({ vision: { endpoint: 'not-a-url' } }, 8768).source, 'invalid-fallback');
  assert.equal(resolveVisionEndpoint({ vision: { endpoint: 'ftp://127.0.0.1:8769' } }, 8768).base, 'http://127.0.0.1:8768');
  assert.equal(resolveVisionEndpoint({ vision: { endpoint: 'file:///tmp/x' } }, 8768).source, 'invalid-fallback');
});

// ════════════════════════════════════════════════════════════════════════
// 2~5) 集成测试（共用一个 mock world，夹具各自独立 temp 目录）
// ════════════════════════════════════════════════════════════════════════
let world;

test('集成 PASS：13 项全 PASS；heavy 只有视觉真调，TTS/bili 走无副作用校验', async () => {
  const fixture = await buildFixture(world, 'pass');
  const ttsCallsBefore = world.ttsCalls();
  const payload = await runHealth({ ...fixture.options, forceHeavy: true });
  assertNoFail(payload, 'PASS 夹具');
  const statuses = statusMap(payload);
  const warns = Object.entries(statuses).filter(([, v]) => v !== 'PASS').map(([k]) => k);
  assert.deepEqual(warns, [], `PASS 夹具不应有 WARN：${warns.join(',')}`);
  assert.equal(payload.summary.pass, 13);
  assert.equal(payload.tiers.heavy.ran, true);
  assert.deepEqual(payload.tiers.heavy.executed.sort(), ['bili', 'tts', 'vision']);
  assert.ok(world.describeCalls() >= 1, '视觉 heavy 应真调 /describe');
  // P1-1：TTS heavy 默认只读 /v1/voices + 资源核对，不做真实合成
  assert.equal(world.ttsCalls(), ttsCallsBefore, 'TTS heavy 默认不应真实合成');
  assert.ok(world.ttsVoicesCalls() >= 1, 'TTS heavy 应读 /v1/voices');
  // P1-1：bili heavy 只做 node --check，不执行 look.mjs
  assert.equal(fs.existsSync(fixture.biliMarker), false, 'bili heavy 默认不应执行 look.mjs（否则会写 bili cache）');
  assert.equal(payload.policy.allowRealCalls, false);
  // 落盘：json/jsonl/last/log 四件套
  for (const file of ['feature-health.json', 'feature-health.jsonl', 'feature-health-last.json', 'feature-health.log']) {
    assert.ok(fs.existsSync(path.join(fixture.stateDir, file)), `缺少落盘 ${file}`);
  }
  const written = JSON.parse(fs.readFileSync(path.join(fixture.stateDir, 'feature-health.json'), 'utf8'));
  assert.equal(written.summary.pass, 13);
  assert.equal(written.checks.length, 13);
  assert.equal(written.policy.allowRealCalls, false);
});

test('集成 WARN：无语音样本/ComfyUI 未启/经验关闭/积压告警等 → WARN 集合正确，无 FAIL', async () => {
  const fixture = await buildFixture(world, 'warn');
  const payload = await runHealth({ ...fixture.options, lightOnly: true });
  assertNoFail(payload, 'WARN 夹具');
  const statuses = statusMap(payload);
  const expectedWarn = ['vision', 'hearing', 'bili', 'draw', 'memory', 'diary', 'qq', 'pet', 'stickers', 'experience'];
  for (const id of expectedWarn) assert.equal(statuses[id], 'WARN', `${id} 应为 WARN，实际 ${statuses[id]}`);
  for (const id of ['schedule', 'room', 'tts']) assert.equal(statuses[id], 'PASS', `${id} 应为 PASS，实际 ${statuses[id]}`);
  assert.equal(payload.summary.fail, 0);
  assert.equal(payload.summary.warn, expectedWarn.length);
  assert.equal(payload.tiers.heavy.ran, false); // --light-only 不跑 heavy
});

test('集成 FAIL：端口关闭/凭据空/卡坏/日记缺/定时任务坏 → FAIL 集合与退出条件', async () => {
  const fixture = await buildFixture(world, 'fail');
  const payload = await runHealth({ ...fixture.options, lightOnly: true });
  const statuses = statusMap(payload);
  const expectedFail = ['vision', 'hearing', 'bili', 'memory', 'diary', 'qq', 'room', 'tts', 'stickers', 'experience', 'schedule'];
  for (const id of expectedFail) assert.equal(statuses[id], 'FAIL', `${id} 应为 FAIL，实际 ${statuses[id]}`);
  assert.deepEqual(payload.summary.failIds.sort(), expectedFail.sort());
  assert.equal(payload.summary.fail, expectedFail.length);
  assert.equal(statuses.draw, 'WARN', '生图未启用只算 WARN');
  assert.equal(statuses.pet, 'PASS');
});

// ════════════════════════════════════════════════════════════════════════
// 6) 分档轮转
// ════════════════════════════════════════════════════════════════════════
test('分档轮转：heavy 6h 内跳过、超过 6h 重跑、light-only 不写 heavy 时间戳', async () => {
  const fixture = await buildFixture(world, 'pass');
  const firstCalls = world.describeCalls();
  // 第一次：没有 last 文件 → heavy 到期
  const first = await runHealth({ ...fixture.options, forceHeavy: false });
  assert.equal(first.tiers.heavy.due, true);
  assert.equal(first.tiers.heavy.ran, true);
  assert.ok(world.describeCalls() > firstCalls, '第一次应真跑视觉实调');
  const lastFile = path.join(fixture.stateDir, 'feature-health-last.json');
  const lastAfterFirst = JSON.parse(fs.readFileSync(lastFile, 'utf8'));
  const heavyAt = lastAfterFirst.heavy.atEpoch;
  assert.ok(heavyAt > 0, 'last 文件应记下 heavy 时间戳');

  // 第二次：才过 1 小时 → heavy 跳过
  const callsBeforeSecond = world.describeCalls();
  const second = await runHealth({ ...fixture.options, now: BASE_NOW + HOUR, forceHeavy: false });
  assert.equal(second.tiers.heavy.due, false);
  assert.equal(second.tiers.heavy.ran, false);
  assert.equal(world.describeCalls(), callsBeforeSecond, '未到 6h 不应重跑视觉实调');
  const lastAfterSecond = JSON.parse(fs.readFileSync(lastFile, 'utf8'));
  assert.equal(lastAfterSecond.heavy.atEpoch, heavyAt, 'heavy 时间戳不应变化');

  // 第三次：过 7 小时 → heavy 重跑
  const callsBeforeThird = world.describeCalls();
  const third = await runHealth({ ...fixture.options, now: BASE_NOW + 7 * HOUR, forceHeavy: false });
  assert.equal(third.tiers.heavy.due, true);
  assert.equal(third.tiers.heavy.ran, true);
  assert.ok(world.describeCalls() > callsBeforeThird, '超过 6h 应重跑视觉实调');
  const lastAfterThird = JSON.parse(fs.readFileSync(lastFile, 'utf8'));
  assert.ok(lastAfterThird.heavy.atEpoch > heavyAt, 'heavy 时间戳应更新');

  // --light-only 不跑 heavy，也不改 heavy 时间戳
  const callsBeforeLightOnly = world.describeCalls();
  const lightOnly = await runHealth({ ...fixture.options, now: BASE_NOW + 14 * HOUR, lightOnly: true });
  assert.equal(lightOnly.tiers.heavy.ran, false);
  assert.equal(world.describeCalls(), callsBeforeLightOnly);
  const lastAfterLightOnly = JSON.parse(fs.readFileSync(lastFile, 'utf8'));
  assert.equal(lastAfterLightOnly.heavy.atEpoch, lastAfterThird.heavy.atEpoch);
});


// ════════════════════════════════════════════════════════════════════════
// 7) 复审回归（2026-11-25）：P1-2 小样本、P2 hung/日记/draw/heavy 时间戳/persist/副作用开关
// ════════════════════════════════════════════════════════════════════════
test('P1-2 QQ 最小样本：1 失败/2 发送 = WARN（样本 <10 不按失败率判 FAIL）', async () => {
  const fixture = await buildFixture(world, 'pass');
  writeBridgeLog(fixture, 1, 2);
  const payload = await runHealth({ ...fixture.options, lightOnly: true });
  const qq = checkById(payload, 'qq');
  assert.equal(qq.status, 'WARN', `1 失败/2 发送应为 WARN，实际 ${qq.status}（${qq.detail}）`);
  assert.ok(!payload.summary.failIds.includes('qq'), '小样本不应进 FAIL 列表');
  assert.match(qq.detail, /样本不足|1\/2/);

  // 对照：失败 3 次（次数阈值）仍必须 FAIL
  const fixture2 = await buildFixture(world, 'pass');
  writeBridgeLog(fixture2, 7, 10);
  const payload2 = await runHealth({ ...fixture2.options, lightOnly: true });
  const qq2 = checkById(payload2, 'qq');
  assert.equal(qq2.status, 'FAIL', `失败 3/10 应 FAIL，实际 ${qq2.status}（${qq2.detail}）`);
});

test('P2 hung 端口：tts/room 端口能连但不回 → FAIL（不再只 WARN）', async () => {
  const fixture = await buildFixture(world, 'pass');
  const payload = await runHealth({
    ...fixture.options,
    lightOnly: true,
    ports: { ...fixture.ports, tts: world.ports.hung, room: world.ports.hung },
  });
  const tts = checkById(payload, 'tts');
  const room = checkById(payload, 'room');
  assert.equal(tts.status, 'FAIL', `hung TTS 应 FAIL，实际 ${tts.status}（${tts.detail}）`);
  assert.match(tts.detail, /挂起|不响应/);
  assert.equal(room.status, 'FAIL', `hung 房间应 FAIL，实际 ${room.status}（${room.detail}）`);
  assert.match(room.detail, /挂起|不响应/);
});

test('P2 heavy 跳过不推进 6h 时间戳：全部 heavy 被跳过时时间戳不动', async () => {
  const fixture = await buildFixture(world, 'pass');
  // 视觉：删掉样本图 → heavy 跳过；bili：凭据空 → light FAIL；tts：端口关闭 → light FAIL
  fs.rmSync(fixture.albumImage, { force: true });
  fs.writeFileSync(path.join(fixture.home, '.dsh/surfcore/bili/credentials.json'), JSON.stringify({ sessdata: '' }));
  const ttsPort = await closedPort();
  const payload = await runHealth({
    ...fixture.options,
    forceHeavy: true,
    ports: { ...fixture.ports, tts: ttsPort },
  });
  assert.equal(payload.tiers.heavy.due, true);
  assert.deepEqual(payload.tiers.heavy.executed, [], '被跳过的 heavy 不应计入 executed');
  assert.equal(payload.tiers.heavy.ran, false, '全部跳过时 heavy.ran 应为 false');
  const last = JSON.parse(fs.readFileSync(path.join(fixture.stateDir, 'feature-health-last.json'), 'utf8'));
  assert.equal(last.heavy, null, '跳过的 heavy 不应推进时间戳（last.heavy 应为 null）');
  const vision = checkById(payload, 'vision');
  assert.equal(vision.heavy.skipped, true, '视觉 heavy 应标记 skipped');
  assert.equal(vision.heavy.ran, false);
  assert.match(vision.heavy.detail, /不推进/);

  // 混合场景：只有视觉跳过、bili/tts 真执行 → 逐项戳：视觉没戳，1 小时后补验视觉、bili/tts 不重跑
  const fixture2 = await buildFixture(world, 'pass');
  fs.rmSync(fixture2.albumImage, { force: true });
  const mixed = await runHealth({ ...fixture2.options, forceHeavy: true });
  assert.deepEqual(mixed.tiers.heavy.executed.sort(), ['bili', 'tts']);
  const lastMixed = JSON.parse(fs.readFileSync(path.join(fixture2.stateDir, 'feature-health-last.json'), 'utf8'));
  assert.equal(lastMixed.heavy.items.vision, undefined, '视觉跳过后不应有逐项 heavy 戳');
  assert.ok(lastMixed.heavy.items.bili && lastMixed.heavy.items.tts, 'bili/tts 执行过应有逐项戳');
  // 恢复样本图，1 小时后（未到 6h）只有视觉到期 → 只补验视觉
  fs.writeFileSync(fixture2.albumImage, 'fake-jpeg-bytes');
  const describeBefore = world.describeCalls();
  const retry = await runHealth({ ...fixture2.options, now: BASE_NOW + HOUR });
  assert.equal(retry.tiers.heavy.due, true, '视觉没验过 → 下一轮仍到期');
  assert.deepEqual(retry.tiers.heavy.executed.sort(), ['vision'], '只补验视觉，bili/tts 不重跑');
  assert.ok(world.describeCalls() > describeBefore, '视觉补验应真调 /describe');
});

test('P2 draw 假 PASS：端口被非 ComfyUI 服务占用 → WARN，不判 PASS', async () => {
  const fixture = await buildFixture(world, 'pass');
  patchConfig(fixture, (cfg) => {
    cfg.socialV2 = { ...(cfg.socialV2 || {}), draw: { ...(cfg.socialV2?.draw || {}), comfyUrl: `http://127.0.0.1:${world.ports.foreign}` } };
  });
  const payload = await runHealth({ ...fixture.options, lightOnly: true });
  const draw = checkById(payload, 'draw');
  assert.equal(draw.status, 'WARN', `非 ComfyUI 占用端口应 WARN，实际 ${draw.status}（${draw.detail}）`);
  assert.match(draw.detail, /不是 ComfyUI|不能证明/);
  assert.equal(draw.data.foreignPort, world.ports.foreign);
});

test('视觉端点：体检探 config.vision.endpoint（生产 8769 同理），不再硬编码 8768', async () => {
  const fixture = await buildFixture(world, 'pass');
  const closedVision = await closedPort();
  // config 指向 mock（可看作生产 8769），同时 --ports vision 故意指向关闭端口：
  // 若实现还读 ports.vision，light 会 FAIL；正确实现应 PASS 且 detail 显示 config 端点。
  patchConfig(fixture, (cfg) => { cfg.vision = { ...(cfg.vision || {}), endpoint: `http://127.0.0.1:${world.ports.vision}` }; });
  const payload = await runHealth({ ...fixture.options, lightOnly: true, ports: { ...fixture.ports, vision: closedVision } });
  const vision = checkById(payload, 'vision');
  assert.equal(vision.status, 'PASS', `应探 config 端点而不是 ports.vision：${vision.detail}`);
  assert.equal(vision.data.endpoint, `http://127.0.0.1:${world.ports.vision}`);
  assert.equal(vision.data.endpointSource, 'config');
  assert.match(vision.detail, new RegExp(`:${world.ports.vision}`));
  assert.ok(!vision.detail.includes(`:${closedVision}`), 'detail 不应出现被覆盖的 ports.vision');

  // 非法 endpoint → 回退 ports.vision（mock），仍 PASS，且 source=invalid-fallback
  patchConfig(fixture, (cfg) => { cfg.vision = { ...(cfg.vision || {}), endpoint: 'not-a-url' }; });
  const fallback = await runHealth({ ...fixture.options, lightOnly: true });
  const v2 = checkById(fallback, 'vision');
  assert.equal(v2.status, 'PASS');
  assert.equal(v2.data.endpointSource, 'invalid-fallback');
  assert.equal(v2.data.endpoint, `http://127.0.0.1:${world.ports.vision}`);

  // heavy 也走同一端点：config 端点有效、ports.vision 关闭 → 真调 mock /describe 并 PASS
  patchConfig(fixture, (cfg) => { cfg.vision = { ...(cfg.vision || {}), endpoint: `http://127.0.0.1:${world.ports.vision}` }; });
  const before = world.describeCalls();
  const heavyPayload = await runHealth({ ...fixture.options, forceHeavy: true, ports: { ...fixture.ports, vision: closedVision } });
  const vHeavy = checkById(heavyPayload, 'vision');
  assert.ok(world.describeCalls() > before, '视觉 heavy 应打 config 端点');
  assert.equal(vHeavy.heavy.ran, true);
  assert.equal(vHeavy.heavy.status, 'PASS', `heavy 应打 config 端点：${vHeavy.heavy.detail}`);
  assert.match(vHeavy.heavy.detail, new RegExp(`:${world.ports.vision}`));
});

test('P2 日记夜间：09:30 前今天缺算正常（WARN）；过了 09:30 才可能 FAIL', async () => {
  const fixture = await buildFixture(world, 'pass');
  fs.rmSync(path.join(fixture.stateDir, `diary/${localDate(BASE_NOW)}.md`), { force: true });
  // 次日 01:00：今天（次日）第 1 段还没到点，昨天（BASE_NOW 当天）也缺 → WARN，不 FAIL
  const night = await runHealth({ ...fixture.options, lightOnly: true, write: false, now: BASE_NOW + 10 * HOUR });
  const dNight = checkById(night, 'diary');
  assert.equal(dNight.status, 'WARN', `凌晨 01:00 应 WARN，实际 ${dNight.status}（${dNight.detail}）`);
  assert.match(dNight.detail, /09:30/);
  // 次日 10:00：已过 09:30，今天+昨天都缺 → FAIL
  const morning = await runHealth({ ...fixture.options, lightOnly: true, write: false, now: BASE_NOW + 19 * HOUR });
  const dMorning = checkById(morning, 'diary');
  assert.equal(dMorning.status, 'FAIL', `过 09:30 后连续两天缺应 FAIL，实际 ${dMorning.status}（${dMorning.detail}）`);
});

test('P2 persist 写失败：按一项 WARN 进 summary（不再静默丢历史）', async () => {
  if (process.getuid && process.getuid() === 0) return; // root 下 chmod 挡不住写，跳过
  const fixture = await buildFixture(world, 'pass');
  fs.chmodSync(fixture.stateDir, 0o555);
  try {
    const payload = await runHealth({ ...fixture.options, lightOnly: true });
    assert.equal(payload.writes.ok, false, '状态目录只读时应落盘失败');
    assert.equal(payload.summary.persistWarn, true, 'summary 应标 persistWarn');
    assert.equal(payload.summary.warn, 1, `PASS 夹具落盘失败应只有 1 个 WARN，实际 ${payload.summary.warn}`);
    assert.equal(payload.summary.total, 14, '落盘失败按第 14 项计入 total');
    assert.ok((payload.summary.persistErrors || []).length >= 1);
  } finally {
    fs.chmodSync(fixture.stateDir, 0o755);
  }
});

test('副作用开关：allowRealCalls=true 才真合成/真跑 CLI（默认关时已覆盖零副作用）', async () => {
  const fixture = await buildFixture(world, 'pass');
  patchConfig(fixture, (cfg) => {
    cfg.featureHealth = { allowRealCalls: true };
  });
  const ttsBefore = world.ttsCalls();
  const payload = await runHealth({ ...fixture.options, forceHeavy: true });
  assert.equal(payload.policy.allowRealCalls, true);
  assert.ok(world.ttsCalls() > ttsBefore, '开关打开后 TTS heavy 应真实合成');
  assert.ok(fs.existsSync(fixture.biliMarker), '开关打开后 bili heavy 应真跑 look.mjs');
});

test('selfcheck 集成：feature-health FAIL 时 stdout 多一行显式告警、JSON 带 fail/failIds', () => {
  const base = mkTmp('selfcheck');
  const root = path.join(base, 'root');
  const scripts = path.join(root, 'scripts');
  const stateDir = path.join(root, 'state');
  const home = path.join(base, 'home');
  fs.mkdirSync(scripts, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.copyFileSync(path.join(HERE, 'selfcheck.py'), path.join(scripts, 'selfcheck.py'));
  fs.writeFileSync(
    path.join(scripts, 'feature-health.mjs'),
    [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "import { fileURLToPath } from 'node:url';",
      "const here = path.dirname(fileURLToPath(import.meta.url));",
      "fs.writeFileSync(path.join(here, '..', 'state', 'feature-health.json'), JSON.stringify({ summary: { pass: 8, warn: 4, fail: 1, failIds: ['qq'] } }));",
      "console.log('功能体检：PASS 8 / WARN 4 / FAIL 1（FAIL: qq）');",
      'process.exit(1);',
      '',
    ].join('\n'),
  );
  const run = spawnSync('/usr/bin/python3', [path.join(scripts, 'selfcheck.py')], {
    encoding: 'utf8',
    cwd: root,
    timeout: 60000,
    env: { ...process.env, HOME: home },
  });
  assert.equal(run.status, 0, `selfcheck 退出码应保持 0（显式升级在 stdout/JSON），实际 ${run.status}：${run.stderr}`);
  const out = String(run.stdout || '');
  assert.match(out, /功能体检：PASS 8 \/ WARN 4 \/ FAIL 1/);
  assert.match(out, /⚠ 功能体检有 FAIL：qq/, `stdout 应有显式告警行，实际：\n${out}`);
  const jsonLine = out.split('\n').find((ln) => ln.startsWith('JSON='));
  assert.ok(jsonLine, 'stdout 应有 JSON= 行');
  const parsed = JSON.parse(jsonLine.slice(5));
  assert.equal(parsed.featureHealth.status, 'FAIL');
  assert.equal(parsed.featureHealth.fail, 1);
  assert.deepEqual(parsed.featureHealth.failIds, ['qq']);
  assert.equal(parsed.featureHealth.ok, false);
});

// ════════════════════════════════════════════════════════════════════════
// 8) CLI：stdout 一行 + FAIL 退出码
// ════════════════════════════════════════════════════════════════════════
test('CLI：--help 可读；FAIL 夹具 stdout 恰好一行汇总且退出码 1', async () => {
  const help = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /功能体检/);
  assert.match(help.stdout, /--force-heavy/);

  const fixture = await buildFixture(world, 'fail');
  const run = spawnSync(
    process.execPath,
    [
      SCRIPT,
      '--root', fixture.root,
      '--home', fixture.home,
      '--state-dir', fixture.stateDir,
      '--ports', JSON.stringify({ ...fixture.ports, comfyui: fixture.ports.comfyui }),
      '--now', String(BASE_NOW),
      '--force-heavy',
    ],
    { encoding: 'utf8', timeout: 60000 },
  );
  const stdoutLines = String(run.stdout || '').trim().split('\n').filter(Boolean);
  assert.equal(stdoutLines.length, 1, `stdout 应恰好一行，实际：\n${run.stdout}`);
  assert.match(stdoutLines[0], /^功能体检：PASS \d+ \/ WARN \d+ \/ FAIL \d+（FAIL: .+）$/);
  assert.equal(run.status, 1, `有 FAIL 时退出码应为 1，实际 ${run.status}（stderr: ${String(run.stderr || '').slice(0, 300)}）`);
  const written = JSON.parse(fs.readFileSync(path.join(fixture.stateDir, 'feature-health.json'), 'utf8'));
  for (const id of ['vision', 'tts', 'room', 'qq']) {
    assert.ok(written.summary.failIds.includes(id), `CLI FAIL 结果应含 ${id}，实际 ${written.summary.failIds.join(',')}`);
  }
  assert.ok(written.summary.fail >= 10, `CLI FAIL 数量应 >=10，实际 ${written.summary.fail}`);
});

// ── 跑测试 ──────────────────────────────────────────────────────────────
(async () => {
  world = await startMockWorld();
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
  }
  console.log(`\ntest-feature-health：${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
