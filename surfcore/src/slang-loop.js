// 2026-11-10 task-36 黑话闭环 MVP：纯函数层（不接线、不改 prompt）。
// 依据 knowledge/slang-loop-audit.md §5：
//   1) 候选→可见：私聊一次一张「认不认」卡（优先她已在用的词、空白卡不推、带 meaning/scope/risk）
//   2) 确认→注入修复：meaning || selfUsage；注入不再静态 top18，改为「最近消息里出现才带」，
//      use ≤6 + understand ≤3、总长 ≤1200、scope/risk 过滤
//   3) 使用回收：她发出文本命中 → usage；有人引用/复用 → landed；周度按 recency/usage/landed 调权，21 天未用降 understand
// 所有函数纯函数、不读盘、不写盘；bridge 接线等下个桥接窗口。

import { createHash } from 'node:crypto';
import { selectResearchEvidence } from './slang-learner.js';

export const SLANG_LOOP_DEFAULTS = {
  review: {
    perDayPrivate: 1,
    perWeekPrivate: 3,
    sameTermCooldownMs: 14 * 86400e3,
    rejectedCooldownMs: 30 * 86400e3,
    noResponsePauseAfter: 2,
    noResponsePauseMs: 7 * 86400e3,
  },
  injection: {
    useMax: 6,
    understandMax: 3,
    maxChars: 1200,
    recentWindow: 10,
    minTermLen: 2,
  },
  usage: {
    demoteIdleDays: 21,
    landedWindowMs: 10 * 60e3,
  },
  risk: {
    useAllowed: ['none', 'mild'],
    understandAllowed: ['none', 'mild', 'sensitive', 'offensive'],
    neverUse: ['sensitive', 'offensive', 'nsfw'],
  },
};

// 审计里「她已经在用但系统没确认」的 14 条——首批卡优先从这里面选。
export const USED_CANDIDATE_TERMS = [
  '努努', '偷跑', '招牌词', '小孩', '断片', '摸摸', '孩子', '能工智人',
  '水群', '色样', '摸鱼', '小本本', '大小姐', '吃token',
];

const RISK_LEVELS = ['none', 'mild', 'sensitive', 'offensive', 'nsfw'];
const QUALITIES = ['researched', 'quote-only', 'self', 'blank'];
const PLACEHOLDER_MEANING = /^群里是这么用的/;
const STOP_TERMS = new Set(['这个', '那个', '什么', '怎么', '可以', '就是', '没有', '不是', '一个', '一下', '时候', '东西', '事情']);

