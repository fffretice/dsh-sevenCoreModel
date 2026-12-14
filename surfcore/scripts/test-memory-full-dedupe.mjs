// memory-full-dedupe.mjs 夹具单测（2026-12-15，task-26）。
// 全部在临时目录；不读写生产 full.jsonl。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./memory-full-dedupe.mjs', import.meta.url));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sha256File = (file) => sha256(fs.readFileSync(file));

function run(args, { env = {} } = {}) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8', timeout: 60 * 1000, env: { ...process.env, ...env },
  });
  return {
    status: res.status,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
    json: (() => { try { return JSON.parse(String(res.stdout || '').trim()); } catch { return null; } })(),
  };
}

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-full-dedupe-'));
  const file = path.join(dir, 'memory-card-full.jsonl');
  const statsPath = path.join(dir, 'memory-card-full-stats.json');
  const base = {
    source: 'qq-group', speaker: '甲', conversationKey: 'group:1', platform: 'qq', scope: 'qq',
    createdAt: '2026-11-01T00:00:00.000Z', tags: ['qq'], importance: 20,
  };
  const rec = (over = {}) => JSON.stringify({ ...base, ...over });
  // 1) 唯一记录
  const unique = rec({ id: 'u1', text: '唯一记录', archivedAt: '2026-12-01T01:00:00.000Z' });
  // 2) 2026-11-05 / 11-10 两次 archivedAt（非 evicted）：早行有 botReply，晚行无；应保留晚行并补 botReply
  const d1Early = rec({
    id: 'd1', text: '重复记录一', source: 'qq-owner', speaker: '主人', conversationKey: 'private:1', private: true,
    tags: ['owner', 'qq'], importance: 60, archivedAt: '2026-11-05T16:07:49.286Z', botReply: '旧回复保留',
  });
  const d1Late = rec({
    id: 'd1', text: '重复记录一', source: 'qq-owner', speaker: '主人', conversationKey: 'private:1', private: true,
    tags: ['owner', 'qq'], importance: 60, archivedAt: '2026-11-10T00:40:20.013Z', botReply: '',
    originKind: 'private', status: 'checked', statusSource: 'manual',
  });
  // 3) evicted 双胞胎：evicted 行有 botReply/status，应保留非 evicted 行并补字段
  const d2Non = rec({
    id: 'd2', text: '双胞胎记录', archivedAt: '2026-11-06T05:27:49.536Z', botReply: '', originKind: 'group',
  });
  const d2Ev = rec({
    id: 'd2', text: '双胞胎记录', evictedAt: '2026-11-18T21:31:35.415Z', fullArchivedAt: '2026-11-06T05:27:49.536Z',
    botReply: '被删行补回', status: 'checked', statusSource: 'transcript', originKind: 'group', recallCount: 138,
  });
  // 4) 同 id 三行：两条非 evicted（保留最新 11-09）+ 一条 evicted；补 botReply/status 从 evicted 行
  const d3A = rec({ id: 'd3', text: '三行记录', archivedAt: '2026-11-08T07:13:10.032Z', botReply: '' });
  const d3B = rec({ id: 'd3', text: '三行记录', archivedAt: '2026-11-09T16:20:19.678Z', botReply: '', originKind: 'group' });
  const d3Ev = rec({
    id: 'd3', text: '三行记录', evictedAt: '2026-11-15T21:30:59.858Z', fullArchivedAt: '2026-11-09T16:20:19.678Z',
    botReply: '三晚补回', status: 'checked', originKind: 'group', recallCount: 70,
  });
  // 5) 完全同行：同 id 两行字节相同 → 保留首行，计 exactDuplicateLines=1
  const d4 = rec({ id: 'd4', text: '完全同行记录', archivedAt: '2026-11-20T00:00:00.000Z' });
  // 6) 内容冲突：同 id 但 text 不同 → 整组保留，不自动去重
  const d5A = rec({ id: 'd5', text: '内容A', archivedAt: '2026-11-21T00:00:00.000Z' });
  const d5B = rec({ id: 'd5', text: '内容B', archivedAt: '2026-11-21T01:00:00.000Z' });
  const lines = [unique, d1Early, d1Late, d2Non, d2Ev, d3A, d3B, d3Ev, d4, d4, d5A, d5B, '{not-json', ''];
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  const oldStats = {
    version: 2, kind: 'full', createdAt: '2026-10-28T04:32:24.753Z', updatedAt: '2026-12-01T00:00:00.000Z',
    lastArchiveAt: '2026-12-01T00:00:00.000Z', lastMigratedAt: null,
    records: 999, chars: 123, bytes: 999, counts: { owner: 9, bili: 9, qq: 9, other: 9, pet: 9 },
    dedupe: { at: '2026-11-08T07:37:36.937Z', keep: 'last', fromLines: 142599, keptLines: 5523 },
  };
  fs.writeFileSync(statsPath, `${JSON.stringify(oldStats, null, 2)}\n`);
  return { dir, file, statsPath, oldStats };
}

