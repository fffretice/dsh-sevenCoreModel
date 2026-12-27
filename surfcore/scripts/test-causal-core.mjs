#!/usr/bin/env node
// 因果核心回归（2026-12-14 审查整改 F）：窗口/归因 + 误报收紧 + 身份纠正过滤。
//
// 背景（生产 2026-12-14 实测）：
//   1) noteSpoke 不跳过已开口 pending：19:56 的 request pending 被 20:25 的第二句话覆盖，
//      窗口被拖长；log 里 5 条 spokeAt-at>45min（最长 85min）。
//   2) called_out 裸 /机器人/：9 条 called_out 里 8 条是「恐怖机器人/机器人士兵/智能体」误报。
//   3) guessMiss 桥接正则太宽：20 条里至少 12 条不是认错；12/11 23:05 管理员聊导弹说「不是这个」
//      被记成身份认错，且会经 evidence 块注入成「你说『不是这个』被纠正了」。
//
// 运行：node scripts/test-causal-core.mjs
import assert from 'node:assert/strict';
import {
  CAUSAL_DEFAULTS, emptyState, normalizeState, noteAction, noteSpoke, expirePending,
  detectCalledOut, CALLED_OUT_RE, noteCalledOut, isIdentityCorrection, noteGuessMiss, guessMissLine,
} from '../src/causal-core.js';

const t = 1797250000000;
const M = 60000;
const WIN = CAUSAL_DEFAULTS.windowMs;
const K = 'group:demo';
const K2 = 'group:other';
const P = 'private:7';
let n = 0;
const ok = (msg) => { n += 1; console.log(`✅ ${msg}`); };

// ── 一、noteSpoke：只标最新未开口 pending、45 分钟硬窗 ──────────────────────
{
  // 1) 第二句话不覆盖首次开口：spokeAt/spokeText 保持第一句，窗口从第一句算
  let s = noteAction(emptyState(), { key: K, source: 'drive', at: t });
  s = noteSpoke(s, { key: K, at: t + M, text: '第一句' });
  const firstAt = s.pending[0].spokeAt;
  s = noteSpoke(s, { key: K, at: t + 29 * M, text: '第二句（无关）' });
  assert.equal(s.pending.length, 1);
  assert.equal(s.pending[0].spoke, true);
  assert.equal(s.pending[0].spokeAt, firstAt, '第二句话不得改写 spokeAt');
  assert.equal(s.pending[0].spokeText, '第一句', '第二句话不得覆盖 spokeText');
  // 从第一句算 45 分钟：t+47M 超窗 → no_reply，延迟按第一句开口结算
  const r = expirePending(s, { at: t + 47 * M });
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].outcome, 'no_reply');
  assert.equal(r.events[0].latencyMs, 46 * M, '行动总耗时从行动开始算（结算点=第一句开口+45min）');
  assert.equal(r.events[0].replyLatencyMs, 45 * M, 'no_reply 的发言后延迟 = 45 分钟');
  ok('noteSpoke：第二句话不覆盖首次开口，窗口从首次开口算');
}
{
  // 2) 超过 45 分钟才开口：不认领旧行动（旧代码允许 windowMs*2 = 90min）
  let s = noteAction(emptyState(), { key: K, source: 'drive', at: t });
  s = noteSpoke(s, { key: K, at: t + WIN + M, text: '太晚了' });
  assert.equal(s.pending[0].spoke, false, '超过 45 分钟不标记 spoke');
  assert.equal(s.pending[0].spokeAt, 0);
  const r = expirePending(s, { at: t + WIN + M });
  assert.equal(r.events[0].outcome, 'silent', '没开口的旧行动按 silent 结，不算这次发言');
  // 边界：恰好 45 分钟仍允许
  let s2 = noteAction(emptyState(), { key: K, source: 'drive', at: t });
  s2 = noteSpoke(s2, { key: K, at: t + WIN, text: '卡点开口' });
  assert.equal(s2.pending[0].spoke, true, '恰好 windowMs 仍算开口');
  ok('noteSpoke：>45 分钟不认领（不再拖到 90min），=45 分钟边界仍可标');
}
{
  // 3) 只标最新未开口：两条 pending，先标最新那条；第二句不回头认领更旧的
  let s = noteAction(emptyState(), { key: K, source: 'drive', at: t });
  s = noteAction(s, { key: K, source: 'tool:search', at: t + M });
  s = noteSpoke(s, { key: K, at: t + 2 * M, text: '第一句' });
  let drive = s.pending.find((p) => p.source === 'drive');
  let search = s.pending.find((p) => p.source === 'tool:search');
  assert.equal(search.spoke, true, '最新未开口 pending 被标开口');
  assert.equal(search.spokeAt, t + 2 * M);
  assert.equal(drive.spoke, false, '更旧的 pending 不被冒领');
  s = noteSpoke(s, { key: K, at: t + 3 * M, text: '第二句' });
  drive = s.pending.find((p) => p.source === 'drive');
  search = s.pending.find((p) => p.source === 'tool:search');
  assert.equal(search.spokeAt, t + 2 * M, '已开口的最新 pending 不被覆盖');
  assert.equal(drive.spoke, false, '第二句不回头认领旧的 drive pending');
  ok('noteSpoke：只标最新未开口，第二句不回头认领更旧 pending');
}
{
  // 4) 跨会话隔离：别的 key 的发言不标记本会话 pending
  let s = noteAction(emptyState(), { key: K, source: 'drive', at: t });
  s = noteSpoke(s, { key: K2, at: t + M, text: '别的群' });
  assert.equal(s.pending[0].spoke, false);
  ok('noteSpoke：跨会话不误标');
}

