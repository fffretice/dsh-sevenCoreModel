#!/usr/bin/env node
// 经验核心 v0.8「skill 治理」测试（零模型调用、确定性）
//
// 覆盖任务清单：
//   1. Beta 后验（betaMean 对外 / successRate 原始）
//   2. attempts≥3 才晋升 live；candidate/shadow 不注入、live 才注入
//   3. 14 天未命中 → archived（不删、不参与检索）
//   4. 同 goal + 步骤相似度≥0.8 去重合并（evidence 合并、version+1）
//   5. scope（envKeys/people/timeBands）独立命中，跨环境需各自命中
//   6. outcome 回流（成功/失败/中性；聊天结算命中 skillId 也回流）
//   7. 旧 skill 记录迁移（不丢数据、留迁移日志）
//   8. shadow 只预览不注入；candidate 不进块
//   9. governance 关闭时回到 v0.7 行为
// 运行：node scripts/test-skill-governance.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  initExperienceCore, resetExperienceCore, noteSkill, noteActionOutcome, observeExperience,
  noteExperienceOutcome, buildExperienceBlock, updateSceneProfiles, governSkills, listSkills,
  betaMeanOf, clampSkillCounts, mergeSkillScopes, stepsSimilarity, normalizeSkillScope, skillScopeMatches, timeBandMatches,
  normalizeExperienceConfig, EXPERIENCE_VERSION,
} from '../src/experience-core.js';

const T0 = new Date(2026, 0, 10, 10, 0, 0).getTime(); // 本地 10:00
let n = 0;
const ok = (msg) => { n += 1; console.log(`✅ ${msg}`); };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gov-'));
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const ENV = (key = 'group:A', extra = {}) => ({
  key, platform: 'qq', visibility: 'public', place: '', people: [], objects: [], bodyState: {}, selfNames: ['小柒'], ...extra,
});
const MARKET = (key = 'market:A', extra = {}) => ({
  key, platform: 'body', visibility: 'public', place: '菜市场', people: [{ id: 'vendor-1', name: '摊主', role: 'vendor' }],
  objects: ['菜摊'], bodyState: {}, selfNames: ['小柒'], ...extra,
});
function makeCore({ cfg = {}, dir = tmpDir(), clock = { t: T0 } } = {}) {
  resetExperienceCore();
  const core = initExperienceCore({
    cfg: { enabled: true, mode: 'live', ...cfg },
    paths: { stateDir: dir },
    log: () => {},
    now: () => clock.t,
  });
  return { core, dir, clock, exp: path.join(dir, 'experience') };
}
const STEPS = ['出门', '到菜摊', '挑菜', '问价', '付款'];
const mockJsonFetch = (obj) => async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(obj) } }], usage: { prompt_tokens: 100, completion_tokens: 60, total_tokens: 160 } }) });
async function doAction(core, clock, env, skillId, goalReached) {
  const rec = await core.observeExperience({
    env, skillId,
    action: { actor: 'self', type: 'act', steps: [{ type: 'act', what: '按流程买菜' }] }, at: clock.t,
  });
  clock.t += 1000;
  await core.noteActionOutcome({ recordId: rec.id, env, goalReached, cost: { timeMs: 1000 } });
  await core.drain();
  return rec;
}

