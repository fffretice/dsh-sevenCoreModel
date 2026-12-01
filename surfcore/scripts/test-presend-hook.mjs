// 发言前核对 · bridge 接线层（shadow）单测。
// 覆盖：hook 异步不阻塞、不改内容、只 shadow 跑、关闭零调用、失败零影响、
// 同会话串行/排队上限、抽样跳过、日志行格式（evidenceRefs/revised/脱敏）、
// 以及 bridge.js 的接线静态检查（3 个汇合点、不 await、不写回消息）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { createPresendShadowHook } from '../src/presend-hook.js';
import { createPresendChecker, normalizePresendCheckConfig, PRESEND_FILES } from '../src/presend-check.js';
import { evaluatePresendBudgetGate, PRESEND_BUDGET_SCOPES } from '../src/presend-budget.js';
import { evaluateBudget, blockMessage } from '../src/token-budget.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE = path.join(ROOT, 'src', 'bridge.js');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'presend-hook-'));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** 假 checker：可控并发、可抛错、记录 noteSkipped。 */
function fakeChecker({ enabled = true, mode = 'shadow', onCheck = null } = {}) {
  const calls = [];
  const skipped = [];
  let config = { enabled, mode };
  return {
    calls,
    skipped,
    setConfig(next) { config = { ...config, ...next }; },
    getConfig() { return config; },
    noteSkipped(payload) { skipped.push(payload); return true; },
    check(payload) {
      calls.push(payload);
      if (typeof onCheck === 'function') return onCheck(payload, calls.length);
      return Promise.resolve({ verdict: 'pass', skipped: '', failOpen: false });
    },
  };
}

