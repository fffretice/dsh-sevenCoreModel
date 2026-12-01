#!/usr/bin/env node
// 候选池分诊：分类解析 / 守卫 / 幂等 / 限流 / 写入与删除 / 预算账本（全 mock，不碰真实 state）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TRIAGE_DEFAULTS, triageCandidateId, normalizeCandidate, prepareCandidates,
  normalizeDecision, applyDecisionGuards, parseTriageContent, buildTriageMessages,
  textSimilarity, findDuplicate, runPendingRulesTriage, buildRuleInboxEntry,
  buildCultureRecord, buildLessonCandidate,
} from '../src/pending-rules-triage.js';

let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ptriage-'));
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const NOW = Date.UTC(2026, 11, 1, 8, 0, 0);   // 2026-12-01 08:00 UTC = 16:00 +08

function item(text, { source = 'group', at = NOW - 3600000, context = '' } = {}) {
  return { text, source, at, context, seen: 0 };
}

function mockFetchFactory(decider) {
  const calls = [];
  const fetchImpl = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const payload = JSON.parse(body.messages[1].content);
    calls.push(payload.items.map((x) => x.text));
    const results = payload.items.map((it) => ({ i: it.i, ...decider(it) }));
    return {
      ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ results }) } }], usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 } }),
    };
  };
  return { fetchImpl, calls };
}

// 统一的文本模式分类器：让测试数据自己声明期望类别
function decider(it) {
  const t = String(it.text || '');
  if (t.includes('OWNER_HARD')) return { kind: 'hard_rule', topic: `测试主题-${(t.match(/OWNER_HARD\s+(\S+)/) || [])[1] || 'x'}`, ruleText: `规则：${t}`, reason: 'owner命令', confidence: 0.9, evidence: t };
  if (t.includes('SAFE_GROUP')) return { kind: 'hard_rule', topic: '测试主题B', ruleText: `规则：${t}`, reason: '群友安全话', confidence: 0.9 };
  if (t.includes('LOW_HARD')) return { kind: 'hard_rule', topic: '低置信', ruleText: `规则：${t}`, reason: '低置信', confidence: 0.3 };
  if (t.includes('OWNER_CULTURE')) return { kind: 'culture', topic: '群内起话题', impression: '不主动在群里起话题', ruleText: '在群里不主动起话题，先看场合', envHint: '群友C群', reason: '场合口径', confidence: 0.8 };
  if (t.includes('GROUP_HYPO')) return { kind: 'hypothesis', topic: '自主查证', ruleText: '没把握时先自己联网查证', reason: '群聊现象', confidence: 0.5 };
  if (t.includes('VAGUE')) return { kind: 'needs_her_input', topic: '', ruleText: '', reason: '太模糊', confidence: 0.3 };
  if (t.includes('CULTURE_NOFIELD')) return { kind: 'culture', topic: '', impression: '', ruleText: 'x', reason: '缺字段', confidence: 0.9 };
  if (t.includes('HYPO_NOFIELD')) return { kind: 'hypothesis', topic: 't', ruleText: '', reason: '缺规则', confidence: 0.9 };
  return { kind: 'junk', topic: '', ruleText: '', reason: '碎片', confidence: 0.95, evidence: t };
}

function seedState({ items = [], rules = [], culture = [], lessons = [] } = {}) {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'experience'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pending-rules.json'), JSON.stringify({ items }));
  fs.writeFileSync(path.join(dir, 'rules-meta.json'), JSON.stringify({ rules, lastDecayDate: '' }));
  fs.writeFileSync(path.join(dir, 'experience', 'culture.jsonl'), culture.map((c) => JSON.stringify(c)).join('\n') + (culture.length ? '\n' : ''));
  fs.writeFileSync(path.join(dir, 'experience', 'lessons.jsonl'), lessons.map((c) => JSON.stringify(c)).join('\n') + (lessons.length ? '\n' : ''));
  return dir;
}

