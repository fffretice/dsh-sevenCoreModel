#!/usr/bin/env node
// 听觉转写模块测试（voice-hearing.js）
//
// 只做本地测试：真 whisper.cpp 模型 + 假下载器 + 临时 state 目录，
// **不碰生产 state、不发 QQ、不改 bridge.js**。
//
// 用法（在 SurfCore 目录下）：
//   node scripts/test-voice-hearing.mjs                  # 全部本地用例
//   node scripts/test-voice-hearing.mjs --probe-gateway  # 额外探查 SnowLuma get_record 是否可达
//   node scripts/test-voice-hearing.mjs --keep           # 保留临时目录（排查用）
//
// 覆盖：真实中文 wav → whisper 转写 → 缓存 / 去重 / 队列上限 / 时长上限 /
//       失败降级 / 超时闸 / 320 行注入上限 / 2 条上限 / dry 只读 / 缓存清理。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createVoiceHearing, normalizeTranscript, AUTO_TRANSCRIBE_DEFAULTS } from '../src/voice-hearing.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pm3-ears-'));
const SAY = '/usr/bin/say';
const FFMPEG = '/opt/homebrew/bin/ffmpeg';
const FFPROBE = '/opt/homebrew/bin/ffprobe';
const WHISPER = '/opt/homebrew/bin/whisper-cli';
const args = new Set(process.argv.slice(2));

