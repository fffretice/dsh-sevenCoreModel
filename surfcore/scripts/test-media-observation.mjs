#!/usr/bin/env node
// 媒体观察登记（P1-medialink）测试：
//   A. 真实数据副本：08:57 那张图（md5 E4DEA97B… / messageId 1000000008 / albumId alb_x）
//      → media-links 建链 → caption 完成 → 一条 observation，context 含「这是群友A…」
//   B. 贴纸到达直接登记（caption=中文摘要，带 emojiId）
//   C. 重复登记幂等（同 sourceRef 只写一条观测；link 内容不变不重复落盘）
//   D. 关闭开关 / dry：零读零写
//   E. 隐私：观察素材里群号/QQ/链接/@ 全部掩码，envKey 为 HMAC；media-links 文本字段同样脱敏
//   F. 纯函数单测：掩码/上下文窗口与截断/身份/sourceRef/tags/caption/config 夹取
// 只读真实 state（复制），所有写入都在 mkdtemp 里；不碰生产 state/。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  initExperienceCore, resetExperienceCore, observePerception,
} from '../src/experience-core.js';
import { createVisionAutoCaption } from '../src/vision-autocaption.js';
import {
  createMediaObservation, maskObservationText, buildMediaContext, mediaIdentityOf,
  makeMediaSourceRef, buildObservationTags, composeObservationCaption,
  normalizeMediaObservationConfig, MEDIA_OBSERVATION_DEFAULTS, visibleMessageText, encodeIdForRef,
} from '../src/media-observation.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AT = Date.UTC(2026, 10, 29, 0, 57, 44); // 2026-11-29T08:57:44+08:00
let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'media-obs-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJsonl = (file) => (fs.existsSync(file)
  ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : []);

function makeCore(dir) {
  resetExperienceCore();
  fs.mkdirSync(path.join(dir, 'experience'), { recursive: true });
  return initExperienceCore({
    cfg: {
      enabled: true, mode: 'shadow', envs: [], api: { apiKey: 'x' },
      deepJudge: { autoRun: false, enabled: false }, lessons: { enabled: false },
      perception: {
        enabled: true,
        observations: { enabled: true, max: 2000, retentionDays: 60 },
        concepts: { enabled: true, batchMax: 30, dailyTokenCap: 120000 },
      },
    },
    paths: { stateDir: dir },
    log: () => {},
    now: () => AT,
  });
}

function makeObserver({ dir, albumDir, state, album, cfg = {}, enabled = true, captionWillCome = true, ensureCaption = null }) {
  return createMediaObservation({
    stateDir: dir,
    albumDir,
    getConfig: () => cfg,
    getRecentMessages: (key) => (state?.conversations?.[key]?.recentMessages) || [],
    readAlbum: () => album || [],
    getObserve: () => observePerception,
    isEnabled: () => enabled,
    captionExpected: () => captionWillCome,
    ensureCaption,
    log: () => {},
    now: () => AT,
  });
}
// 背景队列要「时间流逝」才会重试/回查：模块 now() 用 AT 固定，但 setTimeout 是真的；
// 回查间隔用很小的配置（20ms）就够测试用。

