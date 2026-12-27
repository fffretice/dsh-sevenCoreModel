import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createLanguagePrefetch, LANGUAGE_PREFETCH_FILES as FILES } from '../src/language-prefetch.js';
import { reviewedFacts } from '../src/prefetch-quality.js';

const NOW = Date.parse('2026-12-20T09:30:00+08:00');
const group = 'group:11111111';
const privateKey = 'private:22222222';
const record = (id, text, where, days, isSelf = false) => ({
  id, text, isSelf, source: 'qq', speaker: '@示例', createdAt: new Date(NOW - 86400000 * days).toISOString(),
  conversationKey: where, originKind: where.split(':')[0], private: where === privateKey,
});
const records = [
  record('local-id', '蓝底漆上周换成水性之后正常固化了', group, 5),
  record('old-id', '蓝底漆在我那边用的是硝基稀释剂', privateKey, 7, true),
  record('other-id', '蓝底漆打磨过会发白开裂', 'group:33333333', 8),
  record('not-selected', '蓝底漆专用遮盖带有多余库存', group, 12),
];
const input = { key: group, reason: 'proactiveCheck', nowAt: NOW, recentMessages: [
  { who: '群友', text: '刚才问的是蓝底漆' }, { who: '群友', text: '上周换水性之后呢 12345678' },
] };
const response = (content, finish_reason = 'stop') => ({ ok: true, status: 200,
  async json() { return { choices: [{ message: { content }, finish_reason }], usage: { prompt_tokens: 100, completion_tokens: 10 } }; } });
function fixture({ rows = records, kind = 'event', cfg = {}, reply = () => response('{"keep":[1]}'), elapsed = 0, noPick = false } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 's77-'));
  const calls = [];
  let now = NOW;
  const lp = createLanguagePrefetch({
    stateDir, config: { prefetchTotalTimeoutMs: 8000, ...cfg }, now: () => now,
    loadCard: () => ({ records: rows }), recallFullMemory: () => [], getApiKey: () => 'offline-placeholder',
    getBaseURL: () => 'https://offline.invalid',
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      const [sys, user] = body.messages.map(m => m.content);
      calls.push({ body, sys, user });
      if (sys.includes('查询构造器')) return response('{"queries":[{"q":"蓝底漆"}]}');
      if (sys.includes('记忆筛选器')) {
        now += elapsed;
        const picks = [...user.matchAll(/^(\d+)\. \[.*$/gm)].filter(m => !m[0].includes('遮盖带'));
        return response(JSON.stringify({ facts: noPick ? [] : picks.map(m => ({ id: +m[1], why: '核对之前涂层用料', kind })) }));
      }
      assert.match(sys, /质量审查员/);
      return reply(options.signal, user);
    },
  });
  return { stateDir, run: (over = {}) => lp.prefetchForPrompt({ ...input, ...over }), calls,
    ledger: () => JSON.parse(fs.readFileSync(path.join(stateDir, FILES.ledger))),
    logs: () => fs.readFileSync(path.join(stateDir, FILES.log), 'utf8').trim().split('\n').map(JSON.parse) };
}

