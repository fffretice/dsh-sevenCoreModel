/**
 * 通用 prompt 编排层（task-60，2026-12-18）
 *
 * 解决的不是「某次唤醒太长」，而是「提示词是一路 append 出来的」这个根因：
 *   · 输入是通用块模型：{ id, kind, priority, layer, stability, text }；
 *     平台/会话/触发原因只是调用方的适配器（QQ 唤醒是第一个调用方，不是核心假设）。
 *   · 跨块近重复句合并：高优先级/更完整版本留一份；安全/身份/隐私关键句至少留一份；
 *     带数字、日期、英文标识、引号原话的「独有事实」不丢；memory/identity/rule 等权威块
 *     不会被别的块删内容（只允许同块去重）。
 *   · 重排：稳定层优先（cacheOrder 打开时严格 L0→L1→L2→L3，保持现有缓存前缀语义）；
 *     默认 attention 顺序：当下情境 → 身份/安全/规矩（L0 原相对顺序不动）→ 记忆/高价值上下文
 *     → 工具/习惯/风格/背景 → 低信号尾块。
 *   · 预算整块选择（C，budget.enabled=true）：mandatory 永远保留（身份/安全/规则/记忆卡/
 *     importantRecall/工具契约/表情策略/当下会话/环境/令牌/任务/通知/初始提示等）；
 *     optional 按「与当下语境的相关度 + priority + 稳定层奖励」整块填充到 targetChars，
 *     放不下就整块隐藏，绝不切块/截断；有隐藏时加一句很短说明；mandatory 超预算只报告 over。
 *   · 不删源数据：本模块只处理传进来的 prompt 文本；源记忆/规则/教学/状态一律不碰。
 *   · 不写死句子/关键词/群号：这里只有通用块元数据、标点级分句、字符 n-gram 相似度、
 *     数字/英文标识/引号原话的事实签名；没有任何平台或中文关键词表。
 *   · killswitch：normalizePromptComposeConfig 缺省 enabled=false；composePrompt 在
 *     enabled=false 时逐字节返回原顺序拼接（与原 bridge 拼接语义一致）。
 *
 * 纯函数模块：不 import 任何项目模块、不读写磁盘/网络/QQ/群号。
 */

export const PROMPT_COMPOSE_VERSION = 1;

/** 通用内容类型（不绑定任何平台；调用方可自行扩展 kind，未登记时按 other 处理）。 */
export const BLOCK_KINDS = Object.freeze({
  identity: 'identity',   // 我是谁、人格、关系
  safety: 'safety',       // 安全/隐私/不可逆边界
  rule: 'rule',           // 行为规矩、教学、承诺
  context: 'context',     // 当下情境、状态、记忆召回、证据
  memory: 'memory',       // 长期/近期记忆卡、主题、回顾
  habit: 'habit',         // 习惯、表达倾向、自主行动倾向
  tool: 'tool',           // 工具契约、令牌、引用 id、使用指导
  style: 'style',         // 说话风格、收尾/回复样式
  other: 'other',
});

/** kind 缺省优先级（越大越靠前；只在调用方未给 priority 时兜底）。 */
export const KIND_DEFAULT_PRIORITY = Object.freeze({
  identity: 100,
  safety: 95,
  rule: 85,
  context: 60,
  memory: 55,
  habit: 40,
  tool: 40,
  style: 40,
  other: 50,
});

/** 稳定层（沿用现有 promptCacheOrder 四层；L0 全局恒定 → L3 每轮动态）。 */
export const LAYER_ORDER = Object.freeze({ L0: 0, L1: 1, L2: 2, L3: 3 });

/** attention 顺序的带（数值越小越靠前）。 */
export const ORDER_BANDS = Object.freeze({
  NOW: 0,        // 本轮会话/环境/当下状态/令牌/待办
  CORE: 1,       // 身份/安全/规矩（L0 原相对顺序，前缀稳定）
  MEMORY: 2,     // 记忆卡/召回/主题/场景规矩/高价值上下文
  BACKGROUND: 3, // 工具指导/表情/风格/背景/兴趣
  TAIL: 4,       // 低信号状态与可选提示
});

/**
 * 第一个调用方（唤醒 prompt）的块元数据表。这里只有块 id → 通用 kind/priority/band/dedupe，
 * 没有平台词、群号、句子或关键词；其他调用方可以不传 profile，直接在自己的块里给字段。
 *   dedupe:
 *     - 'authority'：权威块（身份/规矩/安全/记忆卡/工具契约/教学）——别的块不能删它；
 *                    允许同块内清理重复句（保留更完整/先出现的一份）。
 *     - 'allow'    ：普通块——可被更高优先级块去重。
 *     - 'never'    ：事件流/时间线（重复行有语义，例如同一时刻连续两条同样消息）——完全不动。
 */
const p = (kind, priority, orderBand, dedupe = 'allow', budgetRole = '') => ({ kind, priority, orderBand, dedupe, ...(budgetRole ? { budgetRole } : {}) });

