#!/usr/bin/env node
/**
 * build-corrections-topic.mjs —— 从「被纠正」记录生成/更新她的「我犯过的错」主题页（P2）
 *
 * 背景（2026-12-05，memory-wiki-design.md §4）：
 *   她查 qq_memory_topic 时能读到一个按主题归并的错题本：每条主题带次数/最近日期/一句概述/
 *   evidence id，证据来自经验核心的负向反馈（records.jsonl），日记/房间/叙事里「认错/以后不」
 *   类自述只作旁证。页面对她只读，由脚本每天重建。
 *
 * 归类机制（2026-12-05 审查 P2「写死维度」修复：模型优先 + 词表兜底）：
 *   · 纠正事件（records.jsonl 负向反馈）默认交给一次 flash 批量归类（每批 ≤40 条；
 *     输入只有 situation 摘要 + 候选主题的 label/说明；输出 theme 键 + confidence + reason）。
 *   · 词表（corrections-topic-rules.json）降为「离线模式 / 模型失败兜底」，不再当唯一归类器；
 *     自述旁证仍走词表（只作旁证，不新建主题）。
 *   · 归类结果按事件 id 缓存在 <root>/state/corrections-topic-cache.json：
 *     命中缓存（事件 id + 输入指纹一致）就不再调用模型，重复运行不重复花钱。
 *   · 模型不可用（无 key / 超时 / HTTP 错 / 输出不可解析）/ 超出本次预算时回退词表，
 *     stats.classification 里显式标 degraded + reason，页面照常生成（失败不阻塞）。
 *   · 开关：--model-mode on|off > 环境变量 CORRECTIONS_TOPIC_MODEL=on|off >
 *     config.json 的 correctionsTopic.model.enabled > 默认 on。
 *     模型端点/key 沿用 config.json 的 webSearch 段（和 history-research 同一套）。
 *     预算可用 CORRECTIONS_TOPIC_MODEL_BUDGET 或 config.correctionsTopic.model.budgetCny 覆盖。
 *
 * 数据源（全部只读；不碰 records、日记、房间、记忆卡）：
 *   1) <root>/state/experience/records.jsonl
 *      outcome.feedback 负向（valence<0 或 type=corrected/negative）或 (direct && valence<0)
 *      → 「被纠正」事件；取 id / situation（截断）/ env.key / at。
 *   2) 日记 30 天、房间 14 天、叙事 30 天里含「被点/认错/记下/以后不/别再」等线索词的段落。
 *      （线索词只用于找候选；归类统一走 corrections-topic-rules.json 的规则。）
 *   3) 可选：character-pm/watchlist.md —— 只用来把主题标到 #N 已知顽固问题，不做归类。
 *
 * 产出（只写这三类，别的一概不写）：
 *   · <memory>/topics/我犯过的错.md           OKF 风格主题页（frontmatter + 按主题归并，≤4000 字）
 *   · <memory>/topics/_index.md               追加/更新一行「- **我犯过的错**（N 条，最近 D）：…」
 *   · <root>/state/corrections-topic-cache.json 模型归类缓存（按事件 id；只存主题键/置信度/理由）
 *   · <root>/state/backups/corrections-topic-<ts>/   改前备份（页面 + _index）
 *   · 可选 --stats-out 写出统计 JSON（默认不写；早检 wrapper 会写到 state/corrections-topic-last.json）
 *
 * 角色路径（2026-12-05 审查 P1：不再写死 char-example）：
 *   memory 目录按 --memory-dir > 环境变量 SURFCORE_CHARACTER_MEMORY >
 *   ~/.dsh/surfcore/characters/current.json 的 dir/memory 解析（参考 build-history-index.mjs）；
 *   都失败才回退旧路径 ~/.dsh/surfcore/characters/char-example/memory 并打 warning。
 *   DSH_HOME 环境变量可改 ~/.dsh 根（测试用）。
 *
 * 兼容性（2026-12-05 核对 src/memory-topics.js）：
 *   · qq_memory_topics → listTopics() 是「扫 topics 目录里的 .md 文件」，不读 _index.md；
 *     它把以 `- ` 开头的行数当「条数」、把第一条 `- ` 行 `slice(2,12)` 当「最近日期」。
 *     所以本页第一条 `- ` 必须是 `- YYYY-MM-DD …`，其余概述行用 `*`，避免把日期读坏。
 *   · bridge 每天记忆整理（05:30 后）会 rebuildTopics() 重写 _index.md/_index-group.md，
 *     本页不在它的 REBUILD_TOPICS 里，索引行可能被它冲掉；本脚本每天重跑会把行补回来。
 *     因此 _index.md 只「追加/更新一行」，绝不重写别的行；_index-group.md 不碰（本页混有私聊样本）。
 *
 * 用法：
 *   node scripts/build-corrections-topic.mjs                 # 实际生成（先备份，原子写）
 *   node scripts/build-corrections-topic.mjs --dry-run       # 只算不写（模型调用结果也不写缓存）
 *   node scripts/build-corrections-topic.mjs --json          # stdout 输出统计 JSON
 *   node scripts/build-corrections-topic.mjs --model-mode off # 强制离线词表模式
 *   node scripts/build-corrections-topic.mjs --max-chars 3000
 *   node scripts/build-corrections-topic.mjs --root /tmp/x --memory-dir /tmp/m --records /tmp/r.jsonl
 *
 * 参数：--root --records --memory-dir --diary-dir --room-dir --narrative --rules --watchlist
 *       --max-chars --json --dry-run --stats-out --no-index --no-self --help
 *       --model-mode on|off --model-budget CNY
 *
 * 环境变量：CORRECTIONS_TOPIC_MODEL=on|off（开关）、CORRECTIONS_TOPIC_MODEL_BUDGET（预算）、
 *   CORRECTIONS_TOPIC_CACHE（缓存文件路径，测试用）、DSH_HOME（~/.dsh 根，测试用）。
 *   （模型 key/baseURL/model 沿用 config.json 的 webSearch 段，与 history-research 一致。）
 *
 * 退出码：0 = 正常（没有记录也算正常；模型失败也降级不阻塞）；1 = 预期外错误（早检 wrapper 会吞掉，不阻塞）。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh');
const ROOT_DEFAULT = process.env.SURFCORE_DIR || path.join(HOME, 'SurfCore');
const LEGACY_MEMORY_DIR = path.join(DSH_HOME, 'surfcore', 'characters', 'char-example', 'memory');
const CHARACTERS_DIR = path.join(DSH_HOME, 'surfcore', 'characters');
const CURRENT_CHARACTER_FILE = path.join(CHARACTERS_DIR, 'current.json');
// 可选：--watchlist 或环境变量 SURFCORE_WATCHLIST 指定一个 watchlist.md；不配就跳过交叉引用。
const PM_WATCHLIST_DEFAULT = process.env.SURFCORE_WATCHLIST || '';

const PAGE_NAME = '我犯过的错';
const DEFAULT_MAX_CHARS = 4000;
const TZ_OFFSET_MS = 8 * 3600 * 1000; // Asia/Shanghai，无夏令时；和桥接的本地日口径一致
const PLACEHOLDER_RE = /\[(?:图片|表情|视频|语音|音乐|文件|转发[^\]]*)\]/g;

// ── 小工具 ────────────────────────────────────────────────────────────────
function charLen(s) { return Array.from(String(s ?? '')).length; }

function truncateChars(s, max) {
  const arr = Array.from(String(s ?? ''));
  if (arr.length <= max) return arr.join('');
  return `${arr.slice(0, Math.max(1, max - 1)).join('')}…`;
}

function sha1hex(s) { return crypto.createHash('sha1').update(String(s)).digest('hex'); }

function localDay(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  return new Date(n + TZ_OFFSET_MS).toISOString().slice(0, 10);
}

function todayKey() { return localDay(Date.now()); }

function localStamp(now = Date.now()) {
  // 备份目录名：20261205-031500（本地时间，好认）
  const d = new Date(now + TZ_OFFSET_MS);
  return d.toISOString().replace(/[-:T]/g, '').slice(0, 14); // YYYYMMDDHHmmss
}

function cutOffDay(days, now = Date.now()) {
  return localDay(now - Number(days || 0) * 86400000);
}

function readTextSafe(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } }

function firstExistingDir(cands) {
  for (const d of cands) {
    if (!d) continue;
    try { if (fs.statSync(d).isDirectory()) return d; } catch {}
  }
  return null;
}

// ── 角色 memory 目录解析（P1：不写死 char-example）───────────────────────
// 顺序：--memory-dir > SURFCORE_CHARACTER_MEMORY > current.json 的 dir/memory > 旧路径（warning）。
function memoryDirFromCurrentCharacter() {
  const cur = readJsonSafe(CURRENT_CHARACTER_FILE);
  const dir = String(cur?.dir || '').trim();
  if (!dir) return null;
  try { if (!fs.statSync(dir).isDirectory()) return null; } catch { return null; }
  return path.join(dir, 'memory');
}

function resolveMemoryDir(explicit, warnings) {
  if (explicit) return { dir: explicit, source: 'arg' };
  const envDir = String(process.env.SURFCORE_CHARACTER_MEMORY || '').trim();
  if (envDir) return { dir: envDir, source: 'env' };
  const fromChar = memoryDirFromCurrentCharacter();
  if (fromChar) return { dir: fromChar, source: 'current.json' };
  warnings.push(`读不到当前角色（${CURRENT_CHARACTER_FILE}），回退旧路径 ${LEGACY_MEMORY_DIR}；换角色后请检查 current.json`);
  return { dir: LEGACY_MEMORY_DIR, source: 'fallback' };
}

function escapeRe(s) { return String(s ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

function readJsonSafe(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

// ── 参数 ──────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const opts = {
    root: ROOT_DEFAULT,
    records: null,
    memoryDir: null, // 解析见 resolveMemoryDir()：--memory-dir > env > current.json > 旧路径
    diaryDir: null,
    roomDir: null,
    narrative: null,
    rules: path.join(HERE, 'corrections-topic-rules.json'),
    watchlist: PM_WATCHLIST_DEFAULT,
    maxChars: DEFAULT_MAX_CHARS,
    modelMode: null, // on|off；null = 读环境变量/config，默认 on
    modelBudget: null, // 本次建模预算（元）
    json: false,
    dryRun: false,
    statsOut: null,
    noIndex: false,
    indexOnly: false, // 只恢复/更新 _index.md 的本页那一行（bridge 主题重建后调用；不跑模型）
    noSelf: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const take = () => (argv[i + 1] !== undefined && !String(argv[i + 1]).startsWith('--') ? argv[++i] : null);
    const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--no-index') opts.noIndex = true;
    else if (a === '--index-only') opts.indexOnly = true;
    else if (a === '--no-self') opts.noSelf = true;
    else if (a === '--root') opts.root = take() || opts.root;
    else if (a === '--records') opts.records = take();
    else if (a === '--memory-dir') opts.memoryDir = take() || opts.memoryDir;
    else if (a === '--diary-dir') opts.diaryDir = take();
    else if (a === '--room-dir') opts.roomDir = take();
    else if (a === '--narrative') opts.narrative = take();
    else if (a === '--rules') opts.rules = take() || opts.rules;
    else if (a === '--watchlist') opts.watchlist = take();
    else if (a === '--stats-out') opts.statsOut = take();
    else if (a === '--max-chars') { const n = num(take()); if (n && n >= 400) opts.maxChars = Math.floor(n); }
    else if (a === '--model-mode') {
      const v = String(take() || '').toLowerCase();
      if (v === 'on' || v === 'off') opts.modelMode = v;
      else throw new Error('--model-mode 只接受 on|off');
    } else if (a === '--model-budget') { const n = num(take()); if (n && n > 0) opts.modelBudget = n; }
    else if (a.startsWith('--root=')) opts.root = a.slice(7);
    else if (a.startsWith('--records=')) opts.records = a.slice(10);
    else if (a.startsWith('--memory-dir=')) opts.memoryDir = a.slice(13);
    else if (a.startsWith('--rules=')) opts.rules = a.slice(8);
    else if (a.startsWith('--max-chars=')) { const n = num(a.slice(12)); if (n && n >= 400) opts.maxChars = Math.floor(n); }
    else if (a.startsWith('--model-mode=')) {
      const v = a.slice(13).toLowerCase();
      if (v === 'on' || v === 'off') opts.modelMode = v;
      else throw new Error('--model-mode 只接受 on|off');
    } else if (a.startsWith('--model-budget=')) { const n = num(a.slice(15)); if (n && n > 0) opts.modelBudget = n; }
    else if (a.startsWith('--stats-out=')) opts.statsOut = a.slice(12);
    else throw new Error(`未知参数：${a}（--help 看用法）`);
  }
  return opts;
}

// ── 规则 ──────────────────────────────────────────────────────────────────
function loadRules(file) {
  const raw = readJsonSafe(file);
  if (!raw || !Array.isArray(raw.themes)) throw new Error(`规则文件不可用：${file}`);
  const themes = raw.themes.map((t, idx) => {
    const patterns = Array.isArray(t.patterns) ? t.patterns.filter((p) => typeof p === 'string' && p) : [];
    if (!t.id || !t.label || !patterns.length) throw new Error(`规则 #${idx} 缺 id/label/patterns：${JSON.stringify(t).slice(0, 120)}`);
    let regexes;
    try { regexes = patterns.map((p) => new RegExp(p, 'gi')); } catch (e) { throw new Error(`规则 ${t.id} 的正则无效：${e.message}`); }
    return {
      id: String(t.id),
      label: String(t.label),
      gist: String(t.gist || ''),
      weight: Number.isFinite(Number(t.weight)) && Number(t.weight) > 0 ? Number(t.weight) : 1,
      watchlist: Array.isArray(t.watchlist) ? t.watchlist.map(Number).filter(Number.isFinite) : [],
      patterns,
      regexes,
      order: idx,
    };
  });
  const fallback = {
    mocked: { label: '群聊调侃（低置信）', gist: '', ...(raw.fallback?.mocked || {}) },
    other: { label: '其他被纠正（未归类）', gist: '', ...(raw.fallback?.other || {}) },
  };
  const selfNarrative = {
    diaryDays: Number(raw.selfNarrative?.diaryDays) > 0 ? Number(raw.selfNarrative.diaryDays) : 30,
    roomDays: Number(raw.selfNarrative?.roomDays) > 0 ? Number(raw.selfNarrative.roomDays) : 14,
    narrativeDays: Number(raw.selfNarrative?.narrativeDays) > 0 ? Number(raw.selfNarrative.narrativeDays) : 30,
    maxPerTheme: Number(raw.selfNarrative?.maxPerTheme) > 0 ? Number(raw.selfNarrative.maxPerTheme) : 2,
    maxTotal: Number(raw.selfNarrative?.maxTotal) > 0 ? Number(raw.selfNarrative.maxTotal) : 20,
    cues: Array.isArray(raw.selfNarrative?.cues) ? raw.selfNarrative.cues.map(String).filter(Boolean) : ['被点', '认错', '以后不', '别再'],
  };
  return { version: raw.version || 1, updatedAt: raw.updatedAt || '', themes, fallback, selfNarrative, file };
}

function scoreThemes(text, themes) {
  const body = String(text || '');
  if (!body.trim()) return null;
  let best = null;
  let bestScore = 0;
  for (const t of themes) {
    let hits = 0;
    for (const re of t.regexes) {
      const m = body.match(re);
      if (m) hits += m.length;
    }
    const score = hits * t.weight;
    if (score > bestScore) { bestScore = score; best = t; }
  }
  if (!best) return null;
  return { id: best.id, label: best.label, gist: best.gist, order: best.order, score: bestScore };
}

// ── 归类：模型优先 + 词表兜底（2026-12-05 P2 机制级修复）──────────────────
//
// 管理员开发原则：能结构/语义判断的别写关键词。词表从「唯一归类器」降为「离线/兜底」；
// 纠正事件默认由一次 flash 批量归类（每批 ≤40 条，输入只有 situation 摘要 + 候选主题
// label/说明；输出 theme 键 + confidence + reason）。结果按事件 id 缓存在
// <root>/state/corrections-topic-cache.json，重复运行不重复花钱（每日新增 ≤100 条时
// 成本估算 ≤¥0.02，见预算检查）。模型无 key / 超时 / HTTP 错 / 输出不可解析 / 超预算时
// 回退词表，stats.classification 显式标 degraded + reason，不阻塞页面生成。
//
// 开关：--model-mode on|off > CORRECTIONS_TOPIC_MODEL=on|off >
//       config.json correctionsTopic.model.enabled（或 correctionsTopic.enabled）> 默认 on。
// 模型端点/key：沿用 config.json webSearch 段（与 history-research 共用一套，不另写死）。
// 预算：--model-budget / CORRECTIONS_TOPIC_MODEL_BUDGET / config.correctionsTopic.model.budgetCny
//       / 默认 0.02 元（本次运行的新归类花费上限；估价公式见 estimateCallCost）。

const CACHE_VERSION = 1;
const CACHE_MAX_ENTRIES = 5000;
const CLASSIFY_BATCH_MAX = 40;
const CLASSIFY_MAX_TOKENS = 2000;
const CLASSIFY_TIMEOUT_MS = 30000;
const CLASSIFY_BUDGET_DEFAULT = 0.02;

const CLASSIFY_SYSTEM = [
  '你是「被纠正事件」归类器。用户给一批事件摘要和候选主题。',
  '任务：给每条事件从候选主题里选一个最贴切的主题键；都不贴切时 theme 用 "other"。',
  '规则：',
  '1. 只依据事件摘要和主题说明判断，不要补充摘要里没有的信息。',
  '2. 每条事件都必须给一个 theme，不能留空。',
  '3. confidence 是 0~1 的小数；reason 不超过 16 个汉字。',
  '4. 只输出 JSON，不要输出其他文字：{"results":[{"id":"事件id","theme":"主题键","confidence":0.9,"reason":"…"}]}',
].join('\n');

function clampNumber(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

// ── 模型调用（OpenAI 兼容 /chat/completions）─────────────────────────────
// 与 scripts/history-research.mjs 的模型调用口径保持一致（同 config.json 的 webSearch 段、
// thinking disabled、JSON 输出、错误里不带 key/baseURL），但本脚本保持自包含：不 import
// P1 研究脚本，避免它的改动/实验特性告警影响每日「我犯过的错」主题页生成。
const MODEL_DEFAULT_BASE_URL = 'https://api.deepseek.com';
const MODEL_DEFAULT_MODEL = 'deepseek-v4-flash';
const MODEL_DEFAULT_API_KEY_ENV = 'DEEPSEEK_API_KEY';
const MODEL_PRICE = { inputPerM: 1, outputPerM: 2 }; // 元 / 百万 token（config webSearch.pricing 默认值）

function loadModelConfig(root) {
  let file = {};
  try { file = readJsonSafe(path.join(root, 'config.json')) || {}; } catch { file = {}; }
  const raw = file?.webSearch && typeof file.webSearch === 'object' ? file.webSearch : {};
  const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '';
  const apiKeyEnv = typeof raw.apiKeyEnv === 'string' && raw.apiKeyEnv.trim() ? raw.apiKeyEnv.trim() : MODEL_DEFAULT_API_KEY_ENV;
  const baseURL = (typeof raw.baseURL === 'string' && raw.baseURL.trim()) || MODEL_DEFAULT_BASE_URL;
  const model = (typeof raw.model === 'string' && raw.model.trim()) || MODEL_DEFAULT_MODEL;
  return {
    apiKey,
    apiKeyEnv,
    baseURL: String(baseURL).trim().replace(/\/+$/, ''),
    model,
    requestTimeoutMs: Number(raw.timeoutMs) > 0 ? Number(raw.timeoutMs) : CLASSIFY_TIMEOUT_MS,
  };
}

/** key 解析顺序：config webSearch.apiKey → env(apiKeyEnv) → env(DEEPSEEK_API_KEY)。 */
function resolveApiKey(config = {}) {
  const literal = String(config.apiKey || '').trim();
  if (literal) return { key: literal, source: 'config' };
  const envName = String(config.apiKeyEnv || MODEL_DEFAULT_API_KEY_ENV).trim() || MODEL_DEFAULT_API_KEY_ENV;
  const fromPrimary = String(process.env[envName] ?? '').trim();
  if (fromPrimary) return { key: fromPrimary, source: 'env' };
  const fromDefault = String(process.env[MODEL_DEFAULT_API_KEY_ENV] ?? '').trim();
  if (fromDefault) return { key: fromDefault, source: 'env' };
  return { key: '', source: 'none' };
}

