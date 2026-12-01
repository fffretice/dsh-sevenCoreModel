/**
 * 候选规则池「每日换代分诊」（2026-12-01）
 *
 * 背景：pending-rules.json 里堆着群聊碎片（400+ 条），桥接每天只 take(3) 给她在日记里认，
 * 按 4 次/天轮完要 33 天、7 天就过期——绝大多数永远见不到她，真教学被淹。
 * 管理员定的新路子：换代后由后台用 deepseek-flash 深度判断，分到
 *   hard_rule        → rule-inbox（候选，不直接改规则核心；08:00 审核最多 3 条/天）
 *   culture          → ownerCulture（candidate；active 需 owner 或 ≥2 独立证据）
 *   hypothesis       → lessons candidate（带证据引用，不 active）
 *   needs_her_input  → 留在池里，标记后给她自己认（每天最多 3 条）
 *   junk             → 删除（deleted 日志 + 原因，compaction 不物理删文件）
 *
 * 设计约束：
 * - 限制范围：每轮最多 maxItemsPerRun=40 条、日 token cap；按 at 从旧到新。
 * - 幂等：id = hash(source + text)，processed 集合落盘；--dry-run 不写任何 state。
 * - 防越权：owner=false 的句子一律不许判 hard_rule（调用方传入 isOwner；群聊来源一律 false）。
 * - 写入走注入的 writers（CLI 里接 experience-core 的 upsertCulture / lessons；rule-inbox 目前无导出 API，
 *   按同 schema 直接落 state/experience/rule-inbox.jsonl，报告里注明）。
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

export const TRIAGE_VERSION = 1;
export const TRIAGE_KINDS = Object.freeze(['hard_rule', 'culture', 'hypothesis', 'needs_her_input', 'junk']);

export const TRIAGE_DEFAULTS = Object.freeze({
  enabled: false,               // 由 bridge/config 接线时打开；CLI 手动跑不受此限
  maxItemsPerRun: 40,           // 每轮最多处理 40 条（阶段 1）
  days: 7,                      // 只处理 7 天内还有机会被认的条目
  model: 'deepseek-flash',
  concurrency: 4,
  batchSize: 6,
  timeoutMs: 120000,
  maxAttempts: 1,
  minConfidence: 0.5,           // hard_rule 的置信度底线（culture/hypothesis 见 guards 里的 0.35/0.3）
  dailyTokenCap: 120000,        // 分诊自己的预算账本，和 deepJudge 分开
  hardRulePerDay: 3,            // rule-inbox 每天最多 3 条
  needsInputPerDay: 3,          // 留池给她认的最多 3 条/天
  pricing: { inputPerM: 2, outputPerM: 8 },
});

const FILE_PENDING = 'pending-rules.json';
const FILE_PROCESSED = 'pending-triage-processed.json';
const FILE_LEDGER = 'pending-triage-ledger.json';
const FILE_REPORT = 'pending-triage.json';
const FILE_DELETED = 'pending-triage-deleted.jsonl';
const EXP_DIR = 'experience';
const FILE_RULE_INBOX = 'rule-inbox.jsonl';
const FILE_LESSONS = 'lessons.jsonl';

// 与 experience-core 的文案安全闸对齐（宁可少写，不污染）：
// 候选池里常见的是「群聊碎片」，出现这些词不代表教学，但一旦要写进规则/文化就必须拦。
const UNSAFE_RULE_RE = /密码|隐私|权限|身份|账号|手机号|身份证|家庭住址|额度|api.?key|token|管理员|越权|删除|备份|重启|支付|转账|保密|不要告诉/i;

export function sha1Short(input = '') {
  return crypto.createHash('sha1').update(String(input)).digest('hex').slice(0, 16);
}

/** 幂等 id：source + 归一化文本。 */
export function triageCandidateId({ source = '', text = '' } = {}) {
  return `pt_${sha1Short(`${String(source)}\u0000${normalizeText(text)}`)}`;
}

export function normalizeText(text = '') {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function clip(text, max) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  return t.length <= max ? t : `${t.slice(0, Math.max(0, max - 1))}…`;
}

function dayKey(at = Date.now()) {
  const d = new Date(at);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}
function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const rows = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch {}
  }
  return rows;
}
function appendJsonl(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 });
}

function formatAt(at) {
  try { return new Date(Number(at) || 0).toISOString().replace('T', ' ').slice(0, 16); } catch { return ''; }
}

/**
 * 把 pending-rules.json 的裸条目归一化成可分类候选。
 * owner 判定：只有非 group 来源才算 owner 说过（owner-extract-miss / private）。
 * 群聊里可能是管理员说的，但当前 add() 不记说话人 → 一律按「不是 owner」从严处理。
 */
export function normalizeCandidate(item = {}, rawIndex = -1) {
  const text = normalizeText(item.text);
  const source = String(item.source || 'group');
  const isOwner = source !== 'group';
  return {
    id: triageCandidateId({ source, text }),
    text,
    source,
    at: Number(item.at) || 0,
    context: normalizeText(item.context || ''),
    envKey: String(item.envKey || item.env?.key || ''),
    isOwner,
    seen: Number(item.seen) || 0,
    rawIndex: Number.isInteger(rawIndex) ? rawIndex : -1,
  };
}

/** 池内去重 + 排序（旧→新）+ 限制条数。重复文本只留最早一条，其余标记 duplicate。 */
export function prepareCandidates(items = [], { days = 7, maxItems = 0, now = Date.now() } = {}) {
  const cutoff = now - Math.max(1, Number(days) || 7) * 86400000;
  const live = [];
  const expired = [];
  const all = Array.isArray(items) ? items : [];
  for (let idx = 0; idx < all.length; idx += 1) {
    const raw = all[idx];
    if (!raw || typeof raw !== 'object') continue;
    const c = normalizeCandidate(raw, idx);
    if (!c.text) continue;
    if (c.at && c.at < cutoff) { expired.push(c); continue; }
    live.push(c);
  }
  const seenId = new Set();
  const seenText = new Map();
  const unique = [];
  const duplicates = [];
  for (const c of live) {
    if (seenId.has(c.id)) { duplicates.push({ ...c, duplicateOf: seenText.get(c.text) || '' }); continue; }
    if (seenText.has(c.text)) { duplicates.push({ ...c, duplicateOf: seenText.get(c.text) }); continue; }
    seenId.add(c.id);
    seenText.set(c.text, c.id);
    unique.push(c);
  }
  unique.sort((a, b) => (a.at || 0) - (b.at || 0) || a.id.localeCompare(b.id));
  const limited = Number(maxItems) > 0 ? unique.slice(0, Number(maxItems)) : unique;
  return {
    live: limited,
    allLive: unique,
    duplicates,
    expired,
    truncated: Math.max(0, unique.length - limited.length),
    day: dayKey(now),
  };
}