test('只认完整整数子集，保序，不接受文字、越界、重复、第二份决策或改写', () => {
  const facts = [{ text: 'a' }, { text: 'b' }];
  assert.deepEqual(reviewedFacts('{"keep":[]}', facts), []);
  assert.deepEqual(reviewedFacts('{"keep":[2,1]}', facts), facts);
  assert.equal(reviewedFacts('{"keep":[2]}', facts)[0], facts[1]);
  for (const bad of ['{"keep":[1],"text":"改"}', '{"keep":[2],"keep":[]}', '{}', '{"keep":null}', '{"keep":{"1":true}}',
    '{"keep":[1,3]}', '{"keep":[1,1]}', '{"keep":[0]}', '{"keep":[-1]}', '{"keep":["1"]}', '{"keep":[1.1]}', '内容{"keep":[]}', '{"keep":[1e0]}']) {
    assert.equal(reviewedFacts(bad, facts), null, bad);
  }
});
test('独立模型只见已选事实、最近话题、匿名出处和自述，保留原文，账本相符且缓存不重审', async () => {
  const f = fixture();
  const out = await f.run();
  assert.equal(out.calls, 3);
  assert.equal(f.calls.length, 3);
  assert.equal(out.quality.status, 'drop');
  assert.equal(out.quality.before, 3);
  assert.equal(out.quality.after, 1);
  const gate = f.calls[2];
  assert.equal(gate.body.model, f.calls[0].body.model);
  assert.ok(gate.body.max_tokens <= 48);
  assert.match(gate.user, /上周换水性/);
  assert.doesNotMatch(gate.user, /11111111|22222222|33333333|12345678|old-id|@示例|遮盖带/);
  const facts = JSON.parse(gate.user).事实;
  assert.deepEqual(new Set(facts.map(x => x.来源)), new Set(['本群', '其他群', '私聊']));
  assert.equal(facts.find(x => x.来源 === '私聊').人物, '她自己');
  assert.equal(out.facts[0].text, facts[0].内容);
  assert.equal(out.tokens, 330);
  assert.equal(out.quality.tokens, 110);
  assert.equal(f.ledger().prefetch.tokens, out.tokens);
  assert.equal(f.ledger().prefetch.calls, out.calls);
  assert.deepEqual(f.logs()[0].quality, out.quality);
  assert.equal((await f.run()).cached, true);
  assert.equal(f.calls.length, 3);
});
test('全删时不补位，不抹掉账本，负缓存生效，空筛不发三次', async () => {
  const f = fixture({ reply: () => response('{"keep":[]}') });
  const r = await f.run();
  assert.equal(r.skipped, 'quality_gate');
  assert.equal(r.block, '');
  assert.equal(r.quality.after, 0);
  assert.equal(f.ledger().prefetch.calls, 3);
  assert.equal(f.logs().length, 1);
  assert.equal(f.logs()[0].quality.status, 'drop');
  assert.equal(f.logs()[0].tokens, 330);
  assert.equal((await f.run()).cached, true);
  assert.equal(f.calls.length, 3);
  const empty = fixture({ noPick: true });
  assert.equal((await empty.run()).block, '');
  assert.equal(empty.calls.length, 2);
});
test('开关、目的、剩余时间、单项及总预算不足均保留', async () => {
  for (const [status, options, over] of [
    ['off', { cfg: { qualityGate: false } }], ['purpose', {}, { reason: 'purpose', purpose: { evidence: '蓝底漆' } }],
    ['time', { elapsed: 6401 }], ['budget', { cfg: { prefetchTokenCap: 300 } }],
    ['budget', { cfg: { dailyTokenCap: 300 } }], ['budget', { cfg: { dailyTokenCap: 0, prefetchTokenCap: 0 } }],
  ]) {
    const f = fixture(options);
    const r = await f.run(over);
    assert.equal(r.quality?.status, status);
    assert.ok(r.block);
    assert.equal(f.calls.length, 2);
    assert.equal(f.logs()[0].quality.status, status);
  }
});
test('格式、截断、收费空串、网络和无效模型均保留，不发起降级重试', async () => {
  const base = await fixture({cfg:{qualityGate:false}}).run();
  for (const [status, reply, calls] of [
    ['invalid', () => response('{"keep":[1,99]}'), 3], ['invalid', () => response('{"keep":[]}', 'length'), 3],
    ['unavailable', () => response(''), 3], ['unavailable', () => { throw Error('offline'); }, 2],
    ['unavailable', () => ({ ok: false, status: 404, text: async () => 'model not found' }), 2],
  ]) {
    const f = fixture({ reply });
    const r = await f.run();
    assert.deepEqual(r.facts, base.facts);
    assert.equal(r.block, base.block);
    assert.equal(r.quality.status, status);
    assert.equal(f.calls.length, 3);
    assert.equal(f.ledger().prefetch.calls, calls);
    assert.equal(r.calls, calls);
  }
});
test('读取响应正文卡住仍能取消，不丢原选', async () => {
  let cancelled = false;
  const f = fixture({ cfg: { prefetchTotalTimeoutMs: 1600 }, reply: signal => ({
    ok: true, status: 200,
    async json() { return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({}), 2400);
      signal.addEventListener('abort', () => { cancelled = true; clearTimeout(timer); reject(Error('aborted')); }, { once: true });
    }); },
  }) });
  const r = await f.run();
  assert.equal(r.quality?.status, 'timeout');
  assert.equal(cancelled, true);
  assert.ok(r.block);
  assert.equal(f.calls.length, 3);
  assert.equal(f.ledger().prefetch.calls, 2);
});
test('另一会话在途时优先正常筛选，不再并发二审', async () => {
  const waiting = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const f = fixture({ reply: async () => { entered.resolve(); await waiting.promise; return response('{"keep":[]}'); } });
  const first = f.run();
  await entered.promise;
  const other = await f.run({ key: 'group:44444444' });
  assert.equal(other.quality.status, 'busy');
  assert.ok(other.block);
  waiting.resolve();
  assert.equal((await first).quality.status, 'drop');
  assert.equal(f.calls.length, 5);
  assert.equal(f.ledger().prefetch.calls, 5);
});

