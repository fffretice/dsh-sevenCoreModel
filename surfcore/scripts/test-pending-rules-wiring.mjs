#!/usr/bin/env node
// P2 分诊接线测试：pending-rules env/说话人字段、04:05 自动分诊调度（mock 时钟）、rule-inbox 审核 CLI。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPendingRules } from '../src/pending-rules.js';
import { addRule } from '../src/rules-core.js';
import { createPendingTriageScheduler, normalizePendingTriageConfig } from '../src/pending-triage-scheduler.js';
import { runPendingRulesTriage, createStateWriters, prepareCandidates, buildTriageMessages } from '../src/pending-rules-triage.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '..');
const CLI = path.join(REPO, 'scripts', 'rule-inbox-review.mjs');
let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ptwire-'));
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const NOW0 = Date.UTC(2026, 11, 2, 2, 0, 0);   // 2026-12-02 10:00 +08

function item(text, { source = 'group', at = NOW0 - 3600000, envKey } = {}) {
  return { text, source, at, ...(envKey ? { envKey } : {}) };
}

async function testPendingRulesFields() {
  const dir = tmp();
  const p = createPendingRules({ stateDir: dir, log: () => {} });
  assert.equal(p.add('带字段的候选', { source: 'group', envKey: 'group:1000000004', speakerId: '123456789', speakerName: '某群友', msgId: '987654321' }), true);
  assert.equal(p.add('老式候选', { source: 'owner-extract-miss' }), true);
  assert.equal(p.add('带字段的候选', { source: 'group' }), false, '同文本去重');
  p.add('非法 env', { envKey: 'not a valid env key with spaces and long text' });
  p.add('空字段', { envKey: '', speakerId: '', speakerName: '', msgId: '' });
  const stored = readJson(path.join(dir, 'pending-rules.json')).items;
  const withFields = stored.find((x) => x.text === '带字段的候选');
  assert.equal(withFields.envKey, 'group:1000000004');
  assert.match(withFields.speakerId, /^sp_[a-f0-9]{12}$/);
  assert.match(withFields.nameHash, /^nm_[a-f0-9]{8}$/);
  assert.equal(withFields.msgId, '987654321');
  assert.ok(!JSON.stringify(withFields).includes('123456789'), '原始 QQ 号不落盘');
  assert.ok(!JSON.stringify(withFields).includes('某群友'), '原始昵称不落盘');
  const old = stored.find((x) => x.text === '老式候选');
  assert.equal(old.envKey, undefined);
  assert.equal(old.speakerId, undefined);
  const badEnv = stored.find((x) => x.text === '非法 env');
  assert.equal(badEnv.envKey, undefined, '非法 envKey 不落盘');
  ok('pending-rules.add：env/speakerId/nameHash/msgId 落盘 + 脱敏 + 旧条目兼容');
}

async function testEnvThroughTriage() {
  const items = [
    item('带 env 的候选', { envKey: 'group:1000000004', source: 'owner-extract-miss' }),
    item('旧条目无 env', { source: 'group' }),
  ];
  const prep = prepareCandidates(items, { days: 7, now: NOW0 });
  assert.equal(prep.live.length, 2);
  assert.equal(prep.live[0].envKey || '', '');   // 按 at 排序，旧条目无 env
  const withEnv = prep.live.find((x) => x.text === '带 env 的候选');
  assert.equal(withEnv.envKey, 'group:1000000004');
  const msgs = buildTriageMessages([{ i: 0, ...withEnv }]);
  assert.ok(!msgs[1].content.includes('sp_'), 'prompt 不发送说话人 id');
  assert.ok(!msgs[1].content.includes('123456789'));
  ok('分诊输入：env 透传、旧条目无 env 保持空、prompt 不带说话人信息');
}

function configFor(pendingTriage = {}) {
  return () => ({ pendingTriage });
}

