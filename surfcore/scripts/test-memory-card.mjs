// 记忆卡（src/memory-card.js）的离线单测。
// 覆盖：重要度评分 / 主人锚点 / QQ inbox / B站摄取 / 清晰度衰减 / 压缩 / 容量告警 / 隐私边界。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DAY_MS, INITIAL_WINDOW_DAYS, addMemoryRecord, appendMemoryInboxEvent, applyDailyDecay,
  archiveDecayedToFull, clearFirstMeeting, compactMemoryCard, createEmptyCard, designateFirstMeeting,
  fullMemoryCardStatus, ingestBiliEntries, ingestInboxLines, initialProbabilityForOffset, loadMemoryCard,
  maintainMemoryCard, memoryCardStatus, mergeMemories, normalizeMemoryCardConfig, readAllFullRecords,
  recallFullMemory, redactForMemory, refreshInitialState, renderFullMemoryCard, renderMemoryCard,
  resolveMemoryCardPaths, scoreMemory, shouldNotifyOwner, targetClarity,
  NORMALIZE_RECORDS_SAFETY_CAP, INBOX_SEEN_KEEP,
  originKindOf, canEnterGroupView, isRecapStatLine,
  isNoteRecord, normalizeRecordStatus, extractQuotes, addManualMemory,
  selfTitleOf, normalizeSelfRecord, migrateFullArchiveSelfSpeaker, migrateMemoryRecords,
} from '../src/memory-card.js';
// 2026-11-29（P1 记忆卡 self 标注）：她自己的显示名/徽标口径。
import {
  SELF_SPEAKER_LABEL, attributionBadge, displaySpeakerOf, annotateRecallItem,
} from '../src/memory-attribution.js';
// 2026-12-14（task-9）：主题层回顾笔记过滤 + 群视角读/搜过滤。
import {
  rebuildTopics, resolveTopicPaths, readTopic, searchTopics, readTopicIndex, listTopics, isRecapRecord,
} from '../src/memory-topics.js';

const temps = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-card-test-'));
  temps.push(dir);
  return dir;
}
after(() => {
  for (const dir of temps) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

const NOW = Date.parse('2026-10-22T12:00:00+08:00');
const CFG = normalizeMemoryCardConfig({ maxChars: 4000, injectMaxChars: { qq: 900, bili: 700 } });

test('重要度：和主人的情绪互动最重，第一次见面是永久锚点', () => {
  const first = scoreMemory({
    text: '主人第一次对wo说：以后就是一家人了，最喜欢角色',
    isOwner: true, isPrivate: true, direct: true, isFirst: true,
  });
  assert.equal(first.importance, 100);
  assert.equal(first.pinned, true);
  assert.equal(first.kind, 'first');
  assert.ok(first.reasons.some((r) => r.includes('主人')));
  assert.ok(first.reasons.some((r) => r.includes('情绪')));

  const ownerEmotion = scoreMemory({
    text: '主人说今天有点难过，想抱抱角色',
    isOwner: true, isPrivate: true, direct: true,
  });
  const ownerCasual = scoreMemory({
    text: '主人：在吗，帮我看看这个报错',
    isOwner: true, isPrivate: true, direct: true,
  });
  const groupChatter = scoreMemory({
    text: '哈哈哈这个视频好好笑',
    isOwner: false, isPrivate: false, direct: false,
  });
  assert.ok(ownerEmotion.importance > ownerCasual.importance);
  assert.ok(ownerCasual.importance > groupChatter.importance);
  assert.ok(ownerEmotion.importance >= CFG.minOwnerImportance);
});

test('QQ inbox：投递一次就入库；重复不重复占容量；第一句主人消息被钉成锚点', () => {
  const card = createEmptyCard(NOW);
  const lines = [
    JSON.stringify({ at: '2026-10-20T10:00:00+08:00', kind: 'group', sender: '群友甲', senderId: '1000000010', text: '角色在吗', isOwner: false, direct: true }),
    JSON.stringify({ at: '2026-10-20T10:01:00+08:00', kind: 'private', sender: '主人', senderId: '10001', text: '角色，今天过得怎么样呀', isOwner: true, private: true, direct: true }),
    // 同一句话隔天重复：不重复占容量（同一段 2 天窗口内按文本去重）
    JSON.stringify({ at: '2026-10-21T10:01:00+08:00', kind: 'private', sender: '主人', senderId: '10001', text: '角色，今天过得怎么样呀', isOwner: true, private: true, direct: true }),
    JSON.stringify({ at: '2026-10-21T23:00:00+08:00', kind: 'private', sender: '主人', senderId: '10001', text: '晚安，角色', isOwner: true, private: true, direct: true }),
  ];
  const result = ingestInboxLines(card, lines, CFG, NOW);
  assert.equal(result.added, 3);
  const owners = card.records.filter((r) => r.tags.includes('owner'));
  assert.equal(owners.length, 2);
  const anchor = card.records.find((r) => r.pinned);
  assert.ok(anchor);
  assert.equal(anchor.kind, 'first');
  assert.equal(anchor.importance, 100);
  assert.equal(anchor.text, '角色，今天过得怎么样呀');
  // 再投一次同样的行 → inboxSeen 去重
  const again = ingestInboxLines(card, lines, CFG, NOW);
  assert.equal(again.added, 0);
});

test('B站摄取出模块，且 sourceId 去重；时政/八卦只留在本地不进提示词', () => {
  const card = createEmptyCard(NOW);
  const entries = [
    { id: 'bv:BV1aaa', type: 'video', title: '测试节目学黑话', text: '有趣', reason: 'AI 运营号自己学黑话，诚实又好笑', score: 14, favorite: false, at: '2026-10-21T20:00:00+08:00' },
    { id: 'bv:BV1bbb', type: 'dynamic', title: '午mer', text: '今天看到一条很好笑的二创', score: 12, favorite: true, at: '2026-10-22T09:00:00+08:00' },
    { id: 'bv:BV1ccc', type: 'video', title: '某国大选新闻', text: '时政', reason: '新闻', score: 3, at: '2026-10-22T08:00:00+08:00' },
  ];
  const result = ingestBiliEntries(card, entries, CFG, NOW);
  assert.equal(result.added, 3);
  assert.equal(card.records.filter((r) => r.platform === 'bili').length, 3);
  const again = ingestBiliEntries(card, entries, CFG, NOW);
  assert.equal(again.added, 0);
  const biliPrompt = renderMemoryCard(card, { config: CFG, platform: 'bili', maxChars: 2000, now: NOW });
  assert.match(biliPrompt, /测试节目学黑话/);
  assert.doesNotMatch(biliPrompt, /某国大选新闻/);
  const full = renderMemoryCard(card, { config: CFG, full: true, now: NOW + 10 * DAY_MS });
  assert.match(full, /B站（冲浪）/);
});

test('隐私：QQ 私事默认不进 B站 提示词；密钥/手机号在入库前被隐藏', () => {
  const card = createEmptyCard(NOW);
  ingestInboxLines(card, [
    JSON.stringify({
      at: '2026-10-22T10:00:00+08:00', kind: 'private', sender: '主人', senderId: '10001',
      text: '这个 token=sk-abcdefghijklmnop 和手机 13800138000 别发出去；今天想你了', isOwner: true, private: true, direct: true,
    }),
  ], CFG, NOW);
  const owner = card.records.find((r) => r.tags.includes('owner'));
  assert.ok(owner);
  assert.doesNotMatch(owner.text, /sk-abcdefghijklmnop/);
  assert.doesNotMatch(owner.text, /13800138000/);
  assert.match(owner.text, /\[已隐藏\]|\[手机号已隐藏\]/);
  const biliPrompt = renderMemoryCard(card, { config: CFG, platform: 'bili', maxChars: 2000, now: NOW });
  assert.doesNotMatch(biliPrompt, /今天想你了/);
  const qqPrompt = renderMemoryCard(card, { config: CFG, platform: 'qq', maxChars: 2000, now: NOW });
  assert.match(qqPrompt, /今天想你了/);
});

test('遗忘：不重要的一天降一档，最后彻底忘掉；主人重要记忆和锚点不动', () => {
  const card = createEmptyCard(NOW - 90 * DAY_MS);
  const oldUnimportant = addMemoryRecord(card, {
    source: 'bili-video', sourceId: 'bili:old', text: '看过一个很普通的视频，没什么特别的',
    title: '很普通的视频', score: 2, scope: 'bili', platform: 'bili',
    createdAt: NOW - 80 * DAY_MS, lastSeenAt: NOW - 80 * DAY_MS,
  }, CFG, NOW - 80 * DAY_MS).record;
  const oldImportant = addMemoryRecord(card, {
    source: 'qq-owner', data: '', text: '主人：不管以后怎么样，我都会陪着你，别难过',
    isOwner: true, isPrivate: true, direct: true,
    createdAt: NOW - 80 * DAY_MS, lastSeenAt: NOW - 80 * DAY_MS,
  }, CFG, NOW - 80 * DAY_MS).record;
  const anchor = addMemoryRecord(card, {
    source: 'qq-owner', text: '最早的一句话', isOwner: true, isPrivate: true, direct: true, isFirst: true,
    createdAt: NOW - 100 * DAY_MS, lastSeenAt: NOW - 100 * DAY_MS,
  }, CFG, NOW - 100 * DAY_MS).record;
  assert.ok(oldUnimportant && oldImportant && anchor);
  // 逐日推进 12 天（每次 force 都算一天）
  for (let i = 0; i < 12; i += 1) {
    applyDailyDecay(card, CFG, NOW + i * DAY_MS, { force: true });
  }
  assert.equal(card.records.some((r) => r.id === anchor.id), true);
  assert.equal(card.records.find((r) => r.id === anchor.id).clarity, 'vivid');
  const ownerNow = card.records.find((r) => r.id === oldImportant.id);
  assert.ok(ownerNow);
  assert.ok(['vivid', 'clear'].includes(ownerNow.clarity), `主人重要记忆不应模糊，实际 ${ownerNow.clarity}`);
  const unimportantNow = card.records.find((r) => r.id === oldUnimportant.id);
  assert.equal(unimportantNow, undefined, '80 天前的不重要记忆最终应该被忘掉');
  assert.ok(card.stats.forgotten >= 1);
});

test('清晰度目标：最近的事至少清楚；pinned 永远清晰', () => {
  const recent = { pinned: false, importance: 5, createdAt: new Date(NOW - 1 * DAY_MS).toISOString(), lastSeenAt: new Date(NOW - 1 * DAY_MS).toISOString(), recallCount: 0, tags: [], clarity: 'clear' };
  assert.equal(targetClarity(recent, CFG, NOW), 'clear');
  const pinned = { ...recent, pinned: true, importance: 1 };
  assert.equal(targetClarity(pinned, CFG, NOW), 'vivid');
});

test('压缩：容量回到目标内，且不会动置顶 / 主人重要记忆', () => {
  const card = createEmptyCard(NOW);
  for (let i = 0; i < 90; i += 1) {
    addMemoryRecord(card, {
      source: 'bili-video', sourceId: `bili:${i}`, text: `第 ${i} 个普通视频，记录一点没什么重要的内容，只是为了把容量撑大一点。`,
      title: `普通视频 ${i}`, score: 1, scope: 'bili', platform: 'bili',
      createdAt: NOW - (i + 1) * DAY_MS, lastSeenAt: NOW - (i + 1) * DAY_MS,
    }, CFG, NOW);
  }
  const anchor = addMemoryRecord(card, {
    source: 'qq-owner', text: '最早和主人说话，这件事永远记得', isOwner: true, isPrivate: true, direct: true, isFirst: true,
    createdAt: NOW - 100 * DAY_MS,
  }, CFG, NOW).record;
  const ownerImportant = addMemoryRecord(card, {
    source: 'qq-owner', text: '主人说最喜欢角色了，抱抱', isOwner: true, isPrivate: true, direct: true,
    createdAt: NOW - 90 * DAY_MS,
  }, CFG, NOW).record;
  const before = renderMemoryCard(card, { config: CFG, full: true, now: NOW }).length;
  assert.ok(before > CFG.maxChars, `前置条件：压缩前应超容量，实际 ${before}`);
  const steps = compactMemoryCard(card, CFG, { targetRatio: 0.8, now: NOW });
  assert.ok(steps > 0);
  const afterChars = renderMemoryCard(card, { config: CFG, full: true, now: NOW }).length;
  assert.ok(afterChars < before);
  assert.ok(card.records.some((r) => r.id === anchor.id && r.pinned && r.clarity === 'vivid'));
  const owner = card.records.find((r) => r.id === ownerImportant.id);
  assert.ok(owner, '主人重要记忆不能被压缩删掉');
  assert.ok(owner.importance >= CFG.minOwnerImportance);
});

test('容量告警：80 / 90 / 100% 三档 + 通知节流', () => {
  const card = createEmptyCard(NOW);
  for (let i = 0; i < 40; i += 1) {
    addMemoryRecord(card, {
      source: 'bili-video', sourceId: `cap:${i}`,
      text: `用来测容量的记忆 ${i}：这是一段长度中等的文字，让它占掉一部分容量，重复多次后就能跨过阈值。`,
      title: `容量测试 ${i}`, score: 1, scope: 'bili', platform: 'bili',
      createdAt: NOW - i * 60_000, lastSeenAt: NOW - i * 60_000,
    }, normalizeMemoryCardConfig({ maxChars: 3000 }), NOW);
  }
  const small = normalizeMemoryCardConfig({ maxChars: 3000 });
  const status = memoryCardStatus(card, small, NOW);
  assert.ok(status.percent >= 80, `实际 ${status.percent}%`);
  assert.ok(status.level >= 1);
  assert.equal(shouldNotifyOwner({ alerts: { lastNotified: {} } }, 1, NOW), true);
  assert.equal(shouldNotifyOwner({ alerts: { lastNotified: { 1: NOW - 60_000 } } }, 1, NOW), false);
});

test('渲染：QQ / B站 注入块都不超过各自 maxChars，且带“记忆卡”标识', () => {
  const card = createEmptyCard(NOW);
  for (let i = 0; i < 30; i += 1) {
    addMemoryRecord(card, {
      source: 'qq-owner', text: `主人和角色的第 ${i} 次聊天，说了一些很长很长的话，用来测试提示词裁剪是否生效。`,
      isOwner: true, isPrivate: true, direct: true,
      createdAt: NOW - i * DAY_MS, lastSeenAt: NOW - i * DAY_MS,
    }, CFG, NOW);
  }
  for (const platform of ['qq', 'bili']) {
    const max = platform === 'qq' ? 900 : 700;
    const text = renderMemoryCard(card, { config: CFG, platform, maxChars: max, now: NOW });
    assert.ok(text.length <= max, `${platform} 注入 ${text.length} > ${max}`);
  }
  assert.match(renderMemoryCard(card, { config: CFG, platform: 'qq', maxChars: 900, now: NOW }), /记忆卡/);
});

test('脱敏：共享 scope 隐藏 5-12 位数字，QQ scope 保留；链接/长串被去掉', () => {
  const qq = redactForMemory('QQ 10001 在群里说 https://example.com/x token=abcdef123456', { scope: 'qq' });
  assert.match(qq, /10001/);
  assert.doesNotMatch(qq, /https:\/\//);
  const shared = redactForMemory('QQ 10001 和 mid 20003', { scope: 'shared' });
  assert.doesNotMatch(shared, /10001|20003/);
});

test('inbox 文件：只追加脱敏后的 JSON 行', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  appendMemoryInboxEvent(paths, {
    at: NOW, kind: 'private', sender: '主人', senderId: '10001', isOwner: true, private: true,
    text: '密码是 hunter2，手机 13800138000', direct: true,
  });
  const lines = fs.readFileSync(paths.inbox, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const item = JSON.parse(lines[0]);
  assert.equal(item.isOwner, true);
  assert.doesNotMatch(item.text, /hunter2|13800138000/);
});

test('维护：写 4 份文件；第二次维护幂等（不重复摄取）', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const inboxLines = [JSON.stringify({ at: '2026-10-22T10:00:00+08:00', kind: 'private', sender: '主人', text: '今天也最喜欢角色了', isOwner: true, private: true, direct: true })];
  const biliEntries = [{ id: 'bv:keep', type: 'video', title: '一个视频', reason: '很好看', score: 15, at: '2026-10-21T20:00:00+08:00' }];
  const first = maintainMemoryCard({ paths, config: CFG, inboxLines, biliEntries, now: NOW });
  assert.equal(first.qq, 1);
  assert.equal(first.bili, 1);
  for (const file of [paths.json, paths.markdown, paths.promptQq, paths.promptBili]) {
    assert.equal(fs.existsSync(file), true, `缺少 ${file}`);
  }
  assert.ok(loadMemoryCard(paths));
  const second = maintainMemoryCard({ paths, config: CFG, inboxLines, biliEntries, now: NOW + 60_000 });
  assert.equal(second.qq, 0);
  assert.equal(second.bili, 0);
});

test('补跑：DSH 关了几天后，一次整理能按错过天数连续降档', () => {
  const card = createEmptyCard(NOW - 30 * DAY_MS);
  const record = addMemoryRecord(card, {
    source: 'bili-video', sourceId: 'bili:catchup', text: '一条不太重要的旧视频记录，用来测试补跑',
    title: '旧视频', score: 1, scope: 'bili', platform: 'bili',
    createdAt: NOW - 20 * DAY_MS, lastSeenAt: NOW - 20 * DAY_MS,
  }, CFG, NOW - 20 * DAY_MS).record;
  assert.ok(record);
  const before = record.clarity;
  applyDailyDecay(card, CFG, NOW, { force: true, steps: 4 });
  const after = card.records.find((item) => item.id === record.id);
  assert.ok(!after || ['fuzzy', 'trace'].includes(after.clarity), `补跑后应明显变模糊，实际 ${after?.clarity ?? '已遗忘'}（之前 ${before}）`);
});

test('全量卡：衰减卡遗忘后，JSONL 仍保留完整正文且永远清晰', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const card = createEmptyCard(NOW - 30 * DAY_MS);
  const old = addMemoryRecord(card, {
    source: 'bili-video', sourceId: 'full:old', text: '这条记忆会被衰减卡忘掉，但全量卡必须保留：和老群友一起看过的冷门视频。',
    title: '冷门视频', score: 1, scope: 'bili', platform: 'bili',
    createdAt: NOW - 70 * DAY_MS, lastSeenAt: NOW - 70 * DAY_MS,
  }, CFG, NOW).record;
  assert.equal(archiveDecayedToFull(paths, card, CFG, NOW), 1);
  let fullRecords = readAllFullRecords(paths);
  assert.equal(fullRecords.length, 1);
  assert.equal(fullRecords[0].clarity, 'vivid');
  // 反复衰减直到衰减卡忘掉这条
  for (let i = 0; i < 10; i += 1) applyDailyDecay(card, CFG, NOW + i * DAY_MS, { force: true, steps: 1 });
  assert.equal(card.records.find((r) => r.id === old.id), undefined, '衰减卡应最终遗忘');
  fullRecords = readAllFullRecords(paths);
  assert.equal(fullRecords.find((r) => r.id === old.id)?.text.includes('冷门视频'), true);
  const fullText = renderFullMemoryCard(fullRecords, { now: NOW });
  assert.match(fullText, /冷门视频/);
  assert.match(fullText, /全量存档/);
  // 衰减卡的提示词不能再出现已忘内容
  assert.doesNotMatch(renderMemoryCard(card, { config: CFG, platform: 'qq', maxChars: 2000, now: NOW }), /冷门视频/);
  // 全量卡没有 prompt 注入文件
  assert.equal(Object.prototype.hasOwnProperty.call(paths, 'promptFull'), false);
});

test('全量卡：归档在衰减之前；补跑也不会漏档', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const oldAt = new Date(NOW - 90 * DAY_MS).toISOString();
  const result = maintainMemoryCard({
    paths,
    config: CFG,
    inboxLines: [JSON.stringify({ at: oldAt, kind: 'private', sender: '主人', isOwner: true, private: true, direct: true, text: '很久以前第一次说的话，不能被补跑忘掉' })],
    biliEntries: [{ id: 'bv:catch', type: 'video', title: '一条很老的视频', reason: '普通', score: 1, at: oldAt }],
    now: NOW,
    forceDecay: false,
    fullPaths: paths,
    fullConfig: CFG,
  });
  assert.ok(result.full);
  assert.ok(result.full.added >= 2);
  assert.equal(readAllFullRecords(paths).length >= 2, true);
  assert.equal(loadMemoryCard(paths).records.length >= 2, true);
  // 衰减卡里的记录已被标记 fullArchivedAt，二次维护不重复追加
  const again = maintainMemoryCard({ paths, config: CFG, now: NOW + 60_000, fullPaths: paths, fullConfig: CFG });
  assert.equal(again.full.added, 0);
});

