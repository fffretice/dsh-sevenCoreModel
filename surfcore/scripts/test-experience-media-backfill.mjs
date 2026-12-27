#!/usr/bin/env node
// 历史媒体回填 CLI 测试（P1-perception-cover，2026-11-29）
//
// 用真实数据的**副本**（album/index.json + social-v2.json + 08:57 那张图的文件）在 mkdtemp 里跑：
//   1. dry-run：只统计不写盘；
//   2. --yes：真的写出 media-links + observations，且 media-link 进观察、context 含接话；
//   3. 幂等：再跑一次新增 0；
//   4. 备份：第二次（文件已存在）会备份 observations/media-links；锁在结束后释放；
//   5. 不出明文（隐私扫描）；不动相册索引。
//
// 运行：node scripts/test-experience-media-backfill.mjs
// 不碰生产 state/、不重启桥接。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { runBackfill, collectCandidates, scanPrivacy } from './experience-media-backfill.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!fs.existsSync(path.join(ROOT, 'state/social-v2.json')) || !fs.existsSync(path.join(ROOT, 'state/album/index.json'))) {
  // 发布包不带 state/（隐私口径）；本测试是「真实数据副本」生产态验证，缺数据时按 skip 处理。
  console.log('skip: 发布包不含真实 state/（回填 CLI 测试需要 state/social-v2.json + state/album/）');
  process.exit(0);
}
const readJsonl = (file) => (fs.existsSync(file)
  ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : []);
let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };

const realAlbum = JSON.parse(fs.readFileSync(path.join(ROOT, 'state/album/index.json'), 'utf8'));
const realSocial = JSON.parse(fs.readFileSync(path.join(ROOT, 'state/social-v2.json'), 'utf8'));
const targetEntry = realAlbum.find((x) => String(x.id) === 'alb_x');
assert.ok(targetEntry && targetEntry.caption && targetEntry.messageId === '1000000008', '相册里应有目标图条目');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backfill-test-'));
const stateDir = path.join(dir, 'state');
const albumDir = path.join(stateDir, 'album');
fs.mkdirSync(albumDir, { recursive: true });
fs.mkdirSync(path.join(stateDir, 'experience'), { recursive: true });
// 只取最近 120 条相册条目（够覆盖 08:57 图），并只拷目标图本体（其它文件缺失时回填走 album:<id> 兜底 md5）
const albumSubset = realAlbum.slice(-120);
fs.writeFileSync(path.join(albumDir, 'index.json'), JSON.stringify(albumSubset, null, 2));
fs.copyFileSync(path.join(ROOT, 'state/album', targetEntry.file), path.join(albumDir, targetEntry.file));
fs.writeFileSync(path.join(stateDir, 'social-v2.json'), JSON.stringify(realSocial));
const albumIndexHash = crypto.createHash('md5').update(fs.readFileSync(path.join(albumDir, 'index.json'))).digest('hex');
const socialHash = crypto.createHash('md5').update(fs.readFileSync(path.join(stateDir, 'social-v2.json'))).digest('hex');
const albumFileHash = crypto.createHash('md5').update(fs.readFileSync(path.join(albumDir, targetEntry.file))).digest('hex');

const observationsFile = path.join(stateDir, 'experience/observations.jsonl');
const linksFile = path.join(stateDir, 'experience/media-links.jsonl');
const configPath = path.join(ROOT, 'config.json');
const limit = 60;

// ── 0. 纯函数：候选筛选 ───────────────────────────────────────────────────────
{
  const { candidates, stats } = collectCandidates({ album: realAlbum, now: Date.now(), days: 14, limit: 500 });
  assert.ok(stats.eligible > 0 && candidates.length === Math.min(500, stats.eligible), '候选应按 days/limit 过滤');
  assert.ok(candidates.every((x) => x.caption && x.messageId), '候选必须有 caption + messageId');
  assert.ok(scanPrivacy('手机13800138000 链接https://x.test @小明 群1000000002').phone >= 1);
  ok('collectCandidates / scanPrivacy 纯函数行为正确');
}

// ── 1. dry-run：只统计、不写盘 ────────────────────────────────────────────────
{
  const lines = [];
  const r = await runBackfill({ stateDir, albumDir, configPath, days: 14, limit, dryRun: true, log: (l) => lines.push(String(l)) });
  assert.equal(r.ok, true, `dry-run 应成功：${r.error || ''}`);
  assert.ok(r.candidates > 0);
  assert.equal(fs.existsSync(observationsFile), false, 'dry-run 不得写 observations');
  assert.equal(fs.existsSync(linksFile), false, 'dry-run 不得写 media-links');
  assert.ok(lines.some((l) => l.includes('dry-run')));
  ok(`dry-run：只打印（候选 ${r.candidates} 条，其中 ${r.contextFound} 条有上下文），零写盘`);
}

