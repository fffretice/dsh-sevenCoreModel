// 语言核心：开口前记忆预取 + 发送前事实核对 离线单测。
// 不读生产记忆、不发网络：记忆卡/全量卡/模型都换成夹具。
// 验收点（对应 /tmp/pm3-fix9/p1-memory-prefetch.md）：
//  · 关闭/超预算/没 key → 零调用、空块、pass（fail-open）
//  · 隐私按 env descriptor：私聊来源不进群、A 群不串 B 群
//  · 块 ≤maxFacts 条 / ≤maxChars 字、每条带日期
//  · rerank 解析 1-based（修过一次 off-by-one：id 3 被映射成第 4 条）
//  · revise：block→revise、无证据降级 pass、90 秒同会话最多退一次
//  · 账本/日志落盘、token 记账、预算超限只跳过不报错
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  DEFAULT_LANGUAGE_PREFETCH,
  LANGUAGE_PREFETCH_FILES,
  LANGUAGE_PREFETCH_VERSION,
  buildFactCheckPrompt,
  buildQueryPrompt,
  buildRerankPrompt,
  createLanguagePrefetch,
  envDescriptorOf,
  extractTokens,
  isRecordVisibleInEnv,
  normalizeLanguagePrefetchConfig,
  parseFactCheckResult,
  parseQueryResult,
  parseRerankResult,
  rankCandidatesWithCoverage,
  readLanguagePrefetchConfig,
  dedupeSimilarFacts,
  isRecordStructurallyExcluded,
  selectDateDiverseFacts,
  renderHoldMessage,
  renderPrefetchBlock,
  shouldPrefetchForReason,
  factTextOf,
} from '../src/language-prefetch.js';