// ── 二、called_out：去裸「机器人」误报，只认自我指认 ──────────────────────
{
  const falseCases = [
    '还有无人的恐怖机器人兵团',
    '快速释放大量恐怖机器人，四足的',
    '恐怖机器人小火车',
    '最恐怖还是恐怖机器人',
    '目之所及几千个恐怖机器人',
    '那个机器人士兵',
    '除了机器人还没法帮我做的事情我已经全都交给智能体',
    '你这机器人模型在哪买的',
    '这怪像机器人',
    '恐怖机器人一样冲过来',
    '你玩恐怖机器人吗',
    '机器人',
  ];
  for (const text of falseCases) {
    assert.equal(detectCalledOut(text), false, `不应判 called_out：${text}`);
  }
  assert.equal(CALLED_OUT_RE.test('恐怖机器人'), false, 'CALLED_OUT_RE 不再有裸「机器人」');
  const trueCases = [
    '你是不是机器人',
    '你是机器人吧',
    '你说话像机器人',
    '你像个机器人',
    '你这回复像机器人',
    '回复太像机器人了',
    '机器人味太冲',
    '像机器人一样',
    '你这机器人',
    '你这也太像机器人了',
    '你太机器人了',
    '你说话太机器人了',
    '八股',
    '像AI',
    'AI 味',
    '你生成的',
    '不像人',
  ];
  for (const text of trueCases) {
    assert.equal(detectCalledOut(text), true, `应判 called_out：${text}`);
  }
  ok('called_out：8 条真实「恐怖机器人/智能体」误报全部不再命中；自我指认/AI 类仍命中');
}
{
  // noteCalledOut 自身也兜底：非 called_out 文本不结算 pending、不写日志
  let s = noteAction(emptyState(), { key: K, source: 'tease:群友A', at: t });
  s = noteSpoke(s, { key: K, at: t + M, text: '逗一句' });
  const logBefore = s.log.length;
  const bad = noteCalledOut(s, { key: K, at: t + 2 * M, text: '恐怖机器人小火车' });
  assert.equal(bad.events.length, 0, '误报文本不结算 pending');
  assert.equal(bad.state.log.length, logBefore, '误报文本不写 called_out 日志');
  assert.equal(bad.state.pending.length, 1, 'pending 保留');
  assert.equal(bad.state.stats.bySource['tease:群友A']?.n ?? 0, 0, '误报不进分母');
  // 真 called_out 仍能结算
  const good = noteCalledOut(bad.state, { key: K, at: t + 3 * M, text: '你是不是机器人' });
  assert.equal(good.events.length, 1);
  assert.equal(good.events[0].outcome, 'called_out');
  assert.equal(good.state.pending.length, 0);
  assert.equal(good.state.stats.bySource['tease:群友A']?.n, 1);
  assert.equal(good.state.stats.bySource['tease:群友A']?.calledOut, 1);
  // 无 pending 的误报文本也不写 meta 日志
  const metaBad = noteCalledOut(emptyState(), { key: K, at: t, text: '除了机器人还没法帮我做的事情我已经全都交给智能体' });
  assert.equal(metaBad.events.length, 0);
  assert.equal(metaBad.state.log.length, 0, '误报不写 meta called_out');
  ok('noteCalledOut：误报不结算/不写日志，真 called_out 照常结算');
}