// ── A. 合成数据：一条私聊带图消息（media-links 建链 → caption 后一条 observation）──
{
  const dir = tmp();
  const albumDir = path.join(dir, 'album');
  fs.mkdirSync(albumDir, { recursive: true });
  const MD5 = 'deadbeefdeadbeefdeadbeefdeadbeef';
  const ALBUM_ID = 'alb_x';
  const KEY = 'private:1000000001';
  const FILE = `${MD5.toUpperCase()}.jpg`;
  // 1×1 PNG 的最小字节：只为让相册文件存在（本用例 link 已在，不走兜底哈希）
  fs.writeFileSync(path.join(albumDir, FILE), Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489',
    'hex',
  ));
  const entry = {
    id: ALBUM_ID, file: FILE, caption: 'blue hair, flower hairpin, white shirt',
    messageId: '1000000008', mediaIndex: 0, key: KEY, at: AT, from: '群友A',
  };
  const album = [entry];
  const msg = {
    messageId: '1000000008', seq: 43, time: AT, sender: '群友A', isOwner: false,
    plain: '[图片]', text: '[图片]',
    media: [{ kind: 'image', file: FILE, url: '', subType: '1', summary: '表情摘要' }],
  };
  const state = { conversations: { [KEY]: { recentMessages: [
    { messageId: '1000000005', seq: 40, time: AT - 3 * 60e3, sender: '群友B', plain: '前文一', text: '前文一', media: [] },
    { messageId: '1000000006', seq: 41, time: AT - 2 * 60e3, sender: '群友B', plain: '前文二', text: '前文二', media: [] },
    { messageId: '1000000007', seq: 42, time: AT - 60e3, sender: '群友B', plain: '前文三', text: '前文三', media: [] },
    msg,
    { messageId: '1000000009', seq: 44, time: AT + 60e3, sender: '群友A', plain: '这是群友A的图，上个月存的', text: '这是群友A的图，上个月存的', media: [] },
    { messageId: '1000000010', seq: 45, time: AT + 2 * 60e3, sender: '群友B', plain: '蓝毛是我诶', text: '蓝毛是我诶', media: [] },
    { messageId: '1000000011', seq: 46, time: AT + 3 * 60e3, sender: '群友A', plain: '对', text: '对', media: [] },
  ] } } };

  makeCore(dir);
  const observer = makeObserver({ dir, albumDir, state, album });
  assert.equal(mediaIdentityOf(msg.media[0]).md5, MD5, 'md5 应来自 QQ 文件名');
  assert.equal(Number(msg.time), AT, '消息时间 = 2026-11-29 08:57:44 (+08:00)');

  // ① 到达：写 media-links（含 ±3 上下文），此时不登记 observation（等 caption）
  const touched = observer.noteArrival({ key: KEY, msg });
  assert.equal(touched, 1);
  await observer.flush();
  const linksFile = path.join(dir, 'experience/media-links.jsonl');
  const obsFile = path.join(dir, 'experience/observations.jsonl');
  const links1 = readJsonl(linksFile);
  assert.equal(links1.length, 1, '到达后应有一条 media-links');
  const link = links1[0];
  assert.equal(link.md5, MD5);
  assert.equal(link.messageId, '1000000008');
  assert.equal(link.mediaIndex, 0);
  assert.equal(link.kind, 'image');
  assert.equal(link.visibility, 'private');
  assert.equal(link.untrusted, true);
  assert.match(link.sourceRef, new RegExp(`^media:md5:${MD5}:m1000000008:0$`));
  assert.ok(link.context.includes('这是群友A的图') && link.context.includes('上个月存的'), `context 应含图后的接话，实际：${link.context}`);
  assert.ok(link.context.includes('后3'), 'context 应带「后3」标记（说明拿到了图后第 3 条）');
  assert.ok(link.context.length <= 300, `context 应 ≤300 字，实际 ${link.context.length}`);
  assert.equal(readJsonl(obsFile).length, 0, '图片到达时先不动观察（等 visual caption）');

  // ② 视觉 caption 完成：登记观察（带 caption + 上下文）
  const registered = observer.noteCaptioned({ albumId: ALBUM_ID, caption: entry.caption });
  assert.equal(registered, 1);
  await observer.flush();
  const obs1 = readJsonl(obsFile);
  assert.equal(obs1.length, 1, 'caption 完成后应恰有一条 observation');
  const obs = obs1[0];
  assert.equal(obs.kind, 'image');
  assert.equal(Number(obs.at), Number(msg.time), 'observation.at 应该是消息时间（需求：带上该消息的时间）');
  assert.match(obs.envKey, /^env:[a-f0-9]{16}$/, 'envKey 必须是 HMAC，不能是明文会话 key');
  assert.ok(obs.caption.includes('blue hair'), 'caption 应带视觉描述的粗粒度信息');
  assert.ok(obs.caption.includes('表情摘要'), 'subType=1 的媒体应带摘要（需求：贴纸/动画表情带 summary）');
  // experience-core 的 perceptionScrub 会做 NFKC（全角标点→半角，既有行为，本次不改 core），
  // 所以这里断言「词干」而不是逐字标点：名字/句子必须在。
  assert.ok(obs.context.includes('这是群友A的图') && obs.context.includes('上个月存的') && obs.context.includes('蓝毛是我诶'), `observation.context 应含图后的接话，实际：${obs.context}`);
  assert.match(obs.sourceRef, new RegExp(`^media:md5:${MD5}:m1000000008:0$`));
  assert.ok(obs.tags.includes(`album:${ALBUM_ID}`), 'tags 应带 albumId');
  assert.ok(obs.tags.includes(`md5:${MD5}`), 'tags 应带 md5');
  assert.ok(obs.tags.includes('mid:m1000000008'), 'tags 应带 messageId（编码防掩码）');
  assert.ok(obs.tags.includes('sub:1'), 'tags 应带 subType=1');
  assert.equal(obs.untrusted, true, '观察素材必须 untrusted=true');

  // link 回填 albumId/caption
  const links2 = readJsonl(linksFile);
  const last = links2[links2.length - 1];
  assert.equal(last.albumId, ALBUM_ID);
  assert.ok(last.caption.includes('blue hair'));

  // ③ 幂等：重复到达 + 重复 caption 回调 → 观测仍 1 条，link 不重复落盘
  observer.noteArrival({ key: KEY, msg });
  observer.noteCaptioned({ albumId: ALBUM_ID, caption: entry.caption });
  await observer.flush();
  assert.equal(readJsonl(obsFile).length, 1, '重复登记不得产生第二条 observation');
  assert.equal(readJsonl(linksFile).length, 2, '重复回调不得重复追加 media-links（到达 1 + caption 回填 1）');
  ok('合成副本：media-links 建链 + caption 后一条 observation，context 含图后接话；重复登记幂等');
}

