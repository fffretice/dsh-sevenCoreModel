/**
 * 发言前核对 · bridge 接线层（shadow 阶段）
 * 2026-11-27 18:00 谷期接线：只在 `mode==="shadow"` 时异步跑核对并写日志。
 *
 * 设计约束（lead 批）：
 *  · **只 shadow**：绝不修改/拦截发送内容；也不等待核对结果——发送不因核对变慢。
 *  · 失败零影响：hook 内所有异常吞掉；checker.check 的 rejection 也吞掉（记 skipped）。
 *  · 同一会话串行：同一 key 同时只跑一个核对；排队超过上限记 skipped:"busy"。
 *  · 关闭零调用：checker 关闭（或模式不是 shadow）直接 return，不建 prompt、不写盘。
 *  · 全局并发上限：核对走 checker 内部串行链，这里再用 pending 上限防止积压。
 *
 * 这个模块刻意不依赖 bridge 的任何内部状态：上下文由调用方构造好传进来，
 * 因此可以用假 checker / 假时钟做纯离线单测（scripts/test-presend-hook.mjs）。
 */

const DEFAULT_LIMITS = Object.freeze({
  maxPending: 4,          // 全局排队上限（含正在跑的）
  maxPendingPerKey: 2,    // 单会话排队上限（burst 时避免堆积）
  minIntervalMs: 0,       // 同一会话两次核对的机械最小间隔（0=不限制）
});

function clip(text, max) {
  const s = String(text ?? '');
  const n = Number(max) || 0;
  if (n <= 0 || s.length <= n) return s;
  return `${s.slice(0, Math.max(0, n - 1))}…`;
}

function normDraft(messages) {
  return (Array.isArray(messages) ? messages : [messages])
    .map((m) => String(m ?? '').trim())
    .filter(Boolean);
}

/**
 * 创建 shadow 钩子。
 * @param {object} opts
 * @param {object} opts.checker   createPresendChecker() 实例（必须提供 check/getConfig/noteSkipped）
 * @param {Function} [opts.now]
 * @param {Function} [opts.log]   (line) => void
 * @param {object} [opts.limits] {maxPending,maxPendingPerKey,minIntervalMs}
 */
export function createPresendShadowHook({
  checker = null,
  now = () => Date.now(),
  log = null,
  limits = {},
} = {}) {
  const lim = { ...DEFAULT_LIMITS, ...(limits || {}) };
  const pendingByKey = new Map();   // key -> {count, lastAt}
  const inFlight = new Set();       // 在跑的 check promise（flush 用）
  let pending = 0;
  let disposed = false;
  const stats = {
    scheduled: 0,
    completed: 0,
    revise: 0,
    failed: 0,
    skippedBusy: 0,
    skippedDisabled: 0,
    skippedLive: 0,
    skippedEmpty: 0,
    lastAt: 0,
    lastError: '',
  };

  const safeLog = (line) => {
    try {
      if (typeof log === 'function') log(String(line));
    } catch {}
  };

  function recordSkip(key, draft, skipped, reason = '') {
    try {
      if (checker && typeof checker.noteSkipped === 'function') {
        checker.noteSkipped({ key, draft, skipped, reason });
      }
    } catch {}
  }

  /**
   * 安排在发送前（shadow：其实在发送的同时异步）跑一次核对。
   * **同步返回，永不等核完；返回值只用于日志/测试**。
   * @returns {{scheduled:boolean, reason:string}}
   */
  function hook(key, messages, context = null) {
    try {
      if (disposed) return { scheduled: false, reason: 'disposed' };
      if (!checker) {
        stats.skippedDisabled += 1;
        return { scheduled: false, reason: 'no_checker' };
      }
      const cfg = (() => {
        try { return checker.getConfig ? checker.getConfig() : {}; } catch { return {}; }
      })();
      if (!cfg || cfg.enabled !== true) {
        stats.skippedDisabled += 1;
        return { scheduled: false, reason: 'disabled' };
      }
      // 本批只接 shadow：模式不是 shadow 就不跑（live 内容替换还没接，绝不能在 live 下悄悄只记日志）
      if (String(cfg.mode || '') !== 'shadow') {
        stats.skippedLive += 1;
        return { scheduled: false, reason: 'not_shadow' };
      }
      const keyStr = String(key || '');
      const drafts = normDraft(messages);
      if (!keyStr || !drafts.length) {
        stats.skippedEmpty += 1;
        return { scheduled: false, reason: 'empty' };
      }
      const t = Number(now()) || Date.now();
      const keyState = pendingByKey.get(keyStr) || { count: 0, lastAt: 0 };
      // 机械成本闸：同一会话两次核对太近（默认不限；burst 时可配 3s）→ 跳过
      if (lim.minIntervalMs > 0 && t - Number(keyState.lastAt || 0) < lim.minIntervalMs) {
        stats.skippedBusy += 1;
        recordSkip(keyStr, drafts, 'busy', 'min_interval');
        return { scheduled: false, reason: 'min_interval' };
      }
      if (keyState.count >= lim.maxPendingPerKey || pending >= lim.maxPending) {
        stats.skippedBusy += 1;
        recordSkip(keyStr, drafts, 'busy', `pending ${pending}/${lim.maxPending}, key ${keyState.count}/${lim.maxPendingPerKey}`);
        return { scheduled: false, reason: 'busy' };
      }

      keyState.count += 1;
      keyState.lastAt = t;
      pendingByKey.set(keyStr, keyState);
      pending += 1;
      stats.scheduled += 1;
      stats.lastAt = t;
      let checkPromise = null;

      // 关键：不 await、不把 promise 交给发送链路；下游只可能拿到 {scheduled:true}
      const p = Promise.resolve()
        .then(() => checker.check({ key: keyStr, draft: drafts, context }))
        .then((result) => {
          stats.completed += 1;
          if (result && result.verdict === 'revise') stats.revise += 1;
          if (result && result.failOpen) safeLog(`[presend] shadow fail-open(${result.skipped || '?'}) ${keyStr}: ${clip(drafts[0], 40)}`);
        })
        .catch((error) => {
          stats.failed += 1;
          stats.lastError = clip(String(error?.message || error), 160);
          safeLog(`[presend] shadow 核对失败（已忽略）：${stats.lastError}`);
          recordSkip(keyStr, drafts, 'hook_error', stats.lastError);
        })
        .finally(() => {
          pending -= 1;
          if (checkPromise) inFlight.delete(checkPromise);
          const ks = pendingByKey.get(keyStr);
          if (ks) {
            ks.count = Math.max(0, Number(ks.count) - 1);
            if (!ks.count) pendingByKey.delete(keyStr);
          }
        });
      checkPromise = p;
      inFlight.add(p);
      // 防止未处理的 rejection（.catch 已兜住，这里只是保险）
      if (p && typeof p.catch === 'function') p.catch(() => {});
      return { scheduled: true, reason: '' };
    } catch (error) {
      stats.failed += 1;
      stats.lastError = clip(String(error?.message || error), 160);
      return { scheduled: false, reason: 'hook_error' };
    }
  }

  /** 等所有在跑的核对结束（测试/离线验证用；bridge 主链路不需要）。 */
  function flush() {
    if (!inFlight.size) return Promise.resolve();
    return Promise.allSettled([...inFlight]).then(() => {});
  }

  function getStats() {
    return { ...stats, pending, disposed };
  }

  function dispose() {
    disposed = true;
  }

  return { hook, flush, getStats, dispose };
}

export const PRESEND_HOOK_LIMITS = DEFAULT_LIMITS;
