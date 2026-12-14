#!/usr/bin/env node
// P1-patternsignal（环境模式信号 · 事件驱动归纳）测试 v2 —— 2026-11-30 收尾
// 本轮修复/新增覆盖：
//   ① evidence 落盘：evidence 与 evidenceRefs 同步、evidenceCount/evidencePeople 按真实证据算；
//      active 必须 ≥2 人证据（evidencePeople≥2），否则 candidate
//   ② 同一次对话重复学：同 key 只并证据；语义相近（粗筛+模型判同）→ 合并到同一条，不新增
//   ③ topic 只是普通话题：永久 candidate、永不注入
//   ④ 跨场合门槛：active 需 ≥2 个不同时间窗（证据间隔 ≥30min，或兜底 2 个 patternKey）；
//      单次爆发先 candidate；每 env 每 2 小时最多新增 1 条 active
//   ⑤ 原有：A/B prompt、强/弱/none、证据硬门槛、去重、日上限、token cap、查证、隔离、killswitch、持久化、合流标记、桥接静态
// 运行：node scripts/test-pattern-signal.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  initExperienceCore, resetExperienceCore, normalizeExperienceConfig, EXPERIENCE_DEFAULTS,
  getPatternHintLine, getPatternStats, listPatterns,
} from '../src/experience-core.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const T0 = Date.UTC(2026, 10, 30, 6, 0, 0);   // 2026-11-30 14:00 +08:00
const MIN = 60 * 1000;
let n = 0;
const ok = (msg) => { n += 1; console.log(`✅ ${msg}`); };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pattern-signal-test-'));
const readJsonl = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const sha = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');

const ENV = (key = 'group:1000000002', extra = {}) => ({
  key, platform: 'qq', visibility: key.startsWith('private:') ? 'private' : 'public',
  place: '', people: [], objects: [], bodyState: {}, selfNames: ['角色'], ...extra,
});
const msg = (text, { personId = 'p1', at = T0 - MIN, isSelf = false } = {}) => ({ personId, name: '', text, at, isSelf });
const mkRecord = ({ id = 'r1', env = ENV(), before = [], after = [], text = '传下去是什么梗', at = T0 } = {}) => ({
  id, at, env, experienceType: 'episodic', status: 'finalized',
  action: { type: 'speak', steps: [{ type: 'speak', what: text }] },
  outcome: { feedback: { direct: false, valence: 0, type: 'ambiguous', judge: 'pending_deep', confidence: 0.2, evidence: [] } },
  judge: 'pending_deep', deepJudgeStatus: 'pending',
  context: { before, after },
});

const jsonResp = (obj, usage = { prompt_tokens: 500, completion_tokens: 200, total_tokens: 700 }) => ({
  ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(obj) } }], usage }),
});
const DEFAULT_INDUCTION = { kind: 'meme', topic: '传下去接龙', description: '大家互相接「传下去，……」并不断加码', meaning: '接龙式玩梗，把一句话接力传下去并夸张化', usageContext: '想玩接龙时接一句并加码', confidence: 0.85 };
const DEFAULT_LOOKUP = { known: true, explanation: '「传下去」是接龙式玩梗，把一句话接力传给下一个人并加码。', kind: 'meme', confidence: 0.9 };
const DEFAULT_JUDGE = { direct: false, valence: 0, type: 'ambient', evidence: [], confidence: 0.7, reason: '场子自热' };
const DEFAULT_MERGE = { same: true, matchIndex: 0, confidence: 0.85, mergedDescription: '', mergedTopic: '' };

/** 假模型：按 prompt 类型分派；calls 记录调用顺序。 */
function makeModel({ deepJudge = null, induction = null, lookup = null, merge = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const all = (body.messages || []).map((m) => m.content || '').join('\n');
    const kind = all.includes('经验判定器') ? 'deepJudge'
      : all.includes('环境模式查证器') ? 'lookup'
        : all.includes('环境模式归纳器') ? 'induction'
          : all.includes('环境模式合并判定器') ? 'merge'
            : 'other';
    calls.push(kind);
    if (kind === 'deepJudge') return jsonResp(typeof deepJudge === 'function' ? deepJudge(body) : (deepJudge || DEFAULT_JUDGE));
    if (kind === 'lookup') return jsonResp(lookup || DEFAULT_LOOKUP);
    if (kind === 'induction') return jsonResp(typeof induction === 'function' ? induction(body) : (induction || DEFAULT_INDUCTION));
    if (kind === 'merge') return jsonResp(typeof merge === 'function' ? merge(body) : (merge || DEFAULT_MERGE));
    return jsonResp(DEFAULT_JUDGE);
  };
  return { fetchImpl, calls };
}

