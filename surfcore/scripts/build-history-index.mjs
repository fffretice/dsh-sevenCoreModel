#!/usr/bin/env node
/**
 * build-history-index.mjs — 记忆Wiki P0：历史索引器（只读 L0 → 写 state/history-index.sqlite）
 *
 * 契约：记忆 Wiki 契约（内部设计文档）§1/§2
 * 施工图：记忆 Wiki 设计（内部设计文档）
 *
 * 只写两个文件：
 *   - state/history-index.sqlite
 *   - state/history-index-build.json（构建统计）
 * 绝不修改 memory-card / rules / experience 等生产数据。
 *
 * 数据源（契约 §2，按优先级）：
 *   1. 她的完整会话日志 ~/.dsh/sessions/--Users-{{USER}}-SurfCore-state-agents-- / * / session.v4.jsonl.zstd
 *      （流式 zstd -dc；header cwd 必须是她的 agents cwd，其它 cwd 的 PM/子智能体会话整份跳过）
 *   2. memory-card-full.jsonl → fact
 *   3. memory-inbox.jsonl(.1) → msg
 *   4. state/experience/records.jsonl → correction（负向/被纠正）
 *   5. state/diary/*.md、state/room/*.md、state/narrative.jsonl → diary/room
 *   6. state/teachings.json、state/pending-rules.json → teaching
 *
 * 用法：
 *   node scripts/build-history-index.mjs [--rebuild] [--quiet]
 *        [--db PATH] [--out PATH] [--sessions-dir PATH] [--memory-dir PATH] [--state-dir PATH]
 *        [--max-sessions N] [--since YYYY-MM-DD] [--sources a,b,c]
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

// ────────────────────────────────────────────────────────────── 配置
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const HOME = os.homedir();
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh');
const STATE_DIR = path.join(ROOT, 'state');
const DEFAULT_DB = path.join(STATE_DIR, 'history-index.sqlite');
const DEFAULT_REPORT = path.join(STATE_DIR, 'history-index-build.json');

// 她的 QQ agent 会话的 cwd（契约 §2：只索引这个 cwd 的会话目录）。
// 用 ROOT 派生而不是写死绝对路径：仓库搬家/测试临时 root 时不用改脚本。
const HER_CWD = process.env.HISTORY_HER_CWD || path.join(ROOT, 'state', 'agents');
// 索引规则（correction 词表/结构判据、timeline 段标记、精确脱敏来源）；可用 --rules 覆盖。
const DEFAULT_RULES_PATH = path.join(HERE, 'history-index-rules.json');
// 生产 config（agent/console token 的精确脱敏来源之一）；可用 --config 覆盖。
const DEFAULT_CONFIG_PATH = path.join(ROOT, 'config.json');
// DSH 把 cwd 编码成 sessions 下的目录名：--Users-{{USER}}-SurfCore-state-agents--
function sessionsDirNameFor(cwd) {
  const norm = String(cwd).replace(/^[A-Za-z]:/, '').replace(/[/\\]+/g, '-').replace(/^-+|-+$/g, '');
  return `--${norm}--`;
}
const SESSION_DIR_NAME = sessionsDirNameFor(HER_CWD);
const DEFAULT_SESSIONS_ROOT = path.join(DSH_HOME, 'sessions');
const DEFAULT_SESSIONS_DIR = path.join(DEFAULT_SESSIONS_ROOT, SESSION_DIR_NAME);

// 记忆目录：优先当前角色的 memory/（bridge 实际用的），退回旧布局 ~/.dsh/surfcore/memory
function resolveDefaultMemoryDir() {
  try {
    const cur = JSON.parse(fs.readFileSync(path.join(DSH_HOME, 'surfcore', 'characters', 'current.json'), 'utf8'));
    const dir = String(cur?.dir || '').trim();
    if (dir) {
      const mem = path.join(dir, 'memory');
      if (fs.existsSync(path.join(mem, 'memory-card-full.jsonl')) || fs.existsSync(path.join(mem, 'memory-inbox.jsonl'))) return mem;
    }
  } catch { /* 没有角色系统就走旧布局 */ }
  return path.join(DSH_HOME, 'surfcore', 'memory');
}
const DEFAULT_MEMORY_DIR = resolveDefaultMemoryDir();

const ZSTD = process.env.ZSTD_BIN || (fs.existsSync('/opt/homebrew/bin/zstd') ? '/opt/homebrew/bin/zstd' : 'zstd');

// 备份保留份数（--rebuild 前的旧库；state/backups/history-index-<ts>/ 与旧式 *.bak-* 都只留最近 N 份）
const BACKUP_KEEP = Number(process.env.HISTORY_INDEX_BACKUP_KEEP || 2);
// 构建产物权限：索引/统计含聊天原文与私聊内容，一律 600；备份目录 700。
const FILE_MODE_PRIVATE = 0o600;
const DIR_MODE_PRIVATE = 0o700;

// --rebuild 失败回滚：重建前把旧库复制一份临时副本；构建 ok=false / 进程异常时用副本覆盖新库。
// 成功后才删临时副本。临时副本名 .history-index-restore-<ts>.sqlite（state/ 下，600）。
const REBUILD_RESTORE_TTL_MS = 30 * 60 * 1000; // 陈旧临时副本清理阈值（防 SIGKILL 残留）
let ACTIVE_REBUILD = null; // {dbPath, restoreCopy, backup}
let ACTIVE_DB = null;      // 当前打开的 DatabaseSync（回滚前先 close）

// 单个来源最多索引多少条（防御性上限，避免异常文件把内存打爆）
const MAX_DOCS_PER_SOURCE = Number(process.env.HISTORY_MAX_DOCS_PER_SOURCE || 500000);
const MAX_TEXT = 2000;              // 契约：单条截断 ≤2000 字
const DAY_MS = 86400000;
const SHANGHAI_OFFSET = 8 * 3600e3; // Asia/Shanghai 固定 +08:00（无夏令时）

// ────────────────────────────────────────────────────────────── 小工具
function nowMs() { return Date.now(); }

function hashId(srcTag, parts) {
  const h = crypto.createHash('sha1').update(parts.map((x) => String(x ?? '')).join('\u0000')).digest('hex');
  return `${srcTag}:${h.slice(0, 20)}`;
}

/** 本地日（Asia/Shanghai）→ YYYY-MM-DD；at<=0 返回 null。 */
function dayOf(at) {
  if (!Number.isFinite(Number(at)) || Number(at) <= 0) return null;
  return new Date(Number(at) + SHANGHAI_OFFSET).toISOString().slice(0, 10);
}

/** 本地日 YYYY-MM-DD 的 00:00:00（Asia/Shanghai）毫秒。 */
function dayStartMs(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day));
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - SHANGHAI_OFFSET;
}

function toMs(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v) : 0;
  const n = Number(v);
  if (Number.isFinite(n) && n > 1e11) return Math.round(n);
  const p = Date.parse(String(v));
  return Number.isFinite(p) ? p : 0;
}

function truncateText(t) { return String(t ?? '').slice(0, MAX_TEXT); }

function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }

/** 参数解析（构建脚本只需要少量开关）。 */
function parseArgs(argv) {
  const out = { sources: null };
  const takesValue = new Set(['--db', '--out', '--sessions-dir', '--memory-dir', '--state-dir', '--max-sessions', '--since', '--sources', '--rules', '--config']);
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    let val = null;
    if (a.includes('=') && a.startsWith('--')) { const k = a.indexOf('='); val = a.slice(k + 1); a = a.slice(0, k); }
    if (a === '--rebuild') { out.rebuild = true; continue; }
    if (a === '--quiet') { out.quiet = true; continue; }
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (!takesValue.has(a)) throw new Error(`未知参数：${a}`);
    if (val == null) {
      val = argv[++i];
      if (val == null) throw new Error(`参数 ${a} 缺少值`);
    }
    if (a === '--db') out.db = val;
    else if (a === '--out') out.out = val;
    else if (a === '--sessions-dir') out.sessionsDir = val;
    else if (a === '--memory-dir') out.memoryDir = val;
    else if (a === '--state-dir') out.stateDir = val;
    else if (a === '--max-sessions') out.maxSessions = Number(val);
    else if (a === '--since') out.since = val;
    else if (a === '--sources') out.sources = String(val).split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--rules') out.rules = val;
    else if (a === '--config') out.config = val;
  }
  return out;
}

// ────────────────────────────────────────────────────────────── 规则配置（§ 写死审查）
// correction 的「句子关键词」不再写死在解析逻辑里：结构判据（tool/result isError=true）为主，
// 词表只是可配置兜底；timeline 段标记也可配置。默认值 = 旧行为 + 结构判据。
const DEFAULT_RULES = Object.freeze({
  sessionLog: {
    correction: {
      structural: { enabled: true, recordWhen: 'isError', excludeToolNames: [] },
      markers: ['说话前检查', '该私聊', '先别发', '别在群里'],
    },
    timeline: { heading: '【环境时间线】', innerHeadings: ['【此刻】'] },
  },
  redaction: {
    exactSecretSources: ['state/console-token', 'state/social-v2.json', 'config.json'],
    extraSecretFiles: [],
  },
});