test('全量卡：按关键词召回，容量按 JSONL 字节数算', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const card = createEmptyCard(NOW);
  addMemoryRecord(card, {
    source: 'qq-owner', text: '主人说：第一次见到你的时候，你还在 B站 刷视频', isOwner: true, isPrivate: true, direct: true,
    createdAt: NOW - 2 * DAY_MS,
  }, CFG, NOW);
  addMemoryRecord(card, {
    source: 'bili-video', sourceId: 'bili:recall', text: '在 B站 看了《测试节目学黑话》，很好笑', title: '测试节目学黑话', score: 12, scope: 'bili', platform: 'bili',
    createdAt: NOW - DAY_MS,
  }, CFG, NOW);
  assert.equal(archiveDecayedToFull(paths, card, CFG, NOW), 2);
  const owner = recallFullMemory(paths, '第一次', { limit: 5 });
  assert.ok(owner.length >= 1);
  assert.match(owner[0].text, /第一次见到你/);
  const bili = recallFullMemory(paths, '测试节目', { limit: 5 });
  assert.ok(bili.length >= 1);
  assert.match(bili[0].text, /测试节目/);
  const status = fullMemoryCardStatus(paths, normalizeMemoryCardConfig({ fullMaxBytes: 10 * 1024 * 1024 }), NOW);
  assert.equal(status.records, 2);
  assert.ok(status.bytes > 0);
  assert.equal(status.level, 0);
  assert.equal(status.unlimited, false);
  const unlimited = fullMemoryCardStatus(paths, normalizeMemoryCardConfig({ fullMaxBytes: 0 }), NOW);
  assert.equal(unlimited.unlimited, true);
  assert.equal(unlimited.percent, 0);
});

const FIRST_CONTACT_AT = NOW - 60 * DAY_MS;
function addOwnerRecord(card, offsetDays, text) {
  const at = FIRST_CONTACT_AT + offsetDays * DAY_MS;
  return addMemoryRecord(card, {
    source: 'qq-owner',
    text,
    isOwner: true,
    isPrivate: true,
    direct: true,
    createdAt: at,
    lastSeenAt: at,
  }, CFG, NOW).record;
}

test('最初：仅主人互动，前10/中10/后10/30天后概率递减', () => {
  assert.equal(INITIAL_WINDOW_DAYS, 30);
  assert.equal(initialProbabilityForOffset(0), 0.9);
  assert.equal(initialProbabilityForOffset(9), 0.9);
  assert.equal(initialProbabilityForOffset(10), 0.55);
  assert.equal(initialProbabilityForOffset(19), 0.55);
  assert.equal(initialProbabilityForOffset(20), 0.3);
  assert.equal(initialProbabilityForOffset(29), 0.3);
  assert.equal(initialProbabilityForOffset(30), 0.03);
  assert.equal(initialProbabilityForOffset(365), 0.03);

  const card = createEmptyCard(NOW - 60 * DAY_MS);
  const day0 = addOwnerRecord(card, 0, '第一次和主人说话');
  const day5 = addOwnerRecord(card, 5, '和主人聊了喜欢的东西');
  const day15 = addOwnerRecord(card, 15, '主人说今天有点累');
  const day25 = addOwnerRecord(card, 25, '和主人约好周末看电影');
  const day40 = addOwnerRecord(card, 40, '很久以后又一次聊天');
  const bili = addMemoryRecord(card, {
    source: 'bili-video', sourceId: 'bili:not-owner', text: '在 B 站看了一个视频', title: '视频',
    score: 5, scope: 'bili', platform: 'bili', createdAt: NOW - 2 * DAY_MS, lastSeenAt: NOW - 2 * DAY_MS,
  }, CFG, NOW).record;
  card.meta.firstOwnerAt = day0.createdAt;
  refreshInitialState(card);

  assert.equal(day0.firstMet, true, '最早的主人互动自动成为初次相遇');
  assert.equal(day0.initialTier, 'first-meet');
  assert.equal(day0.initialProbability, 1);
  assert.equal(day5.initialTier, 'first10');
  assert.equal(day5.initialProbability, 0.9);
  assert.equal(day15.initialTier, 'mid10');
  assert.equal(day15.initialProbability, 0.55);
  assert.equal(day25.initialTier, 'late10');
  assert.equal(day25.initialProbability, 0.3);
  assert.equal(day40.initialTier, 'after');
  assert.equal(day40.initialProbability, 0.03);
  // 非主人互动永远不参与「最初」
  assert.equal(bili.isInitial, false);
  assert.equal(bili.initialTier, '');
});

test('初次相遇：可单条指定、也可多条合并为一个事件；可恢复自动', () => {
  const card = createEmptyCard(NOW - 50 * DAY_MS);
  const a = addOwnerRecord(card, 0, '最早认识的那天');
  const b = addOwnerRecord(card, 3, '一起在群里聊到很晚');
  const c = addOwnerRecord(card, 8, '主人夸了我');
  refreshInitialState(card);
  assert.equal(a.firstMet, true, '默认自动取最早一条');

  const single = designateFirstMeeting(card, [b.id], { now: NOW });
  assert.equal(single.ok, true);
  assert.equal(b.firstMet, true);
  assert.equal(b.importance, 100);
  assert.equal(b.pinned, true);
  assert.equal(card.meta.firstMetSource, 'manual');
  assert.equal(card.meta.firstMetEventId, b.id);
  assert.equal(a.firstMet, false, '改指定后旧的最早一条不再是初次相遇');

  const cleared = clearFirstMeeting(card);
  assert.equal(cleared.ok, true);
  assert.equal(card.meta.firstMetSource, 'auto');
  assert.equal(a.firstMet, true, '恢复自动后回到最早一条');

  const merged = designateFirstMeeting(card, [a.id, b.id, c.id], { now: NOW });
  assert.equal(merged.ok, true);
  assert.equal(merged.merged, 3);
  assert.equal(card.records.length, 1, '三条原始互动合并成一个事件');
  const event = card.records[0];
  assert.equal(event.firstMet, true);
  assert.equal(event.kind, 'firstMeet');
  assert.equal(event.pinned, true);
  assert.equal(event.mergedFrom.length, 3);
  assert.match(event.text, /最早认识的那天/);
  assert.match(event.text, /一起在群里聊到很晚/);
  assert.equal(card.meta.firstMetRecordIds.length, 3);
  assert.equal(card.meta.firstMetEventId, event.id);
});

