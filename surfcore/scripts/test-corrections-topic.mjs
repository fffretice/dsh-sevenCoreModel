#!/usr/bin/env node
/**
 * test-corrections-topic.mjs —— build-corrections-topic.mjs 的回归测试
 *
 * 全部在 os.tmpdir() 下的临时目录里跑，不碰生产数据、不碰真实 topics 目录。
 * 覆盖（对应 P2 任务要求）：
 *   ① 负向筛选（valence<0 / type=corrected|negative / 非负向不进来）
 *   ② 按类归并（规则命中进对应主题、未命中落兜底 mocked/other）
 *   ③ 次数 / 最近日期（页面与 stats 口径一致）
 *   ④ 幂等（重复跑：页面/index 字节不变、不重复追加、不重复备份）
 *   ⑤ ≤4000 字（默认上限 + --max-chars 截断）
 *   ⑥ frontmatter 合法（js-yaml 真解析）
 *   ⑦ _index 去重 + 现有行原样保留 + _index-group.md 不碰
 *   ⑧ 无记录不崩（空文件 / 文件不存在都 exit 0）
 *   ⑨ 其它：备份内容、dry-run 不写盘、自述旁证、其它主题页不被覆盖
 *
 * 用法：node scripts/test-corrections-topic.mjs
 * 退出码：0 = 全部通过；1 = 有失败。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import yaml from 'js-yaml';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUILDER = path.join(HERE, 'build-corrections-topic.mjs');
const PAGE_NAME = '我犯过的错';
const TMP_PREFIX = 'corr-topic-test-';
const tmpDirs = [];

// ── 夹具工具 ──────────────────────────────────────────────────────────────
function mkTmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
  tmpDirs.push(dir);
  return dir;
}
function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }
function writeFile(file, content) { ensureDir(path.dirname(file)); fs.writeFileSync(file, content, 'utf8'); }
function readFile(file) { return fs.readFileSync(file, 'utf8'); }
function exists(file) { try { fs.accessSync(file); return true; } catch { return false; } }

function shDay(ms) { return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10); }
function dayOffset(days) { return shDay(Date.now() + days * 86400000); }
function atIso(dateTimeWithOffset) { return Date.parse(dateTimeWithOffset); }

const INDEX_ORIGINAL = [
  '# 记忆主题索引',
  '',
  '> 一行一主题，带一句结论。细节在各主题文件里；记不清就说记不清，别编。',
  '',
  '- **群友A**（3 条，最近 2026-12-01）：和管理员一起养的招牌词娘。',
  '- **表情包**（2 条，最近 2026-11-30）：见过的表情不点评。',
  '',
  '## 规矩档案',
  '- **工具与分享**（4 条）：想自己翻东西就翻。',
  '',
].join('\n');
const GROUP_INDEX_ORIGINAL = '# 记忆主题索引（群聊视角）\n\n- **群友A**（1 条，最近 2026-12-01）：群。\n';
const OTHER_TOPIC = '# 群友A\n\n> 自动整理。\n\n- 2026-12-01 和管理员一起养的招牌词娘。\n';

function makeRecord({
  id, at, situation, evidence = [], type = 'corrected', valence = -1, direct = false,
  key = 'private:1000000001', visibility = 'private', selfNames = [],
} = {}) {
  return {
    id,
    at,
    situation,
    direct: null,
    env: { key, platform: 'qq', visibility, selfNames },
    outcome: {
      goalReached: null,
      feedback: {
        direct,
        valence,
        type,
        confidence: 0.8,
        judge: 'deep',
        evidence: evidence.map((text, i) => ({ from: 'after', personId: '1', name: '主人F', at: at + i, text })),
      },
      cost: {},
    },
  };
}

/** 主夹具：root + memory 目录 + records；返回各路径。 */
function makeMainFixture() {
  const root = mkTmp();
  const memoryDir = path.join(root, 'memory');
  const topicsDir = path.join(memoryDir, 'topics');
  ensureDir(topicsDir);
  writeFile(path.join(topicsDir, '_index.md'), INDEX_ORIGINAL);
  writeFile(path.join(topicsDir, '_index-group.md'), GROUP_INDEX_ORIGINAL);
  writeFile(path.join(topicsDir, '群友A.md'), OTHER_TOPIC);

  // watchlist 夹具：只给规则引用到的编号，避免读真实 PM watchlist 造成不确定
  const watchlist = path.join(root, 'watchlist.md');
  writeFile(watchlist, [
    '# watchlist',
    '',
    '| # | 问题 | 当前状态 | 怎么盯 | 复发记录 |',
    '|---|---|---|---|---|',
    '| 2 | **别应请求太快** | 观察中 | x | y |',
    '| 3 | **私聊内容进群** | 观察中 | x | y |',
    '| 4 | **记得却说不记得** | 观察中 | x | y |',
    '| 9 | **表情包乱用** | 观察中 | x | y |',
    '',
  ].join('\n'));

  const diaryDay = dayOffset(-3);
  writeFile(path.join(memoryDir, 'diary', `${diaryDay}.md`), [
    `# ${diaryDay}`,
    '',
    '今天又被点出来没查记忆就说话，我认错了，以后不这样。',
    '',
  ].join('\n'));
  // 房间目录放在 root/state/room（任务给的 memory/room 在真实环境不存在，脚本要会回落）
  const roomDay = dayOffset(-5);
  writeFile(path.join(root, 'state', 'room', `${roomDay}.md`), [
    `# ${roomDay}`,
    '',
    '今天屋里收拾了一下，记下要买新的笔。', // 含线索词但命中不了主题 → 只计入候选、不进页面
    '',
  ].join('\n'));
  const narrativeDay = dayOffset(-4);
  writeFile(path.join(root, 'state', 'narrative.jsonl'), `${JSON.stringify({ date: narrativeDay, text: '今天把这事想明白了，被点了一下，以后不这样了。', mood: '平静' })}\n`);

  const recordsPath = path.join(root, 'state', 'experience', 'records.jsonl');
  const records = [
    // ① 负向 corrected + direct：记忆主题
    makeRecord({
      id: 'exp_memory_1',
      at: atIso('2026-11-20T12:00:00+08:00'),
      situation: '我明明和你说过不要这样了',
      evidence: ['你怎么又不查记忆，这件事说过很多遍'],
      type: 'corrected', valence: -1, direct: true,
    }),
    // ② 负向 mocked 且无主题命中：兜底「群聊调侃」
    makeRecord({
      id: 'exp_mocked_1',
      at: atIso('2026-11-25T10:00:00+08:00'),
      situation: '[表情]',
      evidence: ['那还是你更费电'],
      type: 'mocked', valence: -1,
      key: 'group:1000000002', visibility: 'public',
    }),
    // ③ 负向 corrected：群边界主题
    makeRecord({
      id: 'exp_group_1',
      at: atIso('2026-12-01T09:00:00+08:00'),
      situation: '群里的规矩',
      evidence: ['私聊的事别在群里说'],
      type: 'corrected', valence: -1,
      key: 'group:1000000002', visibility: 'public',
    }),
    // ④ 正向：不该进
    makeRecord({ id: 'exp_positive_1', at: atIso('2026-11-22T09:00:00+08:00'), situation: '今天聊得很开心', evidence: ['哈哈'], type: 'engaged', valence: 1 }),
    // ⑤ type=negative（valence 0 也按口径算负向）：看视频主题
    makeRecord({
      id: 'exp_media_1',
      at: atIso('2026-11-28T09:00:00+08:00'),
      situation: '看视频只看热评',
      evidence: ['看视频只翻热评，不看画面'],
      type: 'negative', valence: 0,
    }),
    // ⑥ 没有 feedback：不该进
    { id: 'exp_nofb_1', at: atIso('2026-11-23T09:00:00+08:00'), situation: '普通记录', outcome: { feedback: null } },
    // ⑦ 坏行：不该崩，只计 badLines
    '{ this is not json',
  ];
  writeFile(recordsPath, `${records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`);

  return { root, memoryDir, topicsDir, recordsPath, watchlist, diaryDay, roomDay, narrativeDay };
}

