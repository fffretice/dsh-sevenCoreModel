/**
 * 语言核心 · 开口前记忆预取 + 发送前事实核对
 * ============================================================================
 *
 * 为什么有这个模块（2026-12-01 拍板）
 * --------------------------------------
 * 11-27 她主动开口问「杯子做出来没」、12-01 15:34 又问「台灯到了没」，
 * 两次记忆卡里都有答案（11-14/11-16 的台灯记录 20+ 条、11-13~11-16 的杯子记录），
 * 但**那一轮 prompt 里没有可核对的事实**：记忆卡注入按「近期 + 重要度」选，
 * 十几天前的事实沉底了；旧版 purposeTopicHints 只按候选主题词捞，遇到
 * 「想问问主人现在在做什么」这种泛话题就什么都捞不到。
 *
 * 追问「不能一劳永逸吗，她起话题的时候为什么仍旧不主动去搜索记忆」——
 * 结论：不能靠提示词教她「先翻记忆」（她已经证明那句话不起作用），
 * 必须在链路里自动做两件事：
 *   A. 每轮开口前，用一次便宜的模型调用把「最近消息 + 目的候选 + 房间/日记 + 时间」
 *      变成 2~4 个具体的事实查询，检索记忆卡/主题页/全量卡，再 rerank 出 ≤5 条
 *      带日期的旧事实，注入 prompt（L3 动态区）。
 *   B. 每次发消息前，把要说的话和记忆里的事实比一遍：如果问的是「记忆里已有答案」
 *      的事实、或断言与记忆冲突 → 退回让她自己核对（revise，不硬 block）。
 *
 * 边界（重要）
 * ------------
 *  · 本模块属于**语言核心**（和 style-core / causal-core 同级），bridge 只在
 *    「开口前拼 prompt」和「发送前」两处调用；检索、模型、隐私、预算、日志都在这里。
 *  · **隐私按 env descriptor 过滤，不靠文本标签**：
 *      群聊（group:G）只能看到 originKind=group 且属于本群、或 public 的记录；
 *      私聊（private:U）沿用 memory-card 现有私聊视角（不筛，私聊里聊群事是正常的）。
 *    A 群的记忆不会串到 B 群；私聊来源的事实不会进群 prompt。
 *    主题页没有来源字段，所以群聊里只保留「能在本群可见记录里找到原文」的事实行。
 *  · 失败一律 fail-open：模型超时/坏 JSON/没有 key/超预算 → 返回空块或 pass；
 *    绝不能因为核对把她的正常发言卡死，也不能让唤醒因为预取失败而发不出去。
 *  · 关闭（language.prefetch.enabled=false / killSwitch=true）时：
 *      prefetch 返回空字符串、presend 直接 pass、**零模型调用**，bridge 拼出的
 *      prompt 与改前逐字节一致（块文本是空串，拼装函数不改变其余内容）。
 *  · 成本：单独账本 state/language-prefetch-ledger.json，日 cap 默认 50000 token；
 *    超了只跳过预取（不报错、不落失败日志噪音），发送前核对也按 cap 让行。
 *  · 日志：state/language-prefetch-log.jsonl（只记结构化字段 + 裁剪后的文本，
 *    draft/fact 都过脱敏；不发网络、不写其它文件）。
 *
 * 模型用法
 * --------
 *  1) 查询构造：deepseek-flash，输出 {"queries":[{q,want,why}]}；
 *  2) rerank：deepseek-flash，输出 {"facts":[{id,why}]}（只选 id，正文用记忆原文，
 *     避免模型改写事实、也避免「模型编一条记忆里没有的事实」）；
 *  3) 发送前核对：默认沿用 presendCheck 现有模型（异源裁判，默认 deepseek-v4-pro），
 *     输出 {"action":"pass|revise","reason":...,"evidence":[id]}；block 一律降级成 revise。
 *
 * 这个文件不 import bridge，也不读 QQ 连接；所有外部依赖由 createLanguagePrefetch 注入，
 * 因此可以用假 clock / 假 fetch 做离线单测（scripts/test-language-prefetch.mjs）。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { resolvePresendApiKey, sanitizeForLog } from './presend-check.js';
// 复用记忆卡/主题层的既有口径，不再各自复制一份（review P0-2 / P0-3）
import { canEnterGroupView as memoryCanEnterGroupView, isNoteRecord, originKindOf as memoryOriginKindOf } from './memory-card.js';
import { classifyRecord as classifyMemoryTopic } from './memory-topics.js';
import { SELF_SPEAKER_LABEL } from './memory-attribution.js';

export const LANGUAGE_PREFETCH_VERSION = 1;

/** 账本 / 日志 / 统计文件名（stateDir 下）。 */
export const LANGUAGE_PREFETCH_FILES = Object.freeze({
  ledger: 'language-prefetch-ledger.json',
  log: 'language-prefetch-log.jsonl',
  stats: 'language-prefetch-stats.json',
});

const DAY_MS = 24 * 3600 * 1000;

/** 自主唤醒（「她起话题」）的 reason；其余算被动回复。 */
export const PROACTIVE_REASONS = Object.freeze([
  'purpose', 'selfTime', 'drive', 'proactiveCheck', 'diary', 'narrative', 'kfc', 'sticker-review',
]);

/** 这些 reason 的 prompt 是特殊通道（自检/引导/控制台），预取既没用又添延迟，直接跳过。 */
const SKIP_PREFETCH_REASONS = Object.freeze(['bootstrap', 'admin', 'style-review', 'history']);

/**
 * 默认配置（live 默认开 —— 2026-12-01 拍板）。
 * 关掉的方法：config.json 里写 language.prefetch.enabled=false（或 killSwitch=true），
 * 60 秒内热生效，不用重启。
 */
export const DEFAULT_LANGUAGE_PREFETCH = Object.freeze({
  enabled: true,
  killSwitch: false,
  // rerank 失败时是否用确定性兜底（默认关；review P0-1：不用结论句词表）
  deterministicFallback: false,
  // 被动回复只收旧事实（≥N 天，purpose 路径不限）；与最近消息去重
  replyMinFactAgeDays: 3,
  // 触发面：自主唤醒必跑；被动回复默认也跑（同一会话 12 分钟内复用上一次的结果）
  onProactive: true,
  onReply: true,
  // 群聊也走（隐私过滤在模块内做）
  group: true,
  // 注入块
  maxFacts: 5,
  preferredFacts: 3,       // 质量 v2：块内优先 ≤3 条（最多 maxFacts）
  maxChars: 160,
  minFactChars: 8,         // 超短碎片（寒暄/标签）的结构性下限
  globalMinFactAgeDays: 1, // 所有路径都不注入「今天」的事实
  excludeSelf: false,      // 全量排除她自己的旧话（默认关：只排除旧问句，旧事/约定交给 rerank 判）
  excludeSelfQuestions: true, // 排除「她自己以前的问句」（结构：isSelf + 疑问句）
  excludeSources: ['system'],
  systemTags: ['system', '系统', 'system-note'],
  qualityGate: true,       // 块非空时再让一次 flash 质检（宁缺毋滥；失败 keep 不阻塞）
  presendGlobalScope: true, // 发送前核对检索范围：true=私聊+所有群（本地判断，不注入群 prompt）
  presendCrossWindowSimilarity: 0.8, // 跨窗口重复的二次模型阈值
  // 查询构造 / 检索
  maxRecentMessages: 10,
  maxQueries: 4,
  maxCandidates: 32,
  rerankMinCandidates: 6,
  roomDiaryDays: 3,
  replyMinIntervalMs: 12 * 60 * 1000,
  prefetchCacheTtlMs: 12 * 60 * 1000,
  // 模型
  model: 'deepseek-flash',
  fallbackModels: ['deepseek-v4-flash'],
  rerankModel: 'deepseek-v4-pro',   // 选事实这一步用强模型：flash 在 32 个候选里挑错过结论句（12-01 实测）
  temperature: 0.2,
  thinking: false,          // 预取/核对是结构化小任务，关思考省时省钱（presend 用异源裁判时也关）
  reasoningEffort: 'high',
  maxOutputTokens: 420,
  requestTimeoutMs: 6000,
  rerankTimeoutMs: 12000,
  prefetchTotalTimeoutMs: 6000,   // 整条预取硬上限（review P1-5）
  // 发送前核对
  presendCheck: true,
  // 'auto' = 沿用 bridge 的 presendCheck.mode（shadow/live）；shadow 只记录不退回
  presendMode: 'auto',
  presendMinConfidence: 0.8,
  presendHardTimeoutMs: 2000,
  presendModel: 'deepseek-flash',   // 2s 硬上限下 flash 更稳；要异源裁判可在 config 覆盖成 deepseek-v4-pro
  // 2026-12-02：行动/表达适配判断（通用层）：发声前判断「这句话/这个动作放在当前环境是否合适」，
  // 不适合可换渠道（私聊）、暂缓（hold）或不做（refuse）。不只服务群聊隐私，未来身体/工具动作也走同一入口。
  actionFit: { enabled: true, minConfidence: 0.75, timeoutMs: 1800 },
  presend: {
    timeoutMs: 5000,
    cooldownMs: 90 * 1000,      // 同一会话 90 秒最多退回 1 次（防循环）
    minDraftChars: 4,
    maxDraftChars: 260,
    maxCandidates: 8,
    maxEvidence: 3,
    cacheTtlMs: 60 * 1000,      // 同一条文本 60 秒内不重复问模型
    minCandidateScore: 2,       // 草稿和记忆候选的字面关联低于这个分数就不花模型钱
  },
  // 预算：prefetch / presend 分开记账（review P1-4）
  prefetchTokenCap: 120000,
  presendTokenCap: 60000,
  dailyTokenCap: 0,          // 兼容旧配置：>0 时作为两条合计的额外总 cap
  statsFile: '',
  pricing: { inputPerM: 1, outputPerM: 4 },   // deepseek-flash 非高峰价（元/百万 token）
  // 日志
  log: {
    file: LANGUAGE_PREFETCH_FILES.log,
    maxRows: 20000,
    retentionDays: 14,
    maxDraftChars: 200,
    maxFactChars: 90,
  },
});

// ── 小工具 ──────────────────────────────────────────────────────────────────

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function clampNum(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function asBool(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 1 || value === '1') return true;
  if (value === 'false' || value === 0 || value === '0') return false;
  return fallback;
}

function clip(text, max) {
  const s = String(text ?? '');
  const n = Number(max) || 0;
  if (n <= 0 || s.length <= n) return s;
  return `${s.slice(0, Math.max(0, n - 1))}…`;
}

function normSpace(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').replace(/[\t ]+/g, ' ').trim();
}

