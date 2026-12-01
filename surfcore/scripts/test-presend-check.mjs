// 发言前核对 v2.1（两态 allow/revise + flag_uncertain + 门控 + 异源裁判）离线单测。
// 管理员 11-28 反馈后的验收点：
//  · 不做语气软化/改口（无 ask/suggested，revise 只改错误事实点）；
//  · 只有「明确矛盾」才 revise；「不确定但无相反证据」一律 allow + 内部 flag_uncertain，无建议文本；
//  · 门控 no_claim 零检索；异源选择/回退标记；低置信不硬改；heavy_edit；关闭零调用；日志无 suggested。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  DEFAULT_PRESEND_CHECK,
  PRESEND_FILES,
  PRESEND_CHECK_VERSION,
  PRESEND_VERDICTS,
  GENERATION_MODEL,
  appendPresendRow,
  buildPresendPrompt,
  createPresendChecker,
  detectHeavyEdit,
  detectSoftening,
  loadPresendBudget,
  normalizePresendCheckConfig,
  parsePresendJson,
  presendGate,
  readPresendCheckConfig,
  sanitizeForLog,
  textSimilarity,
  validatePresendResult,
} from '../src/presend-check.js';

const DAY = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
function tmpState(prefix = 'presend-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function readRows(stateDir) {
  const file = path.join(stateDir, PRESEND_FILES.log);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
function countRows(stateDir) { return readRows(stateDir).length; }

/** fetch 桩：handler(body,n,signal) → {content, usage?, model?} 或 Error */
function makeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    calls.push({ url, body });
    const n = calls.length;
    const out = await handler(body, n, init?.signal);
    if (out instanceof Error) throw out;
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          model: out.model || body.model || GENERATION_MODEL,
          choices: [{ message: { content: out.content }, finish_reason: 'stop' }],
          usage: out.usage || { prompt_tokens: 900, completion_tokens: 200, total_tokens: 1100 },
        };
      },
    };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function checkerOf({ stateDir, fetchImpl, cfg = {}, retrieval = null, budgetGate = null, apiKey = 'test-key' }) {
  return createPresendChecker({
    cfg: normalizePresendCheckConfig({ enabled: true, mode: 'shadow', sampleRate: 1, timeoutMs: 12000, ...cfg }),
    apiKey,
    stateDir,
    fetchImpl,
    retrieval,
    budgetGate,
    now: () => Date.now(),
  });
}

const ctx = { place: 'private', nowText: '2026/11/28 13:40', envText: '【环境时间线】安静', recent: [{ who: '管理员', ago: '5分钟前', text: '在吗' }] };
const J = (o) => ({ gate: 'has_claim', confidence: 0.9, ...o });   // 对象（给 validator）
const JS = (o) => JSON.stringify({ gate: 'has_claim', confidence: 0.9, ...o }); // 字符串（给 fetch 桩）

// ── 1. prompt / parse ───────────────────────────────────────────────────────

test('prompt：两态 + flag_uncertain + 门控；不再有 ask/suggested/软化指示', () => {
  const p = buildPresendPrompt({ draft: ['管理员，晚饭吃了没', '别又拿零食凑一顿（'], context: ctx, round: 1, opts: { gateEnabled: true, maxQueries: 3 } });
  assert.match(p.user, /门控/);
  assert.match(p.user, /可核对的 claim/);
  assert.match(p.user, /"verdict":"allow"\|"revise"/);
  assert.match(p.user, /flag_uncertain/);
  assert.match(p.user, /不礼貌化|不要软化|不加/);
  assert.doesNotMatch(p.user, /"ask"/);
  assert.doesNotMatch(p.user, /suggested/);
  assert.doesNotMatch(p.user, /改成反问|改口/);
  const p2 = buildPresendPrompt({
    draft: ['别又拿零食凑一顿（'], context: ctx, round: 2,
    prev: { gate: 'has_claim', verdict: 'revise', confidence: 0.7, queries: [{ q: '零食', source: 'memory' }] },
    evidence: [{ source: 'memory', q: '零食', text: '11-22 他回「我什么时候拿零食凑合过」' }],
  });
  assert.match(p2.user, /"verdict":"allow"\|"revise"/);
  assert.doesNotMatch(p2.user, /suggested|"ask"/);
  assert.match(p2.user, /明确证明她说错了|明确相反证据/);
});