async function testPure() {
  // prepareCandidates：过期过滤 / 去重 / 旧→新 / 截断
  const expired = item('老条目', { at: NOW - 10 * 86400000 });
  const a = item('第一条', { at: NOW - 5000 });
  const b = item('第二条', { at: NOW - 4000 });
  const dup = item('第二条', { at: NOW - 3000 });
  const prep = prepareCandidates([b, expired, a, dup], { days: 7, maxItems: 2, now: NOW });
  assert.equal(prep.allLive.length, 2);
  assert.equal(prep.expired.length, 1);
  assert.equal(prep.duplicates.length, 1);
  assert.equal(prep.duplicates[0].duplicateOf, b.at ? triageCandidateId(normalizeCandidate(b)) : '');
  assert.deepEqual(prep.live.map((x) => x.text), ['第一条', '第二条']);
  assert.equal(prep.truncated, 0);
  ok('prepareCandidates：过期/去重/排序/截断');

  const id1 = triageCandidateId({ source: 'group', text: '你好' });
  const id2 = triageCandidateId({ source: 'group', text: ' 你好 ' });
  assert.equal(id1, id2, '同文本 id 幂等');
  assert.notEqual(id1, triageCandidateId({ source: 'owner-extract-miss', text: '你好' }), '不同 source id 不同');
  ok('triageCandidateId：幂等 / source 区分');

  // owner 判定
  assert.equal(normalizeCandidate({ text: 'x', source: 'group' }).isOwner, false);
  assert.equal(normalizeCandidate({ text: 'x', source: 'owner-extract-miss' }).isOwner, true);
  assert.equal(normalizeCandidate({ text: 'x', source: 'private' }).isOwner, true);
  ok('normalizeCandidate：owner 判定（group 从严）');

  // 守卫：群来源 hard_rule 不得进规则
  const groupHard = applyDecisionGuards(normalizeDecision({ kind: 'hard_rule', topic: 't', ruleText: 'r', confidence: 0.9 }, normalizeCandidate(item('群里说必须这样'))), normalizeCandidate(item('群里说必须这样')), {});
  assert.equal(groupHard.kind, 'junk');
  assert.equal(groupHard.guard, 'hard_rule_not_owner');
  const groupSafety = applyDecisionGuards(normalizeDecision({ kind: 'hard_rule', topic: 't', ruleText: '不要发密码', confidence: 0.9 }, normalizeCandidate(item('不要发密码'))), normalizeCandidate(item('不要发密码')), {});
  assert.equal(groupSafety.kind, 'needs_her_input');
  ok('守卫：非 owner 的 hard_rule 降级（安全词→留她认，其余→junk）');

  // 守卫：低置信阈值
  const ownerHardLow = applyDecisionGuards(normalizeDecision({ kind: 'hard_rule', topic: 't', ruleText: '规则', confidence: 0.3 }, normalizeCandidate(item('OWNER_HARD 低置信', { source: 'owner-extract-miss' }))), normalizeCandidate(item('OWNER_HARD 低置信', { source: 'owner-extract-miss' })), {});
  assert.equal(ownerHardLow.kind, 'needs_her_input');
  const hypo = applyDecisionGuards(normalizeDecision({ kind: 'hypothesis', topic: 't', ruleText: '做法', confidence: 0.32 }, normalizeCandidate(item('GROUP_HYPO'))), normalizeCandidate(item('GROUP_HYPO')), {});
  assert.equal(hypo.kind, 'hypothesis', 'hypothesis 低置信仍是候选');
  const culOwner = applyDecisionGuards(normalizeDecision({ kind: 'culture', topic: 't', impression: 'i', confidence: 0.3 }, normalizeCandidate(item('OWNER_CULTURE 低置信', { source: 'owner-extract-miss' }))), normalizeCandidate(item('OWNER_CULTURE 低置信', { source: 'owner-extract-miss' })), {});
  assert.equal(culOwner.kind, 'needs_her_input');
  const culGroup = applyDecisionGuards(normalizeDecision({ kind: 'culture', topic: 't', impression: 'i', confidence: 0.3 }, normalizeCandidate(item('群里说的低置信口径'))), normalizeCandidate(item('群里说的低置信口径')), {});
  assert.equal(culGroup.kind, 'junk', '群聊低置信文化 → 碎片');
  const vague = applyDecisionGuards(normalizeDecision({ kind: 'needs_her_input', reason: '模糊', confidence: 0.3 }, normalizeCandidate(item('VAGUE'))), normalizeCandidate(item('VAGUE')), {});
  assert.equal(vague.kind, 'junk');
  ok('守卫：hard_rule<0.6 / culture<0.35 降级；hypothesis 候选低置信保留；群聊模糊碎片 junk');

  // 缺字段 / 太短
  assert.equal(applyDecisionGuards(normalizeDecision({ kind: 'culture', topic: '', impression: '', confidence: 0.9 }, normalizeCandidate(item('缺字段的场合口径'))), normalizeCandidate(item('缺字段的场合口径'))).kind, 'needs_her_input');
  assert.equal(applyDecisionGuards(normalizeDecision({ kind: 'hypothesis', ruleText: '', confidence: 0.9 }, normalizeCandidate(item('缺规则的群聊做法'))), normalizeCandidate(item('缺规则的群聊做法'))).kind, 'needs_her_input');
  assert.equal(applyDecisionGuards(normalizeDecision({ kind: 'culture', topic: 't', impression: 'i', confidence: 0.9 }, normalizeCandidate(item('啊'))), normalizeCandidate(item('啊'))).kind, 'junk');
  ok('守卫：缺字段降级 / 太短 junk');

  // 解析：代码块 / 前后废话 / 数组
  const p1 = parseTriageContent('```json\n{"results":[{"i":0,"kind":"junk"}]}\n```');
  assert.equal(p1.results[0].kind, 'junk');
  const p2 = parseTriageContent('好的，结果如下：{"results":[{"i":1,"kind":"culture"}]} 希望有帮助');
  assert.equal(p2.results[0].i, 1);
  assert.deepEqual(parseTriageContent('[{"i":0}]'), [{ i: 0 }]);
  assert.equal(parseTriageContent('not json'), null);
  ok('parseTriageContent：代码块/前后废话/数组/坏 JSON');

  // 相似度与重复
  assert.ok(textSimilarity('回答前先查记忆，别重复问', '回答前先查记忆，不要重复问') > 0.5);
  const dupHit = findDuplicate({ ruleText: '看视频时要自己完整看内容，不能只看弹幕', impression: '', text: '看视频时要自己完整看内容，不能只看弹幕' }, { rules: [{ id: 'r1', text: '看视频时要自己完整看内容，不能只看弹幕和评论' }], culture: [], lessons: [] });
  assert.equal(dupHit.type, 'rule');
  ok('textSimilarity / findDuplicate：近似重复识别');

  // prompt 结构
  const msgs = buildTriageMessages([{ i: 0, text: 'x', source: 'group', isOwner: false, at: NOW }]);
  assert.equal(msgs.length, 2);
  assert.ok(msgs[0].content.includes('hard_rule'));
  assert.ok(msgs[1].content.includes('"owner":false'));
  ok('buildTriageMessages：prompt 结构');
}