function clean(s, max = 300) {
  return String(s ?? '').replace(/\[CQ:[^\]]*\]/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
function termOf(e) { return clean(e?.content, 50); }
function normTerm(t) { return String(t || '').replace(/\s+/g, '').toLowerCase(); }
function isAsciiTerm(t) { return /^[\x00-\x7F]+$/.test(t); }

/** 机制 2：确认时 meaning 兜底 —— meaning || selfUsage（修「自认词有 selfUsage 无 meaning 进不了表」）。 */
export function resolveMeaning(entry) {
  return clean(entry?.meaning) || clean(entry?.selfUsage) || '';
}

/** 空白卡：meaning/selfUsage 都没有，或 meaning 只是占位句且没有 selfUsage。 */
export function isBlankCard(entry) {
  const m = clean(entry?.meaning);
  const su = clean(entry?.selfUsage);
  if (!m && !su) return true;
  if (PLACEHOLDER_MEANING.test(m) && !su) return true;
  return false;
}

/** 质量推断（未落库旧数据用）：researched | quote-only | self | blank。 */
export function inferQuality(entry) {
  if (QUALITIES.includes(entry?.quality)) return entry.quality;
  const m = clean(entry?.meaning);
  const su = clean(entry?.selfUsage);
  // 质量分类与「能不能摆卡」分开：占位句算 quote-only（不是真解释），但没 selfUsage 时也不摆卡。
  if (PLACEHOLDER_MEANING.test(m) && !su) return 'quote-only';
  if (!m && !su) return 'blank';
  if (PLACEHOLDER_MEANING.test(m)) return 'quote-only';
  if (entry?.confirmedBy === 'self' && su) return 'self';
  if ((Array.isArray(entry?.sources) && entry.sources.length) || m) return 'researched';
  return 'quote-only';
}

/** 风险推断：优先显式 riskLevel；否则从旧 risk 文本/内容关键词推断（保守）。 */
export function inferRiskLevel(entry) {
  if (RISK_LEVELS.includes(entry?.riskLevel)) return entry.riskLevel;
  const riskText = String(entry?.risk || '');
  const text = `${riskText} ${entry?.meaning || ''} ${entry?.content || ''}`;
  // 研究结果里大量写的是「无敏感风险；…」——不能把「无敏感风险」本身当敏感。
  const saysNoRisk = /无(明显)?(敏感|政治|色情|nsfw)?风险|无敏感|纯技术梗|日常吐槽|本身无风险/.test(riskText);
  if (/(脏字|脏话|粗口|粗俗|辱骂|人身攻击|污言)/.test(riskText) || /(傻逼|妈的|屌样)/.test(String(entry?.content || ''))) return 'offensive';
  if (!saysNoRisk && /(政治|历史|军国|辱华|歧视|色情|nsfw|毒品|性暗示|性相关|未成年|自杀)/.test(riskText)) return 'sensitive';
  if (/(注意场合|看场合|别对|别用|慎用|分寸|略直接|容易得罪|容易冒犯|居高临下|长辈姿态|剧透|盗版|侵权|平台判|不良言论|负面|调侃)/.test(riskText)) return 'mild';
  return 'none';
}

/** scope 推断：显式 scope 优先；否则 evidence 只来自一个群 → group。 */
export function inferScope(entry) {
  if (entry?.scope === 'global' || entry?.scope === 'group') {
    return { scope: entry.scope, groupKeys: Array.isArray(entry.groupKeys) ? entry.groupKeys.filter(Boolean).slice(0, 6) : [] };
  }
  const keys = new Set();
  for (const ev of (Array.isArray(entry?.evidence) ? entry.evidence : [])) {
    const k = String(ev?.key || '').trim();
    if (/^group:\d+$/.test(k)) keys.add(k);
    else if (/^private:\d+$/.test(k)) keys.add(k);
  }
  if (entry?.originKey && /^group:\d+$/.test(String(entry.originKey))) keys.add(String(entry.originKey));
  const groups = [...keys].filter((k) => k.startsWith('group:'));
  if (groups.length === 1 && groups.length === keys.size) return { scope: 'group', groupKeys: groups };
  return { scope: 'global', groupKeys: [] };
}

function riskAllows(list, level) { return Array.isArray(list) && list.includes(level); }

function recencyScore(lastSeenAt, now, windowMs = 7 * 86400e3) {
  const t = Number(lastSeenAt) || 0;
  if (!t) return 0;
  return Math.max(0, 1 - (now - t) / windowMs);
}

/** 机制 1：私聊每日一张「认不认」卡：候选卡选择（一次一条、空白卡不推、优先她已在用的 14 条）。 */
export function selectReviewCandidate(entries, {
  now = Date.now(),
  usedTerms = [],
  noResponseStreak = 0,
  lastShownAt = 0,
  cfg = SLANG_LOOP_DEFAULTS,
} = {}) {
  const c = { ...SLANG_LOOP_DEFAULTS, ...(cfg || {}), review: { ...SLANG_LOOP_DEFAULTS.review, ...(cfg?.review || {}) } };
  const usedSet = new Set((Array.isArray(usedTerms) && usedTerms.length ? usedTerms : USED_CANDIDATE_TERMS).map(normTerm));
  const paused = Number(noResponseStreak) >= Number(c.review.noResponsePauseAfter);
  if (paused) return { entry: null, reason: 'paused-no-response' };
  const scored = [];
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || e.status !== 'candidate') continue;
    const term = termOf(e);
    if (!term || [...term].length < c.injection.minTermLen) continue;
    if (isBlankCard(e)) continue;                           // 空白卡不推
    const risk = inferRiskLevel(e);
    if (!riskAllows(c.risk.useAllowed, risk)) continue;     // 敏感/冒犯词不进首批
    const review = e.review && typeof e.review === 'object' ? e.review : {};
    const deferredUntil = Number(review.deferredUntil || 0);
    if (deferredUntil && deferredUntil > now) continue;
    // S234：同词冷却只看当前词自己的展示/建议时间；全局 lastShownAt 可能来自另一词，绝不能用它挡当前词。
    const lastShown = Math.max(Number(review.lastShownAt || 0), Number(e.suggestedAt || 0));
    if (lastShown && now - lastShown < c.review.sameTermCooldownMs) continue; // 同词 14 天冷却
    if (e.rejectedAt && now - Number(e.rejectedAt) < c.review.rejectedCooldownMs) continue;
    const quality = inferQuality(e);
    if (quality === 'blank' || (quality === 'quote-only' && !resolveMeaning(e))) continue;
    const researchState = String(e.researchState || (quality === 'researched' ? 'verified' : 'none'));
    if (quality === 'researched' && researchState !== 'verified') continue;
    const { scope } = inferScope(e);
    const lastSeenAt = Number(e.lastSeenAt || (Array.isArray(e.evidence) && e.evidence.length ? e.evidence[e.evidence.length - 1]?.time : 0)) || 0;
    const usage = e.usage && typeof e.usage === 'object' ? e.usage : {};
    let score = 0;
    if (usedSet.has(normTerm(term))) score += 0.45;
    score += 0.25 * recencyScore(lastSeenAt || Number(e.updatedAt ? Date.parse(e.updatedAt) : 0), now);
    score += 0.15 * Math.min(1, (Number(e.count) || 0) / 10);
    if (String(e.origin || '') === 'search') score += 0.10;
    score += 0.05 * Math.min(1, Math.max(0, Number(e.confidence ?? 0.5)));
    if (risk && !riskAllows(c.risk.useAllowed, risk)) score -= 0.3;
    if (usage.lastUsedAt && now - Number(usage.lastUsedAt) <= 14 * 86400e3) score += 0.35; // 她最近真用过
    scored.push({ entry: { ...e, _loop: { quality, risk, scope, meaning: resolveMeaning(e) } }, score, term });
  }
  scored.sort((a, b) => b.score - a.score || String(a.term).localeCompare(String(b.term)));
  const picked = scored[0] || null;
  return picked ? { entry: picked.entry, score: picked.score, reason: 'ok' } : { entry: null, reason: 'no-candidate' };
}

