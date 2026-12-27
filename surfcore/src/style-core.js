/**
 * 风格层（2026-11-01）—— 纯逻辑，零 I/O。
 *
 * 要解决的问题：
 *   群友说她「鱼八股」。因果核心只能测「有没有人接」，测不了「像不像人」；
 *   她的 AI 味集中在句级特征：句子太长、爱列点、几乎不问问题、每句都完整。
 *
 * 做法：
 *   只统计，不评分。拿她最近几条的长度/列点/提问比例，和同群的人比；
 *   偏离明显时给一句提醒，每天最多一次。不告诉她「你在被评估」，也不给数字。
 *
 * 刻意不做：
 *   · 不做「像不像人」的分数（会被优化）
 *   · 不纠正内容，只管形式
 *   · 不跨群混算（每个群有自己的节奏）
 */

export const STYLE_DEFAULTS = Object.freeze({
  enabled: true,
  selfWindow: 8,      // 她自己最近几条
  otherWindow: 24,    // 群友最近几条
  minSelf: 4,         // 至少几条才说话
  longRatio: 2.2,     // 比群里平均长这么多倍才算「长」
  listRatio: 0.4,     // 列点比例
  dailyLimit: 1,
  // 2026-11-04：管理员觉得一天一次太稀。改成非睡眠时段（8:00 起）每 3 小时最多提醒一次。
  minIntervalMs: 3 * 60 * 60 * 1000,
  dayStartHour: 8,
  // 2026-11-18：惊叹反应（语气词）——调研结论是「低频、成簇、带社交条件」，
  // 所以这里只做「密度上限 + 短期不复用」，词让模型自己选（不写死生成词表）。
  exclaim: {
    window: 20,          // 看她自己最近多少条
    maxRatio: 0.15,      // 最多 15% 的句子带惊叹（每 20 条最多 3 条）
    // 成簇策略写在 exclaimHint 里（连续 3 条才压），不单独配置
  },
  // 2026-12-03：点评式接话——「看一眼 + 一句短评价」的模板，鱼味最重的一种。
  // 只做结构统计，不拦消息；比例高时给她一条事实提示（她自己决定换不换动作）。
  commenty: {
    window: 12,
    minSample: 8,
    recentN: 8,          // 看最近 8 条文字消息
    recentHits: 4,       // 其中 ≥4 条是这种短评价
    minIntervalMs: 3 * 60 * 60 * 1000,
  },
});

// 检测用词表（不是生成词表——只用来数「她有没有用」，生成交给模型自己选）
// 强度档：1 弱 / 2 中 / 3 强
export const EXCLAIM_WORDS = Object.freeze({
  1: ['嗯？', '啊？', '啊这', '不是吧', '真的假的', '我去'],
  2: ['离谱', '绝了', '我服了', '好家伙', '笑死', '我超', '服了'],   // 2026-11-18 按三个群 11,582 条真实语料调：救命/我的天/不是吧/真的假的 几乎 0 次，已删；我超/服了 是 群友B 和 群友C群的真实高频
  3: ['草', '卧槽', '我操', '我靠'],
});

const q = (s) => String(s ?? '').replace(/\s+/g, '');

export function emptyStyle() {
  return { byKey: {} };
}

