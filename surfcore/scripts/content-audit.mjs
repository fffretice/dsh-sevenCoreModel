#!/usr/bin/env node
/**
 * 内容沉淀审计（content-audit）—— 只读、确定性规则，不调用模型。
 *
 * 背景：内容审计的回顾体检项。
 *   每轮进 prompt 的「规则核心 / 记忆卡」，按需注入的「learn-ledger / teachings / pending-rules」，
 *   以及经验核心的 env-culture / culture，都可能在自动沉淀时混进原话碎片、自省循环、近重复、
 *   开发侧消息和 last-wins 覆盖。早检此前只看规则文件和 teach 遗漏，查不到这些通道。
 *
 * 本脚本把四类检查收成一份报告（JSON + 人类可读摘要），给 06:00 早检 / 08:00 早报直接调用：
 *   1) 规则核心：原始对话碎片、近重复、空条目、模糊印象无行为条目；与 rules-meta 条数/孤儿比对。
 *   2) 经验核心：同 id 多行冲突（last-wins 让 active 被 draft 盖掉）、重复 id、近重复文本、
 *      active 中空/过短/原始碎片/个人信息、env-culture 每群 active > 1。
 *   3) 教学/学习通道：learn-ledger group 源注入候选里的技术/@他人/单次玩梗；
 *      teachings 的系统/开发侧、多句原话、超期、过短；pending-rules 无 triage.kind。
 *   4) 记忆卡 recap：私聊（memory-card-prompt-qq.md）与群聊（memory-card-prompt-qq-group.md）
 *      两个注入块都要体检：sections 数、回顾条数/占比、行间空行、空板块；群版是否混入私聊回顾；
 *      私聊仍查「被批评→自我检讨/保证/道歉」类行、同主题近 7 天重复、「以后/下次/保证」承诺句。
 *      阈值取轻量档：正常 8 条回顾 / 7–8 个板块不会误报，只报明显膨胀或退化。
 *
 * 用法：
 *   node scripts/content-audit.mjs                 # 人类可读摘要到 stdout（含最后一行汇总）
 *   node scripts/content-audit.mjs --json          # 只输出 JSON
 *   node scripts/content-audit.mjs --sync          # 额外写 state/content-audit/<YYYY-MM-DD>.json + latest.json
 *   node scripts/content-audit.mjs --sync --quiet  # 只打最后一行汇总（给 bridge/PM 抓）
 *
 * 退出码：0 = 正常（发现问题也是 0）；1 = 有 P0（数据源缺失/结构坏到无法审计）；2 = 参数错。
 * 只读承诺：默认不写任何文件；--sync 只写 CONTENT_AUDIT_OUT_DIR（默认 state/content-audit/）。
 *
 * 测试/复现用环境变量（不影响生产路径）：
 *   CONTENT_AUDIT_STATE_DIR  覆盖 state/ 目录（可指向备份快照）
 *   CONTENT_AUDIT_RULES_FILE 覆盖规则核心文件
 *   CONTENT_AUDIT_CARD_PROMPT 覆盖私聊记忆卡 prompt
 *   CONTENT_AUDIT_CARD_PROMPT_GROUP 覆盖群聊记忆卡 prompt（未设置且私有 prompt 被覆盖时，
 *                             默认找同目录的 memory-card-prompt-qq-group.md，避免误读生产文件）
 *   CONTENT_AUDIT_OUT_DIR    覆盖 --sync 输出目录
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.HOME || '/Users/{{USER}}';
const ROOT = process.env.CONTENT_AUDIT_ROOT || path.join(HERE, '..');
const STATE = process.env.CONTENT_AUDIT_STATE_DIR || path.join(ROOT, 'state');
const OUT_DIR = process.env.CONTENT_AUDIT_OUT_DIR || path.join(STATE, 'content-audit');

// 当前角色目录：以插件写的 current.json 为准，读不到再退回默认角色。
const CHAR_DIR = (() => {
  try {
    const cur = JSON.parse(fs.readFileSync(path.join(HOME, '.dsh/surfcore/characters/current.json'), 'utf8'));
    if (cur && cur.dir) return String(cur.dir);
  } catch {}
  return path.join(HOME, '.dsh/surfcore/characters/char-mvrmbhii');
})();
const RULES_FILE = process.env.CONTENT_AUDIT_RULES_FILE || path.join(CHAR_DIR, '规则.md');
const CARD_PROMPT_FILE = process.env.CONTENT_AUDIT_CARD_PROMPT || path.join(CHAR_DIR, 'memory/memory-card-prompt-qq.md');
// 群聊注入块（2026-12-15 task-23）：默认与私聊同目录；测试/备份用 CONTENT_AUDIT_CARD_PROMPT_GROUP 覆盖。
// 如果只覆盖了 CONTENT_AUDIT_CARD_PROMPT，则优先找同目录的 group 文件，不回头读生产路径。
const CARD_PROMPT_GROUP_FILE = process.env.CONTENT_AUDIT_CARD_PROMPT_GROUP
  || (process.env.CONTENT_AUDIT_CARD_PROMPT
    ? path.join(path.dirname(CARD_PROMPT_FILE), 'memory-card-prompt-qq-group.md')
    : path.join(CHAR_DIR, 'memory/memory-card-prompt-qq-group.md'));

const DAY = (() => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
})();
const NOW = Date.now();

// ── 通用小工具 ────────────────────────────────────────────────────────────────
const read = (f, fb = '') => { try { return fs.readFileSync(f, 'utf8'); } catch { return fb; } };
const readJson = (f) => {
  try { return { ok: true, data: JSON.parse(read(f)) }; }
  catch (e) { return { ok: false, error: String(e?.message ?? e) }; }
};
const exists = (f) => { try { fs.accessSync(f); return true; } catch { return false; } };
const clip = (s, n = 120) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
const norm = (s) => String(s ?? '')
  .replace(/[（(]\s*\d+\/\d+\s*[)）]/g, '')
  .replace(/[\s，。！？、：；「」『』（）()\-—－·“”"'’‘,\.!\?:;~…*`#\[\]【】|]+/g, '')
  .toLowerCase();
const bigrams = (s) => {
  if (!s) return new Set();
  if (s.length < 2) return new Set([s]);
  const set = new Set();
  for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
  return set;
};
const jaccard = (a, b) => {
  const A = bigrams(a); const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter += 1;
  return inter / (A.size + B.size - inter);
};
const overlapCharSet = (a, b) => {
  const A = new Set([...norm(a)]); const B = new Set([...norm(b)]);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const c of B) if (A.has(c)) hit += 1;
  return hit / B.size;
};
const issue = (type, severity, data = {}) => ({ type, severity, ...data });
const P0 = 'P0'; const P1 = 'P1'; const P2 = 'P2';

// ── 1. 规则核心 ──────────────────────────────────────────────────────────────
const RULE_AUTO_SECTION_RE = /管理员教过的|群里学到的|模糊印象|你自己认的规矩/;
const RAW_FRAGMENT_MARKERS = /(你刚才|刚刚|上次|我明明|我什么时候|我教过你|不是私下说的|去和助手|排查一下|搜索一下|为什么没有|怎么又|你知道吗|知道吗|不是说|和你说过|跟你说过)/;
const GARBLE_RE = /（[；;]|[；;]）|（\]|（（|））|（\)|【【|】】/;
function garbleReason(text) {
  const t = String(text || '');
  const opens = (t.match(/（/g) || []).length;
  const closes = (t.match(/）/g) || []).length;
  if (opens !== closes) return '括号不配对';
  if (/（[；;]|[；;]）/.test(t)) return '括号里是分号';
  if (/（\]|（（|））|（\)|【【|】】/.test(t)) return '括号/引号坏';
  if (/[\[\]]/.test(t) && !/[「」]/.test(t)) return '方括号残留';
  return '';
}

function parseRules(raw) {
  const sections = [];
  let cur = { title: '(前言)', lines: [] };
  for (const line of raw.split('\n')) {
    const m = line.match(/^##\s+(.+)$/);
    if (m) { sections.push(cur); cur = { title: m[1].trim(), lines: [] }; }
    else cur.lines.push(line);
  }
  sections.push(cur);
  const autoSections = sections.filter((s) => RULE_AUTO_SECTION_RE.test(s.title));
  const entries = [];
  for (const s of autoSections) {
    for (const line of s.lines) {
      const t = line.trim();
      if (t.startsWith('- ')) entries.push({ section: s.title, text: t.slice(2).trim() });
    }
  }
  return { sections, entries };
}

function auditRules() {
  const issues = [];
  const info = { path: RULES_FILE, exists: exists(RULES_FILE), chars: 0, autoEntries: 0, bySection: {}, metaRules: 0, metaOrphans: 0, metaMissing: 0 };
  const raw = read(RULES_FILE);
  if (!raw.trim()) {
    issues.push(issue('rules_source_missing', P0, { text: clip(RULES_FILE, 160) }));
    return { info, issues };
  }
  info.chars = [...raw].length;
  const parsed = parseRules(raw);
  const entries = parsed.entries;
  info.autoEntries = entries.length;
  for (const e of entries) info.bySection[e.section] = (info.bySection[e.section] || 0) + 1;

  // 1.1 原始对话碎片：长句多分句 / 多问句 / 带具体时刻 / 对话残留 / >80 字
  // 注意：模糊印象是规则降级后的遗忘入口（管理员 10-30/11-06 定），长句是正常形态，不按碎片报。
  for (const e of entries) {
    if (/模糊印象/.test(e.section)) continue;
    const t = e.text;
    // 2026-12-04：管理员教过区里由路由写出的「抽象规则」不是原话碎片。
    // 判据用结构：不含第一/二人称（我/你）、无问句 → 是归纳后的规则；原话通常带「我/你」或反问。
    if (/管理员教过/.test(e.section) && !/[我你]/.test(t) && !/[？?]/.test(t)) continue;
    const clauses = (t.match(/[；;]/g) || []).length;
    const qs = (t.match(/[？?]/g) || []).length;
    const time = /(\d{1,2}月\d{1,2}日|\d{1,2}[:：]\d{2})/.test(t);
    const garble = garbleReason(t);
    const reasons = [];
    if (clauses >= 2) reasons.push('多分句');
    if (clauses >= 1 && [...t].length >= 45) reasons.push('长多句');
    if (qs >= 2) reasons.push('多问句');
    if (time) reasons.push('带精确时刻');
    if (/(?:[A-Za-z]{2,}群|群友C群|群友B群|哪个群|群里(?:说|提))/i.test(t)) reasons.push('带群名');
    if (RAW_FRAGMENT_MARKERS.test(t)) reasons.push('对话残留');
    if ([...t].length > 80) reasons.push('>80字');
    if (garble) reasons.push(garble);
    if (reasons.length) {
      issues.push(issue(garble ? 'rules_garble' : 'rules_raw_fragment', P1, {
        section: e.section, text: clip(t, 160), reasons,
      }));
    }
  }

  // 1.2 空条目
  for (const e of entries) {
    if (!norm(e.text)) issues.push(issue('rules_empty_entry', P1, { section: e.section, text: clip(e.text, 80) }));
  }

  // 1.3 近重复（同一自动段内，字符集重合 ≥0.85 或包含）
  const autoNorm = entries.map((e) => norm(e.text));
  const dupSeen = new Set();
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const a = entries[i]; const b = entries[j];
      const na = autoNorm[i]; const nb = autoNorm[j];
      if (!na || !nb) continue;
      const contain = na.includes(nb) || nb.includes(na);
      const sim = overlapCharSet(a.text, b.text);
      if (contain || sim >= 0.85) {
        const key = `${i}|${j}`;
        if (!dupSeen.has(key)) {
          dupSeen.add(key);
          issues.push(issue('rules_near_dup', P2, {
            a: clip(a.text, 90), b: clip(b.text, 90), similarity: Number(sim.toFixed(2)), contain,
          }));
        }
      }
    }
  }

  // 1.4 「模糊印象」**不当作垃圾**：这是规则降级后的遗忘机制（管理员 10-30/11-06 拍板），
  // 留一句「好像有这么回事，细节记不清了」是她以后能想起来、去记忆库翻的入口。
  // 2026-12-03：管理员指出昨天的清理误删了印象；审计不再把这些条目标成可疑，删规则时必须留印象+归档。

  // 1.5 与 rules-meta 比对（孤儿 = meta 有、文件没有；missing = 文件自动段有、meta 没追踪）
  const meta = readJson(path.join(STATE, 'rules-meta.json'));
  if (!meta.ok) {
    issues.push(issue('rules_meta_unreadable', P0, { error: clip(meta.error, 120) }));
  } else {
    const metaRules = Array.isArray(meta.data?.rules) ? meta.data.rules : [];
    info.metaRules = metaRules.length;
    const fileSet = new Set(entries.map((e) => norm(e.text)));
    const metaSet = new Set(metaRules.map((r) => norm(r?.text)));
    for (const r of metaRules) {
      if (fileSet.has(norm(r?.text))) continue;
      info.metaOrphans += 1;
      issues.push(issue('rules_meta_orphan', P1, { text: clip(r?.text, 140), section: r?.section || '' }));
    }
    // 印象段按设计不进 meta（只追踪管理员教过的）；owner 段缺失才算漂移。
    const ownerEntries = entries.filter((e) => /管理员教过的/.test(e.section));
    for (const e of ownerEntries) {
      if (!metaSet.has(norm(e.text))) {
        info.metaMissing += 1;
        issues.push(issue('rules_meta_missing', P2, { text: clip(e.text, 140), section: e.section }));
      }
    }
  }
  info.sections = parsed.sections.map((s) => s.title);
  return { info, issues };
}

// ── 2. 经验核心 ──────────────────────────────────────────────────────────────
const PLACEHOLDER_RE = /^(\[表情\]|\[图片\]|\[视频\]|\[卡片消息\]|\[语音\]|\[文件\]|\[链接\]|\[转发消息\]|\[动画表情\])+$/;
const STATUS_RANK = { active: 3, checked: 3, candidate: 2, draft: 1 };

function readJsonl(file) {
  const rows = [];
  let bad = 0;
  let lineNo = 0;
  for (const line of read(file).split('\n')) {
    lineNo += 1;
    const t = line.trim();
    if (!t) continue;
    try { rows.push({ line: lineNo, value: JSON.parse(t) }); }
    catch { bad += 1; }
  }
  return { rows, bad };
}

function auditExperience() {
  const issues = [];
  const info = { records: 0, envCulture: 0, culture: 0, dupIds: 0, sameIdMultiLine: 0, activeGroups: 0, nearDupPairs: 0, noSituation: 0, badLines: 0 };

  // 2.1 env-culture / culture：同 id 多行冲突（last-wins 可能把 active 盖成 draft）
  for (const [file, label] of [
    ['experience/env-culture.jsonl', 'env-culture'],
    ['experience/culture.jsonl', 'culture'],
  ]) {
    const p = path.join(STATE, file);
    if (!exists(p)) continue;
    const { rows, bad } = readJsonl(p);
    info.badLines += bad;
    if (label === 'env-culture') info.envCulture = rows.length;
    else info.culture = rows.length;
    const byId = new Map();
    for (const { line, value } of rows) {
      const id = String(value?.id || '');
      if (!id) continue;
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push({ line, value });
    }
    for (const [id, arr] of byId) {
      if (arr.length <= 1) continue;
      info.sameIdMultiLine += 1;
      const statuses = arr.map((x) => String(x.value?.status || ''));
      const last = statuses[statuses.length - 1];
      const best = Math.max(...statuses.map((s) => STATUS_RANK[s] || 0));
      const regression = (STATUS_RANK[last] || 0) < best;
      // 2026-12-03：append-only 文件里同一 id 的「状态不变」更新行是设计（last-wins 加载），
      // 只有状态回退（active→candidate 等）才是问题；不再把正常更新当 P2。
      if (!regression) continue;
      issues.push(issue('exp_same_id_multiline', P1, {
        file: label, id, lines: arr.map((x) => x.line), statuses,
        lastWinsStatus: last, statusRegression: regression,
        text: clip(arr[arr.length - 1].value?.topic || arr[arr.length - 1].value?.impression || arr[arr.length - 1].value?.description, 100),
      }));
    }
  }

  // 2.2 重复 id（lessons/observations）；records.jsonl 是 append-only 版本流（open→finalized 同 id 更新），
  // 由 compactRecords 压缩，不算重复问题（2026-12-04 修口径）。
  for (const file of ['experience/lessons.jsonl', 'experience/observations.jsonl']) {
    const p = path.join(STATE, file);
    if (!exists(p)) continue;
    const { rows, bad } = readJsonl(p);
    info.badLines += bad;
    const seen = new Map();
    for (const { line, value } of rows) {
      const id = String(value?.id || '');
      if (!id) continue;
      seen.set(id, (seen.get(id) || 0) + 1);
      if (file.endsWith('records.jsonl')) info.records = rows.length;
    }
    for (const [id, n] of seen) {
      if (n > 1) {
        info.dupIds += 1;
        issues.push(issue('exp_dup_id', P1, { file, id, lines: n }));
      }
    }
  }

  // 2.3 近重复文本：records.jsonl 同 env + situation 归一化后 bigram 相似 ≥0.9（长度≥10，排除占位）
  const recPath = path.join(STATE, 'experience/records.jsonl');
  if (exists(recPath)) {
    const { rows } = readJsonl(recPath);
    const buckets = new Map();
    for (const { value: r } of rows) {
      const s = norm(r?.situation);
      if (!s || s.length < 10 || PLACEHOLDER_RE.test(s)) continue;
      const key = String(r?.env?.key || r?.env?.place || '');
      if (!buckets.has(key)) buckets.set(key, []);
      const steps = Array.isArray(r?.action?.steps) ? r.action.steps : [];
      const act = steps.length ? steps.map((x) => String(x?.what || '')).join('|') : String(r?.action?.what || '');
      buckets.get(key).push({ id: r?.id, at: Number(r?.at) || 0, s, status: r?.status, act: norm(act) });
    }
    for (const [envKey, list] of buckets) {
      for (let i = 0; i < list.length; i += 1) {
        for (let j = i + 1; j < list.length; j += 1) {
          const a = list[i]; const b = list[j];
          if (Math.abs(a.s.length - b.s.length) > 10) continue;
          // 同一事件会先落 observed_pending、后落 finalized，两条 situation 相同是生命周期，不是重复记录。
          const stA = String(a.status || ''); const stB = String(b.status || '');
          const lifecycle = (stA === 'observed_pending' && stB === 'finalized') || (stA === 'finalized' && stB === 'observed_pending')
            || (stA === 'open' && stB === 'finalized') || (stA === 'finalized' && stB === 'open');
          if (lifecycle) continue;
          const sim = a.s === b.s ? 1 : jaccard(a.s, b.s);
          // 同一条来话她可能回多条，一条记录=一次行动；只有「situation 和 action 都近重」才是真重复记录。
          if (sim >= 0.9) {
            const actSim = (a.act && b.act) ? (a.act === b.act ? 1 : jaccard(a.act, b.act)) : 0;
            if (actSim < 0.9) continue;
            info.nearDupPairs += 1;
            issues.push(issue('exp_near_dup', P2, {
              envKey, aId: a.id, bId: b.id, similarity: Number(sim.toFixed(2)), actSimilarity: Number((a.act && b.act ? (a.act === b.act ? 1 : jaccard(a.act, b.act)) : 0).toFixed(2)),
              aText: clip(a.s, 50), bText: clip(b.s, 50),
            }));
          }
        }
      }
    }
    // 无 situation 的观测记录：判据为空，后面无法复用
    for (const { value: r } of rows) {
      if (!String(r?.situation || '').trim()) {
        info.noSituation += 1;
        issues.push(issue('exp_no_situation', P2, { id: r?.id, kind: r?.kind, at: Number(r?.at) || 0 }));
      }
    }
  }

  // 2.4 active 条目质量（env-culture / culture 的 last-wins 结果）
  for (const [file, label] of [
    ['experience/env-culture.jsonl', 'env-culture'],
    ['experience/culture.jsonl', 'culture'],
  ]) {
    const p = path.join(STATE, file);
    if (!exists(p)) continue;
    const { rows } = readJsonl(p);
    const last = new Map();
    for (const { value } of rows) last.set(String(value?.id || ''), value);
    const activeByEnv = new Map();
    for (const r of last.values()) {
      if (String(r?.status || '') !== 'active') continue;
      const envKey = String(r?.envKey || r?.scope?.envKey || '');
      if (label === 'env-culture' && envKey) {
        activeByEnv.set(envKey, (activeByEnv.get(envKey) || 0) + 1);
      }
      const text = String(r?.impression || r?.description || '').trim();
      const n = norm(text).length;
      const reasons = [];
      if (!text) reasons.push('空');
      else if (n < 12) reasons.push('过短');
      if (/「[^」]{12,}」/.test(text) || [...text].length > 120) reasons.push('像原始碎片/未归纳');
      if ((/(?:1[3-9]\d{9})/.test(text)) || /@[\w.-]+\.[A-Za-z]{2,}/.test(text) || /[\w.+-]+@[\w-]+\.[\w.]+/.test(text) || /\b\d{17}[\dXx]\b/.test(text)) reasons.push('含个人信息');
      if (reasons.length) {
        issues.push(issue('exp_active_entry_bad', reasons.includes('含个人信息') ? P1 : P2, {
          file: label, id: r?.id, envKey, reasons, text: clip(text, 140),
        }));
      }
    }
    for (const [envKey, count] of activeByEnv) {
      if (count > 1) {
        info.activeGroups += 1;
        issues.push(issue('exp_env_culture_multi_active', P1, { file: label, envKey, activeCount: count, extra: count - 1 }));
      }
    }
  }

  return { info, issues };
}

// ── 3. 教学 / 学习通道 ────────────────────────────────────────────────────────
const LEARN_TECH_RE = /(代码|接口|token|Token|模型|内存|API|api|部署|仓库|commit|git|prompt|提示词|参数|日志|服务|进程|端口|显卡|显存|插件|脚本|docker|npm|node|数据库|服务器|镜像|platform|pull|install)/;
const LEARN_AT_OTHER_RE = /@(?!角色|角色|角色|旧名)[^\s，。@]{1,20}/;
const LEARN_JOKE_RE = /(哈哈|笑死|草|绷|典|乐|梗|复读|233|能不能|能不能|要不|算了|玩不起)/;
const TEACH_SYS_RE = /(助手|PM|插件|桥接|重启|进程|日志|代码|脚本|接口|API|token|模型|提示词|部署|配置|数据库|服务器|电脑|终端|报错|错误信息|权限|白名单|docker|git|提交|功能|模块|技术|程序|开发|dsh|DSH|Mac|路径|账号|额度|内存)/;

async function currentLearnInjection() {
  // 注入候选与 bridge 同口径：直接复用 learn-ledger.js 的 learnPromptLine（纯函数、无副作用）。
  // 模块加载失败时退化为空，不阻断审计。
  try {
    const mod = await import('../src/learn-ledger.js');
    const ledger = readJson(path.join(STATE, 'learn-ledger.json'));
    if (!ledger.ok || typeof mod.learnPromptLine !== 'function') return { keys: [], error: '' };
    const block = mod.learnPromptLine(ledger.data, { limit: 3 }) || '';
    const keys = [...block.matchAll(/^- 「([^」]+)」：/gm)].map((m) => m[1]);
    return { keys, error: '' };
  } catch (e) {
    return { keys: [], error: String(e?.message ?? e) };
  }
}

function auditTeaching(learnInjection) {
  const issues = [];
  const info = {
    learnItems: 0, learnGroup: 0, learnInjected: learnInjection.keys.length, learnInjectedTexts: learnInjection.keys,
    teachings: 0, teachingsSuspect: 0, pendingRules: 0, pendingNoTriage: 0,
  };

  // 3.1 learn-ledger：group 源注入候选里的技术 / @他人 / 单次玩梗 / 第一人称闲聊
  const ledger = readJson(path.join(STATE, 'learn-ledger.json'));
  if (!ledger.ok) {
    issues.push(issue('teach_learn_ledger_unreadable', P0, { error: clip(ledger.error, 120) }));
  } else {
    const items = ledger.data?.items && typeof ledger.data.items === 'object' ? ledger.data.items : {};
    const entries = Object.entries(items).map(([key, v]) => ({ key, ...v }));
    info.learnItems = entries.length;
    const groupItems = entries.filter((it) => Array.isArray(it.sources) && it.sources.includes('group') && !it.sources.includes('owner'));
    info.learnGroup = groupItems.length;
    const injectedSet = new Set(learnInjection.keys);
    for (const it of groupItems) {
      const t = String(it.key || '');
      const reasons = [];
      if (LEARN_TECH_RE.test(t)) reasons.push('技术向');
      if (LEARN_AT_OTHER_RE.test(t)) reasons.push('@他人');
      if (LEARN_JOKE_RE.test(t)) reasons.push('单次玩梗/请求');
      if (/^[^，。；;]{0,12}(我|咱)/.test(t) && !/(角色|她)/.test(t)) reasons.push('第一人称闲聊(不是说给她)');
      if (norm(t).length < 8) reasons.push('过短');
      if (reasons.length) {
        issues.push(issue('teach_learn_candidate_dirty', P1, {
          key: clip(t, 120), stage: it.stage, weight: Number(it.weight) || 0,
          injected: injectedSet.has(t), reasons,
        }));
      }
    }
    for (const k of learnInjection.keys) {
      const it = groupItems.find((x) => String(x.key) === k);
      if (!it) issues.push(issue('teach_learn_injected_unknown', P2, { key: clip(k, 120) }));
    }
  }

  // 3.2 teachings：系统/开发侧、多句原话、超期、过短
  const teach = readJson(path.join(STATE, 'teachings.json'));
  if (!teach.ok) {
    issues.push(issue('teach_teachings_unreadable', P0, { error: clip(teach.error, 120) }));
  } else {
    const items = Array.isArray(teach.data?.items) ? teach.data.items : [];
    info.teachings = items.length;
    for (const it of items) {
      const t = String(it?.text || '');
      const ageDays = Math.floor((NOW - Number(it?.at || 0)) / 86400e3);
      const reasons = [];
      if (TEACH_SYS_RE.test(t)) reasons.push('系统/开发侧');
      if ((t.match(/[；;]/g) || []).length >= 1 || [...t].length >= 60) reasons.push('多句原话');
      if ([...t].length <= 6) reasons.push('过短');
      if (!it?.usage && Number(it?.at) > 0 && ageDays > 7) reasons.push(`超期${ageDays}d未用`);
      if (reasons.length) {
        info.teachingsSuspect += 1;
        issues.push(issue('teach_teachings_dirty', P1, { text: clip(t, 160), reasons, ageDays, usage: String(it?.usage || '') }));
      }
    }
  }

  // 3.3 pending-rules：没有 triage.kind 的（日记 take() 不看 triage，未分诊会被当可用候选）
  const pending = readJson(path.join(STATE, 'pending-rules.json'));
  if (!pending.ok) {
    issues.push(issue('teach_pending_unreadable', P0, { error: clip(pending.error, 120) }));
  } else {
    const items = Array.isArray(pending.data?.items) ? pending.data.items : [];
    info.pendingRules = items.length;
    for (const it of items) {
      const kind = it?.triage?.kind;
      if (!kind) {
        info.pendingNoTriage += 1;
        // 2026-12-04：新入池的候选要等次日 04:05 分诊，当天报 P1 是噪音。
        // 超过 26 小时仍未分诊才报（说明分诊那一步漏了/失败）。
        const at = Number(it?.at) || 0;
        if (at > 0 && NOW - at > 26 * 3600e3) {
          issues.push(issue('teach_pending_no_triage', P1, { text: clip(it?.text, 120), seen: Number(it?.seen) || 0, at }));
        } else {
          info.pendingAwaitTriage = (Number(info.pendingAwaitTriage) || 0) + 1;
        }
      }
    }
  }
  return { info, issues };
}

// ── 4. 记忆卡 recap ──────────────────────────────────────────────────────────
const SELF_REVIEW_RE = /(对不起|抱歉|我错了|是我不|是我没|我不该|我不应该|我没做到|没管住|顶得太硬|推得太硬|推得硬邦邦|应得太快|有求必应|翻脸不认|反思|检讨|长记性|记牢|脸没记住|名字天天见|鱼味|先想后果|考虑后果|下不为例|我会注意|我要注意)/;
// 只认「承诺句」：以后/下次后面跟行为改变，或保证/一定/再也/不再。
// 不能只看到「以后」就算——「上班以后手感掉了」是时间状语（12-03 实测误报）。
const PROMISE_RE = /(?:以后|下次)[^，。；\n]{0,8}(?:先|就|要|别|不|多|少|会|得|记|翻|查|问|做|看|说|改|换|收|注|检查)|保证|一定(?:会|要|不)|再也(?:不|没)|不再(?:这样|犯|说|问|让|忘|乱|提)/;
const RECAP_THEMES = [
  { key: '道歉', re: /(对不起|抱歉|我错了|是我不|我不该|反思|检讨)/ },
  { key: '翻记忆', re: /(翻记忆|查记忆|查一下记忆|记忆里没有|问过我多少次|问过多少次|去查记忆)/ },
  { key: '看画面', re: /(看画面|看视频|b站|B站|简介和评论|视频本身|只看文字)/ },
  { key: '认脸/认图', re: /(名字天天见|脸没记住|认不出|认脸|蓝毛白花|见过无数次)/ },
  { key: '鱼味', re: /(鱼味)/ },
  { key: '应太快/推脱', re: /(应得太快|有求必应|推得太|翻脸不认|推脱|想后果|考虑一下后果)/ },
];
function herQuotes(line) {
  const out = [];
  for (const m of String(line).matchAll(/她说「([^」]*)」/g)) out.push({ who: '她说', text: m[1] });
  for (const m of String(line).matchAll(/她回：([^\n]*)/g)) out.push({ who: '她回', text: m[1] });
  return out;
}
// 2026-12-15（task-23，12-15 18:08 按管理员 10:19 修正）：统一记忆 prompt + 回顾膨胀/空行体检。
// 新需求：群/私聊同一份通用记忆（含私聊+所有群+所有回顾，带出处）；红线在开口前（群里别把私聊具体内容说出去）。
// 阈值：回顾上限 8→12、占比 0.6→0.7；旧事故形态（17 条回顾挤到只剩 2 板块、null 行、群私聊两版不一致）会报。
const MEMORY_PROMPT_LIMITS = Object.freeze({
  maxRecapLines: 12,
  maxRecapCharRatio: 0.7,
  minSections: 5,
  maxBlankLinesBetweenBullets: 0,
});
// 统一记忆 header/footer 必带的红线词（不是禁相关话题，是群里不说私聊具体内容、可旁敲侧击）。
const UNIFIED_REDLINE_RE = /别把私聊[^\n]*说出去/;
const PRIVATE_RECAP_MARK_RE = /(最近回顾\s*·\s*私聊|昨天你们聊过（私聊）)/;
const round3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

/** 纯文本解析：sections / bullets / 回顾条数/字符占比 / 空行 / 空板块。 */
function analyzeMemoryPrompt(raw) {
  const text = String(raw || '');
  const lines = text.split('\n');
  const sections = [];
  let cur = null;
  const bullets = [];
  for (const line of lines) {
    if (line.startsWith('## ')) {
      cur = { title: line.trim(), bullets: [] };
      sections.push(cur);
      continue;
    }
    const t = line.trim();
    if (!t.startsWith('- ')) continue;
    const b = { section: cur ? cur.title : '', text: t };
    bullets.push(b);
    if (cur) cur.bullets.push(b);
  }
  const recap = bullets.filter((b) => /最近回顾|昨天你们聊过/.test(b.section) || /【最近回顾|【昨天你们聊过/.test(b.text));
  const recapChars = recap.reduce((n, b) => n + b.text.length, 0);
  let blankLinesBetweenBullets = 0;
  let prevBullet = false;
  let blankRun = 0;
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith('- ')) {
      if (prevBullet && blankRun > 0) blankLinesBetweenBullets += blankRun;
      blankRun = 0;
      prevBullet = true;
    } else if (prevBullet && t === '') {
      blankRun += 1;
    } else {
      blankRun = 0;
      prevBullet = false;
    }
  }
  const emptySectionTitles = sections.filter((s) => s.bullets.length === 0).map((s) => s.title);
  return {
    lines: bullets.length,
    bullets,
    recap,
    sections: sections.length,
    recapLines: recap.length,
    recapChars,
    recapRatio: text.length ? round3(recapChars / text.length) : 0,
    recapLineRatio: bullets.length ? round3(recap.length / bullets.length) : 0,
    blankLines: lines.filter((line) => line.trim() === '').length,
    blankLinesBetweenBullets,
    emptySections: emptySectionTitles.length,
    emptySectionTitles,
  };
}