/** 机制 1：卡面渲染（软提示、不出现「候选/学习/系统/注入」；认不认都行）。 */
export function renderReviewCard(entry) {
  if (!entry) return '';
  const term = termOf(entry);
  const meaning = resolveMeaning(entry);
  if (!term || !meaning || isBlankCard(entry)) return '';
  const risk = inferRiskLevel(entry);
  const quality = inferQuality(entry);
  const { scope, groupKeys } = inferScope(entry);
  const lines = [];
  lines.push(`【有个词你可能想认一下】`);
  lines.push(`「${term}」：${clean(meaning, 160)}`);
  if (scope === 'group' && groupKeys.length) lines.push(`（这是 ${groupKeys[0]} 那边常见的说法。）`);
  if (risk === 'mild') lines.push('（用的时候看场合，别太刻意。）');
  if (risk === 'sensitive' || risk === 'offensive') lines.push('（这个词有点敏感，只在特定语境里看得懂就行，别主动用。）');
  if (quality === 'self' && entry.selfUsage) lines.push(`你之前写过用法：${clean(entry.selfUsage, 80)}`);
  lines.push('认就写一行「认：' + term + ' → 你以后会怎么用」；不想用就写「不认：' + term + '」。认不认都行，不写也没关系。');
  return `\n${lines.join('\n')}\n`;
}

function recentTextOf(recentMessages, windowSize) {
  const list = (Array.isArray(recentMessages) ? recentMessages : []).slice(-Math.max(1, Number(windowSize) || 10));
  return list.map((m) => String(m?.text || m?.plain || '')).join('\n');
}

/** 最近消息里是否出现该词（中文 includes；ASCII 词要求边界，避免 ds 命中 words）。 */
export function mentionsTerm(text, term) {
  const t = String(text || '');
  const w = termOf({ content: term });
  if (!t || !w) return false;
  if (!isAsciiTerm(w)) return t.includes(w);
  const re = new RegExp(`(^|[^A-Za-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9]|$)`, 'i');
  return re.test(t);
}

/** 机制 2：注入选择器——只带最近消息里出现过的词；use ≤6/understand ≤3/≤1200 字；scope/risk/quality 过滤。 */
function citedLink(value) {
  if (typeof value !== 'string') return false;
  try {
    const u = new URL(value.trim());
    const host = u.hostname.replace(/\.$/, '');
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(host)) return false;
    if (/\.(?:home|lan|internal|local|localhost|invalid|test|example|onion|arpa)$/i.test(host)) return false;
    return u.pathname.length > 1;
  } catch { return false; }
}

