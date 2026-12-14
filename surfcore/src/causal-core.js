/**
 * 因果核心（2026-10-31）—— 纯逻辑层，零 I/O。
 *
 * 要解决的问题：
 *   现在的 drive 只靠「时间」衰减——她主动说了话、有没有人接，对下一次想不想说话没有影响。
 *   也就是说她的行动和结果之间没有闭环。人的驱力不是这样工作的：
 *   发出去的话有人接 → 满足（drive 降）；没人接 → 也降，但降得不一样。
 *
 * 这个模块只做三件事：
 *   1. noteAction   ：她主动做了点什么（主动私聊/在群里起话头/去看一眼）
 *   2. settle       ：窗口内有没有回响（replied / came / no_reply / silent）
 *   3. promptLine   ：把「有意外的那一次」压缩成一句陈述，交给她自己处理
 *
 * 刻意不做的事：
 *   · 不评价、不安慰、不总结成报表（那会变成表演）
 *   · 不算「成功率」给她看（那是 KPI）
 *   · 不在群里提示（只在私聊，避免当众尴尬）
 *
 * 依据：
 *   · Schultz 1997 / Fiorillo 2003：多巴胺编码预测误差，不是奖励本身
 *   · Balleine & Dickinson 1998：目标导向行为依赖行动-结果关联；结果不变的行为是习惯
 *   · Haggard 2017：能动感来自「预测 → 结果」的比较
 *   · Deci 1999：可预期的外部奖赏会削弱内在动机 → 所以这里不给分、不给等级
 */

export const CAUSAL_VERSION = 2;   // 2026-11-19：口径变更（分母只算已开口、预测按发言时点、一条消息只结算一条）

// 「被识破」的强信号：这些词本身就说明群友觉得她像 AI / 像程序，不用看语境。
// 2026-11-03：裸的「生成的」会被「anima生成的比较有特色」这种群友闲聊触发（实测误报过一次）。
// 改成必须指向她或者 AI 才认——「你这生成的」「AI 生成的」「机器生成的」。
// 2026-12-14（审查整改 F）：去掉裸「机器人」——实测 9 条 called_out 里 8 条是「恐怖机器人 /
// 机器人士兵 / 智能体」这类游戏/普通聊天误报（包括管理员说「除了机器人…交给智能体」）。
// 现在「机器人」必须是对她的自我指认（你/您的回复像机器人、机器人味、像机器人一样…），
// 且避开「你这是机器人模型」「这不是机器人吗」这类在聊物件的说法。
export const CALLED_OUT_RE = /八股|像\s*AI|像\s*ai|AI\s*味|ai\s*味|程序写|你[这那]?\s*生成|AI\s*生成|机器\s*生成|不像人|太假|演的|(?:你|您|她|回复|回得|回答|说话|语气|口吻|这段|这句)[^，。！？!?]{0,10}(?:(?<!不)是|就是|是不是|像不像|像|成了|变成|太像|真像|太|有点像个?|像个?|一个)\s*(?:个|一个|台|只)?\s*机器人(?=$|[，。！？!?…\s]|吧|吗|啊|嘛|呢|了|似的|一样)|(?:你|您)这(?:个|只|台)?\s*机器人(?=$|[，。！？!?…\s]|吧|吗|啊|嘛|呢|了|似的|一样)|机器人(?:味|感|式回复|式发言|回复|发言)|像\s*(?:个|一个|台)?\s*机器人(?:一样|似的)/i;

// 弱信号：「谁教的」「设定」单独出现时，在群里更常见的是惊讶和夸
// （「谁教你这么厉害的」），或者单纯在聊游戏设定。必须再看到语境才算。
export const CALLED_OUT_WEAK_RE = /谁教|设定/;
const CALLED_OUT_CONTEXT_RE = /怎么说话|这样说话|这么说话|那种说话|口癖|腔调|背课文|念稿|模板|套路|学来的|学的吧/;
const CALLED_OUT_PRAISE_RE = /厉害|好牛|太牛|牛啊|强的|好强|太强|可以啊|不错|好家伙|惊了|服了|太顶|学到了|进步/;

/**
 * 这段消息是不是在说她「像 AI」。
 * 2026-11-01：原来「谁教的」被当成负面，但群友说这句多数是夸（惊讶她学得像）。
 * 分两档：强信号直接算；弱信号要求同时有「说话方式」的语境，且没有明显夸的词。
 */
export function detectCalledOut(text) {
  const t = String(text || '');
  if (!t) return false;
  if (CALLED_OUT_RE.test(t)) return true;
  if (!CALLED_OUT_WEAK_RE.test(t)) return false;
  if (CALLED_OUT_PRAISE_RE.test(t)) return false;
  return CALLED_OUT_CONTEXT_RE.test(t);
}