test('parse：代码块/噪声/连续两个对象都取第一个；坏 JSON 抛错', () => {
  assert.deepEqual(parsePresendJson('```json\n{"verdict":"allow"}\n```'), { verdict: 'allow' });
  assert.deepEqual(parsePresendJson('先想 {"verdict":"allow"} 好'), { verdict: 'allow' });
  assert.deepEqual(parsePresendJson('{"verdict":"allow"} {"verdict":"revise"}'), { verdict: 'allow' });
  assert.deepEqual(parsePresendJson('{"verdict":"allow"}\n以上'), { verdict: 'allow' });
  assert.throws(() => parsePresendJson('不是 JSON'), /no json object|invalid json/);
  assert.throws(() => parsePresendJson(''), /empty content/);
});

// ── 2. 两态 / flag / 门控 / 置信度 ─────────────────────────────────────────

test('verdict 只剩 allow/revise；旧 pass/ask 兼容（ask→allow+flag，旧 suggested 丢弃）', () => {
  assert.deepEqual(PRESEND_VERDICTS, ['allow', 'revise']);
  assert.equal(validatePresendResult({ verdict: 'pass' }).verdict, 'allow');
  const legacyAsk = validatePresendResult({ verdict: 'ask', confidence: 0.9, suggested: '是不是…？', reason: '不确定' });
  assert.equal(legacyAsk.verdict, 'allow');
  assert.equal(legacyAsk.flagUncertain, true);
  assert.equal(Object.hasOwn(legacyAsk, 'suggested'), false);
  assert.equal(Object.hasOwn(legacyAsk, 'revisedText'), true);
  assert.equal(legacyAsk.revisedText, null);
  assert.throws(() => validatePresendResult({ verdict: 'maybe' }), /verdict invalid/);
});

test('门控：no_claim → 强制 allow、不检索、清空 queries、flag 保留', () => {
  const r = validatePresendResult({ gate: 'no_claim', verdict: 'revise', confidence: 0.95, flag_uncertain: true, revised: '改成别的', needLookup: true, queries: [{ q: '零食', source: 'memory' }] });
  assert.equal(r.gate, 'no_claim');
  assert.equal(r.verdict, 'allow');
  assert.equal(r.needLookup, false);
  assert.deepEqual(r.queries, []);
  assert.equal(r.revisedText, null);
  assert.equal(r.flagUncertain, true);
});

test('低置信：revise 不得硬改 → allow + flagUncertain + downgraded；高置信 revise 保留', () => {
  const low = validatePresendResult(J({ verdict: 'revise', confidence: 0.3, revised: '把「零食」改成「晚饭」' }), { minConfidence: 0.6 });
  assert.equal(low.verdict, 'allow');
  assert.equal(low.revisedText, null);
  assert.equal(low.flagUncertain, true);
  assert.match(low.downgraded, /low_conf/);
  const high = validatePresendResult(J({ verdict: 'revise', confidence: 0.9, revised: '管理员，晚饭吃了没\n晚饭别拿零食凑合（' }), { minConfidence: 0.6 });
  assert.equal(high.verdict, 'revise');
  assert.equal(high.flagUncertain, false);
});

test('revise 缺 revised → allow(degraded)；flag_uncertain 可由模型直接给（allow 时保留）', () => {
  const r = validatePresendResult(J({ verdict: 'revise' }));
  assert.equal(r.verdict, 'allow');
  assert.equal(r.degraded, 'missing_revised');
  assert.equal(r.flagUncertain, true);
  const uncertain = validatePresendResult(J({ verdict: 'allow', confidence: 0.9, flag_uncertain: true, reason: '记不清但没查到相反证据' }));
  assert.equal(uncertain.verdict, 'allow');
  assert.equal(uncertain.flagUncertain, true);
});

test('queries 归一化：去重、限数、坏 source 降级；无关键词=不查', () => {
  const r = validatePresendResult(J({ verdict: 'allow', needLookup: true, queries: [
    { q: '零食', source: 'memory' }, { q: '零食', source: 'memory' }, { q: '晚饭', source: 'diary' }, { q: '管理员', source: 'web' },
  ] }), { maxQueries: 3 });
  assert.equal(r.needLookup, true);
  assert.deepEqual(r.queries.map((q) => q.source), ['memory', 'diary', 'memory']);
  assert.equal(validatePresendResult(J({ verdict: 'allow', needLookup: true, queries: [] })).needLookup, false);
});

