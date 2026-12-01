#!/usr/bin/env node
// A-mustlink：稀疏成对同类判定 + 连通分量成组 + 缓存/稳定性 + caseOnly/权重归一化 + 迁移
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  initExperienceCore, resetExperienceCore, clusterLesson, reclusterAll, clusterLessonsBatch,
  getClusterStats, listClusters,
} from '../src/experience-core.js';

const AT = Date.UTC(2026, 2, 1, 12, 0, 0);
let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p1must-'));
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const jsonResponse = (obj, usage = {}) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(obj) } }], usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100, ...usage } }) });
const SCOPE = { envKey: 'group:123456', contextId: '', goalId: '', strategy: 'speak' };

function ev(i, at = AT) {
  return { recordId: `r${i}`, sourceType: 'deep_judge', sourceFamily: 'deep_judge', independentKey: `env:x|ev${i}|2026-03-01`, eventKey: `env:x|ev${i}|2026-03-01`, familyKey: `env:x|deep_judge|2026-03-01`, polarity: 1, weight: 1, confidence: 1, at, scope: SCOPE, dimensions: ['factual'], independent: true, counted: true };
}
function lesson(id, text, evidence = [ev(id.length)], over = {}) {
  return { id, kind: 'lesson', v: 2, source: 'deepJudge', text, claim: text, envKey: 'group:123456', sourceVisibility: 'public', scope: { ...SCOPE }, confidence: 0.9, status: 'candidate', evidence, at: AT, createdAt: AT, updatedAt: AT, validFrom: AT, validTo: null, ...over };
}
function makeCore({ lessons = [], clusters = [], records = [], dir = tmp(), cfg = {} } = {}) {
  resetExperienceCore();
  fs.mkdirSync(path.join(dir, 'experience'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'experience', 'lessons.jsonl'), lessons.map((l) => JSON.stringify(l)).join('\n') + (lessons.length ? '\n' : ''));
  fs.writeFileSync(path.join(dir, 'experience', 'records.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''));
  fs.writeFileSync(path.join(dir, 'experience', 'lesson-clusters.jsonl'), clusters.map((c) => JSON.stringify(c)).join('\n') + (clusters.length ? '\n' : ''));
  const core = initExperienceCore({
    cfg: { enabled: true, mode: 'shadow', envs: [], api: { apiKey: 'x' }, deepJudge: { autoRun: false, enabled: true }, ...cfg,
      lessons: { enabled: true, ownerId: 'owner-1', weeklyIndependentMax: 100, injection: { enabled: true }, clusters: { enabled: true }, ...(cfg.lessons || {}) } },
    paths: { stateDir: dir }, log: () => {}, now: () => AT,
  });
  return { core, dir, exp: path.join(dir, 'experience') };
}
const pairDecider = (linkSet, calls = { count: 0 }) => async (url, opts) => {
  calls.count += 1;
  const body = JSON.parse(opts.body).messages[1].content;
  const ids = [...body.matchAll(/id=([^；]+)/g)].map((m) => m[1]);
  const key = [ids[0], ids[1]].sort().join('|');
  const mustLink = linkSet.has(key);
  return jsonResponse({ mustLink, reason: mustLink ? '同类' : '不同类' });
};
const clusterRow = (id, members, over = {}) => ({ id, kind: 'hypothesis', title: '先核对事实', hypothesis: '不确定的事先核对', trigger: '对话', scope: { ...SCOPE }, memberLessonIds: members, evidence: [], posterior: null, status: 'candidate', activationReplay: null, createdAt: AT, updatedAt: AT, validFrom: AT, validTo: null, ...over });

// ── 1. 增量成对：mustLink 才并入，否则新建；字段 title/hypothesis/trigger，不存摘要 ──
{
  const { core } = makeCore({ lessons: [lesson('l1', '不确定的事先核对再说'), lesson('l2', '先确认再回答'), lesson('l3', '换一个完全不同做法')] });
  core.getStats();
  let r = await core.clusterLesson({ lessonId: 'l1', fetchImpl: async () => jsonResponse({ mustLink: false, reason: '新类' }) });
  assert.equal(r.ok, true);
  assert.equal(r.merged, false);
  const c1 = r.clusterId;
  const cl1 = core.listClusters().find((c) => c.id === c1);
  assert.ok(cl1.title.length <= 40 && cl1.hypothesis.length <= 80 && cl1.trigger);
  assert.equal('summary' in cl1, false, '不得保存压缩摘要');
  r = await core.clusterLesson({ lessonId: 'l2', fetchImpl: async () => jsonResponse({ mustLink: true, reason: '同类' }) });
  assert.equal(r.merged, true);
  assert.equal(r.clusterId, c1);
  r = await core.clusterLesson({ lessonId: 'l3', fetchImpl: async () => jsonResponse({ mustLink: false, reason: '不同类' }) });
  assert.notEqual(r.clusterId, c1);
  assert.equal(core.getClusterStats().total, 2);
  ok('must-link 增量：成对判定 mustLink 才并入，否则新建；组仅存 title≤40/hypothesis≤80/trigger，无摘要');
}

// ── 2. 批量稀疏成对 + 连通分量（链式/三角/独立）＋跨 env 不合并 ───────────────
{
  const lessons = [lesson('a', '做法甲'), lesson('b', '做法乙'), lesson('c', '做法丙'), lesson('d', '做法丁'), lesson('e', '做法戊')];
  const eLesson = lesson('e', '做法戊', [ev(99)], { envKey: 'group:999', scope: { envKey: 'group:999', contextId: '', goalId: '', strategy: 'speak' } });
  const links = new Set(['a|b', 'b|c', 'a|c']); // a-b-c 三角连通
  const calls = { count: 0 };
  const { core } = makeCore({ lessons: [...lessons.slice(0, 4), eLesson] });
  core.getStats();
  const r = await core.reclusterAll({ fetchImpl: pairDecider(links, calls) });
  assert.equal(r.ok, true);
  const groups = core.listClusters();
  const abc = groups.find((g) => g.memberLessonIds.includes('a'));
  assert.ok(abc && abc.memberLessonIds.length === 3, '链/三角 mustLink 合并为同一连通分量');
  assert.equal(groups.length, 3, 'abc 组 + d 单例 + e 跨 env 单例');
  assert.equal(groups.some((g) => g.memberLessonIds.includes('e') && g.memberLessonIds.includes('a')), false, '跨 env 不合并');
  const d = groups.find((g) => g.memberLessonIds.includes('d'));
  assert.equal(d.caseOnly, true, '独立证据<2 标 caseOnly');
  ok('must-link 批量：稀疏成对+连通分量（链/三角）；跨 env 不合并；<2 证据 caseOnly');
}

// ── 3. 组上限权重归一化：大组 alpha 不随成员数无界增长 ────────────────────────
{
  const members = Array.from({ length: 12 }, (_, i) => lesson(`w${i}`, `同类做法${i}`, [ev(100 + i)]));
  const cl = clusterRow('c_big', members.map((m) => m.id));
  const { core } = makeCore({ lessons: members, clusters: [cl], cfg: { lessons: { clusters: { enabled: true, maxEvidenceWeight: 5, weeklyIndependentMax: 10 } } } });
  core.getStats();
  const c = core.listClusters().find((x) => x.id === 'c_big');
  assert.ok(c.posterior.alpha <= 6.0001, `alpha 受 maxEvidenceWeight 上限（实际 ${c.posterior.alpha}）`);
  assert.ok(c.weightScale.pos < 1);
  ok('组上限权重归一化：12 条证据（周上限10）alpha≤1+5，weightScale<1');
}

// ── 4. caseOnly 不 eligible/不激活（即使有 replay passed） ─────────────────────
{
  const one = lesson('one', '做法一', [ev(1)]);
  const cl = clusterRow('c_case', ['one'], { status: 'active', activationReplay: { passed: true, benefit: 0.8, regressions: 0, useful: 5, k: 5, tokens: 600, costCny: 0.007, at: AT } });
  const { core } = makeCore({ lessons: [one], clusters: [cl] });
  core.getStats();
  const c = core.listClusters().find((x) => x.id === 'c_case');
  assert.equal(c.caseOnly, true);
  assert.equal(c.activationEligible, false);
  assert.equal(c.status, 'candidate', 'caseOnly 不得 active');
  ok('caseOnly：独立证据<2 → caseOnly=true、不 eligible/不激活');
}

// ── 5. 成对缓存/稳定性：重跑 3 次分组一致、0 新模型调用 ───────────────────────
{
  const lessons = [lesson('s1', '先核对事实'), lesson('s2', '先确认再回答'), lesson('s3', '完全不同的做法')];
  const links = new Set(['s1|s2']);
  const calls = { count: 0 };
  const { core } = makeCore({ lessons });
  core.getStats();
  const r1 = await core.reclusterAll({ fetchImpl: pairDecider(links, calls) });
  const g1 = core.listClusters().map((c) => c.memberLessonIds.sort().join(',')).sort();
  const c1 = calls.count;
  const r2 = await core.reclusterAll({ fetchImpl: pairDecider(links, calls) });
  const g2 = core.listClusters().map((c) => c.memberLessonIds.sort().join(',')).sort();
  const r3 = await core.reclusterAll({ fetchImpl: pairDecider(links, calls) });
  const g3 = core.listClusters().map((c) => c.memberLessonIds.sort().join(',')).sort();
  assert.deepEqual(g2, g1);
  assert.deepEqual(g3, g1);
  assert.equal(calls.count, c1, '缓存命中后重跑不再调模型');
  assert.ok(r2.cacheHits > 0 && r3.cacheHits > 0);
  ok('成对缓存/稳定性：重跑 3 次分组完全一致；第 2/3 次 0 新模型调用（cacheHits>0）');
}

// ── 6. 旧 16 组迁移：reclusterAll 丢弃旧组、全量重建；文件保留新组 ─────────────
{
  const lessons = [lesson('m1', '旧做法一'), lesson('m2', '旧做法二')];
  const old = [clusterRow('old_a', ['m1'], { title: '旧标题' }), clusterRow('old_b', ['m2'], { title: '旧标题2' })];
  const calls = { count: 0 };
  const { core, exp } = makeCore({ lessons, clusters: old });
  core.getStats();
  const r = await core.reclusterAll({ fetchImpl: pairDecider(new Set(), calls) });
  assert.equal(r.oldGroups, 2);
  assert.equal(core.listClusters().length, 2);
  const ids = core.listClusters().map((c) => c.id);
  assert.equal(ids.includes('old_a') || ids.includes('old_b'), false, '旧组不保留');
  const fileRows = readJsonl(path.join(exp, 'lesson-clusters.jsonl'));
  assert.equal(fileRows.length, 2);
  assert.equal(fileRows.some((x) => x.id === 'old_a'), false);
  ok('旧数据迁移：reclusterAll 丢弃旧组重新建组，lesson-clusters.jsonl 重写为新组');
}


// ── 7. P1-1 无 at：排序/代表用 at||createdAt；无 at lesson 不排 0 ──────────────
{
  const noAtOld = lesson('na-old', '旧做法', [ev(1)], { at: undefined, createdAt: AT - 1000 });
  const noAtNew = lesson('na-new', '新做法', [ev(2)], { at: undefined, createdAt: AT });
  const incoming = lesson('na-in', '新来的做法', [ev(3)]);
  const cl = clusterRow('c_noat', ['na-old', 'na-new'], { scope: { ...SCOPE } });
  const prompts = [];
  const { core } = makeCore({ lessons: [noAtOld, noAtNew, incoming], clusters: [cl] });
  core.getStats();
  await core.clusterLesson({ lessonId: 'na-in', fetchImpl: async (url, opts) => { prompts.push(JSON.parse(opts.body).messages[1].content); return jsonResponse({ mustLink: false, reason: '不同' }); } });
  assert.ok(prompts[0] && prompts[0].includes('id=na-new'), '代表应选 at||createdAt 最新的 na-new，而不是 at 为 0 的旧成员');

  // upsertLessonFromDeepJudge 必须写 at
  const RECAT = AT - 5000;
  const djRec = { id: 'djr1', kind: 'self', experienceType: 'episodic', at: RECAT, env: { key: 'group:123456', platform: 'qq', visibility: 'public', people: [], selfNames: [] }, action: { type: 'speak', steps: [{ type: 'speak', what: '说话' }] }, context: { before: [], after: [{ at: RECAT + 1000, personId: 'p1', name: '群友', text: '你答错了', isSelf: false }] }, outcome: { goalReached: null, feedback: { judge: 'pending_deep' }, cost: {} }, status: 'finalized', judge: 'pending_deep', deepJudgeStatus: 'pending', updatedAt: RECAT };
  const { core: coreDj } = makeCore({ records: [djRec], lessons: [] });
  coreDj.getStats();
  await coreDj.deepJudgeTick({ fetchImpl: async () => jsonResponse({ direct: true, valence: -1, type: 'corrected', evidence: [{ from: 'after', text: '你答错了' }], confidence: 0.9, reason: '纠正', lessonCandidate: { text: '不确定的事先核对再说', confidence: 0.85 } }) });
  await coreDj.drain();
  const djLesson = coreDj.listLessons().find((l) => l.recordId === 'djr1');
  assert.ok(djLesson && Number(djLesson.at) === RECAT, 'upsertLessonFromDeepJudge 必须写 at');
  ok('P1-1 无 at：排序/代表用 at||createdAt，不用 0');
}

// ── 8. P1-2 eligiblePairs/pairsUsed/truncatedPairs，maxPairs 生效 ───────────────
{
  const lessons = Array.from({ length: 6 }, (_, i) => lesson(`p${i}`, `同类${i}`, [ev(200 + i)]));
  const links = new Set();
  const calls = { count: 0 };
  const { core } = makeCore({ lessons });
  core.getStats();
  const r = await core.reclusterAll({ fetchImpl: pairDecider(links, calls), maxPairs: 5 });
  assert.equal(r.eligiblePairs, 15, '同 env/scope 兼容对全部计入 eligiblePairs');
  assert.equal(r.pairsUsed, 5);
  assert.equal(r.truncatedPairs, 10);
  assert.equal(calls.count, 5, '最多只问 5 对');
  ok('P1-2 截断：eligiblePairs=15/pairsUsed=5/truncatedPairs=10，按 maxPairs 调用并报告');
}

// ── 9. P1-3 事务写：全失败/预算耗尽/失败阈值 → 不写旧文件 ─────────────────────
{
  const lessons = [lesson('t1', '做法一', [ev(1)]), lesson('t2', '做法二', [ev(2)])];
  const old = [clusterRow('old_keep', ['t1'], { title: '旧组' })];
  const { core, exp } = makeCore({ lessons, clusters: old });
  core.getStats();
  const oldBytes = fs.readFileSync(path.join(exp, 'lesson-clusters.jsonl'));
  const fail = await core.reclusterAll({ fetchImpl: async () => { throw new Error('HTTP 500'); } });
  assert.equal(fail.ok, false);
  assert.equal(fail.written, false);
  assert.equal(fs.readFileSync(path.join(exp, 'lesson-clusters.jsonl')).equals(oldBytes), true, '失败不得覆盖旧文件');
  assert.ok(core.listClusters().some((c) => c.id === 'old_keep'), '旧组保留');
  // 预算耗尽
  const { core: core2, exp: exp2 } = makeCore({ lessons, clusters: old });
  core2.getStats();
  fs.writeFileSync(path.join(exp2, 'cluster-ledger.json'), JSON.stringify({ day: new Date(AT).toISOString().slice(0, 10), tokens: 60001, calls: 99 }));
  fs.writeFileSync(path.join(exp2, 'lesson-clusters.jsonl'), old.map((x) => JSON.stringify(x)).join('\n') + '\n');
  resetExperienceCore();
  const core3 = initExperienceCore({ cfg: { enabled: true, mode: 'shadow', envs: [], api: { apiKey: 'x' }, deepJudge: { autoRun: false }, lessons: { enabled: true, clusters: { enabled: true } } }, paths: { stateDir: path.dirname(exp2) }, log: () => {}, now: () => AT });
  core3.getStats();
  const oldBytes2 = fs.readFileSync(path.join(exp2, 'lesson-clusters.jsonl'));
  const budget = await core3.reclusterAll({ fetchImpl: async () => jsonResponse({ mustLink: false, reason: 'x' }) });
  assert.equal(budget.ok, false);
  assert.equal(budget.written, false);
  assert.equal(fs.readFileSync(path.join(exp2, 'lesson-clusters.jsonl')).equals(oldBytes2), true);
  ok('P1-3 事务写：全失败/预算耗尽 → ok=false、written=false、旧 cluster 文件不覆盖');
  // 部分失败 >20%：不写
  const lessons6 = Array.from({ length: 6 }, (_, i) => lesson(`tf${i}`, `失败测试${i}`, [ev(300 + i)]));
  const old6 = [clusterRow('old6', ['tf0'], { title: '旧6' })];
  const { core: core4, exp: exp4 } = makeCore({ lessons: lessons6, clusters: old6 });
  core4.getStats();
  const bytes4 = fs.readFileSync(path.join(exp4, 'lesson-clusters.jsonl'));
  let failCount = 0;
  const partial = await core4.reclusterAll({
    fetchImpl: async (url, opts) => {
      const body = JSON.parse(opts.body).messages[1].content;
      const ids = [...body.matchAll(/id=([^；]+)/g)].map((m) => m[1]);
      const key = [ids[0], ids[1]].sort().join('|');
      if (['tf0|tf1', 'tf0|tf2', 'tf0|tf3', 'tf0|tf4'].includes(key)) { failCount += 1; throw new Error('HTTP 500'); }
      return jsonResponse({ mustLink: false, reason: 'x' });
    },
  });
  assert.equal(partial.ok, false);
  assert.equal(partial.written, false);
  assert.ok(partial.failureRate >= 0.2);
  assert.equal(fs.readFileSync(path.join(exp4, 'lesson-clusters.jsonl')).equals(bytes4), true, '部分失败超阈值不得写盘');
  assert.ok(failCount >= 4);
  ok('P1-3 部分失败 >20%：不写旧文件');

}

// ── 10. P1/P2：canonical scope、裸“别”title、active 保留、epoch/version ───────
{
  const s1 = lesson('sc1', '做法一', [ev(1)], { scope: { envKey: 'group:123456', contextId: '', goalId: 'two', strategy: 'speak' } });
  const s2 = lesson('sc2', '做法二', [ev(2)], { scope: { envKey: 'group:123456', contextId: '', goalId: '', strategy: 'speak' } });
  const s3 = lesson('sc3', '做法三', [ev(3)], { scope: { envKey: 'group:123456', contextId: '', goalId: 'one', strategy: 'speak' } });
  const calls = { count: 0 };
  const { core } = makeCore({ lessons: [s1, s2, s3] });
  core.getStats();
  const r = await core.reclusterAll({ fetchImpl: pairDecider(new Set(['sc1|sc2', 'sc2|sc3', 'sc1|sc3']), calls) });
  assert.equal(r.ok, true);
  assert.equal(core.listClusters().length, 3, 'canonical scope 不一致不得建边/合并（goal two/空/one）');
  // 裸「别 X」title 回退通用，不落模型/原文祈使标题
  const b = lesson('bie1', '别单方面宣布平手');
  const { core: coreB } = makeCore({ lessons: [b] });
  await coreB.clusterLesson({ lessonId: 'bie1', fetchImpl: async () => jsonResponse({ mustLink: false, reason: 'x' }) });
  const bc = coreB.listClusters()[0];
  assert.equal(bc.title, '类似场合的做法', '裸「别 X」回退通用 title');
  assert.ok(bc.version === 2 && Number(bc.epoch) > 0, '组带 epoch/version');
  // active 组重聚类保留原组与 activationReplay
  const activeLesson = lesson('act1', '正在用的做法', [ev(4, AT - 40 * 86400000), ev(5, AT - 32 * 86400000), ev(6, AT - 24 * 86400000), ev(7, AT - 16 * 86400000), ev(8, AT - 8 * 86400000)]);
  const activeCl = clusterRow('c_active_keep', ['act1'], { status: 'active', activationReplay: { passed: true, benefit: 0.8, regressions: 0, useful: 5, k: 5, tokens: 600, costCny: 0.007, at: AT } });
  const extra = lesson('cand1', '候选做法', [ev(9)]);
  const { core: coreA } = makeCore({ lessons: [activeLesson, extra], clusters: [activeCl] });
  coreA.getStats();
  const beforeCl = coreA.listClusters().find((c) => c.id === 'c_active_keep');
  const ra = await coreA.reclusterAll({ fetchImpl: async () => jsonResponse({ mustLink: false, reason: 'x' }) });
  assert.equal(ra.ok, true);
  const afterCl = coreA.listClusters().find((c) => c.id === 'c_active_keep');
  assert.ok(afterCl && afterCl.status === 'active', 'active 组必须保留');
  assert.equal(afterCl.activationReplay.passed, true);
  assert.equal(coreA.listClusters().some((c) => c.memberLessonIds.includes('cand1')), true);
  ok('P1/P2：canonical scope 严格建边；裸别 title 回退；active/challenged 保留；epoch/version 落盘');
}

console.log(`\n全部通过：${n} 项`);
resetExperienceCore();