test('task-26：dry-run 只读 + 精确统计（同 id / evicted 双胞胎 / 两次 archivedAt / 完全同行 / 内容冲突）', () => {
  const fx = makeFixture();
  const beforeSha = sha256File(fx.file);
  const statsSha = sha256File(fx.statsPath);
  const res = run(['--file', fx.file, '--stats', fx.statsPath, '--json']);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const d = res.json;
  assert.equal(d.mode, 'dry-run');
  assert.equal(d.policy, 'merge');
  assert.equal(d.counts.physicalLines, 14);
  assert.equal(d.counts.validLines, 12);
  assert.equal(d.counts.invalidLines, 1);
  assert.equal(d.counts.blankLines, 1);
  assert.equal(d.counts.uniqueIds, 6);
  assert.equal(d.counts.duplicateIds, 5, '含内容冲突组 d5（组内同 id 但内容不同，不自动删）');
  assert.equal(d.counts.duplicateLines, 6, 'd1+d2+d4+d5 各 1 行 + d3 2 行；其中 d5 保留不删');
  assert.deepEqual(d.counts.duplicateGroupSizes, { 2: 4, 3: 1 });
  assert.equal(d.counts.exactDuplicateLines, 1);
  assert.equal(d.counts.evictedLines, 2);
  assert.equal(d.counts.evictedTwinGroups, 2);
  assert.equal(d.counts.evictedOnlyGroups, 0);
  assert.equal(d.counts.archivedAtTwiceGroups, 4);
  assert.equal(d.counts.nonEvDuplicateExtraLines, 4);
  assert.equal(d.counts.contentConflictGroups, 1);
  assert.equal(d.counts.droppedLines, 5);
  assert.equal(d.counts.keptLines, 9);
  assert.equal(d.projection.lines, 9);
  assert.equal(d.projection.records, 7, '有效记录 7 条（12 有效 - 5 重复；冲突组保留 2）');
  assert.deepEqual(d.policyResult.mergedFields, { botReply: 3, status: 2, statusSource: 1 });
  assert.equal(d.policyResult.mergedLines, 3);
  assert.deepEqual(d.policyResult.winnerOnlyWouldLose, { botReply: 3, status: 2, statusSource: 1 });
  assert.deepEqual(d.policyResult.contentConflicts.map((x) => x.id), ['d5']);
  // dry-run 不写目标/备份/统计
  assert.equal(sha256File(fx.file), beforeSha);
  assert.equal(sha256File(fx.statsPath), statsSha);
  assert.equal(fs.existsSync(path.join(fx.dir, 'backups')), false);
  // --policy winner 不补字段，但同样报告 winner-only 损失
  const w = run(['--file', fx.file, '--stats', fx.statsPath, '--policy', 'winner', '--json']);
  assert.equal(w.status, 0);
  assert.equal(w.json.policyResult.mergedLines, 0);
  assert.deepEqual(w.json.policyResult.mergedFields, {});
  assert.deepEqual(w.json.policyResult.winnerOnlyWouldLose, { botReply: 3, status: 2, statusSource: 1 });
});

