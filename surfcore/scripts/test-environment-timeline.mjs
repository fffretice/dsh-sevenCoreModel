/**
 * 环境时间线（environment timeline）回归测试。
 *
 * 背景：2026-11-25 17:21 她在 群友B 群发了一张表情图，那个群上一条消息是她自己
 * 8 小时前发的——唤醒 prompt 里没有一眼能看到的环境事实（proactiveCheck 只给了
 * 「可以主动冒泡」的许可）。这个功能补一份「最近发生了什么」的事实块，让判断由她自己做。
 *
 * 这个测试锁死四件事：
 *   1. 事实正确：8 小时前自己发的 / 3 分钟前群友 / 私聊主人 → 头部字段和事件行都对；
 *   2. 只给事实：块里不出现建议/不要/别/冷清/适合发这类评价词，也不点名群友；
 *   3. 开关与位置：enabled=false 时 prompt 里没有这个块（逐字节由 A/B 脚本证明），
 *      开着时只多这一块；块在【本轮会话】之后、记忆卡之前；
 *   4. 通用结构：{ env: { key, platform, place, people }, events: [{ at, actor, kind, summary }] }，
 *      QQ adapter 只负责把消息转成 events。
 *
 * 运行：node scripts/test-environment-timeline.mjs
 */
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const NOW = Date.parse('2026-11-25T17:44:00+08:00');
const GROUP_KURI = 'group:1000000004';
const GROUP_ACTIVE = 'group:1000000002';
const PRIVATE_OWNER = 'private:1000000001';

// ── 固定时间与随机 ─────────────────────────────────────────────
// 唤醒 prompt 里有按 Math.random 抽样的块（心情行为、兜底表情等），不固定就每次不一样，
// 没法断言「只多这一块」。这里把测试进程的时间和随机都钉死。
const RealDate = globalThis.Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(NOW); else super(...args); }
  static now() { return NOW; }
}
globalThis.Date = FixedDate;
let rngSeed = 987654321;
const resetRng = () => { rngSeed = 987654321; };
globalThis.Math.random = () => {
  rngSeed = (1103515245 * rngSeed + 12345) % 2147483648;
  return rngSeed / 2147483648;
};
function vmDate() {
  return class VmFixedDate extends RealDate {
    constructor(...args) { if (args.length === 0) super(NOW); else super(...args); }
    static now() { return NOW; }
  };
}
function vmMath() {
  const m = Object.create(Math);
  let s = 987654321;
  m.random = () => { s = (1103515245 * s + 12345) % 2147483648; return s / 2147483648; };
  return m;
}

// ── 夹具：不用生产状态，全部本地构造 ───────────────────────────
const MIN = 60e3;
const HOUR = 3600e3;

function message(offsetMs, text, {
  isSelf = false, sender = '群友甲', media = [],
  plain, isOwner = false, hasForward = false, noPlain = false,
} = {}) {
  const m = {
    time: NOW - offsetMs,
    text,
    tail: text,
    isSelf,
    isOwner: isSelf ? true : isOwner,
    sender: isSelf ? '我' : sender,
    userId: isSelf ? '' : '10001',
    media,
    hasMedia: media.length > 0,
    hasForward,
    forwardIds: [],
  };
  // plain 是清洗后的「只有她自己说的话」；不传默认等于 text。
  // noPlain=true 模拟老消息（没有 plain 字段）——时间线必须不能回退去读 text。
  if (!noPlain) m.plain = plain === undefined ? text : plain;
  return m;
}

const OWNER_NICK = '角色·管理员';   // 管理员的群名片（时间线里只能显示「管理员」）

function conversation(recentMessages, agentToken) {
  return {
    wakeConfig: { mode: 'diving', infinite: true, triggers: {} },
    recentMessages,
    unread: [],
    lastWakeReason: '',
    lastAiReplyAt: 0,
    lastActionAt: 0,
    agentToken,
    bootstrapSent: true,
    wakeTimes: [NOW - 3 * HOUR],
    sendTimes: [],
  };
}

