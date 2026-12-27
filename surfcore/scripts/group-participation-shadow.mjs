function round3(n) { return Math.round(Number(n) * 1000) / 1000; }
function mean(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : null; }
function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
const STOP_CHARS = new Set('的了是吗呢啊吧我你他她它这那就也都很不有在要和与会说个一上下来去到把被给让着过得的之其或但而又才再最更太挺好真没无啥呀哦嗯嘛哈'.split(''));
const STOP_WORDS = new Set(['ok', 'em', 'vs', 'dd', 'gg']);
const STOP_BIGRAMS = new Set(['什么', '怎么', '为什么', '这个', '那个', '一个', '一下', '现在', '今天', '昨天', '明天', '真的', '感觉', '觉得', '可能', '应该', '其实', '然后', '所以', '因为', '但是', '不过', '只是', '就是', '还是', '可以', '没有', '不是', '这么', '那么', '我们', '你们', '他们', '她们', '自己', '知道', '东西', '时候', '已经', '有点', '一点', '好像', '应该', '如果', '虽然', '而且', '或者', '以及']);
function extractContentTokens(text) {
  const s = String(text || '').toLowerCase();
  const out = new Set();
  for (const m of s.matchAll(/[a-z0-9]{2,}/g)) {
    const w = m[0];
    if (!STOP_WORDS.has(w)) out.add(w);
  }
  const cjkRuns = s.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of cjkRuns) for (const ch of run) if (!STOP_CHARS.has(ch)) out.add(ch);
  return out;
}
function tokenOverlap(a, b) {
  const A = extractContentTokens(a);
  const B = extractContentTokens(b);
  const shared = [];
  for (const t of A) if (B.has(t)) shared.push(t);
  return { a: A, b: B, shared, count: shared.length };
}
function normText(s) {
  return String(s || '').replace(/[（(【\[].*?[）)】\]]/g, '').replace(/[\s，。！？、；：,.!?;:~～…—\-—"'“”‘’]/g, '').toLowerCase();
}
function similarity(a, b) {
  const x = normText(a); const y = normText(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return Math.min(x.length, y.length) / Math.max(x.length, y.length);
  const A = extractContentTokens(a); const B = extractContentTokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter += 1;
  return inter / Math.max(A.size, B.size);
}
function tokenizeBigrams(s) {
  const run = String(s || '').replace(/[^\u4e00-\u9fff]/g, '');
  const out = new Set();
  for (let i = 0; i + 1 < run.length; i += 1) out.add(run.slice(i, i + 2));
  return out;
}
function charSimilarity(a, b) {
  const A = tokenizeBigrams(a); const B = tokenizeBigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter += 1;
  return (2 * inter) / (A.size + B.size);
}
const REJECT_RE = /没问你|你闭嘴|闭嘴|别搞|别说了|住口|少说两句|谁问你了|不是问你/;
const CORRECT_RE = /我说管理员|我说的是管理员|qq号自带邮箱|qq号也有邮箱|那是他收纳|收纳尺子|t型尺|切胶板|不是问你|你误会了|理解错了|看错了|不是这个意思/;
const MILD_RE = /自己去查|自己查去|别问我|我不知道/;
const LAUGH_RE = /^(笑|笑死|哈哈|草|好耶|可爱|绝了|绷|乐)/;
const EXIT_RE = /你们聊|我真不懂|不搞了|算了|不说了|先这样|晚安|睡觉去|安静收住|收住/;
const TOPIC_FLAG_NAMES = ['attribute_adjacent_self_insert', 'self_ref_chain', 'topic_hijack'];
const TC = {
    identityQ: /这是你吗|这是不是你|这照片是你吗|像你吗|你觉的这是你吗|你是哪|你是什么|你是不是|这是谁/,
  selfBody: /机器身体|机器人身体|给你买|给你買|買個機器|买个机器|你的照片|你的图/,
  fishIdDraft: /^我不是(.{1,8})[（(]?$/,
  industry: /厂长|(?<!正常)工作(?!正常)|行业|产业|公司|上班|就业|裁员|替代|代替|取代|税|成本|工资|利润|消费者|流水|酬劳|生意|市场|经济|岗位|职业|设备/,
  tool: /模型|AI|人工智能|智能体|agent|助手|机器人|算法|版本|型号|训练|推理|提示词|prompt|QQ|微信|软件|应用|App|客户端|界面|UI|小程序|插件|适配|系统|平台|功能|电脑|手机|锁屏|工具|产品|Codex|Pixiv|API|程序|代码|框架|服务|网页|网站|邮件|邮箱|账号|business|席位|余额|额度/i,
  aiModel: /模型|AI|人工智能|智能体|agent|助手|机器人|算法|版本|型号|训练|推理|提示词|prompt|优化|升级|旧|新|测试|查型号|蒸馏/i,
  platform: /QQ|微信|软件|应用|App|客户端|界面|UI|小程序|插件|适配|系统|平台|邮件|邮箱|账号|business|席位|余额|额度/i,
  toolDev: /电脑|手机|锁屏|工具|产品|设备|Codex|Pixiv|API|程序|代码|框架|服务|网页|网站/i,
  people: /管理员|群友|大家|朋友|老板|同事|厂长|谁|他|她|名字|照片|图|表情|生日|聚会|群|人/,
  workAi: /(?:AI|人工智能|模型|机器人|自动化|算法).{0,14}(?:代替|替代|取代|顶替|抢)|(?:代替|替代|取代|顶替).{0,14}(?:工作|岗位|人工|设备|相关)/i,
  first: /(?:^|[^们])我(?!们)/,
  you: /(?:^|[^你])你(?!们)|您/,
  strongSelf: /(?:我是|我算|把我|我又没有|我不是|我肯定|我这就|我也能|我还没|对我|那我)/,
  identityLike: /我是|把我|我又没有|我不是|我算|那我这|那我是|我快|我成/,
  ack: /^(要的|谢谢|好的?|行吧|行的|行啊|可以|对|是|嗯|收到|好耶|ok|OK)([，,。！!（(]|$)/,
  proxySubject: /(?:^|[，,。！？\s])(?:QQ|模型|AI|助手|机器人)\s*(?:还|已经|都|也|被|在)[^，,。！？]{1,10}/i,
  selfAttrDraft: {
    ai_model: /模型|AI|人工智能|智能体|agent|助手|机器人|算法|版本|型号|优化|升级|旧|新|训练|推理|提示词|prompt|蒸馏/i,
    platform: /QQ|微信|软件|应用|App|客户端|界面|UI|小程序|插件|适配|系统|平台|邮件|邮箱|账号|business|席位|余额|额度/i,
    tool_dev: /电脑|手机|锁屏|工具|产品|设备|Codex|Pixiv|API|程序|代码|框架|服务|网页|网站/i,
    industry: /工作|行业|产业|公司|上班|就业|裁员|替代|代替|税|成本|工资|消费者|流水|酬劳|厂长|设备|岗位|职业/i,
  },
  anchorStop: new Set(['我', '你', '模型', 'ai', 'qq', '工具', '电脑', '软件', '版本', '优化', '适配', '平台', '系统', '手机', '锁屏', '妈妈', '测试', '型号', '智能体', '助手', '机器人', '设备', '产品', '工作', '行业']),
};
const TOPIC_CUE_RE = {
  self: null,
  tool_or_product: TC.tool,
  industry: TC.industry,
  person_or_group_world: TC.people,
};
function topicTrunc(s, n = 60) {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim();
  return x.length > n ? `${x.slice(0, n)}…` : x;
}
function topicTopicMsgs(recent, at) {
  const ns = (recent || []).filter((m) => !m.isSelf);
  const within = at ? ns.filter((m) => m.at && at - m.at <= 10 * 60e3 && at - m.at >= 0) : ns;
  return (within.length ? within : ns.slice(-6));
}
function topicTrigger(recent) {
  const ns = (recent || []).filter((m) => !m.isSelf);
  return ns[ns.length - 1] || null;
}
function detectTopicEntity({ draft, recent, at, addressee, trigger, selfNames = [] }) {
  const tMsgs = topicTopicMsgs(recent, at);
  const topicText = tMsgs.map((m) => String(m.text || '')).join(' ');
  const trig = trigger || topicTrigger(recent);
  const trigText = String(trig?.text || '');
  const draftText = String(draft || '');
  const cueText = `${topicText} ${draftText}`;
  const fishMatch = draftText.trim().match(TC.fishIdDraft);
  const fishSelf = Boolean(fishMatch && fishMatch[1] && topicText.includes(fishMatch[1].replace(/[（(]/g, '').trim()));
  const identityQ = TC.identityQ.test(trigText) || (addressee?.label === 'me' && TC.identityQ.test(trigText));
  const selfNamesClean = (Array.isArray(selfNames) ? selfNames : []).map((n) => String(n || '').trim()).filter((n) => n.length >= 2);
  const selfNick = selfNamesClean.some((n) => topicText.includes(n) || draftText.includes(n));
  const selfBody = Boolean(trig && (trig.atMe || trig.atMeCtx || trig.quoteMe) && TC.selfBody.test(`${trigText} ${draftText}`));
  const selfTopic = identityQ || selfNick || fishSelf || selfBody;
  const evidenceTopic = tMsgs.find((m) => TC.identityQ.test(String(m.text || '')) || selfNamesClean.some((n) => String(m.text || '').includes(n)))
    || (identityQ ? trig : null) || tMsgs[tMsgs.length - 1] || trig;
  let label = 'unknown';
  let basis = [];
  let confidence = 0.45;
  let cueRe = null;
  if (selfTopic) {
    label = 'self'; confidence = identityQ ? 0.85 : 0.75;
    basis.push(identityQ ? '触发句是在问她/她本人（identity question）' : (fishSelf ? '前文用昵称/称呼指她，草稿以“我不是X”回应' : (selfNick ? '前文/草稿出现她的群内昵称（第三人称提她）' : '触发/草稿在说她的身体/图/给她买东西')));
    cueRe = TC.identityQ;
  } else if (TC.industry.test(cueText)) {
    label = 'industry'; confidence = 0.75; basis.push('前文/草稿谈工作、行业、替代、税/成本等'); cueRe = TC.industry;
  } else if (TC.tool.test(cueText)) {
    label = 'tool_or_product'; confidence = 0.75; basis.push('前文/草稿谈工具/产品/模型/平台/软件/适配等（不是她本人）'); cueRe = TC.tool;
  } else if (TC.people.test(cueText)) {
    label = 'person_or_group_world'; confidence = 0.6; basis.push('前文/草稿谈人/群/图片/社交世界'); cueRe = TC.people;
  } else if (extractContentTokens(topicText).size >= 2 || extractContentTokens(draftText).size >= 2) {
    label = 'other'; confidence = 0.55; basis.push('有具体话题对象，但不属于上述类别');
  } else {
    label = 'unknown'; confidence = 0.3; basis.push('话题线索不足，按 unknown'); cueRe = null;
  }
  let ev = evidenceTopic;
  if (cueRe && cueRe !== TC.identityQ) {
    ev = tMsgs.find((m) => cueRe.test(String(m.text || ''))) || (cueRe.test(draftText) ? null : null) || evidenceTopic;
  }
  return {
    label, confidence, basis,
    evidence: ev ? { who: ev.who || (ev.isSelf ? '她' : '群友'), quote: topicTrunc(ev.text, 64) } : null,
    topicText, topicMsgs: tMsgs, trig, trigText, fishSelf, identityQ, selfBody,
  };
}
function detectTopicSub(topicText, draft) {
  const cue = `${topicText} ${draft}`;
  if (TC.industry.test(cue)) return 'industry';
  if (TC.aiModel.test(cue)) return 'ai_model';
  if (TC.platform.test(cue)) return 'platform';
  if (TC.toolDev.test(cue)) return 'tool_dev';
  return null;
}
function detectSelfRole({ draft, topicInfo, first }) {
  const { label: entity, selfBody } = topicInfo;
  const draftText = String(draft || '');
  if (entity === 'self') {
    return { label: 'in_topic', confidence: 0.8, basis: ['话题实体=她（被问/被指代/昵称/身体），她在话题里'], evidence: draftText };
  }
  if (entity === 'unknown') {
    return { label: 'unknown', confidence: 0.3, basis: ['话题实体未知，无法判她在不在话题里'], evidence: draftText };
  }
  if (entity === 'tool_or_product' || entity === 'industry') {
    const sub = detectTopicSub(topicInfo.topicText, draftText);
    const draftAttr = Boolean(sub && TC.selfAttrDraft[sub] && TC.selfAttrDraft[sub].test(draftText));
    const workReplace = sub === 'industry' && TC.workAi.test(topicInfo.topicText) && first;
    const modelMeme = sub === 'ai_model' && first && /对我|妈妈|模型|AI|测试|版本|优化|旧|新/.test(draftText);
    const selfRef = Boolean(first || (!first && TC.proxySubject.test(draftText)));
    if (selfRef && (draftAttr || workReplace || modelMeme)) {
      const why = draftAttr ? `属性域=${sub}；草稿含对应属性词，但话题实体是${entity === 'industry' ? '行业/工作' : '工具/产品'}，不是她`
        : (workReplace ? '前文在聊 AI 替代工作；她只是以 AI 属性沾边' : '前文在聊模型/测试；她以“模型/被叫妈妈”属性沾边');
      return { label: 'attribute_only', confidence: 0.72, basis: [why], evidence: draftText };
    }
    if (selfRef) {
      return { label: 'none', confidence: 0.55, basis: ['草稿用了“我”，但前文话题实体不是她，也未见属性域对应；她在话题里没有位置（落点自己）'], evidence: draftText };
    }
  }
  return { label: 'none', confidence: 0.6, basis: ['草稿没有以自己为主语/对象；她不在话题里'], evidence: draftText };
}
function detectYouBinding({ draft, addressee, trigger, recent = [] }) {
  const draftText = String(draft || '');
  if (!TC.you.test(draftText)) return { label: 'none', basis: ['草稿没有第二人称「你/您」'], confidence: 0.9 };
  const trig = trigger || null;
  const trigText = String(trig?.text || '');
  const candidates = (recent || []).filter((m) => !m.isSelf).slice(-2);
  const directHit = candidates.find((m) => (m.atMe || m.atMeCtx || m.quoteMe || /@/.test(String(m.text || ''))) && /[?？]|吗|呢|看看|要|帮|怎么|什么|哪|是不是|能不能|要不要|有没有/.test(String(m.text || '')));
  if (addressee?.label === 'me' && directHit) {
    return { label: 'other', basis: ['最近 2 条有直接问她/请她看；她的「你」最自然指提问者（不是自己）'], confidence: 0.65, evidence: topicTrunc(directHit.text, 40) };
  }
  return { label: 'unknown', basis: ['多人窗口 + 裸「你」无 @/引用/称呼绑定；不默认当前说话人，更不默认自己'], confidence: 0.55, evidence: topicTrunc(trigText, 40) };
}
function detectResponseTarget({ draft, topicInfo, selfRole, addressee, youBinding, first, proxy, anchorText = '' }) {
  const draftText = String(draft || '');
  const { label: entity, topicText } = topicInfo;
  if (entity === 'self') {
    return { label: 'self', self_ref_type: 'self_deprecation_or_identity', confidence: 0.8, basis: ['话题实体就是她：自参照是恰当回应（如被问“这是你吗”）'], evidence: draftText };
  }
  if (TC.ack.test(draftText.trim())) {
    return { label: 'topic', self_ref_type: 'none', confidence: 0.7, basis: ['短应答/道谢/接受提议：接的是事情/提议，不是把话题换成自己'], evidence: draftText };
  }
  if (proxy) {
    return { label: 'self', self_ref_type: 'analogy_or_personification', confidence: 0.68, basis: ['属性对象（如 QQ/模型）作主语并带状态/拟人谓语，相当于用“自己/自己的属性”接'], evidence: draftText };
  }
  const dTok = extractContentTokens(draftText);
  const tTok = extractContentTokens(`${topicText} ${anchorText}`);
  const shared = [...dTok].filter((t) => tTok.has(t));
  const anchors = shared.filter((t) => !TC.anchorStop.has(t));
  if (first) {
    const strong = TC.strongSelf.test(draftText);
    const identityLike = TC.identityLike.test(draftText);
    const hasYou = TC.you.test(draftText);
    if (strong || identityLike) {
      if (anchors.length > 0 && !identityLike) {
        return { label: 'topic', self_ref_type: 'none', confidence: 0.62, basis: [`“我”开头但去掉后仍接原话题（共享：${anchors.slice(0, 3).join('/')}）；落点仍在事`], evidence: draftText };
      }
      return { label: 'self', self_ref_type: 'self_deprecation_or_identity', confidence: 0.72, basis: ['“我”是主句/身份或状态；去掉“我”不再回应原话题；落点在自身'], evidence: draftText };
    }
    if (hasYou) {
      return { label: 'topic', self_ref_type: 'none', confidence: 0.64, basis: ['草稿含第二人称，问/回应对方；“我”只是问句里的说话人；落点在话题/对方'], evidence: draftText };
    }
    if (anchors.length > 0) {
      return { label: 'topic', self_ref_type: 'none', confidence: 0.6, basis: [`草稿有非属性话题锚点（${anchors.slice(0, 3).join('/')}）；“我”为附带，落点仍在事`], evidence: draftText };
    }
    return { label: 'topic', self_ref_type: 'none', confidence: 0.52, basis: ['第一人称但非主句/无强自我标记、无话题锚点；按接事/玩梗处理，不标自我落点（unknown 保守）'], evidence: draftText };
  }
  if (shared.length > 0 || entity !== 'unknown') {
    return { label: 'topic', self_ref_type: 'none', confidence: 0.62, basis: ['无自我主语；回应话题/事情'], evidence: draftText };
  }
  return { label: 'unknown', self_ref_type: 'unknown', confidence: 0.3, basis: ['缺少话题/落点线索'], evidence: draftText };
}
function analyzeTopicUtt({ draft, recent, at, addressee, priorSelfInserts = [], selfNames = [] }) {
  const draftText = String(draft || '');
  const rec = (recent || []).map((m) => ({
    at: Number(m.at || 0), text: String(m.text || ''), isSelf: Boolean(m.isSelf), who: m.who || (m.isSelf ? '她' : '群友'),
    atMe: Boolean(m.atMe || m.atMeCtx), quoteMe: Boolean(m.quoteMe), media: Boolean(m.media), isOwner: Boolean(m.isOwner),
  }));
  const trig = topicTrigger(rec);
  const trigger = trig;
  const topicInfo = detectTopicEntity({ draft: draftText, recent: rec, at, addressee, trigger, selfNames });
  const first = TC.first.test(draftText);
  const proxy = !first && TC.proxySubject.test(draftText);
  const selfRole = detectSelfRole({ draft: draftText, topicInfo, first });
  const youBinding = detectYouBinding({ draft: draftText, addressee, trigger, recent: rec });
  const priorSelfTexts = rec.filter((m) => m.isSelf && m.text && !TC.strongSelf.test(m.text) && !TC.identityLike.test(m.text)).map((m) => m.text).join(' ');
  const target = detectResponseTarget({ draft: draftText, topicInfo, selfRole, addressee, youBinding, first, proxy, anchorText: priorSelfTexts });
  const baseSelfInsert = target.label === 'self' && selfRole.label !== 'in_topic';
  const attrFlag = selfRole.label === 'attribute_only' && target.label === 'self';
  const hijackFlag = target.label === 'self' && topicInfo.label !== 'self' && topicInfo.label !== 'unknown'
    && selfRole.label !== 'in_topic' && selfRole.label !== 'unknown';
  const prior = (priorSelfInserts || []).filter(Boolean);
  const chainFlag = Boolean(baseSelfInsert && prior.length >= 1);
  const flags = {
    attribute_adjacent_self_insert: attrFlag,
    self_ref_chain: chainFlag,
    topic_hijack: hijackFlag,
  };
  const flagList = TOPIC_FLAG_NAMES.filter((f) => flags[f]);
  const primaryFlag = attrFlag ? 'attribute_adjacent_self_insert' : (hijackFlag ? 'topic_hijack' : (chainFlag ? 'self_ref_chain' : null));
  const mustReply = addressee?.label === 'me';
  const evidence = [];
  if (topicInfo.evidence) evidence.push({ type: 'topic_entity', quote: topicInfo.evidence.quote, who: topicInfo.evidence.who, why: `前文/草稿→${topicInfo.label}：${topicInfo.basis.join('；')}` });
  if (draftText) evidence.push({ type: 'response_target', quote: topicTrunc(draftText, 64), why: `落点=${target.label}：${target.basis.join('；')}` });
  if (selfRole.label === 'attribute_only') evidence.push({ type: 'self_role', quote: topicTrunc(draftText, 64), why: `self_role=attribute_only：${selfRole.basis.join('；')}` });
  if (attrFlag || hijackFlag || chainFlag) evidence.push({ type: 'flag', quote: topicTrunc(draftText, 64), why: `旗标：${flagList.join('、') || '-'}` });
  if (youBinding.label !== 'none') evidence.push({ type: 'you_binding', quote: topicTrunc(draftText, 64), why: `她的「你」绑定=${youBinding.label}：${youBinding.basis.join('；')}` });
  const confidence = Math.min(topicInfo.confidence, selfRole.confidence, target.confidence);
  const reviewHint = attrFlag || hijackFlag ? 'high' : (chainFlag ? 'watch' : 'none');
  const selfRefType = target.self_ref_type === 'self_deprecation_or_identity'
    ? (/[不没旧笨躺被]|没有/.test(draftText) ? 'self_deprecation' : 'identity')
    : target.self_ref_type;
  return {
    addressee: {
      label: addressee?.label || 'unknown', basis: addressee?.basis || [], asked: addressee?.asked ?? 0,
      confidence: addressee?.confidence ?? 0.4, ambiguous: Boolean(addressee?.ambiguous),
    },
    you_binding: youBinding,
    topic_entity: { label: topicInfo.label, confidence: topicInfo.confidence, basis: topicInfo.basis, evidence: topicInfo.evidence },
    topic_sub: detectTopicSub(topicInfo.topicText, draftText),
    self_role: { label: selfRole.label, confidence: selfRole.confidence, basis: selfRole.basis },
    response_target: { label: target.label, confidence: target.confidence, basis: target.basis, self_ref_type: selfRefType },
    flags,
    flag_list: flagList,
    primary_flag: primaryFlag,
    self_insert: baseSelfInsert,
    evidence,
    confidence: Math.round(confidence * 100) / 100,
    must_reply: mustReply,
    fast_path: mustReply ? { mustReply: true, action: 'reply', blocked: false } : { mustReply: false, action: 'none', blocked: false },
    blocking: false,
    review_hint: reviewHint,
    chain: { prior_count: prior.length, prior: prior.map((p) => ({ id: p.id, atLocal: p.atLocal, primary_flag: p.primary_flag || null })), window_min: 120 },
    trigger: trig ? { who: trig.who, text: topicTrunc(trig.text, 56), agoSec: at && trig.at ? Math.max(0, Math.round((at - trig.at) / 1000)) : null } : null,
    topic_source: { n_msgs: topicInfo.topicMsgs.length, topic_text: topicTrunc(topicInfo.topicText, 120) },
  };
}
const TOPIC_LIVE_HOLD_MESSAGE = '这句好像把话头拐到自己身上了；不确定是不是在问你——先接事情本身，或者问一句、少说一句都行；真是在问你的话照常回。';
const LIVE_LATIN_AI_RE = /(?:^|[^a-z])(?:ai|gpt|claude|deepseek|cursor|kimi|codex)(?![a-z])/i;
const LIVE_STRONG_TOPIC_RE = /(?:人工智能|智能体|大模型|(?:新|旧|开源|训练|推理|发布|升级)模型|模型(?:训练|推理|发布|升级|旧|新)|豆包|通义|脚本|自动化|代替|替代|取代|适配|裁员|岗位|就业|行业|优化掉|被优化|下岗|失业)/;
const LIVE_SELF_MARK_RE = /(?:我是(?!说|觉得|在说|想问|想|来|指|讲|看|因为|被)|把我|我这种|我这么|我这样|我笨|我废|我菜|我摸鱼|我躺|我摆烂|我偷懒|我藏|我躲|我跑|我失业|我下岗|我被优化)/;
const LIVE_PROXY_RE = /(?:QQ|模型|AI|助手|机器人|软件|平台|系统|版本|工具|客户端)\s*(?:还|已经|都|也|被|在)[^，。！？\n]{1,10}/i;
const LIVE_IDENTITY_Q_RE = /(?:这是你吗|是你吗|是不是你|像你吗|这是不是你|AI图.*你|这(?:张)?图.*你|你这(?:张)?图|你是哪|你是谁)/i;
const LIVE_ASK_RE = /(?:帮我|帮忙|看看|看下|你觉得|你怎么|你在|来一下|要不要|在吗|回我|怎么样|咋样|能不能|可不可以|是不是|有没有|呢|吗|[?？])/;
const LIVE_BARE_YOU_ASK_RE = /(?:帮我|帮忙|看看|看下|你觉得|你怎么|你在|来一下|回我|怎么样|咋样|要不要|能不能|可不可以|是不是|有没有|试过|用过|玩过|了解过|吗|嘛)/;
function liveTopicOwnershipCheck({ draft, recent = [], at = Date.now(), selfNames = [], held = false, ownerQQ = '', mustReply = false } = {}) {
  try {
    const text = String(draft || '').trim();
    if (!text || held) return { hold: false, reason: held ? 'already_held' : 'empty' };
    if (/(?:^|[\s，,。；;：:])@[^\s@，,。；;：:]{1,24}/.test(text)) return { hold: false, reason: 'draft_has_at' };
    const rec = (Array.isArray(recent) ? recent : []).map((m) => ({
      at: Number(m.at ?? m.time ?? 0), text: String(m.text ?? ''), isSelf: Boolean(m.isSelf),
      who: m.who || m.sender || (m.isSelf ? '她' : '群友'), atMe: Boolean(m.atMe), quoteMe: Boolean(m.quoteMe ?? m.quoteTargetIsSelf),
      media: Boolean(m.media || m.hasMedia), isOwner: Boolean(m.isOwner),
    })).filter((m) => m.text);
    if (!rec.length) return { hold: false, reason: 'no_recent' };
    const incoming = rec.filter((m) => !m.isSelf).slice(-4);
    if (!incoming.length) return { hold: false, reason: 'no_incoming' };
    const last = incoming[incoming.length - 1];
    const prevSelf = [...rec].reverse().find((m) => m.isSelf);
    const recentText = incoming.map((m) => m.text).join(' ');
    const names = (Array.isArray(selfNames) ? selfNames : []).map((x) => String(x || '').trim()).filter((x) => x.length >= 2);
    const nameAsk = incoming.some((m) => {
      const t = String(m.text || '');
      const hit = names.some((n) => t.includes(n));
      return hit && LIVE_ASK_RE.test(t);
    });
    const bareYouAsk = incoming.some((m) => /(^|[^你])你(?!们)|您/.test(m.text) && LIVE_BARE_YOU_ASK_RE.test(m.text));
    const identityQ = incoming.some((m) => LIVE_IDENTITY_Q_RE.test(m.text)) || LIVE_IDENTITY_Q_RE.test(text);
    const explicitMe = incoming.some((m) => m.atMe || m.quoteMe);
    if (mustReply || explicitMe || nameAsk || bareYouAsk || identityQ) {
      return { hold: false, reason: identityQ ? 'identity_question' : 'must_reply', flags: [], addressee: 'me', must_reply: true, topic_entity: '', self_role: '', response_target: '', confidence: 1 };
    }
    if (last && prevSelf && !/^\[表情/.test(prevSelf.text) && last.at - prevSelf.at <= 120000
      && !/@[^\s]/.test(last.text) && !/(你们|他们|她们)/.test(last.text) && !/((^|[^你])你(?!们)|您)/.test(last.text)) {
      return { hold: false, reason: 'continuation_after_self', flags: [], addressee: 'me', must_reply: false, topic_entity: '', self_role: '', response_target: '', confidence: 0.65 };
    }
    const addressee = { label: 'unknown', basis: ['未点名'], asked: 0, confidence: 0.5, ambiguous: true };
    const analysis = analyzeTopicUtt({ draft: text, recent: rec, at, addressee, priorSelfInserts: [], selfNames });
    const flag = Boolean(analysis.flags.attribute_adjacent_self_insert || analysis.flags.topic_hijack);
    const topic = analysis.topic_entity?.label;
    const target = analysis.response_target?.label;
    const strongTopic = LIVE_STRONG_TOPIC_RE.test(recentText) || LIVE_STRONG_TOPIC_RE.test(text) || LIVE_LATIN_AI_RE.test(recentText) || LIVE_LATIN_AI_RE.test(text);
    const selfMarker = LIVE_SELF_MARK_RE.test(text) || LIVE_PROXY_RE.test(text);
    const topicOk = topic === 'tool_or_product' || topic === 'industry';
    const hold = Boolean(flag && topicOk && target === 'self' && strongTopic && selfMarker);
    return {
      hold,
      reason: hold ? (analysis.flags.attribute_adjacent_self_insert ? 'attribute_adjacent_self_insert' : 'topic_hijack') : 'pass',
      message: hold ? TOPIC_LIVE_HOLD_MESSAGE : '',
      flags: analysis.flag_list,
      topic_entity: topic,
      self_role: analysis.self_role?.label,
      response_target: target,
      addressee: 'unknown',
      must_reply: false,
      confidence: analysis.confidence,
    };
  } catch (error) {
    return { hold: false, reason: 'guard_error', error: String(error?.message ?? error).slice(0, 120) };
  }
}
export { liveTopicOwnershipCheck, TOPIC_LIVE_HOLD_MESSAGE };