function builderSpawnArgs(fixture, extraArgs = [], envOverrides = {}, runOpts = {}) {
  const args = [BUILDER, '--root', fixture.root];
  // 角色路径测试用：不传 --memory-dir，让脚本读 DSH_HOME 里的 current.json。
  if (!runOpts.omitMemoryDir && fixture.memoryDir) args.push('--memory-dir', fixture.memoryDir);
  if (fixture.recordsPath) args.push('--records', fixture.recordsPath);
  if (fixture.watchlist !== undefined) args.push('--watchlist', fixture.watchlist);
  args.push('--json', ...extraArgs);
  const env = {
    ...process.env,
    NODE_USE_ENV_PROXY: '',
    // 夹具默认离线（不碰真实 API）；模型归类测试显式传 CORRECTIONS_TOPIC_MODEL=on + 本地假端点。
    CORRECTIONS_TOPIC_MODEL: 'off',
    ...envOverrides,
  };
  return { args, env };
}

function runBuilder(fixture, extraArgs = [], envOverrides = {}, runOpts = {}) {
  const { args, env } = builderSpawnArgs(fixture, extraArgs, envOverrides, runOpts);
  const res = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 120000, env });
  let stats = null;
  try { stats = JSON.parse(String(res.stdout || '').trim()); } catch {}
  return { res, stats };
}

/** 异步版（模型测试用）：spawnSync 会阻塞测试进程的事件循环，本地假模型服务就没法响应。 */
function runBuilderAsync(fixture, extraArgs = [], envOverrides = {}, runOpts = {}) {
  const { args, env } = builderSpawnArgs(fixture, extraArgs, envOverrides, runOpts);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => {
      let stats = null;
      try { stats = JSON.parse(String(stdout).trim()); } catch {}
      resolve({ res: { status, stdout, stderr }, stats });
    });
  });
}

function pagePathOf(fixture) { return path.join(fixture.topicsDir, `${PAGE_NAME}.md`); }
function indexPathOf(fixture) { return path.join(fixture.topicsDir, '_index.md'); }
function backupDirsOf(fixture) {
  const dir = path.join(fixture.root, 'state', 'backups');
  try { return fs.readdirSync(dir).filter((f) => f.startsWith('corrections-topic-')).sort(); } catch { return []; }
}
function parseFrontmatter(page) {
  const m = String(page).match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(m, '页面应有 YAML frontmatter');
  return yaml.load(m[1]);
}
function indexTopicLines(index) {
  return index.split('\n').filter((l) => /^- \*\*我犯过的错\*\*/.test(l));
}