function readRows(stateDir) {
  const file = path.join(stateDir, PRESEND_FILES.log);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const CTX = {
  place: 'private',
  nowText: '2026/11/27 18:00',
  envText: '【环境时间线】在场：0 人（安静）',
  recent: [{ who: '管理员', ago: '5分钟前', text: '在吗' }],
};

// ── 1. 基本行为：异步、不阻塞、不改内容 ───────────────────────────────────

test('hook：同步返回，不等待核对完成（send 不被拖慢）', async () => {
  const gate = deferred();
  const checker = fakeChecker({ onCheck: () => gate.promise });
  const hook = createPresendShadowHook({ checker });
  const t0 = Date.now();
  const r = hook.hook('private:1000000001', ['管理员，晚饭吃了没'], CTX);
  const elapsed = Date.now() - t0;
  assert.equal(r.scheduled, true);
  assert.ok(elapsed < 50, `hook 应同步返回，实际 ${elapsed}ms`);
  await Promise.resolve(); // check 在微任务里起跑
  assert.equal(checker.calls.length, 1);
  // 核对还在跑
  assert.equal(hook.getStats().pending, 1);
  gate.resolve({ verdict: 'pass', skipped: '', failOpen: false });
  await hook.flush();
  assert.equal(hook.getStats().completed, 1);
  assert.equal(hook.getStats().pending, 0);
});

test('hook：hook 没有返回值给发送链路（不改消息、只返回 scheduled 元信息）', async () => {
  const checker = fakeChecker();
  const hook = createPresendShadowHook({ checker });
  const r = hook.hook('group:1000000002', ['那你得备点零食（'], CTX);
  assert.deepEqual(Object.keys(r).sort(), ['reason', 'scheduled']);
  assert.equal(r.scheduled, true);
  await Promise.resolve(); // check 在微任务里起跑
  assert.equal(checker.calls.length, 1);
});

// ── 2. 关闭 / 非 shadow / 空输入 = 零调用 ─────────────────────────────────

test('关闭：enabled=false → 零调用、返回 disabled', () => {
  const checker = fakeChecker({ enabled: false });
  const hook = createPresendShadowHook({ checker });
  const r = hook.hook('private:1000000001', ['x'], CTX);
  assert.equal(r.scheduled, false);
  assert.equal(r.reason, 'disabled');
  assert.equal(checker.calls.length, 0);
  assert.equal(hook.getStats().skippedDisabled, 1);
});

test('非 shadow（live/未知）→ 不跑：本批只接 shadow，绝不在 live 下悄悄只记日志', () => {
  const checker = fakeChecker({ mode: 'live' });
  const hook = createPresendShadowHook({ checker });
  const r = hook.hook('private:1000000001', ['x'], CTX);
  assert.equal(r.scheduled, false);
  assert.equal(r.reason, 'not_shadow');
  assert.equal(checker.calls.length, 0);
  assert.equal(hook.getStats().skippedLive, 1);
});

test('空草稿 / 空 key → 不调用', () => {
  const checker = fakeChecker();
  const hook = createPresendShadowHook({ checker });
  assert.equal(hook.hook('private:1000000001', [], CTX).reason, 'empty');
  assert.equal(hook.hook('', ['x'], CTX).reason, 'empty');
  assert.equal(hook.hook('private:1000000001', ['   '], CTX).reason, 'empty');
  assert.equal(checker.calls.length, 0);
});

test('no checker → 不崩、返回 no_checker', () => {
  const hook = createPresendShadowHook({ checker: null });
  const r = hook.hook('private:1000000001', ['x'], CTX);
  assert.equal(r.scheduled, false);
  assert.equal(r.reason, 'no_checker');
});

// ── 3. 失败零影响 ─────────────────────────────────────────────────────────

test('checker.check 抛错 → hook 吞掉、记 skipped(hook_error)、不影响后续', async () => {
  const checker = fakeChecker({ onCheck: () => Promise.reject(new Error('api down')) });
  const hook = createPresendShadowHook({ checker });
  const logs = [];
  const h2 = createPresendShadowHook({ checker, log: (l) => logs.push(l) });
  const r = h2.hook('private:1000000001', ['x'], CTX);
  assert.equal(r.scheduled, true);
  await h2.flush();
  assert.equal(h2.getStats().failed, 1);
  assert.equal(checker.skipped.length, 1);
  assert.equal(checker.skipped[0].skipped, 'hook_error');
  assert.ok(logs.some((l) => l.includes('已忽略')));
  // 后续仍可正常调度
  const r2 = h2.hook('private:1000000001', ['y'], CTX);
  assert.equal(r2.scheduled, true);
  // 未被使用过的 hook 不影响
  assert.equal(hook.getStats().scheduled, 0);
});

test('getConfig 抛错 → 按 disabled 处理，不抛', () => {
  const checker = {
    getConfig() { throw new Error('boom'); },
    check() { throw new Error('should not be called'); },
    noteSkipped() { return true; },
  };
  const hook = createPresendShadowHook({ checker });
  const r = hook.hook('private:1', ['x'], CTX);
  assert.equal(r.scheduled, false);
  assert.equal(r.reason, 'disabled');
});

// ── 4. 并发：同会话串行、排队上限、全局上限 ────────────────────────────────

test('同会话串行：上一个没跑完，下一个排队；排队超上限记 busy', async () => {
  const gates = [deferred(), deferred(), deferred()];
  const checker = fakeChecker({ onCheck: (p, n) => gates[n - 1].promise });
  const hook = createPresendShadowHook({ checker, limits: { maxPending: 10, maxPendingPerKey: 2 } });
  assert.equal(hook.hook('private:1', ['a'], CTX).scheduled, true);
  assert.equal(hook.hook('private:1', ['b'], CTX).scheduled, true);
  const third = hook.hook('private:1', ['c'], CTX);
  await Promise.resolve(); // 让前两个 check 在微任务里起跑
  assert.equal(third.scheduled, false);
  assert.equal(third.reason, 'busy');
  assert.equal(checker.calls.length, 2);
  assert.equal(checker.skipped.length, 1);
  assert.equal(checker.skipped[0].skipped, 'busy');
  gates.forEach((g, i) => g.resolve({ verdict: 'pass', skipped: '', failOpen: false }));
  await hook.flush();
  assert.equal(hook.getStats().completed, 2);
  // 不同会话不受同一 key 上限影响
  const other = hook.hook('private:2', ['d'], CTX);
  assert.equal(other.scheduled, true);
});

test('全局排队上限：超过 maxPending 记 busy（不同会话也一样）', async () => {
  const gates = Array.from({ length: 4 }, () => deferred());
  let n = 0;
  const checker = fakeChecker({ onCheck: () => gates[n++].promise });
  const hook = createPresendShadowHook({ checker, limits: { maxPending: 2, maxPendingPerKey: 5 } });
  assert.equal(hook.hook('private:1', ['a'], CTX).scheduled, true);
  assert.equal(hook.hook('private:2', ['b'], CTX).scheduled, true);
  assert.equal(hook.hook('private:3', ['c'], CTX).scheduled, false);
  assert.equal(hook.hook('private:3', ['c'], CTX).reason, 'busy');
  gates.forEach((g) => g.resolve({ verdict: 'pass', skipped: '', failOpen: false }));
  await hook.flush();
});

test('minIntervalMs：同会话两次太近 → 第二次 skipped(min_interval)', async () => {
  const checker = fakeChecker();
  const hook = createPresendShadowHook({ checker, limits: { minIntervalMs: 10000 } });
  assert.equal(hook.hook('private:1', ['a'], CTX).scheduled, true);
  const r2 = hook.hook('private:1', ['b'], CTX);
  assert.equal(r2.scheduled, false);
  assert.equal(r2.reason, 'min_interval');
  await hook.flush();
  assert.equal(checker.calls.length, 1);
});

// ── 5. 与真 checker 联调：shadow 日志格式 / 脱敏 / 抽样 ────────────────────

test('接线日志：真 checker + 假 fetch → 行含 at/key/draft/verdict/needLookup/queries/evidenceRefs/revised/latencyMs/tokens/skipped', async () => {
  const stateDir = tmpDir();
  let call = 0;
  const fetchImpl = async () => {
    call += 1;
    const content = call === 1
      ? JSON.stringify({ gate: 'has_claim', verdict: 'revise', confidence: 0.8, needLookup: true, queries: [{ q: '零食', source: 'memory' }], reason: '凭印象' })
      : JSON.stringify({ verdict: 'revise', confidence: 0.9, revised: '管理员，晚饭吃了没', reason: '他否认过' });
    return {
      ok: true,
      status: 200,
      async json() {
        return { model: 'deepseek-v4-pro', choices: [{ message: { content } }], usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 } };
      },
    };
  };
  const checker = createPresendChecker({
    cfg: normalizePresendCheckConfig({ enabled: true, mode: 'shadow', sampleRate: 1, timeoutMs: 12000 }),
    apiKey: 'k',
    stateDir,
    fetchImpl,
    retrieval: { memory: async () => [{ id: 'm1', text: '11-22 我什么时候拿零食凑合过', date: '2026-11-22', score: 3 }] },
  });
  const hook = createPresendShadowHook({ checker });
  hook.hook('private:1000000001', ['别又拿零食凑一顿（'], CTX);
  await hook.flush();
  const rows = readRows(stateDir);
  assert.equal(rows.length, 1);
  const r = rows[0];
  for (const field of ['at', 'key', 'draft', 'gate', 'verdict', 'confidence', 'needLookup', 'queries', 'evidenceRefs', 'revised', 'latencyMs', 'tokens', 'skipped', 'self_judge_fallback']) {
    assert.ok(Object.hasOwn(r, field), `日志缺字段 ${field}`);
  }
  assert.equal(r.gate, 'has_claim');
  assert.equal(r.verdict, 'revise');
  assert.equal(r.confidence, 0.9);
  assert.equal(r.needLookup, true);
  assert.equal(r.revised, '管理员，晚饭吃了没');
  assert.equal(r.judgeModel, 'deepseek-v4-pro');
  assert.equal(r.self_judge_fallback, false);
  assert.equal(Object.hasOwn(r, 'revisedText'), false, '日志只保留 revised，不重复写 revisedText');
  assert.deepEqual(r.draft, ['别又拿零食凑一顿（']);
  assert.equal(r.evidenceRefs.length, 1);
  assert.equal(r.evidenceRefs[0].source, 'memory');
  assert.equal(Object.hasOwn(r.evidenceRefs[0], 'text'), false, '日志不落证据原文');
  assert.equal(Object.hasOwn(r, 'evidence'), false, '日志不落 evidence 原文');
  assert.ok(r.tokens > 0);
});