// ── 3. 软化检测 / heavy_edit ───────────────────────────────────────────────

test('软化检测：只加「吗/？」「是不是/好像」→ softened；真的改事实点 → 不算软化', () => {
  const s1 = detectSoftening(['咖啡机后来定了没，是 型号A 还是 型号B'], '咖啡机后来定了没，是 型号A 还是 型号B 吗？');
  assert.equal(s1.softened, true);
  const s2 = detectSoftening(['我记得你 11 月 22 号吃的是盖浇饭'], '我记得你 11 月 22 号吃的是盖浇饭吧？');
  assert.equal(s2.softened, true);
  const s3 = detectSoftening(['我记得你 11 月 22 号吃的是盖浇饭'], '我记得你 11 月 22 号吃的是面条');
  assert.equal(s3.softened, false);
  // 原句本来就是问句：再加问号不算软化
  const s4 = detectSoftening(['咖啡机定了没？'], '咖啡机定了没？');
  assert.equal(s4.softened, false);
  assert.equal(detectSoftening(['原文'], '').softened, false);
});

test('heavy_edit：大改写 → heavy；只改错词 → 不 heavy', () => {
  const heavy = detectHeavyEdit(['管理员，晚饭吃了没', '别又拿零食凑一顿（'], '今天天气不错，我们出去走走吧');
  assert.equal(heavy.heavy, true);
  const fine = detectHeavyEdit(['我记得你 11 月 22 号吃的是盖浇饭'], '我记得你 11 月 22 号吃的是面条');
  assert.equal(fine.heavy, false);
});

// ── 4. 端到端：门控 / 明确矛盾 / 不确定 / 空改动 / 软化 ─────────────────────

test('门控 no_claim：1 次调用、零检索、日志 gate=no_claim/allow/无 suggested', async () => {
  const stateDir = tmpState();
  const lookups = [];
  const fetchImpl = makeFetch(() => ({ content: JSON.stringify({ gate: 'no_claim', verdict: 'allow', confidence: 0.95, flag_uncertain: false, reason: '闲聊' }) }));
  const checker = checkerOf({ stateDir, fetchImpl, retrieval: { memory: async (q) => { lookups.push(q); return []; } } });
  const r = await checker.check({ key: 'private:1', draft: ['可乐归你，我喝水就行（'], context: ctx });
  assert.equal(r.verdict, 'allow');
  assert.equal(r.gate, 'no_claim');
  assert.equal(r.rounds, 1);
  assert.equal(lookups.length, 0);
  const row = readRows(stateDir)[0];
  assert.equal(row.gate, 'no_claim');
  assert.equal(row.verdict, 'allow');
  assert.equal(Object.hasOwn(row, 'suggested'), false, '日志不应有 suggested 字段');
});

test('明确矛盾：第二轮有证据 + revise + 保留风格的局部改 → 日志 revise，无软化成句', async () => {
  const stateDir = tmpState();
  const fetchImpl = makeFetch((body, n) => {
    if (n === 1) return { content: JS({ verdict: 'allow', confidence: 0.6, needLookup: true, queries: [{ q: '零食', source: 'memory' }], reason: '要确认' }) };
    return { content: JS({ verdict: 'revise', confidence: 0.9, revised: '我记得你 11 月 22 号吃的是面条', reason: '记忆里那天是面条' }) };
  });
  const checker = checkerOf({
    stateDir, fetchImpl,
    retrieval: { memory: async () => [{ id: 'm1', text: '11-22 他说吃的是面条', date: '2026-11-22', score: 3 }] },
  });
  const r = await checker.check({ key: 'private:1', draft: ['我记得你 11 月 22 号吃的是盖浇饭'], context: ctx });
  assert.equal(r.rounds, 2);
  assert.equal(r.verdict, 'revise');
  assert.equal(r.revisedText, '我记得你 11 月 22 号吃的是面条');
  const row = readRows(stateDir)[0];
  assert.equal(row.verdict, 'revise');
  assert.equal(row.flagUncertain, false);
  assert.equal(row.heavyEdit, false);
});