// ① 事故现场：最后一条 8 小时前、是她自己发的。
// 同时塞进复审 P2-1 的几类脏数据：被引用原文、@昵称、转发 id、没有 plain 的老消息、主人发言。
// 时间线里这几类都必须被剥掉/降级成角色标签，不能泄漏昵称、被引用原文或转发 id。
const KURI_MESSAGES = [
  message(8 * HOUR + 60 * MIN, '@群友A 该教育一下小孩了', { sender: '群友甲' }),
  message(8 * HOUR + 50 * MIN, '[引用 群友乙：这是被引用的原文，不能出现]原来真正的门槛是车位（',
    { sender: '群友乙', plain: '原来真正的门槛是车位（' }),
  message(8 * HOUR + 40 * MIN, '[引用 群友甲：没有 plain 的老消息也不该泄漏]老消息',
    { sender: '群友甲', noPlain: true }),
  message(8 * HOUR + 30 * MIN, '王总说就是半个gts，这有点太香了', { sender: OWNER_NICK, isOwner: true }),
  message(8 * HOUR + 20 * MIN, '[转发消息 id=SECRET_FORWARD_ID_123]', { sender: '群友甲' }),
  message(8 * HOUR + 10 * MIN, '有人在吗', { sender: '群友甲' }),
  message(8 * HOUR + 3 * MIN, '在', { isSelf: true }),
  message(8 * HOUR, '[表情包:女仆招牌词]', { isSelf: true }),
];

// ② 活跃群：最近一小时 12 条，最后一条 3 分钟前由群友发。
const ACTIVE_MESSAGES = Array.from({ length: 12 }, (_, i) => {
  const minsAgo = 3 + (11 - i) * 4;   // 3..47 分钟前
  const text = i === 11 ? '什么模因污染' : `群消息 ${i + 1}`;
  return message(minsAgo * MIN, text, { sender: i % 2 ? '群友乙' : '群友甲' });
});

// ③ 私聊：3 分钟前管理员说话（isOwner，不是「群友」）。
const PRIVATE_MESSAGES = [
  message(20 * MIN, '在吗', { sender: OWNER_NICK, isOwner: true }),
  message(12 * MIN, '在，刚在看东西', { isSelf: true }),
  message(3 * MIN, '帮我看看这个', { sender: OWNER_NICK, isOwner: true }),
];

// ④ 24 条以上的群：默认只给最近 8 条事件（预算上限）。
const BUSY_MESSAGES = Array.from({ length: 24 }, (_, i) => {
  const minsAgo = 24 - i;   // 24..1 分钟前
  return message(minsAgo * MIN, `第 ${i + 1} 条消息`, { isSelf: i % 3 === 0, sender: '群友甲' });
});

function buildState(messagesByKey) {
  const tokens = {
    [GROUP_KURI]: 'fixture-token-群友B',
    [GROUP_ACTIVE]: 'fixture-token-active',
    [PRIVATE_OWNER]: 'fixture-token-private',
  };
  const conversations = {};
  for (const [key, msgs] of Object.entries(messagesByKey)) {
    conversations[key] = conversation(msgs, tokens[key] || `fixture-token-${key}`);
  }
  return { paused: false, conversations };
}

const MOOD = {
  at: NOW,
  asleep: false,
  sleepUntil: 0,
  dims: { energy: 0.7, patience: 0.7, curiosity: 0.4, mood: 0.6, social: 0.6 },
  lastWakeAt: 0,
  lastSocialAt: NOW - 30 * MIN,
  lastWakeUpAt: NOW - 3 * HOUR,
  lastPromptAt: 0,
  lastAskedAt: 0,
};
const MEMORY_CARD_GROUP = '【记忆卡 · 测试】\n- 这是测试用的群记忆卡占位。\n';

function fixtureConfig(environmentTimeline) {
  const cfg = {
    ownerQQ: 1000000001,
    allow: { private: ['1000000001'], groups: ['1000000004', '1000000002'] },
    socialV2: { tokenGuard: { enabled: false } },
    perception: {
      // 这个文件测的是**旧格式**（无状态头）：2026-11-26 加了 stateHeader 之后，
      // 状态头/新格式由 scripts/test-env-state.mjs 覆盖；这里显式关掉以保持旧格式断言稳定。
      environmentTimeline: { ...(environmentTimeline || {}), stateHeader: { enabled: false } },
    },
  };
  return cfg;
}

