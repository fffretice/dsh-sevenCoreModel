#!/usr/bin/env node
/**
 * 注入完整性审计（只读）
 * ------------------------------------------------------------------
 * 目的（管理员 2026-11-08 的硬要求）：「保证角色每轮注入的任何信息不被截断」。
 *
 * 数据源：**DSH 会话原始日志**（~/.dsh/sessions/.../session.v4.jsonl.zstd 的尾部帧）。
 * 为什么不用桥接的 /api/socialV2/wake-prompt 预览接口：
 *   1) 那个预览是 buildWakePromptV2(dry=1)，**不等于真实交付的 prompt**——交付时还会拼接
 *      当前时间、黑话表、身份对齐、消息快照（deliverPromptNow 里做），预览里都没有；
 *   2) 预览路径并非零副作用：takeSelfReviewLine / recallNudgeLine / style 冷却 / 黑话
 *      suggestedAt 等一次性状态在 dry 下没有被完全护住，每小时自检反复调用会悄悄吃掉这些注入。
 *   所以本脚本只读会话日志，把「真正发给她、并且真的进了模型上下文」的那条 user/message 抓出来逐块比对。
 *
 * C 预算有意隐藏的证据（2026-12-22 S144 起）：
 *   不再按 key 猜最后一条 [promptcompose] hiddenIds，而是把「同轮交付」绑定起来：
 *   bridge 在 DSH 真正 accepted 后写 [promptdelivery] 回执（rpc = user/message.source.rpcId，
 *   sha/len = 最终 content[0].text 的短摘要/长度，及完整 hidden 名单 + 有限受审块 kept/hidden/absent）。
 *   本脚本用 user/message 的 rpcId 精确找同轮回执、核对主文本摘要/长度；只有同轮、非影子、
 *   摘要一致且回执明示 hidden 才按「C 设计隐藏」WARN。跨轮、旧记录、影子、预览、冲突回执
 *   一律不能当隐藏凭据；无证据的缺失列 UNKNOWN（不退让、不当通过）；真截断仍列 TRUNCATED。
 *   受审块里只有主题目录（topicIndex）是当前显式 optional；bili/memory/人格/规则/记忆卡/底色是必留，
 *   回执若把它们标 hidden → 按真丢/违规 TRUNCATED，不能按设计隐藏放过。
 *
 * 检查内容：
 *   A. 常驻注入块（硬检查，缺字/被截 → TRUNCATED: + 退出码 1；无同轮隐藏凭据 → UNKNOWN: + 退出码 1）：
 *      人格卡、规则核心、记忆卡（群版/私聊版）、B站记忆 brief、底色块、主题目录、身份对齐、
 *      黑话表（按 injectMax 预期条数）、agent 视角 role.hint 的 7200 上限（静态推算）。
 *   B. 按设计有损、但当前状态真的在丢内容的（WARN:，不影响退出码）：
 *      唤醒消息快照折叠（folded>0）、未读超上限、轻量记忆 >10、消息正文 ≥200 被入库截断。
 *      以及 C 预算同轮按设计隐藏的常驻块（源未删、下次唤醒再评估；不是静默截断）。
 *   C. 稳态/静态说明（INFO，--verbose 才打印）。
 *
 * 输出约定（PM 的 hourly runbook 依赖）：
 *   TRUNCATED: ...  → 退出码 1（有静默截断/真丢；例如回执标 kept/off/shadow 却缺失、或短截）
 *   UNKNOWN: ...    → 退出码 1（证据不足/旧记录无身份/摘要不符/冲突回执；不能当通过，也不当隐藏）
 *   WARN: ...       → 退出码 0（按设计裁剪，含同轮 C 隐藏）
 *   SKIP: ...       → 退出码 0（没找到近期真实 prompt / 新会话还没醒过，不算审计失败）
 *   AUDIT-ERROR: ...→ 退出码 2（脚本自身问题）
 *
 * 只读保证：不写项目状态、不发任何会改状态的请求。
 * 例外：为检测「同一块相邻两次采样体积抖动 >400 字符」，会在 os.tmpdir() 写一份采样缓存
 *      （默认 $TMPDIR/dsh-injection-audit-samples.json，可用 --no-sample-state 关闭），不碰 SurfCore/state。
 *
 * 用法：
 *   node scripts/injection-audit.mjs               # 默认：审计全部会话
 *   node scripts/injection-audit.mjs --verbose     # 带每块源/注入字符 + INFO
 *   node scripts/injection-audit.mjs --json        # JSON 输出（监控台消费）
 *   node scripts/injection-audit.mjs --selftest    # 证明截断检测本身有效
 *   node scripts/injection-audit.mjs --max-age-hours 48   # 允许用多久以内的 prompt 做基线
 */

import fs from 'node:fs';
import { normalizeBlocks, dedupeBlocks } from '../src/prompt-compose.js';
import os from 'node:os';
import path from 'node:path';
import { openSync, readSync, closeSync, statSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { activePersonaFile, activeMemoryPaths, readCurrentCharacter } from '../src/character-persona.js';
import { resolveMemoryCardPaths, DEFAULT_MEMORY_CARD_CONFIG } from '../src/memory-card.js';
import { UNSAFE_RULE_RE } from '../src/pending-rules-triage.js';
import { readRuleView } from '../src/rules-core.js';
import { readTopicIndex } from '../src/memory-topics.js';

// S144：允许离线测试用独立根（不传时仍是脚本上一级；生产行为不变）。
const ROOT = path.resolve(process.env.INJECTION_AUDIT_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const STATE_DIR = path.join(ROOT, 'state');
const ARGS = process.argv.slice(2);
const argOf = (name, fallback = '') => { const i = ARGS.indexOf(name); return i >= 0 ? String(ARGS[i + 1] ?? fallback) : fallback; };
const OPT = {
  verbose: ARGS.includes('--verbose'),
  json: ARGS.includes('--json'),
  selftest: ARGS.includes('--selftest'),
  key: argOf('--key'),
  maxAgeHours: Number(argOf('--max-age-hours', '24')) || 24,
};

// ── 与 bridge.js 保持一致的默认值（配置优先）──
const DEFAULTS = {
  roleInjectMaxChars: 7200,          // config.role.maxInjectChars
  rulesWarnChars: 9000,              // rulesCoreLine(): >9000 才打「偏长」日志
  moralMaxChars: 1200,               // personaMoralBlock: text.slice(0,1200)
  topicIndexMaxChars: 1100,          // buildWakePromptV2: readTopicIndex(dir, 1100)
  lightMemoryPerSection: 10,         // formatMemoryV2: 各类 slice(-10)
  wakeMessageLimit: 12,              // socialV2.context.wakeMessageLimit
  wakeRecentLimit: 4,                // socialV2.context.wakeRecentLimit
  wakeMaxChars: 6000,                // socialV2.context.wakeMaxChars
  recentLimit: 100,                  // socialV2.context.recentLimit
  unreadLimit: 30,                   // socialV2.context.unreadLimit
  slangInjectMax: 18,                // config.slang.injectMax
  slangInjectUnderstandMax: 18,      // config.slang.injectUnderstandMax
  promptMaxStickers: 8,              // socialV2.sticker.promptMaxStickers
  ingestTextMax: 200,                // appendSocialV2Message: truncateText(...,200)
};

const cfg = readJson(path.join(ROOT, 'config.json'), {}) || {};

function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function readText(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } }
function num(v, d) { return Number.isFinite(Number(v)) ? Number(v) : d; }
function mtimeOf(file) { try { return statSync(file).mtimeMs; } catch { return 0; } }

// ── DSH 会话日志解码（只读尾部 zstd 帧）──
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const SESSION_ROOT = path.join(DSH_HOME, 'sessions');
const FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

// 同一注入块相邻两次采样字符数差 > 400 → 报警（抓 digest 2200 / unified 2800 这类渲染抖动）
const SAMPLE_STATE_FILE = process.env.INJECTION_AUDIT_STATE || path.join(os.tmpdir(), 'dsh-injection-audit-samples.json');
const JITTER_THRESHOLD = 400;

function readTail(file, bytes) {
  const size = statSync(file).size;
  const start = Math.max(0, size - bytes);
  const fd = openSync(file, 'r');
  const buf = Buffer.alloc(size - start);
  readSync(fd, buf, 0, buf.length, start);
  closeSync(fd);
  return buf;
}

function decodeFrames(buf) {
  const starts = [];
  let i = 0;
  while ((i = buf.indexOf(FRAME_MAGIC, i)) !== -1) { starts.push(i); i += 4; }
  let text = '';
  for (let k = 0; k < starts.length; k += 1) {
    const end = k + 1 < starts.length ? starts[k + 1] : buf.length;
    try { text += zstdDecompressSync(buf.subarray(starts[k], end)).toString('utf8'); } catch { /* 截断帧/坏帧：跳过 */ }
  }
  return text;
}

function findSessionFile(sessionId) {
  if (!sessionId) return '';
  try {
    for (const project of fs.readdirSync(SESSION_ROOT)) {
      const file = path.join(SESSION_ROOT, project, sessionId, 'session.v4.jsonl.zstd');
      if (fs.existsSync(file)) return file;
    }
  } catch {}
  return '';
}

/** 取该会话最近一条「唤醒 prompt」的 user/message（真实交付版，含黑话/快照/时间行）。 */
function lastWakePrompt(sessionId) {
  const file = findSessionFile(sessionId);
  if (!file) return null;
  for (const bytes of [256 * 1024, 2 * 1024 * 1024, 8 * 1024 * 1024]) {
    const text = decodeFrames(readTail(file, bytes));
    const records = text.split('\n').filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter(Boolean);
    const users = records.filter((r) => r.type === 'user/message');
    for (let i = users.length - 1; i >= 0; i -= 1) {
      const content = users[i].data?.content;
      if (!Array.isArray(content)) continue;
      const textParts = content.filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text);
      const joined = textParts.join('\n');
      if (!joined || !/【当前时间】|【唤醒】/.test(joined)) continue;
      // 真实边界（2026-12-22 核）：DSH 把交付 prompt 存在 content[0].text；带图时后面的
      // [图片1]/[图片2] 是 DSH 自己追加的独立 text part，不算 prompt 正文。摘要只对主文本算；
      // 逐块匹配也只在主文本里找，避免把图片占位当正文。
      const firstText = typeof content[0]?.text === 'string' ? content[0].text : '';
      const mainText = firstText && /【当前时间】|【唤醒】/.test(firstText) ? firstText : '';
      const prompt = mainText || joined;
      const images = content.filter((p) => p && p.type === 'image').length;
      const rpcId = String(users[i].data?.source?.rpcId || '');
      const singleMain = users[i].data?.source?.kind === 'user' && content[0]?.type === 'text' && users[i].data?.source?.rpcId === rpcId &&
        !users.some((r, j) => i !== j && r.data?.source?.rpcId === rpcId);
      return { text: prompt, mainText, singleMain, rpcId, at: Number(users[i].time) || 0, file, sessionId, images };
    }
  }
  return null;
}