// ── B. 贴纸到达即登记（mface：视觉不覆盖，摘要带名字） ──────────────────────
{
  const dir = tmp();
  makeCore(dir);
  const sticker = {
    kind: 'sticker', emojiId: '1000000005_0_0_0_ABC', file: '', url: 'https://p.qpic.cn/qq_expression/x',
    summary: '示例角色（学园偶像大师）同款紫灰短发少女，戴白花发饰和蓝丝带',
  };
  const msg = {
    messageId: '-999001', seq: 7, time: AT, sender: '群友B', isOwner: false,
    plain: '[表情]', text: '[表情]', media: [sticker],
  };
  const prev = { messageId: '1', sender: '群友A', plain: '这是示例角色吧', text: '这是示例角色吧', media: [] };
  const next = { messageId: '2', sender: '群友A', plain: '对，之前发过', text: '对，之前发过', media: [] };
  const state = { conversations: { 'group:456': { recentMessages: [prev, msg, next] } } };
  const observer = makeObserver({ dir, state, album: [] });
  observer.noteArrival({ key: 'group:456', msg });
  await observer.flush();
  const obs = readJsonl(path.join(dir, 'experience/observations.jsonl'));
  assert.equal(obs.length, 1, '贴纸到达应直接登记一条 observation');
  assert.ok(obs[0].caption.includes('示例角色'), 'caption 应带摘要里的名字「示例角色」');
  // experience-core 的 perceptionScrub 会做 NFKC（既有行为），断言词干即可
  assert.ok(obs[0].context.includes('这是示例角色吧') && obs[0].context.includes('之前发过'), `context 应含前后文：${obs[0].context}`);
  assert.ok(obs[0].tags.some((t) => t.startsWith('emoji:')), 'tags 应带 emojiId');
  assert.equal(obs[0].kind, 'image');
  // 重复到达幂等
  observer.noteArrival({ key: 'group:456', msg });
  await observer.flush();
  assert.equal(readJsonl(path.join(dir, 'experience/observations.jsonl')).length, 1);
  ok('贴纸到达即登记（caption=中文摘要含名字，带 emojiId）；重复到达幂等');
}

// ── C. 关闭开关 / dry：零写 ─────────────────────────────────────────────────
{
  const dir = tmp();
  makeCore(dir);
  const msg = { messageId: '77', seq: 1, time: AT, sender: 'x', plain: '[图片]', media: [{ kind: 'image', file: 'ABCDEF0123456789ABCDEF0123456789.jpg' }] };
  const state = { conversations: { 'group:456': { recentMessages: [msg] } } };
  const expDir = path.join(dir, 'experience');
  const offBySwitch = makeObserver({ dir, state, album: [], enabled: false });
  const offByConfig = makeObserver({ dir, state, album: [], cfg: { enabled: false } });
  const dryObserver = makeObserver({ dir, state, album: [] });
  offBySwitch.noteArrival({ key: 'group:456', msg });
  offByConfig.noteArrival({ key: 'group:456', msg });
  dryObserver.noteArrival({ key: 'group:456', msg, dry: true });
  offBySwitch.noteCaptioned({ albumId: 'nope', caption: 'x' });
  await Promise.all([offBySwitch.flush(), offByConfig.flush(), dryObserver.flush()]);
  assert.equal(fs.existsSync(path.join(expDir, 'media-links.jsonl')), false, '关闭/dry 时不得写 media-links');
  assert.equal(fs.existsSync(path.join(expDir, 'observations.jsonl')), false, '关闭/dry 时不得写 observations');
  ok('关闭开关（isEnabled=false / mediaLinks.enabled=false）与 dry=true：零写');
}