async function withHarness({ messages, environmentTimeline, files = {} }, run) {
  resetRng();
  const h = await bridgeHarness({
    config: fixtureConfig(environmentTimeline),
    files: {
      'state/social-v2.json': buildState(messages),
      'state/mood.json': MOOD,
      // 记忆卡：用来断言「时间线在记忆卡之前」。
      'dsh/surfcore/memory/memory-card-prompt-qq.md': MEMORY_CARD_GROUP,
      'dsh/surfcore/memory/memory-card-prompt-qq-group.md': MEMORY_CARD_GROUP,
      ...files,
    },
    globals: { Date: vmDate(), Math: vmMath() },
  });
  try {
    return await run(h);
  } finally {
    await h.close();
  }
}

function buildPrompt(h, key, reason, opts = { delivery: true }) {
  return h.buildWakePromptV2(key, reason, 0, [], opts);
}

/** 从 prompt 里抠出【环境时间线】块（头部 + 连续的 `- ` 事件行）。 */
function extractTimeline(prompt) {
  const lines = prompt.split('\n');
  const start = lines.findIndex((l) => l.startsWith('【环境时间线】'));
  if (start < 0) return null;
  const block = [lines[start]];
  for (let i = start + 1; i < lines.length; i++) {
    if (!lines[i].startsWith('- ')) break;
    block.push(lines[i]);
  }
  return block;
}

// 夹具里的消息文本故意不含这些词——这样块里出现任何一个都说明是我们自己写进去的评价。
const SUGGESTION_WORDS = ['建议', '不要', '别', '冷清', '适合发', '机会', '可以发', '应该', '最好'];
function assertFactsOnly(block, label) {
  const text = block.join('\n');
  for (const word of SUGGESTION_WORDS) {
    assert.ok(!text.includes(word), `${label}：环境时间线里不能有评价/建议词「${word}」\n${text}`);
  }
  // 头部必须是事实字段：最后一条消息多久之前 + 谁发的。
  assert.match(
    block[0],
    /^【环境时间线】最后一条消息：(刚刚|\d+ (分钟|小时|天)前) · (你|管理员|群友)发的$/,
    `${label}：头部格式不对：${block[0]}`,
  );
  // 事件行格式：`- 相对时间 · 角色 · 摘要`；角色只允许 你/管理员/群友。
  for (const line of block.slice(1)) {
    assert.match(
      line,
      /^- (刚刚|\d+ (分钟|小时|天)前) · (你|管理员|群友) · .+$/,
      `${label}：事件行格式不对：${line}`,
    );
  }
}

// ── 1. 事故现场：8 小时没人说话，最后一条是她自己 ──────────────
const ALL_MESSAGES = {
  [GROUP_KURI]: KURI_MESSAGES,
  [GROUP_ACTIVE]: ACTIVE_MESSAGES,
  [PRIVATE_OWNER]: PRIVATE_MESSAGES,
};