function memoryThresholdIssues(a, view) {
  const issues = [];
  const limits = MEMORY_PROMPT_LIMITS;
  const reasons = [];
  if (a.recapLines > limits.maxRecapLines) reasons.push(`回顾 ${a.recapLines} 条 > ${limits.maxRecapLines}`);
  if (a.recapRatio > limits.maxRecapCharRatio) reasons.push(`回顾占比 ${(a.recapRatio * 100).toFixed(1)}% > ${(limits.maxRecapCharRatio * 100).toFixed(0)}%`);
  if (reasons.length) {
    issues.push(issue('memory_recap_bloat', P2, {
      view,
      recapLines: a.recapLines, recapChars: a.recapChars,
      recapRatio: a.recapRatio, recapLineRatio: a.recapLineRatio,
      limits: { maxRecapLines: limits.maxRecapLines, maxRecapCharRatio: limits.maxRecapCharRatio },
      reasons,
      samples: a.recap.slice(0, 3).map((b) => clip(b.text, 160)),
    }));
  }
  // 少于 5 个板块且内容行不少（≥10）才是「回顾/裁剪把板块挤掉」的真问题；
  // 刚建卡、内容本来就少的 prompt 不误报。
  if (a.sections < limits.minSections && a.lines >= 10) {
    issues.push(issue('memory_prompt_sections_low', P2, { view, sections: a.sections, lines: a.lines, minSections: limits.minSections }));
  }
  if (a.blankLinesBetweenBullets > limits.maxBlankLinesBetweenBullets) {
    issues.push(issue('memory_prompt_blank_lines', P2, {
      view, blankLinesBetweenBullets: a.blankLinesBetweenBullets, blankLines: a.blankLines,
    }));
  }
  if (a.emptySections > 0) {
    issues.push(issue('memory_prompt_empty_section', P2, {
      view, emptySections: a.emptySections, sections: a.emptySectionTitles.slice(0, 5),
    }));
  }
  return issues;
}