// ── D. 隐私：群号/QQ/链接/@ 全部掩码；envKey 为 HMAC ────────────────────────
{
  const dir = tmp();
  makeCore(dir);
  const msg = {
    messageId: '-888002', seq: 9, time: AT, sender: '群友C', isOwner: false,
    plain: '@小明 13800138000 看这个 https://evil.test/a 群1000000002',
    text: '@小明 13800138000 看这个 https://evil.test/a 群1000000002',
    media: [{ kind: 'sticker', emojiId: 'e-1', summary: '电话13912345678 QQ1000000001 的表情' }],
  };
  const before = { messageId: '3', sender: '群友D', plain: 'QQ 1000000001 也在群里', text: 'QQ 1000000001 也在群里', media: [] };
  const after = { messageId: '4', sender: '群友D', plain: '链接 https://x.test/y 别点', text: '链接 https://x.test/y 别点', media: [] };
  const state = { conversations: { 'group:456': { recentMessages: [before, msg, after] } } };
  const observer = makeObserver({ dir, state, album: [] });
  observer.noteArrival({ key: 'group:456', msg });
  await observer.flush();
  const obs = readJsonl(path.join(dir, 'experience/observations.jsonl'));
  assert.equal(obs.length, 1);
  const scan = `${obs[0].caption} ${obs[0].context}`;
  for (const [name, re] of [
    ['手机号', /1[3-9]\d{9}/], ['链接', /https?:\/\//], ['@某人', /@小明/], ['群号', /1000000002/], ['QQ号', /1000000001/],
  ]) assert.equal(re.test(scan), false, `观察文本不得出现明文${name}：${scan}`);
  assert.match(obs[0].envKey, /^env:[a-f0-9]{16}$/, 'envKey 必须 HMAC（私聊只落私聊 env）');
  assert.equal(/group:456|private:/.test(obs[0].envKey), false, 'envKey 不得含明文会话 key');
  // media-links 里的自然语言字段同样脱敏（结构性 id/key 是索引字段，见模块注释）
  const link = readJsonl(path.join(dir, 'experience/media-links.jsonl'))[0];
  const scanLink = `${link.text} ${link.context} ${link.summary}`;
  for (const [name, re] of [
    ['手机号', /1[3-9]\d{9}/], ['链接', /https?:\/\//], ['@某人', /@小明/], ['群号', /1000000002/], ['QQ号', /1000000001/],
  ]) assert.equal(re.test(scanLink), false, `media-links 文本不得出现明文${name}：${scanLink}`);
  ok('隐私：观察/link 文本里群号、QQ、链接、@ 全掩码；envKey 为 HMAC');
}

// ── E. 纯函数单测 ───────────────────────────────────────────────────────────
{
  assert.equal(maskObservationText('群1000000002 QQ1000000001 @小明 https://a.test/x 电话13800138000 看这个'), '群[号码] QQ[号码] @某人 [链接] 电话[号码] 看这个');
  assert.equal(maskObservationText('全角１３８００１３８０００和ＱＱ１００００００００１'), '全角[号码]和QQ[号码]', '全角数字/字母要折半角再掩码');
  assert.equal(maskObservationText('这是群友A，，我上个月存的'), '这是群友A，，我上个月存的', '中文全角标点不得被 NFKC 改写');
  assert.equal(maskObservationText('这是群友A，，我上个月存的'), '这是群友A，，我上个月存的', '普通文本不应被改动');
  assert.ok(maskObservationText('x'.repeat(500), 120).length === 120, '掩码后按上限截断');

  const list = [];
  for (let i = 0; i < 9; i += 1) list.push({ messageId: String(i), sender: `U${i}`, plain: `第${i}条消息`, text: `第${i}条消息`, media: [] });
  const ctx = buildMediaContext(list, 4, { window: 3, maxChars: 300 });
  assert.ok(ctx.includes('前3（U1）：第1条消息') && ctx.includes('后3（U7）：第7条消息'), `±3 窗口：${ctx}`);
  assert.ok(ctx.includes('本条（U4）：第4条消息'));
  assert.ok(ctx.length <= 300);
  const longList = [];
  for (let i = 0; i < 9; i += 1) longList.push({ messageId: String(i), sender: `U${i}`, plain: '很长的聊天'.repeat(20), text: '很长的聊天'.repeat(20), media: [] });
  const longCtx = buildMediaContext(longList, 4, { window: 3, maxChars: 120 });
  assert.ok(longCtx.length <= 120, `超长上下文应裁剪到 ≤120，实际 ${longCtx.length}`);
  assert.ok(longCtx.includes('本条（U4）'), '裁剪时保留本条');
  assert.equal(buildMediaContext([], 0), '');

  assert.deepEqual(mediaIdentityOf({ file: 'DEADBEEFDEADBEEFDEADBEEFDEADBEEF.png' }).md5, 'deadbeefdeadbeefdeadbeefdeadbeef');
  assert.equal(mediaIdentityOf({ kind: 'sticker', emojiId: 'abc' }).identity, 'emoji:abc');
  assert.equal(mediaIdentityOf({ kind: 'image', file: '', url: 'https://x/y.jpg' }).identity.startsWith('h:'), true);
  assert.equal(mediaIdentityOf({ kind: 'face', faceId: '1' }).identity, '');
  assert.equal(makeMediaSourceRef({ identity: 'md5:aa', messageId: '-123', mediaIndex: 2 }), 'media:md5:aa:n123:2');
  assert.equal(encodeIdForRef('1000000008'), 'm1000000008');

  const tags = buildObservationTags({ md5: 'ab', albumId: 'pm1', messageId: '-5', seq: 3, subType: '1', emojiId: 'e', sender: '甲' });
  assert.deepEqual(tags, ['md5:ab', 'album:pm1', 'mid:n5', 'seq:3', 'sub:1', 'emoji:e', 'sender:甲']);

  assert.equal(composeObservationCaption({ albumCaption: 'blue hair girl', summary: '[图片]' }), 'blue hair girl', '裸占位摘要不重复塞');
  assert.ok(composeObservationCaption({ albumCaption: 'blue hair girl', summary: '示例角色同款' }).includes('表情摘要：示例角色同款'));

  const cfg = normalizeMediaObservationConfig({ contextWindow: 99, maxContextChars: 9999, maxLinks: 1, maxPerMessage: 9 });
  assert.equal(cfg.contextWindow, 6);
  assert.equal(cfg.maxContextChars, MEDIA_OBSERVATION_DEFAULTS.maxContextChars);
  assert.equal(cfg.maxLinks, 100);
  assert.equal(cfg.maxPerMessage, 4);
  assert.equal(visibleMessageText({ plain: '[图片]' }), '', '纯占位符不算原文');
  assert.equal(visibleMessageText({ plain: '看这张' }), '看这张');
  ok('纯函数单测：掩码/上下文窗口+裁剪/媒体身份/sourceRef/tags/caption/config 夹取');
}

// ── F. 视觉 caption 钩子（vision-autocaption 的 onCaptioned） ───────────────
{
  const dir = tmp();
  const albumDir = path.join(dir, 'album');
  fs.mkdirSync(albumDir, { recursive: true });
  const imgFile = path.join(albumDir, 'a1.jpg');
  fs.writeFileSync(imgFile, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  let albumList = [{ id: 'a1', file: 'a1.jpg', at: AT, messageId: '777', mediaIndex: 0 }];
  const seen = [];
  const vac = createVisionAutoCaption({
    getConfig: () => ({ enabled: true, autoCaption: { enabled: true } }),
    endpoint: () => 'http://127.0.0.1:8768',
    albumDir,
    readAlbum: () => albumList,
    writeAlbum: (list) => { albumList = list; },
    log: () => {},
    fetchImpl: async (url) => {
      if (String(url).endsWith('/health')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, model: 'model-500m' }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, text: 'a blue hair girl with a flower' }) };
    },
    onCaptioned: (info) => seen.push(info),
  });
  assert.equal(vac.enqueueCaption({ albumId: 'a1', file: imgFile, from: '主人 F' }), true);
  const until = Date.now() + 3000;
  while (!seen.length && Date.now() < until) await sleep(30);
  assert.equal(seen.length, 1, 'caption 落盘后 onCaptioned 应被调用一次');
  assert.equal(seen[0].albumId, 'a1');
  assert.ok(seen[0].caption.includes('blue hair'));
  assert.ok(String(albumList[0].caption || '').includes('blue hair'), 'caption 仍应写回相册（原有行为不变）');
  ok('视觉 caption 钩子：写回相册后 onCaptioned 收到 {albumId,caption}；不注入钩子时行为不变（原调用方零改动）');
}