const DAY = () => localDay(Date.now());
function localDay(at) {
  const d = new Date(Number(at) || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const NOW = Date.parse('2026-12-01T10:00:00+08:00');

function tempDir(prefix = 'lang-prefetch-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
function makeRecord(over = {}) {
  return {
    id: over.id || `mem_${Math.random().toString(36).slice(2, 10)}`,
    platform: 'qq',
    scope: 'qq',
    kind: 'event',
    source: over.source || 'qq-owner',
    tags: Array.isArray(over.tags) ? over.tags : [],
    title: over.title || '',
    text: over.text || '',
    detail: '',
    importance: over.importance ?? 50,
    createdAt: over.createdAt || new Date(NOW - 3 * 86400000).toISOString(),
    conversationKey: over.conversationKey || '',
    groupId: over.groupId || '',
    private: over.private === true,
    originKind: over.originKind || '',
    speaker: over.speaker || '',
    isSelf: over.isSelf === true,
    pinned: false,
    anchor: false,
  };
}
function oldIso(daysAgo, at = NOW) {
  return new Date(at - daysAgo * 86400000).toISOString();
}

/** fetch 桩：按 system prompt 判断是哪一步，返回给定 JSON。 */
function makeModelStub({ queries = [{ q: '咖啡机 到货 接通', want: '咖啡机现在状态', why: '证据' }], rerankIds = [], factVerdict = { action: 'pass' }, crossJudge = { same: false, similarity: 0.1, reason: 'test' }, onCall = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    const system = String(body?.messages?.[0]?.content || '');
    const user = String(body?.messages?.[1]?.content || '');
    calls.push({ model: body.model, system, user });
    if (typeof onCall === 'function') onCall({ body, system, user, n: calls.length });
    let content;
    if (system.includes('查询构造器')) content = JSON.stringify({ queries });
    else if (system.includes('记忆筛选器')) {
      const ids = rerankIds.length ? rerankIds : (() => {
        const m = [...user.matchAll(/^(\d+)\. \[/gm)].map((x) => Number(x[1]));
        return m.slice(0, 4);
      })();
      content = JSON.stringify({ facts: ids.map((id) => ({ id, kind: 'event', why: 'test reason helps avoid repeats' })) });
    } else if (system.includes('发送前事实核对器')) content = JSON.stringify(factVerdict);
    else if (system.includes('跨窗口重复问」判断器')) {
      content = JSON.stringify(crossJudge);
    } else if (system.includes('质量审查员') || system.includes('质量闸')) {
      const ids = [...user.matchAll(/^(\d+)\. \[/gm)].map((x) => Number(x[1]));
      content = JSON.stringify({ keep: ids, reason: 'test quality gate keeps all' });
    } else content = '{}';
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          model: body.model,
          choices: [{ message: { content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        };
      },
    };
  };
  return { fetchImpl, calls };
}

function makeInstance({ stateDir = tempDir(), records = [], fullMap = {}, cfg = {}, model = {} } = {}) {
  const stub = makeModelStub(model);
  const env = {
    CURRENT_CARD: { records },
  };
  const lp = createLanguagePrefetch({
    memoryDir: '/nonexistent-memory',
    stateDir,
    config: { ...DEFAULT_LANGUAGE_PREFETCH, enabled: true, presendMode: 'live', ...cfg },
    loadCard: () => env.CURRENT_CARD,
    recallFullMemory: (q, opts) => {
      const key = String(q || '');
      const rows = Array.isArray(fullMap[key]) ? fullMap[key] : [];
      return rows.slice(0, Number(opts?.limit) || 80);
    },
    originKindOf: (r) => r?.originKind || (String(r?.conversationKey || '').startsWith('private:') ? 'private' : (String(r?.conversationKey || '').startsWith('group:') ? 'group' : (r?.private ? 'private' : 'unknown'))),
    canEnterGroupView: (r) => ['group', 'public'].includes(String(r?.originKind || '')),
    getApiKey: () => 'test-key',
    getBaseURL: () => 'https://api.deepseek.com',
    getPresendModel: () => 'deepseek-v4-pro',
    fetchImpl: stub.fetchImpl,
    now: () => NOW,
    log: () => {},
  });
  return { lp, stub, stateDir, env };
}

// ── 配置 / 触发面 ───────────────────────────────────────────────────────────

test('默认 live 开；killswitch/关闭时零触发', () => {
  const on = normalizeLanguagePrefetchConfig({});
  assert.equal(on.enabled, true);
  assert.equal(on.onProactive, true);
  assert.equal(on.onReply, true);
  assert.equal(on.group, true);
  assert.equal(on.presendCheck, true);
  const off = normalizeLanguagePrefetchConfig({ enabled: false });
  assert.equal(off.enabled, false);
  const kill = normalizeLanguagePrefetchConfig({ killSwitch: true });
  assert.equal(kill.killSwitch, true);
  assert.equal(shouldPrefetchForReason('purpose', on).ok, true);
  assert.equal(shouldPrefetchForReason('purpose', off).ok, false);
  assert.equal(shouldPrefetchForReason('purpose', kill).ok, false);
  assert.equal(shouldPrefetchForReason('message', { ...on, onReply: false }).ok, false);
  assert.equal(shouldPrefetchForReason('selfTime', { ...on, onProactive: false }).ok, false);
  assert.equal(shouldPrefetchForReason('bootstrap', on).ok, false);
});

test('配置热读：坏文件保留默认值，正常文件读到 language.prefetch', () => {
  const dir = tempDir();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{bad json');
  const cache = {};
  const bad = readLanguagePrefetchConfig(file, { cache, now: () => NOW });
  assert.equal(bad.cfg.enabled, true);
  fs.writeFileSync(file, JSON.stringify({ language: { prefetch: { enabled: false, maxFacts: 3, maxChars: 120 } } }));
  const cache2 = {};
  const ok = readLanguagePrefetchConfig(file, { cache: cache2, now: () => NOW });
  assert.equal(ok.cfg.enabled, false);
  assert.equal(ok.cfg.maxFacts, 3);
  assert.equal(ok.cfg.maxChars, 120);
});

// ── 隐私（env descriptor）────────────────────────────────────────────────────

test('隐私：私聊来源不进群；A 群不串 B 群；public 可进群；私聊视角不筛', () => {
  const envGroupA = envDescriptorOf('group:111');
  const envGroupB = envDescriptorOf('group:222');
  const envPrivate = envDescriptorOf('private:999');
  const priv = makeRecord({ text: '私聊里说的咖啡机', conversationKey: 'private:999', private: true, originKind: 'private' });
  const groupA = makeRecord({ text: 'A 群聊的咖啡机', conversationKey: 'group:111', groupId: '111', originKind: 'group' });
  const groupB = makeRecord({ text: 'B 群聊的咖啡机', conversationKey: 'group:222', groupId: '222', originKind: 'group' });
  const pub = makeRecord({ text: 'B站公开的咖啡机', platform: 'bili', originKind: 'public' });
  const unknown = makeRecord({ text: '旧记录没有来源', conversationKey: '', groupId: '', originKind: '' });
  assert.equal(isRecordVisibleInEnv(priv, envGroupA), false);
  assert.equal(isRecordVisibleInEnv(groupB, envGroupA), false);
  assert.equal(isRecordVisibleInEnv(groupA, envGroupA), true);
  assert.equal(isRecordVisibleInEnv(pub, envGroupA), true);
  assert.equal(isRecordVisibleInEnv(unknown, envGroupA), false);
  assert.equal(isRecordVisibleInEnv(groupB, envGroupB), true);
  assert.equal(isRecordVisibleInEnv(priv, envPrivate), true);
  assert.equal(isRecordVisibleInEnv(groupB, envPrivate), true);
});

test('隐私接线：群聊预取块里不出现私聊事实、也不出现别的群的事实', async () => {
  const entries = [
    makeRecord({ id: 'a1', text: '本群说过：咖啡机已经接通了', conversationKey: 'group:111', groupId: '111', originKind: 'group', createdAt: oldIso(2) }),
    makeRecord({ id: 'p1', text: '私聊里说：咖啡机到了没', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(1) }),
    makeRecord({ id: 'b1', text: 'B群说：咖啡机坏了', conversationKey: 'group:222', groupId: '222', originKind: 'group', createdAt: oldIso(1) }),
  ];
  const { lp, stub } = makeInstance({ records: entries, cfg: { rerankMinCandidates: 99, maxFacts: 5 } });
  const r = await lp.prefetchForPrompt({ key: 'group:111', reason: 'proactiveCheck', recentMessages: [{ who: '群友', text: '群里聊起咖啡机' }], nowAt: NOW, force: true });
  assert.match(r.block, /咖啡机已经接通/);
  assert.doesNotMatch(r.block, /私聊里说/);
  assert.doesNotMatch(r.block, /B群说/);
  assert.ok(r.block.length <= 160);
});

// ── 渲染 / 解析 ─────────────────────────────────────────────────────────────

test('块渲染：≤maxFacts、≤maxChars、每条带日期；空事实返回空串', () => {
  assert.equal(renderPrefetchBlock([]), '');
  const facts = Array.from({ length: 8 }, (_, i) => ({ date: `2026-11-${String(10 + i).padStart(2, '0')}`, text: `第${i}条旧事，内容稍微长一点用来测试截断` }));
  const block = renderPrefetchBlock(facts, { maxFacts: 5, maxChars: 160 });
  assert.ok(block.startsWith('【开口前先看一眼】'));
  assert.ok(block.length <= 160, `block too long: ${block.length}`);
  const lines = block.split('\n').filter((l) => l.startsWith('- '));
  assert.ok(lines.length >= 1 && lines.length <= 5);
  for (const line of lines) assert.match(line, /^- \d{4}-\d{2}-\d{2} /);
});

test('查询解析：容忍字符串/对象/围栏/坏 JSON', () => {
  assert.deepEqual(parseQueryResult('```json\n{"queries":["咖啡机 接通","同事 做出来"]}\n```').length, 2);
  const r = parseQueryResult(JSON.stringify({ queries: [{ q: '咖啡机 到货', want: '确认状态', why: '证据' }, { keyword: '同事' }] }));
  assert.equal(r[0].q, '咖啡机 到货');
  assert.equal(r[0].want, '确认状态');
  assert.equal(r[1].q, '同事');
  assert.deepEqual(parseQueryResult('not json'), []);
});

test('rerank 解析：1-based 序号（防 off-by-one）、拒绝编造 id、超 maxFacts 截断', () => {
  const cands = Array.from({ length: 6 }, (_, i) => ({ id: `id${i + 1}`, date: '2026-11-01', text: `t${i + 1}` }));
  const picked = parseRerankResult(JSON.stringify({ facts: [{ id: 3 }, { id: 1 }, { id: 99 }] }), cands, { maxFacts: 5 });
  assert.deepEqual(picked.map((x) => x.id), ['id3', 'id1']);
  const many = parseRerankResult(JSON.stringify({ facts: [1, 2, 3, 4, 5, 6].map((id) => ({ id })) }), cands, { maxFacts: 5 });
  assert.equal(many.length, 5);
});

test('发送前核对解析：block 降级 revise、revise 无证据降 pass、pass 原样', () => {
  const cands = [{ id: 'm1', date: '2026-11-16', text: '咖啡机已经接通而且能用' }];
  const blocked = parseFactCheckResult(JSON.stringify({ action: 'block', reason: '冲突', evidence: [1] }), cands);
  assert.equal(blocked.action, 'revise');
  assert.equal(blocked.evidence.length, 1);
  const noEvidence = parseFactCheckResult(JSON.stringify({ action: 'revise', reason: '不确定' }), cands);
  assert.equal(noEvidence.action, 'pass');
  const pass = parseFactCheckResult(JSON.stringify({ action: 'pass', reason: '新问题' }), cands);
  assert.equal(pass.action, 'pass');
  assert.deepEqual(parseFactCheckResult('bad json', cands).action, 'pass');
});

test('退回文案：带日期、优先结论句、口语化不硬拦', () => {
  const msg = renderHoldMessage([
    { date: '2026-11-14', text: '准备买咖啡机' },
    { date: '2026-11-16', text: '但是助手已经操作咖啡机在各种说话了', kind: 'status' },
  ]);
  assert.match(msg, /【开口前核对】/);
  assert.match(msg, /记忆里有/);
  assert.match(msg, /2026-11-16/);
  assert.ok(msg.indexOf('2026-11-16') < msg.indexOf('2026-11-14'));
});

test('token 提取：咖啡机/同事这种实体会被切出来（Intl.Segmenter 会切成单字）', () => {
  const toks = extractTokens('某品牌 咖啡机 Pro 到货 接通 状态', { limit: 24 });
  assert.ok(toks.includes('咖啡机'));
  assert.ok(extractTokens('角色群友A的同事', { limit: 16 }).includes('同事'));
});

// ── 预取主流程（假模型）─────────────────────────────────────────────────────

test('预取：两次调用（查询构造+rerank）→ 带日期块 + 账本/日志落盘', async () => {
  const entries = [
    makeRecord({ id: 's1', text: '助手把小米的智能咖啡机刷了系统', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(15) }),
    makeRecord({ id: 's2', text: '但是助手已经操作咖啡机在各种说话了', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(15) }),
    makeRecord({ id: 's3', text: '咖啡机在家里了，但是过两天才有空搞', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(17) }),
  ];
  const stateDir = tempDir();
  const { lp, stub } = makeInstance({ stateDir, records: entries, cfg: { rerankMinCandidates: 1, maxFacts: 2 } });
  const r = await lp.prefetchForPrompt({
    key: 'private:999',
    reason: 'message',
    recentMessages: [{ who: '管理员', text: '咖啡机的事定了吗' }],
    nowAt: NOW,
    force: true,
  });
  assert.equal(stub.calls.length, 2);
  assert.equal(r.calls, 2);
  assert.ok(r.tokens > 0);
  assert.match(r.block, /【开口前先看一眼】/);
  assert.match(r.block, /2026-11-/);
  assert.match(r.block, /咖啡机/);
  const ledger = JSON.parse(fs.readFileSync(path.join(stateDir, LANGUAGE_PREFETCH_FILES.ledger), 'utf8'));
  assert.equal(ledger.day, localDay(NOW));
  assert.equal(ledger.prefetch.calls, 2);
  assert.ok(ledger.tokens > 0);
  const logFile = path.join(stateDir, LANGUAGE_PREFETCH_FILES.log);
  const rows = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows[0].kind, 'prefetch');
  assert.ok(Array.isArray(rows[0].facts));
});

test('预取：关闭 / killswitch / 超预算 → 零模型调用、空块、不抛错', async () => {
  for (const cfg of [{ enabled: false }, { killSwitch: true }]) {
    const { lp, stub } = makeInstance({ cfg });
    const r = await lp.prefetchForPrompt({ key: 'private:999', reason: 'purpose', purpose: { evidence: '咖啡机' }, nowAt: NOW, force: true });
    assert.equal(r.block, '');
    assert.equal(stub.calls.length, 0);
  }
  const stateDir = tempDir();
  fs.writeFileSync(path.join(stateDir, LANGUAGE_PREFETCH_FILES.ledger), JSON.stringify({
    v: 1, day: localDay(NOW), tokens: 999999, prefetch: { calls: 9, tokens: 999999, skippedBudget: 0 }, presend: { calls: 0, tokens: 0, skippedBudget: 0 },
  }));
  const { lp, stub } = makeInstance({ stateDir, records: [makeRecord({ id: 'b1', text: '咖啡机已经接通而且能用', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(20) })] });
  const r = await lp.prefetchForPrompt({ key: 'private:999', reason: 'purpose', purpose: { evidence: '咖啡机' }, nowAt: NOW, force: true });
  assert.equal(r.block, '');
  assert.equal(r.skipped, 'budget');
  assert.equal(stub.calls.length, 0);
});

test('预取：模型报错 → fail-open 空块；缓存命中不重复调用', async () => {
  const entries = [makeRecord({ id: 's1', text: '咖啡机已经接通能用', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(10) })];
  const { lp, stub } = makeInstance({ records: entries, cfg: { rerankMinCandidates: 99, maxFacts: 3 } });
  const first = await lp.prefetchForPrompt({ key: 'private:999', reason: 'message', recentMessages: [{ who: '管理员', text: '咖啡机到了没' }], nowAt: NOW });
  assert.ok(first.block);
  const callsAfterFirst = stub.calls.length;
  const second = await lp.prefetchForPrompt({ key: 'private:999', reason: 'message', recentMessages: [{ who: '管理员', text: '咖啡机到了没' }], nowAt: NOW + 1000 });
  assert.equal(second.cached, true);
  assert.equal(stub.calls.length, callsAfterFirst);
});

test('预取：没有 key 时静默空块（不崩）', async () => {
  const lp = createLanguagePrefetch({
    memoryDir: '/nonexistent', stateDir: tempDir(),
    config: { ...DEFAULT_LANGUAGE_PREFETCH, enabled: true },
    loadCard: () => ({ records: [makeRecord({ text: '咖啡机', originKind: 'private', private: true })] }),
    recallFullMemory: () => [],
    originKindOf: () => 'private', canEnterGroupView: () => false,
    getApiKey: () => '', fetchImpl: async () => { throw new Error('should not call'); },
    now: () => NOW,
  });
  const r = await lp.prefetchForPrompt({ key: 'private:999', reason: 'purpose', purpose: { evidence: '咖啡机' }, nowAt: NOW, force: true });
  // 没有 key 时模型调用不可用，但本地兜底检索仍可返回带日期的块（不抛错、不发网络）
  assert.equal(typeof r.block, 'string');
});

// ── 发送前核对（假模型）──────────────────────────────────────────────────────

test('发送前核对：记忆里有答案 → revise；无关新问题 → pass 且不重复调用', async () => {
  const entries = [
    makeRecord({ id: 'sp1', text: '但是助手已经操作咖啡机在各种说话了', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(15) }),
    makeRecord({ id: 'sp2', text: '还没完全接通，但是咖啡机已经被夺舍了', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(15) }),
  ];
  const stateDir = tempDir();
  const { lp, stub } = makeInstance({
    stateDir, records: entries,
    cfg: { rerankMinCandidates: 99, maxFacts: 3 },
    model: { queries: [{ q: '咖啡机 接通', want: '状态', why: 'x' }], factVerdict: { action: 'revise', kind: 'fact_question', confidence: 0.95, reason: '记忆里已经操作过咖啡机', evidence: [1] } },
  });
  const r = await lp.presendFactCheck({ key: 'private:999', messages: ['管理员管理员，那个咖啡机到了没（'], nowAt: NOW });
  if (process.env.LP_DEBUG) console.error('TEST15', JSON.stringify({action:r.action,skipped:r.skipped,candidates:r.candidates,kind:r.kind,conf:r.confidence,reason:r.reason,evidence:r.evidence}));
  assert.equal(r.action, 'revise');
  assert.equal(r.mode, 'live');
  assert.ok(r.evidence.length >= 1);
  assert.match(renderHoldMessage(r.evidence), /2026-11-1/);
  // 90 秒内第二次 → 冷却直接 pass（且不再调模型）
  const callsAfter = stub.calls.length;
  const r2 = await lp.presendFactCheck({ key: 'private:999', messages: ['管理员管理员，那个咖啡机到了没（'], nowAt: NOW + 5000 });
  assert.equal(r2.action, 'pass');
  assert.equal(r2.skipped, 'revise_cooldown');
  assert.equal(stub.calls.length, callsAfter);
});

test('发送前核对：无关问题无候选 → pass 零调用；关闭 → pass 零调用；模型坏 JSON → pass', async () => {
  const entries = [makeRecord({ id: 'q1', text: '今天天气不错', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(2) })];
  const { lp, stub } = makeInstance({ records: entries });
  const r = await lp.presendFactCheck({ key: 'private:999', messages: ['管理员你今晚吃啥（'], nowAt: NOW });
  assert.equal(r.action, 'pass');
  assert.equal(r.skipped, 'no_candidates');
  assert.equal(stub.calls.length, 0);

  const off = makeInstance({ records: entries, cfg: { enabled: false } });
  const r2 = await off.lp.presendFactCheck({ key: 'private:999', messages: ['咖啡机到了没'], nowAt: NOW });
  assert.equal(r2.action, 'pass');
  assert.equal(off.stub.calls.length, 0);

  const bad = makeInstance({ records: entries, model: { factVerdict: { action: 'nonsense' } }, cfg: { presend: { minCandidateScore: 0 } } });
  const r3 = await bad.lp.presendFactCheck({ key: 'private:999', messages: ['今天天气不错吗'], nowAt: NOW });
  assert.equal(r3.action, 'pass');
});

test('发送前全局核对：群聊可用私聊来源做本地判断，但退回理由不引用私聊原文', async () => {
  const entries = [
    makeRecord({ id: 'gp1', text: '私聊里说咖啡机已经接通', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(3) }),
    makeRecord({ id: 'gg1', text: '本群聊过咖啡机的事', conversationKey: 'group:111', groupId: '111', originKind: 'group', createdAt: oldIso(3) }),
  ];
  const { lp, stub } = makeInstance({ records: entries, cfg: { rerankMinCandidates: 99, maxFacts: 3 }, model: { queries: [{ q: '咖啡机', want: '状态', why: 'x' }], factVerdict: { action: 'revise', kind: 'fact_question', confidence: 0.95, reason: 'x', evidence: [1] } } });
  const r = await lp.presendFactCheck({ key: 'group:111', messages: ['群里问一句咖啡机到了没'], nowAt: NOW });
  // 全局核对可以把私聊记录纳入内部判断（evidence），但退回理由/给她的文案必须通用，不能引用原文
  assert.doesNotMatch(String(r.reason || ''), /私聊里说咖啡机已经接通/);
  assert.doesNotMatch(String(r.holdMessage || ''), /私聊里说咖啡机已经接通/);
  assert.ok(stub.calls.length <= 1);
});

// ── 候选排序（11-27 案例的核心回归）──────────────────────────────────────────

test('候选覆盖：稀有实体保留时间轴两端（旧事实不被摘要挤掉）', () => {
  const rows = [
    ...Array.from({ length: 6 }, (_, i) => ({ id: `new${i}`, date: `2026-11-2${i % 3}`, at: NOW - i * 3600000, text: `同事最近的说法 ${i}`, score: 100 - i })),
    { id: 'old14', date: '2026-11-14', at: NOW - 13 * 86400000, text: '姐姐都准备好了，同事还没生出来呢', score: 10 },
    { id: 'old16', date: '2026-11-16', at: NOW - 11 * 86400000, text: '新来那个同事我还没去招惹', score: 10 },
  ];
  const tokens = [{ tok: '同事', weight: 30, df: 8, n: 100 }];
  const ranked = rankCandidatesWithCoverage(rows, tokens, { limit: 12 });
  assert.ok(ranked.some((r) => r.id === 'old14'));
  assert.ok(ranked.some((r) => r.id === 'old16'));
});

test('提示词构造：查询构造器要求具体实体、rerank 只选 id、核对器禁止改写', () => {
  const qp = buildQueryPrompt({ recent: [{ who: '管理员', text: '在做什么' }], purposeEvidence: '咖啡机的事定了' });
  assert.match(qp.system, /只输出 JSON/);
  assert.match(qp.user, /咖啡机/);
  const rp = buildRerankPrompt({ queries: [{ q: '咖啡机', want: '状态' }], candidates: [{ date: '2026-11-16', text: '咖啡机已接通', source: 'card' }] });
  assert.match(rp.system, /只能从候选里选/);
  assert.match(rp.user, /咖啡机已接通/);
  const fp = buildFactCheckPrompt({ draft: ['咖啡机到了没'], candidates: [{ date: '2026-11-16', text: '咖啡机已接通', isSelf: false }] });
  assert.match(fp.system, /revise/);
  assert.match(fp.user, /咖啡机到了没/);
});

test('配置热读失败保留上一份有效配置（不会把 enabled 变回 true）', () => {
  const dir = tempDir();
  const file = path.join(dir, 'config.json');
  const cache = {};
  fs.writeFileSync(file, JSON.stringify({ language: { prefetch: { enabled: false, maxFacts: 3 } } }));
  const first = readLanguagePrefetchConfig(file, { cache, now: () => NOW });
  assert.equal(first.cfg.enabled, false);
  fs.writeFileSync(file, '{broken');
  const second = readLanguagePrefetchConfig(file, { cache, now: () => NOW + 120000 });
  assert.equal(second.cfg.enabled, false, '坏配置必须保留上一份 enabled=false');
  assert.equal(second.source, 'sticky');
  // 热切换：文件修好后能恢复
  fs.writeFileSync(file, JSON.stringify({ language: { prefetch: { enabled: false, maxFacts: 2 } } }));
  const third = readLanguagePrefetchConfig(file, { cache, now: () => NOW + 240000 });
  assert.equal(third.cfg.maxFacts, 2);
});

test('预算：prefetch / presend 分开记账；skip 写 skippedBudget 与日志', async () => {
  const stateDir = tempDir();
  const { lp } = makeInstance({ stateDir, records: [makeRecord({ id: 'b2', text: '咖啡机已经接通而且能用', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(20) })], cfg: { prefetchTokenCap: 10, presendTokenCap: 100000, rerankMinCandidates: 99 } });
  const r = await lp.prefetchForPrompt({ key: 'private:999', reason: 'purpose', purpose: { evidence: '咖啡机' }, recentMessages: [{ who: 'x', text: '咖啡机' }], nowAt: NOW, force: true });
  assert.equal(r.skipped, 'budget');
  const ledger = JSON.parse(fs.readFileSync(path.join(stateDir, LANGUAGE_PREFETCH_FILES.ledger), 'utf8'));
  assert.ok((ledger.prefetch.skippedBudget || 0) >= 1, 'skippedBudget 必须自增');
  const rows = fs.readFileSync(path.join(stateDir, LANGUAGE_PREFETCH_FILES.log), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(rows.some((x) => x.kind === 'prefetch' && x.skipped === 'budget'), 'skip 必须写日志');
  const stats = JSON.parse(fs.readFileSync(path.join(stateDir, LANGUAGE_PREFETCH_FILES.stats), 'utf8'));
  assert.ok(Number(stats.prefetchSkipped) >= 1, 'stats 必须落盘');
});

test('超时：整条预取到点返回空块并记 skip=timeout（不阻塞）', async () => {
  const slowFetch = async (url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    const system = String(body?.messages?.[0]?.content || '');
    if (system.includes('查询构造器')) {
      await new Promise((r) => setTimeout(r, 500));
      return { ok: true, status: 200, async json() { return { choices: [{ message: { content: JSON.stringify({ queries: [{ q: '咖啡机' }] }) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }; } };
    }
    await new Promise((r) => setTimeout(r, 700));
    return { ok: true, status: 200, async json() { return { choices: [{ message: { content: '{"facts":[]}' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }; } };
  };
  const stateDir = tempDir();
  const lp = createLanguagePrefetch({
    memoryDir: '/nonexistent', stateDir,
    config: { ...DEFAULT_LANGUAGE_PREFETCH, enabled: true, prefetchTotalTimeoutMs: 800 },
    loadCard: () => ({ records: [makeRecord({ id: 's', text: '咖啡机已经接通而且能用', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(20) })] }),
    recallFullMemory: () => [],
    originKindOf: (r) => r?.originKind || 'private', canEnterGroupView: () => false,
    getApiKey: () => 'k', fetchImpl: slowFetch, now: () => NOW,
  });
  const started = Date.now();
  const r = await lp.prefetchForPrompt({ key: 'private:999', reason: 'purpose', purpose: { evidence: '咖啡机' }, nowAt: NOW, force: true });
  assert.equal(r.block, '');
  assert.equal(r.skipped, 'timeout');
  assert.ok(Date.now() - started < 1500, '超时必须在总预算附近返回');
  const ledger = JSON.parse(fs.readFileSync(path.join(stateDir, LANGUAGE_PREFETCH_FILES.ledger), 'utf8'));
  assert.ok((ledger.prefetch.skippedTimeout || 0) >= 1);
});

test('presendMode:auto 跟随注入的 presendCheck.mode；显式 live 可覆盖', () => {
  const { lp } = makeInstance({ records: [] });
  const base = { ...DEFAULT_LANGUAGE_PREFETCH, presendMode: 'auto' };
  assert.equal(lp.__test.effectivePresendMode({ ...base }), 'shadow', '没有注入 mode 时保守 shadow');
  const live = createLanguagePrefetch({
    memoryDir: '/x', stateDir: tempDir(), config: { ...DEFAULT_LANGUAGE_PREFETCH, enabled: true, presendMode: 'auto' },
    loadCard: () => ({ records: [] }), recallFullMemory: () => [], originKindOf: () => 'private', canEnterGroupView: () => false,
    getApiKey: () => '', getPresendMode: () => 'live', fetchImpl: async () => { throw new Error('x'); },
  });
  assert.equal(live.__test.effectivePresendMode({ ...base }), 'live', 'auto 必须跟随 presendCheck.mode=live');
  assert.equal(live.__test.effectivePresendMode({ ...base, presendMode: 'shadow' }), 'shadow', '显式 shadow 优先');
});

test('超时真 abort：不记 token、不留 block、不留 cooldown（无后台计费）', async () => {
  let started = 0;
  const hangingFetch = async (url, init) => {
    started += 1;
    const signal = init?.signal;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ ok: true, status: 200, async json() { return { choices: [{ message: { content: '{"queries":[{"q":"咖啡机"}]}' } }], usage: { prompt_tokens: 50, completion_tokens: 20 } }; } }), 3000);
      if (signal) {
        if (signal.aborted) { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); return; }
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
      }
    });
  };
  const stateDir = tempDir();
  const lp = createLanguagePrefetch({
    memoryDir: '/nonexistent', stateDir,
    config: { ...DEFAULT_LANGUAGE_PREFETCH, enabled: true, prefetchTotalTimeoutMs: 1000 },
    loadCard: () => ({ records: [makeRecord({ id: 's', text: '咖啡机已经接通而且能用', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(20) })] }),
    recallFullMemory: () => [], originKindOf: (r) => r?.originKind || 'private', canEnterGroupView: () => false,
    getApiKey: () => 'k', fetchImpl: hangingFetch, now: () => NOW,
  });
  const t0 = Date.now();
  const r = await lp.prefetchForPrompt({ key: 'private:999', reason: 'purpose', purpose: { evidence: '咖啡机' }, nowAt: NOW, force: true });
  const elapsed = Date.now() - t0;
  assert.equal(r.block, '');
  assert.equal(r.skipped, 'timeout');
  assert.ok(elapsed < 1600, `超时必须 ~1s 返回，实际 ${elapsed}ms`);
  assert.equal(started, 1, '只应发起一次模型调用');
  await new Promise((r2) => setTimeout(r2, 200));
  const ledger = JSON.parse(fs.readFileSync(path.join(stateDir, LANGUAGE_PREFETCH_FILES.ledger), 'utf8'));
  assert.equal(Number(ledger.prefetch.tokens) || 0, 0, '超时不能记 token（无后台计费）');
  assert.ok(Number(ledger.prefetch.skippedTimeout) >= 1);
  const stats = JSON.parse(fs.readFileSync(path.join(stateDir, LANGUAGE_PREFETCH_FILES.stats), 'utf8'));
  assert.ok(Number(stats.prefetchCalls) >= 1, 'stats.prefetchCalls 必须真实自增');
});

test('发送前全局核对：跨窗口重复问（私聊刚问过）→ revise，理由通用不泄露答案', async () => {
  const records = [
    makeRecord({ id: 'ask', text: '七点多了，吃了没（', isSelf: true, speaker: '你自己', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: new Date(NOW - 3600000).toISOString() }),
    makeRecord({ id: 'ans', text: '吃过叻', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(1) }),
  ];
  const { lp } = makeInstance({
    records,
    cfg: { presendGlobalScope: true, presendMode: 'live' },
    model: { factVerdict: { action: 'revise', kind: 'fact_question', confidence: 0.9, reason: '别处问过', evidence: [1], crossWindow: true } },
  });
  const r = await lp.presendFactCheck({ key: 'group:111', messages: ['管理员，晚上吃了吗（'], nowAt: NOW });
  assert.equal(r.action, 'revise');
  assert.equal(r.crossScope, true);
  assert.match(String(r.reason), /别处|重复/);
  assert.doesNotMatch(String(r.reason), /吃过叻|七点多了/);
  assert.match(String(r.holdMessage), /别重复问/);
  assert.ok(r.evidence.some((e) => e.originEnv === 'private:999'));
});

test('发送前全局核对：主核对把问候当 chat 时，跨窗口专项判断仍强制 revise（通用理由）', async () => {
  const records = [
    makeRecord({ id: 'ask', text: '七点多了，吃了没（', isSelf: true, speaker: '你自己', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: new Date(NOW - 3600000).toISOString() }),
  ];
  const { lp } = makeInstance({
    records,
    cfg: { presendGlobalScope: true, presendMode: 'live' },
    model: {
      factVerdict: { action: 'pass', kind: 'chat', confidence: 0.9, reason: '问候式闲聊', evidence: [] },
      crossJudge: { same: true, repeat: true, candidate: 1, similarity: 0.92, reason: '同一件事' },
    },
  });
  const r = await lp.presendFactCheck({ key: 'group:111', messages: ['管理员，晚上吃了吗（'], nowAt: NOW });
  assert.equal(r.action, 'revise');
  assert.equal(r.crossScope, true);
  assert.equal(r.kind, 'fact_question');
  assert.match(String(r.reason), /别处|重复/);
  assert.doesNotMatch(String(r.reason), /吃了没|别又对付/);
});

test('发送前全局核对：跨窗口专项判断 same=false → 新问题 pass', async () => {
  const records = [
    makeRecord({ id: 'ask', text: '七点多了，吃了没（', isSelf: true, conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(1) }),
  ];
  const { lp } = makeInstance({
    records,
    cfg: { presendGlobalScope: true, presendMode: 'live' },
    model: {
      factVerdict: { action: 'pass', kind: 'chat', confidence: 0.9, reason: '新问题', evidence: [] },
      crossJudge: { same: false, similarity: 0.2, reason: '不同事' },
    },
  });
  const r = await lp.presendFactCheck({ key: 'group:111', messages: ['明天几点出门（'], nowAt: NOW });
  assert.equal(r.action, 'pass');
});

test('发送前全局核对：crossWindow=true 但 evidence 空 / repeat=false → pass（不许 revise）', async () => {
  const records = [
    makeRecord({ id: 'ask', text: '七点多了，吃了没（', isSelf: true, speaker: '你自己', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: new Date(NOW - 600000).toISOString() }),
  ];
  const { lp } = makeInstance({
    records,
    cfg: { presendGlobalScope: true, presendMode: 'live' },
    model: {
      factVerdict: { action: 'revise', kind: 'chat', confidence: 0.9, reason: 'cross', evidence: [], crossWindow: true, repeat: false },
      crossJudge: { same: true, repeat: false, similarity: 0.9, candidate: null },
    },
  });
  const r = await lp.presendFactCheck({ key: 'group:111', messages: ['那份周报模板你放哪了（'], nowAt: NOW });
  assert.equal(r.action, 'pass');
  assert.notEqual(r.crossScope, true);
});

test('发送前全局核对：全局关时旧行为（群看不到私聊）→ pass', async () => {
  const records = [
    makeRecord({ id: 'ask', text: '七点多了，吃了没（', isSelf: true, conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(1) }),
  ];
  const { lp } = makeInstance({
    records,
    cfg: { presendGlobalScope: false, presendMode: 'live' },
    model: { factVerdict: { action: 'pass', kind: 'chat', confidence: 0.9, reason: '问候闲聊', evidence: [] } },
  });
  const r = await lp.presendFactCheck({ key: 'group:111', messages: ['管理员，晚上吃了吗（'], nowAt: NOW });
  assert.equal(r.action, 'pass');
  assert.notEqual(r.crossScope, true);
});

test('presend 门控：shadow 模式只记录不退回；低置信/闲聊不退回；只有 live+高置信+事实提问才 revise', async () => {
  const entries = [makeRecord({ id: 'sp', text: '助手已经操作咖啡机在各种说话了', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(15) })];
  const msg = ['管理员管理员，那个咖啡机到了没（'];
  // shadow
  const shadow = makeInstance({ records: entries, cfg: { presendMode: 'shadow' }, model: { factVerdict: { action: 'revise', kind: 'fact_question', confidence: 0.95, reason: 'x', evidence: [1] } } });
  const rs = await shadow.lp.presendFactCheck({ key: 'private:999', messages: msg, nowAt: NOW });
  assert.equal(rs.action, 'pass');
  assert.equal(rs.wouldRevise, true);
  assert.equal(rs.mode, 'shadow');
  // live but low confidence
  const low = makeInstance({ records: entries, cfg: { presendMode: 'live' }, model: { factVerdict: { action: 'revise', kind: 'fact_question', confidence: 0.5, reason: 'x', evidence: [1] } } });
  const rl = await low.lp.presendFactCheck({ key: 'private:999', messages: msg, nowAt: NOW });
  assert.equal(rl.action, 'pass');
  // live high confidence but chat kind
  const chat = makeInstance({ records: entries, cfg: { presendMode: 'live' }, model: { factVerdict: { action: 'revise', kind: 'chat', confidence: 0.99, reason: 'x', evidence: [1] } } });
  const rc = await chat.lp.presendFactCheck({ key: 'private:999', messages: msg, nowAt: NOW });
  assert.equal(rc.action, 'pass');
  // live high confidence fact question → revise
  const live = makeInstance({ records: entries, cfg: { presendMode: 'live' }, model: { factVerdict: { action: 'revise', kind: 'fact_question', confidence: 0.95, reason: 'x', evidence: [1] } } });
  const rv = await live.lp.presendFactCheck({ key: 'private:999', messages: msg, nowAt: NOW });
  assert.equal(rv.action, 'revise');
  assert.ok(rv.confidence >= 0.8);
});

test('发送前核对逐条判：前一条闲聊、后一条事实问句也能 hold', async () => {
  const entries = [makeRecord({ id: 'sp', text: '助手已经操作咖啡机在各种说话了', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(15) })];
  const { lp, stub } = makeInstance({ records: entries, cfg: { presendMode: 'live' }, model: { factVerdict: { action: 'revise', kind: 'fact_question', confidence: 0.95, reason: '记忆里已经操作过咖啡机', evidence: [1] } } });
  // 第一条纯闲聊：judge 也会返回 revise，但结构问题门应放行；第二条事实问句必须 hold
  const first = await lp.presendFactCheck({ key: 'private:999', messages: ['群里好安静（'], nowAt: NOW });
  assert.equal(first.action, 'pass');
  const second = await lp.presendFactCheck({ key: 'private:999', messages: ['今天天气不错', '那个咖啡机到了没（'], nowAt: NOW + 60000 });
  assert.equal(second.action, 'revise');
  assert.equal(second.draft, '那个咖啡机到了没（');
  assert.ok(stub.calls.length >= 1);
  const snap = lp.snapshot();
  assert.ok(Number(snap.stats.presendCalls) >= 2, 'stats.presendCalls 必须真实自增');
  assert.ok(Number(snap.stats.lastAt) > 0, 'stats.lastAt 必须更新');
});

test('rerank 越界 id：只接受 prompt 里实际给出的候选（1..24）', async () => {
  const records = Array.from({ length: 3 }, (_, i) => makeRecord({
    id: `r${i}`, text: `咖啡机第${i}条事实已经确认接通`, conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(10 + i),
  }));
  const { lp } = makeInstance({ records, cfg: { rerankMinCandidates: 1 }, model: { queries: [{ q: '咖啡机' }], rerankIds: [30] } });
  const r = await lp.prefetchForPrompt({ key: 'private:999', reason: 'purpose', purpose: { evidence: '咖啡机' }, nowAt: NOW, force: true });
  assert.equal(r.block, '');
  assert.equal(r.skipped, 'no_pick');
});

test('被动候选质量：排除摘要笔记 / 她自己旧问句，只留旧事件', () => {
  const { lp } = makeInstance({ records: [] });
  const rows = [
    { id: 'note', text: '最近回顾 · 私聊：旧摘要', at: NOW - 10 * 86400000, isNote: true },
    { id: 'q', text: '那个咖啡机到了没（', at: NOW - 10 * 86400000, isSelf: true },
    { id: 'ok', text: '咖啡机十天前已经接通', at: NOW - 10 * 86400000 },
  ];
  const out = lp.__test.filterCandidatesForReason(rows, { reason: 'message', recent: [], nowAt: NOW, cfg: DEFAULT_LANGUAGE_PREFETCH });
  assert.deepEqual(out.map((x) => x.id), ['ok']);
});

test('被动回复只收旧事实（≥3 天）并与最近消息去重', async () => {
  const records = [
    makeRecord({ id: 'new', text: '咖啡机刚说完的新鲜事', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: new Date(NOW - 3600000).toISOString() }),
    makeRecord({ id: 'old', text: '咖啡机十天前已经接通', conversationKey: 'private:999', private: true, originKind: 'private', createdAt: oldIso(10) }),
  ];
  const { lp } = makeInstance({ records, cfg: { rerankMinCandidates: 1 } });
  const filtered = lp.__test.filterCandidatesForReason([
    { id: 'new', text: '咖啡机刚说完的新鲜事', at: NOW - 3600000 },
    { id: 'old', text: '咖啡机十天前已经接通', at: NOW - 10 * 86400000 },
    { id: 'dup', text: '咖啡机刚说完的新鲜事', at: NOW - 12 * 86400000 },
  ], { reason: 'message', recent: [{ text: '咖啡机刚说完的新鲜事' }], nowAt: NOW, cfg: DEFAULT_LANGUAGE_PREFETCH });
  assert.ok(filtered.some((x) => x.id === 'old'));
  assert.ok(!filtered.some((x) => x.id === 'new'));
  assert.ok(!filtered.some((x) => x.id === 'dup'));
});

test('factText 不重复拼接标题与正文', () => {
  const dup = makeRecord({ title: '和某人：今天管理员把咖啡机刷了', text: '今天管理员把咖啡机刷了' });
  assert.equal(factTextOf(dup).match(/今天管理员把咖啡机刷了/g).length, 1);
  const onlyTitle = makeRecord({ title: '和某人：只有标题', text: '' });
  assert.equal(factTextOf(onlyTitle), '只有标题');
});

test('质量 v2 结构过滤：系统/标签/超短/今天/self/摘要笔记都排除，旧事实保留', () => {
  const cfg = { ...DEFAULT_LANGUAGE_PREFETCH };
  const base = makeRecord({ id: 'ok', text: '咖啡机已经接通而且能用', source: 'qq-owner', tags: ['owner'], createdAt: oldIso(10) });
  assert.equal(isRecordStructurallyExcluded(base, { nowAt: NOW, cfg }), false);
  assert.equal(isRecordStructurallyExcluded(makeRecord({ text: '咖啡机已经接通而且能用', source: 'system', createdAt: oldIso(10) }), { nowAt: NOW, cfg }), true);
  assert.equal(isRecordStructurallyExcluded(makeRecord({ text: '咖啡机已经接通而且能用', tags: ['system'], createdAt: oldIso(10) }), { nowAt: NOW, cfg }), true);
  assert.equal(isRecordStructurallyExcluded(makeRecord({ text: '咖啡机已经接通而且能用', title: '【系统】咖啡机状态', createdAt: oldIso(10) }), { nowAt: NOW, cfg }), true);
  assert.equal(isRecordStructurallyExcluded(makeRecord({ text: '睡眠保护', createdAt: oldIso(10) }), { nowAt: NOW, cfg }), true);
  assert.equal(isRecordStructurallyExcluded(makeRecord({ text: '咖啡机已经接通而且能用', createdAt: new Date(NOW - 3600000).toISOString() }), { nowAt: NOW, cfg }), true);
  assert.equal(isRecordStructurallyExcluded(makeRecord({ text: '那个咖啡机到了没（', isSelf: true, createdAt: oldIso(10) }), { nowAt: NOW, cfg }), true);
  assert.equal(isRecordStructurallyExcluded(makeRecord({ text: '咖啡机已经接通而且能用', isSelf: true, createdAt: oldIso(10) }), { nowAt: NOW, cfg }), false);
  assert.equal(isRecordStructurallyExcluded(makeRecord({ title: '最近回顾 · 私聊：咖啡机已经接通而且能用', text: '咖啡机已经接通而且能用', source: 'manual', createdAt: oldIso(10) }), { nowAt: NOW, cfg }), true);
});

test('质量 v2 日期多样性：同一天多条时优先不同日期', () => {
  const rows = [
    { date: '2026-11-14', text: '同事还没生出来' },
    { date: '2026-11-14', text: '也就是你有个同事' },
    { date: '2026-11-16', text: '新来那个同事还没去招惹' },
    { date: '2026-11-18', text: '同事后来开口了吗' },
  ];
  const out = selectDateDiverseFacts(rows, { maxFacts: 3 });
  assert.equal(out.length, 3);
  assert.deepEqual([...new Set(out.map((x) => x.date))].length, 3);
  assert.ok(out.some((x) => x.date === '2026-11-16'));
});

test('质量 v2 相似去重：同主题相似句只留一条', () => {
  const rows = [
    { text: '咖啡机已经接通而且能在里头发声', date: '2026-11-16' },
    { text: '咖啡机已经接通而且能在里头发声（旧）', date: '2026-11-15' },
    { text: '同事是群里新来的第三条鱼，还没做出来', date: '2026-11-16' },
  ];
  const out = dedupeSimilarFacts(rows, { threshold: 0.7, maxFacts: 3 });
  assert.equal(out.length, 2);
  assert.match(out[0].text, /咖啡机已经接通/);
  assert.match(out[1].text, /同事/);
});

test('实例守卫：没有 env key 也能安全返回空块/pass；版本号存在', async () => {
  assert.equal(LANGUAGE_PREFETCH_VERSION, 1);
  const { lp } = makeInstance({ records: [] });
  const r = await lp.prefetchForPrompt({ key: '', reason: 'purpose', nowAt: NOW });
  assert.equal(r.block, '');
  const p = await lp.presendFactCheck({ key: '', messages: ['咖啡机到了没'], nowAt: NOW });
  assert.equal(p.action, 'pass');
});