test('不确定但无相反证据：allow + flagUncertain，日志无建议文本', async () => {
  const stateDir = tmpState();
  const fetchImpl = makeFetch((body, n) => {
    if (n === 1) return { content: JS({ verdict: 'allow', confidence: 0.7, flag_uncertain: true, needLookup: true, queries: [{ q: '咖啡机', source: 'memory' }], reason: '记不清' }) };
    return { content: JS({ verdict: 'allow', confidence: 0.9, flag_uncertain: true, reason: '没查到相反证据，原样发' }) };
  });
  const checker = checkerOf({ stateDir, fetchImpl, retrieval: { memory: async () => [] } });
  const r = await checker.check({ key: 'private:1', draft: ['咖啡机后来定了没，是 型号A 还是 型号B'], context: ctx });
  assert.equal(r.verdict, 'allow');
  assert.equal(r.flagUncertain, true);
  assert.equal(r.revisedText, null);
  const row = readRows(stateDir)[0];
  assert.equal(row.verdict, 'allow');
  assert.equal(row.flagUncertain, true);
  assert.equal(Object.hasOwn(row, 'suggested'), false);
  assert.equal(Object.hasOwn(row, 'revised'), true);
  assert.equal(row.revised, null);
});

test('软化-only 的 revise：降 allow(soften_only)，不产出「…吗/？」', async () => {
  const stateDir = tmpState();
  const fetchImpl = makeFetch((body, n) => {
    if (n === 1) return { content: JS({ verdict: 'allow', confidence: 0.6, needLookup: true, queries: [{ q: '咖啡机', source: 'memory' }], reason: '查' }) };
    return { content: JS({ verdict: 'revise', confidence: 0.9, revised: '咖啡机后来定了吧？', reason: '软化' }) };
  });
  const checker = checkerOf({ stateDir, fetchImpl, retrieval: { memory: async () => [{ id: 'm1', text: '记忆里咖啡机是 型号B', date: '2026-11-17', score: 3 }] } });
  const r = await checker.check({ key: 'private:1', draft: ['咖啡机后来定了没，是 型号A 还是 型号B'], context: ctx });
  assert.equal(r.verdict, 'allow');
  assert.equal(r.degraded, 'soften_only');
  assert.equal(r.revisedText, null);
  const row = readRows(stateDir)[0];
  assert.equal(row.verdict, 'allow');
  assert.equal(row.degraded, 'soften_only');
  assert.equal(row.revised, null);
});

test('第一轮直接 revise 但没检索证据 → allow(revise_needs_evidence) + flag', async () => {
  const stateDir = tmpState();
  const fetchImpl = makeFetch(() => ({ content: JS({ verdict: 'revise', confidence: 0.9, revised: '改后', reason: '凭印象' }) }));
  const checker = checkerOf({ stateDir, fetchImpl });
  const r = await checker.check({ key: 'private:1', draft: ['你上次说手机要后延'], context: ctx });
  assert.equal(r.verdict, 'allow');
  assert.equal(r.degraded, 'revise_needs_evidence');
  assert.equal(r.flagUncertain, true);
  const row = readRows(stateDir)[0];
  assert.equal(row.verdict, 'allow');
  assert.equal(row.revised, null);
});

test('第二轮 revise 但检索为空 → allow(revise_without_evidence) + flag', async () => {
  const stateDir = tmpState();
  const fetchImpl = makeFetch((body, n) => {
    if (n === 1) return { content: JS({ verdict: 'allow', confidence: 0.6, needLookup: true, queries: [{ q: '同事', source: 'memory' }], reason: '查' }) };
    return { content: JS({ verdict: 'revise', confidence: 0.9, revised: '原话改一下', reason: '觉得不对' }) };
  });
  const checker = checkerOf({ stateDir, fetchImpl, retrieval: { memory: async () => [] } });
  const r = await checker.check({ key: 'private:1', draft: ['同事做出来没'], context: ctx });
  assert.equal(r.verdict, 'allow');
  assert.equal(r.degraded, 'revise_needs_evidence');
  assert.equal(r.flagUncertain, true);
});