// 「认错人/认错对象」类纠正（2026-12-14，审查整改 F）。
// 原来桥接侧用「不是你|不是这个|认错|…」一锅端，20 条 guessMisses 里至少 12 条不是认错
// （「不是这个意思」「是不是这个角色up中」「不是这个黑皮」…）；最近一条 12/11 23:05 管理员说
// 「不是这个」其实是在聊导弹，却被记成身份认错，并会经 evidence 块注入成「你说『不是这个』被纠正了」。
// 现在 causal-core 自己再判一次：只收明确的认错/身份纠正原话，泛泛的「不是这个/是不是你」不收。
const IDENTITY_CORRECTION_RE = /认错(?:了|人|鱼|成|角色|头像|我|她|他)|这是[^，。！？!?]{1,10}不是(?:你|她|他)|(?:这|那|就|确实|真)不是(?:你|她|他)(?=$|[（(，,。！!？?…\s])|(?:^|[，。！？!?（(])不是(?:你|我|她|他)(?=$|[（(，,。！!？?…\s])/;
// 反例：假设/劝阻/否认（「你可别认错」「认错的时候是鱼」「到时候别笑我认错人」「没认错人」）。
// 「以后别老是认错成自己了」含「别老是认错」，保留为真纠正。
const IDENTITY_CORRECTION_REJECT_RE = /认错的时候|可别认错|别认错|不要认错|别笑我认错|到时候[^，。！？!?]{0,10}认错|没(?:有)?认错/;

/** 这段消息是不是在纠正她「认错人/认错对象」？只认原话里的明确认错/身份纠正。 */
export function isIdentityCorrection(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return false;
  if (IDENTITY_CORRECTION_REJECT_RE.test(s)) return false;
  return IDENTITY_CORRECTION_RE.test(s);
}

export const CAUSAL_DEFAULTS = Object.freeze({
  enabled: true,
  windowMs: 45 * 60 * 1000,        // 行动后 45 分钟内算「有回响」
  maxPending: 50,
  maxLog: 300,
  promptPerDay: 1,                 // 一天最多一句，避免变成碎碎念
  promptFreshMs: 12 * 3600 * 1000, // 只提示 12 小时内的结算
  ignoredCooldownMs: 3 * 3600 * 1000, // 「没人接」的情绪反馈 3 小时内最多一次
  priorRate: 0.5,                  // 没历史时的先验回应率
  minSamplesForPrior: 3,
  // 2026-11-02：她开口前先猜「这句会不会有人接」，15 分钟后对账。
  // 15 分钟是从真实数据里定的：她发言后有人应的中位延迟 0.5~3 分钟，
  // p75 在 6~7 分钟，p90 才到 16 分钟。45 分钟的窗口太宽，会把半小时后的闲话也算成「回应」。
  predictWindowMs: 15 * 60 * 1000,
});

const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));

/** 本地日期 key（凌晨也算今天，不按 UTC）。 */
/** 夜间静默时段与高峰时段（2026-11-03 接入因果核心用，和桥接侧的机制共用一套常量）。 */
export const NIGHT_HOURS = Object.freeze({ start: 1, end: 7 });
export const PEAK_WINDOWS = Object.freeze([[9, 12], [14, 18]]);

/** 是否在深夜（默认 01:00–07:00，本地时区）。 */
export function isNightAt(at = Date.now()) {
  const h = new Date(Number(at)).getHours();
  return h >= NIGHT_HOURS.start && h < NIGHT_HOURS.end;
}

/** 是否在用电高峰（工作日 9–12、14–18，本地时区；节假日不谈，只做统计用）。 */
export function isPeakAtLocal(at = Date.now()) {
  const d = new Date(Number(at));
  const wd = d.getDay();
  if (wd === 0 || wd === 6) return false;
  const h = d.getHours();
  return PEAK_WINDOWS.some(([s, e]) => h >= s && h < e);
}

export function dayKey(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function emptyState() {
  return { version: CAUSAL_VERSION, pending: [], log: [], sceneMisses: [], guessMisses: [], stats: { bySource: {}, byStyle: {}, lastPromptDay: '', lastIgnoredAt: 0, calibration: { saidYes: { n: 0, hit: 0 }, saidNo: { n: 0, hit: 0 } } } };
}

/** 规整从磁盘读到的状态，防止旧版本/坏文件把逻辑搞崩。 */
export function normalizeState(raw) {
  const base = emptyState();
  if (!raw || typeof raw !== 'object') return base;
  // 2026-11-19（GPT 审查的因果核三问题）：v1 的 bySource/byStyle/byTime/calibration
  // 混了「没开口」的行动，口径不可比。升 v2 时把计数类字段封存到 archivedStats，
  // 新口径从零开始；但节流/游标字段（lastPromptDay/lastIgnoredAt/...）必须保留，
  // 否则上线当天她会多收一条提示、_first no_reply 立刻触发忽略反馈。
  const fromVersion = Number(raw.version || 1);
  // 2026-11-19（review P1）：用 CAUSAL_VERSION 比较，不写死 2——以后升 v3 时这条门才不会失效。
  // 注意：只有「口径变更」的版本才该清零计数；v3 若只是加字段，迁移函数里要单独判断。
  const isLegacy = fromVersion < 2;   // 目前唯一的「口径变更」是 v1→v2
  const legacyStats = isLegacy && raw.stats && typeof raw.stats === 'object' ? raw.stats : null;
  const prevStats = raw.stats && typeof raw.stats === 'object' ? raw.stats : {};
  const pending = Array.isArray(raw.pending) ? raw.pending.filter((x) => x && x.key && Number(x.at)) : [];
  const log = Array.isArray(raw.log) ? raw.log.filter((x) => x && x.key && Number(x.at)) : [];
  // 2026-11-04：场合失误（把只该私下说的话发进群、被管理员点出来）。
  const sceneMisses = Array.isArray(raw.sceneMisses)
    ? raw.sceneMisses.filter((x) => x && Number(x.at) && String(x.mine || '').trim()).slice(-20)
    : [];
  // 2026-11-06：认错人/认错东西被纠正。只记事实，不评分。
  // 2026-12-14（整改 F）：旧数据里的泛泛误报（「不是这个」「不是这个意思」等）在归一化时清掉；
  // 只保留通过 isIdentityCorrection 的原话；detail 留原话（≤120），mine 可选（她原本那句）。
  const guessMisses = Array.isArray(raw.guessMisses)
    ? raw.guessMisses
      .filter((x) => x && Number(x.at) && String(x.detail || '').trim())
      .map((x) => {
        const row = {
          at: Number(x.at),
          key: String(x.key || '').slice(0, 80),
          detail: String(x.detail || '').replace(/\s+/g, ' ').trim().slice(0, 120),
          scene: String(x.scene || '').slice(0, 40),
        };
        const mine = String(x.mine || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        if (mine) row.mine = mine;
        return row;
      })
      .filter((x) => isIdentityCorrection(x.detail))
      .slice(-20)
    : [];
  return {
    version: CAUSAL_VERSION,
    pending: pending.slice(-CAUSAL_DEFAULTS.maxPending),
    log: log.slice(-CAUSAL_DEFAULTS.maxLog),
    sceneMisses,
    guessMisses,
    stats: {
      // 2026-11-19（review P1-2）：不再手写节流字段白名单——
      // 先用 ...prevStats 原样保留所有未知/新增字段，再按需覆盖。
      // 这样以后加 lastXxxAt 之类的节流字段不会因为忘记补清单而被丢掉。
      ...prevStats,
      // v2 口径：bySource/byStyle/byTime/calibration 只算「已开口且可结算」的行动。
      // v1 的这四个字段混了 silent/came，口径不可比，统一清零（旧值在 archivedStats）。
      bySource: legacyStats ? {} : (prevStats.bySource && typeof prevStats.bySource === 'object' ? prevStats.bySource : {}),
      byStyle: legacyStats ? {} : (prevStats.byStyle && typeof prevStats.byStyle === 'object' ? prevStats.byStyle : {}),
      byTime: legacyStats ? {} : (prevStats.byTime && typeof prevStats.byTime === 'object' ? prevStats.byTime : {}),
      // 预测校准账：旧值用错了计时起点（bug2），留着会污染新口径 → 清零，只保留节流时间
      calibration: {
        saidYes: { n: legacyStats ? 0 : Number(prevStats?.calibration?.saidYes?.n || 0), hit: legacyStats ? 0 : Number(prevStats?.calibration?.saidYes?.hit || 0) },
        saidNo: { n: legacyStats ? 0 : Number(prevStats?.calibration?.saidNo?.n || 0), hit: legacyStats ? 0 : Number(prevStats?.calibration?.saidNo?.hit || 0) },
        lastPromptAt: Number(prevStats?.calibration?.lastPromptAt || 0),
      },
    },
    // 旧口径的计数封存（不写进 log，仅供审计/回放）
    // 已迁移过的（version 2）要原样保留 archivedStats，否则第二次 normalize 会丢
    ...(legacyStats
      ? { archivedStats: { fromVersion, toVersion: CAUSAL_VERSION, archivedAt: Date.now(), reason: '分母口径变更（不再把没开口算进回应率）', stats: legacyStats } }
      : (raw.archivedStats && typeof raw.archivedStats === 'object' ? { archivedStats: raw.archivedStats } : {})),
  };
}

function makeId(now) {
  return `c${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function bump(stats, source, outcome) {
  const s = stats.bySource[source] || (stats.bySource[source] = { n: 0, replied: 0, noReply: 0 });
  s.n += 1;
  if (outcome === 'replied') s.replied += 1;
  if (outcome === 'no_reply') s.noReply += 1;
  if (outcome === 'called_out') s.calledOut = (s.calledOut || 0) + 1;
}

/** 按「说话的形态」记一笔：长度带 + 问句/陈述。只统计，不评分。 */
function bumpStyle(stats, style, outcome) {
  if (!style || !stats) return;
  if (!stats.byStyle || typeof stats.byStyle !== 'object') stats.byStyle = {};
  const lens = Number(style.lens) || 0;
  const band = lens <= 12 ? 'short' : lens <= 30 ? 'medium' : 'long';
  const dims = [`len:${band}`, style.isQ ? 'q' : 'plain'];
  if (style.isList) dims.push('list');
  // 只在「有」的时候记一笔：这样每个维度都是「带这个特征的句子，被接的比例」
  if (style.hasParticle) dims.push('particle');
  if (style.hasLaugh) dims.push('laugh');
  if (style.reactive) dims.push('reactive');
  if (style.hasQuote) dims.push('quote');
  if (style.echo) dims.push('echo');
  // 发图 vs 只打字：这是两个互斥的对照组，用来回答「哪种更容易被接」
  dims.push(style.isSticker ? 'sticker' : 'text');
  const replied = outcome === 'replied' ? 1 : 0;
  for (const d of dims) {
    const s = stats.byStyle[d] || (stats.byStyle[d] = { n: 0, replied: 0 });
    s.n += 1;
    s.replied += replied;
  }
}

/** 按「什么时候开口」记一笔：夜里/白天、高峰/空闲。只统计，不评分。 */
function bumpTime(stats, at, outcome) {
  if (!stats) return;
  if (!stats.byTime || typeof stats.byTime !== 'object') stats.byTime = {};
  const replied = outcome === 'replied' ? 1 : 0;
  const dims = [isNightAt(at) ? 'night' : 'day', isPeakAtLocal(at) ? 'peak' : 'off'];
  for (const d of dims) {
    const s = stats.byTime[d] || (stats.byTime[d] = { n: 0, replied: 0 });
    s.n += 1;
    s.replied += replied;
  }
}

/** 同类行动的回应率（带先验，样本少时偏向 0.5）。 */
export function expectedRate(stats, source, opts = {}) {
  const prior = Number(opts.priorRate ?? CAUSAL_DEFAULTS.priorRate);
  const minN = Number(opts.minSamplesForPrior ?? CAUSAL_DEFAULTS.minSamplesForPrior);
  const s = stats?.bySource?.[source];
  if (!s || !s.n) return prior;
  const n = s.n;
  const hits = s.replied || 0;
  if (n < minN) {
    const w = n / minN;
    return prior * (1 - w) + (hits / n) * w;
  }
  return hits / n;
}

/** 记一次主动行动。同一会话 10 分钟内不重复记（防抖）。 */
export function noteAction(state, { key, source = 'drive', detail = '', at = Date.now(), id } = {}) {
  const st = normalizeState(state);
  if (!key) return st;
  const recent = st.pending.find((p) => p.key === key && p.source === source && at - Number(p.at) < 10 * 60 * 1000);
  if (recent) return st;
  st.pending.push({ id: id || makeId(at), key, source, detail: String(detail).slice(0, 80), at, spoke: false, spokeAt: 0 });
  if (st.pending.length > CAUSAL_DEFAULTS.maxPending) {
    st.pending = st.pending.slice(-CAUSAL_DEFAULTS.maxPending);
  }
  return st;
}

/**
 * 被识破：有消息在说她「像 AI / 八股 / 谁教的」。
 * 优先结算该会话还没结算的 pending，记成 called_out；没有 pending 也单独记一条，
 * 因为它本身就是最直接的一次「结果」，而且比 replied 更该被记住。
 */
export function noteCalledOut(state, { key, at = Date.now(), text = '' } = {}) {
  const st = normalizeState(state);
  const t = String(text || '');
  // 2026-12-14（整改 F）：调用方已用 detectCalledOut 过滤；这里再兜一层——带 text 调用时，
  // 非自我指认的「机器人」闲聊（如「恐怖机器人小火车」「除了机器人…智能体」）不得结算 pending、
  // 也不得写 called_out 日志。text 为空时保留旧接口语义（调用方自行确认是 called_out）。
  if (t && !detectCalledOut(t)) return { state: st, events: [] };
  const events = [];
  const keep = [];
  let settled = false;
  for (const p of st.pending) {
    if (p.key !== key || settled) { keep.push(p); continue; }
    // 2026-11-19（review P1）：bug2 的锚点只改了 settleIncoming/expirePending，这里漏了——
    // 「14 分钟才开口、t+50 被识破」的 pending 会不结算，改走 meta，随后 expire 又记 no_reply（同一件事两条日志）。
    if (at - Number(p.spokeAt || p.at) > CAUSAL_DEFAULTS.windowMs) { keep.push(p); continue; }
    events.push(settleOne(st, p, { at, outcome: 'called_out' }));
    settled = true;
  }
  if (!settled) {
    st.log.push({
      id: makeId(at), key, source: 'meta', detail: String(text).slice(0, 80), at,
      spoke: false, spokeAt: 0, outcome: 'called_out', latencyMs: 0, surprise: 1, shownAt: 0,
    });
  }
  st.pending = keep.slice(-CAUSAL_DEFAULTS.maxPending);
  st.log = st.log.slice(-CAUSAL_DEFAULTS.maxLog);
  return { state: st, events };
}

/**
 * 她真的开口了（发送成功）。只标记「该会话最新一条 pending」，且必须同时满足：
 *   · 这条 pending 还没开口（p.spoke !== true）——已开口的绝不重写 spokeAt/spokeText，
 *     否则后续每一次发言都会覆盖首次结果、把 45 分钟窗口一路往后拖；
 *   · at - p.at <= windowMs（45 分钟）——超过行动窗口的旧 pending 不再算到这句头上，
 *     不再允许旧代码的 windowMs*2（90 分钟）。
 * 两者都不满足时什么都不做：第二句/无关发言不会冒领旧行动，也不能回头认领更旧的 pending。
 * （2026-12-14 审查整改 F：实测 pending cmxn7v8x193c5 19:56 的首次回复被 20:25 的发言覆盖，
 *  log 中 5 条 spokeAt-at>45min、最长 85min。）
 */
/**
 * 她开口前自己猜了一句「这话会不会有人接」（2026-11-02）。
 * 格式：正文末尾 `[[接住:会]]` / `[[接住:不会]]`。发送前会剥掉，群友看不到。
 *
 * 为什么值得记：预测和实际之间的差，才是真正的反思素材——
 * 不是「没人接」，是「我以为会有人接，结果没有」。这给的是校准，不是叙事。
 * 依据：SAMULE（EMNLP 2025）的 foresight-based reflection；
 * Haggard 2017 的能动感来自「预测 → 结果」比较。
 */
const PREDICT_RE = /\[\[\s*(?:接住|接)\s*[:：]\s*(会|不会|能|不能|有|没有)\s*\]\]/;

/** 从她的话里解析预测：1=猜有人接，0=猜没人接，null=没猜。 */
export function parsePredict(text) {
  const m = PREDICT_RE.exec(String(text || ''));
  if (!m) return null;
  return /不会|不能|没有/.test(m[1]) ? 0 : 1;
}

/** 把预测标记从正文里剥掉——这东西不能让人看见。 */
export function stripPredict(text) {
  return String(text || '').replace(new RegExp(PREDICT_RE.source, 'g'), '').replace(/[ \t]+$/gm, '').trimEnd();
}

export function noteSpoke(state, { key, at = Date.now(), text = '', echo = false, sticker = null } = {}) {
  // 2026-11-02：把她「说的是什么样的句子」也记下来（长度带 / 是否问句），
  // 结算时按这个维度统计，才知道哪种说法更容易被接——这是给「反思」用的，不是给她看的成绩单。
  const t = String(text || '');
  const compact = t.replace(/\s+/g, '');
  const hasSticker = sticker !== null && sticker !== undefined && String(sticker) !== '';
  const style = (compact.length || hasSticker)
    ? {
        lens: compact.length,
        isQ: /[？?]/.test(t),
        isList: /^[-•·\d]|、|；/.test(t.trim()) || t.split('\n').filter(Boolean).length >= 3,
        // 2026-11-02：管理员说「不止句长，还有说话方式」。这里加几个能自动判、又确实像人的：
        // 语气词（口语感）、笑/草（网络感）、反应式开场（唔/诶/哦）、引用（对话感）。
        hasParticle: /[啊吧呢嘛呀哦啦呗捏]/.test(compact),
        hasLaugh: /草|哈哈|笑死|绷|乐|6\b/.test(compact),
        reactive: /^(唔|诶|哎|哦|嗯|啊|咦|喂)/.test(compact),
        hasQuote: /^\[引用|^\[回复/.test(t.trim()),
        // 跟了群里的复读：这是「群里什么模式值得跟」的唯一证据来源
        echo: Boolean(echo),
        isSticker: hasSticker,
        stickerNo: hasSticker ? String(sticker) : '',
      }
    : null;
  const st = normalizeState(state);
  const predict = parsePredict(t);
  // 2026-11-02：发图也是一次「开口」。之前只记文字，所以她发图的后果永远不回流，
  // 也就没法知道「发图」和「只打字」哪个更容易被人接。
  // 2026-12-14（整改 F）：只认该会话最新一条 pending；已开口的不覆盖，超 45 分钟的不认领。
  for (let i = st.pending.length - 1; i >= 0; i -= 1) {
    const p = st.pending[i];
    if (p.key !== key) continue;
    if (p.spoke) break;                                   // 最新一条已经开口 → 不重写、也不回头认领更旧的
    if (at - Number(p.at) > CAUSAL_DEFAULTS.windowMs) break; // 超行动窗口 → 不算这句头上
    p.spoke = true;
    p.spokeAt = at;
    p.spokeText = String(t).slice(0, 120);
    if (style) p.style = style;
    if (predict !== null) p.predict = predict;
    break;
  }
  return st;
}

function settleOne(state, p, { at, outcome }) {
  const latencyMs = Math.max(0, at - Number(p.at));
  // 2026-11-19（bug2）：两条时间轴分开——
  //   latencyMs     = 行动开始 → 结果（含「她多久才开口」）
  //   replyLatencyMs = 她真的开口 → 结果（「说完多久有人接」）
  // 预测对账必须用后者：她 14 分钟才开口、2 分钟后有人接，是猜对了，不是猜错。
  const replyLatencyMs = p.spokeAt ? Math.max(0, at - Number(p.spokeAt)) : null;
  const rate = expectedRate(state.stats, p.source);
  const r = outcome === 'replied' ? 1 : 0;   // called_out 也是负面：被识破不算接住
  const surprise = Math.round(Math.abs(r - rate) * 100) / 100;
  const entry = {
    id: p.id, key: p.key, source: p.source, detail: String(p.detail || ''), at: p.at, spoke: Boolean(p.spoke),
    spokeAt: Number(p.spokeAt || 0), outcome, latencyMs, replyLatencyMs, surprise, shownAt: 0,
  };
  // 2026-11-02：她猜的准不准。窗口用 15 分钟，不是 45——
  // 45 分钟那条是「这次主动行动有没有结果」，这里是「我说完这句话，15 分钟内有没有人接」。
  // 2026-11-19（bug2）：用 replyLatencyMs，不用 latencyMs。
  if (outcome !== 'ambiguous' && replyLatencyMs !== null && (p.predict === 0 || p.predict === 1)) {
    const gotReply = outcome === 'replied' && replyLatencyMs <= CAUSAL_DEFAULTS.predictWindowMs;
    if (!state.stats.calibration) {
      state.stats.calibration = { saidYes: { n: 0, hit: 0 }, saidNo: { n: 0, hit: 0 }, lastPromptAt: 0 };
    }
    const bucket = p.predict === 1 ? state.stats.calibration.saidYes : state.stats.calibration.saidNo;
    bucket.n += 1;
    if ((p.predict === 1) === gotReply) bucket.hit += 1;
    entry.predict = p.predict;
    entry.predictedHit = (p.predict === 1) === gotReply;
  }
  state.log.push(entry);
  // 2026-11-19（bug3）：没开口（silent/came）或无法归因（ambiguous）不计入回应率分母。
  // 日志保留，供审计与 outcomeBrief 用。
  if (!p.spoke || outcome === 'ambiguous') return entry;
  bump(state.stats, p.source, outcome);
  bumpStyle(state.stats, p.style, outcome);
  // 2026-11-03：夜里/高峰开口的后果也回流——她能看到「这个点说话有多少人接」。
  bumpTime(state.stats, Number(p.spokeAt || p.at), outcome);
  return entry;
}

/**
 * 有消息进来时结算该会话的 pending。
 *   spoke  → replied
 *   !spoke → came（场子自己热了，不算她的功劳）
 */
/** 两句话共用的 2 字片段个数——判「这句是不是在接她那句」用的。 */
function sharedBigrams(a, b) {
  const A = String(a || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '');
  const B = String(b || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '');
  if (A.length < 2 || B.length < 2) return 0;
  const set = new Set();
  for (let i = 0; i < A.length - 1; i += 1) set.add(A.slice(i, i + 2));
  const seen = new Set();
  let hit = 0;
  for (let i = 0; i < B.length - 1; i += 1) {
    const g = B.slice(i, i + 2);
    if (set.has(g) && !seen.has(g)) { hit += 1; seen.add(g); }
  }
  return hit;
}

/**
 * 这条消息是不是在「接她」（2026-11-04）。
 * 管理员：「群里只要有人说话就算接住，不代表接的是她。」
 * 判定不靠语义理解，只看四个客观信号：引用她 / 点名她 / 和她刚才那句有字面重叠 / 短时间内出现「你」。
 */
export function looksLikeReplyTo(pending, { text = '', quoteTargetIsSelf = false, direct = false, at = Date.now() } = {}) {
  if (quoteTargetIsSelf) return true;
  if (direct) return true;
  const mine = String(pending?.spokeText || '');
  const gap = at - Number(pending?.spokeAt || pending?.at || 0);
  const overlap = mine ? sharedBigrams(mine, text) : 0;
  if (overlap >= 2) return true;
  // 短句借字少：刚说完 2 分钟内、只共用一个词、对方这句也不长，也算在接她。
  // （「不扇，嫌累」→「嫌累就别扇了哈哈哈」只共用「嫌累」，但明显是接着说的）
  const nextLen = String(text || '').replace(/\s+/g, '').length;
  if (overlap >= 1 && gap < 120 * 1000 && nextLen <= 20) return true;
  if (String(text || '').includes('你') && gap < 180 * 1000) return true;
  return false;
}

export function settleIncoming(state, { key, at = Date.now(), text = '', quoteTargetIsSelf = false, direct = false } = {}) {
  const st = normalizeState(state);
  // 2026-11-19（bug1）：一条入站消息**最多结算一条行动**。
  // 旧逻辑遍历同会话所有 pending，每条都 looksLikeReplyTo 命中就结算——
  // 「直接称呼她、没引用」会让两个等待中的行动同时记 replied，回应率虚高。
  //
  // 新逻辑：
  //   1. 找出「像在接她」的 pending（老判据不变）
  //   2. 优先结算「已开口」里 spokeAt 最新的那条
  //   3. 同批其余「已开口」的 pending 标 ambiguous 出队（不记功、不进分母、不触发情绪）
  //   4. 「没开口」的留 pending，等 came/silent 自然结算
  const isPrivate = String(key || '').startsWith('private:');
  const keep = [];
  const matched = [];
  for (const p of st.pending) {
    if (p.key !== key) { keep.push(p); continue; }
    if (at - Number(p.spokeAt || p.at) > CAUSAL_DEFAULTS.windowMs) { keep.push(p); continue; }
    if (!isPrivate && !looksLikeReplyTo(p, { text, quoteTargetIsSelf, direct, at })) { keep.push(p); continue; }
    matched.push(p);
  }
  if (!matched.length) {
    st.pending = keep.slice(-CAUSAL_DEFAULTS.maxPending);
    return { state: st, events: [] };
  }
  const spoken = matched.filter((p) => p.spoke);
  let target;
  let ambiguousExtras = [];
  if (spoken.length) {
    // 已开口的：取 spokeAt 最新那条；其余同批标 ambiguous
    target = spoken.reduce((a, b) => (Number(b.spokeAt || 0) > Number(a.spokeAt || 0) ? b : a));
    ambiguousExtras = spoken.filter((p) => p !== target);
  } else {
    // 都没开口：取最新一条记 came
    target = matched.reduce((a, b) => (Number(b.at || 0) > Number(a.at || 0) ? b : a));
  }
  const events = [];
  for (const p of matched) {
    if (p === target) {
      events.push(settleOne(st, p, { at, outcome: p.spoke ? 'replied' : 'came' }));
    } else if (ambiguousExtras.includes(p)) {
      // 同批无法归因 → ambiguous：留日志，不进统计，不触发情绪惩罚
      events.push(settleOne(st, p, { at, outcome: 'ambiguous' }));
    } else {
      keep.push(p);   // 没开口的其他 pending 留下来等 came/silent
    }
  }
  st.pending = keep.slice(-CAUSAL_DEFAULTS.maxPending);
  st.log = st.log.slice(-CAUSAL_DEFAULTS.maxLog);
  return { state: st, events, ambiguous: ambiguousExtras.length > 0 };
}

/**
 * 超窗结算（定时器调用）。
 *   spoke  → no_reply（说了没人接）
 *   !spoke → silent（只是看了一眼，不算失败）
 * 返回的 events 里 outcome==='no_reply' 的，调用方可以给一次情绪反馈。
 */
export function expirePending(state, { at = Date.now() } = {}) {
  const st = normalizeState(state);
  const events = [];
  const keep = [];
  for (const p of st.pending) {
    // 2026-11-19（bug2）：窗口从「她真的开口」算，不是从「行动开始」算。
    // 旧逻辑下她 14 分钟才开口、30 分钟后有人接，会被提前结案成 no_reply。
    const anchor = Number(p.spokeAt || p.at);
    if (at - anchor <= CAUSAL_DEFAULTS.windowMs) { keep.push(p); continue; }
    // 结算时点用窗口末尾，延迟才不会算成 45 分钟整
    const endAt = anchor + CAUSAL_DEFAULTS.windowMs;
    events.push(settleOne(st, p, { at: endAt, outcome: p.spoke ? 'no_reply' : 'silent' }));
  }
  st.pending = keep.slice(-CAUSAL_DEFAULTS.maxPending);
  st.log = st.log.slice(-CAUSAL_DEFAULTS.maxLog);
  return { state: st, events };
}

/** 这条结算值不值得给一次「被冷落」的情绪反馈。 */
/**
 * 认错人 / 认错东西，被群里纠正了一次。只记事实、不评分。
 * 2026-12-14（整改 F）：
 *   · 只收身份/认错类纠正原话（isIdentityCorrection），泛泛的「不是这个」不进；
 *   · detail 记原话（≤120；旧代码只留 60 且渲染时把对方的话当成「你说」）；mine 可选（她原本那句）；
 *   · 按 key 归属会话，供 guessMissLine 做同会话过滤。
 */
export function noteGuessMiss(state, { key = '', at = Date.now(), detail = '', mine = '', scene = '' } = {}) {
  const st = normalizeState(state);
  const raw = String(detail || '').replace(/\s+/g, ' ').trim();
  if (!raw || !isIdentityCorrection(raw)) return st;
  const row = { at, key: String(key || '').slice(0, 80), detail: raw.slice(0, 120), scene: String(scene || '').slice(0, 40) };
  const mineText = String(mine || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (mineText) row.mine = mineText;
  st.guessMisses.push(row);
  if (st.guessMisses.length > 20) st.guessMisses = st.guessMisses.slice(-20);
  return st;
}

/**
 * 最近这类判断出过几次错——只陈述，不建议她说什么。
 * 2026-12-14（整改 F）：必须传 key，只取同一会话的纠正，避免把 A 群的认错带到 B 群/私聊；
 * 没有 key（旧调用）时宁可不提示。旧数据里不认错类的误报由 normalizeState 清掉。
 * 渲染时不再把「对方纠正的原话」说成「你说」；有 mine 时两者都摆出来。
 */
export function guessMissLine(state, { at = Date.now(), scene = '', key = '' } = {}) {
  const st = normalizeState(state);
  const wantKey = String(key || '').trim();
  if (!wantKey) return '';
  const week = 7 * 24 * 3600 * 1000;
  const recent = st.guessMisses.filter((x) => at - Number(x.at) < week && String(x.key || '') === wantKey && isIdentityCorrection(x.detail));
  if (!recent.length) return '';
  const same = scene ? recent.filter((x) => x.scene === scene) : [];
  const pick = same.length ? same : recent;
  const last = pick[pick.length - 1];
  const when = new Date(Number(last.at)).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const his = String(last.detail || '').slice(0, 60);
  const mine = String(last.mine || '').slice(0, 40);
  const what = mine
    ? `你说「${mine}」，被纠正了（对方说「${his}」）`
    : `对方纠正你：「${his}」`;
  return `- 最近这种判断你出过错：${when} ${what}${pick.length > 1 ? `（同类共 ${pick.length} 次）` : ''}`;
}

export function shouldFeelIgnored(state, event, { at = Date.now() } = {}) {
  const st = normalizeState(state);
  if (!event || event.outcome !== 'no_reply') return false;
  const last = Number(st.stats.lastIgnoredAt || 0);
  // last=0 表示从来没忽略过，不该被冷却挡住（否则第一次永远不触发）
  if (last && at - last < CAUSAL_DEFAULTS.ignoredCooldownMs) return false;
  return true;
}

/**
 * 生成一句提示。只在私聊、每天最多一句、优先意外的。
 * 返回 { state, line }；没有可说的就 line=''。
 */
export function promptLine(state, { isPrivate = false, at = Date.now(), opts = {} } = {}) {
  const st = normalizeState(state);
  const max = Number(opts.promptPerDay ?? CAUSAL_DEFAULTS.promptPerDay);
  const fresh = Number(opts.promptFreshMs ?? CAUSAL_DEFAULTS.promptFreshMs);
  if (!isPrivate) return { state: st, line: '' };
  if (st.stats.lastPromptDay === dayKey(at)) return { state: st, line: '' };

  const allow = Array.isArray(opts.sources) && opts.sources.length ? new Set(opts.sources) : null;
  const candidates = st.log
    .filter((e) => !allow || allow.has(e.source))
    .filter((e) => !e.shownAt && (e.outcome === 'replied' || e.outcome === 'no_reply' || e.outcome === 'called_out'))
    .filter((e) => at - Number(e.at) <= fresh)
    .sort((a, b) => {
      // 被识破 > 别的结果：这条最该让她知道
      const rank = (e) => (e.outcome === 'called_out' ? 2 : 1);
      return (rank(b) - rank(a)) || (b.surprise - a.surprise) || (b.at - a.at);
    });
  if (!candidates.length || max < 1) return { state: st, line: '' };

  const e = candidates[0];
  e.shownAt = at;
  st.stats.lastPromptDay = dayKey(at);
  // 一句陈述，不解释、不安慰、不问她问题。
  const who = String(e.key).startsWith('private:') ? '他' : '群里';
  let line;
  if (e.outcome === 'called_out') {
    line = `\n【因果】上次有人说你说话像 AI。不用解释，也不用证明自己不是——换个说法就行。\n`;
  } else if (e.outcome === 'replied') {
    line = `\n【因果】你上次主动找${who}，有人接了。\n`;
  } else {
    line = `\n【因果】你上次主动找${who}，没人接。\n`;
  }
  return { state: st, line };
}

/**
 * 「你说话的样子」——把风格统计接进因果核心（2026-11-02）。
 *
 * 管理员问「群友的说话模式能不能学进去」。原来的 style-core 只比「谁长谁短」，
 * 没有结果反馈；这里改成**按结果**：短句/长句/问句这几种说法，哪一种更容易被人接。
 *
 * 和 promptLine 的区别：promptLine 每天一句、说的是「某次行动」；
 * 这个是**统计口径**：每天最多一次，样本不到 8 次不说——宁可不说，也别拿噪声指导她。
 * （原来写的是三天，管理员说太慢：她一天说 40 多句，一天就够攒样本了。）
 */
export function styleStatLine(state, { at = Date.now(), minN = 8, cooldownMs = 24 * 3600 * 1000, opts = {} } = {}) {
  const st = normalizeState(state);
  const bs = st.stats.byStyle || {};
  const last = Number(opts.lastStylePromptAt ?? st.stats.lastStylePromptAt ?? 0);
  if (last && at - last < cooldownMs) return { state: st, line: '' };
  const rows = [];
  for (const [dim, s] of Object.entries(bs)) {
    const n = Number(s?.n) || 0;
    if (n < minN) continue;
    rows.push({ dim, n, replied: Number(s.replied) || 0 });
  }
  if (rows.length < 2) return { state: st, line: '' };
  const LABEL = {
    'len:short': '短句', 'len:medium': '中等长度', 'len:long': '长句',
    q: '问句', plain: '陈述句', list: '列点',
    particle: '带语气词', laugh: '带笑/草', reactive: '开头先应一声', quote: '引用着回',
    echo: '跟着群友复读',
    sticker: '配图/发图时',
    text: '只打字时',
  };
  // 优先展示「会说话的方式」那几维（不是长度），有数才说
  // 2026-11-02：把「发图 vs 只打字」放最前面——这是她最该先知道的对比，
  // 比句长句短有用得多。
  const FLAVOR = ['sticker', 'text', 'echo', 'reactive', 'laugh', 'particle', 'quote'];
  const flavored = rows.filter((r) => FLAVOR.includes(r.dim) && r.n >= minN);
  const picked = (flavored.length ? flavored : []).concat(rows.filter((r) => !FLAVOR.includes(r.dim)));
  // 按 FLAVOR 里的顺序排优先级（sticker 在最前），同档内按样本量降序
  const flavorRank = (d) => { const i = FLAVOR.indexOf(d); return i < 0 ? 999 : i; };
  picked.sort((a, b) => flavorRank(a.dim) - flavorRank(b.dim) || b.n - a.n);
  const parts = picked.slice(0, 3).map((r) => {
    // 复读这件事不按「有没有人接」算——她跟了就是跟了，那是她自己的尝试
    if (r.dim === 'echo') return `跟着复读 ${r.n} 次`;
    return `${LABEL[r.dim] || r.dim} ${r.n} 次里 ${r.replied} 次有人接`;
  });
  st.stats.lastStylePromptAt = at;
  return {
    state: st,
    line: `\n【你说话的样子】${parts.join('；')}。不用对着这个调，知道一下就行。\n`,
  };
}

/**
 * 「什么时候说话有人接」——夜里 / 高峰时段的统计（2026-11-03）。
 *
 * 为什么要有它：桥接在深夜只保留「有人直接叫她」的唤醒，白天的高峰时段也提醒她
 * 「这个点做同样的事贵一倍」。但**不做硬性禁止**——只把后果摆出来：
 * 夜里开口的回应率、高峰时段开口的回应率，和白天/空闲时比一比。
 *
 * 和 styleStatLine 一样：每天最多一次，样本不够不说，措辞不带评价。
 */
export function timeStatLine(state, { at = Date.now(), minN = 6, cooldownMs = 24 * 3600 * 1000 } = {}) {
  const st = normalizeState(state);
  const bt = st.stats.byTime || {};
  const last = Number(st.stats.lastTimePromptAt || 0);
  if (last && at - last < cooldownMs) return { state: st, line: '' };
  const g = (k) => ({ n: Number(bt[k]?.n) || 0, replied: Number(bt[k]?.replied) || 0 });
  const night = g('night');
  const day = g('day');
  const peak = g('peak');
  const off = g('off');
  const parts = [];
  if (night.n >= minN && day.n >= minN) {
    parts.push(`夜里开口 ${night.n} 次，${night.replied} 次有人接；白天 ${day.n} 次里 ${day.replied} 次`);
  }
  if (peak.n >= minN && off.n >= minN) {
    parts.push(`高峰时段开口 ${peak.n} 次里 ${peak.replied} 次有人接；空闲时 ${off.n} 次里 ${off.replied} 次`);
  }
  if (!parts.length) return { state: st, line: '' };
  st.stats.lastTimePromptAt = at;
  return {
    state: st,
    line: `\n【什么时候说话有人接】${parts.join('；')}。\n（只是个数字，不用照着改。真觉得某个点醒着没意思，自己安排就行。）\n`,
  };
}

/**
 * 「你猜的准不准」（2026-11-02）。
 *
 * 她从 2026-11-02 起可以在开口前猜一句「这句会不会有人接」。对账之后，这里把
 * 猜和实际对上的比例告诉她——但只说数字，不评价、不建议。
 *
 * 为什么不做成「你太乐观了」：一旦她把「预测准确率」当成要达成的指标，
 * 就会开始说安全的话、或者说「不会」来保命中率。那是表演，比不准更糟。
 *
 * 和 styleStatLine 的区别：那个说「哪种说法更容易被接」（策略），
 * 这个说「你以为的和实际差多少」（校准）。前者可以照着调，后者调不了，只能知道。
 */
export function predictionLine(state, { at = Date.now(), minN = 8, cooldownMs = 24 * 3600 * 1000 } = {}) {
  const st = normalizeState(state);
  const c = st.stats.calibration || {};
  const yes = c.saidYes || { n: 0, hit: 0 };
  const no = c.saidNo || { n: 0, hit: 0 };
  const last = Number(c.lastPromptAt || 0);
  if (last && at - last < cooldownMs) return { state: st, line: '' };
  if (Number(yes.n) < minN && Number(no.n) < minN) return { state: st, line: '' };

  const parts = [];
  if (Number(yes.n) >= minN) parts.push(`觉得「会有人接」的 ${yes.n} 次里，${yes.hit} 次真有人接`);
  if (Number(no.n) >= minN) parts.push(`觉得「不会」的 ${no.n} 次里，${no.hit} 次确实没人接`);
  if (!parts.length) return { state: st, line: '' };

  st.stats.calibration.lastPromptAt = at;
  return {
    state: st,
    line: `\n【你猜的准不准】${parts.join('；')}。\n（猜不准很正常。这条不用对着调——知道了就行。）\n`,
  };
}

/**
 * 场合失误：她说了只该私下讲的话，被管理员当场点出来（2026-11-04）。
 *
 * 管理员原话：「如果能让她用因果核心进行后果预判，比什么规则都好。」
 * 所以这里不写规则，只记「说过什么 → 他回了什么」这一对事实，
 * 在下次开口前把具体的上一次递回给她——让她自己推后果。
 */
export function noteSceneMiss(state, { key = '', at = Date.now(), mine = '', his = '' } = {}) {
  const st = normalizeState(state);
  const mineText = String(mine || '').trim().slice(0, 160);
  if (!mineText) return { state: st, added: false };
  // 同一条消息别重复记（管理员可能连发两句）
  if (st.sceneMisses.some((m) => m.mine === mineText && Math.abs(Number(m.at) - at) < 10 * 60 * 1000)) {
    return { state: st, added: false };
  }
  st.sceneMisses.push({ at, key: String(key || ''), mine: mineText, his: String(his || '').trim().slice(0, 80) });
  if (st.sceneMisses.length > 20) st.sceneMisses = st.sceneMisses.slice(-20);
  return { state: st, added: true };
}

/**
 * 把最近一两次「场合失误」递回给她（不是命令，是让她自己推后果）。
 * 同一时段不重复注入：默认 6 小时最多一次。
 */
export function sceneLine(state, { at = Date.now(), maxAgeDays = 14, cooldownMs = 6 * 3600 * 1000, lookback = 2 } = {}) {
  const st = normalizeState(state);
  const last = Number(st.stats.lastScenePromptAt || 0);
  if (last && at - last < cooldownMs) return { state: st, line: '' };
  const since = at - maxAgeDays * 86400000;
  const rows = st.sceneMisses.filter((m) => Number(m.at) >= since).slice(-lookback);
  if (!rows.length) return { state: st, line: '' };

  const fmt = (ts) => {
    const d = new Date(ts);
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  const clipped = (s, n) => (String(s).length > n ? `${String(s).slice(0, n)}…` : String(s));
  const lines = rows.map((m) => {
    const his = m.his ? `，他回你「${clipped(m.his, 30)}」` : '';
    return `- ${fmt(Number(m.at))} 你在群里说了「${clipped(m.mine, 48)}」${his}`;
  });
  st.stats.lastScenePromptAt = at;
  return {
    state: st,
    line: `\n【上次这样说之后】\n${lines.join('\n')}\n`
      + '这次开口前可以先过一下：这句要是被所有人都看到，会怎样；想不清也不用勉强，可以先不说。\n'
      + '（说不说、怎么说，你自己拿主意，我不规定。）\n',
  };
}

/**
 * 「别人让你做事之后」（2026-11-04）。
 *
 * 管理员：「能不能让她多用因果核心来判断。」所以把她自己攒的那点经验递回去：
 * 拒绝过几次、拒绝之后对方还接着说的比例——不是评分，是她自己看。
 * bySource 里的 `request:refuse` / `request:accept` 由桥接在她回话时记。
 */
export function requestLine(state, { at = Date.now(), minN = 5, cooldownMs = 24 * 3600 * 1000 } = {}) {
  const st = normalizeState(state);
  const last = Number(st.stats.lastRequestPromptAt || 0);
  if (last && at - last < cooldownMs) return { state: st, line: '' };
  const refuse = st.stats.bySource?.['request:refuse'] || { n: 0, replied: 0 };
  const accept = st.stats.bySource?.['request:accept'] || { n: 0, replied: 0 };
  const total = Number(refuse.n || 0) + Number(accept.n || 0);
  if (total < minN) return { state: st, line: '' };
  const parts = [];
  if (Number(refuse.n)) parts.push(`你推掉过 ${refuse.n} 次，其中 ${Number(refuse.replied) || 0} 次对方还接着跟你说话`);
  if (Number(accept.n)) parts.push(`你顺着做过 ${accept.n} 次，其中 ${Number(accept.replied) || 0} 次有人接`);
  if (!parts.length) return { state: st, line: '' };
  st.stats.lastRequestPromptAt = at;
  return {
    state: st,
    line: `\n【有人找你之后】\n- ${parts.join('；')}。\n（没有好坏。推掉之后场子散没散，你自己看。）\n`,
  };
}

/**
 * 「你逗某个人的时候，她接不接」（2026-11-04）。
 * 管理员想让群友A那边的互动也走因果：怎么损、损完什么反应，让她自己攒。
 * bySource 里的 `tease:<名字>` 由桥接在她回话时记。
 */
export function teaseLine(state, { name = '', at = Date.now(), minN = 4, cooldownMs = 12 * 3600 * 1000 } = {}) {
  const st = normalizeState(state);
  const key = `tease:${String(name || '').trim()}`;
  if (!name) return { state: st, line: '' };
  const last = Number((st.stats.teasePromptAt || {})[key] || 0);
  if (last && at - last < cooldownMs) return { state: st, line: '' };
  const v = st.stats.bySource?.[key] || { n: 0, replied: 0 };
  if (Number(v.n) < minN) return { state: st, line: '' };
  st.stats.teasePromptAt = { ...(st.stats.teasePromptAt || {}), [key]: at };
  return {
    state: st,
    line: `\n【你逗${name}之后】逗过 ${v.n} 次，其中 ${Number(v.replied) || 0} 次她接了话。\n`
      + '（没有好坏。她接不接、要不要接着逗，你自己看。）\n',
  };
}

/** 给监控台/排查看的一句话摘要。 */
export function summarize(state) {  const st = normalizeState(state);
  const last = st.log[st.log.length - 1] || null;
  return {
    pending: st.pending.length,
    log: st.log.length,
    last: last ? { at: last.at, outcome: last.outcome, spoke: last.spoke, surprise: last.surprise } : null,
    bySource: st.stats.bySource,
    lastPromptDay: st.stats.lastPromptDay,
  };
}

/**
 * 最近的行动 + 结果，压成一份事实清单（不带评价、不给建议）。
 * 2026-11-01：原来这些结果只有「每天一句」，大部分记录没被用到。
 * 这里是给她自己复盘用的素材：什么时候、在哪、做了什么、后来怎样。
 */
export function outcomeBrief(state, { hours = 24, limit = 8, at = Date.now() } = {}) {
  const st = normalizeState(state);
  const cutoff = at - Number(hours) * 3600 * 1000;
  const rows = st.log.filter((e) => Number(e.at) >= cutoff).slice(-limit);
  if (!rows.length) return '';
  const what = (src) => {
    if (src === 'tool:search') return '搜了点东西';
    if (src === 'tool:bili') return '翻了 B 站';
    if (src === 'tool:voice') return '发了语音';
    if (src === 'drive') return '主动找了个话头';
    if (src === 'purpose') return '按自己惦记的事动了动';
    return '做了点什么';
  };
  const outcome = (e) => {
    if (e.outcome === 'replied') return '有人接';
    if (e.outcome === 'no_reply') return '没人接';
    if (e.outcome === 'came') return '你没开口，场子自己热了';
    if (e.outcome === 'ambiguous') return '有人说话，但分不清在接哪句';
    if (e.outcome === 'silent') return '你只是看了看，没说话';
    if (e.outcome === 'called_out') return '有人觉得你说话不像人';
    return String(e.outcome || '');
  };
  const lines = rows.map((e) => {
    const d = new Date(Number(e.at));
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const where = String(e.key).startsWith('private:') ? '私聊' : '群里';
    return `- ${hh}:${mm} 在${where}${what(e.source)} → ${outcome(e)}`;
  });
  return `\n【你最近自己做过的事，后来怎样了】\n${lines.join('\n')}\n`;
}

export const __test = { emptyState, normalizeState, expectedRate, noteAction, noteSpoke, settleIncoming, expirePending, promptLine, shouldFeelIgnored, outcomeBrief, timeStatLine, detectCalledOut, noteCalledOut, isIdentityCorrection, noteGuessMiss, guessMissLine };