await withHarness({ messages: ALL_MESSAGES }, async (h) => {
  const prompt = buildPrompt(h, GROUP_KURI, 'proactiveCheck');
  const block = extractTimeline(prompt);
  assert.ok(block, '群聊唤醒 prompt 必须有【环境时间线】块');
  assertFactsOnly(block, '事故现场');

  // 头部：真实时长 + 最后发言人（她自己）。
  assert.equal(block[0], '【环境时间线】最后一条消息：8 小时前 · 你发的');
  // 事件里要能看出来「最后一条是她自己发的」和更早的群友消息。
  assert.ok(block.includes('- 8 小时前 · 你 · [表情]'), '最后一条她自己发的表情要进时间线（占位不写表情名）');
  assert.ok(block.includes('- 8 小时前 · 群友 · 有人在吗'), '群友消息要进时间线');

  // P2-1：角色只给「你/管理员/群友」，管理员不能被写成群友；不出现任何昵称。
  assert.ok(block.includes('- 8 小时前 · 管理员 · 王总说就是半个gts，这有点太香了'),
    'isOwner 的管理员消息要显示成「管理员」');
  const blockText = block.join('\n');
  for (const nick of [OWNER_NICK, '群友甲', '群友乙', '群友A']) {
    assert.ok(!blockText.includes(nick), `环境时间线里不能出现昵称：「${nick}」`);
  }

  // P2-2：被引用原文 / 转发 id / @ 都要被剥掉（只用 plain，纯占位降级）。
  assert.ok(!blockText.includes('[引用'), '不能被引用原文泄漏进时间线');
  assert.ok(!blockText.includes('这是被引用的原文'), '被引用原文不能出现');
  assert.ok(block.includes('- 8 小时前 · 群友 · 原来真正的门槛是车位（'),
    '带引用的消息只保留自己的话');
  assert.ok(!blockText.includes('SECRET_FORWARD_ID_123'), '转发 id 不能出现');
  assert.ok(block.includes('- 8 小时前 · 群友 · [转发]'), '转发消息降级成占位');
  assert.ok(!blockText.includes('@'), '不能出现 @ 提及');
  assert.ok(block.includes('- 9 小时前 · 群友 · 该教育一下小孩了'), '@ 提及后面的正文要保留');
  // 没有 plain 的老消息：不能回退去读 text（text 里有引用原文）。
  assert.ok(!blockText.includes('没有 plain 的老消息'), '没有 plain 的老消息不能回退读 text');
  assert.ok(block.includes('- 8 小时前 · 群友 · [消息]'), '没有 plain 的老消息降级成占位');

  // proactiveCheck：必须同时有【主动机会】段和【环境时间线】段；
  // 文案永久中性（不写「主动冒泡的机会 / 大胆开口」），且不依赖时间线开关。
  assert.ok(prompt.includes('【主动机会】'), 'proactiveCheck 的【主动机会】段要在');
  assert.ok(prompt.includes('【环境时间线】'), 'proactiveCheck 必须带环境时间线');
  assert.ok(!prompt.includes('这是一次你可以主动冒泡的机会'), '不能再用「主动冒泡的机会」鼓励她');
  assert.ok(!prompt.includes('只要内容自然，就大胆开口'), '不能再用「大胆开口」鼓励她');
  assert.ok(prompt.includes('原因：定时看一眼这个群的动静，不是因为有人说话。'), '主动机会要用永久中性文案');

  // P2-3：冷群段只留事实 + 一句「想不想说话看你自己」，不给活动清单。
  assert.ok(prompt.includes('【群里现在没人】已经安静了 480 分钟。想不想说话看你自己。'),
    '冷群段只剩事实和「想不想说话看你自己」');
  for (const banned of ['翻翻热门', '看看喜欢的 up 主', '可以去干自己的事', '丢一张',
    '配一句话', '我路过看到这个', '不用解释为什么发']) {
    assert.ok(!prompt.includes(banned), `冷群段不能再有软建议：「${banned}」`);
  }

  // 块位置：在【本轮会话】之后、记忆卡之前。
  const atSession = prompt.indexOf('【本轮会话】');
  const atTimeline = prompt.indexOf('【环境时间线】');
  const atMemory = prompt.indexOf('【记忆卡');
  assert.ok(atSession >= 0 && atTimeline > atSession, '时间线要在【本轮会话】之后');
  assert.ok(atMemory > atTimeline, '时间线要在记忆卡之前');
  assert.ok(prompt.split('\n').indexOf(block[0]) < 12, '时间线块要在 prompt 开头区域（前 12 行内）');

  // 长度预算：块 ≤400 字、事件行 ≤8（默认 8 条）。
  assert.ok(block.join('\n').length <= 400, `环境时间线块超长：${block.join('\n').length}`);
  assert.ok(block.length - 1 <= 8, `事件行超过 8 条：${block.length - 1}`);

  // 通用结构（adapter → model）：只暴露角色，不暴露具体人名。
  const model = h.qqEnvironmentTimeline(GROUP_KURI);
  assert.equal(model.env.key, GROUP_KURI);
  assert.equal(model.env.platform, 'qq');
  assert.equal(model.env.place, 'group');
  // 跨 VM realm 的对象原型不同，不用 deepEqual；按字段断言。
  assert.deepEqual([...model.env.people].map((p) => [p.role, p.label]),
    [['self', '你'], ['owner', '管理员'], ['member', '群友']]);
  assert.ok(Array.isArray(model.events) && model.events.length === 8);
  for (const ev of model.events) {
    assert.ok(Number.isFinite(ev.at) && ev.at > 0, 'event.at 是时间戳');
    assert.ok(['self', 'member', 'owner'].includes(ev.actor), `event.actor 只能是角色：${ev.actor}`);
    assert.equal(typeof ev.kind, 'string');
    assert.ok(ev.summary.length > 0 && ev.summary.length <= 20, `event.summary ≤20 字：${ev.summary}`);
  }
  assert.equal(block.length - 1, model.events.length, '默认渲染最近 8 条（这里正好 8 条）');
  // 事件摘要：清洗后 ≤20 字、且不含昵称/引用/转发 id。
  for (const ev of model.events) {
    assert.ok(!/[\[\]@]/.test(ev.summary) || ev.summary === '[表情]' || ev.summary === '[图片]'
      || ev.summary === '[转发]' || ev.summary === '[消息]' || ev.summary === '[语音]'
      || ev.summary === '[文件]', `事件摘要不能带原始标记：${ev.summary}`);
  }

  // 不新增网络请求：构建 prompt 全程没有发出任何 fetch（fake fetch 记录为 0）。
  assert.equal((h.calls.http || []).length, 0, '环境时间线不能引入任何网络请求');
});