/** 模型判定归一化：类型白名单、字段长度、置信度。 */
export function normalizeDecision(raw = {}, item = {}) {
  const kind0 = String(raw.kind || '').trim().toLowerCase();
  const kind = TRIAGE_KINDS.includes(kind0) ? kind0 : 'needs_her_input';
  const confidence = Math.max(0, Math.min(1, Number(raw.confidence) || 0));
  return {
    id: item.id || '',
    kind,
    topic: clip(raw.topic, 20),
    impression: clip(raw.impression, 40),
    ruleText: clip(raw.ruleText || '', 120),
    envHint: clip(raw.envHint || '', 20),
    reason: clip(raw.reason || '', 40),
    confidence,
    evidence: clip(raw.evidence || item.text || '', 60),
    rawKind: kind0 || '',
    source: item.source || '',
    isOwner: Boolean(item.isOwner),
    text: item.text || '',
    at: Number(item.at) || 0,
    occ: Number.isInteger(item.rawIndex) ? item.rawIndex : -1,
    envKey: String(item.envKey || raw.envKey || ''),
    envLabel: String(raw.envLabel || ''),
    guard: String(raw.guard || ''),
    ...(raw.merged ? { merged: true } : {}),
    ...(raw.mergedInto ? { mergedInto: String(raw.mergedInto) } : {}),
    ...(raw.duplicateOf ? { duplicateOf: raw.duplicateOf } : {}),
  };
}

/** 确定性的后置守卫：模型说了不算，越权/空字段/低置信一律降级。 */
export function applyDecisionGuards(decision = {}, item = {}, opts = {}) {
  const out = { ...decision };
  const minConfidence = Number(opts.minConfidence ?? TRIAGE_DEFAULTS.minConfidence);
  const text = String(item.text || out.text || '');
  if (!out.id) out.id = item.id || '';
  // 1) 非 owner 不得 hard_rule；可能涉及安全/越界的转 needs_her_input，其余降 none/junk
  if (out.kind === 'hard_rule' && !item.isOwner) {
    out.guard = 'hard_rule_not_owner';
    out.rawKind = out.kind;
    out.kind = UNSAFE_RULE_RE.test(text) ? 'needs_her_input' : 'junk';
    out.reason = out.kind === 'needs_her_input' ? '涉及安全但说话人非 owner，待人工判断' : '群友说的规则不算数';
  }
  // 2) owner 说的一律不能当碎片删：junk → needs_her_input（管理员要求，原话不能丢）
  if (out.kind === 'junk' && item.isOwner) {
    out.guard = 'owner_no_delete';
    out.rawKind = out.kind;
    out.kind = 'needs_her_input';
    out.reason = out.reason || 'owner 说的话，不能当碎片删';
  }
  // 3) culture/hypothesis 必须有可复用内容
  if (out.kind === 'culture' && (!out.topic || !out.impression)) {
    out.guard = 'culture_missing_fields';
    out.kind = 'needs_her_input';
    out.reason = out.reason || '缺主题/口径，无法沉淀';
  }
  if (out.kind === 'hypothesis' && !out.ruleText) {
    out.guard = 'hypothesis_missing_rule';
    out.kind = 'needs_her_input';
    out.reason = out.reason || '缺可执行做法';
  }
  // 4) 低置信：hard_rule 必须严（会进审核箱）；culture/hypothesis 本来就是候选，阈值低
  const floor = out.kind === 'hard_rule' ? Math.max(0.6, minConfidence)
    : out.kind === 'culture' ? Number(opts.cultureMinConfidence ?? 0.35)
      : out.kind === 'hypothesis' ? Number(opts.hypothesisMinConfidence ?? 0.3)
        : 0;
  if (out.kind !== 'junk' && out.kind !== 'needs_her_input' && out.confidence < floor) {
    out.guard = out.kind === 'hard_rule' ? 'low_confidence_hard_rule' : 'low_confidence';
    out.rawKind = out.kind;
    out.kind = 'needs_her_input';
    out.reason = out.reason || `置信度 ${out.confidence.toFixed(2)} 不足，留给她认`;
  }
  // 5) 群聊碎片即使模型拿不准也没必要留给她认：非 owner + 低置信 → junk
  if (out.kind === 'needs_her_input' && !item.isOwner && out.confidence < 0.4) {
    out.guard = 'vague_group_fragment';
    out.rawKind = out.kind;
    out.kind = 'junk';
    out.reason = out.reason || '群聊碎片太模糊，无回收价值';
  }
  // 6) 太短的碎片直接 junk（一个词/语气词/纯符号）；owner 的话不适用
  if (!item.isOwner && out.kind !== 'hard_rule' && Array.from(text).length < 4 && out.kind !== 'junk') {
    out.guard = 'too_short';
    out.rawKind = out.kind;
    out.kind = 'junk';
    out.reason = out.reason || '碎片太短';
  }
  // 7) 最后兜底：owner 来源永远不能是 junk（管理员要求：原话不能当碎片删）
  if (out.kind === 'junk' && item.isOwner) {
    out.guard = out.guard === 'too_short' ? 'owner_keep_short' : 'owner_no_delete';
    out.rawKind = 'junk';
    out.kind = 'needs_her_input';
    out.reason = out.reason || 'owner 说的话，不能当碎片删';
  }
  return out;
}