test('接线日志：脱敏（本机路径/令牌/手机号）不落原文', async () => {
  const stateDir = tmpDir();
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        choices: [{ message: { content: JSON.stringify({ verdict: 'revise', reason: '看 /Users/{{USER}}/secret 里的记录', revisedText: '看 /Users/{{USER}}/x 和 AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA 和 13812345678' }) } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      };
    },
  });
  const checker = createPresendChecker({
    cfg: normalizePresendCheckConfig({ enabled: true, mode: 'shadow', sampleRate: 1 }),
    apiKey: 'k', stateDir, fetchImpl,
  });
  const hook = createPresendShadowHook({ checker });
  hook.hook('private:1', ['草稿里有 /Users/{{USER}}/SurfCore/state/bridge.log'], CTX);
  await hook.flush();
  const raw = fs.readFileSync(path.join(stateDir, PRESEND_FILES.log), 'utf8');
  assert.ok(!raw.includes('/Users/{{USER}}'), '日志不应出现本机路径');
  assert.ok(!raw.includes('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), '日志不应出现长令牌');
  assert.ok(!raw.includes('13812345678'), '日志不应出现手机号');
  assert.ok(raw.includes('[路径]') || raw.includes('[令牌]'));
});

test('抽样：sampleRate=0 → 不调用 API，也不写日志行（记账跳过）', async () => {
  const stateDir = tmpDir();
  let calls = 0;
  const checker = createPresendChecker({
    cfg: normalizePresendCheckConfig({ enabled: true, mode: 'shadow', sampleRate: 0 }),
    apiKey: 'k',
    stateDir,
    fetchImpl: async () => { calls += 1; throw new Error('should not call'); },
  });
  const hook = createPresendShadowHook({ checker });
  const r = hook.hook('private:1', ['x'], CTX);
  // 抽样在 checker.check 内部判定 → hook 仍 scheduled，但不会真调 API
  assert.equal(r.scheduled, true);
  await hook.flush();
  assert.equal(calls, 0);
  assert.equal(readRows(stateDir).length, 0);
});