// ── 测试框架 ──────────────────────────────────────────────────────────────
let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (e) {
    failures.push({ name, error: e });
    console.error(`FAIL ${name}\n     ${String(e?.stack || e?.message || e).split('\n').slice(0, 6).join('\n     ')}`);
  }
}

// ── ① 负向筛选 ────────────────────────────────────────────────────────────
const main = makeMainFixture();
const first = runBuilder(main);
const pagePath = pagePathOf(main);
const indexPath = indexPathOf(main);

test('① 负向筛选：只收负向/type=corrected|negative，坏行不崩', () => {
  assert.equal(first.res.status, 0, `builder 应 exit 0；stderr=${first.res.stderr}`);
  assert.ok(first.stats, '应输出 JSON 统计');
  assert.equal(first.stats.ok, true);
  assert.equal(first.stats.records.total, 7, '7 行里含 1 条坏行');
  assert.equal(first.stats.records.badLines, 1, '坏行只计数不崩');
  assert.equal(first.stats.events, 4, '负向事件 = exp_memory_1 / exp_mocked_1 / exp_group_1 / exp_media_1');
  const page = readFile(pagePath);
  for (const id of ['exp_memory_1', 'exp_mocked_1', 'exp_group_1', 'exp_media_1']) {
    assert.ok(page.includes(id), `页面应含 ${id} 的 evidence`);
  }
  assert.ok(!page.includes('exp_positive_1'), '正向记录不该出现');
  assert.ok(!page.includes('exp_nofb_1'), '没有 feedback 的记录不该出现');
});

