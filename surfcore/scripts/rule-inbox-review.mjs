#!/usr/bin/env node
/**
 * rule-inbox 审核 CLI（2026-12-01，P2）
 *
 * 后台分诊只把 hard_rule 候选写进 state/experience/rule-inbox.jsonl，不改规则核心；
 * 这个 CLI 给管理员/PM 在 08:00 人工审核：默认只列 pending，必须显式 --approve 才写规则核心。
 *
 * 用法：
 *   node scripts/rule-inbox-review.mjs                     # 列出 pending 条目
 *   node scripts/rule-inbox-review.mjs --json              # 机器可读
 *   node scripts/rule-inbox-review.mjs --approve <id...>   # 写入规则核心（每日最多 3 条）
 *   node scripts/rule-inbox-review.mjs --reject <id...>    # 标记删除（不写规则核心）
 *   node scripts/rule-inbox-review.mjs --approve id --dry-run   # 只预演
 *
 * 安全约定：
 *   · 不自动 approve；list 只读。
 *   · approve 前自动备份规则文件（和 rules-meta.json）为 .bak-pre-ruleinbox-<时间戳>；
 *   · 走 rules-core.addRule：自动去重、份数上限（owner 18 条）；
 *   · 每日 approve 上限默认 3（config.pendingTriage.ruleInboxReview.dailyApproveLimit 可调）；
 *   · 审计写 state/rule-inbox-review.json；rule-inbox.jsonl 追加 status=approved/rejected（latest-wins）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { addRule, listAutoRules } from '../src/rules-core.js';
import { readCurrentCharacter, characterPaths } from '../src/character-persona.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_DEFAULT = path.resolve(here, '..');
const RULE_INBOX = path.join('experience', 'rule-inbox.jsonl');
const REVIEW_STATE = 'rule-inbox-review.json';
const META_FILE = 'rules-meta.json';

function parseArgs(argv) {
  const out = { action: 'list', ids: [], approve: [], reject: [], root: REPO_DEFAULT, stateDir: null, rulesFile: '', dryRun: false, json: false, dailyLimit: 0, help: false, reason: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--list') out.action = 'list';
    else if (a === '--approve') {
      out.action = 'approve';
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out.approve.push(String(argv[++i]));
    } else if (a === '--reject') {
      out.action = 'reject';
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out.reject.push(String(argv[++i]));
    } else if (a === '--root') out.root = path.resolve(argv[++i] || '');
    else if (a === '--state-dir') out.stateDir = path.resolve(argv[++i] || '');
    else if (a === '--rules-file') out.rulesFile = path.resolve(argv[++i] || '');
    else if (a === '--daily-limit') out.dailyLimit = Math.max(0, Number(argv[++i]) || 0);
    else if (a === '--reason') out.reason = String(argv[++i] || '').slice(0, 90);
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else { console.error(`未知参数：${a}`); process.exit(2); }
  }
  out.ids = out.action === 'approve' ? out.approve : (out.action === 'reject' ? out.reject : []);
  return out;
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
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
function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}
function stampNow() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function dayKey(at = Date.now()) {
  const d = new Date(Number(at) || 0);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function clip(s, n) { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length <= n ? t : `${t.slice(0, n)}…`; }

function loadInboxLatest(expDir) {
  const rows = readJsonl(path.join(expDir, 'rule-inbox.jsonl'));
  const map = new Map();
  for (const row of rows) {
    if (!row || !row.id) continue;
    map.set(String(row.id), row);   // latest-wins
  }
  return map;
}

/** 从 review 审计里拿已处理 id 集合。 */
function reviewedIds(review) {
  const set = new Set();
  for (const a of Array.isArray(review?.actions) ? review.actions : []) {
    if (a && (a.action === 'approve' || a.action === 'reject') && a.id) set.add(String(a.id));
  }
  return set;
}