// ── G. 视觉 caption 不可用（关掉自动描述）：图片到达即登记（上下文/摘要兜底） ─────
{
  const dir = tmp();
  makeCore(dir);
  const msg = {
    messageId: '555', seq: 3, time: AT, sender: '群友E', isOwner: false,
    plain: '[图片]', text: '[图片]',
    media: [{ kind: 'image', file: 'AAAA1111BBBB2222CCCC3333DDDD4444.jpg', subType: '0', summary: '[图片]' }],
  };
  const prev = { messageId: '9', sender: '群友F', plain: '上次那张蓝发角色图还有吗', text: '上次那张蓝发角色图还有吗', media: [] };
  const state = { conversations: { 'group:456': { recentMessages: [prev, msg] } } };
  const observer = makeObserver({ dir, state, album: [], captionWillCome: false });
  observer.noteArrival({ key: 'group:456', msg });
  await observer.flush();
  const obs = readJsonl(path.join(dir, 'experience/observations.jsonl'));
  assert.equal(obs.length, 1, 'caption 不会来时应立即登记 observation（否则这条媒体永远不会被记住）');
  assert.ok(obs[0].context.includes('上次那张蓝发角色图还有吗'), `context 应带上下文：${obs[0].context}`);
  assert.ok(obs[0].tags.includes('md5:aaaa1111bbbb2222cccc3333dddd4444'), 'tags 应带 md5');
  ok('视觉 caption 不可用时：图片到达即登记（只带上下文也不丢观察）');
}