/** 在 hay 里找 source 的开头，再逐字符算连续命中长度。 */
// 2026-12-15：桥接读入时把统一记忆卡「最近回顾」裁到 12 条（bridge.js trimRecapForPrompt）。
// 审计也要按同一口径裁源文件，否则会拿未裁源去比已裁 prompt，误报「静默截断」。
function trimRecapForPrompt(text, max = 12) {
  const lines = String(text || '').split('\n');
  const out = [];
  let inRecap = false;
  let kept = 0;
  for (const line of lines) {
    const t = line.trim();
    if (/^##\s*最近回顾\s*$/.test(t)) { inRecap = true; kept = 0; out.push(line); continue; }
    if (!inRecap) { out.push(line); continue; }
    if (/^##\s/.test(t)) { inRecap = false; out.push(line); continue; }
    if (/^-\s/.test(t)) { if (kept < max) { out.push(line); kept += 1; } continue; }
    out.push(line);
  }
  return out.join('\n');
}

function matchInjected(source, hay) {
  const src = String(source ?? '');
  if (!src.trim() || !hay) return { found: false, matched: 0 };
  const heads = [40, 30, 20, 12].map((n) => src.slice(0, n).trim()).filter(Boolean);
  for (const head of heads) {
    const i = hay.indexOf(head);
    if (i < 0) continue;
    let n = 0;
    while (n < src.length && hay[i + n] === src[n]) n += 1;
    return { found: true, matched: n };
  }
  return { found: false, matched: 0 };
}

// ── 源文件解析（与 bridge.js 同口径）──
function rulesCoreFile() {
  const cur = readCurrentCharacter();
  if (cur?.dir) {
    const packed = path.join(cur.dir, '规则.md');
    if (fs.existsSync(packed)) return packed;
  }
  if (cur?.name) {
    const legacy = path.join(ROOT, 'roles', `${String(cur.name).replace(/[\\/:*?"<>|]/g, '_')}.规则.md`);
    if (fs.existsSync(legacy)) return legacy;
  }
  return '';
}

function moralCandidateFiles() {
  const cur = readCurrentCharacter();
  const name = cur?.name ? String(cur.name) : '';
  const candidates = [];
  if (cur?.dir) {
    if (name) candidates.push(path.join(ROOT, 'roles', `${name}.md`));
    candidates.push(path.join(cur.dir, '角色.md')); // 与 bridge.js personaMoralBlock 的候选一致
    try {
      const archived = fs.readdirSync(path.join(ROOT, 'roles'))
        .filter((f) => name && f.startsWith(`${name}.md.archived`)).sort().reverse();
      for (const f of archived) candidates.push(path.join(ROOT, 'roles', f));
    } catch {}
  }
  return candidates;
}
// 2026-11-24：底色块也要传 sourceFile——否则「人格卡刚改完、旧 prompt 还是上一版」会被误报整块找不到
// （审查实测 4 个会话全误报）。取候选里 mtime 最新的那个文件。
function moralSourceFile() {
  const files = moralCandidateFiles().filter((f) => { try { return fs.existsSync(f); } catch { return false; } });
  if (!files.length) return null;
  return files.map((f) => ({ f, m: mtimeOf(f) })).sort((a, b) => b.m - a.m)[0].f;
}
function moralSourceText() {
  const candidates = moralCandidateFiles();
  const raw = candidates.filter((f) => fs.existsSync(f)).map((f) => readText(f)).join('\n\n').replace(/\r/g, '');
  const grab = (re) => { const m = raw.match(re); return m ? m[1].trim() : ''; };
  const moral = grab(/^##\s*三·七[^\n]*\n([\s\S]*?)(?=\n##\s|(?![\s\S]))/m);
  const days = grab(/^##\s*三·八[^\n]*\n([\s\S]*?)(?=\n##\s|(?![\s\S]))/m);
  return [moral, days].filter(Boolean).join('\n\n');
}

// ── 结果收集 ──
const results = [];
function add(r) { results.push(r); }
function truncated(block, key, detail) { add({ key, block, ok: false, hard: true, level: 'truncated', detail }); }
function unknown(block, key, detail) { add({ key, block, ok: false, hard: true, level: 'unknown', detail }); }
function warn(block, key, detail) { add({ key, block, ok: true, hard: false, level: 'warn', detail }); }
function info(block, key, detail) { add({ key, block, ok: true, hard: false, level: 'info', detail }); }

/**
 * 核心比对：源文件文本是否完整出现在真实 prompt 里。
 * @param expectLimit 该块已知的上限（null=无上限）
 * @param cutMarker 上限截断时会不会留下可见标记（…/后略）
 */
// 2026-12-22（S144）：隐藏证据不再按 key 读最后一条 [promptcompose] 日志。
// 旧做法三处硬伤：只列前 8 个 hiddenIds、只查当前 bridge.log、且没和「这一轮真实交付」绑定。
// 新链路：
//   1) bridge 在 DSH 真正 accepted 后写 [promptdelivery] 回执：rpc = user/message.source.rpcId，
//      sha/len = 最终 content[0].text（编排 + 快照 + 对齐 + 黑话 + 其他材料），另带完整 hidden 名单、
//      有限受审块的存在/隐藏标记（kept/hidden/absent）；不写正文/账号/私聊/凭据。
//   2) 审计用 user/message 的 source.rpcId 精确匹配同轮回执，并核对主文本摘要/长度；
//      只有「同轮 + 非影子 + 摘要一致 + 回执明示 hidden」才按设计隐藏 WARN。
//   3) 回执明示 kept/absent/off/shadow 却缺失 → 真丢/截断；无回执、旧记录、摘要不符、冲突回执 → 未知告警；
//      部分命中（短截）无论回执怎么说都按截断告警。
const DELIVERY_LOG_FILES = ['bridge.log', 'bridge.log.1']; // 当前 + 上一轮转文件
const AUDITED_BLOCKS = Object.freeze({
  人格卡: 'persona',
  规则核心: 'rules',
  记忆卡: 'memoryCard',
  '记忆卡(统一)': 'memoryCard',
  '记忆卡(群版)': 'memoryCard',
  '记忆卡(私聊版)': 'memoryCard',
  B站记忆brief: 'bili',
  底色块: 'virtue',
  主题目录: 'topicIndex',
  轻量记忆: 'memory',
});
// 交付时由 withAlignmentContext 置顶注入，不参与 C 隐藏；若缺失只能按真丢告警。
const NON_COMPOSE_AUDITED_BLOCKS = new Set(['身份对齐']);
// S136 基线里这些受审块是必留核心（identity/rule/memoryCard/工具等），C 预算不得隐藏；
// 回执若把它们标成 hidden → 按真丢/违规硬告警，不能当「按设计隐藏」放过。
// 受审块里只有主题目录（topicIndex）当前是显式 optional，可由 C 按预算隐藏。
const NEVER_HIDDEN_AUDIT_IDS = new Set(['persona', 'rules', 'memoryCard', 'bili', 'virtue', 'memory']);

function auditedBlockId(block) {
  if (AUDITED_BLOCKS[block]) return AUDITED_BLOCKS[block];
  if (String(block).startsWith('记忆卡')) return 'memoryCard';
  return '';
}
function sha16(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16);
}
function parseIdChars(raw) {
  // S145：完整名单必须是「id:正整数」的有限、无重复、无残缺列表；残缺/非法/重复一律 invalid，
  // 不允许退化成 0 或猜测值后仍当 hidden 凭据。
  const out = { map: new Map(), bad: false };
  const text = String(raw || '');
  if (!text) return out;
  for (const part of text.split(',')) {
    const m = /^([A-Za-z][A-Za-z0-9]*):(\d+)$/.exec(part);
    if (!m) { out.bad = true; continue; }
    const n = Number(m[2]);
    if (!Number.isSafeInteger(n) || n <= 0 || out.map.has(m[1])) { out.bad = true; continue; }
    out.map.set(m[1], n);
  }
  return out;
}
function parseAuditStates(raw) {
  // S145：有限受审块标记必须完整、合法、无重复；同条内同一块出现两次（如 kept 后 hidden）invalid。
  const out = { map: new Map(), bad: false };
  const text = String(raw || '');
  if (!text) return out;
  for (const part of text.split(',')) {
    const seg = part.split(':');
    if (seg.length !== 3) { out.bad = true; continue; }
    const [id, state, chars] = seg;
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(id) || !['kept', 'hidden', 'absent'].includes(state) || !/^\d+$/.test(chars)) { out.bad = true; continue; }
    const n = Number(chars);
    if (!Number.isSafeInteger(n) || (state === 'absent' ? n !== 0 : n <= 0) || out.map.has(id)) { out.bad = true; continue; }
    out.map.set(id, { state, chars: n });
  }
  return out;
}
function sameMap(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}
function sameAudit(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    const x = b.get(k);
    if (!x || x.state !== v.state || x.chars !== v.chars) return false;
  }
  return true;
}
// 只接受完整的同轮交付。逐项核对两个名单，即使目标块本身刚好没被截到。
const deliveryIds = new Set(Object.values(AUDITED_BLOCKS));
function completeDelivery(mode, hidden, audit) {
  if (hidden.bad || audit.bad) return false;
  if (mode !== 'live') return !hidden.map.size && !audit.map.size;
  if (audit.map.size !== deliveryIds.size) return false;
  for (const id of deliveryIds) {
    const row = audit.map.get(id);
    if (!row || (row.state === 'hidden') !== hidden.map.has(id)) return false;
    if (row.state === 'hidden' && row.chars !== hidden.map.get(id)) return false;
  }
  return true;
}
let deliveryReceiptsCache = null;
/** 解析当前与上一轮 bridge.log 的交付回执；同 rpc 重复且一致则合并，冲突则标记 ambiguous。 */
function deliveryReceipts() {
  if (deliveryReceiptsCache) return deliveryReceiptsCache;
  const byRpc = new Map();
  for (const name of DELIVERY_LOG_FILES) {
    let text = '';
    try { text = fs.readFileSync(path.join(STATE_DIR, name), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      const head = /^\d{2}:\d{2}:\d{2} \[bridge\] \[promptdelivery\] rpc=([0-9a-fA-F-]{8,64})(?=\s|$)/.exec(line);
      if (!head) continue;
      const m = /^\d{2}:\d{2}:\d{2} \[bridge\] \[promptdelivery\] rpc=([0-9a-fA-F-]{8,64}) sha=([0-9a-f]{16}) len=(\d+) compose=(live|off|shadow)(?: hidden=(\S+))?(?: audit=(\S+))?$/.exec(line);
      if (!m) {
        byRpc.set(head[1], { invalid: true, ambiguous: true });
        continue;
      }
      const hiddenParsed = parseIdChars(m[5]);
      const auditParsed = parseAuditStates(m[6]);
      const rec = {
        rpcId: m[1], sha: m[2], len: Number(m[3]), compose: m[4],
        hidden: hiddenParsed.map, audit: auditParsed.map, invalid: !completeDelivery(m[4], hiddenParsed, auditParsed),
        at: line.slice(0, 8), file: name,
      };
      const prev = byRpc.get(rec.rpcId);
      if (!prev) { byRpc.set(rec.rpcId, { ...rec, ambiguous: false }); continue; }
      prev.repeated = true; // 同文重复沿用原隐藏判据，不能用来确认唯一实收卡。
      if (prev.ambiguous) continue;
      const same = prev.sha === rec.sha && prev.len === rec.len && prev.compose === rec.compose &&
        prev.invalid === rec.invalid && sameMap(prev.hidden, rec.hidden) && sameAudit(prev.audit, rec.audit);
      if (!same) byRpc.set(rec.rpcId, { ...prev, ambiguous: true });
    }
  }
  deliveryReceiptsCache = byRpc;
  return byRpc;
}

/**
 * 把「真实 user/message」和「同轮交付回执」对上，判断某个受审块应算 hidden / kept / off / shadow / absent / 未知。
 * 任何跨轮、影子、摘要不符、旧记录无身份、冲突回执，都不能当隐藏凭据。
 */
function deliveryEvidenceFor(wake, block) {
  if (NON_COMPOSE_AUDITED_BLOCKS.has(block)) return { state: 'noncompose', reason: '交付时置顶注入，不参与 C 隐藏' };
  const id = auditedBlockId(block);
  if (!id) return { state: 'unknown', reason: `块「${block}」未列入受审块，无法从回执证明隐藏` };
  const rpcId = String(wake?.rpcId || '');
  if (!rpcId) return { state: 'unknown', reason: '旧记录没有 user/message.source.rpcId，无法绑定同轮交付' };
  const rec = deliveryReceipts().get(rpcId);
  if (!rec) return { state: 'unknown', reason: `未找到同轮交付回执（rpc=${rpcId.slice(0, 8)}…；只查当前与上一轮转日志）` };
  if (rec.ambiguous) return { state: 'unknown', reason: '同一 rpc 存在冲突交付回执，拒绝借证' };
  if (rec.invalid) return { state: 'unknown', reason: '同轮交付回执字段残缺/非法/重复，拒绝借证（S145）' };
  if (!wake.mainText) return { state: 'unknown', reason: 'user/message 主文本边界不明（content[0] 不是完整 prompt）' };
  if (wake.mainText.length !== rec.len || sha16(wake.mainText) !== rec.sha) {
    return { state: 'unknown', reason: `同轮回执摘要/长度与真实主文本不符（回执 len=${rec.len} sha=${rec.sha}；实得 len=${wake.mainText.length} sha=${sha16(wake.mainText)}）` };
  }
  if (rec.compose !== 'live') {
    return { state: rec.compose === 'off' ? 'off' : 'shadow', reason: `同轮交付 compose=${rec.compose}（未应用隐藏）` };
  }
  const hiddenChars = rec.hidden.get(id);
  const aud = rec.audit.get(id);
  if (aud?.state === 'hidden') {
    if (NEVER_HIDDEN_AUDIT_IDS.has(id)) {
      return { state: 'violation', chars: hiddenChars ?? aud?.chars ?? 0, receipt: rec };
    }
    return { state: 'hidden', chars: hiddenChars ?? aud?.chars ?? 0, receipt: rec };
  }
  if (aud?.state === 'kept') return { state: 'kept', chars: aud.chars, receipt: rec };
  if (aud?.state === 'absent') return { state: 'absent', receipt: rec };
  return { state: 'unknown', reason: '同轮回执缺少该受审块的存在/隐藏标记' };
}

// 短命中只说明遇到了首差。用统一卡自身的首段和尾注独立框定正文，回执只交叉核长。
// 只补充 TRUNCATED 的描述。可用当前同卡规则复算，不能由此断言删减原因或事实保全。
function cardMismatchDetail(src, sourceFile, prompt, wake, block) {
  if (block !== '记忆卡(统一)' || !wake?.singleMain || !prompt || wake.mainText !== prompt) return;
  const ev = deliveryEvidenceFor(wake, block);
  if (ev.state !== 'kept' || ev.receipt.repeated) return;
  const modified = mtimeOf(sourceFile);
  if (!(modified > 0 && modified <= wake.at) || trimRecapForPrompt(readText(sourceFile).trim()).trim() !== src ||
      mtimeOf(sourceFile) !== modified) return;

  const sep = '\n\n'; // bridge.js memoryCardLine
  const headEnd = src.indexOf(sep), footStart = src.lastIndexOf(sep);
  if (headEnd <= 0 || footStart <= headEnd) return;
  const head = src.slice(0, headEnd), title = head.split('\n')[0], foot = src.slice(footStart + sep.length);
  if (!/^【[^\n]+】$/.test(title) || !/^（[^\n]+）$/.test(foot) ||
      src.lastIndexOf(title) !== 0 || src.indexOf(foot) !== footStart + sep.length) return;
  const start = prompt.indexOf(title), end = prompt.indexOf(foot);
  if (start < 0 || (start > 0 && prompt[start - 1] !== '\n') ||
      start !== prompt.lastIndexOf(title) || !prompt.startsWith(head + sep, start) ||
      end <= start + head.length || end !== prompt.lastIndexOf(foot) ||
      !prompt.startsWith(sep + foot + sep, end - sep.length)) return;
  const body = prompt.slice(start, end + foot.length);
  if (body.length + sep.length !== ev.chars) return;

  let prefix = 0, suffix = 0;
  const common = Math.min(src.length, body.length);
  while (prefix < common && src[prefix] === body[prefix]) prefix++;
  while (prefix + suffix < common && src.at(-1 - suffix) === body.at(-1 - suffix)) suffix++;
  const after = body.slice(prefix, -foot.length).trim() ? '首差起仍有正文' : '首差后仅见尾注';
  let evidence = '成因未定';
  // 只对可比的短卡运行已有纯函数。回放结果必须逐字等于实收，不能只比较删减总量。
  if (src.length <= 8192 && src.length > body.length) {
    const sim = dedupeBlocks(normalizeBlocks([{ id: 'memoryCard', text: src + sep }]));
    if (sim.blocks[0]?.text === body + sep && sim.removed.length === 1) {
      const { text, matchedText } = sim.removed[0];
      const literal = s => s.replace(/[；。]$/u, '');
      evidence = '当前同卡去重复算与实收逐字一致';
      if (literal(text) === literal(matchedText) && body.includes(literal(text))) {
        evidence += '，该片段另有同文留存（不计末尾句号或分号）';
      }
      evidence += '，原始事件及归属待核';
    }
  }
  return `与当前源共同前缀 ${prefix}/${src.length}，实收卡正文 ${body.length}（含分隔 ${body.length + sep.length}），${after}，不重叠共同后缀 ${suffix}（含尾注，均为 UTF-16 码元），${evidence}`;
}

function checkBlock({ key, block, sourceFile, sourceText, prompt, promptAt, wake, expectLimit = null, limitFrom = '', cutMarker = false }) {
  if (wake?.violations?.has(auditedBlockId(block))) return;
  const src = String(sourceText ?? '').trim();
  if (!src) { info(block, key, '源为空，跳过'); return; }
  // 源在 prompt 之后又被改过 → 不能拿旧 prompt 判它被截，避免误报
  if (sourceFile && mtimeOf(sourceFile) > promptAt + 1000) {
    const when = new Date(promptAt).toLocaleString('zh-CN', { hour12: false });
    info(block, key, `源文件在 prompt（${when}）之后改过，本次不做比对`);
    return;
  }
  const { found, matched } = matchInjected(src, prompt);
  const expect = expectLimit == null ? src.length : Math.min(src.length, expectLimit);
  if (!found) {
    const ev = deliveryEvidenceFor(wake, block);
    if (ev.state === 'violation') {
      truncated(block, key, `源文本 ${src.length} 字符在最近一次真实 prompt 里整块找不到（同轮交付回执把必留受审块标成 hidden/${ev.chars} 字，但该块当前预算角色不应隐藏；按真丢/违规告警，不能用隐藏开脱）`);
      return;
    }
    if (ev.state === 'hidden') {
      warn(block, key, `C 预算同轮按设计隐藏（同轮交付回执 ${ev.receipt?.file || 'bridge.log'} ${ev.receipt?.at || ''} hidden=${ev.chars} 字，rpc=${String(wake?.rpcId || '').slice(0, 8)}…；源未删、下次唤醒再评估；不是静默截断）`);
      return;
    }
    if (ev.state === 'kept') {
      truncated(block, key, `源文本 ${src.length} 字符在最近一次真实 prompt 里整块找不到（同轮交付回执标为 kept/${ev.chars} 字，无隐藏；按真丢/截断告警）`);
      return;
    }
    if (ev.state === 'absent') {
      truncated(block, key, `源文本 ${src.length} 字符在最近一次真实 prompt 里整块找不到（同轮交付回执标为 absent：编排时就不在/为空，无隐藏；按真丢/截断告警）`);
      return;
    }
    if (ev.state === 'off' || ev.state === 'shadow') {
      truncated(block, key, `源文本 ${src.length} 字符在最近一次真实 prompt 里整块找不到（同轮交付 compose=${ev.state}，未应用隐藏；按真丢/截断告警）`);
      return;
    }
    if (ev.state === 'noncompose') {
      truncated(block, key, `源文本 ${src.length} 字符在最近一次真实 prompt 里整块找不到（${ev.reason || '交付时置顶块'}；按真丢/截断告警）`);
      return;
    }
    unknown(block, key, `源文本 ${src.length} 字符在最近一次真实 prompt 里整块找不到（无同轮隐藏凭据：${ev.reason || '证据不足'}；保留未知告警，不能当隐藏/通过）`);
    return;
  }
  if (matched < expect) {
    const detail = cardMismatchDetail(src, sourceFile, prompt, wake, block);
    truncated(block, key, detail || `全文检索连续前缀 ${matched}/${expect}（源 ${src.length}${expectLimit ? `，上限 ${expectLimit}（${limitFrom}）` : ''}，单位 UTF-16 码元），实收块长及后文未知`);
    return;
  }
  if (expectLimit != null && src.length > expectLimit) {
    if (cutMarker) warn(block, key, `源 ${src.length} > 上限 ${expectLimit}（${limitFrom}），按设计截到 ${matched} 字符（有可见截断标记）`);
    else truncated(block, key, `源 ${src.length} > 硬上限 ${expectLimit}（${limitFrom}），只注入前 ${matched} 字符且无截断标记`);
    return;
  }
  add({ key, block, ok: true, level: 'ok', source: src.length, injected: matched, limit: expectLimit, limitFrom, detail: '完整' });
}

// ── 每个会话的审计 ──
let auditedWakes = 0;
function auditKey(key) {
  const sessions = readJson(path.join(STATE_DIR, 'sessions.json'), {})?.sessions || {};
  const sessionId = sessions[key];
  if (!sessionId) { info('会话', key, 'sessions.json 里没有当前 DSH 会话映射（还没建会话）'); return; }
  const wake = lastWakePrompt(sessionId);
  if (!wake) { info('会话', key, '会话日志里没找到可识别的唤醒 prompt（新会话/刚换过代）'); return; }
  const ageHours = (Date.now() - wake.at) / 3600e3;
  if (ageHours > OPT.maxAgeHours) {
    info('会话', key, `最近一次真实 prompt 是 ${ageHours.toFixed(1)} 小时前 > ${OPT.maxAgeHours}h，跳过逐块比对`);
    return;
  }
  const prompt = wake.text;
  // 即使源文件更新、文本在别处重现，必留块的明确隐藏也不能被当作成功。
  auditedWakes++;
  const violations = wake.violations = new Set();
  for (const [label, id] of Object.entries(AUDITED_BLOCKS)) {
    if (!NEVER_HIDDEN_AUDIT_IDS.has(id) || violations.has(id)) continue;
    const ev = deliveryEvidenceFor(wake, label);
    if (ev.state === 'violation') {
      truncated(label, key, '同轮交付回执把必留块标成 hidden，违规隐藏 ' + ev.chars + ' 字');
      violations.add(id);
    }
  }
  info('会话', key, `prompt 基线：${new Date(wake.at).toLocaleString('zh-CN', { hour12: false })} · ${prompt.length} 字符 · ${path.basename(path.dirname(wake.file))}`);
  // 2026-11-09：目的回合（主动找主人）走轻量 prompt——按设计只带「群规」摘要、不含完整规则核心/底色块/主题目录。
  // 不能拿这些块去和目的回合 prompt 比对，否则会误报静默截断；轻量回合只比它在设计上该有的块。
  const isPurposeRound = /【主动找主人 · 目的回合】/.test(prompt);
  // 图片唤醒提示块（2026-11-08 A 修复守护）：带图唤醒必须送达【刚发来的图】块，防 deliverPromptNow 二次构建再把它吃掉。
  // 修复前该块稳定丢失；修复后桥接重启一次才会在新 prompt 里出现，重启前的 WARN 是预期状态。
  if (Number(wake.images) > 0) {
    const imageBlock = /【刚发来的图】[^\n]*带上来\s*(\d+)\s*张/.exec(prompt);
    if (imageBlock) {
      add({ key, block: '图片唤醒提示块', ok: true, level: 'ok', source: wake.images, injected: Number(imageBlock[1]), limitFrom: 'bridge.js buildWakePromptV2 imageLine', detail: `带图 ${wake.images} 张，块在（标 ${imageBlock[1]} 张）` });
    } else {
      warn('图片唤醒提示块', key, `最近一次带图唤醒 prompt 有 ${wake.images} 张图，但缺【刚发来的图】块：来源/顺序/「别硬猜是谁」提示丢失（A 修复待桥接重启生效；重启后仍缺 = 回归）`);
    }
  } else {
    info('图片唤醒提示块', key, '最近一次唤醒没带图，跳过');
  }

  // 1) 人格卡（唤醒路径 personaCardLine 无上限）
  const personaFile = activePersonaFile();
  checkBlock({ key, block: '人格卡', sourceFile: personaFile, sourceText: readText(personaFile), prompt, promptAt: wake.at, wake });

  // 2) 规则核心（唤醒路径 rulesCoreLine 无上限，只 >9000 告警）
  const rulesFile = rulesCoreFile();
  const originalRules = readText(rulesFile).trim();
  const meta = readJson(path.join(STATE_DIR, 'rules-meta.json'), {});
  const activeRules = readRuleView(originalRules, meta?.rules, cfg.ownerQQ ? 'private:' + cfg.ownerQQ : '', STATE_DIR, UNSAFE_RULE_RE).body;
  if (activeRules !== originalRules) info('规则核验', key, '保留原件，技术失败的自动项单列为待核');
  if (isPurposeRound) info('规则核心', key, '目的回合按设计使用轻量群规，不含完整规则核心，跳过整块比对');
  else if (activeRules !== originalRules && prompt.includes(originalRules)) {
    if (wake.at < mtimeOf(path.join(ROOT, 'src', 'bridge.js'))) {
      warn('规则核心', key, '发现旧规则全文，唤醒早于当前桥接文件，不能确认待核项已排除');
    } else truncated('规则核心', key, '本轮仍收到含待核自动项的旧规则全文');
  }
  else checkBlock({ key, block: '规则核心', sourceFile: rulesFile, sourceText: activeRules, prompt, promptAt: wake.at, wake });

  // 3) 记忆卡：2026-12-15 记忆通用化后群/私聊都读统一 promptQq（回顾裁 12）；
  //    重启前线上仍是旧版（群读 group 版/裁 8），按唤醒 prompt 的 header 识别，避免过渡期误报。
  const memDir = activeMemoryPaths().dir;
  const memPaths = resolveMemoryCardPaths(memDir);
  const isGroup = key.startsWith('group:');
  const unifiedWake = /记忆通用：/.test(String(prompt || ''));
  const memFile = unifiedWake ? memPaths.promptQq : (isGroup && fs.existsSync(memPaths.promptQqGroup) ? memPaths.promptQqGroup : memPaths.promptQq);
  const memSource = unifiedWake ? trimRecapForPrompt(readText(memFile), 12) : (isGroup ? trimRecapForPrompt(readText(memFile), 8) : readText(memFile));
  checkBlock({ key, block: unifiedWake ? '记忆卡(统一)' : `记忆卡${isGroup ? '(群版)' : '(私聊版)'}`, sourceFile: memFile, sourceText: memSource, prompt, promptAt: wake.at, wake });

  // 4) B站记忆 brief（受 biliBridge.memory.enabled 控制）
  const charDir = path.dirname(memDir);
  const biliFile = path.join(charDir, 'bili', 'bili-memory-brief.md');
  const biliOn = Boolean(cfg?.biliBridge?.enabled) && cfg?.biliBridge?.memory?.enabled !== false;
  if (biliOn) checkBlock({ key, block: 'B站记忆brief', sourceFile: biliFile, sourceText: readText(biliFile), prompt, promptAt: wake.at, wake });

  // 5) 底色块（bridge.js: personaMoralBlock 里 text.slice(0,1200)，无截断标记）
  // 2026-12-15：人格卡已含三·七+十五时，桥接按设计不再重复注底色块（去重 ~500 字 + 防旧三·八回流）；
  // 这种 prompt 里三·七正文由人格卡携带，不能再拿旧 moralSrc 当「被截断」来报。
  const moralSrc = moralSourceText();
  const moralCoveredByPersona = prompt.includes('【人格卡（你是这样的人）】')
    && prompt.includes('## 三·七') && /^##\s*十五/m.test(prompt);
  if (isPurposeRound) info('底色块', key, '目的回合按设计不含底色块，跳过');
  else if (moralCoveredByPersona) info('底色块', key, '人格卡已含三·七+十五：底色块按设计不重复注入，跳过比对');
  else if (moralSrc) {
    checkBlock({
      key, block: '底色块', sourceText: moralSrc, sourceFile: moralSourceFile(), prompt, promptAt: wake.at, wake,
      expectLimit: DEFAULTS.moralMaxChars, limitFrom: 'bridge.js personaMoralBlock slice(0,1200)', cutMarker: false,
    });
  }

  // 6) 主题目录：统一后群/私聊都用 _index.md（view=all）；重启前旧版群仍用 _index-group.md，按 header 兼容。
  const topicView = unifiedWake ? 'all' : (isGroup ? 'group' : 'private');
  const topicIndexFile = path.join(memDir, 'topics', topicView === 'group' ? '_index-group.md' : '_index.md');
  const topicIndex = String(readTopicIndex(memDir, DEFAULTS.topicIndexMaxChars, { view: topicView }) || '').trim();
  if (isPurposeRound) info('主题目录', key, '目的回合按设计不含主题目录，跳过');
  else if (topicIndex) {
    checkBlock({
      key, block: '主题目录', sourceText: topicIndex, prompt, promptAt: wake.at, wake,
      sourceFile: topicIndexFile, // 目录文件被重建过就不能拿旧 prompt 判截
      expectLimit: DEFAULTS.topicIndexMaxChars, limitFrom: `bridge.js readTopicIndex(dir,1100,{view:${topicView}})`, cutMarker: topicIndex.endsWith('…'),
    });
  }

  // 7) 黑话表（交付时注入；按 injectMax/injectUnderstandMax 取 top-N）
  const slangCfg = cfg?.slang || {};
  if (slangCfg.enabled !== false && isGroup) {
    const slang = readJson(path.join(STATE_DIR, 'slang.json'), []);
    const entries = Array.isArray(slang) ? slang : (slang?.items || []);
    const expectUse = entries.filter((e) => e?.status === 'confirmed').length;
    const expectUnderstand = entries.filter((e) => e?.status === 'understand').length;
    const capUse = num(slangCfg.injectMax, DEFAULTS.slangInjectMax);
    const capUnderstand = num(slangCfg.injectUnderstandMax, DEFAULTS.slangInjectUnderstandMax);
    const section = (head) => {
      const i = prompt.indexOf(head);
      if (i < 0) return '';
      const next = prompt.indexOf('\n\n【', i + head.length);
      return prompt.slice(i, next < 0 ? Math.min(prompt.length, i + 8000) : next);
    };
    const countLines = (text) => text.split('\n').filter((l) => /^\s*-\s+/.test(l)).length;
    const useBlock = section('【群聊黑话表】');
    const understandBlock = section('【群聊黑话·看懂就行】');
    if (useBlock) {
      const got = countLines(useBlock);
      const want = Math.min(expectUse, capUse);
      if (got < want) warn('黑话表(use)', key, `注入 ${got} 条 < 预期 ${want}（confirmed ${expectUse} / injectMax ${capUse}）`);
      else if (expectUse > capUse) info('黑话表(use)', key, `confirmed ${expectUse} > injectMax ${capUse}，只注入 count 最高 ${capUse} 条（设计）`);
      else add({ key, block: '黑话表(use)', ok: true, level: 'ok', source: expectUse, injected: got, detail: '完整' });
    } else if (expectUse > 0) {
      warn('黑话表(use)', key, 'prompt 里没找到【群聊黑话表】块（注入条件可能变化）');
    }
    if (understandBlock) {
      const got = countLines(understandBlock);
      const want = Math.min(expectUnderstand, capUnderstand);
      if (got < want) warn('黑话表(understand)', key, `注入 ${got} 条 < 预期 ${want}`);
    }
  }

  // 8) 身份对齐（交付时 withAlignmentContext 置顶注入）
  const alignFile = path.join(STATE_DIR, 'alignment-brief.md');
  const alignText = readText(alignFile).trim();
  if (alignText && isGroup) {
    checkBlock({ key, block: '身份对齐', sourceFile: alignFile, sourceText: alignText, prompt, promptAt: wake.at, wake });
  } else if (!alignText && isGroup) {
    info('身份对齐', key, 'alignment-brief.md 为空，当前不注入（正常）');
  }

  // 9) 唤醒消息快照（buildWakeSnapshotV2，按设计有损；folded 在 prompt 里有提示）
  // 2026-11-18：现实情报块（每 4 小时最多注入一次，不是每轮都有）
  // 只在「模块启用 + 有缓存」时检查：最近 24h 内至少一条真实 prompt 应该出现过【现实情报】
  try {
    const realityCache = path.join(ROOT, 'state', 'reality-cache.json');
    const realityState = path.join(ROOT, 'state', 'reality-state.json');
    if (fs.existsSync(realityCache) && fs.existsSync(realityState)) {
      const rs = JSON.parse(fs.readFileSync(realityState, 'utf8'));
      if (rs && rs.lastInject && Date.now() - rs.lastInject < 24 * 3600000) {
        // 最近 24h 内注入过 → 检查最近若干条 prompt 里有没有这个块
        const hasReality = prompts.some((p) => /【现实情报/.test(String(p.prompt || p || '')));
        if (!hasReality) warn('现实情报块', '(全局)', 'reality-state.json 显示 24h 内注入过，但最近 prompt 里找不到【现实情报】块——可能被截断或注入路径断了');
      }
    }
  } catch {}
  const snapAt = prompt.indexOf('【本次消息快照】');
  if (snapAt >= 0) {
    const jsonStart = prompt.indexOf('{', snapAt);
    let parsed = null;
    if (jsonStart >= 0) {
      for (let end = prompt.length; end > jsonStart + 2; end -= 1) {
        try { parsed = JSON.parse(prompt.slice(jsonStart, end)); break; } catch {}
      }
    }
    if (parsed) {
      const folded = Number(parsed.folded?.count) || 0;
      if (folded > 0) warn('唤醒消息快照', key, `folded=${folded} 条更早未读被折叠（prompt 里已明确告知，属设计）`);
      else add({ key, block: '唤醒消息快照', ok: true, level: 'ok', source: parsed.unreadCount ?? null, injected: (parsed.messages?.length || 0) + (parsed.recent?.length || 0), detail: '无折叠' });
    }
  }

  // 10) agent 视角 role.hint 的 roleInjectMaxChars 硬上限（静态推算，不发请求）
  const cap = num(cfg?.role?.maxInjectChars, DEFAULTS.roleInjectMaxChars);
  for (const [block, file, label] of [
    ['人格卡(hint)', personaFile, '人格卡'],
    ['规则核心(hint)', rulesFile, '规则核心'],
  ]) {
    const src = file === rulesFile ? activeRules : readText(file).trim();
    if (!src) continue;
    if (src.length > cap) {
      warn(block, key, `${label}源 ${src.length} > roleInjectMaxChars ${cap}：qq_get_prompt/一代视角会被静默截到 ${cap}（唤醒 prompt 不受影响）`);
    } else {
      add({ key, block, ok: true, level: 'ok', source: src.length, injected: src.length, limit: cap, limitFrom: 'config.role.maxInjectChars', detail: `完整（余 ${cap - src.length}）` });
    }
  }

  // 11) 入库消息正文截断（appendSocialV2Message 的 truncateText(...,200)）
  const social = readJson(path.join(STATE_DIR, 'social-v2.json'), {}) || {};
  const st = social.conversations?.[key];
  if (st) {
    const ctx = cfg?.socialV2?.context || {};
    const unreadLimit = num(ctx.unreadLimit, DEFAULTS.unreadLimit);
    const wakeMsgLimit = num(ctx.wakeMessageLimit, DEFAULTS.wakeMessageLimit);
    const unreadN = Array.isArray(st.unread) ? st.unread.length : 0;
    if (unreadN > wakeMsgLimit) {
      warn('唤醒消息快照', key, `当前积压未读 ${unreadN} 条 > wakeMessageLimit ${wakeMsgLimit}：下一次唤醒会折叠最早 ${unreadN - wakeMsgLimit} 条（prompt 会明确告知，属设计）`);
    }
    if (unreadN > unreadLimit) {
      warn('未读缓冲', key, `未读 ${unreadN} 条 > unreadLimit ${unreadLimit}：更早的已从缓冲挤掉`);
    }
    const all = [...(Array.isArray(st.recentMessages) ? st.recentMessages : []), ...(Array.isArray(st.unread) ? st.unread : [])];
    const longOnes = all.filter((m) => String(m?.text || '').length >= DEFAULTS.ingestTextMax);
    if (longOnes.length) {
      warn('入库消息正文', key, `${longOnes.length} 条消息正文 ≥${DEFAULTS.ingestTextMax} 字符，入库时被截断（原始全文不再可见）`);
    }
    for (const [name, arr] of [['进行中的话题', st.activeTopics], ['想说但还没说的', st.pendingThoughts], ['对群友的印象', st.memberImpressions]]) {
      const n = Array.isArray(arr) ? arr.length : (arr && typeof arr === 'object' ? Object.keys(arr).length : 0);
      if (n > DEFAULTS.lightMemoryPerSection) {
        warn('轻量记忆', key, `${name} ${n} 条 > ${DEFAULTS.lightMemoryPerSection}，注入只带最近 10 条（设计）`);
      }
    }
  }
}

// ── 采样抖动检测（相邻两次同一块的字符数）──
function checkSampleJitter() {
  const current = {};
  for (const r of results) {
    if (!Number.isFinite(Number(r.injected)) || !r.block) continue;
    current[`${r.key}|${r.block}`] = { chars: Number(r.injected), at: Date.now() };
  }
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(SAMPLE_STATE_FILE, 'utf8'))?.samples || {}; } catch {}
  for (const [id, now] of Object.entries(current)) {
    const before = prev[id];
    if (!before || !Number.isFinite(Number(before.chars))) continue;
    const delta = Math.abs(Number(now.chars) - Number(before.chars));
    if (delta > JITTER_THRESHOLD) {
      const [key, block] = id.split('|');
      warn('块体积抖动', key, `${block} 相邻两次采样 ${before.chars} → ${now.chars} 字符（差 ${delta} > ${JITTER_THRESHOLD}）：同一块在两次渲染路径/源文件间抖动，需查是不是 digest 预算切换或源被重建`);
    }
  }
  try {
    fs.mkdirSync(path.dirname(SAMPLE_STATE_FILE), { recursive: true });
    fs.writeFileSync(SAMPLE_STATE_FILE, JSON.stringify({ savedAt: Date.now(), samples: current }, null, 1));
  } catch { info('采样缓存', '-', `写不了 ${SAMPLE_STATE_FILE}（不影响审计结论）`); }
}

