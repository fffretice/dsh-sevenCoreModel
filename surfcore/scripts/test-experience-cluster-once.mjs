#!/usr/bin/env node
// 聚类生产驱动测试：dry-run 0 调用 / --yes 写盘 / 锁拒绝 / 无源跳过 / 幂等 / 失败退出
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'experience-cluster-once.mjs');
let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p1cldrv-'));
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function fixture() {
  const root = tmp();
  const exp = path.join(root, 'state', 'experience');
  fs.mkdirSync(exp, { recursive: true });
  const cfg = {
    ownerQQ: '1000000001',
    webSearch: { apiKey: 'test-key', apiKeyEnv: 'DEEPSEEK_API_KEY', baseURL: '' },
    experience: {
      enabled: true, mode: 'shadow', envs: [],
      deepJudge: { enabled: false, autoRun: false, model: 'deepseek-flash', estimateTokensPerCall: 100, pricing: { inputPerM: 2, outputPerM: 8 } },
      lessons: { enabled: true, clusters: { enabled: true, batchMax: 30, dailyTokenCap: 60000 } },
    },
  };
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(cfg, null, 2));
  const NOW = Date.now();
  const mkLesson = (id, recordId) => ({ id, kind: 'lesson', v: 2, source: 'deepJudge', text: '不确定的事先核对再说', claim: '不确定的事先核对再说', envKey: 'group:123456', sourceVisibility: 'public', scope: { envKey: 'group:123456', contextId: '', goalId: '', strategy: 'speak' }, confidence: 0.9, status: 'candidate', evidence: [], at: NOW, createdAt: NOW, updatedAt: NOW, validFrom: NOW, validTo: null, ...(recordId ? { recordId } : {}) });
  fs.writeFileSync(path.join(exp, 'lessons.jsonl'), [mkLesson('l1', 'r1'), mkLesson('l2', 'missing')].map((x) => JSON.stringify(x)).join('\n') + '\n');
  fs.writeFileSync(path.join(exp, 'records.jsonl'), JSON.stringify({ id: 'r1', kind: 'self', experienceType: 'episodic', at: NOW, env: { key: 'group:123456', platform: 'qq', visibility: 'public', people: [], selfNames: [] }, action: { type: 'speak', steps: [{ type: 'speak', what: 'x' }] }, context: { before: [], after: [] }, outcome: { goalReached: null, feedback: { judge: 'deep', direct: true, valence: 0, type: 'ambiguous', confidence: 0.5, evidence: [] }, cost: {} }, status: 'finalized', judge: 'deep', updatedAt: NOW }) + '\n');
  const callsFile = path.join(root, 'calls.txt');
  const mock = path.join(root, 'mock-fetch.mjs');
  fs.writeFileSync(mock, `import fs from 'node:fs';\nconst f=process.env.MOCK_CALLS_FILE;\nexport default async function(){ if(f) fs.appendFileSync(f,'x'); return { ok:true, status:200, json: async()=>({ choices:[{message:{content:JSON.stringify({sameCluster:false,clusterId:null,groupTitle:'先核对事实再回答',reason:'新类'})}}], usage:{prompt_tokens:80,completion_tokens:20,total_tokens:100} }) }; }\n`);
  return { root, exp, cfg, callsFile, mock };
}

function run(args, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, '--root', args.root, ...args.rest], { encoding: 'utf8', env: { ...process.env, EXPERIENCE_CLUSTER_TEST: '1', ...env } });
}

// 1. dry-run：0 调用、不写盘、报告计划/跳过
{
  const f = fixture();
  const r = run({ root: f.root, rest: ['--mock-fetch', f.mock] }, { MOCK_CALLS_FILE: f.callsFile });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /dry-run/);
  assert.match(r.stdout, /计划：1/, r.stdout);
  assert.match(r.stdout, /skipped_no_source=1/);
  assert.equal(fs.existsSync(f.callsFile), false, 'dry-run 不得调用模型');
  assert.equal(fs.existsSync(path.join(f.exp, 'lesson-clusters.jsonl')), false, 'dry-run 不得写 cluster 文件');
  ok('驱动 dry-run：打印计划/预计成本/无源跳过，0 模型调用、0 写盘');
}

// 2. --yes：锁+自动备份+聚类写盘+无源跳过
{
  const f = fixture();
  const r = run({ root: f.root, rest: ['--yes', '--mock-fetch', f.mock] }, { MOCK_CALLS_FILE: f.callsFile });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /\[cluster\] 已自动备份/);
  assert.equal(fs.existsSync(f.callsFile) ? fs.readFileSync(f.callsFile, 'utf8').length : 0, 0, '首条新组无已有代表可判，不调模型');
  const clusters = readJsonl(path.join(f.exp, 'lesson-clusters.jsonl'));
  assert.equal(clusters.length, 1);
  assert.equal((clusters[0].memberLessonIds || []).includes('l1'), true);
  assert.equal(fs.existsSync(path.join(f.exp, '.cluster-lock')), false, '结束后释放锁');
  assert.ok(fs.readdirSync(path.join(f.root, 'state')).some((x) => x.startsWith('experience.bak-pre-cluster-run-')), '自动备份存在');
  assert.equal(fs.existsSync(path.join(f.exp, 'cluster-ledger.json')), true);
  assert.equal(readJsonl(path.join(f.exp, 'preview.jsonl')).filter((r) => /cluster-inject|lesson-inject/.test(String(r.kind))).length, 0, '驱动不得写 cluster/lesson preview');
  // 无源 l2 未被聚类
  const lessons = readJsonl(path.join(f.exp, 'lessons.jsonl'));
  const l2 = lessons.filter((x) => x.id === 'l2').pop();
  assert.equal(l2.clusterId || null, null, '无源成员跳过');
  ok('驱动 --yes：自动备份、锁、只聚类有源 lesson、无源 skipped、写 ledger、不写 preview');
}