/** 参考行里的词/释义不能夹带链接、@、CQ 码、群/私聊标识或长数字串。 */
function referenceTextOK(text) {
  return typeof text === 'string' && text.trim() !== '' && text.isWellFormed()
    && !/[\p{Cc}\p{Cf}【】<>@]|\d{5,}|(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\b|\/)|(?:https?:|www\.|\[CQ:|\b(?:group|private|sp|ev)[_:])/iu.test(text.normalize('NFKC'));
}

/** 研究目标提交后有没有被手改/改状态；手改过的条目不允许旧回执覆盖或引用。 */
export function slangResearchTargetIntact(target, current) {
  if (!target || !current || typeof target !== 'object' || typeof current !== 'object') return false;
  // S208 #1 / S216 合法补义：candidate 新研究，confirmed/understand 补义；状态必须原样不变（不升不降）。
  if (!target.id || current.id !== target.id || current.createdAt !== target.createdAt
      || current.content !== target.content || !['candidate','confirmed','understand'].includes(target.status)
      || current.status !== target.status) return false;
  return target.meaning === current.meaning
    && target.example === current.example
    && target.risk === current.risk
    && JSON.stringify(target.sources ?? []) === JSON.stringify(current.sources ?? [])
    && (target.origin ?? '') === (current.origin ?? '')
    && (target.originKey ?? '') === (current.originKey ?? '')
    && (target.scope ?? 'global') === (current.scope ?? 'global')
    && JSON.stringify(target.groupKeys ?? []) === JSON.stringify(current.groupKeys ?? [])
    && (target.researchState ?? 'none') === (current.researchState ?? 'none')
    && (target.quality ?? '') === (current.quality ?? '');
}

/**
 * 把同回合 web_search 调用整理成「词 → 返回网址」。
 * 只有工具结果真实返回、查询词确实提到该词（中文包含 / ASCII 词边界）才算数。
 */
export function slangResearchReturned(targets, calls) {
  const out = new Map();
  const list = Array.isArray(targets) ? targets : [];
  if (!Array.isArray(calls)) return out;
  for (const target of list) {
    const term = termOf(target);
    if (term) out.set(target.content, new Set());
  }
  for (const call of calls) {
    // S218：invalid/冲突/失败/空返回不得再当 ok。
    if (!call || call.ok !== true || call.invalid === true || call.failed === true) continue;
    if (!Array.isArray(call.urls) || !call.urls.length || typeof call.query !== 'string' || !call.query.trim()) continue;
    // S219：有效查询必须来自实际结果块（effectiveQuery）；原提交 input 与有效查询都要唯一归到同一目标。
    // 缺实际 query（如旧式/未知形状）→ 信息不足，不签；不能拿原 input 冒充实际 query。
    if (typeof call.effectiveQuery !== 'string' || !call.effectiveQuery.trim()) continue;
    const inputQ = call.query.trim(); const effectiveQ = call.effectiveQuery.trim();
    const matchInput = []; const matchEffective = [];
    for (const target of list) {
      const term = termOf(target);
      if (!term) continue;
      if (mentionsTerm(inputQ, term)) matchInput.push({ target, term });
      if (mentionsTerm(effectiveQ, term)) matchEffective.push({ target, term });
    }
    // 原提交/实际查询各自唯一，且归同一目标；同查询两词或前后不一致均不签。
    if (matchInput.length !== 1 || matchEffective.length !== 1) continue;
    if (matchInput[0].target.id !== matchEffective[0].target.id) continue;
    const { target } = matchInput[0];
    const urls = out.get(target.content);
    if (!urls) continue;
    for (const url of call.urls) if (citedLink(url)) urls.add(url.trim());
  }
  for (const [content, urls] of [...out]) if (!urls.size) out.delete(content);
  return out;
}

/**
 * 同轮回执：只有「研究输出与当前条目一致、引用的网址来自同回合真实 web_search 返回、
 * 研究时看到的两条证据没被改写」才签发。返回临时回执，不写词库、不代替认词。
 */
export function buildSlangResearchReceipt(target, current, output, returned, { submittedAt, at } = {}) {
  if (!target || !current || !Array.isArray(output) || !(returned instanceof Map)) return null;
  if (!target.id || current.id !== target.id || current.createdAt !== target.createdAt
      || current.content !== target.content || !['candidate','confirmed','understand'].includes(target.status)
      || current.status !== target.status) return null;
  const matches = output.filter((r) => r?.content === target.content);
  if (matches.length !== 1) return null;
  const r = matches[0];
  if (r.confirmed !== true || typeof r.meaning !== 'string' || !r.meaning.trim() || !Array.isArray(r.sources)) return null;
  if (current.meaning !== r.meaning || JSON.stringify(current.sources ?? []) !== JSON.stringify(r.sources)) return null;
  const urls = returned.get(r.content);
  if (!(urls instanceof Set)) return null;
  // S208 #1：逐网址核同回合真实返回；不能一真带多假——输出里列出的每个来源都必须在同回合返回集合内。
  if (!r.sources.length || r.sources.some((s) => typeof s !== 'string' || !citedLink(s) || !urls.has(s.trim()))) return null;
  const url = r.sources[0];
  if (!Number.isSafeInteger(at) || at <= 0 || !Number.isSafeInteger(submittedAt) || submittedAt <= 0 || submittedAt > at) return null;
  const created = Date.parse(target.createdAt);
  if (!(created > 0) || created > submittedAt) return null;
  // S229：提交上下文、快照、回执/读回共用同一“本轮可核证据”函数（完整证据筛选、同事件判重、最多两条）。
  const context = selectResearchEvidence(target.evidence);
  const key = context[0]?.key;
  if (!context.length || context.length > 2 || !/^group:[1-9]\d*$/.test(String(key ?? ''))
      || context.some((e) => !e || e.key !== key || !Number.isSafeInteger(e.time) || e.time <= 0 || e.time > submittedAt || !e.text)
      || !context.some((e) => String(e.text).toLowerCase().includes(r.content.toLowerCase()))) return null;
  // 当前证据按同一函数取出的上下文必须与提交前一模一样；补写、跨群、手改都不认。
  const seen = selectResearchEvidence(current.evidence);
  const sameEv = (a, b) => a && b && a.key === b.key && a.time === b.time && a.text === b.text && a.ref === b.ref && (a.speakerRef || '') === (b.speakerRef || '');
  if (seen.length !== context.length || seen.some((e, i) => !sameEv(e, context[i]))) return null;
  return Object.freeze({
    id: target.id, key: String(key), term: r.content, createdAt: target.createdAt,
    contextAt: submittedAt, at, meaning: r.meaning,
    sourceList: JSON.stringify(r.sources), url: String(url).trim(),
    revision: referenceRevision(current, context, submittedAt, at),
    context: Object.freeze(context.map(({ time, text }) => Object.freeze({ time, text }))),
  });
}


// 研究后可以再遇到新证据或摆过认词卡。只核原研究见过的证据与决定词义/权限的字段，
// 计数、最近提及、认词展示次数不参与。来源滑出保留窗口时不再援引。
const digestOf = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
function referenceRevision(e, context, submittedAt, at) {
  return digestOf(['reference-v1', submittedAt, at, e.id, e.createdAt, e.content, e.source,
    e.status, e.researchState, e.meaning, e.sources, e.risk, e.riskLevel, e.example, e.quality,
    e.origin, e.originKey, e.scope, e.groupKeys, e.aliases, e.selfUsage, e.freshness,
    context.map(v => [v.key, v.time, v.ref, v.speakerRef, v.sender, v.text])]);
}

// 与原词条同一次原子提交。磁盘只增两个时间和摘要，不复制群、成员、例句、链接或模型输出。
// 摘要用于核对本机受信存储版本，不能作为离开该存储后的独立认证。
export function sealSlangReference(proof, generation) {
  if (!proof?.revision || !generation) return null;
  return { v: 1, submittedAt: proof.contextAt, at: proof.at, digest: digestOf([generation, proof.revision]) };
}

function checkedReference(e, submittedAt, at) {
  if (e?.status !== 'candidate' || e.researchState !== 'verified' || e.source !== 'ai'
      || !Number.isSafeInteger(submittedAt) || !Number.isSafeInteger(at)
      || !(Date.parse(e.createdAt) > 0 && Date.parse(e.createdAt) <= submittedAt && submittedAt <= at
        && at <= Date.parse(e.updatedAt)) || !Array.isArray(e.evidence)
      || !Array.isArray(e.sources) || !e.sources.length || !e.sources.every(citedLink)) return null;
  const context = selectResearchEvidence(e.evidence.filter(v => v?.time <= submittedAt));
  const key = context[0]?.key;
  if (!key || context.some(v => v.key !== key)
      || !context.some(v => mentionsTerm(String(v.text).slice(0, 80), e.content))) return null;
  return { key, contextAt: submittedAt, at, context, revision: referenceRevision(e, context, submittedAt, at) };
}

export function restoreSlangReferences(entries, generation) {
  const receipts = new Map();
  if (!generation) return receipts;
  for (const e of entries) {
    const ref = e?.researchRef;
    if (ref?.v !== 1) continue;
    const proof = checkedReference(e, ref.submittedAt, ref.at);
    if (proof && sealSlangReference(proof, generation).digest === ref.digest) receipts.set(e.id, proof);
  }
  return new Map([...receipts].sort((a,b) => a[1].at - b[1].at).slice(-200));
}

// 只在原词表渲染完且确有空间时附一条。与 use、understand 和使用回收隔离，
// 不传群名、例句、来源地址或建议用法，不要求回答。由适配器证明新消息确在本轮展示。
export function selectSlangReference(entries, {
  receipts, currentKey, now = Date.now(), cfg, selected, incoming, generation,
} = {}) {
  const limits = { ...SLANG_LOOP_DEFAULTS.injection, ...cfg?.injection };
  // 旧配置使用平面键。两种口径并存时只借较小的剩余空间，不改旧表。
  limits.understandMax = Math.min(limits.understandMax, cfg?.injectUnderstandMax ?? Infinity);
  limits.maxChars = Math.min(limits.maxChars, cfg?.injectMaxChars ?? Infinity);
  if (!receipts?.size || !Array.isArray(entries) || !Array.isArray(incoming)
      || !Number.isSafeInteger(now) || !currentKey || selected?.reason !== 'ok'
      || !(selected.understand.length < limits.understandMax)
      || cfg?.mode === 'off' || cfg?.mode === 'shadow') return '';
  const fresh = incoming.filter(m => Number.isSafeInteger(m?.at) && m.at <= now && now - m.at <= 20 * 60000
      && typeof m.text === 'string' && m.text.trim() && typeof m.ref === 'string' && m.ref);
  if (!fresh.length) return '';
  const allowed = cfg?.risk?.understandAllowed ?? SLANG_LOOP_DEFAULTS.risk.understandAllowed;
  const normalized = text => normTerm(String(text || '').normalize('NFKC'));
  let best = null;
  for (const e of entries) {
    const proof = receipts.get(e?.id);
    if (!proof || proof.key !== currentKey || now - proof.at > 45 * 86400e3
        || !(Date.parse(e.updatedAt) <= now) || e.rejectedAt || e.confirmedAt || e.confirmedBy
        || e.manualMeaningRef === 'rejected' || e.review?.lastDecision === 'rejected' || !['', 'group', 'search'].includes(e.origin)
        || (e.originKey && e.originKey !== currentKey) || !['group','global'].includes(e.scope)
        || !Array.isArray(e.groupKeys) || ((e.scope === 'group' || e.groupKeys.length) && !e.groupKeys.includes(currentKey))) continue;
    const term = termOf(e);
    if (term !== e.content || [...term].length < limits.minTermLen || STOP_TERMS.has(term)
        || !referenceTextOK(term) || !referenceTextOK(e.meaning)
        || isBlankCard(e) || PLACEHOLDER_MEANING.test(e.meaning) || inferQuality(e) !== 'researched'
        || !riskAllows(allowed, inferRiskLevel(e)) || !['none','mild'].includes(inferRiskLevel(e))) continue;
    const trigger = fresh.findLast(m => m.at > proof.at && mentionsTerm(m.text, term));
    if (!trigger) continue;
    const bound = checkedReference(e, proof.contextAt, proof.at);
    if (!bound || bound.revision !== proof.revision || bound.key !== currentKey
        || bound.context.some(v => v.ref === trigger.ref)) continue;
    if (generation !== undefined && (!generation || e.researchRef?.digest !== sealSlangReference(bound, generation).digest
        || e.researchRef.at !== bound.at || e.researchRef.submittedAt !== bound.contextAt)) continue;
    const forms = new Set([e.content, ...(e.aliases || [])].map(normalized));
    if (entries.some(x => x && x !== e && (x.id === e.id ||
        [x.content, ...(x.aliases || [])].some(t => forms.has(normalized(t)))))) continue;
    // 用完整的短义或完整首句。不要截断否定、条件，避免把原群例句或成员名贴回提示。
    const meaning = e.meaning.length <= 96 ? e.meaning : e.meaning.match(/^.{1,95}[。！？]/u)?.[0];
    if (!meaning || bound.context.some(v => {
      const sender = String(v.sender || '').trim();
      const quote = String(v.text || '').trim();
      return (sender && (meaning.includes(sender) || term.includes(sender))) ||
        (quote !== term && (meaning.includes(quote) || term.includes(quote)));
    })) continue;
    const line = '【词义待辨】' + JSON.stringify([term, meaning]) + ' 仅供理解，结合眼前语境辨义，不合就忽略，不主动用。';
    if (!(selected.text.length + line.length + 2 <= limits.maxChars)) continue;
    if (!best || trigger.at > best.at || (trigger.at === best.at && term.length > best.length)) {
      best = { at: trigger.at, length: term.length, line };
    }
  }
  return best?.line || '';
}

function foldSlangText(t) {
  return String(t || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{Cf}]/gu, '');
}