test('空改动：revise 与原文一致 → allow(no_change)', async () => {
  const dir = tmpState();
  const fetchImpl = makeFetch((body, n) => {
    // 第一轮先要查（拿证据），第二轮再给与原文一致的 revise
    if (n === 1) return { content: JS({ verdict: 'allow', confidence: 0.6, needLookup: true, queries: [{ q: '零食', source: 'memory' }], reason: '查' }) };
    return { content: JS({ verdict: 'revise', confidence: 0.9, revised: '管理员，晚饭吃了没\n别又拿零食凑一顿（', reason: '可保留' }) };
  });
  const checker = checkerOf({ stateDir: dir, fetchImpl, retrieval: { memory: async () => [{ id: 'm1', text: '证据', score: 1 }] } });
  const r = await checker.check({ key: 'private:1', draft: ['管理员，晚饭吃了没', '别又拿零食凑一顿（'], context: ctx });
  assert.equal(r.verdict, 'allow');
  assert.equal(r.degraded, 'no_change');
});

// ── 5. 异源裁判 ────────────────────────────────────────────────────────────

test('异源：显式 pro 成功 → judgeModel=pro、self_judge_fallback=false', async () => {
  const stateDir = tmpState();
  const fetchImpl = makeFetch(() => ({ content: JSON.stringify({ gate: 'no_claim', verdict: 'allow', confidence: 0.9 }), model: 'deepseek-v4-pro' }));
  const checker = checkerOf({ stateDir, fetchImpl, cfg: { model: 'deepseek-v4-pro' } });
  await checker.check({ key: 'private:1', draft: ['吃了吗'], context: ctx });
  assert.equal(fetchImpl.calls[0].body.model, 'deepseek-v4-pro');
  const row = readRows(stateDir)[0];
  assert.equal(row.judgeModel, 'deepseek-v4-pro');
  assert.equal(row.self_judge_fallback, false);
});

test('异源：auto 时 pro 404 → 回退 flash 并标 self_judge_fallback，stats 计数', async () => {
  const stateDir = tmpState();
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(String(init.body));
    calls.push(body.model);
    if (body.model === 'deepseek-v4-pro') return { ok: false, status: 404, async text() { return '{"error":{"message":"Model Not Exist"}}'; } };
    return {
      ok: true, status: 200,
      async json() {
        return { model: 'deepseek-flash', choices: [{ message: { content: JSON.stringify({ gate: 'no_claim', verdict: 'allow', confidence: 0.9 }) } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };
      },
    };
  };
  const checker = checkerOf({ stateDir, fetchImpl, cfg: { model: 'auto', judgeModels: ['deepseek-v4-pro'] } });
  await checker.check({ key: 'private:1', draft: ['吃了吗'], context: ctx });
  assert.deepEqual(calls, ['deepseek-v4-pro', GENERATION_MODEL]);
  const row = readRows(stateDir)[0];
  assert.equal(row.self_judge_fallback, true);
  const stats = JSON.parse(fs.readFileSync(path.join(stateDir, PRESEND_FILES.stats), 'utf8'));
  assert.equal(stats.selfJudgeFallback, 1);
});

// ── 6. 失败兜底 / 关闭 / 预算 / 脱敏 / TTL / 配置 ────────────────────────────

test('坏 JSON：fail-open allow + skipped=bad_json', async () => {
  const stateDir = tmpState();
  const checker = checkerOf({ stateDir, fetchImpl: makeFetch(() => ({ content: '不是 JSON' })) });
  const r = await checker.check({ key: 'private:1', draft: ['x'], context: ctx });
  assert.equal(r.verdict, 'allow');
  assert.equal(r.skipped, 'bad_json');
});

test('超时：fail-open allow + skipped=timeout', async () => {
  const stateDir = tmpState();
  const fetchImpl = makeFetch((body, n, signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }));
  const checker = checkerOf({ stateDir, fetchImpl, cfg: { timeoutMs: 400 } });
  const r = await checker.check({ key: 'private:1', draft: ['x'], context: ctx });
  assert.equal(r.verdict, 'allow');
  assert.equal(r.skipped, 'timeout');
});

test('关闭：零 fetch、零写盘', async () => {
  const stateDir = tmpState();
  const fetchImpl = makeFetch(() => ({ content: '{"verdict":"allow"}' }));
  const checker = createPresendChecker({ cfg: normalizePresendCheckConfig({ enabled: false }), apiKey: '', stateDir, fetchImpl });
  const r = await checker.check({ key: 'private:1', draft: ['x'], context: ctx });
  assert.equal(r.skipped, 'disabled');
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(fs.existsSync(path.join(stateDir, PRESEND_FILES.log)), false);
});

