#!/usr/bin/env node
/**
 * history-search.mjs — 记忆Wiki P0：历史索引查询 CLI
 *
 * 契约：character-pm/knowledge/memory-wiki-contract.md §3
 *   node scripts/history-search.mjs --q "关键词" [--from YYYY-MM-DD] [--to YYYY-MM-DD]
 *        [--conv group:...] [--speaker self|owner|other|system]
 *        [--kind msg|fact|correction|...] [--visibility private|group:<id>|public]
 *        [--limit 50] [--json]
 *
 * 语义：
 *   - q 为空：按时间/过滤条件列出（at desc）。
 *   - q 非空：英文/数字走 docs_fts MATCH；中文走 bigram OR（docs_bi_fts）；
 *     单字中文用 FTS 前缀（"鲸"* → 命中「鲸鱼」这种 bigram token，不再静默 0 条）；
 *     两路取并集、按 at desc 去重、limit 截断。
 *   - 只读打开 SQLite；参数化 SQL；内部预算默认 700ms（bridge 硬超时 1000ms），超时先返回 {ok:false,error} 再 exit 1。
 *   - stdout 只输出一行 JSON；其它日志一律走 stderr。
 */
import fs from 'node:fs';
import os from 'node:os';
import { projection, resolveDefaultMemoryDir } from './history-evidence.mjs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

// 从进程启动就开始计时（bridge 的 1000ms 硬超时含 node 启动；process.uptime 是进程真实运行时长）
const elapsedProcMs = () => process.uptime() * 1000;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DEFAULT_DB = path.resolve(process.env.HISTORY_INDEX_DB || path.join(ROOT, 'state', 'history-index.sqlite'));
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 50;
const TEXT_MAX = 200;
const DAY_MS = 86400000;
const SHANGHAI_OFFSET = 8 * 3600e3; // Asia/Shanghai，固定 +08:00
// 内部预算：bridge 硬超时 1000ms（SIGKILL），这里留出启动/收尾余量
const DEFAULT_BUDGET_MS = Number(process.env.HISTORY_SEARCH_TIMEOUT_MS || 700);

const KINDS = new Set(['msg', 'sent', 'fact', 'correction', 'archive', 'diary', 'room', 'note', 'teaching', 'inject']);
const SPEAKERS = new Set(['self', 'owner', 'other', 'system']);

// ────────────────────────────────────────────────────────────── 参数
function parseArgs(argv) {
  const out = { q: null, from: null, to: null, conv: null, speaker: null, kind: null, visibility: null, limit: DEFAULT_LIMIT, json: false, db: null, timeoutMs: DEFAULT_BUDGET_MS };
  const takesValue = new Set(['--q', '--from', '--to', '--conv', '--speaker', '--kind', '--visibility', '--limit', '--db', '--timeout']);
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    let val = null;
    if (a.startsWith('--') && a.includes('=')) { const k = a.indexOf('='); val = a.slice(k + 1); a = a.slice(0, k); }
    if (a === '--json') { out.json = true; continue; }
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (!takesValue.has(a)) throw new Error(`未知参数：${a}`);
    if (val == null) {
      val = argv[++i];
      if (val == null) throw new Error(`参数 ${a} 缺少值`);
    }
    if (a === '--q') out.q = val;
    else if (a === '--from') out.from = val;
    else if (a === '--to') out.to = val;
    else if (a === '--conv') out.conv = val;
    else if (a === '--speaker') out.speaker = val;
    else if (a === '--kind') out.kind = val;
    else if (a === '--visibility') out.visibility = val;
    else if (a === '--limit') out.limit = val;
    else if (a === '--db') out.db = val;
    else if (a === '--timeout') out.timeoutMs = val;
  }
  return out;
}

function parseDay(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || ''));
  if (!m) return null;
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const ts = Date.UTC(y, mo - 1, d);
  const dt = new Date(ts);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return ts - SHANGHAI_OFFSET; // 本地日 00:00 → ms
}

// ────────────────────────────────────────────────────────────── CJK bigram（与构建脚本同口径）
const CJK_RUN_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]+/g;
function cjkBigrams(text) {
  const tokens = [];
  const runs = String(text ?? '').match(CJK_RUN_RE) || [];
  for (const run of runs) {
    if (run.length === 1) { tokens.push(run); continue; }
    for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2));
  }
  return tokens;
}

function ftsQuote(token) { return `"${String(token).replace(/"/g, '""')}"`; }

/**
 * 中文 token → FTS 表达式。
 * 索引侧长 CJK 串只写 bigram（「鲸鱼」→ token 鲸鱼），单字查询「鲸」用精确 token 永远 0 命中；
 * 单字一律改前缀匹配 `"鲸"*`，既能命中「鲸鱼」，也能命中孤立单字 token（索引侧单字残留）。
 */
