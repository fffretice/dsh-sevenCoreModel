#!/usr/bin/env node
// 回归：wiki-usage-stats 的纯函数统计口径（2026-12-05 周报需求）
import assert from 'node:assert/strict';
import { summarizeUsage, parseJobLog } from './wiki-usage-stats.mjs';

let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('ok  ', name); } catch (e) { fail++; console.log('FAIL', name, '—', e?.message ?? e); } };
const now = Date.now();
const usage = [
  { at: now - 1000, type: 'search', ok: true, hits: 5, tookMs: 50, scopeKind: 'private', source: 'agent' },
  { at: now - 2000, type: 'search', ok: true, hits: 0, tookMs: 70, scopeKind: 'group', source: 'agent' },
  { at: now - 3000, type: 'search', ok: false, hits: 0, tookMs: 0, scopeKind: 'group', source: 'console' },
  { at: now - 4000, type: 'research_dispatch', jobId: 'j1', scopeKind: 'private' },
  { at: now - 5000, type: 'research_note_used', jobId: 'j1', status: 'ok', noteChars: 600, evidence: 40, scopeKind: 'private' },
  { at: now - 9 * 86400000, type: 'search', ok: true, hits: 3, tookMs: 10, source: 'agent' }
];
const toolCalls = [
  { type: 'call', time: new Date(now - 1000).toISOString(), tool: 'mcp__snowluma__qq_history_search' },
  { type: 'result', time: new Date(now - 1001).toISOString(), tool: 'mcp__snowluma__qq_history_search', ok: true },
  { type: 'call', time: new Date(now - 2000).toISOString(), tool: 'mcp__snowluma__qq_history_research' },
  { type: 'result', time: new Date(now - 2001).toISOString(), tool: 'mcp__snowluma__qq_history_research', ok: false }
];
const jobLogs = [{ at: now - 4000, status: 'ok', noteChars: 600, evidence: 40 }, { at: now - 8000, status: 'not_found', noteChars: 120, evidence: 0 }];

t('窗口过滤：7 天外的调用不计', () => {
  const s = summarizeUsage({ usage, toolCalls, jobLogs, now, days: 7 });
  assert.equal(s.search.ok, 2);
  assert.equal(s.search.bySource.agent, 2);
});
t('快查统计：平均命中/零命中/耗时分位', () => {
  const s = summarizeUsage({ usage, toolCalls, jobLogs, now, days: 7 });
  assert.equal(s.search.avgHits, 2.5);
  assert.equal(s.search.zeroHitRate, 50);
  assert.equal(s.search.tookP50, 60);
});
t('MCP 调用/成功率独立统计', () => {
  const s = summarizeUsage({ usage, toolCalls, jobLogs, now, days: 7 });
  assert.equal(s.mcp.calls, 2);
  assert.equal(s.mcp.okResults, 1);
  assert.equal(s.mcp.okRate, 50);
});
t('深查：派发/完成/笔记质量/used', () => {
  const s = summarizeUsage({ usage, toolCalls, jobLogs, now, days: 7 });
  assert.equal(s.research.dispatches, 1);
  assert.equal(s.research.jobsFinished, 2);
  assert.equal(s.research.notesUsed, 1);
  assert.equal(s.research.avgNoteChars, 600);
  assert.equal(s.research.avgEvidence, 40);
});
t('parseJobLog 抽 finish 行', () => {
  const rows = parseJobLog('x\n2026-12-05T02:22:00Z finish status=ok noteChars=615 evidence=40 queries=6\n', 123);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { at: 123, status: 'ok', noteChars: 615, evidence: 40 });
});
t('空数据不崩、0 次自然使用提示', () => {
  const s = summarizeUsage({ usage: [], toolCalls: [], jobLogs: [], now, days: 7 });
  assert.equal(s.search.ok, 0);
  assert.equal(s.research.dispatches, 0);
  assert.equal(s.search.zeroHitRate, 0);
});
console.log(`\nwiki-usage-stats tests: ${pass} passed, ${fail} failed, ${pass + fail} total`);
process.exit(fail ? 1 : 0);