// ── ② 按类归并 ────────────────────────────────────────────────────────────
test('② 按类归并：命中规则进主题，未命中落兜底', () => {
  const page = readFile(pagePath);
  assert.ok(page.includes('### 记忆没查/记不住（1 次'), '记忆主题应归并 exp_memory_1');
  assert.ok(page.includes('### 群边界/私聊外泄（1 次'), '群边界主题应归并 exp_group_1');
  assert.ok(page.includes('### 看视频/看图不认真（1 次'), '看视频主题应归并 exp_media_1');
  assert.ok(page.includes('## 兜底（未归类 / 低置信，放最后）'), '应有兜底小节');
  assert.ok(page.includes('### 群聊调侃（1 次'), 'mocked 且无主题命中应落「群聊调侃」兜底');
  assert.equal((page.match(/^### /gm) || []).length, 4, '本夹具应有 4 个主题小节');
  const themeLabels = first.stats.themes.map((t) => t.label);
  assert.deepEqual(themeLabels.sort(), ['群聊调侃', '看视频/看图不认真', '记忆没查/记不住', '群边界/私聊外泄'].sort());
});

// ── ③ 次数 / 最近日期 ──────────────────────────────────────────────────────
test('③ 次数/最近日期：页面与 stats 口径一致', () => {
  assert.equal(first.stats.themeCountPrimary, 3, '3 个主主题');
  const byId = Object.fromEntries(first.stats.themes.map((t) => [t.id, t]));
  assert.equal(byId['media'].count, 1);
  assert.equal(byId['media'].latest, '2026-11-28');
  assert.equal(byId['group-boundary'].count, 1);
  assert.equal(byId['group-boundary'].latest, '2026-12-01');
  // 记忆主题有 1 条记录 + 1 段日记旁证，最近日期取两者最大
  const expectedMemoryLatest = [main.diaryDay, '2026-11-20'].sort().pop();
  assert.equal(byId['memory'].count, 1);
  assert.equal(byId['memory'].selfCount, 1);
  assert.equal(byId['memory'].latest, expectedMemoryLatest);
  const page = readFile(pagePath);
  assert.ok(page.includes(`### 记忆没查/记不住（1 次，最近 ${expectedMemoryLatest}）`), '页面主题头的最近日期应与 stats 一致');
  assert.ok(page.includes(`### 看视频/看图不认真（1 次，最近 2026-11-28）`));
  assert.equal(first.stats.coverage.recordFirstDay, '2026-11-20');
  assert.equal(first.stats.coverage.recordLastDay, '2026-12-01');
});

// ── ④ 幂等 ────────────────────────────────────────────────────────────────
test('④ 幂等：重复运行页面/索引字节不变、不重复追加、不重复备份', () => {
  const page1 = readFile(pagePath);
  const index1 = readFile(indexPath);
  const backups1 = backupDirsOf(main);
  assert.equal(backups1.length, 1, '首次写入应留 1 个备份目录');
  const second = runBuilder(main);
  assert.equal(second.res.status, 0);
  assert.equal(second.stats.written, false, '第二次不应写盘');
  assert.equal(readFile(pagePath), page1, '页面字节不变');
  assert.equal(readFile(indexPath), index1, '索引字节不变');
  assert.equal(indexTopicLines(readFile(indexPath)).length, 1, '索引里本页行仍只有 1 行');
  assert.equal(backupDirsOf(main).length, 1, '没改动就不该新增备份');
});

// ── ⑤ ≤4000 字 ────────────────────────────────────────────────────────────
test('⑤ ≤4000 字：默认上限与 --max-chars 截断都不超', () => {
  const page = readFile(pagePath);
  assert.ok(first.stats.page.chars <= 4000, `默认页 ${first.stats.page.chars} 字应 ≤4000`);
  assert.equal(first.stats.page.chars, Array.from(page).length, 'stats 字数与页面实际字数一致');
  // 大夹具 + 小上限：强制走截断路径
  const big = makeBigFixture(40);
  const res = runBuilder(big, ['--max-chars', '1200']);
  assert.equal(res.res.status, 0, `截断路径应成功；stderr=${res.res.stderr}`);
  const bigPage = readFile(pagePathOf(big));
  assert.ok(Array.from(bigPage).length <= 1200, `截断后 ${Array.from(bigPage).length} 字应 ≤1200`);
  assert.ok(res.stats.trimmed.recent || res.stats.trimmed.themes, '应记录发生了截断');
  assert.equal(parseFrontmatter(bigPage).type, 'topic', '截断后 frontmatter 仍合法');
});

// ── ⑥ frontmatter 合法 ────────────────────────────────────────────────────
test('⑥ frontmatter：js-yaml 可解析且字段齐全', () => {
  const fm = parseFrontmatter(readFile(pagePath));
  assert.equal(fm.title, PAGE_NAME);
  assert.equal(fm.type, 'topic');
  assert.equal(fm.salience, 1);
  const dayStr = fm.date instanceof Date ? fm.date.toISOString().slice(0, 10) : String(fm.date).slice(0, 10);
  assert.match(dayStr, /^\d{4}-\d{2}-\d{2}$/, `date 应为 YYYY-MM-DD，实际：${fm.date}`);
  assert.equal(typeof fm.summary, 'string');
  assert.ok(Array.isArray(fm.evidence) && fm.evidence.length > 0, 'evidence 应是非空数组');
  assert.ok(Array.isArray(fm.tags) && fm.tags.includes('纠正'));
});

// ── ⑦ _index 去重 / 保留 / 不碰 group 索引 ─────────────────────────────────
test('⑦ _index：只加一行、格式匹配、现有行与 _index-group 原样保留', () => {
  const index = readFile(indexPath);
  const lines = indexTopicLines(index);
  assert.equal(lines.length, 1, '本页索引行只能有 1 行');
  const m = lines[0].match(/^- \*\*我犯过的错\*\*（(\d+) 条，最近 (\d{4}-\d{2}-\d{2})）：/);
  assert.ok(m, `索引行格式应为「- **我犯过的错**（N 条，最近 D）：…」，实际：${lines[0]}`);
  assert.equal(Number(m[1]), first.stats.page.facts, '索引 N 应等于页面 - 日期行数');
  assert.equal(m[2], first.stats.page.latest, '索引最近日期应等于页面第一条日期行');
  for (const keep of ['- **群友A**（3 条，最近 2026-12-01）：和管理员一起养的招牌词娘。',
    '- **表情包**（2 条，最近 2026-11-30）：见过的表情不点评。',
    '## 规矩档案', '- **工具与分享**（4 条）：想自己翻东西就翻。']) {
    assert.ok(index.includes(keep), `原有内容应保留：${keep}`);
  }
  assert.equal(readFile(path.join(main.topicsDir, '_index-group.md')), GROUP_INDEX_ORIGINAL, '_index-group.md 不应被改');
  assert.equal(readFile(path.join(main.topicsDir, '群友A.md')), OTHER_TOPIC, '其它主题页不应被覆盖');
});

// ── ⑧ 无记录不崩 ──────────────────────────────────────────────────────────
test('⑧ 无记录/缺文件：exit 0、统计 events=0、索引不乱动', () => {
  const root = mkTmp();
  const memoryDir = path.join(root, 'memory');
  ensureDir(path.join(memoryDir, 'topics'));
  writeFile(path.join(memoryDir, 'topics', '_index.md'), INDEX_ORIGINAL);
  const emptyRecords = path.join(root, 'state', 'experience', 'records.jsonl');
  writeFile(emptyRecords, '');
  const fixture = { root, memoryDir, topicsDir: path.join(memoryDir, 'topics'), recordsPath: emptyRecords, watchlist: path.join(root, 'no-watchlist.md') };
  const res = runBuilder(fixture);
  assert.equal(res.res.status, 0, `空记录应 exit 0；stderr=${res.res.stderr}`);
  assert.equal(res.stats.ok, true);
  assert.equal(res.stats.events, 0);
  assert.ok(exists(pagePathOf(fixture)), '首次空数据应能建出「暂无记录」页');
  assert.ok(readFile(pagePathOf(fixture)).includes('暂无被纠正记录'));
  assert.equal(res.stats.index.action, 'skipped-empty', '没有事件时不动索引');
  assert.equal(readFile(path.join(fixture.topicsDir, '_index.md')), INDEX_ORIGINAL, '索引应保持原样');
  // records.jsonl 根本不存在也不能崩
  const missing = runBuilder({ ...fixture, recordsPath: path.join(root, 'state', 'experience', 'missing.jsonl') });
  assert.equal(missing.res.status, 0, 'records 缺文件也应 exit 0');
  assert.equal(missing.stats.events, 0);
  assert.ok(missing.stats.warnings.some((w) => w.includes('records.jsonl')), '应给出缺文件告警');
});

// ── ⑨ 备份 / dry-run / 自述旁证 ────────────────────────────────────────────
test('⑨ 备份：改前把原 _index 备份进 state/backups/corrections-topic-<ts>/', () => {
  const backups = backupDirsOf(main);
  assert.equal(backups.length, 1);
  const dir = path.join(main.root, 'state', 'backups', backups[0]);
  assert.ok(fs.existsSync(path.join(dir, 'manifest.json')), '备份目录应有 manifest.json');
  assert.equal(readFile(path.join(dir, '_index.md')), INDEX_ORIGINAL, '备份的 _index 应是改前原文');
});

test('⑨ dry-run：只算不写（页面/索引/备份都不产生）', () => {
  const root = mkTmp();
  const memoryDir = path.join(root, 'memory');
  ensureDir(path.join(memoryDir, 'topics'));
  writeFile(path.join(memoryDir, 'topics', '_index.md'), INDEX_ORIGINAL);
  const recordsPath = path.join(root, 'state', 'experience', 'records.jsonl');
  writeFile(recordsPath, `${JSON.stringify(makeRecord({ id: 'exp_dry_1', at: Date.now() - 86400000, situation: '被点出来没查记忆', evidence: ['又不查记忆'] }))}\n`);
  const fixture = { root, memoryDir, topicsDir: path.join(memoryDir, 'topics'), recordsPath, watchlist: path.join(root, 'none.md') };
  const res = runBuilder(fixture, ['--dry-run']);
  assert.equal(res.res.status, 0);
  assert.equal(res.stats.dryRun, true);
  assert.ok(!exists(pagePathOf(fixture)), 'dry-run 不应写页面');
  assert.equal(readFile(path.join(fixture.topicsDir, '_index.md')), INDEX_ORIGINAL, 'dry-run 不应改索引');
  assert.deepEqual(backupDirsOf(fixture), [], 'dry-run 不应建备份');
});

test('⑨ 自述旁证：日记/房间/叙事路径可解析，匹配到主题的才进页面', () => {
  assert.equal(first.stats.selfNarrative.used, 1, '仅日记那段命中记忆主题');
  assert.equal(first.stats.selfNarrative.bySource.diary, 1);
  assert.ok(first.stats.selfNarrative.dirs.diary, '日记目录应解析到 memory/diary');
  assert.ok(first.stats.selfNarrative.dirs.room, '房间目录应回落到 root/state/room');
  assert.ok(first.stats.selfNarrative.dirs.narrative, '叙事文件应回落到 root/state/narrative.jsonl');
  const page = readFile(pagePath);
  assert.ok(/diary:\d{4}-\d{2}-\d{2}:[0-9a-f]{8}/.test(page), '页面应带 diary: 证据 id');
});

// ── 大夹具（截断测试用）──────────────────────────────────────────────────
function makeBigFixture(n) {
  const root = mkTmp();
  const memoryDir = path.join(root, 'memory');
  ensureDir(path.join(memoryDir, 'topics'));
  const recordsPath = path.join(root, 'state', 'experience', 'records.jsonl');
  const themes = [
    ['又被说没查记忆，这件事说过很多遍', '你到底记不记得'],
    ['看视频只翻热评不看画面', '弹幕和字幕代替不了画面'],
    ['私聊的事又带到群里说', '群里别转述'],
    ['表情包又点评了常见的', '这张你见过很多次了'],
    ['说话鱼味太重，括号太多', '句尾别老加句号'],
  ];
  const lines = [];
  for (let i = 0; i < n; i += 1) {
    const [situation, ev] = themes[i % themes.length];
    lines.push(JSON.stringify(makeRecord({
      id: `exp_big_${i}`,
      at: atIso('2026-11-01T12:00:00+08:00') + i * 86400000,
      situation: `${situation} ${'补充说明'.repeat(6)}`,
      evidence: [`${ev} ${'这是一段很长的纠正原文。'.repeat(5)}`],
      type: i % 3 === 0 ? 'mocked' : 'corrected',
      valence: -1,
    })));
  }
  writeFile(recordsPath, `${lines.join('\n')}\n`);
  return { root, memoryDir, topicsDir: path.join(memoryDir, 'topics'), recordsPath, watchlist: path.join(root, 'none.md') };
}


// ── 模型归类夹具（假模型：本地 HTTP，不花真钱） ─────────────────────────
function startMockModel(responder, { usage = { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 } } = {}) {
  const state = { requests: 0, payloads: [] };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      state.requests += 1;
      let body = null;
      try { body = JSON.parse(raw); } catch {}
      const userContent = (body?.messages || []).find((m) => m.role === 'user')?.content || '';
      let userPayload = null;
      try { userPayload = JSON.parse(userContent); } catch {}
      state.payloads.push(userPayload);
      let reply;
      try { reply = responder({ body, userPayload, state }); } catch { reply = { __httpStatus: 500 }; }
      if (reply && reply.__httpStatus) {
        res.writeHead(reply.__httpStatus, { 'Content-Type': 'application/json' });
        res.end('{"error":"mock"}');
        return;
      }
      const content = typeof reply === 'string' ? reply : JSON.stringify(reply);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'mock-1', object: 'chat.completion', model: 'mock-flash',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage,
      }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        state,
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => {
          try { server.closeAllConnections?.(); } catch {}
          server.close(() => done());
        }),
      });
    });
  });
}

