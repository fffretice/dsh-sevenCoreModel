/**
 * 媒体观察登记的**桥接接线**回归（P1-medialink，2026-11-29）：
 * 单元测试验证了 module 本身；这里用真实 bridge.js 源码（audit-bridge-harness 的 VM）确认：
 *   1. experience 开着时，appendSocialV2Message 收到带媒体的消息 → 真的写出 state/experience/media-links.jsonl
 *      （md5/messageId/上下文都在），且贴纸会直接登记 observation（caption=中文摘要）；
 *   2. experience 关着 / 或 mediaLinks.enabled=false 时 → 零写（文件和以前逐字节一致）；
 *   3. 这条链路不阻塞、不抛（appendSocialV2Message 正常返回，无异常）。
 *
 * 运行：node scripts/test-media-observation-wiring.mjs
 * 不连真实的 QQ / DSH / state：harness 全程在 mkdtemp 里跑。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, ms = 2500) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try { if (predicate()) return true; } catch {}
    await sleep(30);
  }
  return false;
}
const readJsonl = (file) => (fs.existsSync(file)
  ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : []);

let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };

const EXP_ENABLED = {
  experience: {
    enabled: true,
    mode: 'shadow',
    perception: {
      enabled: true,
      observations: { enabled: true, max: 2000, retentionDays: 60 },
      // 旧用例只测「到达写 link / 贴纸写观察」，显式关掉后台补 caption（避免真打视觉服务）；
      // 后台链路在下面单独用假视觉服务验证。
      mediaLinks: { enabled: true, backgroundCaption: false },
    },
  },
};

// ── 1. 开着：图片到达写 media-links；贴纸到达直接登记 observation ─────────────
{
  const h = await bridgeHarness({ config: { ...EXP_ENABLED } });
  try {
    const expDir = path.join(h.temp, 'state/experience');
    const IMG = { kind: 'image', file: 'DEADBEEFDEADBEEFDEADBEEFDEADBEEF.jpg', url: '', subType: '0', summary: '[图片]' };
    const KEY = 'group:456';
    assert.doesNotThrow(() => h.appendSocialV2Message(KEY, '群友A', '[图片]', '[图片]', false, false, '1000000008', [IMG], '10001', []));
    const linksFile = path.join(expDir, 'media-links.jsonl');
    assert.equal(await waitFor(() => fs.existsSync(linksFile)), true, '到达后应写出 media-links.jsonl（异步，最多等 2.5s）');
    const links = readJsonl(linksFile);
    assert.equal(links.length, 1, `应有一条 media-links，实际 ${links.length}`);
    assert.equal(links[0].md5, 'deadbeefdeadbeefdeadbeefdeadbeef', 'md5 应来自 QQ 文件名');
    assert.equal(links[0].messageId, '1000000008');
    assert.equal(links[0].visibility, 'public');
    assert.match(links[0].sourceRef, /^media:md5:deadbeefdeadbeefdeadbeefdeadbeef:m1000000008:0$/);
    // 图片要等视觉 caption → 现在不应有 observation
    assert.equal(readJsonl(path.join(expDir, 'observations.jsonl')).length, 0, '图片到达时先不登记 observation（等 caption）');

    // 贴纸（mface）到达：视觉不覆盖，直接登记 observation，caption 带中文摘要
    const STICKER = {
      kind: 'sticker', file: '', url: 'https://p.qpic.cn/qq_expression/x', subType: '1',
      emojiId: '1000000005_0_0_0_ABC', summary: '示例角色（学园偶像大师）同款紫灰短发少女，戴白花发饰和蓝丝带',
    };
    h.appendSocialV2Message(KEY, '群友B', '[表情]', '[表情]', false, false, '-888001', [STICKER], '10002', []);
    assert.equal(await waitFor(() => readJsonl(path.join(expDir, 'observations.jsonl')).length >= 1), true, '贴纸到达后应登记 observation');
    const obs = readJsonl(path.join(expDir, 'observations.jsonl'));
    assert.equal(obs.length, 1);
    assert.equal(obs[0].kind, 'image');
    assert.ok(String(obs[0].caption).includes('示例角色'), `caption 应带摘要里的名字：${obs[0].caption}`);
    assert.match(obs[0].envKey, /^env:[a-f0-9]{16}$/);
    assert.ok(Array.isArray(obs[0].tags) && obs[0].tags.some((t) => t.startsWith('emoji:')));
    // 重复调一次同一消息（同 messageId）→ appendSocialV2Message 自己会按 messageId 去重，不应多写
    h.appendSocialV2Message(KEY, '群友A', '[图片]', '[图片]', false, false, '1000000008', [IMG], '10001', []);
    await sleep(120);
    assert.equal(readJsonl(linksFile).length, 2, '同 messageId 重放不应重复写 link（link 应是 2 条：图 + 贴纸）');
    ok('接线：图片到达写 media-links（md5/messageId/上下文）；贴纸到达直接登记 observation（摘要含名字）；重复消息不重复写');
  } finally {
    await h.close();
  }
}

// ── 1b. 新图到达（没有唤醒）：后台补 caption → 自动登记 observation（端到端） ──
{
  const visionCalls = [];
  const visionFetch = async (url, init = {}) => {
    const u = String(url || '');
    visionCalls.push(u);
    if (u.endsWith('/health')) return { ok: true, status: 200, json: async () => ({ ok: true, model: 'model-500m' }) };
    if (u.endsWith('/describe')) return { ok: true, status: 200, json: async () => ({ ok: true, text: 'a blue haired girl with a flower', ms: 12 }) };
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: {} }) };
  };
  const h = await bridgeHarness({
    config: {
      experience: {
        enabled: true,
        mode: 'shadow',
        perception: {
          enabled: true,
          observations: { enabled: true, max: 2000, retentionDays: 60 },
          mediaLinks: { enabled: true, backgroundCaption: true, backgroundVerifyMs: 200, backgroundPollMax: 10, backgroundRetryDelayMs: 200 },
        },
      },
    },
    globals: { fetch: visionFetch },
  });
  try {
    const expDir = path.join(h.temp, 'state/experience');
    const KEY = 'group:456';
    const IMG = { kind: 'image', file: 'ABCDEF0123456789ABCDEF0123456789.jpg', url: '', subType: '0', summary: '[图片]' };
    h.appendSocialV2Message(KEY, '群友A', '[图片]', '[图片]', false, false, '1000000030', [IMG], '10001', []);
    const obsFile = path.join(expDir, 'observations.jsonl');
    const gotObs = await waitFor(() => readJsonl(obsFile).length >= 1, 6000);
    assert.equal(gotObs, true, `新图到达后应经后台补 caption 登记 observation（visionCalls=${visionCalls.length}）`);
    const obs = readJsonl(obsFile)[0];
    assert.ok(String(obs.caption).includes('blue haired girl'), `observation caption 应来自假视觉服务：${obs.caption}`);
    assert.match(obs.envKey, /^env:[a-f0-9]{16}$/);
    assert.ok(Array.isArray(obs.tags) && obs.tags.some((t) => String(t).startsWith('md5:')), 'tags 应带 md5');
    // 相册里也应写回 caption（唤醒路径可直接用，不必再看一遍）
    const album = JSON.parse(fs.readFileSync(path.join(h.temp, 'state/album/index.json'), 'utf8'));
    const kept = album.find((x) => String(x.messageId) === '1000000030');
    assert.ok(kept, '后台补看应先经 albumKeep 存进相册');
    assert.ok(String(kept.caption || '').includes('blue haired girl'), 'caption 应写回相册条目');
    ok('新图到达（无唤醒）：后台补 caption → 相册写回 + 自动登记 observation（端到端）');
  } finally {
    await h.close();
  }
}

// ── 1c. backgroundCaption=false：零视觉调用、不登记观察 ─────────────────────
{
  const visionCalls = [];
  const visionFetch = async (url) => {
    visionCalls.push(String(url || ''));
    return { ok: true, status: 200, json: async () => ({ ok: true, text: 'x' }) };
  };
  const h = await bridgeHarness({
    config: {
      experience: {
        enabled: true,
        mode: 'shadow',
        perception: {
          enabled: true,
          observations: { enabled: true },
          mediaLinks: { enabled: true, backgroundCaption: false },
        },
      },
    },
    globals: { fetch: visionFetch },
  });
  try {
    const expDir = path.join(h.temp, 'state/experience');
    const IMG = { kind: 'image', file: 'FFFF0000FFFF0000FFFF0000FFFF0000.jpg', url: '', subType: '0', summary: '[图片]' };
    h.appendSocialV2Message('group:456', '群友A', '[图片]', '[图片]', false, false, '1000000031', [IMG], '10001', []);
    await sleep(800);
    assert.equal(visionCalls.length, 0, 'backgroundCaption=false 时不得发起任何视觉调用');
    assert.equal(readJsonl(path.join(expDir, 'observations.jsonl')).length, 0, '关闭后台补 caption 时图片不登记观察（link 仍记）');
    assert.ok(readJsonl(path.join(expDir, 'media-links.jsonl')).length >= 1, 'media-links 仍应记录');
    ok('接线：backgroundCaption=false → 零视觉调用、零观察（link 照常）');
  } finally {
    await h.close();
  }
}

// ── 2. 关闭：experience 关闭 / mediaLinks.enabled=false → 零写 ──────────────
for (const [label, config] of [
  ['experience.enabled=false', { experience: { enabled: false, perception: { enabled: true, mediaLinks: { enabled: true } } } }],
  ['mediaLinks.enabled=false', { experience: { enabled: true, mode: 'shadow', perception: { enabled: true, observations: { enabled: true }, mediaLinks: { enabled: false } } } }],
]) {
  const h = await bridgeHarness({ config });
  try {
    const expDir = path.join(h.temp, 'state/experience');
    const IMG = { kind: 'image', file: 'ABCDEF0123456789ABCDEF0123456789.jpg', url: '', subType: '0', summary: '[图片]' };
    h.appendSocialV2Message('group:456', '群友A', '[图片]', '[图片]', false, false, '42', [IMG], '10001', []);
    await sleep(400);
    assert.equal(fs.existsSync(path.join(expDir, 'media-links.jsonl')), false, `${label} 时不得写 media-links`);
    assert.equal(fs.existsSync(path.join(expDir, 'observations.jsonl')), false, `${label} 时不得写 observations`);
  } finally {
    await h.close();
  }
  ok(`接线：${label} → 零写`);
}

console.log(`\n全部通过：${n} 项`);