test('最初：渲染独立分区，且不会被彻底遗忘', () => {
  const card = createEmptyCard(NOW - 40 * DAY_MS);
  const first = addOwnerRecord(card, 0, '初次见面');
  const early = addOwnerRecord(card, 5, '最初那几天常聊天');
  refreshInitialState(card);
  early.isInitial = true;
  early.tags = [...new Set([...early.tags, 'initial'])];
  const text = renderMemoryCard(card, { config: CFG, full: true, now: NOW });
  assert.match(text, /## 初次相遇/);
  assert.match(text, /## 最初的日子/);
  assert.match(text, /初次见面/);
  assert.match(text, /最初那几天常聊天/);

  const oldInitial = {
    ...early,
    pinned: false,
    importance: 10,
    createdAt: new Date(NOW - 200 * DAY_MS).toISOString(),
    lastSeenAt: new Date(NOW - 200 * DAY_MS).toISOString(),
    isInitial: true,
    clarity: 'clear',
  };
  assert.equal(targetClarity(oldInitial, CFG, NOW), 'clear', '最初记忆最差保持清楚，不会遗忘');
  assert.equal(first.firstMet, true);
});

test('合并事件：任意多条记忆可合并为一个，默认置顶，不改变初次相遇', () => {
  const card = createEmptyCard(NOW - 40 * DAY_MS);
  const owner = addOwnerRecord(card, 0, '最初的主人互动');
  const b1 = addMemoryRecord(card, {
    source: 'bili-video', sourceId: 'merge:b1', text: '在 B 站看了《测试节目》', title: '测试节目',
    score: 10, scope: 'bili', platform: 'bili', createdAt: NOW - 10 * DAY_MS, lastSeenAt: NOW - 10 * DAY_MS,
  }, CFG, NOW).record;
  const b2 = addMemoryRecord(card, {
    source: 'bili-video', sourceId: 'merge:b2', text: '在 B 站看了《猫猫》', title: '猫猫',
    score: 8, scope: 'bili', platform: 'bili', createdAt: NOW - 9 * DAY_MS, lastSeenAt: NOW - 9 * DAY_MS,
  }, CFG, NOW).record;
  refreshInitialState(card);
  const firstBefore = card.meta.firstMetEventId;

  const merged = mergeMemories(card, [b1.id, b2.id], { title: '周末刷到的两个视频', pinned: true, now: NOW });
  assert.equal(merged.ok, true);
  assert.equal(merged.merged, 2);
  assert.equal(merged.removed, 2);
  assert.equal(card.records.length, 2, '两条原始 B站记忆替换为一个事件 + 保留主人记录');
  const event = card.records.find((record) => record.id === merged.event.id);
  assert.equal(event.title, '周末刷到的两个视频');
  assert.equal(event.pinned, true);
  assert.equal(event.tags.includes('merged'), true);
  assert.equal(event.scope, 'bili');
  assert.match(event.text, /测试节目/);
  assert.match(event.text, /猫猫/);
  assert.equal(card.meta.firstMetEventId, firstBefore, '合并普通记忆不应改变初次相遇');
  assert.equal(owner.firstMet, true);

  // 非主人 + 主人混合：scope 收紧为 QQ，且不自动继承 owner 标签
  const mixed = mergeMemories(card, [owner.id, event.id], { title: '混合事件', pinned: false, now: NOW });
  assert.equal(mixed.ok, false, '初次相遇记录不能合并');
  // 先恢复自动会重新把最早 owner 设成初次相遇，仍不能选；用普通 B站+手动记忆测试混合
  const manual = addMemoryRecord(card, {
    source: 'manual', text: '手动记的一条 QQ 事', title: 'QQ 手动', scope: 'qq', platform: 'qq',
    createdAt: NOW - 2 * DAY_MS, lastSeenAt: NOW - 2 * DAY_MS,
  }, CFG, NOW).record;
  const mixed2 = mergeMemories(card, [event.id, manual.id], { title: '混合', pinned: false, now: NOW });
  assert.equal(mixed2.ok, true);
  assert.equal(mixed2.event.scope, 'qq');
  assert.equal(mixed2.event.tags.includes('owner'), false, '混合事件不应继承 owner 标签');
  assert.equal(mixed2.event.pinned, false);
});

test('QQ 记忆包含她自己的发言：主人记录合并回复；没有对应主人时单独记 self', () => {
  const card = createEmptyCard(NOW - 10 * DAY_MS);
  const ownerLine = JSON.stringify({
    at: new Date(NOW - 5 * 60_000).toISOString(), kind: 'private', sender: '主人', senderId: '1',
    isOwner: true, private: true, direct: true, conversationKey: 'private:1', text: '今天有点想你了',
  });
  const selfLine = JSON.stringify({
    at: new Date(NOW - 4 * 60_000).toISOString(), kind: 'private', sender: '角色', senderId: '2',
    isSelf: true, private: true, conversationKey: 'private:1', text: 'wo也想你，抱抱',
  });
  const first = ingestInboxLines(card, [ownerLine, selfLine], CFG, NOW);
  assert.equal(first.added, 1, 'self 应并进主人记录，不新增第二条');
  const owner = card.records.find((record) => record.tags.includes('owner'));
  assert.ok(owner);
  assert.equal(owner.botReply, 'wo也想你，抱抱');
  assert.equal(owner.conversationKey, 'private:1');

  const selfOnly = ingestInboxLines(card, [JSON.stringify({
    at: new Date(NOW - 60_000).toISOString(), kind: 'group', sender: '角色', senderId: '2',
    isSelf: true, private: false, conversationKey: 'group:9', text: '这个视频好可爱呀',
  })], CFG, NOW);
  assert.equal(selfOnly.added, 1);
  const selfRecord = card.records.find((record) => record.isSelf);
  assert.ok(selfRecord);
  assert.equal(selfRecord.source, 'qq-self');
  assert.equal(selfRecord.scope, 'qq');
  const rendered = renderMemoryCard(card, { config: CFG, full: true, now: NOW });
  assert.match(rendered, /她回：wo也想你/);
  assert.match(rendered, /这个视频好可爱呀/);
});

test('配置收敛：坏值回默认/夹到安全范围，不产生 NaN', () => {
  const cfg = normalizeMemoryCardConfig({ maxChars: -1, recentDays: 'x', injectMaxChars: { qq: 0 }, dailyHour: 999 });
  assert.equal(cfg.maxChars, 0); // 非法值回默认「无上限」
  assert.equal(cfg.warnChars, 60000);
  assert.equal(cfg.recentDays, 7);
  assert.equal(cfg.injectMaxChars.qq, 400);
  assert.equal(cfg.dailyHour, 23);
  // 衰减卡字数：0 = 无上限；正数不设硬上限；只有警告值
  assert.equal(normalizeMemoryCardConfig({ maxChars: 5000 }).maxChars, 5000);
  assert.equal(normalizeMemoryCardConfig({ maxChars: 999999 }).maxChars, 999999);
  assert.equal(normalizeMemoryCardConfig({ maxChars: 0 }).maxChars, 0);
  assert.equal(normalizeMemoryCardConfig({ maxChars: 0, warnChars: 30000 }).warnChars, 30000);
  // 全量卡默认 10GB，0 = 不限制
  assert.equal(normalizeMemoryCardConfig({}).fullMaxBytes, 10 * 1024 ** 3);
  assert.equal(normalizeMemoryCardConfig({ fullMaxBytes: 0 }).fullMaxBytes, 0);
});

test('衰减卡无上限：以警告值为百分比，不自动压缩/删除', () => {
  const card = createEmptyCard();
  const cfg = normalizeMemoryCardConfig({ maxChars: 0, warnChars: 2000 });
  const status = memoryCardStatus(card, cfg, NOW);
  assert.equal(status.unlimited, true);
  assert.equal(status.maxChars, 0);
  assert.equal(status.warnChars, 2000);
  assert.equal(status.ratio, 0);
  assert.ok(status.percent >= 0);
  assert.match(renderMemoryCard(card, { config: cfg, full: true, now: NOW }), /上限不限（警告 2000 字）/);
});

test('桌宠对话：同一张记忆卡、platform/scope 独立，默认不进 B站 注入块', () => {
  const card = createEmptyCard(NOW);
  const t0 = NOW;
  const lines = [
    JSON.stringify({ at: new Date(t0).toISOString(), platform: 'pet', kind: 'private', sender: '主人', isOwner: true, private: true, direct: true, conversationKey: 'pet', text: '今天桌面上陪我一会儿好不好呀' }),
    JSON.stringify({ at: new Date(t0 + 30_000).toISOString(), platform: 'pet', kind: 'private', sender: '测试角色', isSelf: true, private: true, conversationKey: 'pet', text: 'hao呀，wo就在桌面上陪你 mer' }),
    JSON.stringify({ at: new Date(t0 + 60 * 60_000).toISOString(), platform: 'pet', kind: 'private', sender: '测试角色', isSelf: true, private: true, conversationKey: 'pet', text: '咪…突然想跟你说句话，今天有点想黏你' }),
  ];
  const res = ingestInboxLines(card, lines, CFG, t0 + 2 * 60 * 60_000);
  assert.equal(res.added, 2, '主人一条 + 主动搭话一条；她的回复并进主人记录');

  const owner = card.records.find((record) => record.source === 'pet-owner');
  assert.ok(owner, '应该有 pet-owner 记录');
  assert.equal(owner.platform, 'pet');
  assert.equal(owner.scope, 'pet');
  assert.match(owner.botReply, /陪你/);

  const self = card.records.find((record) => record.source === 'pet-self');
  assert.ok(self, '主动搭话应该单独记一条 pet-self');
  assert.equal(self.platform, 'pet');

  const cfg = normalizeMemoryCardConfig({ maxChars: 4000, injectMaxChars: { qq: 2000, bili: 1200 } });
  const qqPrompt = renderMemoryCard(card, { platform: 'qq', config: cfg, now: t0 + 3 * 60 * 60_000 });
  assert.match(qqPrompt, /桌宠（私下相处）/);
  assert.match(qqPrompt, /陪你/);
  const biliPrompt = renderMemoryCard(card, { platform: 'bili', config: cfg, now: t0 + 3 * 60 * 60_000 });
  assert.doesNotMatch(biliPrompt, /桌宠（私下相处）/, '桌宠私事默认不进 B站 注入块');
  const full = renderFullMemoryCard(card.records, { now: t0 + 3 * 60 * 60_000 });
  assert.match(full, /桌宠（私下相处）/);

  // inbox 追加也要带 platform，否则维护器会按 QQ 语义入库。
  const paths = resolveMemoryCardPaths(tempDir());
  assert.equal(appendMemoryInboxEvent(paths, { platform: 'pet', text: '桌宠 inbox 测试', isOwner: true, private: true, conversationKey: 'pet' }), true);
  const line = JSON.parse(fs.readFileSync(paths.inbox, 'utf8').trim());
  assert.equal(line.platform, 'pet');
});

test('桌宠记忆在提示词预算里不会被普通最近记忆挤掉', () => {
  const card = createEmptyCard(NOW);
  for (let i = 0; i < 30; i += 1) {
    addMemoryRecord(card, {
      source: 'qq-owner',
      text: `普通主人记忆第 ${i} 条：今天聊了很多工作上的事情，内容比较长，占预算，占预算。`,
      isOwner: true,
      isPrivate: true,
      direct: true,
      createdAt: NOW - i * 60_000,
      lastSeenAt: NOW - i * 60_000,
    }, CFG, NOW);
  }
  for (let i = 0; i < 20; i += 1) {
    addMemoryRecord(card, {
      source: 'qq-group',
      text: `群里的普通消息第 ${i} 条，也很长很长，用来把提示词预算占满。`,
      createdAt: NOW - i * 60_000,
      lastSeenAt: NOW - i * 60_000,
    }, CFG, NOW);
  }
  ingestInboxLines(card, [JSON.stringify({
    at: new Date(NOW).toISOString(), platform: 'pet', kind: 'private', sender: '主人',
    isOwner: true, private: true, direct: true, conversationKey: 'pet',
    text: '桌宠预算验证：这句话必须留在提示词里',
  })], CFG, NOW);
  const cfg = normalizeMemoryCardConfig({ maxChars: 0, injectMaxChars: { qq: 900, bili: 600 }, recentDays: 7 });
  const out = renderMemoryCard(card, { platform: 'qq', config: cfg, maxChars: 900, now: NOW + 60_000 });
  assert.match(out, /桌宠（私下相处）/, '桌宠小节必须出现在 QQ 注入块里');
  assert.match(out, /桌宠预算验证/, '预算紧张时也不能先砍掉桌宠记忆');
});

// ── 2026-11-08（记忆机制升级 P0）：两条防回归 ─────────────────────────────
// 历史 bug：normalizeCard 硬帽 2000（config 已 5000）+ inboxSeen 3000（读取窗口 4000），
// 导致老记录每 10 分钟被重新摄入、重归档，全量归档 96% 是重复行。
test('P0：loadMemoryCard 不再把卡砍回 2000（交给 config maxRecords）', () => {
  assert.equal(NORMALIZE_RECORDS_SAFETY_CAP, 20000);
  const paths = resolveMemoryCardPaths(tempDir());
  const raw = createEmptyCard(NOW);
  for (let i = 0; i < 2500; i += 1) {
    raw.records.push({
      id: `mem_p0_${i}`,
      source: 'qq-group',
      text: `第 ${i} 条旧记忆，用来验证 load 不再硬裁 2000。`,
      createdAt: new Date(NOW - i * 1000).toISOString(),
      lastSeenAt: new Date(NOW - i * 1000).toISOString(),
    });
  }
  fs.writeFileSync(paths.json, JSON.stringify(raw));
  const loaded = loadMemoryCard(paths);
  assert.equal(loaded.records.length, 2500, 'loadMemoryCard 不应再把 2500 条裁成 2000');
});

test('P0：inboxSeen 至少保留 5000 键（≥ 插件 4000 行读取窗口）', () => {
  assert.equal(INBOX_SEEN_KEEP, 5000);
  const card = createEmptyCard(NOW);
  // 模拟「已经看过 3000 行」的旧卡：新摄入一行后键集合必须继续增长（旧实现会卡在 3000）
  card.meta.inboxSeen = Array.from({ length: 3000 }, (_, i) => `seedkey${i}`);
  const line = {
    at: new Date(NOW).toISOString(),
    platform: 'qq', kind: 'group', sender: '群友', senderId: '42',
    conversationKey: 'group:456', private: false, direct: false,
    text: '这一行用于验证 inboxSeen 不再卡在 3000 键',
  };
  ingestInboxLines(card, [JSON.stringify(line)], CFG, NOW);
  assert.equal(card.meta.inboxSeen.length, 3001, 'inboxSeen 应该保留超过 3000 键（旧实现会砍回 3000）');
  const before = card.meta.inboxSeen.length;
  ingestInboxLines(card, [JSON.stringify(line)], CFG, NOW + 60_000);
  assert.equal(card.meta.inboxSeen.length, before, '已摄入过的行不应重复进 inboxSeen');
});

// ── 2026-11-08（task-12）：跨会话分视图 + 统计句清理 ─────────────────────
test('task-12：originKind 推断与群视图准入', () => {
  assert.equal(originKindOf({ conversationKey: 'private:123' }), 'private');
  assert.equal(originKindOf({ conversationKey: 'group:456' }), 'group');
  assert.equal(originKindOf({ private: true }), 'private');
  assert.equal(originKindOf({ groupId: '456' }), 'group');
  assert.equal(originKindOf({ platform: 'bili' }), 'public');
  assert.equal(originKindOf({}), 'unknown');
  assert.equal(originKindOf({ originKind: 'mixed', conversationKey: 'group:1' }), 'mixed');
  assert.equal(canEnterGroupView({ conversationKey: 'group:456' }), true);
  assert.equal(canEnterGroupView({ platform: 'bili' }), true);
  assert.equal(canEnterGroupView({ conversationKey: 'private:123' }), false);
  assert.equal(canEnterGroupView({}), false);
});

test('task-38（12-15 需求修正）：QQ 注入统一——群/私聊同一份，含私聊+所有群+桌宠+公开+旧记录并带出处；B站仍只公开', () => {
  const card = createEmptyCard(NOW);
  addMemoryRecord(card, {
    source: 'qq-owner', text: '私聊里说的卡池11/16，群友不懂', isOwner: true, isPrivate: true,
    direct: true, conversationKey: 'private:123', private: true, createdAt: NOW, lastSeenAt: NOW,
  }, CFG, NOW);
  addMemoryRecord(card, {
    source: 'qq-group', text: '群里聊的2027年新企划', speaker: '群友甲', conversationKey: 'group:456', groupId: '456',
    createdAt: NOW, lastSeenAt: NOW,
  }, CFG, NOW);
  addMemoryRecord(card, {
    source: 'qq-group', text: '没说话人的群聊记录', speaker: '', conversationKey: 'group:456', groupId: '456',
    createdAt: NOW, lastSeenAt: NOW,
  }, CFG, NOW);
  addMemoryRecord(card, {
    source: 'pet-owner', text: '桌宠里蹭了蹭', platform: 'pet', scope: 'pet', conversationKey: 'pet', speaker: '测试角色',
    createdAt: NOW, lastSeenAt: NOW,
  }, CFG, NOW);
  addMemoryRecord(card, {
    source: 'manual', text: '来源不明确的旧记录', manual: true, scope: 'qq', createdAt: NOW, lastSeenAt: NOW,
  }, CFG, NOW);
  addMemoryRecord(card, {
    source: 'bili-video', text: 'B站刷到的公开视频', scope: 'bili', platform: 'bili',
    createdAt: NOW, lastSeenAt: NOW,
  }, CFG, NOW);
  const secret = addMemoryRecord(card, {
    source: 'qq-owner', text: '敏感私聊记录不该进注入', isOwner: true, private: true, direct: true,
    conversationKey: 'private:123', createdAt: NOW, lastSeenAt: NOW,
  }, CFG, NOW).record;
  secret.sensitive = true;

  const options = { config: CFG, platform: 'qq', maxChars: 3000, now: NOW, attributionMode: 'enforce' };
  const group = renderMemoryCard(card, { ...options, perspective: 'group' });
  const priv = renderMemoryCard(card, options);
  assert.equal(group, priv, '群/私聊 QQ 注入必须是同一份通用记忆（promptQq / promptQqGroup 同内容）');
  for (const prompt of [group, priv]) {
    assert.match(prompt, /记忆通用：私聊、所有群、桌宠和公开经历都在这一份里/, 'header 要说明记忆通用');
    assert.match(prompt, /群里说话别把私聊具体事情、原话、具体人物安排说出去/, 'header 要写群里开口红线');
    assert.match(prompt, /可以旁敲侧击、说自己的看法/, 'header 允许旁敲侧击/说自己的看法');
    assert.match(prompt, /怎么说说看当下的场合\/群的氛围/, 'header 要说看当前群/场合氛围');
    assert.match(prompt, /记不清.*不要编/, 'header 要求记不清不要编');
    assert.match(prompt, /记忆通用，但群里别把私聊具体内容、原话、具体人物安排说出去/, 'footer 也要点明红线');
    assert.match(prompt, /【私聊】 私聊里说的卡池11\/16/, '私聊记录应带【私聊】出处');
    assert.match(prompt, /【群456·群友甲】 群里聊的2027年新企划/, '群记录应带群号+说话人');
    assert.match(prompt, /【群456】 没说话人的群聊记录/, '缺说话人群记录仍注入，只标群号');
    assert.match(prompt, /【桌宠】 桌宠里蹭了蹭/, '桌宠记录按来源标注');
    assert.match(prompt, /【旧记录】 来源不明确的旧记录/, '旧未知按来源标注');
    assert.match(prompt, /【公开】 B站刷到的公开视频/, '公开来源标注');
    assert.doesNotMatch(prompt, /敏感私聊记录不该进注入/, '敏感记录仍不进注入');
  }
  const bili = renderMemoryCard(card, { config: CFG, platform: 'bili', maxChars: 3000, now: NOW });
  assert.match(bili, /B站刷到的公开视频/, 'B站注入保留公开记录');
  assert.doesNotMatch(bili, /卡池11\/16|2027年新企划|桌宠里蹭了蹭|来源不明确的旧记录|敏感私聊/, 'B站仍只公开，不注入 QQ/桌宠/私聊/旧未知');
  const full = renderMemoryCard(card, { config: CFG, full: true, now: NOW });
  assert.match(full, /敏感私聊记录不该进注入/, '完整卡仍保留敏感记录');
});

test('task-12：统计句不再进注入视图（即使卡里残留）', () => {
  const card = createEmptyCard(NOW);
  addMemoryRecord(card, {
    source: 'qq-group', text: '私聊里聊到「x」；一共 3 句，你自己说了 89 句。',
    title: '最近回顾 · 私聊', conversationKey: 'group:456', manualImportance: 72,
    createdAt: NOW, lastSeenAt: NOW,
  }, CFG, NOW);
  const prompt = renderMemoryCard(card, { config: CFG, platform: 'qq', maxChars: 3000, now: NOW });
  assert.doesNotMatch(prompt, /一共 3 句/, '注入视图不应包含统计句');
  const full = renderMemoryCard(card, { config: CFG, full: true, now: NOW });
  assert.match(full, /一共 3 句/, '完整卡（管理端）仍保留原始记录');
});

test('task-12：迁移清统计句 + 旧回顾补来源 + 取消置顶 + 迁移前备份', () => {
  const paths = resolveMemoryCardPaths(tempDir());
  const card = createEmptyCard(NOW);
  const stat = addMemoryRecord(card, {
    source: 'manual', text: '私聊里聊到「x」；一共 3 句，你自己说了 89 句。',
    title: '最近回顾 · 私聊', manualImportance: 72, createdAt: NOW, lastSeenAt: NOW,
  }, CFG, NOW);
  stat.record.pinned = true;
  stat.record.anchor = true;
  const legacyPriv = addMemoryRecord(card, {
    source: 'manual', text: '他说过「下次早点睡」；我说过「好」。',
    title: '昨天你们聊过（私聊）', manualImportance: 72, createdAt: NOW, lastSeenAt: NOW,
  }, CFG, NOW);
  legacyPriv.record.pinned = true;
  const legacyGroup = addMemoryRecord(card, {
    source: 'manual', text: '群里聊到「卡池」和「周年」。',
    title: '最近回顾 · 群 1000000002', manualImportance: 72, createdAt: NOW, lastSeenAt: NOW,
  }, CFG, NOW);
  legacyGroup.record.pinned = true;
  fs.writeFileSync(paths.json, JSON.stringify(card)); // 测试夹具：模拟生产卡（测试环境临时目录）

  const result = maintainMemoryCard({ paths, config: CFG, inboxLines: [], now: NOW + 60_000 });
  const out = result.card;
  assert.equal(out.records.filter((r) => isRecapStatLine(r.text)).length, 0, '统计句应从热卡清掉');
  const priv = out.records.find((r) => r.title === '昨天你们聊过（私聊）');
  assert.equal(originKindOf(priv), 'private', '旧私聊回顾应补成 private');
  const grp = out.records.find((r) => String(r.title).startsWith('最近回顾 · 群'));
  assert.equal(originKindOf(grp), 'group', '旧群回顾应补成 group');
  assert.equal(grp.conversationKey, 'group:1000000002', '旧群回顾应补上 conversationKey');
  assert.equal(priv.pinned, false, '回顾摘要不应继续置顶');
  assert.equal(grp.pinned, false, '回顾摘要不应继续置顶');
  assert.ok(out.meta.crossViewMigrationAt, '应写入迁移时间戳');
  assert.ok(out.meta.crossViewMigration.backup, '应记录迁移前备份路径');
  assert.ok(fs.existsSync(out.meta.crossViewMigration.backup), '迁移前备份文件应存在');
});

// ── 2026-11-09（task-9 B2）：记录状态 checked/unconfirmed/superseded ─────────────
test('B2：状态默认——原始 transcript=checked，manual/回顾笔记=unconfirmed', () => {
  const card = createEmptyCard(NOW);
  const raw = addMemoryRecord(card, {
    source: 'qq-group', text: '群里的一句原话', conversationKey: 'group:1', createdAt: NOW, lastSeenAt: NOW,
  }, CFG, NOW);
  assert.equal(raw.record.status, 'checked');
  assert.equal(raw.record.statusSource, 'transcript');
  assert.equal(isNoteRecord(raw.record), false);
  const note = addManualMemory(card, { text: '昨天你们聊过（私聊）他说过「早点睡」', title: '最近回顾 · 私聊' }, CFG, NOW);
  assert.equal(note.record.status, 'unconfirmed');
  assert.equal(isNoteRecord(note.record), true);
  assert.equal(normalizeRecordStatus('nonsense'), '');
  assert.deepEqual(extractQuotes('他说过「今晚早点睡」；还说过「明天再见」'), ['今晚早点睡', '明天再见']);
});

test('B2：注入视图只给笔记加 [未核实]，原始记录不加；superseded 不进注入但完整卡保留', () => {
  const card = createEmptyCard(NOW);
  addMemoryRecord(card, {
    source: 'qq-group', text: '原始记录：今天群里聊了学马卡池', conversationKey: 'group:1', createdAt: NOW, lastSeenAt: NOW,
  }, CFG, NOW);
  const note = addManualMemory(card, { text: '资料源：学马剧情 wiki 可用', title: '资料源：学马剧情' }, CFG, NOW);
  note.record.status = 'unconfirmed';
  const obsolete = addManualMemory(card, { text: '过期的旧笔记：头像还是默认图', title: '资料源：头像旧笔记' }, CFG, NOW);
  obsolete.record.status = 'superseded';
  const prompt = renderMemoryCard(card, { config: CFG, platform: 'qq', maxChars: 3000, now: NOW });
  assert.match(prompt, /\[未核实\]/, '未核实笔记应有标记');
  assert.doesNotMatch(prompt, /\[未核实\] 原始记录/, '原始记录不应被标记');
  assert.doesNotMatch(prompt, /过期的旧笔记/, 'superseded 笔记不进注入视图');
  const full = renderMemoryCard(card, { config: CFG, full: true, now: NOW });
  assert.match(full, /过期的旧笔记/, '完整卡仍保留 superseded 笔记');
  assert.match(full, /\[已过期\]/, '完整卡能看到已过期标记');
});

test('B2：迁移做笔记引文核对——能在原话语料里找到→checked+verifiedAt，找不到保持 unconfirmed', () => {
  const paths = resolveMemoryCardPaths(tempDir());
  const card = createEmptyCard(NOW);
  const okNote = addManualMemory(card, { text: '管理员说过「以后接住这个词别用了」', title: '资料源：说话习惯' }, CFG, NOW);
  okNote.record.status = 'unconfirmed';
  const badNote = addManualMemory(card, { text: '管理员说过「这句原话根本不存在」', title: '资料源：不存在的笔记' }, CFG, NOW);
  badNote.record.status = 'unconfirmed';
  fs.writeFileSync(paths.json, JSON.stringify(card)); // 测试夹具（临时目录）
  const inboxLines = [JSON.stringify({ at: new Date(NOW).toISOString(), kind: 'group', sender: '管理员', text: '以后接住这个词别用了' })];
  const result = maintainMemoryCard({ paths, config: CFG, inboxLines, now: NOW + 60_000 });
  const out = result.card;
  const ok = out.records.find((r) => r.title === '资料源：说话习惯');
  const bad = out.records.find((r) => r.title === '资料源：不存在的笔记');
  assert.equal(ok.status, 'checked', '引文能对上应升级 checked');
  assert.ok(ok.verifiedAt, '应有 verifiedAt');
  assert.equal(bad.status, 'unconfirmed', '引文对不上应保持 unconfirmed');
  assert.equal(bad.verifiedAt, '', '未核对不应有 verifiedAt');
});

test('task-28：口径版本字段 round-trip（supersededAt/conflictWith/topicKey/stance）', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const card = createEmptyCard(NOW);
  const { record } = addMemoryRecord(card, {
    source: 'qq-owner', text: '以后发图之前先看一眼内容', conversationKey: 'private:1', createdAt: NOW - 86400000, lastSeenAt: NOW,
  }, CFG, NOW);
  record.supersededAt = new Date(NOW).toISOString();
  record.supersededBy = 'mem_new';
  record.conflictWith = ['mem_new'];
  record.topicKey = 'image_caption';
  record.stance = 'forbid';
  fs.writeFileSync(paths.json, JSON.stringify(card));
  const loaded = loadMemoryCard(paths);
  const got = loaded.records.find((r) => r.id === record.id);
  assert.equal(got.supersededAt, record.supersededAt);
  assert.equal(got.supersededBy, 'mem_new');
  assert.deepEqual(got.conflictWith, ['mem_new']);
  assert.equal(got.topicKey, 'image_caption');
  assert.equal(got.stance, 'forbid');
});

// ── 2026-11-29（P1 记忆卡 self 标注）────────────────────────────────────────
// 昵称含「管理员」时，旧代码把 qq-self 记成 `昵称：正文`，容易被误读为管理员的话。
const SELF_NICK = '样例用户·管理员';
const atIso = (offsetMs) => new Date(NOW + offsetMs).toISOString();

test('P1 self：她自己的话写卡用「你自己」，不写 QQ 昵称、重要度不蹭「直接对你说的」', () => {
  const card = createEmptyCard(NOW - 10 * DAY_MS);
  const res = ingestInboxLines(card, [
    JSON.stringify({
      at: atIso(-3_600_000), kind: 'group', sender: SELF_NICK, senderId: '2', groupId: '1000000003',
      isSelf: true, private: false, conversationKey: 'group:1000000003', text: '胆子这么小还敢玩（',
    }),
    JSON.stringify({
      at: atIso(-3_500_000), kind: 'private', sender: SELF_NICK, senderId: '2',
      isSelf: true, private: true, direct: true, conversationKey: 'private:1000000005', text: '狂欢了个寂寞',
    }),
  ], CFG, NOW);
  assert.equal(res.added, 2);
  const selfs = card.records.filter((record) => record.source === 'qq-self');
  assert.equal(selfs.length, 2);
  const byText = new Map(selfs.map((record) => [record.text, record]));
  assert.equal(byText.get('胆子这么小还敢玩（').title, '你自己：胆子这么小还敢玩（');
  assert.equal(byText.get('狂欢了个寂寞').title, '你自己：狂欢了个寂寞');
  for (const record of selfs) {
    assert.equal(record.speaker, SELF_SPEAKER_LABEL);
    assert.equal(record.isSelf, true);
    assert.deepEqual(record.tags.slice().sort(), ['qq', 'self']);
    assert.equal(record.importance, 35, '重要度数值保持旧口径（35），只清理由');
    assert.ok(!record.importanceReasons.includes('直接对你说的'), 'self 的 direct 不是「主人直接对你说的」');
    assert.ok(!`${record.title} ${record.speaker}`.includes(SELF_NICK), '卡里不能再出现她的 QQ 昵称');
  }
  assert.equal(selfTitleOf('狂欢了个寂寞'), '你自己：狂欢了个寂寞');
});

test('P1 self 动作/桌宠：重要度理由也不蹭「直接对你说的」', () => {
  const card = createEmptyCard(NOW - 10 * DAY_MS);
  ingestInboxLines(card, [
    JSON.stringify({
      at: atIso(-600_000), kind: 'group', sender: SELF_NICK, senderId: '2', groupId: '1000000003',
      isSelf: true, action: true, private: false, conversationKey: 'group:1000000003', text: '换了新头像',
    }),
    JSON.stringify({
      at: atIso(-300_000), platform: 'pet', kind: 'private', sender: '测试角色', isSelf: true,
      private: true, conversationKey: 'pet', text: '咪…突然想跟你说句话',
    }),
  ], CFG, NOW);
  const action = card.records.find((record) => record.source === 'qq-action');
  const petSelf = card.records.find((record) => record.source === 'pet-self');
  assert.ok(action && petSelf);
  for (const record of [action, petSelf]) {
    assert.ok(record.isSelf);
    assert.ok(!record.importanceReasons.includes('直接对你说的'), `${record.source} 不应再有「直接对你说的」`);
  }
  // 旧卡里的这条理由由 normalizeSelfRecord 统一清掉（幂等）
  const legacy = { isSelf: true, source: 'qq-action', title: '她做过：换了新头像', speaker: '记忆整理', importanceReasons: ['直接对你说的', '手动设定'] };
  assert.equal(normalizeSelfRecord(legacy), true);
  assert.deepEqual(legacy.importanceReasons, ['手动设定']);
  assert.equal(normalizeSelfRecord(legacy), false);
});

test('P1 owner/member：主人和群友的标题/说话人保持原样（不被 self 归一）', () => {
  const card = createEmptyCard(NOW - 10 * DAY_MS);
  ingestInboxLines(card, [
    JSON.stringify({
      at: atIso(-3_600_000), kind: 'private', sender: '管理员', senderId: '1',
      isOwner: true, private: true, direct: true, conversationKey: 'private:1', text: '明天早点睡，别熬夜',
    }),
    JSON.stringify({
      at: atIso(-3_500_000), kind: 'group', sender: '群友甲', senderId: '3', groupId: '1000000003',
      isOwner: false, conversationKey: 'group:1000000003', text: '这个视频好好笑啊',
    }),
    JSON.stringify({
      at: atIso(-3_400_000), kind: 'group', sender: '管理员', senderId: '1', groupId: '1000000003',
      isOwner: true, private: false, conversationKey: 'group:1000000003', text: '群里聊点正事',
    }),
  ], CFG, NOW);
  const owners = card.records.filter((record) => record.source === 'qq-owner');
  assert.equal(owners.length, 2);
  for (const record of owners) {
    assert.equal(record.speaker, '主人');
    assert.ok(/^(最早和主人说话|和主人：)/.test(record.title), record.title);
    assert.ok(record.tags.includes('owner'));
  }
  const member = card.records.find((record) => record.source === 'qq-group');
  assert.equal(member.speaker, '群友甲');
  assert.equal(member.title, '群友甲：这个视频好好笑啊');
  assert.equal(member.isSelf, false);
  // 归一函数只碰 isSelf 记录
  const before = JSON.stringify(member);
  assert.equal(normalizeSelfRecord(member), false);
  assert.equal(JSON.stringify(member), before);
});

test('P1 渲染（12-15 统一后）：群/私聊同一份，self 是「你自己」+【群号·你自己】，私聊带【私聊】，不出现昵称，管理员仍是主人', () => {
  const card = createEmptyCard(NOW - 10 * DAY_MS);
  ingestInboxLines(card, [
    JSON.stringify({
      at: atIso(-3_600_000), kind: 'group', sender: SELF_NICK, senderId: '2', groupId: '1000000003',
      isSelf: true, private: false, conversationKey: 'group:1000000003', text: '胆子这么小还敢玩（',
    }),
    JSON.stringify({
      at: atIso(-3_500_000), kind: 'group', sender: '群友甲', senderId: '3', groupId: '1000000003',
      isOwner: false, conversationKey: 'group:1000000003', text: '这个视频好好笑啊',
    }),
    JSON.stringify({
      at: atIso(-3_400_000), kind: 'group', sender: '管理员', senderId: '1', groupId: '1000000003',
      isOwner: true, private: false, conversationKey: 'group:1000000003', text: '群里聊点正事',
    }),
    JSON.stringify({
      at: atIso(-3_300_000), kind: 'private', sender: '管理员', senderId: '1',
      isOwner: true, private: true, direct: true, conversationKey: 'private:1', text: '明天早点睡，别熬夜',
    }),
  ], CFG, NOW);
  const cfg = normalizeMemoryCardConfig({ maxChars: 0, injectMaxChars: { qq: 4000, bili: 1000 }, attributionMode: 'enforce' });
  const prompt = renderMemoryCard(card, { config: cfg, platform: 'qq', maxChars: 4000, now: NOW, attributionMode: 'enforce' });
  assert.match(prompt, /【群1000000003·你自己】 你自己：胆子这么小还敢玩（/, '统一视图：群徽标+正文都要显示「你自己」');
  assert.ok(!prompt.includes(SELF_NICK), '注入里不能出现她的 QQ 昵称');
  assert.match(prompt, /【群1000000003·群友甲】 这个视频好好笑啊/, '群友仍按群友显示');
  assert.match(prompt, /【群1000000003·主人】 群里聊点正事/, '管理员在群里发言仍按「主人」标注');
  assert.match(prompt, /【私聊】 明天早点睡，别熬夜/, '私聊记录统一带【私聊】出处');
  assert.ok(!prompt.includes('你自己：明天早点睡'), '管理员的话不能被标成「你自己」');

  const groupPrompt = renderMemoryCard(card, { config: cfg, platform: 'qq', maxChars: 4000, now: NOW, perspective: 'group' });
  assert.equal(groupPrompt, prompt, '群/私聊注入是同一份通用记忆');
  assert.match(groupPrompt, /【私聊】 明天早点睡，别熬夜/, '群注入也包含私聊记录（记忆不分区）');
  assert.ok(!groupPrompt.includes(SELF_NICK));

  const full = renderMemoryCard(card, { config: cfg, full: true, now: NOW });
  assert.match(full, /你自己：胆子这么小还敢玩（/);
  assert.ok(!full.includes(SELF_NICK), 'memory-card.md 全量渲染也不能出现昵称');

  const selfRecord = card.records.find((record) => record.source === 'qq-self');
  assert.equal(displaySpeakerOf(selfRecord), SELF_SPEAKER_LABEL);
  assert.equal(attributionBadge(selfRecord), '【群1000000003·你自己】');
  assert.equal(annotateRecallItem({ from: 'card', text: '胆子这么小还敢玩（' }, selfRecord).speaker, SELF_SPEAKER_LABEL);
});

test('P1 读盘归一：旧卡不先跑迁移，loadMemoryCard 也不会把昵称当说话人', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const raw = createEmptyCard(NOW - 10 * DAY_MS);
  raw.records.push({
    id: 'legacy-self-1', source: 'qq-self', text: '狂欢了个寂寞',
    title: `${SELF_NICK}：狂欢了个寂寞`, speaker: SELF_NICK, isSelf: true, importance: 35,
    importanceReasons: ['直接对你说的', '手动设定'], tags: ['qq', 'self'],
    conversationKey: 'group:1000000003', groupId: '1000000003',
    createdAt: atIso(-7_200_000), lastSeenAt: atIso(-7_200_000),
  });
  fs.writeFileSync(paths.json, JSON.stringify(raw));
  const loaded = loadMemoryCard(paths);
  const record = loaded.records.find((item) => item.id === 'legacy-self-1');
  assert.equal(record.title, '你自己：狂欢了个寂寞');
  assert.equal(record.speaker, SELF_SPEAKER_LABEL);
  assert.ok(!record.importanceReasons.includes('直接对你说的'));
  // 再加载一次也不会变（幂等）
  const again = loadMemoryCard(paths).records.find((item) => item.id === 'legacy-self-1');
  assert.deepEqual(again, record);
});