// ── 2. 3 分钟前群友说话 + 最近一小时 12 条 ──────────────────────
await withHarness({ messages: ALL_MESSAGES }, async (h) => {
  const prompt = buildPrompt(h, GROUP_ACTIVE, 'message');
  const block = extractTimeline(prompt);
  assert.ok(block, '活跃群的唤醒 prompt 也要有环境时间线');
  assertFactsOnly(block, '活跃群');
  assert.equal(block[0], '【环境时间线】最后一条消息：3 分钟前 · 群友发的');
  assert.ok(block.includes('- 3 分钟前 · 群友 · 什么模因污染'), '最后一条群友消息要在时间线里');
  assert.equal(block.length - 1, 8, '最近一小时 12 条 → 默认只渲染最近 8 条');
});

// ── 3. 私聊同样注入，对方 = 管理员（isOwner，不是「群友」）───────
await withHarness({ messages: ALL_MESSAGES }, async (h) => {
  const prompt = buildPrompt(h, PRIVATE_OWNER, 'message');
  const block = extractTimeline(prompt);
  assert.ok(block, '私聊唤醒 prompt 也要有环境时间线');
  assertFactsOnly(block, '私聊');
  assert.equal(block[0], '【环境时间线】最后一条消息：3 分钟前 · 管理员发的');
  assert.ok(block.includes('- 3 分钟前 · 管理员 · 帮我看看这个'), '私聊里对方（isOwner）要显示为「管理员」');
  assert.ok(!block.join('\n').includes(OWNER_NICK), '私聊里也不能显示管理员昵称');
  const model = h.qqEnvironmentTimeline(PRIVATE_OWNER);
  assert.equal(model.env.place, 'private');
  assert.ok(model.env.people.some((p) => p.role === 'owner' && p.label === '管理员'));
});