function loadRules(rulesPath) {
  const base = {
    sessionLog: {
      correction: {
        structural: { ...DEFAULT_RULES.sessionLog.correction.structural },
        markers: [...DEFAULT_RULES.sessionLog.correction.markers],
      },
      timeline: {
        heading: DEFAULT_RULES.sessionLog.timeline.heading,
        innerHeadings: [...DEFAULT_RULES.sessionLog.timeline.innerHeadings],
      },
    },
    redaction: {
      exactSecretSources: [...DEFAULT_RULES.redaction.exactSecretSources],
      extraSecretFiles: [...DEFAULT_RULES.redaction.extraSecretFiles],
    },
  };
  const warnings = [];
  let file = null;
  const p = path.resolve(rulesPath || DEFAULT_RULES_PATH);
  try {
    file = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (err) {
    if (fs.existsSync(p)) warnings.push(`规则文件解析失败（用默认规则）：${p}：${err.message}`);
    else warnings.push(`规则文件不存在（用默认规则）：${p}`);
  }
  if (file && typeof file === 'object') {
    const corr = file?.sessionLog?.correction;
    if (corr && typeof corr === 'object') {
      if (corr.structural && typeof corr.structural === 'object') {
        base.sessionLog.correction.structural = {
          ...base.sessionLog.correction.structural,
          ...corr.structural,
          enabled: corr.structural.enabled !== false,
          excludeToolNames: Array.isArray(corr.structural.excludeToolNames)
            ? corr.structural.excludeToolNames.map((x) => String(x)).filter(Boolean)
            : [],
        };
      }
      if (Array.isArray(corr.markers)) {
        base.sessionLog.correction.markers = corr.markers.map((x) => String(x)).filter(Boolean);
      }
    }
    const tl = file?.sessionLog?.timeline;
    if (tl && typeof tl === 'object') {
      if (typeof tl.heading === 'string' && tl.heading.trim()) base.sessionLog.timeline.heading = tl.heading.trim();
      if (Array.isArray(tl.innerHeadings)) {
        base.sessionLog.timeline.innerHeadings = tl.innerHeadings.map((x) => String(x)).filter(Boolean);
      }
    }
    const rd = file?.redaction;
    if (rd && typeof rd === 'object') {
      if (Array.isArray(rd.exactSecretSources)) {
        base.redaction.exactSecretSources = rd.exactSecretSources.map((x) => String(x)).filter(Boolean);
      }
      if (Array.isArray(rd.extraSecretFiles)) {
        base.redaction.extraSecretFiles = rd.extraSecretFiles.map((x) => String(x)).filter(Boolean);
      }
    }
  }
  return { rules: base, rulesPath: p, warnings };
}

// ────────────────────────────────────────────────────────────── 脱敏（契约 §6）
// 写库前替换 token/key；规则要求幂等（redact(redact(x)) === redact(x)）。
// 三层：①已知凭据精确值（state/console-token、config token、social-v2 agentToken）→ 原样替换；
// ②结构规则（24+ 字母数字串、随机 token 同形串、sk-/Bearer、URL 编码 key）→ 正则替换；
// ③URL 解码视图再过一遍结构规则（防 ?token%3D… 之类编码绕过）。
const REDACTED = '[REDACTED]';

// 精确值脱敏：由 main() 在构建前从生产凭据文件收集（不打印、不落盘）。
let EXACT_SECRETS = [];
function setExactSecrets(values) {
  EXACT_SECRETS = (Array.isArray(values) ? values : [])
    .map((v) => String(v ?? '').trim())
    .filter((v) => v.length >= 8)
    .sort((a, b) => b.length - a.length)
    .slice(0, 5000);
}

/** 「像随机 token」的 16~23 位字母数字串（console-token 同形；24+ 走统一规则）。 */
function looksLikeRandomToken(s) {
  if (!/^[A-Za-z0-9]{16,23}$/.test(s)) return false;
  if (/^[A-Z]{16,23}$/.test(s)) return true; // 全大写长串（如 23 位 token）
  const letters = s.replace(/[0-9]/g, '');
  if (!/[A-Z]/.test(letters) || !/[a-z]/.test(letters)) return false;
  let switches = 0;
  for (let i = 1; i < s.length; i += 1) {
    const prev = s[i - 1];
    const cur = s[i];
    if (!/[A-Za-z]/.test(prev) || !/[A-Za-z]/.test(cur)) continue;
    const prevLower = prev >= 'a' && prev <= 'z';
    const curLower = cur >= 'a' && cur <= 'z';
    if (prevLower !== curLower) switches += 1;
  }
  return switches >= 6;
}

const SECRET_RULES = [
  // sk-... 类 API key（前缀大小写都算：SK-/Sk- 一样脱敏）
  [/\bsk-[A-Za-z0-9_-]{6,}\b/gi, REDACTED],
  // Bearer <token>
  [/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, `Bearer ${REDACTED}`],
  // 常见厂商前缀
  [/\b(?:ghp|gho|ghu|ghs|github_pat|AKIA|xox[baprs])[-_]?[A-Za-z0-9]{16,}\b/g, REDACTED],
  // URL 编码形态：?token%3Dxxxx / token%3Axxxx（编码分隔符 + 值）
  [/((?:token|api[_-]?key|secret|password|authorization|access[_-]?token)\s*(?:%3D|%3d|%3A|%3a)\s*)((?:[A-Za-z0-9_\-+/=.~]|%[0-9A-Fa-f]{2}){8,})/gi, `$1${REDACTED}`],
  // 明确标注的 token/key/密钥/令牌：把冒号后的值替换掉（值至少 8 位）
  [/((?:token|api[_-]?key|secret|password|authorization|access[_-]?token|令牌|密钥|口令)\s*[:=：]\s*["'`]?)([A-Za-z0-9_\-+/=.]{8,})/gi, `$1${REDACTED}`],
  // 长十六进制串（32+，QQ token/私聊 token 都是这种）
  [/\b[A-Fa-f0-9]{32,}\b/g, REDACTED],
  // 24+ 位字母数字串统一脱敏（不再要求同时含数字；纯字母 32 位密钥也盖住）
  [/\b[A-Za-z0-9]{24,}\b/g, REDACTED],
];

function applyExactSecrets(s) {
  let out = s;
  for (const secret of EXACT_SECRETS) {
    if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  }
  return out;
}

/** 结构规则 + 16~23 位随机 token 同形串。 */
function applySecretRules(input) {
  let s = String(input ?? '');
  for (const [re, rep] of SECRET_RULES) s = s.replace(re, rep);
  // 16~23 位 console-token 同形串（24+ 已被上一条统一规则覆盖）。
  s = s.replace(/\b[A-Za-z0-9]{16,23}\b/g, (m) => (looksLikeRandomToken(m) ? REDACTED : m));
  return s;
}

function redact(input) {
  let s = String(input ?? '');
  s = applySecretRules(applyExactSecrets(s));
  // URL 解码后再过一遍：解码视图里还能看出凭据形态时，把原文里的 key/编码值也抹掉。
  let decoded = null;
  try {
    decoded = decodeURIComponent(s);
  } catch {
    decoded = null;
  }
  if (decoded && decoded !== s) {
    const decodedRedacted = applySecretRules(applyExactSecrets(decoded));
    if (decodedRedacted !== decoded) {
      // 原文里的 key/值可能是 URL 编码的：再跑一次结构规则（含 token%3D 规则）兜底。
      s = applySecretRules(s);
    }
  }
  return s;
}

// ── 精确凭据收集（只收集、只替换；绝不打印值）──────────────────────
function walkJsonSecrets(node, depth, add, inSecretScope = false) {
  if (!node || typeof node !== 'object' || depth > 8) return;
  for (const [k, v] of Object.entries(node)) {
    // 键名像凭据才算；排除 apiKeyEnv / tokenName / tokenUrl 这类「配置项名不是凭据本身」。
    const keyLooksSecret = /token|api[_-]?key|secret|password|authorization/i.test(k)
      && !/(?:env|name|url|path|header|type|prefix)$$/i.test(k);
    if (typeof v === 'string') {
      if (v.length >= 8 && (inSecretScope || keyLooksSecret)) add(v);
    } else if (v && typeof v === 'object') {
      // 形如 {"agentTokens": {"<会话key>": "<token>"}} 的映射：token 在值里，键名是会话。
      walkJsonSecrets(v, depth + 1, add, inSecretScope || keyLooksSecret);
    }
  }
}

/**
 * 收集需要精确替换的凭据值。
 * @param {{root:string, stateDir:string, configPath:string, rules:object}} opts
 * @returns {{values:string[], warnings:string[]}}
 */
function collectExactSecrets({ root, stateDir, configPath, rules }) {
  const values = new Set();
  const warnings = [];
  const add = (v) => {
    const s = String(v ?? '').trim();
    if (s.length >= 8 && s.length <= 512) values.add(s);
  };
  const readFirstLine = (file) => {
    try {
      const first = String(fs.readFileSync(file, 'utf8')).split(/\r?\n/)[0].trim();
      add(first);
    } catch { /* 缺文件不打扰 */ }
  };
  const readJson = (file) => {
    try {
      walkJsonSecrets(JSON.parse(fs.readFileSync(file, 'utf8')), 0, add);
    } catch { /* 缺文件/坏 JSON 不打扰 */ }
  };
  const resolveSource = (rel) => {
    if (path.isAbsolute(rel)) return rel;
    // state/* 按 stateDir 的上级解析（默认 = repo 根；测试用 --state-dir 时指向夹具）
    if (rel.startsWith('state/')) return path.join(path.dirname(stateDir), rel);
    return path.join(root, rel);
  };
  const sources = Array.isArray(rules?.redaction?.exactSecretSources) ? rules.redaction.exactSecretSources : [];
  for (const rel of sources) {
    const abs = String(rel) === 'config.json' && configPath ? configPath : resolveSource(String(rel));
    if (!fs.existsSync(abs)) continue;
    if (/console-token$/.test(rel) || !/\.json$/.test(abs)) readFirstLine(abs);
    else readJson(abs);
  }
  for (const rel of Array.isArray(rules?.redaction?.extraSecretFiles) ? rules.redaction.extraSecretFiles : []) {
    const abs = resolveSource(String(rel));
    if (!fs.existsSync(abs)) { warnings.push(`额外凭据文件不存在：${rel}`); continue; }
    for (const line of String(fs.readFileSync(abs, 'utf8')).split(/\r?\n/)) add(line);
  }
  // 精确值的 URL 编码变体也纳入（编码后长度会变，>=8 才收）。
  for (const v of [...values]) {
    try {
      const enc = encodeURIComponent(v);
      if (enc !== v) add(enc);
    } catch { /* ignore */ }
  }
  return { values: [...values], warnings };
}

// ────────────────────────────────────────────────────────────── CJK bigram（契约 §1）
const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u;
const CJK_RUN_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]+/g;

/** 把文本切成 CJK 2 字 token（单字残留保留），返回 token 数组。 */
function cjkBigrams(text) {
  const tokens = [];
  const runs = String(text ?? '').match(CJK_RUN_RE) || [];
  for (const run of runs) {
    if (run.length === 1) { tokens.push(run); continue; }
    for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2));
  }
  return tokens;
}

// ────────────────────────────────────────────────────────────── 会话解析辅助
const SEND_TOOLS = new Set([
  // 契约 §2 明确列出的四个
  'qq_send_message', 'qq_reply', 'qq_send_private_message', 'qq_send_group_message',
  // 结构相同的其它 QQ 发送工具（有文本预览的也记下来，更完整；无文本的自然跳过）
  'qq_send_burst', 'qq_send_image', 'qq_send_screenshot', 'qq_send_voice',
]);
// correction 的句子关键词是「可配置兜底」，结构判据（isError）才是主信号（见 history-index-rules.json）。
const DEFAULT_CORRECTION_MARKERS = ['说话前检查', '该私聊', '先别发', '别在群里'];

/** 把 mcp__<server>__<tool> 归一成 <tool>。 */
function baseToolName(name) {
  const n = String(name ?? '');
  const m = /^mcp__.+?__(.+)$/.exec(n);
  return m ? m[1] : n;
}

function argText(args, keys) {
  const parts = [];
  for (const k of keys) {
    const v = args?.[k];
    if (v == null) continue;
    if (Array.isArray(v)) for (const item of v) { if (item != null && String(item).trim()) parts.push(String(item)); }
    else if (typeof v === 'string' || typeof v === 'number') { if (String(v).trim()) parts.push(String(v)); }
  }
  return parts.join('\n').trim();
}

function parseToolArguments(raw) {
  if (raw == null) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw)); } catch { return null; }
}

