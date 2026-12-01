// 记忆检索带图（2026-11-22）：把「这条记忆带图」从记忆卡带到检索结果里。
//
// 背景：她记得某件事，但以前检索只看主题 md 里的一行文字——「那件事带着一张图」丢了。
// 上游已经把 media 指针写进记忆记录（只存 kind/albumId/messageId/desc，图本体在
// state/album/），这层负责：检索命中时把指针一起返回 + 拼出相册里的真实文件路径，
// 并保证**没带图的输出和以前逐字一致**。
//
// 本文件不联网、不碰真实数据（真实数据只做只读冒烟；不存在就跳过）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REAL_MEMORY = path.join(process.env.HOME || os.homedir(), '.dsh/surfcore/characters/char-example/memory');

const { searchTopics, readTopic, listTopics } = await import(path.join(ROOT, 'src/memory-topics.js'));
const { formatMediaMarker, projectMediaList, loadAlbumIndex } = await import(path.join(ROOT, 'src/memory-media.js'));

let failures = 0;
function test(name, run) {
  try { run(); console.log('PASS', name); }
  catch (error) { failures += 1; console.error('FAIL', name, '—', error?.stack ?? error); }
}

// ── 夹具：一条带图记录 + 一条普通记录，相册里真有这张图 ─────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memmedia-recall-'));
const memDir = path.join(tmp, 'memory');
const albumDir = path.join(tmp, 'album');
fs.mkdirSync(path.join(memDir, 'topics'), { recursive: true });
fs.mkdirSync(albumDir, { recursive: true });
fs.writeFileSync(path.join(albumDir, 'ptest1.jpg'), 'fake-jpg-bytes');
fs.writeFileSync(path.join(albumDir, 'index.json'), JSON.stringify([
  { id: 'ptest1', file: 'ptest1.jpg', at: Date.now(), note: '香名江女仆装', from: '管理员', key: 'group:1', messageId: '-1000000019' },
]));
const topicBody = [
  '# 学马',
  '',
  '## 摘要',
  '- 主要聊学园偶像大师。',
  '',
  '- 2026-11-19 氷渡香名江呀，学马刚实装的新角色，千奈家的女仆（',
  '- 2026-11-19 单机游戏还要抽卡池也太奇怪了吧',
  '',
].join('\n');
fs.writeFileSync(path.join(memDir, 'topics', '学马.md'), topicBody);
const card = {
  version: 1,
  records: [
    {
      id: 'mem_test1',
      createdAt: '2026-11-19T09:12:00.000Z',
      text: '氷渡香名江呀，学马刚实装的新角色，千奈家的女仆（',
      media: [{ kind: 'image', messageId: '-1000000019', desc: '香名江女仆装' }],
    },
    { id: 'mem_test2', createdAt: '2026-11-19T09:13:00.000Z', text: '单机游戏还要抽卡池也太奇怪了吧' },
  ],
};
const writeCard = () => fs.writeFileSync(path.join(memDir, 'memory-card.json'), JSON.stringify(card));
writeCard();

// ── 检索结果 ────────────────────────────────────────────────────────────────
test('带图命中：line 不变，media 带齐 {kind, albumId, messageId, desc, path}', () => {
  const hits = searchTopics(memDir, '香名江', 12, { albumDir });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].topic, '学马');
  assert.equal(hits[0].line, '2026-11-19 氷渡香名江呀，学马刚实装的新角色，千奈家的女仆（');
  const media = hits[0].media;
  assert.ok(Array.isArray(media) && media.length === 1);
  assert.deepEqual(Object.keys(media[0]).sort(), ['albumId', 'desc', 'kind', 'messageId', 'path']);
  assert.equal(media[0].kind, 'image');
  assert.equal(media[0].albumId, 'ptest1', 'messageId 要能反查回相册 id');
  assert.equal(media[0].messageId, '-1000000019');
  assert.equal(media[0].desc, '香名江女仆装');
  assert.equal(media[0].path, path.join(albumDir, 'ptest1.jpg'), '要拼出相册里的真实路径');
  // MCP 检索结果里：相册 id + 真实路径都给（一个能发、一个能看）
  assert.equal(formatMediaMarker(media),
    ` 📎1张图（album:ptest1 · ${path.join(albumDir, 'ptest1.jpg')}）`);
});

test('不带图命中：结构和以前完全一样（没有 media 字段）', () => {
  const hits = searchTopics(memDir, '单机游戏', 12, { albumDir });
  assert.deepEqual(hits, [{ topic: '学马', line: '2026-11-19 单机游戏还要抽卡池也太奇怪了吧' }]);
});

test('withMedia:false 保持旧口径（不用索引）', () => {
  assert.deepEqual(searchTopics(memDir, '香名江', 12, { withMedia: false }), [
    { topic: '学马', line: '2026-11-19 氷渡香名江呀，学马刚实装的新角色，千奈家的女仆（' },
  ]);
});

test('只有 albumId 的指针也能拼路径', () => {
  card.records[0].media = [{ kind: 'image', albumId: 'ptest1' }];
  writeCard();
  const hits = searchTopics(memDir, '香名江', 12, { albumDir });
  assert.equal(hits[0].media[0].albumId, 'ptest1');
  assert.equal(hits[0].media[0].path, path.join(albumDir, 'ptest1.jpg'));
});

