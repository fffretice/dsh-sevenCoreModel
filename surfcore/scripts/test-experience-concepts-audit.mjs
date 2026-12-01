#!/usr/bin/env node
// concepts audit CLI：统计/--archive-bad/备份/幂等
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRIPT = path.join(root, 'scripts/experience-concepts-audit.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'concept-audit-'));
const read = (f) => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
const dir = tmp(); const exp = path.join(dir, 'state', 'experience'); fs.mkdirSync(exp, { recursive: true });
const obs = [
  { id: 'o1', tags: ['md5:m1'] }, { id: 'o2', tags: ['md5:m1'] }, { id: 'o3', tags: ['md5:m2'] },
];
fs.writeFileSync(path.join(exp, 'observations.jsonl'), obs.map((x) => JSON.stringify(x)).join('\n') + '\n');
const concepts = [
  { id: 'c1', topic: '好概念', summary: '两个媒体', nameGuess: '群友A', observationRefs: ['o1', 'o3'], status: 'candidate' },
  { id: 'c2', topic: '单图', summary: '单图无名字', nameGuess: '', observationRefs: ['o1'], status: 'candidate' },
  { id: 'c3', topic: '重复主题', summary: 'env:abcdef123456 里', nameGuess: '可以发的吗', observationRefs: ['o2'], status: 'candidate' },
  { id: 'c4', topic: '重复主题', summary: '重复', nameGuess: '群友A', observationRefs: ['o1', 'o3'], status: 'archived' },
];
fs.writeFileSync(path.join(exp, 'concepts.jsonl'), concepts.map((x) => JSON.stringify(x)).join('\n') + '\n');
const r1 = spawnSync(process.execPath, [SCRIPT, '--state-dir', path.join(dir, 'state'), '--root', root], { encoding: 'utf8' });
assert.equal(r1.status, 0, r1.stderr); const j1 = JSON.parse(r1.stdout.slice(r1.stdout.indexOf('{')));
assert.equal(j1.total, 4); assert.equal(j1.archived, 1); assert.equal(j1.noIndependentMedia, 2); assert.equal(j1.lowQuality, 1); assert.equal(j1.envHashInText, 1); assert.equal(j1.suspiciousNames, 1); assert.equal(j1.duplicateTopics, 1); assert.ok(j1.badIds.length >= 2);
const before = fs.readFileSync(path.join(exp, 'concepts.jsonl'), 'utf8');
const r2 = spawnSync(process.execPath, [SCRIPT, '--state-dir', path.join(dir, 'state'), '--root', root, '--archive-bad'], { encoding: 'utf8' });
assert.equal(r2.status, 0, r2.stderr); const j2 = JSON.parse(r2.stdout.slice(r2.stdout.indexOf('{')));
assert.ok(j2.backupFile && fs.existsSync(j2.backupFile)); assert.ok(j2.archivedNow >= 2);
const after = read(path.join(exp, 'concepts.jsonl')); const byId = new Map(after.map((x) => [x.id, x]));
assert.equal(byId.get('c2').status, 'archived'); assert.equal(byId.get('c3').status, 'archived'); assert.notEqual(before, fs.readFileSync(path.join(exp, 'concepts.jsonl'), 'utf8'));
// 幂等：第二次 archive-bad 无新增
const r3 = spawnSync(process.execPath, [SCRIPT, '--state-dir', path.join(dir, 'state'), '--root', root, '--archive-bad'], { encoding: 'utf8' });
const j3 = JSON.parse(r3.stdout.slice(r3.stdout.indexOf('{'))); assert.equal(j3.archivedNow, 0);
console.log('全部通过：3 项');