function convFromToolArgs(baseName, args) {
  const key = typeof args?.key === 'string' ? args.key.trim() : '';
  if (/^(private|group):\d+$/.test(key)) return key;
  if (/^(private|group):\d+$/.test(String(args?.conversationKey ?? ''))) return String(args.conversationKey);
  const groupId = args?.groupId ?? args?.group_id;
  if (groupId != null && /^\d+$/.test(String(groupId))) return `group:${groupId}`;
  const userId = args?.userId ?? args?.user_id;
  if (userId != null && /^\d+$/.test(String(userId))) return `private:${userId}`;
  return null;
}

function visibilityOfConv(conv) {
  if (typeof conv === 'string' && /^group:\d+$/.test(conv)) return conv;       // group:<群号>
  if (typeof conv === 'string' && /^private:\d+$/.test(conv)) return 'private';
  return 'private'; // 无会话/自己写的东西一律按私密处理（fail-closed）
}

/** 契约定死的 conv 只有 private:<qq> / group:<群号> / unknown；其它一律归 unknown。 */
function normalizeConv(conv) {
  const c = String(conv ?? '').trim();
  return /^(private|group):\d+$/.test(c) ? c : 'unknown';
}

const PROMPT_TIME_RE = /【当前时间】\s*(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/;
const CONV_MARKER_RES = [
  /【本轮会话】\s*((?:private|group):\d+)/,
  /【唤醒】\s*((?:private|group):\d+)/,
];
const RECENT_LINE_RE = /^- (\d+) (分钟|小时|天)前 (群友|管理员|你) (.+)$/;
const RECENT_UNIT_MS = { 分钟: 60000, 小时: 3600e3, 天: DAY_MS };

function parsePromptTime(text) {
  const m = PROMPT_TIME_RE.exec(text);
  if (!m) return 0;
  const [, y, mo, d, h, mi, se] = m;
  const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h) - 8, Number(mi), Number(se || 0));
  return Number.isFinite(ms) ? ms : 0;
}

function parseConvMarker(text) {
  for (const re of CONV_MARKER_RES) {
    const m = re.exec(text);
    if (m) return m[1];
  }
  return null;
}

/**
 * 只解析【环境时间线】段内的「- N 小时/分钟/天前 群友|管理员|你 …」行。
 *
 * 为什么必须限定段：她会把研究笔记（【你查到的东西】）、回顾（【最近回顾】）等注入块
 * 读进 prompt；如果这些块里恰好有同形行（例如笔记原文「- 2 小时前 管理员 …」），
 * 全 prompt 扫会把注入内容回灌成「管理员说过」。这里从 timeline 标题开始，
 * 遇到下一个【…】标题（timeline 内部子标题如【此刻】除外）即结束；只认第一个标题，
 * 防止注入块里伪造一个【环境时间线】重新开段。
 */
function extractRecentLines(text, promptAt, timelineRules = {}) {
  const heading = String(timelineRules.heading || '【环境时间线】').trim() || '【环境时间线】';
  const inner = new Set(Array.isArray(timelineRules.innerHeadings) ? timelineRules.innerHeadings : ['【此刻】']);
  const out = [];
  let inSection = false;
  let seenHeading = false;
  for (const line of String(text).split('\n')) {
    if (!inSection && !seenHeading && line.startsWith(heading)) {
      inSection = true;
      seenHeading = true;
      continue;
    }
    if (!inSection) continue;
    if (/^【/.test(line)) {
      const upper = line.trim();
      const isInner = [...inner].some((h) => upper.startsWith(h));
      if (!isInner) { inSection = false; continue; }
    }
    const m = RECENT_LINE_RE.exec(line);
    if (!m) continue;
    const n = Number(m[1]);
    const who = m[3];
    const body = m[4].trim();
    if (!body || !Number.isFinite(n)) continue;
    out.push({
      at: promptAt > 0 ? promptAt - n * RECENT_UNIT_MS[m[2]] : 0,
      speaker: who === '你' ? 'self' : (who === '管理员' ? 'owner' : 'other'),
      text: body,
    });
  }
  return out;
}

// ────────────────────────────────────────────────────────────── 会话事件 → docs
/**
 * 流式读一个 session.v4.jsonl[.zstd]，产出 docs。
 *
 * 归属（P1 安全修复）：note / correction 的 conv 用**该 turn 的【本轮会话】marker**，
 * turnKeys（同 turn 最近一次 tool/call 的 key）只用于 sent；marker 缺失时才回退。
 * 原因：私聊会话里向群发一条时，同 turn 的 tool/call key 是群号，用它会把她私聊里的
 * 自述/被纠正内容标成群可见。
 *
 * 解码（P2 修复）：zstd 的 close/退出码要等流真正结束再汇总；坏/截断文件计入 errors，
 * 让 build status 非 ok（以前 close 回调晚于调用方拷贝 errors，坏文件被静默跳过）。
 */