export function normalizeStyle(raw) {
  const base = emptyStyle();
  if (!raw || typeof raw !== 'object' || !raw.byKey || typeof raw.byKey !== 'object') return base;
  for (const [k, v] of Object.entries(raw.byKey)) {
    if (!v || typeof v !== 'object') continue;
    base.byKey[k] = {
      selfLens: Array.isArray(v.selfLens) ? v.selfLens.map(Number).filter((n) => Number.isFinite(n)).slice(-STYLE_DEFAULTS.selfWindow) : [],
      otherLens: Array.isArray(v.otherLens) ? v.otherLens.map(Number).filter((n) => Number.isFinite(n)).slice(-STYLE_DEFAULTS.otherWindow) : [],
      selfQ: Number(v.selfQ) || 0,
      selfList: Number(v.selfList) || 0,
      selfN: Number(v.selfN) || 0,
      selfFirst: Number(v.selfFirst) || 0,
      lastPromptDay: String(v.lastPromptDay || ''),
      lastPromptAt: Number(v.lastPromptAt) || 0,
      // 2026-11-18：句尾半括号计数（「了（」「吧（」这种）——真人只有 2-5%，她 90%+
      selfSemi: Number(v.selfSemi) || 0,
      otherSemi: Number(v.otherSemi) || 0,
      otherN: Number(v.otherN) || 0,
      recentSemiFlags: Array.isArray(v.recentSemiFlags) ? v.recentSemiFlags.map(Boolean).slice(-STYLE_DEFAULTS.exclaim.window) : [],
      selfExclaims: Array.isArray(v.selfExclaims) ? v.selfExclaims.filter((x) => x && x.word).slice(-STYLE_DEFAULTS.exclaim.window) : [],
      // 2026-11-19：语气词提示的降频时间戳——normalizeStyle 是手建白名单，不加这行就会被丢掉
      lastExclaimHintAt: Number(v.lastExclaimHintAt) || 0,
      recentCommentFlags: Array.isArray(v.recentCommentFlags) ? v.recentCommentFlags.map(Boolean).slice(-STYLE_DEFAULTS.commenty.window) : [],
      lastCommentHintAt: Number(v.lastCommentHintAt) || 0,
      recentExclaimFlags: Array.isArray(v.recentExclaimFlags)
        ? v.recentExclaimFlags.map((x) => (typeof x === 'string' ? x : (x === true ? '(旧)' : null))).slice(-STYLE_DEFAULTS.exclaim.window)
        : [],
      // 2026-11-18（方案 C）：每种反应「发了有没有人接」的账本 { word: { sent, got } }
      exclaimOutcome: v.exclaimOutcome && typeof v.exclaimOutcome === 'object' && !Array.isArray(v.exclaimOutcome) ? v.exclaimOutcome : {},
    };
  }
  return base;
}

