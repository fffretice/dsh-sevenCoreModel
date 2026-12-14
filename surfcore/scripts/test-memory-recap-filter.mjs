// 2026-12-02（PM3 fix9）：记忆卡「最近回顾」去自省循环——离线单测。
//
// 背景：12-02 内容审计发现 memory-card-prompt-qq.md 的「最近回顾」里反复出现
// 「她说「对不起，是我……以后……」」这类被批评后的自我检讨/道歉/保证。每轮注入 →
// 照着演 → 又被记下来 → 再注入，是「鱼味」的燃料。
//
// 本测试覆盖 src/memory-card.js 里新增的确定性过滤：
//   ① 自省/道歉/承诺句被滤掉，事实句（管理员说/群友说/她做过）保留；
//   ② 整条都是自省的记录整条不渲染；
//   ③ 同一主题 7 天内只留最近一条，超出 7 天不合并；
//   ④ 只作用于注入视图，完整卡（管理端）保留原始记录。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DAY_MS, addMemoryRecord, createEmptyCard, filterRecapDigest, normalizeMemoryCardConfig,
  recapThemesOf, renderMemoryCard, stripRecapSelfReview,
} from '../src/memory-card.js';

const NOW = Date.parse('2026-12-02T12:00:00+08:00');
const CFG = normalizeMemoryCardConfig({ maxChars: 4000, injectMaxChars: { qq: 3000, bili: 700 } });

/** 往合成卡里塞一条「最近回顾」digest 记录（和 bridge 写进来的形状一致）。 */
function addRecap(card, text, { title = '最近回顾 · 私聊', createdAt = NOW, tags = ['manual', '回顾', '事件'] } = {}) {
  return addMemoryRecord(card, {
    source: 'manual',
    sourceId: `digest:${createdAt}:${text.slice(0, 20)}`,
    text,
    title,
    tags,
    conversationKey: 'private:1000000001',
    originKind: 'private',
    manualImportance: 60,
    createdAt,
    lastSeenAt: createdAt,
    status: 'checked',
  }, CFG, NOW);
}

test('stripRecapSelfReview：只删她自己的自省/道歉/承诺段，事实段保留', () => {
  const text = '2026-12-01~2026-12-02 私聊：管理员说「以后我教你的东西需要联想抽象并且通用化」；'
    + '她说「对不起，是我顶得太硬了。不是要跟你对着干」；她做过「发了一条语音：晚安呀，别弄太晚」。';
  const out = stripRecapSelfReview(text);
  assert.match(out, /管理员说「以后我教你的东西需要联想抽象并且通用化」/, '管理员的事实句应保留');
  assert.match(out, /她做过「发了一条语音：晚安呀，别弄太晚」/, '她做过的事应保留');
  assert.doesNotMatch(out, /对不起/, '道歉句应被滤掉');
  assert.doesNotMatch(out, /顶得太硬/, '自我检讨应被滤掉');

  // 纯事实：原样返回
  const fact = '2026-11-25~2026-11-26 私聊：管理员说「这个肚脐确实，做得和皮炎一样」；群友B说「算下来我真是喜欢各种女主角而已」。';
  assert.equal(stripRecapSelfReview(fact), fact);

  // 承诺句（以后/下次一定）整段丢掉
  const promise = '2026-11-28~2026-11-29 私聊：她说「好，以后没看画面就当没看过，不拿简介和评论当看过了」。';
  assert.equal(stripRecapSelfReview(promise), '');

  // 整条都是自省 → 空
  assert.equal(stripRecapSelfReview('她说「对不起，是我错了，以后不拿猜的当事实」'), '');
});

test('recapThemesOf：主题识别（道歉/翻记忆/看画面/认脸/鱼味/应太快）', () => {
  assert.deepEqual(recapThemesOf('管理员说「对不起，是我错了」'), ['道歉/自我检讨']);
  assert.deepEqual(recapThemesOf('管理员说「你查一下记忆，问过我多少次了」'), ['翻记忆']);
  assert.deepEqual(recapThemesOf('管理员说「那也不可以只看文字，只看简介和评论」'), ['看画面']);
  assert.deepEqual(recapThemesOf('管理员说「名字天天见，脸没记住」'), ['认脸/认图']);
  assert.deepEqual(recapThemesOf('管理员说「你今天说的话都鱼味特别重」'), ['鱼味']);
  assert.deepEqual(recapThemesOf('管理员说「你应得太快了，有求必应」'), ['应太快/推脱']);
});