function seedRecords(dir, records) {
  const exp = path.join(dir, 'experience');
  fs.mkdirSync(exp, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(exp, 'records.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''));
}
function makeCore({ cfg = {}, records = [], model = makeModel(), dir = tmpDir(), clock = { t: T0 }, fetchImpl = null, lookup = null } = {}) {
  resetExperienceCore();
  if (records.length) seedRecords(dir, records);
  const core = initExperienceCore({
    cfg: { enabled: true, mode: 'live', patterns: { enabled: true }, ...cfg },
    paths: { stateDir: dir },
    log: () => {},
    now: () => clock.t,
    fetchImpl: fetchImpl || model.fetchImpl,
    lookup,
  });
  core.cfg.api = { apiKey: 'sk-test' };
  return { core, dir, clock, model, exp: path.join(dir, 'experience') };
}
async function runTick(core, fetchImpl, at = T0) {
  const r = await core.deepJudgeTick({ at, fetchImpl });
  await core.drainPatternWork();
  await core.drain();
  return r;
}
const strongEvidence = () => [
  { from: 'before', text: '传下去，楼下不会数数', personId: 'p1', at: T0 - 2 * MIN },
  { from: 'after', text: '传下去，已经传三手了', personId: 'p3', at: T0 - 0.5 * MIN },
];
const strongSignal = (over = {}) => ({
  detected: true, strength: 'strong', kind: 'meme',
  description: '大家互相接「传下去，……」这句话并加码',
  confidence: 0.9,
  evidence: strongEvidence(),
  ...over,
});
const burstFixture = () => ({
  before: [msg('传下去，楼下不会数数', { personId: 'p1', at: T0 - 2 * MIN }), msg('传下去，接着传', { personId: 'p2', at: T0 - 1.5 * MIN })],
  after: [msg('传下去，已经传三手了', { personId: 'p3', at: T0 - 0.5 * MIN })],
});
const lastRowOf = (exp, id) => readJsonl(path.join(exp, 'pattern-concepts.jsonl')).filter((x) => !id || x.id === id).at(-1);

// ── 1. 配置默认值 + 生产 config + 新质量门槛字段 ─────────────────────────────
{
  const cfg = normalizeExperienceConfig({});
  assert.equal(cfg.patterns.enabled, true);
  assert.equal(cfg.patterns.mergeJudge, true);
  assert.equal(cfg.patterns.mergeWindowHours, 24);
  assert.equal(cfg.patterns.activeMinWindowGapMinutes, 30);
  assert.equal(cfg.patterns.activePerEnvWindowHours, 2);
  assert.equal(cfg.patterns.injectMaxChars, 80);
  assert.equal(EXPERIENCE_DEFAULTS.patterns.mergeJudge, true);
  assert.equal(normalizeExperienceConfig({ patterns: { enabled: false } }).patterns.enabled, false);
  if (fs.existsSync(path.join(root, 'config.json'))) {
    const prod = JSON.parse(read('config.json')).experience;
    assert.ok(prod.patterns, 'config.json 缺 experience.patterns');
    assert.equal(prod.patterns.mergeJudge, true);
    assert.equal(prod.patterns.activePerEnvWindowHours, 2);
  } else {
    console.log('skip: 发布包不含 config.json，跳过生产 patterns 配置断言');
  }
  const example = JSON.parse(read('config.example.json')).experience;
  assert.ok(example.patterns);
  ok('配置：质量门槛新字段（mergeJudge/activeMinWindowGap/activePerEnvWindow）+ 生产 config 同步');
}

// ── 2. A/B prompt：patterns 关闭时 deepJudge prompt 逐字节不变（基线哈希）─────
{
  const BASELINE = {
    '0': '102d8b53e3ba2058facfbcd3755f3321d2bc37ca3d854b5596f8ce46d41e8f46',
    '1': '7af46c646d2ec8037f174ec9be1182bdbfd1001bc6dc251f9c3d3dbc3d9a034f',
  };
  const TB = Date.UTC(2026, 10, 30, 12, 0, 0);
  const fixtures = [
    {
      at: TB - 60000, env: ENV(),
      action: { type: 'speak', steps: [{ type: 'speak', what: '这个「传下去」是什么梗呀' }] },
      context: {
        before: [
          { personId: 'p1', name: '甲', text: '传下去，角色不会数数', at: TB - 300000, isSelf: false },
          { personId: 'p2', name: '乙', text: '传下去，楼下说角色不会数数', at: TB - 200000, isSelf: false },
        ],
        after: [{ personId: 'p3', name: '丙', text: '传下去，已经传三手了', at: TB - 30000, isSelf: false }],
      },
    },
    {
      at: TB - 600000, env: ENV('private:1000000001'),
      action: { type: 'speak', steps: [{ type: 'speak', what: '蓝原是什么' }] },
      context: {
        before: [{ personId: 'owner', name: '管理员', text: '蓝原最近开服了吧', at: TB - 700000, isSelf: false }],
        after: [{ personId: 'owner', name: '管理员', text: '蓝原就是蓝色星原', at: TB - 500000, isSelf: false }],
      },
    },
  ];
  const build = (patterns) => {
    resetExperienceCore();
    const dir = tmpDir();
    const core = initExperienceCore({ cfg: { enabled: true, mode: 'live', deepJudge: { enabled: true }, patterns }, paths: { stateDir: dir }, log: () => {}, now: () => TB });
    core.cfg.api = { apiKey: 'sk-dummy' };
    return fixtures.map((r) => core.buildDeepJudgePrompt(r));
  };
  const off = build({ enabled: false });
  for (let i = 0; i < fixtures.length; i += 1) {
    assert.equal(sha(JSON.stringify(off[i])), BASELINE[String(i)], `patterns 关闭时 prompt#${i} 必须与改造前逐字节一致`);
    assert.equal(off[i].user.includes('patternSignal'), false);
  }
  const on = build({ enabled: true });
  for (let i = 0; i < fixtures.length; i += 1) {
    assert.ok(on[i].user.includes('patternSignal'));
    assert.ok(on[i].user.length > off[i].user.length);
    assert.ok(on[i].user.startsWith(off[i].user.slice(0, 200)), '模式段只做增量，不重排既有 prompt 前缀');
  }
  ok('A/B：patterns 关闭时 deepJudge prompt 与改造前基线逐字节一致；开启只增量追加 patternSignal 段');
}

// ── 3. 强信号单次爆发：证据落盘 + 只 candidate（不注入）+ 合流标记 ───────────
{
  const model = makeModel({ deepJudge: { ...DEFAULT_JUDGE, patternSignal: strongSignal() } });
  const { core, exp } = makeCore({ records: [mkRecord({ ...burstFixture() })], model });
  await runTick(core, model.fetchImpl);
  const row = lastRowOf(exp, 'r1') || lastRowOf(exp);
  assert.ok(row, '应有模式条目');
  // evidence 落盘：evidence 与 evidenceRefs 同步、非 0、≥2 人
  assert.equal(Array.isArray(row.evidenceRefs), true);
  assert.equal(Array.isArray(row.evidence), true);
  assert.equal(row.evidence.length, row.evidenceRefs.length);
  assert.equal(row.evidence.length, 2, '真实证据 2 条（不是 0）');
  assert.equal(row.evidenceCount, 2);
  assert.equal(row.evidencePeople, 2, '≥2 个不同人的证据');
  assert.equal(row.evidence.every((e) => e.text && e.personRef && /^p_/.test(e.personRef)), true, '证据带脱敏原话 + personRef');
  // 单次爆发（证据都在一个时间窗）→ candidate，不注入
  assert.equal(row.status, 'candidate');
  assert.equal(row.statusReason, 'single_occasion');
  assert.equal(row.support.windows, 1);
  assert.equal(getPatternHintLine(ENV()), '', '单次爆发不注入');
  // 合流标记仍写（强信号落条目的标记语义）
  const dirty = JSON.parse(fs.readFileSync(path.join(exp, 'env-culture-dirty.json'), 'utf8'));
  assert.ok(dirty['group:1000000002']?.patternKey);
  ok('强信号单次爆发：证据真实落盘（2 条/2 人）；status=candidate/single_occasion；不注入；写合流标记');
}

// ── 4. 跨场合升 active：第二次时间窗（≥30min）→ 合并证据并升 active、可注入 ──
{
  const model = makeModel({ deepJudge: { ...DEFAULT_JUDGE, patternSignal: strongSignal() } });
  const { core, exp } = makeCore({ records: [mkRecord({ ...burstFixture() })], model });
  await runTick(core, model.fetchImpl);
  const before = lastRowOf(exp);
  assert.equal(before.status, 'candidate');
  const callsAfterFirst = model.calls.length;
  // 45 分钟后同 env 的另一窗口（新的两个人两条证据）→ 走归纳/合并；模型判同后合并到同一条
  const later = {
    ...strongSignal({
      description: '大家接力说「传下去」并继续加码',
      evidence: [
        { from: 'before', text: '传下去，今天轮到你数数', personId: 'p4', at: T0 + 45 * MIN },
        { from: 'after', text: '传下去，数不完别睡', personId: 'p5', at: T0 + 46 * MIN },
      ],
    }),
  };
  core.handlePatternSignalFromJudge({ ...mkRecord({ id: 'r2', at: T0 + 45 * MIN, env: ENV() }), env: ENV() }, later, T0 + 45 * MIN);
  await core.drainPatternWork();
  await core.drain();
  const rows = readJsonl(path.join(exp, 'pattern-concepts.jsonl'));
  const ids = new Set(rows.map((r) => r.id));
  assert.equal(ids.size, 1, '语义相近的第二次学习必须合并到同一条（不新增条目）');
  const after = lastRowOf(exp);
  assert.equal(after.status, 'active');
  assert.ok(after.support.windows >= 2, `证据覆盖 ≥2 个时间窗（实际 ${after.support.windows}）`);
  assert.ok(after.evidencePeople >= 2);
  assert.ok(after.activatedAt > 0);
  const hint = getPatternHintLine(ENV());
  assert.match(hint, /^【环境模式】/);
  assert.ok(hint.length <= 80);
  assert.equal(getPatternHintLine(ENV('group:1000000003')), '', 'A 环境模式不进 B 环境');
  assert.ok(getPatternStats().ledger.merged >= 1, '合并记入账本');
  assert.ok(model.calls.length > callsAfterFirst);
  ok('跨场合门槛：单次爆发 candidate → 第二次时间窗（≥30min）合并证据升 active；注入行 ≤80 字且 env 隔离');
}

// ── 5. 同一次对话重复学：不同 patternKey 但同一梗 → 合并 1 条、不重复、仍 candidate ─
{
  const model = makeModel({ deepJudge: { ...DEFAULT_JUDGE, patternSignal: strongSignal() } });
  const { core, exp } = makeCore({ records: [mkRecord({ ...burstFixture() })], model });
  await runTick(core, model.fetchImpl);
  // 同一窗口的另一种说法（模拟第二次深判把同一梗归纳成不同句子）
  const dup = strongSignal({
    description: '围绕「传下去」做套娃式缩小接龙',
    evidence: [
      { from: 'before', text: '传下去，再缩一圈就是手环', personId: 'p6', at: T0 - 1.2 * MIN },
      { from: 'after', text: '传下去，缩到最后是戒指', personId: 'p7', at: T0 - 0.4 * MIN },
    ],
  });
  core.handlePatternSignalFromJudge({ ...mkRecord({ id: 'r3', at: T0 + 2 * MIN, env: ENV() }), env: ENV() }, dup, T0 + 2 * MIN);
  await core.drainPatternWork();
  await core.drain();
  const rows = readJsonl(path.join(exp, 'pattern-concepts.jsonl'));
  assert.equal(new Set(rows.map((r) => r.id)).size, 1, '同一次对话的不同说法合并为 1 条，不新增');
  const row = lastRowOf(exp);
  assert.equal(row.occurrences >= 2, true);
  assert.ok(row.evidence.length >= 3, '证据累积');
  assert.equal(row.support.windows, 1, '证据仍在同一时间窗');
  assert.equal(row.status, 'candidate', '单次对话的重复学习不因此升 active');
  assert.equal(getPatternHintLine(ENV()), '');
  ok('同一次对话重复学：语义相近的另一条 patternKey → 模型判同后合并到同一条，不新增 active');
}

// ── 6. 证据硬门槛：只有 1 人证据 → 降级 weak、不立即学 ───────────────────────
{
  const onePerson = strongSignal({
    evidence: [
      { from: 'before', text: '传下去，楼下不会数数', personId: 'p1', at: T0 - 2 * MIN },
      { from: 'after', text: '传下去，已经传三手了', personId: 'p1', at: T0 - 0.5 * MIN },
    ],
  });
  const model = makeModel({ deepJudge: { ...DEFAULT_JUDGE, patternSignal: onePerson } });
  const { core, exp } = makeCore({
    records: [mkRecord({ before: [msg('传下去，楼下不会数数', { personId: 'p1' })], after: [msg('传下去，已经传三手了', { personId: 'p1', at: T0 - 20 * 1000 })] })],
    model,
  });
  await runTick(core, model.fetchImpl);
  assert.equal(model.calls.filter((x) => x === 'induction').length, 0);
  const rec = readJsonl(path.join(exp, 'records.jsonl')).filter((x) => x.id === 'r1').at(-1);
  assert.equal(rec.patternSignal.strength, 'weak');
  assert.equal(rec.patternSignal.downgraded, 'strong_needs_two_people');
  assert.equal(readJsonl(path.join(exp, 'pattern-pending.jsonl')).length, 1);
  assert.equal(fs.existsSync(path.join(exp, 'pattern-concepts.jsonl')), false);
  ok('证据硬门槛：模型说 strong 但证据只有 1 人 → 降级 weak 进 pending（宁漏不错）');
}

// ── 7. 无效证据/自相矛盾/普通聊天：零归纳、零待办 ───────────────────────────
{
  const fake = makeModel({ deepJudge: { ...DEFAULT_JUDGE, patternSignal: strongSignal({ evidence: [{ from: 'after', text: '这句根本不存在' }] }) } });
  const a = makeCore({ records: [mkRecord({ before: [msg('普通聊天', { personId: 'p1' })], after: [msg('另一句普通聊天', { personId: 'p2', at: T0 - 20 * 1000 })] })], model: fake });
  await runTick(a.core, fake.fetchImpl);
  assert.equal(fake.calls.filter((x) => x === 'induction').length, 0);
  const recA = readJsonl(path.join(a.exp, 'records.jsonl')).filter((x) => x.id === 'r1').at(-1);
  assert.equal(recA.patternSignal.strength, 'weak');
  const contra = makeModel({ deepJudge: { ...DEFAULT_JUDGE, patternSignal: { detected: true, strength: 'none', kind: 'meme', description: 'x', evidence: [], confidence: 0.5 } } });
  const b = makeCore({ records: [mkRecord()], model: contra });
  await runTick(b.core, contra.fetchImpl);
  assert.equal(readJsonl(path.join(b.exp, 'records.jsonl')).filter((x) => x.id === 'r1').at(-1).patternSignal ?? null, null);
  assert.equal(fs.existsSync(path.join(b.exp, 'pattern-pending.jsonl')), false);
  const none = makeModel({ deepJudge: { ...DEFAULT_JUDGE, patternSignal: { detected: false, strength: 'none' } } });
  const c = makeCore({ records: [mkRecord()], model: none });
  await runTick(c.core, none.fetchImpl);
  assert.equal(none.calls.length, 1, 'none 只花原有一次深判调用');
  assert.equal(fs.existsSync(path.join(c.exp, 'pattern-pending.jsonl')), false);
  ok('无效证据丢弃/自相矛盾丢弃/none 不动：普通聊天零额外调用、零待办');
}

// ── 8. topic 不注入：普通话题永久 candidate ─────────────────────────────────
{
  const topicInduction = { kind: 'topic', topic: '屏幕尺寸偏好', description: '多人聊手机屏幕尺寸和形状偏好', meaning: '普通产品话题', usageContext: '聊设备时', confidence: 0.7 };
  const j = { ...DEFAULT_JUDGE, patternSignal: strongSignal({ kind: 'topic', description: '多人聊手机屏幕尺寸和形状偏好' }) };
  const model = makeModel({ deepJudge: j, induction: topicInduction });
  const { core, exp } = makeCore({ records: [mkRecord({ ...burstFixture() })], model });
  await runTick(core, model.fetchImpl);
  let row = lastRowOf(exp);
  assert.equal(row.kind, 'topic');
  assert.equal(row.status, 'candidate');
  assert.equal(row.statusReason, 'topic_not_injectable');
  assert.equal(getPatternHintLine(ENV()), '');
  // 第二个时间窗也升不了 active（topic 永久 candidate）
  core.handlePatternSignalFromJudge({ ...mkRecord({ id: 'r2', at: T0 + 60 * MIN, env: ENV() }), env: ENV() }, strongSignal({ kind: 'topic', description: '多人聊手机屏幕尺寸和形状偏好', evidence: [{ from: 'after', text: '屏幕还是大的好', personId: 'p4', at: T0 + 60 * MIN }] }), T0 + 60 * MIN);
  await core.drainPatternWork();
  await core.drain();
  row = lastRowOf(exp);
  assert.equal(row.status, 'candidate');
  assert.equal(getPatternHintLine(ENV()), '');
  ok('topic 只是普通话题：永久 candidate、statusReason=topic_not_injectable、永不进 prompt');
}

// ── 9. 弱信号攒 pending；同 key 第二次 → 归纳落 candidate（单窗不 active）─────
{
  const weakSignal = { detected: true, strength: 'weak', kind: 'slang', description: '有人说了句「蓝原」没人接', confidence: 0.5, evidence: [{ from: 'after', text: '蓝原是什么呀', personId: 'p1', at: T0 - MIN }] };
  const model = makeModel({ deepJudge: { ...DEFAULT_JUDGE, patternSignal: weakSignal } });
  const { core, exp } = makeCore({ records: [mkRecord({ after: [msg('蓝原是什么呀', { personId: 'p1', at: T0 - MIN })], text: '蓝原是什么' })], model });
  await runTick(core, model.fetchImpl);
  assert.equal(model.calls.filter((x) => x === 'induction').length, 0);
  assert.equal(readJsonl(path.join(exp, 'pattern-pending.jsonl'))[0].status, 'pending');
  const second = { ...weakSignal, evidence: [{ from: 'after', text: '蓝原到底啥意思', personId: 'p2', at: T0 + 60 * 1000 }] };
  core.handlePatternSignalFromJudge({ ...mkRecord({ id: 'r2', at: T0 + 60 * 1000, env: ENV() }), env: ENV() }, second, T0 + 60 * 1000);
  await core.drainPatternWork();
  await core.drain();
  const row = lastRowOf(exp);
  assert.equal(row.status, 'candidate', '弱信号第二次（同窗）先 candidate');
  assert.ok(row.evidence.length >= 2);
  assert.equal(getPatternHintLine(ENV()), '');
  ok('弱信号：单次攒 pending；第 2 次送归纳落 candidate（同一窗口不 active、不注入）');
}

// ── 10. pending 批量：证据不足 → candidate 不注入 ───────────────────────────
{
  const j1 = { ...DEFAULT_JUDGE, patternSignal: { detected: true, strength: 'weak', kind: 'slang', description: '说法甲', confidence: 0.5, evidence: [{ from: 'after', text: '说法甲呀', personId: 'p1', at: T0 - MIN }] } };
  const j2 = { ...DEFAULT_JUDGE, patternSignal: { detected: true, strength: 'weak', kind: 'slang', description: '说法乙', confidence: 0.5, evidence: [{ from: 'after', text: '说法乙呀', personId: 'p2', at: T0 + 30 * 1000 }] } };
  const queue = [j1, j2];
  const model = makeModel({ deepJudge: () => queue.shift(), induction: { ...DEFAULT_INDUCTION, kind: 'slang' } });
  const { core, exp } = makeCore({
    cfg: { patterns: { enabled: true, lookup: false, pendingBatchMax: 2, promoteAfter: 99 } },
    records: [mkRecord({ id: 'r1', before: [], after: [msg('说法甲呀', { personId: 'p1', at: T0 - MIN })] }), mkRecord({ id: 'r2', at: T0 + 60 * 1000, before: [], after: [msg('说法乙呀', { personId: 'p2', at: T0 + 30 * 1000 })] })],
    model,
  });
  await core.deepJudgeTick({ at: T0, fetchImpl: model.fetchImpl });
  await core.drainPatternWork();
  await core.deepJudgeTick({ at: T0 + 60 * 1000, fetchImpl: model.fetchImpl });
  await core.drainPatternWork();
  await core.drain();
  const concepts = readJsonl(path.join(exp, 'pattern-concepts.jsonl'));
  assert.ok(concepts.length >= 2);
  assert.ok(concepts.every((c) => c.status === 'candidate'));
  assert.equal(getPatternHintLine(ENV()), '');
  ok('pending 批量：某环境累计到阈值 → 1~3 个 key 送归纳；证据不足只落 candidate、不注入');
}

// ── 11. 同 key 跨场合升 active：24h 去重不再「白丢」第二次证据 ──────────────
{
  const model = makeModel({ deepJudge: { ...DEFAULT_JUDGE, patternSignal: strongSignal() } });
  const { core, exp } = makeCore({ records: [mkRecord({ ...burstFixture() })], model });
  await runTick(core, model.fetchImpl);
  assert.equal(lastRowOf(exp).status, 'candidate');
  const callsAfterFirst = model.calls.length;
  // 45 分钟后：描述完全相同（同 patternKey，24h 内）→ 不调模型，只并证据 → 满足两个时间窗 → 升 active
  core.handlePatternSignalFromJudge({ ...mkRecord({ id: 'r2', at: T0 + 45 * MIN, env: ENV() }), env: ENV() }, strongSignal({ evidence: [{ from: 'before', text: '传下去，今天轮到你数数', personId: 'p4', at: T0 + 45 * MIN }, { from: 'after', text: '传下去，数不完别睡', personId: 'p5', at: T0 + 46 * MIN }] }), T0 + 45 * MIN);
  await core.drainPatternWork();
  await core.drain();
  const row = lastRowOf(exp);
  assert.equal(row.status, 'active', '同 key 第二场合补证后应升 active');
  assert.equal(row.support.windows >= 2, true);
  assert.equal(model.calls.length, callsAfterFirst, '同 key 去重路径不再调模型（只并证据）');
  assert.ok(getPatternStats().ledger.promoted >= 1);
  assert.match(getPatternHintLine(ENV()), /^【环境模式】/);
  ok('同 key 跨场合：24h 内同描述第二次只并证据、不调模型；满足两窗后升 active 可注入');
}

// ── 12. 强信号日上限：超限只记录不学 ───────────────────────────────────────
{
  const model = makeModel({ deepJudge: { ...DEFAULT_JUDGE, patternSignal: strongSignal() } });
  const { core, exp } = makeCore({ cfg: { patterns: { enabled: true, strongDailyCap: 1 } }, records: [mkRecord({ ...burstFixture() })], model });
  await runTick(core, model.fetchImpl);
  const callsAfterFirst = model.calls.length;
  core.handlePatternSignalFromJudge({ ...mkRecord({ id: 'r2', at: T0 + 2 * MIN, env: ENV() }), env: ENV() }, strongSignal({ description: '另一群人接「蓝原」这个说法' }), T0 + 2 * MIN);
  await core.drainPatternWork();
  await core.drain();
  assert.equal(model.calls.length, callsAfterFirst, '超日上限不再调模型');
  assert.ok(getPatternStats().ledger.capped >= 1);
  assert.ok(readJsonl(path.join(exp, 'pattern-pending.jsonl')).some((p) => p.cappedStrong === true));
  assert.equal(readJsonl(path.join(exp, 'pattern-concepts.jsonl')).filter((x, i, arr) => arr.findIndex((y) => y.id === x.id) === i).length, 1);
  ok('强信号日上限：超限只记录（pending cappedStrong）不学、不新建条目');
}

// ── 13. token cap：预算不足不调归纳，证据转 pending ─────────────────────────
{
  const model = makeModel({ deepJudge: { ...DEFAULT_JUDGE, patternSignal: strongSignal() } });
  const { core, exp } = makeCore({ cfg: { patterns: { enabled: true, dailyTokenCap: 1000 } }, records: [mkRecord({ ...burstFixture() })], model });
  await runTick(core, model.fetchImpl);
  assert.equal(model.calls.filter((x) => x === 'lookup').length, 1);
  assert.equal(model.calls.filter((x) => x === 'induction').length, 0);
  assert.ok(getPatternStats().ledger.capped >= 1);
  assert.ok(readJsonl(path.join(exp, 'pattern-pending.jsonl')).length >= 1);
  assert.equal(fs.existsSync(path.join(exp, 'pattern-concepts.jsonl')), false);
  ok('模式层 token cap：预算预检拒绝越冲；证据转 pending 不丢');
}

// ── 14. 查证接口：web_search / model_knowledge / lookup=false ──────────────
{
  const tool = async () => '网页解释：传下去是接龙式玩梗。';
  const mk = () => makeModel({ deepJudge: { ...DEFAULT_JUDGE, patternSignal: strongSignal() } });
  const m1 = mk();
  const a = makeCore({ records: [mkRecord({ ...burstFixture() })], model: m1, lookup: tool });
  await runTick(a.core, m1.fetchImpl);
  assert.equal(lastRowOf(a.exp).source.lookup, 'web_search');
  assert.equal(m1.calls.includes('lookup'), false);
  const m2 = mk();
  const b = makeCore({ records: [mkRecord({ ...burstFixture() })], model: m2 });
  await runTick(b.core, m2.fetchImpl);
  assert.equal(lastRowOf(b.exp).source.lookup, 'model_knowledge');
  const m3 = mk();
  const c = makeCore({ cfg: { patterns: { enabled: true, lookup: false } }, records: [mkRecord({ ...burstFixture() })], model: m3 });
  await runTick(c.core, m3.fetchImpl);
  assert.equal(lastRowOf(c.exp).source.lookup, 'none');
  assert.equal(m3.calls.includes('lookup'), false);
  ok('查证：有工具→web_search；无工具→model_knowledge；lookup=false 直接归纳');
}

// ── 15. 环境隔离 / 私密环境 / shadow / 注入 killswitch / 总 killswitch ──────
{
  // 私密环境：两个时间窗 → active 只注入私密环境
  const pj = { ...DEFAULT_JUDGE, patternSignal: strongSignal({ kind: 'style', description: '私密环境里反复用「摸鱼」自称', evidence: [{ from: 'before', text: '今天摸鱼', personId: 'owner', at: T0 - MIN }, { from: 'after', text: '又在摸鱼', personId: 'p2', at: T0 - 20 * 1000 }] }) };
  const pm = makeModel({ deepJudge: pj });
  const priv = makeCore({
    records: [mkRecord({ env: ENV('private:1000000001'), before: [msg('今天摸鱼', { personId: 'owner', at: T0 - MIN })], after: [msg('又在摸鱼', { personId: 'p2', at: T0 - 20 * 1000 })] })],
    model: pm,
  });
  await runTick(priv.core, pm.fetchImpl);
  assert.equal(lastRowOf(priv.exp).status, 'candidate', '私密环境单次爆发也先 candidate');
  priv.core.handlePatternSignalFromJudge({ ...mkRecord({ id: 'r2', at: T0 + 40 * MIN, env: ENV('private:1000000001') }), env: ENV('private:1000000001') }, strongSignal({ kind: 'style', description: '私密环境里反复用「摸鱼」自称', evidence: [{ from: 'after', text: '今天继续摸鱼', personId: 'owner', at: T0 + 40 * MIN }, { from: 'after', text: '摸鱼摸到天黑', personId: 'p2', at: T0 + 41 * MIN }] }), T0 + 40 * MIN);
  await priv.core.drainPatternWork();
  await priv.core.drain();
  assert.equal(lastRowOf(priv.exp).status, 'active');
  assert.match(getPatternHintLine(ENV('private:1000000001')), /^【环境模式】/);
  assert.equal(getPatternHintLine(ENV('group:1000000002')), '', '私密环境模式不进公开环境');
  // 注入 killswitch：学了但不注入
  const km = makeModel({ deepJudge: { ...DEFAULT_JUDGE, patternSignal: strongSignal() } });
  const koff = makeCore({ cfg: { patterns: { enabled: true, injectEnabled: false } }, records: [mkRecord({ ...burstFixture() })], model: km });
  await runTick(koff.core, km.fetchImpl);
  assert.equal(lastRowOf(koff.exp).status, 'candidate');
  assert.equal(getPatternHintLine(ENV()), '');
  // shadow 模式：照常检测/入库，但不注入
  const sm = makeModel({ deepJudge: { ...DEFAULT_JUDGE, patternSignal: strongSignal() } });
  const shadow = makeCore({ cfg: { mode: 'shadow', patterns: { enabled: true } }, records: [mkRecord({ ...burstFixture() })], model: sm });
  await runTick(shadow.core, sm.fetchImpl);
  assert.equal(readJsonl(path.join(shadow.exp, 'pattern-concepts.jsonl')).length >= 1, true);
  assert.equal(getPatternHintLine(ENV()), '');
  // 总 killswitch：零额外调用、零 pattern 落库
  const km2 = makeModel({ deepJudge: { ...DEFAULT_JUDGE, patternSignal: strongSignal() } });
  const killed = makeCore({ cfg: { patterns: { enabled: false } }, records: [mkRecord({ ...burstFixture() })], model: km2 });
  await runTick(killed.core, km2.fetchImpl);
  assert.deepEqual(km2.calls, ['deepJudge']);
  assert.equal(fs.existsSync(path.join(killed.exp, 'pattern-concepts.jsonl')), false);
  assert.equal(fs.existsSync(path.join(killed.exp, 'pattern-pending.jsonl')), false);
  assert.equal(getPatternStats().enabled, false);
  ok('隔离：私密 active 只进私密环境；注入 killswitch/shadow 只记不注；总 killswitch 零额外调用/零落库');
}

// ── 16. 每 env 每 2 小时最多新增 1 条 active ───────────────────────────────
{
  const induction = (body) => {
    const all = (body.messages || []).map((m) => m.content || '').join('\n');
    if (all.includes('充电宝') || all.includes('血包')) return { kind: 'meme', topic: '充电宝黑话', description: '大家把充电宝叫「外置血包」并比较品牌手感', meaning: '充电宝的戏称', usageContext: '聊续航时', confidence: 0.8 };
    return DEFAULT_INDUCTION;
  };
  const dir = tmpDir();
  // 第一段：A 模式在 T0 单次爆发 → candidate；45 分钟后同 key 补第二时间窗 → active（activatedAt≈T0+45min）
  const mA = makeModel({ deepJudge: { ...DEFAULT_JUDGE, patternSignal: strongSignal() }, induction });
  const first = makeCore({ records: [mkRecord({ ...burstFixture() })], model: mA, dir });
  await runTick(first.core, mA.fetchImpl);
  first.core.handlePatternSignalFromJudge({ ...mkRecord({ id: 'r2', at: T0 + 45 * MIN, env: ENV() }), env: ENV() }, strongSignal({ evidence: [{ from: 'before', text: '传下去，轮到你数数', personId: 'p4', at: T0 + 45 * MIN }, { from: 'after', text: '传下去，数不完别睡', personId: 'p5', at: T0 + 46 * MIN }] }), T0 + 45 * MIN);
  await first.core.drainPatternWork();
  await first.core.drain();
  assert.equal(lastRowOf(first.exp).status, 'active');
  // 第二段：重启载入同一 state；B 是另一个 distinct 模式（两个时间窗都满足），但距 A 激活 <2h → 限为 candidate
  const rows = readJsonl(path.join(first.exp, 'records.jsonl'));
  const r4 = mkRecord({
    id: 'r4', at: T0 + 50 * MIN,
    before: [msg('那就外置血包', { personId: 'p8', at: T0 + 50 * MIN })],
    after: [msg('三方充电宝更划算', { personId: 'p9', at: T0 + 51 * MIN })],
    text: '外置血包是什么梗',
  });
  seedRecords(dir, [...rows, r4]);
  const jB = { ...DEFAULT_JUDGE, patternSignal: strongSignal({ kind: 'meme', description: '大家把充电宝叫「外置血包」并比较品牌手感', evidence: [{ from: 'before', text: '那就外置血包' }, { from: 'after', text: '三方充电宝更划算' }] }) };
  const mB = makeModel({ deepJudge: jB, induction });
  resetExperienceCore();
  const second = initExperienceCore({ cfg: { enabled: true, mode: 'live', patterns: { enabled: true } }, paths: { stateDir: dir }, log: () => {}, now: () => T0 + 50 * MIN, fetchImpl: mB.fetchImpl });
  second.cfg.api = { apiKey: 'sk-test' };
  await runTick(second, mB.fetchImpl, T0 + 50 * MIN);
  assert.equal(lastRowOf(first.exp).status, 'candidate', 'B 单次爆发先 candidate');
  // B 的第二时间窗（T0+120min，距首窗 70min）→ 证据/支持都够，但距 A 激活 75min < 2h → env_active_rate_limit
  second.handlePatternSignalFromJudge({ ...mkRecord({ id: 'r5', at: T0 + 120 * MIN, env: ENV() }), env: ENV() }, strongSignal({ kind: 'meme', description: '大家把充电宝叫「外置血包」并比较品牌手感', evidence: [{ from: 'before', text: '血包还能再大点', personId: 'p10', at: T0 + 120 * MIN }, { from: 'after', text: '再大就成尿袋了', personId: 'p11', at: T0 + 121 * MIN }] }), T0 + 120 * MIN);
  await second.drainPatternWork();
  await second.drain();
  const bRows = readJsonl(path.join(first.exp, 'pattern-concepts.jsonl'));
  const b = [...bRows].reverse().find((r) => String(r.kind) === 'meme' && String(r.topic || '').includes('充电宝'));
  assert.ok(b, '应落 B 条目');
  assert.equal(b.status, 'candidate');
  assert.equal(b.statusReason, 'env_active_rate_limit');
  assert.equal(b.support.windows >= 2, true, 'B 支持度足够，仅因 env 频次被限');
  assert.ok(getPatternHintLine(ENV()).includes('传下去'), '注入仍是已 active 的那条');
  ok('每 env 每 2 小时最多新增 1 条 active：第二条跨场合模式被限为 candidate/env_active_rate_limit');
}

// ── 17. 重启持久化：证据/状态/去重键从盘上恢复；重启后跨场合可升 active ──────
{
  const model = makeModel({ deepJudge: { ...DEFAULT_JUDGE, patternSignal: strongSignal() } });
  const dir = tmpDir();
  const first = makeCore({ records: [mkRecord({ ...burstFixture() })], model, dir });
  await runTick(first.core, model.fetchImpl);
  const rowBefore = lastRowOf(first.exp);
  assert.equal(rowBefore.status, 'candidate');
  assert.equal(rowBefore.evidence.length, 2);
  // 重启
  resetExperienceCore();
  const core2 = initExperienceCore({ cfg: { enabled: true, mode: 'live', patterns: { enabled: true } }, paths: { stateDir: dir }, log: () => {}, now: () => T0 + 45 * MIN, fetchImpl: model.fetchImpl });
  core2.cfg.api = { apiKey: 'sk-test' };
  assert.equal(getPatternHintLine(ENV()), '', '重启后 candidate 仍不注入');
  assert.equal(getPatternStats().entries, 1);
  const callsBefore = model.calls.length;
  core2.handlePatternSignalFromJudge({ ...mkRecord({ id: 'r9', at: T0 + 45 * MIN, env: ENV() }), env: ENV() }, strongSignal({ evidence: [{ from: 'before', text: '传下去，轮到你数数', personId: 'p4', at: T0 + 45 * MIN }, { from: 'after', text: '传下去，数不完别睡', personId: 'p5', at: T0 + 46 * MIN }] }), T0 + 45 * MIN);
  await core2.drainPatternWork();
  await core2.drain();
  assert.equal(lastRowOf(first.exp).status, 'active', '重启后同 key 补第二个时间窗 → 升 active');
  assert.equal(model.calls.length, callsBefore, '重启后 24h 去重键仍生效，只并证据不调模型');
  assert.match(getPatternHintLine(ENV()), /^【环境模式】/);
  ok('重启持久化：证据/去重键从盘上恢复；重启后跨场合补证升 active 并可注入');
}

// ── 18. env-culture 合流标记：≤20 条、最新优先、schema ──────────────────────
{
  const model = makeModel({ deepJudge: () => ({ ...DEFAULT_JUDGE, patternSignal: strongSignal() }), induction: DEFAULT_INDUCTION });
  const dir = tmpDir();
  const { core, exp } = makeCore({ cfg: { patterns: { enabled: true, strongDailyCap: 100 } }, model, dir });
  for (let i = 0; i < 22; i += 1) {
    const env = ENV(`group:${900000 + i}`);
    core.handlePatternSignalFromJudge({ ...mkRecord({ id: `rd${i}`, at: T0 + i * 1000, env }), env }, strongSignal({ description: `群${i}的接龙说法`, evidence: [{ from: 'before', text: `传下去第${i}句`, personId: `p${i}a`, at: T0 + i * 1000 }, { from: 'after', text: `传下去第${i}句变体`, personId: `p${i}b`, at: T0 + i * 1000 + 1000 }] }), T0 + i * 1000);
    await core.drainPatternWork();
  }
  await core.drain();
  const dirty = JSON.parse(fs.readFileSync(path.join(exp, 'env-culture-dirty.json'), 'utf8'));
  const keys = Object.keys(dirty);
  assert.ok(keys.length <= 20, `标记上限 20（实际 ${keys.length}）`);
  assert.ok(keys.includes('group:900021'));
  assert.deepEqual(Object.keys(dirty['group:900021']).sort(), ['at', 'patternKey', 'reason']);
  ok('env-culture 合流标记：原子 JSON、≤20 条、最新优先、schema {at,reason,patternKey}');
}

// ── 19. 桥接接线（静态）：合并槽 + 注入接口 + 不各拼一行 ────────────────────
{
  const bridge = read('src/bridge.js');
  assert.ok(bridge.includes('getPatternHintLine'));
  assert.ok(bridge.includes('function patternHintLineForWake'));
  assert.ok(bridge.includes('const envHintSlotLine = patternHintLine || envCultureLine;'));
  assert.equal(bridge.includes('+ envCultureLine + patternHintLine +'), false);
  assert.ok(bridge.includes('+ envHintSlotLine + tokenLine'));
  const coreSrc = read('src/experience-core.js');
  assert.ok(/export function getPatternHintLine/.test(coreSrc));
  assert.ok(coreSrc.includes("patternConcepts: path.join(dir, 'pattern-concepts.jsonl')"));
  assert.ok(coreSrc.includes('PATTERN_INJECTABLE_KINDS'));
  assert.ok(coreSrc.includes('patternStatusFor'));
  // A4：核心代码不含平台专有命名（2026-12-09 P1-textobs：conversationKey/公开环境折叠标签属 PM 指定数据契约，不再禁；平台格式仍禁）
  const banned = /qq|QQ|开口|接话|group:|private:/;
  const hits = coreSrc.split('\n').map((line, i) => ({ i: i + 1, line })).filter((x) => banned.test(x.line));
  assert.equal(hits.length, 0, `核心出现平台专有命名：${hits.slice(0, 3).map((x) => `${x.i}:${x.line.trim().slice(0, 40)}`).join(' | ')}`);
  ok('桥接接线：pattern/env-culture 合并槽（≤1 行）+ 注入接口；核心文件表/质量门槛/ A4 环境无关命名');
}

console.log(`\nP1-patternsignal 测试通过：${n} 项\n`);