async function testScheduler() {
  const dir = tmp();
  let clock = Date.UTC(2026, 11, 2, 3, 0, 0);   // 11:00 +08，早于 04:05? no: 本地 11:00 > 04:05
  const calls = [];
  const logs = [];
  const make = (runTriage, cfg = {}) => createPendingTriageScheduler({
    stateDir: dir, log: (l) => logs.push(l), loadConfig: configFor(cfg),
    now: () => clock,
    setTimeoutImpl: (fn) => { fn(); return { unref() {} }; },
    runTriage,
  });
  const successRun = async ({ attempt }) => { calls.push(attempt); return { report: { counts: { hard_rule: 1, culture: 0, hypothesis: 2, needs_her_input: 0, junk: 3 }, written: { ruleInbox: 1 }, deleted: 3, tokens: 1234, costCny: 0.01, durationMs: 1500 } }; };

  // 1) 时间窗之前不跑（本地 03:00）
  clock = Date.UTC(2026, 11, 1, 19, 0, 0);   // 2026-12-02 03:00 +08
  let s = make(successRun, { hour: 4, minute: 5 });
  assert.equal(s.maybeRunDaily().skipped, 'notDue');
  // 2) 04:06 跑一轮
  clock = Date.UTC(2026, 11, 1, 20, 6, 0);   // 2026-12-02 04:06 +08
  s = make(successRun, { hour: 4, minute: 5 });
  const r1 = s.maybeRunDaily();
  assert.equal(r1.started, true);
  await r1.done;
  assert.equal(calls.length, 1);
  assert.equal(s.state().status, 'done');
  assert.equal(s.state().counts.hard_rule, 1);
  assert.ok(logs.some((l) => l.includes('每日自动') && l.includes('tokens 1234')));
  // 3) 同一天不重复跑
  assert.equal(s.maybeRunDaily().skipped, 'doneToday');
  // 4) 新的一天、失败重试 ≤1（两次都失败 → failed，三次调用不再跑）
  clock = Date.UTC(2026, 11, 2, 20, 6, 0);   // 2026-12-03 04:06 +08
  let failCount = 0;
  const failRun = async () => { failCount += 1; throw new Error('mock api down'); };
  s = make(failRun, { hour: 4, minute: 5, retryLimit: 1 });
  const r2 = s.maybeRunDaily();
  await r2.done;
  assert.equal(failCount, 2, '失败重试 1 次');
  assert.equal(s.state().status, 'failed');
  assert.equal(s.maybeRunDaily().skipped, 'retryLimit');
  // 5) 第一次失败、重试成功
  clock = Date.UTC(2026, 11, 3, 20, 6, 0);   // 2026-12-04 04:06 +08
  let flaky = 0;
  const flakyRun = async () => { flaky += 1; if (flaky === 1) throw new Error('flaky'); return { report: { counts: { junk: 0 }, written: {}, deleted: 0, tokens: 1, costCny: 0, durationMs: 1 } }; };
  s = make(flakyRun, { hour: 4, minute: 5, retryLimit: 1 });
  s.maybeRunDaily(); await s.waitForIdle();
  assert.equal(flaky, 2);
  assert.equal(s.state().status, 'done');
  assert.equal(s.state().attempts, 2);
  // 6) 开关
  clock = Date.UTC(2026, 11, 4, 20, 6, 0);
  s = make(successRun, { killSwitch: true });
  assert.equal(s.maybeRunDaily().skipped, 'killSwitch');
  s = make(successRun, { autoEnabled: false });
  assert.equal(s.maybeRunDaily().skipped, 'autoDisabled');
  assert.equal(s.maybeRunDaily({ manual: true }).started, true, 'manual 可绕过 autoEnabled');
  await s.waitForIdle();
  // 7) 僵尸 running 可重跑
  clock = Date.UTC(2026, 11, 5, 20, 6, 0);
  s = make(successRun);
  const day = s.state() && (() => { const d = new Date(clock); const p = (x) => String(x).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; })();
  fs.writeFileSync(path.join(dir, 'pending-triage-auto.json'), JSON.stringify({ day, status: 'running', attempts: 1, lastAt: clock - 60 * 60 * 1000 }));
  assert.equal(s.maybeRunDaily().started, true, '超过 30 分钟的 running 视为僵尸');
  await s.waitForIdle();
  // 8) 配置归一化
  const c = normalizePendingTriageConfig({ maxItems: 999, hour: 99, retryLimit: 9, killSwitch: { global: true } });
  assert.equal(c.maxItems, 200); assert.equal(c.hour, 23); assert.equal(c.retryLimit, 2); assert.equal(c.killSwitch, true);
  const d = normalizePendingTriageConfig({});
  assert.equal(d.autoEnabled, true, '默认开');
  ok('调度器：时间窗/每天一次/失败重试≤1/manual/killSwitch/僵尸 running/config 归一化');
}

function mockFetchFactory(decider) {
  return async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const payload = JSON.parse(body.messages[1].content);
    const results = payload.items.map((it) => ({ i: it.i, ...decider(it) }));
    return {
      ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ results }) } }], usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } }),
    };
  };
}
function decider(it) {
  if (String(it.text).includes('OWNER_HARD')) return { kind: 'hard_rule', topic: '测试规则', ruleText: '规则：先查再做。', reason: 'owner命令', confidence: 0.9 };
  if (String(it.text).includes('GROUP_HYPO')) return { kind: 'hypothesis', topic: '测试假设', ruleText: '先自己查证。', reason: '群聊做法', confidence: 0.5 };
  return { kind: 'junk', topic: '', ruleText: '', reason: '碎片', confidence: 0.95 };
}