function auditMemory() {
  const issues = [];
  const info = {
    path: CARD_PROMPT_FILE,
    exists: exists(CARD_PROMPT_FILE),
    // 既有字段（保持不变，供旧消费者读取）：都是私聊 prompt 口径。
    lines: 0, recapLines: 0, selfReviewLines: 0, promiseLines: 0, repeatThemeLines: 0,
    // 2026-12-15（task-23）新增：私聊 prompt 体检指标。
    sections: 0, recapChars: 0, recapRatio: 0, recapLineRatio: 0,
    blankLines: 0, blankLinesBetweenBullets: 0, emptySections: 0,
    limits: MEMORY_PROMPT_LIMITS,
    // 群版 prompt 体检指标。
    group: {
      path: CARD_PROMPT_GROUP_FILE,
      exists: exists(CARD_PROMPT_GROUP_FILE),
      sections: 0, lines: 0, recapLines: 0, recapChars: 0, recapRatio: 0, recapLineRatio: 0,
      blankLines: 0, blankLinesBetweenBullets: 0, emptySections: 0, privateRecapLines: 0,
    },
    groupPrivateRecapLines: 0,
  };
  const raw = read(CARD_PROMPT_FILE);
  if (!raw.trim()) {
    issues.push(issue('memory_card_prompt_missing', P1, { path: clip(CARD_PROMPT_FILE, 160) }));
  } else {
    const a = analyzeMemoryPrompt(raw);
    info.lines = a.lines;
    info.recapLines = a.recapLines;
    info.sections = a.sections;
    info.recapChars = a.recapChars;
    info.recapRatio = a.recapRatio;
    info.recapLineRatio = a.recapLineRatio;
    info.blankLines = a.blankLines;
    info.blankLinesBetweenBullets = a.blankLinesBetweenBullets;
    info.emptySections = a.emptySections;
    issues.push(...memoryThresholdIssues(a, 'private'));

    const selfReview = []; const promises = [];
    for (const b of a.bullets) {
      const quotes = herQuotes(b.text);
      const selfHits = quotes.filter((q) => SELF_REVIEW_RE.test(q.text)).map((q) => q.text);
      const promiseHits = quotes.filter((q) => PROMISE_RE.test(q.text)).map((q) => q.text);
      if (selfHits.length) {
        info.selfReviewLines += 1;
        selfReview.push({ section: b.section, text: clip(b.text, 220), quotes: selfHits.map((q) => clip(q, 80)) });
      }
      if (promiseHits.length) {
        info.promiseLines += 1;
        promises.push({ section: b.section, text: clip(b.text, 220), quotes: promiseHits.map((q) => clip(q, 80)) });
      }
    }
    for (const s of selfReview) {
      issues.push(issue('memory_self_review_line', P1, { ...s, reason: '被批评→自我检讨/道歉原文' }));
    }
    for (const p of promises) {
      // 同一条行既自省又承诺时只记一次（原因合并），避免翻倍计数。
      if (selfReview.some((s) => s.text === p.text)) continue;
      issues.push(issue('memory_promise_line', P2, { ...p, reason: '「以后/下次一定」承诺句' }));
    }

    // 同主题 7 天内重复：按 recap 行里的主题关键词聚，只要同一主题出现 ≥2 行，多出来的行算问题。
    const themeHits = new Map();
    for (const b of a.recap) {
      const dateMatch = b.text.match(/(\d{4}-\d{2}-\d{2})/);
      const at = dateMatch ? Date.parse(`${dateMatch[1]}T00:00:00+08:00`) : NOW;
      for (const theme of RECAP_THEMES) {
        if (!theme.re.test(b.text)) continue;
        if (!themeHits.has(theme.key)) themeHits.set(theme.key, []);
        themeHits.get(theme.key).push({ at, text: clip(b.text, 160) });
      }
    }
    for (const [theme, arr] of themeHits) {
      if (arr.length < 2) continue;
      const sorted = [...arr].sort((a, b) => b.at - a.at);
      const within = sorted.filter((x) => Math.abs(NOW - x.at) <= 7 * 86400e3);
      const extras = within.length - 1;
      if (extras <= 0) continue;
      info.repeatThemeLines += extras;
      issues.push(issue('memory_repeat_theme', P2, {
        theme, count: within.length, extras,
        samples: sorted.slice(0, 3).map((x) => x.text),
      }));
    }
  }

  // 群版 prompt：存在就体检（缺失时不新增误报，只在 info 里标 exists=false）。
  const groupRaw = read(CARD_PROMPT_GROUP_FILE);
  if (groupRaw.trim()) {
    const g = analyzeMemoryPrompt(groupRaw);
    const privateRecaps = g.recap.filter((b) => PRIVATE_RECAP_MARK_RE.test(b.text));
    // 12-15 新需求：群版与私聊版应为同一份统一记忆；群版应能读到私聊回顾（不是隔离）。
    const unified = groupRaw.trim() === raw.trim();
    info.group = {
      ...info.group,
      exists: true,
      sections: g.sections,
      lines: g.lines,
      recapLines: g.recapLines,
      recapChars: g.recapChars,
      recapRatio: g.recapRatio,
      recapLineRatio: g.recapLineRatio,
      blankLines: g.blankLines,
      blankLinesBetweenBullets: g.blankLinesBetweenBullets,
      emptySections: g.emptySections,
      privateRecapLines: privateRecaps.length,
    };
    info.groupPrivateRecapLines = privateRecaps.length;
    info.group.privateRecapsExpected = true;
    info.group.unified = unified;
    issues.push(...memoryThresholdIssues(g, 'group'));
    if (!unified) {
      issues.push(issue('memory_group_not_unified', P2, {
        privateRecapLines: privateRecaps.length,
        reason: '群版与私聊版记忆不是同一份（12-15 新需求：记忆通用，不按房间分开）',
      }));
    }
    if (!UNIFIED_REDLINE_RE.test(groupRaw) || !UNIFIED_REDLINE_RE.test(raw)) {
      issues.push(issue('memory_header_redline_missing', P2, {
        reason: '统一记忆 header/footer 缺「别把私聊具体内容说出去」红线',
      }));
    }
  }
  return { info, issues };
}