const RAW_WAKE_BLOCK_PROFILES = {
  // ── 当下情境 / 会话守卫 / 令牌 / 待办（band 0；先看眼前）─────────────────
  sessionGuard: p('context', 101, ORDER_BANDS.NOW, 'authority'),
  ownerNotice: { ...p('context', 99, ORDER_BANDS.NOW, 'never'), layerFront: true },
  evidence: p('context', 99, ORDER_BANDS.NOW),
  environmentTimeline: p('context', 98, ORDER_BANDS.NOW, 'never'),
  directAsk: p('context', 97, ORDER_BANDS.NOW),
  situation: p('context', 96, ORDER_BANDS.NOW),
  ailment: p('context', 95, ORDER_BANDS.NOW, 'never'),
  pendingRequest: p('context', 94, ORDER_BANDS.NOW),
  focusHint: p('context', 92, ORDER_BANDS.NOW),
  timeGap: p('context', 90, ORDER_BANDS.NOW, 'never'),
  causalRequest: p('context', 88, ORDER_BANDS.NOW),
  token: p('tool', 86, ORDER_BANDS.NOW),
  tasks: p('context', 82, ORDER_BANDS.NOW),
  multiSpeaker: p('context', 80, ORDER_BANDS.NOW),
  freshness: p('context', 78, ORDER_BANDS.NOW),
  quoteHint: p('tool', 76, ORDER_BANDS.NOW, 'allow', 'optional'),
  envHintSlot: p('context', 74, ORDER_BANDS.NOW),
  selfReview: p('context', 72, ORDER_BANDS.NOW),
  taskAnnounce: p('context', 70, ORDER_BANDS.NOW),
  ownerUnanswered: p('context', 68, ORDER_BANDS.NOW),
  lateTurn: p('context', 66, ORDER_BANDS.NOW),
  mood: p('context', 64, ORDER_BANDS.NOW),
  participation: p('context', 62, ORDER_BANDS.NOW),
  wake: p('context', 60, ORDER_BANDS.NOW),
  status: p('context', 58, ORDER_BANDS.NOW),
  presence: p('context', 54, ORDER_BANDS.NOW),

  // ── 稳定核心（L0，band 1；attention 模式下保持 L0 原相对顺序）─────────────
  identity: p('identity', 100, ORDER_BANDS.CORE, 'authority'),
  persona: p('identity', 99, ORDER_BANDS.CORE, 'authority'),
  rules: p('rule', 98, ORDER_BANDS.CORE, 'authority'),
  virtue: p('identity', 97, ORDER_BANDS.CORE, 'authority'),
  shieldTag: p('safety', 95, ORDER_BANDS.CORE, 'authority'),
  tokenGuard: p('safety', 94, ORDER_BANDS.CORE, 'authority'),
  admin: p('identity', 92, ORDER_BANDS.CORE, 'authority'),
  provenance: p('rule', 88, ORDER_BANDS.CORE, 'authority'),
  preSleep: p('habit', 86, ORDER_BANDS.CORE, 'authority', 'mandatory'),
  imageSend: p('safety', 84, ORDER_BANDS.CORE, 'authority'),
  antiAi: p('style', 82, ORDER_BANDS.CORE, 'authority', 'mandatory'),
  selfLook: p('identity', 74, ORDER_BANDS.CORE, 'authority'),
  role: p('identity', 70, ORDER_BANDS.CORE, 'authority'),
  whoAmI: p('identity', 76, ORDER_BANDS.CORE, 'authority'),
  name: p('identity', 60, ORDER_BANDS.CORE, 'authority'),
  shield: p('safety', 90, ORDER_BANDS.CORE),

  // ── 记忆 / 高价值上下文（band 2）─────────────────────────────────────────
  memoryCard: p('memory', 94, ORDER_BANDS.MEMORY, 'authority', 'mandatory'),
  causalScene: p('context', 78, ORDER_BANDS.MEMORY),
  importantRecall: p('memory', 70, ORDER_BANDS.MEMORY, 'authority', 'mandatory'),
  cultureIndex: p('rule', 66, ORDER_BANDS.MEMORY, 'authority', 'optional'),
  teachUsage: p('rule', 84, ORDER_BANDS.MEMORY, 'authority', 'mandatory'),
  causalPredict: p('context', 62, ORDER_BANDS.MEMORY),
  style: p('style', 60, ORDER_BANDS.MEMORY, 'allow', 'optional'),
  wish: p('memory', 60, ORDER_BANDS.MEMORY),
  pledge: p('habit', 58, ORDER_BANDS.MEMORY),
  topicIndex: p('memory', 58, ORDER_BANDS.MEMORY),
  teachReview: p('rule', 56, ORDER_BANDS.MEMORY, 'authority', 'mandatory'),
  learn: p('rule', 55, ORDER_BANDS.MEMORY, 'authority', 'mandatory'),
  reflect: p('memory', 54, ORDER_BANDS.MEMORY),
  recall: p('memory', 52, ORDER_BANDS.MEMORY),
  prefetchHint: p('context', 50, ORDER_BANDS.MEMORY),
  // 2026-12-18（C 调优）：进行中话题/群友印象属于当下情境（contextual），priority 50→60，避免被目录/回顾挤出；
  memory: { ...p('memory', 50, ORDER_BANDS.MEMORY, 'authority', 'mandatory'), contextual: true },
  topics: { ...p('context', 88, ORDER_BANDS.MEMORY, 'allow', 'mandatory'), contextual: true },
  crossSession: p('memory', 46, ORDER_BANDS.MEMORY),
  experience: p('memory', 44, ORDER_BANDS.MEMORY),
  search: p('memory', 42, ORDER_BANDS.MEMORY),
  outcomes: p('context', 40, ORDER_BANDS.MEMORY),
  patron: p('memory', 40, ORDER_BANDS.MEMORY),
  doneHistory: p('context', 38, ORDER_BANDS.MEMORY),
  conceptRecall: p('memory', 38, ORDER_BANDS.MEMORY),
  researchNote: p('memory', 36, ORDER_BANDS.MEMORY),
  narrative: p('memory', 44, ORDER_BANDS.MEMORY),
  recentEventsFirstTurn: p('context', 42, ORDER_BANDS.MEMORY),
  selfTime: p('context', 34, ORDER_BANDS.MEMORY),

  // ── 工具 / 习惯 / 风格 / 背景（band 3）───────────────────────────────────
  toolGuide: p('tool', 96, ORDER_BANDS.MEMORY, 'authority', 'mandatory'),
  causalStyle: p('style', 50, ORDER_BANDS.BACKGROUND),
  causal: p('context', 46, ORDER_BANDS.BACKGROUND),
  closure: { ...p('style', 46, ORDER_BANDS.BACKGROUND, 'allow', 'optional'), contextual: true },
  image: p('context', 45, ORDER_BANDS.BACKGROUND),
  vision: p('context', 45, ORDER_BANDS.BACKGROUND),
  voice: p('context', 45, ORDER_BANDS.BACKGROUND),
  recentLinks: p('context', 45, ORDER_BANDS.BACKGROUND),
  drive: p('context', 44, ORDER_BANDS.BACKGROUND),
  causality: p('context', 44, ORDER_BANDS.BACKGROUND),
  causalTime: p('context', 44, ORDER_BANDS.BACKGROUND),
  unknownTopic: p('context', 40, ORDER_BANDS.BACKGROUND),
  observation: p('context', 40, ORDER_BANDS.BACKGROUND),
  postClosureReflection: p('context', 38, ORDER_BANDS.BACKGROUND),
  realityIntel: p('context', 38, ORDER_BANDS.BACKGROUND),
  featureAnnounce: p('context', 30, ORDER_BANDS.BACKGROUND),
  biliFullwatch: p('context', 36, ORDER_BANDS.BACKGROUND),
  selfBody: p('context', 36, ORDER_BANDS.BACKGROUND),
  bili: p('memory', 92, ORDER_BANDS.MEMORY, 'authority', 'mandatory'),
  biliRecommend: p('memory', 90, ORDER_BANDS.MEMORY, 'authority', 'mandatory'),
  reply: p('style', 34, ORDER_BANDS.BACKGROUND),
  sticker: p('habit', 32, ORDER_BANDS.BACKGROUND, 'allow', 'mandatory'),
  speaker: p('context', 32, ORDER_BANDS.BACKGROUND),
  night: p('context', 30, ORDER_BANDS.BACKGROUND),
  peak: p('context', 30, ORDER_BANDS.BACKGROUND),
  historyHint: p('context', 30, ORDER_BANDS.BACKGROUND),
  scout: p('context', 30, ORDER_BANDS.BACKGROUND),
  curiosity: p('context', 30, ORDER_BANDS.BACKGROUND),
  stickerMatch: p('tool', 28, ORDER_BANDS.BACKGROUND),
  fishtalk: p('style', 25, ORDER_BANDS.BACKGROUND),
  exclaim: p('style', 24, ORDER_BANDS.BACKGROUND),
  echo: p('style', 24, ORDER_BANDS.BACKGROUND),
  universal: p('context', 24, ORDER_BANDS.BACKGROUND),
  predict: p('habit', 24, ORDER_BANDS.BACKGROUND),
  draw: p('tool', 22, ORDER_BANDS.BACKGROUND),
  stickerMood: p('habit', 20, ORDER_BANDS.BACKGROUND),
  stickerCount: p('habit', 20, ORDER_BANDS.BACKGROUND),
  quota: p('context', 20, ORDER_BANDS.BACKGROUND),
  kfc: p('context', 20, ORDER_BANDS.BACKGROUND),
  wallet: p('context', 18, ORDER_BANDS.BACKGROUND),
  stickerExplore: p('tool', 18, ORDER_BANDS.BACKGROUND),
  effect: p('context', 14, ORDER_BANDS.BACKGROUND),
  proactive: p('habit', 40, ORDER_BANDS.BACKGROUND),
  voiceOpportunity: p('context', 36, ORDER_BANDS.BACKGROUND),
  patienceTone: p('style', 34, ORDER_BANDS.BACKGROUND),
  lowBattery: p('context', 32, ORDER_BANDS.BACKGROUND),
  fishGuard: p('safety', 80, ORDER_BANDS.CORE, 'authority'),
  curiosityDrive: p('context', 36, ORDER_BANDS.BACKGROUND),
  initialPrompt: { ...p('context', 72, ORDER_BANDS.NOW), layerFront: true },
  teachingReview: p('rule', 52, ORDER_BANDS.MEMORY, 'authority', 'mandatory'),
  envHintSlotLegacy: p('context', 50, ORDER_BANDS.NOW),
};
// 2026-12-18（C 三审 P1-2）：缺省保守——只有显式列入 optional 的低信号/背景块才参与预算隐藏；
// 其余（身份/安全/规矩/记忆卡/工具契约/行为提示/未知块）默认 mandatory，换平台/新增块不会默认被藏。
const WAKE_OPTIONAL_IDS = new Set([
  'quoteHint', 'cultureIndex', 'style', 'closure', 'topicIndex', 'reflect', 'recall', 'prefetchHint',
  'causalScene', 'causalPredict', 'causalStyle', 'causal', 'causality', 'causalTime',
  'crossSession', 'experience', 'search', 'outcomes', 'patron', 'doneHistory', 'conceptRecall',
  'recentEventsFirstTurn', 'selfTime', 'observation', 'realityIntel', 'featureAnnounce',
  'biliFullwatch', 'selfBody', 'stickerExplore', 'unknownTopic', 'pledge',
]);
export const DEFAULT_WAKE_BLOCK_PROFILES = Object.freeze(Object.fromEntries(
  Object.entries(RAW_WAKE_BLOCK_PROFILES).map(([id, meta]) => [id, WAKE_OPTIONAL_IDS.has(id) ? { ...meta, budgetRole: 'optional' } : meta])
));