test('task-26：--apply 需 --yes；apply 备份+manifest+合并字段+stats；--rollback 恢复原样', () => {
  const fx = makeFixture();
  const origFull = fs.readFileSync(fx.file);
  const origStats = fs.readFileSync(fx.statsPath);
  const beforeSha = sha256(origFull);
  const statsSha = sha256(origStats);
  const manifest = path.join(fx.dir, 'dedupe-manifest.json');
  const backups = path.join(fx.dir, 'backups');

  // 无 --yes：拒绝且不写任何文件
  const refused = run(['--file', fx.file, '--stats', fx.statsPath, '--apply', '--manifest', manifest, '--backup-dir', backups]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /--yes/);
  assert.equal(sha256File(fx.file), beforeSha);
  assert.equal(sha256File(fx.statsPath), statsSha);
  assert.equal(fs.existsSync(manifest), false);
  assert.equal(fs.existsSync(backups), false);

  // apply
  const applied = run(['--file', fx.file, '--stats', fx.statsPath, '--apply', '--yes', '--manifest', manifest, '--backup-dir', backups, '--json']);
  assert.equal(applied.status, 0, applied.stderr || applied.stdout);
  const rep = applied.json;
  assert.equal(rep.mode, 'apply');
  assert.equal(rep.checks.verifiedAfterApply, true);
  assert.equal(rep.after.lines, 9);
  assert.equal(rep.after.records, 7);
  assert.equal(rep.after.stats.records, 7);
  assert.deepEqual(rep.after.stats.counts, { owner: 1, bili: 0, qq: 6, other: 0, pet: 0 });
  assert.ok(fs.existsSync(manifest));
  assert.ok(fs.existsSync(backups));
  const m = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert.equal(m.mode, 'apply');
  assert.equal(m.backup.sha256, beforeSha);
  assert.equal(m.backup.stats.sha256, statsSha);
  assert.equal(sha256File(m.backup.file), beforeSha);
  assert.equal(sha256File(m.backup.stats.file), statsSha);
  assert.equal(m.checks.droppedLines, 5);
  assert.equal(m.decisions.length, 4, '4 个重复组写入决策（内容冲突组不自动删）');

  // 结果检查：同 id 只剩内容冲突组 2 行；evicted 行清零；坏行/空行保留
  const outLines = fs.readFileSync(fx.file, 'utf8').split('\n');
  assert.equal(outLines[outLines.length - 1], '');
  const outRecords = [];
  let invalid = 0, blank = 0;
  for (const line of outLines.slice(0, -1)) {
    if (!line.trim()) { blank += 1; continue; }
    try { outRecords.push(JSON.parse(line)); } catch { invalid += 1; }
  }
  assert.equal(outRecords.length, 7);
  assert.equal(invalid, 1, '坏 JSON 行应原样保留');
  assert.equal(blank, 1, '空行应原样保留');
  const byId = new Map();
  for (const r of outRecords) { if (!byId.has(r.id)) byId.set(r.id, []); byId.get(r.id).push(r); }
  assert.equal(byId.get('d1').length, 1);
  assert.equal(byId.get('d2').length, 1);
  assert.equal(byId.get('d3').length, 1);
  assert.equal(byId.get('d4').length, 1);
  assert.equal(byId.get('d5').length, 2, '内容冲突组两行都保留');
  assert.equal(outRecords.filter((r) => r.evictedAt).length, 0, 'evicted 行应被去重');
  // 保留行规则：非 evicted + 最新 archivedAt；合并字段补齐
  assert.equal(byId.get('d1')[0].archivedAt, '2026-11-10T00:40:20.013Z');
  assert.equal(byId.get('d1')[0].botReply, '旧回复保留');
  assert.equal(byId.get('d2')[0].archivedAt, '2026-11-06T05:27:49.536Z');
  assert.equal(byId.get('d2')[0].botReply, '被删行补回');
  assert.equal(byId.get('d2')[0].status, 'checked');
  assert.equal(byId.get('d2')[0].statusSource, 'transcript');
  assert.equal(byId.get('d3')[0].archivedAt, '2026-11-09T16:20:19.678Z');
  assert.equal(byId.get('d3')[0].botReply, '三晚补回');
  assert.equal(byId.get('d3')[0].status, 'checked');
  assert.equal(byId.get('d4')[0].archivedAt, '2026-11-20T00:00:00.000Z');
  // 内容字段不变
  assert.deepEqual(byId.get('d5').map((r) => r.text).sort(), ['内容A', '内容B']);

  // stats：重算 + 保留历史 dedupe + 新 dedupe
  const stats = JSON.parse(fs.readFileSync(fx.statsPath, 'utf8'));
  assert.equal(stats.records, 7);
  assert.equal(stats.bytes, fs.statSync(fx.file).size);
  assert.equal(stats.chars, outRecords.reduce((n, r) => n + String(r.text || '').length, 0));
  assert.equal(stats.dedupe.droppedLines, 5);
  assert.equal(stats.dedupe.keptLines, 9);
  assert.equal(stats.dedupeHistory.length, 1);
  assert.equal(stats.dedupeHistory[0].keptLines, 5523);

  // rollback 无需 --yes（恢复动作；仅 apply 强制 --yes）
  const afterSha = sha256File(fx.file);
  const rb = run(['--rollback', manifest, '--json']);
  assert.equal(rb.status, 0, rb.stderr || rb.stdout);
  assert.equal(rb.json.ok, true);
  assert.equal(rb.json.statsRestored, true);
  assert.equal(sha256File(fx.file), beforeSha, '回滚后 full.jsonl 逐字节恢复');
  assert.equal(sha256File(fx.statsPath), statsSha, '回滚后 stats 逐字节恢复');
  assert.ok(fs.existsSync(m.backup.file), '回滚后备份保留，不删旧备份');
  const m2 = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert.ok(m2.rolledBackAt);
  assert.equal(m2.rollback.ok, true);

  // 再回滚 = 幂等 no-op；也支持 --rollback --manifest 写法
  const rb2 = run(['--rollback', '--manifest', manifest, '--json']);
  assert.equal(rb2.status, 0);
  assert.equal(rb2.json.alreadyRolledBack, true);
  assert.equal(sha256File(fx.file), beforeSha);
});

test('task-26：apply 后文件被追加/改写时 rollback 拒绝覆盖（防丢新数据）', () => {
  const fx = makeFixture();
  const manifest = path.join(fx.dir, 'm.json');
  const backups = path.join(fx.dir, 'backups');
  const applied = run(['--file', fx.file, '--stats', fx.statsPath, '--apply', '--yes', '--manifest', manifest, '--backup-dir', backups, '--json']);
  assert.equal(applied.status, 0, applied.stderr || applied.stdout);
  // 模拟 apply 后 bridge 又追加一行新归档
  fs.appendFileSync(fx.file, `${JSON.stringify({ id: 'new-after-apply', text: '新记录', archivedAt: '2026-12-15T00:00:00.000Z' })}\n`);
  const appendedSha = sha256File(fx.file);
  const rb = run(['--rollback', manifest, '--yes']);
  assert.notEqual(rb.status, 0);
  assert.match(rb.stderr, /不一致|拒绝/);
  assert.equal(sha256File(fx.file), appendedSha, '拒绝回滚时不得覆盖 apply 后的新内容');
});
