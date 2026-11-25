#!/usr/bin/env node
// 因果核 v2 测试：2026-11-19 修掉的三个问题
//   1. 一条入站消息只结算一条行动（不再给多个 pending 同时记功）
//   2. 预测对账用「发言后延迟」而不是「行动总耗时」
//   3. 没开口（silent/came）和无法归因（ambiguous）不进回应率分母
// 以及 v1→v2 的迁移幂等。
import assert from 'node:assert/strict';
import {
  CAUSAL_VERSION, emptyState, normalizeState, noteAction, noteSpoke,
  settleIncoming, expirePending, shouldFeelIgnored, promptLine, outcomeBrief,
} from '../src/causal-core.js';

const t = 1700000000000, M = 60000, K = 'group:demo';
let n = 0;
const ok = (msg) => { n += 1; console.log(`✅ ${msg}`); };

// ── bug1：两个行动都开口，一条消息不带引用 ────────────────────────────
{
  let s = noteAction(emptyState(), { key: K, source: 'drive', at: t });
  s = noteSpoke(s, { key: K, at: t + M, text: '在吗' });
  s = noteAction(s, { key: K, source: 'tool:search', at: t + M });
  s = noteSpoke(s, { key: K, at: t + 2 * M, text: '我查一下' });
  const r = settleIncoming(s, { key: K, at: t + 2 * M + 1000, text: '在的', direct: true });
  const replied = r.events.filter((e) => e.outcome === 'replied');
  const ambiguous = r.events.filter((e) => e.outcome === 'ambiguous');
  assert.equal(replied.length, 1, '一条消息最多结算一条 replied');
  assert.equal(ambiguous.length, 1, '同批另一个已开口行动标 ambiguous');
  assert.equal(r.state.stats.bySource.drive?.n ?? 0, 0, 'ambiguous 不进 drive 分母');
  assert.equal(r.state.stats.bySource['tool:search']?.n ?? 0, 1, '被结算的那条进分母');
  ok('bug1：一条消息只结算一条，其余标 ambiguous 且不进分母');
}

// ── bug1b：私聊只有一个 pending 时正常 replied ────────────────────────
{
  const P = 'private:7';
  let s = noteAction(emptyState(), { key: P, source: 'drive', at: t });
  s = noteSpoke(s, { key: P, at: t + M, text: '在吗' });
  const r = settleIncoming(s, { key: P, at: t + 2 * M, text: '在的', direct: true });
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].outcome, 'replied');
  ok('bug1b：私聊单 pending 正常 replied');
}

// ── bug2：14 分钟才开口、16 分钟回复 ─────────────────────────────────
{
  let s = noteAction(emptyState(), { key: K, at: t });
  s = noteSpoke(s, { key: K, at: t + 14 * M, text: '在吗 [[接:会]]' });
  const r = settleIncoming(s, { key: K, at: t + 16 * M, text: '在的', direct: true });
  const e = r.events[0];
  assert.equal(e.latencyMs, 16 * M, '行动总耗时 = 16 分钟');
  assert.equal(e.replyLatencyMs, 2 * M, '发言后延迟 = 2 分钟');
  assert.equal(e.predictedHit, true, '她猜「会有人接」是猜对了');
  assert.deepEqual(r.state.stats.calibration.saidYes, { n: 1, hit: 1 });
  ok('bug2：预测按发言时点对账（14 分钟开口 + 2 分钟回复 = 猜对）');
}

// ── bug2b：expire 也按发言时点算窗口 ─────────────────────────────────
{
  let s = noteAction(emptyState(), { key: K, at: t });
  s = noteSpoke(s, { key: K, at: t + 14 * M, text: '在吗' });
  // 行动开始后 50 分钟，但发言后只有 36 分钟 → 还在窗口内，不该结算
  const early = expirePending(s, { at: t + 50 * M });
  assert.equal(early.events.length, 0, '发言后未满 45 分钟，不结算');
  // 发言后 46 分钟 → 结算 no_reply
  const late = expirePending(s, { at: t + 60 * M });
  assert.equal(late.events[0].outcome, 'no_reply');
  assert.equal(late.events[0].replyLatencyMs, 45 * M, 'no_reply 的 replyLatency = 45 分钟窗口');
  ok('bug2b：expire 窗口按发言时点算');
}