/** 归一化块：调用方给的字段优先；缺的从 profile / kind / layer 兜底。保持纯函数。 */
export function normalizeBlocks(rawBlocks, opts = {}) {
  const profiles = opts.profiles || DEFAULT_WAKE_BLOCK_PROFILES;
  const list = Array.isArray(rawBlocks) ? rawBlocks : [];
  return list.map((raw, index) => {
    const src = typeof raw === 'string' ? { text: raw } : (raw && typeof raw === 'object' ? raw : {});
    const id = String(src.id == null ? `block-${index}` : src.id);
    const profile = (profiles && profiles[id] && typeof profiles[id] === 'object') ? profiles[id] : {};
    // 层归属：块自带 > profile > 调用方的层解析器（如 bridge 的 WAKE_PROMPT_BLOCK_LAYERS）> L3
    let layer = 'L3';
    if (src.layer && Object.prototype.hasOwnProperty.call(LAYER_ORDER, src.layer)) layer = src.layer;
    else if (profile.layer && Object.prototype.hasOwnProperty.call(LAYER_ORDER, profile.layer)) layer = profile.layer;
    else if (typeof opts.layerOf === 'function') {
      const resolved = opts.layerOf(id);
      if (resolved && Object.prototype.hasOwnProperty.call(LAYER_ORDER, resolved)) layer = resolved;
    }
    const kindRaw = src.kind || profile.kind || 'other';
    const kind = Object.prototype.hasOwnProperty.call(BLOCK_KINDS, kindRaw) ? kindRaw : 'other';
    const priority = Number.isFinite(Number(src.priority)) ? Number(src.priority)
      : (Number.isFinite(Number(profile.priority)) ? Number(profile.priority) : (KIND_DEFAULT_PRIORITY[kind] ?? 50));
    const dedupeRaw = src.dedupe || profile.dedupe || 'allow';
    const dedupe = ['authority', 'allow', 'never'].includes(dedupeRaw) ? dedupeRaw : 'allow';
    let orderBand = Number.isFinite(Number(src.orderBand)) ? Number(src.orderBand)
      : (Number.isFinite(Number(profile.orderBand)) ? Number(profile.orderBand) : null);
    if (orderBand == null) orderBand = inferOrderBand({ kind, layer, priority });
    const stability = src.stability || (layer === 'L0' ? 'static' : layer === 'L1' ? 'session' : layer === 'L2' ? 'daily' : 'dynamic');
    // 2026-12-18（三审 P0-2）：安全/身份/记忆/规矩默认权威（不允许近重复/跨块吸收）；未知块默认也保守。
    // 调用方可在块上显式 dedupe 覆盖；profile 的 allow 不再能把这些 kind 降成可删。
    const safeKind = ['safety', 'identity', 'memory', 'rule', 'other'].includes(kind);
    const finalDedupe = Object.prototype.hasOwnProperty.call(src, 'dedupe') && src.dedupe
      ? src.dedupe
      : (safeKind ? 'authority' : (profile.dedupe || 'allow'));
    // 2026-12-18（task C）：预算角色。显式字段优先：budgetRole（mandatory|optional）或 mandatory 布尔；
    // 没给则用 profile.budgetRole；再没有就按通用 kind/orderBand 在 resolveBudgetRole 里兜底。
    // 这样核心不认识任何平台块名，QQ 只是在自己的 profile 里标显式字段。
    const roleRaw = src.budgetRole
      || (typeof src.mandatory === 'boolean' ? (src.mandatory ? 'mandatory' : 'optional') : '')
      || profile.budgetRole
      || '';
    const budgetRole = ['mandatory', 'optional'].includes(roleRaw) ? roleRaw : '';
    // 当前情境类块（进行中的话题/收尾/引用提示）：只用于算 optional 的「与当下相关度」，不决定去留。
    const contextual = src.contextual === true || profile.contextual === true;
    return {
      id,
      kind,
      priority,
      layer,
      stability,
      orderBand,
      dedupe: finalDedupe,
      budgetRole,
      contextual,
      layerFront: src.layerFront === true || profile.layerFront === true,
      text: src.text == null ? '' : String(src.text),
      index,
    };
  });
}

/**
 * 通用预算角色（mandatory / optional）：
 *   - 显式 budgetRole / mandatory 优先；
 *   - **缺省 conservative：全部 mandatory**；只有显式 budgetRole='optional' 才进入预算隐藏。
 *   - QQ 适配器在 profile 里用 WAKE_OPTIONAL_IDS 显式列出低信号/背景块；身份/安全/规矩/记忆卡/工具契约/
 *     行为提示/指令/未知块都默认保留。
 * 适配器可用 profile.budgetRole 或块上的 budgetRole/mandatory 覆盖；核心不依赖块 id。
 */
export function resolveBudgetRole(block) {
  const b = block || {};
  const explicit = b.budgetRole
    || (typeof b.mandatory === 'boolean' ? (b.mandatory ? 'mandatory' : 'optional') : '');
  if (explicit === 'mandatory' || explicit === 'optional') return explicit;
  // 2026-12-18（C 三审）：缺省保守全部 mandatory（含 memory/tool/habit/style/context/未知）；
  // 只有显式 budgetRole='optional'（或 profile 的 WAKE_OPTIONAL_IDS）才参与隐藏；新平台/新增块不会默认被藏。
  return 'mandatory';
}

function inferOrderBand({ kind, layer, priority }) {
  if (layer === 'L0') return ORDER_BANDS.CORE;
  if (kind === 'identity' || kind === 'safety') return ORDER_BANDS.CORE;
  if (kind === 'rule' || kind === 'memory') return ORDER_BANDS.MEMORY;
  if (kind === 'tool' || kind === 'style' || kind === 'habit') return ORDER_BANDS.BACKGROUND;
  if (kind === 'context') {
    if (priority >= 80) return ORDER_BANDS.NOW;      // 高优先级情境 = 眼前的事
    if (priority >= 60) return ORDER_BANDS.MEMORY;   // 中优先级情境 = 近期/高价值上下文
  }
  return ORDER_BANDS.TAIL;
}