// 控制台明确重写并确认的释义。只覆盖同一词同一版的旧质量/拒绝结论，不覆盖风险或范围。
export function manualMeaningVersion(e, before) {
  if (before && (!foldSlangText(e.meaning) || foldSlangText(e.meaning) === foldSlangText(before.meaning))) return '';
  return createHash('sha256').update(JSON.stringify([e.id, e.createdAt, e.content, e.meaning, e.status,
    e.source, e.origin, e.originKey, e.scope, e.groupKeys, e.quality,
    e.rejectedAt, e.rejectedBy, e.review?.lastDecision])).digest('hex');
}

// 只向模型提供可见字段。先判断词义，再单独判断例句和文字用法，计数不当成文本。
export function visibleSlangEntry(e, { key, viewer = key, cfg } = {}) {
  if (!key || !viewer || !['confirmed', 'understand'].includes(e?.status)
      || e.origin === 'self-room') return null;
  const taught = e.manualMeaningRef && e.manualMeaningRef === manualMeaningVersion(e);
  if (!taught && (e.manualMeaningRef === 'rejected' || e.rejectedAt || e.review?.lastDecision === 'rejected'
      || e.quality === 'self' || !['researched', 'self'].includes(inferQuality(e))
      || (e.confirmedBy === 'self' && e.selfUsage && !e.sources?.length && e.source !== 'manual'))) return null;
  const { scope, groupKeys } = inferScope(e);
  if ([key, viewer].some(k => (e.originKey && e.originKey !== k)
      || ((scope === 'group' || groupKeys.length) && !groupKeys.includes(k)))) return null;
  const rule = e.status === 'confirmed' ? 'useAllowed' : 'understandAllowed';
  const allowed = cfg?.risk?.[rule] ?? SLANG_LOOP_DEFAULTS.risk[rule];
  if (!riskAllows(allowed, inferRiskLevel(e)) || (e.riskLevel
      && !riskAllows(allowed, inferRiskLevel({ ...e, riskLevel: '' })))) return null;
  const context = Array.isArray(e.evidence) ? e.evidence : [];
  if (context.some(v => !/^group:[1-9]\d*$/.test(v?.key) || !String(v.text || '').trim())) return null;
  const local = key === viewer && context.length > 0 && context.every(v => v.key === key);
  const standalone = !context.length && !e.originKey && !groupKeys.length && e.origin !== 'group';
  const fold = foldSlangText;
  const term = fold(e.content);
  // 一条证据可能有多句。只比较原句和完整子句，避免仅重合一个字就屏蔽通用义。
  const privateParts = [fold(e.selfUsage), ...context.flatMap(v => {
    const text = String(v.text);
    return [fold(v.sender), ...[text, ...text.split(/[\p{Sentence_Terminal}，,；;：:\n]+/u)]
      .map(fold).filter(t => t !== term)];
  })].filter(t => [...t].length > 1);
  const safe = text => {
    if (!referenceTextOK(text)) return false;
    const value = fold(text);
    return !privateParts.some(t => value.includes(t));
  };
  const meaning = e.meaning;
  if (!safe(e.content) || !safe(meaning) || PLACEHOLDER_MEANING.test(meaning)) return null;
  const extra = t => (local || standalone) && safe(t) ? t : '';
  return { content: e.content, meaning, status: e.status, count: Number(e.count) || 0,
    example: extra(e.example), usage: typeof e.usage === 'string' ? extra(e.usage) : e.usage,
    risk: extra(e.risk), riskLevel: inferRiskLevel(e) };
}

