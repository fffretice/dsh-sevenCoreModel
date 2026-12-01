#!/usr/bin/env node
// P1-concepts 手动驱动：默认 dry-run；--yes 才写。手动验证/重启后观察用。
// 用法：experience-concepts-once.mjs [--yes] [--force] [--root DIR] [--state-dir DIR] [--config FILE]
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { initExperienceCore, resetExperienceCore, induceConceptsBatch, getConceptStats } from '../src/experience-core.js';

const argv = process.argv.slice(2);
const opt = { yes: false, force: false, root: null, stateDir: null, config: null, mockFetch: null, filter: 'auto' };
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--yes') opt.yes = true;
  else if (a === '--force') opt.force = true;
  else if (a === '--root') opt.root = argv[++i];
  else if (a === '--state-dir') opt.stateDir = argv[++i];
  else if (a === '--config') opt.config = argv[++i];
  else if (a === '--mock-fetch') opt.mockFetch = argv[++i];
  else if (a === '--filter') opt.filter = argv[++i];
  else { console.error(`未知参数：${a}`); process.exit(2); }
}
const root = path.resolve(opt.root || path.join(path.dirname(new URL(import.meta.url).pathname), '..'));
const stateDir = path.resolve(opt.stateDir || path.join(root, 'state'));
let config = {};
try { config = JSON.parse(fs.readFileSync(opt.config || path.join(root, 'config.json'), 'utf8')); } catch (e) { console.error(`配置读取失败：${e.message}`); process.exit(2); }
const expCfg = { ...(config.experience || {}) };
expCfg.api = { apiKey: String(config.webSearch?.apiKey || '') };
expCfg.ownerId = String(config.ownerQQ || '');
resetExperienceCore();
const core = initExperienceCore({ cfg: expCfg, paths: { stateDir }, log: () => {} });
let fetchImpl = null;
if (opt.mockFetch) { try { fetchImpl = (await import(pathToFileURL(path.resolve(opt.mockFetch)).href)).default; } catch (e) { console.error(`mock fetch 加载失败：${e.message}`); process.exit(2); } }
const stats = core.getConceptStats();
const conceptCfg = expCfg.perception?.concepts || {};
const batchMax = Math.min(12, Number(conceptCfg.batchMax) || 12);
const cap = Number(conceptCfg.dailyTokenCap) || 120000;
const pending = Number(stats.pending) || 0;
const calls = Math.ceil(pending / batchMax);
const estTokens = calls * 1600;
if (!opt.yes) {
  console.log(`[concepts] dry-run state=${stateDir}`);
  console.log(`[concepts] observations=${stats.observations || 0} pending=${pending} concepts=${stats.concepts || 0} ledger=${JSON.stringify(stats.ledger)}`);
  console.log(`[concepts] filter=${opt.filter} batchMax=${batchMax} plannedCalls=${calls} estTokens≈${estTokens} estCost≈¥${(estTokens / 1e6 * 2).toFixed(4)} cap=${cap}`);
  console.log(`[concepts] trigger due=${Boolean(stats.due)} ${JSON.stringify(stats.trigger)}（--force 可绕过；真跑加 --yes）`);
  console.log('[concepts] DRY-RUN：未调模型、未写盘');
  process.exit(0);
}
if (expCfg.perception?.enabled === false || conceptCfg.enabled === false) {
  console.log('[concepts] perception/concepts 已关闭，零读写退出'); process.exit(0);
}
const lock = path.join(stateDir, 'experience', '.concepts-lock');
fs.mkdirSync(path.dirname(lock), { recursive: true });
let fd;
try { fd = fs.openSync(lock, 'wx'); } catch { console.error('[concepts] 已有运行锁（另一进程在跑），拒绝'); process.exit(1); }
let backupDir = '';
try {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  backupDir = path.join(stateDir, `experience.bak-pre-concepts-run-${stamp}`);
  const files = ['observations.jsonl', 'concepts.jsonl', 'concept-ledger.json', 'concept-processed.json', 'media-links.jsonl'];
  let any = false;
  for (const f of files) { const src = path.join(stateDir, 'experience', f); if (fs.existsSync(src)) { fs.mkdirSync(backupDir, { recursive: true }); fs.copyFileSync(src, path.join(backupDir, f)); any = true; } }
  if (!any) { try { fs.rmdirSync(backupDir); } catch {} backupDir = ''; }
  const results = [];
  let totalCreated = 0, totalUpdated = 0, totalConflicts = 0, totalCost = 0, totalTokens = 0, failed = 0; let retries = 0;
  for (let i = 0; i < 20; i += 1) {
    const r = await core.induceConceptsBatch({ force: opt.force, fetchImpl, filter: opt.filter });
    await core.drain();
    results.push(r);
    totalCreated += Number(r.created) || 0; totalUpdated += Number(r.updated) || 0; totalConflicts += Number(r.conflicts) || 0;
    totalCost += Number(r.costCny) || 0; totalTokens += Number(r.tokens) || 0;
    if (r.failed) failed += Number(r.failed) || 0;
    if (r.budgetExhausted) { console.error('[concepts] 日 cap 用尽，停止'); break; }
    if (r.locked) { console.error('[concepts] 并发锁，停止'); break; }
    if (r.reason === 'not_due') { console.log('[concepts] 触发条件未满足，停止（可加 --force）'); break; }
    if (r.observations === 0) break;
    if (!r.ok) {
      retries += 1;
      if (retries <= 2) { console.error(`[concepts] 本批失败（${r.reason || 'unknown'}），重试 ${retries}/2`); await new Promise((res) => setTimeout(res, 1200)); continue; }
      console.error(`[concepts] 归纳连续失败：${r.reason || 'unknown'}`); break;
    }
  }
  const st = core.getConceptStats();
  const cf = path.join(stateDir, 'experience', 'concepts.jsonl');
  const rows = fs.existsSync(cf) ? fs.readFileSync(cf, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
  const latest = new Map(); for (const c of rows) latest.set(c.id, c);
  const samples = [...latest.values()].sort((a, b) => Number(b.lastSeenAt || 0) - Number(a.lastSeenAt || 0)).slice(0, 5).map((c) => ({ topic: c.topic, nameGuess: c.nameGuess, status: c.status, summary: String(c.summary || '').slice(0, 120), confidence: c.confidence }));
  console.log(JSON.stringify({ ok: failed === 0, backupDir, pendingBefore: pending, batches: results.length, created: totalCreated, updated: totalUpdated, conflicts: totalConflicts, failed, tokens: totalTokens, costCny: Math.round(totalCost * 1e6) / 1e6, stats: st, samples }, null, 2));
  if (failed > 0) { console.error(`[concepts] 有 ${failed} 次归纳失败（已成功 created=${totalCreated}/updated=${totalUpdated}），exit 非 0`); process.exitCode = 1; }
} catch (e) {
  console.error(`[concepts] 异常：${String(e?.message ?? e)}`); process.exitCode = 1;
} finally {
  try { if (fd != null) fs.closeSync(fd); } catch {}
  try { fs.unlinkSync(lock); } catch {}
  try { await core.drain(); } catch {}
  resetExperienceCore();
}
