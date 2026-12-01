#!/usr/bin/env node
/**
 * 候选规则池每日分诊 CLI（2026-12-01）
 *
 * 默认 dry-run：只读 state/pending-rules.json，用 deepseek-flash 分类，打印计数 + 抽样 + 逐条预览；
 * 不写任何 state、不重启桥接、不改规则核心。
 *
 * 用法：
 *   node scripts/pending-rules-triage.mjs                      # dry-run，最多 40 条（换代自动跑的口径）
 *   node scripts/pending-rules-triage.mjs --all                # dry-run 全量（7 天内所有 live）
 *   node scripts/pending-rules-triage.mjs --out /tmp/x.json    # 同时把完整判定写成 JSON
 *   node scripts/pending-rules-triage.mjs --yes                # 真跑：备份 + 写 rule-inbox/culture/lessons + 删 junk
 *   node scripts/pending-rules-triage.mjs --yes --limit 20     # 分批清，今天先 20 条
 *   node scripts/pending-rules-triage.mjs --yes --all          # 一次清完（受日 cap 限制）
 *
 * 安全约定：
 * - --yes 前自动备份 state/pending-rules.json 为 .bak-pre-triage-<时间戳>
 * - 重复跑安全：processed 集合 + 池内按 id 去重；已写过的不会重复写
 * - 不碰规则核心：hard_rule 只进 state/experience/rule-inbox.jsonl（候选箱）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TRIAGE_KINDS, TRIAGE_DEFAULTS, runPendingRulesTriage, pickSamples,
} from '../src/pending-rules-triage.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_DEFAULT = path.resolve(here, '..');

function parseArgs(argv) {
  const out = {
    yes: false, dryRun: true, all: false, limit: TRIAGE_DEFAULTS.maxItemsPerRun, days: TRIAGE_DEFAULTS.days,
    root: REPO_DEFAULT, config: null, stateDir: null, model: '', concurrency: TRIAGE_DEFAULTS.concurrency,
    batchSize: TRIAGE_DEFAULTS.batchSize, out: '', samples: 4, minConfidence: TRIAGE_DEFAULTS.minConfidence,
    json: false, quiet: false, fromDecisions: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--yes') { out.yes = true; out.dryRun = false; }
    else if (a === '--dry-run') { out.dryRun = true; out.yes = false; }
    else if (a === '--all') out.all = true;
    else if (a === '--limit') out.limit = Math.max(0, Number(argv[++i]) || 0);
    else if (a === '--days') out.days = Math.max(1, Number(argv[++i]) || TRIAGE_DEFAULTS.days);
    else if (a === '--root') out.root = path.resolve(argv[++i] || '');
    else if (a === '--config') out.config = path.resolve(argv[++i] || '');
    else if (a === '--state-dir') out.stateDir = path.resolve(argv[++i] || '');
    else if (a === '--model') out.model = String(argv[++i] || '');
    else if (a === '--concurrency') out.concurrency = Math.max(1, Number(argv[++i]) || TRIAGE_DEFAULTS.concurrency);
    else if (a === '--batch-size') out.batchSize = Math.max(1, Number(argv[++i]) || TRIAGE_DEFAULTS.batchSize);
    else if (a === '--out') out.out = String(argv[++i] || '');
    else if (a === '--samples') out.samples = Math.max(1, Number(argv[++i]) || 4);
    else if (a === '--min-confidence') out.minConfidence = Number(argv[++i]) || TRIAGE_DEFAULTS.minConfidence;
    else if (a === '--from-decisions') out.fromDecisions = path.resolve(argv[++i] || '');
    else if (a === '--json') out.json = true;
    else if (a === '--quiet') out.quiet = true;
    else if (a === '--help' || a === '-h') {
      console.log(`用法：pending-rules-triage.mjs [--dry-run] [--yes] [--all] [--limit N] [--days N]
  [--root DIR] [--config FILE] [--state-dir DIR] [--model deepseek-flash]
  [--concurrency N] [--batch-size N] [--out FILE] [--samples N] [--min-confidence 0.5] [--json]
  [--from-decisions dry-run.json]   # --yes 时复现已审 dry-run 的判定（不重新问模型）`);
      process.exit(0);
    } else { console.error(`未知参数：${a}`); process.exit(2); }
  }
  return out;
}

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function pct(n, total) { return total ? `${((Number(n) / total) * 100).toFixed(1)}%` : '0%'; }
function fmtCost(n) { return `¥${(Number(n) || 0).toFixed(3)}`; }
function clip(s, n = 60) { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length <= n ? t : `${t.slice(0, n)}…`; }

function loadConfig(args) {
  const file = args.config || path.join(args.root, 'config.json');
  return readJson(file) || {};
}

function pickConfig(expCfg = {}) {
  return {
    model: expCfg.deepJudge?.model || TRIAGE_DEFAULTS.model,
    pricing: expCfg.deepJudge?.pricing || TRIAGE_DEFAULTS.pricing,
    dailyTokenCap: TRIAGE_DEFAULTS.dailyTokenCap,
  };
}

async function loadExperienceCoreModule(root) {
  const modPath = path.join(root, 'src', 'experience-core.js');
  try { return await import(`file://${modPath}`); } catch (e) { return { __error: String(e?.message ?? e) }; }
}

function buildEnvResolver(config = {}) {
  const aliases = config?.socialV2?.groupAliases && typeof config.socialV2.groupAliases === 'object' ? config.socialV2.groupAliases : {};
  const pairs = Object.entries(aliases)
    .map(([id, name]) => ({ id: String(id), name: String(name || '').trim() }))
    .filter((x) => /^\d+$/.test(x.id) && x.name);
  return (hint = '') => {
    const h = String(hint || '').trim();
    if (!h) return null;
    if (/^\d+$/.test(h)) return { envKey: `group:${h}`, label: pairs.find((p) => p.id === h)?.name || h };
    if (/^group:\d+$/.test(h)) return { envKey: h, label: pairs.find((p) => `group:${p.id}` === h)?.name || h };
    const hit = pairs.find((p) => h === p.name || h.includes(p.name) || p.name.includes(h));
    if (hit) return { envKey: `group:${hit.id}`, label: hit.name };
    return null;
  };
}

function makeWritersWithCore({ coreModule, root, stateDir, log }) {
  const expDir = path.join(stateDir, 'experience');
  const ruleInboxFile = path.join(expDir, 'rule-inbox.jsonl');
  const lessonsFile = path.join(expDir, 'lessons.jsonl');
  const append = (file, row) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 }); };
  let core = null;
  try {
    const cfg = readJson(path.join(root, 'config.json')) || {};
    const expCfg = { ...(cfg.experience || {}) };
    const legacyGroups = Array.isArray(expCfg.groups) ? expCfg.groups : [];
    if (!Array.isArray(expCfg.envs) || !expCfg.envs.length) {
      if (legacyGroups.length) expCfg.envs = legacyGroups.map((g) => (/^\d+$/.test(String(g)) ? `group:${g}` : String(g)));
    }
    delete expCfg.groups;
    expCfg.api = {
      apiKey: String(cfg.webSearch?.apiKey || ''),
      apiKeyEnv: String(cfg.webSearch?.apiKeyEnv || 'DEEPSEEK_API_KEY'),
      baseURL: String(cfg.webSearch?.baseURL || ''),
    };
    expCfg.ownerId = String(cfg.ownerQQ || '');
    if (coreModule?.initExperienceCore) coreModule.initExperienceCore({ cfg: expCfg, paths: { stateDir }, log: (line) => log(String(line)) });
  } catch (e) {
    log(`[分诊] experience-core 初始化失败，culture 将写不进去：${String(e?.message ?? e).slice(0, 120)}`);
    core = null;
  }
  return {
    async close() {
      try { if (core && coreModule?.drain) await coreModule.drain(); } catch {}
      try { coreModule?.resetExperienceCore?.(); } catch {}
    },
    writers: {
      writeRuleInbox(entry) { append(ruleInboxFile, entry); return { ok: true, path: ruleInboxFile }; },
      writeLesson(lesson) { append(lessonsFile, lesson); return { ok: true, id: lesson.id }; },
      writeCulture(culture) {
        if (!coreModule?.upsertCulture) return { ok: false, reason: 'experience_core_unavailable' };
        const r = coreModule.upsertCulture({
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
    },
  };
}

function printDryRun(result, args) {
  const { report, decisions } = result;
  const total = report.pool.considered || 0;
  console.log('');
  console.log('════════ 候选池分诊 · dry-run（未写任何 state）════════');
  console.log(`池：${report.pool.total} 条 → 7 天内 live ${report.pool.live} → 本次处理 ${total} 条（重复 ${report.pool.duplicates}、过期 ${report.pool.expired}、截断 ${report.pool.truncated}）`);
  console.log(`模型：${report.model} · 调用 ${report.calls} 批 · tokens ${report.tokens} · 成本≈${fmtCost(report.costCny)} · 耗时 ${(report.durationMs / 1000).toFixed(1)}s · 失败 ${report.failed}`);
  console.log('');
  console.log('分类计数：');
  for (const kind of TRIAGE_KINDS) {
    console.log(`  ${kind.padEnd(16)} ${String(report.counts[kind] || 0).padStart(4)}  ${pct(report.counts[kind] || 0, total)}`);
  }
  if (report.counts.merged) console.log(`  ${'merged(证据合并)'.padEnd(14)} ${String(report.counts.merged).padStart(4)}  ${pct(report.counts.merged, total)}`);
  console.log('');
  const preview = report.planPreview || {};
  console.log(`落盘预览：rule-inbox ${preview.ruleInbox?.length || 0}（日限 ${TRIAGE_DEFAULTS.hardRulePerDay}）· culture ${preview.culture?.length || 0} · lessons ${preview.lessons?.length || 0} · 留池给她认 ${preview.needsInput?.length || 0} · 删除 ${preview.delete || 0} · 合并证据 ${preview.merged || 0}`);
  console.log('');
  const samples = pickSamples(decisions, args.samples);
  for (const kind of TRIAGE_KINDS) {
    const rows = samples[kind] || [];
    console.log(`── ${kind} 样例（${rows.length}）──`);
    for (const r of rows) {
      const tag = r.isOwner ? '[owner]' : '';
      const extra = kind === 'culture' ? ` → topic=${r.topic} | impression=${r.impression}${r.envKey ? ` | env=${r.envKey}(${r.envLabel || r.envHint})` : (r.envHint ? ` | envHint=${r.envHint}(未映射)` : '')}` : (kind === 'hard_rule' ? ` → rule=${clip(r.ruleText, 70)}` : (kind === 'hypothesis' ? ` → ${clip(r.ruleText, 70)}` : ''));
      console.log(`  ${tag}「${clip(r.text, 60)}」 conf=${r.confidence} ${extra} ${r.guard ? `[guard:${r.guard}]` : ''}`);
    }
    console.log('');
  }
  const ownerRows = decisions.filter((d) => d.isOwner).sort((a, b) => a.at - b.at);
  if (ownerRows.length) {
    console.log(`── owner 来源逐条（${ownerRows.length}，验收重点）──`);
    for (const r of ownerRows) {
      console.log(`  ${new Date(r.at).toISOString().slice(5, 16)} ${String(r.kind).padEnd(16)}「${clip(r.text, 56)}」${r.reason ? `(${r.reason})` : ''}`);
    }
    console.log('');
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig(args);
  const stateDir = args.stateDir || path.join(args.root, 'state');
  const expCfg = config.experience || {};
  const conf = pickConfig(expCfg);
  const apiKey = String(config.webSearch?.apiKey || process.env.DEEPSEEK_API_KEY || '');
  const baseURL = String(config.webSearch?.baseURL || '');
  const model = args.model || conf.model;
  const limit = args.all ? 0 : (args.limit || TRIAGE_DEFAULTS.maxItemsPerRun);
  const log = (line) => { if (!args.quiet) console.log(line); };

  if (args.dryRun) {
    const result = await runPendingRulesTriage({
      rootDir: args.root, stateDir, mode: 'dry-run', maxItems: limit, days: args.days,
      model, apiKey, baseURL, concurrency: args.concurrency, batchSize: args.batchSize,
      minConfidence: args.minConfidence, pricing: conf.pricing, log,
      resolveEnvKey: buildEnvResolver(config),
    });
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else printDryRun(result, args);
    if (args.out) {
      const dir = path.dirname(args.out);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(args.out, JSON.stringify(result, null, 2), { encoding: 'utf8', mode: 0o600 });
      console.log(`完整判定已写入：${args.out}`);
    }
    return;
  }

  // --yes：真跑
  console.log('════════ 候选池分诊 · APPLY ════════');
  console.log('先自动备份 state/pending-rules.json（.bak-pre-triage-<时间戳>），再落盘。');
  let decisionCache = null;
  let onlyCached = false;
  if (args.fromDecisions) {
    const src = readJson(args.fromDecisions);
    const rows = Array.isArray(src?.report?.decisions) ? src.report.decisions : (Array.isArray(src?.decisions) ? src.decisions : null);
    if (!rows) { console.error(`--from-decisions 文件里没有 report.decisions：${args.fromDecisions}`); process.exit(2); }
    decisionCache = new Map(rows.filter((d) => d && d.id).map((d) => [String(d.id), d]));
    onlyCached = true;
    console.log(`使用已审 dry-run 判定：${args.fromDecisions}（${decisionCache.size} 条；新到条目留池不处理）`);
  }
  const coreModule = await loadExperienceCoreModule(args.root);
  if (coreModule?.__error) console.log(`[分诊] experience-core 加载失败：${coreModule.__error}`);
  const w = makeWritersWithCore({ coreModule, root: args.root, stateDir, log });
  try {
    const result = await runPendingRulesTriage({
      rootDir: args.root, stateDir, mode: 'apply', maxItems: limit, days: args.days,
      model, apiKey, baseURL, concurrency: args.concurrency, batchSize: args.batchSize,
      minConfidence: args.minConfidence, pricing: conf.pricing, log,
      resolveEnvKey: buildEnvResolver(config),
      decisionCache, onlyCached,
      writers: w.writers,
    });
    const r = result.report;
    console.log('');
    console.log('════════ 完成 ════════');
    console.log(`分类：hard ${r.counts.hard_rule} / culture ${r.counts.culture} / lessons ${r.counts.hypothesis} / 留她认 ${r.counts.needs_her_input} / 删除 ${r.counts.junk} / 合并证据 ${r.counts.merged || 0}`);
    console.log(`写入：rule-inbox ${r.written.ruleInbox} · culture ${r.written.culture} · lessons ${r.written.lessons} · 删除 ${r.deleted} · 留池标记 ${r.keptForHer} · 延后 ${r.deferred?.length || 0}`);
    console.log(`成本：tokens ${r.tokens} ≈${fmtCost(r.costCny)}；备份：${r.backups.pending || '(无)'}`);
    if (r.applied) {
      console.log('\n── rule-inbox（08:00 审核候选）──');
      for (const x of r.applied.ruleInbox) console.log(`· [${x.topic}] ${x.ruleText}（原话：${clip(x.quote, 60)}）`);
      console.log('\n── culture ──');
      for (const c of r.applied.culture) console.log(`· topic=${c.topic} | impression=${c.impression} | status=${c.status} | scope=${JSON.stringify(c.scope)} | detail=${clip(c.detail, 120)}`);
      console.log('\n── lessons candidate ──');
      for (const l of r.applied.lessons) console.log(`· [${l.topic}] ${clip(l.ruleText, 90)}`);
      console.log('\n── 留池给她认 ──');
      for (const x of r.applied.needsInput) console.log(`· ${clip(x.text, 70)}（${x.reason || ''}）`);
      if (r.mergedEvidence?.length) {
        console.log('\n── 合并为证据（不删）──');
        for (const x of r.mergedEvidence) console.log(`· ${clip(x.text, 70)} → ${x.mergedInto}`);
      }
    }
    console.log(`报表：${path.join(stateDir, 'pending-triage.json')}`);
  } finally {
    await w.close();
  }
}

main().catch((e) => { console.error('[分诊] 失败：', e?.stack || e?.message || e); process.exit(1); });
