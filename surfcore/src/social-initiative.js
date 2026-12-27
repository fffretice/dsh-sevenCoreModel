/**
 * 通用社交边界 / 主动意愿状态（social-initiative）
 *
 * 2026-12-18（task-61）：把「被说收住 / 被拒 / 被纠正 / 自己起题没人接」从
 * 「一次性阈值」改成「有状态、可累积、可衰减、有反馈闭环」的通用场合模型。
 *
 * 设计约束（§5 / 12-18 三条）：
 *   1. 核心平台无关：不 import 任何平台/桥接代码、不读写文件、不联网、不碰时钟以外的东西；
 *      事件里只出现通用概念：env（场合 kind + id）、actor（owner/other/self/system）、
 *      strength/confidence/evidence/at。任何平台都只是把消息映射成这些事件。
 *   2. 不写死具体说法/会话标识/固定分钟：拒绝、纠正、被无视等只作为「证据」进入状态；
 *      状态按证据类型加权、按半衰期连续衰减；没有「等 N 分钟才能说话」的定时器。
 *   3. 不把拒绝记成惩罚/情绪：本模块不改心情、耐心、驱力，只维护可解释的
 *      restraint（克制证据）/ unanswered（起题没人接）/ engagement（被接住/被直接找）；
 *      会衰减、会封顶、不会永久沉默。
 *   4. 只影响「自己起题 / 主动插话」的意愿与门槛；被直接点名、直接问、被引用、
 *      被直接请求、正常接话一律不受影响（evaluateAction 的 must-reply 不变量）。
 *   5. 输出倾向/门槛/提示，不输出「禁止发送」；是否使用由上层（drive/proactive/
 *      prompt/发送前提示）决定。本模块自身不拦截任何消息。
 *
 * 术语：env = 一个社交场合（如 group/private/voice/im/in_person/robot/other 的实例）；
 * 状态按 env 隔离（在 A 场合被说收住，不等于在 B 场合也不能说话）。
 *
 * 典型用法：
 *   let st = createState({ kind: 'group', id: 'A' });
 *   st = applyEvent(st, { type: 'boundary', at, actor: { role: 'owner' }, strength: 0.9, evidence: '...' });
 *   const snap = getSnapshot(st, { now });
 *   const r = evaluateAction(st, { now, action: 'interject', topicFit: 0.8 });
 *   // r.verdict: 'allow' | 'soft' | 'hold' | 'reply' | 'must_reply'
 *   // 直接找她时：
 *   const m = evaluateAction(st, { now, action: 'must_reply', directAddress: true }); // 永远 allowed + mustReply
 */

export const SCHEMA = 'social-initiative.state.v1';
export const POLICY_VERSION = '2026-12-18.1';

export const EVENT_TYPES = Object.freeze([
  'boundary',   // 明确要求收住/停下（谁来定都算证据；owner 权重更高）
  'rejection',  // 具体贡献被否定/挡回（不是问你、别插话、轮不到你…）
  'correction', // 被纠正（事实/归属/理解错）；轻证据，只抬一点门槛
  'ignored',    // 自己起的话头/插话没人接（反馈闭环的负结果）
  'answered',   // 自己起的话头/插话被接住（反馈闭环的正结果）
  'directed',   // 有人直接找她（点名/引用/直接问/直接请求）→ 必回 + 轻微重建
  'reengage',   // 明确重新邀请/解禁（如「你说吧」「没事了」）→ 解除对应边界的克制
  'initiative', // 她自己起题或主动插话（登记待观察，用于后续 answered/ignored 结算）
  'reply',      // 正常接话/回应（不受边界门槛约束）
]);

export const ENV_KINDS = Object.freeze(['group', 'private', 'voice', 'im', 'in_person', 'robot', 'other']);

const RESTRAINT_TYPES = new Set(['boundary', 'rejection', 'correction']);
const REPLY_ACTIONS = new Set(['reply', 'directed', 'must_reply', 'continue']);