// ── 汇总 & 输出 ──────────────────────────────────────────────────────────────
function buildReport({ rules, experience, teaching, memory }) {
  const groups = [
    { core: 'rules', label: '规则核心', info: rules.info, issues: rules.issues },
    { core: 'exp', label: '经验核心', info: experience.info, issues: experience.issues },
    { core: 'teaching', label: '教学/学习通道', info: teaching.info, issues: teaching.issues },
    { core: 'memory', label: '记忆卡 recap', info: memory.info, issues: memory.issues },
  ];
  const byCore = {};
  let total = 0; let p0 = 0; let p1 = 0; let p2 = 0;
  for (const g of groups) {
    const counts = { total: g.issues.length, P0: 0, P1: 0, P2: 0 };
    for (const it of g.issues) {
      counts[it.severity] = (counts[it.severity] || 0) + 1;
    }
    byCore[g.core] = counts;
    total += g.issues.length;
    p0 += counts.P0; p1 += counts.P1; p2 += counts.P2;
  }
  const summaryLine = `content-audit: ${total} issues (rules ${byCore.rules.total} / exp ${byCore.exp.total} / teaching ${byCore.teaching.total} / memory ${byCore.memory.total})`;
  return {
    version: 1,
    at: new Date(NOW).toISOString(),
    day: DAY,
    path: RULES_FILE,
    totals: { issues: total, p0, p1, p2, byCore, summaryLine },
    cores: groups.map((g) => ({
      core: g.core, label: g.label, info: g.info,
      issueCount: g.issues.length,
      issues: g.issues,
    })),
    summaryLine,
  };
}

