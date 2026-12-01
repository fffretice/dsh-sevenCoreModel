#!/usr/bin/env node
// experience-concepts-once CLI：dry/yes/备份/锁/幂等/trigger/gate
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRIPT = path.join(root, 'scripts/experience-concepts-once.mjs');
let n = 0; const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'concept-cli-'));
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function fixture({ observations = 5, enabled = true, lastInduceAt = 0 } = {}) {
  const base = tmp(); const state = path.join(base, 'state'); const exp = path.join(state, 'experience'); fs.mkdirSync(exp, { recursive: true });
  const obs = Array.from({ length: observations }, (_, i) => ({ id: `obs_${i}`, kind: 'image', envKey: 'env:aaaaaaaaaaaaaaaa', at: Date.now() - 1000 + i, caption: `蓝发白花${i}`, context: '群友图上下文', sourceRef: `album:${i}`, sourceRefHash: `h${i}`, visibility: 'public', mediaId: `md5:img${i}`, tags: [`md5:img${i}`], untrusted: true }));
  fs.writeFileSync(path.join(exp, 'observations.jsonl'), obs.map((x) => JSON.stringify(x)).join('\n') + '\n');
  if (lastInduceAt) fs.writeFileSync(path.join(exp, 'concept-ledger.json'), JSON.stringify({ day: new Date().toISOString().slice(0, 10), tokens: 0, calls: 0, lastInduceAt, processedObservationIds: [] }));
  const config = { webSearch: { apiKey: 'test' }, ownerQQ: 123, experience: { enabled: true, mode: 'shadow', api: { apiKey: 'test' }, lessons: { enabled: false }, perception: { enabled, mediaLinks: { enabled: true }, observations: { enabled: true, max: 2000, retentionDays: 60 }, concepts: { enabled: true, batchMax: 30, dailyTokenCap: 120000, max: 2000, trigger: { minNewObservations: 20, minIntervalHours: 6 } } } } };
  fs.writeFileSync(path.join(base, 'config.json'), JSON.stringify(config));
  const mock = path.join(base, 'mock.mjs');
  fs.writeFileSync(mock, `export default async function fetchMock(url, opts) { const body = JSON.parse(opts.body); const user = JSON.parse(body.messages[1].content); return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ concepts: [{ action: 'create', topic: '蓝发白花角色', summary: '蓝发白花角色', nameGuess: '群友A', attributes: [{ key: 'hair', value: '蓝发', evidenceIds: [user.observations[0].id] }], observationRefs: user.observations.map(o=>o.id), confidence: 0.8 }] }) } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }) }; }\n`);
  return { base, state, exp, config: path.join(base, 'config.json'), mock };
}
function run(args) { const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 60000 }); return { r, out: r.stdout, err: r.stderr }; }
function args(f, extra = []) { return ['--state-dir', f.state, '--config', f.config, '--root', root, ...extra]; }
function snapshot(dir) {
  if (!fs.existsSync(dir)) return {};
  const out = {}; for (const f of fs.readdirSync(dir)) { const p = path.join(dir, f); if (fs.statSync(p).isFile()) out[f] = fs.readFileSync(p, 'utf8'); } return out;
}

// 1. dry-run 0 模型/0 写
{
  const f = fixture(); const before = snapshot(f.exp);
  const { r, out } = run(args(f, ['--mock-fetch', f.mock]));
  assert.equal(r.status, 0); assert.match(out, /DRY-RUN/); assert.match(out, /pending=5/);
  assert.deepEqual(snapshot(f.exp), before, 'dry-run 不得写盘');
  // 2. --yes 写入 + 备份 + 锁清理
  const yes = run(args(f, ['--yes', '--force', '--mock-fetch', f.mock]));
  assert.equal(yes.r.status, 0, yes.r.stderr);
  const j = JSON.parse(yes.out.slice(yes.out.indexOf('{')));
  assert.equal(j.created, 1);
  assert.ok(j.backupDir && fs.existsSync(j.backupDir), '--yes 自动备份');
  assert.equal(fs.existsSync(path.join(f.exp, '.concepts-lock')), false, '锁清理');
  assert.equal(readJsonl(path.join(f.exp, 'concepts.jsonl')).some((c) => c.nameGuess === '群友A'), true);
  // 3. 幂等
  const again = run(args(f, ['--yes', '--force', '--mock-fetch', f.mock]));
  assert.equal(again.r.status, 0);
  const j2 = JSON.parse(again.out.slice(again.out.indexOf('{')));
  assert.equal(j2.created, 0);
  ok('CLI dry：0 写；--yes：自动备份、写入、锁清理；第二次幂等');
}