export function selectInjectionEntries(entries, {
  recentMessages = [],
  currentKey = '',
  now = Date.now(),
  cfg = SLANG_LOOP_DEFAULTS,
} = {}) {
  const c = { ...SLANG_LOOP_DEFAULTS, ...(cfg || {}), injection: { ...SLANG_LOOP_DEFAULTS.injection, ...(cfg?.injection || {}) }, risk: { ...SLANG_LOOP_DEFAULTS.risk, ...(cfg?.risk || {}) } };
  if (String(currentKey).startsWith('private:')) return { use: [], understand: [], text: '', reason: 'private-no-table' };
  const recentText = recentTextOf(recentMessages, c.injection.recentWindow);
  if (!recentText.trim()) return { use: [], understand: [], text: '', reason: 'no-context' };
  const pool = [];
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || !['confirmed', 'understand'].includes(e.status)) continue;
    const term = termOf(e);
    if (!term || [...term].length < c.injection.minTermLen) continue;
    if (!mentionsTerm(recentText, term)) continue;          // 语境过滤：没出现就不带
    const visible = visibleSlangEntry(e, { key: currentKey, cfg: c });
    if (!visible) continue;
    const usage = e.usage && typeof e.usage === 'object' ? e.usage : {};
    const score = 0.35 * recencyScore(Number(e.lastSeenAt) || 0, now)
      + 0.25 * (usage.lastUsedAt ? Math.max(0, 1 - (now - Number(usage.lastUsedAt)) / (14 * 86400e3)) : 0)
      + 0.20 * Math.min(1, Number(usage.landedCount || 0) / Math.max(1, Number(usage.count || 0)) || 0)
      + 0.10 * Math.min(1, Math.max(0, Number(e.confidence ?? 0.5)))
      + 0.10 * Math.min(1, (Number(e.count) || 0) / 10);
    pool.push({ e: visible, term, score, mode: e.status === 'confirmed' ? 'use' : 'understand' });
  }
  pool.sort((a, b) => b.score - a.score);
  const use = pool.filter((p) => p.mode === 'use').slice(0, c.injection.useMax);
  const understand = pool.filter((p) => p.mode === 'understand' && !use.some((u) => u.term === p.term)).slice(0, c.injection.understandMax);
  // 总长 ≤ maxChars（按行累加，超了就截断后续）
  const lines = [];
  let total = 0;
  const pushLine = (line) => { if (total + line.length + 1 <= c.injection.maxChars) { lines.push(line); total += line.length + 1; return true; } return false; };
  if (use.length) {
    pushLine('【群里最近在说的】');
    for (const p of use) {
      const meaning = resolveMeaning(p.e);
      const line = `- ${p.term}：${clean(meaning, 160)}`;
      if (!pushLine(line)) break;
    }
    pushLine('（顺口就用，不刻意；没人问就别解释。）');
  }
  if (understand.length) {
    const startLen = lines.length;
    pushLine('【这几个词你大概知道就行】');
    for (const p of understand) {
      const meaning = resolveMeaning(p.e);
      const risk = inferRiskLevel(p.e);
      const line = `- ${p.term}：${clean(meaning, 160)}${risk !== 'none' ? '（别主动用）' : ''}`;
      if (!pushLine(line)) break;
    }
    if (lines.length === startLen) lines.pop();
  }
  return { use: use.map((p) => ({ term: p.term, entry: p.e })), understand: understand.map((p) => ({ term: p.term, entry: p.e })), text: lines.length ? `\n${lines.join('\n')}\n` : '', reason: 'ok' };
}