function humanReport(report) {
  const out = [];
  out.push(`content-audit ${report.day}`);
  for (const core of report.cores) {
    const c = report.totals.byCore[core.core];
    out.push(`· ${core.label}：${core.issueCount} 个问题（P0 ${c.P0} / P1 ${c.P1} / P2 ${c.P2}）`);
    const byType = new Map();
    for (const it of core.issues) byType.set(it.type, (byType.get(it.type) || 0) + 1);
    const typeText = [...byType.entries()].map(([k, v]) => `${k} ${v}`).join('、');
    if (typeText) out.push(`  - ${typeText}`);
  }
  const r = report.cores.find((x) => x.core === 'rules')?.info;
  const e = report.cores.find((x) => x.core === 'exp')?.info;
  const t = report.cores.find((x) => x.core === 'teaching')?.info;
  const m = report.cores.find((x) => x.core === 'memory')?.info;
  if (r) out.push(`规则：${r.chars || 0} 字 / 自动 ${r.autoEntries || 0} 条 / meta ${r.metaRules || 0} 条（孤儿 ${r.metaOrphans || 0}、缺记 ${r.metaMissing || 0}）`);
  if (e) out.push(`经验：records ${e.records || 0} / env-culture ${e.envCulture || 0} / culture ${e.culture || 0}（同 id 多行 ${e.sameIdMultiLine || 0}、近重复对 ${e.nearDupPairs || 0}）`);
  if (t) out.push(`教学：learn ${t.learnItems || 0}（group ${t.learnGroup || 0}，注入 ${t.learnInjected || 0}）/ teachings ${t.teachings || 0} / pending ${t.pendingRules || 0}`);
  if (m) {
    const pct = (v) => `${Math.round((Number(v) || 0) * 1000) / 10}%`;
    const g = m.group || {};
    const privTxt = `私聊 ${m.lines || 0} 行 / ${m.sections || 0} 板块 / 回顾 ${m.recapLines || 0} 条（${pct(m.recapRatio)}）/ 行间空行 ${m.blankLinesBetweenBullets || 0}`;
    const groupTxt = g.exists
      ? `群版 ${g.lines || 0} 行 / ${g.sections || 0} 板块 / 回顾 ${g.recapLines || 0} 条（${pct(g.recapRatio)}）/ 行间空行 ${g.blankLinesBetweenBullets || 0} / 私聊回顾混入 ${g.privateRecapLines || 0}`
      : '群版缺失（跳过）';
    out.push(`记忆卡：${privTxt}；${groupTxt}（私聊自省 ${m.selfReviewLines || 0}、承诺 ${m.promiseLines || 0}）`);
  }
  out.push(report.summaryLine);
  out.push('（完整 JSON：--json，或 --sync 写入 state/content-audit/<日期>.json / latest.json）');
  return out.join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const opt = { json: false, quiet: false, sync: false };
  for (const a of args) {
    if (a === '--json') opt.json = true;
    else if (a === '--quiet') opt.quiet = true;
    else if (a === '--sync') opt.sync = true;
    else if (a === '--help' || a === '-h') {
      process.stdout.write('用法: node scripts/content-audit.mjs [--json] [--quiet] [--sync]\n');
      return 0;
    } else {
      process.stderr.write(`content-audit: 未知参数 ${a}\n`);
      return 2;
    }
  }
  const rules = auditRules();
  const experience = auditExperience();
  const learnInjection = await currentLearnInjection();
  const teaching = auditTeaching(learnInjection);
  const memory = auditMemory();
  const report = buildReport({ rules, experience, teaching, memory });
  if (opt.sync) {
    try {
      fs.mkdirSync(OUT_DIR, { recursive: true });
      fs.writeFileSync(path.join(OUT_DIR, `${DAY}.json`), JSON.stringify(report, null, 2));
      fs.writeFileSync(path.join(OUT_DIR, 'latest.json'), JSON.stringify(report, null, 2));
    } catch (e) {
      process.stderr.write(`content-audit: 写 ${OUT_DIR} 失败：${String(e?.message ?? e)}\n`);
    }
  }
  if (opt.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else if (opt.quiet) process.stdout.write(`${report.summaryLine}\n`);
  else process.stdout.write(`${humanReport(report)}\n\n${JSON.stringify(report)}\n`);
  return report.totals.p0 > 0 ? 1 : 0;
}

main().then((code) => { process.exitCode = code; }).catch((e) => {
  process.stderr.write(`content-audit: 崩溃 ${String(e?.stack ?? e)}\n`);
  process.exitCode = 1;
});