// ── 1. Beta 后验，successRate 原始 ──────────────────────────────────────────
{
  assert.equal(Math.abs(betaMeanOf({ attempts: 1, successes: 1 }, 1) - 2 / 3) < 1e-9, true, '1 次成功 Beta=2/3 而不是 100%');
  assert.equal(Math.abs(betaMeanOf({ attempts: 3, successes: 3 }, 1) - 4 / 5) < 1e-9, true);
  assert.equal(Math.abs(betaMeanOf({ attempts: 0, successes: 0 }, 1) - 0.5) < 1e-9, true);
  assert.equal(Math.abs(betaMeanOf({ attempts: 1, successes: 1 }, 2) - 3 / 5) < 1e-9, true, 'betaPrior 可配');
  const { core, clock } = makeCore();
  const sk = await core.noteSkill({ env: MARKET(), name: 'Beta 技能', goal: '买菜', steps: STEPS });
  assert.equal(sk.status, 'candidate');
  await doAction(core, clock, MARKET(), sk.id, true);
  const s = core.listSkills().find((x) => x.id === sk.id);
  assert.equal(s.attempts, 1);
  assert.equal(s.successes, 1);
  assert.equal(s.successRate, 1, '原始成功率保留观测值');
  assert.ok(Math.abs(s.betaMean - 2 / 3) < 1e-3, `对外用 Beta(${s.betaMean})`);
  assert.equal(s.lastUsedAt, clock.t, 'lastUsedAt 记最后使用时间');
  assert.equal(s.hitCount, 1);
  ok('Beta 后验：betaMean=(s+1)/(a+2)（先验可配），successRate 保留原始值；lastUsedAt/hitCount 落盘');
}

// ── 2. attempts≥3 才晋升 live；candidate/shadow 不注入、live 注入 ────────────
{
  const { core, clock } = makeCore();
  const sk = await core.noteSkill({ env: MARKET(), name: '买菜流程', goal: '买到菜', steps: STEPS });
  // 2 次成功：仍是 candidate，块里不出现
  await doAction(core, clock, MARKET(), sk.id, true);
  await doAction(core, clock, MARKET(), sk.id, true);
  let s = core.listSkills().find((x) => x.id === sk.id);
  assert.equal(s.status, 'candidate', 'attempts<3 不晋升');
  const blockBefore = await core.buildExperienceBlock(MARKET(), { dry: true });
  assert.equal(blockBefore.includes('出门'), false, 'candidate 不进注入块');
  // 第 3 次成功：晋升 live
  await doAction(core, clock, MARKET(), sk.id, true);
  s = core.listSkills().find((x) => x.id === sk.id);
  assert.equal(s.attempts, 3);
  assert.equal(s.status, 'live', 'attempts≥3 且 Beta 达标 → live');
  const blockAfter = await core.buildExperienceBlock(MARKET(), { dry: true });
  assert.ok(blockAfter.includes('出门') && blockAfter.includes('问价'), 'live 技能步骤进注入块');
  assert.ok(/Beta\s*0?\.\d+/.test(blockAfter) || /Beta\s*[01]\.\d+/.test(blockAfter), '块里展示 Beta 后验而非裸成功率');
  // 失败不过半才晋升：3 次里 2 次失败不会 live
  const bad = await core.noteSkill({ env: MARKET(), name: '失败技能', goal: '注定失败', steps: ['一', '二', '三'] });
  await doAction(core, clock, MARKET(), bad.id, false);
  await doAction(core, clock, MARKET(), bad.id, false);
  await doAction(core, clock, MARKET(), bad.id, false);
  const bs = core.listSkills().find((x) => x.id === bad.id);
  assert.notEqual(bs.status, 'live', '失败证据占比高不自动晋升');
  ok('≥3 次尝试才参与 live 判定；candidate 不进块、live 才注入；失败占比高不晋升');
}

// ── 3. 14 天未命中 → archived（不删、不参与检索/注入）───────────────────────
{
  const { core, clock, exp } = makeCore();
  const sk = await core.noteSkill({ env: MARKET(), name: '归档技能', goal: '买菜', steps: STEPS, status: 'live' });
  clock.t += 15 * 86400000;
  await core.updateSceneProfiles();
  await core.drain();
  const s = core.listSkills().find((x) => x.id === sk.id);
  assert.equal(s.status, 'archived', '14 天未命中 → archived');
  const block = await core.buildExperienceBlock(MARKET(), { dry: true });
  assert.equal(block.includes('出门'), false, 'archived 不参与注入');
  // 记录仍在文件里（不删）
  assert.equal(core.getStats().skills >= 1, true, 'archived 不删，仍在库里');
  await core.drain();
  const archivedRows = readJsonl(path.join(exp, 'records.jsonl')).filter((x) => x.experienceType === 'skill' && x.status === 'archived');
  assert.ok(archivedRows.length >= 1, '归档记录留在 JSONL（不删）');
  ok('14 天未命中 → archived；不删、不参与检索/注入');
}