// 默认策略：所有数字都是可配置的初始值，不是写死规则。
// 权重含义：同一类事件在 owner / 其他人 / 系统 发生时，作为「证据」的分量。
// 半衰期：证据的连续衰减时间（不是「冷却定时器」；衰减是连续的、没有硬截止）。
export const DEFAULT_POLICY = deepFreeze({
  version: POLICY_VERSION,
  halfLifeMs: {
    boundary: 100 * 60_000,
    rejection: 50 * 60_000,
    correction: 50 * 60_000,
    ignored: 50 * 60_000,
    engagement: 75 * 60_000,
  },
  weight: {
    boundary: { owner: 1.0, other: 0.65, system: 0.5 },
    rejection: { owner: 0.95, other: 0.85, system: 0.5 },
    correction: { owner: 0.4, other: 0.28, system: 0.25 },
    ignored: { owner: 0.5, other: 0.5, system: 0.45 },
    answered: { owner: 0.55, other: 0.5, system: 0.4 },
    directed: { owner: 0.42, other: 0.35, system: 0.3 },
    reengage: { owner: 1.0, other: 0.8, system: 0.5 },
  },
  saturation: { restraint: 1.8, unanswered: 1.6, engagement: 1.4 },
  coolingRelief: 0.55,       // 被接住/被直接找的正面证据按比例抵消多少克制（乘法，不把轻证据一笔勾销）
  baseThreshold: 0.45,       // 中性时的主动门槛
  thresholdSpan: 0.35,       // 克制每 +1，门槛抬多少
  unansweredThresholdSpan: 0.25, // 起题没人接每 +1，门槛抬多少
  interjectPenalty: 0.10,    // 「插进别人正在聊的话题」比「冷场起新题」更敏感
  softBand: 0.12,            // 离门槛差多少以内算 soft（建议降权/优先接话，不拦）
  baseTendency: 0.85,        // 中性时主动开口的意愿
  tendencyDrop: 0.55,
  unansweredTendencyDrop: 0.25,
  driveDropCooling: 0.65,    // drive/proactive 乘数：cooling 每 +1 降多少
  driveDropUnanswered: 0.25, // drive/proactive 乘数：unanswered 每 +1 降多少
  driveMin: 0.2,             // 乘数下限（不归零、不整体降唤醒）
  willingnessTopicFitWeight: 0.55, // 主动意愿 = 切题权重 × fit + 冷却权重 × (1-cooling)
  willingnessCoolingWeight: 0.45,
  hintStrongCooling: 0.55,   // promptHint 用「强克制」措辞的阈值
  hintEngagementMin: 0.25,   // promptHint 里「刚有人接住」的最小 engagement
  baseTopicFit: 0.25,        // 有克制时，至少要多切题才建议主动
  topicFitSpan: 0.5,
  unansweredTopicFitSpan: 0.25,
  pendingWindowMs: 10 * 60_000, // 自己起题后多久没被接 → 可结算为 ignored（观察窗，不是发言计时器）
  pendingMaxAgeMs: 10 * 60_000, // 与观察窗对齐：超过窗的迟到回应/拒绝不再挂到旧起题
  maxItems: 64,
  pruneEpsilon: 0.01,
  neutralCooling: 0.12,      // 低于此视为中性（不约束主动）
  neutralUnanswered: 0.15,
});

export const INITIAL_COUNTS = Object.freeze({
  boundary: 0, rejection: 0, correction: 0, ignored: 0, answered: 0,
  directed: 0, reengage: 0, initiative: 0, reply: 0, autoIgnored: 0,
});