async function parseSessionFile(file, stats, rules = null) {
  const isZstd = /\.zstd$/i.test(file);
  const timelineRules = rules?.sessionLog?.timeline || {};
  const correctionRules = rules?.sessionLog?.correction || {};
  const correctionMarkers = Array.isArray(correctionRules.markers) && correctionRules.markers.length
    ? correctionRules.markers
    : DEFAULT_CORRECTION_MARKERS;
  const structuralEnabled = correctionRules.structural?.enabled !== false;
  const excludedTools = new Set(
    Array.isArray(correctionRules.structural?.excludeToolNames) ? correctionRules.structural.excludeToolNames : [],
  );
  let child = null;
  let input;
  let zstdExit = null; // Promise<{code:number|null, error?:Error}>
  let rlError = null;
  let childClosed = Promise.resolve();
  if (isZstd) {
    child = spawn(ZSTD, ['-dc', file], { stdio: ['ignore', 'pipe', 'ignore'] });
    childClosed = new Promise((resolve) => {
      let settled = false;
      const done = (value) => { if (!settled) { settled = true; resolve(value); } };
      child.once('error', (err) => {
        stats.errors.push(`zstd 启动失败 ${path.basename(file)}: ${err.message}`);
        done({ code: null, error: err });
      });
      child.once('close', (code, signal) => done({ code, signal }));
    });
    input = child.stdout;
  } else {
    input = fs.createReadStream(file);
  }
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('error', (err) => { rlError = err; stats.errors.push(`读取失败 ${path.basename(file)}: ${err.message}`); });
  const docs = [];
  const turnKeys = new Map();      // turn -> 最近一次 tool/call 的 conv key（只给 sent 兜底用）
  const turnMarker = new Map();    // turn -> prompt 里的【本轮会话】标记（note/correction 归属依据）
  let sessionLastMarker = null;    // 最近一次见过的【本轮会话】标记（marker 缺失的 turn 用它兜底）
  const callToolNames = new Map(); // callId -> 归一化 tool 名（tool/result 里拿不到 name）
  const sessionKeys = new Set();   // 整个 session 出现的会话 key
  let header = null;
  let curTurn = 0;
  let lineNo = 0;
  try {
    for await (const line of rl) {
      lineNo++;
      if (!line || !line.trim()) continue;
      stats.lines++;
      let ev;
      try { ev = JSON.parse(line); } catch { stats.parseErrors++; continue; }
      if (!ev || typeof ev !== 'object') continue;
      const type = ev.type;
      const t = Number(ev.time) || 0;
      const d = ev.data || {};

      if (type === 'session') { header = ev; continue; }
      if (type === 'turn/start') { curTurn = Number(d.turn) || curTurn + 1; continue; }

      if (type === 'tool/call') {
        const args = parseToolArguments(d.arguments);
        const base = baseToolName(d.name);
        if (d.callId != null) callToolNames.set(String(d.callId), base);
        const conv = convFromToolArgs(base, args || {});
        if (conv) {
          turnKeys.set(curTurn, conv);
          sessionKeys.add(conv);
        }
        if (SEND_TOOLS.has(base)) {
          const text = argText(args, ['messages', 'message', 'text', 'label']);
          if (text) {
            // sent 的 conv 优先用工具参数里的 key（跨会话发送时那是目标会话）；
            // 参数里没有 key（部分发送工具只发当前会话）时，用本 turn 的会话 marker 兜底。
            const sendConv = conv || turnMarker.get(curTurn) || null;
            docs.push({
              _turn: curTurn,
              kind: 'sent', speaker: 'self', at: t, conv: sendConv, text,
              src: 'session-log', srcRef: String(d.callId || `seq:${ev.seq ?? lineNo}`),
              // 稳定 id：内容 + 时间（重复构建不变；callId 不进 hash，避免重放会话时重复）
              idParts: ['sent', sendConv || '', t, text],
            });
          }
        }
        continue;
      }

      if (type === 'tool/result') {
        const msg = d.message || {};
        const isError = msg.isError === true || d.isError === true;
        if (!isError) continue;
        const text = (msg.content || []).filter((c) => c && c.type === 'text').map((c) => String(c.text || '')).join('\n').trim();
        if (!text) continue;
        const callId = String(msg.toolCallId || d.toolCallId || '');
        const toolName = callToolNames.get(callId) || '';
        if (toolName && excludedTools.has(toolName)) continue;
        // 结构判据：isError 本身就是「被系统拒绝/纠正」的信号，reason 原文入库；
        // 词表只在 structural.enabled=false 时当兜底（配置见 history-index-rules.json）。
        const matchedMarker = correctionMarkers.some((k) => text.includes(k));
        if (!structuralEnabled && !matchedMarker) continue;
        docs.push({
          _turn: curTurn,
          kind: 'correction', speaker: 'system', at: t, conv: turnMarker.get(curTurn) || sessionLastMarker || null, text,
          structural: matchedMarker ? 'marker' : 'isError',
          src: 'session-log', srcRef: String(callId || `seq:${ev.seq ?? lineNo}`),
          idParts: ['correction', t, text],
        });
        continue;
      }

      if (type === 'user/message') {
        const texts = (d.content || []).filter((c) => c && c.type === 'text').map((c) => String(c.text || ''));
        const full = texts.join('\n');
        if (!full) continue;
        const promptAt = parsePromptTime(full) || t;
        const conv = parseConvMarker(full);
        if (conv) {
          turnMarker.set(curTurn, conv);
          sessionLastMarker = conv;
          sessionKeys.add(conv);
        }
        const recent = extractRecentLines(full, promptAt, timelineRules);
        for (const r of recent) {
          docs.push({
            _turn: curTurn,
            kind: 'msg', speaker: r.speaker, at: r.at, conv, text: r.text,
            src: 'session-log', srcRef: `seq:${ev.seq ?? lineNo}`,
            // 契约：user/message 提取的最近消息按 (conv,text) 去重（时间只是近似）
            dedupe: 'convText',
            idParts: ['msg', r.speaker, r.text, conv || 'unknown'],
          });
        }
        continue;
      }

      if (type === 'assistant/message') {
        const content = d.message?.content || d.content || [];
        const text = (Array.isArray(content) ? content : [])
          .filter((c) => c && c.type === 'text')
          .map((c) => String(c.text || '')).join('').trim();
        if (!text) continue;
        docs.push({
          _turn: curTurn,
          kind: 'note', speaker: 'self', at: t, conv: turnMarker.get(curTurn) || sessionLastMarker || null, text,
          src: 'session-log', srcRef: `seq:${ev.seq ?? lineNo}`,
          idParts: ['note', t, text],
        });
        continue;
      }
    }
  } catch (err) {
    stats.errors.push(`解析会话失败 ${path.basename(file)}: ${err.message}`);
  } finally {
    rl.close();
  }
  // zstd 的退出码必须等 close：坏/截断文件以前在 for-await 结束后才 push，调用方已经拷走 errors。
  if (child) {
    const exit = await childClosed;
    if (exit && exit.code !== 0 && exit.code !== null) {
      stats.errors.push(`zstd 退出码 ${exit.code}${exit.signal ? `/${exit.signal}` : ''}：${path.basename(file)}（文件损坏或被截断，已索引部分仅作降级）`);
    }
  }
  if (rlError) stats.errors.push(`读取中断 ${path.basename(file)}: ${rlError.message}`);
  return { header, docs, turnKeys, turnMarker, callToolNames, sessionKeys, lastMarker: sessionLastMarker };
}

// ────────────────────────────────────────────────────────────── 建库
const DDL = `
CREATE TABLE IF NOT EXISTS docs(
  id TEXT PRIMARY KEY,
  at INTEGER,
  day TEXT,
  conv TEXT,
  kind TEXT,
  speaker TEXT,
  text TEXT,
  src TEXT,
  srcRef TEXT,
  visibility TEXT
);
CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(text, content='docs', content_rowid='rowid', tokenize='unicode61');
CREATE TABLE IF NOT EXISTS docs_bi(doc_rowid INTEGER, bi TEXT);
CREATE VIRTUAL TABLE IF NOT EXISTS docs_bi_fts USING fts5(bi, content='docs_bi', content_rowid='doc_rowid', tokenize='unicode61');
CREATE INDEX IF NOT EXISTS idx_docs_time ON docs(at);
CREATE INDEX IF NOT EXISTS idx_docs_conv ON docs(conv, at);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
`;