async function testAutoTriageEndToEnd() {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'experience'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pending-rules.json'), JSON.stringify({ items: [
    item('OWNER_HARD 自动分诊规则', { source: 'owner-extract-miss', at: NOW0 - 5000 }),
    item('GROUP_HYPO 群聊做法', { at: NOW0 - 4000 }),
    item('随便聊聊自动分诊', { at: NOW0 - 3000 }),
  ] }));
  fs.writeFileSync(path.join(dir, 'rules-meta.json'), JSON.stringify({ rules: [], lastDecayDate: '' }));
  let clock = Date.UTC(2026, 11, 2, 20, 6, 0);   // 2026-12-03 04:06 +08
  let emptyCulture = 0;
  const upsertCulture = () => { emptyCulture += 1; return { ok: true, entry: { id: 'c1' } }; };
  const runTriage = ({ cfg }) => runPendingRulesTriage({
    stateDir: dir, mode: 'apply', maxItems: cfg.maxItems, days: cfg.days, now: () => clock,
    apiKey: 'k', fetchImpl: mockFetchFactory(decider), concurrency: 1, batchSize: 3,
    writers: createStateWriters({ stateDir: dir, upsertCulture }),
  });
  const logs = [];
  const s = createPendingTriageScheduler({
    stateDir: dir, log: (l) => logs.push(l), loadConfig: configFor({ hour: 4, minute: 5, maxItems: 40 }),
    now: () => clock, runTriage,
  });
  const r = s.maybeRunDaily();
  assert.equal(r.started, true);
  await r.done;
  const report = readJson(path.join(dir, 'pending-triage.json'));
  assert.equal(report.mode, 'apply');
  assert.equal(report.counts.hard_rule, 1);
  assert.equal(report.counts.hypothesis, 1);
  assert.equal(report.counts.junk, 1);
  assert.ok(fs.existsSync(path.join(dir, 'experience', 'rule-inbox.jsonl')), '自动分诊写 rule-inbox');
  assert.ok(fs.existsSync(path.join(dir, 'experience', 'lessons.jsonl')), '自动分诊写 lessons');
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('pending-rules.json.bak-pre-triage-')), '自动分诊写前备份');
  const auto = s.state();
  assert.equal(auto.status, 'done');
  assert.equal(auto.written.ruleInbox, 1);
  assert.ok(logs.some((l) => l.includes('每日自动')));
  ok('自动分诊端到端：mock 时钟到点跑一轮 → 写 rule-inbox/lessons/报表/备份/调度账本');

  // killSwitch 时不再跑
  clock = Date.UTC(2026, 11, 3, 20, 6, 0);
  const s2 = createPendingTriageScheduler({ stateDir: dir, log: () => {}, loadConfig: configFor({ killSwitch: true }), now: () => clock, runTriage });
  assert.equal(s2.maybeRunDaily().skipped, 'killSwitch');
  ok('自动分诊：killSwitch 生效');
}

function seedReviewFixture() {
  const root = tmp();
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(path.join(stateDir, 'experience'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({}, null, 2));
  const rulesFile = path.join(root, 'rules.md');
  fs.writeFileSync(rulesFile, '# 规则核心\n\n## 管理员教过的（分量最重，但不是命令）\n<!-- AUTO:owner -->\n\n## 群里学到的（够了才进来）\n<!-- AUTO:group -->\n\n## 模糊印象（记得有这么回事，细节忘了）\n<!-- AUTO:impression -->\n');
  const rows = [
    { id: 'rule_a', topic: '主题A', ruleText: '规则A：先查记忆再回答。', quote: '原话A', status: 'candidate', confidence: 0.9, createdAt: 1, updatedAt: 1 },
    { id: 'rule_b', topic: '主题B', ruleText: '规则B：看视频要自己看。', quote: '原话B', status: 'candidate', confidence: 0.85, createdAt: 2, updatedAt: 2 },
    { id: 'rule_c', topic: '主题C', ruleText: '规则C：群里别起话题。', quote: '原话C', status: 'candidate', confidence: 0.8, createdAt: 3, updatedAt: 3 },
    { id: 'rule_d', topic: '主题D', ruleText: '规则D：回答前先核对。', quote: '原话D', status: 'candidate', confidence: 0.75, createdAt: 4, updatedAt: 4 },
    { id: 'rule_e', topic: '主题E', ruleText: '规则E：别只回表情。', quote: '原话E', status: 'candidate', confidence: 0.7, createdAt: 5, updatedAt: 5 },
  ];
  fs.writeFileSync(path.join(stateDir, 'experience', 'rule-inbox.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return { root, stateDir, rulesFile, rows };
}
function runCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, stdout };
  } catch (e) {
    return { code: e.status ?? 1, stdout: String(e.stdout || ''), stderr: String(e.stderr || '') };
  }
}