// ---------------------------------------------------------------------------
// 小工具（纯函数）
// ---------------------------------------------------------------------------
function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  for (const k of Object.keys(obj)) deepFreeze(obj[k]);
  return Object.freeze(obj);
}
function isPlainObject(v) { return Boolean(v) && typeof v === 'object' && !Array.isArray(v); }
function clamp01(v) { const n = Number(v); if (!Number.isFinite(n)) return 0; return Math.max(0, Math.min(1, n)); }
function round4(v) { return Math.round(Number(v) * 10000) / 10000; }
function safeInt(v, d = 0) { const n = Number(v); return Number.isFinite(n) ? Math.floor(n) : d; }
function deepMerge(base, over) {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = isPlainObject(v) && isPlainObject(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

/** 合并默认策略与覆盖项；不修改入参。 */
export function mergePolicy(overrides = {}, base = DEFAULT_POLICY) {
  const merged = deepMerge(base, overrides || {});
  merged.version = String(merged.version || POLICY_VERSION);
  return merged;
}
function resolvePolicy(policy) {
  if (!policy) return DEFAULT_POLICY;
  if (policy.weight && policy.halfLifeMs && policy.saturation && policy.baseThreshold != null && policy.pendingWindowMs != null) return policy;
  return mergePolicy(policy);
}

/** 归一化场合：对象 {kind,id,label?} 或字符串 "kind:id"；未知 kind 也接受（不绑平台）。 */
export function normalizeEnv(env) {
  if (isPlainObject(env)) {
    const kind = String(env.kind ?? 'other').trim().toLowerCase().slice(0, 32) || 'other';
    const id = String(env.id ?? env.key ?? '').trim().slice(0, 120);
    const label = env.label ? String(env.label).slice(0, 80) : '';
    return label ? { kind, id, label } : { kind, id };
  }
  const raw = String(env ?? '').trim();
  if (!raw) return { kind: 'other', id: '' };
  const i = raw.indexOf(':');
  if (i > 0) return { kind: raw.slice(0, i).trim().toLowerCase().slice(0, 32) || 'other', id: raw.slice(i + 1).trim().slice(0, 120) };
  return { kind: 'other', id: raw.slice(0, 120) };
}
export function envKey(env) { const e = normalizeEnv(env); return `${e.kind}:${e.id}`; }

function normalizeActor(actor, type) {
  if (type === 'initiative' || type === 'reply') {
    const id = isPlainObject(actor) && actor.id ? String(actor.id).slice(0, 64) : '';
    return id ? { role: 'self', id } : { role: 'self' };
  }
  let role = typeof actor === 'string' ? actor : (actor && actor.role) || 'other';
  role = String(role).trim().toLowerCase();
  // 'self' 保留给 applyEvent 识别并忽略（自己的消息不能把自己记成被拒）；未知角色回退 other。
  if (!['owner', 'other', 'system', 'self'].includes(role)) role = 'other';
  const id = isPlainObject(actor) && actor.id ? String(actor.id).slice(0, 64) : '';
  return id ? { role, id } : { role };
}

/**
 * 归一化事件；未知/非法事件返回 null（上层适配器应回退为「不发事件」，不要瞎猜）。
 * 事件字段（全部平台无关）：
 *   type 必填；at 毫秒时间戳（缺省 now）；env 可选（缺省用 state 的 env）；
 *   actor {role:'owner'|'other'|'system'|'self', id?}（initiative/reply 强制 self）；
 *   strength 0..1（这条证据多强）；confidence 0..1（我们对判定的把握）；
 *   evidence 原话/依据（≤200 字，供解释）；basis 依据标签数组；source 来源标签；
 *   initiativeId 可选（把结果挂到某次起题）；action 仅 initiative 用（initiate|interject）；
 *   clears 仅 reengage 用（'actor'|'all'|'none'）；resolves 可选 false（不让它自动结算待观察起题）。
 */
export function normalizeEvent(raw, { now = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || '').trim().toLowerCase();
  if (!EVENT_TYPES.includes(type)) return null;
  const atNum = Number(raw.at);
  const at = Number.isFinite(atNum) ? Math.max(0, atNum) : now;
  const env = raw.env != null ? normalizeEnv(raw.env) : null;
  const actor = normalizeActor(raw.actor, type);
  const strength = clamp01(raw.strength == null ? 1 : raw.strength);
  const confidence = clamp01(raw.confidence == null ? 1 : raw.confidence);
  const evidence = raw.evidence == null ? '' : String(raw.evidence).slice(0, 200);
  const basis = Array.isArray(raw.basis) ? raw.basis.map((x) => String(x).slice(0, 80)).slice(0, 8) : [];
  const action = raw.action === 'initiate' || raw.action === 'interject' ? raw.action : undefined;
  return {
    type, at, env, actor, strength, confidence, evidence, basis,
    source: raw.source ? String(raw.source).slice(0, 40) : '',
    id: raw.id ? String(raw.id).slice(0, 64) : '',
    initiativeId: raw.initiativeId ? String(raw.initiativeId).slice(0, 64) : '',
    action,
    resolves: raw.resolves,
    clears: raw.clears === 'all' || raw.clears === 'none' || raw.clears === 'actor' ? raw.clears : undefined,
  };
}

function freshCounts() { return { ...INITIAL_COUNTS }; }

/** 新建某个场合的空白状态。 */
export function createState(env, { now = Date.now(), policy = DEFAULT_POLICY } = {}) {
  const e = normalizeEnv(env);
  const pol = resolvePolicy(policy);
  return {
    schema: SCHEMA,
    policyVersion: pol.version || POLICY_VERSION,
    env: e,
    envKey: envKey(e),
    createdAt: now,
    updatedAt: now,
    revision: 0,
    nextSeq: 1,
    restraint: [],
    unanswered: [],
    engagement: [],
    openInitiative: null,
    lastInitiative: null,
    counts: freshCounts(),
    lastEventAt: 0,
    lastBoundaryAt: 0,
    lastRejectionAt: 0,
    lastCorrectionAt: 0,
    lastIgnoredAt: 0,
    lastAnsweredAt: 0,
    lastDirectedAt: 0,
    lastReengageAt: 0,
    lastInitiatedAt: 0,
    lastReplyAt: 0,
  };
}

function sanitizeItem(raw, kind) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || '').trim().toLowerCase();
  if (kind === 'restraint' && !RESTRAINT_TYPES.has(type)) return null;
  if (kind === 'unanswered' && type !== 'ignored') return null;
  if (kind === 'engagement' && !['answered', 'directed', 'reengage'].includes(type)) return null;
  const at = safeInt(raw.at, 0);
  const weight = Number(raw.weight);
  const halfLifeMs = Number(raw.halfLifeMs);
  if (!Number.isFinite(weight) || weight <= 0 || !Number.isFinite(halfLifeMs) || halfLifeMs <= 0 || at <= 0) return null;
  return {
    id: String(raw.id || '').slice(0, 64),
    type,
    at,
    weight: round4(weight),
    halfLifeMs: safeInt(halfLifeMs, 1),
    actorRole: ['owner', 'other', 'system'].includes(raw.actorRole) ? raw.actorRole : 'other',
    actorId: raw.actorId ? String(raw.actorId).slice(0, 64) : '',
    strength: round4(clamp01(raw.strength ?? 1)),
    confidence: round4(clamp01(raw.confidence ?? 1)),
    evidence: raw.evidence ? String(raw.evidence).slice(0, 200) : '',
    basis: Array.isArray(raw.basis) ? raw.basis.map((x) => String(x).slice(0, 80)).slice(0, 8) : [],
    source: raw.source ? String(raw.source).slice(0, 40) : '',
  };
}