// ── bug3：只触发不发言 ──────────────────────────────────────────────
{
  const s = noteAction(emptyState(), { key: K, at: t });
  const r = expirePending(s, { at: t + 60 * M });
  assert.equal(r.events[0].outcome, 'silent');
  assert.equal(r.state.stats.bySource.drive?.n ?? 0, 0, 'silent 不进分母');
  assert.equal(r.state.stats.byStyle['len:short']?.n ?? 0, 0, 'silent 不进 byStyle');
  ok('bug3：没开口不算进回应率分母（日志保留）');
}

// ── bug3b：场子自己热了（came）也不进分母 ───────────────────────────
{
  let s = noteAction(emptyState(), { key: K, at: t });
  const r = settleIncoming(s, { key: K, at: t + 1000, text: '谁在', direct: true });
  assert.equal(r.events[0].outcome, 'came');
  assert.equal(r.state.stats.bySource.drive?.n ?? 0, 0);
  ok('bug3b：came 也不进分母');
}

// ── 迁移：v1 → v2 ───────────────────────────────────────────────────
{
  const v1 = {
    version: 1, pending: [], log: [],
    stats: {
      bySource: { drive: { n: 533, replied: 191 } },
      byStyle: { 'len:short': { n: 10, replied: 5 } },
      lastPromptDay: '2026-11-18',
      lastIgnoredAt: 12345,
      calibration: { saidYes: { n: 26, hit: 12 }, saidNo: { n: 17, hit: 10 } },
    },
  };
  const a = normalizeState(v1);
  assert.equal(a.version, CAUSAL_VERSION);
  assert.deepEqual(a.stats.bySource, {}, '计数清零');
  assert.equal(a.stats.lastPromptDay, '2026-11-18', '节流字段保留');
  assert.equal(a.stats.lastIgnoredAt, 12345, '忽略冷却保留');
  assert.deepEqual(a.stats.calibration.saidYes, { n: 0, hit: 0 }, '校准账清零');
  assert.equal(a.archivedStats?.stats?.bySource?.drive?.n, 533, '旧计数封存');
  // 幂等：再 normalize 两次
  const b = normalizeState(a);
  const c = normalizeState(b);
  assert.deepEqual(c.stats.bySource, {});
  assert.equal(c.archivedStats?.stats?.bySource?.drive?.n, 533, 'archivedStats 必须保留');
  ok('迁移：v1→v2 清零计数、保留节流字段、archivedStats 幂等');
}

// ── 下游：ambiguous 不该触发「被冷落」/ 不该进 promptLine ────────────
{
  let s = noteAction(emptyState(), { key: K, source: 'drive', at: t });
  s = noteSpoke(s, { key: K, at: t + M, text: '在吗' });
  s = noteAction(s, { key: K, source: 'tool:search', at: t + M });
  s = noteSpoke(s, { key: K, at: t + 2 * M, text: '查一下' });
  const r = settleIncoming(s, { key: K, at: t + 2 * M + 1000, text: '在的', direct: true });
  const amb = r.events.find((e) => e.outcome === 'ambiguous');
  assert.equal(shouldFeelIgnored(r.state, amb), false, 'ambiguous 不触发被冷落');
  const p = promptLine(r.state, { isPrivate: true, at: t + 3 * M });
  assert.equal(p.line.includes('没人接'), false, 'promptLine 不把 ambiguous 说成没人接');
  const brief = outcomeBrief(r.state, { at: t + 3 * M });
  assert.ok(!brief.includes('没人接') || brief.includes('有人接'), 'ambiguous 不能被说成没人接');
  ok('下游：ambiguous 不触发情绪惩罚、不进 promptLine');
}

console.log(`\n🎉 因果核 v2 测试通过（${n} 项）`);