function extractMessageText(data) {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('').trim();
  }
  return '';
}

/** 从模型输出里抠 JSON（允许 ```json 围栏或前后废话）。 */
function extractJsonObject(text) {
  const s = String(text || '');
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first < 0 || last <= first) return null;
  try { return JSON.parse(s.slice(first, last + 1)); } catch { return null; }
}

/** 真实模型调用器。错误信息只给 error 码，绝不带 key/baseURL。 */
function createModelCaller({ root, fetchImpl = globalThis.fetch } = {}) {
  const config = loadModelConfig(root);
  const apiKeyInfo = resolveApiKey(config);
  return async function callModel(args = {}) {
    if (!apiKeyInfo.key) {
      return { ok: false, skipped: 'no_key', error: 'no_api_key', content: '', usage: null, ms: 0 };
    }
    const timeoutMs = Math.max(500, Math.min(Number(args.timeoutMs) || config.requestTimeoutMs, 120000));
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch {} }, timeoutMs);
    timer.unref?.();
    const body = {
      model: config.model,
      messages: [
        { role: 'system', content: String(args.system || '') },
        { role: 'user', content: String(args.user || '') },
      ],
      temperature: 0,
      max_tokens: Math.max(32, Number(args.maxTokens) || 1200),
      stream: false,
      thinking: { type: 'disabled' },
    };
    if (args.json === true) body.response_format = { type: 'json_object' };
    try {
      const resp = await fetchImpl(`${config.baseURL}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKeyInfo.key}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const status = Number(resp?.status) || 0;
      if (!resp || resp.ok === false) {
        try { await resp.text(); } catch {} // 丢弃响应体，避免把服务端信息带回日志
        return { ok: false, error: `http_${status}`, content: '', usage: null, ms: Date.now() - started };
      }
      const data = await resp.json();
      const content = extractMessageText(data);
      return { ok: Boolean(content.trim()), content, usage: data?.usage || null, model: String(data?.model || config.model), ms: Date.now() - started };
    } catch (error) {
      const message = String(error?.message || error).slice(0, 120);
      const aborted = error?.name === 'AbortError' || /abort|timeout/i.test(message);
      return { ok: false, error: aborted ? 'timeout' : 'request_failed', content: '', usage: null, ms: Date.now() - started };
    } finally {
      clearTimeout(timer);
    }
  };
}

/** 读开关/预算/缓存路径/定价；模型 key/baseURL/model 由 loadModelConfig() 解析。 */
function loadClassificationSettings(opts, warnings) {
  const configPath = path.join(opts.root, 'config.json');
  const file = readJsonSafe(configPath) || {};
  const ctRaw = file?.correctionsTopic && typeof file.correctionsTopic === 'object' ? file.correctionsTopic : {};
  const modelRaw = ctRaw.model && typeof ctRaw.model === 'object' ? ctRaw.model : {};
  const modelCfg = loadModelConfig(opts.root);
  const keyInfo = resolveApiKey(modelCfg);

  let enabled;
  let switchSource = 'default';
  if (opts.modelMode === 'on' || opts.modelMode === 'off') {
    enabled = opts.modelMode === 'on';
    switchSource = 'arg';
  } else {
    const envMode = String(process.env.CORRECTIONS_TOPIC_MODEL || '').trim().toLowerCase();
    if (envMode) {
      if (['off', '0', 'false', 'no', 'disabled'].includes(envMode)) { enabled = false; switchSource = 'env'; }
      else if (['on', '1', 'true', 'yes', 'auto'].includes(envMode)) { enabled = true; switchSource = 'env'; }
      else warnings.push(`CORRECTIONS_TOPIC_MODEL=${envMode} 不认识（只认 on|off），按默认处理`);
    }
    if (enabled === undefined) {
      if (typeof modelRaw.enabled === 'boolean') { enabled = modelRaw.enabled; switchSource = 'config'; }
      else if (typeof ctRaw.enabled === 'boolean') { enabled = ctRaw.enabled; switchSource = 'config'; }
      else { enabled = true; switchSource = 'default'; }
    }
  }

  const pricing = {
    inputPerM: Number(modelRaw?.pricing?.inputPerM ?? file?.webSearch?.pricing?.inputPerM ?? MODEL_PRICE.inputPerM) || MODEL_PRICE.inputPerM,
    outputPerM: Number(modelRaw?.pricing?.outputPerM ?? file?.webSearch?.pricing?.outputPerM ?? MODEL_PRICE.outputPerM) || MODEL_PRICE.outputPerM,
  };
  const envBudget = Number(process.env.CORRECTIONS_TOPIC_MODEL_BUDGET);
  const budgetRaw = opts.modelBudget ?? (Number.isFinite(envBudget) && envBudget > 0 ? envBudget : null)
    ?? modelRaw.budgetCny ?? ctRaw.modelBudgetCny;
  const budgetCny = clampNumber(budgetRaw, 0.0001, 5, CLASSIFY_BUDGET_DEFAULT);
  const envCache = String(process.env.CORRECTIONS_TOPIC_CACHE || '').trim();
  const cacheRaw = envCache || modelRaw.cachePath || ctRaw.cachePath || path.join(opts.root, 'state', 'corrections-topic-cache.json');
  const cachePath = path.isAbsolute(cacheRaw) ? cacheRaw : path.join(opts.root, cacheRaw);
  return {
    root: opts.root,
    configPath,
    enabled: enabled !== false,
    switchSource,
    keyPresent: Boolean(keyInfo.key),
    keySource: keyInfo.source,
    model: modelCfg.model,
    batchSize: clampInt(modelRaw.batchSize ?? ctRaw.batchSize, 1, CLASSIFY_BATCH_MAX, CLASSIFY_BATCH_MAX),
    timeoutMs: clampInt(modelRaw.timeoutMs ?? ctRaw.timeoutMs, 1000, 120000, CLASSIFY_TIMEOUT_MS),
    budgetCny,
    pricing,
    cachePath,
  };
}

function themesFingerprint(themes) {
  return sha1hex(JSON.stringify(themes.map((t) => [t.id, t.label, t.gist]))).slice(0, 16);
}

function loadClassifyCache(file, themes, warnings) {
  const cache = { path: file, existed: false, invalidated: false, entries: new Map() };
  const raw = readJsonSafe(file);
  if (!raw || typeof raw !== 'object') return cache;
  cache.existed = true;
  if (raw.version !== CACHE_VERSION) {
    cache.invalidated = true;
    warnings.push(`归类缓存版本不符（${raw.version}），已作废重建`);
    return cache;
  }
  const fp = themesFingerprint(themes);
  if (raw.themesHash && raw.themesHash !== fp) {
    cache.invalidated = true;
    warnings.push('归类缓存的主题指纹变了（corrections-topic-rules.json 改过），已作废重建');
    return cache;
  }
  const entries = raw.entries && typeof raw.entries === 'object' ? raw.entries : {};
  for (const [id, e] of Object.entries(entries)) {
    if (!e || typeof e !== 'object') continue;
    if (typeof e.themeId !== 'string' || typeof e.inputHash !== 'string') continue;
    cache.entries.set(String(id), {
      inputHash: String(e.inputHash),
      themeId: String(e.themeId),
      confidence: Number.isFinite(Number(e.confidence)) ? Number(e.confidence) : null,
      reason: truncateChars(e.reason || '', 40),
      at: Number(e.at) || 0,
    });
  }
  return cache;
}

function saveClassifyCache(file, { themes, entries, model }) {
  const sorted = [...entries.entries()]
    .sort((a, b) => (Number(b[1]?.at) || 0) - (Number(a[1]?.at) || 0))
    .slice(0, CACHE_MAX_ENTRIES);
  const out = {
    version: CACHE_VERSION,
    updatedAt: new Date().toISOString(),
    themesHash: themesFingerprint(themes),
    model,
    entries: Object.fromEntries(sorted),
  };
  writeAtomic(file, JSON.stringify(out, null, 2) + '\n');
  try { fs.chmodSync(file, 0o600); } catch {}
  return sorted.length;
}

function themeDefOf(themeId, rules) {
  if (themeId === '__mocked__') return { label: rules.fallback.mocked.label, fallbackKind: 'mocked' };
  if (themeId === '__other__') return { label: rules.fallback.other.label, fallbackKind: 'other' };
  const t = rules.themes.find((x) => x.id === themeId);
  if (!t) return null;
  return { label: t.label, fallbackKind: '' };
}

function applyEventTheme(event, themeId, rules, source, confidence = null) {
  const def = themeDefOf(themeId, rules);
  if (!def) return false;
  event.themeId = themeId;
  event.themeLabel = def.label;
  event.fallbackKind = def.fallbackKind;
  event.themeSource = source;
  event.themeConfidence = Number.isFinite(Number(confidence)) ? Number(confidence) : null;
  return true;
}

/** 模型输出的 theme 键 → 内部主题 id；容忍输出 label 或 other/mocked 别名。 */
function normalizeThemeKey(raw, rules) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const low = s.toLowerCase();
  if (low === 'other' || low === '__other__') return '__other__';
  if (low === 'mocked' || low === '__mocked__') return '__mocked__';
  const direct = rules.themes.find((t) => t.id === s);
  if (direct) return direct.id;
  const byLabel = rules.themes.find((t) => t.label === s || t.label.toLowerCase() === low);
  return byLabel ? byLabel.id : null;
}

/**
 * 预算估价（比实际略高，防超支但别把 100 条/天的正常量卡掉）：
 *   · 输入按 1.5 字符 = 1 token（中文实际约 1.7~2 字符/token）；
 *   · 输出按每条结果 36 token（实测 100 条约 3157 completion token ≈ 32/条）。
 * 实测（2026-12-05 真实数据 100 条/3 批）：prompt 4174 + completion 3157 token ≈ ¥0.0105，
 * 本估算约 ¥0.0143，仍高于实际，且 100 条/天默认预算 ¥0.02 内能一次跑完。
 */
function estimateTokensForText(text) { return Math.max(1, Math.ceil(charLen(text) / 1.5)); }

function estimateCallCost(pricing, inputText, batchSize) {
  const inTok = estimateTokensForText(inputText);
  const outTok = batchSize * 36;
  return (inTok / 1e6) * pricing.inputPerM + (outTok / 1e6) * pricing.outputPerM;
}

function usageCost(usage, pricing) {
  const pt = Number(usage?.prompt_tokens ?? usage?.input_tokens);
  const ct = Number(usage?.completion_tokens ?? usage?.output_tokens);
  if (!Number.isFinite(pt) && !Number.isFinite(ct)) return null;
  const prompt = Number.isFinite(pt) ? pt : 0;
  const completion = Number.isFinite(ct) ? ct : 0;
  return (prompt / 1e6) * pricing.inputPerM + (completion / 1e6) * pricing.outputPerM;
}

/**
 * 对纠正事件归类：缓存命中 → 模型批量 → 词表兜底 → mocked/other 兜底。
 * 返回 { stats, cache, dirty }；cache.dirty 表示需要写缓存文件。
 */
async function classifyCorrectionEvents({ events, rules, settings, warnings }) {
  const total = events.length;
  const stats = {
    enabled: settings.enabled,
    switchSource: settings.switchSource,
    mode: settings.enabled ? 'model' : 'offline',
    degraded: false,
    reason: '',
    model: settings.model,
    keySource: settings.keySource,
    cachePath: settings.cachePath,
    cacheEntries: 0,
    cacheHits: 0,
    cacheInvalidated: false,
    calls: 0,
    batches: 0,
    modelEvents: 0,
    modelFallbackEvents: 0,
    wordlistEvents: 0,
    staticFallbackEvents: 0,
    unclassifiedEvents: 0,
    mockedEvents: 0,
    modelRatio: 0,
    unclassifiedRate: 0,
    costCny: 0,
    budgetCny: settings.budgetCny,
    budgetStopped: false,
    avgConfidence: null,
    invalidResponses: 0,
    usage: { prompt_tokens: 0, completion_tokens: 0 },
  };
  const confidences = [];
  const cache = loadClassifyCache(settings.cachePath, rules.themes, warnings);
  stats.cacheEntries = cache.entries.size;
  stats.cacheInvalidated = cache.invalidated;
  let dirty = cache.invalidated && settings.enabled;

  // ① 缓存命中（事件 id + 输入指纹一致才复用；显式关闭模型时不复用——离线模式=纯词表）
  const pending = [];
  for (const e of events) {
    if (settings.enabled) {
      const inputHash = sha1hex(e.matchText || '');
      const hit = cache.entries.get(e.id);
      if (hit && hit.inputHash === inputHash) {
        const themeId = normalizeThemeKey(hit.themeId, rules);
        if (themeId && applyEventTheme(e, themeId, rules, 'model', hit.confidence)) {
          stats.cacheHits += 1;
          if (Number.isFinite(e.themeConfidence)) confidences.push(e.themeConfidence);
          continue;
        }
      }
    }
    pending.push(e);
  }

  // ② 模型批量归类（只处理缓存未命中的事件；失败/超预算就停，交给 ③）
  if (settings.enabled && pending.length && !settings.keyPresent) {
    stats.degraded = true;
    stats.reason = 'no_key';
    warnings.push('归类模型未配置 key（config.json webSearch.apiKey / DEEPSEEK_API_KEY），本次降级为词表离线模式');
  } else if (settings.enabled && pending.length) {
    const callModel = createModelCaller({ root: settings.root });
    const themesForPrompt = rules.themes.map((t) => ({ id: t.id, label: t.label, gist: truncateChars(t.gist, 40) }));
    let spent = 0;
    for (let start = 0; start < pending.length; start += settings.batchSize) {
      const batch = pending.slice(start, start + settings.batchSize);
      const user = JSON.stringify({
        themes: themesForPrompt,
        events: batch.map((e) => ({ id: e.id, situation: truncateChars(e.situation || e.display || '', 80) })),
      });
      const est = estimateCallCost(settings.pricing, `${CLASSIFY_SYSTEM}\n${user}`, batch.length);
      if (spent + est > settings.budgetCny) {
        stats.budgetStopped = true;
        warnings.push(`本次模型归类预算 ¥${settings.budgetCny} 不够（已花约 ¥${spent.toFixed(4)}），剩余 ${pending.length - start} 条回退词表，下次运行继续`);
        break;
      }
      stats.calls += 1;
      stats.batches += 1;
      const call = await callModel({
        system: CLASSIFY_SYSTEM,
        user,
        maxTokens: Math.min(CLASSIFY_MAX_TOKENS, 200 + batch.length * 40),
        timeoutMs: settings.timeoutMs,
        json: true,
      });
      if (!call || call.ok === false) {
        stats.degraded = true;
        stats.reason = call?.error || call?.skipped || 'model_failed';
        warnings.push(`模型归类失败（${stats.reason}），剩余 ${pending.length - start} 条回退词表`);
        break;
      }
      const callCost = usageCost(call.usage, settings.pricing);
      stats.costCny += Number.isFinite(callCost) ? callCost : est;
      spent += Number.isFinite(callCost) ? callCost : est;
      const inTok = Number(call.usage?.prompt_tokens);
      const outTok = Number(call.usage?.completion_tokens);
      if (Number.isFinite(inTok)) stats.usage.prompt_tokens += inTok;
      if (Number.isFinite(outTok)) stats.usage.completion_tokens += outTok;

      const parsed = extractJsonObject(call.content);
      const results = parsed && Array.isArray(parsed.results) ? parsed.results : null;
      if (!results) {
        stats.degraded = true;
        stats.reason = 'bad_output';
        stats.invalidResponses += 1;
        warnings.push('模型归类输出不是合法 JSON（或没有 results 数组），本批回退词表');
        break;
      }
      const byId = new Map();
      for (const r of results) {
        if (r && typeof r === 'object' && r.id !== null && r.id !== undefined) byId.set(String(r.id), r);
      }
      let matched = 0;
      for (const e of batch) {
        if (e.themeId) continue;
        const r = byId.get(e.id);
        if (!r) continue;
        let themeId = normalizeThemeKey(r.theme, rules);
        if (!themeId) continue;
        if (themeId === '__other__' && e.fbType === 'mocked') themeId = '__mocked__';
        const confRaw = Number(r.confidence);
        const confidence = Number.isFinite(confRaw) ? Math.max(0, Math.min(1, confRaw)) : null;
        if (!applyEventTheme(e, themeId, rules, 'model', confidence)) continue;
        cache.entries.set(e.id, {
          inputHash: sha1hex(e.matchText || ''),
          themeId,
          confidence,
          reason: truncateChars(r.reason || '', 40),
          at: Date.now(),
        });
        dirty = true;
        matched += 1;
        if (Number.isFinite(confidence)) confidences.push(confidence);
      }
      if (matched === 0) {
        stats.invalidResponses += 1;
        warnings.push(`模型返回 ${results.length} 条结果但没匹配上本批事件 id，本批回退词表`);
      }
    }
  }

  // ③ 词表兜底（离线模式 / 模型不可用 / 模型漏掉的事件）
  for (const e of events) {
    if (e.themeId) continue;
    if (e.wordlistMatch) applyEventTheme(e, e.wordlistMatch.id, rules, 'wordlist', null);
    else applyEventTheme(e, e.fbType === 'mocked' ? '__mocked__' : '__other__', rules, 'fallback', null);
  }

  // ④ 统计（来源与结果分开：模型/词表/静态兜底是来源；兜底主题才是「未归类」）
  for (const e of events) {
    if (e.themeSource === 'model') stats.modelEvents += 1;
    else if (e.themeSource === 'wordlist') stats.wordlistEvents += 1;
    else stats.staticFallbackEvents += 1;
    if (e.themeId === '__other__' || e.themeId === '__mocked__') {
      if (e.themeSource === 'model') stats.modelFallbackEvents += 1;
    }
    if (e.themeId === '__other__') stats.unclassifiedEvents += 1;
    else if (e.themeId === '__mocked__') stats.mockedEvents += 1;
  }
  stats.modelRatio = total ? Number((stats.modelEvents / total).toFixed(4)) : 0;
  stats.unclassifiedRate = total ? Number((stats.unclassifiedEvents / total).toFixed(4)) : 0;
  stats.avgConfidence = confidences.length
    ? Number((confidences.reduce((a, b) => a + b, 0) / confidences.length).toFixed(3))
    : null;
  stats.cacheEntries = cache.entries.size;
  if (!stats.enabled) {
    stats.mode = 'offline';
    stats.reason = 'disabled';
  } else if (total > 0 && stats.modelEvents === 0) {
    // 要求：模型归类占比 0（无 key/失败/输出坏）必须显式标 degraded
    stats.degraded = true;
    if (!stats.reason) stats.reason = 'model_ratio_zero';
  }
  return { stats, cache, dirty };
}

// ── 记录（records.jsonl） ────────────────────────────────────────────────
// 「被纠正」判据只认 outcome.feedback 的结构字段（valence<0 / type=corrected|negative /
// direct+负向），不写死任何句子/关键词——和 build-history-index 的 correction 结构判据口径一致；
// 句子归类交给上面的模型（词表只兜底）。
function isNegativeFeedback(record) {
  const fb = record?.outcome?.feedback;
  if (!fb || typeof fb !== 'object') return false;
  const valence = Number(fb.valence);
  const type = String(fb.type || '').toLowerCase();
  const direct = fb.direct === true || record?.direct === true;
  if (Number.isFinite(valence) && valence < 0) return true;
  if (type === 'corrected' || type === 'negative') return true;
  if (direct && Number.isFinite(valence) && valence < 0) return true;
  return false;
}

function cleanText(raw, selfNames = []) {
  let s = String(raw ?? '');
  s = s.replace(PLACEHOLDER_RE, ' ');
  // 先整段去掉 @提及（含她自己的昵称），再把残留的昵称去掉；顺序反了会留下「@ 大」这种碎片
  s = s.replace(/@[^\s，。！？、；：,!?]+/g, ' ');
  for (const name of selfNames) {
    if (name && String(name).length >= 2) s = s.split(name).join(' ');
  }
  s = s.replace(/\s*@\s*/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

function recordSelfNames(record) {
  const list = Array.isArray(record?.env?.selfNames) ? record.env.selfNames.map(String) : [];
  return [...new Set(list)].sort((a, b) => b.length - a.length);
}

function evidenceTexts(record, selfNames) {
  const ev = Array.isArray(record?.outcome?.feedback?.evidence) ? record.outcome.feedback.evidence : [];
  const out = [];
  for (const e of ev) {
    const t = cleanText(e?.text, selfNames);
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

const FB_TYPE_LABEL = {
  corrected: '纠正',
  called_out: '点名',
  dismissed: '轻描淡写',
  disputed: '争辩',
  mocked: '调侃',
  negative: '否定',
};

function extractRecordEvents(recordsPath, rules, warnings) {
  const text = readTextSafe(recordsPath);
  const events = [];
  const byId = new Map();
  let total = 0;
  let bad = 0;
  if (text == null) {
    warnings.push(`records.jsonl 读不到：${recordsPath}`);
    return { events, total: 0, bad: 0 };
  }
  for (const [lineNo, line] of text.split('\n').entries()) {
    const raw = line.trim();
    if (!raw) continue;
    total += 1;
    let record;
    try { record = JSON.parse(raw); } catch { bad += 1; continue; }
    if (!isNegativeFeedback(record)) continue;
    const selfNames = recordSelfNames(record);
    const situation = cleanText(record.situation, selfNames);
    const evidence = evidenceTexts(record, selfNames);
    const at = Number(record.at ?? record.observedAt ?? record.updatedAt ?? Date.parse(String(record.createdAt || ''))) || 0;
    const day = localDay(at);
    const matchText = [situation, ...evidence.slice(0, 4)].filter(Boolean).join(' ').slice(0, 1200);
    // 词表只是兜底/离线候选：真正的归类在 classifyCorrectionEvents()（模型优先）。
    const wordlistMatch = scoreThemes(matchText, rules.themes);
    const fbType = String(record?.outcome?.feedback?.type || '').toLowerCase();
    const displayRaw = situation.length >= 4 ? situation : (evidence[0] || '');
    const display = truncateChars(displayRaw || '（原文只有占位内容）', 46);
    const id = String(record.id || `records:${sha1hex(raw).slice(0, 12)}`);
    const event = {
      id,
      at,
      day,
      conv: String(record?.env?.key || ''),
      visibility: String(record?.env?.visibility || ''),
      fbType,
      fbLabel: FB_TYPE_LABEL[fbType] || (fbType || '反馈'),
      valence: Number.isFinite(Number(record?.outcome?.feedback?.valence)) ? Number(record.outcome.feedback.valence) : null,
      direct: record?.outcome?.feedback?.direct === true,
      situation,
      evidence,
      display,
      wordlistMatch,
      themeId: null,
      themeLabel: '',
      fallbackKind: '',
      themeSource: '',
      themeConfidence: null,
      matchText,
      lineNo: lineNo + 1,
    };
    // 同一 id 只留一条；后出现的（updatedAt 更新）覆盖前一条
    const prev = byId.get(id);
    if (prev) {
      const prevAt = Number(prev.at) || 0;
      if (event.at >= prevAt) { byId.set(id, event); }
      continue;
    }
    byId.set(id, event);
    events.push(event);
  }
  const deduped = [...byId.values()].sort((a, b) => (b.at - a.at) || a.id.localeCompare(b.id));
  return { events: deduped, total, bad };
}

// ── 自述（日记 / 房间 / 叙事） ───────────────────────────────────────────
function stripMarkdownLine(s) {
  return String(s || '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^>\s?/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/\*\*/g, '')
    .trim();
}

function splitParagraphs(text) {
  const out = [];
  for (const chunk of String(text || '').split(/\n\s*\n/)) {
    const lines = chunk.split('\n').map(stripMarkdownLine).filter(Boolean);
    const para = lines.join(' ').replace(/\s+/g, ' ').trim();
    if (para) out.push(para);
  }
  return out;
}

function readDiaryCandidates(dir, days, now, cueRe, source, warnings) {
  const out = [];
  if (!dir) return out;
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /\.md$/i.test(f)); } catch { return out; }
  const cutoff = cutOffDay(days, now);
  for (const f of files) {
    const abs = path.join(dir, f);
    let stat;
    try { stat = fs.statSync(abs); } catch { continue; }
    const nameDay = (String(f).match(/^(\d{4}-\d{2}-\d{2})/) || [])[1] || '';
    const day = nameDay || localDay(stat.mtimeMs);
    if (!day || day < cutoff) continue;
    const text = readTextSafe(abs);
    if (!text) continue;
    for (const para of splitParagraphs(text)) {
      if (para.length < 8 || para.length > 800) continue;
      if (!cueRe.test(para)) continue;
      out.push({ source, day, text: para, file: abs });
    }
  }
  return out;
}

function readNarrativeCandidates(file, days, now, cueRe, warnings) {
  const out = [];
  const text = readTextSafe(file);
  if (text == null) return out;
  const cutoff = cutOffDay(days, now);
  for (const line of text.split('\n')) {
    const raw = line.trim();
    if (!raw) continue;
    let obj;
    try { obj = JSON.parse(raw); } catch { continue; }
    const day = String(obj.date || '').slice(0, 10) || localDay(obj.at);
    if (!day || day < cutoff) continue;
    const para = String(obj.text || '').replace(/\s+/g, ' ').trim();
    if (para.length < 8) continue;
    if (!cueRe.test(para)) continue;
    out.push({ source: 'narrative', day, text: para, file });
  }
  return out;
}

function extractSelfNarratives(opts, rules, now, warnings) {
  const cfg = rules.selfNarrative;
  const cueRe = new RegExp(cfg.cues.map(escapeRe).join('|'));
  const sources = { diary: [], room: [], narrative: [] };
  const dirs = { diary: null, room: null, narrative: null };

  if (!opts.noSelf) {
    const diaryDir = firstExistingDir([
      opts.diaryDir,
      path.join(opts.memoryDir, 'diary'), // 任务给的路径（真实环境现在不存在）
      path.join(opts.root, 'state', 'diary'),
    ]);
    const roomDir = firstExistingDir([
      opts.roomDir,
      path.join(opts.memoryDir, 'room'),
      path.join(opts.root, 'state', 'room'),
    ]);
    const narrativeFile = [
      opts.narrative,
      path.join(opts.memoryDir, 'narrative.jsonl'),
      path.join(opts.root, 'state', 'narrative.jsonl'),
    ].find((f) => f && fs.existsSync(f)) || null;
    dirs.diary = diaryDir;
    dirs.room = roomDir;
    dirs.narrative = narrativeFile;
    if (!diaryDir) warnings.push('找不到日记目录（memory/diary 或 state/diary），自述旁证为空');
    if (!roomDir) warnings.push('找不到房间目录（memory/room 或 state/room），自述旁证为空');
    if (!narrativeFile) warnings.push('找不到 narrative.jsonl，自述旁证为空');
    sources.diary = readDiaryCandidates(diaryDir, cfg.diaryDays, now, cueRe, 'diary', warnings);
    sources.room = readDiaryCandidates(roomDir, cfg.roomDays, now, cueRe, 'room', warnings);
    sources.narrative = readNarrativeCandidates(narrativeFile, cfg.narrativeDays, now, cueRe, warnings);
  }

  // 按天从新到旧；同一段文字只留最新的一处（日记/房间可能重复）
  const all = [...sources.diary, ...sources.room, ...sources.narrative]
    .sort((a, b) => (b.day.localeCompare(a.day)) || a.source.localeCompare(b.source) || a.file.localeCompare(b.file));
  const seen = new Set();
  const uniq = [];
  for (const c of all) {
    const norm = c.text.replace(/[\s，。！？、；：,.!?;:（）()「」『』【】]/g, '');
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    uniq.push(c);
  }

  // 归类 + 限量：主题仍由 rules.themes 决定，自述不新建主题
  const used = [];
  const perTheme = new Map();
  let unmatched = 0;
  for (const c of uniq) {
    const matched = scoreThemes(c.text, rules.themes);
    if (!matched) { unmatched += 1; continue; }
    const key = matched.id;
    const n = perTheme.get(key) || 0;
    if (n >= cfg.maxPerTheme || used.length >= cfg.maxTotal) { unmatched += 1; continue; }
    perTheme.set(key, n + 1);
    used.push({
      id: `${c.source}:${c.day}:${sha1hex(c.text.replace(/\s+/g, '')).slice(0, 8)}`,
      source: c.source,
      day: c.day,
      text: c.text,
      themeId: matched.id,
      themeLabel: matched.label,
    });
  }
  const bySource = { diary: 0, room: 0, narrative: 0 };
  for (const s of used) bySource[s.source] += 1;
  const candidates = all.length;
  return {
    dirs,
    used: used.sort((a, b) => (b.day.localeCompare(a.day)) || a.source.localeCompare(b.source)),
    candidates,
    uniqueCandidates: uniq.length,
    skipped: unmatched,
    bySource,
  };
}

// ── watchlist（只做交叉引用，不做归类） ──────────────────────────────────
function loadWatchlist(file) {
  const text = readTextSafe(file);
  if (text == null) return { path: file, found: false, items: new Map() };
  const items = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line.split('|').map((c) => c.trim());
    const no = Number((cells[1] || '').replace(/\*\*/g, '').trim());
    if (!Number.isInteger(no) || no <= 0) continue;
    const problem = String(cells[2] || '').replace(/\*\*/g, '').replace(/（[^）]*）\s*$/, '').trim();
    const state = String(cells[3] || '').replace(/\*\*/g, '').trim();
    items.set(no, { no, problem, state });
  }
  return { path: file, found: items.size > 0, items };
}

// ── 聚合 ─────────────────────────────────────────────────────────────────
function createFallbackTheme(kind, rules) {
  const def = kind === 'mocked' ? rules.fallback.mocked : rules.fallback.other;
  return {
    id: kind === 'mocked' ? '__mocked__' : '__other__',
    label: def.label,
    gist: def.gist || '',
    fallbackKind: kind,
    watchlist: [],
    events: [],
    self: [],
    order: 1000 + (kind === 'mocked' ? 0 : 1),
  };
}

function aggregate(events, selfNarratives, rules, watchlist) {
  const buckets = new Map();
  const getBucket = (id) => buckets.get(id);
  for (const t of rules.themes) {
    buckets.set(t.id, {
      id: t.id, label: t.label, gist: t.gist, fallbackKind: '',
      watchlist: t.watchlist, events: [], self: [], order: t.order,
    });
  }
  buckets.set('__mocked__', createFallbackTheme('mocked', rules));
  buckets.set('__other__', createFallbackTheme('other', rules));

  for (const e of events) {
    const b = getBucket(e.themeId) || buckets.get('__other__');
    b.events.push(e);
  }
  for (const s of selfNarratives) {
    const b = getBucket(s.themeId);
    if (b) b.self.push(s);
  }

  const themes = [...buckets.values()]
    .filter((b) => b.events.length > 0 || b.self.length > 0)
    .map((b) => {
      const days = [...b.events.map((e) => e.day), ...b.self.map((s) => s.day)].filter(Boolean).sort();
      const latest = days.length ? days[days.length - 1] : '';
      const refs = (b.watchlist || []).filter((no) => watchlist.items.has(no));
      return { ...b, count: b.events.length, selfCount: b.self.length, latest, refs };
    })
    .sort((a, b) => (Number(Boolean(a.fallbackKind)) - Number(Boolean(b.fallbackKind)))
      || (b.count - a.count)
      || String(b.latest).localeCompare(String(a.latest))
      || (a.order - b.order));

  return themes;
}

// ── 渲染页面 ─────────────────────────────────────────────────────────────
function formatCoverage(days) {
  const list = [...new Set(days.filter(Boolean))].sort();
  if (!list.length) return '—';
  return list.length === 1 ? list[0] : `${list[0]} ~ ${list[list.length - 1]}`;
}

function renderFrontmatter({ summary, fmEvidence, now }) {
  const lines = ['---', `title: ${PAGE_NAME}`, `date: ${localDay(now)}`, 'type: topic'];
  lines.push(`summary: ${JSON.stringify(summary)}`);
  lines.push('salience: 1');
  lines.push('evidence:');
  if (fmEvidence.length) for (const id of fmEvidence) lines.push(`  - ${id}`);
  else lines.push('  []');
  lines.push('tags:');
  lines.push('  - 纠正');
  lines.push('  - 自省');
  lines.push('---');
  return lines.join('\n');
}

function renderPage(ctx) {
  const {
    now, events, themes, selfNarratives, rules, watchlist, classification,
    recentLimit, evidenceLimit, maxThemes, fmEvidenceLimit,
  } = ctx;
  const sortedEvents = events.filter((e) => e.day).sort((a, b) => (b.at - a.at));
  const recentAll = [];
  const seenRecent = new Set();
  const perDay = new Map();
  const RECENT_MAX_PER_DAY = 3; // 同一天最多 3 条：一天里连着的纠正不至于把更早的主题挤出列表
  for (const e of sortedEvents) {
    const key = `${e.day}|${e.display}`;
    if (seenRecent.has(key)) continue;
    const n = perDay.get(e.day) || 0;
    if (n >= RECENT_MAX_PER_DAY) continue;
    seenRecent.add(key);
    perDay.set(e.day, n + 1);
    recentAll.push(e);
  }
  const recent = recentAll.slice(0, Math.max(0, recentLimit));

  const days = [...events.map((e) => e.day), ...selfNarratives.map((s) => s.day)].filter(Boolean);
  const total = events.length;
  const firstDay = days.length ? [...days].sort()[0] : '';
  const lastDay = days.length ? [...days].sort().slice(-1)[0] : '';
  const mockedCount = events.filter((e) => e.fbType === 'mocked').length;
  const themeCount = themes.length;
  const primaryCount = themes.filter((b) => !b.fallbackKind).length;
  const visible = themes.slice(0, Math.max(1, maxThemes));
  const omittedThemes = themes.slice(visible.length);
  const visiblePrimary = visible.filter((b) => !b.fallbackKind);
  const visibleFallback = visible.filter((b) => b.fallbackKind);

  const summary = total > 0
    ? truncateChars(`被纠正过的事按主题归并：共 ${total} 次、${primaryCount} 个主题（另有 ${themeCount - primaryCount} 类兜底）、最近 ${lastDay || '—'}。`, 100)
    : '暂无被纠正记录（脚本每天重建）。';
  const fmEvidence = (fmEvidenceLimit > 0
    ? (events.length ? events.slice(0, fmEvidenceLimit).map((e) => e.id) : selfNarratives.slice(0, fmEvidenceLimit).map((s) => s.id))
    : []);
  const fm = renderFrontmatter({ summary, fmEvidence, now });

  const lines = [fm, '', `# ${PAGE_NAME}`, ''];
  if (total === 0 && selfNarratives.length === 0) {
    lines.push(`> 自动生成 · ${localDay(now)}；暂无被纠正记录（records.jsonl 里没有负向反馈），下次有记录会自动重建。`);
  } else {
    lines.push(`> 自动生成 · ${localDay(now)}；只读来源：经验核心负向反馈 ${total} 条 + 自述 ${selfNarratives.length} 段。覆盖 ${formatCoverage(days)}。次数只算经验核心记录，自述只作旁证；群友调侃（mocked）${mockedCount} 条里能归类的并入各主题，未归类的单列兜底低置信。重建会整体重写本页。`);
  }
  lines.push('');

  if (recent.length) {
    lines.push(`## 最近（${recent.length} 条，最新在前）`);
    for (const e of recent) {
      lines.push(`- ${e.day} [${e.fbLabel}] ${e.display}（${truncateChars(e.themeLabel, 14)}）`);
    }
    lines.push('');
  }

  const renderThemeBlocks = (list) => {
    for (const b of list) {
      if (b.count > 0) lines.push(`### ${b.label}（${b.count} 次，最近 ${b.latest || '—'}）`);
      else lines.push(`### ${b.label}（自述 ${b.selfCount} 段，无经验记录）`);
      if (b.gist) lines.push(`* 概述：${b.gist}`);
      const sourceBits = [];
      if (b.count) sourceBits.push(`经验核心 ${b.count} 次`);
      if (b.selfCount) sourceBits.push(`自述 ${b.selfCount} 段`);
      if (b.refs.length) sourceBits.push(`watchlist ${b.refs.map((n) => `#${n}`).join(' ')}`);
      lines.push(`* 来源：${sourceBits.join(' · ') || '—'}`);
      const evIds = b.events.slice(0, Math.max(1, evidenceLimit)).map((e) => e.id);
      if (evIds.length) {
        const more = b.count > evIds.length ? `；共 ${b.count} 次` : '';
        lines.push(`* 证据：${evIds.join('、')}${more}`);
      }
      if (b.self.length) {
        lines.push(`* 旁证：${b.self.map((s) => s.id).join('、')}`);
      }
      lines.push('');
    }
  };
  if (visiblePrimary.length) {
    lines.push('## 按主题（次数多、最近发生在前）');
    lines.push('');
    renderThemeBlocks(visiblePrimary);
  }
  if (visibleFallback.length) {
    lines.push('## 兜底（未归类 / 低置信，放最后）');
    lines.push('');
    renderThemeBlocks(visibleFallback);
  }
  if (omittedThemes.length) {
    const omittedCount = omittedThemes.reduce((n, b) => n + b.count, 0);
    lines.push(`> 另有 ${omittedThemes.length} 个主题（共 ${omittedCount} 次）按「次数+最近日期」未展开。`);
    lines.push('');
  }

  lines.push('## 说明');
  lines.push('* 只读生成：records.jsonl 的负向反馈 + 日记/房间/叙事里「认错/以后不」类自述；重建会整体重写本页。');
  lines.push(`* 归类：模型优先（${classification?.model || 'flash'}）；模型归类 ${Number(classification?.modelEvents) || 0} 条（落兜底 ${Number(classification?.modelFallbackEvents) || 0}）、词表兜底 ${Number(classification?.wordlistEvents) || 0} 条、静态兜底 ${Number(classification?.staticFallbackEvents) || 0} 条；未归类（other）${Number(classification?.unclassifiedEvents) || 0} 条（${((Number(classification?.unclassifiedRate) || 0) * 100).toFixed(0)}%）${Number(classification?.mockedEvents) > 0 ? `、群聊调侃低置信 ${Number(classification.mockedEvents)} 条` : ''}${classification?.degraded ? `；模型不可用，已降级为词表离线（${classification.reason || 'unknown'}）` : ''}。`);
  lines.push('* 词表兜底规则在 scripts/corrections-topic-rules.json（模型不可用/离线时才用），改完重跑即可；证据里的 exp… 是 records.jsonl 的 id。');
  return lines.join('\n');
}

const MIN_THEME_COUNT = 1;

function buildPageWithLimit(ctx) {
  const { maxChars, themes } = ctx;
  let recentLimit = Math.min(24, ctx.events.length);
  let evidenceLimit = 5;
  let maxThemes = themes.length;
  let fmEvidenceLimit = 12;
  let page = renderPage({ ...ctx, recentLimit, evidenceLimit, maxThemes, fmEvidenceLimit });
  const trimmed = { recent: false, evidence: false, themes: false, frontmatter: false };
  let guard = 0;
  while (charLen(page) > maxChars && guard < 80) {
    guard += 1;
    if (recentLimit > 0) {
      recentLimit = recentLimit <= 3 ? 0 : recentLimit - 3;
      trimmed.recent = true;
      page = renderPage({ ...ctx, recentLimit, evidenceLimit, maxThemes, fmEvidenceLimit });
      continue;
    }
    if (evidenceLimit > MIN_THEME_COUNT) {
      evidenceLimit -= 1;
      trimmed.evidence = true;
      page = renderPage({ ...ctx, recentLimit, evidenceLimit, maxThemes, fmEvidenceLimit });
      continue;
    }
    if (fmEvidenceLimit > 3) {
      fmEvidenceLimit = Math.max(3, fmEvidenceLimit - 4);
      trimmed.frontmatter = true;
      page = renderPage({ ...ctx, recentLimit, evidenceLimit, maxThemes, fmEvidenceLimit });
      continue;
    }
    if (maxThemes > 1) {
      maxThemes -= 1;
      trimmed.themes = true;
      page = renderPage({ ...ctx, recentLimit, evidenceLimit, maxThemes, fmEvidenceLimit });
      continue;
    }
    break;
  }
  // 兜底：极小上限（测试用）时只留最小可用页——frontmatter + 标题 + 一行提示
  if (charLen(page) > maxChars) {
    const minimal = [
      renderFrontmatter({
        summary: '暂无足够篇幅展开（脚本按长度上限截断）。',
        fmEvidence: ctx.events.slice(0, 3).map((e) => e.id),
        now: ctx.now,
      }),
      '',
      `# ${PAGE_NAME}`,
      '',
      `> 内容超过 --max-chars=${maxChars}，已省略；统计见 state/corrections-topic-last.json。`,
    ].join('\n');
    page = minimal;
    if (charLen(page) > maxChars) throw new Error(`--max-chars=${maxChars} 太小，连最小页面（${charLen(page)} 字）都放不下`);
  }
  return { page, trimmed, recentLimit, evidenceLimit, maxThemes, fmEvidenceLimit };
}

// ── _index.md 维护 ───────────────────────────────────────────────────────
/** 通用：确保 _index.md 里有 `- **<name>**` 开头的行；没有就追加，有不同就替换。 */
function upsertNamedIndexLine(indexText, name, line) {
  const marker = `- **${name}**`;
  const lines = String(indexText ?? '').split('\n');
  const idx = lines.findIndex((l) => l.startsWith(marker));
  if (idx >= 0) {
    if (lines[idx] === line) return { action: 'unchanged', content: indexText };
    lines[idx] = line;
    return { action: 'updated', content: lines.join('\n') };
  }
  if (!String(indexText || '').trim()) {
    return { action: 'created', content: `# 记忆主题索引\n\n${line}\n` };
  }
  // 插在「## 规矩档案」之前；没有就追加到末尾
  const ruleIdx = lines.findIndex((l) => l.trim() === '## 规矩档案');
  if (ruleIdx >= 0) {
    lines.splice(ruleIdx, 0, line);
    return { action: 'appended', content: lines.join('\n') };
  }
  lines.push(line);
  return { action: 'appended', content: lines.join('\n') };
}

function countPageFacts(page) {
  const dated = page.split('\n').filter((l) => /^- \d{4}-\d{2}-\d{2} /.test(l));
  return { count: dated.length, latest: dated.length ? dated[0].slice(2, 12) : '' };
}

function buildIndexLine({ facts, latest, totalEvents, topTheme }) {
  const when = latest || '—';
  const base = `${totalEvents || 0} 次`;
  const top = topTheme ? `；最多的是「${truncateChars(topTheme.label, 16)}」（${topTheme.count} 次）` : '';
  return `- **${PAGE_NAME}**（${facts} 条，最近 ${when}）：被纠正过的事按主题归并（共 ${base}${top}）。`;
}

function upsertIndex(indexText, line) {
  if (indexText == null || String(indexText).trim() === '') {
    const body = [
      '# 记忆主题索引',
      '',
      '> 一行一主题，带一句结论。细节在各主题文件里；记不清就说记不清，别编。',
      '',
      line,
      '',
    ].join('\n');
    return { action: 'created', content: body };
  }
  const lines = String(indexText).split('\n');
  const markerRe = /^- \*\*我犯过的错\*\*/;
  const idx = lines.findIndex((l) => markerRe.test(l));
  if (idx >= 0) {
    if (lines[idx] === line) return { action: 'unchanged', content: indexText };
    lines[idx] = line;
    return { action: 'updated', content: lines.join('\n') };
  }
  // 插在最后一个主题 bullet 之后（「## 规矩档案」之前），保持现有索引格式
  const ruleStart = lines.findIndex((l) => l.trim() === '## 规矩档案');
  const end = ruleStart >= 0 ? ruleStart : lines.length;
  let insertAt = -1;
  for (let i = 0; i < end; i += 1) if (/^- \*\*/.test(lines[i])) insertAt = i + 1;
  if (insertAt < 0) {
    // 没有别的主题行：放在开头说明之后
    let i = lines.findIndex((l) => l.trim() === '');
    if (i < 0) i = lines.length;
    lines.splice(i, 0, line);
  } else {
    lines.splice(insertAt, 0, line);
  }
  return { action: 'appended', content: lines.join('\n') };
}

// ── 备份 ─────────────────────────────────────────────────────────────────
function backupFiles({ root, files, now, reason }) {
  const ts = localStamp(now);
  const dir = path.join(root, 'state', 'backups', `corrections-topic-${ts}`);
  fs.mkdirSync(dir, { recursive: true });
  const copied = [];
  for (const f of files) {
    if (!f || !fs.existsSync(f.path)) continue;
    const dest = path.join(dir, path.basename(f.path));
    fs.copyFileSync(f.path, dest);
    copied.push(dest);
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ at: new Date(now).toISOString(), reason, copied }, null, 2), 'utf8');
  return { dir, copied };
}