/** 加载/修复持久化状态：坏数据/版本不符/场合不符 → 返回干净状态，不抛错。 */
export function normalizeState(raw, env, { now = Date.now() } = {}) {
  const e = normalizeEnv(env ?? raw?.env);
  const fresh = createState(e, { now });
  if (!raw || typeof raw !== 'object' || raw.schema !== SCHEMA) return fresh;
  if (raw.envKey && raw.envKey !== fresh.envKey) return fresh;
  const pick = (arr, kind) => (Array.isArray(arr) ? arr.map((x) => sanitizeItem(x, kind)).filter(Boolean).slice(-256) : []);
  const next = {
    ...fresh,
    createdAt: safeInt(raw.createdAt, now) || now,
    updatedAt: safeInt(raw.updatedAt, now) || now,
    revision: Math.max(0, safeInt(raw.revision, 0)),
    nextSeq: Math.max(1, safeInt(raw.nextSeq, 1)),
    restraint: pick(raw.restraint, 'restraint'),
    unanswered: pick(raw.unanswered, 'unanswered'),
    engagement: pick(raw.engagement, 'engagement'),
    openInitiative: null,
    lastInitiative: null,
    counts: { ...freshCounts(), ...(isPlainObject(raw.counts) ? raw.counts : {}) },
  };
  for (const k of Object.keys(freshCounts())) next.counts[k] = Math.max(0, safeInt(next.counts[k], 0));
  for (const k of ['lastEventAt', 'lastBoundaryAt', 'lastRejectionAt', 'lastCorrectionAt', 'lastIgnoredAt', 'lastAnsweredAt', 'lastDirectedAt', 'lastReengageAt', 'lastInitiatedAt', 'lastReplyAt']) {
    next[k] = Math.max(0, safeInt(raw[k], 0));
  }
  const oi = raw.openInitiative;
  if (oi && typeof oi === 'object' && Number.isFinite(Number(oi.at))) {
    next.openInitiative = {
      id: String(oi.id || `i-${next.nextSeq}`).slice(0, 64),
      at: safeInt(oi.at, 0),
      lastAt: safeInt(oi.lastAt ?? oi.at, 0),
      action: oi.action === 'interject' ? 'interject' : 'initiate',
      burst: Math.max(1, safeInt(oi.burst, 1)),
    };
  }
  const li = raw.lastInitiative;
  if (li && typeof li === 'object' && Number.isFinite(Number(li.at))) {
    next.lastInitiative = {
      id: String(li.id || '').slice(0, 64),
      at: safeInt(li.at, 0),
      action: li.action === 'interject' ? 'interject' : 'initiate',
      outcome: ['answered', 'ignored', 'rejected'].includes(li.outcome) ? li.outcome : 'ignored',
      resolvedAt: safeInt(li.resolvedAt, 0),
      resolvedBy: String(li.resolvedBy || '').slice(0, 24),
    };
  }
  next.nextSeq = Math.max(next.nextSeq, next.restraint.length + next.unanswered.length + next.engagement.length + 1);
  return next;
}

export function serializeState(state) { return JSON.stringify(state, null, 2); }
export function deserializeState(json, env, opts = {}) {
  try { return normalizeState(JSON.parse(String(json)), env ?? JSON.parse(String(json))?.env, opts); } catch { return createState(env, opts); }
}

// ---------------------------------------------------------------------------
// 衰减 / 饱和 / 证据权重
// ---------------------------------------------------------------------------
/** 单条证据在 at 时刻的衰减后权重（指数半衰期；连续，无硬截止）。 */
export function decayedWeight(item, at) {
  if (!item || !Number.isFinite(item.at) || !Number.isFinite(item.weight) || !Number.isFinite(item.halfLifeMs) || item.halfLifeMs <= 0) return 0;
  const age = Math.max(0, at - item.at);
  return item.weight * Math.pow(0.5, age / item.halfLifeMs);
}
export function decayMass(items, at) {
  let sum = 0;
  for (const it of items || []) sum += decayedWeight(it, at);
  return sum;
}
export function saturate(mass, k = 1) {
  const m = Math.max(0, Number(mass) || 0);
  const kk = Math.max(0, Number(k) || 0);
  return 1 - Math.exp(-kk * m);
}
function roleWeight(table, role) {
  if (Number.isFinite(table)) return table;
  if (!table || typeof table !== 'object') return 0;
  const v = table[role];
  if (Number.isFinite(v)) return v;
  return Number.isFinite(table.other) ? table.other : 0;
}
function policyWeight(type, actorRole, pol) {
  if (RESTRAINT_TYPES.has(type)) return roleWeight(pol.weight[type], actorRole);
  if (type === 'ignored') return roleWeight(pol.weight.ignored, actorRole);
  if (type === 'answered') return roleWeight(pol.weight.answered, actorRole);
  if (type === 'directed') return roleWeight(pol.weight.directed, actorRole);
  if (type === 'reengage') return roleWeight(pol.weight.reengage, actorRole);
  return 0;
}
function halfLifeFor(type, pol) {
  if (RESTRAINT_TYPES.has(type)) return pol.halfLifeMs[type] || pol.halfLifeMs.boundary;
  if (type === 'ignored') return pol.halfLifeMs.ignored;
  return pol.halfLifeMs.engagement;
}
function bucketOf(type) {
  if (RESTRAINT_TYPES.has(type)) return 'restraint';
  if (type === 'ignored') return 'unanswered';
  if (['answered', 'directed', 'reengage'].includes(type)) return 'engagement';
  return null;
}

function trimItems(items, { maxItems = 64, now = 0, pruneEpsilon = 0.01 } = {}) {
  const kept = (items || []).filter((it) => decayedWeight(it, now) >= pruneEpsilon);
  if (kept.length <= maxItems) return kept;
  return kept.slice(-maxItems);
}

/** 清理可忽略证据（衰减到很小）并限制历史长度；纯函数。 */
export function compactState(state, { now = Date.now(), policy = DEFAULT_POLICY } = {}) {
  const pol = resolvePolicy(policy);
  return {
    ...state,
    restraint: trimItems(state.restraint, { maxItems: pol.maxItems, now, pruneEpsilon: pol.pruneEpsilon }),
    unanswered: trimItems(state.unanswered, { maxItems: pol.maxItems, now, pruneEpsilon: pol.pruneEpsilon }),
    engagement: trimItems(state.engagement, { maxItems: pol.maxItems, now, pruneEpsilon: pol.pruneEpsilon }),
  };
}

// ---------------------------------------------------------------------------
// 事件 → 状态（纯函数：返回新状态，不修改入参）
// ---------------------------------------------------------------------------
/**
 * 应用一个通用事件。与 state.env 不符的事件会被忽略（场合隔离）。
 * 其余返回新状态；未知/非法事件原样返回。
 */