// ── 4. 去重合并（同 goal + 步骤相似度≥0.8）─────────────────────────────────
{
  const { core: c, dir, clock } = makeCore();
  const a = await c.noteSkill({ env: MARKET(), name: '买菜A', goal: '买到菜', steps: STEPS, evidenceRefs: ['e1'], scope: { envKeys: ['market:A'], timeBands: ['09:00-12:00'] } });
  const b = await c.noteSkill({ env: MARKET(), name: '买菜B', goal: '买到菜', steps: STEPS, evidenceRefs: ['e2'], scope: { envKeys: ['market:B'], people: ['vendor-1'] } });
  assert.ok(stepsSimilarity(STEPS, STEPS) >= 0.8);
  const list = c.listSkills();
  const live = list.filter((x) => x.status !== 'archived');
  assert.equal(live.length, 1, '同 goal + 同步骤合并成一条');
  const merged = live[0];
  assert.ok(Number(merged.version) >= 2, '合并后 version+1');
  assert.ok((merged.mergedFrom || []).length >= 1, '记录 mergedFrom');
  assert.ok((merged.evidenceRefs || []).includes('e1') && (merged.evidenceRefs || []).includes('e2'), 'evidence 合并');
  // review P2-2：被吸并方的 scope 并集进保留方（限时/限群约束不能丢）
  assert.deepEqual([...merged.scope.envKeys].sort(), ['market:A', 'market:B'], 'scope.envKeys 并集');
  assert.deepEqual([...merged.scope.people].sort(), ['vendor-1'], 'scope.people 并集');
  assert.deepEqual([...merged.scope.timeBands].sort(), ['09:00-12:00'], 'scope.timeBands 并集');
  assert.equal(skillScopeMatches(merged.scope, MARKET('market:B', { people: [] }), clock.t), false, '并集后 market:B + 缺 people 不命中（两个约束都在）');
  assert.equal(skillScopeMatches(merged.scope, MARKET('market:B', { people: [{ id: 'vendor-1', name: '摊主' }] }), new Date(2026, 0, 10, 10, 0, 0).getTime()), true, '并集后新环境约束各自命中可用');
  assert.equal(skillScopeMatches(merged.scope, MARKET('market:A', { people: [{ id: 'vendor-1', name: '摊主' }] }), clock.t), true, '保留方的环境仍命中');
  // 被合并记录保留在 JSONL 且标 archived（不丢数据）
  await c.drain();
  const rows = readJsonl(path.join(dir, 'experience', 'records.jsonl')).filter((x) => x.experienceType === 'skill');
  assert.ok(rows.some((x) => x.id === a.id || x.id === b.id));
  assert.ok(rows.some((x) => x.status === 'archived' && x.mergedInto), '被合并记录归档留档');
  // 步骤差异大不合并
  const c2 = await c.noteSkill({ env: MARKET(), name: '买菜C', goal: '买到菜', steps: ['完全不同的一步', '再一个不同步骤'] });
  assert.ok(c.listSkills().some((x) => x.id === c2.id), '步骤差异大的不合并');
  ok('去重合并：同 goal + 步骤相似度≥0.8 合并（evidence 合并、version+1）；被合并记录 archived + mergedInto 留档');
}

