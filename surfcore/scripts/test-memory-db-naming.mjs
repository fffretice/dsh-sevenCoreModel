#!/usr/bin/env node
// 回归：记忆库工具改名（2026-12-07 管理员定名 memory_db_quickSearch / memory_db_deepSearch）
// 覆盖：MCP 工具名/描述、config 开关映射、bridge 新旧端点别名、feature-announce 文案、使用统计兼容旧名。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('ok  ', name); } catch (e) { fail++; console.log('FAIL', name, '—', e?.message ?? e); } };

t('MCP 注册新名，且不再注册旧名', () => {
  const s = read('src/mcp-snowluma-safe.js');
  assert.match(s, /server\.tool\(\s*'memory_db_quickSearch'/);
  assert.match(s, /server\.tool\(\s*'memory_db_deepSearch'/);
  assert.doesNotMatch(s, /server\.tool\(\s*'qq_history_search'/);
  assert.doesNotMatch(s, /server\.tool\(\s*'qq_history_research'/);
});

t('描述写清是本机记忆数据库 + 何时用/例子', () => {
  const s = read('src/mcp-snowluma-safe.js');
  assert.match(s, /你自己的记忆库/);
  assert.match(s, /什么时候用/);
  assert.match(s, /qq_read_group_history/); // 明确区分旧工具
  assert.doesNotMatch(s, /查你自己的历史记录\/记忆/);
  assert.match(s, /QQ 聊天记录/);
  assert.match(s, /这是你的主记忆/);
});

t('config 开关映射跟新名一致', () => {
  const s = read('src/mcp-snowluma-safe.js');
  assert.match(s, /memory_db_quickSearch: 'historySearch'/);
  assert.match(s, /memory_db_deepSearch: 'historyResearch'/);
  assert.doesNotMatch(s, /qq_history_search: 'historySearch'/);
});

t('bridge 支持新旧端点别名', () => {
  const s = read('src/bridge.js');
  assert.match(s, /\/api\/socialV2\/memory-db\/search/);
  assert.match(s, /\/api\/socialV2\/history-search/);
  assert.match(s, /\/api\/socialV2\/memory-db\/research/);
  assert.match(s, /\/api\/socialV2\/history-research/);
});

t('feature-announce 有改名公告、含两个新名与用法提示', () => {
  // state/ 是运行时状态，不随发布包分发；没有时跳过这一项（其余静态断言照跑）。
  if (!fs.existsSync(path.join(ROOT, 'state/feature-announce.json'))) {
    console.log('skip feature-announce：发布包不含 state/feature-announce.json');
    return;
  }
  const d = JSON.parse(read('state/feature-announce.json'));
  const item = (d.items || []).find((x) => x.id === 'memory-db-rename-1207');
  assert.ok(item, 'announce item missing');
  assert.ok(item.announcedAt === null || Number(item.announcedAt) > 0, 'announcedAt 应为 null 或投放时间戳');
  assert.match(item.text, /memory_db_quickSearch/);
  assert.match(item.text, /memory_db_deepSearch/);
  assert.match(item.text, /本机记忆数据库/);
  assert.match(item.text, /我去翻翻/);
});

t('使用统计兼容旧名与新名', () => {
  const s = read('scripts/wiki-usage-stats.mjs');
  assert.match(s, /qq_history_\(search\|research\)/);
  assert.match(s, /memory_db_\(quickSearch\|deepSearch\)/);
});

t('提示词有工具地图，且写清记忆库/QQ历史区别', () => {
  const s = read('src/bridge.js');
  assert.match(s, /function toolGuidePromptLine/);
  assert.match(s, /toolGuide: 'L1'/);
  assert.match(s, /id: 'toolGuide'/);
  assert.match(s, /你自己的记忆，跨平台主库/);
  assert.match(s, /只是 QQ 这个平台的消息日志/);
});

console.log(`\nmemory-db-naming tests: ${pass} passed, ${fail} failed, ${pass + fail} total`);
process.exit(fail ? 1 : 0);