test('四天材料只给最近八段，日内未来行和未来文件都不入选，保留眼前话题', async () => {
  const f=fixture();
  const stamp=at=>{ const t=new Date(at); return [t.getFullYear(),String(t.getMonth()+1).padStart(2,'0'),String(t.getDate()).padStart(2,'0')].join('-'); };
  const hour=new Date(NOW).getHours();
  for (const sub of ['room','diary']) {
    const folder=path.join(f.stateDir,sub);
    fs.mkdirSync(folder,{recursive:true});
    for(let d=3;d>=0;d--) {
      const at=NOW-86400000*d;
      const file=path.join(folder,stamp(at)+'.md');
      const body=[1,2,3].map(i=>'素材'+d+'号'+sub+i);
      if (!d&&hour<23) body.push(String(hour+1)+':00 未来时段');
      fs.writeFileSync(file,body.join('\n'));
      const mt=new Date(!d&&sub==='room'?NOW+86400000:at-60000);
      fs.utimesSync(file,mt,mt);
    }
  }
  await f.run();
  const prompt=f.calls[0].user;
  assert.equal((prompt.match(/素材/g)||[]).length,8);
  assert.match(prompt,/素材0号diary3/);
  assert.doesNotMatch(prompt,/素材0号room|素材[23]号|未来时段/);
  assert(prompt.indexOf('素材1号diary3')<prompt.indexOf('素材0号diary1'));
  assert.match(prompt,/蓝底漆/);
  assert.match(f.calls[1].user,/蓝底漆/);
  assert.doesNotMatch(f.calls[1].user,/素材0号/);
  const log=f.logs()[0];
  assert.equal(log.facts[0].relation,'same');
  assert.match(log.facts[0].reference,/^[0-9a-f]{20}$/);
  assert(!JSON.stringify(log).includes('local-id'));
});

const tip = {
  ...record('tip', '蓝底漆先在流道试喷，只适用于已完全干燥的同材质样件', 'group:33333333', 8),
  groupId: '33333333', statusSource: 'transcript', sensitive: false, status: 'checked',
};
const methodTest = (changes={}, opts={}) => fixture({ rows:[{...tip,...changes}], kind:'method', ...opts });
const request = {reason:'reply', recentMessages:[{who:'群友',text:'同材质样件已经干透，蓝底漆要怎么测试'}]};
test('异群同条件方法通过原有二审，整句交接，不转述来源，不缓存到下一题', async () => {
  for(const src of [{}, {originKind:'public',conversationKey:'',groupId:'',sourceId:'reference'}]){
    const f=methodTest(src);
    const out=await f.run(request);
    assert.equal(out.quality?.status,'keep',JSON.stringify(out));
    assert.match(f.calls[1].sys,/适用条件/);
    assert.match(f.calls[1].user,/可核方法/);
    assert.equal(JSON.parse(f.calls[2].user).事实[0].方法,true);
    assert.match(f.calls[2].sys,/限制/);
    assert.ok(out.block.includes('[方法参考，需核实条件] '+tip.text));
    assert.doesNotMatch(out.block,/33333333|示例/);
    assert.equal((await f.run(request)).block,'');
    assert.equal(f.calls.length,3);
    assert.equal(f.logs()[0].facts[0].kind,'method');
  }
});
test('方法需原文完整、来源可核且二审明确批准，隐私和限制优先', async () => {
  for (const change of [
    {private:true},{sensitive:true},{originKind:'unknown'},{originKind:'mixed'},
    {source:'unknown'},{scope:'private'},{source:''},{text:tip.text+'@群友'},
    {originKind:'private'},{groupId:'diff'},{conversationKey:privateKey},{status:'superseded'},
    {isSelf:true},{supersededBy:'new'},{conflictWith:['x']},{status:'unconfirmed'},
    {text:tip.text+'…'},{text:tip.text+'还要注意'.repeat(12)+'但不能喷在透明件上'},
  ]) assert.equal((await methodTest(change).run(request)).block,'',JSON.stringify(change));
  for(const opts of [{cfg:{qualityGate:false}},{cfg:{maxChars:40}}, {reply:()=>response('{"keep":[]}')},
    {reply:()=>response('invalid')},{elapsed:6401}])
    assert.equal((await methodTest({},opts).run(request)).block,'');
});