/** 模型夹具：a/b 词表命不中（交给模型），c 是词表能命中的视频主题（失败回退时用）。 */
function makeModelFixture() {
  const root = mkTmp();
  const memoryDir = path.join(root, 'memory');
  ensureDir(path.join(memoryDir, 'topics'));
  writeFile(path.join(memoryDir, 'topics', '_index.md'), INDEX_ORIGINAL);
  const recordsPath = path.join(root, 'state', 'experience', 'records.jsonl');
  const records = [
    makeRecord({ id: 'exp_model_a', at: atIso('2026-11-26T10:00:00+08:00'), situation: '这个事我没弄好', evidence: ['下次仔细点'], type: 'corrected', valence: -1 }),
    makeRecord({ id: 'exp_model_b', at: atIso('2026-11-27T10:00:00+08:00'), situation: '刚那个回复有点乱', evidence: ['捋一捋'], type: 'corrected', valence: -1 }),
    makeRecord({ id: 'exp_model_c', at: atIso('2026-11-28T10:00:00+08:00'), situation: '看视频只翻热评不看画面', evidence: ['画面才是重点'], type: 'negative', valence: 0 }),
  ];
  writeFile(recordsPath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return { root, memoryDir, topicsDir: path.join(memoryDir, 'topics'), recordsPath, watchlist: path.join(root, 'none.md') };
}

function writeModelConfig(fixture, mockUrl) {
  writeFile(path.join(fixture.root, 'config.json'), `${JSON.stringify({
    webSearch: { apiKey: 'test-key', baseURL: mockUrl, model: 'mock-flash', timeoutMs: 10000 },
  }, null, 2)}\n`);
}

const MODEL_REPLY = { exp_model_a: 'thoroughness', exp_model_b: 'other', exp_model_c: 'media' };
function mockReplyFor({ userPayload }) {
  return {
    results: (userPayload?.events || []).map((e) => ({
      id: e.id,
      theme: MODEL_REPLY[e.id] || 'other',
      confidence: MODEL_REPLY[e.id] && MODEL_REPLY[e.id] !== 'other' ? 0.82 : 0.4,
      reason: 'mock 判断',
    })),
  };
}

async function testAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (e) {
    failures.push({ name, error: e });
    console.error(`FAIL ${name}\n     ${String(e?.stack || e?.message || e).split('\n').slice(0, 8).join('\n     ')}`);
  }
}