/** 只保留最近 N 份备份：state/backups/history-index-<ts>/ 目录 + 旧式 <db>.bak-* 文件都算。 */
function pruneOldBackups(dbPath, keep = BACKUP_KEEP) {
  const dir = path.dirname(dbPath);
  const base = path.basename(dbPath);
  const removed = [];
  // ① 新式备份目录：<db 目录>/backups/history-index-<ts>/
  const backupsRoot = path.join(dir, 'backups');
  try {
    const entries = fs.readdirSync(backupsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^history-index-\d{8}-\d{6}/.test(e.name))
      .map((e) => ({ name: e.name, file: path.join(backupsRoot, e.name) }))
      .sort((a, b) => (a.name < b.name ? 1 : -1)); // 新→旧
    for (const item of entries.slice(Math.max(0, keep))) {
      fs.rmSync(item.file, { recursive: true, force: true });
      removed.push(item.name);
    }
  } catch { /* 没有备份目录 */ }
  // ② 旧式备份文件：<db>.bak-*
  try {
    const files = fs.readdirSync(dir)
      .filter((f) => f.startsWith(`${base}.bak-`))
      .map((f) => ({ f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const item of files.slice(Math.max(0, keep))) {
      fs.rmSync(path.join(dir, item.f), { force: true });
      removed.push(item.f);
    }
  } catch { /* ignore */ }
  return removed;
}

/** 文件/目录名时间戳：20261205-031532-123（秒级 + 毫秒），连续重建也不撞名。 */
function fileStamp() {
  const now = new Date();
  return `${now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-').replace(/Z$/, '')}-${String(now.getMilliseconds()).padStart(3, '0')}`;
}

function backupOldDb(dbPath) {
  const stamp = fileStamp();
  const backupDir = path.join(path.dirname(dbPath), 'backups', `history-index-${stamp}`);
  fs.mkdirSync(backupDir, { recursive: true, mode: DIR_MODE_PRIVATE });
  try { fs.chmodSync(backupDir, DIR_MODE_PRIVATE); } catch { /* ignore */ }
  const backup = path.join(backupDir, path.basename(dbPath));
  fs.renameSync(dbPath, backup);
  try { fs.chmodSync(backup, FILE_MODE_PRIVATE); } catch { /* ignore */ }
  return backup;
}

/** 清掉 SIGKILL/断电留下的陈旧回滚副本（>30 分钟），避免没人收拾的 22MB 临时文件。 */
function cleanupStaleRestoreCopies(dir) {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/^\.history-index-restore-.+\.sqlite$/.test(name)) continue;
      const file = path.join(dir, name);
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > REBUILD_RESTORE_TTL_MS) fs.rmSync(file, { force: true });
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/**
 * 构建/进程异常时把重建前的临时副本换回 dbPath（旧索引恢复生效）。
 * @returns {null | {restoredFrom?:string, backupPath?:string, reason?:string, error?:string}}
 */
function restoreRebuildDb(reason = '') {
  const state = ACTIVE_REBUILD;
  if (!state) return null;
  ACTIVE_REBUILD = null;
  try {
    if (ACTIVE_DB) {
      try { ACTIVE_DB.close(); } catch { /* ignore */ }
      ACTIVE_DB = null;
    }
  } catch { /* ignore */ }
  try {
    if (!fs.existsSync(state.restoreCopy)) {
      return { error: 'restore_copy_missing', restoreFrom: state.restoreCopy, backupPath: state.backup, dbPath: state.dbPath, reason };
    }
    fs.renameSync(state.restoreCopy, state.dbPath);
    try { fs.chmodSync(state.dbPath, FILE_MODE_PRIVATE); } catch { /* ignore */ }
    return { restoredFrom: state.restoreCopy, backupPath: state.backup, dbPath: state.dbPath, reason };
  } catch (err) {
    return { error: err.message, restoreFrom: state.restoreCopy, backupPath: state.backup, dbPath: state.dbPath, reason };
  }
}

/** 构建成功：删临时回滚副本（保留 state/backups 里的正式备份）。 */
function discardRebuildRestoreCopy() {
  const state = ACTIVE_REBUILD;
  ACTIVE_REBUILD = null;
  if (!state?.restoreCopy) return;
  try { fs.rmSync(state.restoreCopy, { force: true }); } catch { /* ignore */ }
}

function openDb(dbPath, { rebuild } = {}) {
  ensureDir(path.dirname(dbPath));
  let backup = null;
  let restoreCopy = null;
  if (rebuild && fs.existsSync(dbPath)) {
    const dir = path.dirname(dbPath);
    cleanupStaleRestoreCopies(dir);
    // ① 先复制一份临时回滚副本（复制成功后才动旧库）——SIGKILL 也不会丢回滚能力
    restoreCopy = path.join(dir, `.history-index-restore-${fileStamp()}.sqlite`);
    fs.copyFileSync(dbPath, restoreCopy);
    try { fs.chmodSync(restoreCopy, FILE_MODE_PRIVATE); } catch { /* ignore */ }
    // ② 旧库改名进 state/backups/history-index-<ts>/ 作为正式备份
    backup = backupOldDb(dbPath);
    pruneOldBackups(dbPath, BACKUP_KEEP);
    ACTIVE_REBUILD = { dbPath, restoreCopy, backup };
  }
  const db = new DatabaseSync(dbPath);
  // 单文件产物（不驻留 -wal/-shm），只读查询最稳
  db.exec('PRAGMA journal_mode = DELETE;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(DDL);
  db._backupPath = backup;
  db._restoreCopy = restoreCopy;
  ACTIVE_DB = db;
  return db;
}

function createWriter(db) {
  const insert = db.prepare(
    'INSERT OR IGNORE INTO docs(id,at,day,conv,kind,speaker,text,src,srcRef,visibility) VALUES(?,?,?,?,?,?,?,?,?,?)',
  );
  const pickRowid = db.prepare('SELECT rowid FROM docs WHERE id = ?');
  const insFts = db.prepare('INSERT INTO docs_fts(rowid, text) VALUES(?, ?)');
  const insBi = db.prepare('INSERT INTO docs_bi(rowid, doc_rowid, bi) VALUES(?, ?, ?)');
  const insBiFts = db.prepare('INSERT INTO docs_bi_fts(rowid, bi) VALUES(?, ?)');

  // 已有内容 → 去重集合（增量重建时保持幂等）
  const exactSet = new Set();        // (conv,at,text)
  const convTextSet = new Set();     // (conv,text) —— session-log 的 msg 近似时间行（原文）
  const convNormTextSet = new Set(); // (conv,text) —— 去尾部省略号后的 session msg 行
  const inboxTextSet = new Set();    // (conv,text) —— inbox 精确消息（原文）
  const inboxNormTextSet = new Set();// (conv,text) —— inbox 去尾部省略号后的文本
  const inboxPrefixIndex = new Map();// conv -> Map(prefix -> [去尾省略号文本])，压掉「会话截断行 vs inbox 全文」
  const readExisting = () => {
    for (const row of db.prepare('SELECT conv, at, text, kind, src FROM docs').all()) {
      const conv = String(row.conv ?? '');
      const at = Number(row.at ?? 0);
      const text = String(row.text ?? '');
      exactSet.add(exactKey(conv, at, text));
      if (row.kind === 'msg' && row.src === 'session-log') {
        convTextSet.add(convTextKey(conv, text));
        const norm = stripTruncationSuffix(text);
        if (norm) convNormTextSet.add(convTextKey(conv, norm));
      }
      if (row.kind === 'msg' && row.src === 'inbox') addInboxText(conv, text);
    }
  };

  const rememberSessionMsg = (conv, text) => {
    convTextSet.add(convTextKey(conv, text));
    const norm = stripTruncationSuffix(text);
    if (norm) convNormTextSet.add(convTextKey(conv, norm));
  };

  /** inbox 文本入集合（供「会话最近消息行」压重；先建 inbox 再写 session）。 */
  function addInboxText(conv, rawText) {
    inboxTextSet.add(convTextKey(conv, rawText));
    const norm = stripTruncationSuffix(rawText);
    if (!norm) return;
    inboxNormTextSet.add(convTextKey(conv, norm));
    let map = inboxPrefixIndex.get(conv);
    if (!map) { map = new Map(); inboxPrefixIndex.set(conv, map); }
    // 同时登记 2~4 字前缀：会话近况行只截到 ~10 字，取全文前 4 字做桶，短行也能命中。
    for (let len = Math.min(4, norm.length); len >= 2; len -= 1) {
      const key = norm.slice(0, len);
      const arr = map.get(key) || [];
      arr.push(norm);
      map.set(key, arr);
    }
    if (norm.length === 1) {
      const arr = map.get(norm) || [];
      arr.push(norm);
      map.set(norm, arr);
    }
  }

  /**
   * 会话近况行是否与 inbox 同句（含截断前缀匹配：`…` 去掉后是 inbox 全文的前缀）。
   * 只做单向「session 截断行 → inbox 全文」：反向前缀会把「好」这种短 inbox 消息
   * 吞掉「好，我这就睡」这类更长的 session 行；短句一律交给精确匹配。
   */
  function inboxHasText(conv, text) {
    if (inboxTextSet.has(convTextKey(conv, text))) return true;
    const norm = stripTruncationSuffix(text);
    if (!norm) return false;
    if (inboxNormTextSet.has(convTextKey(conv, norm))) return true;
    // prompt 里被截断的近况行通常 ~10 字；太短的句子不参与前缀匹配，防误杀。
    if (norm.length < 6) return false;
    const map = inboxPrefixIndex.get(conv);
    if (!map) return false;
    const key = norm.length >= 4 ? norm.slice(0, 4) : norm;
    const candidates = map.get(key) || [];
    for (const full of candidates) {
      if (full.length > norm.length && full.startsWith(norm)) return true;
    }
    return false;
  }

  readExisting();

  return {
    sets: { exactSet, convTextSet, convNormTextSet, inboxTextSet, inboxNormTextSet, inboxPrefixIndex },
    begin() { db.exec('BEGIN'); },
    commit() { db.exec('COMMIT'); },
    /**
     * 写入一条 doc（脱敏 + 截断 + 去重 + 影子 FTS）。
     * @returns {'inserted'|'duplicate'|'skipped'}
     */
    add(doc) {
      const conv = normalizeConv(doc.conv);
      const at = Number.isFinite(Number(doc.at)) ? Math.max(0, Math.round(Number(doc.at))) : 0;
      const text = truncateText(redact(doc.text));
      if (!text.trim()) return 'skipped';
      const kind = String(doc.kind || 'note');
      const speaker = String(doc.speaker || 'system');
      const src = String(doc.src || 'unknown');
      const srcRef = String(doc.srcRef == null ? '' : doc.srcRef);
      const visibility = String(doc.visibility || visibilityOfConv(conv));

      // 去重（契约：同一 (conv, at, text) 只存一条；会话最近消息行按 (conv,text) 近似去重）
      const ek = exactKey(conv, at, text);
      const ck = convTextKey(conv, text);
      if (doc.dedupe === 'convText') {
        if (convTextSet.has(ck)) return 'duplicate';
        const norm = stripTruncationSuffix(text);
        if (norm && convNormTextSet.has(convTextKey(conv, norm))) return 'duplicate';
        // 跨源重复（P2 修复）：inbox 先建集合，再写 session 行；
        // inbox 是全文/精确时间，session 行只是 prompt 里被截断的近况摘要 —— 保留 inbox 那条。
        if (conv !== 'unknown' && inboxHasText(conv, text)) return 'duplicate';
      } else if (exactSet.has(ek)) {
        return 'duplicate';
      }

      // 稳定 id：<srcTag>:<hash(内容字段)>；hash 只取来源自带的内容字段，不含行号/文件偏移
      const idParts = Array.isArray(doc.idParts) && doc.idParts.length ? doc.idParts : [kind, conv, at, text];
      const id = hashId(src, idParts);
      const r = insert.run(id, at, dayOf(at), conv, kind, speaker, text, src, srcRef, visibility);
      if (Number(r.changes) === 0) {
        // id 已存在（同一行重复构建）
        exactSet.add(ek);
        if (doc.dedupe === 'convText' || (kind === 'msg' && src === 'session-log')) rememberSessionMsg(conv, text);
        if (kind === 'msg' && src === 'inbox') addInboxText(conv, text);
        return 'duplicate';
      }
      const rowid = pickRowid.get(id).rowid;
      insFts.run(rowid, text);
      const bi = cjkBigrams(text).join(' ');
      if (bi) {
        insBi.run(rowid, rowid, bi);
        insBiFts.run(rowid, bi);
      }
      exactSet.add(ek);
      if (kind === 'msg' && src === 'session-log') rememberSessionMsg(conv, text);
      if (kind === 'msg' && src === 'inbox') addInboxText(conv, text);
      return 'inserted';
    },
    finalize() {
      try { db.exec("INSERT OR REPLACE INTO meta(k, v) VALUES('count', (SELECT COUNT(*) FROM docs));"); } catch { /* ignore */ }
    },
  };
}

function exactKey(conv, at, text) { return `${conv}\u0000${at}\u0000${text}`; }
function convTextKey(conv, text) { return `${conv}\u0000${text}`; }

/**
 * 去掉 prompt 截断留下的尾部省略号（`…`/`...`）。
 * 会话里的「- N 小时前 管理员 …」行被 environmentClip 截到 ~10 字后带 `…`，
 * 去掉尾巴才能与 inbox 全文做前缀匹配去重。
 */
function stripTruncationSuffix(text) {
  let s = String(text ?? '').trim();
  // 截断尾巴可能是 `…`、`...`，或「原句以 . 结尾 + 桥接补 …」形成的 `.…`：
  // 先把省略号段连同类省略号前的尾点一起去掉，再做精确/前缀去重。
  const m = /(?:…+|\.{2,})[\s.。]*$/u.exec(s);
  if (m) s = s.slice(0, m.index);
  return s.replace(/[\s.]+$/u, '').trim();
}

// ────────────────────────────────────────────────────────────── 各来源
function emptySourceStats() {
  return { files: 0, lines: 0, docs: 0, inserted: 0, duplicates: 0, errors: 0, skipped: 0 };
}

/** 1. 她的会话日志。 */
async function indexSessions({ sessionsDir, writer, stats, opts, rules }) {
  const s = stats.sessionLog;
  if (!fs.existsSync(sessionsDir)) { stats.errors.push(`会话目录不存在：${sessionsDir}`); return; }
  let dirs = fs.readdirSync(sessionsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith('session-'))
    .map((e) => e.name)
    .sort();
  const sinceMs = opts.since ? dayStartMs(opts.since) : null;
  // 先按 mtime 升序（老→新），--max-sessions 取“最新 N 个”时截断尾部
  const withFile = [];
  for (const name of dirs) {
    const dir = path.join(sessionsDir, name);
    for (const fname of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
      const f = path.join(dir, fname);
      if (fs.existsSync(f)) { withFile.push({ dir, name, file: f, mtime: fs.statSync(f).mtimeMs }); break; }
    }
  }
  withFile.sort((a, b) => a.mtime - b.mtime);
  let files = withFile;
  if (opts.since && sinceMs != null) files = files.filter((f) => f.mtime >= sinceMs - DAY_MS);
  if (Number.isFinite(opts.maxSessions) && opts.maxSessions > 0) files = files.slice(-Math.floor(opts.maxSessions));

  for (const item of files) {
    if (s.docs >= MAX_DOCS_PER_SOURCE) { stats.errors.push('session-log 达到单来源上限，提前截断'); break; }
    s.files++;
    const parseStats = { parseErrors: 0, errors: [], lines: 0 };
    const parsed = await parseSessionFile(item.file, parseStats, rules);
    s.lines += parseStats.lines;
    stats.parseErrors += parseStats.parseErrors;
    for (const e of parseStats.errors) stats.errors.push(e);
    s.errors += parseStats.errors.length;

    // 只索引她的 QQ 会话（cwd 必须是 her cwd）；PM/子智能体会话整份跳过
    const cwd = String(parsed.header?.cwd || '');
    if (!cwd) {
      s.skipped++;
      stats.warnings.push(`会话缺 header/cwd，跳过：${item.name}`);
      continue;
    }
    if (path.resolve(cwd) !== path.resolve(HER_CWD)) {
      s.skipped++;
      continue;
    }
    const sessionUniqueKey = parsed.sessionKeys.size === 1 ? [...parsed.sessionKeys][0] : null;
    const sessionLastMarker = parsed.lastMarker || null;
    for (const doc of parsed.docs) {
      // conv 归属（P1 安全修复）：
      //   note / correction：只用该 turn 的【本轮会话】marker；marker 缺失时回退「会话内唯一 conv」，
      //     多会话 session 一律 unknown（visibility 按 private fail-closed）。
      //   turnKeys（同 turn 最近一次 tool/call 的 key）**只用于 sent** —— 私聊里向群发送时它是群号，
      //   用它给 note/correction 定可见域会把私聊内容标成群可见。这条不能用 turnKeys 兜底。
      //   sent / msg：解析时已按工具参数 key / marker 定好；这里只兜底。
      let conv = doc.conv || null;
      if (!conv) {
        const marker = parsed.turnMarker.get(doc._turn) || null;
        const turnKey = parsed.turnKeys.get(doc._turn) || null;
        if (doc.kind === 'note' || doc.kind === 'correction') {
          // 解析层已用 marker→上次 marker 兜底；这里只剩「整段 session 一条 marker 都没有」的极早期 doc。
          conv = marker || sessionLastMarker || sessionUniqueKey || 'unknown';
          if (!marker) s.convFallback = (s.convFallback || 0) + 1;
        } else {
          conv = turnKey || marker || sessionUniqueKey || 'unknown';
        }
      }
      const finalDoc = { ...doc, conv, visibility: visibilityOfConv(conv) };
      const r = writer.add(finalDoc);
      s.docs++;
      if (r === 'inserted') s.inserted++;
      else if (r === 'duplicate') s.duplicates++;
      else s.skipped++;
    }
  }
}

/** 2. memory-card-full.jsonl → fact。 */
function indexMemoryFull({ memoryDir, writer, stats }) {
  const s = stats.memoryFull;
  const file = path.join(memoryDir, 'memory-card-full.jsonl');
  if (!fs.existsSync(file)) { stats.warnings.push(`缺 memory-card-full.jsonl（${file}）`); return; }
  s.files = 1;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    s.lines++;
    let rec;
    try { rec = JSON.parse(line); } catch { stats.parseErrors++; s.errors++; continue; }
    if (!rec || !rec.text) continue;
    const conv = String(rec.conversationKey || '').trim()
      || (rec.groupId ? `group:${rec.groupId}` : 'unknown');
    const speaker = ({ 'qq-owner': 'owner', 'qq-self': 'self', 'qq-group': 'other' })[String(rec.source)] || 'system';
    const at = toMs(rec.createdAt) || toMs(rec.lastSeenAt);
    const r = writer.add({
      kind: 'fact', speaker, at, conv: conv || 'unknown', text: rec.text,
      src: 'memory-full', srcRef: String(rec.id || `line:${s.lines}`),
      visibility: visibilityOfConv(conv),
      idParts: ['fact', rec.id || line, conv, at, rec.text],
    });
    s.docs++;
    if (r === 'inserted') s.inserted++; else if (r === 'duplicate') s.duplicates++; else s.skipped++;
  }
}

/** 3. memory-inbox.jsonl(.1) → msg。 */
function indexInbox({ memoryDir, writer, stats }) {
  const s = stats.inbox;
  const files = ['memory-inbox.jsonl.1', 'memory-inbox.jsonl']
    .map((f) => path.join(memoryDir, f)).filter((f) => fs.existsSync(f));
  if (!files.length) { stats.warnings.push(`缺 memory-inbox.jsonl(.1)（${memoryDir}）`); return; }
  s.files = files.length;
  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      s.lines++;
      let rec;
      try { rec = JSON.parse(line); } catch { stats.parseErrors++; s.errors++; continue; }
      if (!rec) continue;
      let text = String(rec.text ?? '').trim();
      if (!text) {
        const media = Array.isArray(rec.media) ? rec.media : [];
        const summaries = media.map((m) => String(m?.summary || '')).filter(Boolean);
        if (!summaries.length) continue;
        text = summaries.join(' ');
      }
      const conv = String(rec.conversationKey || '').trim()
        || (rec.groupId ? `group:${rec.groupId}` : 'unknown');
      const speaker = rec.isSelf ? 'self' : (rec.isOwner ? 'owner' : 'other');
      const at = toMs(rec.at) || toMs(rec.time);
      const r = writer.add({
        kind: 'msg', speaker, at, conv, text,
        src: 'inbox', srcRef: `line:${s.lines}`, visibility: visibilityOfConv(conv),
        idParts: ['inbox', conv, at, text, rec.senderId || '', s.lines],
      });
      s.docs++;
      if (r === 'inserted') s.inserted++; else if (r === 'duplicate') s.duplicates++; else s.skipped++;
    }
  }
}

