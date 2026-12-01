#!/usr/bin/env node
// 概念召回预览：同媒体/emoji/album、名字整词、无关/跨env/隐私过滤、只读、shadow preview 行、关闭零写
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initExperienceCore, resetExperienceCore } from '../src/experience-core.js';

const AT = Date.UTC(2026, 2, 25, 12, 0, 0);
let n = 0; const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'concept-preview-'));
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const base = tmp(); const exp = path.join(base, 'experience'); fs.mkdirSync(exp, { recursive: true });
const envA = 'env:aaaaaaaaaaaaaaaa'; const envB = 'env:bbbbbbbbbbbbbbbb';
const observations = [
  { id: 'o1', kind: 'image', envKey: envA, at: AT, caption: '群友A图', context: '这是群友A', sourceRef: 's1', tags: ['md5:deadbeefdeadbeefdeadbeefdeadbeef', 'album:alb1'], visibility: 'private', mediaId: 'md5:deadbeefdeadbeefdeadbeefdeadbeef', untrusted: true },
  { id: 'o2', kind: 'image', envKey: envB, at: AT + 1, caption: '猫图', context: '', sourceRef: 's2', tags: ['emoji:emoji123'], visibility: 'public', mediaId: 'emoji:emoji123', untrusted: true },
  { id: 'o3', kind: 'image', envKey: envB, at: AT + 2, caption: '别的图', context: '', sourceRef: 's3', tags: ['md5:othermd5'], visibility: 'public', mediaId: 'md5:othermd5', untrusted: true },
];
fs.writeFileSync(path.join(exp, 'observations.jsonl'), observations.map((o) => JSON.stringify(o)).join('\n') + '\n');
const concepts = [
  { id: 'c1', topic: '群友A', summary: '蓝发戴花角色，被称为群友A', nameGuess: '群友A', attributes: [{ key: '发色', value: '蓝色' }], observationRefs: ['o1'], envKeys: [envA], visibility: 'private', everPrivate: true, independentSources: 1, confidence: 0.9, status: 'disputed', version: 6, lastSeenAt: AT },
  { id: 'c2', topic: '猫表情', summary: '猫', nameGuess: '', attributes: [{ key: '主体', value: '猫' }], observationRefs: ['o2'], envKeys: [envB], visibility: 'public', independentSources: 1, confidence: 0.7, status: 'candidate', version: 1, lastSeenAt: AT },
  { id: 'c3', topic: '群友A相关', summary: '名字概念', nameGuess: '群友A', attributes: [{ key: '角色', value: '同名' }], observationRefs: ['o3'], envKeys: [envB], visibility: 'public', independentSources: 1, confidence: 0.8, status: 'candidate', version: 1, lastSeenAt: AT },
  { id: 'c4', topic: '归档群友A', summary: '归档', nameGuess: '群友A', observationRefs: ['o1'], envKeys: [envA], visibility: 'private', independentSources: 1, confidence: 0.9, status: 'archived', version: 1, lastSeenAt: AT },
];
fs.writeFileSync(path.join(exp, 'concepts.jsonl'), concepts.map((c) => JSON.stringify(c)).join('\n') + '\n');
function init(cfg = {}) {
  resetExperienceCore();
  return initExperienceCore({
    cfg: { enabled: true, mode: 'shadow', envs: [], api: { apiKey: 'x' }, lessons: { enabled: false },
      perception: { enabled: true, observations: { enabled: true }, concepts: { enabled: true, preview: { enabled: true }, ...(cfg.perception?.concepts || {}) }, ...(cfg.perception || {}) } },
    paths: { stateDir: base }, log: () => {}, now: () => AT,
  });
}
let core = init(); core.getStats();
const previewBefore = fs.existsSync(path.join(exp, 'preview.jsonl')) ? fs.readFileSync(path.join(exp, 'preview.jsonl'), 'utf8') : '';
const envAp = { key: envA, platform: 'qq', visibility: 'private' };
const envBp = { key: envB, platform: 'qq', visibility: 'public' };
let hits = core.previewConceptRecall({ key: envA, env: envAp, mediaList: [{ md5: 'deadbeefdeadbeefdeadbeefdeadbeef' }], contextText: '' });
assert.equal(hits.length, 1); assert.equal(hits[0].conceptId, 'c1'); assert.equal(hits[0].matchReason, 'media'); assert.ok(hits[0].summary.length <= 160);
hits = core.previewConceptRecall({ key: envB, env: envBp, mediaList: [{ emojiId: 'emoji123' }], contextText: '' });
assert.equal(hits[0].conceptId, 'c2'); assert.equal(hits[0].matchReason, 'media');
hits = core.previewConceptRecall({ key: envB, env: envBp, mediaList: [], contextText: '刚刚说到群友A，这是群友A' });
assert.equal(hits[0].matchReason, 'name');
assert.equal(hits.some((h) => h.conceptId === 'c1'), false, '私聊概念不得进入公开 env');
assert.equal(hits.some((h) => h.conceptId === 'c4'), false, 'archived 不召回');
assert.equal(core.previewConceptRecall({ key: envB, env: envBp, mediaList: [{ md5: 'nomatch' }], contextText: '群友A子' }).length, 0, '子串/泛化不得命中');
assert.equal(core.previewConceptRecall({ key: 'env:cccccccccccccccc', env: { key: 'env:cccccccccccccccc', visibility: 'public' }, mediaList: [{ md5: 'deadbeefdeadbeefdeadbeefdeadbeef' }], contextText: '群友A' }).length, 0, '跨 env 不命中');
assert.equal(fs.readFileSync(path.join(exp, 'preview.jsonl'), 'utf8'), previewBefore, 'previewConceptRecall 只读，不写');
// shadow 预览行
const w = core.recordConceptRecallPreview({ key: envA, env: envAp, hits });
assert.equal(w.written, true); await core.drain();
const rows = readJsonl(path.join(exp, 'preview.jsonl'));
assert.equal(rows.length, 1); assert.equal(rows[0].kind, 'concept-recall'); assert.equal(rows[0].wouldInject, true);
assert.ok(Array.isArray(rows[0].hits) && rows[0].hits.length <= 2);
// 关闭 preview：零写
const disabled = init({ perception: { concepts: { enabled: true, preview: { enabled: false } } } }); disabled.getStats();
const before = fs.existsSync(path.join(exp, 'preview.jsonl')) ? fs.readFileSync(path.join(exp, 'preview.jsonl'), 'utf8') : '';
const w2 = disabled.recordConceptRecallPreview({ key: envA, env: envAp, hits });
assert.equal(w2.disabled, true);
await disabled.drain();
const after = fs.existsSync(path.join(exp, 'preview.jsonl')) ? fs.readFileSync(path.join(exp, 'preview.jsonl'), 'utf8') : '';
assert.equal(after, before, 'preview 关闭零写');
ok('概念召回：media/emoji/name 命中、无关/跨env/archived/子串不命中、只读、shadow preview 行、关闭零写');
resetExperienceCore();
console.log(`\n全部通过：${n} 项`);
