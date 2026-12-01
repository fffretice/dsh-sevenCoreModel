/**
 * 发言前核对 · 现有 token 预算闸（bridge 接线用）
 * 2026-11-27 18:20（复审 P2 修复）：原接线只查 scopes:['other','total']，
 * 但当前没有 token-budget.json → other/total 限额都是 null，真正有上限的 QQ 反而被排除，
 * 实测 blocked=false。改为 **qq + total**：qq 有上限时按 qq 拦；total 只在其有配置时生效。
 *
 * 纯函数、无依赖：bridge 把当前的 usage/limits 和 token-budget 的 evaluateBudget/blockMessage
 * 注入进来，单测可以直接用真实的 token-budget.js 构造「QQ 超预算」场景。
 */

/** 核对的花费记在 QQ 名下（她的出站消息预算），所以闸门必须包含 qq。 */
export const PRESEND_BUDGET_SCOPES = Object.freeze(['qq', 'total']);

/**
 * @param {object} p
 * @param {object} p.usage    与 bridgeDailyUsage() 同结构：{qq:{cost,tokens},bili,total,...}
 * @param {object} p.limits   与 bridgeBudgetLimits() 同结构：{qq:{cny,tokens},total:{...}}
 * @param {Function} p.evaluateBudget  token-budget.js 的 evaluateBudget
 * @param {Function} p.blockMessage    token-budget.js 的 blockMessage
 * @param {string[]} [p.scopes]
 * @returns {{blocked:boolean, reason:string, scopes:string[]}}
 */
export function evaluatePresendBudgetGate({ usage = null, limits = null, evaluateBudget = null, blockMessage = null, scopes = PRESEND_BUDGET_SCOPES } = {}) {
  const useScopes = Array.isArray(scopes) && scopes.length ? scopes.map(String) : [...PRESEND_BUDGET_SCOPES];
  try {
    if (typeof evaluateBudget !== 'function') return { blocked: false, reason: '', scopes: useScopes };
    const result = evaluateBudget(usage, limits, { scopes: useScopes }) || {};
    const blocked = Boolean(result.blocked);
    const reason = blocked && typeof blockMessage === 'function'
      ? String(blockMessage(result.hits, 'Token 额度') || '')
      : '';
    return { blocked, reason, scopes: useScopes };
  } catch {
    // 预算读坏了绝不能让她说不出话：放行
    return { blocked: false, reason: '', scopes: useScopes };
  }
}