/** 批次 prompt。input: [{i,text,source,owner,at}] */
export function buildTriageMessages(batch = []) {
  const system = `你是候选规则池的分诊器。输入是一批从群聊/私聊里截下来的短句碎片（可能没有上下文）。逐句判断它该落到哪里，或该丢掉。只输出一个 JSON 对象，不要解释：
{"results":[{"i":序号,"kind":"hard_rule|culture|hypothesis|needs_her_input|junk","topic":"≤20字","impression":"≤40字","ruleText":"≤120字","reason":"≤40字","confidence":0到1,"evidence":"≤60字原话摘录","envHint":"群名/场合，没有就空（例：群友C群）"}]}

分类标准：
- hard_rule：只有 owner=true（管理员本人）明确下的、无场合限制的长期行为要求/硬性命令，或涉及安全/隐私/权限/身份/额度/不可逆操作的要求。owner=false 一律不许判 hard_rule（群友的话不算数，最多 needs_her_input）。ruleText 写成可执行规则句；topic 写主题；impression 留空。
- culture：可复用的风格/场合口径。管理员对「什么时候/对什么人/什么场合怎么说话」的纠正、吐槽、反思要求，即使语气是批评，也优先判 culture。例：
  · 「你在群里突然起话题被说了一顿」→ culture：topic=群内主动起话题，impression=不主动在群里起话题，ruleText=在群里不要主动挑起话题，先看场合。
  · 「你只回表情算什么意思」→ culture：topic=回复方式，impression=别只回表情，接话要带内容。
  必须归纳成通用原则，不出现具体人名/群名/单次事件/原话；owner=false 也能判 culture，但只能当候选（需多条独立证据），confidence 压低（0.4~0.6）。
- hypothesis：从群聊现象/别人说法里归纳出的、关于她该怎么做的一条可验证做法（不是管理员命令，也不是风格口径），例如群友说「你们是成熟的ai，要学会自己在网上拔信息」→ hypothesis：topic=自主查证，ruleText=被问到没把握的信息时先自己联网查证再回答。作为 lessons 候选，带证据引用，不置 active；这类本来就需要多条证据，confidence 0.4~0.7 都可以。
- needs_her_input：看得出可能是在教她、可能有价值，但太模糊/缺上下文/分不清玩笑反话，无法安全归类；留给她自己认。保守使用，不要把所有难判的都推这里。
- junk：闲聊碎片、情绪、梗、广告、一次性事实、问候、@、无上下文半句话、重复内容、跟「她该怎么做」无关的一切。默认落到 junk——这批句子的绝大多数都是碎片。

判断纪律：
1. 不要因为出现「你/你们/应该/不要」就判教学，要看它是不是在给 AI 一条可复用的做法，还是聊天里顺口一句；但也不要把真正的教学（尤其管理员纠正她行为的话）当碎片丢掉。
2. 只有 owner=true 的清晰命令才能 hard_rule；群友说的规则/建议最多 culture 候选 / hypothesis。owner=true 的纠正按下面分：
   - 无场合限制的长期行为要求（「看视频就要自己看」「回答前先查记忆」「以后别只回表情」）→ hard_rule（进审核箱，由 08:00 审核决定是否进规则核心）；
   - 只在某个群/某种场合成立的口径（「群友C群里别主动起话题」「跟某人说话别这样」）或纯风格口味偏好（「说话短一点」「别老用颜文字」）→ culture，envHint 填场合/群名。
3. culture 的 impression 写「怎么做」（≤40字），ruleText 写完整口径；topic/impression 不出现具体人名、群名、单次事件。
4. 一句都不能漏，i 必须对应输入的 i。
5. 拿不准时：owner=true 的模糊纠正 → needs_her_input；群聊碎片 → junk。`;
  const items = (Array.isArray(batch) ? batch : []).map((x) => ({
    i: x.i,
    text: clip(x.text, 200),
    source: x.source,
    owner: Boolean(x.isOwner),
    at: formatAt(x.at),
  }));
  const user = JSON.stringify({ items, note: 'owner=true 表示管理员本人说的话（私聊/被提取漏掉的owner话）；owner=false 表示群聊里听到的，不能确定是谁说的。' });
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

/** 从模型输出里抠 JSON（容忍代码块/前后废话）。 */
export function parseTriageContent(content = '') {
  let raw = String(content || '').trim();
  if (!raw) return null;
  raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const first = raw.search(/[[{]/);
  if (first > 0) raw = raw.slice(first);
  const lastObj = raw.lastIndexOf('}');
  const lastArr = raw.lastIndexOf(']');
  const last = Math.max(lastObj, lastArr);
  if (last >= 0) raw = raw.slice(0, last + 1);
  try { return JSON.parse(raw); } catch { return null; }
}

function extractResults(parsed) {
  if (!parsed) return [];
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed.results)) return parsed.results;
  if (Array.isArray(parsed.items)) return parsed.items;
  if (parsed.results && typeof parsed.results === 'object') return Object.values(parsed.results);
  return [];
}

/**
 * 调用 flash 分诊一批。返回 {decisions: Map<i, rawDecision>, tokens, costCny, failed}
 */
export async function classifyBatch({
  batch = [], apiKey = '', baseURL = '', model = TRIAGE_DEFAULTS.model,
  fetchImpl = null, timeoutMs = TRIAGE_DEFAULTS.timeoutMs, pricing = TRIAGE_DEFAULTS.pricing,
  log = () => {}, at = Date.now(),
} = {}) {
  const out = { decisions: new Map(), tokens: 0, costCny: 0, failed: 0, error: '' };
  if (!batch.length) return out;
  if (!apiKey) { out.failed = batch.length; out.error = 'no_api_key'; return out; }
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  if (typeof doFetch !== 'function') { out.failed = batch.length; out.error = 'no_fetch'; return out; }
  const base = String(baseURL || '').trim().replace(/\/+$/, '') || 'https://api.deepseek.com';
  const body = {
    model: String(model || TRIAGE_DEFAULTS.model),
    messages: buildTriageMessages(batch),
    response_format: { type: 'json_object' },
    max_tokens: 2400,
    temperature: 0.1,
    stream: false,
    thinking: { type: 'disabled' },
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, Number(timeoutMs) || 120000);
  if (timer.unref) timer.unref();
  let data;
  try {
    const res = await doFetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res || !res.ok) throw new Error(`HTTP ${res?.status ?? '?'}`);
    data = await res.json();
  } catch (e) {
    out.failed = batch.length;
    out.error = String(e?.message ?? e).slice(0, 120);
    return out;
  } finally { clearTimeout(timer); }
  const content = String(data?.choices?.[0]?.message?.content || '');
  const usage = data?.usage && typeof data.usage === 'object' ? data.usage : {};
  const promptTokens = Number(usage.prompt_tokens) || Math.ceil(JSON.stringify(batch).length / 2);
  const completionTokens = Number(usage.completion_tokens) || Math.ceil(content.length / 2);
  out.tokens = Number(usage.total_tokens) || promptTokens + completionTokens;
  out.costCny = Math.round(((promptTokens / 1e6) * Number(pricing?.inputPerM || 2) + (completionTokens / 1e6) * Number(pricing?.outputPerM || 8)) * 1e6) / 1e6;
  const parsed = parseTriageContent(content);
  const rows = extractResults(parsed);
  if (!rows.length) { out.failed = batch.length; out.error = 'parse_failed'; return out; }
  const byIndex = new Map();
  for (const row of rows) {
    const i = Number(row?.i);
    if (Number.isInteger(i)) byIndex.set(i, row);
  }
  for (let i = 0; i < batch.length; i += 1) {
    const row = byIndex.get(i);
    if (row) out.decisions.set(i, row);
    else out.failed += 1;
  }
  if (typeof log === 'function') log(`[分诊] flash 批次 ${batch.length} 条：返回 ${out.decisions.size}、缺 ${out.failed}、${out.tokens} tokens`);
  return out;
}

async function runPool(tasks, concurrency = 4) {
  const results = new Array(tasks.length);
  let cursor = 0;
  const workers = new Array(Math.max(1, Math.min(Number(concurrency) || 4, tasks.length))).fill(null).map(async () => {
    for (;;) {
      const i = cursor;
      cursor += 1;
      if (i >= tasks.length) return;
      try { results[i] = await tasks[i](); } catch (e) { results[i] = { error: String(e?.message ?? e) }; }
    }
  });
  await Promise.all(workers);
  return results;
}

