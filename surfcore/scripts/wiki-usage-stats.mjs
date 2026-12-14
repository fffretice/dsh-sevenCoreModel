#!/usr/bin/env node
/**
 * 记忆检索（记忆Wiki）使用统计 —— 周报用。
 * 2026-12-05 管理员要求：加个每周统计（调用次数 / 成功率 / 命中质量），别只看「有没有用」。
 * 只读；不调模型；不打印查询原文（隐私）。
 * 数据源：
 *   state/wiki-usage.jsonl       桥接写入：search / research_dispatch / research_note_used
 *   state/tool-calls.jsonl(.1)   MCP 工具调用与成功/失败
 *   state/research-jobs/*.log    深查作业日志（finish status=... noteChars=... evidence=...）
 * 用法：node scripts/wiki-usage-stats.mjs [--days 7] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STATE = process.env.SURFCORE_STATE_DIR || path.join(ROOT, 'state');

function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
function readFiles(dir, suffix) {
  try { return fs.readdirSync(dir).filter((n) => n.endsWith(suffix)).map((n) => path.join(dir, n)); } catch { return []; }
}
function pct(n, d) { return d > 0 ? Math.round((n / d) * 1000) / 10 : 0; }
function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** 纯函数：给原始条目和窗口，算统计（可测试）。 */
export function summarizeUsage({ usage = [], toolCalls = [], jobLogs = [], now = Date.now(), days = 7 } = {}) {
  const since = now - Math.max(1, Number(days) || 7) * 86400000;
  const inWindow = (at) => Number(at) >= since;
  const u = usage.filter((x) => x && inWindow(x.at));
  const searches = u.filter((x) => x.type === 'search');
  const okSearches = searches.filter((x) => x.ok !== false);
  const hitCounts = okSearches.map((x) => Number(x.hits) || 0).filter((n) => n >= 0);
  const took = okSearches.map((x) => Number(x.tookMs) || 0).filter((n) => n > 0).sort((a, b) => a - b);
  const zeroHits = hitCounts.filter((n) => n === 0).length;
  const dispatches = u.filter((x) => x.type === 'research_dispatch');
  const notesUsed = u.filter((x) => x.type === 'research_note_used');
  // MCP 工具调用：tool-calls.jsonl 的 call 行 + result 行
  const calls = toolCalls.filter((x) => x && inWindow(Date.parse(x.time || 0)) && x.type === 'call' && /(qq_history_(search|research)|memory_db_(quickSearch|deepSearch))$/.test(String(x.tool || '')));
  const results = toolCalls.filter((x) => x && inWindow(Date.parse(x.time || 0)) && x.type === 'result' && /(qq_history_(search|research)|memory_db_(quickSearch|deepSearch))$/.test(String(x.tool || '')));
  const callByTool = { search: 0, research: 0 };
  for (const c of calls) { if ((String(c.tool).endsWith('qq_history_search') || String(c.tool).endsWith('memory_db_quickSearch'))) callByTool.search += 1; else callByTool.research += 1; }
  const okByTool = { search: 0, research: 0 };
  for (const r of results) {
    if (r.ok === false) continue;
    if ((String(r.tool).endsWith('qq_history_search') || String(r.tool).endsWith('memory_db_quickSearch'))) okByTool.search += 1; else okByTool.research += 1;
  }
  const okResults = results.filter((r) => r.ok !== false).length;
  // 深查作业日志质量
  const jobs = [];
  for (const log of jobLogs) {
    if (!log || !inWindow(log.at)) continue;
    jobs.push(log);
  }
  const finished = jobs.filter((j) => j.status);
  const okJobs = finished.filter((j) => j.status === 'ok');
  const avgNoteChars = okJobs.length ? Math.round(okJobs.reduce((n, j) => n + (Number(j.noteChars) || 0), 0) / okJobs.length) : 0;
  const avgEvidence = okJobs.length ? Math.round(okJobs.reduce((n, j) => n + (Number(j.evidence) || 0), 0) / okJobs.length) : 0;
  const statusCount = {};
  for (const j of finished) statusCount[j.status] = (statusCount[j.status] || 0) + 1;
  return {
    days: Number(days) || 7,
    since,
    search: {
      calls: callByTool.search,
      ok: okSearches.length,
      okRate: pct(okSearches.length, Math.max(searches.length, 1)),
      avgHits: hitCounts.length ? Math.round((hitCounts.reduce((a, b) => a + b, 0) / hitCounts.length) * 10) / 10 : 0,
      zeroHitRate: pct(zeroHits, Math.max(hitCounts.length, 1)),
      tookP50: Math.round(quantile(took, 0.5)),
      tookP95: Math.round(quantile(took, 0.95)),
      bySource: { agent: searches.filter((x) => x.source === 'agent').length, console: searches.filter((x) => x.source === 'console').length }
    },
    research: {
      dispatches: dispatches.length,
      jobsFinished: finished.length,
      statusCount,
      okRate: pct(okJobs.length, Math.max(finished.length, 1)),
      avgNoteChars,
      avgEvidence,
      notesUsed: notesUsed.length
    },
    mcp: {
      calls: calls.length,
      okResults,
      okRate: pct(okResults, Math.max(results.length, 1)),
      searchCalls: callByTool.search,
      searchOk: okByTool.search,
      researchCalls: callByTool.research,
      researchOk: okByTool.research
    }
  };
}