// ── 2. --yes：写盘 + media-link 进观察 + context 含接话 ───────────────────
{
  const r = await runBackfill({ stateDir, albumDir, configPath, days: 14, limit, dryRun: false, verbose: false });
  assert.equal(r.ok, true, `--yes 应成功：${r.error || ''}`);
  assert.ok(r.observationsAdded > 0, `应有新增观察，实际 ${r.observationsAdded}`);
  assert.ok(r.linksAdded > 0);
  assert.equal(Object.values(r.privacy).reduce((a, b) => a + b, 0), 0, `隐私扫描应有 0 明文：${JSON.stringify(r.privacy)}`);

  const observations = readJsonl(observationsFile);
  const links = readJsonl(linksFile);
  assert.ok(observations.length >= r.observationsAdded, `observations 文件应有新增行，实际 ${observations.length}`);
  const targetObs = observations.find((o) => String(o.sourceRef || '').includes('deadbeefdeadbeefdeadbeefdeadbeef'));
  assert.ok(targetObs, `08:57 示例角色图应进观察：${observations.slice(0, 3).map((o) => o.sourceRef).join(',')}`);
  assert.match(targetObs.envKey, /^env:[a-f0-9]{16}$/, '私聊来源观察的 envKey 应是 HMAC');
  assert.ok(String(targetObs.caption).includes('blue hair'), 'caption 应来自相册（500M 英文描述）');
  assert.ok(String(targetObs.context).includes('这是群友A'), `context 应含「这是群友A」：${targetObs.context}`);
  assert.ok(String(targetObs.context).includes('你不是见过无数次吗'), 'context 应带后半句');
  assert.ok(targetObs.tags.includes('album:alb_x'), 'tags 应带 albumId');
  assert.ok(targetObs.tags.includes('mid:m1000000008'), 'tags 应带 messageId');
  const targetLink = links.filter((l) => String(l.messageId) === '1000000008').pop();
  assert.ok(targetLink, '应有目标图的 media-links');
  assert.equal(targetLink.md5, 'deadbeefdeadbeefdeadbeefdeadbeef', 'link 应有实算文件 md5');
  assert.equal(targetLink.albumId, 'alb_x');
  assert.equal(targetLink.visibility, 'private');
  assert.ok(String(targetLink.context).includes('这是群友A'), 'link 的 context 也应含名字（后续可继续用）');
  // 不动相册索引/图片
  assert.equal(crypto.createHash('md5').update(fs.readFileSync(path.join(albumDir, 'index.json'))).digest('hex'), albumIndexHash, '相册索引不得改动');
  assert.equal(crypto.createHash('md5').update(fs.readFileSync(path.join(albumDir, targetEntry.file))).digest('hex'), albumFileHash, '相册图片不得改动');
  assert.equal(crypto.createHash('md5').update(fs.readFileSync(path.join(stateDir, 'social-v2.json'))).digest('hex'), socialHash, '聊天状态（social-v2）不得改动');
  ok(`--yes：新增 observations ${r.observationsAdded} / media-links ${r.linksAdded}；08:57 示例角色图进观察且 context 含「这是群友A」；隐私 0 明文；相册未动`);
}

// ── 3. 幂等：第二次 --yes 新增 0，且自动备份 ─────────────────────────────────
{
  const beforeObs = readJsonl(observationsFile).length;
  const beforeLinks = readJsonl(linksFile).length;
  const r = await runBackfill({ stateDir, albumDir, configPath, days: 14, limit, dryRun: false });
  assert.equal(r.ok, true, `第二次 --yes 应成功：${r.error || ''}`);
  assert.equal(r.observationsAdded, 0, '重复回填不得新增 observation');
  assert.equal(r.linksAdded, 0, '重复回填不得新增 media-links 行（内容不变不落盘）');
  assert.equal(readJsonl(observationsFile).length, beforeObs);
  assert.equal(readJsonl(linksFile).length, beforeLinks);
  assert.ok(r.backups.observations && fs.existsSync(r.backups.observations), '写盘前应备份 observations');
  assert.ok(r.backups.links && fs.existsSync(r.backups.links), '写盘前应备份 media-links');
  assert.equal(fs.existsSync(path.join(stateDir, 'experience/.media-backfill.lock')), false, '锁应在结束后释放');
  ok('幂等：第二次回填新增 0；自动备份 observations/media-links；锁释放');
}

// ── 4. 并发锁：已有 fresh 锁时拒绝执行 ───────────────────────────────────────
{
  const lock = path.join(stateDir, 'experience/.media-backfill.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
  try {
    const r = await runBackfill({ stateDir, albumDir, configPath, days: 14, limit: 5, dryRun: false });
    assert.equal(r.ok, false);
    assert.ok(String(r.error).includes('正在跑'));
  } finally {
    fs.rmSync(lock, { force: true });
  }
  ok('文件锁：已有回填进程在跑时拒绝（不会并发写同一份观察文件）');
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n全部通过：${n} 项`);