async function testReviewCli() {
  const { root, stateDir, rulesFile, rows } = seedReviewFixture();
  const base = ['--root', root, '--state-dir', stateDir, '--rules-file', rulesFile];
  // list 只读
  let r = runCli([...base, '--json']);
  assert.equal(r.code, 0);
  const listed = JSON.parse(r.stdout);
  assert.equal(listed.pending.length, 5);
  assert.equal(fs.readdirSync(stateDir).filter((f) => f.startsWith('rule-inbox-review')).length, 0);
  // dry-run approve 不写盘
  r = runCli([...base, '--approve', 'rule_a', '--dry-run']);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes('将写入'));
  assert.ok(!fs.readFileSync(rulesFile, 'utf8').includes('规则A'));
  // approve 1 条
  r = runCli([...base, '--approve', 'rule_a']);
  assert.equal(r.code, 0, r.stderr);
  const rules1 = fs.readFileSync(rulesFile, 'utf8');
  assert.ok(rules1.includes('规则A：先查记忆再回答。'), '写入规则核心');
  assert.ok(fs.readdirSync(path.dirname(rulesFile)).some((f) => f.startsWith('rules.md.bak-pre-ruleinbox-')), '规则文件备份');
  const meta = readJson(path.join(stateDir, 'rules-meta.json'));
  assert.equal(meta.rules.length, 1);
  assert.equal(meta.rules[0].text, '规则A：先查记忆再回答。');
  const review = readJson(path.join(stateDir, 'rule-inbox-review.json'));
  assert.equal(review.actions.length, 1);
  assert.equal(review.actions[0].action, 'approve');
  // latest-wins：rule-inbox 追加 approved
  const inbox = readJsonl(path.join(stateDir, 'experience', 'rule-inbox.jsonl'));
  assert.equal(inbox.filter((x) => x.id === 'rule_a').pop().status, 'approved');
  // 已审过的跳过
  r = runCli([...base, '--approve', 'rule_a']);
  assert.ok(r.stdout.includes('already_reviewed') || r.stdout.includes('跳过'));
  // 重复规则：先把规则 B 预置到规则核心，再 approve B → duplicate，不重复写
  addRule(rulesFile, { section: 'owner', text: '规则B：看视频要自己看。' });
  r = runCli([...base, '--approve', 'rule_b']);
  assert.equal(r.code, 0);
  const bCount = (fs.readFileSync(rulesFile, 'utf8').match(/规则B：看视频要自己看。/g) || []).length;
  assert.equal(bCount, 1, '已存在 → 不重复写');
  // 每日上限：已 approve 2 条（a、b 计入），再 approve c 到 3 条；approve d 应被拒
  r = runCli([...base, '--approve', 'rule_c']);
  assert.equal(r.code, 0);
  r = runCli([...base, '--approve', 'rule_d']);
  assert.equal(r.code, 1, '超过每日 3 条被拒');
  assert.ok(r.stderr.includes('上限'));
  // 被拒后规则核心没有 D
  assert.ok(!fs.readFileSync(rulesFile, 'utf8').includes('规则D'));
  // reject e
  r = runCli([...base, '--reject', 'rule_e']);
  assert.equal(r.code, 0);
  const inbox2 = readJsonl(path.join(stateDir, 'experience', 'rule-inbox.jsonl'));
  assert.equal(inbox2.filter((x) => x.id === 'rule_e').pop().status, 'rejected');
  const list2 = JSON.parse(runCli([...base, '--json']).stdout);
  assert.ok(!list2.pending.some((x) => x.id === 'rule_e'), 'reject 后不再列 pending');
  assert.ok(!list2.pending.some((x) => ['rule_a', 'rule_b', 'rule_c'].includes(x.id)), '已 approve 不再列 pending');
  ok('review CLI：list/dry-run/approve/备份/meta/去重/每日上限/reject/latest-wins');
}

async function main() {
  await testPendingRulesFields();
  await testEnvThroughTriage();
  await testScheduler();
  await testAutoTriageEndToEnd();
  await testReviewCli();
  console.log(`\n全部通过（${n} 项）`);
}
main().catch((e) => { console.error('❌ 测试失败：', e?.stack || e); process.exit(1); });