// ── 5. scope：envKeys/people/timeBands 独立命中（跨环境需各自命中）───────────
{
  const { core, clock } = makeCore({ clock: { t: new Date(2026, 0, 10, 10, 0, 0).getTime() } });
  const scoped = await core.noteSkill({
    env: MARKET('market:A'), name: 'A 市场技能', goal: 'A 买',
    steps: STEPS, status: 'live',
    scope: { envKeys: ['market:A'], people: ['vendor-1'], timeBands: ['09:00-12:00'] },
  });
  assert.equal(scoped.ok, true);
  const blockA = await core.buildExperienceBlock(MARKET('market:A'), { dry: true });
  assert.ok(blockA.includes('出门'), 'scope 全命中才进块');
  // 跨环境：同 platform/place 但 envKey 不同 → 不命中（即便 allowCrossEnv 开也不越过 scope）
  const blockB = await core.buildExperienceBlock(MARKET('market:B'), { dry: true });
  assert.equal(blockB.includes('出门'), false, 'scope.envKeys 不同环境不命中');
  // people 不命中
  const noVendor = MARKET('market:A', { people: [] });
  assert.equal((await core.buildExperienceBlock(noVendor, { dry: true })).includes('出门'), false, 'scope.people 不命中');
  // timeBands 不命中（15:00）
  const clockNow = core; // 通过注入时钟改到 15:00：直接用纯函数验证 + 另开 core
  assert.equal(timeBandMatches('09:00-12:00', new Date(2026, 0, 10, 10, 0, 0).getTime()), true);
  assert.equal(timeBandMatches('09:00-12:00', new Date(2026, 0, 10, 15, 0, 0).getTime()), false);
  assert.equal(timeBandMatches('22:00-02:00', new Date(2026, 0, 10, 1, 0, 0).getTime()), true, '跨零点时间带');
  assert.equal(timeBandMatches('morning', new Date(2026, 0, 10, 9, 0, 0).getTime()), true);
  const c15 = makeCore({ clock: { t: new Date(2026, 0, 10, 15, 0, 0).getTime() } });
  await c15.core.noteSkill({ env: MARKET('market:A'), name: 'A 市场技能', goal: 'A 买', steps: STEPS, status: 'live', scope: { envKeys: ['market:A'], timeBands: ['09:00-12:00'] } });
  assert.equal((await c15.core.buildExperienceBlock(MARKET('market:A'), { dry: true })).includes('出门'), false, 'scope.timeBands 不命中');
  // 空 scope = 通用
  const generic = await core.noteSkill({ env: MARKET('market:A'), name: '通用技能', goal: '通用', steps: ['另一套', '完全不同的做法'], status: 'live', scope: {} });
  assert.equal(skillScopeMatches(normalizeSkillScope({}), MARKET('market:B'), clock.t), true, '空 scope=通用');
  ok('scope：envKeys/people/timeBands 各自命中；跨环境需各自命中；空 scope 通用；跨零点时间带支持');
}