/** 4. experience/records.jsonl：负向/被纠正 → correction。 */
function indexExperience({ stateDir, writer, stats }) {
  const s = stats.experience;
  const file = path.join(stateDir, 'experience', 'records.jsonl');
  if (!fs.existsSync(file)) { stats.warnings.push(`缺 experience/records.jsonl（${file}）`); return; }
  s.files = 1;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    s.lines++;
    let rec;
    try { rec = JSON.parse(line); } catch { stats.parseErrors++; s.errors++; continue; }
    if (!rec) continue;
    const fb = rec.outcome?.feedback;
    let negative = false;
    if (fb && typeof fb === 'object') {
      const valence = Number(fb.valence);
      const type = String(fb.type || '');
      const direct = fb.direct === true;
      negative = (Number.isFinite(valence) && valence < 0) || type === 'corrected' || ((direct) && type === 'corrected');
    }
    if (!negative) continue;
    const text = String(rec.situation || '').trim();
    if (!text) continue;
    const conv = String(rec.env?.key || '').trim() || 'unknown';
    const at = toMs(rec.at) || toMs(rec.observedAt) || toMs(rec.updatedAt);
    const r = writer.add({
      kind: 'correction', speaker: 'system', at, conv, text,
      src: 'experience', srcRef: String(rec.id || `line:${s.lines}`),
      visibility: visibilityOfConv(conv),
      idParts: ['correction', rec.id || line, conv, at, text],
    });
    s.docs++;
    if (r === 'inserted') s.inserted++; else if (r === 'duplicate') s.duplicates++; else s.skipped++;
  }
}