/** 归一化 config.socialV2.promptCompose（缺省 = 关闭 = killswitch）。 */
export function normalizePromptComposeConfig(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const enabled = obj.enabled === true;
  const clamp = (v, lo, hi, d) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
  };
  return {
    enabled,
    // shadow=true：照常计算并出报告，但调用方仍用旧顺序输出（零风险灰度）
    shadow: obj.shadow === true,
    dedupe: obj.dedupe !== false,
    order: obj.order === 'layer' ? 'layer' : 'attention',
    dedupeNear: clamp(obj.dedupeNear, 0.6, 1, 0.80),
    dedupeContain: clamp(obj.dedupeContain, 0.8, 1, 0.94),
    minUnitChars: clamp(obj.minUnitChars, 8, 80, 14),
    // 2026-12-18（task C）：预算选择。enabled 缺省 false（= 仍只做 B 的重排+安全去重，向后兼容）；
    // 打开后按「mandatory 永远保留 + optional 按相关度/priority 整块填充」选块，绝不截断块/句。
    budget: {
      enabled: obj.budget?.enabled === true,
      targetChars: clamp(obj.budget?.targetChars, 0, 200000, 0),
      warnChars: clamp(obj.budget?.warnChars, 0, 200000, 26000),
      relevanceWeight: clamp(obj.budget?.relevanceWeight, 0, 200, 40),
      stabilityBonus: clamp(obj.budget?.stabilityBonus, 0, 100, 0),
      contextChars: clamp(obj.budget?.contextChars, 500, 20000, 6000),
      note: typeof obj.budget?.note === 'string' ? String(obj.budget.note).slice(0, 200) : null,
    },
  };
}

// ── 文本切分与相似度（纯字符/标点级；无关键词表）──────────────────────────────

const SENTENCE_ENDS = new Set(['。', '！', '？', '!', '?', '；', ';']);
const OPEN_CLOSE = [
  ['「', '」'], ['『', '』'], ['（', '）'], ['(', ')'], ['“', '”'], ['"', '"'], ['【', '】'], ['[', ']'],
];

/** 按行、句末标点切句，保留原字符（重建时不改动未命中的文本）。 */
function splitLineSentences(line) {
  const out = [];
  let start = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (SENTENCE_ENDS.has(line[i])) {
      out.push(line.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < line.length) out.push(line.slice(start));
  return out;
}

/** 句内括号/引号是否不配对（起点在句中、终点在句外的碎片不参与去重，防删半截引文）。 */
function isFragment(unit) {
  const text = String(unit);
  for (const [open, close] of OPEN_CLOSE) {
    if (open === close) {
      const n = text.split(open).length - 1;
      if (n % 2 === 1) return true;
    } else {
      const a = text.split(open).length - 1;
      const b = text.split(close).length - 1;
      // 2026-12-18（三审 P1-1）：开/闭任一端不配对都算碎片——否则「（第一句。第二句。）」删第一句会留下孤立「）」
      if (a !== b) return true;
    }
  }
  return false;
}

const QUOTE_PAIRS = [['「', '」'], ['『', '』'], ['“', '”']];

/** 行内引号深度（引号里的句子可能只是半截引文；括号里的政策句允许合并，引号里的不允许）。 */
function quoteDepthBefore(line, pos) {
  let depth = 0;
  for (let i = 0; i < pos; i += 1) {
    const ch = line[i];
    for (const [open, close] of QUOTE_PAIRS) {
      if (ch === open) depth += 1;
      else if (ch === close && depth > 0) depth -= 1;
    }
  }
  return depth;
}

function tailClosers(unit) {
  const m = String(unit).match(/[）)\]】」』]+$/);
  return m ? m[0] : '';
}