/** 机制 3：她发出的文本里命中了哪些 confirmed/understand 词（长词优先、去重叠）。 */
export function scanUsage(text, entries) {
  const t = String(text || '');
  if (!t.trim()) return [];
  const hits = [];
  const sorted = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && ['confirmed', 'understand'].includes(e.status) && termOf(e))
    .sort((a, b) => [...termOf(b)].length - [...termOf(a)].length);
  for (const e of sorted) {
    const term = termOf(e);
    if ([...term].length < 2 || STOP_TERMS.has(term)) continue;
    if (!mentionsTerm(t, term)) continue;
    if (hits.some((h) => h.term.includes(term) || term.includes(h.term))) continue;
    hits.push({ term, status: e.status });
  }
  return hits;
}

/** 机制 3：她发出后 10 分钟内，有人引用/复用同一个词 → landed。 */
export function scanLanded({ herText = '', laterMessages = [], entries = [], now = Date.now(), windowMs = SLANG_LOOP_DEFAULTS.usage.landedWindowMs } = {}) {
  const used = scanUsage(herText, entries);
  if (!used.length) return [];
  const later = (Array.isArray(laterMessages) ? laterMessages : [])
    .filter((m) => m && !m.isSelf && now - Number(m.time || 0) <= windowMs);
  const laterText = later.map((m) => String(m.text || '')).join('\n');
  return used.filter((u) => mentionsTerm(laterText, u.term));
}