export function applyEvent(state, rawEvent, { policy = DEFAULT_POLICY, now } = {}) {
  const pol = resolvePolicy(policy);
  const event = normalizeEvent(rawEvent, { now: now ?? Date.now() });
  if (!event) return state;
  const base = state && state.schema === SCHEMA ? state : normalizeState(state, rawEvent?.env, { now: event.at });
  if (event.env && envKey(event.env) !== base.envKey) return base; // 场合隔离：不在别的场合生效
  const at = event.at;
  const next = {
    ...base,
    restraint: [...base.restraint],
    unanswered: [...base.unanswered],
    engagement: [...base.engagement],
    counts: { ...base.counts },
    updatedAt: Math.max(base.updatedAt || 0, at),
    lastEventAt: Math.max(base.lastEventAt || 0, at),
    revision: (base.revision || 0) + 1,
    nextSeq: base.nextSeq || 1,
  };
  const allocId = (prefix) => {
    const id = event.id || `${prefix}-${next.nextSeq}`;
    next.nextSeq += 1;
    return id;
  };
  const pushItem = (type, { weight, actorRole = 'other', actorId = '', strength = 1, confidence = 1, evidence = '', basis = [], source = '', at: itemAt = at, id = '' }) => {
    const bucket = bucketOf(type);
    if (!bucket) return null;
    const w = Number(weight);
    if (!Number.isFinite(w) || w <= 0) return null;
    const hl = halfLifeFor(type, pol);
    if (!Number.isFinite(hl) || hl <= 0) return null;
    const item = {
      id: id || allocId('e'),
      type, at: itemAt, weight: round4(w), halfLifeMs: hl, actorRole, actorId,
      strength: round4(clamp01(strength)), confidence: round4(clamp01(confidence)),
      evidence: String(evidence || '').slice(0, 200), basis: Array.isArray(basis) ? basis.slice(0, 8) : [],
      source: String(source || '').slice(0, 40),
    };
    next[bucket].push(item);
    return item;
  };
  const resolvePending = (outcome, resolvedBy) => {
    if (!next.openInitiative) return;
    next.lastInitiative = {
      ...next.openInitiative,
      outcome,
      resolvedAt: at,
      resolvedBy: String(resolvedBy || ''),
    };
    next.openInitiative = null;
  };
  const matchesPending = (open, event) => {
    if (!open) return false;
    if (event.initiativeId) return event.initiativeId === open.id;
    if (event.resolves === false) return false;
    return at >= open.at && at - open.at <= pol.pendingMaxAgeMs;
  };

  // ── 自己起的题 / 正常接话（不产生克制证据，只登记反馈闭环）──────────────
  if (event.type === 'initiative') {
    const open = next.openInitiative ? { ...next.openInitiative } : null;
    next.openInitiative = open;
    if (open) {
      if (at - open.at > pol.pendingWindowMs) {
        // 上一次起题过了观察窗还没结果：自动结算为「没人接」（负反馈闭环；不是计时器）
        const w = roleWeight(pol.weight.ignored, 'system') * 0.8;
        if (w > 0) {
          pushItem('ignored', {
            weight: w, actorRole: 'system', strength: 0.8, confidence: 0.8,
            evidence: 'observation_window_elapsed', basis: ['auto:stale_initiative'], source: 'observer',
            at: Math.min(at, open.at + pol.pendingWindowMs),
          });
          next.counts.autoIgnored += 1;
          next.counts.ignored += 1;
          next.lastIgnoredAt = Math.max(next.lastIgnoredAt || 0, Math.min(at, open.at + pol.pendingWindowMs));
          next.lastInitiative = { ...open, outcome: 'ignored', resolvedAt: Math.min(at, open.at + pol.pendingWindowMs), resolvedBy: 'auto' };
        }
        next.openInitiative = null;
      } else {
        // 同一轮连续气泡：算同一次起题，不重复登记、不丢原观察起点
        open.burst = (open.burst || 1) + 1;
        open.lastAt = at;
        next.counts.initiative += 1;
        next.lastInitiatedAt = Math.max(next.lastInitiatedAt || 0, at);
        next.openInitiative = { ...open };
        return compactState(next, { now: at, policy: pol });
      }
    }
    const id = allocId('i');
    next.openInitiative = {
      id, at, lastAt: at, burst: 1,
      action: event.action === 'interject' ? 'interject' : 'initiate',
    };
    next.counts.initiative += 1;
    next.lastInitiatedAt = Math.max(next.lastInitiatedAt || 0, at);
    return compactState(next, { now: at, policy: pol });
  }

  if (event.type === 'reply') {
    next.counts.reply += 1;
    next.lastReplyAt = Math.max(next.lastReplyAt || 0, at);
    return compactState(next, { now: at, policy: pol });
  }

  // ── 外部事件（来自 owner / 其他人 / 系统）────────────────────────────────
  const actorRole = event.actor.role;
  if (actorRole === 'self') return base; // 自己的消息不能把自己记成被拒

  // reengage：先按 actor 解除对应克制证据，再作为正面证据入账
  if (event.type === 'reengage') {
    const mode = event.clears || 'actor';
    const actorId = event.actor.id || '';
    if (mode === 'all') next.restraint = [];
    else if (mode === 'actor') {
      next.restraint = next.restraint.filter((it) => {
        if (it.actorRole !== actorRole) return true;
        if (actorId && it.actorId) return it.actorId !== actorId;
        return false;
      });
    }
    next.lastReengageAt = Math.max(next.lastReengageAt || 0, at);
    if (matchesPending(next.openInitiative, event)) resolvePending('answered', 'reengage');
  }

  const weight = policyWeight(event.type, actorRole, pol);
  if (weight > 0) {
    pushItem(event.type, {
      weight: weight * event.strength * event.confidence,
      actorRole, actorId: event.actor.id || '',
      strength: event.strength, confidence: event.confidence,
      evidence: event.evidence, basis: event.basis, source: event.source,
    });
  }
  next.counts[event.type] = (next.counts[event.type] || 0) + 1;
  if (event.type === 'boundary') next.lastBoundaryAt = Math.max(next.lastBoundaryAt || 0, at);
  if (event.type === 'rejection') next.lastRejectionAt = Math.max(next.lastRejectionAt || 0, at);
  if (event.type === 'correction') next.lastCorrectionAt = Math.max(next.lastCorrectionAt || 0, at);
  if (event.type === 'ignored') next.lastIgnoredAt = Math.max(next.lastIgnoredAt || 0, at);
  if (event.type === 'answered') next.lastAnsweredAt = Math.max(next.lastAnsweredAt || 0, at);
  if (event.type === 'directed') next.lastDirectedAt = Math.max(next.lastDirectedAt || 0, at);

  // 反馈闭环：把结果挂到待观察的起题上
  if (['boundary', 'rejection', 'correction'].includes(event.type)) {
    if (matchesPending(next.openInitiative, event)) resolvePending('rejected', event.type);
  } else if (event.type === 'ignored') {
    if (next.openInitiative && (event.initiativeId ? event.initiativeId === next.openInitiative.id : at >= next.openInitiative.at)) {
      resolvePending('ignored', 'ignored');
    }
  } else if (event.type === 'answered' || event.type === 'directed') {
    if (matchesPending(next.openInitiative, event) || (event.type === 'directed' && next.openInitiative && at >= next.openInitiative.at)) {
      resolvePending('answered', event.type);
    }
  }

  return compactState(next, { now: at, policy: pol });
}