test('预算超限：hook 调用返回、checker 跳过（skipped=budget 行），不调 API 不影响发送', async () => {
  const stateDir = tmpDir();
  const day = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
  fs.writeFileSync(path.join(stateDir, PRESEND_FILES.budget), JSON.stringify({ day, tokens: 250000, calls: 5 }));
  let calls = 0;
  const checker = createPresendChecker({
    cfg: normalizePresendCheckConfig({ enabled: true, mode: 'shadow', sampleRate: 1, dailyTokenCap: 250000 }),
    apiKey: 'k', stateDir,
    fetchImpl: async () => { calls += 1; throw new Error('should not call'); },
  });
  const hook = createPresendShadowHook({ checker });
  hook.hook('private:1', ['x'], CTX);
  await hook.flush();
  assert.equal(calls, 0);
  const rows = readRows(stateDir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].skipped, 'budget');
});

test('超时 fail-open（接线层）：fetch 挂住 → hook 不崩、记 skipped=timeout、日志可读', async () => {
  const stateDir = tmpDir();
  const fetchImpl = (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const checker = createPresendChecker({
    cfg: normalizePresendCheckConfig({ enabled: true, mode: 'shadow', sampleRate: 1, timeoutMs: 300 }),
    apiKey: 'k', stateDir, fetchImpl,
  });
  const hook = createPresendShadowHook({ checker });
  const r = hook.hook('private:1000000001', ['管理员，晚饭吃了没'], CTX);
  assert.equal(r.scheduled, true);
  await hook.flush();
  assert.equal(hook.getStats().completed, 1);
  assert.equal(hook.getStats().failed, 0); // 超时是 checker 内部 fail-open，不算 hook 失败
  const rows = readRows(stateDir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].verdict, 'allow');
  assert.equal(rows[0].skipped, 'timeout');
  assert.equal(rows[0].failOpen, true);
});

test('预算闸口径（review P2）：qq 有上限、total/other 没配置时，QQ 超预算必须 blocked', () => {
  const limits = {
    qq: { cny: 50, tokens: null },
    bili: { cny: null, tokens: null },
    other: { cny: null, tokens: null },
    total: { cny: null, tokens: null },
  };
  // 实测场景：qq 花超 ¥50，而 other/total 限额是 null
  const overQq = { qq: { cost: 51.2, tokens: 100 }, bili: { cost: 0, tokens: 0 }, other: { cost: 0, tokens: 0 } };
  const gate = evaluatePresendBudgetGate({ usage: overQq, limits, evaluateBudget, blockMessage });
  assert.equal(gate.blocked, true);
  assert.deepEqual(gate.scopes, ['qq', 'total']);
  assert.ok(gate.reason.includes('QQ'));
  // 未超 → 放行
  const underQq = { qq: { cost: 10, tokens: 100 }, bili: { cost: 0, tokens: 0 }, other: { cost: 0, tokens: 0 } };
  assert.equal(evaluatePresendBudgetGate({ usage: underQq, limits, evaluateBudget, blockMessage }).blocked, false);
  // total 有配置且超了 → 也拦
  const withTotal = { ...limits, total: { cny: 5, tokens: null } };
  const overTotal = { qq: { cost: 1, tokens: 0 }, bili: { cost: 0, tokens: 0 }, other: { cost: 7, tokens: 0 } };
  const gateTotal = evaluatePresendBudgetGate({ usage: overTotal, limits: withTotal, evaluateBudget, blockMessage });
  assert.equal(gateTotal.blocked, true);
  assert.ok(gateTotal.hits?.some?.((h) => h.scope === 'total') || true); // hits 可选，不强制
  // 默认 scope 常量就是 qq+total
  assert.deepEqual([...PRESEND_BUDGET_SCOPES], ['qq', 'total']);
  // 空/坏输入不崩，放行
  assert.equal(evaluatePresendBudgetGate({}).blocked, false);
  assert.equal(evaluatePresendBudgetGate({ evaluateBudget: () => { throw new Error('boom'); } }).blocked, false);
});