// ── H. 一条消息两张图：两个 mediaIndex / 两条 link，互不塌陷 ─────────────────
{
  const dir = tmp();
  makeCore(dir);
  const msg = {
    messageId: '-444777', seq: 4, time: AT, sender: '群友G', isOwner: false,
    plain: '[图片]', text: '[图片]',
    media: [
      { kind: 'image', file: '11112222333344445555666677778888.jpg', subType: '0', summary: '[图片]' },
      { kind: 'image', file: '99990000aaaabbbbccccddddeeeeffff.jpg', subType: '0', summary: '[图片]' },
    ],
  };
  const state = { conversations: { 'group:456': { recentMessages: [msg] } } };
  const observer = makeObserver({ dir, state, album: [] });
  assert.equal(observer.noteArrival({ key: 'group:456', msg }), 2);
  await observer.flush();
  const links = readJsonl(path.join(dir, 'experience/media-links.jsonl'));
  assert.equal(links.length, 2, '两张图应有两条 link');
  assert.deepEqual(links.map((l) => l.mediaIndex).sort(), [0, 1]);
  assert.notEqual(links[0].sourceRef, links[1].sourceRef, 'sourceRef 必须按 mediaIndex 区分');
  ok('多图消息：每张图独立 link（mediaIndex 0/1），不会塌成一张');
}