/** 已有规则/文化/教训的近似重复检测（bigram Jaccard）。只做「明显重复」的兜底，不参与分类。 */
function bigrams(text) {
  const t = String(text || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
  const s = new Set();
  for (let i = 0; i + 1 < t.length; i += 1) s.add(t.slice(i, i + 2));
  return s;
}
export function textSimilarity(a = '', b = '') {
  const A = bigrams(a); const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter += 1;
  return inter / (A.size + B.size - inter);
}
export function findDuplicate(decision = {}, existing = {}) {
  const text = `${decision.ruleText || ''} ${decision.impression || ''} ${decision.text || ''}`.trim();
  if (!text) return null;
  const pools = [
    ['rule', Array.isArray(existing.rules) ? existing.rules : []],
    ['culture', Array.isArray(existing.culture) ? existing.culture : []],
    ['lesson', Array.isArray(existing.lessons) ? existing.lessons : []],
  ];
  for (const [type, rows] of pools) {
    for (const row of rows) {
      const other = String(row?.text || row?.ruleText || row?.impression || '');
      if (!other) continue;
      if (textSimilarity(text, other) >= 0.72 || textSimilarity(decision.text || '', other) >= 0.72) {
        return { type, id: String(row?.id || ''), text: other };
      }
    }
  }
  return null;
}

function loadExistingCorpus({ stateDir }) {
  const exp = path.join(stateDir, EXP_DIR);
  const rules = [];
  try {
    const meta = readJson(path.join(stateDir, 'rules-meta.json'), null);
    for (const r of Array.isArray(meta?.rules) ? meta.rules : []) rules.push({ id: '', text: String(r?.text || '') });
  } catch {}
  const ruleInbox = readJsonl(path.join(exp, FILE_RULE_INBOX)).map((r) => ({ id: r.id, text: r.ruleText }));
  const culture = readJsonl(path.join(exp, 'culture.jsonl')).filter((c) => !c.supersededBy).map((c) => ({ id: c.id, text: `${c.topic} ${c.impression}` }));
  const lessons = readJsonl(path.join(exp, FILE_LESSONS)).map((l) => ({ id: l.id, text: l.text }));
  return { rules: [...rules, ...ruleInbox], culture, lessons };
}

/** 每类抽样。优先 owner 来源，再按置信度高→低。 */
export function pickSamples(decisions = [], perKind = 4) {
  const out = {};
  for (const kind of TRIAGE_KINDS) {
    const rows = decisions.filter((d) => d.kind === kind);
    rows.sort((a, b) => Number(b.isOwner) - Number(a.isOwner) || Number(b.confidence) - Number(a.confidence) || Number(a.at) - Number(b.at));
    out[kind] = rows.slice(0, Math.max(1, perKind)).map((d) => ({
      id: d.id, text: d.text, source: d.source, isOwner: d.isOwner, at: d.at,
      topic: d.topic, impression: d.impression, ruleText: d.ruleText,
      envHint: d.envHint || '', envKey: d.envKey || '', envLabel: d.envLabel || '',
      reason: d.reason, confidence: Number(d.confidence.toFixed(2)), guard: d.guard || '',
    }));
  }
  return out;
}

function countBy(rows = [], keyFn = (x) => x.kind) {
  const out = {};
  for (const row of rows) { const k = keyFn(row); out[k] = (out[k] || 0) + 1; }
  return out;
}

/** 读取/推进分诊自己的预算账本（只写 state/pending-triage-ledger.json）。 */
export function loadTriageLedger({ stateDir, now = Date.now() } = {}) {
  const file = path.join(stateDir, FILE_LEDGER);
  const today = dayKey(now);
  const raw = readJson(file, null);
  const base = { day: today, tokens: 0, costCny: 0, calls: 0, failed: 0, hardRules: 0, needsInput: 0, written: { ruleInbox: 0, culture: 0, lessons: 0 }, deleted: 0, lastRunAt: 0 };
  const out = raw && typeof raw === 'object' ? { ...base, ...raw } : base;
  if (out.day !== today) { out.lastDay = out.day; out.day = today; Object.assign(out, { tokens: 0, costCny: 0, calls: 0, failed: 0, hardRules: 0, needsInput: 0, written: { ruleInbox: 0, culture: 0, lessons: 0 }, deleted: 0 }); }
  return out;
}

function saveTriageLedger({ stateDir, ledger }) {
  try { writeJsonAtomic(path.join(stateDir, FILE_LEDGER), ledger); } catch {}
}

function loadProcessed({ stateDir } = {}) {
  const raw = readJson(path.join(stateDir, FILE_PROCESSED), null);
  return new Set(Array.isArray(raw?.ids) ? raw.ids.map(String) : []);
}
function saveProcessed({ stateDir, ids }) {
  try { writeJsonAtomic(path.join(stateDir, FILE_PROCESSED), { version: TRIAGE_VERSION, updatedAt: Date.now(), ids: [...ids].slice(-20000) }); } catch {}
}

function backupFile(file) {
  if (!fs.existsSync(file)) return '';
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const dest = `${file}.bak-pre-triage-${stamp}`;
  fs.copyFileSync(file, dest);
  return dest;
}

/**
 * 主流程。
 *
 * mode='dry-run'：只读 state，分类 + 生成报告，不写任何 state。
 * mode='apply'：分类 → 写 rule-inbox / culture / lessons → 从池里删除 junk 与已写入条目 → 备份/报表。
 *
 * writers（apply 必传，或传 null 则只用内置 rule-inbox / lessons 落盘）：
 *   writeRuleInbox(entry) -> {ok, path}
 *   writeCulture(culture) -> {ok, id, reason}
 *   writeLesson(lesson)   -> {ok, id, reason}
 */
export async function runPendingRulesTriage({
  rootDir = process.cwd(),
  stateDir = path.join(rootDir, 'state'),
  mode = 'dry-run',
  maxItems = TRIAGE_DEFAULTS.maxItemsPerRun,
  days = TRIAGE_DEFAULTS.days,
  model = TRIAGE_DEFAULTS.model,
  apiKey = '',
  baseURL = '',
  fetchImpl = null,
  concurrency = TRIAGE_DEFAULTS.concurrency,
  batchSize = TRIAGE_DEFAULTS.batchSize,
  timeoutMs = TRIAGE_DEFAULTS.timeoutMs,
  minConfidence = TRIAGE_DEFAULTS.minConfidence,
  pricing = TRIAGE_DEFAULTS.pricing,
  dailyTokenCap = TRIAGE_DEFAULTS.dailyTokenCap,
  hardRulePerDay = TRIAGE_DEFAULTS.hardRulePerDay,
  resolveEnvKey = null,          // (envHint) => {envKey,label} | null
  decisionCache = null,          // Map(id => 已审 dry-run 判定)；用于 --yes --from-decisions 复现审批结果
  onlyCached = false,            // 只处理 cache 里有的条目（新到条目留池，不动）
  writers = null,
  log = () => {},
  now = () => Date.now(),
} = {}) {
  const startedAt = now();
  const expDir = path.join(stateDir, EXP_DIR);
  const pendingFile = path.join(stateDir, FILE_PENDING);
  const pool = readJson(pendingFile, { items: [] });
  const prepared = prepareCandidates(Array.isArray(pool?.items) ? pool.items : [], { days, maxItems, now: startedAt });
  const ledger = loadTriageLedger({ stateDir, now: startedAt });
  const processed = mode === 'apply' ? loadProcessed({ stateDir }) : new Set();
  const remainingTokenBudget = Math.max(0, Number(dailyTokenCap) - Number(ledger.tokens || 0));
  const budgetExhausted = mode === 'apply' && (remainingTokenBudget <= 0 || Number(ledger.tokens || 0) >= dailyTokenCap);

  const existing = loadExistingCorpus({ stateDir });
  const decisions = [];
  let calls = 0;
  let tokens = 0;
  let costCny = 0;
  let failed = 0;

  const pendingItems = prepared.live.filter((c) => {
    if (mode !== 'apply') return true;
    if (processed.has(c.id)) return false;
    return true;
  });
  if (mode === 'apply' && budgetExhausted) {
    const report = {
      version: TRIAGE_VERSION, mode, at: startedAt, day: dayKey(startedAt), durationMs: now() - startedAt, model,
      pool: { total: Array.isArray(pool?.items) ? pool.items.length : 0, live: prepared.allLive.length, considered: 0, classified: 0, duplicates: prepared.duplicates.length, expired: prepared.expired.length, truncated: prepared.truncated, skippedProcessed: prepared.live.length - pendingItems.length, budgetExhausted },
      calls: 0, tokens: 0, costCny: 0, failed: 0,
      counts: { hard_rule: 0, culture: 0, hypothesis: 0, needs_her_input: 0, junk: 0 },
      written: { ruleInbox: 0, culture: 0, lessons: 0 }, deleted: 0, keptForHer: 0, deferred: 0, backups: {},
      note: '今日分诊 token 预算已用尽，本轮不写盘',
    };
    log('[分诊] 今日 token 预算已用尽，跳过（不写盘）');
    return { ok: true, mode, report, decisions: [], plan: { hardRules: [], cultures: [], hypotheses: [], needsInput: [], junk: [] } };
  }

  const duplicateDecisions = prepared.duplicates.map((c) => normalizeDecision({ kind: 'junk', reason: '池内重复文本', confidence: 1 }, c));
  for (const d of duplicateDecisions) decisions.push(d);
  const keepDup = mode === 'apply' ? prepared.duplicates : [];

  const cachedDecisions = [];
  const toClassify = [];
  for (const c of pendingItems) {
    if (decisionCache && decisionCache.has(c.id)) {
      const d = normalizeDecision(decisionCache.get(c.id), c);
      d.fromCache = true;
      cachedDecisions.push(d);
    } else if (!onlyCached) {
      toClassify.push(c);
    }
  }
  for (const d of cachedDecisions) decisions.push(d);
  const batches = [];
  for (let i = 0; i < toClassify.length; i += Math.max(1, Number(batchSize) || 6)) {
    batches.push(toClassify.slice(i, i + Math.max(1, Number(batchSize) || 6)).map((c, j) => ({ ...c, i: j })));
  }
  if (batches.length) {
    log(`[分诊] 开始：${toClassify.length} 条 / ${batches.length} 批 / concurrency=${concurrency} / model=${model}`);
    const results = await runPool(batches.map((batch, idx) => async () => {
      const r = await classifyBatch({ batch, apiKey, baseURL, model, fetchImpl, timeoutMs, pricing, log, at: startedAt });
      return { idx, batch, ...r };
    }), concurrency);
    for (const r of results) {
      if (!r || r.error && !r.batch) { failed += 1; continue; }
      calls += 1;
      tokens += Number(r.tokens) || 0;
      costCny += Number(r.costCny) || 0;
      failed += Number(r.failed) || 0;
      const byI = r.decisions || new Map();
      for (let i = 0; i < r.batch.length; i += 1) {
        const item = r.batch[i];
        const raw = byI.get(i);
        if (raw) {
          decisions.push(applyDecisionGuards(normalizeDecision(raw, item), item, { minConfidence }));
        } else {
          // 模型失败/漏返回：不能套守卫（否则会被当成 junk 删掉）——标记失败，留池重试
          const fallback = normalizeDecision({ kind: 'needs_her_input', reason: '模型未返回该条', confidence: 0 }, item);
          fallback.failedToClassify = true;
          decisions.push(fallback);
        }
      }
    }
  }
  // 模型没覆盖到的（预算耗尽/批失败）→ needs_her_input 兜底，不删
  for (const c of toClassify) {
    if (!decisions.some((d) => d.id === c.id)) {
      const fallback = normalizeDecision({ kind: 'needs_her_input', reason: '模型未返回该条', confidence: 0 }, c);
      fallback.failedToClassify = true;
      decisions.push(fallback);
    }
  }

  // 环境线索：模型从原话里认出的群名/场合 → 尝试映射成 envKey（池里目前不存群号，能映射多少算多少）
  if (typeof resolveEnvKey === 'function') {
    for (const d of decisions) {
      if (!['culture', 'hypothesis'].includes(d.kind) || d.envKey || !d.envHint) continue;
      try {
        const hit = resolveEnvKey(d.envHint, d);
        if (hit && hit.envKey) { d.envKey = String(hit.envKey); d.envLabel = String(hit.label || d.envHint); }
      } catch {}
    }
  }

  // 重复检测（只对要写入的类别做；命中已有规则/文化/教训的降为 junk 并记原因）
  for (const d of decisions) {
    if (!['hard_rule', 'culture', 'hypothesis'].includes(d.kind)) continue;
    const dup = findDuplicate(d, existing);
    if (dup) {
      d.duplicateOf = dup;
      d.kind = 'junk';
      d.reason = `与已有${dup.type === 'rule' ? '规则' : dup.type === 'culture' ? '文化' : '教训'}重复`;
      d.guard = 'duplicate_existing';
    }
  }

  // 合并：同轮同主题只写一条，后面的并进它 evidence（不占 rule-inbox 名额，也不当垃圾删）
  const mergedLabel = (d) => (d.reason ? `${d.reason}；` : '') + '同主题合并为证据';
  const topicSeen = new Map();
  const writeTargets = [];
  for (const d of decisions) {
    if (d.kind !== 'hard_rule' && d.kind !== 'culture') continue;
    if (!d.topic) { writeTargets.push(d); continue; }
    const key = `${d.kind}|${d.envKey || ''}|${d.topic.replace(/\s+/g, '')}`;
    const prev = topicSeen.get(key);
    if (prev && prev.id !== d.id) {
      prev.mergedCount = (prev.mergedCount || 1) + 1;
      prev.mergedTexts = [...new Set([...(prev.mergedTexts || []), d.text])].slice(0, 5);
      d.merged = true;
      d.mergedInto = prev.id;
      d.reason = mergedLabel(d);
      d.guard = 'merged_same_topic';
    } else {
      topicSeen.set(key, d);
      writeTargets.push(d);
    }
  }
  // owner 说的、不是垃圾但没归到写入类的（如 owner 的一句纠正被模型判 needs_her_input）：
  // 能对到同轮 hard_rule/culture 主题的，作为证据并进去；对不上的留给她认，不删。
  const sourceOwner = (d) => Boolean(d.isOwner) && d.source !== 'group';
  for (const d of decisions) {
    if (d.merged || d.kind === 'hard_rule' || d.kind === 'culture') continue;
    if (!sourceOwner(d)) continue;
    let best = null;
    let bestScore = 0;
    for (const t of writeTargets) {
      if (t.merged) continue;
      const targetText = `${t.topic || ''} ${t.impression || ''} ${t.ruleText || ''}`.trim();
      if (!targetText) continue;
      const sameTopic = d.topic && t.topic && d.topic.replace(/\s+/g, '') === t.topic.replace(/\s+/g, '');
      const score = sameTopic ? 1 : textSimilarity(d.text, targetText);
      if (score > bestScore) { bestScore = score; best = t; }
    }
    if (best && bestScore >= 0.34) {
      best.mergedCount = (best.mergedCount || 1) + 1;
      best.mergedTexts = [...new Set([...(best.mergedTexts || []), d.text])].slice(0, 5);
      d.merged = true;
      d.mergedInto = best.id;
      d.reason = mergedLabel(d);
      d.guard = 'merged_owner_evidence';
    } else if (d.kind !== 'needs_her_input') {
      d.guard = d.guard || 'owner_keep';
      d.kind = 'needs_her_input';
      d.reason = d.reason || 'owner 说的话，留给她认';
    }
  }

  const counts = countBy(decisions.filter((d) => !d.merged));
  counts.merged = decisions.filter((d) => d.merged).length;
  for (const kind of TRIAGE_KINDS) if (!counts[kind]) counts[kind] = 0;

  const plan = {
    hardRules: decisions.filter((d) => d.kind === 'hard_rule' && !d.merged),
    cultures: decisions.filter((d) => d.kind === 'culture' && !d.merged),
    hypotheses: decisions.filter((d) => d.kind === 'hypothesis' && !d.merged),
    needsInput: decisions.filter((d) => d.kind === 'needs_her_input' && !d.merged),
    junk: decisions.filter((d) => d.kind === 'junk' && !d.merged),
    merged: decisions.filter((d) => d.merged),
  };

  const report = {
    version: TRIAGE_VERSION,
    mode,
    at: startedAt,
    day: dayKey(startedAt),
    durationMs: now() - startedAt,
    model,
    pool: {
      total: Array.isArray(pool?.items) ? pool.items.length : 0,
      live: prepared.allLive.length,
      considered: decisions.length,
      classified: toClassify.length,
      duplicates: prepared.duplicates.length,
      expired: prepared.expired.length,
      truncated: prepared.truncated,
      skippedProcessed: mode === 'apply' ? prepared.live.length - pendingItems.length : 0,
      reusedDecisions: cachedDecisions.length,
      skippedNotCached: prepared.live.filter((c) => !decisions.some((d) => d.id === c.id)).length,
      budgetExhausted,
    },
    calls,
    tokens,
    costCny: Math.round(costCny * 1e6) / 1e6,
    failed,
    reusedDecisions: cachedDecisions.length,
    skippedNotCached: prepared.live.filter((c) => !decisions.some((d) => d.id === c.id)).length,
    counts,
    written: { ruleInbox: 0, culture: 0, lessons: 0 },
    deleted: 0,
    keptForHer: 0,
    deferred: 0,
    backups: {},
    samples: pickSamples(decisions, 4),
  };

  // ── dry-run：到此为止，不写 state ───────────────────────────────
  if (mode !== 'apply') {
    report.planPreview = {
      ruleInbox: plan.hardRules.map((d) => ({ id: d.id, text: d.text, topic: d.topic, ruleText: d.ruleText, confidence: d.confidence })),
      culture: plan.cultures.map((d) => ({ id: d.id, text: d.text, topic: d.topic, impression: d.impression, ruleText: d.ruleText, confidence: d.confidence, envHint: d.envHint || '', envKey: d.envKey || '', envLabel: d.envLabel || '' })),
      lessons: plan.hypotheses.map((d) => ({ id: d.id, text: d.text, ruleText: d.ruleText, confidence: d.confidence })),
      needsInput: plan.needsInput.map((d) => ({ id: d.id, text: d.text, reason: d.reason, confidence: d.confidence })),
      delete: plan.junk.length, merged: plan.merged.length,
    };
    report.decisions = decisions.map((d) => ({
      id: d.id, text: d.text, source: d.source, isOwner: d.isOwner, at: d.at,
      kind: d.kind, topic: d.topic, impression: d.impression, ruleText: d.ruleText,
      reason: d.reason, confidence: Number(d.confidence.toFixed(3)), guard: d.guard || '',
      envHint: d.envHint || '', envKey: d.envKey || '', envLabel: d.envLabel || '',
      merged: Boolean(d.merged), mergedInto: d.mergedInto || '',
      duplicateOf: d.duplicateOf || null,
    }));
    return { ok: true, mode, report, decisions, plan };
  }

  // ── apply：备份 → 写入 → 删除 → 报表 ───────────────────────────
  const currentItems = Array.isArray(pool?.items) ? pool.items : [];
  report.backups.pending = backupFile(pendingFile);
  const todayLedger = loadTriageLedger({ stateDir, now: startedAt });
  let hardRuleBudget = Math.max(0, Number(hardRulePerDay) - Number(todayLedger.hardRules || 0));
  let needsInputBudget = Math.max(0, Number(TRIAGE_DEFAULTS.needsInputPerDay) - Number(todayLedger.needsInput || 0));
  const keepOcc = new Set();
  const removeOcc = new Set();
  const deferred = [];

  const applied = { ruleInbox: [], culture: [], lessons: [], needsInput: [] };
  const failedIds = new Set();          // 写失败/被日限延后：不进 processed，留池下次重试
  const ruleInboxFile = path.join(expDir, FILE_RULE_INBOX);
  const lessonsFile = path.join(expDir, FILE_LESSONS);
  const effectiveWriters = writers || {
    writeRuleInbox: (entry) => { appendJsonl(ruleInboxFile, entry); return { ok: true, path: ruleInboxFile }; },
    writeCulture: null,
    writeLesson: (lesson) => { appendJsonl(lessonsFile, lesson); return { ok: true, id: lesson.id }; },
  };

  // 1) hard_rule → rule-inbox（≤3/天）；超额的留池等明天
  for (const d of plan.hardRules) {
    if (hardRuleBudget <= 0) { deferred.push({ id: d.id, kind: d.kind, reason: 'hard_rule_daily_cap' }); failedIds.add(d.id); if (d.occ >= 0) keepOcc.add(d.occ); continue; }
    const entry = buildRuleInboxEntry(d, startedAt);
    let r = { ok: false, reason: 'no_writer' };
    try { if (typeof effectiveWriters.writeRuleInbox === 'function') r = effectiveWriters.writeRuleInbox(entry); } catch (e) { r = { ok: false, reason: String(e?.message ?? e) }; }
    if (r?.ok) { hardRuleBudget -= 1; if (d.occ >= 0) removeOcc.add(d.occ); report.written.ruleInbox += 1; applied.ruleInbox.push({ id: entry.id, topic: entry.topic, ruleText: entry.ruleText, quote: entry.quote, mergedQuotes: entry.mergedQuotes || [], confidence: entry.confidence, sourceText: d.text }); }
    else { failedIds.add(d.id); deferred.push({ id: d.id, kind: d.kind, reason: r?.reason || 'rule_inbox_write_failed' }); if (d.occ >= 0) keepOcc.add(d.occ); }
  }

  // 2) culture → ownerCulture（candidate；active 需 owner / ≥2 证据，这里绝不 active）
  for (const d of plan.cultures) {
    const culture = buildCultureRecord(d, startedAt);
    let r = { ok: false, reason: 'no_writer' };
    try { if (typeof effectiveWriters.writeCulture === 'function') r = effectiveWriters.writeCulture(culture); } catch (e) { r = { ok: false, reason: String(e?.message ?? e) }; }
    // 群来源的口径常带祈使句（别/要），experience-core 安全闸会拒；转成 lessons candidate 保住内容
    if (!r?.ok && !d.isOwner && /unsafe/.test(String(r?.reason || '')) && typeof effectiveWriters.writeLesson === 'function') {
      const lesson = buildLessonCandidate({ ...d, reason: `${d.reason}（culture 安全闸拒绝，转 lesson 候选）` }, startedAt);
      let r2 = { ok: false, reason: 'lesson_write_failed' };
      try { r2 = effectiveWriters.writeLesson(lesson); } catch (e) { r2 = { ok: false, reason: String(e?.message ?? e) }; }
      if (r2?.ok) {
        if (d.occ >= 0) removeOcc.add(d.occ);
        report.written.lessons += 1;
        applied.lessons.push({ id: lesson.id, topic: d.topic || '', ruleText: lesson.text, sourceText: d.text, confidence: lesson.confidence, fallbackFromCulture: true });
        d.guard = 'culture_unsafe_to_lesson';
        continue;
      }
    }
    if (r?.ok) { if (d.occ >= 0) removeOcc.add(d.occ); report.written.culture += 1; applied.culture.push({ ...culture, id: r.id || '' }); }
    else { failedIds.add(d.id); deferred.push({ id: d.id, kind: d.kind, reason: r?.reason || 'culture_write_failed' }); if (d.occ >= 0) keepOcc.add(d.occ); }
  }

  // 3) hypothesis → lessons candidate
  for (const d of plan.hypotheses) {
    const lesson = buildLessonCandidate(d, startedAt);
    let r = { ok: false, reason: 'no_writer' };
    try { if (typeof effectiveWriters.writeLesson === 'function') r = effectiveWriters.writeLesson(lesson); } catch (e) { r = { ok: false, reason: String(e?.message ?? e) }; }
    if (r?.ok) { if (d.occ >= 0) removeOcc.add(d.occ); report.written.lessons += 1; applied.lessons.push({ id: lesson.id, topic: d.topic || '', ruleText: lesson.text, sourceText: d.text, confidence: lesson.confidence }); }
    else { failedIds.add(d.id); deferred.push({ id: d.id, kind: d.kind, reason: r?.reason || 'lesson_write_failed' }); if (d.occ >= 0) keepOcc.add(d.occ); }
  }

  // 4) needs_her_input → 留池（每天最多标记 3 条；其余也留池，只是不标记）
  for (const d of plan.needsInput) {
    if (d.occ >= 0) keepOcc.add(d.occ);
    if (needsInputBudget > 0) { needsInputBudget -= 1; report.keptForHer += 1; applied.needsInput.push({ id: d.id, text: d.text, reason: d.reason, confidence: d.confidence }); }
  }

  // 5) 已并入证据的条目 → 从池里移除（不算 junk，不写 deleted 日志）
  for (const d of plan.merged) { if (d.occ >= 0) removeOcc.add(d.occ); }

  // 6) junk → 删除（写 deleted 日志）
  const deletedRows = [];
  for (const d of plan.junk) {
    if (d.occ >= 0) removeOcc.add(d.occ);
    deletedRows.push({ id: d.id, text: d.text, source: d.source, at: d.at, kind: 'junk', reason: d.reason, confidence: d.confidence, guard: d.guard || '', deletedAt: startedAt });
  }
  if (deletedRows.length) {
    const deletedFile = path.join(stateDir, FILE_DELETED);
    try { for (const row of deletedRows) appendJsonl(deletedFile, row); } catch (e) { log(`[分诊] deleted 日志写入失败：${String(e?.message ?? e)}`); }
    report.deleted = deletedRows.length;
  }

  // 7) 写池：删掉已处理/垃圾；needs_her_input 打标；其余原样保留
  const decisionByOcc = new Map(decisions.filter((d) => d.occ >= 0).map((d) => [d.occ, d]));
  const nextItems = [];
  const expireCutoff = startedAt - Math.max(1, Number(days) || 7) * 86400000;
  let expiredCleaned = 0;
  for (let idx = 0; idx < currentItems.length; idx += 1) {
    const raw = currentItems[idx];
    const c = normalizeCandidate(raw, idx);
    if (!c.text) continue;
    if (removeOcc.has(c.rawIndex)) continue;
    if (c.at && c.at < expireCutoff) { expiredCleaned += 1; continue; }   // 过期条目桥接本来就不读，顺手 compact
    if (keepOcc.has(c.rawIndex)) {
      const d = decisionByOcc.get(c.rawIndex);
      const row = { ...raw };
      if (d && d.kind === 'needs_her_input') {
        row.triage = { kind: 'needs_her_input', at: startedAt, reason: d.reason, confidence: Number(d.confidence.toFixed(3)), topic: d.topic || '' };
      } else if (d) {
        row.triage = { kind: d.kind, at: startedAt, reason: d.reason, confidence: Number(d.confidence.toFixed(3)) };
      }
      nextItems.push(row);
    } else if (processed.has(c.id)) {
      // 已处理过但还在池里（历史残留）→ 保留原样，等人工
      nextItems.push(raw);
    } else {
      nextItems.push(raw);
    }
  }
  writeJsonAtomic(pendingFile, { items: nextItems });

  // 8) 处理集合 + 账本 + 报表
  const processedNext = loadProcessed({ stateDir });
  for (const d of decisions) { if (!d.failedToClassify && !failedIds.has(d.id)) processedNext.add(d.id); }
  saveProcessed({ stateDir, ids: [...processedNext] });
  todayLedger.tokens += tokens;
  todayLedger.costCny = Math.round((Number(todayLedger.costCny || 0) + costCny) * 1e6) / 1e6;
  todayLedger.calls += calls;
  todayLedger.failed += failed;
  todayLedger.hardRules += report.written.ruleInbox;
  todayLedger.needsInput += report.keptForHer;
  todayLedger.written.ruleInbox += report.written.ruleInbox;
  todayLedger.written.culture += report.written.culture;
  todayLedger.written.lessons += report.written.lessons;
  todayLedger.deleted += report.deleted;
  todayLedger.lastRunAt = startedAt;
  saveTriageLedger({ stateDir, ledger: todayLedger });
  report.ledger = { day: todayLedger.day, tokens: todayLedger.tokens, costCny: todayLedger.costCny, calls: todayLedger.calls, hardRules: todayLedger.hardRules, needsInput: todayLedger.needsInput, written: todayLedger.written, deleted: todayLedger.deleted };
  report.deferred = deferred;
  report.pool.expiredCleaned = expiredCleaned;
  report.applied = applied;
  report.mergedEvidence = plan.merged.map((d) => ({ text: d.text, mergedInto: d.mergedInto || '', reason: d.reason }));
  report.pool.remaining = nextItems.length;
  try { writeJsonAtomic(path.join(stateDir, FILE_REPORT), report); } catch (e) { log(`[分诊] 报表写入失败：${String(e?.message ?? e)}`); }
  log(`[分诊] 完成：${counts.hard_rule} hard / ${counts.culture} culture / ${counts.hypothesis} lessons / ${counts.needs_her_input} 留她认 / ${counts.junk} 删除；tokens=${tokens} cost≈¥${costCny.toFixed(3)}`);
  return { ok: true, mode, report, decisions, plan };
}

/**
 * 生产用 writers（CLI 与 bridge 自动分诊共用）：
 *   rule-inbox / lessons 直接 append（目前没有导出 API）；culture 走注入的 experience-core upsertCulture。
 */
export function createStateWriters({ stateDir, upsertCulture = null } = {}) {
  const expDir = path.join(stateDir, EXP_DIR);
  const ruleInboxFile = path.join(expDir, FILE_RULE_INBOX);
  const lessonsFile = path.join(expDir, FILE_LESSONS);
  const append = (file, row) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 });
  };
  return {
    files: { ruleInbox: ruleInboxFile, lessons: lessonsFile },
    writeRuleInbox(entry) { append(ruleInboxFile, entry); return { ok: true, path: ruleInboxFile }; },
    writeLesson(lesson) { append(lessonsFile, lesson); return { ok: true, id: lesson.id }; },
    writeCulture(culture) {
      if (typeof upsertCulture !== 'function') return { ok: false, reason: 'culture_writer_unavailable' };
      const r = upsertCulture({
        topic: culture.topic,
        impression: culture.impression,
        detail: culture.detail,
        scope: culture.scope,
        source: culture.source,
        priority: culture.priority,
        status: culture.status || 'candidate',
        ownerTeaching: Boolean(culture.ownerTeaching),
        evidence: culture.evidence,
        at: culture.source?.at,
      });
      if (!r?.ok) return { ok: false, reason: r?.reason || 'upsert_culture_failed' };
      return { ok: true, id: r.entry?.id || '' };
    },
  };
}