// ── ⑩ 模型归类路径（注入假模型） ─────────────────────────────────────────
await testAsync('⑩ 模型归类：假模型批量归类缓存未命中事件、写缓存、成本 ≤¥0.02', async () => {
  const mock = await startMockModel(mockReplyFor);
  try {
    const fixture = makeModelFixture();
    writeModelConfig(fixture, mock.url);
    const res = await runBuilderAsync(fixture, [], { CORRECTIONS_TOPIC_MODEL: 'on' });
    assert.equal(res.res.status, 0, `stderr=${res.res.stderr}`);
    assert.ok(res.stats, '应输出 JSON 统计');
    assert.equal(mock.state.requests, 1, '≤40 条事件应一次批量调用');
    const c = res.stats.classification;
    assert.equal(c.enabled, true);
    assert.equal(c.switchSource, 'env');
    assert.equal(c.degraded, false, `不该降级：${c.reason}`);
    assert.equal(c.calls, 1);
    assert.equal(c.batches, 1);
    assert.equal(c.modelEvents, 3, '3 条都应由模型归类');
    assert.equal(c.modelFallbackEvents, 1, '其中 exp_model_b 被模型归到兜底 other');
    assert.equal(c.modelRatio, 1);
    assert.equal(c.cacheHits, 0);
    assert.equal(c.staticFallbackEvents, 0);
    assert.equal(c.unclassifiedEvents, 1);
    assert.equal(c.mockedEvents, 0);
    assert.equal(c.unclassifiedRate, 0.3333, '未归类率按 other 兜底主题算，不是按来源算');
    assert.ok(c.costCny > 0 && c.costCny <= 0.02, `单批成本应 ≤¥0.02：${c.costCny}`);
    assert.equal(res.stats.memory.source, 'arg');
    const cacheFile = path.join(fixture.root, 'state', 'corrections-topic-cache.json');
    assert.ok(fs.existsSync(cacheFile), '应写归类缓存');
    const cache = JSON.parse(readFile(cacheFile));
    assert.equal(Object.keys(cache.entries).length, 3);
    assert.equal(cache.entries.exp_model_a.themeId, 'thoroughness');
    assert.equal(cache.entries.exp_model_b.themeId, '__other__');
    const page = readFile(pagePathOf(fixture));
    assert.ok(page.includes('### 翻查/执行不彻底（1 次'), '模型归类结果应进页面');
    assert.ok(page.includes('模型归类 3 条'), '页面说明应写模型归类统计');
    assert.ok(page.includes('未归类（other）1 条（33%）'), '页面应写未归类率');
    const payload = mock.state.payloads[0];
    assert.equal(payload.themes.length, 11, '模型输入应有 11 个候选主题');
    assert.deepEqual(payload.events.map((e) => e.id).sort(), ['exp_model_a', 'exp_model_b', 'exp_model_c']);
    assert.ok(!payload.events.some((e) => 'evidence' in e || 'matchText' in e), '模型输入只给 situation 摘要，不给 evidence');
  } finally { await mock.close(); }
});