/** 从 research-jobs/*.log 抽 finish 行（纯函数，测试用）。 */
export function parseJobLog(text, fallbackAt = 0) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /finish status=(\w+) noteChars=(\d+) evidence=(\d+)/.exec(line);
    if (m) out.push({ at: fallbackAt, status: m[1], noteChars: Number(m[2]), evidence: Number(m[3]) });
  }
  return out;
}

function loadState() {
  const usage = readJsonl(path.join(STATE, 'wiki-usage.jsonl'));
  const toolCalls = [...readJsonl(path.join(STATE, 'tool-calls.jsonl.1')), ...readJsonl(path.join(STATE, 'tool-calls.jsonl'))];
  const jobLogs = [];
  for (const file of readFiles(path.join(STATE, 'research-jobs'), '.log')) {
    try {
      const stat = fs.statSync(file);
      jobLogs.push(...parseJobLog(fs.readFileSync(file, 'utf8'), stat.mtimeMs));
    } catch {}
  }
  return { usage, toolCalls, jobLogs };
}

function human(s) {
  const lines = [];
  lines.push(`记忆检索使用统计（近 ${s.days} 天）`);
  lines.push(`- 快查：MCP 调用 ${s.mcp.searchCalls} 次（成功 ${s.mcp.searchOk}）；桥接侧成功 ${s.search.ok} 次（${s.search.okRate}%），平均命中 ${s.search.avgHits} 条，零命中 ${s.search.zeroHitRate}%，耗时 p50 ${s.search.tookP50}ms / p95 ${s.search.tookP95}ms`);
  lines.push(`- 快查来源：agent ${s.search.bySource.agent} / console ${s.search.bySource.console}`);
  const sc = Object.entries(s.research.statusCount || {}).map(([k, v]) => `${k} ${v}`).join(' / ') || '无';
  lines.push(`- 深查：MCP 调用 ${s.mcp.researchCalls} 次（成功 ${s.mcp.researchOk}）；派发 ${s.research.dispatches} 次，完成 ${s.research.jobsFinished} 次（成功 ${s.research.okRate}%；${sc}）；成功笔记平均 ${s.research.avgNoteChars} 字 / ${s.research.avgEvidence} 条证据；已注入使用 ${s.research.notesUsed} 次`);
  const natural = s.search.bySource.agent + s.research.dispatches;
  lines.push(natural > 0 ? `- 结论：近 ${s.days} 天她自然使用了 ${natural} 次（agent 侧）。` : `- 结论：近 ${s.days} 天没有自然使用（0 次），只有手动/测试调用——需要考虑提示或入口。`);
  return lines.join('\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  let days = 7, json = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--days') days = Number(args[++i]) || days;
    else if (args[i] === '--json') json = true;
  }
  const { usage, toolCalls, jobLogs } = loadState();
  const s = summarizeUsage({ usage, toolCalls, jobLogs, days });
  process.stdout.write(json ? `${JSON.stringify(s, null, 2)}\n` : `${human(s)}\n`);
}