async function testDryRun() {
  const dir = seedState({
    items: [
      item('OWNER_HARD 要查记忆', { source: 'owner-extract-miss', at: NOW - 9000 }),
      item('OWNER_CULTURE 群友C群别起话题', { source: 'owner-extract-miss', at: NOW - 8000 }),
      item('GROUP_HYPO 不会就自己查', { at: NOW - 7000 }),
      item('VAGUE 嗯那个', { source: 'owner-extract-miss', at: NOW - 6000 }),
      item('随便聊聊天气', { at: NOW - 5000 }),
      item('老条目', { at: NOW - 10 * 86400000 }),
    ],
  });
  const before = fs.readFileSync(path.join(dir, 'pending-rules.json'), 'utf8');
  const { fetchImpl } = mockFetchFactory(decider);
  const res = await runPendingRulesTriage({
    stateDir: dir, mode: 'dry-run', maxItems: 0, days: 7, now: () => NOW,
    apiKey: 'k', fetchImpl, concurrency: 2, batchSize: 2, resolveEnvKey: (hint) => (hint === '群友C群' ? { envKey: 'group:1000000004', label: '群友C群' } : null),
  });
  assert.equal(res.report.counts.hard_rule, 1);
  assert.equal(res.report.counts.culture, 1);
  assert.equal(res.report.counts.hypothesis, 1);
  assert.equal(res.report.counts.needs_her_input, 1);
  assert.equal(res.report.counts.junk, 1);   // 群聊聊天碎片（过期不进 considered）
  assert.equal(res.report.pool.expired, 1);
  assert.equal(res.report.decisions.length, 5);
  const culture = res.report.decisions.find((d) => d.kind === 'culture');
  assert.equal(culture.envKey, 'group:1000000004');
  assert.equal(res.report.samples.culture[0].envLabel, '群友C群');
  assert.equal(fs.readFileSync(path.join(dir, 'pending-rules.json'), 'utf8'), before, 'dry-run 不改池文件');
  assert.equal(fs.existsSync(path.join(dir, 'pending-triage.json')), false, 'dry-run 不写报表');
  assert.equal(fs.existsSync(path.join(dir, 'pending-triage-processed.json')), false, 'dry-run 不写 processed');
  assert.equal(fs.existsSync(path.join(dir, 'pending-triage-deleted.jsonl')), false, 'dry-run 不写 deleted');
  ok('dry-run：分类计数/环境映射/不写任何 state');

  // 预算账本：dry-run 不写 ledger
  assert.equal(fs.existsSync(path.join(dir, 'pending-triage-ledger.json')), false);
  ok('dry-run：不写预算账本');
}