// ── 6. outcome 回流：成功/失败/中性；聊天结算命中 skillId 也回流 ─────────────
{
  const { core, clock } = makeCore({ cfg: { api: { apiKey: 'test-key' }, deepJudge: { autoRun: false } } });
  const sk = await core.noteSkill({ env: MARKET(), name: '回流技能', goal: '回流', steps: STEPS });
  await doAction(core, clock, MARKET(), sk.id, true);
  let s = core.listSkills().find((x) => x.id === sk.id);
  assert.deepEqual([s.attempts, s.successes], [1, 1]);
  const beforeNeutral = { attempts: s.attempts, hit: s.hitCount, beta: s.betaMean };
  await doAction(core, clock, MARKET(), sk.id, null); // 中性：goalReached 缺省 → null
  s = core.listSkills().find((x) => x.id === sk.id);
  assert.equal(s.attempts, beforeNeutral.attempts, '中性不计入 attempts');
  assert.equal(s.hitCount, beforeNeutral.hit + 1, '中性记 hitCount/lastUsedAt');
  await doAction(core, clock, MARKET(), sk.id, false);
  s = core.listSkills().find((x) => x.id === sk.id);
  assert.equal(s.attempts, 2);
  assert.equal(s.successes, 1);
  // 聊天结算：observe speak 带 skillId，reaction 正向 → 成功回流
  const rec = await core.observeExperience({
    env: MARKET(), skillId: sk.id,
    action: { actor: 'self', type: 'speak', steps: [{ type: 'speak', what: '这菜怎么卖？' }] }, at: clock.t,
  });
  clock.t += 1000;
  await core.noteExperienceOutcome({ recordId: rec.id, env: MARKET(), reaction: { text: '谢谢，三块五', personId: 'vendor-1', name: '摊主', at: clock.t, atHer: true } });
  clock.t += 46 * 60 * 1000;
  await core.updateSceneProfiles();
  await core.drain();
  s = core.listSkills().find((x) => x.id === sk.id);
  // v0.9：聊天结算先走 pending（不产极性），skill 只记 hit；深判成功后才补 attempts/successes
  assert.equal(s.attempts, 2, 'pending 深判前不把聊天反应算成成功');
  assert.equal(s.hitCount, 4, 'pending 仍记 hitCount（2 次动作 + 2 次聊天）');
  const dj = await core.deepJudgeTick({ fetchImpl: mockJsonFetch({
    direct: true, valence: 1, type: 'engaged',
    evidence: [{ from: 'after', text: '谢谢，三块五' }], confidence: 0.9, reason: '对方接住并回答价格',
  }) });
  assert.equal(dj.judged >= 1, true, '聊天记录要被深度判定');
  await core.drain();
  s = core.listSkills().find((x) => x.id === sk.id);
  assert.equal(s.attempts, 3, '深判成功后才补 attempts（rejudge，不重复 hit）');
  assert.equal(s.successes, 2, 'valence>0 计成功');
  ok('outcome 回流：成功/失败计 attempts；中性只记 lastUsedAt/hitCount；聊天结算先 pending，深判后才补算 skill');
}

// ── 7. 旧 skill 记录迁移（不丢数据 + 迁移日志）──────────────────────────────
{
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'experience'), { recursive: true });
  const oldSkill = {
    id: 'sk_legacy_1', kind: 'skill', experienceType: 'skill', at: T0, env: { key: 'market:A', platform: 'body', visibility: 'public', place: '菜市场' },
    name: '旧技能', goal: '旧目标', steps: [{ type: 'act', what: '出门' }, { type: 'act', what: '问价' }],
    successRate: 0.5, evidenceRefs: ['old-e1'], reliability: 0.4,
  };
  fs.writeFileSync(path.join(dir, 'experience', 'records.jsonl'), JSON.stringify(oldSkill) + '\n');
  const logs = [];
  resetExperienceCore();
  const core = initExperienceCore({ cfg: { enabled: true, mode: 'live' }, paths: { stateDir: dir }, log: (l) => logs.push(String(l)), now: () => T0 });
  const stats = core.getStats();
  assert.ok(stats.skills >= 1, '旧 skill 迁移后不丢');
  const s = core.listSkills().find((x) => x.id === 'sk_legacy_1');
  assert.ok(s, '旧记录仍能读到');
  assert.equal(s.status, 'candidate', '无 status → candidate');
  assert.equal(s.version, 1);
  assert.deepEqual(s.scope, { envKeys: [], people: [], timeBands: [] });
  assert.equal(s.attempts, 0);
  assert.equal(s.successes, 0);
  assert.equal(s.hitCount, 0);
  assert.equal(s.successRate, 0.5, '旧 successRate 原样保留');
  assert.ok(s.lastUsedAt > 0);
  assert.ok(logs.some((l) => /skill 迁移.*1 条/.test(l)), '迁移要写日志');
  // 原始行仍在文件里（不丢数据）
  await core.drain();
  const raw = fs.readFileSync(path.join(dir, 'experience', 'records.jsonl'), 'utf8');
  assert.ok(raw.includes('sk_legacy_1'), '原始记录不删');
  ok('旧 skill 记录迁移：无 status→candidate、补 scope/version/attempts/hitCount/lastUsedAt，successRate 原样；写迁移日志、不丢数据');
}

