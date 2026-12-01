#!/usr/bin/env node
// 保留概念重看补细：范围/写回/幂等/定向归纳 version/processed 不动/archived 排除
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRIPT = path.join(root, 'scripts/experience-recaption-concepts.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'recap-'));
const readJsonl = (f) => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
const base = tmp(); const state = path.join(base, 'state'); const exp = path.join(state, 'experience'); fs.mkdirSync(exp, { recursive: true });
fs.mkdirSync(path.join(state, 'album'), { recursive: true }); fs.writeFileSync(path.join(state, 'album', 'test.jpg'), Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex'));   // 合成 1×1 PNG，不依赖真实相册
fs.writeFileSync(path.join(state, 'album', 'index.json'), JSON.stringify([{ id: 'alb1', file: 'test.jpg' }]));
const md5 = 'deadbeefdeadbeefdeadbeefdeadbeef';
const o1 = { id: 'o1', kind: 'image', envKey: 'env:aaaaaaaaaaaaaaaa', at: Date.now() - 2, caption: 'old caption 1', context: '这是群友A', sourceRef: 's1', sourceRefHash: 'h1', visibility: 'private', tags: [`md5:${md5}`, 'album:alb1'], untrusted: true };
const o2 = { id: 'o2', kind: 'image', envKey: 'env:aaaaaaaaaaaaaaaa', at: Date.now() - 1, caption: 'old caption 2', context: '同上', sourceRef: 's2', sourceRefHash: 'h2', visibility: 'private', tags: [`md5:${md5}`, 'album:alb1'], untrusted: true };
const o3 = { id: 'o3', kind: 'image', envKey: 'env:aaaaaaaaaaaaaaaa', at: Date.now(), caption: 'archived obs', context: '', sourceRef: 's3', sourceRefHash: 'h3', visibility: 'public', tags: ['md5:other', 'album:alb1'], untrusted: true };
const o4 = { id: 'o4', kind: 'image', envKey: 'env:aaaaaaaaaaaaaaaa', at: Date.now() + 1, caption: 'other processed obs', context: '', sourceRef: 's4', sourceRefHash: 'h4', visibility: 'public', tags: ['md5:o4'], untrusted: true };
fs.writeFileSync(path.join(exp, 'observations.jsonl'), [o1, o2, o3, o4].map((x) => JSON.stringify(x)).join('\n') + '\n');
const c1 = { id: 'c1', topic: '群友A角色', summary: '旧描述：蓝发', attributes: [{ key: '发色', value: '蓝色', evidenceIds: ['o1'] }], nameGuess: '群友A', observationRefs: ['o1', 'o2'], envKeys: ['env:aaaaaaaaaaaaaaaa'], visibility: 'private', everPrivate: true, independentSources: 1, independentOrigins: 1, confidence: 0.8, status: 'disputed', version: 1, createdAt: Date.now(), updatedAt: Date.now(), lastSeenAt: Date.now(), corrections: [] };
const c2 = { id: 'c2', topic: '归档概念', summary: 'archived', attributes: [], observationRefs: ['o3'], status: 'archived', version: 1 };
fs.writeFileSync(path.join(exp, 'concepts.jsonl'), [c1, c2].map((x) => JSON.stringify(x)).join('\n') + '\n');
fs.writeFileSync(path.join(exp, 'concept-processed.json'), JSON.stringify({ ids: ['o4'] }));
const config = { webSearch: { apiKey: 'x' }, ownerQQ: 123, experience: { enabled: true, mode: 'shadow', api: { apiKey: 'x' }, lessons: { enabled: false }, perception: { enabled: true, mediaLinks: { enabled: true }, observations: { enabled: true, max: 2000, retentionDays: 60 }, concepts: { enabled: true, batchMax: 12, dailyTokenCap: 120000, max: 2000, trigger: { minNewObservations: 20, minIntervalHours: 6 } } } } };
fs.writeFileSync(path.join(base, 'config.json'), JSON.stringify(config));
// mock VL service
let vlCalls = 0, promptSeen = '';
const server = http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => {
    if (req.url === '/health') { res.end(JSON.stringify({ ok: true, model: 'mock-vl-2b' })); return; }
    if (req.url === '/describe') { vlCalls += 1; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, text: JSON.stringify({ hair: '蓝色', eyes: '蓝色', outfit: '白裙', accessories: '白花', expression: '微笑', posture: '双手合十', subject: '蓝发少女', animated: '否' }), model: 'mock-vl-2b' })); return; }
    res.statusCode = 404; res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r)); const port = server.address().port;