async function testApply() {
  const dir = seedState({
    items: [
      item('OWNER_HARD 第一条规则', { source: 'owner-extract-miss', at: NOW - 9000 }),
      item('OWNER_HARD 第二条规则', { source: 'owner-extract-miss', at: NOW - 8000 }),
      item('OWNER_HARD 第三条规则', { source: 'owner-extract-miss', at: NOW - 7000 }),
      item('OWNER_HARD 第四条规则', { source: 'owner-extract-miss', at: NOW - 6000 }),
      item('OWNER_CULTURE 群友C群别起话题', { source: 'owner-extract-miss', at: NOW - 5000 }),
      item('GROUP_HYPO 不会就自己查', { at: NOW - 4000 }),
      item('VAGUE 嗯那个', { source: 'owner-extract-miss', at: NOW - 3000 }),
      item('随便聊聊天气', { at: NOW - 2000 }),
    ],
  });
  const { fetchImpl } = mockFetchFactory(decider);
  const written = { ruleInbox: [], culture: [], lessons: [] };
  const writers = {
    writeRuleInbox: (e) => { written.ruleInbox.push(e); return { ok: true }; },
    writeCulture: (c) => { written.culture.push(c); return { ok: true, id: 'c1' }; },
    writeLesson: (l) => { written.lessons.push(l); return { ok: true, id: 'l1' }; },
  };
  const res = await runPendingRulesTriage({
    stateDir: dir, mode: 'apply', maxItems: 0, now: () => NOW,
    apiKey: 'k', fetchImpl, concurrency: 2, batchSize: 2, writers,
    resolveEnvKey: (hint) => (hint === '群友C群' ? { envKey: 'group:1000000004', label: '群友C群' } : null),
  });
  assert.equal(res.report.written.ruleInbox, 3, 'rule-inbox 日限 3');
  assert.equal(written.ruleInbox.length, 3);
  assert.equal(written.ruleInbox[0].status, 'candidate');
  assert.equal(written.ruleInbox[0].source, 'pending_triage');
  assert.equal(res.report.deferred.length, 1, '第 4 条硬规则延后');
  assert.equal(written.culture.length, 1);
  assert.equal(written.culture[0].status, 'active', 'owner 教学的 culture → active（owner 证据）');
  assert.equal(written.culture[0].scope.envKey, 'group:1000000004');
  assert.equal(written.lessons.length, 1);
  assert.equal(written.lessons[0].status, 'candidate');
  assert.equal(written.lessons[0].activationEligible, false);
  assert.equal(res.report.deleted, 1);
  assert.equal(res.report.keptForHer, 1);

  // 池：删掉 junk/已写；留 needs_input + 延后的 hard_rule
  const pool = readJson(path.join(dir, 'pending-rules.json'));
  assert.equal(pool.items.length, 2, '池里剩 needs_input + 延后 hard_rule');
  assert.ok(pool.items.some((x) => x.text.includes('第四条规则')));
  assert.ok(pool.items.some((x) => x.triage && x.triage.kind === 'needs_her_input'));
  assert.ok(!pool.items.some((x) => x.text.includes('天气')));

  // 备份 / deleted 日志 / processed / 报表 / 账本
  const files = fs.readdirSync(dir);
  assert.ok(files.some((f) => f.startsWith('pending-rules.json.bak-pre-triage-')), '落盘前备份');
  assert.equal(readJsonl(path.join(dir, 'pending-triage-deleted.jsonl')).length, 1);
  assert.ok(readJson(path.join(dir, 'pending-triage-processed.json')).ids.length >= 7);
  const report = readJson(path.join(dir, 'pending-triage.json'));
  assert.equal(report.mode, 'apply');
  assert.equal(report.written.ruleInbox, 3);
  assert.equal(report.deleted, 1);
  const ledger = readJson(path.join(dir, 'pending-triage-ledger.json'));
  assert.equal(ledger.hardRules, 3);
  assert.equal(ledger.deleted, 1);
  ok('apply：写入 ≤3/天、culture/lesson candidate、删除+日志、备份、报表、账本');

  // 幂等重跑：已处理的不再写；延后那条也不重复处理（id 已 processed？延后条未成功写入 → 不应 processed）
  const beforeItems = readJson(path.join(dir, 'pending-rules.json')).items.map((x) => x.text);
  const res2 = await runPendingRulesTriage({
    stateDir: dir, mode: 'apply', maxItems: 0, now: () => NOW + 1000,
    apiKey: 'k', fetchImpl: mockFetchFactory(decider).fetchImpl, concurrency: 2, batchSize: 2, writers,
  });
  assert.equal(res2.report.written.culture, 0);
  assert.equal(res2.report.deleted, 0);
  assert.equal(res2.report.written.ruleInbox, 0);
  const afterItems = readJson(path.join(dir, 'pending-rules.json')).items.map((x) => x.text);
  assert.deepEqual(afterItems.sort(), beforeItems.sort(), '重跑不增删池内条目（只可能更新标记）');
  assert.equal(res2.report.deferred.length, 1, '延后条目下次仍会重试');
  ok('apply 幂等：重跑不重复写/不删，延后条目留着重试');

  // 失败批：模型失败 → 条目留池、不进 processed、下次可重试
  const dir2 = seedState({ items: [item('随便聊聊失败批', { at: NOW - 1000 })] });
  const failFetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
  const res3 = await runPendingRulesTriage({
    stateDir: dir2, mode: 'apply', maxItems: 0, now: () => NOW,
    apiKey: 'k', fetchImpl: failFetch, concurrency: 1, batchSize: 2, writers,
  });
  assert.equal(res3.report.deleted, 0);
  assert.equal(readJson(path.join(dir2, 'pending-rules.json')).items.length, 1, '失败条目留池');
  assert.equal(readJson(path.join(dir2, 'pending-triage-processed.json')).ids.length, 0, '失败条目不进 processed');
  ok('apply：模型失败静默保留，不误删、可重试');
}