// ── ⑪ 缓存幂等 ────────────────────────────────────────────────────────────
await testAsync('⑪ 缓存幂等：重复运行不再调模型、页面字节不变', async () => {
  const mock = await startMockModel(mockReplyFor);
  try {
    const fixture = makeModelFixture();
    writeModelConfig(fixture, mock.url);
    const first = await runBuilderAsync(fixture, [], { CORRECTIONS_TOPIC_MODEL: 'on' });
    assert.equal(first.res.status, 0, `stderr=${first.res.stderr}`);
    assert.equal(mock.state.requests, 1);
    const page1 = readFile(pagePathOf(fixture));
    const second = await runBuilderAsync(fixture, [], { CORRECTIONS_TOPIC_MODEL: 'on' });
    assert.equal(second.res.status, 0, `stderr=${second.res.stderr}`);
    assert.equal(mock.state.requests, 1, '缓存命中后不应再请求模型');
    const c = second.stats.classification;
    assert.equal(c.calls, 0);
    assert.equal(c.cacheHits, 3);
    assert.equal(c.modelEvents, 3);
    assert.equal(c.costCny, 0);
    assert.equal(second.stats.written, false);
    assert.equal(readFile(pagePathOf(fixture)), page1, '页面字节不变');
    // 显式关闭模型：不复用缓存，离线模式回到纯词表
    const off = await runBuilderAsync(fixture, ['--model-mode', 'off'], { CORRECTIONS_TOPIC_MODEL: 'on' });
    assert.equal(off.res.status, 0);
    assert.equal(off.stats.classification.cacheHits, 0, 'off 模式不应复用模型缓存');
    assert.equal(off.stats.classification.modelEvents, 0);
    assert.equal(off.stats.classification.wordlistEvents, 1);
    assert.equal(mock.state.requests, 1, 'off 模式也不应再请求模型');
  } finally { await mock.close(); }
});

// ── ⑫ 模型失败回退词表 ────────────────────────────────────────────────────
await testAsync('⑫ 模型失败/无 key：回退词表并显式标 degraded，页面照常生成', async () => {
  const mock = await startMockModel(() => ({ __httpStatus: 500 }));
  try {
    const fixture = makeModelFixture();
    writeModelConfig(fixture, mock.url);
    const res = await runBuilderAsync(fixture, [], { CORRECTIONS_TOPIC_MODEL: 'on' });
    assert.equal(res.res.status, 0, `模型失败也必须 exit 0；stderr=${res.res.stderr}`);
    const c = res.stats.classification;
    assert.equal(c.calls, 1);
    assert.equal(c.degraded, true);
    assert.equal(c.reason, 'http_500');
    assert.equal(c.modelEvents, 0);
    assert.equal(c.modelRatio, 0);
    assert.equal(c.wordlistEvents, 1);
    assert.equal(c.staticFallbackEvents, 2);
    assert.equal(c.unclassifiedEvents, 2);
    assert.equal(c.unclassifiedRate, 0.6667);
    const page = readFile(pagePathOf(fixture));
    assert.ok(page.includes('### 看视频/看图不认真（1 次'), '词表兜底的主题仍应进页面');
    assert.ok(page.includes('已降级为词表离线'), '页面应标降级');
  } finally { await mock.close(); }

  // 无 key：一次请求都不发，degraded=no_key
  const fixture2 = makeModelFixture();
  const res2 = await runBuilderAsync(fixture2, [], { CORRECTIONS_TOPIC_MODEL: 'on', DEEPSEEK_API_KEY: '' });
  assert.equal(res2.res.status, 0, `stderr=${res2.res.stderr}`);
  const c2 = res2.stats.classification;
  assert.equal(c2.degraded, true);
  assert.equal(c2.reason, 'no_key');
  assert.equal(c2.calls, 0);
  assert.equal(c2.modelEvents, 0);
});

// ── ⑬ 开关 / 离线模式 / 未归类率 ─────────────────────────────────────────
await testAsync('⑬ 开关：环境变量或 CLI 关闭后不请求模型；统计未归类率', async () => {
  const mock = await startMockModel(() => { throw new Error('off 时不应请求模型'); });
  try {
    const fixture = makeModelFixture();
    writeModelConfig(fixture, mock.url);
    const res = runBuilder(fixture, [], { CORRECTIONS_TOPIC_MODEL: 'off' });
    assert.equal(res.res.status, 0, `stderr=${res.res.stderr}`);
    assert.equal(mock.state.requests, 0, '关闭后不应请求模型');
    const c = res.stats.classification;
    assert.equal(c.enabled, false);
    assert.equal(c.mode, 'offline');
    assert.equal(c.degraded, false);
    assert.equal(c.modelEvents, 0);
    assert.equal(c.modelRatio, 0);
    assert.equal(c.wordlistEvents, 1);
    assert.equal(c.staticFallbackEvents, 2);
    assert.equal(c.unclassifiedEvents, 2);
    assert.equal(c.unclassifiedRate, 0.6667);
    // CLI --model-mode off 优先级最高（即使环境变量是 on）
    const fixture2 = makeModelFixture();
    writeModelConfig(fixture2, mock.url);
    const res2 = runBuilder(fixture2, ['--model-mode', 'off'], { CORRECTIONS_TOPIC_MODEL: 'on' });
    assert.equal(res2.res.status, 0);
    assert.equal(mock.state.requests, 0);
    assert.equal(res2.stats.classification.enabled, false);
    assert.equal(res2.stats.classification.switchSource, 'arg');
  } finally { await mock.close(); }
});