test('filterRecapDigest：自省句被滤、事实句保留、整条自省整条丢', () => {
  const card = createEmptyCard(NOW);
  const selfReview = addRecap(card,
    '2026-12-01~2026-12-02 私聊：管理员说「以后我教你的东西需要联想抽象并且通用化」；她说「对不起，是我顶得太硬了，以后不顶嘴了」。');
  const pureSelfReview = addRecap(card,
    '2026-12-01~2026-12-02 私聊：她说「对不起，是我错了，我以后一定先翻记忆」。', { createdAt: NOW - 2 * DAY_MS });
  assert.ok(selfReview.added && pureSelfReview.added, '夹具记录应写入成功');

  const prompt = renderMemoryCard(card, { config: CFG, platform: 'qq', maxChars: 3000, now: NOW });
  assert.match(prompt, /管理员说「以后我教你的东西需要联想抽象并且通用化」/, '事实句应保留');
  assert.doesNotMatch(prompt, /对不起/, '道歉句不应进注入');
  assert.doesNotMatch(prompt, /我以后一定先翻记忆/, '整条自省的记录不应进注入');

  // 完整卡/管理端保留原始记录（和 superseded、统计句同口径）
  const full = renderMemoryCard(card, { config: CFG, full: true, now: NOW });
  assert.match(full, /对不起/, '完整卡应保留原始记录');
});

test('filterRecapDigest：同主题 7 天内只留最近一条，超 7 天不合并', () => {
  const card = createEmptyCard(NOW);
  addRecap(card,
    '2026-12-01~2026-12-02 私聊：管理员说「你查一下记忆，问过我多少次了」，新的翻记忆事实。', { createdAt: NOW - 1 * DAY_MS });
  addRecap(card,
    '2026-11-30~2026-12-01 私聊：管理员说「你查一下记忆，问过我多少次了」，旧的翻记忆事实。', { createdAt: NOW - 3 * DAY_MS });
  addRecap(card,
    '2026-11-21~2026-11-22 私聊：管理员说「你查一下记忆，问过我多少次了」，十天前的翻记忆事实。', { createdAt: NOW - 10 * DAY_MS });

  const prompt = renderMemoryCard(card, { config: CFG, platform: 'qq', maxChars: 3000, now: NOW });
  assert.match(prompt, /新的翻记忆事实/, '最近的同主题事实保留');
  assert.doesNotMatch(prompt, /旧的翻记忆事实/, '7 天内同主题旧事实应被去重');
  assert.match(prompt, /十天前的翻记忆事实/, '超出 7 天的同主题事实不合并');

  // 直接测过滤函数：返回记录条数 2，且保留最近的那条
  const records = [
    { id: 'new', text: '管理员说「你查一下记忆，问过我多少次了」，新的翻记忆事实。', createdAt: new Date(NOW - 1 * DAY_MS).toISOString() },
    { id: 'old', text: '管理员说「你查一下记忆，问过我多少次了」，旧的翻记忆事实。', createdAt: new Date(NOW - 3 * DAY_MS).toISOString() },
    { id: 'ancient', text: '管理员说「你查一下记忆，问过我多少次了」，十天前的翻记忆事实。', createdAt: new Date(NOW - 10 * DAY_MS).toISOString() },
  ];
  const kept = filterRecapDigest(records, { now: NOW });
  assert.deepEqual(kept.map((r) => r.id), ['new', 'ancient']);
  assert.equal(kept[0].id, 'new', '同主题保留最近的');
});

test('filterRecapDigest：不改入参、不误伤普通 recordLine 路径', () => {
  const text = '管理员说「今日翻记忆」；她说「对不起，是我没记住」';
  const records = [{ id: 'x', text, createdAt: new Date(NOW).toISOString() }];
  const kept = filterRecapDigest(records, { now: NOW });
  assert.equal(records[0].text, text, '入参记录不应被改动');
  assert.notEqual(kept[0].text, text, '返回的是删过自省的新文本');
  assert.match(kept[0].text, /管理员说「今日翻记忆」/);
});

test('recordLine：被批评后的道歉/检讨回复不进注入视图，完整卡保留', () => {
  const card = createEmptyCard(NOW);
  addMemoryRecord(card, {
    source: 'qq-owner',
    text: '你一开始就开始答应了',
    botReply: '翻到了，是我应得太快——刻线插件，我现在去推掉，不拖着',
    isOwner: true,
    direct: true,
    private: true,
    conversationKey: 'private:1000000001',
    originKind: 'private',
    createdAt: NOW,
    lastSeenAt: NOW,
  }, CFG, NOW);
  const prompt = renderMemoryCard(card, { config: CFG, platform: 'qq', maxChars: 3000, now: NOW });
  assert.match(prompt, /你一开始就开始答应了/, '被批评的事实句保留');
  assert.doesNotMatch(prompt, /是我应得太快/, '自我检讨回复不进注入');
  const full = renderMemoryCard(card, { config: CFG, full: true, now: NOW });
  assert.match(full, /是我应得太快/, '完整卡保留原始回复');
});