test('只有 messageId、相册里对不上：不编路径，但仍标明带图', () => {
  card.records[0].media = [{ kind: 'image', messageId: '-999' }];
  writeCard();
  const hits = searchTopics(memDir, '香名江', 12, { albumDir });
  assert.deepEqual(hits[0].media, [{ kind: 'image', messageId: '-999' }]);
  assert.equal(formatMediaMarker(hits[0].media), ' 📎1张图（messageId:-999）');
});

// ── 主题正文 ────────────────────────────────────────────────────────────────
test('readTopic 只在带图行尾加标记，其它行/结尾换行逐字不变', () => {
  card.records[0].media = [{ kind: 'image', messageId: '-1000000019' }];
  writeCard();
  const text = readTopic(memDir, '学马', { albumDir });
  assert.ok(text.includes('氷渡香名江呀，学马刚实装的新角色，千奈家的女仆（ 📎1张图（album:ptest1）'), text);
  assert.ok(text.includes('- 2026-11-19 单机游戏还要抽卡池也太奇怪了吧\n'));
  assert.equal(text.split('\n').length, topicBody.split('\n').length);
  assert.equal(readTopic(memDir, '学马', { albumDir, withMedia: false }), topicBody);
});

// ── 缓存 / 坏数据 / 边界 ────────────────────────────────────────────────────
test('热卡变了要重读（mtime 缓存不能拿旧索引）', () => {
  card.records[0].media = [{ kind: 'image', albumId: 'ptest1' }];
  writeCard();
  const stamp = new Date(fs.statSync(path.join(memDir, 'memory-card.json')).mtimeMs + 5000);
  fs.utimesSync(path.join(memDir, 'memory-card.json'), stamp, stamp);
  const hits = searchTopics(memDir, '香名江', 12, { albumDir });
  assert.equal(hits[0].media[0].albumId, 'ptest1');
});

test('热卡坏 JSON：检索退化但不抛错', () => {
  fs.writeFileSync(path.join(memDir, 'memory-card.json'), '{not json');
  const hits = searchTopics(memDir, '香名江', 12, { albumDir });
  assert.equal(hits.length, 1);
  assert.ok(!('media' in hits[0]));
});

test('空 query 返回空；limit 生效', () => {
  writeCard();
  assert.deepEqual(searchTopics(memDir, ''), []);
  fs.appendFileSync(path.join(memDir, 'topics', '学马.md'), '- 2026-11-19 香名江又一条\n');
  assert.equal(searchTopics(memDir, '香名江', 1, { albumDir }).length, 1);
});

test('formatMediaMarker：空/多张/非图/主题正文简短模式', () => {
  assert.equal(formatMediaMarker([]), '');
  assert.equal(formatMediaMarker(null), '');
  assert.equal(formatMediaMarker(undefined), '');
  assert.equal(formatMediaMarker([{ kind: 'image', albumId: 'a' }, { kind: 'image', albumId: 'b' }]), ' 📎2张图（album:a；album:b）');
  assert.equal(formatMediaMarker([{ kind: 'video', path: '/tmp/v.mp4' }]), ' 📎1个附件（/tmp/v.mp4）');
  // withPath=false：主题正文只给相册 id
  assert.equal(formatMediaMarker([{ kind: 'image', albumId: 'a', path: '/tmp/a.jpg' }], { withPath: false }), ' 📎1张图（album:a）');
  // 没有 albumId 时路径是唯一线索，简短模式也要给
  assert.equal(formatMediaMarker([{ kind: 'image', path: '/tmp/a.jpg' }], { withPath: false }), ' 📎1张图（/tmp/a.jpg）');
});

test('projectMediaList：相册不存在/指针为空时不硬造', () => {
  assert.deepEqual(projectMediaList([], { albumDir }), []);
  assert.deepEqual(projectMediaList([{ kind: 'image' }], { albumDir }), []);
  assert.deepEqual(projectMediaList(['bad', null], { albumDir }), []);
  const list = projectMediaList([{ kind: 'image', albumId: 'nope' }], { albumDir: path.join(tmp, 'nope') });
  assert.deepEqual(list, [{ kind: 'image', albumId: 'nope' }], '相册读不到时保留 albumId，别丢');
  assert.deepEqual(loadAlbumIndex(path.join(tmp, 'nope')), []);
});

// ── 真实数据只读冒烟（不存在就跳过：别的机器/换角色时也能跑）────────────────
if (fs.existsSync(path.join(REAL_MEMORY, 'memory-card.json'))) {
  test('真实数据：没带图时检索/读主题输出和旧口径逐字一致', () => {
    const hits = searchTopics(REAL_MEMORY, '香名江');
    const old = searchTopics(REAL_MEMORY, '香名江', 12, { withMedia: false });
    assert.deepEqual(hits, old);
    assert.ok(hits.every((hit) => !('media' in hit)));
    const topicFile = path.join(REAL_MEMORY, 'topics', '学马.md');
    if (fs.existsSync(topicFile)) {
      assert.equal(readTopic(REAL_MEMORY, '学马'), fs.readFileSync(topicFile, 'utf8'));
    }
  });
} else {
  console.log('SKIP 真实数据冒烟（没有本地记忆目录）');
}

fs.rmSync(tmp, { recursive: true, force: true });
if (failures) {
  console.error(`\n${failures} failed`);
  process.exit(1);
}
console.log('\nall passed');