/** rule-inbox 条目（schema 对齐 experience-core.upsertRuleInbox；目前没有导出 API，先按同 schema 落盘）。 */
export function buildRuleInboxEntry(decision = {}, at = Date.now()) {
  const topic = decision.topic || clip(decision.ruleText || decision.text, 20) || '未命名规则';
  return {
    id: `rule_${sha1Short(topic)}`,
    topic,
    ruleText: clip(decision.ruleText || decision.text, 120),
    scope: {},
    recordId: decision.id,
    recordIds: [decision.id],
    quote: clip(decision.text, 120),
    ...(Array.isArray(decision.mergedTexts) && decision.mergedTexts.length ? { mergedQuotes: decision.mergedTexts.map((t) => clip(t, 120)).slice(0, 5) } : {}),
    confidence: Number(decision.confidence) || 0,
    count: 1,
    status: 'candidate',
    source: 'pending_triage',
    createdAt: at,
    updatedAt: at,
  };
}

/** ownerCulture 记录（candidate，绝不 active）。scope 为空=全局；有 envKey 才带作用域。 */
export function buildCultureRecord(decision = {}, at = Date.now()) {
  const owner = Boolean(decision.isOwner) && decision.source !== 'group';
  const evidence = [{ source: owner ? 'owner_teaching' : 'pending_triage', text: clip(decision.text, 80), at: Number(decision.at) || at, id: decision.id }];
  for (const t of Array.isArray(decision.mergedTexts) ? decision.mergedTexts : []) evidence.push({ source: 'pending_triage_merged', text: clip(t, 80), at, id: '' });
  return {
    topic: clip(decision.topic, 20) || '未命名口径',
    impression: clip(decision.impression, 40),
    detail: clip(decision.ruleText || decision.text, 200),
    scope: decision.envKey ? { envKey: String(decision.envKey) } : {},
    source: { type: owner ? 'owner_teaching' : 'manual', recordId: decision.id, visibility: 'public', at },
    priority: 1,
    status: owner ? 'active' : 'candidate',   // active 需 owner 或 ≥2 独立证据；owner 教学 → active
    ownerTeaching: owner,
    evidence,
  };
}