function cjkQueryToken(token) {
  const t = String(token);
  const single = /^[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]$/u.test(t);
  return single ? `${ftsQuote(t)}*` : ftsQuote(t);
}

function truncate200(t) {
  const s = String(t ?? '');
  return s.length > TEXT_MAX ? `${s.slice(0, TEXT_MAX - 1)}…` : s;
}

// ────────────────────────────────────────────────────────────── 输出
function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}
function fail(message) {
  emit({ ok: false, error: String(message) });
  process.exit(1);
}

// ────────────────────────────────────────────────────────────── 主流程
function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    fail(err.message);
  }
  if (opts.help) {
    const usage = '用法: node scripts/history-search.mjs --q "关键词" [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--conv private:<qq>|group:<id>] [--speaker self|owner|other|system] [--kind msg|sent|fact|correction|archive|diary|room|note|teaching] [--visibility private|group:<id>|public] [--limit 50] [--json]';
    if (opts.json) emit({ ok: true, usage });
    else process.stdout.write(`${usage}\n`);
    process.exit(0);
  }

  const dbPath = path.resolve(opts.db || DEFAULT_DB);
  const budgetMs = Number(opts.timeoutMs);
  const limit = (() => {
    const n = Number(opts.limit);
    if (!Number.isInteger(n) || n < 1) throw new Error(`--limit 必须是正整数（收到 ${opts.limit}）`);
    return Math.min(n, MAX_LIMIT);
  })();
  // 参数校验
  const fromMs = opts.from != null ? parseDay(opts.from) : null;
  const toMs = opts.to != null ? parseDay(opts.to) : null;
  if (opts.from != null && fromMs == null) throw new Error(`--from 日期非法：${opts.from}（要 YYYY-MM-DD）`);
  if (opts.to != null && toMs == null) throw new Error(`--to 日期非法：${opts.to}（要 YYYY-MM-DD）`);
  if (fromMs != null && toMs != null && fromMs > toMs) throw new Error('--from 不能晚于 --to');
  if (opts.speaker != null && !SPEAKERS.has(opts.speaker)) throw new Error(`--speaker 非法：${opts.speaker}`);
  let kinds = null;
  if (opts.kind != null) {
    kinds = String(opts.kind).split(',').map((s) => s.trim()).filter(Boolean);
    if (!kinds.length) throw new Error('--kind 为空');
    for (const k of kinds) if (!KINDS.has(k)) throw new Error(`--kind 非法：${k}`);
  }
  if (opts.conv != null && !/^(private|group):\d+$/.test(opts.conv) && opts.conv !== 'unknown') {
    throw new Error(`--conv 非法：${opts.conv}（要 private:<qq> / group:<群号> / unknown）`);
  }
  if (opts.visibility != null && !/^(private|public|group:\d+)$/.test(opts.visibility)) {
    throw new Error(`--visibility 非法：${opts.visibility}（要 private / public / group:<群号>）`);
  }
  if (!Number.isFinite(budgetMs) || budgetMs < 0) throw new Error(`--timeout 非法：${opts.timeoutMs}`);
  if (!fs.existsSync(dbPath)) throw new Error(`索引不存在：${dbPath}（先跑 node scripts/build-history-index.mjs）`);

  // 预算检查（node 启动太慢/参数太离谱时，先自己认输，别等 bridge SIGKILL）
  const elapsedStart = elapsedProcMs();
  if (elapsedStart > budgetMs) throw new Error(`查询超时（启动已耗 ${Math.round(elapsedStart)}ms > ${budgetMs}ms）`);

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 300;');
  } catch (err) {
    throw new Error(`打开索引失败：${err.message}`);
  }

  // ── 过滤条件（全部参数化）
  const where = [];
  const params = [];
  if (fromMs != null) { where.push('d.at >= ?'); params.push(fromMs); }
  if (toMs != null) { where.push('d.at <= ?'); params.push(toMs + DAY_MS - 1); }
  if (opts.conv != null) { where.push('d.conv = ?'); params.push(opts.conv); }
  if (opts.speaker != null) { where.push('d.speaker = ?'); params.push(opts.speaker); }
  if (kinds) {
    // An indexed correction can be withdrawn (or confirmed again) before the next build.
    const indexed = new Set(kinds);
    if (indexed.has('archive')) { indexed.add('correction'); indexed.add('fact'); }
    if (indexed.has('correction')) indexed.add('archive');
    where.push(`d.kind IN (${[...indexed].map(() => '?').join(',')})`);
    params.push(...indexed);
  }
  if (opts.visibility != null) { where.push('d.visibility = ?'); params.push(opts.visibility); }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const cols = 'd.id, d.at, d.day, d.conv, d.kind, d.speaker, d.text, d.src, d.srcRef, d.visibility';
  const merge = new Map();
  const useActiveCard = dbPath === path.join(ROOT, 'state', 'history-index.sqlite');
  const project = projection(path.dirname(dbPath), useActiveCard
    ? () => resolveDefaultMemoryDir(process.env.DSH_HOME || path.join(os.homedir(), '.dsh')) : null);
  function collect(sql, args) {
    let kept = 0;
    // Apply the limit to eligible hits, not stale rows. Stop the iterator as soon
    // as one branch has its original quota. Bigrams and Latin stay independent.
    for (const raw of db.prepare(sql).iterate(...args, -1)) {
      if (elapsedProcMs() > budgetMs) throw Object.assign(new Error('查询超时'), { timeout: true });
      const row = project(raw);
      if (!row || (kinds && !kinds.includes(row.kind))) continue;
      if (!merge.has(row.id)) merge.set(row.id, row);
      if (++kept >= limit) break;
    }
  }

  try {
    const q = opts.q == null ? '' : String(opts.q).trim();
    if (!q) {
      // 空查询：按时间列
      const sql = `SELECT ${cols} FROM docs d ${whereSql} ORDER BY d.at DESC, d.rowid DESC LIMIT ?`;
      collect(sql, params);
    } else {
      // 英文/数字 → docs_fts；中文 bigram → docs_bi_fts；两路并集
      const latinTokens = [...new Set((q.match(/[A-Za-z0-9_]+/g) || []))].filter((t) => t.length > 0);
      const bigrams = [...new Set(cjkBigrams(q))];
      const queries = [];
      if (latinTokens.length) {
        const cond = ['docs_fts MATCH ?', ...where];
        queries.push({
          sql: `SELECT ${cols} FROM docs_fts f JOIN docs d ON d.rowid = f.rowid WHERE ${cond.join(' AND ')} ORDER BY d.at DESC, d.rowid DESC LIMIT ?`,
          expr: latinTokens.map(ftsQuote).join(' AND '),
        });
      }
      if (bigrams.length) {
        const cond = ['docs_bi_fts MATCH ?', ...where];
        queries.push({
          sql: `SELECT ${cols} FROM docs_bi_fts f JOIN docs d ON d.rowid = f.rowid WHERE ${cond.join(' AND ')} ORDER BY d.at DESC, d.rowid DESC LIMIT ?`,
          expr: bigrams.map(cjkQueryToken).join(' OR '),
        });
      }
      for (const query of queries) {
        if (elapsedProcMs() > budgetMs) throw Object.assign(new Error(`查询超时（预算 ${budgetMs}ms）`), { timeout: true });
        collect(query.sql, [query.expr, ...params]);
      }
    }
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    if (err && err.timeout) fail(err.message);
    fail(`查询失败：${err.message}`);
  }
  try { db.close(); } catch { /* ignore */ }

  const elapsed = elapsedProcMs();
  if (elapsed > budgetMs) fail(`查询超时（${Math.round(elapsed)}ms > ${budgetMs}ms）`);

  const hits = [...merge.values()]
    .sort((a, b) => (Number(b.at) - Number(a.at)) || (Number(b.id > a.id) - Number(b.id < a.id)))
    .slice(0, limit)
    .map((row) => ({
      id: String(row.id),
      at: Number(row.at) || 0,
      day: row.day == null ? null : String(row.day),
      conv: String(row.conv ?? 'unknown'),
      kind: String(row.kind ?? ''),
      speaker: String(row.speaker ?? ''),
      text: truncate200(row.text),
      src: String(row.src ?? ''),
      srcRef: String(row.srcRef ?? ''),
      visibility: String(row.visibility ?? ''),
    }));

  const result = { ok: true, count: hits.length, hits, tookMs: Math.round(elapsed) };
  if (opts.json) {
    emit(result);
  } else {
    const lines = hits.map((h) => {
      const when = h.day ? `${h.day}` : (h.at ? new Date(h.at).toISOString() : '????-??-??');
      return `[${when}] ${h.conv} ${h.speaker}/${h.kind} — ${h.text}\n    id=${h.id} src=${h.src}:${h.srcRef}`;
    });
    process.stdout.write(`${lines.length ? lines.join('\n') : '（没有命中）'}\n共 ${hits.length} 条，耗时 ${Math.round(elapsed)}ms\n`);
  }
  process.exit(0);
}

try {
  main();
} catch (err) {
  fail(err?.message || String(err));
}