/** 归一化：去标点/空白/标记符号，英文小写。只用于比较，不改输出。 */
export function normalizeForMatch(text) {
  return String(text)
    .replace(/[\s*#\-—–·•（）()【】「」『』“”"'`，。！？；：、,.!?;:…~～]/g, '')
    .replace(/[A-Za-z0-9]+/g, (m) => m.toLowerCase());
}

function bigrams(s, n = 2) {
  const set = new Set();
  for (let i = 0; i + n <= s.length; i += 1) set.add(s.slice(i, i + n));
  return set;
}

function containment(small, big) {
  if (!small.size) return 0;
  let hit = 0;
  for (const x of small) if (big.has(x)) hit += 1;
  return hit / small.size;
}

function dice(a, b) {
  if (!a.size && !b.size) return 1;
  let hit = 0;
  for (const x of a) if (b.has(x)) hit += 1;
  return (2 * hit) / (a.size + b.size);
}

/**
 * 事实签名：数字/日期、英文标识（工具名/ID/缩写）、引号/书名号里的原话。
 * 去重时，候选句里的每个事实 token 都必须能在保留句或本块其他位置找到，否则不删。
 */
export function factTokens(text) {
  const out = new Set();
  const s = String(text);
  for (const m of s.matchAll(/\d+(?:[.\/-]\d+)*/g)) out.add(m[0]);
  for (const m of s.matchAll(/[A-Za-z][A-Za-z0-9_./-]*/g)) out.add(m[0].toLowerCase());
  for (const m of s.matchAll(/[「『“"《‘]([^」』”"》’]{2,})[」』”"》’]/g)) out.add(normalizeForMatch(m[1]));
  // 2026-12-18（三审 P0-1）：中文数字/日期也是事实——「十二月十八日」vs「十二月十九日」不能被当重复
  for (const m of s.matchAll(/[一二三四五六七八九十百千万零〇两]+(?:月|日|号|年|岁|天|周|次|个|点|分|元|块|成|折|层|种|位|条|步)?/g)) out.add(m[0]);
  return out;
}

/**
 * 语义差守护（2026-12-18 三审 P0-1）：否定/条件/模态/先后/范围等翻转，语义相反但字面很像；
 * 只改 1–2 个字相似度仍 0.89–0.94，必须单独比对这些 token，不同就不合并。
 * 这是通用语法类，不绑定任何平台/领域词。
 */
function semanticTokens(text) {
  const s = String(text || '');
  const out = new Set();
  const groups = [
    /不要|不能|不可|不得|不许|不准|不该|不应|不用|不必|不需要|没有|没|未|别|勿|莫|禁止|避免|拒绝|绝不|决不|不/g,
    /如果|假如|假设|只要|只有|除非|否则|不然|若|当|一旦|万一/g,
    /应该|应当|必须|需要|可以|可|能|会|要|得|值得|允许|不准|禁止/g,
    /之前|之后|以前|以后|先|再|才|就|最后|首先|然后|接着|随后/g,
    /所有|任何|全部|每个|有些|部分|至少|最多|只有|唯一|其他|别的|另/g,
    /一定|肯定|绝对|或许|可能|大概|也许|未必|不一定/g,
    /和|或|且|但|但是|而|却|虽然|不过|因此|所以/g,
  ];
  for (const re of groups) for (const m of s.matchAll(re)) out.add(m[0]);
  return [...out].sort().join('|');
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let c = 0;
  let i = 0;
  while ((i = haystack.indexOf(needle, i)) !== -1) { c += 1; i += needle.length; }
  return c;
}

function buildUnits(blocks) {
  const units = [];
  for (const block of blocks) {
    if (!block.text) continue;
    const lines = block.text.split('\n');
    let offset = 0;
    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li];
      const sentences = splitLineSentences(line);
      let local = 0;
      for (let si = 0; si < sentences.length; si += 1) {
        const raw = sentences[si];
        const norm = normalizeForMatch(raw);
        if (norm.length >= 8) {
          const quoteStart = quoteDepthBefore(line, local);
          const quoteEnd = quoteDepthBefore(line, local + raw.length);
          units.push({
            blockId: block.id,
            lineIndex: li,
            sentenceIndex: si,
            offset: offset + local,
            raw,
            norm,
            bigrams: bigrams(norm),
            facts: factTokens(raw),
            // 引号里/跨引号的半截句不删；括号内的整句政策可以删（删完把闭合括号还回去）。
            fragment: isFragment(raw) || quoteStart > 0 || quoteEnd > 0,
          });
        }
        local += raw.length;
      }
      offset += line.length + 1;
    }
  }
  return units;
}

/** 评估候选句 u 是否能被「保留句」r 安全合并；返回 {score} 或 null。 */
function matchUnit(u, r, { near, contain, minUnitChars, repTextNorm, exactOnly }) {
  if (u.norm === r.norm) return { score: 1, kind: 'exact' };
  // 2026-12-18（三审 P0-1/P1-2）：权威/安全/身份/记忆/规矩块只认完全重复；近重复只允许 allow 块。
  if (exactOnly) return null;
  // 语义差守护：否定/条件/模态/先后/中文数字日期不同 → 不合并（避免把相反句删掉）
  if (semanticTokens(u.raw) !== semanticTokens(r.raw)) return null;
  if (u.norm.length < minUnitChars || r.norm.length < 8) return null;
  const covU = containment(u.bigrams, r.bigrams); // 候选有多少被保留句覆盖
  const covR = containment(r.bigrams, u.bigrams); // 保留句有多少在候选里
  const d = dice(u.bigrams, r.bigrams);
  let score = 0;
  if (covU >= contain && covR >= 0.55) score = covU;
  else if (d >= near && covU >= 0.84 && covR >= 0.70) score = d;
  if (!score) return null;

  // 事实不丢：候选句的每个数字/英文标识/引号原话，要么在保留句里，要么在本块别处还出现过。
  for (const fact of u.facts) {
    if (repTextNorm.includes(fact)) continue;
    const blockCount = countOccurrences(u.blockNorm, fact);
    const unitCount = countOccurrences(u.norm, fact);
    if (blockCount > unitCount) continue;
    return null;
  }
  // 保留句里如果有候选没有的「强事实」（数字/引号），说明保留句更完整，可留；不额外拦截。
  return { score, kind: 'near' };
}

/**
 * 跨块 + 同块近重复句合并。返回新的 blocks 数组与 merged 记录。
 * 规则：
 *   1) 保留方优先级更高（或同优先级更靠前、同块更靠前）；权威块不会被别的块删；
 *   2) memory/rule/identity 等权威块只在同块内去重，且同类重复保留先出现的/更完整的一份；
 *   3) 事件流块（dedupe='never'）完全不动；
 *   4) 任何带数字/英文标识/引号原话的候选句，事实没被覆盖就不删；
 *   5) 只按句（行内句末标点）删；括号/引号不配对的碎片不删，避免删半截引文。
 */
export function dedupeBlocks(blocks, opts = {}) {
  const near = Number.isFinite(Number(opts.dedupeNear)) ? Number(opts.dedupeNear) : 0.80;
  const contain = Number.isFinite(Number(opts.dedupeContain)) ? Number(opts.dedupeContain) : 0.94;
  const minUnitChars = Number.isFinite(Number(opts.minUnitChars)) ? Number(opts.minUnitChars) : 14;
  const removed = [];

  if (opts.dedupe === false) {
    return { blocks: blocks.map((b) => ({ ...b })), removed };
  }

  const units = buildUnits(blocks);
  const unitsByBlock = new Map();
  const blockById = new Map();
  for (const b of blocks) {
    blockById.set(b.id, b);
    unitsByBlock.set(b.id, []);
  }
  for (const u of units) {
    const b = blockById.get(u.blockId);
    u.block = b;
    u.blockNorm = normalizeForMatch(b.text);
    unitsByBlock.get(u.blockId).push(u);
  }

  // 从低优先级开始处理：先删低优先级的副本，保留高优先级的代表。
  const candidates = blocks
    .map((b, i) => ({ b, i }))
    .sort((a, b) => (a.b.priority - b.b.priority) || (b.i - a.i));

  const removedKeys = new Set();
  for (const { b: cand } of candidates) {
    if (cand.dedupe === 'never') continue;
    const list = unitsByBlock.get(cand.id) || [];
    for (const u of list) {
      if (removedKeys.has(`${cand.id}|${u.lineIndex}|${u.sentenceIndex}`)) continue;
      if (u.fragment || u.norm.length < 8) continue;

      let best = null;
      for (const rep of blocks) {
        if (rep.id === cand.id) {
          // 同块：只由更靠前的句子保留（权威块也允许同块去重）
        } else {
          if (cand.dedupe === 'authority') continue;       // 权威块不被跨块删
          if (rep.dedupe === 'never') continue;
          const repHigher = rep.priority > cand.priority || (rep.priority === cand.priority && rep.index < cand.index);
          if (!repHigher) continue;
        }
        const repUnits = unitsByBlock.get(rep.id) || [];
        const repTextNorm = normalizeForMatch(rep.text);
        for (const r of repUnits) {
          if (r.blockId === cand.id && r.offset >= u.offset) continue;
          if (removedKeys.has(`${r.blockId}|${r.lineIndex}|${r.sentenceIndex}`)) continue;
          if (r.fragment) continue;
          const m = matchUnit(u, r, { near, contain, minUnitChars, repTextNorm, exactOnly: cand.dedupe === 'authority' });
          if (!m) continue;
          if (!best || m.score > best.score) best = { ...m, repBlock: rep, repUnit: r };
        }
      }
      if (best) {
        removedKeys.add(`${cand.id}|${u.lineIndex}|${u.sentenceIndex}`);
        removed.push({
          block: cand.id,
          lineIndex: u.lineIndex,
          sentenceIndex: u.sentenceIndex,
          matchedBlock: best.repBlock.id,
          score: Math.round(best.score * 100) / 100,
          kind: best.kind,
          text: u.raw,
          matchedText: best.repUnit.raw,
        });
      }
    }
  }

  // 应用删除：逐行重建；被删句若带闭合括号（如「。）」）把括号还回前文；行被删空则去掉该行。
  const removeByBlock = new Map();
  for (const r of removed) {
    if (!removeByBlock.has(r.block)) removeByBlock.set(r.block, new Set());
    removeByBlock.get(r.block).add(`${r.lineIndex}|${r.sentenceIndex}`);
  }
  const outBlocks = blocks.map((b) => {
    const map = removeByBlock.get(b.id);
    if (!map) return { ...b };
    const lines = b.text.split('\n');
    const newLines = [];
    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li];
      if (!line.trim()) { newLines.push(line); continue; }
      const sents = splitLineSentences(line);
      let rebuilt = '';
      let changed = false;
      for (let si = 0; si < sents.length; si += 1) {
        const s = sents[si];
        if (map.has(`${li}|${si}`)) {
          changed = true;
          const close = tailClosers(s);
          if (close) rebuilt = rebuilt.replace(/[，,；;：:]\s*$/, '') + close;
          continue;
        }
        rebuilt += s;
      }
      if (changed) {
        rebuilt = rebuilt
          .replace(/[；;]\s*$/, '。')
          .replace(/[，,；;]\s*([。）)\]】」』])/g, '$1')
          .replace(/([^。！？!?；;，,：:（(\s])([）)\]】」』]+)$/, '$1。$2')
          .replace(/^([，,；;：:])\s*/, '');
        if (!rebuilt.replace(/[。！？!?；;，,、\s]/g, '')) continue; // 整行删空 → 去行
      }
      newLines.push(rebuilt);
    }
    return { ...b, text: newLines.join('\n') };
  });

  return { blocks: outBlocks, removed };
}

/**
 * 重排：cacheOrder=true 或 order='layer' → 严格 L0→L1→L2→L3（层内原相对顺序，等价旧
 * promptCacheOrder）；否则 attention 顺序：NOW → CORE（L0 原序）→ MEMORY → BACKGROUND → TAIL，
 * 同带内按 priority 降序、再原 index 升序（CORE 带保持原 index 顺序，保证 L0 前缀稳定）。
 */