export function applyEvents(state, events, opts = {}) {
  let cur = state;
  for (const e of events || []) cur = applyEvent(cur, e, opts);
  return cur;
}

/**
 * 把「自己起题后一段时间没人接」结算为 ignored（观察窗到了才结算；不是发言倒计时）。
 * 上层可在收到新消息/tick 时调用；未到窗口或没有待观察起题 → 原样返回。
 */
export function resolvePending(state, { now = Date.now(), windowMs, policy = DEFAULT_POLICY } = {}) {
  const pol = resolvePolicy(policy);
  const open = state?.openInitiative;
  if (!open) return { state, event: null };
  const win = Number.isFinite(windowMs) ? Math.max(0, windowMs) : pol.pendingWindowMs;
  if (now - open.at < win) return { state, event: null };
  const event = {
    type: 'ignored', at: now, env: state.env, actor: { role: 'system' },
    strength: 0.8, confidence: 0.8, evidence: 'observation_window_elapsed',
    basis: ['observer:resolve_pending'], source: 'observer', initiativeId: open.id,
  };
  return { state: applyEvent(state, event, { policy: pol, now }), event };
}

// ---------------------------------------------------------------------------
// 状态 → 快照（连续倾向/门槛/可解释证据）
// ---------------------------------------------------------------------------
/**
 * 计算当前快照：restraint/unanswered/engagement（0..1 饱和）、cooling（扣掉正面证据后的克制）、
 * initiativeTendency（主动意愿）、initiativeThreshold（主动门槛）、topicFitFloor（主动时至少要多切题）、
 * driveMultiplier（给 drive/proactive 的乘数，0.2..1）、reentry（有没有被重新接回）、topEvidence。
 * 所有值都是当前时刻的连续量；越久越接近中性（不会永久沉默）。
 */