test('P1 迁移：旧热卡+全量归档改成「你自己」；备份、不删记录；二次维护幂等', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const legacySelf = {
    id: 'legacy-self-1', source: 'qq-self', text: '狂欢了个寂寞',
    title: `${SELF_NICK}：狂欢了个寂寞`, speaker: SELF_NICK, isSelf: true, importance: 35,
    importanceReasons: ['直接对你说的', '手动设定'], tags: ['qq', 'self'],
    conversationKey: 'group:1000000003', groupId: '1000000003', private: false,
    createdAt: atIso(-7_200_000), lastSeenAt: atIso(-7_200_000),
  };
  const legacyOwner = {
    id: 'legacy-owner-1', source: 'qq-owner', text: '明天早点睡',
    title: '和主人：明天早点睡', speaker: '主人', isOwner: true, importance: 60,
    importanceReasons: ['主人私聊'], tags: ['owner'], private: true,
    conversationKey: 'private:1', createdAt: atIso(-7_300_000), lastSeenAt: atIso(-7_300_000),
  };
  const raw = createEmptyCard(NOW - 10 * DAY_MS);
  raw.records.push(legacySelf, legacyOwner);
  fs.writeFileSync(paths.json, JSON.stringify(raw, null, 2));
  fs.writeFileSync(paths.fullJsonl, `${JSON.stringify({ ...legacySelf, clarity: 'vivid' })}\n${JSON.stringify({ ...legacyOwner, clarity: 'vivid' })}\n`);

  const first = maintainMemoryCard({ paths, config: CFG, inboxLines: [], now: NOW, fullPaths: paths, fullConfig: CFG });
  assert.equal(first.changed, true);
  // 热卡（磁盘终态）已归一；记录数不变
  const disk = JSON.parse(fs.readFileSync(paths.json, 'utf8'));
  assert.equal(disk.records.length, 2, '迁移不能删记录');
  const diskSelf = disk.records.find((record) => record.id === 'legacy-self-1');
  const diskOwner = disk.records.find((record) => record.id === 'legacy-owner-1');
  assert.equal(diskSelf.title, '你自己：狂欢了个寂寞');
  assert.equal(diskSelf.speaker, SELF_SPEAKER_LABEL);
  assert.ok(!diskSelf.importanceReasons.includes('直接对你说的'));
  assert.equal(diskOwner.title, '和主人：明天早点睡');
  assert.equal(diskOwner.speaker, '主人');
  assert.ok(disk.meta.selfSpeakerMigrationAt, '迁移标记要落盘，避免每次维护重做');
  // 备份：热卡 + 全量归档各一份，且备份里是迁移前的原样
  const hotBackups = fs.readdirSync(dir).filter((file) => file.startsWith('memory-card.json.bak-pre-memself-'));
  assert.equal(hotBackups.length, 1);
  const backupCard = JSON.parse(fs.readFileSync(path.join(dir, hotBackups[0]), 'utf8'));
  assert.equal(backupCard.records.find((record) => record.id === 'legacy-self-1').speaker, SELF_NICK);
  const fullBackups = fs.readdirSync(dir).filter((file) => file.startsWith('memory-card-full.jsonl.bak-pre-memself-'));
  assert.equal(fullBackups.length, 1);
  // 全量归档（磁盘终态）已归一：所有 legacy-self-1 行都不能带昵称
  const fullRecords = fs.readFileSync(paths.fullJsonl, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const legacyFull = fullRecords.filter((record) => record.id === 'legacy-self-1');
  assert.ok(legacyFull.length >= 1);
  for (const record of legacyFull) {
    assert.equal(record.speaker, SELF_SPEAKER_LABEL);
    assert.equal(record.title, '你自己：狂欢了个寂寞');
  }
  assert.ok(!fullRecords.some((record) => `${record.title || ''} ${record.speaker || ''}`.includes(SELF_NICK)), '全量归档不能残留昵称');
  // 注入块（saveMemoryCardOutputs 产物）也要干净
  const prompt = fs.readFileSync(paths.promptQq, 'utf8');
  assert.match(prompt, /你自己：狂欢了个寂寞/);
  assert.ok(!prompt.includes(SELF_NICK));

  // 幂等：第二次维护不新增备份、不改全量归档、标记不变
  const filesBefore = fs.readdirSync(dir).filter((file) => file.includes('.bak-pre-memself-')).sort();
  const fullBefore = fs.readFileSync(paths.fullJsonl, 'utf8');
  const markerBefore = JSON.parse(fs.readFileSync(paths.json, 'utf8')).meta.selfSpeakerMigrationAt;
  maintainMemoryCard({ paths, config: CFG, inboxLines: [], now: NOW + 60_000, fullPaths: paths, fullConfig: CFG });
  assert.deepEqual(fs.readdirSync(dir).filter((file) => file.includes('.bak-pre-memself-')).sort(), filesBefore);
  assert.equal(fs.readFileSync(paths.fullJsonl, 'utf8'), fullBefore, '幂等：全量归档不应再被重写');
  assert.equal(JSON.parse(fs.readFileSync(paths.json, 'utf8')).meta.selfSpeakerMigrationAt, markerBefore);
  // 直接再跑一次迁移函数也不改东西
  const card2 = loadMemoryCard(paths);
  const again = migrateMemoryRecords(card2, { paths, now: NOW + 120_000, fullPaths: paths });
  assert.equal(again.selfFixed, 0);
  assert.equal(again.changed, false);
  // 全量归档迁移函数本身也幂等
  const againFull = migrateFullArchiveSelfSpeaker(paths, NOW + 180_000);
  assert.equal(againFull.changed, 0);
});