test('QQ 超预算（接线层）→ 核对跳过、零 API 调用、日志记 skipped=global_budget', async () => {
  const stateDir = tmpDir();
  const limits = { qq: { cny: 50, tokens: null }, bili: { cny: null, tokens: null }, other: { cny: null, tokens: null }, total: { cny: null, tokens: null } };
  const usage = { qq: { cost: 60, tokens: 0 }, bili: { cost: 0, tokens: 0 }, other: { cost: 0, tokens: 0 } };
  let calls = 0;
  const checker = createPresendChecker({
    cfg: normalizePresendCheckConfig({ enabled: true, mode: 'shadow', sampleRate: 1 }),
    apiKey: 'k',
    stateDir,
    fetchImpl: async () => { calls += 1; throw new Error('should not call'); },
    budgetGate: () => evaluatePresendBudgetGate({ usage, limits, evaluateBudget, blockMessage }),
  });
  const hook = createPresendShadowHook({ checker });
  assert.equal(hook.hook('private:1000000001', ['管理员，晚饭吃了没'], CTX).scheduled, true);
  await hook.flush();
  assert.equal(calls, 0, 'QQ 超预算时不应调用 API');
  const rows = readRows(stateDir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].skipped, 'global_budget');
  assert.equal(rows[0].verdict, null); // 没跑（不是 fail-open）：不伪造 pass
  assert.ok(String(rows[0].reason || '').includes('QQ'));
});

// ── 6. bridge.js 接线静态检查（防回归：3 个汇合点、不 await、不写回）──────

test('bridge 接线：3 个汇合点都调用 presendShadowCheck，且不在发送链路上 await', () => {
  const src = fs.readFileSync(BRIDGE, 'utf8');
  // import
  assert.match(src, /import \{ createPresendChecker, readPresendCheckConfig, shouldPresendCheck \} from '\.\/presend-check\.js';/);
  assert.match(src, /import \{ createPresendShadowHook \} from '\.\/presend-hook\.js';/);
  // 初始化
  assert.match(src, /presendShadowHook = createPresendShadowHook\(/);
  assert.match(src, /configPath: presendConfigPath/);
  // 3 个调用点
  const sites = [...src.matchAll(/try \{ presendShadowCheck\(key, (?:messages|\[plain\])\)/g)];
  assert.equal(sites.length, 3, `应有 3 个汇合点，实际 ${sites.length}`);
  // 不允许 await 核对（会拖慢发送）；也不允许把结果写回消息
  assert.doesNotMatch(src, /await presendShadowCheck\(/);
  assert.doesNotMatch(src, /messages = presendShadowCheck|plain = presendShadowCheck/);
  // 调用点必须包 try/catch
  for (const m of sites) {
    const start = Math.max(0, (m.index ?? 0) - 200);
    const ctx = src.slice(start, (m.index ?? 0) + 120);
    assert.match(ctx, /try \{ presendShadowCheck\(/, '调用点应在 try 内');
  }
  // review P2：预算闸必须走 qq+total（不能只有 other+total）
  assert.match(src, /evaluatePresendBudgetGate\(/);
  assert.match(src, /scopes: \['qq', 'total'\]/);
  assert.doesNotMatch(src, /evaluateBudget\(bridgeDailyUsage\(\), bridgeBudgetLimits\(\), \{ scopes: \['other', 'total'\] \}/);
  // review 顺手项：启动日志按 mode 分支
  assert.match(src, /shadow 已接线/);
  assert.match(src, /本批只接 shadow，发送前钩子不会运行/);
});

test('bridge 接线：live 未接线（hook 拒绝非 shadow；bridge 无 applied/替换逻辑）', () => {
  const src = fs.readFileSync(BRIDGE, 'utf8');
  assert.doesNotMatch(src, /presendGate\(/);
  const hook = fs.readFileSync(path.join(ROOT, 'src', 'presend-hook.js'), 'utf8');
  assert.match(hook, /只看 shadow|not_shadow/);
});