export function getSnapshot(state, { now = Date.now(), policy = DEFAULT_POLICY } = {}) {
  const pol = resolvePolicy(policy);
  const st = state && state.schema === SCHEMA ? state : createState(state?.env ?? 'other:', { now });
  const rawRestraint = decayMass(st.restraint, now);
  const rawUnanswered = decayMass(st.unanswered, now);
  const rawEngagement = decayMass(st.engagement, now);
  const restraint = saturate(rawRestraint, pol.saturation.restraint);
  const unanswered = saturate(rawUnanswered, pol.saturation.unanswered);
  const engagement = saturate(rawEngagement, pol.saturation.engagement);
  // 乘法抵消：engagement 高时克制按比例变小，但不会把轻纠正/残余边界一笔勾销；
  // 这样「被接住」能重建、「被纠正」也不会被刚聊嗨完全盖掉，长期仍靠半衰期归零。
  const cooling = clamp01(restraint * (1 - pol.coolingRelief * engagement));
  const initiativeTendency = clamp01(pol.baseTendency - pol.tendencyDrop * cooling - pol.unansweredTendencyDrop * unanswered);
  const initiativeThreshold = clamp01(pol.baseThreshold + pol.thresholdSpan * cooling + pol.unansweredThresholdSpan * unanswered);
  const topicFitFloor = clamp01(pol.baseTopicFit + pol.topicFitSpan * cooling + pol.unansweredTopicFitSpan * unanswered);
  const driveMin = Math.max(0, Math.min(1, Number(pol.driveMin ?? 0.2)));
  const driveMultiplier = Math.max(driveMin, Math.min(1, 1 - (Number(pol.driveDropCooling ?? 0.65) * cooling) - (Number(pol.driveDropUnanswered ?? 0.25) * unanswered)));
  const neutral = cooling < pol.neutralCooling && unanswered < pol.neutralUnanswered;
  const lastBoundaryAt = Math.max(st.lastBoundaryAt || 0, st.lastRejectionAt || 0, st.lastCorrectionAt || 0);
  const reentry = {
    lastBoundaryAt,
    lastIgnoredAt: st.lastIgnoredAt || 0,
    lastAnsweredAt: st.lastAnsweredAt || 0,
    lastDirectedAt: st.lastDirectedAt || 0,
    lastReengageAt: st.lastReengageAt || 0,
    sinceBoundaryMs: lastBoundaryAt ? Math.max(0, now - lastBoundaryAt) : null,
    sinceLastIgnoredMs: st.lastIgnoredAt ? Math.max(0, now - st.lastIgnoredAt) : null,
    sinceLastAnsweredMs: st.lastAnsweredAt ? Math.max(0, now - st.lastAnsweredAt) : null,
    kind: 'none',
  };
  if (lastBoundaryAt) {
    if (reentry.lastReengageAt > lastBoundaryAt || reentry.lastDirectedAt > lastBoundaryAt) reentry.kind = 'direct';
    else if (reentry.lastAnsweredAt > lastBoundaryAt) reentry.kind = 'answered';
  } else if (st.lastIgnoredAt) {
    if (reentry.lastAnsweredAt > st.lastIgnoredAt || reentry.lastDirectedAt > st.lastIgnoredAt || reentry.lastReengageAt > st.lastIgnoredAt) reentry.kind = 'answered';
  }
  const allItems = [
    ...(st.restraint || []).map((it) => ({ it, bucket: 'restraint' })),
    ...(st.unanswered || []).map((it) => ({ it, bucket: 'unanswered' })),
    ...(st.engagement || []).map((it) => ({ it, bucket: 'engagement' })),
  ];
  const topEvidence = allItems
    .map(({ it, bucket }) => ({ bucket, type: it.type, actorRole: it.actorRole, evidence: it.evidence, at: it.at, decayedWeight: round4(decayedWeight(it, now)), source: it.source }))
    .filter((x) => x.decayedWeight >= 0.01)
    .sort((a, b) => b.decayedWeight - a.decayedWeight)
    .slice(0, 5);
  const activeTypes = [...new Set(allItems.filter(({ it }) => decayedWeight(it, now) >= 0.05).map(({ it }) => it.type))];
  const reasons = [];
  if (cooling >= pol.neutralCooling) reasons.push('restraint_active');
  if (unanswered >= pol.neutralUnanswered) reasons.push('initiative_unanswered');
  if (engagement >= 0.2) reasons.push('recent_engagement');
  if (st.openInitiative) reasons.push('awaiting_uptake');
  if (neutral) reasons.push('neutral');
  const pending = st.openInitiative
    ? { ...st.openInitiative, ageMs: Math.max(0, now - st.openInitiative.at) }
    : null;
  return {
    at: now,
    env: st.env,
    envKey: st.envKey,
    restraint: round4(restraint),
    unanswered: round4(unanswered),
    engagement: round4(engagement),
    cooling: round4(cooling),
    initiativeTendency: round4(initiativeTendency),
    initiativeThreshold: round4(initiativeThreshold),
    topicFitFloor: round4(topicFitFloor),
    driveMultiplier: round4(driveMultiplier),
    neutral,
    reentry,
    pending,
    lastInitiative: st.lastInitiative ? { ...st.lastInitiative } : null,
    activeTypes,
    topEvidence,
    reasons,
    counts: { ...st.counts },
    revision: st.revision || 0,
  };
}

/** 给 prompt/上层提示的通用一句话（没有平台词、没有禁令；中性时为空；阈值走 policy）。 */
export function buildPromptHint(snapshot, policy = DEFAULT_POLICY) {
  if (!snapshot || typeof snapshot !== 'object') return '';
  const pol = resolvePolicy(policy);
  const cooling = Number(snapshot.cooling) || 0;
  const unanswered = Number(snapshot.unanswered) || 0;
  const engagement = Number(snapshot.engagement) || 0;
  const neutralCooling = Number(pol.neutralCooling ?? 0.12);
  const neutralUnanswered = Number(pol.neutralUnanswered ?? 0.15);
  const strongCooling = Number(pol.hintStrongCooling ?? 0.55);
  const engagementMin = Number(pol.hintEngagementMin ?? 0.25);
  if (cooling < neutralCooling && unanswered < neutralUnanswered && !snapshot.pending) return '';
  const parts = [];
  if (cooling >= strongCooling) parts.push('刚才这个场合里有人明确让你收住（或你被纠正过），现在主动起新话头、插进别人话题的意愿偏低。');
  else if (cooling >= neutralCooling) parts.push('刚才这个场合里有人让你收住（或你被纠正过），主动起题和插话的意愿比平时低一点。');
  if (unanswered >= neutralUnanswered) parts.push('你上次自己起的话头没人接，先别追着说；有人接你再顺着聊。');
  if (snapshot.pending) parts.push('你刚起的话头还在等回应，先别连着起新的。');
  if (engagement >= engagementMin && (cooling >= neutralCooling || unanswered >= neutralUnanswered)) parts.push('不过刚有人接过你的话或直接找过你，可以顺着自然聊。');
  if (!parts.length) return '';
  return `（社交分寸：${parts.join('')}先接别人直接找你、叫你、引用你的话；被直接问到、直接请求时照常回应，不受这条影响。）`;
}