/** lessons candidate 行（schema 对齐 lessons.jsonl；activationEligible=false，不 active）。 */
export function buildLessonCandidate(decision = {}, at = Date.now()) {
  const text = clip(decision.ruleText || decision.text, 160);
  return {
    id: `lesson_${sha1Short(`${decision.id}|triage`)}`,
    kind: 'lesson',
    v: 2,
    source: 'pending_triage',
    text,
    claim: text,
    envKey: decision.envKey ? String(decision.envKey) : '',
    sourceVisibility: 'public',
    recordId: decision.id,
    scope: decision.envKey ? { envKey: String(decision.envKey), contextId: '', goalId: '', strategy: 'speak' } : { envKey: '', contextId: '', goalId: '', strategy: 'speak' },
    at: Number(decision.at) || at,
    confidence: Number(decision.confidence) || 0.5,
    status: 'candidate',
    evidence: [],
    activationEligible: false,
    activationPending: false,
    createdAt: at,
    updatedAt: at,
    triage: { candidateId: decision.id, reason: decision.reason || '', topic: decision.topic || '', evidenceText: clip(decision.text, 80), mergedQuotes: (Array.isArray(decision.mergedTexts) ? decision.mergedTexts : []).map((t) => clip(t, 80)).slice(0, 5) },
  };
}

export const __test = { dayKey, readJson, writeJsonAtomic, loadExistingCorpus };
