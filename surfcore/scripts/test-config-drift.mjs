#!/usr/bin/env node
/**
 * scripts/test-config-drift.mjs
 * ------------------------------------------------------------------
 * 配置双源漂移检查（scripts/config-drift.mjs）的单元 + CLI + 真实仓库回归：
 *   1) 敏感路径判定：凭据/个人 ID 路径标 sensitive；tokenGuard / moodPatience.groups /
 *      quietHours.allow 等「名字里带 token/groups/allow」的普通调参键不得误判；
 *   2) diffConfigs：missing / exampleOnly / changed 语义；敏感 changed 不带取值；
 *      非敏感数字/布尔才展示取值；字符串不打印；
 *   3) 脱敏检查：example 里出现 live 的敏感值/个人 ID → high>0（只给掩码），退出码仍为 0；
 *   4) CLI：--json / 人读 / --live --example / 错误退出 2 / --help；
 *   5) 真实仓库：非敏感缺失=0、missing 全为 sensitive、high=0、example 关键节齐全、
 *      role.maxInjectChars 已对齐、example 不含 live 凭据/个人 ID。
 * 运行：node scripts/test-config-drift.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { isSensitivePath, flattenConfig, diffConfigs, collectSensitiveTokens, findSensitiveLeaks } from './config-drift.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SCRIPT = path.join(HERE, 'config-drift.mjs');
const EXAMPLE = path.join(ROOT, 'config.example.json');
const LIVE = path.join(ROOT, 'config.json');

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
const tmpDirs = [];
function tmpDir(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `config-drift-${tag}-`));
  tmpDirs.push(d);
  return d;
}
function writeJson(file, obj) { fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n'); }
function runCli(args, opts = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', cwd: ROOT, timeout: 30000, ...opts });
}

// ── 1) 敏感路径判定 ──────────────────────────────────────────────────────
test('isSensitivePath：凭据/个人 ID 命中；普通调参键不误判', () => {
  const yes = [
    'snowluma.accessToken', 'consoleToken', 'webSearch.apiKey', 'webSearch.apiKeyEnv'.replace('Env', ''),
    'dsh.authToken', 'ownerQQ', 'purpose.ownerUin', 'allow.private', 'allow.groups',
    'deny.private', 'deny.groups', 'admin.qq',
    'socialV2.groupAliases.1000000002', 'socialV2.groupInterests.1000000002.topics.PCR',
    'socialV2.tokenGuard.groupWakesPerDay.1000000002', 'socialV2.tokenGuard.groupHourlyWakes.1000000003',
    'socialV2.voice.opportunity.allowGroups', 'socialV2.voice.trigger.groups', 'socialV2.voice.trigger.members',
    'socialV2.groupSilence.groups', 'socialV2.draw.selfPrompt',
    'biliBridge.dynamics.groups', 'biliBridge.share.groups',
    'experience.envs', 'realityIntel.location.name', 'realityIntel.nasaKey',
    'socialV2.wake.triggers.speakerIds',
  ];
  for (const p of yes) assert.equal(isSensitivePath(p), true, `应判敏感：${p}`);

  const no = [
    'role.maxInjectChars', 'memoryCard.maxRecords', 'memoryCard.warnChars', 'vision.endpoint',
    'socialV2.tokenGuard.maxDailyCostCNY', 'socialV2.tokenGuard.maxWakesPerDay',
    'socialV2.moodPatience.groups.main.baseTarget', 'socialV2.moodPatience.groups.flip.softcap',
    'socialV2.quietHours.allow', 'socialV2.quietHours.enabled', 'socialV2.quietHours.start',
    'socialV2.ownerCallName', 'socialV2.bracketStyle.mode', 'socialV2.recentEvents.firstTurn.mode',
    'allowAllWhenEmpty', 'experience.envCulture.enabled', 'bili.fullwatch.enabled',
    'socialV2.voice.opportunity.maxGroupPerDay', 'socialV2.voice.opportunity.enabled',
  ];
  for (const p of no) assert.equal(isSensitivePath(p), false, `不应判敏感：${p}`);
});

// ── 2) diffConfigs 语义 ──────────────────────────────────────────────────
test('diffConfigs：missing/exampleOnly/changed 分类正确；敏感 changed 不带取值；字符串不打印', () => {
  const live = {
    snowluma: { accessToken: 'LIVE-SECRET-TOKEN-abcdefghijklmnop' },
    ownerQQ: 987654321,
    role: { maxInjectChars: 7200 },
    vision: { endpoint: 'http://127.0.0.1:8769' },
    socialV2: {
      tools: { sendImage: true },
      groupAliases: { '1000000002': '我的群' },
      moodPatience: { groups: { main: { baseTarget: 0.76 } } },
      quietHours: { allow: ['atMention'] },
    },
    onlyLive: 1,
  };
  const example = {
    snowluma: { accessToken: '' },
    ownerQQ: null,
    role: { maxInjectChars: 6000 },
    socialV2: {
      tools: { sendImage: false },
      groupAliases: {},
      moodPatience: { groups: { main: { baseTarget: 0.7 } } },
      quietHours: { allow: ['atMention'] },
    },
    exampleOnly: true,
  };
  const r = diffConfigs(live, example);
  assert.equal(r.ok, true);
  assert.equal(r.counts.sensitiveLeaks, 0);
  assert.equal(r.counts.high, 0);

  const missMap = Object.fromEntries(r.missingInExample.map((x) => [x.path, x.sensitive]));
  assert.equal(missMap['vision.endpoint'], false);
  assert.equal(missMap['onlyLive'], false);
  assert.equal(missMap['socialV2.groupAliases.1000000002'], true, '群号键应标敏感');
  assert.equal(r.counts.missingNonSensitive, 2);
  assert.equal(r.counts.missingSensitive, 1);

  const onlyMap = Object.fromEntries(r.exampleOnly.map((x) => [x.path, x.sensitive]));
  assert.equal(onlyMap['exampleOnly'], false);

  const chMap = Object.fromEntries(r.changed.map((x) => [x.path, x]));
  // 敏感 changed：只给路径/类型，不带取值
  for (const p of ['snowluma.accessToken', 'ownerQQ']) {
    assert.ok(chMap[p], `changed 应含 ${p}`);
    assert.equal(chMap[p].sensitive, true);
    assert.ok(!('live' in chMap[p]) && !('example' in chMap[p]), `敏感键 ${p} 不应带取值`);
  }
  // 非敏感数字/布尔：展示取值
  assert.equal(chMap['role.maxInjectChars'].sensitive, false);
  assert.equal(chMap['role.maxInjectChars'].live, 7200);
  assert.equal(chMap['role.maxInjectChars'].example, 6000);
  assert.equal(chMap['socialV2.tools.sendImage'].live, true);
  assert.equal(chMap['socialV2.tools.sendImage'].example, false);
  assert.equal(chMap['socialV2.moodPatience.groups.main.baseTarget'].live, 0.76);
  // 相等的键不算 changed
  assert.equal(chMap['socialV2.quietHours.allow'], undefined, '值相同不应进 changed');
  // 非敏感字符串：即使值不同也不打印取值（避免个人文本进报告）
  const r2 = diffConfigs({ ackMessage: 'live 的私人话术', x: 1 }, { ackMessage: '模板话术', x: 1 });
  const ack = r2.changed.find((x) => x.path === 'ackMessage');
  assert.ok(ack && !('live' in ack) && !('example' in ack), '非敏感字符串 changed 也不带取值');
});

// ── 3) 脱敏检查 ──────────────────────────────────────────────────────────
test('findSensitiveLeaks：example 出现 live 凭据/QQ/群号 → high；只输出掩码，不输出原值', () => {
  const live = {
    snowluma: { accessToken: 'LIVE-SECRET-TOKEN-abcdefghijklmnop' },
    ownerQQ: 987654321,
    allow: { groups: [1000000002] },
    socialV2: { groupAliases: { '1000000003': '某群' }, draw: { selfPrompt: '1girl, solo, light blue short hair, white flower hair ornament' } },
  };
  const tokens = collectSensitiveTokens(live);
  assert.ok(tokens.has('LIVE-SECRET-TOKEN-abcdefghijklmnop'));
  assert.ok(tokens.has('987654321'));
  assert.ok(tokens.has('1000000002'));
  assert.ok(tokens.has('1000000003'));
  assert.ok(tokens.has('1girl, solo, light blue short hair, white flower hair ornament'), '出图提示词整体应算敏感值');
  // 普通调参数字不应被收集
  const clean = collectSensitiveTokens({ socialV2: { moodPatience: { groups: { main: { cooldownMs: 180000 } } } } });
  assert.equal(clean.has('180000'), false, 'moodPatience 的调参数字不应被当敏感值');

  const leakyRaw = JSON.stringify({
    snowluma: { accessToken: 'LIVE-SECRET-TOKEN-abcdefghijklmnop' },
    ownerQQ: 987654321,
    allow: { groups: [1000000002] },
    extra: '1000000003',
  });
  const leaks = findSensitiveLeaks(live, leakyRaw);
  assert.ok(leaks.length >= 4, `应至少报 4 处，实际 ${leaks.length}`);
  for (const l of leaks) assert.equal(l.severity, 'high');
  const joined = JSON.stringify(leaks);
  assert.ok(!joined.includes('LIVE-SECRET-TOKEN-abcdefghijklmnop'), '不得回显完整 token');
  assert.ok(!joined.includes('987654321') && !joined.includes('1000000002'), '不得回显完整 QQ/群号');
  assert.ok(leaks.some((l) => l.path === 'snowluma.accessToken' && l.masked.includes('…')));

  // 脱敏后的 example → 0
  assert.equal(findSensitiveLeaks(live, JSON.stringify({ snowluma: { accessToken: '' }, ownerQQ: null, allow: { groups: [123456789] } })).length, 0);
});

// ── 4) CLI ───────────────────────────────────────────────────────────────
function fixture(tag, live, example, rawExample = null) {
  const dir = tmpDir(tag);
  const liveF = path.join(dir, 'live.json');
  const exF = path.join(dir, 'example.json');
  writeJson(liveF, live);
  if (rawExample != null) fs.writeFileSync(exF, rawExample);
  else writeJson(exF, example);
  return { liveF, exF };
}

test('CLI：--json 机读；脱敏 fixture high 0；退出码 0', () => {
  const live = {
    snowluma: { accessToken: 'LIVE-SECRET-TOKEN-abcdefghijklmnop' },
    ownerQQ: 987654321,
    role: { maxInjectChars: 7200 },
    vision: { endpoint: 'http://127.0.0.1:8769' },
  };
  const example = { snowluma: { accessToken: '' }, ownerQQ: null, role: { maxInjectChars: 6000 }, exampleOnly: true };
  const { liveF, exF } = fixture('clean', live, example);
  const r = runCli(['--json', '--live', liveF, '--example', exF]);
  assert.equal(r.status, 0, `应退出 0：${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.tool, 'config-drift');
  assert.equal(out.ok, true);
  assert.equal(out.counts.missingNonSensitive, 1);
  assert.equal(out.counts.high, 0);
  assert.equal(out.sensitiveLeaks.length, 0);
  assert.ok(out.missingInExample.some((x) => x.path === 'vision.endpoint' && x.sensitive === false));
  assert.ok(out.changed.some((x) => x.path === 'role.maxInjectChars' && x.live === 7200 && x.example === 6000));
  // 输出不含 live 敏感原值
  assert.ok(!r.stdout.includes('LIVE-SECRET-TOKEN-abcdefghijklmnop'), 'JSON 不得回显 live token');
  assert.ok(!r.stdout.includes('987654321'), 'JSON 不得回显 live ownerQQ');
});

test('CLI：example 泄漏 live 凭据 → high>0 / ok:false，但退出码仍为 0（只报告不阻断）', () => {
  const live = { snowluma: { accessToken: 'LIVE-SECRET-TOKEN-abcdefghijklmnop' }, ownerQQ: 987654321 };
  const example = { snowluma: { accessToken: 'LIVE-SECRET-TOKEN-abcdefghijklmnop' }, ownerQQ: 987654321 };
  const { liveF, exF } = fixture('leaky', live, example);
  const r = runCli(['--json', '--live', liveF, '--example', exF]);
  assert.equal(r.status, 0, '有泄漏也只报告，退出码仍为 0');
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.counts.high, 2);
  assert.equal(out.sensitiveLeaks.length, 2);
  assert.ok(out.sensitiveLeaks.every((x) => x.severity === 'high' && x.masked.includes('…')));
  assert.ok(!r.stdout.includes('LIVE-SECRET-TOKEN-abcdefghijklmnop'), '泄漏报告也不能回显完整值');
  assert.ok(!r.stdout.includes('987654321'), '泄漏报告也不能回显完整 QQ');

  const human = runCli(['--live', liveF, '--example', exF]);
  assert.equal(human.status, 0);
  assert.match(human.stdout, /high 2/);
  assert.match(human.stdout, /❌/);
  assert.ok(!human.stdout.includes('LIVE-SECRET-TOKEN-abcdefghijklmnop'), '人读报告也不能回显完整值');
});

test('CLI：人读输出包含计数/脱敏结论；--help；错误路径退出 2', () => {
  const live = { a: 1, token: 'LONG-SECRET-TOKEN-1234567890', allow: { groups: [1000000002] } };
  const example = { a: 2, token: '', allow: { groups: [] } };
  const { liveF, exF } = fixture('human', live, example);
  const human = runCli(['--live', liveF, '--example', exF]);
  assert.equal(human.status, 0);
  assert.match(human.stdout, /\[config-drift\] live=live\.json/);
  assert.match(human.stdout, /missingInExample/);
  assert.match(human.stdout, /example 脱敏：high 0/);
  assert.match(human.stdout, /\[sensitive\]/);
  assert.match(human.stdout, /allow\.groups/);
  assert.ok(!human.stdout.includes('LONG-SECRET-TOKEN-1234567890'), '人读输出不得回显 token');
  assert.ok(!human.stdout.includes('1000000002'), '人读输出不得回显群号（敏感 changed 只列路径）');

  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /配置双源漂移检查/);

  const missing = runCli(['--json', '--live', path.join(ROOT, 'no-such-live.json'), '--example', exF]);
  assert.equal(missing.status, 2, '读不到文件应退出 2');
  assert.match(missing.stderr, /config-drift/);

  const badDir = tmpDir('bad');
  const bad = path.join(badDir, 'bad.json');
  fs.writeFileSync(bad, '{ bad json');
  const badRun = runCli(['--json', '--live', bad, '--example', exF]);
  assert.equal(badRun.status, 2, '坏 JSON 应退出 2');
  assert.match(badRun.stderr, /JSON 解析失败/);
});

// ── 5) 真实仓库回归 ──────────────────────────────────────────────────────
test('真实仓库：example 非敏感缺失=0、missing 全 sensitive、high=0、关键节齐全且无 live 凭据/ID', () => {
  // 发布包不携带生产 config.json：用模板派生一份临时 live（把敏感示例值改成 live 专属值）
  // 自洽检查模板完整性/脱敏/关键节；参考部署上仍用真实 config.json。
  const liveForTest = (() => {
    if (fs.existsSync(LIVE)) return LIVE;
    const ex = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
    if (ex.realityIntel) ex.realityIntel.nasaKey = 'LIVE_ONLY_TEST_KEY';
    if (ex.socialV2?.draw) ex.socialV2.draw.selfPrompt = 'live-only test prompt';
    const p = path.join(tmpDir('live'), 'config.json');
    fs.writeFileSync(p, JSON.stringify(ex));
    return p;
  })();
  assert.ok(fs.existsSync(liveForTest), '缺少 config.json / config.example.json');
  assert.ok(fs.existsSync(EXAMPLE), '缺少 config.example.json');
  const r = runCli(['--json', '--live', liveForTest, '--example', EXAMPLE]);
  assert.equal(r.status, 0, `应退出 0：${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.counts.missingNonSensitive, 0, `非敏感缺失应清零，实际：${out.missingInExample.filter((x) => !x.sensitive).map((x) => x.path).join(', ')}`);
  assert.ok(out.missingInExample.every((x) => x.sensitive), 'missing 只应剩敏感键（模板不复制凭据/个人 ID）');
  assert.equal(out.counts.high, 0, 'example 不得出现 live 敏感值/个人 ID');
  assert.equal(out.sensitiveLeaks.length, 0);
  assert.equal(out.ok, true);
  // 敏感 changed 不带取值；所有 changed 敏感项都没有 live/example 字段
  for (const c of out.changed) {
    if (c.sensitive) assert.ok(!('live' in c) && !('example' in c), `敏感 changed 不得带取值：${c.path}`);
  }
  // 关键节补齐（本轮 task-25 验收点）
  const ex = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
  assert.equal(ex.role?.maxInjectChars, 7200, 'role.maxInjectChars 应与 live/规则审计默认 7200 对齐');
  assert.ok(ex.memoryCard && ex.memoryCard.maxRecords === 5000, 'memoryCard 节应补齐');
  assert.equal(ex.vision?.endpoint, 'http://127.0.0.1:8769', 'vision.endpoint 应补齐（生产 8769）');
  for (const p of ['socialV2.quietHours', 'socialV2.bracketStyle', 'socialV2.recentEvents', 'bili.fullwatch', 'assistant', 'causalCore', 'narrative', 'hearing', 'perception', 'style', 'languageCore']) {
    let v = ex;
    for (const k of p.split('.')) v = v?.[k];
    assert.ok(v && typeof v === 'object', `example 缺关键节：${p}`);
  }
  assert.ok(out.missingInExample.every((x) => !['vision.endpoint', 'memoryCard.maxRecords', 'socialV2.quietHours.enabled', 'bili.fullwatch.enabled'].includes(x.path)));
  assert.ok(!out.changed.some((x) => x.path === 'role.maxInjectChars'), 'role.maxInjectChars 不应再是 changed');
  // example 脱敏：凭据为空/占位，个人 ID 不复制
  assert.equal(ex.snowluma?.accessToken, '', 'snowluma.accessToken 必须为空');
  assert.equal(ex.webSearch?.apiKey, '', 'webSearch.apiKey 必须为空');
  assert.equal(ex.consoleToken, '', 'consoleToken 必须为空');
  assert.equal(ex.ownerQQ, null, 'ownerQQ 必须为 null/占位');
  assert.deepEqual(ex.socialV2?.groupAliases, {}, 'groupAliases 不复制真实群');
  assert.deepEqual(ex.socialV2?.groupInterests, {}, 'groupInterests 不复制真实群');
  assert.deepEqual(ex.socialV2?.tokenGuard?.groupWakesPerDay, {}, 'groupWakesPerDay 不复制真实群');
  assert.deepEqual(ex.socialV2?.tokenGuard?.groupHourlyWakes, {}, 'groupHourlyWakes 不复制真实群');
  assert.ok(Array.isArray(ex.socialV2?.voice?.opportunity?.allowGroups) && ex.socialV2.voice.opportunity.allowGroups.length === 0, 'allowGroups 必须脱敏为空');
  assert.ok(!String(ex.socialV2?.draw?.selfPrompt || '').includes('light blue short hair'), 'draw.selfPrompt 不得复制 live 人格化提示词');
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
  console.log(`\ntest-config-drift：${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
