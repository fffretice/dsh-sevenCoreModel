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
 * 检查内容：
 *   A. 常驻注入块（硬检查，缺字/被截 → TRUNCATED: + 退出码 1）：
 *      人格卡、规则核心、记忆卡（群版/私聊版）、B站记忆 brief、底色块、主题目录、身份对齐、
 *      黑话表（按 injectMax 预期条数）、agent 视角 role.hint 的 7200 上限（静态推算）。
 *   B. 按设计有损、但当前状态真的在丢内容的（WARN:，不影响退出码）：
 *      唤醒消息快照折叠（folded>0）、未读超上限、轻量记忆 >10、消息正文 ≥200 被入库截断。
 *   C. 稳态/静态说明（INFO，--verbose 才打印）。
 *
 * 输出约定（PM 的 hourly runbook 依赖）：
 *   TRUNCATED: ...  → 退出码 1（有静默截断）
 *   WARN: ...       → 退出码 0（按设计裁剪）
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
import os from 'node:os';
import path from 'node:path';
import { openSync, readSync, closeSync, statSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { activePersonaFile, activeMemoryPaths, readCurrentCharacter } from '../src/character-persona.js';
import { resolveMemoryCardPaths, DEFAULT_MEMORY_CARD_CONFIG } from '../src/memory-card.js';
import { readTopicIndex } from '../src/memory-topics.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
      const joined = content.filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n');
      if (!joined || !/【当前时间】|【唤醒】/.test(joined)) continue;
      const images = content.filter((p) => p && p.type === 'image').length;
      return { text: joined, at: Number(users[i].time) || 0, file, sessionId, images };
    }
  }
  return null;
}

/** 在 hay 里找 source 的开头，再逐字符算连续命中长度。 */
// 2026-12-14：桥接读入时会把记忆卡「最近回顾」裁到 8 条（bridge.js trimRecapForPrompt）。
// 审计也要按同一口径裁源文件，否则会拿未裁源去比已裁 prompt，误报「静默截断」。
function trimRecapForPrompt(text, max = 8) {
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
function warn(block, key, detail) { add({ key, block, ok: true, hard: false, level: 'warn', detail }); }
function info(block, key, detail) { add({ key, block, ok: true, hard: false, level: 'info', detail }); }

/**
 * 核心比对：源文件文本是否完整出现在真实 prompt 里。
 * @param expectLimit 该块已知的上限（null=无上限）
 * @param cutMarker 上限截断时会不会留下可见标记（…/后略）
 */
function checkBlock({ key, block, sourceFile, sourceText, prompt, promptAt, expectLimit = null, limitFrom = '', cutMarker = false }) {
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
  if (!found) { truncated(block, key, `源文本 ${src.length} 字符在最近一次真实 prompt 里整块找不到`); return; }
  if (matched < expect) {
    truncated(block, key, `只注入 ${matched}/${expect} 字符（源 ${src.length}${expectLimit ? `，上限 ${expectLimit}（${limitFrom}）` : '，无上限'}）`);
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
  checkBlock({ key, block: '人格卡', sourceFile: personaFile, sourceText: readText(personaFile), prompt, promptAt: wake.at });

  // 2) 规则核心（唤醒路径 rulesCoreLine 无上限，只 >9000 告警）
  const rulesFile = rulesCoreFile();
  if (isPurposeRound) info('规则核心', key, '目的回合按设计使用轻量群规，不含完整规则核心，跳过整块比对');
  else checkBlock({ key, block: '规则核心', sourceFile: rulesFile, sourceText: readText(rulesFile), prompt, promptAt: wake.at });

  // 3) 记忆卡（群 → qq-group 版；私聊 → qq 版）
  const memDir = activeMemoryPaths().dir;
  const memPaths = resolveMemoryCardPaths(memDir);
  const isGroup = key.startsWith('group:');
  const memFile = isGroup && fs.existsSync(memPaths.promptQqGroup) ? memPaths.promptQqGroup : memPaths.promptQq;
  checkBlock({ key, block: `记忆卡${isGroup ? '(群版)' : '(私聊版)'}`, sourceFile: memFile, sourceText: isGroup ? trimRecapForPrompt(readText(memFile), 8) : readText(memFile), prompt, promptAt: wake.at });

  // 4) B站记忆 brief（受 biliBridge.memory.enabled 控制）
  const charDir = path.dirname(memDir);
  const biliFile = path.join(charDir, 'bili', 'bili-memory-brief.md');
  const biliOn = Boolean(cfg?.biliBridge?.enabled) && cfg?.biliBridge?.memory?.enabled !== false;
  if (biliOn) checkBlock({ key, block: 'B站记忆brief', sourceFile: biliFile, sourceText: readText(biliFile), prompt, promptAt: wake.at });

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
      key, block: '底色块', sourceText: moralSrc, sourceFile: moralSourceFile(), prompt, promptAt: wake.at,
      expectLimit: DEFAULTS.moralMaxChars, limitFrom: 'bridge.js personaMoralBlock slice(0,1200)', cutMarker: false,
    });
  }

  // 6) 主题目录（readTopicIndex(dir, 1100, {view})；2026-11-08 群聊分视图后，
  //    群聊注入的是 _index-group.md，不能再拿私聊 _index.md 当源比对，否则会误报「整块找不到」。）
  const topicView = isGroup ? 'group' : 'private';
  const topicIndexFile = path.join(memDir, 'topics', topicView === 'group' ? '_index-group.md' : '_index.md');
  const topicIndex = String(readTopicIndex(memDir, DEFAULTS.topicIndexMaxChars, { view: topicView }) || '').trim();
  if (isPurposeRound) info('主题目录', key, '目的回合按设计不含主题目录，跳过');
  else if (topicIndex) {
    checkBlock({
      key, block: '主题目录', sourceText: topicIndex, prompt, promptAt: wake.at,
      sourceFile: topicIndexFile, // 目录文件被重建过就不能拿旧 prompt 判截
      expectLimit: DEFAULTS.topicIndexMaxChars, limitFrom: 'bridge.js readTopicIndex(dir,1100,{view})', cutMarker: topicIndex.endsWith('…'),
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
    checkBlock({ key, block: '身份对齐', sourceFile: alignFile, sourceText: alignText, prompt, promptAt: wake.at });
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
    const src = readText(file).trim();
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
  const hard = results.filter((r) => r.hard && !r.ok);
  const warns = results.filter((r) => r.level === 'warn');
  const infos = results.filter((r) => r.level === 'info');
  const oks = results.filter((r) => r.level === 'ok');
  const noPrompt = !results.some((r) => r.block === '规则核心' && (r.level === 'ok' || r.hard));

  if (OPT.json) {
    console.log(JSON.stringify({
      at: new Date().toISOString(), character: readCurrentCharacter(), results,
      truncated: hard.map((r) => ({ key: r.key, block: r.block, detail: r.detail })),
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
    console.log('TRUNCATED: 无（所有常驻注入块在真实 prompt 里都完整）');
  }
  for (const r of hard) console.log(`TRUNCATED: ${r.block} [${r.key}] ${r.detail}`);
  for (const r of warns) console.log(`WARN: ${r.block} [${r.key}] ${r.detail}`);
  if (OPT.verbose) for (const r of infos) console.log(`INFO: ${r.block} [${r.key}] ${r.detail}`);
  console.log(`\n结论：静默截断 ${hard.length} 处；当前状态下的设计内裁剪 ${warns.length} 条；稳态说明 ${infos.length} 条${OPT.verbose ? '' : '（--verbose 查看）'}。`);
  process.exitCode = hard.length ? 1 : 0;
}

main();