// ── 4. 关闭开关：prompt 里没有这个块；中性文案与开关无关（不复活旧句）──
await withHarness({ messages: ALL_MESSAGES, environmentTimeline: { enabled: false } }, async (h) => {
  const prompt = buildPrompt(h, GROUP_KURI, 'proactiveCheck');
  assert.equal(extractTimeline(prompt), null, '关闭时不能注入【环境时间线】');
  assert.ok(!prompt.includes('这是一次你可以主动冒泡的机会'), '关闭开关也不能复活旧句');
  assert.ok(!prompt.includes('只要内容自然，就大胆开口'), '关闭开关也不能复活「大胆开口」');
  assert.ok(prompt.includes('原因：定时看一眼这个群的动静，不是因为有人说话。'),
    '主动机会的中性文案是永久修改，与时间线开关无关');
  assert.ok(prompt.includes('【群里现在没人】已经安静了 480 分钟。想不想说话看你自己。'),
    '冷群段永久修改，与时间线开关无关');
});

// ── 5. 关 vs 开：只多这一块（同一夹具、同一随机种子） ──────────
const promptOff = await withHarness(
  { messages: ALL_MESSAGES, environmentTimeline: { enabled: false } },
  (h) => buildPrompt(h, GROUP_KURI, 'message'),
);
const promptOn = await withHarness(
  { messages: ALL_MESSAGES, environmentTimeline: { enabled: true } },
  (h) => buildPrompt(h, GROUP_KURI, 'message'),
);
{
  const block = extractTimeline(promptOn);
  assert.ok(block, '开着时必须有块');
  const stripped = promptOn.replace(`\n${block.join('\n')}\n\n`, '');
  assert.equal(stripped, promptOff, '开着 vs 关着：除了这一块，prompt 必须逐字节一致');
  const deltaLines = promptOn.split('\n').length - promptOff.split('\n').length;
  assert.ok(deltaLines <= block.length + 2, `只多块本身（+${deltaLines} 行）`);
}

// ── 6. 不同唤醒 reason 都走 base，都要注入 ─────────────────────
await withHarness({ messages: ALL_MESSAGES }, async (h) => {
  // 这些是 bridge 里真实会用到的 reason（evaluateWakeTriggerV2 / 定时器 / 队列），
  // 全部走 base 头部，所以都必须带时间线。style-review 是「只做说话自检」的独立一轮
  // （不读消息、不判断要不要说话），不走 base，按设计不含。
  const reasons = ['private', 'anyMessage', 'atMention', 'nameMention', 'question',
    'probability', 'echo', 'keyword:招牌词', 'speaker:某人', 'proactiveCheck', 'drive',
    'replyCheck', 'poke', 'history', 'timeout', 'bootstrap'];
  for (const reason of reasons) {
    const prompt = buildPrompt(h, GROUP_KURI, reason);
    assert.ok(prompt.includes('【环境时间线】'), `reason=${reason} 的唤醒 prompt 缺环境时间线`);
  }
});

// ── 7. 预算与配置上限：maxEvents 可调小，最多 8 条 ─────────────
await withHarness({ messages: { [GROUP_ACTIVE]: BUSY_MESSAGES, [GROUP_KURI]: KURI_MESSAGES, [PRIVATE_OWNER]: PRIVATE_MESSAGES } }, async (h) => {
  const prompt = buildPrompt(h, GROUP_ACTIVE, 'message');
  const block = extractTimeline(prompt);
  assert.equal(block.length - 1, 8, '默认最多 8 条事件');
});
await withHarness({ messages: { [GROUP_ACTIVE]: BUSY_MESSAGES, [GROUP_KURI]: KURI_MESSAGES, [PRIVATE_OWNER]: PRIVATE_MESSAGES }, environmentTimeline: { maxEvents: 3 } }, async (h) => {
  const block = extractTimeline(buildPrompt(h, GROUP_ACTIVE, 'message'));
  assert.equal(block.length - 1, 3, 'maxEvents=3 时只渲染 3 条');
});
await withHarness({ messages: { [GROUP_ACTIVE]: BUSY_MESSAGES, [GROUP_KURI]: KURI_MESSAGES, [PRIVATE_OWNER]: PRIVATE_MESSAGES }, environmentTimeline: { maxEvents: 99 } }, async (h) => {
  const block = extractTimeline(buildPrompt(h, GROUP_ACTIVE, 'message'));
  assert.equal(block.length - 1, 8, 'maxEvents 再大也封顶 8（提示词预算）');
});

console.log('environment timeline tests OK');