function resolveRulesFile({ root, explicit }) {
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`--rules-file 不存在：${explicit}`);
    return explicit;
  }
  // 1) 当前角色包里的 规则.md（bridge 的规则核心主路径）
  try {
    const cur = readCurrentCharacter();
    if (cur?.id) {
      const f = path.join(characterPaths(cur.id).dir, '规则.md');
      if (fs.existsSync(f)) return f;
    }
  } catch {}
  // 2) 旧布局：roles/<role>.规则.md
  const rs = readJson(path.join(root, 'state', 'current-role.json'), null) || {};
  const role = String(rs.role || '').trim();
  if (role && !role.includes('..') && !role.includes('/')) {
    const f = path.join(root, 'roles', `${role}.规则.md`);
    if (fs.existsSync(f)) return f;
  }
  // 3) roles/ 下唯一一个 *.规则.md（兜底，避免猜错就放弃）
  try {
    const dir = path.join(root, 'roles');
    const hits = fs.readdirSync(dir).filter((x) => x.endsWith('.规则.md') && fs.statSync(path.join(dir, x)).isFile());
    if (hits.length === 1) return path.join(dir, hits[0]);
  } catch {}
  throw new Error('找不到规则核心文件：请用 --rules-file 指定（或检查角色包 / roles/*.规则.md）');
}

function backupFile(file, tag, stamp) {
  if (!file || !fs.existsSync(file)) return '';
  const dest = `${file}.bak-${tag}-${stamp}`;
  fs.copyFileSync(file, dest);
  return dest;
}

function loadReview(stateDir, dailyLimitDefault) {
  const file = path.join(stateDir, REVIEW_STATE);
  const raw = readJson(file, null);
  const base = { version: 1, updatedAt: 0, dailyLimit: dailyLimitDefault, actions: [] };
  const out = raw && typeof raw === 'object' ? { ...base, ...raw } : base;
  if (!Array.isArray(out.actions)) out.actions = [];
  return { file, state: out };
}
function saveReview(file, state) {
  const actions = state.actions.slice(-500);
  writeJsonAtomic(file, { ...state, updatedAt: Date.now(), actions });
}

function listPending(inbox, reviewed) {
  const rows = [];
  for (const entry of inbox.values()) {
    if (!entry || String(entry.status || '') !== 'candidate') continue;
    if (reviewed.has(String(entry.id))) continue;
    rows.push(entry);
  }
  rows.sort((a, b) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0));
  return rows;
}