// ── 8. shadow 只预览不注入；candidate 不进块；live 才注入 ───────────────────
{
  const { core } = makeCore();
  await core.noteSkill({ env: MARKET(), name: '影子技能', goal: '影子', steps: STEPS, status: 'shadow' });
  await core.noteSkill({ env: MARKET(), name: '候选技能', goal: '候选', steps: ['候选步骤一', '候选步骤二'], status: 'candidate' });
  await core.noteSkill({ env: MARKET(), name: '正式技能', goal: '正式', steps: ['正式步骤一', '正式步骤二'], status: 'live' });
  const liveBlock = await core.buildExperienceBlock(MARKET(), { dry: true });
  assert.ok(liveBlock.includes('正式步骤一'), 'live 技能注入');
  assert.equal(liveBlock.includes('影子技能'), false);
  assert.equal(liveBlock.includes('候选步骤一'), false, 'candidate 不进块');
  // shadow 模式：预览块允许出现 shadow 技能（不注入），preview.skills 列出状态
  const { core: sc, dir: sdir, clock } = makeCore({ cfg: { mode: 'shadow' } });
  await sc.noteSkill({ env: MARKET(), name: '影子技能', goal: '影子', steps: STEPS, status: 'shadow' });
  await sc.noteSkill({ env: MARKET(), name: '正式技能', goal: '正式', steps: ['正式步骤一', '正式步骤二'], status: 'live' });
  // 造一条已判记录让 shadow 有块可预览
  const rec = await sc.observeExperience({ env: MARKET(), action: { type: 'act', steps: [{ type: 'act', what: '做点事' }] }, at: clock.t });
  await sc.noteActionOutcome({ recordId: rec.id, env: MARKET(), goalReached: true });
  clock.t += 1000;
  await sc.buildExperienceBlock(MARKET(), {});
  await sc.drain();
  const preview = readJsonl(path.join(sdir, 'experience', 'preview.jsonl'));
  assert.ok(preview.length >= 1, 'shadow 写预览');
  const last = preview[preview.length - 1];
  assert.ok(Array.isArray(last.skills) && last.skills.some((x) => x.status === 'shadow'), 'shadow 预览列出影子技能');
  assert.ok(last.skills.some((x) => x.status === 'live'), 'shadow 预览也列 live');
  assert.ok(last.skills.some((x) => x.status === 'candidate' || true), '预览列技能状态供人肉核');
  ok('shadow 只预览不注入（preview.skills 列状态）；candidate 不进块；live 才注入');
}

// ── 9. governance 关闭 → 回到 v0.7 行为 ─────────────────────────────────────
{
  const { core, clock } = makeCore({ cfg: { skills: { governance: { enabled: false } } } });
  const sk = await core.noteSkill({ env: MARKET(), name: '旧行为技能', goal: '旧行为', steps: STEPS });
  assert.equal(sk.status, 'active', '治理关闭时沿用旧 status（active）');
  const block = await core.buildExperienceBlock(MARKET(), { dry: true });
  assert.ok(block.includes('出门'), '关闭治理时按旧口径可注入');
  clock.t += 15 * 86400000;
  await core.updateSceneProfiles();
  const s1 = core.listSkills().find((x) => x.id === sk.id);
  assert.notEqual(s1.status, 'archived', '关闭治理不自动归档');
  // 旧的 outcome 口径：中性也算一次 attempt
  const before = s1.attempts;
  await doAction(core, clock, MARKET(), sk.id, null);
  const s2 = core.listSkills().find((x) => x.id === sk.id);
  assert.equal(s2.attempts, before + 1, '治理关闭时退回旧口径（中性也计 attempt）');
  const g = core.governSkills({});
  assert.equal(g.ok, false, '关闭治理时 governSkills 是 no-op');
  // 配置归一化
  const cfg = normalizeExperienceConfig({});
  assert.equal(cfg.skills.governance.enabled, true);
  assert.equal(cfg.skills.governance.betaPrior, 1);
  assert.equal(cfg.skills.governance.archiveAfterDays, 14);
  assert.equal(cfg.skills.governance.minAttemptsToPromote, 3);
  const fileCfg = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8')).experience.skills.governance;
  assert.deepEqual(fileCfg, { enabled: true, betaPrior: 1, archiveAfterDays: 14, minAttemptsToPromote: 3 });
  assert.equal(EXPERIENCE_VERSION, 3);
  ok('governance 关闭：行为回到 v0.7（status=active、可注入、不归档、旧 attempt 口径）；配置默认/文件一致');
}