// ── 目的机制专用上下文的硬截断（purposeContextBlocks，不是 QQ 唤醒 prompt）──
// ── 目的机制私有上下文的预算/截断检查 ─────────────────────────────
// 2026-11-08（A5 已修）：bridge.js purposeContextBlocks 里原来的 `slice(0,2400)`/`slice(0,1800)`
// 改成了 `sliceWithVisibleMarker(...)`：预算跟记忆卡渲染同源、超长截断处有可见 `…[截断]` 标记。
// 所以审计**不再写死 2400**：直接读 bridge.js 源码判断当前是哪种形态（静默 slice / 可见截断 / 未知），
// 预算也读代码/配置里的真值；只有「静默 slice 丢内容」才算 TRUNCATED。

/** 读记忆卡统一预算（与 bridge.js memoryCardInjectBudgetChars 同源）。 */
function readUnifiedMemoryCardBudget() {
  try {
    const unified = JSON.parse(fs.readFileSync(path.join(DSH_HOME, 'surfcore', 'config.json'), 'utf8'));
    const n = Number(unified?.memoryCard?.injectMaxChars?.qq);
    if (Number.isFinite(n) && n > 0) return Math.max(400, Math.min(8000, Math.round(n)));
  } catch {}
  return Number(DEFAULT_MEMORY_CARD_CONFIG?.injectMaxChars?.qq) || 2200;
}