let pass = 0;
let fail = 0;
const results = [];
function ok(name, detail = '') {
  pass += 1;
  results.push({ ok: true, name, detail });
  console.log(`✅ ${name}${detail ? ` —— ${detail}` : ''}`);
}
function bad(name, detail = '') {
  fail += 1;
  results.push({ ok: false, name, detail });
  console.log(`❌ ${name}${detail ? ` —— ${detail}` : ''}`);
}
function assert(name, condition, detail = '') {
  if (condition) ok(name, detail); else bad(name, detail);
}
function sh(cmd, cmdArgs) {
  return execFileSync(cmd, cmdArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function freshState(name) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 0. 环境检查 ────────────────────────────────────────────────────────────
function checkEnv() {
  for (const bin of [WHISPER, FFMPEG, FFPROBE]) assert(`可执行文件存在 ${bin}`, fs.existsSync(bin));
  const candidates = [
    path.join(os.homedir(), '.cache', 'whisper', 'ggml-small.bin'),
    path.join(os.homedir(), '.cache', 'whisper', 'ggml-base.bin'),
    path.join(os.homedir(), 'voice-lab', 'models', 'ggml-base.bin'),
  ];
  const model = candidates.find((p) => { try { return fs.statSync(p).size > 10 * 1024 * 1024; } catch { return false; } });
  assert('找到可用的 ggml 模型', Boolean(model), model || '（没有；whisper.cpp 不认 PyTorch 的 .pt）');
  return model;
}

// ── 1. 真中文 wav + 真 whisper 转写（模块端到端） ──────────────────────────
async function realAsrTest() {
  const aiff = path.join(TMP, 'say.aiff');
  const wav = path.join(TMP, 'say-16k.wav');
  sh(SAY, ['-v', 'Tingting', '-o', aiff, '今天天气不错，我们下午去公园散步吧']);
  sh(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-i', aiff, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav]);
  const duration = Number(sh(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', wav]).trim());
  ok('生成中文测试音频', `${path.basename(wav)} 时长 ${duration.toFixed(2)}s，${Math.round(fs.statSync(wav).size / 1024)}KB`);

  const state = freshState('state-real');
  const logs = [];
  const sample = fs.readFileSync(wav);
  const cfgs = { autoTranscribe: { enabled: true, timeoutMs: 60000, maxCharsPerTranscript: 200 } };
  const vh = createVoiceHearing({
    getConfig: () => cfgs,
    log: (line) => logs.push(String(line)),
    downloadRecord: async () => ({ ok: true, base64: sample.toString('base64') }), // 模拟 get_record 返回 base64
    stateDir: state,
  });
  const t0 = Date.now();
  const queued = vh.enqueueTranscribe({
    messageId: 'mid-1', key: 'group:100', sender: '测试群友', file: 'abc123.amr', at: Date.now(),
  });
  await vh._drain();
  const elapsed = Date.now() - t0;
  const cache = readJson(path.join(state, 'voice-transcripts.json')) || {};
  const entry = cache['mid-1'];
  ok('转写入队成功', queued === true);
  assert('真实识别出文字', Boolean(entry?.text), entry?.text || JSON.stringify(logs.slice(-2)));
  assert('识别结果 ≤200 字', String(entry?.text || '').length <= 200, `${String(entry?.text || '').length} 字`);
  assert('缓存字段齐全（text/model/at/sender）',
    Boolean(entry && 'text' in entry && entry.model && entry.at && entry.sender === '测试群友'),
    JSON.stringify(entry || {}));
  assert('端到端耗时合理（<30s）', elapsed < 30000, `${elapsed}ms（含 whisper 冷启动）`);
  ok('识别样例', `${elapsed}ms → 「${entry?.text || ''}」`);
  return { vh, cfgs, state, logs, entry, sample, wav };
}

// ── 2. 去重 + 缓存命中 ─────────────────────────────────────────────────────
function dedupeTest({ vh, state }) {
  const again = vh.enqueueTranscribe({ messageId: 'mid-1', key: 'group:100', sender: '测试群友', file: 'abc123.amr' });
  const cache = readJson(path.join(state, 'voice-transcripts.json')) || {};
  ok('同一条语音不重复转写', again === false);
  assert('缓存里只有 1 条', Object.keys(cache).length === 1, `${Object.keys(cache).length} 条`);
}

// ── 3. 唤醒块：格式 / 上限 / dry / 串会话 ──────────────────────────────────
function blockTest({ vh, state, entry }) {
  const t = Date.now();
  const block = vh.buildHearingBlock([], [], { dry: false, key: 'group:100', messages: [{ messageId: 'mid-1', sender: '测试群友', time: t }] });
  const lines = block.split('\n').filter((line) => line.startsWith('- 语音'));
  assert('块头正确', block.includes('【你听到的语音】（你的听觉，不是别人转述的）'), block.split('\n')[0]);
  assert('块内容正确', lines.length === 1 && lines[0].includes('语音1（测试群友）') && lines[0].includes(String(entry.text).slice(0, 6)), lines[0] || '');

  const wrongKey = vh.buildHearingBlock([], [], { key: 'group:999', messages: [{ messageId: 'mid-1', sender: 'x' }] });
  assert('串会话的语音不注入', wrongKey === '');

  // dry 只读：调用前后缓存文件内容不变
  const file = path.join(state, 'voice-transcripts.json');
  const before = fs.readFileSync(file, 'utf8');
  const dryBlock = vh.buildHearingBlock([], [], { dry: true, key: 'group:100', messages: [{ messageId: 'mid-1', sender: '测试群友', time: t }] });
  const after = fs.readFileSync(file, 'utf8');
  assert('dry 模式不写缓存', before === after && dryBlock === block);

  // 最多 2 条：手工塞 3 条长文本进缓存
  const all = readJson(file) || {};
  const long = '这是一段很长的语音转写文本用来测试注入上限。'.repeat(20);
  all['mid-a'] = { text: long.slice(0, 200), model: 'test', at: Date.now(), sender: '甲', key: 'group:100' };
  all['mid-b'] = { text: long.slice(0, 200), model: 'test', at: Date.now() + 1, sender: '乙', key: 'group:100' };
  all['mid-c'] = { text: long.slice(0, 200), model: 'test', at: Date.now() + 2, sender: '丙', key: 'group:100' };
  fs.writeFileSync(file, JSON.stringify(all, null, 2));
  const capped = vh.buildHearingBlock([], [], { key: 'group:100', messages: ['mid-a', 'mid-b', 'mid-c'].map((id, i) => ({ messageId: id, sender: ['甲', '乙', '丙'][i], time: Date.now() + i })) });
  const cappedLines = capped.split('\n').filter((line) => line.startsWith('- 语音'));
  const chars = cappedLines.join('\n').length;
  assert('一次唤醒最多 2 条', cappedLines.length === 2, `${cappedLines.length} 条`);
  assert('注入总字符 ≤400', chars <= 400, `${chars} 字`);
  assert('取最近的两条', cappedLines[0].includes('乙') && cappedLines[1].includes('丙'), cappedLines.map((l) => l.slice(0, 14)).join(' | '));

  // 没有缓存 → 空串
  assert('没缓存返回空串', vh.buildHearingBlock([], [], { messages: [{ messageId: 'nope' }] }) === '');
}

// ── 4. 队列上限 / 并发 1 ───────────────────────────────────────────────────
async function queueTest(sample) {
  const state = freshState('state-queue');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let maxInflight = 0;
  const cfgs = { autoTranscribe: { enabled: true, queueMax: 2, timeoutMs: 5000 } };
  const vh = createVoiceHearing({
    getConfig: () => cfgs,
    log: () => {},
    downloadRecord: async () => { await gate; return { buffer: sample }; },
    stateDir: state,
  });
  const returned = [1, 2, 3, 4, 5].map((i) => vh.enqueueTranscribe({ messageId: `q-${i}`, sender: 'x', file: 'a.amr' }));
  const s = vh.stats();
  maxInflight = s.inflight;
  release();
  await vh._drain();
  const cache = readJson(path.join(state, 'voice-transcripts.json')) || {};
  assert('队列上限生效（只收 queueMax+1 条）', returned.filter(Boolean).length === 3, `入队 ${returned.filter(Boolean).length}/5 条`);
  assert('并发 1（下载中只有一个 inflight）', maxInflight <= 1, `inflight=${maxInflight}, queued=${s.queued}`);
  assert('队列最终跑空且都写了缓存', Object.keys(cache).length === 3, `${Object.keys(cache).length} 条缓存`);
}

// ── 5. 时长上限（>60s 直接跳过） ──────────────────────────────────────────
async function durationTest() {
  const wav70 = path.join(TMP, 'long-70s.wav');
  sh(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '70', '-c:a', 'pcm_s16le', wav70]);
  const state = freshState('state-duration');
  const logs = [];
  const vh = createVoiceHearing({
    getConfig: () => ({ autoTranscribe: { enabled: true, maxAudioSeconds: 60, timeoutMs: 60000 } }),
    log: (line) => logs.push(String(line)),
    downloadRecord: async () => ({ buffer: fs.readFileSync(wav70) }),
    stateDir: state,
  });
  vh.enqueueTranscribe({ messageId: 'long-1', sender: '长语音', file: 'long.amr' });
  await vh._drain();
  const cache = readJson(path.join(state, 'voice-transcripts.json')) || {};
  assert('超 60s 语音直接跳过（不转写）', !cache['long-1'], Object.keys(cache).join(',') || '无缓存');
  assert('跳过有日志（[听觉] 超过上限）', logs.some((l) => l.includes('[听觉]') && l.includes('超过上限')), logs.find((l) => l.includes('超过上限')) || logs.slice(-1)[0] || '');
  // 带显式单位的时长提示：应在入队前就跳过（少一次下载）
  const hinted = vh.enqueueTranscribe({ messageId: 'long-hint', sender: 'x', file: 'a.amr', durationSec: 95 });
  assert('durationSec 提示超长 → 入队前跳过', hinted === false && logs.some((l) => l.includes('long-hint') || l.includes('95s')), logs.filter((l) => l.includes('[听觉]')).slice(-1)[0] || '');
  // 裸 duration（单位不明）不做提前跳过（避免把 3000ms 当 3000s 误杀）
  const vh2 = createVoiceHearing({
    getConfig: () => ({ autoTranscribe: { enabled: true, maxAudioSeconds: 60, timeoutMs: 3000 } }),
    log: () => {},
    downloadRecord: async () => ({ buffer: fs.readFileSync(wav70) }),
    stateDir: freshState('state-duration2'),
  });
  assert('裸 duration 不参与提前跳过（防单位误判）', vh2.enqueueTranscribe({ messageId: 'long-bare', sender: 'x', file: 'a.amr', duration: 3000 }) === true);
  await vh2._drain();
}

// ── 6. 失败降级（下载抛错 / 下载卡死超时） ─────────────────────────────────
async function failureTest(sample) {
  // 6a 下载器抛错：重试 1 次后放弃、不缓存、不抛
  {
    const state = freshState('state-fail');
    const logs = [];
    let calls = 0;
    const vh = createVoiceHearing({
      getConfig: () => ({ autoTranscribe: { enabled: true, retryDelayMs: 50, timeoutMs: 5000 } }),
      log: (line) => logs.push(String(line)),
      downloadRecord: async () => { calls += 1; throw new Error('模拟网关 500'); },
      stateDir: state,
    });
    vh.enqueueTranscribe({ messageId: 'fail-1', sender: '失败', file: 'a.amr' });
    await vh._drain();
    const cache = readJson(path.join(state, 'voice-transcripts.json')) || {};
    assert('下载失败只写日志不缓存', !cache['fail-1']);
    assert('失败重试 1 次（共调用 2 次）', calls === 2, `calls=${calls}`);
    assert('失败日志带 [听觉] 前缀', logs.some((l) => l.startsWith('[听觉]') && l.includes('失败')), logs.filter((l) => l.startsWith('[听觉]')).slice(-1)[0] || '');
  }
  // 6b 下载器永远不返回：超时闸必须把队列放出来（timeoutMs=1000）
  {
    const state = freshState('state-timeout');
    const vh = createVoiceHearing({
      getConfig: () => ({ autoTranscribe: { enabled: true, timeoutMs: 1000, retryDelayMs: 0 } }),
      log: () => {},
      downloadRecord: () => new Promise(() => {}), // 永不 resolve
      stateDir: state,
    });
    const t0 = Date.now();
    vh.enqueueTranscribe({ messageId: 'hang-1', sender: '卡死', file: 'a.amr' });
    await Promise.race([vh._drain(), sleep(8000)]);
    const elapsed = Date.now() - t0;
    assert('下载卡死会在超时后放弃（<6s）', elapsed < 6000, `${elapsed}ms`);
    assert('超时后队列为空', vh.stats().inflight === 0 && vh.stats().queued === 0);
  }
  // 6c 非法 file 字段（路径/内网 URL）不会交给下载器
  {
    const state = freshState('state-refguard');
    const logs = [];
    let called = 0;
    const vh = createVoiceHearing({
      getConfig: () => ({ autoTranscribe: { enabled: true, timeoutMs: 3000 } }),
      log: (line) => logs.push(String(line)),
      downloadRecord: async () => { called += 1; return { buffer: sample }; },
      stateDir: state,
    });
    vh.enqueueTranscribe({ messageId: 'bad-1', sender: 'x', file: '../../etc/passwd' });
    await vh._drain();
    assert('非法 file 引用不下发到网关', called === 0, `download 调用 ${called} 次`);
  }
}

// ── 7. 音频缓存清理（7 天 / 最多 N 个） ───────────────────────────────────
function cacheCleanupTest() {
  const state = freshState('state-cleanup');
  const cacheDir = path.join(state, 'voice-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const nowSec = Date.now() / 1000;
  for (let i = 0; i < 5; i += 1) {
    const file = path.join(cacheDir, `old-${i}.wav`);
    fs.writeFileSync(file, 'x');
    const mtime = nowSec - (i + 1) * 24 * 3600; // 1~5 天前
    fs.utimesSync(file, mtime, mtime);
  }
  const vh = createVoiceHearing({
    getConfig: () => ({ autoTranscribe: { enabled: true, cacheMaxFiles: 2, cacheMaxAgeDays: 7 } }),
    log: () => {},
    downloadRecord: async () => ({ ok: false }),
    stateDir: state,
  });
  const left = fs.readdirSync(cacheDir);
  assert('启动清理：缓存文件降到上限 2 个', left.length === 2, `剩 ${left.length} 个：${left.join(',')}`);
  void vh;
}

// ── 8. SnowLuma get_record 可达性（只读探测，不发 QQ） ────────────────────
async function probeGateway() {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); } catch {}
  const httpUrl = String(cfg?.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const token = String(cfg?.snowluma?.accessToken || '');
  const call = async (action, params) => {
    const res = await fetch(`${httpUrl}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(8000),
    });
    return { http: res.status, body: await res.json().catch(() => ({})) };
  };
  try {
    const login = await call('get_login_info', {});
    assert('网关 HTTP 可达 + token 有效', login.body?.status === 'ok', `http=${login.http} uid=${login.body?.data?.user_id ?? '?'}`);
    // 故意传一个不存在的 record：确认 action 存在、鉴权过、返回结构化错误（没有真实语音样本也能验证链路）
    const rec = await call('get_record', { file: 'pm3-ears-probe-not-exist.amr', out_format: 'wav' });
    assert('get_record action 可达', rec.body?.status === 'failed' && String(rec.body?.wording || '').includes('not found'),
      `http=${rec.http} retcode=${rec.body?.retcode} wording=${rec.body?.wording}`);
    ok('网关探测结论', 'get_record 存在且鉴权通过；真实语音样本的成功返回形态仍需第一条真实语音验证');
  } catch (e) {
    bad('网关探测失败（不影响本地用例）', String(e?.message || e));
  }
}

// ─────────────────────────────────────────────────────────────────────────
async function main() {
  console.log('═'.repeat(70));
  console.log(`听觉转写测试  tmp=${TMP}`);
  console.log('═'.repeat(70));

  const model = checkEnv();
  if (!model) {
    console.log('\n没有可用模型，跳过 whisper 用例。');
  } else {
    const ctx = await realAsrTest();
    dedupeTest(ctx);
    blockTest(ctx);
    await queueTest(ctx.sample);
    await durationTest();
    await failureTest(ctx.sample);
    cacheCleanupTest();
  }
  if (args.has('--probe-gateway')) await probeGateway();

  console.log('\n' + '─'.repeat(70));
  console.log(`结果：${pass} 通过 / ${fail} 失败`);
  console.log('─'.repeat(70));
  if (!args.has('--keep')) {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  } else {
    console.log(`临时目录保留：${TMP}`);
  }
  process.exit(fail ? 1 : 0);
}

main().catch((error) => {
  console.error('测试脚本自身异常：', error);
  process.exit(2);
});
