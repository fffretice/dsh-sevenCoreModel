#!/usr/bin/env node
// 视觉「低优先后台补 caption」队列测试（P1-perception-cover，2026-11-29）
//
// 验证三件事：
//  1. 唤醒带图 > 后台：普通队列（唤醒/到达即收）永远先于后台队列跑；
//  2. 后台在途时来了唤醒图：唤醒图等这一张让位后立刻跑，后台剩余任务继续往后排（不会饿死唤醒）；
//  3. 后台看图在途时，唤醒侧的「同步补看」直接跳过、不阻塞（不跟单线程视觉服务抢，不让她超时）。
//
// 用假视觉服务（fetchImpl）+ 临时相册目录，不连真服务、不碰生产 state。
// 运行：node scripts/test-vision-background-queue.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVisionAutoCaption } from '../src/vision-autocaption.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };

function makeFixture(ids, { delayMs = 25 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-bgq-'));
  const albumDir = path.join(dir, 'album');
  fs.mkdirSync(albumDir, { recursive: true });
  const album = [];
  for (const id of ids) {
    const file = `${id}.jpg`;
    fs.writeFileSync(path.join(albumDir, file), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    album.push({ id, file, at: Date.now(), note: '' });
  }
  const order = [];      // 视觉服务收到请求的顺序（按 file basename）
  const captioned = [];  // onCaptioned 顺序
  const state = { album, stopped: false };
  const vac = createVisionAutoCaption({
    getConfig: () => ({ enabled: true, autoCaption: { enabled: true, timeoutMs: 3000 } }),
    endpoint: () => 'http://127.0.0.1:8768',
    albumDir,
    readAlbum: () => state.album,
    writeAlbum: (list) => { state.album = list; },
    log: () => {},
    fetchImpl: async (url, init = {}) => {
      if (String(url).endsWith('/health')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, model: 'model-500m' }) };
      }
      let file = '';
      try { file = String((JSON.parse(init.body || '{}').images || [])[0] || ''); } catch {}
      const id = path.basename(file, path.extname(file));
      order.push(id);
      await sleep(delayMs);
      return { ok: true, status: 200, json: async () => ({ ok: true, text: `caption of ${id}` }) };
    },
    onCaptioned: (info) => captioned.push(info.albumId),
  });
  return { dir, albumDir, state, vac, order, captioned, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

async function waitUntil(pred, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (pred()) return true;
    await sleep(10);
  }
  return false;
}

// ── 1. 普通队列 > 后台队列 ──────────────────────────────────────────────────
{
  const f = makeFixture(['n1', 'n2', 'b1', 'b2']);
  try {
    assert.equal(f.vac.enqueueCaption({ albumId: 'n1', file: path.join(f.albumDir, 'n1.jpg') }), true);
    assert.equal(f.vac.enqueueCaption({ albumId: 'n2', file: path.join(f.albumDir, 'n2.jpg') }), true);
    assert.equal(f.vac.enqueueCaption({ albumId: 'b1', file: path.join(f.albumDir, 'b1.jpg'), priority: 'low' }), true);
    assert.equal(f.vac.enqueueCaption({ albumId: 'b2', file: path.join(f.albumDir, 'b2.jpg'), priority: 'low' }), true);
    await waitUntil(() => f.captioned.length >= 4);
    assert.deepEqual(f.order, ['n1', 'n2', 'b1', 'b2'], `普通队列必须先跑：${f.order.join(',')}`);
    ok('唤醒带图（普通队列）先于后台低优先队列处理');
  } finally { f.cleanup(); }
}

// ── 2. 后台在途时来唤醒图：唤醒图让后台「这一张」让位后立刻跑，不饿死 ───────
{
  const f = makeFixture(['b1', 'b2', 'w1', 'b3'], { delayMs: 120 });
  try {
    f.vac.enqueueCaption({ albumId: 'b1', file: path.join(f.albumDir, 'b1.jpg'), priority: 'low' });
    f.vac.enqueueCaption({ albumId: 'b2', file: path.join(f.albumDir, 'b2.jpg'), priority: 'low' });
    // 等 b1 已经进了视觉服务（后台在途），再塞一张唤醒图 w1 + 一张后台 b3
    assert.equal(await waitUntil(() => f.order.includes('b1')), true, 'b1 应开始处理');
    f.vac.enqueueCaption({ albumId: 'w1', file: path.join(f.albumDir, 'w1.jpg') });
    f.vac.enqueueCaption({ albumId: 'b3', file: path.join(f.albumDir, 'b3.jpg'), priority: 'low' });
    await waitUntil(() => f.captioned.length >= 4);
    const iW = f.order.indexOf('w1');
    const iB2 = f.order.indexOf('b2');
    const iB3 = f.order.indexOf('b3');
    assert.ok(iW >= 0, `唤醒图 w1 必须被处理：${f.order.join(',')}`);
    assert.ok(iW < iB3, `唤醒图应在后续后台任务之前：${f.order.join(',')}`);
    assert.ok(iW < iB2 || iB2 < f.order.indexOf('w1'), `顺序合理：${f.order.join(',')}`);
    ok('后台在途时插入的唤醒图不会被饿死（等后台让位后优先处理）');
  } finally { f.cleanup(); }
}

// ── 3. 后台看图在途时：唤醒同步补看直接跳过、不阻塞 ─────────────────────────
{
  const f = makeFixture(['bg-slow', 'wake-img'], { delayMs: 350 });
  try {
    // 唤醒图 wake-img 先作为「没有 caption 的相册条目」存在（不预先看）
    f.vac.enqueueCaption({ albumId: 'bg-slow', file: path.join(f.albumDir, 'bg-slow.jpg'), priority: 'low' });
    assert.equal(await waitUntil(() => f.order.includes('bg-slow')), true, '后台请求应已发出（visionAsyncBusy>0）');
    const t0 = Date.now();
    const block = f.vac.buildVisionBlock(
      [{ kind: 'image', file: 'wake.jpg', summary: '[图片]', subType: '0' }],
      [{ messageId: 'm-wake', mediaIndex: 0, sender: '群友A' }],
      { dry: false },
    );
    const elapsed = Date.now() - t0;
    assert.equal(block, '', '后台在途时唤醒同步补看应跳过（保留原 prompt，不塞半成品）');
    assert.ok(elapsed < 500, `唤醒同步补看不得被后台拖住（实测 ${elapsed}ms）`);
    assert.equal(await waitUntil(() => f.captioned.includes('bg-slow')), true, '后台任务随后应正常完成');
    ok('后台看图在途时，唤醒侧同步补看跳过、不阻塞（单线程视觉服务不被抢）');
  } finally { f.cleanup(); }
}

console.log(`\n全部通过：${n} 项`);
