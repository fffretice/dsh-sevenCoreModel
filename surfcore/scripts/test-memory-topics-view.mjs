// 主题目录分视图单测（task-12）：群聊视角索引只列群/公开来源样本。
// 2026-11-08。纯本地临时目录，不读写生产记忆。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  addMemoryRecord, createEmptyCard, normalizeMemoryCardConfig, resolveMemoryCardPaths,
} from '../src/memory-card.js';
import {
  rebuildTopics, readTopicIndex, resolveTopicPaths, listTopics, listMemoryTopics,
} from '../src/memory-topics.js';

const CFG = normalizeMemoryCardConfig({ maxChars: 4000, injectMaxChars: { qq: 900, bili: 700 } });
const NOW = Date.parse('2026-11-08T20:00:00+08:00');

test('task-12：群聊视角主题目录不含私聊样本，私聊版保留完整样本', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-topics-view-'));
  const card = createEmptyCard(NOW);
  // 私聊里聊头像（重要度更高，会成为私聊索引样本）
  const priv = addMemoryRecord(card, {
    source: 'qq-owner', text: '私聊里说的头像暗号：晚上换蓝发那张，别告诉群里',
    isOwner: true, isPrivate: true, direct: true, conversationKey: 'private:1000000001', private: true,
    manualImportance: 95, createdAt: NOW, lastSeenAt: NOW,
  }, CFG, NOW);
  assert.equal(priv.added, true);
  // 群里聊头像（重要度低一些，但群视图只能用它当样本）
  addMemoryRecord(card, {
    source: 'qq-group', text: '群里在聊头像，说蓝发这张挺好看',
    conversationKey: 'group:1000000002', manualImportance: 80, createdAt: NOW - 60_000, lastSeenAt: NOW - 60_000,
  }, CFG, NOW);
  // B站公开来源（也算群视图可用样本）
  addMemoryRecord(card, {
    source: 'bili-video', text: 'B站头像相关：招牌词娘的头像合集', scope: 'bili', platform: 'bili',
    createdAt: NOW - 120_000, lastSeenAt: NOW - 120_000,
  }, CFG, NOW);

  rebuildTopics(card, dir, NOW);
  const paths = resolveTopicPaths(dir);
  const privateIndex = readTopicIndex(dir, 2000, { view: 'private' });
  const groupIndex = readTopicIndex(dir, 2000, { view: 'group' });
  assert.ok(privateIndex.length > 0);
  assert.ok(groupIndex.length > 0, '群聊视角索引应生成');
  assert.ok(fs.existsSync(paths.indexGroup), '_index-group.md 应落盘');
  assert.ok(privateIndex.includes('头像'), '私聊索引应有头像主题');
  assert.ok(groupIndex.includes('头像'), '群聊索引也应有头像主题（有群/公开样本）');
  assert.doesNotMatch(groupIndex, /私聊里说的头像暗号/, '群聊索引不能出现私聊样本');
  assert.doesNotMatch(groupIndex, /别告诉群里/, '群聊索引不能出现私聊内容');
  assert.match(groupIndex, /群里在聊头像|B站头像相关/, '群聊索引应使用群/公开来源样本');
});

test('task-12：还没有群聊索引文件时返回空（宁可没目录，不泄露私聊）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-topics-view-empty-'));
  fs.mkdirSync(path.join(dir, 'topics'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'topics', '_index.md'), '- **头像**（3 条）：私聊里的事\n');
  assert.equal(readTopicIndex(dir, 2000, { view: 'group' }), '', '群聊视图缺文件时应返回空，而不是回退到私聊索引');
  assert.match(readTopicIndex(dir, 2000, { view: 'private' }), /私聊里的事/);
});