test('每日预算超限：零调用、skipped=budget', async () => {
  const stateDir = tmpState();
  fs.writeFileSync(path.join(stateDir, PRESEND_FILES.budget), JSON.stringify({ day: DAY(), tokens: 249900, calls: 10 }));
  const fetchImpl = makeFetch(() => ({ content: '{"verdict":"allow"}' }));
  const checker = checkerOf({ stateDir, fetchImpl, cfg: { dailyTokenCap: 250000, estimateTokensPerCall: 1600 } });
  const r = await checker.check({ key: 'private:1', draft: ['x'], context: ctx });
  assert.equal(r.skipped, 'budget');
  assert.equal(fetchImpl.calls.length, 0);
});

test('日志无 suggested 字段；旧 ask 行兼容为 allow+flag（stats 迁移）', async () => {
  const stateDir = tmpState();
  // 预置旧格式 stats（有 ask 计数）与旧日志行（含 ask/suggested）
  fs.writeFileSync(path.join(stateDir, PRESEND_FILES.stats), JSON.stringify({ version: 'presend-2', checks: 5, allow: 3, revise: 1, ask: 2, totalTokens: 10 }));
  fs.writeFileSync(path.join(stateDir, PRESEND_FILES.log), JSON.stringify({ at: Date.now() - 3600000, verdict: 'ask', suggested: '是不是…？', draft: ['旧'] }) + '\n');
  const fetchImpl = makeFetch(() => ({ content: JSON.stringify({ gate: 'no_claim', verdict: 'allow', confidence: 0.9 }) }));
  const checker = checkerOf({ stateDir, fetchImpl });
  await checker.check({ key: 'private:1', draft: ['吃了吗'], context: ctx });
  const stats = JSON.parse(fs.readFileSync(path.join(stateDir, PRESEND_FILES.stats), 'utf8'));
  assert.equal(Object.hasOwn(stats, 'ask'), false, '新 stats 不再保留 ask 键');
  assert.equal(stats.flagUncertain, 2, '旧 ask 计数并入 flagUncertain');
  assert.equal(stats.allow, 4);
  const rows = readRows(stateDir);
  const newest = rows[rows.length - 1];
  assert.equal(Object.hasOwn(newest, 'suggested'), false);
  assert.equal(Object.hasOwn(newest, 'flagUncertain'), true);
  // 旧行本身可读（不改写）
  assert.equal(rows[0].verdict, 'ask');
  assert.equal(rows[0].suggested, '是不是…？');
});

test('日志脱敏：queries/reason/revised 回显手机号/路径/令牌 → 0 命中', async () => {
  const stateDir = tmpState();
  const phone = '13812345678';
  const p = '/Users/{{USER}}/SurfCore/state/bridge.log';
  const tok = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const fetchImpl = makeFetch(() => ({
    content: JS({ verdict: 'revise', confidence: 0.9, needLookup: true, queries: [{ q: `查 ${phone}`, source: 'memory' }, { q: `看 ${p}`, source: 'diary' }], reason: `回显 ${phone} ${p}`, revised: `原文 ${p} ${tok} ${phone}` }),
  }));
  const checker = checkerOf({ stateDir, fetchImpl, retrieval: { memory: async () => [{ id: 'm1', text: '一些证据', score: 1 }], diary: async () => [] } });
  await checker.check({ key: 'private:1', draft: ['x'], context: ctx });
  const raw = fs.readFileSync(path.join(stateDir, PRESEND_FILES.log), 'utf8');
  assert.ok(!raw.includes(phone) && !raw.includes('/Users/{{USER}}') && !raw.includes(tok));
  const row = readRows(stateDir)[0];
  assert.ok(row.revised.includes('[路径]'));
  assert.equal(Object.hasOwn(row, 'suggested'), false);
});

test('日志 TTL：8 天前旧行写入时清理，1 天前保留', () => {
  const stateDir = tmpState();
  const now = Date.now();
  const oldRow = { at: now - 8 * 86400000, verdict: 'allow' };
  const freshRow = { at: now - 86400000, verdict: 'allow' };
  fs.writeFileSync(path.join(stateDir, PRESEND_FILES.log), `${JSON.stringify(oldRow)}\n${JSON.stringify(freshRow)}\n`, 'utf8');
  appendPresendRow(stateDir, { at: now, verdict: 'allow' }, { now, forcePrune: true, retentionDays: 7 });
  const rows = readRows(stateDir);
  assert.equal(rows.length, 2);
  assert.ok(!rows.some((r) => r.at === oldRow.at));
  assert.ok(rows.some((r) => r.at === freshRow.at));
});