// 3. 幂等：第二次 --yes 0 调用 0 新建
{
  const f = fixture();
  const r1 = run({ root: f.root, rest: ['--yes', '--mock-fetch', f.mock] }, { MOCK_CALLS_FILE: f.callsFile });
  assert.equal(r1.status, 0);
  const r2 = run({ root: f.root, rest: ['--yes', '--i-have-backup', '--mock-fetch', f.mock] }, { MOCK_CALLS_FILE: f.callsFile });
  assert.equal(r2.status, 0, r2.stderr || r2.stdout);
  assert.equal(fs.existsSync(f.callsFile) ? fs.readFileSync(f.callsFile, 'utf8').length : 0, 0, '第二次不再调模型');
  assert.match(r2.stdout, /attempted=0/, r2.stdout);
  ok('驱动幂等：已聚类成员不重复调模型；--i-have-backup 跳过自动备份');
}

// 4. 锁占用拒绝；失败退出非 0
{
  const f = fixture();
  fs.writeFileSync(path.join(f.exp, '.cluster-lock'), 'occupied\n');
  const r = run({ root: f.root, rest: ['--yes', '--mock-fetch', f.mock] }, { MOCK_CALLS_FILE: f.callsFile });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr || r.stdout, /已有聚类进程/);
  fs.unlinkSync(path.join(f.exp, '.cluster-lock'));
  ok('驱动锁：.cluster-lock 存在时拒绝并退出非 0');
}

// 5. 模型失败：退出非 0、清理锁
{
  const f = fixture();
  const l2r = { id: 'r2', kind: 'self', experienceType: 'episodic', at: Date.now(), env: { key: 'group:123456', platform: 'qq', visibility: 'public', people: [], selfNames: [] }, action: { type: 'speak', steps: [{ type: 'speak', what: 'y' }] }, context: { before: [], after: [] }, outcome: { goalReached: null, feedback: { judge: 'deep', direct: true, valence: 0, type: 'ambiguous', confidence: 0.5, evidence: [] }, cost: {} }, status: 'finalized', judge: 'deep', updatedAt: Date.now() };
  fs.appendFileSync(path.join(f.exp, 'records.jsonl'), JSON.stringify(l2r) + '\n');
  const lessons = readJsonl(path.join(f.exp, 'lessons.jsonl'));
  const l2 = lessons.find((x) => x.id === 'l2'); l2.recordId = 'r2'; l2.at = Date.now(); l2.updatedAt = Date.now(); l2.createdAt = Date.now(); l2.validFrom = Date.now();
  fs.writeFileSync(path.join(f.exp, 'lessons.jsonl'), lessons.map((x) => JSON.stringify(x)).join('\n') + '\n');
  const badMock = path.join(f.root, 'mock-fail.mjs');
  fs.writeFileSync(badMock, `export default async function(){ throw new Error('HTTP 500'); }\n`);
  const r = run({ root: f.root, rest: ['--yes', '--i-have-backup', '--mock-fetch', badMock] });
  assert.notEqual(r.status, 0, '模型全失败应退出非 0');
  assert.match(r.stderr || r.stdout, /本批有 \d+ 条聚类失败/, '失败原因提示');
  assert.equal(fs.existsSync(path.join(f.exp, '.cluster-lock')), false, '异常结束必须清理锁');
  ok('驱动失败：模型调用全失败 → 退出码非 0，锁清理');
}

// 6. bridge 运行中拒绝（--i-know 也不能绕过；测试用假 pgrep）
{
  const f = fixture();
  const bin = path.join(f.root, 'fakebin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'pgrep'), '#!/bin/sh\necho 12345\nexit 0\n', { mode: 0o755 });
  const r = spawnSync(process.execPath, [SCRIPT, '--root', f.root, '--yes', '--i-know'], {
    encoding: 'utf8', env: { ...process.env, EXPERIENCE_CLUSTER_TEST: '', PATH: `${bin}:${process.env.PATH}` },
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr || r.stdout, /检测到 bridge 正在运行/);
  assert.equal(fs.existsSync(path.join(f.exp, '.cluster-lock')), false, 'bridge 检查先于锁，不应留锁');
  ok('驱动 P1-4：bridge 运行中拒绝（--i-know 不能绕过），且不留锁');
}

console.log(`\n全部通过：${n} 项`);