export function orderBlocks(blocks, opts = {}) {
  const useLayer = opts.cacheOrder === true || opts.order === 'layer';
  const indexed = blocks.map((b, i) => ({ b, i }));
  if (useLayer) {
    // 2026-12-18（三审 P1-3）：层内保持原序（兼容旧缓存前缀语义）；标了 layerFront 的块
    // （一次性通知/首轮提示）提到本层最前，避免被固定丢到 L3 末尾；仍严格 L0→L1→L2→L3。
    const frontRank = (b) => (b.layerFront === true ? 0 : 1);
    indexed.sort((x, y) => (LAYER_ORDER[x.b.layer] - LAYER_ORDER[y.b.layer])
      || (frontRank(x.b) - frontRank(y.b))
      || (x.i - y.i));
  } else {
    indexed.sort((x, y) => {
      const bx = x.b.orderBand ?? ORDER_BANDS.TAIL;
      const by = y.b.orderBand ?? ORDER_BANDS.TAIL;
      if (bx !== by) return bx - by;
      if (bx === ORDER_BANDS.CORE) return x.i - y.i; // L0 原相对顺序不动
      return (y.b.priority - x.b.priority) || (x.i - y.i);
    });
  }
  return indexed.map((x) => x.b);
}

function blocksCharCount(blocks) {
  let n = 0;
  for (const b of blocks) n += b.text ? b.text.length : 0;
  return n;
}

/** 无副作用拼接（与旧 bridge 的 `a + b` 语义一致；undefined 不做 String 归一化之外的改写）。 */
export function legacyConcat(blocks) {
  let out = '';
  for (const b of Array.isArray(blocks) ? blocks : []) out += b && typeof b === 'object' ? (b.text == null ? '' : b.text) : b;
  return out;
}

// ── C：按预算整块挑选（mandatory 永远保留；optional 按相关度 + priority 填充；绝不截断）────

const DEFAULT_BUDGET_NOTE = '（为控制本轮长度，暂未展开 {count} 项次要材料{charsText}；核心规矩、身份、记忆卡、重要回忆、当前消息与主要行为提示完整保留；主题目录/旧事/消息引用可用对应工具查，其余下次再评估。）';

function clampNum(v, lo, hi, d) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
}

/** 归一化预算配置（composePrompt / normalizePromptComposeConfig 共用）。 */
export function normalizeBudgetOptions(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: r.enabled === true,
    targetChars: clampNum(r.targetChars, 0, 200000, 0),
    warnChars: clampNum(r.warnChars, 0, 200000, 26000),
    relevanceWeight: clampNum(r.relevanceWeight, 0, 200, 40),
    stabilityBonus: clampNum(r.stabilityBonus, 0, 100, 0),
    contextChars: clampNum(r.contextChars, 500, 20000, 6000),
    note: typeof r.note === 'string' ? r.note.slice(0, 200) : null,
  };
}

function termSet(text) {
  const norm = normalizeForMatch(text);
  const set = new Set();
  for (let i = 0; i + 2 <= norm.length; i += 1) set.add(norm.slice(i, i + 2));
  return set;
}

/**
 * 通用词面/主题重合度：字符 2-gram 余弦相似度（不依赖关键词表/分词器）。
 * 只看「块文本 vs 当下语境」的词面重合；不写死任何平台词或主题词。
 */
export function relevanceOf(blockText, contextText) {
  const a = termSet(blockText);
  const b = termSet(contextText);
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return Math.round((inter / Math.sqrt(a.size * b.size)) * 1000) / 1000;
}

function budgetContextText(blocks, opts, excludeId = '') {
  const budget = normalizeBudgetOptions(opts.budget || opts);
  const extras = [];
  for (const k of ['contextText', 'recentText', 'reason', 'env']) {
    const v = opts[k];
    if (v == null || v === '') continue;
    extras.push(typeof v === 'string' ? v : JSON.stringify(v));
  }
  // 调用方显式给了 contextText：优先用它（可再带 recentText/reason/env），不再用块文本猜。
  if (opts.contextText) return extras.join('\n').slice(0, budget.contextChars);
  const parts = [];
  for (const b of blocks) {
    if (!b.text || b.id === excludeId) continue;
    // 当下情境（band=NOW）与显式标了 contextual 的块（进行中话题/收尾/引用提示）组成「当下语境」；
    // 算某个 optional 块的相关度时把它自己排除（避免自相关 1.0 虚高）。
    if (b.orderBand === ORDER_BANDS.NOW || b.contextual === true) parts.push(b.text);
  }
  if (extras.length) parts.push(extras.join('\n'));
  return parts.join('\n').slice(0, budget.contextChars);
}

function hiddenNoteFor(count, chars, custom) {
  if (!count) return '';
  const charsText = chars > 0 ? `（约 ${chars} 字）` : '';
  // 2026-12-18（C 三审 P2-3）：note:'' 显式关闭说明；undefined/null 用默认；自定义模板用 {count}/{charsText}
  if (custom === '') return '';
  const tpl = custom && String(custom).trim() ? String(custom) : DEFAULT_BUDGET_NOTE;
  const body = tpl
    .replaceAll('{count}', String(count))
    .replaceAll('{chars}', String(chars))
    .replaceAll('{charsText}', charsText);
  return `\n${body}\n`;
}

/**
 * 预算选择（纯函数）：mandatory 永远保留；optional 按「相关度 + priority + 稳定层奖励」整块填充；
 * 放不下就整块跳过，绝不切块/截断；mandatory 已超预算时不删核心，optional 全隐藏并报告 over。
 * 返回 { blocks, hidden, kept, note, mandatoryOverTarget, budget }。
 */