/** 5. diary / room / narrative。 */
function indexMarkdownNotes({ stateDir, writer, stats }) {
  const mk = (sub, kind, statsKey) => {
    const s = stats[statsKey];
    const dir = path.join(stateDir, sub);
    if (!fs.existsSync(dir)) { stats.warnings.push(`缺 ${sub}/ 目录`); return; }
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
    s.files = files.length;
    for (const f of files) {
      const dayMatch = /^(\d{4}-\d{2}-\d{2})/.exec(f);
      const fileDay = dayMatch ? dayMatch[1] : null;
      const raw = fs.readFileSync(path.join(dir, f), 'utf8');
      // 按二级标题切段：每段独立成条（标题里的 HH:MM 用来定时间）
      const sections = [];
      let cur = { heading: '', body: [] };
      for (const line of raw.split('\n')) {
        const h = /^##\s+(.+)$/.exec(line);
        if (h) { if (cur.heading || cur.body.length) sections.push(cur); cur = { heading: h[1].trim(), body: [] }; }
        else cur.body.push(line);
      }
      if (cur.heading || cur.body.length) sections.push(cur);
      for (let i = 0; i < sections.length; i++) {
        const sec = sections[i];
        // 无二级标题的前言段：去掉文件级 `# 标题` 行（日期信息由 day 字段表达，避免噪声重复）
        const bodyLines = sec.heading ? sec.body : sec.body.filter((l) => !/^#\s+/.test(l));
        const text = [sec.heading ? `## ${sec.heading}` : '', bodyLines.join('\n').trim()].filter(Boolean).join('\n').trim();
        if (!text) continue;
        let at = 0;
        const hm = /(\d{1,2}):(\d{2})/.exec(sec.heading || '');
        if (fileDay && hm) {
          const base = dayStartMs(fileDay);
          if (base != null) at = base + Number(hm[1]) * 3600e3 + Number(hm[2]) * 60000;
        } else if (fileDay) {
          at = dayStartMs(fileDay) || 0;
        }
        const r = writer.add({
          kind, speaker: 'self', at, conv: 'unknown', text,
          src: sub, srcRef: `${f}#${i + 1}`, visibility: 'private',
          idParts: [kind, f, i + 1, text],
        });
        s.docs++;
        if (r === 'inserted') s.inserted++; else if (r === 'duplicate') s.duplicates++; else s.skipped++;
      }
    }
  };
  mk('diary', 'diary', 'diary');
  mk('room', 'room', 'room');

  // narrative.jsonl → kind=diary（她自己的叙事）
  const s = stats.narrative;
  const file = path.join(stateDir, 'narrative.jsonl');
  if (!fs.existsSync(file)) { stats.warnings.push('缺 narrative.jsonl'); return; }
  s.files = 1;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    s.lines++;
    let rec;
    try { rec = JSON.parse(line); } catch { stats.parseErrors++; s.errors++; continue; }
    const text = String(rec?.text || '').trim();
    if (!text) continue;
    const at = toMs(rec.at) || dayStartMs(String(rec.date || '')) || 0;
    const r = writer.add({
      kind: 'diary', speaker: 'self', at, conv: 'unknown', text,
      src: 'narrative', srcRef: String(rec.date || s.lines), visibility: 'private',
      idParts: ['narrative', rec.date || line, text],
    });
    s.docs++;
    if (r === 'inserted') s.inserted++; else if (r === 'duplicate') s.duplicates++; else s.skipped++;
  }
}