// ── ⑭ 角色路径来自 current.json ──────────────────────────────────────────
await testAsync('⑭ 角色路径：默认 memory 读 current.json；缺失才回退旧路径并告警', async () => {
  const dsh = mkTmp();
  const charDir = path.join(dsh, 'char-alt');
  ensureDir(charDir);
  const charMemory = path.join(charDir, 'memory');
  ensureDir(path.join(charMemory, 'topics'));
  writeFile(path.join(dsh, 'surfcore', 'characters', 'current.json'), `${JSON.stringify({ id: 'char-alt', dir: charDir })}\n`);
  const root = mkTmp();
  const recordsPath = path.join(root, 'state', 'experience', 'records.jsonl');
  writeFile(recordsPath, `${JSON.stringify(makeRecord({ id: 'exp_char_1', at: atIso('2026-11-26T10:00:00+08:00'), situation: '又不查记忆', evidence: ['说过很多遍'] }))}\n`);
  const fixture = { root, memoryDir: charMemory, topicsDir: path.join(charMemory, 'topics'), recordsPath, watchlist: path.join(root, 'none.md') };
  const res = runBuilder(fixture, [], { DSH_HOME: dsh }, { omitMemoryDir: true });
  assert.equal(res.res.status, 0, `stderr=${res.res.stderr}`);
  assert.equal(res.stats.memory.source, 'current.json');
  assert.equal(res.stats.memory.path, charMemory);
  assert.ok(fs.existsSync(path.join(charMemory, 'topics', `${PAGE_NAME}.md`)), '页面应写到 current.json 指向角色的 memory/topics');

  // 没有 current.json：回退旧路径（char-example）并 warning
  const dsh2 = mkTmp();
  const root2 = mkTmp();
  const records2 = path.join(root2, 'state', 'experience', 'records.jsonl');
  writeFile(records2, `${JSON.stringify(makeRecord({ id: 'exp_char_2', at: atIso('2026-11-27T10:00:00+08:00'), situation: '看视频只翻热评', evidence: ['画面'] }))}\n`);
  const fixture2 = { root: root2, memoryDir: null, recordsPath: records2, watchlist: path.join(root2, 'none.md') };
  const res2 = runBuilder(fixture2, [], { DSH_HOME: dsh2 }, { omitMemoryDir: true });
  assert.equal(res2.res.status, 0, `stderr=${res2.res.stderr}`);
  const legacyMemory = path.join(dsh2, 'surfcore', 'characters', 'char-example', 'memory');
  assert.equal(res2.stats.memory.source, 'fallback');
  assert.equal(res2.stats.memory.path, legacyMemory);
  assert.ok(res2.stats.warnings.some((w) => w.includes('回退旧路径')), '回退旧路径应打印 warning');
  assert.ok(fs.existsSync(path.join(legacyMemory, 'topics', `${PAGE_NAME}.md`)), '回退路径也应生成页面');
});


// ── ⑮ 成本：每日新增 ≤100 条在默认预算内 ────────────────────────────────
await testAsync('⑮ 成本：100 条/天在默认 ¥0.02 预算内一次归类（40/批 × 3）', async () => {
  const usage = { prompt_tokens: 1400, completion_tokens: 1050, total_tokens: 2450 };
  const mock = await startMockModel(({ userPayload }) => ({
    results: (userPayload?.events || []).map((e) => ({ id: e.id, theme: 'memory', confidence: 0.8, reason: 'mock' })),
  }), { usage });
  try {
    const fixture = makeModelFixture();
    const lines = [];
    for (let i = 0; i < 100; i += 1) {
      lines.push(JSON.stringify(makeRecord({
        id: `exp_cost_${i}`,
        at: atIso('2026-11-01T12:00:00+08:00') + i * 60000,
        situation: `第 ${i} 条没弄好的事`,
        evidence: [],
        type: 'corrected', valence: -1,
      })));
    }
    writeFile(fixture.recordsPath, `${lines.join('\n')}\n`);
    writeModelConfig(fixture, mock.url);
    const res = await runBuilderAsync(fixture, [], { CORRECTIONS_TOPIC_MODEL: 'on' });
    assert.equal(res.res.status, 0, `stderr=${res.res.stderr}`);
    assert.equal(mock.state.requests, 3, '100 条应按 40/批 分 3 次调用');
    const c = res.stats.classification;
    assert.equal(c.calls, 3);
    assert.equal(c.batches, 3);
    assert.equal(c.modelEvents, 100);
    assert.equal(c.modelRatio, 1);
    assert.equal(c.budgetCny, 0.02);
    assert.equal(c.budgetStopped, false, '默认预算应覆盖 100 条新增');
    assert.equal(c.degraded, false);
    assert.ok(c.costCny > 0 && c.costCny <= 0.02, `100 条成本应 ≤¥0.02：${c.costCny}`);
    assert.ok(Math.abs(c.costCny - 0.0105) < 1e-9, `按 mock usage 与 config 定价算成本：${c.costCny}`);
  } finally { await mock.close(); }
});

// ── 收尾 ──────────────────────────────────────────────────────────────────
for (const dir of tmpDirs) {
  const abs = path.resolve(dir);
  if (!abs.startsWith(path.resolve(os.tmpdir()) + path.sep) || !path.basename(abs).startsWith(TMP_PREFIX)) continue;
  try { fs.rmSync(abs, { recursive: true, force: true }); } catch {}
}

const total = passed + failures.length;
console.log(`\ncorrections-topic tests: ${passed}/${total} passed`);
if (failures.length) {
  console.error(`FAILED: ${failures.map((f) => f.name).join(' | ')}`);
  process.exitCode = 1;
}