test('task-21：listTopics 群视角只列有 group/public 事实的主题，不泄露仅私聊主题/条数/日期', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-topics-list-view-'));
  const card = createEmptyCard(NOW - 10 * 86400_000);
  // 混合主题「头像」：私聊事实更新、群事实更旧 → 群视角 facts/latest 只能反映群事实，不能泄露私聊日期/条数
  addMemoryRecord(card, {
    source: 'qq-owner', text: '私聊头像暗号：蓝发那张只告诉管理员', isOwner: true, private: true, direct: true,
    conversationKey: 'private:1000000001', importance: 90, createdAt: NOW, lastSeenAt: NOW,
  }, CFG, NOW);
  addMemoryRecord(card, {
    source: 'qq-group', text: '群里在聊头像，说蓝发这张挺好看', speaker: '群友甲', conversationKey: 'group:1000000002',
    importance: 80, createdAt: NOW - 2 * 86400_000, lastSeenAt: NOW - 2 * 86400_000,
  }, CFG, NOW);
  // 仅私聊主题「这台机器」
  addMemoryRecord(card, {
    source: 'qq-owner', text: 'token 额度不太够，DSH 桥接报错', isOwner: true, private: true, direct: true,
    conversationKey: 'private:1000000001', importance: 80, createdAt: NOW - 1 * 86400_000, lastSeenAt: NOW - 1 * 86400_000,
  }, CFG, NOW);
  // 公开来源主题「B站和兴趣」
  addMemoryRecord(card, {
    source: 'bili-video', text: 'B站刷到的招牌词娘视频', scope: 'bili', platform: 'bili',
    createdAt: NOW - 60_000, lastSeenAt: NOW - 60_000,
  }, CFG, NOW);

  // 规则档案：规则-*.md 是群安全的规矩档案（_index-group 的「规矩档案」同口径）；
  // 规则细节归档.md 不在该口径里，群视角也不应列。
  fs.mkdirSync(resolveTopicPaths(dir).dir, { recursive: true });
  fs.writeFileSync(path.join(resolveTopicPaths(dir).dir, '规则-群里规矩.md'), '# 规则-群里规矩\n\n- 2026-11-08 [checked] 群里被逗先接一句再停\n');
  fs.writeFileSync(path.join(resolveTopicPaths(dir).dir, '规则细节归档.md'), '# 规则细节归档\n\n- 2026-11-08 该查：具体事实先搜再说\n');

  // 群视角回查热卡 originKind；先把卡落到测试临时目录
  fs.writeFileSync(resolveMemoryCardPaths(dir).json, `${JSON.stringify(card)}\n`);
  rebuildTopics(card, dir, NOW);

  // private（默认）保持原样：三个主题都在，头像含 2 条（私聊+群）且 latest 是私聊日期
  const privDefault = listTopics(dir);
  const privExplicit = listTopics(dir, { view: 'private' });
  assert.deepEqual(privDefault, privExplicit, '不传 options 与 view=private 完全一致（向后兼容）');
  assert.equal(listMemoryTopics, listTopics, 'listMemoryTopics 是 listTopics 的兼容别名');
  const privAvatar = privDefault.find((t) => t.name === '头像');
  assert.ok(privAvatar, '私聊目录应含头像主题');
  assert.equal(privAvatar.facts, 2, '私聊目录头像应统计私聊+群两条事实');
  assert.equal(privAvatar.latest, '2026-11-08', '私聊目录 latest 保持原口径（含私聊事实）');
  assert.ok(privDefault.some((t) => t.name === '这台机器'), '私聊目录应含仅私聊主题');
  assert.ok(privDefault.some((t) => t.name === 'B站和兴趣'), '私聊目录应含公开主题');

  // group：只列有 group/public 事实的主题；头像只统计群事实且 latest 不泄露私聊日期
  const grp = listTopics(dir, { view: 'group' });
  assert.ok(grp.some((t) => t.name === '头像'), '有群事实的头像主题应列出');
  const grpAvatar = grp.find((t) => t.name === '头像');
  assert.equal(grpAvatar.facts, 1, '群视角头像 facts 只算群事实（不泄露私聊条数）');
  assert.equal(grpAvatar.latest, '2026-11-06', '群视角 latest 只取群事实日期（不泄露私聊日期）');
  assert.ok(grp.some((t) => t.name === 'B站和兴趣'), '公开来源主题应列出');
  assert.equal(grp.find((t) => t.name === 'B站和兴趣').facts, 1, '公开来源主题按 public 事实计数');
  assert.ok(!grp.some((t) => t.name === '这台机器'), '仅私聊主题不能出现在群视角目录（名称/条数/日期都不泄露）');
  assert.ok(grp.some((t) => t.name === '规则-群里规矩'), '规则-* 规矩档案与 _index-group 规矩档案同口径保留');
  assert.ok(!grp.some((t) => t.name === '规则细节归档'), '不在规矩档案口径里的规则整理页不应进群目录');

  // fail-closed：热卡不可读时群视角返回空，不回退到私聊主题列表
  const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-topics-list-broken-'));
  fs.mkdirSync(path.join(brokenDir, 'topics'), { recursive: true });
  fs.writeFileSync(path.join(brokenDir, 'topics', '学马.md'), '# 学马\n\n- 2026-11-08 群里聊的学马\n');
  assert.deepEqual(listTopics(brokenDir, { view: 'group' }), [], '热卡缺失时群视角应 fail-closed 返回空');
  assert.equal(listTopics(brokenDir).length, 1, '私聊视角不受影响（保持原样）');
});