function printRows(rows) {
  if (!rows.length) { console.log('（没有 pending 的 rule-inbox 候选）'); return; }
  console.log(`rule-inbox pending：${rows.length} 条（approve 每日上限 3，需显式 --approve）`);
  for (const r of rows) {
    console.log('');
    console.log(`id: ${r.id}`);
    console.log(`  topic: ${r.topic || ''}`);
    console.log(`  rule : ${r.ruleText || r.text || ''}`);
    console.log(`  quote: ${clip(r.quote || '', 80)}${Array.isArray(r.mergedQuotes) && r.mergedQuotes.length ? `（+${r.mergedQuotes.length} 条同主题证据）` : ''}`);
    console.log(`  conf : ${Number(r.confidence || 0).toFixed(2)} | at: ${r.createdAt ? new Date(r.createdAt).toISOString().slice(0, 16) : '?'} | status: ${r.status}`);
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`用法：
  node scripts/rule-inbox-review.mjs                        # 列出 pending
  node scripts/rule-inbox-review.mjs --json                 # 机器可读
  node scripts/rule-inbox-review.mjs --approve <id...>      # 写入规则核心（每日≤3）
  node scripts/rule-inbox-review.mjs --reject <id...>       # 标记删除
  node scripts/rule-inbox-review.mjs --approve <id> --dry-run
  可选：--root DIR --state-dir DIR --rules-file FILE --daily-limit N --reason 文本`);
    return 0;
  }
  const root = args.root;
  const stateDir = args.stateDir || path.join(root, 'state');
  const expDir = path.join(stateDir, 'experience');
  const config = readJson(path.join(root, 'config.json'), {}) || {};
  const confLimit = Number(config?.pendingTriage?.ruleInboxReview?.dailyApproveLimit);
  const defaultLimit = Number.isFinite(confLimit) && confLimit >= 0 ? Math.trunc(confLimit) : 3;
  const dailyLimit = args.dailyLimit || defaultLimit;

  const inbox = loadInboxLatest(expDir);
  if (!inbox.size) { console.log('rule-inbox 为空（state/experience/rule-inbox.jsonl 不存在或没有条目）'); return 0; }
  const { file: reviewFile, state: review } = loadReview(stateDir, dailyLimit);
  review.dailyLimit = dailyLimit;
  const reviewed = reviewedIds(review);

  if (args.action === 'list') {
    const pending = listPending(inbox, reviewed);
    if (args.json) {
      console.log(JSON.stringify({ pending: pending.map((r) => ({ id: r.id, topic: r.topic, ruleText: r.ruleText, quote: r.quote || '', mergedQuotes: r.mergedQuotes || [], confidence: Number(r.confidence) || 0, createdAt: Number(r.createdAt) || 0, status: r.status })), total: inbox.size, reviewed: reviewed.size, dailyLimit }, null, 2));
    } else {
      printRows(pending);
    }
    return 0;
  }

  const ids = args.ids.filter(Boolean);
  if (!ids.length) { console.error(`--${args.action} 需要至少一个 id`); return 2; }

  if (args.action === 'approve') {
    const today = dayKey(Date.now());
    // 每日上限按「审计动作 ∪ 今天已 approved 的 inbox 条目」去重计：
    // 兼容先用别的方式 approve 过、或审计文件被删的情况，避免同一天超过 3 条。
    const approvedIdsToday = new Set(
      review.actions.filter((a) => a.action === 'approve' && dayKey(a.at) === today).map((a) => String(a.id)),
    );
    for (const entry of inbox.values()) {
      if (String(entry.status || '') !== 'approved') continue;
      if (dayKey(Number(entry.reviewedAt) || 0) !== today) continue;
      approvedIdsToday.add(String(entry.id));
    }
    const approvedToday = approvedIdsToday.size;
    if (approvedToday >= dailyLimit) {
      console.error(`今日 approve 已达上限 ${dailyLimit} 条，明天再审核（或 --daily-limit 调整；不建议）。`);
      return 1;
    }
    const room = dailyLimit - approvedToday;
    if (ids.length > room) {
      console.error(`本次要 approve ${ids.length} 条，但今天只剩 ${room} 条额度（上限 ${dailyLimit}）。请拆开跑或去掉几条。`);
      return 1;
    }
    const rulesFile = resolveRulesFile({ root, explicit: args.rulesFile });
    const metaFile = path.join(stateDir, META_FILE);
    const stamp = stampNow();
    const backupRules = args.dryRun ? '' : backupFile(rulesFile, 'pre-ruleinbox', stamp);
    const backupMeta = !args.dryRun && fs.existsSync(metaFile) ? backupFile(metaFile, 'pre-ruleinbox', stamp) : '';
    const meta = readJson(metaFile, null) || { rules: [], lastDecayDate: '' };
    if (!Array.isArray(meta.rules)) meta.rules = [];
    const results = [];
    for (const id of ids) {
      const entry = inbox.get(String(id));
      if (!entry) { results.push({ id, ok: false, reason: 'not_found' }); continue; }
      if (reviewed.has(String(id))) { results.push({ id, ok: false, reason: 'already_reviewed' }); continue; }
      if (String(entry.status || '') !== 'candidate') { results.push({ id, ok: false, reason: `status=${entry.status || '?'}` }); continue; }
      const ruleText = String(entry.ruleText || entry.text || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!ruleText) { results.push({ id, ok: false, reason: 'empty_rule' }); continue; }
      if (args.dryRun) { results.push({ id, ok: true, dryRun: true, topic: entry.topic || '', ruleText }); continue; }
      const section = entry.owner === false ? 'group' : 'owner';
      const wrote = addRule(rulesFile, { section, text: ruleText });
      const duplicate = !wrote;
      // 去重命中时确认真的已存在（同段包含关系），避免把「超长/写失败」误报成重复
      let dupNote = '';
      if (duplicate) {
        try {
          const body = fs.readFileSync(rulesFile, 'utf8');
          const exists = listAutoRules(body, section).some((r) => r.includes(ruleText) || ruleText.includes(r));
          dupNote = exists ? 'already_in_rules' : 'addRule_rejected';
        } catch { dupNote = 'addRule_rejected'; }
      } else {
        meta.rules.push({
          section,
          text: ruleText,
          source: 'rule-inbox-review',
          addedAt: Date.now(),
          lastUsedAt: 0,
          via: 'rule-inbox-review',
          gate: 'manual-approve',
          gateReason: '08:00-review',
          fromKey: String(entry.recordId || entry.id || ''),
        });
      }
      appendJsonl(path.join(expDir, 'rule-inbox.jsonl'), {
        ...entry,
        status: wrote ? 'approved' : 'approved_duplicate',
        reviewedAt: Date.now(),
        reviewAction: 'approve',
        duplicate,
        ...(dupNote ? { duplicateNote: dupNote } : {}),
      });
      const action = {
        at: Date.now(), action: 'approve', id: String(id), topic: entry.topic || '', ruleText,
        backup: backupRules, duplicate, note: dupNote || '', reason: args.reason,
      };
      review.actions.push(action);
      reviewed.add(String(id));
      results.push({ id, ok: true, wrote, duplicate, topic: entry.topic || '', ruleText });
    }
    if (!args.dryRun && results.some((r) => r.ok && r.wrote)) writeJsonAtomic(metaFile, meta);
    if (!args.dryRun) saveReview(reviewFile, review);
    const okCount = results.filter((r) => r.ok && r.wrote).length;
    console.log(args.dryRun ? '（dry-run，不写盘）' : '');
    for (const r of results) {
      if (r.ok) console.log(`✅ ${r.id}${r.dryRun ? '（将写入）' : (r.wrote ? '（已写入规则核心）' : `（重复，未重复写：${r.duplicate})`)}：${r.ruleText || r.topic || ''}`);
      else console.log(`⚠️ ${r.id} 跳过：${r.reason}`);
    }
    if (!args.dryRun) {
      console.log(`\n规则核心：${rulesFile}`);
      console.log(`备份：${backupRules || '(无)'}${backupMeta ? ` / ${backupMeta}` : ''}`);
      console.log(`审计：${reviewFile}`);
      console.log(`今日 approve：${approvedToday + okCount}/${dailyLimit}`);
    }
    return results.some((r) => r.ok) ? 0 : 1;
  }

  // reject
  const results = [];
  for (const id of ids) {
    const entry = inbox.get(String(id));
    if (!entry) { results.push({ id, ok: false, reason: 'not_found' }); continue; }
    if (reviewed.has(String(id))) { results.push({ id, ok: false, reason: 'already_reviewed' }); continue; }
    if (String(entry.status || '') !== 'candidate') { results.push({ id, ok: false, reason: `status=${entry.status || '?'}` }); continue; }
    if (args.dryRun) { results.push({ id, ok: true, dryRun: true, topic: entry.topic || '' }); continue; }
    appendJsonl(path.join(expDir, 'rule-inbox.jsonl'), {
      ...entry, status: 'rejected', reviewedAt: Date.now(), reviewAction: 'reject', rejectReason: args.reason || 'manual',
    });
    review.actions.push({ at: Date.now(), action: 'reject', id: String(id), topic: entry.topic || '', ruleText: String(entry.ruleText || ''), reason: args.reason || 'manual' });
    reviewed.add(String(id));
    results.push({ id, ok: true, topic: entry.topic || '' });
  }
  if (!args.dryRun) saveReview(reviewFile, review);
  console.log(args.dryRun ? '（dry-run，不写盘）' : '');
  for (const r of results) console.log(r.ok ? `🗑️ ${r.id} 已标记删除（${r.topic}）` : `⚠️ ${r.id} 跳过：${r.reason}`);
  if (!args.dryRun) console.log(`\n审计：${reviewFile}`);
  return results.some((r) => r.ok) ? 0 : 1;
}

const code = (() => { try { return main(); } catch (e) { console.error(`rule-inbox-review 失败：${e?.message || e}`); return 1; } })();
process.exit(typeof code === 'number' ? code : 0);