export function selectBudgetBlocks(orderedBlocks, opts = {}) {
  const budget = normalizeBudgetOptions(opts.budget || opts);
  const list = Array.isArray(orderedBlocks) ? orderedBlocks : [];
  const nonEmpty = list.filter((b) => b.text);
  const mandatory = [];
  const optional = [];
  for (const b of nonEmpty) {
    if (resolveBudgetRole(b) === 'mandatory') mandatory.push(b);
    else optional.push(b);
  }
  const sum = (arr) => arr.reduce((a, b) => a + b.text.length, 0);
  const mandatoryChars = sum(mandatory);
  const optionalChars = sum(optional);
  const target = budget.targetChars;
  // 2026-12-18（C 三审 P1-4）：target<=0 表示不启用隐藏（保守默认；部署方需显式给 target）
  if (!(target > 0)) {
    const keptAll = list.map((b) => ({ ...b }));
    return {
      blocks: keptAll, hidden: [], kept: keptAll.map((b) => ({ id: b.id, kind: b.kind, priority: b.priority, chars: b.text.length, mandatory: resolveBudgetRole(b) === 'mandatory', relevance: 0, score: 0, reason: 'target-disabled' })),
      note: '', mandatoryOverTarget: false,
      budget: { enabled: true, targetChars: 0, warnChars: budget.warnChars, beforeChars: blocksCharCount(list), afterChars: blocksCharCount(list), mandatoryChars: 0, optionalChars: 0, hiddenChars: 0, hiddenCount: 0 },
    };
  }

  let scored = [];
  if (budget.enabled) {
    scored = optional.map((b, pos) => {
      const ctx = budgetContextText(list, opts, b.id);
      const relevance = relevanceOf(b.text, ctx);
      const stability = (b.layer === 'L0' || b.layer === 'L1') ? budget.stabilityBonus : 0;
      const score = Math.round((Number(b.priority || 0) + relevance * budget.relevanceWeight + stability) * 100) / 100;
      return { b, orderPos: pos, relevance, score };
    }).sort((x, y) => (y.score - x.score) || (y.b.priority - x.b.priority) || (x.b.index - y.b.index));
  }

  let keptOptional = optional;
  let hiddenScored = [];
  let mandatoryOverTarget = false;
  if (budget.enabled) {
    if (mandatoryChars >= target) {
      // mandatory 已超预算：不删核心；optional 全隐藏，报告 over 并告警。
      mandatoryOverTarget = true;
      keptOptional = [];
      hiddenScored = scored;
    } else {
      let total = mandatoryChars;
      const selected = [];
      let notSelected = [];
      // 整块放 / 整块不放：按分数从高到低，放得下就放；放不下整块跳过。
      for (const s of scored) {
        const len = s.b.text.length;
        if (total + len <= target) { selected.push(s); total += len; }
        else notSelected.push(s);
      }
      // 有隐藏项时会加一句很短说明；说明本身也占预算，必要时再让出最低分的已选 optional。
      let note = hiddenNoteFor(notSelected.length, sum(notSelected.map((s) => s.b)), budget.note);
      while (notSelected.length && selected.length && total + note.length > target) {
        selected.sort((a, b) => (a.score - b.score) || (a.b.priority - b.b.priority) || (b.orderPos - a.orderPos));
        const removed = selected.shift();
        notSelected.push(removed);
        total -= removed.b.text.length;
        note = hiddenNoteFor(notSelected.length, sum(notSelected.map((s) => s.b)), budget.note);
      }
      // 再次填充：让出空间后，按分数从高到低把还放得下的 optional 补回来（不能因为一个大块放不下就浪费预算）。
      const fill = [...notSelected].sort((x, y) => (y.score - x.score) || (y.b.priority - x.b.priority) || (x.b.index - y.b.index));
      for (const s of fill) {
        if (!notSelected.includes(s)) continue;
        const remaining = notSelected.filter((x) => x !== s);
        const nextNote = hiddenNoteFor(remaining.length, sum(remaining.map((x) => x.b)), budget.note);
        if (total + s.b.text.length + nextNote.length <= target) {
          selected.push(s);
          total += s.b.text.length;
          notSelected = remaining;
          note = nextNote;
        }
      }
      keptOptional = selected.map((s) => s.b);
      hiddenScored = notSelected;
    }
  }

  const keptSet = new Set([...mandatory, ...keptOptional]);
  const blocks = list.filter((b) => (!b.text ? true : keptSet.has(b)));
  const hidden = hiddenScored.map((s) => ({
    id: s.b.id,
    kind: s.b.kind,
    priority: s.b.priority,
    chars: s.b.text.length,
    relevance: s.relevance,
    score: s.score,
    reason: mandatoryOverTarget ? 'mandatory-over-target' : 'budget',
  })).sort((a, b) => (a.score - b.score) || (a.priority - b.priority) || String(a.id).localeCompare(String(b.id)));

  const scoreByBlock = new Map(scored.map((s) => [s.b, s]));
  const kept = blocks.filter((b) => b.text).map((b) => {
    const s = scoreByBlock.get(b);
    return {
      id: b.id,
      kind: b.kind,
      priority: b.priority,
      chars: b.text.length,
      mandatory: resolveBudgetRole(b) === 'mandatory',
      ...(s ? { relevance: s.relevance, score: s.score } : {}),
    };
  });
  const hiddenChars = sum(hiddenScored.map((s) => s.b));
  // 2026-12-18（C 三审 P2-1 / delta P1-2）：mandatory 占满/超出预算时仍保留一句隐藏说明
  // （否则 quoteHint 等被静默隐藏）；说明会让 over 略增，报告 over + mandatory-over-target，不删核心。
  const rawNote = hiddenNoteFor(hiddenScored.length, hiddenChars, budget.note);
  // 2026-12-18（delta P1-1）：mandatory 占满/略超 target 时，只要说明不超 warn 线就保留，避免隐藏项静默；
  // 仅当说明会把总长推过 warn 才省略（并在文档/测试里注明）。
  const note = (mandatoryChars >= target || mandatoryChars + rawNote.length <= target || mandatoryChars + rawNote.length <= budget.warnChars)
    ? rawNote
    : '';
  return {
    blocks,
    hidden,
    kept,
    note,
    mandatoryOverTarget,
    budget: {
      enabled: budget.enabled,
      targetChars: budget.targetChars,
      warnChars: budget.warnChars,
      relevanceWeight: budget.relevanceWeight,
      stabilityBonus: budget.stabilityBonus,
      contextChars: budget.contextChars,
      mandatoryChars,
      optionalChars,
      keptOptionalChars: sum(keptOptional),
      hiddenChars,
      hiddenCount: hiddenScored.length,
      noteChars: note.length,
      overTarget: 0,
      overWarn: 0,
      mandatoryOverTarget,
    },
  };
}

// Optional, compact evidence can use space saved on generated documentation.
// Keep the original exclusion (an excerpt is not receipt of the whole block).
function fitRetrievedContext(selection, ordered, opts) {
  const offer = opts.contextOffer;
  if (!offer || !selection.hidden.length || opts.shadow || !opts.budget?.enabled) return selection;
  const {id, guide, original, compact, evidence} = offer;
  const hidden = selection.hidden.filter(b => b.id === id);
  const donors = selection.blocks.filter(b => b.id === guide);
  const originalBlock = ordered.find(b => b.id === id);
  const rows = new Map(selection.kept.map(b => [b.id,b]));
  const alternateId = id + 'Excerpt';
  if (!original || !compact || typeof compact !== 'string' || !Array.isArray(evidence) ||
      donors.length !== 1 || donors[0].text !== original || !rows.get(guide)?.mandatory ||
      rows.size !== selection.kept.length || hidden.length !== 1 || !originalBlock ||
      ordered.some(b => b.id === alternateId || (b.id === id && b !== originalBlock))) return selection;
  const freed = original.length - compact.length;
  const item = evidence.find(e => typeof e?.body === 'string' && e.body && typeof e.text === 'string' &&
    e.text.trim() && e.text.length < freed && !selection.blocks.some(b => b.text.includes(e.body)));
  if (!item) return selection;
  const size = item.text.length;
  const shown = new Set(selection.blocks);
  const blocks = [];
  for (const b of ordered) {
    if (b === originalBlock) blocks.push({...b, id:alternateId, text:item.text});
    else if (shown.has(b)) blocks.push(b === donors[0] ? {...b,text:compact} : b);
  }
  if (blocks.length !== selection.blocks.length + 1 || blocksCharCount(blocks) >= blocksCharCount(selection.blocks)) return selection;
  const m = selection.budget;
  const mandatoryChars = m.mandatoryChars - freed;
  const mandatoryOverTarget = mandatoryChars >= m.targetChars;
  const kept = blocks.filter(b=>b.text).map(b=> b.id === alternateId
    ? {id:b.id,kind:b.kind,priority:b.priority,chars:size,mandatory:false,
       relevance:hidden[0].relevance,score:hidden[0].score}
    : b.id === guide ? {...rows.get(guide),chars:compact.length} : rows.get(b.id));
  return {...selection, blocks, kept, mandatoryOverTarget,
    budget:{...m, mandatoryChars, mandatoryOverTarget,
      optionalChars:m.optionalChars + size, keptOptionalChars:m.keptOptionalChars + size,
      excerptChars:size, compactedChars:freed}};
}

// Restore intact records only in spare space after ordinary selection and excerpts.
// A repeated condition belongs to every row. Never evict another block to recover it.
function fitBoundOffer(selection, blocks, opts) {
  const offer = opts.bindingOffer;
  if (!offer?.id || opts.shadow || !opts.budget?.enabled || !(opts.budget.targetChars > 0) ||
      !offer.original || !Array.isArray(offer.variants)) return selection;
  const { id, original, variants } = offer;
  const source = blocks.filter(b => b.id === id);
  const targets = selection.blocks.filter(b => b.id === id);
  const row = selection.kept.find(b => b.id === id);
  if (source.length !== 1 || source[0].text !== original || targets.length !== 1 ||
      !row?.mandatory || row.chars !== targets[0].text.length || !targets[0].text) return selection;
  const m = selection.budget;
  const used = blocksCharCount(selection.blocks) + (selection.note || '').length;
  const limit = Math.min(m.targetChars, m.warnChars);
  const text = variants.find(t => typeof t === 'string' && t.trim() &&
    t.length - row.chars <= Math.max(0, limit - used));
  if (!text) return { ...selection, binding: 'deferred' };
  if (text === targets[0].text) return selection;
  const delta = text.length - row.chars;
  const mandatoryChars = m.mandatoryChars + delta;
  const mandatoryOverTarget = mandatoryChars >= m.targetChars;
  return { ...selection, mandatoryOverTarget, binding: text === offer.partialText ? 'partial' : text === variants[0] ? 'full' : text === variants[1] ? 'compact' : 'paired',
    blocks: selection.blocks.map(b => b === targets[0] ? { ...b, text } : b),
    kept: selection.kept.map(b => b === row ? { ...b, chars: text.length } : b),
    budget: { ...m, mandatoryChars, mandatoryOverTarget, bindingDelta: delta } };
}