const mock = path.join(base, 'mock-induct.mjs');
const promptFile = path.join(base, 'prompt.json');
fs.writeFileSync(mock, `import fs from 'node:fs'; export default async function fetchMock(url, opts){ const body=JSON.parse(opts.body); const user=JSON.parse(body.messages[1].content); fs.writeFileSync(${JSON.stringify(promptFile)}, JSON.stringify(user)); const cid=user.existingConcepts?.[0]?.id; return {ok:true,status:200,json:async()=>({choices:[{message:{content:JSON.stringify({concepts:[{action:'update',conceptId:cid,topic:'群友A角色',summary:'旧描述：蓝发；2B 补充：蓝瞳、白裙、白花、双手合十',attributes:[{key:'瞳色',value:'蓝色',evidenceIds:user.observations.map(o=>o.id)},{key:'服饰',value:'白裙',evidenceIds:user.observations.map(o=>o.id)}],nameGuess:'群友A',observationRefs:user.observations.map(o=>o.id),confidence:0.9}]})}}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}})}; }`);
const run = (args) => new Promise((resolve) => { const p = spawn(process.execPath, [SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }); let out = '', err = ''; p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; }); const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 60000); p.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout: out, stderr: err }); }); });
const r = await run(['--yes', '--state-dir', state, '--config', path.join(base, 'config.json'), '--endpoint', `http://127.0.0.1:${port}`, '--mock-fetch', mock]);
assert.equal(r.status, 0, r.stderr); const j = JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
assert.equal(j.retainedConcepts, 1, '只处理非 archived 概念');
assert.equal(j.needRecaption, 1, '同一 md5 只重看一次');
assert.equal(vlCalls, 1);
const obs = readJsonl(path.join(exp, 'observations.jsonl')); const byId = new Map(obs.map((o) => [o.id, o]));
assert.ok(byId.get('o1').caption2b && byId.get('o2').caption2b, '目标观察写回 caption2b');
assert.equal(byId.get('o1').caption, 'old caption 1', '不覆盖原 caption');
assert.equal(byId.get('o3').caption2b, undefined, 'archived 概念观察不被重看');
const cs = readJsonl(path.join(exp, 'concepts.jsonl')); const c1b = cs.find((c) => c.id === 'c1');
assert.equal(c1b.version, 2, '定向归纳 version+1');
assert.ok((c1b.attributes || []).some((a) => a.key === '瞳色'), '补细 attributes');
assert.ok(c1b.summary.includes('2B') || c1b.summary.length > 0);
const promptUser = fs.readFileSync(promptFile, 'utf8');
if (!(promptUser.includes('蓝') && promptUser.includes('白裙'))) console.error('PROMPTDBG', promptUser.slice(0,2500));
assert.ok(promptUser.includes('蓝') && promptUser.includes('白裙'), '定向归纳 prompt 必须带 caption2b 外观细项');
const proc = JSON.parse(fs.readFileSync(path.join(exp, 'concept-processed.json'), 'utf8')).ids;
assert.ok(proc.includes('o4'), '不重置其余 processed');
// 第二次：幂等跳过，不重复 VL
const r2 = await run(['--yes', '--state-dir', state, '--config', path.join(base, 'config.json'), '--endpoint', `http://127.0.0.1:${port}`, '--mock-fetch', mock]);
assert.equal(r2.status, 0, r2.stderr);
assert.match(r2.stdout, /already_recaptioned/);
assert.equal(vlCalls, 1, '第二次不重复调 VL');
server.close();
console.log('全部通过：1 项');