// ── 主流程 ───────────────────────────────────────────────────────────────
function buildStatsBase(opts) {
  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    maxChars: opts.maxChars,
    dryRun: opts.dryRun,
    memory: { path: null, source: '' },
    page: { path: null, chars: 0, facts: 0, latest: '' },
    index: { path: null, action: 'skipped' },
    backupDir: null,
    written: false,
    records: { path: null, total: 0, negative: 0, badLines: 0 },
    selfNarrative: { dirs: {}, candidates: 0, uniqueCandidates: 0, used: 0, skipped: 0, bySource: {} },
    classification: {
      enabled: true,
      switchSource: 'default',
      mode: 'model',
      degraded: false,
      reason: '',
      model: '',
      keySource: 'none',
      cachePath: '',
      cacheEntries: 0,
      cacheHits: 0,
      cacheInvalidated: false,
      calls: 0,
      batches: 0,
      modelEvents: 0,
      modelFallbackEvents: 0,
      wordlistEvents: 0,
      staticFallbackEvents: 0,
      unclassifiedEvents: 0,
      mockedEvents: 0,
      modelRatio: 0,
      unclassifiedRate: 0,
      costCny: 0,
      budgetCny: CLASSIFY_BUDGET_DEFAULT,
      budgetStopped: false,
      avgConfidence: null,
      invalidResponses: 0,
      usage: { prompt_tokens: 0, completion_tokens: 0 },
    },
    themes: [],
    themeCount: 0,
    themeCountPrimary: 0,
    events: 0,
    coverage: { firstDay: '', lastDay: '', days: 0 },
    watchlist: { path: null, found: false, items: 0 },
    rules: { path: null, themes: 0, version: 1 },
    trimmed: { recent: false, evidence: false, themes: false, frontmatter: false },
    warnings: [],
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(`${fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split(' */')[0]}\n`);
    return;
  }
  const stats = buildStatsBase(opts);
  const warnings = stats.warnings;
  const now = Date.now();

  // 1) 路径（memory 目录按当前角色解析，不写死角色 id）
  const memResolved = resolveMemoryDir(opts.memoryDir, warnings);
  opts.memoryDir = memResolved.dir;
  stats.memory = { path: memResolved.dir, source: memResolved.source };
  const recordsPath = opts.records || path.join(opts.root, 'state', 'experience', 'records.jsonl');
  const topicsDir = path.join(opts.memoryDir, 'topics');
  const pagePath = path.join(topicsDir, `${PAGE_NAME}.md`);
  const indexPath = path.join(topicsDir, '_index.md');
  const rulePath = path.isAbsolute(opts.rules) ? opts.rules : path.join(opts.root, opts.rules);
  stats.records.path = recordsPath;
  stats.page.path = pagePath;
  stats.index.path = indexPath;
  stats.rules.path = rulePath;

  // 2026-12-05：--index-only —— bridge 每次重建主题层（启动/每日整理）都会重写 _index.md，
  // 把我们「我犯过的错」那行冲掉。这里只补这一行：读现有页面 → 生成/更新索引行 → 原子写；
  // 不读 records、不跑模型、不碰页面正文。早检 wrapper 仍走全量路径。
  if (opts.indexOnly) {
    const page = String(readTextSafe(pagePath) ?? '');
    const fi = countPageFacts(page);
    const lastStats = readJsonSafe(path.join(opts.root, 'state', 'corrections-topic-last.json'));
    const totalEvents = Number(lastStats?.records?.negative) || fi.count;
    let action = 'skipped-empty';
    let changed = false;
    if (String(page || '').trim() && fi.count > 0) {
      const line = buildIndexLine({ facts: fi.count, latest: fi.latest, totalEvents, topTheme: null });
      const upserted = upsertIndex(readTextSafe(indexPath), line);
      action = upserted.action;
      if (!opts.dryRun && action !== 'unchanged') {
        const backup = backupFiles({ root: opts.root, files: [{ path: indexPath }], now, reason: 'index-only' });
        stats.backupDir = backup.dir;
        writeAtomic(indexPath, upserted.content);
        changed = true;
      }
    }
    stats.page.path = pagePath;
    stats.page.chars = charLen(page || '');
    stats.page.facts = fi.count;
    stats.page.latest = fi.latest;
    stats.index.action = changed ? action : `${action}${opts.dryRun ? '(dry-run)' : ''}`;
    // 2026-12-05：工具/能力说明主题页的索引行同样会被 rebuildTopics 重写冲掉；一并补回。
    let toolIndexAction = 'skipped';
    let toolIndexChanged = false;
    try {
      const toolPage = path.join(topicsDir, '工具用法与能力.md');
      if (fs.existsSync(toolPage)) {
        const toolLine = '- **工具用法与能力**（备查）：工具怎么用、能力边界都在这页；用到时再翻。';
        const up2 = upsertNamedIndexLine(readTextSafe(indexPath), '工具用法与能力', toolLine);
        toolIndexAction = up2.action;
        if (!opts.dryRun && up2.action !== 'unchanged') {
          if (!stats.backupDir) {
            const backup2 = backupFiles({ root: opts.root, files: [{ path: indexPath }], now, reason: 'index-only' });
            stats.backupDir = backup2.dir;
          }
          writeAtomic(indexPath, up2.content);
          toolIndexChanged = true;
        }
      }
    } catch { /* 工具页索引补行失败不阻塞 */ }
    changed = changed || toolIndexChanged;
    stats.written = changed;
    const out = {
      ok: true,
      indexOnly: true,
      toolTopicIndex: { action: toolIndexAction },
      day: new Date(now).toISOString().slice(0, 10),
      index: { path: indexPath, action: stats.index.action },
      page: { path: pagePath, facts: fi.count, latest: fi.latest },
      backupDir: stats.backupDir || null,
      written: changed
    };
    if (opts.json) process.stdout.write(`${JSON.stringify(out)}\n`);
    else process.stdout.write(`corrections-topic(index-only): index ${stats.index.action} / page facts ${fi.count} / latest ${fi.latest || '—'}\n`);
    if (opts.statsOut) {
      const outPath = path.isAbsolute(opts.statsOut) ? opts.statsOut : path.join(opts.root, opts.statsOut);
      if (!opts.dryRun) writeAtomic(outPath, `${JSON.stringify(out, null, 2)}\n`);
    }
    return;
  }

  const rules = loadRules(rulePath);
  stats.rules.themes = rules.themes.length;
  stats.rules.version = rules.version;

  // 2) 读记录（只读）
  const recordResult = extractRecordEvents(recordsPath, rules, warnings);
  stats.records.total = recordResult.total;
  stats.records.badLines = recordResult.bad;
  const events = recordResult.events;
  stats.events = events.length;
  stats.records.negative = events.length;

  // 2.5) 归类（模型优先 + 词表兜底；缓存按事件 id 复用；失败降级不阻塞）
  const classSettings = loadClassificationSettings(opts, warnings);
  if (opts.dryRun && classSettings.enabled) {
    warnings.push('dry-run：模型归类仍会真实调用（结果不写缓存，重复 dry-run 会重复花钱）；只看离线结果请加 --model-mode off');
  }
  const classified = await classifyCorrectionEvents({ events, rules, settings: classSettings, warnings });
  stats.classification = classified.stats;
  if (classified.dirty && !opts.dryRun) {
    try {
      const saved = saveClassifyCache(classSettings.cachePath, {
        themes: rules.themes,
        entries: classified.cache.entries,
        model: classSettings.model,
      });
      stats.classification.cacheEntries = saved;
    } catch (e) {
      warnings.push(`归类缓存写入失败（不影响主题页）：${String(e?.message ?? e).slice(0, 120)}`);
    }
  }
  if (stats.classification.degraded) {
    warnings.push(`归类为降级模式（${stats.classification.reason}）：模型 ${stats.classification.modelEvents} 条 / 事件 ${stats.events} 条`);
  }

  // 3) 自述（只读）
  const selfResult = extractSelfNarratives(opts, rules, now, warnings);
  stats.selfNarrative = {
    dirs: selfResult.dirs,
    candidates: selfResult.candidates,
    uniqueCandidates: selfResult.uniqueCandidates,
    used: selfResult.used.length,
    skipped: selfResult.skipped,
    bySource: selfResult.bySource,
  };

  // 4) watchlist（可选）
  const watchlist = opts.watchlist ? loadWatchlist(opts.watchlist) : { path: opts.watchlist || '', found: false, items: new Map() };
  stats.watchlist = { path: watchlist.path || null, found: watchlist.found, items: watchlist.items.size };
  for (const t of rules.themes) {
    for (const no of t.watchlist) {
      if (!watchlist.items.has(no)) warnings.push(`规则 ${t.id} 引用的 watchlist #${no} 没找到`);
    }
  }

  // 5) 聚合
  const themes = aggregate(events, selfResult.used, rules, watchlist);
  stats.themeCount = themes.length;
  stats.themeCountPrimary = themes.filter((b) => !b.fallbackKind).length;
  stats.themes = themes.map((b) => ({
    id: b.id,
    label: b.label,
    count: b.count,
    selfCount: b.selfCount,
    latest: b.latest,
    refs: b.refs,
    fallback: Boolean(b.fallbackKind),
  }));
  const days = [...events.map((e) => e.day), ...selfResult.used.map((s) => s.day)].filter(Boolean).sort();
  stats.coverage = {
    firstDay: days[0] || '',
    lastDay: days[days.length - 1] || '',
    days: new Set(days).size,
    recordFirstDay: events.map((e) => e.day).filter(Boolean).sort()[0] || '',
    recordLastDay: events.map((e) => e.day).filter(Boolean).sort().slice(-1)[0] || '',
  };

  // 6) 渲染页面（≤ maxChars）
  const built = buildPageWithLimit({
    now, events, themes, selfNarratives: selfResult.used, rules, watchlist,
    classification: stats.classification, maxChars: opts.maxChars,
  });
  stats.trimmed = built.trimmed;
  const page = built.page;
  stats.page.chars = charLen(page);
  const factInfo = countPageFacts(page);
  stats.page.facts = factInfo.count;
  stats.page.latest = factInfo.latest;

  // 7) 索引行（只增/更新本页一行）
  let indexAction = 'disabled';
  let newIndexContent = null;
  if (!opts.noIndex) {
    if (factInfo.count === 0 && events.length === 0) {
      indexAction = 'skipped-empty';
    } else {
      const topTheme = themes.filter((b) => !b.fallbackKind).sort((a, b) => (b.count - a.count) || String(b.latest).localeCompare(String(a.latest)))[0] || themes[0] || null;
      const line = buildIndexLine({
        facts: factInfo.count, latest: factInfo.latest, totalEvents: events.length, topTheme,
      });
      const oldIndex = readTextSafe(indexPath);
      const upserted = upsertIndex(oldIndex, line);
      indexAction = upserted.action;
      if (upserted.action !== 'unchanged') newIndexContent = upserted.content;
    }
  }
  stats.index.action = indexAction;

  // 8) 写盘（先备份，再原子写；内容没变就什么都不写）
  const pageChanged = readTextSafe(pagePath) !== page;
  const indexChanged = Boolean(newIndexContent !== null);
  const needWrite = pageChanged || indexChanged;
  stats.written = needWrite && !opts.dryRun;
  if (stats.written) {
    const backup = backupFiles({
      root: opts.root,
      files: [
        { path: pagePath },
        { path: indexPath },
      ],
      now,
      reason: [pageChanged ? 'page' : '', indexChanged ? 'index' : ''].filter(Boolean).join('+'),
    });
    stats.backupDir = backup.dir;
    if (pageChanged) writeAtomic(pagePath, page);
    if (indexChanged) writeAtomic(indexPath, newIndexContent);
  } else if (opts.dryRun && needWrite) {
    stats.index.action = `${indexAction}(dry-run)`;
  }

  // 9) 统计输出
  const jsonText = JSON.stringify(stats, null, 2);
  if (opts.statsOut) {
    const outPath = path.isAbsolute(opts.statsOut) ? opts.statsOut : path.join(opts.root, opts.statsOut);
    if (!opts.dryRun) writeAtomic(outPath, `${jsonText}\n`);
  }
  if (opts.json) {
    process.stdout.write(`${jsonText}\n`);
    return;
  }
  // 人类可读：第一条是给 wrapper 抓的汇总，最后一条也重复一遍防被 tail 截掉
  const summaryLine = `corrections-topic: ${stats.themeCount} themes / ${stats.events} events / ${stats.selfNarrative.used} self-notes / ${stats.coverage.firstDay || '—'}~${stats.coverage.lastDay || '—'}`;
  process.stdout.write(`${summaryLine}\n`);
  process.stdout.write(`page: ${pagePath} (${stats.page.chars} chars, facts ${stats.page.facts}, changed=${pageChanged})\n`);
  process.stdout.write(`index: ${indexPath} (${stats.index.action})\n`);
  process.stdout.write(`memory: ${stats.memory.path}（source=${stats.memory.source}）\n`);
  process.stdout.write(`classification: model ${stats.classification.modelEvents}/${stats.events} (cache ${stats.classification.cacheHits}, wordlist ${stats.classification.wordlistEvents}, static ${stats.classification.staticFallbackEvents}, unclassified ${stats.classification.unclassifiedEvents}, ratio ${stats.classification.unclassifiedRate}, degraded=${stats.classification.degraded}${stats.classification.degraded ? `[${stats.classification.reason}]` : ''})\n`);
  if (stats.backupDir) process.stdout.write(`backup: ${stats.backupDir}\n`);
  if (opts.dryRun) process.stdout.write('dry-run: 未写任何文件\n');
  for (const w of warnings.slice(0, 8)) process.stdout.write(`warn: ${w}\n`);
  process.stdout.write(`${summaryLine}\n`);
}

main().catch((error) => {
  const message = String(error?.message ?? error).slice(0, 500);
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
  } else {
    process.stderr.write(`corrections-topic: 失败：${message}\n`);
  }
  process.exitCode = 1;
});