/** 便捷：直接从状态取提示（只用于主动机会/起题提示，不注入必回/正常接话）。 */
export function promptHintForState(state, { now = Date.now(), policy = DEFAULT_POLICY } = {}) {
  const pol = resolvePolicy(policy);
  return buildPromptHint(getSnapshot(state, { now, policy: pol }), pol);
}

// ---------------------------------------------------------------------------
// 状态 → 策略（只影响自己起题/主动插话；直接找她/正常接话永不受影响）
// ---------------------------------------------------------------------------
/**
 * 评估一个动作。action：
 *   'initiate'   冷场/空档自己起新话头（受门槛影响）
 *   'interject'  插进别人正在聊的话题（受门槛影响，且更敏感一点）
 *   'reply'      正常接话（不受影响）
 *   'directed' / 'must_reply'  被点名/被引用/被直接问/被叫名字/被直接请求（必回，不受影响）
 *   'continue'   顺着她自己刚被接住的话继续（不受影响）
 * 额外参数：topicFit 0..1（这条与当前话题/场景的贴合度；缺省 0.5）、
 *          directAddress / mustReply 布尔（显式直接找她）。
 *
 * 返回：verdict（'allow'|'soft'|'hold'|'reply'|'must_reply'）、allowed、gated、mustReply、suppressed、
 *       willingness、gate、topicFit、topicFitFloor、driveMultiplier、cooling、unanswered、reentry、
 *       reasons、hint、snapshot。soft = 建议降权/优先只接话（不拦）；hold = 建议不做这次主动（上层可软提醒，
 *       本模块不直接拦截）。
 */
export function evaluateAction(state, {
  now = Date.now(),
  policy = DEFAULT_POLICY,
  action = 'initiate',
  topicFit,
  directAddress = false,
  mustReply = false,
} = {}) {
  const pol = resolvePolicy(policy);
  const snap = getSnapshot(state, { now, policy: pol });
  const act = String(action || 'initiate').toLowerCase();
  const direct = Boolean(mustReply || directAddress || act === 'directed' || act === 'must_reply');
  const replyLike = direct || REPLY_ACTIONS.has(act);
  if (replyLike) {
    const verdict = direct ? 'must_reply' : 'reply';
    return {
      action: act,
      verdict,
      allowed: true,
      gated: false,
      mustReply: direct,
      suppressed: false,
      willingness: null,
      gate: null,
      topicFit: null,
      topicFitFloor: null,
      driveMultiplier: snap.driveMultiplier,
      cooling: snap.cooling,
      unanswered: snap.unanswered,
      engagement: snap.engagement,
      initiativeTendency: snap.initiativeTendency,
      initiativeThreshold: snap.initiativeThreshold,
      reentry: snap.reentry,
      reasons: [...snap.reasons, direct ? 'direct_reply_protected' : 'reply_not_gated'],
      hint: '', // 提示只给主动机会/起题；必回/正常接话不注入
      snapshot: snap,
    };
  }
  const unsolicited = act === 'initiate' ? 'initiate' : 'interject';
  const fit = topicFit == null ? 0.5 : clamp01(topicFit);
  const fitW = Number(pol.willingnessTopicFitWeight ?? 0.55);
  const coolW = Number(pol.willingnessCoolingWeight ?? 0.45);
  const willingness = clamp01(fitW * fit + coolW * (1 - snap.cooling));
  const interjectPenalty = unsolicited === 'interject' ? pol.interjectPenalty * snap.cooling : 0;
  const gate = clamp01(snap.initiativeThreshold + interjectPenalty);
  let verdict;
  let floorApplied = false;
  let belowBand = false;
  const isNeutral = snap.cooling < pol.neutralCooling && snap.unanswered < pol.neutralUnanswered;
  if (isNeutral) {
    verdict = 'allow';
  } else if (willingness < gate - pol.softBand) {
    verdict = 'hold';
    belowBand = true;
  } else if (willingness < gate) {
    verdict = 'soft';
  } else if (fit < snap.topicFitFloor) {
    verdict = 'soft';
    floorApplied = true;
  } else {
    verdict = 'allow';
  }
  const reasons = [...snap.reasons];
  if (unsolicited === 'interject' && snap.cooling >= pol.neutralCooling) reasons.push('interject_more_sensitive');
  if (floorApplied) reasons.push('below_topic_fit_floor');
  if (belowBand) reasons.push('below_gate_band');
  if (isNeutral) reasons.push('neutral_state');
  reasons.push(`verdict_${verdict}`);
  return {
    action: unsolicited,
    verdict,
    // soft 的语义：仍 allowed（不拦），只是 gated（建议降权/优先接话）；只有 hold 才 allowed:false。
    allowed: verdict !== 'hold',
    gated: verdict !== 'allow',
    soft: verdict === 'soft',
    hold: verdict === 'hold',
    mustReply: false,
    suppressed: false,
    willingness: round4(willingness),
    gate: round4(gate),
    topicFit: round4(fit),
    topicFitFloor: snap.topicFitFloor,
    driveMultiplier: snap.driveMultiplier,
    cooling: snap.cooling,
    unanswered: snap.unanswered,
    engagement: snap.engagement,
    initiativeTendency: snap.initiativeTendency,
    initiativeThreshold: snap.initiativeThreshold,
    reentry: snap.reentry,
    reasons,
    hint: buildPromptHint(snap, pol),
    snapshot: snap,
  };
}

// 供测试/审计读取内部纯函数（不是公共 API 承诺）
export const __internals = {
  decayedWeight, decayMass, saturate, roleWeight, policyWeight, trimItems,
  RESTRAINT_TYPES, REPLY_ACTIONS, resolvePolicy,
};