async function testDecisionCache() {
  // 审批复现：dry-run 的 decisions 直接喂给 apply，不再问模型、结果一致
  const dir = seedState({
    items: [
      item('OWNER_HARD 缓存规则', { source: 'owner-extract-miss', at: NOW - 3000 }),
      item('OWNER_CULTURE 缓存口径', { source: 'owner-extract-miss', at: NOW - 2000 }),
      item('随便聊聊缓存碎片', { at: NOW - 1000 }),
    ],
  });
  const dry = await runPendingRulesTriage({
    stateDir: dir, mode: 'dry-run', maxItems: 0, now: () => NOW, apiKey: 'k',
    fetchImpl: mockFetchFactory(decider).fetchImpl, batchSize: 5,
  });
  const cache = new Map(dry.report.decisions.map((d) => [d.id, d]));
  let fetchCalls = 0;
  const noFetch = async () => { fetchCalls += 1; return { ok: false, status: 500, json: async () => ({}) }; };
  const written = { ruleInbox: [], culture: [], lessons: [] };
  const res = await runPendingRulesTriage({
    stateDir: dir, mode: 'apply', maxItems: 0, now: () => NOW + 1000, apiKey: 'k',
    fetchImpl: noFetch, decisionCache: cache, onlyCached: true,
    writers: {
      writeRuleInbox: (e) => { written.ruleInbox.push(e); return { ok: true }; },
      writeCulture: (c) => { written.culture.push(c); return { ok: true }; },
      writeLesson: (l) => { written.lessons.push(l); return { ok: true }; },
    },
  });
  assert.equal(fetchCalls, 0, '复用判定不再调模型');
  assert.equal(res.report.counts.hard_rule, dry.report.counts.hard_rule);
  assert.equal(res.report.counts.culture, dry.report.counts.culture);
  assert.equal(res.report.counts.junk, dry.report.counts.junk);
  assert.equal(written.ruleInbox.length, 1);
  assert.equal(readJsonl(path.join(dir, 'pending-triage-deleted.jsonl')).length, 1);
  ok('决策缓存：--from-decisions 复现审批结果、零模型调用');
}