/** 机制 3：周度调权（纯函数）——21 天未用的 confirmed 降 understand；摆过多次没回的候选延后。 */
export function weeklyRecencyUpdate(entries, { now = Date.now(), cfg = SLANG_LOOP_DEFAULTS } = {}) {
  const c = { ...SLANG_LOOP_DEFAULTS, ...(cfg || {}), usage: { ...SLANG_LOOP_DEFAULTS.usage, ...(cfg?.usage || {}) } };
  const changes = [];
  const next = (Array.isArray(entries) ? entries : []).map((e) => {
    if (!e || typeof e !== 'object') return e;
    const usage = e.usage && typeof e.usage === 'object' ? e.usage : {};
    if (e.status === 'confirmed') {
      const lastUsed = Number(usage.lastUsedAt || 0);
      const lastSeen = Number(e.lastSeenAt || 0);
      const idleSince = Math.max(lastUsed, lastSeen);
      const demoteMs = Number(c.usage.demoteIdleDays) * 86400e3;
      if (idleSince && now - idleSince > demoteMs) {
        changes.push({ id: e.id, term: termOf(e), from: 'confirmed', to: 'understand', reason: 'idle-21d' });
        return { ...e, status: 'understand', updatedAt: new Date(now).toISOString() };
      }
    }
    if (e.status === 'candidate') {
      const review = e.review && typeof e.review === 'object' ? e.review : {};
      const shown = Number(review.shownCount || 0);
      if (shown >= 2 && !review.lastDecision) {
        const deferredUntil = now + 30 * 86400e3;
        changes.push({ id: e.id, term: termOf(e), deferredUntil });
        return { ...e, review: { ...review, deferredUntil, state: 'cold' } };
      }
    }
    return e;
  });
  return { entries: next, changes };
}

/** 子注入排序（供 bridge 接线时替换 count 排序用）。 */
export function injectionScore(entry, { now = Date.now() } = {}) {
  const usage = entry?.usage && typeof entry.usage === 'object' ? entry.usage : {};
  return 0.35 * recencyScore(Number(entry?.lastSeenAt) || 0, now)
    + 0.25 * (usage.lastUsedAt ? Math.max(0, 1 - (now - Number(usage.lastUsedAt)) / (14 * 86400e3)) : 0)
    + 0.20 * Math.min(1, Number(usage.landedCount || 0) / Math.max(1, Number(usage.count || 0)) || 0)
    + 0.10 * Math.min(1, Math.max(0, Number(entry?.confidence ?? 0.5)))
    + 0.10 * Math.min(1, (Number(entry?.count) || 0) / 10);
}