test('配置热读：model/enabled/gate 改文件后生效；坏值回默认', () => {
  const dir = tmpState();
  const file = path.join(dir, 'config.json');
  const cache = {};
  fs.writeFileSync(file, JSON.stringify({ presendCheck: { enabled: true, model: 'auto', gateEnabled: true, judgeModels: ['deepseek-v4-pro'] } }));
  const c1 = readPresendCheckConfig(file, { fallback: DEFAULT_PRESEND_CHECK, cache });
  assert.equal(c1.cfg.model, 'auto');
  assert.deepEqual(c1.cfg.judgeModels, ['deepseek-v4-pro']);
  fs.writeFileSync(file, JSON.stringify({ presendCheck: { enabled: false, model: 'deepseek-v4-pro', minConfidence: 0.7 } }));
  const c2 = readPresendCheckConfig(file, { fallback: DEFAULT_PRESEND_CHECK, cache });
  assert.equal(c2.cfg.enabled, false);
  assert.equal(c2.cfg.minConfidence, 0.7);
  const bad = normalizePresendCheckConfig({ model: '  auto ', judgeModels: 'bad', fallbackModel: '', minConfidence: 5 });
  assert.equal(bad.model, 'auto');
  assert.deepEqual(bad.judgeModels, DEFAULT_PRESEND_CHECK.judgeModels);
  assert.equal(bad.fallbackModel, GENERATION_MODEL);
  assert.equal(bad.minConfidence, 1);
});

test('live gate：只有 revise+revised 才替换；allow 不替换；shadow 一律不替换', async () => {
  const reviseJson = JSON.stringify({ gate: 'has_claim', verdict: 'revise', confidence: 0.9, revised: '管理员，晚饭吃了没\n那吃点正经的（' });
  const allowJson = JSON.stringify({ gate: 'has_claim', verdict: 'allow', confidence: 0.7, flag_uncertain: true });
  const liveFetch = makeFetch((body, n) => {
    if (n === 1) return { content: JSON.stringify({ gate: 'has_claim', verdict: 'allow', confidence: 0.6, needLookup: true, queries: [{ q: '零食', source: 'memory' }] }) };
    return { content: reviseJson };
  });
  const shadow = checkerOf({ stateDir: tmpState(), fetchImpl: makeFetch(() => ({ content: reviseJson })) });
  const g1 = await presendGate(shadow, { key: 'private:1', messages: ['别又拿零食凑一顿（'], context: ctx });
  assert.deepEqual(g1.messages, ['别又拿零食凑一顿（']);
  const live = checkerOf({ stateDir: tmpState(), fetchImpl: liveFetch, cfg: { mode: 'live' }, retrieval: { memory: async () => [{ id: 'm1', text: '证据', score: 1 }] } });
  const g2 = await presendGate(live, { key: 'private:1', messages: ['别又拿零食凑一顿（'], context: ctx });
  assert.deepEqual(g2.messages, ['管理员，晚饭吃了没', '那吃点正经的（']);
  const liveAllow = checkerOf({ stateDir: tmpState(), fetchImpl: makeFetch(() => ({ content: allowJson })), cfg: { mode: 'live' } });
  const g3 = await presendGate(liveAllow, { key: 'private:1', messages: ['咖啡机定了没'], context: ctx });
  assert.deepEqual(g3.messages, ['咖啡机定了没']);
});

test('并发串行化：同一实例并发 check 不并发写预算账本', async () => {
  const stateDir = tmpState();
  let inflight = 0;
  let maxInflight = 0;
  const fetchImpl = makeFetch(async () => {
    inflight += 1;
    maxInflight = Math.max(maxInflight, inflight);
    await new Promise((r) => setTimeout(r, 15));
    inflight -= 1;
    return { content: JSON.stringify({ gate: 'no_claim', verdict: 'allow', confidence: 0.9 }), usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };
  });
  const checker = checkerOf({ stateDir, fetchImpl });
  await Promise.all([1, 2, 3].map((i) => checker.check({ key: 'private:1', draft: [`m${i}`], context: ctx })));
  assert.equal(maxInflight, 1);
  assert.equal(loadPresendBudget(stateDir).ledger.calls, 3);
});