// ── 三、guessMiss：只认身份/认错类纠正、按 key、记原话 ──────────────────────
{
  const falseCases = [
    '不是这个',
    '不是这个意思',
    '是不是你干的（）',
    '是不是你？',
    '现在是不是这个角色up中',
    '不是这个黑皮，是黑人',
    '还好不是进来的时候不是这个题',
    '这不是你自己说的比闹钟早',
    '再真爱，染了黑就不是你想走就走了',
    '那抽到灰发绿眼的，你可别认错',
    '平时说招牌词不是鱼，认错的时候是鱼（',
    '行，三个就三个，到时候别笑我认错人（',
    '@招牌词·管理员 你哪有这么可爱',
    '没认错人',
    '我没有认错人',
    '认错题了',
    '承认错误',
  ];
  for (const text of falseCases) {
    assert.equal(isIdentityCorrection(text), false, `不应算认错类纠正：${text}`);
  }
  const trueCases = [
    '你看你又认错人了（',
    '这是示例角色不是你',
    '以后别老是认错成自己了',
    '@招牌词 那确实不是你（',
    '名字太像，群友A认错鱼抢答了…',
    '唔…认错了，蹲这么多天白蹲了（',
    '认错鱼了吧（',
    '这就不是你',
    '你认错人了',
    '这是角色不是你',
    '那确实不是你',
  ];
  for (const text of trueCases) {
    assert.equal(isIdentityCorrection(text), true, `应算认错类纠正：${text}`);
  }
  ok('认错分类：12/11「不是这个」「不是这个意思」等 16 条误报全部拒绝；真实认错类保留');
}
{
  // noteGuessMiss 写入前自己判一次；不把「不是这个」写进账本
  let s = noteGuessMiss(emptyState(), { key: K, at: t - 3600e3, detail: '不是这个', scene: 'identity' });
  assert.equal(s.guessMisses.length, 0, '误报不写入 guessMisses');
  s = noteGuessMiss(s, { key: K, at: t - 3500e3, detail: '你看你又认错人了（', scene: 'identity' });
  assert.equal(s.guessMisses.length, 1);
  assert.equal(s.guessMisses[0].key, K);
  assert.equal(s.guessMisses[0].detail, '你看你又认错人了（', 'detail 记原话');
  ok('noteGuessMiss：误报不写入；真纠正记原话+key');
}
{
  // 旧 state 里的误报在 normalize 时清掉（12/11 23:05「不是这个」不再出现）
  const legacy = {
    version: 2,
    pending: [], log: [],
    guessMisses: [
      { at: t - 255 * 60 * 1000, key: 'group:1000000002', detail: '不是这个', scene: 'identity' },
      { at: t - 300 * 60 * 1000, key: 'group:1000000002', detail: '不是这个意思', scene: 'identity' },
      { at: t - 400 * 60 * 1000, key: 'group:1000000002', detail: '这是示例角色不是你', scene: 'identity' },
    ],
  };
  const n1 = normalizeState(legacy);
  assert.equal(n1.guessMisses.length, 1, 'normalize 只保留真纠正');
  assert.equal(n1.guessMisses[0].detail, '这是示例角色不是你');
  ok('normalizeState：旧误报（「不是这个」）清理，真纠正保留');
}
{
  // key 过滤：A 群的认错不显示到 B 群/私聊；不传 key 宁可不提示
  const A = 'group:a';
  const B = 'group:b';
  let s = emptyState();
  s = noteGuessMiss(s, { key: A, at: t - 2 * 3600e3, detail: '你看你又认错人了（', scene: 'identity' });
  s = noteGuessMiss(s, { key: B, at: t - 3600e3, detail: '这是示例角色不是你', scene: 'identity' });
  const lineA = guessMissLine(s, { at: t, scene: 'identity', key: A });
  assert.ok(lineA.includes('你看你又认错人了'), 'A 群能看到自己的纠正');
  assert.ok(!lineA.includes('这是示例角色不是你'), 'A 群不显示 B 群的纠正');
  const lineB = guessMissLine(s, { at: t, scene: 'identity', key: B });
  assert.ok(lineB.includes('这是示例角色不是你'));
  assert.ok(!lineB.includes('你看你又认错人了'));
  assert.equal(guessMissLine(s, { at: t, scene: 'identity' }), '', '不传 key 不返回跨会话内容');
  assert.equal(guessMissLine(s, { at: t, scene: 'identity', key: 'group:c' }), '', '无记录的 key 返回空');
  assert.equal(guessMissLine(s, { at: t + 8 * 86400e3, scene: 'identity', key: A }), '', '超过 7 天不再提示');
  ok('guessMissLine：按 key 过滤、不传 key 不提示、7 天过期');
}
{
  // 记原话 & 不把对方纠正的话说成「你说」
  let s = noteGuessMiss(emptyState(), { key: K, at: t - 3600e3, detail: '你看你又认错人了（', scene: 'identity' });
  const line = guessMissLine(s, { at: t, scene: 'identity', key: K });
  assert.ok(line.includes('对方纠正你：「你看你又认错人了（」'), '无 mine 时明确是对方纠正');
  assert.ok(!/你说「你看你又认错人了/.test(line), '不能把对方的话说成「你说」');
  // 若将来桥接传入 mine（她原本那句），两者都摆出来
  let s2 = noteGuessMiss(emptyState(), { key: K, at: t - 3600e3, detail: '这是示例角色不是你', mine: '这是示例角色', scene: 'identity' });
  const line2 = guessMissLine(s2, { at: t, scene: 'identity', key: K });
  assert.ok(line2.includes('你说「这是示例角色」'), 'mine 原话保留');
  assert.ok(line2.includes('对方说「这是示例角色不是你」'), '对方原话保留');
  ok('guessMissLine：记原话；无 mine 不误称「你说」，有 mine 则双方原话并列');
}

console.log(`\n🎉 因果核心整改 F 测试通过（${n} 项）`);