function budgetSummary(blocks, budget, chars) {
  const mandatoryChars = blocks.filter((b) => b.text && resolveBudgetRole(b) === 'mandatory').reduce((a, b) => a + b.text.length, 0);
  const optionalChars = blocks.filter((b) => b.text && resolveBudgetRole(b) !== 'mandatory').reduce((a, b) => a + b.text.length, 0);
  return {
    ...budget,
    mandatoryChars,
    optionalChars,
    keptOptionalChars: optionalChars,
    hiddenChars: 0,
    hiddenCount: 0,
    noteChars: 0,
    overTarget: Math.max(0, chars - budget.targetChars),
    overWarn: Math.max(0, chars - budget.warnChars),
    mandatoryOverTarget: mandatoryChars > budget.targetChars,
  };
}

/**
 * 统一入口：去重 → 重排 → 预算整块挑选 → 拼接，并返回可审计的 manifest/report。
 * opts: { enabled=true, cacheOrder=false, order='attention', dedupe=true, dedupeNear, dedupeContain,
 *         minUnitChars, profiles, layerOf?: (id)=>'L0'|'L1'|'L2'|'L3',
 *         budget:{ enabled, targetChars, warnChars, relevanceWeight, stabilityBonus, contextChars, note },
 *         contextText?, recentText?, reason?, env? }
 * 注意：本函数**永不截断块/句**；预算只做「整块放/整块不放」；mandatory 超预算时只报告 over。
 */
export function composePrompt(rawBlocks, opts = {}) {
  const blocks = normalizeBlocks(rawBlocks, opts);
  const beforeChars = blocksCharCount(blocks);
  const enabled = opts.enabled !== false;
  const budget = normalizeBudgetOptions(opts.budget);

  if (!enabled) {
    const legacy = legacyConcat(Array.isArray(rawBlocks) ? rawBlocks : []);
    return {
      text: legacy,
      blocks,
      report: {
        version: PROMPT_COMPOSE_VERSION,
        enabled: false,
        mode: opts.cacheOrder === true ? 'layer' : 'attention',
        beforeChars: legacy.length,
        afterChars: legacy.length,
        savedChars: 0,
        dedupe: { removedCount: 0, savedChars: 0, removed: [] },
        hidden: [],
        kept: blocks.filter((b) => b.text).map((b) => ({ id: b.id, kind: b.kind, priority: b.priority, chars: b.text.length, mandatory: resolveBudgetRole(b) === 'mandatory' })),
        hiddenNote: '',
        order: blocks.map((b) => manifestRow(b)),
        budget: budgetSummary(blocks, budget, legacy.length),
        warnings: [],
      },
    };
  }

  let dedupeResult = { blocks: blocks.map((b) => ({ ...b })), removed: [] };
  if (opts.dedupe !== false) {
    dedupeResult = dedupeBlocks(blocks, {
      dedupeNear: opts.dedupeNear,
      dedupeContain: opts.dedupeContain,
      minUnitChars: opts.minUnitChars,
    });
  }
  const orderedAll = orderBlocks(dedupeResult.blocks, { cacheOrder: opts.cacheOrder === true, order: opts.order });
  const selected = selectBudgetBlocks(orderedAll, { ...opts, budget });
  const selection = fitBoundOffer(fitRetrievedContext(selected, orderedAll, opts), blocks, opts);
  // The dedupe pass only estimated the footprint of restored rows.
  if (selection.binding && selection.binding !== "deferred") {
    dedupeResult.removed = dedupeResult.removed.filter(r => r.block !== opts.bindingOffer.id);
    dedupeResult.blocks = dedupeResult.blocks.map(b => b.id === opts.bindingOffer.id ? blocks[b.index] : b);
  }
  const kept = selection.blocks;
  const note = selection.note || '';
  const text = kept.map((b) => b.text).join('') + note;
  const afterChars = text.length;
  const warnings = [];
  if (selection.mandatoryOverTarget) warnings.push('mandatory-over-target');
  if (afterChars > budget.warnChars) warnings.push('over-warn-chars');
  if (afterChars > budget.targetChars) warnings.push('over-target-chars');
  return {
    text,
    blocks: kept,
    report: {
      version: PROMPT_COMPOSE_VERSION,
      enabled: true,
      mode: opts.cacheOrder === true || opts.order === 'layer' ? 'layer' : 'attention',
      beforeChars,
      afterChars,
      savedChars: beforeChars - afterChars,
      dedupe: {
        removedCount: dedupeResult.removed.length,
        savedChars: Math.max(0, beforeChars - blocksCharCount(dedupeResult.blocks)),
        removed: dedupeResult.removed,
      },
      ...(selection.binding ? { binding: selection.binding } : {}),
      hidden: selection.hidden,
      kept: selection.kept,
      hiddenNote: note,
      order: kept.map((b) => manifestRow(b)),
      budget: {
        ...selection.budget,
        noteChars: note.length,
        overTarget: Math.max(0, afterChars - budget.targetChars),
        overWarn: Math.max(0, afterChars - budget.warnChars),
      },
      warnings,
    },
  };
}

function manifestRow(b) {
  return { id: b.id, kind: b.kind, layer: b.layer, priority: b.priority, band: b.orderBand, chars: b.text ? b.text.length : 0 };
}

/** 一行式 manifest，供调用方打日志（不包含正文，避免把私聊内容写进日志）。 */
export function formatComposeReport(report, extra = {}) {
  const r = report || {};
  const d = r.dedupe || {};
  const removed = Array.isArray(d.removed) ? d.removed.length : 0;
  const hidden = Array.isArray(r.hidden) ? r.hidden : [];
  const hiddenChars = hidden.reduce((a, h) => a + (Number(h.chars) || 0), 0);
  // 2026-12-22（S144）：不再只列前 8 项。审计/排查必须能看到第 9、12 项等全部隐藏块名；
  // 这里只写块 id + 字数，不写正文；同轮交付绑定见 bridge 的 [promptdelivery] 回执。
  const hiddenPart = hidden.length
    ? ` hidden=${hidden.length} hiddenChars=${hiddenChars} hiddenIds=${hidden.map((h) => `${h.id}:${h.chars}`).join(',')}`
    : '';
  const kept = Array.isArray(r.kept) ? r.kept.length : null;
  const keptPart = kept == null ? '' : ` kept=${kept}`;
  const head = Object.entries(extra).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}=${String(v).slice(0, 80)}`).join(' ');
  const warn = Array.isArray(r.warnings) && r.warnings.length ? ` warnings=${r.warnings.join(',')}` : '';
  return `[promptcompose] ${head} mode=${r.mode || '-'} before=${r.beforeChars ?? '-'} after=${r.afterChars ?? '-'} saved=${r.savedChars ?? 0} removed=${removed} removedChars=${d.savedChars ?? 0}${keptPart}${hiddenPart}${r.binding ? ` binding=${r.binding}` : ''}${r.budget?.excerptChars ? ` excerpt=${r.budget.excerptChars} reclaimed=${r.budget.compactedChars}` : ''}${warn}`;
}