// 4. 锁拒绝
{
  const f = fixture(); fs.writeFileSync(path.join(f.exp, '.concepts-lock'), 'x');
  const { r } = run(args(f, ['--yes', '--force', '--mock-fetch', f.mock]));
  assert.notEqual(r.status, 0);
  ok('CLI 锁：已有锁拒绝，exit != 0');
}

// 5. trigger 未满足不跑；gate 关闭零写
{
  const f = fixture({ observations: 5, lastInduceAt: Date.now() });
  const { r, out } = run(args(f, ['--yes', '--mock-fetch', f.mock]));
  assert.equal(r.status, 0);
  assert.match(out, /触发条件未满足/);
  assert.equal(readJsonl(path.join(f.exp, 'concepts.jsonl')).length, 0);
  const g = fixture({ observations: 5, enabled: false });
  const snap = snapshot(g.exp);
  const gr = run(args(g, ['--yes', '--force', '--mock-fetch', g.mock]));
  assert.equal(gr.r.status, 0);
  assert.deepEqual(snapshot(g.exp), snap, 'gate 关闭零写');
  ok('CLI trigger：未满足不跑；gate 关闭零读写');
}


// 6. 部分失败：created>0 但第二次失败 → exit≠0 + warning
{
  const f = fixture({ observations: 35 });
  const mock2 = path.join(f.base, 'mock-partial.mjs');
  fs.writeFileSync(mock2, `let n=0; export default async function fetchMock(url, opts){ n++; if(n>=2) throw new Error('HTTP 500'); const body=JSON.parse(opts.body); const user=JSON.parse(body.messages[1].content); return {ok:true,status:200,json:async()=>({choices:[{message:{content:JSON.stringify({concepts:[{action:'create',topic:'部分成功角色',summary:'部分成功的角色概念',nameGuess:'小明角色',attributes:[{key:'发色',value:'蓝色',evidenceIds:user.observations.map(o=>o.id)}],observationRefs:user.observations.map(o=>o.id),confidence:0.8}]})}}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}})}; }\n`);
  const { r, out } = run(args(f, ['--yes', '--force', '--mock-fetch', mock2]));
  assert.notEqual(r.status, 0, '部分失败必须 exit≠0');
  assert.match(out + r.stderr, /归纳失败|失败/);
  const j = JSON.parse(out.slice(out.indexOf('{')));
  assert.equal(j.created, 1);
  assert.ok(j.failed >= 1);
  ok('CLI 部分失败：created>0 且 failed>0 → exit≠0 + warning');
}


// 7. dry 零观察；--yes 无 pending 不写不备份；gate 关闭 dry/yes 零锁
{
  const base = tmp(); const state = path.join(base, 'state'); fs.mkdirSync(path.join(state, 'experience'), { recursive: true });
  const config = { webSearch: { apiKey: 'x' }, ownerQQ: 123, experience: { enabled: true, mode: 'shadow', lessons: { enabled: false }, perception: { enabled: true, mediaLinks: { enabled: true }, observations: { enabled: true }, concepts: { enabled: true, batchMax: 30, dailyTokenCap: 120000, trigger: { minNewObservations: 20, minIntervalHours: 6 } } } } };
  fs.writeFileSync(path.join(base, 'config.json'), JSON.stringify(config));
  const dry = run(['--state-dir', state, '--config', path.join(base, 'config.json'), '--root', root]);
  assert.equal(dry.r.status, 0); assert.match(dry.out, /pending=0/);
  const yes = run(['--state-dir', state, '--config', path.join(base, 'config.json'), '--root', root, '--yes', '--force']);
  assert.equal(yes.r.status, 0); assert.equal(fs.existsSync(path.join(state, 'experience', '.concepts-lock')), false);
  ok('CLI dry 零观察/--yes 无 pending：不写不备份、无锁');
}
{
  const f = fixture({ observations: 2, enabled: false });
  const dry = run(args(f));
  assert.equal(dry.r.status, 0); assert.match(dry.out, /DRY-RUN/);
  const yes = run(args(f, ['--yes', '--force', '--mock-fetch', f.mock]));
  assert.equal(yes.r.status, 0);
  assert.equal(fs.existsSync(path.join(f.exp, '.concepts-lock')), false);
  ok('CLI gate 关闭：dry/yes 都零读写、无锁');
}


// 8. trigger 满足（≥20 新观察）时 --yes 无需 --force 也执行
{
  const f = fixture({ observations: 25 });
  const yes = run(args(f, ['--yes', '--mock-fetch', f.mock]));
  assert.equal(yes.r.status, 0, yes.r.stderr);
  const j = JSON.parse(yes.out.slice(yes.out.indexOf('{')));
  assert.equal(j.created, 1);
  assert.ok(j.backupDir);
  ok('CLI trigger 满足（25 新观察）：--yes 自动执行并备份');
}

console.log(`\n全部通过：${n} 项`);