function dayKey(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 记一条样本。self=true 是她说的话，false 是群友。 */
function detectExclaim(text) {
  const t = String(text || '');
  // 2026-11-18（review-exclaim-bugs P1）：子串匹配会误判「草地/草莓/草稿」「我去做饭」。
  // 规则：词的前后不能紧挨汉字（标点/空白/行首行尾可以）。含标点的词（啊？/嗯？）原样匹配。
  const isCJK = (ch) => /[\u4e00-\u9fff]/.test(ch || '');
  for (const [level, words] of Object.entries(EXCLAIM_WORDS)) {
    for (const w of words) {
      // 2026-11-18（review-exclaim-regression P1-4）：边界只对单字词（「草」）做——
      // 多字词（笑死/离谱/救命/好家伙）允许后面接字（「笑死我了」也是反应）。
      if (w.length === 1) {
        let i = t.indexOf(w);
        while (i >= 0) {
          const before = i > 0 ? t[i - 1] : '';
          const after = i + 1 < t.length ? t[i + 1] : '';
          if (!isCJK(before) && !isCJK(after)) return { level: Number(level), word: w };
          i = t.indexOf(w, i + 1);
        }
      } else if (t.includes(w)) {
        return { level: Number(level), word: w };
      }
    }
  }
  return null;
}

/**
 * 2026-12-03：点评式接话的结构判定（纯结构，不做语义/关键词判断）
 * 「看一眼、一句短评价」：短（3–22 字）、无问号、无逗号、句尾「（」、开头或后半像评价。
 * 只用于统计，不拦消息。
 */
export function isCommentyText(text = '') {
  const body = q(text);
  if (!body) return false;
  if (/^\[(表情|图片|视频|语音|表情包|截图|文件|卡片)/.test(body)) return false;
  const core = body.replace(/[（(]\s*$/, '').trim();
  if (!core || core.length < 3 || core.length > 22) return false;
  if (!/[（(]\s*$/.test(body)) return false;
  if (/[？?]/.test(core)) return false;
  if (/(吗|呢|嘛|吧)$/.test(core)) return false;
  if (/[，,、]/.test(core)) return false;
  return /^(这|那|整|真|确实|挺|太|够|好|有点|也是|都|不|可|能|该|看|听起来|感觉|是|帽子|全|光|上)/.test(core)
    || /(挺|确实|太|够|倒|真|才|还|就|都|也|很|快|只能|算是|有点|正常|离谱|可爱|漂亮|土|坏|严重|绝)/.test(core);
}

export function recordSample(state, { key, self = false, text = '', at = Date.now() } = {}) {
  const st = normalizeStyle(state);
  if (!key) return st;
  const body = q(text);
  if (!body) return st;
  const bucket = st.byKey[key] || (st.byKey[key] = { selfLens: [], otherLens: [], selfQ: 0, selfList: 0, selfN: 0, selfFirst: 0, lastPromptDay: '', recentExclaimFlags: [] });
  // 2026-11-18（review-exclaim-regression P1-1）：惊叹 flags 不受「<2 字跳过」影响（单字「草」也是强反应），
  // 但其余旧统计（selfLens/selfQ/selfList/selfFirst）必须维持原来的 <2 门槛，别悄悄改口径。
  const ex = detectExclaim(body);
  if (self) {
    bucket.recentExclaimFlags = Array.isArray(bucket.recentExclaimFlags) ? bucket.recentExclaimFlags : [];
    bucket.recentExclaimFlags.push(ex ? ex.word : null);
    bucket.recentExclaimFlags = bucket.recentExclaimFlags.slice(-STYLE_DEFAULTS.exclaim.window);
  }
  if (!body || body.length < 2) return st;
  if (self) {
    bucket.selfLens.push(body.length);
    bucket.selfLens = bucket.selfLens.slice(-STYLE_DEFAULTS.selfWindow);
    bucket.selfN += 1;
    // 2026-11-05：以「我」开头的比例——高了就像在汇报自己的状态/动作
    if (/^\s*(我|咱)/.test(body)) bucket.selfFirst = Number(bucket.selfFirst || 0) + 1;
    if (/[？?]|吗[。！？!?]?$|呢[。！？!?]?$/.test(body)) bucket.selfQ += 1;
    if (/[：:]/.test(body) || /(^|\s)[1-9][.、]/.test(body) || (body.match(/、/g) || []).length >= 3) bucket.selfList += 1;
    // 句尾半括号（「了（」「吧（」「吗（」——末尾一个半括号，可带空白）
    const _isSemi = /[（(]\s*$/.test(body);
    if (_isSemi) bucket.selfSemi = Number(bucket.selfSemi || 0) + 1;
    bucket.recentSemiFlags = Array.isArray(bucket.recentSemiFlags) ? bucket.recentSemiFlags : [];
    bucket.recentSemiFlags.push(_isSemi);
    bucket.recentSemiFlags = bucket.recentSemiFlags.slice(-STYLE_DEFAULTS.exclaim.window);
    // 2026-12-03：点评式接话的结构判定（短、无问句、无逗号、句尾「（」、开头像评价）
    const _isCommenty = isCommentyText(body);
    bucket.recentCommentFlags = Array.isArray(bucket.recentCommentFlags) ? bucket.recentCommentFlags : [];
    bucket.recentCommentFlags.push(_isCommenty);
    bucket.recentCommentFlags = bucket.recentCommentFlags.slice(-STYLE_DEFAULTS.commenty.window);
    if (ex) {
      bucket.selfExclaims = Array.isArray(bucket.selfExclaims) ? bucket.selfExclaims : [];
      bucket.selfExclaims.push({ word: ex.word, level: ex.level, at });
      bucket.selfExclaims = bucket.selfExclaims.slice(-STYLE_DEFAULTS.exclaim.window);
    }
  } else {
    bucket.otherLens.push(body.length);
    bucket.otherLens = bucket.otherLens.slice(-STYLE_DEFAULTS.otherWindow);
    bucket.otherN = Number(bucket.otherN || 0) + 1;
    if (/[（(]\s*$/.test(body)) bucket.otherSemi = Number(bucket.otherSemi || 0) + 1;
  }
  return st;
}

const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);

/**
 * 偏离明显时给一句提醒。每天最多一次，不报数字。
 * 返回 { state, line }；没有可说的 line=''。
 */
export function styleLine(state, { key, at = Date.now(), opts = {} } = {}) {
  const st = normalizeStyle(state);
  const bucket = st.byKey[key];
  if (!bucket) return { state: st, line: '' };
  const dailyLimit = Number(opts.dailyLimit ?? STYLE_DEFAULTS.dailyLimit);
  // 2026-11-04：从「每天一次」改成「非睡眠时段每 3 小时一次」。
  // 8:00 之前一律不说——半夜没人聊天，提醒她「话说长了」没有意义。
  const hour = new Date(at).getHours();
  const minGap = Number(opts.minIntervalMs ?? STYLE_DEFAULTS.minIntervalMs);
  if (bucket.selfN < Number(opts.minSelf ?? STYLE_DEFAULTS.minSelf)) return { state: st, line: '' };
  // 2026-12-03：点评式接话先算（它比「长句/列点」更容易在半夜出现，所以不受 8:00 门槛限制；
  // 也不受别的风格提示 3 小时节流影响，否则长句提示占坑后它就永远轮不到）。
  const cCfg = STYLE_DEFAULTS.commenty;
  const cFlags = Array.isArray(bucket.recentCommentFlags) ? bucket.recentCommentFlags : [];
  const cSampleN = cFlags.length;
  const cRatio = cSampleN ? cFlags.filter(Boolean).length / cSampleN : 0;
  const cRun = (() => { let n = 0; for (let i = cFlags.length - 1; i >= 0; i--) { if (cFlags[i]) n++; else break; } return n; })();
  const cRecent = cFlags.slice(-Number(cCfg.recentN || 8));
  const cRecentHits = cRecent.filter(Boolean).length;
  const isCommenty = cSampleN >= cCfg.minSample && cRecentHits >= Number(cCfg.recentHits || 4)
    && (!Number(bucket.lastCommentHintAt) || at - Number(bucket.lastCommentHintAt) >= cCfg.minIntervalMs);
  if (hour < Number(opts.dayStartHour ?? STYLE_DEFAULTS.dayStartHour) && !isCommenty) return { state: st, line: '' };
  if (!isCommenty && Number(bucket.lastPromptAt) && at - Number(bucket.lastPromptAt) < minGap) return { state: st, line: '' };

  const selfAvg = avg(bucket.selfLens);
  const otherAvg = avg(bucket.otherLens);
  const listRatio = bucket.selfN ? bucket.selfList / bucket.selfN : 0;
  const qRatio = bucket.selfN ? bucket.selfQ / bucket.selfN : 0;

  // 2026-11-06 管理员要求：从「给她一句结论」改成「给她事实、让她自己判断」。
  // 原来是「短一点，或者只说半句」——那是命令，而且她照着背就成了另一种套路。
  // 现在只摆数据、把判断权还给她；「这种说法几次有人接」由 bridge 追加因果数据。
  const isLong = otherAvg > 6 && selfAvg > otherAvg * Number(opts.longRatio ?? STYLE_DEFAULTS.longRatio);
  const isSelfy = bucket.selfN >= 10 && (Number(bucket.selfFirst || 0) / bucket.selfN) >= 0.5;
  const isListy = listRatio >= Number(opts.listRatio ?? STYLE_DEFAULTS.listRatio);
  const isQuiet = bucket.selfN >= 6 && qRatio < 0.1;
  // 2026-11-18：句尾半括号——真人 2-5%，她 90%+。软提示：只报比例，不说该怎么做。
  // 2026-11-18：按「最近 20 条」算，不用历史累计（累计口径含旧数据，会一直显示 0%）
  // 2026-11-19（verify P1）：加最小样本门槛——只有 2 条就说「100%」会误导，
  // 她再说 3 条不带括号比例就掉到 40%、提示自己消失。样本 < 10 条不给百分比。
  const semiFlags = Array.isArray(bucket.recentSemiFlags) ? bucket.recentSemiFlags : [];
  const semiSampleN = semiFlags.length;
  // 门槛 5：她现在窗口里只有 2-5 条，10 条太严会让明天的效果完全消失
  const selfSemiRatio = semiSampleN >= 5 ? semiFlags.filter(Boolean).length / semiSampleN : 0;
  const otherSemiRatio = bucket.otherN ? Number(bucket.otherSemi || 0) / bucket.otherN : 0;
  const isSemi = bucket.selfN >= 10 && semiSampleN >= 5 && selfSemiRatio >= 0.5;
  let line = '';
  if (isLong || isSelfy || isListy || isQuiet || isSemi || isCommenty) {
    // 2026-11-19（review-talk-normal）：原来写「你最近 2100 条」，但 selfN 是累计；
    // 而且用的是 avg 不是中位。改成「累计」+ 真中位（数组排序取中）。
    const med = (arr) => {
      const a = (Array.isArray(arr) ? arr.map(Number).filter(Number.isFinite) : []).sort((x, y) => x - y);
      return a.length ? a[Math.floor(a.length / 2)] : 0;
    };
    line = `\n【你最近说话的样子】\n`
      + `- 累计 ${bucket.selfN} 条，中位 ${Math.round(med(bucket.selfLens))} 字；群里中位 ${Math.round(med(bucket.otherLens))} 字\n`
      + `- 问句 ${bucket.selfQ} 条、列点 ${bucket.selfList} 条\n`;
    if (isSemi) {
      // 2026-11-19（review-talk-normal）：百分比口径有两个问题——
      //   ① 她自己那侧只有 2~7 条样本，说「100%」会误导；
      //   ② 11-01 已经演过一次：她被打括号后整段不带，管理员当天问「你今天说话都不怎么加括号了，为什么呢」，
      //      还追了一句「句尾加括号的方式你留着……别把括号一起戒了」。
      // 所以改成「报连续条数」+ 把管理员的原话带回去，避免她矫枉过正。
      const run = (() => {
        let n = 0;
        for (let i = semiFlags.length - 1; i >= 0; i--) { if (semiFlags[i]) n++; else break; }
        return n;
      })();
      line += `- 最近 ${semiSampleN} 条里，句尾带「（」的 ${semiFlags.filter(Boolean).length} 条`
        + (run >= 3 ? `（最后 ${run} 条连着带）` : '')
        + `；其他人${bucket.otherN ? `累计 ${bucket.otherN} 条中约 ${Math.round(otherSemiRatio * 100)}%` : '还没有可比记录'}\n`;
      line += `  · 想想这个句尾传达了什么。玩笑、认真回答和跟着大家复读，语气可以不同。\n`;
    }
    if (isCommenty) {
      // 只报事实，不写「别这样」：把判断权还给她（管理员 11-06 的要求）。
      line += `- 最近 ${cRecent.length} 条文字里 ${cRecentHits} 条形式相似（短句、不带问、句尾「（」）\n`;
      line += `  · 看眼下是在认真说事、接梗还是原样跟读。想想自己有没有要补的。\n`;
      bucket.lastCommentHintAt = at;
    }
  }
  if (!line || dailyLimit < 1) return { state: st, line: '' };
  bucket.lastPromptDay = dayKey(at);
  bucket.lastPromptAt = at;
  return { state: st, line };
}

/**
 * 惊叹反应提示（2026-11-18，方案 A：反预期门 + 强度档位）
 *
 * level 由桥接按「事件反预期程度」算（0-3）：
 *   0 = 不该惊讶（求助/难过/正经讨论/只是问候）→ 不提示
 *   1 = 略意外（没见过的东西、没听懂）→ 允许弱反应
 *   2 = 明显意外（离奇事件、离谱发言）→ 允许中等
 *   3 = 强烈意外 → 允许强
 *
 * 只给模糊提示（档位 + 密度 + 最近用过的），**不给词表**——词让模型自己选。
 */
/**
 * 方案 C 的最简版：记「某个反应词发出去后有没有人接」。
 * 不做自动采样（Thompson sampling 太容易学成讨好），只把「连续冷场」的词
 * 从提示的「最近用过」里剔掉——相当于软避开，不强制。
 *
 * @param {object} state
 * @param {object} opts { key, word, replied }
 */
/**
 * 记下「这次给了语气词提示」的时间——exclaimHint 是纯函数，写回由调用方做。
 * 2026-11-19：没有这一步的话 24h 降频不生效（每次都会提示）。
 */
export function markExclaimHint(state, { key, at = Date.now() } = {}) {
  const st = normalizeStyle(state);
  const bucket = key && st.byKey[key];
  if (!bucket) return st;
  bucket.lastExclaimHintAt = at;
  return st;
}

export function recordExclaimOutcome(state, { key, word, replied = false } = {}) {
  const st = normalizeStyle(state);
  if (!key || !word) return st;
  const bucket = st.byKey[key];
  if (!bucket) return st;
  bucket.exclaimOutcome = bucket.exclaimOutcome && typeof bucket.exclaimOutcome === 'object' ? bucket.exclaimOutcome : {};
  const rec = bucket.exclaimOutcome[word] || (bucket.exclaimOutcome[word] = { sent: 0, got: 0 });
  rec.sent = Number(rec.sent || 0) + 1;
  if (replied) rec.got = Number(rec.got || 0) + 1;
  // 只保留最近 20 个词，防无限涨
  const words = Object.keys(bucket.exclaimOutcome);
  if (words.length > 20) for (const w of words.slice(0, words.length - 20)) delete bucket.exclaimOutcome[w];
  return st;
}

export function exclaimHint(state, { key, level = 0, scene = 'chat', mood = null, at = Date.now() } = {}) {
  const optsMood = mood;
  if (!key || !level || level <= 0) return '';
  if (scene === 'serious' || scene === 'help' || scene === 'sad') return '';
  const st = normalizeStyle(state);
  const bucket = st.byKey[key];
  if (!bucket) return '';
  // 2026-11-19（review-talk-normal P1）：降频——同一会话 24 小时内最多提示一次。
  // 原来只要「有人说话」的唤醒就给，等于每次都在催她用语气词，会形成新的八股。
  const lastHintAt = Number(bucket.lastExclaimHintAt || 0);
  if (lastHintAt && at - lastHintAt < 24 * 3600000) return '';
  const recent = Array.isArray(bucket.selfExclaims) ? bucket.selfExclaims : [];
  const flags = Array.isArray(bucket.recentExclaimFlags) ? bucket.recentExclaimFlags : [];
  const win = STYLE_DEFAULTS.exclaim.window;
  const used = flags.filter(Boolean).length;
  // 2026-11-18（review-exclaim-bugs P0 修复）：按「实际消息数」算密度（flags 是最近 N 条消息的布尔），
  // 不是按「带惊叹的条数」——否则用满 3 次就永久锁死。
  const maxN = Math.max(1, Math.floor(Math.max(flags.length, win) * STYLE_DEFAULTS.exclaim.maxRatio));
  if (used >= maxN) return '';   // 密度已满
  // 2026-11-18（方案 B：爆发态 + 密度伺服）——
  // 真人不是每 N 句一个，是「长段为 0、短时成簇」。所以：
  //   · 连续 2 条带反应算正常（allowCluster）
  //   · 连续第 3 条才压（这是 AGC 的「上限」）
  //   · 但整窗口密度满了（maxN）就直接不给（上面已判）
  const last3 = flags.slice(-3);
  const consecutive3 = last3.length >= 3 && last3.every((w) => w && w !== '(旧)');
  if (consecutive3) return '';   // 连 3 条 → 压
  // 方案 C：连续冷场（sent>=3 且 got=0）的词不再出现在「最近用过」提醒里——
  // 相当于软避开，不强制她换，但不再鼓励。
  const cold = new Set(Object.entries(bucket.exclaimOutcome || {}).filter(([, v]) => Number(v.sent) >= 3 && Number(v.got) === 0).map(([w]) => w));
  const winWords = flags.filter(Boolean).filter((w) => w !== '(旧)');
  const recentWords = [...new Set([...recent.map((x) => x.word), ...winWords])].filter((w) => !cold.has(w));
  const tail = recent.slice(-6);
  // 2026-11-18（review-exclaim-regression P1-3）：摆事实，不下指令——
  // 跟 stylePromptLineFor 的「不写该怎么做」原则保持一致。
  // 2026-11-18（review-exclaim-hardcode P1-4）：tail 从 flags（按消息窗口）取
  const tailFlags = flags.slice(-6).filter(Boolean);
  // 2026-11-19（review-talk-normal P0）：「2/3 档」是内部术语，她历史上有把内部词
  // （管理员/被拦/白名单）说进群的记录，改成自然说法。
  // 来了新消息不代表发生了意外。保留频次信息，让会话结合前文判断。
  const parts = [`【当下反应】刚看到、没看懂、和预想不同是几回事。自己感到有趣或意外时，顺着当下的气氛就好`];
  if (tailFlags.length >= 3) parts.push('你最近反应有点密');
  if (recentWords.length) parts.push(`最近用过：${recentWords.slice(-4).join('、')}`);
  return parts.join('。') + '。\n';
}

export function summarize(state) {
  const st = normalizeStyle(state);
  const out = {};
  for (const [k, v] of Object.entries(st.byKey)) {
    out[k] = {
      selfAvg: Math.round(avg(v.selfLens)),
      otherAvg: Math.round(avg(v.otherLens)),
      selfN: v.selfN,
      listRatio: v.selfN ? Math.round((v.selfList / v.selfN) * 100) / 100 : 0,
      qRatio: v.selfN ? Math.round((v.selfQ / v.selfN) * 100) / 100 : 0,
    };
  }
  return out;
}

export const __test = { emptyStyle, normalizeStyle, recordSample, styleLine, summarize, detectExclaim, exclaimHint, recordExclaimOutcome };

// 接话与发前复核共用当前语言风格。调用方提供实际可用的结束动作。
export function conversationGuidance({ scope, enabled, closeAction }) {
  return scope === 'group' && enabled
      ? `【接话】先看谁在跟谁说什么。学过的办法能用，玩笑看这个群、彼此的关系和眼下语气。平时爱闹也有认真的时候。\n熟悉的事半句就够，易混就点明对象。求助就讲清关键，拿不准可查或直说。话说完就收住，半括号留给需要缓和的玩笑，不照搬旧句尾。复读照原样，不加图。别主动交代后台记录、提醒或运行细节，别泄露私密材料。\n双方确实聊完了才用 ${closeAction}。没想说的就听着。\n\n`
      : scope === 'private' && enabled
        ? `【接话】对方是想分享、求助、开玩笑，还是只想让你听听？按你们的关系和他此刻的语气来。没想好怎么接，就先听他说完。\n熟悉的事，半句话、一个反应就够，主语可以省。容易弄混就点明对象。问原因做法就讲清关键。照实说，拿不准可核对或说不确定。\n先想一句能自然收住的话。认真听、关心人、答问题时，话说到就够。半括号能帮人听出自嘲或缓和调侃才留，别照着自己的旧句尾写。别主动交代后台记录、提醒或运行细节，别泄露私密材料。\n双方确实聊完了才用 ${closeAction}。这轮没话说，直接停就好。\n\n`
        : `【接话】先看在跟谁说话，对方想分享、问个明白，还是开个玩笑。想接就接，没想说的可以听着。\n你们都知道的事，接着聊就好。有时一个反应、半句话就够，主语也可以省。几句话连着看，已经说到的地方就收住。\n容易弄混就点明是哪件事。对方想知道原因或做法，就把关键的讲清楚。记得的照实说，拿不准可以核对，也可以说还不确定。\n跟着大家复读时保留原样。平常按自己的语气说。别主动交代后台记录、提醒或运行细节，别泄露私密材料。\n双方确实聊完了才用 ${closeAction}。这轮没话说，直接停就好。\n\n`;
}

function groupEndingEvidence(drafts, recent, now, echo) {
  if (drafts.length !== 1 || !Array.isArray(recent)) return {};
  const draft = String(drafts[0] || '');
  const other = recent.filter(m => m && m.isSelf === false).slice(-6);
  const plain = other.filter(m => !m.history && !m.hasMedia && !m.media?.length && !m.hasForward
    && !m.quote && !m.replyToMessageId && !m.quoteTargetIsSelf && m.kind !== 'poke'
    && m.time > 0 && m.time <= now && now - m.time <= echo.windowMs
    && typeof m.text === 'string' && m.text.trim() && !/^[\[【]|[\r\n]/.test(m.text)
    && String(m.userId || m.senderId || '').trim());
  const latest = other.at(-1);
  const speakers = rows => new Set(rows.map(m => String(m.userId || m.senderId).trim())).size;
  if (!latest || recent.at(-1) !== latest || plain.at(-1) !== latest || speakers(plain) < echo.minSenders) return {};
  const original = latest.text;
  if (original.length >= echo.minChars && original.length <= echo.maxChars
      && speakers(plain.filter(m => m.text === original)) >= echo.minSenders) {
    if (draft === original) return { exact: true };
    if (draft === original + '（' || draft === original + '(') return { extra: true };
  }
  if (!/[（(]\s*$/.test(draft) || !/[^（(\s]/.test(draft) || plain.length < 3
      || plain.some(m => /[（(]\s*$/.test(m.text))) return {};
  return { contrast: true };
}
// 下一稿只认同一场合、非点名非引用的相同正文。只返回临时摘要和时间。
export function reviewGroupStyle({ drafts, recent, directed, bucket, previous = {}, now, digest, echo }) {
  const { retry, ...next } = previous;
  const done = (hint = '', preserve = false) => ({ next, hint, preserve });
  const single = !directed && drafts.length === 1;
  const draft = single ? String(drafts[0]).trim() : '';
  const scene = single ? groupEndingEvidence(drafts, recent, now, echo) : {};
  if (scene.exact || (single && retry && now >= retry.at && now - retry.at < 90000 && retry.signatures.includes(digest(draft)))) {
    return done('', true);
  }
  if (now - (previous.lastHold || 0) < 10 * 60 * 1000) return done();
  const flags = bucket?.recentSemiFlags?.slice(-6) || [];
  const contrast = scene.contrast && now - (previous.lastTone || 0) >= STYLE_DEFAULTS.minIntervalMs &&
    flags.length === 6 && flags.filter(Boolean).length >= 4 && flags.slice(-3).every(Boolean);
  if (scene.extra || contrast) {
    if (contrast) next.lastTone = now;
    next.lastHold = now;
    next.retry = { at: now, signatures: [digest(draft), digest(draft.replace(/[（(]$/, '').trim())] };
    return done(scene.extra ? '【说话前检查】刚才几个人发的是同一句。想跟读就照原句发，字和标点都保留，别补图。若在另开玩笑，按你的本意说。'
      : '【说话前检查】最近记录里你连着用了半括号，刚才几句群友没用。先读一遍自然收住的版本。少了它意思也一样，就发干净那句。确实靠它传玩笑或缓和语气，可以保留。不用改成问句或配图。');
  }
  const comments = bucket?.recentCommentFlags?.slice(-6) || [];
  const hits = comments.filter(Boolean).length;
  if (comments.length < 6 || hits < 4 || !drafts.some(t => isCommentyText(String(t || '').trim()))) return done();
  next.lastHold = now;
  return done(`【说话前检查】你最近 6 条里有 ${hits} 条是「看一眼、一句短评价」，这条也是同型。想想要接的是谁、哪件事。已经说到就收住，确实想跟着玩就按本意说。`);
}
