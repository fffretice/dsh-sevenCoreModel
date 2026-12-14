#!/usr/bin/env node
// 回归：build-corrections-topic.mjs --index-only（bridge 主题重建后补回「我犯过的错」索引行）
// 2026-12-05：启动/每日 rebuildTopics 会重写 _index.md，冲掉外部追加行；这个模式只补该行。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'build-corrections-topic.mjs');
let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('ok  ', name); } catch (e) { fail++; console.log('FAIL', name, '—', e?.message ?? e); } };

const makeFixture = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corr-index-only-'));
  const mem = path.join(root, 'memory');
  fs.mkdirSync(path.join(mem, 'topics'), { recursive: true });
  fs.writeFileSync(path.join(mem, 'topics', '我犯过的错.md'),
    '# 我犯过的错\n\n- 2026-12-04 第一次错\n- 2026-12-03 第二次错\n');
  fs.writeFileSync(path.join(mem, 'topics', '工具用法与能力.md'),
    '# 工具用法与能力\n\n- B站能自己看\n- 画画固定形象\n');
  fs.writeFileSync(path.join(mem, 'topics', '_index.md'),
    '# 记忆主题索引\n\n- **别的主题**（40 条，最近 2026-12-01）：不动它\n');
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  fs.writeFileSync(path.join(root, 'state', 'corrections-topic-last.json'),
    JSON.stringify({ records: { negative: 7 } }));
  return { root, mem, indexPath: path.join(mem, 'topics', '_index.md') };
};
const run = (root, mem) => JSON.parse(execFileSync(process.execPath, [script, '--index-only', '--json', '--root', root, '--memory-dir', mem], { encoding: 'utf8' }).trim());
const pageBefore = (mem) => fs.readFileSync(path.join(mem, 'topics', '我犯过的错.md'), 'utf8');

t('index-only 追加本页索引行，其它行不动', () => {
  const { root, mem, indexPath } = makeFixture();
  const page0 = pageBefore(mem);
  const r = run(root, mem);
  assert.equal(r.indexOnly, true);
  assert.equal(r.written, true);
  const idx = fs.readFileSync(indexPath, 'utf8');
  assert.match(idx, /- \*\*我犯过的错\*\*（2 条，最近 2026-12-04）/);
  assert.match(idx, /- \*\*别的主题\*\*/);
  assert.equal(pageBefore(mem), page0, '页面正文必须原样不动');
});
t('index-only 同时补「工具用法与能力」索引行（幂等）', () => {
  const { root, mem, indexPath } = makeFixture();
  run(root, mem);
  const idx = fs.readFileSync(indexPath, 'utf8');
  assert.match(idx, /- \*\*工具用法与能力\*\*（备查）/);
  const r2 = run(root, mem);
  assert.equal(r2.written, false);
  assert.equal(fs.readFileSync(indexPath, 'utf8'), idx);
});
t('index-only 幂等：第二次 unchanged、不再写', () => {
  const { root, mem } = makeFixture();
  run(root, mem);
  const h1 = fs.readFileSync(path.join(mem, 'topics', '_index.md'), 'utf8');
  const r2 = run(root, mem);
  assert.equal(r2.written, false);
  assert.equal(r2.index.action, 'unchanged');
  assert.equal(fs.readFileSync(path.join(mem, 'topics', '_index.md'), 'utf8'), h1);
});
t('页面没有日期事实时跳过，不写空行', () => {
  const { root, mem, indexPath } = makeFixture();
  fs.unlinkSync(path.join(mem, 'topics', '工具用法与能力.md'));
  fs.writeFileSync(path.join(mem, 'topics', '我犯过的错.md'), '# 我犯过的错\n\n没有日期事实\n');
  const before = fs.readFileSync(indexPath, 'utf8');
  const r = run(root, mem);
  assert.equal(r.written, false);
  assert.equal(fs.readFileSync(indexPath, 'utf8'), before);
});
t('页面缺失时不崩、不写', () => {
  const { root, mem, indexPath } = makeFixture();
  fs.unlinkSync(path.join(mem, 'topics', '我犯过的错.md'));
  fs.unlinkSync(path.join(mem, 'topics', '工具用法与能力.md'));
  const before = fs.readFileSync(indexPath, 'utf8');
  const r = run(root, mem);
  assert.equal(r.written, false);
  assert.equal(fs.readFileSync(indexPath, 'utf8'), before);
});
console.log(`\ncorrections index-only tests: ${pass} passed, ${fail} failed, ${pass + fail} total`);
process.exit(fail ? 1 : 0);