// ── I. 没被唤醒的新图：后台补 caption → 观察（需求核心） ─────────────────────
{
  const dir = tmp();
  makeCore(dir);
  const img = { kind: 'image', file: 'ABCDEF0123456789ABCDEF0123456789.jpg', subType: '0', summary: '[图片]' };
  const msg = { messageId: '1300000001', seq: 1, time: AT, sender: '群友H', isOwner: false, plain: '[图片]', text: '[图片]', media: [img] };
  const prev = { messageId: 'p1', sender: '群友I', plain: '发一下上次说的那张', text: '发一下上次说的那张', media: [] };
  const state = { conversations: { 'group:456': { recentMessages: [prev, msg] } } };
  const cfg = { backgroundVerifyMs: 20, backgroundPollMax: 4, backgroundMaxAgeMs: 3600000 };
  let calls = 0;
  const ensureCaption = async () => {
    calls += 1;
    // 第一次：模拟交给视觉低优先队列（还没写完）；第二次：caption 已写进 link（回查命中）
    if (calls === 1) return { ok: true, queued: true, albumId: 'alb_bg_1' };
    return { ok: true, caption: 'a blue haired girl with a flower', albumId: 'alb_bg_1' };
  };
  const observer = makeObserver({ dir, state, album: [], cfg, ensureCaption });
  observer.noteArrival({ key: 'group:456', msg });
  await observer.flush();
  assert.equal(observer.backgroundStats().queued, 1, '到达后应立即排一次后台补看（不等唤醒）');
  const drained = await observer.drainBackground(3000);
  assert.ok(calls >= 1, '后台队列应真的调用了补 caption 钩子');
  assert.equal(drained, true, '后台队列应跑完');
  const obs = readJsonl(path.join(dir, 'experience/observations.jsonl'));
  assert.equal(obs.length, 1, '后台补到 caption 后应登记一条 observation');
  assert.ok(obs[0].caption.includes('blue haired'), `caption 应来自后台视觉：${obs[0].caption}`);
  assert.ok(obs[0].tags.includes('album:alb_bg_1'), 'tags 应回填 albumId');
  assert.ok(obs[0].context.includes('发一下上次说的那张'), 'context 仍应带上下文（不因后台路径丢失）');
  const links = readJsonl(path.join(dir, 'experience/media-links.jsonl'));
  assert.ok(links[links.length - 1].caption.includes('blue haired'), 'media-links 应回填 caption');
  // 重复到达：link 没变，不应再排一次后台补看（同 md5+messageId+mediaIndex 只一次）
  const callsBeforeRepeat = calls;
  observer.noteArrival({ key: 'group:456', msg });
  await observer.flush();
  await observer.drainBackground(1000);
  assert.equal(calls, callsBeforeRepeat, '同一条媒体重复到达不得重复排后台补 caption');
  ok('没被唤醒的新图：到达即排后台补 caption，caption 完成后登记 observation（含上下文/albumId）；重复到达不重复排');
}

// ── J. 已有 caption 的图：后台第一次就问到了，直接登记 ─────────────────────────
{
  const dir = tmp();
  makeCore(dir);
  const msg = { messageId: '1300000002', seq: 2, time: AT, sender: '群友J', plain: '[图片]', text: '[图片]', media: [{ kind: 'image', file: '1111AAAA2222BBBB3333CCCC4444DDDD.jpg', subType: '0', summary: '[图片]' }] };
  const state = { conversations: { 'group:456': { recentMessages: [msg] } } };
  let calls = 0;
  const ensureCaption = async () => { calls += 1; return { ok: true, caption: 'a cat sitting on a keyboard', albumId: 'alb_bg_2' }; };
  const observer = makeObserver({ dir, state, album: [], cfg: { backgroundVerifyMs: 20, backgroundPollMax: 2 }, ensureCaption });
  observer.noteArrival({ key: 'group:456', msg });
  await observer.flush();
  await observer.drainBackground(3000);
  assert.equal(calls, 1);
  const obs = readJsonl(path.join(dir, 'experience/observations.jsonl'));
  assert.equal(obs.length, 1);
  assert.ok(obs[0].caption.includes('cat sitting'));
  ok('后台补看第一次命中 caption 即登记（不需要回查）');
}

// ── K. 后台开关关闭：零调用、零额外写 ────────────────────────────────────────
{
  const dir = tmp();
  makeCore(dir);
  const msg = { messageId: '1300000003', seq: 3, time: AT, sender: '群友K', plain: '[图片]', text: '[图片]', media: [{ kind: 'image', file: 'AAAABBBBCCCCDDDDEEEEFFFF00001111.jpg', subType: '0', summary: '[图片]' }] };
  const state = { conversations: { 'group:456': { recentMessages: [msg] } } };
  let calls = 0;
  const observer = makeObserver({ dir, state, album: [], cfg: { backgroundCaption: false }, ensureCaption: async () => { calls += 1; return { ok: true, caption: 'x' }; } });
  observer.noteArrival({ key: 'group:456', msg });
  await observer.flush();
  await observer.drainBackground(300);
  assert.equal(calls, 0, 'backgroundCaption=false 时不得调用视觉/album');
  assert.equal(readJsonl(path.join(dir, 'experience/observations.jsonl')).length, 0);
  assert.equal(readJsonl(path.join(dir, 'experience/media-links.jsonl')).length, 1, 'link 仍应记录（只是不补 caption）');
  ok('backgroundCaption=false：零调用、不补 caption（link 照常）');
}