/** 解析 bridge.js 里 purposeContextBlocks 的实际注入形态（不写死任何上限数字）。 */
function detectPurposeInjectModes() {
  const code = readText(path.join(ROOT, 'src', 'bridge.js'));
  const lineOf = (needle) => {
    const i = code.split('\n').findIndex((l) => l.includes(needle));
    return i >= 0 ? i + 1 : null;
  };
  const result = { memoryCard: { mode: 'unknown', limit: null, line: null, detail: '没找到 purposeContextBlocks 里的记忆卡注入' }, biliBrief: { mode: 'unknown', limit: null, line: null, detail: '没找到 purposeContextBlocks 里的 B站 brief 注入' } };

  // 记忆卡：优先看「可见截断」形态；找不到再看静默 slice 形态。
  const visibleMem = /sliceWithVisibleMarker\(\s*memoryCardText\s*,\s*memoryCardInjectBudgetChars\(\)/.exec(code);
  const silentMem = /memoryCardText\.slice\(\s*0\s*,\s*(\d+)\s*\)/.exec(code);
  if (visibleMem) {
    result.memoryCard = { mode: 'visible', limit: readUnifiedMemoryCardBudget(), line: lineOf('sliceWithVisibleMarker(memoryCardText'), detail: '可见截断（…[截断] 标记）+ 统一预算 helper' };
  } else if (silentMem) {
    result.memoryCard = { mode: 'silent', limit: Number(silentMem[1]), line: lineOf('memoryCardText.slice'), detail: `静默 slice(0,${silentMem[1]})，无标记` };
  }

  // B站 brief：同样两种形态；可见形态的上限数字从代码里解析，不写死。
  const visibleBili = /sliceWithVisibleMarker\(\s*biliBrief\s*,\s*(\d+)/.exec(code);
  const silentBili = /biliBrief\.slice\(\s*0\s*,\s*(\d+)\s*\)/.exec(code);
  if (visibleBili) {
    result.biliBrief = { mode: 'visible', limit: Number(visibleBili[1]), line: lineOf('sliceWithVisibleMarker(biliBrief'), detail: `可见截断（…[截断] 标记），上限 ${visibleBili[1]}（代码里读出来的）` };
  } else if (silentBili) {
    result.biliBrief = { mode: 'silent', limit: Number(silentBili[1]), line: lineOf('biliBrief.slice'), detail: `静默 slice(0,${silentBili[1]})，无标记` };
  }
  return result;
}

function auditPurposeCaps() {
  const memDir = activeMemoryPaths().dir;
  const promptPaths = resolveMemoryCardPaths(memDir);
  const memFile = fs.existsSync(promptPaths.promptQq) ? promptPaths.promptQq : promptPaths.promptQqGroup;
  const memChars = readText(memFile).trim().length;
  const modes = detectPurposeInjectModes();

  // 记忆卡
  {
    const m = modes.memoryCard;
    if (m.mode === 'silent') {
      truncated('目的上下文记忆卡', 'purpose', `bridge.js:${m.line} 是静默 slice，上限 ${m.limit}；当前源 ${memChars} 字符会无声丢 ${Math.max(0, memChars - m.limit)} 字符（建议改成带可见标记）`);
    } else if (m.mode === 'visible') {
      const limit = m.limit;
      if (memChars > limit) {
        warn('目的上下文记忆卡', 'purpose', `源 ${memChars} > 预算 ${limit}（bridge.js:${m.line} 可见截断，会留 …[截断] 标记）：按设计裁剪，不是静默丢失`);
      } else {
        add({ key: 'purpose', block: '目的上下文记忆卡', ok: true, level: 'ok', source: memChars, injected: memChars, limit, limitFrom: `bridge.js purposeContextBlocks 可见截断 + 统一预算（当前 ${limit}）`, detail: `完整（余 ${limit - memChars}）` });
      }
    } else {
      info('目的上下文记忆卡', 'purpose', m.detail);
    }
  }

  // B站 brief
  {
    const b = modes.biliBrief;
    const charDir = path.dirname(memDir);
    const biliChars = readText(path.join(charDir, 'bili', 'bili-memory-brief.md')).trim().length;
    if (b.mode === 'silent') {
      truncated('目的上下文B站brief', 'purpose', `bridge.js:${b.line} 是静默 slice，上限 ${b.limit}；当前源 ${biliChars} 字符会无声丢 ${Math.max(0, biliChars - b.limit)} 字符`);
    } else if (b.mode === 'visible') {
      if (biliChars > b.limit) {
        warn('目的上下文B站brief', 'purpose', `源 ${biliChars} > 预算 ${b.limit}（可见截断，会留 …[截断] 标记）：按设计裁剪，不是静默丢失`);
      } else {
        add({ key: 'purpose', block: '目的上下文B站brief', ok: true, level: 'ok', source: biliChars, injected: biliChars, limit: b.limit, limitFrom: 'bridge.js purposeContextBlocks 可见截断（上限从代码解析）', detail: `完整（余 ${b.limit - biliChars}）` });
      }
    } else {
      info('目的上下文B站brief', 'purpose', b.detail);
    }
  }
}

// ── selftest：证明截断检测不是摆设 ──
function runSelftest() {
  const src = readText(rulesCoreFile()).trim();
  const cases = [];
  cases.push({ name: '源为空 → 判为没找到（调用方会跳过，不误报完整）', pass: matchInjected('', 'abc').found === false });
  if (src) {
    const full = matchInjected(src, src);
    cases.push({ name: '完整源 → 命中全部', pass: full.found && full.matched === src.length, got: `${full.matched}/${src.length}` });
    const half = matchInjected(src, `## 前言\n\n${src.slice(0, Math.max(50, Math.floor(src.length / 2)))}`);
    cases.push({ name: '模拟截断一半 → 判为未完整', pass: half.found && half.matched < src.length, got: `${half.matched}/${src.length}` });
    cases.push({ name: '整块丢失 → 判为找不到', pass: !matchInjected(src, '（整块删掉）').found });
  }
  // purpose 注入形态检测：审计不能再把「可见截断」误报成静默丢失，也不能漏掉真实回归。
  const realModes = detectPurposeInjectModes();
  cases.push({ name: 'purpose 记忆卡当前是可见截断形态（读代码，不写死数字）', pass: realModes.memoryCard.mode === 'visible', got: `${realModes.memoryCard.mode}/预算 ${realModes.memoryCard.limit}` });
  cases.push({ name: 'purpose B站 brief 当前也是可见截断形态', pass: realModes.biliBrief.mode === 'visible', got: `${realModes.biliBrief.mode}/上限 ${realModes.biliBrief.limit}` });
  // 用假代码片段验证「回归到静默 slice 时会被抓到」
  const fakeSilent = 'const x = `【记忆卡】\\n${memoryCardText.slice(0, 2400)}`; const y = `${biliBrief.slice(0, 1800)}`;';
  cases.push({ name: '模拟回归到静默 slice → 检测器判 silent', pass: /memoryCardText\.slice\(\s*0\s*,\s*\d+\s*\)/.test(fakeSilent) && /biliBrief\.slice\(\s*0\s*,\s*\d+\s*\)/.test(fakeSilent) });
  const ok = cases.every((c) => c.pass);
  console.log(`SELFTEST ${ok ? 'PASS' : 'FAIL'}（${cases.length} 项）`);
  for (const c of cases) console.log(`  ${c.pass ? '✅' : '❌'} ${c.name}${c.got ? ` · ${c.got}` : ''}`);
  return ok;
}

// ── main ──
function conversationKeys() {
  const groups = Array.isArray(cfg?.allow?.groups) ? cfg.allow.groups.map((g) => `group:${g}`) : [];
  const privates = Array.isArray(cfg?.allow?.private) ? cfg.allow.private.map((q) => `private:${q}`) : [];
  return [...groups, ...privates].filter(Boolean);
}

function main() {
  if (OPT.selftest) { process.exitCode = runSelftest() ? 0 : 1; return; }
  const keys = OPT.key ? [OPT.key] : conversationKeys();
  if (!keys.length) { console.log('SKIP: 白名单为空，无会话可审计'); return; }

  try {
    for (const key of keys) auditKey(key);
    auditPurposeCaps();
  } catch (error) {
    console.log(`AUDIT-ERROR: ${String(error?.stack ?? error).slice(0, 800)}`);
    process.exitCode = 2;
    return;
  }

  if (!ARGS.includes('--no-sample-state')) checkSampleJitter();
  const trunc = results.filter((r) => r.level === 'truncated');
  const unknownRes = results.filter((r) => r.level === 'unknown');
  const hard = [...trunc, ...unknownRes];
  const warns = results.filter((r) => r.level === 'warn');
  const infos = results.filter((r) => r.level === 'info');
  const oks = results.filter((r) => r.level === 'ok');
  const noPrompt = auditedWakes === 0;

  if (OPT.json) {
    console.log(JSON.stringify({
      at: new Date().toISOString(), character: readCurrentCharacter(), results,
      truncated: trunc.map((r) => ({ key: r.key, block: r.block, detail: r.detail })),
      unknown: unknownRes.map((r) => ({ key: r.key, block: r.block, detail: r.detail })),
      warnings: warns.map((r) => ({ key: r.key, block: r.block, detail: r.detail })),
    }, null, 2));
    process.exitCode = hard.length ? 1 : 0;
    return;
  }

  console.log(`=== 注入完整性审计 · ${new Date().toLocaleString('zh-CN', { hour12: false })} ===`);
  console.log(`角色 ${readCurrentCharacter()?.name ?? '?'} · 数据源 DSH 会话日志（真实交付 prompt）`);
  if (OPT.verbose) {
    console.log('');
    console.log(String('会话').padEnd(20) + String('块').padEnd(20) + String('源').padEnd(6) + String('注入').padEnd(6) + '结论');
    for (const r of oks) console.log(String(r.key).padEnd(20) + String(r.block).padEnd(20) + String(r.source ?? '-').padEnd(6) + String(r.injected ?? '-').padEnd(6) + (r.detail || '完整'));
  }
  console.log('');
  if (noPrompt) {
    console.log('SKIP: 没找到近期的真实唤醒 prompt（会话刚换过代或还没醒过），本次无法比对');
  } else if (!hard.length) {
    console.log('TRUNCATED: 无（本次未发现静默截断）');
  }
  for (const r of trunc) console.log(`TRUNCATED: ${r.block} [${r.key}] ${r.detail}`);
  for (const r of unknownRes) console.log(`UNKNOWN: ${r.block} [${r.key}] ${r.detail}`);
  for (const r of warns) console.log(`WARN: ${r.block} [${r.key}] ${r.detail}`);
  if (OPT.verbose) for (const r of infos) console.log(`INFO: ${r.block} [${r.key}] ${r.detail}`);
  console.log(`\n结论：静默截断 ${trunc.length} 处；未知/待证 ${unknownRes.length} 处；当前状态下的设计内裁剪 ${warns.length} 条；稳态说明 ${infos.length} 条${OPT.verbose ? '' : '（--verbose 查看）'}。`);
  process.exitCode = hard.length ? 1 : 0;
}

main();