async function testCapsAndBudget() {
  // 预算用尽：apply 直接跳过，不写盘
  const dir = seedState({ items: [item('随便聊聊')] });
  fs.writeFileSync(path.join(dir, 'pending-triage-ledger.json'), JSON.stringify({ day: '2026-12-01', tokens: 999999, costCny: 0, calls: 0, failed: 0, hardRules: 0, needsInput: 0, written: { ruleInbox: 0, culture: 0, lessons: 0 }, deleted: 0 }));
  const before = fs.readFileSync(path.join(dir, 'pending-rules.json'), 'utf8');
  const res = await runPendingRulesTriage({
    stateDir: dir, mode: 'apply', maxItems: 0, now: () => NOW, apiKey: 'k',
    fetchImpl: mockFetchFactory(decider).fetchImpl, batchSize: 2, writers: { writeRuleInbox: () => ({ ok: true }), writeCulture: () => ({ ok: true }), writeLesson: () => ({ ok: true }) },
  });
  assert.equal(res.report.pool.budgetExhausted, true);
  assert.equal(res.report.calls, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'pending-rules.json'), 'utf8'), before);
  assert.equal(fs.existsSync(path.join(dir, 'pending-triage-deleted.jsonl')), false);
  ok('apply：日 token 预算用尽 → 整轮跳过不写盘');

  // maxItems=40 生产口径：393 条只处理 40 条
  const many = [];
  for (let i = 0; i < 60; i += 1) many.push(item(`群聊碎片 ${i}`, { at: NOW - 100000 + i }));
  const dir2 = seedState({ items: many });
  const res2 = await runPendingRulesTriage({
    stateDir: dir2, mode: 'dry-run', maxItems: TRIAGE_DEFAULTS.maxItemsPerRun, days: 7, now: () => NOW,
    apiKey: 'k', fetchImpl: mockFetchFactory(decider).fetchImpl, batchSize: 10, concurrency: 2,
  });
  assert.equal(res2.report.pool.considered, 40);
  assert.equal(res2.report.pool.truncated, 20);
  ok('dry-run：生产口径每轮最多 40 条，其余截断不丢');
}

async function testHelpers() {
  const at = NOW;
  const rule = buildRuleInboxEntry({ id: 'pt_x', text: '原话', topic: '主题', ruleText: '规则', confidence: 0.9 }, at);
  assert.equal(rule.status, 'candidate');
  assert.equal(rule.id, 'rule_' + rule.id.slice(5));
  assert.equal(rule.source, 'pending_triage');
  const merged = buildRuleInboxEntry({ id: 'pt_x', text: '原话', topic: '主题', ruleText: '规则', confidence: 0.9, mergedTexts: ['另一句'] }, at);
  assert.deepEqual(merged.mergedQuotes, ['另一句']);
  const cul = buildCultureRecord({ id: 'pt_y', text: '原话', topic: '群内起话题', impression: '不主动起话题', ruleText: '在群里别主动起话题', envKey: 'group:1000000004', confidence: 0.8 }, at);
  assert.equal(cul.status, 'candidate');
  assert.equal(cul.scope.envKey, 'group:1000000004');
  assert.equal(cul.evidence[0].id, 'pt_y');
  const les = buildLessonCandidate({ id: 'pt_z', text: '原话', ruleText: '没把握先查证', confidence: 0.5 }, at);
  assert.equal(les.status, 'candidate');
  assert.equal(les.activationEligible, false);
  assert.equal(les.source, 'pending_triage');
  ok('build*：rule-inbox/culture/lesson 记录 schema 与安全默认值');
}

async function main() {
  await testPure();
  await testDryRun();
  await testApply();
  await testDecisionCache();
  await testCapsAndBudget();
  await testHelpers();
  console.log(`\n全部通过（${n} 项）`);
}
main().catch((e) => { console.error('❌ 测试失败：', e?.stack || e); process.exit(1); });