// ── 2026-12-14（task-9）：私聊回顾配额 + null/空行 + 主题层回顾过滤 ─────────────

test('task-38（12-15 需求修正）：统一最近回顾 8→12——私聊+所有群回顾都进；缺 speaker 群记录只标群号不再丢；群/私聊同份', () => {
  const cfg = normalizeMemoryCardConfig({
    maxChars: 0, warnChars: 350000, injectMaxChars: { qq: 5000, bili: 1000 }, attributionMode: 'enforce',
  });
  const card = createEmptyCard(NOW);
  // 锚点（群来源带 speaker）
  addMemoryRecord(card, {
    source: 'qq-group', text: '永远不忘的锚点事件', speaker: '甲方', conversationKey: 'group:1000000002', groupId: '1000000002',
    pinned: true, importance: 90, createdAt: NOW - 10 * DAY_MS, lastSeenAt: NOW,
  }, cfg, NOW);
  // 最初（isInitial owner）
  const initial = addMemoryRecord(card, {
    source: 'qq-owner', text: '最初和主人的记忆', isOwner: true, private: true, direct: true,
    conversationKey: 'private:1000000005', createdAt: NOW - 20 * DAY_MS, lastSeenAt: NOW - 20 * DAY_MS,
  }, cfg, NOW).record;
  initial.isInitial = true;
  // 和主人（非 initial owner）
  for (let i = 0; i < 2; i += 1) {
    addMemoryRecord(card, {
      source: 'qq-owner', text: `和主人的近期记忆第 ${i} 条`, isOwner: true, private: true, direct: true,
      conversationKey: 'private:1000000005', createdAt: NOW - (2 + i) * DAY_MS, lastSeenAt: NOW - (2 + i) * DAY_MS,
    }, cfg, NOW);
  }
  // 最近记得的（群来源带 speaker）
  for (let i = 0; i < 8; i += 1) {
    addMemoryRecord(card, {
      source: 'qq-group', text: `群里的近期普通记忆第 ${i} 条`, speaker: `群友${i}`, conversationKey: 'group:1000000002', groupId: '1000000002',
      createdAt: NOW - 1 * DAY_MS - i * 60_000, lastSeenAt: NOW - 1 * DAY_MS - i * 60_000,
    }, cfg, NOW);
  }
  // 缺 speaker 的群记录：统一后不再跳过，只标【群号】（新请求：缺说话人标群号）
  for (let i = 0; i < 3; i += 1) {
    addMemoryRecord(card, {
      source: 'qq-group', text: `无speaker群记录第 ${i} 条`, speaker: '', conversationKey: 'group:1000000002', groupId: '1000000002',
      createdAt: NOW + 30_000 + i * 1000, lastSeenAt: NOW + 30_000 + i * 1000,
    }, cfg, NOW);
  }
  // 正在模糊的事（老记录，不进 recent）
  for (let i = 0; i < 2; i += 1) {
    const r = addMemoryRecord(card, {
      source: 'qq-group', text: `已经模糊的旧事第 ${i} 条`, speaker: `群友f${i}`, conversationKey: 'group:1000000002', groupId: '1000000002',
      createdAt: NOW - 10 * DAY_MS - i * 60_000, lastSeenAt: NOW - 10 * DAY_MS - i * 60_000,
      importance: 20,
    }, cfg, NOW).record;
    r.clarity = 'fuzzy';
  }
  // 7 条私聊回顾 + 7 条群回顾 = 14 条 → 统一后上限 12：最新 7 群 + 5 私聊都在，旧的 2 条私聊被上限截掉。
  for (let i = 0; i < 7; i += 1) {
    addMemoryRecord(card, {
      source: 'manual', text: `私聊回顾内容第 ${i} 条，普通事件`, title: '最近回顾 · 私聊',
      tags: ['manual', '回顾', '事件'], originKind: 'private', conversationKey: 'private:1000000005',
      manualImportance: 60, createdAt: NOW - i * 60_000, lastSeenAt: NOW - i * 60_000,
    }, cfg, NOW);
  }
  for (let i = 0; i < 7; i += 1) {
    addMemoryRecord(card, {
      source: 'manual', text: `群回顾内容第 ${i} 条，普通事件`, title: '最近回顾 · 群 1000000002',
      tags: ['manual', '回顾', '事件'], originKind: 'group', conversationKey: 'group:1000000002',
      manualImportance: 60, createdAt: NOW + 5000 + i * 1000, lastSeenAt: NOW + 5000 + i * 1000,
    }, cfg, NOW);
  }

  const renderOpts = { config: cfg, platform: 'qq', maxChars: 5000, now: NOW, attributionMode: 'enforce' };
  const priv = renderMemoryCard(card, renderOpts);
  const grp = renderMemoryCard(card, { ...renderOpts, perspective: 'group' });
  assert.equal(grp, priv, '群/私聊注入必须同一份（统一记忆）');
  for (const prompt of [priv, grp]) {
    assert.match(prompt, /记忆通用/, '统一 header');
    const lines = prompt.split('\n');
    const start = lines.findIndex((l) => l === '## 最近回顾');
    assert.ok(start >= 0, '应有最近回顾节');
    const recapLines = [];
    for (let i = start + 1; i < lines.length; i += 1) {
      if (lines[i].startsWith('## ')) break;
      if (lines[i].startsWith('- ')) recapLines.push(lines[i]);
    }
    assert.equal(recapLines.length, 12, `回顾上限应为 12，实际 ${recapLines.length}`);
    assert.equal(recapLines.filter((l) => l.includes('群回顾内容第')).length, 7, '所有群回顾都应进统一回顾');
    assert.equal(recapLines.filter((l) => l.includes('私聊回顾内容第')).length, 5, '私聊回顾也进统一回顾（按时间取前 5，共 12）');
    assert.ok(recapLines.some((l) => /【私聊】 【最近回顾 · 私聊】私聊回顾内容第 0 条/.test(l)), '私聊回顾带【私聊】出处');
    assert.ok(recapLines.some((l) => /【群1000000002】 【最近回顾 · 群 1000000002】群回顾内容第 0 条/.test(l)), '群回顾带群号出处');
    assert.match(prompt, /【群1000000002】 无speaker群记录第 0 条/, '缺 speaker 群记录只标群号，不再跳过');
    assert.doesNotMatch(prompt, /私聊回顾内容第 5 条|私聊回顾内容第 6 条/, '超过 12 条上限的旧私聊回顾被截掉');
    const sections = (prompt.match(/^## /gm) || []).length;
    assert.ok(sections >= 5, `统一视图应 ≥5 个板块，实际 ${sections}`);
    assert.doesNotMatch(prompt, /\n\n\n- /, 'null 行不应被渲染成连续空行');
    assert.doesNotMatch(prompt, /^## .+\n\s*\n## /m, '不应出现只有标题的空板块');
  }

  // 只有群来源回顾时：统一视图也应渲染「最近回顾」，不能再整节省略。
  const card2 = createEmptyCard(NOW);
  addMemoryRecord(card2, {
    source: 'manual', text: '只有群回顾，没有私聊回顾', title: '最近回顾 · 群 1000000002',
    tags: ['manual', '回顾', '事件'], originKind: 'group', conversationKey: 'group:1000000002',
    manualImportance: 60, createdAt: NOW, lastSeenAt: NOW,
  }, cfg, NOW);
  const priv2 = renderMemoryCard(card2, { ...renderOpts, maxChars: 3100 });
  assert.match(priv2, /## 最近回顾\n- .*【群1000000002】.*只有群回顾，没有私聊回顾/m, '群回顾不再因“没有私聊回顾”被省略');
});

test('task-38（12-15 需求修正）：主题统一可读——默认/all 含私聊+所有群+摘要并带出处；rebuildTopics 仍跳过回顾；显式 group 仅保留旧兼容', () => {
  const dir = tempDir();
  const paths = resolveTopicPaths(dir);
  fs.mkdirSync(paths.dir, { recursive: true });
  // 旧主题页：带私聊摘要 + 旧回顾行（应被剔除）+ 旧事实（应保留）
  fs.writeFileSync(path.join(paths.dir, '群里的规矩.md'), [
    '# 群里的规矩',
    '',
    '## 摘要',
    '- 群里的规矩摘要（群可读）',
    '',
    '- 2026-12-13 2026-12-13~2026-12-14 私聊：管理员说「旧回顾秘密二」',
    '- 2026-12-01 旧主题事实保留',
    '',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(paths.dir, '这台机器.md'), [
    '# 这台机器',
    '',
    '## 摘要',
    '- 私聊专属机器摘要',
    '',
  ].join('\n'), 'utf8');

  const cfg = normalizeMemoryCardConfig({ maxChars: 4000, injectMaxChars: { qq: 900, bili: 700 } });
  const card = createEmptyCard(NOW - 10 * DAY_MS);
  addMemoryRecord(card, {
    source: 'qq-owner', text: '私聊暗号：蓝发那张只告诉管理员', isOwner: true, private: true, direct: true,
    conversationKey: 'private:1000000005', importance: 90, createdAt: NOW - 3 * DAY_MS, lastSeenAt: NOW - 3 * DAY_MS,
  }, cfg, NOW);
  addMemoryRecord(card, {
    source: 'qq-group', text: '群里的规矩：不要转述私聊', speaker: '群友甲', conversationKey: 'group:1000000002', groupId: '1000000002',
    importance: 80, createdAt: NOW - 2 * DAY_MS, lastSeenAt: NOW - 2 * DAY_MS,
  }, cfg, NOW);
  addMemoryRecord(card, {
    source: 'qq-owner', text: 'token 额度不太够，DSH 桥接报错', isOwner: true, private: true, direct: true,
    conversationKey: 'private:1000000005', importance: 80, createdAt: NOW - 3 * DAY_MS, lastSeenAt: NOW - 3 * DAY_MS,
  }, cfg, NOW);
  addMemoryRecord(card, {
    source: 'manual', text: '2026-12-13~2026-12-14 私聊：管理员说「新旧回顾秘密」', title: '最近回顾 · 私聊',
    tags: ['manual', '回顾', '事件'], originKind: 'private', conversationKey: 'private:1000000005',
    manualImportance: 60, createdAt: NOW, lastSeenAt: NOW,
  }, cfg, NOW);
  addMemoryRecord(card, {
    source: 'manual', text: '2026-12-13~2026-12-14 群 1000000002：管理员说「群回顾公开内容」', title: '最近回顾 · 群 1000000002',
    tags: ['manual', '回顾', '事件'], originKind: 'group', conversationKey: 'group:1000000002',
    manualImportance: 60, createdAt: NOW, lastSeenAt: NOW,
  }, cfg, NOW);
  addMemoryRecord(card, {
    source: 'qq-action', text: '画了一张图，Q版测试', title: '她做过：画了一张图', isSelf: true,
    speaker: SELF_SPEAKER_LABEL, conversationKey: 'group:1000000002', tags: ['qq', 'self', 'action'],
    manualImportance: 45, createdAt: NOW - 1 * DAY_MS, lastSeenAt: NOW - 1 * DAY_MS,
  }, cfg, NOW);

  assert.equal(isRecapRecord(card.records.find((r) => r.title === '最近回顾 · 私聊')), true);
  assert.equal(isRecapRecord(card.records.find((r) => r.source === 'qq-action')), false, 'qq-action 不是回顾笔记');

  fs.writeFileSync(resolveMemoryCardPaths(dir).json, `${JSON.stringify(card)}\n`);
  rebuildTopics(card, dir, NOW);
  const ruleBody = fs.readFileSync(path.join(paths.dir, '群里的规矩.md'), 'utf8');
  assert.match(ruleBody, /群里的规矩：不要转述私聊/, '群事实应进主题');
  assert.match(ruleBody, /私聊暗号：蓝发那张只告诉管理员/, '私聊事实仍保留在主题文件');
  assert.match(ruleBody, /旧主题事实保留/, '旧主题事实应累积保留');
  assert.doesNotMatch(ruleBody, /旧回顾秘密二|新旧回顾秘密|群回顾公开内容/, '旧/新回顾行都不应进主题事实');
  const drawBody = fs.readFileSync(path.join(paths.dir, '画画.md'), 'utf8');
  assert.match(drawBody, /画了一张图，Q版测试/, 'qq-action 行为事实不应被误杀');

  // 默认 / private / all 都是统一全文可读（私聊+群+摘要/手写）
  const privateTopic = readTopic(dir, '群里的规矩', { withMedia: false, view: 'private' });
  const defaultTopic = readTopic(dir, '群里的规矩', { withMedia: false });
  const allTopic = readTopic(dir, '群里的规矩', { withMedia: false, view: 'all' });
  for (const text of [privateTopic, defaultTopic, allTopic]) {
    assert.match(text, /私聊暗号：蓝发那张只告诉管理员/, '统一可读：应包含私聊事实');
    assert.match(text, /群里的规矩：不要转述私聊/, '统一可读：应包含群事实');
    assert.match(text, /群里的规矩摘要（群可读）/, '统一可读：应保留摘要');
    assert.match(text, /旧主题事实保留/, '统一可读：应保留旧事实');
  }
  assert.equal(privateTopic, defaultTopic, '默认与 private 兼容一致（都是全量可读）');
  assert.match(allTopic, /- \d{4}-\d{2}-\d{2} 【私聊】 私聊暗号：蓝发那张只告诉管理员/, 'all 视图给私聊事实加【私聊】出处');
  assert.match(allTopic, /- \d{4}-\d{2}-\d{2} 【群1000000002·群友甲】 群里的规矩：不要转述私聊/, 'all 视图给群事实加群号+说话人出处');
  assert.doesNotMatch(privateTopic, /【私聊】 私聊暗号/, '默认/private 保持旧输出格式（无出处标签，兼容旧调用）');

  // 只有私聊事实的主题：默认 / all 都可读，不再按房间隐藏
  const machineDefault = readTopic(dir, '这台机器', { withMedia: false });
  const machineAll = readTopic(dir, '这台机器', { withMedia: false, view: 'all' });
  assert.match(machineDefault, /私聊专属机器摘要/, '私聊专属主题默认应可读');
  assert.match(machineAll, /- \d{4}-\d{2}-\d{2} 【私聊】 token 额度不太够/, 'all 视图给私聊事实标【私聊】');

  // 检索：默认/all 都命中私聊+群；all 带出处字段；显式 group 仅保留旧过滤兼容
  const searchPrivDefault = searchTopics(dir, '私聊暗号', 12, { withMedia: false });
  const searchPrivAll = searchTopics(dir, '私聊暗号', 12, { withMedia: false, view: 'all' });
  assert.equal(searchPrivDefault.length, 1, '默认检索应命中私聊事实（记忆不分区）');
  assert.equal(searchPrivAll.length, 1, 'all 检索应命中私聊事实');
  assert.equal(searchPrivAll[0].origin, '【私聊】', 'all 检索结果应带出处');
  assert.match(searchPrivAll[0].line, /^【私聊】 \d{4}-\d{2}-\d{2} 私聊暗号/, 'all 检索行首带【私聊】');
  assert.equal(searchTopics(dir, '不要转述私聊', 12, { withMedia: false, view: 'all' })[0].origin, '【群1000000002·群友甲】');
  assert.deepEqual(searchTopics(dir, '私聊暗号', 12, { withMedia: false, view: 'group' }), [], '显式 view=group 仍保留旧群视角过滤（仅为兼容）');

  // 目录：默认/all 都读统一 _index；all 不读 _index-group
  const defaultIndex = readTopicIndex(dir, 2000);
  const allIndex = readTopicIndex(dir, 2000, { view: 'all' });
  const legacyGroupIndex = readTopicIndex(dir, 2000, { view: 'group' });
  assert.equal(defaultIndex, allIndex, '默认与 all 目录一致（统一索引）');
  assert.match(allIndex, /群里的规矩摘要（群可读）/, '统一目录应包含混合主题摘要');
  assert.match(allIndex, /这台机器/, '统一目录应列私聊专属主题');
  assert.doesNotMatch(legacyGroupIndex, /私聊专属机器摘要/, '显式 group 旧目录仍不含仅私聊摘要');
  assert.doesNotMatch(legacyGroupIndex, /这台机器/, '显式 group 旧目录仍不列仅私聊主题');
  assert.match(legacyGroupIndex, /群里的规矩/, '显式 group 旧目录仍含群主题');

  // 列表：默认/all 都列全部主题（含仅私聊）；显式 group 旧兼容过滤
  const listDefault = listTopics(dir);
  const listAll = listTopics(dir, { view: 'all' });
  assert.deepEqual(listAll, listDefault, '默认与 all 主题列表一致（统一可读）');
  assert.ok(listAll.some((t) => t.name === '这台机器'), 'all/默认目录应列私聊专属主题');
  assert.ok(listAll.some((t) => t.name === '群里的规矩'), 'all/默认目录应列混合主题');
  const legacyGroup = listTopics(dir, { view: 'group' });
  assert.ok(!legacyGroup.some((t) => t.name === '这台机器'), '显式 group 旧过滤仍不列仅私聊主题');

  // 显式 group 只在热卡可读时工作；all/默认不因热卡缺失而隐藏主题（没有来源索引就不加标签）
  const brokenDir = tempDir();
  fs.mkdirSync(path.join(brokenDir, 'topics'), { recursive: true });
  fs.writeFileSync(path.join(brokenDir, 'topics', '学马.md'), '# 学马\n\n- 2026-11-08 群里聊的学马\n');
  assert.deepEqual(listTopics(brokenDir, { view: 'group' }), [], '显式 group 旧口径仍 fail-closed');
  assert.equal(listTopics(brokenDir, { view: 'all' }).length, 1, 'all 视图不因热卡缺失隐藏主题');
  assert.equal(readTopic(brokenDir, '学马', { withMedia: false, view: 'all' }), '# 学马\n\n- 2026-11-08 群里聊的学马\n', 'all 无来源索引时原样返回');
});

test('task-9：插件维护只在 daily decay 到期时备份（卡+full-stats 同步），00:00~04:00 不再反复备份', () => {
  const home = tempDir();
  const pluginPath = fileURLToPath(new URL('../plugins/surfcore/lib/memory-card.js', import.meta.url));
  const memDir = path.join(home, 'surfcore', 'memory');
  fs.mkdirSync(memDir, { recursive: true });
  const oldDay = new Date(2026, 11, 13, 20, 0, 0).getTime();
  const card = {
    version: 1, createdAt: new Date(oldDay).toISOString(), updatedAt: new Date(oldDay).toISOString(),
    lastMaintenanceAt: '', lastDecayDate: '2026-12-13',
    meta: { crossViewMigrationAt: new Date(oldDay).toISOString(), selfSpeakerMigrationAt: new Date(oldDay).toISOString() },
    alerts: { level: 0, at: null, acknowledgedLevel: 0, acknowledgedAt: null, lastNotified: {} },
    stats: {}, records: [],
  };
  fs.writeFileSync(path.join(memDir, 'memory-card.json'), `${JSON.stringify(card)}\n`);
  const fullStats = path.join(memDir, 'memory-card-full-stats.json');
  fs.writeFileSync(fullStats, `${JSON.stringify({ version: 2, kind: 'full', records: 0, bytes: 0, chars: 0, counts: {}, updatedAt: new Date(oldDay).toISOString() })}\n`);
  fs.utimesSync(fullStats, oldDay / 1000, oldDay / 1000);
  fs.writeFileSync(path.join(memDir, 'memory-card-full.jsonl'), '');
  const srcdir = path.join(home, 'surfcore', 'config.json');
  fs.writeFileSync(srcdir, JSON.stringify({ backupPrune: { enabled: false } }));

  const script = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const home = process.env.TEST_HOME;
    const plugin = await import(pathToFileURL(process.env.PLUGIN_PATH).href);
    const cfg = { enabled: true, maxRecords: 5000, dailyHour: 4, maxChars: 0, warnChars: 350000, autoCompact: true, injectMaxChars: { qq: 3100, bili: 2000 } };
    const nowAt = (h, m) => new Date(2026, 11, 14, h, m, 0).getTime();
    const backupDir = path.join(home, 'surfcore', 'backups');
    const count = () => {
      try {
        const names = fs.readdirSync(backupDir);
        return {
          card: names.filter((n) => n.startsWith('memory-card-') && n.endsWith('.json') && !n.startsWith('memory-card-full')).length,
          fullStats: names.filter((n) => n.startsWith('memory-card-full-stats-')).length,
        };
      } catch { return { card: 0, fullStats: 0 }; }
    };
    const out = {};
    await plugin.runMemoryCardMaintenance({ now: nowAt(0, 7), config: cfg }); out.after0007 = count();
    await plugin.runMemoryCardMaintenance({ now: nowAt(0, 17), config: cfg }); out.after0017 = count();
    await plugin.runMemoryCardMaintenance({ now: nowAt(4, 7), config: cfg }); out.after0407 = count();
    await plugin.runMemoryCardMaintenance({ now: nowAt(4, 17), config: cfg }); out.after0417 = count();
    await plugin.runMemoryCardMaintenance({ now: nowAt(4, 27), config: cfg, forceDecay: true }); out.afterForce = count();
    out.lastDecayDate = JSON.parse(fs.readFileSync(path.join(home, 'surfcore', 'memory', 'memory-card.json'), 'utf8')).lastDecayDate;
    console.log(JSON.stringify(out));
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 60 * 1000,
    env: {
      ...process.env,
      DSH_HOME: home,
      HOME: home,
      USERPROFILE: home,
      TEST_HOME: home,
      PLUGIN_PATH: pluginPath,
    },
  });
  assert.equal(res.status, 0, `插件维护子进程失败：${res.stderr || res.stdout}`);
  const out = JSON.parse(String(res.stdout || '').trim().split('\n').pop());
  assert.deepEqual(out.after0007, { card: 0, fullStats: 0 }, '00:07 未到 dailyHour，不应备份');
  assert.deepEqual(out.after0017, { card: 0, fullStats: 0 }, '00:17 未到 dailyHour，不应备份');
  assert.deepEqual(out.after0407, { card: 1, fullStats: 1 }, '04:07 daily decay 到期：卡与 full-stats 各备份一次');
  assert.deepEqual(out.after0417, { card: 1, fullStats: 1 }, '当天已衰减过，不应再备份');
  assert.deepEqual(out.afterForce, { card: 2, fullStats: 2 }, '显式 forceDecay 仍应各备份一次');
  assert.equal(out.lastDecayDate, '2026-12-14', 'daily decay 应已执行并更新 lastDecayDate');
});

// ── 2026-12-15（task-23）：inbox 会话去重键 + content-audit 群 prompt/回顾体检 ─────

test('task-23：inbox 去重键带会话 —— 同文跨群/私聊都保留，同会话仍去重；旧 key/旧记录兼容', () => {
  const baseAt = '2026-10-20T20:00:00+08:00';
  const row = (over = {}) => JSON.stringify({
    at: baseAt, kind: 'group', sender: '管理员', senderId: '1000000005', groupId: '1000000004',
    isOwner: true, direct: true, conversationKey: 'group:1000000004', text: '奈何共军有英仙', ...over,
  });
  const card = createEmptyCard(NOW);
  const first = ingestInboxLines(card, [
    row(),
    row({ at: '2026-10-20T20:01:00+08:00', groupId: '1000000002', conversationKey: 'group:1000000002' }),
    row({ at: '2026-10-20T20:02:00+08:00', kind: 'private', private: true, groupId: '', conversationKey: 'private:1000000005' }),
  ], CFG, NOW);
  assert.equal(first.added, 3, '同人同日同文在群 A / 群 B / 私聊应各保留一条');
  const hits = card.records.filter((r) => r.text === '奈何共军有英仙');
  assert.equal(hits.length, 3);
  assert.deepEqual(hits.map((r) => r.conversationKey).sort(), ['group:1000000002', 'group:1000000004', 'private:1000000005']);
  // 新行只写新 key，不写旧 key（否则下一条跨会话同文会被旧 key 回退挡住）
  const legacyBase = crypto.createHash('sha1').update('2026-10-20|1000000005|奈何共军有英仙').digest('hex').slice(0, 20);
  assert.ok(!card.meta.inboxSeen.includes(legacyBase), '新摄入不应再写旧口径 key');

  // 同会话重复（同一天、不同时间）→ 仍去重
  const sameConv = ingestInboxLines(card, [row({ at: '2026-10-20T20:05:00+08:00' })], CFG, NOW);
  assert.equal(sameConv.added, 0, '同一会话同文仍应去重');
  // 同会话同文但 senderId 不同 → inbox key 不同，由 findDuplicate 兜底（同会话仍去重）
  const sameConvDiffSender = ingestInboxLines(card, [row({ at: '2026-10-20T20:06:00+08:00', senderId: '999' })], CFG, NOW);
  assert.equal(sameConvDiffSender.added, 0, 'findDuplicate 应同步按会话去重');
  assert.equal(card.records.filter((r) => r.text === '奈何共军有英仙').length, 3);

  // findDuplicate 直接跨会话/同会话回归
  const card2 = createEmptyCard(NOW);
  const add = (conv, offset) => addMemoryRecord(card2, {
    source: 'qq-owner', text: 'findDuplicate同文', isOwner: true, private: true, direct: true,
    conversationKey: conv, createdAt: NOW + offset, lastSeenAt: NOW + offset,
  }, CFG, NOW).added;
  assert.equal(add('private:1000000005', 0), true);
  assert.equal(add('group:1000000004', 1000), true, 'findDuplicate 不应合并跨群/私聊同文');
  assert.equal(add('group:1000000004', 2000), false, 'findDuplicate 同会话仍去重');
  assert.equal(card2.records.length, 2);

  // 旧 key 兼容：历史 seen 只有旧 key 时，旧 inbox 行不能再写一遍；命中后补记新 key
  const legacyKey = crypto.createHash('sha1').update('2026-10-20|1000000005|旧消息').digest('hex').slice(0, 20);
  const card3 = createEmptyCard(NOW);
  card3.meta.inboxSeen = [legacyKey];
  const oldRow = JSON.stringify({
    at: baseAt, kind: 'group', sender: '管理员', senderId: '1000000005', groupId: '1000000004',
    isOwner: true, direct: true, conversationKey: 'group:1000000004', text: '旧消息',
  });
  const legacy = ingestInboxLines(card3, [oldRow], CFG, NOW);
  assert.equal(legacy.added, 0, '旧 key 已摄入的 inbox 行不能重复写');
  assert.equal(card3.records.length, 0);
  const newKey = crypto.createHash('sha1').update('2026-10-20|1000000005|旧消息|group:1000000004|1000000004').digest('hex').slice(0, 20);
  assert.ok(card3.meta.inboxSeen.includes(newKey), '旧键命中后应补记新 key，旧 key 轮出后仍可命中');

  // conversationKey 缺失时，groupId 仍参与会话区分（不能因为没 conv 就跨群吞掉）
  const card5 = createEmptyCard(NOW);
  const gRow = (gid, at) => JSON.stringify({
    at, kind: 'group', sender: '甲', senderId: '2', groupId: gid, isOwner: false,
    conversationKey: '', text: '只有groupId的同文',
  });
  const gRes = ingestInboxLines(card5, [
    gRow('111', '2026-10-20T20:00:00+08:00'),
    gRow('222', '2026-10-20T20:01:00+08:00'),
  ], CFG, NOW);
  assert.equal(gRes.added, 2, 'conversationKey 缺失时 groupId 仍应区分会话');
  assert.equal(card5.records.filter((r) => r.text === '只有groupId的同文').length, 2);

  // 旧记录缺 conversationKey → 维持旧口径去重（避免换键后把旧事实再写一遍）
  const card4 = createEmptyCard(NOW);
  assert.equal(addMemoryRecord(card4, {
    source: 'qq-owner', text: '旧记录同文', isOwner: true, private: true, direct: true,
    createdAt: NOW, lastSeenAt: NOW,
  }, CFG, NOW).added, true);
  assert.equal(addMemoryRecord(card4, {
    source: 'qq-owner', text: '旧记录同文', isOwner: true, private: true, direct: true,
    conversationKey: 'private:1000000005', createdAt: NOW + 1000, lastSeenAt: NOW + 1000,
  }, CFG, NOW).added, false, '旧记录缺会话键时仍按旧口径去重');
  assert.equal(card4.records.length, 1);
});

test('task-23/12-15 修正：content-audit 统一记忆 prompt；正常 5 板块/12 回顾不误报，旧事故形态能报出', () => {
  const auditPath = fileURLToPath(new URL('../scripts/content-audit.mjs', import.meta.url));
  const UNIFIED_HEADER = '（记忆通用：私聊、所有群、桌宠和公开经历都在这一份里，不按房间分开；每条前的【私聊】/【群号·说话人】/【群号】/【桌宠】/【公开】/【旧记录】是出处。群里说话别把私聊具体事情、原话、具体人物安排说出去；可以旁敲侧击、说自己的看法；怎么说说看当下的场合/群的氛围；真的记不清就说“记不清了”，不要编。）';
  const buildUnifiedPrompt = ({
    recaps = 12, privateRecaps = 3, sections = 5, blankBetweenRecaps = false, longRecaps = false, sectionList = null,
  } = {}) => {
    const allSections = ['初次相遇（和主人）', '永远不会忘的', '最近回顾', '最初的日子（和主人）', '和主人（管理员）的记忆', '最近记得的', 'QQ 与群里的记忆', '正在模糊的事'];
    const out = ['【记忆卡 · 你自己的记忆】', UNIFIED_HEADER, ''];
    for (const sec of (sectionList || allSections.slice(0, sections))) {
      out.push(`## ${sec}`);
      if (sec === '最近回顾') {
        for (let i = 0; i < recaps; i += 1) {
          const mark = i < privateRecaps ? '私聊' : '群 1000000002';
          const tail = longRecaps ? '，内容很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长' : '';
          out.push(`- 2026-12-${String(14 - (i % 8)).padStart(2, '0')} [清楚] 【最近回顾 · ${mark}】普通回顾第 ${i} 条${tail}`);
          if (blankBetweenRecaps && i === 0) out.push('');
        }
      } else {
        out.push(`- 2026-12-14 [清楚] 【私聊】${sec}普通记忆内容`);
        out.push(`- 2026-12-13 [清楚] 【群1000000002·某人】${sec}另一条普通记忆`);
      }
      out.push('');
    }
    return `${out.join('\n')}`;
  };
  const runAudit = ({ privatePrompt, groupPrompt }) => {
    const root = tempDir();
    const state = path.join(root, 'state');
    fs.mkdirSync(state, { recursive: true });
    const rulesFile = path.join(root, '规则.md');
    fs.writeFileSync(rulesFile, '# 测试规则\n\n## 前言\n');
    fs.writeFileSync(path.join(state, 'rules-meta.json'), JSON.stringify({ rules: [] }));
    fs.writeFileSync(path.join(state, 'learn-ledger.json'), JSON.stringify({ items: {} }));
    fs.writeFileSync(path.join(state, 'teachings.json'), JSON.stringify({ items: [] }));
    fs.writeFileSync(path.join(state, 'pending-rules.json'), JSON.stringify({ items: [] }));
    const pFile = path.join(root, 'memory-card-prompt-qq.md');
    const gFile = path.join(root, 'memory-card-prompt-qq-group.md');
    fs.writeFileSync(pFile, privatePrompt);
    if (groupPrompt !== null && groupPrompt !== undefined) fs.writeFileSync(gFile, groupPrompt);
    const res = spawnSync(process.execPath, [auditPath, '--json'], {
      encoding: 'utf8', timeout: 60 * 1000,
      env: {
        ...process.env,
        CONTENT_AUDIT_STATE_DIR: state,
        CONTENT_AUDIT_RULES_FILE: rulesFile,
        CONTENT_AUDIT_CARD_PROMPT: pFile,
        CONTENT_AUDIT_CARD_PROMPT_GROUP: gFile,
      },
    });
    assert.equal(res.status, 0, `content-audit 失败：${res.stderr || res.stdout}`);
    return JSON.parse(String(res.stdout || '{}'));
  };
  const memoryOf = (report) => report.cores.find((c) => c.core === 'memory');

  // 正常统一形态：群/私聊同一份，5 板块/12 回顾（私聊 3 + 群 9）、无空行 → memory 0 误报
  const unified = buildUnifiedPrompt();
  const normal = runAudit({ privatePrompt: unified, groupPrompt: unified });
  const nm = memoryOf(normal);
  assert.equal(nm.issueCount, 0, `正常统一 prompt 不应误报：${JSON.stringify(nm.issues)}`);
  assert.equal(nm.info.sections, 5);
  assert.equal(nm.info.recapLines, 12);
  assert.equal(nm.info.blankLinesBetweenBullets, 0);
  assert.equal(nm.info.group.sections, 5);
  assert.equal(nm.info.group.recapLines, 12);
  assert.equal(nm.info.group.privateRecapLines, 3);
  assert.equal(nm.info.group.unified, true);
  assert.equal(normal.summaryLine, 'content-audit: 0 issues (rules 0 / exp 0 / teaching 0 / memory 0)');

  // 缺失群版 prompt：不新增误报（info.group.exists=false；桥接读统一私聊版）
  const noGroup = runAudit({ privatePrompt: unified, groupPrompt: null });
  assert.equal(memoryOf(noGroup).issueCount, 0);
  assert.equal(memoryOf(noGroup).info.group.exists, false);

  // 旧事故/未统一形态：私聊回顾行间空行；群版 2 板块/17 条回顾 + 没有私聊回顾 + 与私聊版不同
  const privateBad = buildUnifiedPrompt({ blankBetweenRecaps: true });
  const groupBad = buildUnifiedPrompt({ recaps: 17, privateRecaps: 0, sectionList: ['永远不会忘的', '最近回顾'], longRecaps: true });
  const bad = runAudit({ privatePrompt: privateBad, groupPrompt: groupBad });
  const bm = memoryOf(bad);
  const types = bm.issues.map((i) => i.type).sort();
  assert.deepEqual(types, [
    'memory_group_not_unified', 'memory_prompt_blank_lines', 'memory_prompt_sections_low', 'memory_recap_bloat',
  ], `应报出 4 类真问题，实际：${JSON.stringify(bm.issues)}`);
  assert.equal(bm.issues.find((i) => i.type === 'memory_prompt_blank_lines').view, 'private');
  assert.equal(bm.issues.find((i) => i.type === 'memory_prompt_blank_lines').blankLinesBetweenBullets, 1);
  assert.equal(bm.issues.find((i) => i.type === 'memory_recap_bloat').view, 'group');
  assert.equal(bm.issues.find((i) => i.type === 'memory_prompt_sections_low').sections, 2);
  assert.equal(bm.issues.find((i) => i.type === 'memory_group_not_unified').privateRecapLines, 0);
  assert.match(bad.summaryLine, /^content-audit: 4 issues \(rules 0 \/ exp 0 \/ teaching 0 \/ memory 4\)$/);
  // 正常 12 条/5 板块的私聊不应因为“回顾存在”被误报 bloat
  assert.ok(!bm.issues.some((i) => i.type === 'memory_recap_bloat' && i.view === 'private'));
});

// ── 2026-12-15（task-31）：archiveDecayedToFull 幂等，防 re-archive 重复 ─────────

test('task-31：已进 full 但卡缺 flag 的 id 不重复 append，只补 fullArchivedAt；真新 id 才 append+stats', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const card = createEmptyCard(NOW - 2 * DAY_MS);
  const old = addMemoryRecord(card, {
    source: 'qq-owner', sourceId: 'full:idem-old', text: '已经在全量档案里的旧记忆，不能被重复归档',
    title: '旧记忆', isOwner: true, private: true, direct: true, isPrivate: true,
    createdAt: NOW - 2 * DAY_MS, lastSeenAt: NOW - 2 * DAY_MS,
  }, CFG, NOW - 2 * DAY_MS).record;
  assert.ok(old);
  assert.equal(archiveDecayedToFull(paths, card, CFG, NOW - DAY_MS), 1, '第一次归档真新 id：append 1 行');
  assert.equal(old.fullArchivedAt, new Date(NOW - DAY_MS).toISOString());
  const firstLine = fs.readFileSync(paths.fullJsonl, 'utf8').trim();
  const stats1 = JSON.parse(fs.readFileSync(paths.fullStats, 'utf8'));
  assert.equal(stats1.records, 1);

  // 模拟 12-15 的事故：card 丢了 fullArchivedAt，但 full 里其实已经有这条 id；同时加一条真新记录。
  const oldNoFlag = card.records.find((r) => r.id === old.id);
  oldNoFlag.fullArchivedAt = '';
  const fresh = addMemoryRecord(card, {
    source: 'qq-owner', sourceId: 'full:idem-new', text: '真正的新记忆，应该正常进全量档案',
    title: '新记忆', isOwner: true, private: true, direct: true, isPrivate: true,
    createdAt: NOW - 2 * DAY_MS, lastSeenAt: NOW - 2 * DAY_MS,
  }, CFG, NOW).record;
  assert.ok(fresh);
  const added = archiveDecayedToFull(paths, card, CFG, NOW + 60_000);
  assert.equal(added, 1, '只应 append 真新 id，不能再次 append old');
  const fullLines = fs.readFileSync(paths.fullJsonl, 'utf8').trim().split('\n');
  assert.equal(fullLines.length, 2, 'old 仍只有一行 + fresh 一行');
  assert.equal(fullLines[0], firstLine, 'old 行原样保留，没有重复追加');
  assert.equal(fullLines.filter((line) => JSON.parse(line).id === old.id).length, 1);
  assert.equal(fullLines.filter((line) => JSON.parse(line).id === fresh.id).length, 1);
  const stats2 = JSON.parse(fs.readFileSync(paths.fullStats, 'utf8'));
  assert.equal(stats2.records, 2);
  assert.equal(stats2.bytes, fs.statSync(paths.fullJsonl).size);
  assert.equal(stats2.chars, stats1.chars + String(fresh.text).length, 'stats 只加真新的 chars');
  assert.equal(stats2.counts.owner, 2);
  const stamp = new Date(NOW + 60_000).toISOString();
  for (const r of card.records) {
    if (r.id === old.id || r.id === fresh.id) assert.equal(r.fullArchivedAt, stamp, `${r.id} 都应补/写 fullArchivedAt`);
  }

  // 再丢一次 flag，再跑：两条都已在 full → 0 append、full/stats 都不动，只补 flag
  for (const r of card.records) r.fullArchivedAt = '';
  const fullBefore = fs.readFileSync(paths.fullJsonl, 'utf8');
  const statsBefore = fs.readFileSync(paths.fullStats, 'utf8');
  assert.equal(archiveDecayedToFull(paths, card, CFG, NOW + 120_000), 0);
  assert.equal(fs.readFileSync(paths.fullJsonl, 'utf8'), fullBefore, '全量档案不能变');
  assert.equal(fs.readFileSync(paths.fullStats, 'utf8'), statsBefore, 'stats 不能变');
  for (const r of card.records) assert.equal(r.fullArchivedAt, new Date(NOW + 120_000).toISOString());
});

test('task-31：full 同 id 旧行字段不完整（无 text/最小行）也能识别；同批重复 pending 只写一行', () => {
  // 1) 最小旧行：只写 id 的旧 full 行（不能因为 normalize 失败就当成“不在档案”再 append）
  const dir1 = tempDir();
  const paths1 = resolveMemoryCardPaths(dir1);
  fs.writeFileSync(paths1.fullJsonl, '{"id":"existing-minimal"}\n');
  fs.writeFileSync(paths1.fullStats, JSON.stringify({ version: 2, kind: 'full', records: 1, chars: 0, bytes: 24, counts: { owner: 0, bili: 0, qq: 0, other: 1, pet: 0 } }));
  const card1 = createEmptyCard(NOW);
  card1.records.push({
    id: 'existing-minimal', source: 'qq-owner', text: '卡里这条 flag 丢了，但 full 里已有最小行',
    title: '已有', speaker: '主人', isOwner: true, private: true, direct: true, tags: ['owner', 'qq'],
    importance: 60, clarity: 'vivid', decaySteps: 0, createdAt: new Date(NOW).toISOString(), lastSeenAt: new Date(NOW).toISOString(),
  });
  const fullBefore1 = fs.readFileSync(paths1.fullJsonl, 'utf8');
  assert.equal(archiveDecayedToFull(paths1, card1, CFG, NOW), 0, '最小旧行 id 已存在，不能再 append');
  assert.equal(fs.readFileSync(paths1.fullJsonl, 'utf8'), fullBefore1);
  assert.ok(card1.records[0].fullArchivedAt, '应补 fullArchivedAt');

  // 2) 同一批 pending 里同 id 出现两次（异常卡）：只写一行，两个对象都补 flag
  const dir2 = tempDir();
  const paths2 = resolveMemoryCardPaths(dir2);
  const card2 = createEmptyCard(NOW);
  const base = {
    id: 'dup-in-pending', source: 'qq-owner', sourceId: 'dup:1', text: '同批重复 pending 只能写一次',
    title: '重复 pending', speaker: '主人', isOwner: true, private: true, direct: true, tags: ['owner', 'qq'],
    importance: 60, clarity: 'vivid', decaySteps: 0, createdAt: new Date(NOW).toISOString(), lastSeenAt: new Date(NOW).toISOString(),
    fullArchivedAt: '',
  };
  card2.records.push({ ...base }, { ...base });
  const added = archiveDecayedToFull(paths2, card2, CFG, NOW);
  assert.equal(added, 1);
  const lines = fs.readFileSync(paths2.fullJsonl, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(lines.filter((l) => JSON.parse(l).id === 'dup-in-pending').length, 1);
  for (const r of card2.records) assert.ok(r.fullArchivedAt);
});

test('task-31：maintainMemoryCard 遇到「已在 full 但卡缺 flag」只补 flag 并写回卡，不 append、不动 stats', () => {
  const dir = tempDir();
  const paths = resolveMemoryCardPaths(dir);
  const card = createEmptyCard(NOW - 2 * DAY_MS);
  const old = addMemoryRecord(card, {
    source: 'qq-owner', sourceId: 'full:maintain-old', text: '维护流程里已经进过全量档案的旧记忆',
    title: '维护旧记忆', isOwner: true, private: true, direct: true, isPrivate: true,
    createdAt: NOW - 2 * DAY_MS, lastSeenAt: NOW - 2 * DAY_MS,
  }, CFG, NOW - 2 * DAY_MS).record;
  assert.ok(old);
  assert.equal(archiveDecayedToFull(paths, card, CFG, NOW - DAY_MS), 1);
  old.fullArchivedAt = '';
  card.lastDecayDate = '2026-10-22'; // 避免这次测试触发每日衰减；只验证归档幂等 + 写回
  fs.writeFileSync(paths.json, `${JSON.stringify(card, null, 2)}\n`);
  const fullBefore = fs.readFileSync(paths.fullJsonl, 'utf8');
  const statsBefore = fs.readFileSync(paths.fullStats, 'utf8');
  const result = maintainMemoryCard({
    paths, config: CFG, inboxLines: [], now: NOW, fullPaths: paths, fullConfig: CFG,
  });
  assert.equal(result.full.added, 0, '已在 full 的 id 不 append');
  assert.equal(result.changed, true, '补 flag 是卡变更，changed 应为 true');
  assert.equal(fs.readFileSync(paths.fullJsonl, 'utf8'), fullBefore, 'full.jsonl 不能变');
  assert.equal(fs.readFileSync(paths.fullStats, 'utf8'), statsBefore, 'full-stats 不能变');
  const disk = JSON.parse(fs.readFileSync(paths.json, 'utf8'));
  const diskRec = disk.records.find((r) => r.id === old.id);
  assert.ok(diskRec, '旧记录仍在卡里');
  assert.equal(diskRec.fullArchivedAt, new Date(NOW).toISOString(), '必须把 fullArchivedAt 写回卡');
});