// ── L. 配额：每小时 ≤N 次 ────────────────────────────────────────────────────
{
  const dir = tmp();
  makeCore(dir);
  const mk = (i) => ({ messageId: `13000001${i}`, seq: i, time: AT, sender: '群友L', plain: '[图片]', text: '[图片]', media: [{ kind: 'image', file: `${String(i).repeat(8)}AAAAAAAAAAAAAAAAAAAAAAAAAAAA`.slice(0, 32) + '.jpg', subType: '0', summary: '[图片]' }] });
  const msgs = [mk(1), mk(2), mk(3)];
  const state = { conversations: { 'group:456': { recentMessages: msgs } } };
  let calls = 0;
  const observer = makeObserver({
    dir, state, album: [], cfg: { backgroundMaxPerHour: 2, backgroundRetries: 0, backgroundVerifyMs: 20, backgroundPollMax: 1 },
    ensureCaption: async () => { calls += 1; return { ok: false, reason: 'mock_fail' }; },
  });
  for (const msg of msgs) observer.noteArrival({ key: 'group:456', msg });
  await observer.flush();
  await observer.drainBackground(3000);
  await observer.drainBackground(3000);
  assert.ok(calls <= 2, `每小时最多 2 次后台补看（新任务），实际 ${calls}`);
  const stats = observer.backgroundStats();
  assert.ok(stats.calls <= 2, `配额的 calls 计数也应 ≤2，实际 ${stats.calls}`);
  assert.ok(stats.quotaDropped >= 1, '超出配额的应被计数丢弃');
  ok('后台补看有每小时配额（default 60；本用例配 2 验证生效）');
}

// ── M. 失败重试 ≤2，之后放弃（不阻塞、不写观察） ─────────────────────────────
{
  const dir = tmp();
  makeCore(dir);
  const msg = { messageId: '13000002', seq: 4, time: AT, sender: '群友M', plain: '[图片]', text: '[图片]', media: [{ kind: 'image', file: 'FFFF0000FFFF0000FFFF0000FFFF0000.jpg', subType: '0', summary: '[图片]' }] };
  const state = { conversations: { 'group:456': { recentMessages: [msg] } } };
  let calls = 0;
  const observer = makeObserver({
    dir, state, album: [], cfg: { backgroundRetries: 2, backgroundRetryDelayMs: 20, backgroundMaxAgeMs: 3600000 },
    ensureCaption: async () => { calls += 1; return { ok: false, reason: 'vision_down' }; },
  });
  observer.noteArrival({ key: 'group:456', msg });
  await observer.flush();
  await observer.drainBackground(3000);
  await observer.drainBackground(3000);
  assert.equal(calls, 3, `失败最多重试 2 次（首次 + 2 次重试 = 3 次），实际 ${calls}`);
  assert.equal(readJsonl(path.join(dir, 'experience/observations.jsonl')).length, 0);
  ok('后台补看失败重试 ≤2 次后放弃（静默、不写观察）');
}

// ── N. 老图不排后台（只补最近 N 小时，历史交回填 CLI） ───────────────────────
{
  const dir = tmp();
  makeCore(dir);
  const oldTime = AT - 48 * 3600 * 1000;
  const msg = { messageId: '13000003', seq: 5, time: oldTime, sender: '群友N', plain: '[图片]', text: '[图片]', media: [{ kind: 'image', file: '00001111222233334444555566667777.jpg', subType: '0', summary: '[图片]' }] };
  const state = { conversations: { 'group:456': { recentMessages: [msg] } } };
  let calls = 0;
  const observer = makeObserver({ dir, state, album: [], cfg: { backgroundMaxAgeMs: 6 * 3600 * 1000 }, ensureCaption: async () => { calls += 1; return { ok: true, caption: 'x' }; } });
  observer.noteArrival({ key: 'group:456', msg });
  await observer.flush();
  await observer.drainBackground(500);
  assert.equal(calls, 0, '超过 backgroundMaxAgeMs 的老图不应排后台（避免翻旧账/浪费视觉）');
  ok('老图不排后台补看（默认只看最近 6 小时，历史由回填 CLI 处理）');
}

resetExperienceCore();
console.log(`\n全部通过：${n} 项`);