/** 6. teachings.json / pending-rules.json → teaching。 */
function indexTeachings({ stateDir, writer, stats }) {
  const s = stats.teaching;
  const seenText = new Set(); // 两个文件可能重复同一条教学，按文本去重
  const readItems = (file, srcTag, extraConvKey = null) => {
    if (!fs.existsSync(file)) { stats.warnings.push(`缺 ${path.basename(file)}`); return; }
    s.files++;
    let json;
    try { json = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { stats.errors.push(`解析失败：${file}`); return; }
    const items = Array.isArray(json) ? json : (Array.isArray(json?.items) ? json.items : []);
    for (const it of items) {
      const text = String(it?.text || '').trim();
      if (!text) continue;
      if (seenText.has(text)) { s.skipped++; continue; }
      seenText.add(text);
      const conv = String(it?.key || extraConvKey || it?.envKey || 'unknown').trim() || 'unknown';
      const at = toMs(it?.at) || 0;
      const r = writer.add({
        kind: 'teaching', speaker: 'owner', at, conv, text,
        src: srcTag, srcRef: String(it?.at || text).slice(0, 60), visibility: 'private',
        idParts: ['teaching', srcTag, text, at],
      });
      s.docs++;
      if (r === 'inserted') s.inserted++; else if (r === 'duplicate') s.duplicates++; else s.skipped++;
    }
  };
  readItems(path.join(stateDir, 'teachings.json'), 'teachings');
  readItems(path.join(stateDir, 'pending-rules.json'), 'pending-rules');
}

// ────────────────────────────────────────────────────────────── 主流程
function printHelp() {
  process.stdout.write(`用法: node scripts/build-history-index.mjs [选项]

构建 ~/SurfCore/state/history-index.sqlite（记忆Wiki P0 历史索引）。

选项:
  --rebuild              从零重建（旧库先备份到 state/backups/history-index-<时间戳>/，只留最近 2 份；
                         构建失败/进程异常时用临时副本自动回滚旧索引）
  --db PATH              索引文件路径（默认 state/history-index.sqlite）
  --out PATH             构建统计 JSON 路径（默认 state/history-index-build.json）
  --sessions-dir PATH    会话目录（默认 ~/.dsh/sessions/--Users-{{USER}}-SurfCore-state-agents--）
  --memory-dir PATH      记忆目录（默认当前角色 memory/）
  --state-dir PATH       SurfCore state 目录（默认 ~/SurfCore/state）
  --max-sessions N       只索引最新 N 个会话文件（默认全部）
  --since YYYY-MM-DD     只索引 mtime 在该日之后的会话文件（默认全部）
  --sources a,b,c        只跑部分来源：session,memory,inbox,experience,notes,teaching
  --rules PATH           索引规则 JSON（默认 scripts/history-index-rules.json）
  --config PATH          生产 config.json（精确脱敏来源之一，默认仓库根 config.json）
  --quiet                不打印统计
`);
}

async function main() {
  const t0 = nowMs();
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(2);
  }
  if (opts.help) { printHelp(); process.exit(0); }

  const dbPath = path.resolve(opts.db || DEFAULT_DB);
  const reportPath = path.resolve(opts.out || DEFAULT_REPORT);
  const sessionsDir = path.resolve(opts.sessionsDir || DEFAULT_SESSIONS_DIR);
  const memoryDir = path.resolve(opts.memoryDir || DEFAULT_MEMORY_DIR);
  const stateDir = path.resolve(opts.stateDir || STATE_DIR);
  const enabled = opts.sources && opts.sources.length ? new Set(opts.sources) : null;
  const on = (name) => !enabled || enabled.has(name);
  const rulesPath = path.resolve(opts.rules || DEFAULT_RULES_PATH);
  const configPath = path.resolve(opts.config || DEFAULT_CONFIG_PATH);
  const { rules, warnings: rulesWarnings } = loadRules(rulesPath);
  // 精确值脱敏：读 state/console-token、config token、social-v2 agentToken（只替换、不打印）。
  const secretInfo = collectExactSecrets({ root: ROOT, stateDir, configPath, rules });
  setExactSecrets(secretInfo.values);

  const stats = {
    sessionLog: emptySourceStats(), memoryFull: emptySourceStats(), inbox: emptySourceStats(),
    experience: emptySourceStats(), diary: emptySourceStats(), room: emptySourceStats(),
    narrative: emptySourceStats(), teaching: emptySourceStats(),
    warnings: [], errors: [], parseErrors: 0,
  };
  const resolvedPaths = { sessionsDir, memoryDir, stateDir };
  const missing = [];
  for (const [k, p] of Object.entries(resolvedPaths)) if (!fs.existsSync(p)) missing.push(`${k}=${p}`);
  for (const w of rulesWarnings) stats.warnings.push(w);
  for (const w of secretInfo.warnings) stats.warnings.push(w);

  const db = openDb(dbPath, { rebuild: opts.rebuild });
  const backupPath = db._backupPath || null;
  const writer = createWriter(db);
  writer.begin();
  try {
    // 两遍索引（P2 修复）：
    //   1) memory-full 先写（fact 是抽取记忆，但与 inbox 同 (conv,at,text) 时保留 fact 语义，
    //      保持与修复前一致的来源构成）；
    //   2) inbox 再写，建 (conv, 去尾省略号) 集合；
    //   3) session 近况行最后写，与 inbox 集合做精确/截断前缀去重，只留 inbox 那条。
    if (on('memory')) indexMemoryFull({ memoryDir, writer, stats });
    if (on('inbox')) indexInbox({ memoryDir, writer, stats });
    if (on('session')) await indexSessions({ sessionsDir, writer, stats, opts, rules });
    if (on('experience')) indexExperience({ stateDir, writer, stats });
    if (on('notes')) indexMarkdownNotes({ stateDir, writer, stats });
    if (on('teaching')) indexTeachings({ stateDir, writer, stats });
    writer.commit();
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    stats.errors.push(`构建中断：${err.message}`);
  }

  // 汇总
  const total = Number(db.prepare('SELECT COUNT(*) AS n FROM docs').get().n);
  const cov = db.prepare('SELECT MIN(at) AS minAt, MAX(at) AS maxAt, MIN(day) AS minDay, MAX(day) AS maxDay, COUNT(DISTINCT day) AS days FROM docs WHERE day IS NOT NULL').get();
  const byKind = {};
  for (const row of db.prepare('SELECT kind, COUNT(*) AS n FROM docs GROUP BY kind ORDER BY n DESC').all()) byKind[row.kind] = Number(row.n);
  const bySource = {};
  for (const row of db.prepare('SELECT src, COUNT(*) AS n FROM docs GROUP BY src ORDER BY n DESC').all()) bySource[row.src] = Number(row.n);
  const bySpeaker = {};
  for (const row of db.prepare('SELECT speaker, COUNT(*) AS n FROM docs GROUP BY speaker ORDER BY n DESC').all()) bySpeaker[row.speaker] = Number(row.n);
  const byConv = {};
  for (const row of db.prepare('SELECT conv, COUNT(*) AS n FROM docs GROUP BY conv ORDER BY n DESC').all()) byConv[String(row.conv)] = Number(row.n);
  const builtAt = new Date().toISOString();
  const tookMs = nowMs() - t0;
  const meta = {
    builtAt, builtAtMs: Date.parse(builtAt), count: total,
    minDay: cov.minDay || null, maxDay: cov.maxDay || null,
    lastEventAt: Number(cov.maxAt) || 0,
    sources: JSON.stringify(bySource), version: 1,
    tool: 'build-history-index.mjs',
  };
  for (const [k, v] of Object.entries(meta)) {
    db.prepare("INSERT OR REPLACE INTO meta(k, v) VALUES(?, ?)").run(k, String(v));
  }
  writer.finalize();
  const insertedThisRun = Object.values(stats).reduce((acc, s) => acc + (Number.isFinite(s?.inserted) ? s.inserted : 0), 0);

  const sourceRows = {};
  for (const k of ['sessionLog', 'memoryFull', 'inbox', 'experience', 'diary', 'room', 'narrative', 'teaching']) {
    const s = stats[k];
    sourceRows[k] = { files: s.files, lines: s.lines, docs: s.docs, inserted: s.inserted, duplicates: s.duplicates, skipped: s.skipped, errors: s.errors };
    if (k === 'sessionLog' && Number(s.convFallback) > 0) sourceRows[k].convFallback = Number(s.convFallback);
  }
  const report = {
    ok: stats.errors.length === 0,
    builtAt, tookMs,
    dbPath, dbBytes: fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0,
    rows: { total, insertedThisRun, byKind, bySource, bySpeaker, byConv },
    sources: sourceRows,
    coverage: { minDay: cov.minDay || null, maxDay: cov.maxDay || null, days: Number(cov.days) || 0, minAt: Number(cov.minAt) || 0, maxAt: Number(cov.maxAt) || 0 },
    missingPaths: missing,
    warnings: stats.warnings.slice(0, 50),
    errors: stats.errors.slice(0, 50),
    parseErrors: stats.parseErrors,
    // 构建配置/修复项的可复审痕迹（不含凭据值）
    rules: {
      path: rulesPath,
      correction: {
        structuralEnabled: rules.sessionLog.correction.structural.enabled !== false,
        excludeToolNames: rules.sessionLog.correction.structural.excludeToolNames || [],
        markerCount: rules.sessionLog.correction.markers.length,
      },
      timelineHeading: rules.sessionLog.timeline.heading,
      convFallbackCount: Number(stats.sessionLog.convFallback) || 0,
    },
    redaction: { exactSecretCount: secretInfo.values.length },
    backupPath,
  };
  if ((Number(stats.sessionLog.convFallback) || 0) > 0) {
    report.warnings.push(`有 ${stats.sessionLog.convFallback} 条 note/correction 在【本轮会话】marker 出现前入库，已回退最近 marker/会话唯一 conv；若数字持续增长，建议检查会话格式`);
  }
  // --rebuild 失败回滚（必须在写 report 之前决定）：ok=false 时用重建前临时副本恢复旧索引。
  try { db.close(); } catch { /* ignore */ }
  ACTIVE_DB = null;
  if (!report.ok && ACTIVE_REBUILD) {
    const restored = restoreRebuildDb('build_not_ok');
    if (restored?.restoredFrom) {
      report.dbRestored = true;
      report.restoredFrom = restored.restoredFrom;
      report.backupPath = restored.backupPath || report.backupPath;
      try { report.dbBytes = fs.statSync(dbPath).size; } catch { /* ignore */ }
      report.warnings.push('构建未通过（ok=false）：已用重建前临时副本回滚旧索引，本次新索引未生效');
    } else if (restored) {
      report.dbRestored = false;
      report.dbRestoreError = String(restored.error || 'restore_failed');
      report.restoreFrom = restored.restoreFrom || null;
      report.backupPath = restored.backupPath || report.backupPath;
      report.warnings.push(`构建未通过且自动回滚失败：${report.dbRestoreError}；可手动恢复：cp "${report.backupPath || '<state/backups/history-index-*/history-index.sqlite>'}" "${dbPath}"`);
    }
  } else if (report.ok) {
    discardRebuildRestoreCopy();
  }
  ensureDir(path.dirname(reportPath));
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  // 索引/统计都含聊天原文与私聊内容：构建产物一律 600。
  for (const file of [dbPath, reportPath]) {
    try { fs.chmodSync(file, FILE_MODE_PRIVATE); } catch { /* ignore */ }
  }

  if (!opts.quiet) {
    process.stdout.write(`${JSON.stringify({
      ok: report.ok,
      tookMs,
      db: dbPath,
      report: reportPath,
      rows: { total, insertedThisRun },
      coverage: report.coverage,
      bySource,
      byKind,
      warnings: stats.warnings.length,
      errors: stats.errors.slice(0, 5),
    }, null, 2)}\n`);
  }
  process.exit(report.ok ? 0 : 1);
}

// --rebuild 期间收到 SIGTERM/SIGINT 也尽量回滚（SIGKILL 无法捕获，交给临时副本清理 + 下次重建）。
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    const restored = restoreRebuildDb(`signal_${sig}`);
    if (restored?.restoredFrom) process.stderr.write(`收到 ${sig}：已用临时副本回滚旧索引\n`);
    else if (restored?.error) process.stderr.write(`收到 ${sig} 且回滚失败：${restored.error}\n`);
    process.exit(1);
  });
}

main().catch((err) => {
  process.stderr.write(`构建失败：${err?.stack || err}\n`);
  const restored = restoreRebuildDb('fatal');
  if (restored?.restoredFrom) {
    process.stderr.write(`--rebuild 失败：已用临时副本回滚旧索引（正式备份：${restored.backupPath || 'state/backups/' }）\n`);
  } else if (restored?.error) {
    const hint = restored.backupPath ? `cp "${restored.backupPath}" "${restored.dbPath}"` : 'cp state/backups/history-index-*/history-index.sqlite state/history-index.sqlite';
    process.stderr.write(`--rebuild 回滚失败（${restored.error}）；手动恢复：${hint}（恢复后 chmod 600）\n`);
  }
  process.exit(1);
});