function localDayKey(at = Date.now()) {
  const d = new Date(Number(at) || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function mmdd(at) {
  const d = new Date(Number(at) || 0);
  if (!Number.isFinite(d.getTime()) || !Number(at)) return '';
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function ymd(at) {
  const d = new Date(Number(at) || 0);
  if (!Number.isFinite(d.getTime()) || !Number(at)) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function timeOf(value, fallback = 0) {
  const t = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
  return Number.isFinite(t) ? t : fallback;
}

function hashText(text, len = 12) {
  return crypto.createHash('sha1').update(String(text ?? '')).digest('hex').slice(0, len);
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {}
}

/**
 * 给模型看的文本脱敏：QQ 号 / @ / 本机路径 / 长令牌 / 手机号。
 * 注意：保留普通文字（查询构造靠它），只去掉「能定位到人」的标识。
 */
export function redactForModel(text, { maxChars = 0 } = {}) {
  let s = String(text ?? '');
  s = s.replace(/@[^\s，。；：、（）()]{1,24}/g, '@某人');
  s = s.replace(/\b\d{6,12}\b/g, '[号码]');
  s = s.replace(/https?:\/\/[^\s，。；、]+/g, '[链接]');
  s = sanitizeForLog(s, { maxChars: 0 });
  return maxChars > 0 ? clip(s, maxChars) : s;
}

/** 中文粗分词：连续汉字取 2 字滑窗 + 英文/数字整词；用于本地打分，不追求精确。 */
const STOP_BIGRAMS = new Set([
  '一个', '这个', '那个', '就是', '什么', '怎么', '可以', '不是', '没有', '还是', '已经',
  '我们', '你们', '他们', '自己', '现在', '今天', '明天', '昨天', '然后', '因为', '所以',
  '时候', '一下', '一点', '真的', '觉得', '知道', '可能', '应该', '需要', '东西', '事情',
]);

const STOP_WORDS = new Set([
  ...STOP_BIGRAMS, '主人', '对方', '他们', '这个', '那个', '现在', '现在在', '在做什么', '什么',
  '能不能', '是不是', '有没有', '之前', '之后', '已经', '一下', '我们', '你们', '就是',
]);

let zhSegmenter = null;
try {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    zhSegmenter = new Intl.Segmenter('zh-Hans', { granularity: 'word' });
  }
} catch { zhSegmenter = null; }

/**
 * 中文粗分词（检索用）。
 * 优先用 Intl.Segmenter 按词切（「杯子」「做出来」「开口」是整词，不会切出「妹做」这种噪声）；
 * 没有 Segmenter 的环境退回 2 字滑窗。长句（>8 字）才补滑窗，保证「之前问过」这类组合也命中。
 */
export function extractTokens(text, { limit = 18 } = {}) {
  const out = [];
  const push = (tok) => {
    const t = String(tok ?? '').trim();
    if (t.length < 2 || t.length > 12) return;
    if (STOP_WORDS.has(t)) return;
    if (!out.includes(t)) out.push(t);
  };
  const src = String(text ?? '');
  // Intl.Segmenter 会把「台灯」切成「音」「箱」两个单字词，直接按词取会丢实体。
  // 所以先按「连续 word-like 片段」拼回一个 run（空格/标点才是分隔），再对 run 取整词 + 2 字窗口。
  const runs = [];
  if (zhSegmenter) {
    try {
      let cur = '';
      for (const seg of zhSegmenter.segment(src)) {
        const w = String(seg.segment || '');
        if (seg.isWordLike) {
          cur += w;
        } else {
          if (cur) runs.push(cur);
          cur = '';
        }
      }
      if (cur) runs.push(cur);
    } catch { runs.length = 0; }
  }
  if (!runs.length) {
    for (const segment of src.split(/[^\u4e00-\u9fa5A-Za-z0-9]+/)) {
      if (!segment) continue;
      runs.push(segment);
      if (out.length >= limit) break;
    }
  }
  for (const run of runs) {
    if (!run) continue;
    if (/[\u4e00-\u9fa5]/.test(run)) {
      push(run);
      if (run.length >= 3) {
        for (let i = 0; i + 2 <= run.length; i += 1) push(run.slice(i, i + 2));
      }
    } else if (run.length >= 3) {
      push(run);
    }
    if (out.length >= limit) break;
  }
  return out.slice(0, limit);
}

/**
 * 把查询变成带权重的检索 token。
 * 为什么不用「所有查询词一视同仁」：11-27/12-01 两次翻车都是因为「主人/现在/能」这种
 * 高频词把真正的实体（台灯/杯子）压掉了。这里按「查询词 > 想确认什么」分权重，
 * 再用热卡里的文档频率做一次 idf 加权：越少见的词越值钱。
 * @param {Array<{q,want}>} queries
 * @param {Array<object>} records 热卡记录（只用来数 df，不落盘）
 */
export function buildSearchTokens(queries = [], records = [], { limit = 24 } = {}) {
  const base = new Map();
  const bump = (tok, weight) => {
    const t = String(tok || '');
    if (t.length < 2) return;
    base.set(t, Math.max(Number(base.get(t)) || 0, weight));
  };
  for (const q of asArray(queries).slice(0, 6)) {
    // 查询里靠前的词通常就是实体（模型习惯「实体 + 状态」），权重按位置递减，
    // 避免「开口/问过」这种动词把真正的实体（杯子/台灯）压掉。
    extractTokens(q.q, { limit: 10 }).forEach((tok, i) => bump(tok, Math.max(1.5, 5 - i * 0.6)));
    for (const tok of extractTokens(q.want, { limit: 8 })) bump(tok, 1);
  }
  const n = Math.max(1, asArray(records).length);
  const df = new Map();
  const hays = asArray(records).slice(0, 800).map((r) => `${r?.title || ''} ${r?.text || ''}`);
  for (const tok of base.keys()) {
    let count = 0;
    for (const hay of hays) if (hay.includes(tok)) count += 1;
    df.set(tok, count);
  }
  const out = [];
  for (const [tok, weight] of base) {
    const freq = df.get(tok) || 0;
    const idf = 1 + Math.log(1 + n / (freq + 1));
    out.push({ tok, weight: Math.round(weight * idf * 100) / 100, df: freq, n });
  }
  out.sort((a, b) => b.weight - a.weight || b.tok.length - a.tok.length);
  return out.slice(0, Math.max(4, Number(limit) || 24));
}

/**
 * 按词取 token（供实体识别/稀有词覆盖用）：Intl.Segmenter 把「台灯」拆成单字时，
 * 把连续单字两两合并恢复成词（音+箱→台灯、到+了→到了），多字词原样保留。
 * 比 2 字滑窗干净，不会产出「个音」这种噪声。
 */
export function extractWordTokens(text, { limit = 16 } = {}) {
  const words = [];
  const push = (w) => {
    const t = String(w || '').trim();
    if (t.length >= 2 && t.length <= 12 && !STOP_WORDS.has(t) && !words.includes(t)) words.push(t);
  };
  if (!zhSegmenter) return extractTokens(text, { limit });
  let singles = '';
  try {
    for (const seg of zhSegmenter.segment(String(text ?? ''))) {
      if (!seg.isWordLike) { singles = ''; continue; }
      const w = String(seg.segment || '');
      if (w.length === 1 && /[\u4e00-\u9fa5]/.test(w)) { singles += w; continue; }
      if (singles) {
        for (let i = 0; i + 2 <= singles.length; i += 2) push(singles.slice(i, i + 2));
        singles = '';
      }
      push(w);
      if (words.length >= limit) break;
    }
    if (singles.length >= 2) {
      for (let i = 0; i + 2 <= singles.length; i += 2) push(singles.slice(i, i + 2));
    }
  } catch { return extractTokens(text, { limit }); }
  return words.slice(0, limit);
}

// ── 配置归一化 / 热读 ───────────────────────────────────────────────────────

/** 把 config 里的 `language.prefetch` 归一化成可用配置（坏值静默回落默认值）。 */
export function normalizeLanguagePrefetchConfig(raw = {}, { fallback = DEFAULT_LANGUAGE_PREFETCH } = {}) {
  const base = { ...DEFAULT_LANGUAGE_PREFETCH, ...asObject(fallback) };
  const input = asObject(raw);
  const presendInput = asObject(input.presend);
  const logInput = asObject(input.log);
  const pricingInput = asObject(input.pricing);
  const cfg = {
    ...base,
    enabled: asBool(input.enabled, base.enabled !== false),
    killSwitch: asBool(input.killSwitch, base.killSwitch === true),
    onProactive: asBool(input.onProactive, base.onProactive !== false),
    onReply: asBool(input.onReply, base.onReply !== false),
    group: asBool(input.group, base.group !== false),
    maxFacts: clampInt(input.maxFacts, 1, 8, base.maxFacts),
    preferredFacts: clampInt(input.preferredFacts, 1, 8, base.preferredFacts ?? 3),
    minFactChars: clampInt(input.minFactChars, 2, 60, base.minFactChars ?? 8),
    globalMinFactAgeDays: clampNum(input.globalMinFactAgeDays, 0, 90, base.globalMinFactAgeDays ?? 1),
    excludeSelf: asBool(input.excludeSelf, base.excludeSelf === true),
    excludeSelfQuestions: asBool(input.excludeSelfQuestions, base.excludeSelfQuestions !== false),
    excludeSources: (Array.isArray(input.excludeSources) ? input.excludeSources : base.excludeSources || []).map(String),
    systemTags: (Array.isArray(input.systemTags) ? input.systemTags : base.systemTags || []).map(String),
    qualityGate: asBool(input.qualityGate, base.qualityGate !== false),
    presendGlobalScope: asBool(input.presendGlobalScope, base.presendGlobalScope !== false),
    presendCrossWindowSimilarity: Math.max(0.5, Math.min(1, Number(input.presendCrossWindowSimilarity) || base.presendCrossWindowSimilarity || 0.8)),
    maxChars: clampInt(input.maxChars, 40, 600, base.maxChars),
    maxRecentMessages: clampInt(input.maxRecentMessages, 1, 30, base.maxRecentMessages),
    maxQueries: clampInt(input.maxQueries, 1, 6, base.maxQueries),
    maxCandidates: clampInt(input.maxCandidates, 4, 80, base.maxCandidates),
    rerankMinCandidates: clampInt(input.rerankMinCandidates, 1, 60, base.rerankMinCandidates),
    roomDiaryDays: clampInt(input.roomDiaryDays, 0, 14, base.roomDiaryDays),
    replyMinIntervalMs: clampInt(input.replyMinIntervalMs, 0, 6 * 3600 * 1000, base.replyMinIntervalMs),
    prefetchCacheTtlMs: clampInt(input.prefetchCacheTtlMs, 0, 6 * 3600 * 1000, base.prefetchCacheTtlMs),
    model: String(input.model ?? base.model ?? '').trim() || DEFAULT_LANGUAGE_PREFETCH.model,
    fallbackModels: (Array.isArray(input.fallbackModels) ? input.fallbackModels : base.fallbackModels || [])
      .map((x) => String(x || '').trim()).filter(Boolean).slice(0, 4),
    rerankModel: String(input.rerankModel ?? base.rerankModel ?? '').trim(),
    rerankTimeoutMs: clampInt(input.rerankTimeoutMs, 1500, 30000, base.rerankTimeoutMs ?? 12000),
    temperature: clampNum(input.temperature, 0, 1.5, base.temperature),
    thinking: asBool(input.thinking, base.thinking === true),
    reasoningEffort: String(input.reasoningEffort ?? base.reasoningEffort ?? 'high').trim() || 'high',
    maxOutputTokens: clampInt(input.maxOutputTokens, 80, 4000, base.maxOutputTokens),
    requestTimeoutMs: clampInt(input.requestTimeoutMs, 1000, 30000, base.requestTimeoutMs),
    presendCheck: asBool(input.presendCheck, base.presendCheck !== false),
    presendMode: String(input.presendMode ?? base.presendMode ?? 'auto').trim() || 'auto',
    presendMinConfidence: clampNum(input.presendMinConfidence, 0, 1, base.presendMinConfidence ?? 0.8),
    presendHardTimeoutMs: clampInt(input.presendHardTimeoutMs, 300, 10000, base.presendHardTimeoutMs ?? 2000),
    deterministicFallback: asBool(input.deterministicFallback, base.deterministicFallback === true),
    replyMinFactAgeDays: clampNum(input.replyMinFactAgeDays, 0, 90, base.replyMinFactAgeDays ?? 3),
    prefetchTotalTimeoutMs: clampInt(input.prefetchTotalTimeoutMs, 1000, 30000, base.prefetchTotalTimeoutMs ?? 6000),
    presendModel: String(input.presendModel ?? base.presendModel ?? '').trim(),
    presend: {
      ...DEFAULT_LANGUAGE_PREFETCH.presend,
      ...asObject(base.presend),
      ...presendInput,
      timeoutMs: clampInt(presendInput.timeoutMs, 800, 20000, base.presend?.timeoutMs ?? 5000),
      cooldownMs: clampInt(presendInput.cooldownMs, 0, 30 * 60 * 1000, base.presend?.cooldownMs ?? 90000),
      minDraftChars: clampInt(presendInput.minDraftChars, 2, 80, base.presend?.minDraftChars ?? 4),
      maxDraftChars: clampInt(presendInput.maxDraftChars, 40, 1000, base.presend?.maxDraftChars ?? 260),
      maxCandidates: clampInt(presendInput.maxCandidates, 2, 20, base.presend?.maxCandidates ?? 8),
      maxEvidence: clampInt(presendInput.maxEvidence, 1, 5, base.presend?.maxEvidence ?? 3),
      cacheTtlMs: clampInt(presendInput.cacheTtlMs, 0, 10 * 60 * 1000, base.presend?.cacheTtlMs ?? 60000),
      minCandidateScore: clampNum(presendInput.minCandidateScore, 0, 100, base.presend?.minCandidateScore ?? 2),
    },
    prefetchTokenCap: clampInt(input.prefetchTokenCap, 0, 1000000, base.prefetchTokenCap ?? 120000),
    presendTokenCap: clampInt(input.presendTokenCap, 0, 1000000, base.presendTokenCap ?? 60000),
    dailyTokenCap: clampInt(input.dailyTokenCap, 0, 2000000, base.dailyTokenCap ?? 0),
    statsFile: String(input.statsFile ?? base.statsFile ?? '').trim(),
    pricing: {
      inputPerM: clampNum(pricingInput.inputPerM, 0, 1000, base.pricing?.inputPerM ?? 1),
      outputPerM: clampNum(pricingInput.outputPerM, 0, 1000, base.pricing?.outputPerM ?? 4),
    },
    log: {
      ...DEFAULT_LANGUAGE_PREFETCH.log,
      ...asObject(base.log),
      ...logInput,
      file: String(logInput.file ?? base.log?.file ?? LANGUAGE_PREFETCH_FILES.log ?? '').trim() || LANGUAGE_PREFETCH_FILES.log,
      maxRows: clampInt(logInput.maxRows, 100, 200000, base.log?.maxRows ?? 20000),
      retentionDays: clampInt(logInput.retentionDays, 1, 365, base.log?.retentionDays ?? 14),
      maxDraftChars: clampInt(logInput.maxDraftChars, 20, 1000, base.log?.maxDraftChars ?? 200),
      maxFactChars: clampInt(logInput.maxFactChars, 20, 500, base.log?.maxFactChars ?? 90),
    },
  };
  return cfg;
}

/**
 * 从 config.json 热读 `language.prefetch`（60s 缓存，文件坏了保留上一份）。
 * 只读一个键，不碰其它配置；缺省时返回默认（live 默认开）。
 */
export function readLanguagePrefetchConfig(configPath, { fallback = null, now = () => Date.now(), cache = null } = {}) {
  const state = cache && typeof cache === 'object' ? cache : {};
  const cacheMs = 60 * 1000;
  if (state.loadedAt && now() - state.loadedAt < cacheMs && state.cfg) {
    return { cfg: state.cfg, source: state.source || 'cache' };
  }
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {}
  if (!raw) {
    // review P1-8：读失败保留上一份有效配置（不能因为一次坏文件把 enabled 变回 true）；
    // 只有第一次就失败时用 fallback。
    if (state.cfg) return { cfg: state.cfg, source: 'sticky', error: 'config_read_failed' };
    const cfg = normalizeLanguagePrefetchConfig({}, { fallback: fallback || DEFAULT_LANGUAGE_PREFETCH });
    state.cfg = cfg;
    state.loadedAt = now();
    state.source = configPath;
    return { cfg, source: configPath, error: 'config_read_failed' };
  }
  const cfg = normalizeLanguagePrefetchConfig(asObject(raw.language).prefetch, { fallback: fallback || DEFAULT_LANGUAGE_PREFETCH });
  state.cfg = cfg;
  state.loadedAt = now();
  state.source = configPath;
  return { cfg, source: configPath };
}

/** 这条唤醒要不要预取（reason + 配置开关）。 */
export function shouldPrefetchForReason(reason, config = DEFAULT_LANGUAGE_PREFETCH) {
  const cfg = config || DEFAULT_LANGUAGE_PREFETCH;
  if (cfg.enabled === false || cfg.killSwitch === true) return { ok: false, skipped: 'disabled' };
  const base = String(reason ?? '').split(':')[0] || '';
  if (!base || SKIP_PREFETCH_REASONS.includes(base)) return { ok: false, skipped: 'reason' };
  const proactive = PROACTIVE_REASONS.includes(base);
  if (proactive) return cfg.onProactive === false ? { ok: false, skipped: 'onProactive' } : { ok: true, proactive: true };
  return cfg.onReply === false ? { ok: false, skipped: 'onReply' } : { ok: true, proactive: false };
}

// ── 隐私：env descriptor + 记录可见性 ──────────────────────────────────────

/**
 * 把会话 key 变成 env descriptor（不靠文本推断）。
 * @returns {{key:string, place:'private'|'group'|'', groupId:string, privateUin:string}}
 */
export function envDescriptorOf(key) {
  const k = String(key ?? '').trim();
  if (k.startsWith('group:')) return { key: k, place: 'group', groupId: k.slice(6), privateUin: '' };
  if (k.startsWith('private:')) return { key: k, place: 'private', groupId: '', privateUin: k.slice(8) };
  return { key: k, place: '', groupId: '', privateUin: '' };
}

/**
 * 一条记忆记录在这个 env 里可不可见。
 *  · 私聊：沿用 memory-card 现有私聊视角（不筛）。
 *  · 群聊：只放 originKind=group 且同群、或 public。unknown/mixed/private/pet 一律不放
 *    （旧记录缺来源 → 宁少说，不把私聊/别的群带进这个群）。
 */
export function isRecordVisibleInEnv(record, env, { canEnterGroupView = null, originKindOf = null } = {}) {
  const place = String(env?.place || '');
  const conv = String(record?.conversationKey || '');
  let kind = '';
  try {
    kind = typeof originKindOf === 'function' ? String(originKindOf(record) || '') : '';
  } catch { kind = ''; }
  if (!kind) kind = String(record?.originKind || '') || memoryOriginKindOf(record);
  const groupViewOk = (() => {
    try {
      if (typeof canEnterGroupView === 'function') return canEnterGroupView(record) === true;
      if (record && typeof canEnterGroupView === 'function') return false;
    } catch {}
    return memoryCanEnterGroupView(record) === true;
  })();
  if (place === 'group') {
    // 群聊：先过 memory-card 的群视角闸，再要求「本群」或公开来源（A 群不串 B 群）。
    if (!groupViewOk) return false;
    if (kind === 'public') return true;
    if (kind !== 'group') return false;
    if (conv) return conv === String(env.key || '');
    const gid = String(record?.groupId || '');
    return Boolean(gid) && gid === String(env.groupId || '');
  }
  if (place === 'private') {
    // 私聊：按 conversationKey 过滤——别的私聊线的事实不进这条私聊；
    // 群/公开来源可以在私聊里看到（沿用 memory-card 私聊视角），无 conversationKey 的手动事实保留。
    if (conv && conv.startsWith('private:') && conv !== String(env.key || '')) return false;
    return true;
  }
  return false;
}

function factRecordId(record, prefix = 'mem') {
  return String(record?.id || record?.sourceId || `${prefix}:${hashText(`${record?.createdAt || ''}|${record?.text || ''}`, 16)}`);
}

export function factTextOf(record) {
  const title = String(record?.title || '').trim();
  const text = String(record?.text || '').trim();
  // review P1-9：以前 title+text 直接拼会把同一条正文拼两遍。现在正文优先；只有正文为空才用标题。
  // review 上线 #7：块里不暴露来源标签——剥掉「你自己：/和某某：」这类系统说话人前缀（审计日志另行保留 speaker）。
  const strip = (x) => {
    let out = String(x || '');
    const speaker = String(record?.speaker || '').trim();
    if (speaker && out.startsWith(`${speaker}：`)) out = out.slice(speaker.length + 1);
    if (out.startsWith(`${SELF_SPEAKER_LABEL}：`)) out = out.slice(SELF_SPEAKER_LABEL.length + 1);
    out = out.replace(/^和[^：:\n]{1,8}[：:]\s*/, '');
    return normSpace(out);
  };
  return strip(text || title);
}

/**
 * 结构性排除（质量 v2；按结构字段/长度/时间，不建领域关键词黑名单）：
 *  - source ∈ excludeSources（system 等）、tags 命中 systemTags、title 以【系统/[系统 开头
 *  - 超短碎片（< minFactChars）：寒暄/标签类（「吃麦麦」「睡眠保护」）大多落在这里
 *  - 「她自己以前说过的话」isSelf（旧问句/旧碎碎念）
 *  - 摘要笔记 isNoteRecord（最近回顾/每日回顾，不是原始事实）
 *  - 今天的事实（globalMinFactAgeDays=1，所有路径）
 * 开发/PM/助手内部事务不写代码黑名单，交给 rerank 提示词排除。
 */
export function isRecordStructurallyExcluded(record, { nowAt = Date.now(), cfg = DEFAULT_LANGUAGE_PREFETCH } = {}) {
  if (!record) return true;
  if (cfg.excludeSelf === true && record.isSelf === true) return true;
  if (cfg.excludeSelfQuestions !== false && record.isSelf === true) {
    const t = factTextOf(record).trim();
    if (/[?？]\s*$|(?:吗|么|呢|没)\s*[（(]?\s*$/.test(t)) return true;
  }
  const source = String(record.source || '');
  if (asArray(cfg.excludeSources).includes(source)) return true;
  const tags = asArray(record.tags).map((x) => String(x || '').toLowerCase());
  const sysTags = asArray(cfg.systemTags).map((x) => String(x || '').toLowerCase());
  if (tags.some((t) => sysTags.includes(t))) return true;
  const title = String(record.title || '').trim();
  if (/^[【[]\s*(?:系统|system)/i.test(title)) return true;
  const text = factTextOf(record);
  if (text.length < Math.max(2, Number(cfg.minFactChars) || 8)) return true;
  if (isNoteRecord(record)) return true;
  const at = timeOf(record.createdAt, 0);
  const minAgeMs = Math.max(0, Number(cfg.globalMinFactAgeDays) || 0) * DAY_MS;
  if (at && minAgeMs > 0 && nowAt - at < minAgeMs) return true;
  return false;
}

/**
 * 按查询词 + 上下文给记录打分。纯函数，方便单测。
 * @param {object} record {title,text,createdAt,importance,isSelf,...}
 * @param {string[]} tokens 查询 token（已拆好）
 * @param {object} opts {now, queryCount}
 */
export function scoreRecordForQueries(record, tokens = [], opts = {}) {
  const now = Number(opts.now) || Date.now();
  const hay = `${record?.title || ''} ${record?.text || ''} ${record?.detail || ''} ${record?.botReply || ''}`;
  if (!hay.trim()) return 0;
  let score = 0;
  for (const item of tokens) {
    const tok = typeof item === 'string' ? item : String(item?.tok || '');
    if (!tok) continue;
    const weight = typeof item === 'string' ? 1 : Math.max(0.2, Number(item?.weight) || 1);
    if (hay.includes(tok)) score += weight * 2.5;   // 权重里已含 idf/位置；别再按词长放大，长短语会压掉实体
  }
  if (!score) return 0;
  const at = timeOf(record?.createdAt, 0);
  const ageDays = at ? Math.max(0, (now - at) / DAY_MS) : 999;
  // 旧事实也要能捞出来：14 天内轻微加分，14 天外不扣分（这次就是十几天的旧事实救场）。
  if (ageDays <= 7) score += 1.2;
  else if (ageDays <= 30) score += 0.6;
  // 状态/事实类词汇（「已经/接通/到货/能做/约定」）更值得在开口前提。
  if (/已经|接通|到货|到家|能用|会说话|试过|说好|答应|记得|做过|买|刷了|接管|开口|做出来/.test(hay)) score += 1.5;
  const importance = Number(record?.importance);
  if (Number.isFinite(importance)) score += Math.min(2, importance / 80);
  if (record?.isSelf === true) score -= 0.4;   // 她自己没信息量的重复话，轻微降权（问过/做过的记录仍可能被 rerank 选中）
  if (record?.pinned === true || record?.anchor === true) score += 0.8;
  // 「最近回顾/每日回顾」是摘要笔记，措辞里常带元信息，检索时容易压过原始原话；
  // 降权口径复用 memory-card 的 isNoteRecord（review P0-2：不要复制 NOTE_TITLE_RE）。
  if (isNoteRecord(record)) score -= 1.5;
  return Math.max(0, Math.round(score * 100) / 100);
}

/** 把候选排好序、去重（同一条记录 / 同首 40 字只留分高的）。 */
export function dedupeCandidates(rows = [], { limit = 24 } = {}) {
  const out = [];
  const seen = new Set();
  for (const row of asArray(rows)) {
    if (!row || !String(row.text || '').trim()) continue;
    const sigBase = normSpace(`${row.date || ''}|${row.text || ''}`).slice(0, 46);
    const sig = hashText(sigBase, 16);
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(row);
  }
  out.sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0) || (Number(b.at) || 0) - (Number(a.at) || 0));
  // 去重后再按分数取前 limit 条（保证每轮候选有界）
  return out.slice(0, Math.max(1, Number(limit) || 24));
}

/**
 * 渲染注入块。规则：
 *  · 最多 maxFacts 条、整块（含标题）不超过 maxChars；
 *  · 每条带日期（YYYY-MM-DD），描述性陈述，不给命令；
 *  · 放不下就少放，不硬塞。
 * @param {Array<{date,text}>} facts
 */
/**
 * 选中的事实再做一次「相似去重」（质量 v2 第 3 条）：同主题/相似句只留一条。
 * 用 token 覆盖率而非领域词：两句话共享 ≥70% 的候选 token 视为重复。
 */
export function dedupeSimilarFacts(facts = [], { threshold = 0.7, maxFacts = 5 } = {}) {
  const out = [];
  const tokenSets = [];
  for (const f of asArray(facts)) {
    if (!f || !String(f.text || '').trim()) continue;
    const toks = extractTokens(String(f.text || ''), { limit: 24 });
    const set = new Set(toks);
    let dup = false;
    for (const prev of tokenSets) {
      if (!set.size || !prev.size) continue;
      let hit = 0;
      for (const t of set) if (prev.has(t)) hit += 1;
      if (hit / Math.max(set.size, prev.size) >= threshold) { dup = true; break; }
    }
    if (dup) continue;
    out.push(f);
    tokenSets.push(set);
    if (out.length >= Math.max(1, Number(maxFacts) || 5)) break;
  }
  return out;
}

/**
 * 质量 v2：块内优先 ≤3 条时，先保证「不同日期」各一条（避免连续三条都是同一天的碎片），
 * 再按模型顺序补满。纯结构规则，不含领域词。
 */
export function selectDateDiverseFacts(facts = [], { maxFacts = 3 } = {}) {
  const cap = Math.max(1, Number(maxFacts) || 3);
  const out = [];
  const dates = new Set();
  for (const f of asArray(facts)) {
    if (!f || !String(f.text || '').trim()) continue;
    const d = String(f.date || '');
    if (dates.has(d)) continue;
    dates.add(d);
    out.push(f);
    if (out.length >= cap) return out;
  }
  for (const f of asArray(facts)) {
    if (out.length >= cap) break;
    if (!f || !String(f.text || '').trim() || out.includes(f)) continue;
    out.push(f);
  }
  return out;
}

export function renderPrefetchBlock(facts = [], { maxFacts = 5, maxChars = 160, header = '【开口前先看一眼】', hint = '（记忆里的旧事，日期是发生时间；不是结论，提不提你自己看）' } = {}) {
  const list = asArray(facts)
    .map((f) => ({ date: String(f?.date || '').trim(), text: normSpace(f?.text || '') }))
    .filter((f) => f.date && f.text)
    .slice(0, Math.max(1, Number(maxFacts) || 5));
  if (!list.length) return '';
  const limit = Math.max(40, Number(maxChars) || 160);
  const used = () => header.length + 1 + lines.reduce((n, l) => n + l.length + 1, 0);
  const lines = [];
  for (const fact of list) {
    const prefix = `- ${fact.date} `;
    // 先给每条事实留出「完整可读」的空间；不够就按剩余空间截断（截断也比整条消失强）。
    const withHint = used() + hint.length + 1;
    let allowed = limit - used() - prefix.length - 1;
    if (withHint <= limit) allowed = Math.min(allowed, 56);
    if (allowed < 10) {
      // 再试一次：丢掉 hint 也要把这条塞进去
      allowed = limit - used() - prefix.length - 1;
      if (allowed < 10) break;
    }
    const text = fact.text.length > allowed ? `${fact.text.slice(0, allowed - 1)}…` : fact.text;
    const line = `${prefix}${text}`;
    if (used() + line.length + 1 > limit) break;
    lines.push(line);
  }
  if (!lines.length) return '';
  const trailer = used() + hint.length + 1 <= limit ? `\n${hint}` : '';
  return `${header}\n${lines.join('\n')}${trailer}`;
}

/**
 * rerank 候选池排序：按查询词权重分配槽位 + 时间轴覆盖。
 * 目的：稀有实体（杯子/台灯）命中的旧事实不能被「最近回顾」这类摘要或群聊碎片挤掉。
 */
export function rankCandidatesWithCoverage(candidates = [], tokens = [], { limit = 24 } = {}) {
  const rows = dedupeCandidates(candidates, { limit: Math.max(1, Number(limit) || 24) * 4 });
  const cap = Math.max(1, Number(limit) || 24);
  const picked = [];
  const seen = new Set();
  const push = (row) => {
    if (picked.length >= cap) return;
    const key = String(row?.id || `${row?.date}|${row?.text}`);
    if (!row || seen.has(key)) return;
    seen.add(key);
    picked.push(row);
  };
  const tokenList = asArray(tokens)
    .map((t) => (typeof t === 'string' ? { tok: t, weight: 1 } : t))
    .filter((t) => t && String(t.tok || '').length >= 2)
    .sort((a, b) => (Number(b.weight) || 0) - (Number(a.weight) || 0))
    .slice(0, 5);
  const slots = [12, 6, 4, 2, 2];
  tokenList.forEach((token, ti) => {
    const hits = rows.filter((row) => String(row.text || '').includes(String(token.tok)));
    if (!hits.length) return;
    const byScore = hits.slice();
    for (const row of byScore.slice(0, 2)) push(row);
    const byDate = hits.slice().sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
    let want = Math.max(1, (slots[ti] || 1) - 2);
    const step = Math.max(1, Math.floor(byDate.length / want));
    for (let i = 0; i < byDate.length && want > 0; i += step) {
      push(byDate[i]);
      want -= 1;
    }
  });
  for (const row of rows) {
    if (picked.length >= cap) break;
    push(row);
  }
  return picked.slice(0, cap);
}

/** 选事实（rerank 失败 / 候选不多时的本地兜底）：按分数、带日期。 */
export function selectFactsLocally(candidates = [], { maxFacts = 5 } = {}) {
  return asArray(candidates)
    .filter((c) => c && c.date && String(c.text || '').trim())
    .slice(0, Math.max(1, Number(maxFacts) || 5));
}

// ── 模型输出解析 ────────────────────────────────────────────────────────────

function stripJsonFence(content) {
  let s = String(content ?? '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) return s.slice(start, end + 1);
  return s;
}

function parseJsonLoose(content) {
  try {
    return JSON.parse(stripJsonFence(content));
  } catch {
    return null;
  }
}

/**
 * 解析查询构造器输出。容忍字符串数组 / 对象数组 / 键名漂移（queries/search/items）。
 * @returns {Array<{q:string,want:string,why:string}>}
 */
export function parseQueryResult(content, { maxQueries = 4 } = {}) {
  const parsed = parseJsonLoose(content);
  if (!parsed) return [];
  const list = asArray(parsed.queries || parsed.search || parsed.items || parsed.queries_list || []);
  const out = [];
  for (const item of list) {
    const obj = typeof item === 'string' ? { q: item } : asObject(item);
    const q = normSpace(obj.q || obj.query || obj.keyword || obj.text || '').slice(0, 60);
    if (q.length < 2) continue;
    out.push({
      q,
      want: normSpace(obj.want || obj.confirm || obj.target || '').slice(0, 60),
      why: normSpace(obj.why || obj.reason || '').slice(0, 80),
    });
    if (out.length >= Math.max(1, Number(maxQueries) || 4)) break;
  }
  return out;
}

/**
 * 解析 rerank 输出：只认候选里存在的 id（数字下标或原 id 字符串都可），拒绝编造。
 * @returns {Array<{id:string, why:string}>}
 */
export function parseRerankResult(content, candidates = [], { maxFacts = 5 } = {}) {
  const parsed = parseJsonLoose(content);
  if (!parsed) return [];
  const list = asArray(parsed.facts || parsed.selected || parsed.items || parsed.keep || []);
  const byIndex = new Map();
  const byId = new Map();
  asArray(candidates).forEach((c, i) => {
    byIndex.set(String(i + 1), c);      // 模型看到的是 1-based 序号（只认这个，别和 0-based 互相覆盖）
    if (c && c.id) byId.set(String(c.id), c);
  });
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const obj = typeof item === 'number' || typeof item === 'string' ? { id: item } : asObject(item);
    const rawId = obj.id ?? obj.index ?? obj.no ?? obj.factId;
    if (rawId === undefined || rawId === null) continue;
    const candidate = byId.get(String(rawId)) || byIndex.get(String(rawId));
    if (!candidate) continue;
    const key = String(candidate.id || rawId);
    if (seen.has(key)) continue;
    seen.add(key);
    const kind = String(obj.kind || obj.type || '').toLowerCase();
    const helpRaw = String(obj.help || obj.helps || '').toLowerCase();
    const help = ['duplicate', 'accuracy', 'agreement'].includes(helpRaw) ? helpRaw : '';
    out.push({ id: key, why: normSpace(obj.why || obj.reason || '').slice(0, 120), kind: ['status', 'event', 'origin', 'agreement', 'other'].includes(kind) ? kind : '', help });
    if (out.length >= Math.max(1, Number(maxFacts) || 5)) break;
  }
  return out;
}

/**
 * 解析发送前核对输出。block → revise（「revise 优先、不硬 block」）。
 * 只认 pass/revise/block；其它一律 pass（fail-open）。
 */
export function parseFactCheckResult(content, candidates = [], { maxEvidence = 3 } = {}) {
  const parsed = parseJsonLoose(content);
  if (!parsed) return { action: 'pass', reason: 'bad_json', evidence: [], kind: 'other', confidence: 0 };
  const rawAction = String(parsed.action || parsed.verdict || parsed.result || '').toLowerCase();
  const action = rawAction === 'revise' || rawAction === 'block' ? 'revise' : 'pass';
  const rawKind = String(parsed.kind || parsed.type || parsed.claimKind || '').toLowerCase();
  const kind = ['fact_question', 'assertion', 'chat', 'other'].includes(rawKind) ? rawKind : 'other';
  const confidence = Number.isFinite(Number(parsed.confidence)) ? Math.max(0, Math.min(1, Number(parsed.confidence))) : 0;
  const reason = normSpace(parsed.reason || parsed.why || '').slice(0, 160);
  const crossWindow = parsed.crossWindow === true || parsed.cross_window === true || parsed.repeat === true;
  const repeat = parsed.repeat === true || crossWindow;
  const byIndex = new Map();
  const byId = new Map();
  asArray(candidates).forEach((c, i) => {
    byIndex.set(String(i + 1), c);      // 只认 1-based 序号（与 prompt 行号一致）
    if (c && c.id) byId.set(String(c.id), c);
  });
  const evidence = [];
  for (const item of asArray(parsed.evidence || parsed.memoryEvidence || parsed.facts || [])) {
    const obj = typeof item === 'number' || typeof item === 'string' ? { id: item } : asObject(item);
    const rawId = obj.id ?? obj.index ?? obj.no;
    const candidate = rawId !== undefined ? (byId.get(String(rawId)) || byIndex.get(String(rawId))) : null;
    if (!candidate) continue;
    evidence.push(candidate);
    if (evidence.length >= Math.max(1, Number(maxEvidence) || 3)) break;
  }
  // revise 但没给出可核对证据 → 降级 pass（不拿「不确定」卡她）
  if (action === 'revise' && !evidence.length) return { action: 'pass', reason: 'revise_without_evidence', evidence: [], kind, confidence, repeat, crossWindow };
  return { action, reason, evidence, kind, confidence, repeat, crossWindow };
}

/** 把退回理由写成她看得懂的一句（不是命令，给事实 + 让她自己核对）。 */
export function renderHoldMessage(evidence = [], { maxChars = 180 } = {}) {
  const facts = asArray(evidence)
    .filter((f) => f && f.date && String(f.text || '').trim())
    // 排序用模型给的 kind（status/event/origin…），没有 kind 就按短句优先；
    // review P0-1：不再用「已经/接通/买」这种结论句词表。
    .sort((a, b) => {
      const rank = (x) => (x?.kind === 'status' ? 0 : (x?.kind === 'event' ? 1 : 2));
      return (rank(a) - rank(b)) || (String(a.text || '').length - String(b.text || '').length);
    })
    .slice(0, 2)
    .map((f) => `${f.date} ${clip(normSpace(f.text), 46)}`);
  if (!facts.length) return '【开口前核对】这句先别发：记忆里好像有相关的事，先自己翻一下再开口。';
  const head = '【开口前核对】这句先别发——记忆里有：\n';
  const tail = '\n（日期是事情发生的时间）先自己核对：要是记忆里已经有答案，就别当新问题问。';
  return clip(`${head}${facts.map((f) => `- ${f}`).join('\n')}${tail}`, Math.max(60, Number(maxChars) || 180));
}

// ── 查询构造 prompt ─────────────────────────────────────────────────────────

function formatRecentForQuery(recent = [], { maxItems = 10, maxChars = 80 } = {}) {
  const list = asArray(recent).slice(-Math.max(1, maxItems));
  if (!list.length) return ['（没有最近消息）'];
  return list.map((m, i) => {
    const who = String(m?.who || m?.sender || (m?.isSelf ? '她' : '对方')).trim() || '对方';
    const text = redactForModel(normSpace(m?.text || ''), { maxChars });
    const ago = Number(m?.agoMin);
    const agoText = Number.isFinite(ago) ? `${Math.max(0, Math.round(ago))} 分钟前` : '';
    return `${i + 1}. ${who}${agoText ? `（${agoText}）` : ''}：${text || '（无文字）'}`;
  });
}

/**
 * 查询构造 prompt。输入刻意给「具体素材」，让模型自己找实体；
 * 明确禁止把「问对方在做什么」这类泛话题当唯一查询（这次 15:34 翻车的根因）。
 */
export function buildQueryPrompt({
  nowText = '', place = '', envLabel = '', reason = '', purposeText = '', purposeEvidence = '',
  candidates = [], recent = [], roomDiary = [],
} = {}) {
  const system = [
    '你是「开口前记忆查询构造器」。任务：在角色准备主动开口/回复前，从给定素材里找出值得先查旧记忆的具体实体或事实，输出检索查询。',
    '只输出 JSON：{"queries":[{"q":"查询（自然语言，可含多个词）","want":"想确认什么","why":"依据哪条素材"}]}',
    '规则：',
    '1) 输出 2~4 条；每条必须指向具体的人/物/事/状态/约定（例如设备名、作品名、群友名、答应过的事、没解决的话题）。',
    '2) 「他现在在做什么」「想找他说话」这类泛话题不能作为唯一查询；必须从素材里找具体实体（哪怕只是旧事里提到的）。',
    '3) 最近消息和候选里出现过的具体东西优先；目的证据里的旧事也算素材，必须利用。',
    '4) 不要编造素材里没有的实体；素材里真的没有具体东西时输出 {"queries":[]}。',
    '5) 查询是给本地记忆检索用的，可以写「台灯 到货 接通 状态」这种组合，不要写「查记忆」这类空话。',
  ].join('\n');
  const lines = [];
  lines.push(`时间：${nowText || '（未知）'}`);
  lines.push(`环境：${place === 'group' ? `群聊（${envLabel || '某群'}）` : '私聊'}`);
  if (reason) lines.push(`这次的场景：${reason}`);
  if (purposeText) lines.push(`她这次想聊/想做的：${redactForModel(purposeText, { maxChars: 200 })}`);
  if (purposeEvidence) lines.push(`这次候选的依据（旧事，重点看里面的具体东西）：${redactForModel(purposeEvidence, { maxChars: 300 })}`);
  if (asArray(candidates).length) {
    const rows = asArray(candidates).slice(0, 5)
      .map((c, i) => `${i + 1}. ${redactForModel(String(c?.text || ''), { maxChars: 90 })}`)
      .join('\n');
    lines.push(`其他候选方向：\n${rows}`);
  }
  const recentRows = formatRecentForQuery(recent, { maxItems: 10, maxChars: 80 });
  lines.push(`最近消息（旧→新，已脱敏）：\n${recentRows.join('\n')}`);
  if (asArray(roomDiary).length) {
    lines.push(`她最近写过的片段（只用于找具体实体）：\n${asArray(roomDiary).slice(0, 8).map((x) => `- ${redactForModel(String(x), { maxChars: 90 })}`).join('\n')}`);
  }
  return { system, user: lines.join('\n') };
}

/** rerank prompt：只让模型选 id，正文永远用记忆原文（防止模型改写/编造事实）。 */
export function buildRerankPrompt({ queries = [], candidates = [], purposeText = '', nowText = '', place = '', nowAt = 0 } = {}) {
  const system = [
    '你是「开口前记忆筛选器」。角色马上要开口说话，下面是从长期记忆里粗检出来的候选（带日期与来源）。',
    '任务：只挑「能在开口前帮她避免重复提问、避免说错事实、或接上未完成约定」的旧事实；宁缺毋滥，没有合格的就输出空数组，不要凑数。',
    '最多选 5 条，优先 3 条以内（同主题/相似句只留一条，由你判重）。',
    '只输出 JSON：{"facts":[{"id":序号,"kind":"status|event|origin|agreement","help":"duplicate|accuracy|agreement","why":"一句话说明它怎么帮她"}]}',
    '分类：kind—status=当前状态/结论，event=发生过的事，origin=最早来历，agreement=约定；help—duplicate=避免重复问，accuracy=避免说错事实，agreement=接上未完成约定。',
    '排除（一律不要选）：',
    '1) 闲聊寒暄、情绪感叹、表情、无信息量的碎片（「吃麦麦」「睡眠保护」「好（那就先吃」这种）；',
    '2) 系统提示/标签/规则摘要类记录（title/tags 带系统标记、抽象总结、回顾摘要）；',
    '3) 她自己以前说过的话/她自己过去的问句（候选里标「她自己说过」的默认不选）；**例外**：如果它明确记录了「未完成的约定/她答应过要做但还没做/她做过的事」，且能回答要确认的问题，可以选（help=agreement/duplicate）；',
    '4) 开发/PM/助手/代理团队的内部事务（例如调试流程、审查团队、项目管理、工具/模型内部讨论），这些不是她要和对方聊的生活事实；',
    '5) 与「这次开口想聊的」无关、也不能回答「要确认的问题」的；',
    '6) 今天的临时碎片（候选里 0 天前且没有长期价值的）。',
    '选择原则：',
    '- **如果这次开口是要接上一件「还没完成的事」**（候选/目的里出现「还没… / 还没问 / 下次要 / 答应过」），必须优先选一条能说明「之前做到哪一步、还差什么」的候选；这种「她自己以前说过但还没做」的记录要选（help=agreement），不要因为标着「她自己说过」就跳过；',
    '- 优先直接回答要确认问题的结论（例如对方已经说过/做过什么、某件事已经完成/已经在做）；',
    '- 同一件事：至少选「较早的来历」或「最新的状态」之一；如果候选同时有两者且都合格，两者可各选一条；',
    '- 只能从候选里选，id 用给定序号；不要编造候选之外的事实。',
  ].join('\n');
  const lines = [];
  if (nowText) lines.push(`现在：${nowText}`);
  if (place) lines.push(`环境：${place === 'group' ? '群聊' : '私聊'}`);
  if (purposeText) lines.push(`这次开口想聊的：${redactForModel(purposeText, { maxChars: 160 })}`);
  if (asArray(queries).length) {
    lines.push('要确认的问题：');
    asArray(queries).slice(0, 4).forEach((q, i) => lines.push(`${i + 1}. ${q.q}${q.want ? `（想确认：${q.want}）` : ''}`));
  }
  lines.push('候选记忆：');
  asArray(candidates).forEach((c, i) => {
    const at = Number(c.at) || 0;
    const age = nowAt && at ? Math.max(0, Math.round((nowAt - at) / 86400000)) : null;
    const src = c.isSelf ? '她自己说过' : (c.source === 'topic' ? '主题整理' : (c.speaker || '记忆'));
    lines.push(`${i + 1}. [${c.date}${age !== null ? ` · ${age}天前` : ''}]（${src}）${c.text}`);
  });
  return { system, user: lines.join('\n') };
}

/** 发送前核对 prompt：只判「有没有可核对的记忆答案/冲突」，不管语气。 */
export function buildFactCheckPrompt({ draft = [], recent = [], candidates = [], place = '', nowText = '', globalScope = false } = {}) {
  const system = [
    '你是「发送前事实核对器」。角色准备把下面的话发出去。请对照候选记忆，只判断一件事：',
    '这句话是在问一个「记忆里已经有明确答案」的事实问题，或者其中的事实断言与记忆明确矛盾吗？',
    '只输出 JSON：{"action":"pass|revise","kind":"fact_question|assertion|chat|other","confidence":0~1,"reason":"一句话","evidence":[候选序号],"crossWindow":true|false}',
    '判定规则：',
    '0) 只核对**可判真伪的事实**（谁做了什么、某个东西现在是什么状态、时间/数量/约定）；感受、氛围、评价、玩笑、请求、行为是否得体，都不核对。',
    '1) revise：草稿问的事在候选记忆里有明确事实答案，或者草稿的事实断言与记忆直接冲突；evidence 必须给出对应候选序号。',
    '   典型「已有答案」：记忆里明确写了某件事已经发生/已经完成/对象已经被使用过（例如已经刷机、已经能出声、已经操作过、已经做出来、已经答应过），而草稿还在问它「到了没 / 做了没 / 能不能用 / 是不是这样」；「已经被使用/已经能工作」本身就是「到了/能用吗」的答案。',
    '2) pass：新问题、记忆里没有答案、候选只是聊过相关话题但没给答案、属于玩梗/情绪/观点/氛围/评价、拿不准——一律 pass；纯闲聊/玩梗/问候/感受 kind=chat。',
    '2.5) kind=fact_question 只用于「带问号或“……吗/…没”式」的事实性提问；「群里好安静」这类感受/氛围不是 fact_question，是 chat。kind=assertion 只用于可判真伪的事实陈述，不是评价。',
    '3) 不要因为「措辞可以更好」「话题重复」就 revise；不要改写草稿；reason 只说事实理由。',
    '4) 最多 3 条 evidence；没有明确证据就 pass；confidence 是你对「记忆确实直接回答了这个问题」的把握（0~1）。',
    ...(globalScope ? [
      '5) 本轮候选来自**全局记忆**（私聊 + 所有群，只用于本地核对，不会注入群聊 prompt）：候选里可能有她自己以前在别的窗口问过的同款问题、或对方已经回答过的内容。',
      '6) 除了「已有答案/事实冲突」，还有一种必须 revise：**跨窗口重复问**——草稿问的问候/关心/事实问题（吃了没、忙不忙、进度、到没到等），候选显示她近期已经在别处问过，或对方已经答过。此时即使草稿看起来像 chat/寒暄，kind 也必须是 fact_question，confidence≥0.8，并在 JSON 里标 "crossWindow":true。',
      '7) reason 只写「之前问过/已知答案/跨窗口重复」这类通用判断，**不要引用候选原文或对方的回答**（尤其私聊内容）。',
    ] : []),
  ].join('\n');
  const lines = [];
  if (nowText) lines.push(`现在：${nowText}`);
  if (place) lines.push(`环境：${place === 'group' ? '群聊' : '私聊'}`);
  lines.push(`准备发的话：${asArray(draft).map((x) => redactForModel(x, { maxChars: 260 })).join(' / ')}`);
  if (asArray(recent).length) {
    const rows = asArray(recent).slice(-5).map((m, i) => `${i + 1}. ${String(m?.who || '对方')}：${redactForModel(String(m?.text || ''), { maxChars: 70 })}`);
    lines.push(`最近消息（旧→新）：\n${rows.join('\n')}`);
  }
  lines.push('候选记忆：');
  asArray(candidates).forEach((c, i) => lines.push(`${i + 1}. [${c.date}]${c.scopeLabel ? `（${c.scopeLabel}）` : ''}（${c.isSelf ? '她自己说过' : (c.speaker || '记忆')}）${c.text}`));
  return { system, user: lines.join('\n') };
}

// ── 主类：createLanguagePrefetch ────────────────────────────────────────────

/**
 * 创建语言核心预取/核对实例（一个进程一个）。
 *
 * 依赖注入的目的：bridge 只传「怎么读记忆/怎么调模型/怎么记日志」，
 * 单测可以全部替换成假实现，不碰生产数据、不发网络。
 *
 * @param {object} opts
 * @param {string}   [opts.memoryDir]     当前角色记忆目录（MEMORY_CARD_PATHS.dir）
 * @param {string}   [opts.stateDir]      state 目录（账本/日志落这里）
 * @param {string}   [opts.configPath]    config.json（热读 language.prefetch）
 * @param {Function} [opts.loadCard]      () => 记忆卡对象（{records}）
 * @param {Function} [opts.recallFullMemory] (query,{limit}) => 记录数组
 * @param {Function} [opts.originKindOf]
 * @param {Function} [opts.canEnterGroupView]（保留给旧调用方；隐私判定主要用 originKindOf + env）
 * @param {Function} [opts.getApiKey]     () => DeepSeek API key
 * @param {Function} [opts.getBaseURL]
 * @param {Function} [opts.getPresendModel] () => 现有 presend 的裁判模型名
 * @param {Function} [opts.fetchImpl]
 * @param {Function} [opts.now]
 * @param {Function} [opts.log]
 * @param {object}   [opts.config]        直接给配置（测试用；给了就不读 configPath）
 * @param {object}   [opts.fallbackConfig]
 */
export function createLanguagePrefetch(opts = {}) {
  const memoryDir = String(opts.memoryDir || '');
  const stateDir = String(opts.stateDir || '');
  const configPath = String(opts.configPath || '');
  const loadCard = typeof opts.loadCard === 'function' ? opts.loadCard : (() => ({ records: [] }));
  const recallFullMemory = typeof opts.recallFullMemory === 'function' ? opts.recallFullMemory : (() => []);
  const originKindOf = typeof opts.originKindOf === 'function' ? opts.originKindOf : (() => '');
  const canEnterGroupView = typeof opts.canEnterGroupView === 'function' ? opts.canEnterGroupView : null;
  const getApiKey = typeof opts.getApiKey === 'function' ? opts.getApiKey : (() => '');
  const getBaseURL = typeof opts.getBaseURL === 'function' ? opts.getBaseURL : (() => 'https://api.deepseek.com');
  const getPresendModel = typeof opts.getPresendModel === 'function' ? opts.getPresendModel : (() => '');
  const getPresendMode = typeof opts.getPresendMode === 'function' ? opts.getPresendMode : (() => '');
  // owner/role 显示名由 bridge 注入（review P0-2：不写死人名）。
  const labels = typeof opts.getLabels === 'function' ? opts.getLabels : (() => ({}));
  function currentLabels() {
    try { return opts.labels && typeof opts.labels === 'object' ? opts.labels : (labels() || {}); } catch { return {}; }
  }
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
  const now = typeof opts.now === 'function' ? opts.now : (() => Date.now());
  const safeLog = (line) => {
    try {
      if (typeof opts.log === 'function') opts.log(String(line));
    } catch {}
  };

  const configCache = {};
  let injectedConfig = opts.config ? normalizeLanguagePrefetchConfig(opts.config, { fallback: opts.fallbackConfig || DEFAULT_LANGUAGE_PREFETCH }) : null;

  // 记忆卡缓存（按 mtime 60 秒；热卡 7MB，不能每次唤醒都重新 parse）
  let hotCache = { key: '', at: 0, records: [] };
  let topicCache = { key: '', at: 0, lines: [] };
  let fullArchiveHits = 0;

  const prefetchCache = new Map();   // key -> {at, block, facts, queries, skipped}
  const inflight = new Map();        // key -> promise（同一会话并发的唤醒不重复打模型）
  const replyLast = new Map();       // key -> 上次真正跑预取的时间（被动回复限频）
  const reviseAt = new Map();        // key -> 上次 revise 的时间（90s 冷却）
  const checkCache = new Map();      // key -> {sig, at, result}（同文本 60s 不重复问）
  const stats = {
    prefetchCalls: 0, prefetchSkipped: 0, prefetchBlocks: 0, prefetchTokens: 0,
    presendChecks: 0, presendRevise: 0, presendPass: 0, presendSkipped: 0, presendTokens: 0,
    modelErrors: 0, lastAt: 0, lastError: '',
  };

  function currentConfig() {
    if (injectedConfig) return injectedConfig;
    if (configPath) {
      try {
        const hot = readLanguagePrefetchConfig(configPath, { fallback: opts.fallbackConfig || DEFAULT_LANGUAGE_PREFETCH, now, cache: configCache });
        return hot.cfg;
      } catch {}
    }
    return normalizeLanguagePrefetchConfig({}, { fallback: opts.fallbackConfig || DEFAULT_LANGUAGE_PREFETCH });
  }

  function isEnabled() {
    const cfg = currentConfig();
    return cfg.enabled !== false && cfg.killSwitch !== true;
  }

  // ── 账本（日 cap；只记 token 数，不记 money 以外的东西）───────────────
  function ledgerPath() {
    return path.join(stateDir, LANGUAGE_PREFETCH_FILES.ledger);
  }

  function statsPath() {
    const cfg = currentConfig();
    return path.join(stateDir, String(cfg.statsFile || LANGUAGE_PREFETCH_FILES.stats));
  }

  function loadLedger() {
    const day = localDayKey(now());
    const raw = stateDir ? readJsonFile(ledgerPath()) : null;
    const base = {
      v: LANGUAGE_PREFETCH_VERSION,
      day,
      prefetch: { calls: 0, failed: 0, tokens: 0, skippedBudget: 0, skippedTimeout: 0, skippedOther: 0 },
      presend: { calls: 0, failed: 0, tokens: 0, skippedBudget: 0, skippedTimeout: 0, skippedOther: 0 },
      tokens: 0, costCny: 0, updatedAt: 0,
    };
    if (!raw || String(raw.day || '') !== day) return base;
    return {
      ...base,
      ...raw,
      day,
      prefetch: { ...base.prefetch, ...asObject(raw.prefetch) },
      presend: { ...base.presend, ...asObject(raw.presend) },
    };
  }

  function saveLedger(ledger) {
    if (!stateDir) return;
    try {
      ledger.updatedAt = now();
      writeJsonAtomic(ledgerPath(), ledger);
    } catch {}
  }

  function saveStats() {
    if (!stateDir) return;
    try { writeJsonAtomic(statsPath(), { v: LANGUAGE_PREFETCH_VERSION, at: new Date(now()).toISOString(), ...stats }); } catch {}
  }

  /** 该 kind 当天还能不能花（prefetch/presend 分开 cap；旧 dailyTokenCap>0 时再叠一层总 cap）。 */
  function budgetAvailable(kind = 'prefetch') {
    const cfg = currentConfig();
    const ledger = loadLedger();
    const bucket = kind === 'presend' ? ledger.presend : ledger.prefetch;
    const cap = Number(kind === 'presend' ? cfg.presendTokenCap : cfg.prefetchTokenCap) || 0;
    const totalCap = Number(cfg.dailyTokenCap) || 0;
    const used = Number(bucket.tokens) || 0;
    const totalUsed = Number(ledger.tokens) || 0;
    if (cap > 0 && used >= cap) return { ok: false, remaining: 0, ledger, cap, reason: 'budget' };
    if (totalCap > 0 && totalUsed >= totalCap) return { ok: false, remaining: 0, ledger, cap: totalCap, reason: 'total_budget' };
    return { ok: true, remaining: cap > 0 ? cap - used : Infinity, ledger, cap };
  }

  /** 跳过也记账/记日志（review P1-4：skippedBudget 必须真的增长，stats 必须落盘）。 */
  function noteSkip(kind, skipped = 'skip', detail = '') {
    const k = kind === 'presend' ? 'presend' : 'prefetch';
    try {
      const ledger = loadLedger();
      const bucket = ledger[k];
      if (skipped === 'budget' || skipped === 'total_budget') bucket.skippedBudget = (Number(bucket.skippedBudget) || 0) + 1;
      else if (skipped === 'timeout') bucket.skippedTimeout = (Number(bucket.skippedTimeout) || 0) + 1;
      else bucket.skippedOther = (Number(bucket.skippedOther) || 0) + 1;
      saveLedger(ledger);
      if (k === 'presend') stats.presendSkipped = (Number(stats.presendSkipped) || 0) + 1;
      else stats.prefetchSkipped = (Number(stats.prefetchSkipped) || 0) + 1;
      stats.lastSkip = { kind: k, skipped, detail: String(detail || '').slice(0, 120), at: now() };
      saveStats();
      appendRow({ v: LANGUAGE_PREFETCH_VERSION, at: now(), kind: k, skipped, detail: String(detail || '').slice(0, 200) });
    } catch {}
  }

  function estimateTokens(chars, maxOutput = 0) {
    // 中文 JSON 场景按 ~1.6 char/token 粗算；调用前预留，避免超冲。
    return Math.ceil(Math.max(0, Number(chars) || 0) / 1.6) + Math.max(0, Number(maxOutput) || 0);
  }

  function priceOf({ inputChars = 0, outputChars = 0, usage = null }) {
    const cfg = currentConfig();
    const price = cfg.pricing || {};
    let inputTokens;
    let outputTokens;
    if (usage && (Number(usage.prompt_tokens) || Number(usage.completion_tokens))) {
      inputTokens = Number(usage.prompt_tokens) || 0;
      outputTokens = Number(usage.completion_tokens) || 0;
    } else {
      inputTokens = Math.ceil(Math.max(0, inputChars) / 1.6);
      outputTokens = Math.ceil(Math.max(0, outputChars) / 1.6);
    }
    const costCny = (inputTokens / 1e6) * (Number(price.inputPerM) || 0) + (outputTokens / 1e6) * (Number(price.outputPerM) || 0);
    return { tokens: inputTokens + outputTokens, inputTokens, outputTokens, costCny: Math.round(costCny * 1e6) / 1e6 };
  }

  /**
   * 只在模型调用成功后记账（review P1-4：无 key/网络失败不记预算）。
   * 失败只记 failed 次数，不扣 token。
   */
  function noteUsage(kind, { tokens = 0, costCny = 0, calls = 0 } = {}) {
    const k = kind === 'presend' ? 'presend' : 'prefetch';
    const ledger = loadLedger();
    const bucket = ledger[k];
    bucket.calls = (Number(bucket.calls) || 0) + (Number(calls) || 0);
    bucket.tokens = (Number(bucket.tokens) || 0) + (Number(tokens) || 0);
    ledger.tokens = (Number(ledger.tokens) || 0) + (Number(tokens) || 0);
    ledger.costCny = Math.round(((Number(ledger.costCny) || 0) + (Number(costCny) || 0)) * 1e6) / 1e6;
    saveLedger(ledger);
    if (k === 'presend') stats.presendTokens = (Number(stats.presendTokens) || 0) + (Number(tokens) || 0);
    else stats.prefetchTokens = (Number(stats.prefetchTokens) || 0) + (Number(tokens) || 0);
    saveStats();
  }

  function noteFailure(kind, detail = '') {
    const k = kind === 'presend' ? 'presend' : 'prefetch';
    try {
      const ledger = loadLedger();
      const bucket = ledger[k];
      bucket.failed = (Number(bucket.failed) || 0) + 1;
      saveLedger(ledger);
      stats.modelErrors = (Number(stats.modelErrors) || 0) + 1;
      stats.lastError = String(detail || '').slice(0, 160);
      saveStats();
    } catch {}
  }

  // ── 日志（append-only jsonl，带脱敏与裁剪）───────────────────────────
  function appendRow(row) {
    if (!stateDir) return;
    try {
      if (row && (row.kind === 'presend' || row.kind === 'prefetch')) {
        row.key = String(row.key || 'unknown');
        row.place = String(row.place || (row.key.startsWith('group:') ? 'group' : 'private'));
        if (row.kind === 'presend' && (row.draft === undefined || row.draft === null || row.draft === '')) row.draft = '(no_text)';
      }
      const cfg = currentConfig();
      const file = path.join(stateDir, cfg.log?.file || LANGUAGE_PREFETCH_FILES.log);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 });
      // 行数/保留期上限：低频检查（每 400 次），超了保留后半段。
      if (Math.random() < 0.0025) {
        try {
          const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
          let kept = lines;
          const cutoff = now() - Math.max(1, Number(cfg.log?.retentionDays) || 14) * DAY_MS;
          kept = kept.filter((line) => {
            try { return Number(JSON.parse(line).at || 0) >= cutoff; } catch { return false; }
          });
          const maxRows = Number(cfg.log?.maxRows) || 20000;
          if (kept.length > maxRows) kept = kept.slice(-Math.floor(maxRows / 2));
          if (kept.length !== lines.length) fs.writeFileSync(file, `${kept.join('\n')}\n`, 'utf8');
        } catch {}
      }
    } catch {}
  }

  function logFactList(facts, cfg) {
    return asArray(facts).slice(0, 8).map((f) => ({
      date: String(f.date || '').slice(0, 10),
      text: sanitizeForLog(String(f.text || ''), { maxChars: Number(cfg.log?.maxFactChars) || 90 }),
      source: String(f.source || 'memory').slice(0, 12),
      kind: String(f.kind || '').slice(0, 16),
      help: String(f.help || '').slice(0, 16),
      why: sanitizeForLog(String(f.why || ''), { maxChars: 80 }),
      speaker: sanitizeForLog(String(f.speaker || ''), { maxChars: 20 }),
    }));
  }

  // ── 记忆读取（热卡 / 主题页 / 全量卡）───────────────────────────────
  function hotRecords() {
    const file = path.join(memoryDir, 'memory-card.json');
    let key = '';
    try {
      const st = fs.statSync(file);
      key = `${st.mtimeMs}:${st.size}`;
    } catch { key = 'missing'; }
    if (hotCache.key === key && now() - hotCache.at < 60 * 1000) return hotCache.records;
    let records = [];
    try {
      const card = loadCard();
      records = asArray(card?.records);
    } catch {}
    hotCache = { key, at: now(), records };
    return records;
  }

  function readRoomDiary({ maxLines = 8, nowAt = now() } = {}) {
    const out = [];
    const cfg = currentConfig();
    const days = Math.max(0, Number(cfg.roomDiaryDays) || 0);
    for (let d = days; d >= 0; d -= 1) {
      const dayAt = nowAt - d * DAY_MS;
      const day = localDayKey(dayAt);
      const isToday = d === 0;
      for (const sub of ['room', 'diary']) {
        const file = path.join(stateDir, sub, `${day}.md`);
        let stat;
        try { stat = fs.statSync(file); } catch { continue; }
        // 当天文件可能是「后来才写完」的：只看 mtime 早于 nowAt 的（回放时不能拿未来内容）。
        if (isToday && stat.mtimeMs > nowAt + 1000) continue;
        let body = '';
        try { body = fs.readFileSync(file, 'utf8'); } catch { continue; }
        const rows = body.split('\n')
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith('#') && !line.startsWith('>') && !line.startsWith('---'))
          .filter((line) => {
            // 当天行可能带「19:40 …」时间；晚于 nowAt 的行不能提前进入（回放/凌晨都靠它）。
            const m = line.match(/^(\d{1,2}):(\d{2})\b/);
            if (!m || !isToday) return true;
            const lineAt = new Date(nowAt);
            lineAt.setHours(Number(m[1]), Number(m[2]), 0, 0);
            return lineAt.getTime() <= nowAt;
          })
          .slice(-3)
          .map((line) => `${sub === 'diary' ? '日记' : '房间'} ${day}：${line}`);
        out.push(...rows);
      }
      if (out.length >= maxLines) break;
    }
    return out.slice(-maxLines);
  }

  function visibleRecords({ env, nowAt, tokens, fromFull = false }) {
    const rows = [];
    const records = fromFull ? [] : hotRecords();
    const consider = (record, source, extra = {}) => {
      if (!isRecordVisibleInEnv(record, env, { canEnterGroupView, originKindOf })) return;
      if (isRecordStructurallyExcluded(record, { nowAt, cfg: currentConfig() })) return;
      const at = timeOf(record?.createdAt, 0);
      if (at && at > nowAt + 5000) return;   // 不拿未来记录（回放严格切断；5s 只容忍时钟偏差）
      const text = factTextOf(record);
      if (!text || text.length < 2) return;
      const score = scoreRecordForQueries(record, tokens, { now: nowAt });
      if (score <= 0) return;
      rows.push({
        id: factRecordId(record),
        date: ymd(at || nowAt),
        at,
        text: clip(text, 120),
        speaker: String(record?.speaker || '').slice(0, 16),
        isSelf: record?.isSelf === true,
        isNote: (() => { try { return isNoteRecord(record) === true; } catch { return false; } })(),
        source,
        score,
        ...extra,
      });
    };
    for (const record of records) consider(record, 'card');
    return rows;
  }

  function searchFullArchive({ env, nowAt, tokens, query, limit = 24 }) {
    if (!tokens.length || !query) return [];
    let rows = [];
    try {
      rows = asArray(recallFullMemory(query, { limit: Math.max(8, Number(limit) || 24) }));
      fullArchiveHits += rows.length;
    } catch { return []; }
    const out = [];
    for (const record of rows) {
      if (!isRecordVisibleInEnv(record, env, { canEnterGroupView, originKindOf })) continue;
      if (isRecordStructurallyExcluded(record, { nowAt, cfg: currentConfig() })) continue;
      const at = timeOf(record?.createdAt, 0);
      if (at && at > nowAt + 5000) continue;
      const text = factTextOf(record);
      if (!text || text.length < 2) continue;
      const baseScore = scoreRecordForQueries(record, tokens, { now: nowAt });
      if (baseScore <= 0) continue;
      const score = baseScore + 1.2;   // 全量卡命中，说明检索词对上了
      out.push({
        id: factRecordId(record),
        date: ymd(at || nowAt),
        at,
        text: clip(text, 120),
        speaker: String(record?.speaker || '').slice(0, 16),
        isSelf: record?.isSelf === true,
        isNote: (() => { try { return isNoteRecord(record) === true; } catch { return false; } })(),
        source: 'full',
        score,
      });
    }
    return out;
  }

  /**
   * 主题候选：不读 topics/*.md（文件行没有来源字段，只能靠 substring 猜），
   * 直接用 classifyRecord(record) 从**带 originKind 的记录**现算主题归属——
   * provenance 就是记录本身，群聊隐私可以统一走 isRecordVisibleInEnv（review P0-3）。
   */
  function topicCandidates({ env, nowAt, tokens, records = [] }) {
    const out = [];
    const seen = new Set();
    for (const record of asArray(records)) {
      if (!record) continue;
      if (!isRecordVisibleInEnv(record, env, { canEnterGroupView, originKindOf })) continue;
      if (isRecordStructurallyExcluded(record, { nowAt, cfg: currentConfig() })) continue;
      const at = timeOf(record?.createdAt, 0);
      if (at && at > nowAt + 5000) continue;
      const text = factTextOf(record);
      if (!text || text.length < 4) continue;
      const score = scoreRecordForQueries(record, tokens, { now: nowAt }) + 0.4;
      if (score <= 0) continue;
      let topic = '';
      try { topic = String(classifyMemoryTopic(record) || ''); } catch { topic = ''; }
      if (!topic) continue;
      const id = `topic:${topic}:${factRecordId(record)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ id, date: ymd(at || nowAt), at, text: clip(text, 110), speaker: '', topic, source: 'topic', isNote: (() => { try { return isNoteRecord(record) === true; } catch { return false; } })(), score });
    }
    return out;
  }

  function collectFocusCandidates({ focusText, env, nowAt, seedTokens = [] }) {
    const hot = hotRecords();
    // 实体候选只取「引号名词短语的中心词 + 证据第一句里的前几个实词」，
    // 不再对整个目的文本做 token（不然「事情/喜欢/提醒」这类泛词会把候选带偏）。
    const dfOf = (tok) => hot.reduce((n, r) => n + ((String(r?.title || '') + String(r?.text || '')).includes(tok) ? 1 : 0), 0);
    const FUNCTION_CH = /[的了是在和就都也又没不有我把被给让从到对为以而且并或者说想问能会要这那]/;
    const pickEntity = (toks) => toks
      .map((x) => String(x || '').trim())
      .filter((x) => x.length >= 2 && x.length <= 4 && !FUNCTION_CH.test(x))
      .filter((x) => { const df = dfOf(x); return df >= 2 && df <= 200; });
    const focusTokens = [];
    const pushTok = (tok) => { if (tok && !focusTokens.includes(tok) && focusTokens.length < 6) focusTokens.push(tok); };
    // 只认名词短语引号（带「的」、不含明显动词/指令词）；「查一下记忆」这类是提醒语，不是实体。
    const quotes = [...String(focusText || '').matchAll(/[「『“"]([^」』”"]{2,32})[」』”"]/g)]
      .map((m) => m[1])
      .filter((x) => x.includes('的') && !/[喜欢查问说想要能会提醒]/.test(x));
    for (const quote of quotes.slice(0, 2)) {
      const toks = pickEntity(extractWordTokens(quote, { limit: 16 }));
      pushTok(toks[toks.length - 1]);   // 中文中心词通常在最后（「A的B」→ B）
      pushTok(toks[0]);
    }
    const firstClause = String(focusText || '').split(/[。；;\n]/).map((x) => x.trim()).filter(Boolean)[0] || '';
    for (const tok of pickEntity(extractWordTokens(firstClause, { limit: 14 }))) pushTok(tok);
    if (!focusTokens.length) return [];
    const focusTokenObjs = focusTokens.map((tok, i) => ({ tok, weight: Math.max(1, 6 - i), df: dfOf(tok) }));
    const tokens = buildSearchTokens([{ q: focusText, want: '' }], hot, { limit: 20 });
    const rows = [];
    const seen = new Set();
    const push = (record, source) => {
      if (!isRecordVisibleInEnv(record, env, { canEnterGroupView, originKindOf })) return;
      if (isRecordStructurallyExcluded(record, { nowAt, cfg: currentConfig() })) return;
      const at = timeOf(record?.createdAt, 0);
      if (at && at > nowAt + 5000) return;
      const text = factTextOf(record);
      if (!text || text.length < 2) return;
      const id = factRecordId(record);
      if (seen.has(id)) return;
      seen.add(id);
      const matched = focusTokenObjs.filter((t) => text.includes(t.tok));
      if (!matched.length) return;
      const matchedWeight = matched.reduce((n, t) => n + (Number(t.weight) || 1), 0);
      const short = text.length <= 46;
      const ageDays = at ? Math.max(0, (nowAt - at) / DAY_MS) : 999;
      const score = matchedWeight * 2.2 + (short ? 6 : 0)
        + Math.min(2, Number(record?.importance || 0) / 80) + (ageDays <= 30 ? 4 : 1);
      rows.push({
        id, date: ymd(at || nowAt), at, text: clip(text, 120),
        speaker: String(record?.speaker || '').slice(0, 16), isSelf: record?.isSelf === true,
        source, score: Math.round(score * 100) / 100,
      });
    };
    for (const record of hot) push(record, 'card');
    for (const token of focusTokenObjs.slice(0, 3)) {
      for (const record of recallFullMemory(token.tok, { limit: 60 }) || []) push(record, 'full');
    }
    if (!rows.length) return [];
    // 先按分数取，再强行补「每个实体词的最早两条 + 最新两条」，保证时间轴两端都在。
    const ranked = dedupeCandidates(rows, { limit: 24 });
    const picked = [];
    const have = new Set();
    const take = (r) => {
      const id = String(r.id || '');
      if (!r || have.has(id) || picked.length >= 24) return;
      have.add(id);
      picked.push(r);
    };
    for (const token of focusTokenObjs.slice(0, 3)) {
      const hits = rows.filter((r) => String(r.text || '').includes(token.tok));
      const newest = hits.slice().sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
      for (const r of newest.slice(0, 5)) take(r);
      for (const r of newest.slice(-2).reverse()) take(r);
    }
    for (const r of ranked) take(r);
    return picked;
  }

  function collectCandidates({ queries, env, nowAt, focusText = '' }) {
    const cfg = currentConfig();
    const hot = hotRecords();
    const tokens = buildSearchTokens(queries, hot, { limit: 20 });
    if (!tokens.length) return [];
    const all = [];
    all.push(...visibleRecords({ env, nowAt, tokens }));
    // 全量卡：整句查询 + 每个高权重实体词各查一次（整句里「之前/问过」这类词会把噪声带进来，
    // 按实体词分开查，11-16「新来那个杯子我还没去招惹」这种只留在全量卡里的旧事实才捞得到）。
    for (const q of asArray(queries).slice(0, 2)) {
      all.push(...searchFullArchive({ env, nowAt, tokens: tokens, query: q.q, limit: 24 }));
    }
    for (const token of asArray(tokens).slice(0, 3)) {
      const tok = typeof token === 'string' ? token : token.tok;
      if (!tok || tok.length < 2) continue;
      all.push(...searchFullArchive({ env, nowAt, tokens, query: tok, limit: 60 }));
    }
    // 主题候选：来源=记录本身（不再读无 provenance 的 topics/*.md）
    all.push(...topicCandidates({ env, nowAt, tokens, records: hot }));
    const ranked = rankCandidatesWithCoverage(all, tokens, { limit: cfg.maxCandidates });
    const have = new Set(ranked.map((r) => String(r.id)));
    const pushUnique = (list, row, boost, baseScore) => {
      const id = String(row?.id || '');
      if (!row || !id || have.has(id) || list.length >= 24) return;
      have.add(id);
      list.push({ ...row, score: Number(row.score) + boost, boosted: boost >= 80 ? 'state' : (boost >= 40 ? 'timeline' : 'query'), baseScore: Number(baseScore ?? row.score) });
    };

    // ① 稀有实体全量覆盖：当某个实体词在记忆里只出现几十次时（台灯 29 条 / 杯子 21 条），
    //    把它命中的记录尽量都放进候选池——这一类「跨时间旧事实」正是两次翻车的根因。
    //    只放候选、不直接注入；选哪几条仍由 rerank 判断。
    const tokenObjs = asArray(tokens).filter((t) => t && typeof t === 'object');
    const focusHay = String(focusText || '');
    const rareTokens = tokenObjs
      .filter((t) => t.tok && t.tok.length >= 2 && t.tok.length <= 4 && Number(t.df || 0) >= 2 && Number(t.df || 0) <= 80)
      .filter((t) => !focusHay || focusHay.includes(t.tok))
      .sort((a, b) => (Number(a.df) || 0) - (Number(b.df) || 0) || (Number(b.weight) || 0) - (Number(a.weight) || 0))
      .slice(0, 2);
    const rareExtra = [];
    for (const token of rareTokens) {
      const hits = all
        .filter((r) => String(r.text || '').includes(token.tok))
        .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
      for (const r of hits) pushUnique(rareExtra, r, 60, r.score);
    }

    // ③ 时间轴覆盖：同一实体的旧事实分布在不同日期（11-14 有个杯子 / 11-16 还没去招惹 /
    //    11-27 问做出来没），按日期均匀取样，保证中间那段历史也在。
    const timelineExtra = [];
    const timelineTokens = tokenObjs
      .filter((t) => t.tok && t.tok.length >= 2 && t.tok.length <= 4)
      .sort((a, b) => (Number(b.weight) || 0) - (Number(a.weight) || 0))
      .slice(0, 3);
    for (const token of timelineTokens) {
      const hits = all
        .filter((r) => String(r.text || '').includes(token.tok))
        .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
      if (hits.length < 4) continue;
      const want = 5;
      const step = Math.max(1, Math.floor(hits.length / want));
      for (let i = 0; i < hits.length && timelineExtra.length < 10; i += step) pushUnique(timelineExtra, hits[i], 40, hits[i].score);
    }

    // ④ 每个查询自己的代表候选：按查询词逐个保证（长短语会占槽，这里只做补齐）。
    const extra = [];
    for (const q of asArray(queries).slice(0, 4)) {
      const qt = buildSearchTokens([q], hot, { limit: 12 });
      if (!qt.length) continue;
      let perQuery = 0;
      for (const token of qt.slice(0, 12)) {
        const hits = all
          .filter((r) => String(r.text || '').includes(token.tok))
          .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0))
          .slice(0, 1);
        for (const r of hits) {
          pushUnique(extra, r, 20, r.score);
          perQuery += 1;
        }
        if (perQuery >= 6) break;
      }
    }
    return [...rareExtra, ...timelineExtra, ...extra, ...ranked].slice(0, Math.max(1, Number(cfg.maxCandidates) || 32));
  }

  // ── 模型调用（JSON 模式 + 模型回退 + 超时）──────────────────────────
  function modelChain(preferred = '') {
    const cfg = currentConfig();
    const list = [];
    const push = (m) => { const x = String(m || '').trim(); if (x && !list.includes(x)) list.push(x); };
    push(preferred);
    push(cfg.model);
    for (const m of asArray(cfg.fallbackModels)) push(m);
    return list;
  }

  async function callModel({ system, user, preferredModel = '', maxTokens = 0, timeoutMs = 0, temperature = null, signal = null }) {
    const cfg = currentConfig();
    const key = String(getApiKey() || '') || resolvePresendApiKey({});
    if (!key) return { ok: false, skipped: 'no_key', content: '', usage: null, model: '', ms: 0 };
    const base = String(getBaseURL() || 'https://api.deepseek.com').trim() || 'https://api.deepseek.com';
    const url = `${base.replace(/\/+$/, '')}/chat/completions`;
    const model = modelChain(preferredModel)[0];
    const budgetMs = Math.max(800, Math.min(Number(timeoutMs) || Number(cfg.requestTimeoutMs) || 6000, 20000));
    const started = now();
    let lastError = '';
    for (const tryModel of modelChain(preferredModel)) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => { try { controller.abort(); } catch {} }, budgetMs);
        timer.unref?.();
        // 外层整条链路超时（review 上线阻塞 #4）：signal 一 abort 立即取消 fetch，不再后台跑。
        const onOuterAbort = () => { try { controller.abort(); } catch {} };
        if (signal) {
          if (signal.aborted) { clearTimeout(timer); return { ok: false, skipped: 'timeout', content: '', usage: null, model: tryModel, finish: '', ms: now() - started }; }
          try { signal.addEventListener('abort', onOuterAbort, { once: true }); } catch {}
        }
        let resp;
        try {
          resp = await fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
            body: JSON.stringify({
              model: tryModel,
              messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
              temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : (Number(cfg.temperature) || 0),
              max_tokens: Number(maxTokens) || Number(cfg.maxOutputTokens) || 420,
              response_format: { type: 'json_object' },
              stream: false,
              // 2026-12-01：flash 默认开思考会把 max_tokens 吃光、content 只剩半截 JSON。
              // 预取/核对都是「按给定素材输出结构化结果」，关掉思考更快更省。
              thinking: cfg.thinking === true ? { type: 'enabled' } : { type: 'disabled' },
              ...(cfg.thinking === true ? { reasoning_effort: String(cfg.reasoningEffort || 'high') } : {}),
            }),
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
          if (signal) { try { signal.removeEventListener('abort', onOuterAbort); } catch {} }
        }
        const status = Number(resp?.status) || 0;
        if (!resp || resp.ok === false) {
          lastError = `http_${status}`;
          // 模型名不可用才换下一个；其它 HTTP 错误直接失败（调用方 fail-open）
          let bodyText = '';
          try { bodyText = await resp.text(); } catch {}
          if ([400, 404, 422].includes(status) && /model|模型|not found|invalid|不支持/i.test(bodyText)) continue;
          return { ok: false, error: lastError, content: '', usage: null, model: tryModel, ms: now() - started };
        }
        const data = await resp.json();
        const content = String(data?.choices?.[0]?.message?.content ?? '');
        return { ok: Boolean(content.trim()), content, usage: data?.usage || null, model: String(data?.model || tryModel), finish: String(data?.choices?.[0]?.finish_reason || ''), ms: now() - started };
      } catch (error) {
        lastError = String(error?.name === 'AbortError' ? 'timeout' : (error?.message || error)).slice(0, 120);
        if (String(lastError).includes('timeout')) break;
      }
    }
    stats.modelErrors += 1;
    stats.lastError = lastError || 'unknown';
    return { ok: false, error: lastError || 'unknown', content: '', usage: null, model, ms: now() - started };
  }

  // ── 预取主流程 ─────────────────────────────────────────────────────
  function normalizeRecent(recent = []) {
    const cfg = currentConfig();
    return asArray(recent)
      .filter((m) => m && (m.text || m.isSelf))
      .slice(-Math.max(1, Number(cfg.maxRecentMessages) || 10))
      .map((m) => ({
        who: m.isSelf ? (currentLabels().self || '她') : (m.isOwner ? (currentLabels().owner || '对方') : String(m.sender || m.who || '对方').slice(0, 16)),
        text: String(m.text || '').slice(0, 140),
        agoMin: Number.isFinite(Number(m.agoMin)) ? Number(m.agoMin) : (Number.isFinite(Number(m.time)) ? Math.max(0, Math.round((now() - Number(m.time)) / 60000)) : undefined),
      }))
      .filter((m) => String(m.text || '').trim());
  }

  function purposeTextOf(purpose) {
    if (!purpose || typeof purpose !== 'object') return { text: '', evidence: '' };
    return {
      text: normSpace([purpose.text, purpose.topic, purpose.intent, purpose.purpose].filter(Boolean).join(' ')).slice(0, 200),
      evidence: normSpace([].concat(asArray(purpose.evidence).map((e) => (typeof e === 'string' ? e : e?.text)), purpose.evidence ? [purpose.evidence] : []).filter(Boolean).join(' ')).slice(0, 300),
    };
  }

  /** 查询构造（一次 flash 调用）。失败返回 []，由调用方走本地兜底。 */
  async function constructQueries({ key, reason, purpose, recent, nowAt, signal = null }) {
    const cfg = currentConfig();
    const env = envDescriptorOf(key);
    const purposeBits = purposeTextOf(purpose);
    const roomDiary = env.place === 'group' ? [] : readRoomDiary({ nowAt, maxLines: 8 });
    const nowText = `${localDayKey(nowAt)} ${new Date(nowAt).toTimeString().slice(0, 5)}（${env.place === 'group' ? '群聊' : '私聊'}）`;
    const prompt = buildQueryPrompt({
      nowText,
      place: env.place,
      envLabel: '',
      reason: String(reason || ''),
      purposeText: purposeBits.text,
      purposeEvidence: purposeBits.evidence,
      candidates: asArray(purpose?.candidates).slice(0, 5),
      recent: normalizeRecent(recent),
      roomDiary,
    });
    const est = estimateTokens(prompt.system.length + prompt.user.length, cfg.maxOutputTokens);
    const budget = budgetAvailable('prefetch');
    if (!budget.ok) return { queries: [], skipped: 'budget', tokens: 0, calls: 0, costCny: 0 };
    const resp = await callModel({
      system: prompt.system,
      user: prompt.user,
      preferredModel: cfg.model,
      maxTokens: cfg.maxOutputTokens,
      timeoutMs: cfg.requestTimeoutMs,
      signal,
    });
    if (signal?.aborted) return { queries: [], skipped: 'timeout', tokens: 0, calls: 0, costCny: 0 };
    if (!resp.ok) {
      noteFailure('prefetch', resp.skipped || resp.error || 'model_error');
      return { queries: [], skipped: resp.skipped || 'model_error', tokens: 0, calls: 0, costCny: 0, requested: est };
    }
    const queries = parseQueryResult(resp.content, { maxQueries: cfg.maxQueries });
    const priced = priceOf({ inputChars: prompt.system.length + prompt.user.length, outputChars: resp.content.length, usage: resp.usage });
    noteUsage('prefetch', { tokens: priced.tokens, costCny: priced.costCny, calls: 1 });
    return { queries, tokens: priced.tokens, costCny: priced.costCny, calls: 1, requested: est, model: resp.model, tokensUsed: priced.tokens };
  }

  /** 本地兜底查询：从目的证据/最近消息里提实体 token（模型不可用时也能捞到东西）。 */
  function fallbackQueries({ purpose, recent }) {
    const cfg = currentConfig();
    const purposeBits = purposeTextOf(purpose);
    const source = `${purposeBits.evidence} ${purposeBits.text}`;
    const tokens = extractTokens(source, { limit: 8 });
    const recentTokens = extractTokens(asArray(recent).map((m) => m.text).join(' '), { limit: 8 });
    const merged = [...new Set([...tokens, ...recentTokens])].filter((t) => t.length >= 2).slice(0, Math.min(4, cfg.maxQueries));
    return merged.map((t) => ({ q: t, want: '', why: 'fallback-entity' }));
  }

  /**
   * 模型 rerank（review P0-1：目的/回复路径都先走模型，不再用结论句词表或小池子本地选）。
   * 模型输出 {id, kind, why}，kind 由模型给（status/event/origin/agreement/other），
   * 供渲染排序/审计使用；失败返回空 selected，由调用方决定是否用 deterministicFallback。
   */
  async function rerankCandidates({ queries, candidates, purpose, key, nowAt, signal = null }) {
    const cfg = currentConfig();
    const maxFacts = Math.max(1, Number(cfg.maxFacts) || 5);
    if (!candidates.length) return { selected: [], tokens: 0, costCny: 0, calls: 0, skipped: 'no_candidates' };
    const env = envDescriptorOf(key);
    const promptCandidates = candidates.slice(0, 24);
    const prompt = buildRerankPrompt({
      queries,
      candidates: promptCandidates,
      purposeText: purposeTextOf(purpose).text,
      nowText: `${localDayKey(nowAt)} ${new Date(nowAt).toTimeString().slice(0, 5)}`,
      place: env.place,
      nowAt,
    });
    const budget = budgetAvailable('prefetch');
    if (!budget.ok) return { selected: [], tokens: 0, costCny: 0, calls: 0, skipped: 'budget' };
    const askRerank = (preferredModel, timeoutMs) => callModel({
      system: prompt.system,
      user: prompt.user,
      preferredModel,
      maxTokens: Math.min(900, Number(cfg.maxOutputTokens) || 900),
      timeoutMs,
      temperature: 0,
      signal,
    });
    if (signal?.aborted) return { selected: [], tokens: 0, costCny: 0, calls: 0, skipped: 'timeout' };
    let resp = await askRerank(cfg.rerankModel || cfg.model, cfg.rerankTimeoutMs || cfg.requestTimeoutMs);
    // 强模型偶发空 content（超时/服务端抖动）：换回主模型再问一次。
    if (!resp.ok && String(cfg.rerankModel || '') !== String(cfg.model || '')) {
      resp = await askRerank(cfg.model, cfg.requestTimeoutMs);
    }
    if (!resp.ok) {
      noteFailure('prefetch', resp.skipped || resp.error || 'rerank_error');
      return { selected: [], tokens: 0, costCny: 0, calls: 0, skipped: resp.skipped || 'model_error' };
    }
    const picked = parseRerankResult(resp.content, promptCandidates, { maxFacts });
    const priced = priceOf({ inputChars: prompt.system.length + prompt.user.length, outputChars: resp.content.length, usage: resp.usage });
    noteUsage('prefetch', { tokens: priced.tokens, costCny: priced.costCny, calls: 1 });
    if (!picked.length) return { selected: [], tokens: priced.tokens, costCny: priced.costCny, calls: 1, skipped: 'no_pick', raw: resp.content };
    const byId = new Map(promptCandidates.map((c) => [String(c.id), c]));
    const selected = picked
      .map((p) => {
        const c = byId.get(String(p.id));
        return c ? { ...c, kind: p.kind || '', help: p.help || '', why: p.why || '' } : null;
      })
      .filter(Boolean);
    return { selected, tokens: priced.tokens, costCny: priced.costCny, calls: 1, model: resp.model, raw: resp.content };
  }

  /**
   * 时间跨度覆盖（deterministic 兜底，不依赖 rerank 心情）：
   * 这次开口围绕的实体（杯子/台灯）在记忆里常横跨多天；rerank 容易只挑最新/最像结论的几条，
   * 把「11-14 早就说过有个杯子 / 11-16 已经操作台灯说话了」这类关键旧事漏掉——这正是
   * 11-27 / 12-01 两次翻车的形态。这里按目的里的实体词，强制补「1~4 周前、不同日期」的
   * 两条旧事实，并优先放一条结论句，保证「先看一眼」至少覆盖最近状态 + 早期来历两端。
   */
  function purposeEntityTokens(focusText = '', hot = []) {
    const s0 = String(focusText || '');
    const quoted = [...s0.matchAll(/[「『“"]([^」』”"]{2,32})[」』”"]/g)].map((m) => m[1]);
    const FUNCTION_CH = /[的了是在和就都也又没不有我把被给让从到对为以而且并或者说想问能会要这那]/;
    const dfOf = (tok) => hot.reduce((n, r) => n + ((String(r?.title || '') + String(r?.text || '')).includes(tok) ? 1 : 0), 0);
    const clean = (toks) => toks
      .map((t) => String(t).trim())
      .filter((t) => t.length >= 2 && t.length <= 3 && !FUNCTION_CH.test(t))
      .filter((t) => { const df = dfOf(t); return df >= 1 && df <= 120; });
    let picked = [];
    // 只认名词短语引号（带「的」、不含明显动词/指令词）；
    // 「总是不喜欢查记忆」这类引号是提醒语，不是这次要查的实体，跳过。
    const nounPhrases = quoted.filter((x) => x.includes('的') && !/[喜欢查问说想要能会]/.test(x));
    if (nounPhrases.length) {
      for (const phrase of nounPhrases.slice(0, 2)) {
        const toks = clean(extractTokens(phrase, { limit: 16 }));
        if (toks.length) picked.push(toks[toks.length - 1]);
      }
    }
    if (!picked.length) {
      // 没有引号：从「目的证据」的第一句里按出现顺序取前两个实体词
      // （12-01「台灯的事定了…」→ 台灯；证据比候选标题更具体，先用它；没有再退回全文）
      const sentences = s0.split(/[。；;\n]/).map((x) => x.trim()).filter(Boolean);
      for (const sentence of sentences) {
        picked = clean(extractTokens(sentence, { limit: 20 })).slice(0, 2);
        if (picked.length) break;
      }
    }
    picked = [...new Set(picked)];
    return picked.map((tok) => ({ tok, df: dfOf(tok) }));
  }

  /**
   * rerank 失败时的本地兜底（config `deterministicFallback` 默认 false；只有显式打开才会被调用）：
   * 按本地分排序 + 尽量带上两个「更早日期」的旧事实。这里不含任何「结论句」词表，
   * 也不猜哪条是答案——review P0-1。
   */
  function selectFallbackFacts(candidates = [], { maxFacts = 5, nowAt = now() } = {}) {
    const cap = Math.max(1, Number(maxFacts) || 5);
    const rows = dedupeCandidates(candidates, { limit: cap * 4 });
    const out = [];
    const seen = new Set();
    const push = (r) => {
      const id = String(r?.id || '');
      if (!r || !id || seen.has(id) || out.length >= cap) return;
      seen.add(id);
      out.push(r);
    };
    for (const r of rows.slice(0, Math.max(2, cap - 2))) push(r);
    const older = rows
      .filter((r) => r.at && nowAt - Number(r.at) >= 3 * DAY_MS)
      .sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
    const dates = new Set();
    for (const r of older) {
      if (dates.has(r.date)) continue;
      dates.add(r.date);
      push(r);
      if (dates.size >= 2) break;
    }
    for (const r of rows) push(r);
    return out;
  }

  function emptyResult(skipped = '') {
    return { ok: false, skipped, block: '', facts: [], queries: [], tokens: 0, costCny: 0, calls: 0 };
  }

  /**
   * 开口前预取：返回 {block, facts, queries, tokens, calls, skipped}。
   * 关闭/无上下文/模型失败 → block=''，调用方把空串当没有这个块（prompt 逐字节不变）。
   *
   * @param {object} p
   * @param {string} p.key       会话 key（env descriptor 的唯一来源）
   * @param {string} p.reason    唤醒原因（purpose / message / proactiveCheck…）
   * @param {object} [p.purpose] 目的回合选中的候选 {text, evidence, topic, candidates}
   * @param {Array}  [p.recentMessages] 会话最近消息（含 isSelf / isOwner / sender / text / time）
   * @param {boolean}[p.force]   忽略被动回复限频/缓存（测试/预览用）
   */
  /** 被动回复只收旧事实（purpose 路径不限）；返回过滤后的候选 + 最近消息里刚出现过的去重。 */
  function filterCandidatesForReason(candidates, { reason, recent, nowAt, cfg }) {
    const proactive = shouldPrefetchForReason(reason, cfg).proactive === true;
    const minAgeMs = Math.max(0, Number(cfg.replyMinFactAgeDays) || 0) * DAY_MS;
    const recentText = asArray(recent).map((m) => normSpace(m.text || '')).filter(Boolean).join('\n');
    const recentTokens = recentText ? extractTokens(recentText, { limit: 40 }) : [];
    return asArray(candidates).filter((c) => {
      if (!proactive) {
        // review 上线 #7：被动路径不收摘要笔记、不收她自己以前同样的问句
        if (c.isNote === true) return false;
        if (c.isSelf === true && /[?？]\s*$|(?:吗|么|呢|没)\s*[（(]?\s*$/.test(String(c.text || ''))) return false;
        if (minAgeMs > 0) {
          const at = Number(c.at) || timeOf(c.date);
          if (!at || nowAt - at < minAgeMs) return false;
        }
      }
      // 与最近消息去重：候选正文和最近消息共享太多词（≥60% 候选 token）就认为刚聊过，不再注入。
      const candTokens = extractTokens(String(c.text || ''), { limit: 20 });
      if (candTokens.length && recentTokens.length) {
        const hit = candTokens.filter((t) => recentTokens.includes(t)).length;
        if (hit / candTokens.length >= 0.85) return false;
      }
      return true;
    });
  }

  /** 整条预取硬上限（review P1-5）：超时=跳过，不阻塞唤醒。 */
  function withTimeout(promise, ms, onTimeout = null) {
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        try { if (typeof onTimeout === 'function') onTimeout(); } catch {}
        resolve({ __timeout: true });
      }, Math.max(200, Number(ms) || 6000));
      timer.unref?.();
    });
    return Promise.race([promise, timeout]).finally(() => { try { clearTimeout(timer); } catch {} });
  }

  async function prefetchForPrompt(p = {}) {
    const cfg0 = currentConfig();
    const started = now();
    const nowAt = Number(p.nowAt) || now();
    const key = String(p.key || '');
    const reason = String(p.reason || '');
    try {
      if (!isEnabled()) return emptyResult('disabled');
      const trigger = shouldPrefetchForReason(reason, cfg0);
      if (!trigger.ok) return emptyResult(trigger.skipped);
      const env = envDescriptorOf(key);
      if (!env.place) return emptyResult('no_env');
      if (env.place === 'group' && cfg0.group === false) return emptyResult('group_off');

      // 缓存：同一会话 TTL 内复用（被动回复连续来时不重复花钱；主动开口一般间隔更久）
      const cached = prefetchCache.get(key);
      if (!p.force && cached && nowAt - Number(cached.at || 0) < Math.max(0, Number(cfg0.prefetchCacheTtlMs) || 0)) {
        return { ...cached, cached: true };
      }
      // 被动回复限频：同一会话 minInterval 内只真正跑一次（除非 force）
      if (!p.force && !trigger.proactive) {
        const last = Number(replyLast.get(key) || 0);
        if (last && nowAt - last < Math.max(0, Number(cfg0.replyMinIntervalMs) || 0)) {
          return emptyResult('reply_throttled');
        }
      }
      if (inflight.has(key)) return inflight.get(key);

      const run = async (signal) => {
        const cfg = currentConfig();
        const recent = normalizeRecent(p.recentMessages || []);
        const purposeBits = purposeTextOf(p.purpose);
        const hasContext = recent.length > 0 || purposeBits.text || purposeBits.evidence || asArray(p.purpose?.candidates).length > 0;
        if (!hasContext) return emptyResult('no_context');

        // 1) 查询构造（1 次 flash）；失败走本地实体兜底，不阻塞
        const qr = await constructQueries({ key, reason, purpose: p.purpose, recent, nowAt, signal });
        let queries = qr.queries;
        let modelCalls = qr.calls || 0;
        let tokens = qr.tokens || 0;
        let costCny = qr.costCny || 0;
        if (!queries.length) queries = fallbackQueries({ purpose: p.purpose, recent });
        if (!queries.length) return { ...emptyResult('no_queries'), tokens, costCny, calls: modelCalls };

        // 2) 本地检索（热卡 + 全量卡 + 主题 provenance；隐私在检索层按 env 过滤）
        const purposeFocus = `${purposeBits.evidence} ${purposeBits.text}`.trim();
        const focusText = `${purposeFocus} ${recent.map((m) => m.text).join(' ')}`;
        let candidates = purposeFocus ? collectFocusCandidates({ focusText: purposeFocus, env, nowAt }) : [];
        if (candidates.length < 4) candidates = collectCandidates({ queries, env, nowAt, focusText });
        candidates = filterCandidatesForReason(candidates, { reason, recent, nowAt, cfg });
        if (!candidates.length) return { ...emptyResult('no_candidates'), queries, tokens, costCny, calls: modelCalls };

        // 3) 目的路径也先走模型 rerank（review P0-1：不再用确定性/结论句词表作主路径）；
        //    rerank 失败且显式开了 deterministicFallback 才用本地兜底。
        if (signal?.aborted) return emptyResult('timeout');
        const rr = await rerankCandidates({ queries, candidates, purpose: p.purpose, key, nowAt, signal });
        modelCalls += rr.calls || 0;
        tokens += rr.tokens || 0;
        costCny += rr.costCny || 0;
        let selected = asArray(rr.selected);
        if (!selected.length) {
          if (cfg.deterministicFallback === true) selected = selectFallbackFacts(candidates, { maxFacts: cfg.maxFacts, nowAt });
          if (!selected.length) return { ...emptyResult(rr.skipped || 'rerank_empty'), queries, tokens, costCny, calls: modelCalls };
        }
        selected = selected
          .map((c) => ({ id: c.id, date: c.date, text: clip(c.text, 60), source: c.source, speaker: c.speaker, isSelf: c.isSelf, kind: c.kind || '', help: c.help || '', why: c.why || '' }))
          .filter((c) => c.date && c.text);
        // 质量 v2：每条进入块的事实必须有 rerank 的 why 理由（模型说明它怎么帮她）；
        // 没有理由 = 模型没论证 → 不注入（宁缺毋滥，避免凑数碎片）。help 枚举作软标记，不强制。
        selected = selected.filter((c) => String(c.why || '').trim().length >= 6);
        if (!selected.length) return { ...emptyResult('no_why'), queries, tokens, costCny, calls: modelCalls };
        // 质量 v2：相似去重 + 日期多样性 + ≤preferredFacts；目的回合最后再补「不同日期」的一条（见下）
        selected = dedupeSimilarFacts(selected, { threshold: 0.7, maxFacts: Math.min(Number(cfg.maxFacts) || 5, Number(cfg.preferredFacts) || 3) + 2 });
        selected = selectDateDiverseFacts(selected, { maxFacts: Math.min(Number(cfg.maxFacts) || 5, Number(cfg.preferredFacts) || 3) });
        if (purposeFocus) selected = augmentDateBreadth(selected, candidates, purposeFocus, { cfg, nowAt });
        if (!trigger.proactive) {
          // review 上线 #7：被动路径只保留模型标成 status/event/origin/agreement 的事实；
          // 块里正文已剥来源标签，kind/speaker 只进审计日志。
          const allowed = new Set(['status', 'event', 'origin', 'agreement']);
          selected = selected.filter((c) => allowed.has(String(c.kind || '')));
        }
        if (signal?.aborted) return emptyResult('timeout');
        try {
          // 目的回合的块已被 rerank 的 why/help + 日期宽度约束过，不再二次闸（避免把设备/人物旧事实当「无关」全丢掉）；
          // 被动/主动机会路径没有明确目的，容易捡寒暄碎片，用模型质量闸兜底。
          if (!purposeFocus) selected = await runQualityGate(selected, { key, reason, purpose: p.purpose, nowAt, signal });
        } catch {}
        if (!selected.length) return { ...emptyResult('quality_gate'), queries, tokens, costCny, calls: modelCalls };
        const block = renderPrefetchBlock(selected, { maxFacts: cfg.maxFacts, maxChars: cfg.maxChars });
        const result = {
          ok: Boolean(block), block, facts: selected, queries,
          candidates: candidates.length, tokens, costCny, calls: modelCalls,
          model: qr.model || '', ms: now() - started, skipped: block ? '' : 'empty_block',
          ...(p.debug ? { candidatesPreview: candidates.slice(0, 40).map((c) => ({ id: c.id, date: c.date, at: c.at, text: clip(c.text, 50) })) } : {}),
        };
        if (block) {
          stats.prefetchBlocks = (Number(stats.prefetchBlocks) || 0) + 1;
          prefetchCache.set(key, { at: nowAt, ...result });
          replyLast.set(key, nowAt);
        }
        saveStats();
        appendRow({
          v: LANGUAGE_PREFETCH_VERSION,
          at: nowAt, kind: 'prefetch', key: sanitizeForLog(key, { maxChars: 60 }),
          place: env.place, reason: String(reason).slice(0, 40),
          queries: queries.slice(0, 4).map((q) => sanitizeForLog(q.q, { maxChars: 80 })),
          facts: logFactList(selected, cfg),
          candidates: candidates.length, block,
          calls: modelCalls, tokens, costCny, ms: result.ms, skipped: result.skipped,
        });
        return result;
      };

      const controller = new AbortController();
      stats.prefetchCalls = (Number(stats.prefetchCalls) || 0) + 1;
      stats.lastAt = nowAt;
      if (!trigger.proactive) replyLast.set(key, nowAt);   // 本会话已尝试过：失败/空也不要在同一轮反复烧
      saveStats();
      const promise = withTimeout(run(controller.signal), Number(cfg0.prefetchTotalTimeoutMs) || 6000, () => {
        try { controller.abort(); } catch {}
      });
      inflight.set(key, promise);
      try {
        const result = await promise;
        if (result && result.__timeout) {
          try { controller.abort(); } catch {}
          noteSkip('prefetch', 'timeout', `totalTimeoutMs=${cfg0.prefetchTotalTimeoutMs}`);
          replyLast.set(key, nowAt);
          // 负缓存：同会话 TTL 内不再重复打两次模型（review 上线阻塞 #4）
          prefetchCache.set(key, { at: nowAt, block: '', facts: [], queries: [], skipped: 'timeout', tokens: 0, calls: 0 });
          return emptyResult('timeout');
        }
        const skipped = String(result?.skipped || '');
        if (skipped && !result?.cached) {
          noteSkip('prefetch', skipped === 'budget' ? 'budget' : (skipped === 'timeout' ? 'timeout' : 'other'), skipped);
          prefetchCache.set(key, { at: nowAt, block: '', facts: [], queries: [], skipped, tokens: result?.tokens || 0, calls: result?.calls || 0 });
        }
        return result;
      } finally {
        inflight.delete(key);
      }
    } catch (error) {
      noteFailure('prefetch', String(error?.message || error));
      if (process.env.LP_DEBUG) console.error('[LP prefetch error]', error?.stack || error);
      safeLog(`[语言预取] 失败（按无块处理）：${String(error?.message || error).slice(0, 120)}`);
      return emptyResult('error');
    }
  }

  // ── 发送前核对 ─────────────────────────────────────────────────────
  // ── 发送前核对 ─────────────────────────────────────────────────────
  function draftCandidatesFromPrefetch(key) {
    const cached = prefetchCache.get(key);
    if (!cached || !asArray(cached.facts).length) return [];
    return cached.facts.map((f) => ({ ...f, source: f.source || 'prefetch' }));
  }

  function scoreDraftAgainst(candidate, draftTokens) {
    const hay = `${candidate?.text || ''}`;
    let score = 0;
    for (const tok of draftTokens) if (tok && hay.includes(tok)) score += Math.min(5, tok.length);
    return score;
  }

  /**
   * 为草稿找候选证据：
   *  1) 本轮预取缓存（prompt 里已经给她的那些事实）——最相关、零检索成本；
   *  2) 本地记忆卡 + 全量卡按草稿实体查（只查一次，最多 3 个 token 组合）。
   * 全部按 env 隐私过滤。
   */
  /**
   * 发送前核对的「全局作用域」检索（review：管理员要求发送前查全局记忆，不再建索引）：
   * 不限 env：私聊 + 所有群 + 全量卡，按草稿语义 + 近 24h 记录取候选；只用于本地核对判断，
   * 不注入群 prompt。候选带 originEnv/scopeLabel，供模型判断「跨窗口是否重复/已知答案」。
   */
  function evidenceCandidatesForDraftGlobal(drafts, nowAt) {
    const cfg = currentConfig();
    const draftText = asArray(drafts).join(' ');
    const tokens = extractTokens(draftText, { limit: 14 });
    if (!tokens.length) return [];
    const minScore = Math.max(1, Number(cfg.presend?.minCandidateScore) || 2);
    const rows = [];
    const byId = new Map();
    const push = (record, source, score) => {
      if (!record) return;
      const at = timeOf(record.createdAt, 0);
      if (at && at > nowAt + 5000) return;
      const text = factTextOf(record);
      if (!text || text.length < 2) return;
      if (draftText && normSpace(text) === normSpace(draftText)) return; // 草稿本身不算证据
      const id = factRecordId(record);
      if (!id) return;
      const existing = byId.get(id);
      if (existing) {
        if (Number(score) > Number(existing.score)) { existing.score = score; existing.source = source; }
        return;
      }
      byId.set(id, null);
      const originEnv = String(record.conversationKey || '').trim();
      const scopeLabel = originEnv.startsWith('group:') ? '群聊' : '私聊';
      const row = {
        id, date: ymd(at || nowAt), at, text: clip(text, 120),
        speaker: String(record?.speaker || '').slice(0, 16),
        isSelf: record?.isSelf === true,
        originEnv, scopeLabel, source, score,
      };
      byId.set(id, row);
      rows.push(row);
    };
    // 全局词面命中：热卡（含所有窗口、今天）→ 全量卡；只按「和草稿语义相关」打分，
    // 不再把今天所有闲聊硬塞进来（旧实现会把 12 条闲聊占满，反而挤掉答案）。
    for (const record of hotRecords()) {
      const at = timeOf(record?.createdAt, 0);
      const text = factTextOf(record);
      if (!text) continue;
      const base = scoreDraftAgainst({ text, date: ymd(at), at, speaker: record.speaker, isSelf: record.isSelf }, tokens);
      if (base >= minScore) push(record, 'card', base + (at && nowAt - at < 24 * 3600000 ? 0.5 : 0));
    }
    for (const tok of tokens.filter((t) => t.length >= 2).slice(0, 4)) {
      let found = [];
      try { found = asArray(recallFullMemory(tok, { limit: 60 })); } catch { found = []; }
      for (const record of found) {
        const at = timeOf(record?.createdAt, 0);
        const text = factTextOf(record);
        if (!text) continue;
        const base = scoreDraftAgainst({ text, date: ymd(at), at, speaker: record.speaker, isSelf: record.isSelf }, tokens);
        if (base >= minScore) push(record, 'full', base);
      }
    }
    // 问候类：近 24h 同话题的自问记录必须进候选（哪怕整句词面分低）。
    // 20:26「管理员，晚上吃了吗」与 19:13「七点多了，吃了没（」只共享很少字，靠分数会被挤掉。
    if (isGreetingLikeText(draftText)) {
      const topic = greetingTopic(draftText);
      if (topic) {
        for (const record of hotRecords()) {
          if (record?.isSelf !== true) continue;
          const at = timeOf(record?.createdAt, 0);
          if (!at || nowAt - at > 24 * 3600000 || nowAt - at < 0) continue;
          const text = factTextOf(record);
          if (!text || greetingTopic(text) !== topic) continue;
          push(record, 'recent-ask', 50);
        }
      }
    }
    // 跨窗口重复常常是「两句短问句词面不重合」（吃了没 / 晚上吃了吗）：补近 24h 里
    // 与草稿共享任意 2 字词（哪怕整句分低）的问句/短记录，确保裁判能看到。
    const ttlMs = 24 * 3600000;
    for (const record of hotRecords()) {
      const at = timeOf(record?.createdAt, 0);
      if (!at || nowAt - at > ttlMs) continue;
      const text = factTextOf(record);
      if (!text || text.length > 80) continue;
      if (tokens.some((t) => t.length >= 2 && text.includes(t))) {
        const base = scoreDraftAgainst({ text, date: ymd(at), at, speaker: record.speaker, isSelf: record.isSelf }, tokens);
        push(record, 'recent', Math.max(1.1, base));
      }
    }
    const cap = Math.max(6, Number(cfg.presend?.maxCandidates) || 10) + 4;
    const deduped = dedupeCandidates(rows, { limit: cap * 3 });
    return deduped.slice(0, cap);
  }

  function evidenceCandidatesForDraft(drafts, key, nowAt) {
    const cfg = currentConfig();
    const env = envDescriptorOf(key);
    const draftText = asArray(drafts).join(' ');
    const tokens = extractTokens(draftText, { limit: 12 });
    if (!tokens.length) return [];
    const minScore = Number(cfg.presend?.minCandidateScore) || 2;
    const rows = [];
    // ① 本轮预取缓存：只取和草稿词面相关的那些（不能再无脑给 1000 分把真正答案挤出候选，
    //    12-01 联调就出现过「预取块讲群规矩、草稿问台灯，结果真正台灯事实进不了裁判视野」）。
    for (const c of draftCandidatesFromPrefetch(key)) {
      const score = scoreDraftAgainst(c, tokens);
      if (score < minScore) continue;
      rows.push({ ...c, score: 100 + score, fromPrefetch: true });
    }
    // ② 热卡里和草稿实体相关、且像结论/状态句的事实
    const cardRows = visibleRecords({ env, nowAt, tokens });
    for (const r of cardRows) {
      const score = scoreDraftAgainst(r, tokens);
      if (score < minScore) continue;
      rows.push({ ...r, score });
    }
    // ③ 全量卡：草稿实体可能只剩旧记录（11-16 台灯、11-14 杯子都在全量卡里也有）
    for (const tok of tokens.filter((t) => t.length >= 2).slice(0, 3)) {
      for (const r of searchFullArchive({ env, nowAt, tokens, query: tok, limit: 40 })) {
        const score = scoreDraftAgainst(r, tokens);
        if (score < minScore) continue;
        rows.push({ ...r, score });
      }
    }
    const deduped = dedupeCandidates(rows, { limit: Math.max(4, Number(cfg.presend?.maxCandidates) || 8) * 4 });
    // 预取缓存里的事实优先（prompt 里本来摆给她看过），其余按草稿词面分补齐。
    // review P0-1：不用结论句词表排优先级，交给模型判断。
    const picked = [];
    const have = new Set();
    const push = (r) => {
      const id = String(r?.id || '');
      if (!r || !id || have.has(id)) return;
      have.add(id);
      picked.push(r);
    };
    for (const r of deduped.filter((x) => x.fromPrefetch === true).slice(0, 4)) push(r);
    // 稀有实体覆盖：草稿里最稀有的那个词（台灯/杯子）在记忆里命中的记录，按日期铺开取
    // 「最新 / 中间 / 最早」各一条——防止高分的长篇问句把真正给出答案的短事实挤出候选。
    try {
      const hots = hotRecords();
      const dfOf = (tok) => hots.reduce((n, r) => n + ((String(r?.title || '') + String(r?.text || '')).includes(tok) ? 1 : 0), 0);
      const rare = extractWordTokens(draftText, { limit: 16 })
        .filter((t) => t.length >= 2)
        .map((tok) => ({ tok, df: dfOf(tok) }))
        .filter((t) => t.df >= 1 && t.df <= 80)
        .sort((a, b) => a.df - b.df)[0];
      if (rare) {
        const covered = [];
        const seen = new Set();
        const addRow = (row) => {
          const id = String(row?.id || '');
          if (!row || !id || seen.has(id) || !String(row.text || '').includes(rare.tok)) return;
          seen.add(id);
          covered.push(row);
        };
        for (const r of visibleRecords({ env, nowAt, tokens: [{ tok: rare.tok, weight: 8 }] })) addRow(r);
        for (const r of searchFullArchive({ env, nowAt, tokens: [{ tok: rare.tok, weight: 8 }], query: rare.tok, limit: 60 })) addRow(r);
        const byDate = covered.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
        // 最新的几条（近几天的状态）+ 最早的一条（来历）：让裁判一定能看到「最新发生了什么」。
        const picks = [...byDate.slice(0, 6), ...(byDate.length > 6 ? [byDate[byDate.length - 1]] : [])];
        for (const r of picks) push(r);
      }
    } catch {}
    for (const r of deduped) {
      if (picked.length >= Math.max(2, Number(cfg.presend?.maxCandidates) || 8)) break;
      push(r);
    }
    return picked.slice(0, Math.max(2, Number(cfg.presend?.maxCandidates) || 8));
  }

  /**
   * 发送前事实核对。返回 {action:'pass'|'revise', reason, evidence, tokens, calls, skipped}。
   * 失败/超时/无候选 → pass（fail-open）。
   */
  function effectivePresendMode(cfg) {
    const configured = String(cfg.presendMode || 'auto');
    if (configured === 'live' || configured === 'shadow') return configured;
    try {
      const injected = String(getPresendMode() || '');
      if (injected === 'live' || injected === 'shadow') return injected;
    } catch {}
    return 'shadow';   // 保守默认：只记录，不退回
  }

  /** 结构性问题门（不含领域词表）：带问号，或以「吗/么/呢/没」+ 半个括号收尾。 */
  function looksLikeQuestion(text) {
    const s0 = String(text || '').trim();
    if (!s0) return false;
    if (/[?？]/.test(s0)) return true;
    return /(?:吗|么|呢|没|嘛)\s*[（(]?\s*$/.test(s0);
  }

  /** 问候话题分类（只用于判断「是不是同一类问候」；不是内容黑名单）。 */
  function greetingTopic(text) {
    const t = normSpace(text);
    if (!t) return '';
    if (/吃|饭|饿/.test(t)) return 'eat';
    if (/睡|困|醒|梦/.test(t)) return 'sleep';
    if (/忙|累|空/.test(t)) return 'busy';
    if (/早|安|晚/.test(t)) return 'time';
    return '';
  }

  /** 社交问候/关心类（用于 4 小时时效门，不做内容黑名单）：吃了没/忙不忙/睡够没/早呀等。 */
  function isGreetingLikeText(text) {
    const t = normSpace(text);
    if (!t) return false;
    if (/(?:早|早安|早上好|上午好|中午好|下午好|晚上好|晚安|夜安)/.test(t)) return true;
    if (/(?:吃了没|吃了吗|吃没吃|吃饭了没|吃过没|睡够没|睡够了吗|睡好没|睡了吗|起床了吗|醒了吗|忙不忙|忙吗|忙完了吗|到家了吗|在干嘛|在做什么)/.test(t)) return true;
    return false;
  }

  /** 只对「事实提问/断言」且模型 confidence 足够高才退回；闲聊/新问题/感受一律 pass。 */
  function shouldHoldVerdict(verdict, cfg, draftText = '') {
    if (!verdict || verdict.action !== 'revise') return false;
    const kindOk = verdict.kind === 'fact_question' || verdict.kind === 'assertion';
    if (!kindOk) return false;
    // 模型偶尔会把「氛围/感受」标成 fact_question：结构上不是提问就必须降级 pass。
    if (verdict.kind === 'fact_question' && !looksLikeQuestion(draftText)) return false;
    return Number(verdict.confidence) >= Math.max(0, Math.min(1, Number(cfg.presendMinConfidence) || 0.8));
  }


  /**
   * 跨窗口重复的二次判断（模型；只在「全局记忆里有她自己以前问过的问句」且主核对想 pass 时跑）：
   * 主核对容易把「吃了没 / 晚上吃了吗」当寒暄放过；这里专门比一句，≥阈值就强制按 fact_question
   * 处理。只返回判断，不引用候选原文；退回文案始终由通用话术生成。
   */
  async function crossWindowRepeatJudge({ draft, candidates = [], key, nowAt, cfg, signal = null }) {
    const askRows = asArray(candidates).filter((c) => c && c.isSelf === true && (looksLikeQuestion(c.text) || isGreetingLikeText(c.text)));
    const crossRows = askRows.filter((c) => String(c.originEnv || '') !== key);
    const rows = (crossRows.length ? crossRows : askRows).slice(0, 6);
    if (!rows.length) return null;
    const lines = rows.map((c, i) => `${i + 1}. [${c.date} ${c.scopeLabel || ''}] ${c.text}`).join('\n');
    const greeting = isGreetingLikeText(draft);
    if (greeting) {
      const topic = greetingTopic(draft);
      const recent = rows
        .filter((r) => topic && greetingTopic(r.text) === topic)
        .map((r) => ({ r, hours: Math.max(0, (nowAt - Number(r.at || 0)) / 3600000) }))
        .filter((x) => Number.isFinite(x.hours) && x.hours <= 4)
        .sort((a, b) => a.hours - b.hours)[0];
      if (recent) {
        return { similarity: 0.9, repeat: true, greeting: true, candidate: { id: recent.r.id, date: recent.r.date, at: recent.r.at, originEnv: recent.r.originEnv, scopeLabel: recent.r.scopeLabel, text: recent.r.text }, ageHours: recent.hours, reason: '同话题问候在 4 小时内问过', tokens: 0, calls: 0 };
      }
    }
    const system = [
      '你是「跨窗口重复问」判断器。判断角色这次要说的话，是否在问一件她以前（任何窗口）已经问过的同一件事。',
      '同一件事只看问句语义：例如「吃了没」「晚上吃了吗」「晚饭吃过没」算同一件事；「项目进度怎么样」和「吃了没」不是。',
      greeting
        ? '注意：草稿是**社交问候/关心类**。只有同一件事在「同一会话对象的窗口」且距离现在 ≤4 小时内问过，才算重复；跨天/隔夜问候不算重复（早上关心对方睡够没是正常问候）。'
        : '注意：这是事实类问题；没有证据指向具体问过的记录就不算重复。',
      '输出 JSON：{"same":true|false,"repeat":true|false,"similarity":0~1,"candidate":序号或null,"reason":"一句话"}。',
    ].join('\n');
    const user = [
      `现在：${new Date(nowAt).toISOString()}`,
      `她这次要说：${draft}`,
      '她以前问过（序号、时间、窗口）：',
      rows.map((c, i) => `${i + 1}. ${new Date(Number(c.at) || 0).toISOString()} ${c.scopeLabel || ''} ${c.text}`).join('\n'),
    ].join('\n');
    const resp = await callModel({
      system, user, preferredModel: cfg.model, maxTokens: 160,
      timeoutMs: Math.min(2000, Number(cfg.requestTimeoutMs) || 4500), temperature: 0, signal,
    });
    if (!resp.ok) return null;
    const priced = priceOf({ inputChars: system.length + user.length, outputChars: resp.content.length, usage: resp.usage });
    noteUsage('presend', { tokens: priced.tokens, costCny: priced.costCny, calls: 1 });
    let parsed = null;
    try { parsed = JSON.parse(String(resp.content || '').replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim()); } catch { parsed = null; }
    const sim = Number(parsed?.similarity);
    const ci = Math.round(Number(parsed?.candidate));
    const candidate = Number.isFinite(ci) && ci >= 1 && ci <= rows.length ? rows[ci - 1] : null;
    const ageHours = candidate && Number(candidate.at) ? Math.max(0, (nowAt - Number(candidate.at)) / 3600000) : Infinity;
    const repeat = parsed?.repeat === true || parsed?.same === true;
    // 问候类必须 ≤4h 才算重复；事实类不限时间，但必须有具体候选（evidence 不能为空）。
    const timeOk = !greeting || ageHours <= 4;
    const evidenceOk = Boolean(candidate) && (candidate.text || '').length > 0;
    if (repeat && evidenceOk && timeOk && Number.isFinite(sim) && sim >= Math.max(0.5, Math.min(1, Number(cfg.presendCrossWindowSimilarity) || 0.8))) {
      return { similarity: sim, repeat: true, greeting, candidate: { id: candidate.id, date: candidate.date, at: candidate.at, originEnv: candidate.originEnv, scopeLabel: candidate.scopeLabel, text: candidate.text }, ageHours, reason: String(parsed?.reason || '跨窗口重复').slice(0, 120), tokens: priced.tokens, calls: 1 };
    }
    return { same: false, repeat: false, similarity: Number.isFinite(sim) ? sim : 0, ageHours, greeting, candidate: null, tokens: priced.tokens, calls: 1 };
  }

  /** 单条消息核对（presendFactCheck 内部按条调用；顺序口自然逐条判）。 */
  async function presendCheckOne({ draft = '', recentMessages = [], shadowOnly = false } = {}, nowAt, key, env, cfg, signal = null) {
    const draftText = normSpace(draft);
    if (!draftText) return { action: 'pass', skipped: 'empty', evidence: [], tokens: 0, calls: 0 };
    if (draftText.replace(/\s/g, '').length < (Number(cfg.presend?.minDraftChars) || 4)) {
      return { action: 'pass', skipped: 'too_short', evidence: [], tokens: 0, calls: 0 };
    }
    // 同一会话 90 秒内退过一次 → 先放行，防止「退回→改一句→再退回」死循环
    const lastRevise = Number(reviseAt.get(key) || 0);
    if (lastRevise && nowAt - lastRevise < Math.max(0, Number(cfg.presend?.cooldownMs) || 90000)) {
      return { action: 'pass', skipped: 'revise_cooldown', evidence: [], tokens: 0, calls: 0 };
    }
    const sig = hashText(`${key}|${draftText}`, 20);
    const cachedCheck = checkCache.get(key);
    if (cachedCheck && cachedCheck.sig === sig && nowAt - Number(cachedCheck.at || 0) < Math.max(0, Number(cfg.presend?.cacheTtlMs) || 60000)) {
      return { ...cachedCheck.result, cached: true };
    }
    // 发送前核对范围：默认全局（私聊 + 所有群），只用于本地判断，不注入群 prompt。
    const globalScope = cfg.presendGlobalScope !== false;
    const candidates = globalScope
      ? evidenceCandidatesForDraftGlobal([draftText], nowAt)
      : evidenceCandidatesForDraft([draftText], key, nowAt);
    if (!candidates.length) return { action: 'pass', skipped: 'no_candidates', evidence: [], tokens: 0, calls: 0 };
    const budget = budgetAvailable('presend');
    if (!budget.ok) return { action: 'pass', skipped: 'budget', reason: budget.reason || 'budget', evidence: [], tokens: 0, calls: 0 };
    const recent = normalizeRecent(recentMessages || []).slice(-3);
    const prompt = buildFactCheckPrompt({
      draft: [draftText],
      recent,
      candidates,
      place: env.place,
      nowText: `${localDayKey(nowAt)} ${new Date(nowAt).toTimeString().slice(0, 5)}`,
      globalScope,
    });
    const preferred = String(cfg.presendModel || getPresendModel() || '').trim() || cfg.model;
    const resp = await callModel({
      system: prompt.system,
      user: prompt.user,
      preferredModel: preferred,
      maxTokens: Math.min(240, Number(cfg.maxOutputTokens) || 240),
      timeoutMs: Math.min(Number(cfg.presend?.timeoutMs) || 1800, 20000),
      temperature: 0,
      signal,
    });
    if (signal?.aborted) return { action: 'pass', skipped: 'timeout', evidence: [], tokens: 0, calls: 0 };
    stats.presendChecks = (Number(stats.presendChecks) || 0) + 1;
    if (!resp.ok) {
      noteFailure('presend', resp.skipped || resp.error || 'model_error');
      return { action: 'pass', skipped: resp.skipped || 'model_error', evidence: [], tokens: 0, calls: 0 };
    }
    const verdict = parseFactCheckResult(resp.content, candidates, { maxEvidence: Number(cfg.presend?.maxEvidence) || 3 });
    const priced = priceOf({ inputChars: prompt.system.length + prompt.user.length, outputChars: resp.content.length, usage: resp.usage });
    noteUsage('presend', { tokens: priced.tokens, costCny: priced.costCny, calls: 1 });
    const mode = shadowOnly === true ? 'shadow' : effectivePresendMode(cfg);
    const questionLike = looksLikeQuestion(draftText) || /([\u4e00-\u9fa5])(?:不|没)\1/.test(draftText);
    const greetingLike = isGreetingLikeText(draftText);
    const evidenceList = asArray(verdict.evidence);
    let hasEvidence = evidenceList.length > 0;
    const crossEvidence = evidenceList.some((c) => c.originEnv && String(c.originEnv) !== key);
    // v2.1：跨窗口 revise 必须由「repeat + 具体证据」门控；模型只说 crossWindow 但没有 evidence 不算。
    let crossScope = globalScope && hasEvidence && (verdict.crossWindow === true || crossEvidence) && verdict.repeat === true;
    let repeatGate = verdict.repeat === true;
    let effectiveKind = verdict.kind;
    let confidence = verdict.confidence;
    if (crossScope && questionLike) {
      effectiveKind = 'fact_question';
      confidence = Math.max(confidence, 0.85);
    }
    // 同窗口的已有答案/冲突仍按原逻辑；跨窗口必须有 repeat 证据。
    let wantHold = shouldHoldVerdict({ ...verdict, kind: effectiveKind, confidence }, cfg, draftText);
    if (crossScope && (!repeatGate || !hasEvidence)) wantHold = false;
    let crossJudge = null;
    // 主核对容易把「吃了没/晚上吃了吗」当寒暄放过：全局候选里有她以前问过的问句时，再做一次专项比对。
    // 专项判断返回的候选必须通过时效（问候 ≤4h）与 repeat 门；same 但 repeat=false / 无候选 → 不 hold。
    if (globalScope && questionLike && (greetingLike || !wantHold)) {
      try { crossJudge = await crossWindowRepeatJudge({ draft: draftText, candidates, key, nowAt, cfg, signal }); } catch { crossJudge = null; }
      if (greetingLike) {
        // 问候类：主核对的 crossWindow 不可靠（跨天也会说 same），一律以专项判断的 4h 时效为准。
        wantHold = false;
        crossScope = false;
        repeatGate = false;
      }
      if (crossJudge && crossJudge.repeat === true && crossJudge.candidate) {
        crossScope = true;
        repeatGate = true;
        hasEvidence = true;
        effectiveKind = 'fact_question';
        confidence = Math.max(confidence, 0.85);
        wantHold = true;
      }
    }
    const genericReason = crossScope
      ? '你之前在别处已经问过/知道这件事了，别重复问'
      : (repeatGate
        ? '你之前已经问过类似的，别重复问'
        : (greetingLike && !wantHold ? '问候类：4 小时内没有同话题的自问记录，按新问候 pass' : verdict.reason));
    const actionable = mode === 'live' && wantHold;
    const result = {
      action: actionable ? 'revise' : 'pass',
      wouldRevise: wantHold,
      mode,
      kind: effectiveKind,
      confidence,
      reason: genericReason,
      modelReason: verdict.reason,
      crossScope,
      repeat: repeatGate,
      draft: draftText,
      holdMessage: wantHold ? `【开口前核对】这句先别发——${genericReason}。` : '',
      evidence: [
        ...evidenceList.map((c) => ({ id: c.id, at: c.at, date: c.date, text: clip(c.text, 70), speaker: c.speaker, isSelf: c.isSelf, kind: c.kind || '', originEnv: c.originEnv || '', scopeLabel: c.scopeLabel || '' })),
        ...(crossJudge?.candidate && !evidenceList.some((c) => String(c.id) === String(crossJudge.candidate.id))
          ? [{ id: crossJudge.candidate.id, at: crossJudge.candidate.at, date: crossJudge.candidate.date, text: clip(crossJudge.candidate.text, 70), isSelf: true, kind: '', originEnv: crossJudge.candidate.originEnv || '', scopeLabel: crossJudge.candidate.scopeLabel || '' }]
          : []),
      ],
      candidates: candidates.length,
      tokens: priced.tokens + Number(crossJudge?.tokens || 0), costCny: priced.costCny,
      calls: 1 + Number(crossJudge?.calls || 0), model: resp.model, ms: now() - nowAt,
      crossJudge: crossJudge ? { similarity: crossJudge.similarity, reason: crossJudge.reason || '', same: crossJudge.same !== false, repeat: crossJudge.repeat === true, ageHours: crossJudge.ageHours ?? null, greeting: crossJudge.greeting === true } : null,
    };
    if (actionable) {
      reviseAt.set(key, nowAt);
      stats.presendRevise = (Number(stats.presendRevise) || 0) + 1;
    } else {
      stats.presendPass = (Number(stats.presendPass) || 0) + 1;
    }
    saveStats();
    checkCache.set(key, { sig, at: nowAt, result });
    appendRow({
      v: LANGUAGE_PREFETCH_VERSION,
      at: nowAt, kind: 'presend', key: sanitizeForLog(key, { maxChars: 60 }),
      place: env.place, mode, action: result.action, wouldRevise: wantHold,
      kindOfDraft: effectiveKind, confidence, crossScope, repeat: repeatGate,
      crossJudge: crossJudge ? { similarity: crossJudge.similarity, same: crossJudge.same !== false, repeat: crossJudge.repeat === true, ageHours: crossJudge.ageHours ?? null, greeting: crossJudge.greeting === true } : null,
      modelReason: crossScope ? '' : sanitizeForLog(verdict.reason || '', { maxChars: 160 }),
      evidenceScopes: asArray(verdict.evidence).map((c) => String(c.originEnv || '')).filter(Boolean).slice(0, 3),
      evidenceIds: asArray(verdict.evidence).map((c) => String(c.id || '')).filter(Boolean).slice(0, 3),
      candidates: candidates.length,
      draft: sanitizeForLog(draftText, { maxChars: Number(cfg.log?.maxDraftChars) || 200 }),
      reason: sanitizeForLog(result.reason || '', { maxChars: 160 }),
      // 跨窗口证据只记 id/date/env（审计可查），不把私聊原文写进日志；同窗口照旧记裁剪文本。
      evidence: crossScope
        ? asArray(result.evidence).map((e) => ({ id: String(e.id || ''), date: String(e.date || ''), originEnv: String(e.originEnv || '') })).slice(0, 3)
        : logFactList(result.evidence, cfg),
      tokens: result.tokens, costCny: result.costCny, calls: result.calls, ms: result.ms, model: resp.model,
    });
    return result;
  }

  async function presendFactCheck(p = {}) {
    const cfg = currentConfig();
    const started = now();
    const nowAt = Number(p.nowAt) || now();
    const key = String(p.key || 'unknown');
    const controller = new AbortController();
    try {
      if (!isEnabled() || cfg.presendCheck === false) return { action: 'pass', skipped: 'disabled', evidence: [], tokens: 0, calls: 0 };
      const env = envDescriptorOf(key);
      if (!env.place) return { action: 'pass', skipped: 'no_env', evidence: [], tokens: 0, calls: 0 };
      if (env.place === 'group' && cfg.group === false) return { action: 'pass', skipped: 'group_off', evidence: [], tokens: 0, calls: 0 };
      const drafts = (Array.isArray(p.messages) ? p.messages : [p.messages])
        .map((x) => normSpace(x)).filter(Boolean)
        .filter((x) => !/^\[(图片|表情|视频|语音|截图)\]$/.test(x));
      if (!drafts.length) return { action: 'pass', skipped: 'empty', evidence: [], tokens: 0, calls: 0 };
      const shadowOnly = p.shadowOnly === true;
      stats.presendCalls = (Number(stats.presendCalls) || 0) + 1;
      stats.lastAt = nowAt;
      saveStats();
      const hardMs = Math.max(300, Number(cfg.presendHardTimeoutMs) || 2000);
      // review 上线阻塞 #3：多消息逐条判（任一条 revise 就 hold），不再 join 后只看结尾。
      const run = async () => {
        let last = { action: 'pass', skipped: 'no_candidates', evidence: [], tokens: 0, calls: 0 };
        let calls = 0;
        let tokens = 0;
        let costCny = 0;
        for (const draft of drafts.slice(0, 8)) {
          const r = await presendCheckOne({ draft, recentMessages: p.recentMessages, shadowOnly }, nowAt, key, env, cfg, controller.signal);
          calls += Number(r.calls) || 0;
          tokens += Number(r.tokens) || 0;
          costCny += Number(r.costCny) || 0;
          if (r.action === 'revise') return { ...r, calls, tokens, costCny };
          last = r;
        }
        return { ...last, calls, tokens, costCny };
      };
      const raced = await withTimeout(run(), hardMs, () => { try { controller.abort(); } catch {} });
      if (raced && raced.__timeout) {
        try { controller.abort(); } catch {}
        noteSkip('presend', 'timeout', `hardTimeoutMs=${hardMs}`);
        return { action: 'pass', skipped: 'timeout', evidence: [], tokens: 0, calls: 0 };
      }
      const result = raced || { action: 'pass', skipped: 'empty', evidence: [], tokens: 0, calls: 0 };
      const skip = String(result.skipped || '');
      if (skip) {
        const k = skip === 'budget' ? 'budget' : (skip === 'timeout' ? 'timeout' : 'other');
        noteSkip('presend', k, skip);
      }
      return result;
    } catch (error) {
      try { controller.abort(); } catch {}
      noteFailure('presend', String(error?.message || error));
      safeLog(`[语言预取] 发送前核对失败（放行）：${String(error?.message || error).slice(0, 120)}`);
      return { action: 'pass', skipped: 'error', evidence: [], tokens: 0, calls: 0 };
    }
  }

  /**
   * 2026-12-02（管理员拍板）：**行动/表达适配判断**——语言模块的通用判断层。
   *
   * 不只服务「群聊里说了私聊的话」：任何要发出去的东西（说话、以后身体的动作/工具调用），
   * 在执行前都把「环境 + 对象 + 最近上下文 + 打算做的事」交给一次 LLM 判断：
   *   ok     = 合适，照做；
   *   move   = 换个渠道/对象更合适（如改发私聊对主人）；
   *   hold   = 现在不合适（该先问、该换时机/说法）；
   *   refuse = 明显不该做（失礼/越界/泄私），但不涉及安全底线（安全底线另有闸）。
   * 返回 { fit, confidence, why, channel, target }。失败/超时/预算不足一律放行（fail-open）。
   *
   * 通用性：actionKind 目前有 'speak'；以后身体动作传 'act'/'move'/'interact' 等，
   * content 写动作描述、envKey 写环境，同一套判断即可用——这就是「做某件事之前先判断这件事
   * 适不适合用在这里」的底层接口。
   */
  async function preActionFitCheck(p = {}) {
    const cfg = currentConfig();
    try {
      if (!isEnabled()) return { fit: 'ok', skipped: 'disabled' };
      const af = cfg.actionFit || cfg.privacyCheck || {};
      if (af.enabled === false) return { fit: 'ok', skipped: 'disabled' };
      const actionKind = String(p.actionKind || 'speak');
      const key = String(p.key || p.envKey || 'unknown');
      const env = envDescriptorOf(key);
      // 私聊是她和主人之间的默认通道，speak 在私聊里不做额外适配判断；
      // 非 speak 的动作（未来身体/工具）仍可判断（例如在病房里大声播放音乐）。
      if (env.place === 'private' && actionKind === 'speak') return { fit: 'ok', skipped: 'private_default' };
      if (!env.place) return { fit: 'ok', skipped: 'no_env' };
      const content = (Array.isArray(p.messages) ? p.messages : [p.messages])
        .map((x) => normSpace(x)).filter(Boolean)
        .filter((x) => !/^\[(图片|表情|视频|语音|截图|表情包)\]$/.test(x));
      if (!content.length && !p.actionText) return { fit: 'ok', skipped: 'empty' };
      const budget = budgetAvailable('presend');
      if (!budget.ok) return { fit: 'ok', skipped: 'budget' };
      const labelsNow = currentLabels();
      const ownerName = String(labelsNow.owner || '对方');
      const recent = normalizeRecent(p.recentMessages || []).slice(-6)
        .map((m) => `${m.who}：${String(m.text || '').slice(0, 60)}`).join('\n');
      const envDesc = env.place === 'group' ? `群聊（${key.replace(/^group:/, '群 ')}，除主人外还有其他群友在场）` : `环境（${key}）`;
      const want = content.length ? `打算说的话：\n${content.map((d, i) => `${i + 1}. ${d}`).join('\n')}` : `打算做的事：${String(p.actionText || '').slice(0, 300)}`;
      const system = [
        '你是行动/表达适配判断器：判断「她」在给定环境下，打算说的话或做的事是否合适。',
        '只输出 JSON：{"fit":"ok|move|hold|refuse","confidence":0~1,"why":"≤30字","channel":"private|group|","target":""}。',
        '判断顺序（按语义和场合，不是词表）：',
        '1) 对象：这句话/动作是说给谁、做给谁的？当前环境里其他人是不是它的对象？',
        '2) 场合：和当前环境正在聊/正在发生的事有关吗？',
        '3) 内容：是私事、两人之间的事、私聊里的事，还是公众场合能听/能看的？',
        '4) 时机与方式：现在做是否合适？要不要先问、换个说法、等一会儿？',
        '结论：',
        '- 只对某一个人（如主人）才有意义、其他人在场只是旁听 → move，channel=private。',
        '- 对主人个人的关心/私事（吃没吃、睡没睡、累不累、身体心情、约好的事），即使环境里提到主人，也属于只该私下说的话 → move/private；除非当前环境本来就在聊这个话题。',
        '- 时机/说法不对、该先问 → hold。',
        '- 明显失礼、越界、泄露私密、环境根本不该做 → refuse。',
        '- 公众场合正常社交、和当前话题相关 → ok。',
        '- 判断依据不足时给 ok，但上面的情形明确命中时不要放过；不要把「提到了主人」本身当成不合适。',
      ].join('\n');
      const user = `环境：${envDesc}\n最近上下文：\n${recent || '（无）'}\n\n${want}\n\n请判断：这句话/这个动作在当前环境是否合适？如果只该私聊对主人说，就 move 到 private。`;
      const controller = new AbortController();
      const hardMs = Math.max(400, Number(af.timeoutMs) || 1800);
      const raced = await withTimeout(
        callModel({
          system, user,
          preferredModel: String(cfg.presendModel || cfg.model || ''),
          maxTokens: 140,
          timeoutMs: hardMs,
          temperature: 0,
          signal: controller.signal,
        }),
        hardMs,
        () => { try { controller.abort(); } catch {} },
      );
      if (!raced || raced.__timeout) { try { controller.abort(); } catch {} return { fit: 'ok', skipped: 'timeout' }; }
      if (!raced.ok) return { fit: 'ok', skipped: raced.skipped || 'model_error' };
      let parsed = {};
      try {
        parsed = JSON.parse(String(raced.content || '').replace(/^```(?:json)?\s*|```$/g, '').trim());
      } catch {}
      const priced = priceOf({ inputChars: system.length + user.length, outputChars: String(raced.content || '').length, usage: raced.usage });
      noteUsage('presend', { tokens: priced.tokens, costCny: priced.costCny, calls: 1 });
      stats.presendChecks = (Number(stats.presendChecks) || 0) + 1;
      const confidence = Math.max(0, Math.min(1, Number(parsed.confidence) || 0));
      const rawFit = String(parsed.fit || '').toLowerCase();
      const fit = ['ok', 'move', 'hold', 'refuse'].includes(rawFit) ? rawFit : 'ok';
      const hit = fit !== 'ok' && confidence >= Math.max(0.5, Number(af.minConfidence) || 0.75);
      const result = {
        fit: hit ? fit : 'ok',
        confidence,
        why: String(parsed.why || '').slice(0, 60),
        channel: String(parsed.channel || '').slice(0, 20),
        target: String(parsed.target || '').slice(0, 40),
      };
      appendRow({
        v: 1, at: now(), kind: 'presend', key, place: env.place, mode: 'fit',
        action: hit ? 'revise' : 'pass', fit: result.fit, confidence,
        why: result.why, draft: (content[0] || p.actionText || '').slice(0, Number(cfg.log?.maxDraftChars) || 200),
        tokens: priced.tokens, costCny: priced.costCny,
      });
      if (hit) safeLog(`[语言预取] 适配判断 ${result.fit} ${key}：${(content[0] || p.actionText || '').slice(0, 40)}（${result.why}）`);
      return result;
    } catch (error) {
      try { noteFailure('presend', String(error?.message || error)); } catch {}
      return { fit: 'ok', skipped: 'error' };
    }
  }

  /**
   * 目的回合的「日期宽度」补充（结构规则，不含结论句词表）：
   * 模型选出的 3 条如果全是同一天（11-14 的碎片），它就没有覆盖「11-16 之前进展」这种时间宽度。
   * 这里从候选里补 1 条「不同日期、且命中本次实体词」的事实，再交给去重/日期多样性裁到 ≤preferredFacts。
   * 被动路径不补（保持只收旧事实、宁缺毋滥）。
   */
  function augmentDateBreadth(selected = [], candidates = [], focusText = '', { cfg, nowAt } = {}) {
    const cap = Math.max(1, Number(cfg.preferredFacts) || 3);
    if (!selected.length) return selected;
    const entities = extractWordTokens(selected.map((x) => String(x.text || '')).join(' '), { limit: 16 })
      .filter((t) => t.length >= 2 && t.length <= 4)
      .slice(0, 5);
    if (!entities.length) return selected;
    const have = new Set(selected.map((x) => String(x.id || '')));
    const dates = new Set(selected.map((x) => String(x.date || '')));
    const matches = [];
    for (const c of asArray(candidates)) {
      const text = String(c.text || '');
      if (!entities.some((t) => text.includes(t))) continue;
      if (have.has(String(c.id || ''))) continue;
      if (!c.date || !c.text) continue;
      const at = Number(c.at) || Date.parse(`${c.date}T00:00:00+08:00`) || 0;
      if (!at) continue;
      const ageDays = (nowAt - at) / DAY_MS;
      if (ageDays < 1) continue;   // 今天的不补
      matches.push({ ...c, at });
    }
    if (!matches.length) return selected;
    // ① 最新一条「实体旧事实」的日期必须被覆盖（11-16 的中间进展不能被同日碎片挤掉）
    matches.sort((a, b) => b.at - a.at);
    const latest = matches[0];
    let extra = null;
    if (!dates.has(String(latest.date || ''))) extra = latest;
    // ② 日期跨度太窄（<5 天）时，再补离已选日期最近的一条不同日期事实
    if (!extra) {
      const ats = selected.map((x) => Number(x.at) || Date.parse(`${x.date}T00:00:00+08:00`) || 0).filter(Boolean);
      const spanDays = ats.length >= 2 ? Math.abs((Math.max(...ats) - Math.min(...ats)) / DAY_MS) : 0;
      if (spanDays < 5) {
        const latestAt = ats.length ? Math.max(...ats) : nowAt;
        const near = matches
          .filter((c) => !dates.has(String(c.date || '')))
          .sort((a, b) => Math.abs(a.at - latestAt) - Math.abs(b.at - latestAt));
        if (near.length) extra = near[0];
      }
    }
    if (!extra) return selected;
    if (selected.length >= cap) return [...selected.slice(0, cap - 1), extra];
    return [...selected, extra].slice(0, cap);
  }

  /** 只读统计（报告/观测用）。 */
  /** 只读统计（报告/观测用）。 */
  /** 只读统计（报告/观测用）。 */
  /**
   * 图片/截图/语音的 shadow 审计入口（review 上线阻塞 #3）：不硬拦，只记录。
   * 有文字（如图说/配音文本）时走一次 shadow 核对；纯媒体没有可判文本就记一条 media 行。
   */
  async function noteMediaShadow(key, mediaKind = 'media', text = '') {
    try {
      key = String(key || 'unknown');
      const cfg = currentConfig();
      if (!isEnabled() || cfg.presendCheck === false) return { action: 'pass', skipped: 'disabled' };
      const env = envDescriptorOf(key);
      if (!env.place) return { action: 'pass', skipped: 'no_env' };
      const body = normSpace(text).slice(0, 200);
      if (body) {
        const r = await presendFactCheck({ key, messages: [body], shadowOnly: true });
        if (r?.wouldRevise) safeLog(`[语言预取][shadow] ${mediaKind} would_revise：${r.reason || ''}`);
        return r;
      }
      appendRow({
        v: LANGUAGE_PREFETCH_VERSION, at: now(), kind: 'presend', key: sanitizeForLog(key, { maxChars: 60 }),
        place: env.place, mode: 'shadow', action: 'pass', wouldRevise: null,
        mediaKind: String(mediaKind).slice(0, 20), skipped: 'media_no_text',
      });
      stats.presendMediaShadow = (Number(stats.presendMediaShadow) || 0) + 1;
      saveStats();
      return { action: 'pass', skipped: 'media_no_text', mediaKind };
    } catch { return { action: 'pass', skipped: 'error' }; }
  }

  function snapshot() {
    const cfg = currentConfig();
    const ledger = loadLedger();
    return {
      version: LANGUAGE_PREFETCH_VERSION,
      at: new Date(now()).toISOString(),
      enabled: isEnabled(),
      presendMode: effectivePresendMode(cfg),
      config: {
        maxFacts: cfg.maxFacts,
        maxChars: cfg.maxChars,
        onProactive: cfg.onProactive,
        onReply: cfg.onReply,
        group: cfg.group,
        presendCheck: cfg.presendCheck,
        presendMinConfidence: cfg.presendMinConfidence,
        deterministicFallback: cfg.deterministicFallback,
        prefetchTokenCap: cfg.prefetchTokenCap,
        presendTokenCap: cfg.presendTokenCap,
        prefetchTotalTimeoutMs: cfg.prefetchTotalTimeoutMs,
        presendHardTimeoutMs: cfg.presendHardTimeoutMs,
      },
      stats: { ...stats },
      ledger,
      cacheKeys: prefetchCache.size,
    };
  }

  return {
    version: LANGUAGE_PREFETCH_VERSION,
    getConfig: currentConfig,
    isEnabled,
    prefetchForPrompt,
    presendFactCheck,
    preActionFitCheck,
    noteMediaShadow,
    snapshot,
    // 供测试/调试：手动清缓存、读当前配置（只读能力）
    clearCaches() { prefetchCache.clear(); inflight.clear(); replyLast.clear(); reviseAt.clear(); checkCache.clear(); },
    __test: {
      envDescriptorOf,
      isRecordVisibleInEnv,
      scoreRecordForQueries,
      extractTokens,
      readRoomDiary,
      hotRecords,
      visibleRecords,
      searchFullArchive,
      topicCandidates,
      collectCandidates,
      collectFocusCandidates,
      filterCandidatesForReason,
      selectFallbackFacts,
      evidenceCandidatesForDraft,
      evidenceCandidatesForDraftGlobal,
      effectivePresendMode,
      shouldHoldVerdict,
      estimateTokens,
      modelChain,
    },
  };
}