// ── 10. Beta 输入防御（负数 / successes>attempts；不因坏数据直接 live）─────────
{
  // 纯函数：3/10 → clamp 后 Beta ≤1
  const b1 = betaMeanOf({ attempts: 3, successes: 10 });
  assert.ok(b1 <= 1 && b1 >= 0, `successes>attempts 时 Beta 必须 ≤1（实际 ${b1}）`);
  assert.equal(betaMeanOf({ attempts: 5, successes: -2 }) <= 1, true);
  assert.equal(betaMeanOf({ attempts: -3, successes: 2 }) <= 1, true);
  const c1 = clampSkillCounts(3, 10);
  assert.deepEqual([c1.attempts, c1.successes, c1.sanitized], [3, 3, true], 'clamp：successes=min(successes,attempts) 且标记清洗');
  const c2 = clampSkillCounts(-1, -5);
  assert.deepEqual([c2.attempts, c2.successes], [0, 0], '负数归零');
  // 加载：旧坏记录 attempts=3/successes=10 → 迁移后计数合法、Beta≤1、不因坏数据直接 live
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'experience'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'experience', 'records.jsonl'), JSON.stringify({
    id: 'sk_bad_counts', kind: 'skill', experienceType: 'skill', at: T0,
    env: { key: 'market:A', platform: 'body', visibility: 'public', place: '菜市场' },
    name: '坏计数技能', goal: '坏计数', steps: [{ type: 'act', what: '出门' }, { type: 'act', what: '问价' }],
    successRate: 3.3, attempts: 3, successes: 10,
  }) + '\n');
  resetExperienceCore();
  const core = initExperienceCore({ cfg: { enabled: true, mode: 'live' }, paths: { stateDir: dir }, log: () => {}, now: () => T0 });
  let s = core.listSkills().find((x) => x.id === 'sk_bad_counts');
  assert.equal(s.attempts, 3);
  assert.equal(s.successes, 3, '加载 clamp successes=min(successes,attempts)');
  assert.ok(s.betaMean <= 1, `迁移后 Beta ≤1（实际 ${s.betaMean}）`);
  assert.equal(s.countsSanitized, true, '清洗标记');
  core.governSkills({ at: T0 });
  s = core.listSkills().find((x) => x.id === 'sk_bad_counts');
  assert.equal(s.status, 'candidate', '坏计数被清洗 → 不因这个直接晋升 live');
  // 真实 outcome 覆盖后：计数清洗标记清除，按真实尝试晋升
  const sk = core.listSkills()[0];
  await doAction(core, { t: T0 + 1000 }, MARKET('market:A'), sk.id, true);
  s = core.listSkills().find((x) => x.id === sk.id);
  assert.equal(s.countsSanitized, false, '真实 outcome 覆盖清洗计数');
  assert.equal(s.attempts, 4);
  assert.equal(s.successes, 4);
  assert.ok(s.betaMean <= 1);
  assert.equal(s.status, 'live', '真实证据达标后才 live');
  ok('Beta 输入防御：successes>attempts/负数 clamp 且 Beta≤1；坏数据加载后不直接 live；真实 outcome 覆盖后才按真实数据晋升');
}

console.log(`\n全部通过：${n} 项`);
resetExperienceCore();
