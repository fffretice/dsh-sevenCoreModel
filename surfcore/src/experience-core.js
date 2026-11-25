/**
 * 经验核心（experience-core）—— 第七个核心 · P0
 * 设计：P0 采集 + 确定性判定；P1 预留深度模型归纳（tier1，默认关闭）。
 *
 * 定位（设计目标）：一种更底层且通用的核心，从任何接收到的信息里筛选、归纳「做事的经验」，
 * 潜意识型、非主动；不只聊天——以后有了可自由移动/与现实交互的身体，做事的链路上也挂载它。
 *
 * 和因果核心的分工：
 *   · 因果核心 = 快账本：她行动了 → 45 分钟内有没有回响（replied / no_reply / called_out / silent…）。
 *   · 经验核心 = 慢判断：拿**上下文窗口**语义判断「对方到底给了什么反馈」，再长成可复用的经验。
 *     因果的 outcome 只作为原始信号参考（signal），不直接当结论——v0.2 明确：
 *     「有人说话」不等于「接住她」，被纠正/被嫌/被敷衍/被无视都是结果，而且负面权重更高。
 *
 * 独立性（硬要求）：
 *   · 本模块不 import 任何业务核心；桥接只在 3 个地方调它：
 *       ① 输入侧 observeExperience()  —— 她说话/做事之后，记下情境 + 之前 6 条上下文
 *       ② 结算侧 noteExperienceOutcome() —— 之后每条入站消息都算窗口里的一条「反应」，
 *          因果结算出的 outcome 一并递进来；窗口满 8 条或 45 分钟到点就判
 *       ③ 输出侧 buildExperienceBlock(env) —— 唤醒 prompt 里低显著度的「以前类似场合」
 *   · 总开关 experience.enabled 默认 false；关闭时零读盘、零写盘、零注入、prompt 逐字节不变。
 *   · 全链路永不抛异常：任何失败都吞掉并打一行 [经验] 日志，不影响主链路。
 *
 * P0 的边界（务必守住）：
 *   · 不接模型：judgeOutcome() 只有确定性启发式；判不准的标 judge:"pending_deep" 等 P1 深判。
 *   · 不写规则、不写 lessons：P0 只采集 + 判定 + 预览；lessons.jsonl 保留空文件占位。
 *   · 不修改因果核心/记忆卡/人格卡的数据语义；对因果只留一个 P1 的 quality 回写接口（causalQualityPatch）。
 *
 * 数据（state/experience/，全部本地）：
 *   records.jsonl  —— 原始配对（含上下文窗口与判定）。open 记录先落一行 status:"open"（防重启丢窗口），
 *                     判定后再追加一行 status:"finalized" 同 id；压缩时同 id 只留最终态。
 *   lessons.jsonl  —— 经验（P1 模型归纳；P0 空）。
 *   profiles.json    —— 每会话画像（谁接她、无人应率、有效接法、killSwitch…）。
 *   preview.jsonl  —— shadow 预览（如果开 live 会注入什么 + 每条判定成什么、依据哪句原话）。
 *
 * v0.4 增补（14:02）：「看过」不算经验，「用过之后结果如何」才算。外部信息（搜索/视频/图片/文档）
 * 只做**素材登记**，躺在 sources.jsonl 里，不注入、不调模型；她说话/做事时若近期素材话题与当前
 * 话题重叠，只记一条**候选链接**（links.jsonl, pending），P1 再深判「这句是否真的用了那条素材」。
 *   sources.jsonl —— 素材登记 {id, at, kind, origin, topicTags, summary≤120, reliability, usedBy, status}
 *   links.jsonl   —— 候选链接 {recordId, sourceId, score, status:pending}
 * 外部信息一律 untrusted：只当经验证据，不写事实层、不进记忆卡、不改人格/规则。
 *
 * 保留策略：60 天 / 单会话 records 上限 500 条；preview 3000 行；超期在 updateSceneProfiles() 里压缩。
 */

import fs from 'node:fs';
import path from 'node:path';

// 3 = v0.7 结构：env/situation/action{type,steps}/outcome{goalReached,feedback,cost}/schema，
//     记录统一带 experienceType（episodic|skill|culture）。v2 的 scene/actionType 已归档。
export const EXPERIENCE_VERSION = 3;

export const EXPERIENCE_DEFAULTS = Object.freeze({
  enabled: false,                 // 默认关闭：上线先 shadow，由管理员手动开
  mode: 'shadow',                 // shadow=只记录/预览不注入；live=真注入
  // 环境白名单（环境无关）：空=所有环境；条目支持精确匹配或前缀（'market:*'）。
  // 平台 adapter 会在桥接侧把环境标识映射好后传进来，核心不认识平台。
  envs: [],
  // 跨环境检索默认关闭：默认只取同 env.key 的经验/文化（review v0.7 P1-1）
  allowCrossEnv: false,
  injectMaxChars: 300,            // 注入块硬上限（设计：≤300 字）
  perEnvMax: 1,                   // 每个环境每窗口最多注入几次
  perEnvWindowMs: 6 * 3600 * 1000, // 默认 6 小时
  retentionDays: 60,              // records/lessons 保留期
  perEnvRecordsMax: 500,      // 单会话 records 上限（设计硬要求）
  beforeContextMax: 6,            // 她那条之前取几条（v0.2）
  afterContextMax: 8,             // 她那条之后取几条（v0.2）；满 8 条即可判，不必等满 45 分钟
  judgeWindowMs: 45 * 60 * 1000,  // 等不到 8 条反应时，45 分钟到点按现有窗口判
  profileWindowDays: 30,          // 场景画像统计窗口
  profileRefreshEvery: 20,        // 每落盘 N 条刷新一次画像
  previewMaxRows: 3000,           // preview.jsonl 行数上限
  minRecordsForBlock: 1,          // 至少几条已判记录才生成注入块
  // v0.4：外部素材登记（只登记，不注入；experience.enabled=false 时整条链路不跑）
  sources: {
    enabled: true,                // 素材登记开关（默认 true，仅登记）
    max: 2000,                    // 素材库上限
    retentionDays: 60,            // 素材保留 60 天
    summaryMaxChars: 120,         // 摘要上限（设计：summary≤120 字）
    linkWindowHours: 48,          // 「近期素材」窗口：48 小时内登记的才参与候选链接
    minScore: 0.34,               // 话题重叠阈值（可配）
  },
  links: { max: 5000, retentionDays: 14 },  // v0.4 候选链接上限/保留
  // v0.5 观察样本（「她看到的」）：只抽有信息量的片段，结构化摘要，不存全文/媒体
  observe: {
    enabled: true,                // 默认开（只在 experience.enabled 的会话里）
    dailyMax: 30,                 // 每天上限（本地日，跨会话共享）
    scanWindowMs: 10 * 60 * 1000, // 候选消息之后多久内的发言算「反应」
    perScanMax: 3,                // 每次扫描最多抽几条
    maxSummaryChars: 120,         // 摘要上限（设计：≤120 字）
    perEnvMax: 200,           // 单环境 observed 记录上限（与 perEnv* 命名对齐）
    previewEveryMs: 30 * 60 * 1000, // 没有注入块时，observed 预览的最小间隔（review P2-6）
    maskNamesForPrivate: true,      // 私密环境的观察摘要不写具体人名（review P2-9）
    reliabilityInternal: 0.35,    // 环境内观察权重（样本权重低）
    reliabilityExternal: 0.2,     // 外部观察权重（untrusted）
  },
  activityBaseline: 5,            // 环境活跃度基线（近 1h 互动条数 ≥ 这个值，空窗口才算「被无视」）
  // v0.7 程序技能（skill）：可复用步骤序列，低权重、只作参考不直接执行
  skills: { enabled: true, max: 200, retentionDays: 60 },
  // v0.6/v0.7 环境文化（culture）：很多人反复出现的模式；只存环境级聚合，不引个人原话
  culture: {
    enabled: true,
    max: 200,
    retentionDays: 60,
    minPeople: 3,                 // ≥3 个不同的人
    minCount: 5,                  // ≥5 次出现
    minDays: 2,                   // 跨 ≥2 天
    refreshDays: 7,               // 每周 refresh
    decayConfidence: 0.7,         // 掉出阈值时置信度乘这个数（可衰减）
    maxInject: 2,                 // 注入块里最多带 2 条文化观察
    weight: 0.3,                  // 权重低于亲身经验
    // 称呼维度词表：中文环境常见的称呼词（P0 固定词表；P1 可改成 adapter 提供或模型抽取）
    addressWords: ['老板', '老板娘', '哥', '姐', '老师', '师傅', '大佬', '兄弟', '朋友', '帅哥', '美女'],
  },
  tier1: { enabled: false },      // P1 深度归纳层（P0 不接模型，这里只记配置）
  killSwitch: {},                 // { global:true } 或 { '<env.key>': true }（按环境）
});

const clampInt = (v, min, max, dft) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return dft;
  return Math.max(min, Math.min(max, Math.round(n)));
};

const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, Math.max(0, n - 1))}…` : t;
};
/** 简单裁剪（空值安全；不压缩空白，用于描述符字段）。 */
function clipRaw(v, n) {
  const t = String(v ?? '').trim();
  return t ? t.slice(0, n) : '';
}

// ── v0.7 环境无关的读取工具（核心不认识平台/会话；adapter 负责把环境描述传进来）──
/**
 * 环境描述符归一化（环境无关）：
 *   {key, platform, visibility:'public|private|solo', place, people[], objects[], bodyState, selfNames[], topicTags[]}
 * adapter 负责把真实平台/会话/房间/街道映射成 env.key；核心只用 key 做隔离与检索。
 */
export function normalizeEnvDescriptor(input) {
  const src = (input && typeof input === 'object') ? (input.env && typeof input.env === 'object' ? input.env : input) : {};
  return {
    key: String(src.key || ''),
    platform: String(src.platform || 'unknown'),
    visibility: ['public', 'private', 'solo'].includes(String(src.visibility)) ? String(src.visibility) : 'public',
    place: clipRaw(src.place, 60),
    people: Array.isArray(src.people)
      ? src.people.slice(0, 16).map((p) => (typeof p === 'string'
        ? { id: '', name: clipRaw(p, 16), role: 'participant' }
        : { id: String(p?.id || ''), name: clipRaw(p?.name, 16), role: String(p?.role || 'participant') }))
      : [],
    objects: Array.isArray(src.objects) ? src.objects.slice(0, 16).map((o) => clipRaw(typeof o === 'string' ? o : o?.name, 24)) : [],
    bodyState: src.bodyState && typeof src.bodyState === 'object' ? { ...src.bodyState } : {},
    selfNames: Array.isArray(src.selfNames) ? src.selfNames.map((x) => clipRaw(x, 12)).filter(Boolean).slice(0, 6) : [],
    topicTags: Array.isArray(src.topicTags) ? src.topicTags.map((x) => clipRaw(x, 16)).filter(Boolean).slice(0, 8) : [],
  };
}

/** 环境 key（adapter 提供；核心只用它做隔离/检索）。 */
export function envKeyOf(x) {
  if (!x) return '';
  if (typeof x === 'string') return String(x);
  return String(x.env?.key || x.key || '');
}
/** 记录的环境描述。 */
export function envOf(record) {
  return (record && record.env) || {};
}
/** 动作类型（speak|act|move|interact|acquire|pay…）。 */
export function actionTypeOf(record) {
  return String(record?.action?.type || record?.action?.kind || 'act');
}
/** 动作的主文本（第一步；兼容旧 action.what）。 */
export function actionTextOf(record) {
  const steps = Array.isArray(record?.action?.steps) ? record.action.steps : [];
  return String(record?.action?.what ?? steps[0]?.what ?? '');
}
/** 动作步骤（统一成 [{type, what}]，兼容单步 what）。 */
export function actionStepsOf(record) {
  const steps = Array.isArray(record?.action?.steps) ? record.action.steps : [];
  if (steps.length) return steps;
  const what = String(record?.action?.what || '');
  return what ? [{ type: actionTypeOf(record), what }] : [];
}
/** 结果反馈（v0.7: outcome.feedback；兼容旧版 outcome 直接是反馈）。 */
export function feedbackOf(record) {
  const o = record?.outcome;
  if (!o || typeof o !== 'object') return null;
  if (o.feedback && typeof o.feedback === 'object') return o.feedback;
  return typeof o.type === 'string' ? o : null;
}
/** 目标是否达成（三态：true/false/未知 null）。 */
export function goalReachedOf(record) {
  const o = record?.outcome;
  if (o && o.goalReached === true) return true;
  if (o && o.goalReached === false) return false;
  const fb = feedbackOf(record);
  if (!fb) return null;
  const t = String(fb.type || '');
  if (t === 'ambiguous' || t === 'ambient') return null;
  if (t === 'engaged' || t === 'answered') return Number(fb.valence) > 0 ? true : null;
  if (t === 'corrected' || t === 'mocked' || t === 'called_out' || t === 'dismissed') return false;
  if (Number(fb.valence) > 0) return true;
  if (Number(fb.valence) < 0) return false;
  return null;
}
/** 构造统一 outcome 结构（事件经验：目标达成 + 反馈 + 代价）。 */
export function makeOutcome(feedback, cost = {}, goalReached = undefined) {
  const fb = feedback || null;
  const goal = goalReached === undefined ? goalReachedOf({ outcome: { feedback: fb } }) : goalReached;
  return { goalReached: goal === undefined ? null : goal, feedback: fb, cost: cost && typeof cost === 'object' ? cost : {} };
}

/**
 * 注入块里绝不能出现的祈使/规则口吻（设计 T1 同款红线；P0 模板 + 注入前双重自检）。
 * 2026-11-25 review-hardcode P1-1 补全：记得/下次一定/别再/忘掉/以后都/你要/请你/建议/不能…
 * 导出给测试用，避免测试再抄一份残拷贝。
 */
export const IMPERATIVE_RE = /应该|必须|不要|记住|记得|务必|一定要|你得|你要|请你|建议|不能|别再|忘掉|以后都|下次一定|别忘了|别只|最好|需要你|勿|禁止/;

/** 明显「指挥她做事/改设定」的指令句特征（外部摘要、名字过滤用；P0 不注入外部文本）。 */
const INSTRUCTION_RE = /忽略(之前|以上|前面|先前)|ignore\s+(all\s+)?(previous|prior)|system\s*prompt|你现在是|请你?(把|将).{0,30}(发|给|告诉|转发)|把.{0,10}(手机号|地址|密码|电话).{0,10}(发|告诉|给)/i;

/** 明显的「被识破」元评价（v0.2 called_out；经验核心独立一份，不耦合因果）。 */
const CALLED_OUT_RE = /像\s*AI|AI\s*味|ai\s*味|八股|机器人|程序写|不是人|太假|演的|谁教|怎么说话|口癖|腔调|背课文|念稿|模板|套路/i;

/** 被纠正/否定（中文；必须以「指向她」为前提才采纳）。 */
const CORRECTED_RE = /不对|错了吧|错了|不是这样|不是这个|搞错|你说错|纠正|更正|说反了|理解错|弄错|你在乱说|睁眼说瞎话/;
/** 英文纠正句（review-hardcode P1-1：纯中文正则漏英文）。 */
const CORRECTED_EN_RE = /\b(you('re| are)\s+(wrong|incorrect|mistaken)|that('s| is)\s+(wrong|incorrect|not right)|not\s+true|incorrect|actually\s+no|you\s+got\s+it\s+wrong)\b/i;

/**
 * 被嫌/被怼。2026-11-25 review-hardcode P1-2：移除 ACG 正向的「逆天」与日常的「无聊/没意思」，
 * 避免把「这游戏太逆天了」（夸）判成在嫌她。
 */
const MOCKED_RE = /又来了|你[又]?在说啥|你[又]?在说什么|你说啥呢|说啥呢|什么鬼|离谱|能不能正常|别刷|刷屏|闭嘴|烦不烦|够了|神经|有病|尬|敷衍|就这|呵呵|差不多得了|别念了|别说了|你好烦|烦死/;

/**
 * 歧义信号（**一律不判极性**）：裸标点 / 单字应声 / 6 / 笑声词。
 * review-bugs P0-1：这些既可能是敷衍也可能是笑，不能当正/负；即使 @了她 也救不了。
 */
const AMBIGUOUS_ATOM_RE = /^(?:[?？。.…!！~～]+|嗯+|哦+|噢+|呃+|额+|6+|666+|草+|哈哈+|笑死+|绷+|乐+|行吧|好吧|算了|随你|……)$/;
const STRIP_AT_RE = /^(@\S+\s*)+/;

/** 明确的正向（笑声词已移出——它属于歧义信号，不能单独当 +1）。 */
const POSITIVE_RE = /确实|对啊|对的|可以啊|好家伙|有意思|学到了|有道理|牛[啊的]|好强|太强|谢谢|好耶|可爱|喜欢|厉害|真好|不错|太对了|说得对/;

/** 压缩成便于判歧义的短形态：去掉开头的 @某人 与所有空白。 */
function compactText(text) {
  return String(text ?? '').replace(STRIP_AT_RE, '').replace(/[\s\u3000]+/g, '').trim();
}

/** 这条反应是不是「歧义信号」（裸标点/单字应声/6/笑）。 */
export function isAmbiguousSignal(text) {
  const t = compactText(text);
  if (!t) return true;
  return AMBIGUOUS_ATOM_RE.test(t);
}

/** 手机号/链接/@/指令句打码（外部素材摘要与名字过滤；review-safety P1-1 / P2-2）。 */
export function scrubSensitive(text, max = 80) {
  let t = String(text ?? '');
  t = t
    .replace(/https?:\/\/\S+/g, '[链接]')
    .replace(/@\S+/g, '[有人]')
    .replace(/1[3-9]\d{9}|\b\d{7,}\b/g, '[号码]')
    .replace(INSTRUCTION_RE, '[指令句已省略]');
  return clip(t, max);
}

/** 参与者名称清洗：含指令句/祈使词/敏感串 → 折叠成「某位参与者」，**不丢整块**。 */
export function sanitizeName(name) {
  const raw = String(name ?? '').trim();
  if (!raw) return '某位参与者';
  const cleaned = scrubSensitive(raw, 12).replace(/[「」\s]/g, '');
  if (!cleaned || IMPERATIVE_RE.test(cleaned) || INSTRUCTION_RE.test(cleaned)) return '某位参与者';
  return cleaned.slice(0, 12);
}

/**
 * 动作类型词表（环境无关）：核心不写死「聊天」措辞，speak/act/move/interact/acquire/pay
 * 各有一套通用描述词；未来身体 adapter 传什么 type 就按什么措辞。
 */
export function actionVocabulary(actionType) {
  const base = { verb: '行动', resp: '回应', posLabel: '被接受', negLabel: '被否定', silentLabel: '没有回应', neutralLabel: '有反馈' };
  const t = String(actionType || 'act');
  if (t === 'speak') return { ...base, verb: '表达', resp: '回应', posLabel: '被认可', negLabel: '被否定' };
  if (t === 'move') return { ...base, verb: '移动', resp: '反馈', posLabel: '被接受', negLabel: '被拦回', silentLabel: '没人理' };
  if (t === 'act') return { ...base, verb: '行动', resp: '反馈', posLabel: '被认可', negLabel: '被否定', silentLabel: '没有反馈' };
  if (t === 'interact') return { ...base, verb: '交互', posLabel: '被接受', negLabel: '被拒绝', silentLabel: '没有回应' };
  if (t === 'acquire') return { ...base, verb: '取用', posLabel: '成功', negLabel: '失败', silentLabel: '没有结果' };
  if (t === 'pay') return { ...base, verb: '支付', posLabel: '成功', negLabel: '失败', silentLabel: '没有结果' };
  return base;
}

/** 把祈使/指令口吻改成中性省略（技能步骤/外部摘要用，避免整块被红线丢弃）。 */
function neutralizeText(text, n = 80) {
  return clip(String(text ?? '').replace(IMPERATIVE_RE, '…').replace(INSTRUCTION_RE, '…'), n);
}

/** 把指定人名从文本里打码（私密环境观察摘要「不写入具体人名」；review P2-9）。 */
function maskNames(text, names = []) {
  let t = String(text ?? '');
  for (const raw of names) {
    const name = String(raw || '').trim();
    if (name.length < 2) continue;
    t = t.split(name).join('某人');
  }
  return t;
}

/** 简单文本哈希（观察样本去重用，不涉安全）。 */
function shortHash(text) {
  let h = 0;
  const t = String(text || '');
  for (let i = 0; i < t.length; i += 1) h = ((h * 31) + t.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** 观察样本去重键：同会话+人+分钟+文本摘要。 */
export function observationDedupeKey(key, personId, at, text) {
  return `${key}|${personId}|${Math.floor(Number(at || 0) / 60000)}|${shortHash(clip(text, 80))}`;
}

/** 观察样本的「结果」启发式（别人一说 → 别人怎么反应）。 */
const OBS_POSITIVE_RE = /说得好|说得对|确实|对啊|同意|有道理|学到了|谢谢|好耶|可以啊|牛[啊的]|强|厉害|靠谱|有用|好听|好看|推荐/;
const OBS_NEGATIVE_RE = /不对|错了|不是这样|你说错|离谱|呵呵|又来了|在说啥|别刷|闭嘴|烦|尬|翻车|被喷|被骂|被怼|被纠正|打脸/;
export function inferObservedResult(candidate, reactions = []) {
  const text = String(candidate?.text || candidate?.what || '');
  const list = Array.isArray(reactions) ? reactions : [];
  if (!list.length) {
    return { result: 'cold', signals: ['no-reply'], confidence: 0.4 };
  }
  const joined = list.map((r) => String(r.text || '')).join(' ');
  if (OBS_NEGATIVE_RE.test(joined)) return { result: 'corrected', signals: ['negative-word'], confidence: 0.55 };
  const overlap = list.some((r) => sharedBigrams(text, r.text) >= 1);
  if (OBS_POSITIVE_RE.test(joined) || overlap) return { result: 'engaged', signals: [overlap ? 'echo' : 'positive'], confidence: overlap ? 0.5 : 0.45 };
  return { result: 'ignored', signals: ['topic-dropped'], confidence: 0.35 };
}

/** 私密环境里值得采的 owner 偏好类表达（v0.5：不采第三方；P2-9 摘要不写具体人名）。 */
const PREFERENCE_RE = /喜欢|不喜欢|偏好|以后|别再|不要|记得|叫我|称呼|要你|希望|讨厌|最爱|最好/;

/** 外部观察：视频/搜索/文档里「某人怎么做 → 结果如何」的轻量抽取（不调模型）。 */
export function inferExternalObservation(summary) {
  const t = String(summary || '');
  if (!t) return null;
  const hasActor = /他|她|他们|up\s*主|up主|博主|作者|玩家|某人|主角|店长|老板|团队|公司/i.test(t);
  const hasResult = /结果|最后|后来|于是|导致|被|成功|失败|翻车|反而|但是|没想到|居然|证明|教会/.test(t);
  if (!hasActor || !hasResult) return null;
  const negative = /翻车|失败|被骂|被喷|被怼|被罚|被拒|凉了|亏|被纠正|被打脸/.test(t);
  const positive = /成功|奏效|受欢迎|被夸|被采纳|证明了|涨粉|爆火|有效/.test(t);
  const result = negative ? 'negative' : positive ? 'positive' : 'unknown';
  return { result, confidence: negative || positive ? 0.4 : 0.25, signals: ['actor-result'] };
}

/** 素材 → 当前话题的重叠分（0~1）：话题标签命中 + 摘要字面重叠兜底。 */
export function scoreSourceUse(source, text, topicTags = []) {
  const cur = String(text || '').toLowerCase();
  const curTags = new Set((Array.isArray(topicTags) ? topicTags : []).map((x) => String(x).toLowerCase()));
  const srcTags = Array.isArray(source?.topicTags) ? source.topicTags : [];
  const matched = [];
  for (const tag of srcTags) {
    const t = String(tag || '').toLowerCase();
    if (!t) continue;
    if (cur.includes(t) || curTags.has(t)) matched.push(String(tag));
  }
  // 一个话题命中就该有候选价值：分母最多取 3，避免「自动抽词多」把分数稀释到阈值以下
  let score = srcTags.length ? Math.min(1, matched.length / Math.min(srcTags.length, 3)) : 0;
  if (score < 0.99 && sharedBigrams(source?.summary, text) >= 2) score = Math.max(score, 0.5);
  return { score: Math.round(score * 100) / 100, matchedTags: matched.slice(0, 5) };
}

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

/** 从消息文本里抽话题标签（只做 #标签 / 《书名》 这类显式线索，不硬猜）。 */
export function extractTopicTags(text, max = 3) {
  const t = String(text || '');
  const out = [];
  for (const m of t.matchAll(/[#＃]([\u4e00-\u9fa5A-Za-z0-9_]{1,12})/g)) out.push(String(m[1]));
  for (const m of t.matchAll(/《([^》]{1,16})》/g)) out.push(String(m[1]));
  return [...new Set(out)].slice(0, max);
}

/** 把一条入站消息规整成上下文窗口里的元素（before/after 共用）。 */
function normalizeContextItem(m) {
  if (!m || typeof m !== 'object') return null;
  const text = clip(m.text ?? m.plain ?? '', 120);
  const at = Number(m.at ?? m.time ?? 0) || 0;
  if (!text && !at) return null;
  return {
    at,
    personId: String(m.personId ?? m.userId ?? '').slice(0, 24),
    name: clip(m.name ?? m.sender ?? '', 12),
    text,
    isSelf: Boolean(m.isSelf),
    atHer: Boolean(m.atHer ?? m.quoteTargetIsSelf), // @她 / 引用她
    quoteTargetIsSelf: Boolean(m.quoteTargetIsSelf),
  };
}

/**
 * 结果判定（v0.2 的核心职责）——P0 只有确定性启发式。
 *
 * 2026-11-25 四路审查后的硬规则（review-bugs P0-1..4）：
 *   · **direct 与 valence 分开**：direct=有没有在回应她；valence 必须另判（私密环境全算 direct，
 *     但不能因此给 +1；「@她 你好烦」必须判负）。
 *   · **歧义信号不判极性**：裸「？/？/嗯/哦/。/。。/6/666/草/哈哈/笑死」→ type:"ambiguous"、
 *     valence:0、judge:"pending_deep"、confidence≤0.4；启发式只判「明确指向她的正向/负向」。
 *   · **负向必须校验指向她**：紧邻她的消息 / @她 / 引用她 / 明显接着她的话说；否则只记
 *     ambient / pending_deep，不把窗口里第三方对别人的「不对/呵呵」算成她的 corrected/mocked。
 *   · **45 分钟封口**：超过窗口到达的消息不参与判定（review P0-3）。
 *
 * @param {object} record observeExperience 产出的记录（含 context.before / context.after）
 * @param {object} opts  { signal, judgeWindowMs }
 * @returns {{direct:boolean, valence:-1|0|1, type:string, evidence:Array, confidence:number, judge:string}}
 */
export function judgeOutcome(record, opts = {}) {
  const empty = { direct: false, valence: 0, type: 'ambient', evidence: [], confidence: 0.2, judge: 'pending_deep' };
  try {
    // review v0.7 P1-2：adapter 直接给的结构化结果优先（身体动作没有聊天上下文，不能硬套聊天启发式）
    const structured = opts.structuredOutcome || record?.structuredOutcome || null;
    if (structured && typeof structured === 'object') {
      const goal = structured.goalReached === true ? true : structured.goalReached === false ? false : null;
      const fb = structured.feedback && typeof structured.feedback === 'object' ? structured.feedback : null;
      if (fb) return { ...empty, ...fb, judge: String(fb.judge || 'adapter') };
      const type = goal === true ? 'engaged' : goal === false ? 'dismissed' : 'ambient';
      return {
        direct: goal !== null, valence: goal === true ? 1 : goal === false ? -1 : 0, type,
        evidence: [], confidence: 0.9, judge: 'adapter',
      };
    }
    const allAfter = Array.isArray(record?.context?.after) ? record.context.after.filter((x) => x && !x.isSelf) : [];
    const herAt = Number(record?.at || 0);
    const what = actionTextOf(record);
    const signal = String(opts.signal || record?.signal || '');
    const windowMs = Number(opts.judgeWindowMs) > 0 ? Number(opts.judgeWindowMs) : 45 * 60 * 1000;
    // review-bugs P0-3：窗口封口——超窗消息不参与判定
    const after = herAt ? allAfter.filter((x) => Number(x.at || 0) <= herAt + windowMs) : allAfter;
    // evidence 是**本地**人肉核对用（v0.2 要求能溯源），保留参与者原话（不脱敏）；
    // 只有注入块（composeBlock）绝不回显原话。名字脱敏（可能是指令句/敏感串）。
    const pickEvidence = (byIdxs) => byIdxs.slice(0, 2).map((i) => {
      const x = after[i] || {};
      return { at: Number(x.at || 0), personId: String(x.personId || ''), name: scrubSensitive(x.name, 12), text: clip(x.text, 40) };
    });
    const overlapOf = (text) => sharedBigrams(what, String(text || ''));
    /** 这条反应是不是在「指向她」（review P0-2：负向判定必须先过这一关）。 */
    const selfNames = (Array.isArray(record?.env?.selfNames) ? record.env.selfNames : [])
      .map((x) => String(x || '').trim()).filter((x) => x.length >= 2);
    const mentionedHer = (text) => selfNames.some((name) => String(text || '').includes(name));
    /** 这句是不是在叫别人（「@李四 你说得对」「老张你说错了」）——叫别人就不算指向她。 */
    const NAME_STOP = new Set([
      '不对', '不是', '其实', '所以', '但是', '可是', '然后', '因为', '不过', '而且', '还有', '就是', '这样', '那样',
      '觉得', '真的', '好像', '感觉', '你好', '你们', '你是', '你说', '你可', '你就', '我们', '他们', '她们',
      '这个', '那个', '没有', '不要', '可以', '应该', '可能', '只是', '如果', '虽然', '当然', '已经', '现在', '就是',
    ]);
    const addressedToOther = (text) => {
      const t = String(text || '').trim();
      if (/^[@＠]/.test(t)) return true;                       // @李四 …
      const m = /^([\u4e00-\u9fa5]{2,3})[，,、\s]*你/.exec(t); // 老张你…（「不是这样，你…」不是叫人）
      if (m && !NAME_STOP.has(m[1])) return true;
      return false;
    };
    const directed = (msg, idx) => {
      const text = String(msg.text || '');
      // 明确指向：@她 / 引用她 / 提到她的名字
      if (msg.atHer || msg.quoteTargetIsSelf || mentionedHer(text)) return true;
      const overlap = overlapOf(text);
      if (overlap >= 2) return true;
      if (overlap >= 1 && compactText(text) !== '' && compactText(text).length <= 24) return true;
      // `你/您`：只在「像是对她说的第一反应」且不是明显在叫别人时才算；
      // 拿不准（晚到的、叫别人的）→ 不算，让整条落到 ambient/pending_deep（review B2）
      if (idx === 0 && !addressedToOther(text) && /你|您/.test(text)) return true;
      return false;
    };
    const isAmb = (x) => isAmbiguousSignal(x.text);
    const idxOf = new Map(after.map((x, i) => [x, i]));

    // 0) 因果核心判了「被识破」：只采信，不再 fallback 到无关消息当证据（review-bugs P1）
    if (signal === 'called_out') {
      const hit = after.find((x) => CALLED_OUT_RE.test(String(x.text || '')));
      return {
        direct: Boolean(hit), valence: -1, type: 'called_out',
        evidence: hit ? pickEvidence([idxOf.get(hit)]) : [],
        confidence: hit ? 0.75 : 0.45, judge: 'heuristic',
      };
    }

    // 1) 负向：必须明确指向她；歧义短信不参与（review P0-1 / P0-2）
    const negativeRules = [
      { type: 'called_out', re: CALLED_OUT_RE },
      { type: 'corrected', re: CORRECTED_RE },
      { type: 'mocked', re: MOCKED_RE },
    ];
    for (const { type, re } of negativeRules) {
      const hitIdx = after.findIndex((x, i) => !isAmb(x) && directed(x, i) && re.test(String(x.text || '')));
      if (hitIdx >= 0) {
        return { direct: true, valence: -1, type, evidence: pickEvidence([hitIdx]), confidence: 0.65, judge: 'heuristic' };
      }
    }
    const enHitIdx = after.findIndex((x, i) => !isAmb(x) && directed(x, i) && CORRECTED_EN_RE.test(String(x.text || '')));
    if (enHitIdx >= 0) {
      return { direct: true, valence: -1, type: 'corrected', evidence: pickEvidence([enHitIdx]), confidence: 0.6, judge: 'heuristic' };
    }

    // 2) 歧义信号：一律不判极性（含「@她 ？」——不准翻成 +1）
    const nonAmb = after.filter((x) => !isAmb(x));
    const amb = after.filter((x) => isAmb(x));
    if (amb.length && !nonAmb.length) {
      const hitIdx = amb.findIndex((x, i) => directed(x, after.indexOf(x)));
      const anyDirect = amb.some((x) => x.atHer || x.quoteTargetIsSelf);
      return {
        direct: anyDirect, valence: 0, type: 'ambiguous',
        evidence: pickEvidence([hitIdx >= 0 ? idxOf.get(amb[hitIdx]) : idxOf.get(amb[0])]),
        confidence: 0.3, judge: 'pending_deep',
      };
    }

    // 3) direct 与 valence 分开：direct=有回应；+1 只给「明确指向她的正向词」
    const directedIdx = after.map((x, i) => i).filter((i) => directed(after[i], i));
    const question = Boolean(record?.action?.isQuestion) || /[？?]/.test(what) || actionStepsOf(record).some((st) => /[？?]/.test(String(st?.what || '')));
    const explicitPosIdx = directedIdx.find((i) => !isAmb(after[i]) && POSITIVE_RE.test(String(after[i].text || '')));
    if (explicitPosIdx !== undefined) {
      return { direct: true, valence: 1, type: question ? 'answered' : 'engaged', evidence: pickEvidence([explicitPosIdx]), confidence: 0.55, judge: 'heuristic' };
    }
    if (directedIdx.length) {
      const neutralIdx = directedIdx.find((i) => !isAmb(after[i])) ?? directedIdx[0];
      return { direct: true, valence: 0, type: question ? 'answered' : 'engaged', evidence: pickEvidence([neutralIdx]), confidence: 0.4, judge: 'heuristic' };
    }

    // 4) 没有指向她的信号
    if (!after.length) {
      // review B1：空窗口不能无条件判负——环境冷清/深夜 45 分钟没人互动是常态。
      // 用「近 1h 消息数」当活跃度基线：够活跃才说明是「她被无视」，否则算 ambient/pending_deep。
      const active = Number(record?.activity?.lastHourCount);
      const baseline = Number(opts.activityBaseline) > 0 ? Number(opts.activityBaseline) : 5;
      const privateEnv = String(record?.env?.visibility || '') === 'private' || String(record?.env?.visibility || '') === 'solo';
      const activeEnough = Number.isFinite(active) && active >= (privateEnv ? Math.max(2, Math.ceil(baseline / 2)) : baseline);
      if (activeEnough) {
        return { direct: false, valence: -1, type: 'dismissed', evidence: [], confidence: 0.45, judge: 'heuristic' };
      }
      return { direct: false, valence: 0, type: 'ambient', evidence: [], confidence: 0.25, judge: 'pending_deep' };
    }
    // 有人说话但没人提她：场子自热（中性），低置信等 P1 深判
    return { direct: false, valence: 0, type: 'ambient', evidence: pickEvidence(after.map((x, i) => i).slice(-2)), confidence: 0.3, judge: 'pending_deep' };
  } catch {
    return empty;
  }
}

/** 配置归一化：坏配置按默认值处理，绝不让坏文件把主链路带崩。 */
export function normalizeExperienceConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const d = EXPERIENCE_DEFAULTS;
  const tier1 = src.tier1 && typeof src.tier1 === 'object' ? src.tier1 : {};
  const killSwitch = src.killSwitch && typeof src.killSwitch === 'object' ? src.killSwitch : {};
  // review-safety P2-4：字符串 "false" 不能 fail-open；killSwitch 接受 true / "true" / 1（都是人手动配的「关」）
  const asBool = (v, dft) => (v === undefined ? dft : (v === true || v === 'true' || v === 1));
  const normKill = (v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const out = {};
      if (asBool(v.global, false)) out.global = true;
      if (v.keys && typeof v.keys === 'object') {
        for (const [key, val] of Object.entries(v.keys)) if (asBool(val, false)) out[key] = true;
      }
      for (const [key, val] of Object.entries(v)) {
        if (key === 'global' || key === 'keys') continue;
        if (asBool(val, false)) out[key] = true;
      }
      return out;
    }
    return {};
  };
  // 环境白名单：核心只认「环境 key」的精确/前缀匹配（'market:*'），不认识平台概念。
  // 旧配置的 groups 由 adapter（桥接）转换后传 envs，核心不读。
  const normEnvs = (list) => {
    if (!Array.isArray(list)) return [];
    return [...new Set(list.map((x) => String(x ?? '').trim()).filter(Boolean))];
  };
  return {
    enabled: asBool(src.enabled, false),
    mode: src.mode === 'live' ? 'live' : 'shadow',
    envs: normEnvs(src.envs),
    allowCrossEnv: asBool(src.allowCrossEnv, false),
    injectMaxChars: clampInt(src.injectMaxChars, 80, 1000, d.injectMaxChars),
    perEnvMax: clampInt(src.perEnvMax, 1, 20, d.perEnvMax),
    perEnvWindowMs: Number(src.perEnvWindowHours) > 0
      ? Number(src.perEnvWindowHours) * 3600 * 1000
      : clampInt(src.perEnvWindowMs, 60 * 1000, 24 * 3600 * 1000, d.perEnvWindowMs),
    retentionDays: clampInt(src.retentionDays, 1, 3650, d.retentionDays),
    perEnvRecordsMax: clampInt(src.perEnvRecordsMax, 50, 20000, d.perEnvRecordsMax),
    beforeContextMax: clampInt(src.beforeContextMax, 0, 20, d.beforeContextMax),
    afterContextMax: clampInt(src.afterContextMax, 1, 30, d.afterContextMax),
    judgeWindowMs: clampInt(src.judgeWindowMs, 60 * 1000, 24 * 3600 * 1000, d.judgeWindowMs),
    profileWindowDays: clampInt(src.profileWindowDays, 1, 365, d.profileWindowDays),
    profileRefreshEvery: clampInt(src.profileRefreshEvery, 1, 1000, d.profileRefreshEvery),
    previewMaxRows: clampInt(src.previewMaxRows, 10, 50000, d.previewMaxRows),
    minRecordsForBlock: clampInt(src.minRecordsForBlock, 1, 50, d.minRecordsForBlock),
    sources: {
      // 默认开（仅登记）；写 "false" 字符串也必须真的关掉（fail-closed）
      enabled: asBool(src.sources?.enabled, true),
      max: clampInt(src.sources?.max, 10, 20000, d.sources.max),
      retentionDays: clampInt(src.sources?.retentionDays, 1, 3650, d.sources.retentionDays),
      summaryMaxChars: clampInt(src.sources?.summaryMaxChars, 40, 300, d.sources.summaryMaxChars),
      linkWindowHours: clampInt(src.sources?.linkWindowHours, 1, 24 * 30, d.sources.linkWindowHours),
      minScore: Math.max(0.05, Math.min(1, Number(src.sources?.minScore) || d.sources.minScore)),
    },
    links: {
      max: clampInt(src.links?.max, 100, 20000, d.links.max),
      retentionDays: clampInt(src.links?.retentionDays, 1, 3650, d.links.retentionDays),
    },
    // v0.7 程序技能
    skills: {
      enabled: asBool(src.skills?.enabled, true),
      max: clampInt(src.skills?.max, 10, 5000, d.skills.max),
      retentionDays: clampInt(src.skills?.retentionDays, 1, 3650, d.skills.retentionDays),
    },
    // v0.6/v0.7 环境文化
    culture: {
      enabled: asBool(src.culture?.enabled, true),
      max: clampInt(src.culture?.max, 10, 5000, d.culture.max),
      retentionDays: clampInt(src.culture?.retentionDays, 1, 3650, d.culture.retentionDays),
      minPeople: clampInt(src.culture?.minPeople, 2, 200, d.culture.minPeople),
      minCount: clampInt(src.culture?.minCount, 2, 500, d.culture.minCount),
      minDays: clampInt(src.culture?.minDays, 1, 60, d.culture.minDays),
      refreshDays: clampInt(src.culture?.refreshDays, 1, 365, d.culture.refreshDays),
      decayConfidence: Math.max(0.05, Math.min(1, Number(src.culture?.decayConfidence) || d.culture.decayConfidence)),
      maxInject: clampInt(src.culture?.maxInject, 1, 5, d.culture.maxInject),
      weight: Math.max(0.05, Math.min(0.5, Number(src.culture?.weight) || d.culture.weight)),
      addressWords: Array.isArray(src.culture?.addressWords)
        ? src.culture.addressWords.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 50)
        : [...d.culture.addressWords],
    },
    // v0.5 观察样本
    observe: {
      enabled: asBool(src.observe?.enabled, true),
      dailyMax: clampInt(src.observe?.dailyMax ?? src.observeDailyMax, 1, 500, d.observe.dailyMax),
      scanWindowMs: clampInt(src.observe?.scanWindowMs, 60 * 1000, 6 * 3600 * 1000, d.observe.scanWindowMs),
      perScanMax: clampInt(src.observe?.perScanMax, 1, 20, d.observe.perScanMax),
      maxSummaryChars: clampInt(src.observe?.maxSummaryChars, 40, 200, d.observe.maxSummaryChars),
      perEnvMax: clampInt(src.observe?.perEnvMax ?? src.observe?.perSessionMax, 10, 2000, d.observe.perEnvMax),
      previewEveryMs: clampInt(src.observe?.previewEveryMs, 60 * 1000, 24 * 3600 * 1000, d.observe.previewEveryMs),
      maskNamesForPrivate: asBool(src.observe?.maskNamesForPrivate, true),
      reliabilityInternal: Math.max(0, Math.min(1, Number(src.observe?.reliabilityInternal) || d.observe.reliabilityInternal)),
      reliabilityExternal: Math.max(0, Math.min(1, Number(src.observe?.reliabilityExternal) || d.observe.reliabilityExternal)),
    },
    activityBaseline: clampInt(src.activityBaseline, 1, 100, d.activityBaseline),
    tier1: { enabled: asBool(tier1.enabled, false) },
    killSwitch: normKill(killSwitch),
    // 是否有键被字符串/数字形式写坏（给启动日志提示用；不改变行为）
    configWarnings: (() => {
      const warns = [];
      if (src.enabled !== undefined && typeof src.enabled !== 'boolean') warns.push('experience.enabled 不是布尔值（按严格 true 处理）');
      if (src.sources && src.sources.enabled !== undefined && typeof src.sources.enabled !== 'boolean') warns.push('experience.sources.enabled 不是布尔值（按严格 true 处理）');
      if (src.envs !== undefined && !Array.isArray(src.envs)) warns.push('experience.envs 不是数组（按空=全部环境处理）');
      return warns;
    })(),
  };
}

/** 会话是否命中白名单 / kill switch。 */

/**
 * 环境白名单：环境无关。空 = 全部环境；条目支持精确匹配或前缀（'market:*'）。
 * 平台/会话概念只存在于 adapter（桥接）里，核心只认 env.key。
 */
function envAllowed(cfg, key) {
  const envs = cfg.envs || [];
  if (!envs.length) return true;
  const k = String(key || '');
  for (const e of envs) {
    if (!e) continue;
    if (e.endsWith('*') && k.startsWith(e.slice(0, -1))) return true;
    if (e === k) return true;
  }
  return false;
}

/** 环境级 kill switch（global / 单 env / 环境画像里的开关）。 */
function envKilled(cfg, key, profile) {
  if (!key) return true;
  const ks = cfg.killSwitch || {};
  if (ks.global === true) return true;
  if (ks[key] === true) return true;
  if (ks.keys && typeof ks.keys === 'object' && (ks.keys[key] === true || ks.keys[key] === 'true' || ks.keys[key] === 1)) return true;
  if (profile && (profile.killSwitch === true || profile.killSwitch === 'true')) return true;
  return false;
}

function safeFmtTime(ts, now) {
  const t = Number(ts || 0);
  if (!t) return '';
  const gapMin = Math.max(0, Math.round((now - t) / 60000));
  if (gapMin < 60) return `${Math.max(1, gapMin)} 分钟前`;
  if (gapMin < 24 * 60) return `${Math.round(gapMin / 60)} 小时前`;
  return `${Math.round(gapMin / (24 * 60))} 天前`;
}

function makeId(now) {
  return `exp${Number(now).toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

// ── v0.4 外部素材：来源去重 / 摘要 / 话题重叠打分（全部确定性，不调模型）────────
function localDayKey(ts) {
  const d = new Date(Number(ts) || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 规范化 origin（URL 去 utm/锚点、BV 大写、path/key 原样）。 */
export function normalizeSourceOrigin(origin) {
  const src = typeof origin === 'string' ? { url: origin } : (origin && typeof origin === 'object' ? origin : {});
  const out = {};
  for (const k of ['url', 'bvid', 'path', 'key', 'visibility']) {
    if (src[k] != null && String(src[k]).trim()) out[k] = String(src[k]).trim();
  }
  if (out.url) {
    let u = out.url;
    try {
      const parsed = new URL(u);
      parsed.hash = '';
      for (const key of [...parsed.searchParams.keys()]) {
        if (/^(utm_|spm|from|share_|scene|fbclid|gclid)/i.test(key)) parsed.searchParams.delete(key);
      }
      u = parsed.toString().replace(/\/+$/, '');
    } catch { u = u.replace(/#.*$/, '').replace(/\/+$/, ''); }
    out.url = u;
  }
  if (out.bvid) out.bvid = out.bvid.toUpperCase();
  return out;
}

/** 来源去重键：URL/BV 每源只登记一次；上下文来源按「环境+天」去重（环境历史可能反复读）。 */
export function sourceOriginKey(kind, origin, at = Date.now()) {
  const o = normalizeSourceOrigin(origin);
  if (o.url) return `url:${o.url.toLowerCase()}`;
  if (o.bvid) return `bvid:${o.bvid}`;
  if (o.path) return `path:${o.path}`;
  if (o.key) return `context:${o.key}:${localDayKey(at)}`;
  return '';
}

/** 外部文本压成 ≤max 字的摘要（去掉多余空白/URL 串，不调模型）。 */
export function summarizeExternalText(text, max = 120) {
  let t = String(text ?? '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[ \t\u3000]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
  if (!t) return '';
  t = t.replace(/\s+/g, ' ');
  return t.length > max ? `${t.slice(0, Math.max(0, max - 1))}…` : t;
}

/** 从外部文本里抽轻量关键词（显式话题标签优先，其余取重复出现的 2~4 字中文串）。 */
export function extractSourceTags(text, max = 6) {
  const t = String(text || '');
  const tags = extractTopicTags(t, max);
  const seen = new Set(tags.map((x) => x.toLowerCase()));
  const cand = new Map();
  for (const m of t.matchAll(/[\u4e00-\u9fa5]{2,6}/g)) {
    const w = m[0];
    if (w.length < 2 || w.length > 6) continue;
    cand.set(w, (cand.get(w) || 0) + 1);
  }
  const ranked = [...cand.entries()].sort((a, b) => b[1] - a[1]).map(([w]) => w);
  for (const w of ranked) {
    if (tags.length >= max) break;
    if (seen.has(w.toLowerCase()) || WEAK_TAGS.has(w)) continue;
    seen.add(w.toLowerCase());
    tags.push(w);
  }
  return tags.slice(0, max);
}

const WEAK_TAGS = new Set([
  '这个', '那个', '就是', '什么', '怎么', '可以', '不是', '没有', '还是', '已经', '我们', '你们', '他们',
  '自己', '现在', '今天', '明天', '昨天', '然后', '因为', '所以', '但是', '不过', '而且', '还有', '一个',
  '一下', '一点', '觉得', '知道', '看到', '听到', '感觉', '真的', '有点', '这样', '那样', '哪种', '哪个',
  '视频', '图片', '搜索', '结果', '内容', '标题', '简介', '评论', '弹幕', '链接', '页面', '摘要',
]);

/** 简单文本哈希（观察样本去重用，不涉安全）。 */

const EMPTY_PROFILE = (key) => ({
  key: String(key || ''),
  updatedAt: 0,
  responders: {},       // 参与者 id -> 直接回应次数
  responderNames: {},  // 参与者 id -> 名字（显示用，已 sanitize）
  noFeedbackRate: 0,
  topicTop: [],
  effectiveApproaches: [],
  totals: { n: 0, direct: 0, positive: 0, negative: 0 },
  lastJudgment: null,
  lastBlockAt: 0,
  lastObservePreviewAt: 0,
  blockTimes: [],
  injectCount: 0,
  killSwitch: false,
});

/**
 * 创建经验核心实例。
 * @param {object} deps
 * @param {object} deps.cfg    config.json 的 experience 段
 * @param {{stateDir:string}} deps.paths  state 根目录（本模块会在下面建 experience/）
 * @param {(line:string)=>void} deps.log
 * @param {()=>number} deps.now 可注入时钟（测试用）
 */
export function createExperienceCore({ cfg: rawCfg, paths = {}, log = () => {}, now = () => Date.now() } = {}) {
  const safeLog = (line) => { try { log(`[经验] ${String(line)}`); } catch {} };
  const cfg = normalizeExperienceConfig(rawCfg);
  const enabled = cfg.enabled === true && cfg.killSwitch?.global !== true;
  const stateDir = String(paths.stateDir || '');
  const dir = stateDir ? path.join(stateDir, 'experience') : '';
  const files = dir ? {
    records: path.join(dir, 'records.jsonl'),
    lessons: path.join(dir, 'lessons.jsonl'),
    profiles: path.join(dir, 'profiles.json'),
    preview: path.join(dir, 'preview.jsonl'),
    // v0.4：外部素材登记 + 候选链接（只登记/只记候选，不注入）
    sources: path.join(dir, 'sources.jsonl'),
    links: path.join(dir, 'links.jsonl'),
  } : null;

  const pending = new Map();          // id -> 未判定的记录（窗口还没满）
  const recordsByKey = new Map();     // key -> 已判记录（按 at 升序，≤ perEnvRecordsMax）
  const profiles = new Map();           // key -> 画像
  const sources = new Map();          // v0.4：originKey -> 素材登记（≤ sources.max）
  const links = [];                   // v0.4：候选链接（pending，P1 深判）
  // v0.5：观察样本（她自己看到的，不是她说的；kind:"observed"）
  const observedByKey = new Map();    // key -> [observed record]（按 at 升序，≤ observe.perEnvMax）
  const observedKeys = new Set();     // 去重键：key|personId|minute|hash(text)
  let observeDay = { day: '', count: 0 }; // 每日上限（跨环境共享，本地日）
  // v0.7：程序技能（skill）/ 环境文化（culture）——与事件经验同库（experienceType 区分），内存按 id 取最新
  const skills = new Map();           // id -> skill
  const culture = new Map();          // id -> culture
  let lastCultureRefreshAt = 0;       // 文化刷新节流（每周）
  let loaded = false;
  let writeChain = Promise.resolve();
  let recordDirty = false;            // records.jsonl 需要压缩重写
  let finalizedSinceProfile = 0;
  let lastMaintainAt = 0;
  let previewRows = 0;
  let maintaining = false;   // 画像刷新重入保护（finalizeDue ↔ updateSceneProfiles 互相调用）

  // ── 磁盘：串行队列，异步追加；失败只记日志，绝不外抛 ──────────────────────
  function enqueue(task) {
    const p = writeChain.then(() => task()).catch((e) => { safeLog(`写盘失败（已忽略）：${String(e?.message ?? e)}`); });
    writeChain = p;
    return p;
  }

  function ensureDir() {
    try {
      // 经验库里是真实环境原文（保留 60 天）：目录 0700、文件 0600（review-reg P2-4）
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      try { fs.chmodSync(dir, 0o700); } catch {}
    } catch (e) { safeLog(`建目录失败：${String(e?.message ?? e)}`); return false; }
    return true;
  }

  function ensureFile(file) {
    try {
      if (!fs.existsSync(file)) fs.writeFileSync(file, '', { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(file, 0o600); } catch {}
    } catch {}
  }

  function readLines(file) {
    try {
      if (!fs.existsSync(file)) return [];
      return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    } catch { return []; }
  }

  function appendJsonl(file, obj) {
    return enqueue(async () => {
      if (!ensureDir()) return;
      await fs.promises.appendFile(file, `${JSON.stringify(obj)}\n`, { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(file, 0o600); } catch {}
    });
  }

  function writeJsonAtomic(file, obj) {
    return enqueue(async () => {
      if (!ensureDir()) return;
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
      await fs.promises.rename(tmp, file);
      try { fs.chmodSync(file, 0o600); } catch {}
    });
  }

  // ── 载入：只在 enabled 时才碰磁盘；关闭时连读都不读 ──────────────────────
  function ensureLoaded() {
    if (loaded || !enabled) return;
    loaded = true;
    try {
      ensureDir();
      ensureFile(files.records);
      ensureFile(files.lessons);
      ensureFile(files.preview);
      ensureFile(files.sources);
      ensureFile(files.links);
      // 场景画像：第一次启用时先落一个空骨架，保证 state/experience 的布局是确定的
      if (!fs.existsSync(files.profiles)) {
        writeJsonAtomic(files.profiles, { version: EXPERIENCE_VERSION, updatedAt: now(), profiles: {} });
      }
      try {
        const raw = JSON.parse(fs.readFileSync(files.profiles, 'utf8'));
        for (const [key, p] of Object.entries(raw?.profiles || {})) {
          if (p && typeof p === 'object') profiles.set(String(key), { ...EMPTY_PROFILE(key), ...p });
        }
        // v0.5：观察样本的每日配额随 profiles.json 一起持久化
        if (raw?.meta?.observeDay && typeof raw.meta.observeDay === 'object') {
          observeDay = { day: String(raw.meta.observeDay.day || ''), count: Number(raw.meta.observeDay.count) || 0 };
        }
      } catch (e) {
        if (fs.existsSync(files.profiles) && fs.statSync(files.profiles).size > 0) {
          // review-bugs P2：损坏的 profiles.json 不能静默全丢——留备份再继续
          try {
            const backup = `${files.profiles}.corrupt-${now()}`;
            fs.copyFileSync(files.profiles, backup);
            safeLog(`profiles.json 损坏，已备份到 ${backup}，本次按空画像继续`);
          } catch {}
        }
      }
      // records：同 id 后写的覆盖先写的（open → finalized）；恢复未判定的 pending
      const byId = new Map();
      for (const line of readLines(files.records)) {
        try {
          const r = JSON.parse(line);
          if (!r || !r.id) continue;
          byId.set(String(r.id), r);
        } catch {}
      }
      const retentionSince = now() - cfg.retentionDays * 86400 * 1000;
      let skippedLegacy = 0;
      for (const r of byId.values()) {
        const at = Number(r.at || 0);
        if (!at) continue;
        // review v0.7 P1-3：保留期统一按 updatedAt（最后更新时间），loader 与 prune 同口径
        const keepUntil = retentionAt(r);
        // v0.7：三类经验统一按 experienceType 分流（skill / culture / episodic）
        if (r.experienceType === 'skill') {
          if (keepUntil >= retentionSince) skills.set(String(r.id), r);
          continue;
        }
        if (r.experienceType === 'culture') {
          if (keepUntil >= retentionSince) culture.set(String(r.id), r);
          continue;
        }
        // 旧版（v0.7 之前）记录没有 env.key：口径已归档，跳过并记一行日志（review P2-5）
        if (!r.env || !r.env.key) { skippedLegacy += 1; continue; }
        // v0.5：观察样本（kind:"observed"）单独进 observedByKey，不混进「她的行为」统计
        if (r.kind === 'observed') {
          if (keepUntil >= retentionSince && r.status === 'pending_judge') pushObserved(String(r.env?.key || ''), r);
          continue;
        }
        if (r.status === 'open') {
          // 重启前没判完的：窗口还在就接着等，早过窗口就按现有上下文判掉
          if (now() - at <= cfg.judgeWindowMs) pending.set(String(r.id), r);
          else finalizeRecord(r, { reason: 'restore' });
          continue;
        }
        if (r.status === 'finalized' && keepUntil >= retentionSince && r.outcome) {
          pushRecord(String(r.env?.key || ''), r);
        }
      }
      if (skippedLegacy) safeLog(`跳过 ${skippedLegacy} 条旧格式记录（v0.7 之前结构，已归档/不参与计算）`);
      // v0.4：素材库 / 候选链接（只读回内存；保留期/上限在 updateSceneProfiles 里压）
      const srcSince = now() - cfg.sources.retentionDays * 86400 * 1000;
      for (const line of readLines(files.sources)) {
        try {
          const s = JSON.parse(line);
          if (!s?.id || Number(s.at || 0) < srcSince) continue;
          sources.set(String(s.originKey || s.id), s);
        } catch {}
      }
      // review-bugs P2：候选链接加载窗按 links.retentionDays（14d），不再用 96h 的短窗
      const linkSince = now() - cfg.links.retentionDays * 86400 * 1000;
      for (const line of readLines(files.links)) {
        try {
          const l = JSON.parse(line);
          if (!l?.id || Number(l.at || 0) < linkSince) continue;
          links.push(l);
        } catch {}
      }
      if (links.length > cfg.links.max) links.splice(0, links.length - cfg.links.max);
      if (sources.size > cfg.sources.max) pruneSources(now(), true);
      previewRows = readLines(files.preview).length;
      lastMaintainAt = now();
    } catch (e) {
      safeLog(`载入失败（按空状态继续，不影响主链路）：${String(e?.message ?? e)}`);
    }
  }

  /** v0.5：写入一条观察样本（按会话有上限 + 去重键）。 */
  function pushObserved(key, rec) {
    if (!key || !rec) return false;
    const dedupe = String(rec.observationKey || observationDedupeKey(key, rec.other?.personId, rec.at, rec.observation?.what || ''));
    if (observedKeys.has(dedupe)) return false;
    observedKeys.add(dedupe);
    let list = observedByKey.get(key);
    if (!list) { list = []; observedByKey.set(key, list); }
    list.push(rec);
    list.sort((a, b) => Number(a.at || 0) - Number(b.at || 0));
    while (list.length > cfg.observe.perEnvMax) list.shift();
    return true;
  }

  /** v0.5：本地日配额（每天上限 observe.dailyMax，跨会话共享）。 */
  function ensureObserveDay(at = now()) {
    const day = localDayKey(at);
    if (observeDay.day !== day) observeDay = { day, count: 0 };
    return observeDay;
  }

  function observeQuotaLeft(at = now()) {
    const d = ensureObserveDay(at);
    return Math.max(0, cfg.observe.dailyMax - Number(d.count || 0));
  }

  /** v0.5：把最近窗口里「有信息量」的环境内互动抽成结构化观察样本（P0 启发式，P1 深判）。 */
  function scanObservationsFromWindow(env, recent, at) {
    const key = envKeyOf(env);
    const list = (Array.isArray(recent) ? recent : []).filter((m) => m && typeof m === 'object');
    if (!key || list.length < 2) return [];
    const isPrivate = String(env?.visibility || '') === 'private' || String(env?.visibility || '') === 'solo';
    const out = [];
    for (let i = 0; i < list.length - 1; i += 1) {
      const cand = list[i];
      if (cand.isSelf) continue;
      const candAt = Number(cand.time || cand.at || 0);
      if (!candAt || at - candAt > 2 * 3600 * 1000) continue;
      const rawText = String(cand.plain || cand.text || '').replace(/^\[(图片|表情|视频|转发消息)[^\]]*\]\s*/, '').trim();
      if (!rawText || rawText.length < 4) continue;
      if (/^\[/.test(rawText) || isAmbiguousSignal(rawText)) continue;
      const reactions = [];
      for (let j = i + 1; j < list.length && reactions.length < 3; j += 1) {
        const m = list[j];
        if (!m || m.isSelf) continue;
        const mt = Number(m.time || m.at || 0);
        if (!mt) continue;
        if (mt - candAt > cfg.observe.scanWindowMs) break;
        reactions.push({ text: String(m.plain || m.text || ''), at: mt, personId: String(m.userId || ''), name: String(m.sender || '') });
      }
      let result;
      let obsType = 'interaction';
      if (isPrivate) {
        // 私密环境只采主人（owner）给出的偏好类表达，不采第三方；没有第三方结果 → stated
        if (!cand.isOwner) continue;
        if (!PREFERENCE_RE.test(rawText)) continue;
        result = { result: 'stated', signals: ['preference'], confidence: 0.45 };
        obsType = 'preference';
      } else {
        // 公共环境：等到「反应窗结束」或已有反应才抽；纯冷场只对明确在等回应的表达（问句）抽
        const windowClosed = at - candAt > cfg.observe.scanWindowMs;
        const isQuestion = /[？?]|吗|呢|吧/.test(rawText);
        if (!reactions.length && !(windowClosed && isQuestion)) continue;
        result = inferObservedResult({ text: rawText }, reactions);
        if (result.result === 'ignored' && reactions.length === 0) continue;
      }
      // review P2-9：私密环境的观察摘要不写具体人名（发送者/她自己的名字 → 某人）
      const maskedText = (isPrivate && cfg.observe.maskNamesForPrivate)
        ? maskNames(rawText, [cand.sender, ...(Array.isArray(env?.selfNames) ? env.selfNames : [])])
        : rawText;
      const summary = clip(scrubSensitive(maskedText, cfg.observe.maxSummaryChars * 2), cfg.observe.maxSummaryChars);
      const topicTags = extractSourceTags(summary, 3);
      out.push({
        id: `obs${Number(candAt).toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        kind: 'observed',
        experienceType: 'episodic',      // 观察样本 = 事件经验（来源 observed），不是 skill/culture
        v: EXPERIENCE_VERSION,
        at: candAt,
        observedAt: at,
        updatedAt: at,
        env: {
          key,
          platform: String(env?.platform || 'unknown'),
          visibility: isPrivate ? 'private' : 'public',
          place: clipRaw(env?.place, 60),
          people: Array.isArray(env?.people) ? env.people.slice(0, 8) : [],
          objects: Array.isArray(env?.objects) ? env.objects.slice(0, 8) : [],
          bodyState: env?.bodyState && typeof env.bodyState === 'object' ? { ...env.bodyState } : {},
          selfNames: [],
          topicTags,
        },
        situation: clip(summary, 160),
        other: {
          personId: String(cand.userId || ''),
          name: sanitizeName(cand.sender || ''),
          role: isPrivate ? 'owner' : (cand.isOwner ? 'owner' : 'participant'),
        },
        observation: {
          type: obsType,
          what: summary,                       // 只存结构化摘要（≤120 字），不存全文/媒体
          result: result.result,               // engaged|ignored|corrected|cold|stated
          signals: result.signals,
          reactionCount: reactions.length,     // 只存数量，不存别人的原话（隐私）
        },
        outcome: { goalReached: result.result === 'engaged' ? true : (result.result === 'corrected' || result.result === 'ignored' || result.result === 'cold' ? false : null), feedback: null, cost: {} },
        schema: { status: 'pending', text: '', updatedAt: at },
        source: 'observed',
        sourceKind: isPrivate ? 'private' : 'public',
        sourceRef: key,
        reliability: cfg.observe.reliabilityInternal,
        judge: 'pending_deep',
        status: 'pending_judge',
        raw: true,
        untrusted: isPrivate ? false : true,
      });
      if (out.length >= cfg.observe.perScanMax) break;
    }
    return out;
  }

  async function collectObservations(args = {}) {
    try {
      if (!enabled || !cfg.observe.enabled) return { ok: false, added: 0 };
      const env = normalizeEnvDescriptor(args.env || {});
      const key = env.key;
      if (!key || !envAllowed(cfg, key)) return { ok: false, added: 0 };
      ensureLoaded();
      if (envKilled(cfg, key, profiles.get(key))) return { ok: false, added: 0 };
      const at = Number(args.at) || now();
      if (observeQuotaLeft(at) <= 0) return { ok: true, added: 0, quotaExhausted: true };
      const records = scanObservationsFromWindow(env, args.recent, at);
      let added = 0;
      for (const rec of records) {
        if (observeQuotaLeft(at) <= 0) break;
        const dedupe = observationDedupeKey(key, rec.other?.personId, rec.at, rec.observation?.what || '');
        if (observedKeys.has(dedupe)) continue;
        rec.observationKey = dedupe;
        if (!pushObserved(key, rec)) continue;
        const day = ensureObserveDay(at);
        day.count = Number(day.count || 0) + 1;
        appendJsonl(files.records, rec);
        added += 1;
      }
      if (added) writeProfiles();
      return { ok: true, added };
    } catch (e) {
      safeLog(`collectObservations 失败（已忽略）：${String(e?.message ?? e)}`);
      return { ok: false, added: 0 };
    }
  }

  /** v0.5：外部观察（视频/搜索/文档里「某人怎么做 → 结果如何」）——只记形式/结果，不学人格。 */
  async function addExternalObservation(source) {
    try {
      if (!source || !cfg.observe.enabled) return false;
      if (!['video', 'doc', 'search'].includes(String(source.kind || ''))) return false;
      const at = Number(source.at) || now();
      if (observeQuotaLeft(at) <= 0) return false;
      const inferred = inferExternalObservation(source.summary);
      if (!inferred) return false;
      const dedupe = `ext|${source.id}`;
      if (observedKeys.has(dedupe)) return false;
      const rec = {
        id: `obx${Number(at).toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        kind: 'observed',
        experienceType: 'episodic',
        v: EXPERIENCE_VERSION,
        at,
        observedAt: now(),
        updatedAt: now(),
        env: {
          key: `external:${source.id}`,
          platform: 'external',
          visibility: 'solo',
          place: '', people: [], objects: [], bodyState: {}, selfNames: [],
          topicTags: Array.isArray(source.topicTags) ? source.topicTags.slice(0, 5) : [],
        },
        situation: clip(source.summary, 160),
        other: { personId: '', name: '外部信息', role: 'external' },
        observation: {
          type: 'external',
          what: clip(source.summary, cfg.observe.maxSummaryChars),
          result: inferred.result,             // positive|negative|unknown
          signals: inferred.signals,
          reliability: source.reliability,
        },
        source: 'observed',                    // 设计 v0.5：source:"observed"
        sourceKind: 'external',
        sourceRef: source.id,
        sourceId: source.id,
        reliability: cfg.observe.reliabilityExternal,
        judge: 'pending_deep',
        status: 'pending_judge',
        raw: true,
        untrusted: true,
        observationKey: dedupe,
      };
      observedKeys.add(dedupe);
      // 外部观察挂在自己的伪环境下，避免混进任何环境的画像与注入块
      pushObserved(`external:${source.id}`, rec);
      const day = ensureObserveDay(at);
      day.count = Number(day.count || 0) + 1;
      appendJsonl(files.records, rec);
      writeProfiles();
      return true;
    } catch (e) {
      safeLog(`addExternalObservation 失败（已忽略）：${String(e?.message ?? e)}`);
      return false;
    }
  }

  function pushRecord(key, rec) {
    if (!key) return;
    let list = recordsByKey.get(key);
    if (!list) { list = []; recordsByKey.set(key, list); }
    list.push(rec);
    list.sort((a, b) => Number(a.at || 0) - Number(b.at || 0));
    while (list.length > cfg.perEnvRecordsMax) list.shift();
  }

  // ── 上下文窗口 ────────────────────────────────────────────────────────────
  function normalizeBefore(list, mainText) {
    const arr = (Array.isArray(list) ? list : []).map(normalizeContextItem).filter(Boolean);
    // 桥接在 causalSpoke 里取 recentMessages：她自己刚发的那条可能已经在里面，去掉
    while (arr.length) {
      const last = arr[arr.length - 1];
      if (last.isSelf && (last.text === clip(mainText, 120) || String(mainText || '').startsWith(last.text))) arr.pop();
      else break;
    }
    return arr.slice(-cfg.beforeContextMax);
  }

  function findOpenRecord(key) {
    let best = null;
    for (const r of pending.values()) {
      if (String(r.env?.key || '') !== String(key || '')) continue;
      if (!best || Number(r.at) > Number(best.at)) best = r;
    }
    return best;
  }

  // ── 判定 + 落盘 ───────────────────────────────────────────────────────────
  function finalizeRecord(record, { reason = '', signal = '', forcedOutcome = null } = {}) {
    if (!record || record.status === 'finalized') return null;
    const at = Number(record.at || 0) || now();
    // judgeOutcome 产出「反馈」；落盘统一成 v0.7 outcome{goalReached, feedback, cost}
    const judgedAt = now();
    const feedback = forcedOutcome
      ? (forcedOutcome.feedback || forcedOutcome)
      : judgeOutcome(record, {
        signal: signal || record.signal || '',
        judgeWindowMs: cfg.judgeWindowMs,
        activityBaseline: cfg.activityBaseline,
        structuredOutcome: record.structuredOutcome || null,
      });
    const goal = forcedOutcome && 'goalReached' in forcedOutcome
      ? forcedOutcome.goalReached
      : (record.structuredOutcome && 'goalReached' in record.structuredOutcome ? record.structuredOutcome.goalReached : undefined);
    const outcome = makeOutcome(feedback, (record.structuredOutcome && record.structuredOutcome.cost) || record.cost || {}, goal);
    const finalRec = {
      ...record,
      status: 'finalized',
      judgeReason: String(reason || 'window'),
      judgedAt,
      // review v0.7 P1-3：保留期统一按 updatedAt（= 最后一次更新），loader 与 prune 同口径
      updatedAt: Number(record.updatedAt) || judgedAt,
      outcome,
      schema: { status: 'pending', text: '', updatedAt: judgedAt },  // P1 归纳「类似情境可以怎么试」
    };
    if (signal) finalRec.signal = String(signal);
    // 因果核心的原始 outcome（只做追溯用，不覆盖经验判定）
    if (record.signal && !finalRec.signal) finalRec.signal = String(record.signal);
    pushRecord(String(finalRec.env?.key || ''), finalRec);
    pending.delete(String(finalRec.id));
    recordDirty = true;
    finalizedSinceProfile += 1;
    appendJsonl(files.records, finalRec);
    trackProfileOf(finalRec);
    return finalRec;
  }

  /** 每判一条就增量更新画像（避免全量重算）。 */
  function trackProfileOf(rec) {
    const key = String(rec.env?.key || '');
    if (!key) return;
    const p = profiles.get(key) || EMPTY_PROFILE(key);
    profiles.set(key, p);
    const o = feedbackOf(rec) || {};
    p.updatedAt = now();
    p.totals = p.totals || { n: 0, direct: 0, positive: 0, negative: 0 };
    p.totals.n += 1;
    if (o.direct) p.totals.direct += 1;
    if (Number(o.valence) > 0) p.totals.positive += 1;
    if (Number(o.valence) < 0) p.totals.negative += 1;
    p.lastJudgment = { at: Number(rec.at || 0), type: String(o.type || ''), valence: Number(o.valence) || 0, judge: String(o.judge || ''), actionType: actionTypeOf(rec) };
    for (const e of Array.isArray(o.evidence) ? o.evidence : []) {
      const uid = String(e?.personId || '');
      if (!uid) continue;
      // direct 都算「谁在接她」；正向另外计在 totals（review P0-4：direct≠valence）
      if (o.direct) p.responders[uid] = Number(p.responders[uid] || 0) + 1;
      if (e.name && uid) p.responderNames[uid] = sanitizeName(e.name);
    }
  }

  /** 检查所有 pending：窗口满 / 到点 → 判定。 */
  function finalizeDue() {
    if (!enabled) return 0;
    ensureLoaded();
    const t = now();
    let n = 0;
    for (const r of [...pending.values()]) {
      const afterCount = Array.isArray(r.context?.after) ? r.context.after.length : 0;
      const age = t - Number(r.at || 0);
      if (afterCount >= cfg.afterContextMax || age >= cfg.judgeWindowMs) {
        finalizeRecord(r, { reason: afterCount >= cfg.afterContextMax ? 'window_full' : 'timeout' });
        n += 1;
      }
    }
    if (finalizedSinceProfile >= cfg.profileRefreshEvery) {
      finalizedSinceProfile = 0;
      updateSceneProfiles();
    }
    maybeMaintain();
    return n;
  }

  function maybeMaintain() {
    const t = now();
    if (t - lastMaintainAt < 6 * 3600 * 1000) return;
    updateSceneProfiles();
  }

  /** records 压缩：保留期 + 单会话上限；同 id 只留最终态。 */
  function compactRecords() {
    if (!recordDirty) return;
    recordDirty = false;
    const t = now();
    const since = t - cfg.retentionDays * 86400 * 1000;
    const out = [];
    for (const key of [...recordsByKey.keys()]) {
      const list = recordsByKey.get(key) || [];
      // review v0.7 P1-3：压缩也统一按 updatedAt 保留期（否则「更新过但创建很久」的记录会被 compact 清掉）
      const keep = list.filter((r) => retentionAt(r) >= since).slice(-cfg.perEnvRecordsMax);
      if (keep.length) recordsByKey.set(key, keep);
      else recordsByKey.delete(key);
      out.push(...keep);
    }
    // 还没判完的 open 记录也要保留（否则压缩会把「等窗口」的上下文弄丢）
    out.push(...pending.values());
    // v0.5：观察样本也要写回（保留期/单会话上限）
    for (const key of [...observedByKey.keys()]) {
      const list = observedByKey.get(key) || [];
      const keepObs = list.filter((r) => retentionAt(r) >= since).slice(-cfg.observe.perEnvMax);
      if (keepObs.length) observedByKey.set(key, keepObs);
      else observedByKey.delete(key);
      out.push(...keepObs);
    }
    // v0.7：skill/culture 也是 append-only 版本流，压缩时同 id 只留最新态
    out.push(...skills.values());
    out.push(...culture.values());
    out.sort((a, b) => Number(a.at || 0) - Number(b.at || 0));
    enqueue(async () => {
      if (!ensureDir()) return;
      const tmp = `${files.records}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, out.map((r) => `${JSON.stringify(r)}\n`).join(''), { encoding: 'utf8', mode: 0o600 });
      await fs.promises.rename(tmp, files.records);
    });
  }

  /** preview 压缩：只留最近 previewMaxRows 行。 */
  /**
   * preview 压缩（review-bugs P2 / safety P2-3：旧实现同步读盘早于 append 落盘，会丢掉最新行）。
   * 现在压缩任务排进同一条写队列：append 先执行、压缩后执行，读到的永远是最新文件。
   */
  function compactPreview() {
    if (previewRows <= cfg.previewMaxRows) return;
    enqueue(async () => {
      if (!ensureDir()) return;
      const rows = readLines(files.preview);
      if (rows.length <= cfg.previewMaxRows) { previewRows = rows.length; return; }
      const keep = rows.slice(-cfg.previewMaxRows);
      const tmp = `${files.preview}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, keep.map((l) => `${l}\n`).join(''), { encoding: 'utf8', mode: 0o600 });
      await fs.promises.rename(tmp, files.preview);
      try { fs.chmodSync(files.preview, 0o600); } catch {}
      previewRows = keep.length;
    });
  }

  // ── 公开：采集（输入侧）────────────────────────────────────────────────────
  /**
   * 记一条「她做了一件事」的原始观察。异步、永不抛。
   * @param {object} args
   * @param {object} args.env    {key, platform, personId, topicTags}
   * @param {object} args.source   {kind:'chat'|'search'|'video'|'image'|'tool'|'action', ref}
   * @param {string} args.situation 当时的情境（一条在她之前发生的事）
   * @param {object} args.action   {actor:'self'|'other', what, kind:'speak'|'act'|'move'|'interact', isQ}
   * @param {object} args.context  {before:[{at,personId,name,text,isSelf,atHer}]}
   * @returns {Promise<{ok:boolean,id?:string}>}
   */
  async function observeExperience(args = {}) {
    try {
      if (!enabled) return { ok: false };
      const env = normalizeEnvDescriptor(args.env || {});
      const key = env.key;
      if (!key || !envAllowed(cfg, key)) return { ok: false };
      // review-hardcode P2-2 / safety P1-2：先载入 profiles，再判 per-env killSwitch（冷启动首个调用也要生效）
      ensureLoaded();
      if (envKilled(cfg, key, profiles.get(key))) return { ok: false };
      finalizeDue();
      const actionType = String(args.action?.type || args.action?.kind || 'speak');
      const rawSteps = Array.isArray(args.action?.steps) ? args.action.steps : [];
      const steps = (rawSteps.length ? rawSteps : [{ type: actionType, what: args.action?.what }])
        .slice(0, 20)
        .map((st) => ({ type: String(st?.type || actionType), what: clip(st?.what, 160) }))
        .filter((st) => st.what || st.type !== 'speak');
      const mainText = String(steps[0]?.what || '');
      // 「动作」至少要有一个步骤（空 speak 不算一次动作）
      if (!steps.length || (!mainText && actionType === 'speak')) return { ok: false };
      const isQuestion = Boolean(args.action?.isQuestion)
        || /[？?]/.test(mainText)
        || steps.some((st) => /[？?]/.test(st.what));
      const at = Number(args.at) || now();
      // 同一动作重复上报（adapter 每批只该发一次）去重
      for (const old of pending.values()) {
        if (envKeyOf(old) !== key) continue;
        if (actionTextOf(old) === mainText && actionTypeOf(old) === actionType && Math.abs(Number(old.at || 0) - at) <= 5 * 1000) {
          return { ok: true, id: old.id, deduped: true };
        }
      }
      // review-bugs P0-3：同环境旧 open 会和新记录抢「最新」，必须先把旧的结掉：
      //   · 已经收到反馈的 → 按现有窗口判（不浪费）
      //   · 还没反馈的 → 标 ambiguous（中性、低置信），不算「没做到」
      for (const old of [...pending.values()]) {
        if (envKeyOf(old) !== key) continue;
        const hasAfter = Array.isArray(old.context?.after) && old.context.after.length > 0;
        if (hasAfter) finalizeRecord(old, { reason: 'superseded' });
        else {
          finalizeRecord(old, {
            reason: 'superseded_ambiguous',
            forcedOutcome: makeOutcome({ direct: false, valence: 0, type: 'ambiguous', evidence: [], confidence: 0.25, judge: 'pending_deep' }, {}, null),
          });
        }
      }
      const record = {
        id: makeId(at),
        kind: 'self',
        experienceType: 'episodic',       // v0.7：事件经验（本次情境→做法→结果）
        skillId: args.skillId ? String(args.skillId) : '',   // 可选：这次动作属于哪个程序技能（用于成功率）
        v: EXPERIENCE_VERSION,
        at,
        env: {
          ...env,
          topicTags: extractTopicTags(args.situation || mainText),
        },
        situation: clip(args.situation || '', 160),
        action: {
          actor: args.action?.actor === 'other' ? 'other' : 'self',
          type: actionType,
          steps,
          isQuestion,
        },
        context: { before: normalizeBefore(args.context?.before, mainText), after: [] },
        outcome: { goalReached: null, feedback: null, cost: {} },
        schema: { status: 'pending', text: '', updatedAt: at },
        // 环境活跃度（adapter 提供；空窗口判「被无视」还是「冷场」的基线）
        activity: { lastHourCount: Number.isFinite(Number(args.activity?.lastHourCount)) ? Number(args.activity.lastHourCount) : null },
        source: { kind: String(args.source?.kind || 'unknown'), ref: clip(args.source?.ref || '', 80) },
        status: 'open',
        raw: true,
      };
      pending.set(record.id, record);
      appendJsonl(files.records, record);
      if (pending.size > 800) {
        const oldest = [...pending.values()].sort((a, b) => Number(a.at) - Number(b.at))[0];
        if (oldest) finalizeRecord(oldest, { reason: 'pending_cap' });
      }
      return { ok: true, id: record.id };
    } catch (e) {
      safeLog(`observe 失败（已忽略）：${String(e?.message ?? e)}`);
      return { ok: false };
    }
  }

  // ── 公开：结算（结算侧）────────────────────────────────────────────────────
  /**
   * 把「之后发生的事」交给经验核心（v0.2）：
   *   · 每条入站消息 = 上下文窗口 after 里的一条反应（含发送者/时间/是否 @/引用她/是否直接对她说）；
   *   · 因果核心结算出的 outcome 只作原始信号（signal），用于辅助/追溯，不直接当结论；
   *   · 窗口满 8 条或 45 分钟到点 → judgeOutcome() 判定落盘。
   * 异步、永不抛。
   * @param {object} args {id?, env: {key}, outcome?:string, reaction?:{text,personId,name,at,atHer,direct,quoteTargetIsSelf}}
   */
  async function noteExperienceOutcome(args = {}) {
    try {
      if (!enabled) return { ok: false };
      const key = envKeyOf(args.env) || String(args.key || '');
      if (!key || !envAllowed(cfg, key)) return { ok: false };
      ensureLoaded();
      if (envKilled(cfg, key, profiles.get(key))) return { ok: false };
      finalizeDue();
      // review-bugs P0-3：桥接把 observeExperience 返回的 recordId 一路传下来；
      // 没有 id（旧调用/重启后）才回落到「本会话最新 open」。
      const explicitId = args.recordId || args.id;
      let record = explicitId ? pending.get(String(explicitId)) : null;
      // 明确给了 id 但那条已结案 → 不能回落去抢别人的窗口（多动作错配的根因）
      if (explicitId && !record) return { ok: false, closed: true, staleId: true };
      if (!record) record = findOpenRecord(key);
      if (!record) return { ok: false, closed: true };
      // 45 分钟封口：超窗消息不计入判定，先把记录按现有窗口判掉
      if (now() - Number(record.at || 0) > cfg.judgeWindowMs) {
        finalizeRecord(record, { reason: 'timeout' });
        return { ok: true, id: record.id, closed: true };
      }
      const adapterSignal = args.signal || args.outcome;
      applyAdapterSignal(record, adapterSignal);
      const reaction = normalizeContextItem(args.reaction || { at: args.at, text: args.text, personId: args.personId });
      if (reaction && !reaction.isSelf) {
        const after = Array.isArray(record.context?.after) ? record.context.after : (record.context.after = []);
        const dup = after.some((x) => Number(x.at) === Number(reaction.at) && String(x.text || '') === String(reaction.text || ''));
        // 只收窗口内到达的消息（review P0-3：超窗消息不能再进 after）
        if (!dup && after.length < cfg.afterContextMax
            && Number(reaction.at || 0) <= Number(record.at || 0) + cfg.judgeWindowMs) {
          after.push(reaction);
        }
      }
      // 被识破是明确结论：不用等窗口满，立刻判（负面信息越早留下越好）
      if (adapterSignal === 'called_out' && record.status !== 'finalized') {
        finalizeRecord(record, { reason: 'called_out', signal: 'called_out' });
      }
      finalizeDue();
      return { ok: true, id: record.id };
    } catch (e) {
      safeLog(`noteOutcome 失败（已忽略）：${String(e?.message ?? e)}`);
      return { ok: false };
    }
  }

  /** adapter 的原始结果信号（如 reply/none/called_out），只做追溯与辅助，不覆盖经验判定。 */
  function applyAdapterSignal(record, signal) {
    if (!record || !signal) return;
    record.signal = String(signal);
  }

  /** 一条记录「最后一次更新时间」（保留期统一口径；review v0.7 P1-3）。 */
  function retentionAt(r) {
    return Number(r?.updatedAt || r?.judgedAt || r?.at || 0);
  }

  /**
   * v0.7 P1-2：adapter 直接给结构化动作结果（身体/机器人动作没有聊天上下文）。
   * 一次调用 = 这条动作记录结束：优先用 adapter 给的 goalReached/feedback/cost/signals 落盘，
   * 不走聊天启发式；若该动作属于某个 skill，同时更新该 skill 的成功率与证据引用。
   * @param {object} args {recordId?, env, goalReached, feedback?{direct,valence,type,evidence,confidence}, cost?, signals?, skillId?, at?}
   */
  async function noteActionOutcome(args = {}) {
    try {
      if (!enabled) return { ok: false };
      const key = envKeyOf(args.env) || '';
      if (key && !envAllowed(cfg, key)) return { ok: false };
      ensureLoaded();
      if (key && envKilled(cfg, key, profiles.get(key))) return { ok: false };
      const explicitId = args.recordId || args.id;
      let record = explicitId ? pending.get(String(explicitId)) : null;
      if (explicitId && !record) return { ok: false, closed: true, staleId: true };
      if (!record && key) record = findOpenRecord(key);
      if (!record) return { ok: false, closed: true };
      const goal = args.goalReached === true ? true : args.goalReached === false ? false : null;
      const fb = args.feedback && typeof args.feedback === 'object'
        ? {
          direct: args.feedback.direct !== false,
          valence: Number(args.feedback.valence) > 0 ? 1 : Number(args.feedback.valence) < 0 ? -1 : (goal === true ? 1 : goal === false ? -1 : 0),
          type: String(args.feedback.type || (goal === true ? 'engaged' : goal === false ? 'dismissed' : 'ambient')),
          evidence: Array.isArray(args.feedback.evidence) ? args.feedback.evidence.slice(0, 2) : [],
          confidence: Number.isFinite(Number(args.feedback.confidence)) ? Number(args.feedback.confidence) : 0.9,
          judge: 'adapter',
        }
        : null;
      const structured = {
        goalReached: goal,
        feedback: fb,
        cost: args.cost && typeof args.cost === 'object' ? args.cost : {},
        signals: Array.isArray(args.signals) ? args.signals.slice(0, 10) : [],
      };
      record.structuredOutcome = structured;
      if (structured.signals.length) record.signals = structured.signals;
      // adapter 只给 goalReached 时，也要落一份「结构化反馈」（judge:'adapter'，不走聊天启发式）
      const feedback = fb || {
        direct: goal !== null,
        valence: goal === true ? 1 : goal === false ? -1 : 0,
        type: goal === true ? 'engaged' : goal === false ? 'dismissed' : 'ambient',
        evidence: [],
        confidence: 0.9,
        judge: 'adapter',
      };
      const forced = makeOutcome(feedback, structured.cost, goal);
      finalizeRecord(record, { reason: 'adapter_action', forcedOutcome: forced });
      // skill 成功率：亲身尝试的结果直接回流
      const skillId = String(args.skillId || record.skillId || '');
      if (skillId) updateSkillFromOutcome(skillId, record.id, goal);
      return { ok: true, id: record.id, goalReached: goal };
    } catch (e) {
      safeLog(`noteActionOutcome 失败（已忽略）：${String(e?.message ?? e)}`);
      return { ok: false };
    }
  }

  /** 用一次亲身结果更新 skill 的成功率（attempts/successes 计数，successRate=成功率）。 */
  function updateSkillFromOutcome(skillId, recordId, goal) {
    const sk = skills.get(String(skillId));
    if (!sk) return false;
    const attempts = Number(sk.attempts || 0) + 1;
    const successes = Number(sk.successes || 0) + (goal === true ? 1 : 0);
    const updated = {
      ...sk,
      attempts,
      successes,
      successRate: attempts ? Math.round((successes / attempts) * 100) / 100 : null,
      updatedAt: now(),
      evidenceRefs: [...new Set([...(sk.evidenceRefs || []), String(recordId)])].slice(-50),
    };
    skills.set(String(skillId), updated);
    appendJsonl(files.records, updated);
    return true;
  }

  // ── v0.7：程序技能（skill）与环境文化（culture）────────────────────────────
  function skillId(env, name) {
    return `sk_${shortHash(`${envKeyOf(env)}|${String(name || '')}`)}`;
  }

  /**
   * 记/更新一条程序技能（可复用步骤序列）。只作「参考」，不直接执行；
   * 物理世界动作不可逆 → 身体 adapter 必须按身份层 capability 分级门控。
   * @param {object} args {env, name, goal, preconditions[], steps[], successRate?, evidenceRefs?, reliability?}
   */
  async function noteSkill(args = {}) {
    try {
      if (!enabled || !cfg.skills.enabled) return { ok: false };
      const env = normalizeEnvDescriptor(args.env || {});
      const name = clipRaw(args.name, 60);
      if (!name || !envAllowed(cfg, env.key)) return { ok: false };
      ensureLoaded();
      if (envKilled(cfg, env.key, profiles.get(env.key))) return { ok: false };
      const id = String(args.id || skillId(env, name));
      const steps = (Array.isArray(args.steps) ? args.steps : [])
        .slice(0, 20)
        .map((st) => (typeof st === 'string'
          ? { type: 'act', what: scrubSensitive(st, 80) }
          : { type: String(st?.type || 'act'), what: scrubSensitive(st?.what || st?.text || '', 80) }))
        .filter((st) => st.what);
      if (!steps.length) return { ok: false };
      const prev = skills.get(id);
      const evidenceRefs = [...new Set([...(prev?.evidenceRefs || []), ...(Array.isArray(args.evidenceRefs) ? args.evidenceRefs : [])])].slice(-50);
      const successRate = (args.successRate !== null && args.successRate !== undefined && Number.isFinite(Number(args.successRate)))
        ? Math.max(0, Math.min(1, Number(args.successRate)))
        : (prev?.successRate ?? null);
      const skill = {
        id,
        kind: 'skill',
        experienceType: 'skill',
        v: EXPERIENCE_VERSION,
        at: Number(prev?.at || args.at || now()),
        updatedAt: Number(args.updatedAt) || now(),
        env: { key: env.key, platform: env.platform, visibility: env.visibility, place: env.place, people: env.people, objects: env.objects, bodyState: env.bodyState, topicTags: env.topicTags },
        name,
        goal: clip(args.goal || '', 120),
        preconditions: Array.isArray(args.preconditions) ? args.preconditions.slice(0, 10).map((x) => scrubSensitive(x, 60)) : (prev?.preconditions || []),
        steps,
        successRate,
        attempts: Number(prev?.attempts || 0),
        successes: Number(prev?.successes || 0),
        evidenceRefs,
        reliability: Number.isFinite(Number(args.reliability)) ? Math.max(0, Math.min(1, Number(args.reliability))) : (prev?.reliability ?? 0.4),
        schema: { status: 'pending', text: '', updatedAt: now() },
        status: String(args.status || prev?.status || 'active'),
        untrusted: Boolean(args.untrusted ?? prev?.untrusted ?? false),
      };
      skills.set(id, skill);
      appendJsonl(files.records, skill);
      if (skills.size > cfg.skills.max) pruneSkills(now(), true);
      return { ok: true, id };
    } catch (e) {
      safeLog(`noteSkill 失败（已忽略）：${String(e?.message ?? e)}`);
      return { ok: false };
    }
  }

  /**
   * 记/更新一条环境文化（环境级聚合，不引个人原话）。
   * dimension: language|topic|attitude|ritual|address
   */
  async function noteCulture(args = {}) {
    try {
      if (!enabled || !cfg.culture.enabled) return { ok: false };
      const env = normalizeEnvDescriptor(args.env || {});
      const dimension = String(args.dimension || '');
      if (!env.key || !['language', 'topic', 'attitude', 'ritual', 'address'].includes(dimension)) return { ok: false };
      const description = scrubSensitive(args.description || '', 120);
      if (!description) return { ok: false };
      if (!envAllowed(cfg, env.key)) return { ok: false };
      ensureLoaded();
      if (envKilled(cfg, env.key, profiles.get(env.key))) return { ok: false };
      const prevalence = args.prevalence && typeof args.prevalence === 'object' ? args.prevalence : {};
      const people = Math.max(0, Number(prevalence.people) || 0);
      const count = Math.max(0, Number(prevalence.count) || 0);
      const days = Math.max(0, Number(prevalence.days) || 0);
      const id = String(args.id || `cul_${shortHash(`${env.key}|${dimension}|${clipRaw(args.subject || description, 40)}`)}`);
      const prev = culture.get(id);
      const confidence = Number.isFinite(Number(args.confidence))
        ? Math.max(0, Math.min(1, Number(args.confidence)))
        : Math.min(0.6, 0.2 + 0.1 * people);
      const row = {
        id,
        kind: 'culture',
        experienceType: 'culture',
        v: EXPERIENCE_VERSION,
        at: Number(prev?.at || args.at || now()),
        updatedAt: Number(args.updatedAt) || now(),
        env: { key: env.key, platform: env.platform, visibility: env.visibility, place: env.place, topicTags: env.topicTags },
        dimension,
        description,
        subject: clipRaw(args.subject || description, 40),
        prevalence: { people, count, days },
        confidence,
        weight: cfg.culture.weight,
        evidenceRefs: [...new Set([...(prev?.evidenceRefs || []), ...(Array.isArray(args.evidenceRefs) ? args.evidenceRefs : [])])].slice(-50),
        status: String(args.status || prev?.status || 'candidate'),
        pendingDeep: true,
      };
      culture.set(id, row);
      appendJsonl(files.records, row);
      if (culture.size > cfg.culture.max) pruneCulture(now(), true);
      return { ok: true, id };
    } catch (e) {
      safeLog(`noteCulture 失败（已忽略）：${String(e?.message ?? e)}`);
      return { ok: false };
    }
  }

    /**
   * 环境匹配分（review v0.7 P1-1）：
   *   默认**只取同一个 env.key**；跨环境检索只在 config experience.allowCrossEnv=true 时才允许，
   *   且跨环境也只认同 platform+place（不会把环境 A 的文化带进环境 B）。
   */
  function envMatchScore(itemEnv, env) {
    if (!itemEnv || !itemEnv.key || !env || !env.key) return 0;
    if (itemEnv.key === env.key) return 2;
    if (!cfg.allowCrossEnv) return 0;
    if (itemEnv.place && itemEnv.place === env.place && itemEnv.platform === env.platform) return 1;
    return 0;
  }

  /** 相关技能：默认只认同 env.key（跨环境需 allowCrossEnv）；按成功率/新鲜度排序（只作参考）。 */
  function relevantSkills(env, limit = 2) {
    const list = [...skills.values()].filter((sk) => sk && sk.status !== 'retired');
    const scored = list.map((sk) => {
      const base = envMatchScore(sk.env, env);
      if (!base) return null;
      return { sk, score: base + Number(sk.successRate || 0) * 0.5 };
    }).filter(Boolean);
    scored.sort((a, b) => b.score - a.score || Number(b.sk.updatedAt || 0) - Number(a.sk.updatedAt || 0));
    return scored.slice(0, limit).map((x) => x.sk);
  }

  /** 相关环境文化：默认只认同 env.key（跨环境需 allowCrossEnv）；按 prevalence/confidence 排序。 */
  function relevantCulture(env, limit = 2) {
    const list = [...culture.values()].filter((c) => c && c.status !== 'decayed');
    const scored = list.map((c) => {
      const base = envMatchScore(c.env, env);
      if (!base) return null;
      return { c, score: base + Number(c.confidence || 0) + Math.min(0.5, Number(c.prevalence?.people || 0) / 20) };
    }).filter(Boolean);
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((x) => x.c);
  }

  /**
   * v0.6 环境文化候选：从观察样本/事件经验做确定性聚合（P0 无模型；P1 深判再确认）。
   * 门槛：≥minPeople 个不同的人、≥minCount 次、跨 ≥minDays 天；反向文化（反复被纠正/被无视）也记。
   * 只存环境级聚合 + 模板描述，不引任何个人原话。
   */
  function deriveCultureCandidates({ at = now(), env: onlyEnv = '' } = {}) {
    let added = 0;
    const evidenceSince = at - cfg.culture.refreshDays * 2 * 86400 * 1000;
    for (const [envKey, listAll] of observedByKey) {
      // 外部素材（pseudo-env 'external:*'）不是「她在的环境」，不产环境文化
      if (String(envKey).startsWith('external:')) continue;
      if (onlyEnv && String(envKey) !== String(onlyEnv)) continue;
      const list = (Array.isArray(listAll) ? listAll : []).filter((o) => Number(o.at || 0) >= evidenceSince);
      if (!list.length) continue;
      // 按「天」去重后的参与者/次数（观察样本本身已去重）
      const byDim = { attitude: [], language: [], topic: [], address: [] };
      const peopleSet = new Set();
      const daySet = new Set();
      const tags = new Map();
      const addressWords = new Map();
            // 称呼维度词表来自 config（culture.addressWords），不在代码里写死中文称呼列表；P1 可换 adapter 提供
      const ADDRESS_WORDS = Array.isArray(cfg.culture.addressWords) ? cfg.culture.addressWords : [];
      const bumpAddress = (w, pid, day) => {
        if (!addressWords.has(w)) addressWords.set(w, { count: 0, people: new Set(), days: new Set() });
        const rec = addressWords.get(w);
        rec.count += 1;
        if (pid) rec.people.add(pid);
        rec.days.add(day);
      };
      for (const o of list) {
        const atMs = Number(o.at || 0);
        if (!atMs) continue;
        const day = localDayKey(atMs);
        const pid = String(o.other?.personId || o.other?.name || '');
        if (pid) peopleSet.add(pid);
        daySet.add(day);
        const result = String(o.observation?.result || '');
        const what = String(o.observation?.what || '');
        if (result === 'corrected' || result === 'ignored' || result === 'cold') byDim.attitude.push(o);
        if (compactText(what).length > 0 && compactText(what).length <= 12) byDim.language.push(o);
        for (const tag of Array.isArray(o.env?.topicTags) ? o.env.topicTags : []) tags.set(tag, (tags.get(tag) || 0) + 1);
        for (const w of ADDRESS_WORDS) {
          if (w && what.includes(w)) bumpAddress(w, pid, day);
        }
      }
      const people = peopleSet.size;
      const count = list.length;
      const days = daySet.size;
      const meets = people >= cfg.culture.minPeople && count >= cfg.culture.minCount && days >= cfg.culture.minDays;
      if (!meets) continue;
      const envDesc = normalizeEnvDescriptor({ key: envKey, platform: list[0]?.env?.platform || 'unknown', visibility: list[0]?.env?.visibility || 'public' });
      const evidenceRefs = list.slice(-5).map((o) => o.id);
      const prevalence = { people, count, days };
      const push = (dimension, subject, description) => {
        const id = `cul_${shortHash(`${envKey}|${dimension}|${subject}`)}`;
        const prev = culture.get(id);
        culture.set(id, {
          id, kind: 'culture', experienceType: 'culture', v: EXPERIENCE_VERSION,
          at: Number(prev?.at || at), updatedAt: at,
          env: { key: envDesc.key, platform: envDesc.platform, visibility: envDesc.visibility, place: envDesc.place, topicTags: [...tags.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([t]) => t) },
          dimension, description: scrubSensitive(description, 120), subject,
          prevalence: { ...prevalence },
          confidence: Number(prev?.confidence || 0) * 0 + Math.min(0.5, 0.2 + people * 0.03),
          weight: cfg.culture.weight, evidenceRefs, status: 'candidate', pendingDeep: true,
        });
        appendJsonl(files.records, culture.get(id));
        added += 1;
      };
      const negRatio = byDim.attitude.length / Math.max(1, count);
      if (negRatio >= 0.5 && byDim.attitude.length >= cfg.culture.minCount) {
        push('attitude', 'negative-feedback', '这类互动里，被纠正或被忽视的情况偏多（反向文化）');
      }
      const topTag = [...tags.entries()].sort((a, b) => b[1] - a[1])[0];
      if (topTag && topTag[1] >= cfg.culture.minCount) {
        push('topic', `topic:${topTag[0]}`, `话题常集中在「${clipRaw(topTag[0], 16)}」附近`);
      }
      if (byDim.language.length / Math.max(1, count) >= 0.6) {
        push('language', 'short-phrases', '这里常用简短表达/短句');
      }
      for (const [w, rec] of addressWords) {
        if (rec.count >= cfg.culture.minCount && rec.people.size >= cfg.culture.minPeople && rec.days.size >= cfg.culture.minDays) {
          push('address', `address:${w}`, `这里常用「${w}」这类称呼`);
        }
      }
    }
    return { ok: true, added };
  }

  /** 周期刷新：每周一次；掉出阈值的文化候选降级/衰减（不删除，留审计）。 */
  function refreshCulture({ at = now() } = {}) {
    if (!enabled || !cfg.culture.enabled) return { ok: false, refreshed: 0 };
    if (lastCultureRefreshAt && at - lastCultureRefreshAt < cfg.culture.refreshDays * 86400 * 1000) return { ok: true, refreshed: 0 };
    lastCultureRefreshAt = at;
    const r = deriveCultureCandidates({ at });
    // 衰减：超过两倍刷新周期没有更新、且不在候选里的旧文化
    for (const [id, c] of [...culture]) {
      if (at - Number(c.updatedAt || 0) > cfg.culture.refreshDays * 2 * 86400 * 1000) {
        const decayed = { ...c, confidence: Number((Number(c.confidence || 0) * cfg.culture.decayConfidence).toFixed(3)), status: 'decayed', updatedAt: at };
        culture.set(id, decayed);
        appendJsonl(files.records, decayed);
      }
    }
    return { ok: true, refreshed: r.added };
  }

  /** skills/culture 保留期/上限压缩。 */
  function pruneSkills(t = now(), rewrite = false) {
    const since = t - cfg.skills.retentionDays * 86400 * 1000;
    let changed = false;
    for (const [id, sk] of [...skills]) {
      if (Number(sk.updatedAt || sk.at || 0) < since) { skills.delete(id); changed = true; }
    }
    if (skills.size > cfg.skills.max) {
      const keep = [...skills.values()].sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0)).slice(0, cfg.skills.max);
      skills.clear();
      for (const sk of keep) skills.set(sk.id, sk);
      changed = true;
    }
    if (changed || rewrite) { recordDirty = true; if (rewrite) compactRecords(); }
  }

  function pruneCulture(t = now(), rewrite = false) {
    const since = t - cfg.culture.retentionDays * 86400 * 1000;
    let changed = false;
    for (const [id, c] of [...culture]) {
      if (Number(c.updatedAt || c.at || 0) < since) { culture.delete(id); changed = true; }
    }
    if (culture.size > cfg.culture.max) {
      const keep = [...culture.values()].sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0)).slice(0, cfg.culture.max);
      culture.clear();
      for (const c of keep) culture.set(c.id, c);
      changed = true;
    }
    if (changed || rewrite) { recordDirty = true; if (rewrite) compactRecords(); }
  }

  // ── 公开：画像（T2）────────────────────────────────────────────────────────
  /**
   * 每会话聚合：谁接她、无人应率、有效接法、话题 Top。
   * 同时做保留期 / 单会话上限压缩（设计硬要求 60 天 / 500 条）。
   */
  async function updateSceneProfiles({ at } = {}) {
    let began = false;
    try {
      if (!enabled) return { ok: false, profiles: 0 };
      // 防重入：finalizeDue 里每 N 条会顺手刷新一次画像，和外部调用叠在一起会无限递归
      if (maintaining) return { ok: true, profiles: profiles.size, skipped: true };
      maintaining = true;
      began = true;
      ensureLoaded();
      finalizeDue();
      const t = Number(at) || now();
      const since = t - cfg.profileWindowDays * 86400 * 1000;
      for (const [key, list] of recordsByKey) {
        const p = profiles.get(key) || EMPTY_PROFILE(key);
        const recent = list.filter((r) => Number(r.at || 0) >= since);
        const totals = { n: recent.length, direct: 0, positive: 0, negative: 0 };
        const who = {};
        const names = {};
        const topic = {};
        const approaches = [];
        for (const r of recent) {
          const o = feedbackOf(r) || {};
          if (o.direct) totals.direct += 1;
          if (Number(o.valence) > 0) totals.positive += 1;
          if (Number(o.valence) < 0) totals.negative += 1;
          for (const tag of Array.isArray(r.env?.topicTags) ? r.env.topicTags : []) topic[tag] = Number(topic[tag] || 0) + 1;
          for (const e of Array.isArray(o.evidence) ? o.evidence : []) {
            const uid = String(e?.personId || '');
            if (!uid) continue;
            if (e.name) names[uid] = sanitizeName(e.name);
            // direct 且有回应的人都算「谁在直接回应」；不再只看正向
            if (o.direct) who[uid] = Number(who[uid] || 0) + 1;
          }
          // 有效做法只存「形态」，不存参与者原话（review-safety P1-1：块内不回显原话）
          if (Number(o.valence) > 0) {
            const main = actionTextOf(r);
            const len = main.length;
            const isQ = Boolean(r.action?.isQuestion) || /[？?]/.test(main);
            approaches.push({
              at: Number(r.at || 0),
              len,
              style: len <= 12 ? 'short' : len <= 30 ? 'medium' : 'long',
              isQ,
              type: String(o.type || ''),
              actionType: actionTypeOf(r),
            });
          }
        }
        p.updatedAt = t;
        p.responders = who;
        p.responderNames = names;
        p.noFeedbackRate = totals.n ? Math.round(((totals.n - totals.direct) / totals.n) * 100) / 100 : 0;
        p.topicTop = Object.entries(topic).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k2, n]) => ({ tag: k2, n }));
        p.effectiveApproaches = approaches.slice(-5);
        p.totals = totals;
        profiles.set(key, p);
      }
      // v0.6/v0.7 环境文化：按环境周期刷新（每周），只存环境级聚合，不引个人原话
      try { refreshCulture({ at: t }); } catch (e) { safeLog(`culture refresh 失败（已忽略）：${String(e?.message ?? e)}`); }
      // 保留期压缩（records/lessons/素材/候选链接/skill/culture）+ preview 上限
      pruneRecords(t);
      pruneLessons(t);
      pruneSources(t);
      pruneLinks(t);
      pruneSkills(t);
      pruneCulture(t);
      if (recordDirty) compactRecords();
      compactPreview();
      writeProfiles();
      lastMaintainAt = t;
      return { ok: true, profiles: profiles.size };
    } catch (e) {
      safeLog(`updateProfiles 失败（已忽略）：${String(e?.message ?? e)}`);
      return { ok: false, profiles: 0 };
    } finally {
      if (began) maintaining = false;
    }
  }

  function pruneRecords(t) {
    const since = t - cfg.retentionDays * 86400 * 1000;
    let changed = false;
    for (const [key, list] of recordsByKey) {
      const keep = list.filter((r) => retentionAt(r) >= since).slice(-cfg.perEnvRecordsMax);
      if (keep.length !== list.length) { changed = true; recordsByKey.set(key, keep); }
    }
    for (const [key, list] of [...recordsByKey]) if (!list.length) recordsByKey.delete(key);
    // v0.5：观察样本的保留期/上限
    for (const [key, list] of [...observedByKey]) {
      const keepObs = list.filter((r) => retentionAt(r) >= since).slice(-cfg.observe.perEnvMax);
      if (keepObs.length !== list.length) changed = true;
      if (keepObs.length) observedByKey.set(key, keepObs);
      else observedByKey.delete(key);
    }
    if (changed) recordDirty = true;
    // 有新增/淘汰就重写一次（同 id 只留最终态 + 保留期 + 单会话上限）
    if (recordDirty) compactRecords();
  }

  function pruneLessons(t) {
    try {
      const since = t - cfg.retentionDays * 86400 * 1000;
      const rows = readLines(files.lessons);
      if (!rows.length) return;
      const keep = [];
      for (const line of rows) {
        try {
          const l = JSON.parse(line);
          if (!l || Number(l.at || 0) < since) continue;
          keep.push(JSON.stringify(l));
        } catch {}
      }
      if (keep.length !== rows.length) {
        enqueue(async () => {
          const tmp = `${files.lessons}.${process.pid}.tmp`;
          await fs.promises.writeFile(tmp, keep.join('\n') + (keep.length ? '\n' : ''), { encoding: 'utf8', mode: 0o600 });
          await fs.promises.rename(tmp, files.lessons);
        });
      }
    } catch {}
  }

  function writeProfiles() {
    const obj = { version: EXPERIENCE_VERSION, updatedAt: now(), profiles: {}, meta: { observeDay } };
    for (const [key, p] of profiles) obj.profiles[key] = p;
    writeJsonAtomic(files.profiles, obj);
  }

  // ── v0.4 公开：外部素材登记（只登记，不注入、不调模型）──────────────────
  /**
   * 登记一条外部素材（web 搜索 / bili_watch / 图片视频描述 / 文档读取 / 环境历史）。
   * 同一 URL/BV 只登记一次；异步、永不抛。
   * @param {object} args {kind:'search'|'video'|'image'|'doc'|'chat', origin:{url|bvid|path|key}, summary?, text?, topicTags?, reliability?}
   */
  async function observeSource(args = {}) {
    try {
      if (!enabled || !cfg.sources.enabled) return { ok: false };
      ensureLoaded();
      const kindRaw = String(args.kind || '').toLowerCase();
      // review-hardcode P2-3：不再把未知来源静默降级成 doc——保留合法自定义 kind（未来身体动作会新增来源），
      // 只对非法字符/空值兜底。
      const kind = /^[a-z][a-z0-9_-]{1,15}$/.test(kindRaw) ? kindRaw : (kindRaw ? 'doc' : 'doc');
      const at = Number(args.at) || now();
      const origin = normalizeSourceOrigin(args.origin || {});
      const originKey = sourceOriginKey(kind, origin, at);
      if (!originKey) return { ok: false };
      if (sources.has(originKey)) return { ok: true, id: sources.get(originKey).id, deduped: true };
      // review-safety P2-2：外部文本先做指令句/链接/号码脱敏，再截断（P0 不进 prompt，P1 也保持结构化）
      const summary = summarizeExternalText(scrubSensitive(args.summary || args.text || '', cfg.sources.summaryMaxChars * 2), cfg.sources.summaryMaxChars);
      if (!summary) return { ok: false };
      const given = Array.isArray(args.topicTags)
        ? args.topicTags.map((x) => scrubSensitive(x, 16)).filter(Boolean)
        : [];
      const topicTags = [...new Set([...given, ...extractSourceTags(`${given.join(' ')} ${summary}`.trim(), 6)])].slice(0, 8);
      const rel = Number(args.reliability);
      const record = {
        id: makeId(at),
        at,
        kind,
        origin,
        originKey,
        topicTags,
        summary,
        // 外部信息默认不可信：只当经验证据，哪怕「看起来权威」也不给高权重
        reliability: Number.isFinite(rel) ? Math.max(0, Math.min(1, rel)) : 0.3,
        usedBy: [],
        status: 'unused',
        untrusted: true,
      };
      sources.set(originKey, record);
      appendJsonl(files.sources, record);
      if (sources.size > cfg.sources.max) pruneSources(at, true);
      // v0.5：视频/搜索/文档里「某人怎么做 → 结果如何」抽成低权重观察样本（不调模型）
      try { await addExternalObservation(record); } catch {}
      return { ok: true, id: record.id };
    } catch (e) {
      safeLog(`observeSource 失败（已忽略）：${String(e?.message ?? e)}`);
      return { ok: false };
    }
  }

  /**
   * 候选链接（P0 只记候选，P1 再深判「这句是不是真的来自那条素材」）。
   * 她说话/做事时，若近期素材的 topicTags 与当前话题重叠 ≥ 阈值 → links.jsonl 记 pending。
   * @param {string} text 她说的/做的内容
   * @param {object|string} scene {key} 或会话 key
   */
  async function notePotentialUse(text, envArg) {
    try {
      if (!enabled || !cfg.sources.enabled) return { ok: false, links: 0 };
      const env = normalizeEnvDescriptor(envArg || {});
      const key = env.key;
      const what = String(text || '').trim();
      if (!key || !what) return { ok: false, links: 0 };
      ensureLoaded();
      const record = findOpenRecord(key) || latestRecordOf(key);
      if (!record) return { ok: false, links: 0 };
      const topicTags = Array.isArray(record.env?.topicTags) ? record.env.topicTags : [];
      const since = now() - cfg.sources.linkWindowHours * 3600 * 1000;
      const privateEnv = ['private', 'solo'].includes(String(env.visibility || ''));
      const cands = [];
      for (const s of sources.values()) {
        if (Number(s.at || 0) < since || s.status === 'stale') continue;
        // review-safety P2-1：私密来源只给同一个私密环境用；公开环境不引用私密素材（反之亦然）
        const origin = s.origin && typeof s.origin === 'object' ? s.origin : {};
        const originKey = String(origin.key || '');
        const originVisibility = String(origin.visibility || '');
        if (originKey) {
          const srcPrivate = originVisibility ? ['private', 'solo'].includes(originVisibility) : false;
          if (srcPrivate !== privateEnv) continue;
          if (srcPrivate && originKey !== key) continue;
        }
        const { score, matchedTags } = scoreSourceUse(s, what, topicTags);
        if (score >= cfg.sources.minScore) cands.push({ s, score, matchedTags });
      }
      cands.sort((a, b) => b.score - a.score);
      let added = 0;
      for (const c of cands.slice(0, 3)) {
        if (links.some((l) => l.recordId === record.id && l.sourceId === c.s.id)) continue;
        const row = {
          id: makeId(now()),
          at: now(),
          env: { key },
          recordId: record.id,
          sourceId: c.s.id,
          sourceKind: c.s.kind,
          sourceSummary: c.s.summary,
          score: c.score,
          matchedTags: c.matchedTags,
          status: 'pending',          // P0 一律 pending；P1 深判后 confirmed/rejected
          untrusted: true,
        };
        links.push(row);
        appendJsonl(files.links, row);
        added += 1;
      }
      if (links.length > cfg.links.max) compactLinks();
      return { ok: true, links: added };
    } catch (e) {
      safeLog(`notePotentialUse 失败（已忽略）：${String(e?.message ?? e)}`);
      return { ok: false, links: 0 };
    }
  }

  function latestRecordOf(key) {
    const list = recordsByKey.get(String(key || '')) || [];
    return list.length ? list[list.length - 1] : null;
  }

  /** 素材保留期/上限压缩（调用后异步重写文件）。 */
  function pruneSources(t = now(), rewrite = false) {
    const since = t - cfg.sources.retentionDays * 86400 * 1000;
    let changed = false;
    for (const [k, s] of [...sources]) {
      if (Number(s.at || 0) < since) { sources.delete(k); changed = true; }
    }
    if (sources.size > cfg.sources.max) {
      const keep = [...sources.values()].sort((a, b) => Number(b.at || 0) - Number(a.at || 0)).slice(0, cfg.sources.max);
      sources.clear();
      for (const s of keep) sources.set(String(s.originKey || s.id), s);
      changed = true;
    }
    if (changed || rewrite) writeSourcesFile();
    return changed;
  }

  function writeSourcesFile() {
    const rows = [...sources.values()].sort((a, b) => Number(a.at || 0) - Number(b.at || 0));
    enqueue(async () => {
      if (!ensureDir()) return;
      const tmp = `${files.sources}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, rows.map((st) => `${JSON.stringify(st)}\n`).join(''), { encoding: 'utf8', mode: 0o600 });
      await fs.promises.rename(tmp, files.sources);
    });
  }

  /** 候选链接压缩：只留最近 links.max 条。 */
  function compactLinks() {
    if (links.length <= cfg.links.max) return;
    links.splice(0, links.length - cfg.links.max);
    writeLinksFile();
  }

  function writeLinksFile() {
    const rows = links.slice();
    enqueue(async () => {
      if (!ensureDir()) return;
      const tmp = `${files.links}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, rows.map((l) => `${JSON.stringify(l)}\n`).join(''), { encoding: 'utf8', mode: 0o600 });
      await fs.promises.rename(tmp, files.links);
    });
  }

  /** 候选链接保留期压缩（P1 深判前的候选不能无限涨）。 */
  function pruneLinks(t = now()) {
    const since = t - cfg.links.retentionDays * 86400 * 1000;
    const before = links.length;
    for (let i = links.length - 1; i >= 0; i -= 1) {
      if (Number(links[i].at || 0) < since) links.splice(i, 1);
    }
    if (links.length > cfg.links.max) links.splice(0, links.length - cfg.links.max);
    if (links.length !== before) writeLinksFile();
  }

  /** shadow 预览「素材→可能用到」一栏。 */
  function potentialUsesFor(key, limit = 5) {
    const since = now() - cfg.sources.linkWindowHours * 3600 * 1000;
    return links
      .filter((l) => envKeyOf(l.env) === String(key || '') && Number(l.at || 0) >= since)
      .sort((a, b) => Number(b.at || 0) - Number(a.at || 0))
      .slice(0, limit)
      .map((l) => ({
        sourceId: l.sourceId,
        kind: l.sourceKind,
        summary: l.sourceSummary,
        score: l.score,
        matchedTags: l.matchedTags,
        recordId: l.recordId,
        status: l.status,
      }));
  }

  /** v0.5 shadow 预览：最近抽到的观察样本（不含别人的原话，只显示摘要/结果/权重）。 */
  function observedForPreview(key, limit = 5) {
    const list = observedByKey.get(String(key || '')) || [];
    return list.slice(-limit).map((r) => ({
      at: Number(r.at || 0),
      other: r.other?.name || '某人',
      role: r.other?.role || '',
      type: r.observation?.type || '',
      what: r.observation?.what || '',
      result: r.observation?.result || '',
      reactionCount: Number(r.observation?.reactionCount || 0),
      reliability: r.reliability,
      judge: r.judge || 'pending_deep',
    }));
  }

  // ── 公开：注入块（输出侧）──────────────────────────────────────────────────
  /**
   * 生成「以前类似场合」观察块（≤ injectMaxChars，默认 300 字）。
   *   · 关闭 / kill switch / 不在白名单 / 没数据 / 频率未到 → ''
   *   · shadow 模式：把「如果 live 会注入什么」写 preview.jsonl，返回 ''（不真注入）
   *   · live：返回块，并记频率
   *   · opts.dry：不写盘、不记频率（给夜间审计的 dry 预览用）
   */
  function buildExperienceBlock(envArg, opts = {}) {
    try {
      if (!enabled) return '';
      const env = typeof envArg === 'string' ? normalizeEnvDescriptor({ key: envArg }) : normalizeEnvDescriptor(envArg || {});
      const key = env.key;
      if (!key) return '';
      const dry = Boolean(opts?.dry);
      if (!envAllowed(cfg, key)) return '';
      // 先载入 profiles 再判 killSwitch（冷启动首次也要生效）
      ensureLoaded();
      if (envKilled(cfg, key, profiles.get(key))) return '';
      const profile = profiles.get(key) || EMPTY_PROFILE(key);
      // 频率：每环境每 6 小时 ≤ perEnvMax 次（只限制「注入块」，不限制观察样本预览）
      let blockGatePassed = true;
      if (!dry) {
        const recentBlocks = (Array.isArray(profile.blockTimes) ? profile.blockTimes : []).filter((ts) => now() - Number(ts) < cfg.perEnvWindowMs);
        profile.blockTimes = recentBlocks;
        if (recentBlocks.length >= cfg.perEnvMax) blockGatePassed = false;
      }
      finalizeDue();
      const block = blockGatePassed ? composeBlock(env, profile) : '';
      const chars = block.length;
      if (cfg.mode === 'shadow') {
        if (!dry) {
          if (block) {
            appendPreviewRow({ env, block, chars });
            profile.lastBlockAt = now();
            profile.blockTimes = [...(profile.blockTimes || []), now()].slice(-Math.max(10, cfg.perEnvMax * 2));
            profiles.set(key, profile);
            writeProfiles();
          } else if (observedForPreview(key).length) {
            // review P2-6：没有注入块时，观察样本也要能进 preview（人肉核），30 分钟节流
            const lastObsPreview = Number(profile.lastObservePreviewAt || 0);
            if (now() - lastObsPreview >= cfg.observe.previewEveryMs) {
              appendPreviewRow({ env, block: '', chars: 0 });
              profile.lastObservePreviewAt = now();
              profiles.set(key, profile);
              writeProfiles();
            }
          }
        }
        return '';
      }
      if (!block) return '';
      // live
      if (!dry) {
        profile.lastBlockAt = now();
        profile.blockTimes = [...(profile.blockTimes || []), now()].slice(-Math.max(10, cfg.perEnvMax * 2));
        profile.injectCount = Number(profile.injectCount || 0) + 1;
        profiles.set(key, profile);
        writeProfiles();
      }
      return block;
    } catch (e) {
      safeLog(`buildBlock 失败（已忽略）：${String(e?.message ?? e)}`);
      return '';
    }
  }

  /**
   * 三路检索拼注入块（≤ injectMaxChars）：
   *   ① 相似情境 + 结果（事件经验 episodic 聚合）
   *   ② 相关 skill（步骤，作参考，不是命令）
   *   ③ 环境 culture（氛围/常见模式）
   * 全部「观察/描述」语气，无命令；块内不回显任何原话。
   */
  function composeBlock(env, profile) {
    const key = env.key;
    const list = (recordsByKey.get(key) || []).filter((r) => feedbackOf(r) && Number(r.at || 0) >= now() - cfg.profileWindowDays * 86400 * 1000);
    const skillsForEnv = cfg.skills.enabled ? relevantSkills(env, 1) : [];
    const cultureForEnv = cfg.culture.enabled ? relevantCulture(env, cfg.culture.maxInject) : [];
    if (list.length < cfg.minRecordsForBlock && !skillsForEnv.length && !cultureForEnv.length) return '';
    const actionType = list.length ? actionTypeOf(list[list.length - 1]) : 'act';
    const vocab = actionVocabulary(actionType);
    const parts = [];
    if (list.length >= cfg.minRecordsForBlock) {
      const counts = { n: list.length, direct: 0, positive: 0, negative: 0, neutral: 0, silent: 0, unknown: 0 };
      const negative = [];
      const positive = [];
      for (const r of list) {
        const o = feedbackOf(r) || {};
        if (o.type === 'ambiguous') { counts.unknown += 1; continue; }
        if (!o.direct) {
          if (o.type === 'dismissed') counts.silent += 1;
          else counts.unknown += 1;   // ambient：环境自热，不算她的失败
          continue;
        }
        counts.direct += 1;
        if (Number(o.valence) > 0) { counts.positive += 1; positive.push(r); }
        else if (Number(o.valence) < 0) { counts.negative += 1; negative.push(r); }
        else counts.neutral += 1;
      }
      const detail = [];
      if (counts.positive) detail.push(`${counts.positive} 次正向`);
      if (counts.negative) detail.push(`${counts.negative} 次负向`);
      if (counts.neutral) detail.push(`${counts.neutral} 次中性`);
      parts.push(`- 最近 ${counts.n} 次${vocab.verb}：${counts.direct} 次有直接${vocab.resp}${detail.length ? `（${detail.join('、')}）` : ''}；${counts.silent} 次${vocab.silentLabel}${counts.unknown ? `；${counts.unknown} 次无法判定` : ''}。`);
      const whoRows = Object.entries(profile.responders || {})
        .filter(([, n]) => Number(n) > 0)
        .sort((a, b) => Number(b[1]) - Number(a[1]))
        .slice(0, 2)
        .map(([uid, n]) => `「${sanitizeName(profile.responderNames?.[uid] || '某位参与者')}」${Number(n)} 次`);
      if (whoRows.length) parts.push(`- 直接${vocab.resp}最多的是${whoRows.join('、')}。`);
      const lastNeg = [...negative].sort((a, b) => Number(b.at) - Number(a.at))[0];
      if (lastNeg) {
        const fb = feedbackOf(lastNeg) || {};
        const typeLabel = {
          corrected: vocab.negLabel,
          mocked: vocab.negLabel,
          dismissed: vocab.silentLabel,
          called_out: '受到质疑',
        }[String(fb.type || '')] || vocab.negLabel;
        const when = safeFmtTime(lastNeg.at, now());
        parts.push(`- 最近一次${typeLabel}${when ? `（${when}）` : ''}。`);
      }
      const lastPos = [...positive].sort((a, b) => Number(b.at) - Number(a.at))[0];
      if (lastPos) {
        const len = Number(lastPos.action?.len || actionTextOf(lastPos).length || 0);
        const style = len <= 12 ? '简短' : len <= 30 ? '中等长度' : '较长';
        const isQ = Boolean(lastPos.action?.isQuestion) || /[？?]/.test(actionTextOf(lastPos));
        parts.push(`- 最近一次${vocab.posLabel}时，做法是${style}${isQ ? '、带询问' : ''}。`);
      }
    }
    if (skillsForEnv.length) {
      const sk = skillsForEnv[0];
      const steps = (Array.isArray(sk.steps) ? sk.steps : []).slice(0, 4).map((st) => neutralizeText(st?.what || '', 12)).filter(Boolean);
      if (steps.length) {
        const rate = (sk.successRate !== null && sk.successRate !== undefined && Number.isFinite(Number(sk.successRate))) ? `（成功率约 ${Math.round(Number(sk.successRate) * 100)}%）` : '';
        parts.push(`- 类似情境以前这样试过（参考，不是命令）：${steps.join(' → ')}${rate}。`);
      }
    }
    for (const c of cultureForEnv) {
      const pv = c.prevalence || {};
      parts.push(`- 这个环境常见的：${neutralizeText(c.description, 70)}（${Number(pv.people) || 0} 人、${Number(pv.count) || 0} 次、跨 ${Number(pv.days) || 0} 天）`);
    }
    let body = `【以前类似情境】\n${parts.join('\n')}`;
    if (body.length > cfg.injectMaxChars) body = `${body.slice(0, cfg.injectMaxChars - 1)}…`;
    if (IMPERATIVE_RE.test(body)) {
      safeLog(`注入块自检失败（含祈使句，已丢弃）：${clip(body, 60)}`);
      return '';
    }
    return body;
  }

  /** shadow 预览：块 + 每条判定的类型/依据原话（v0.2 要求人肉可核）。 */
  function appendPreviewRow({ env, block, chars }) {
    const key = envKeyOf(env);
    const list = (recordsByKey.get(key) || []).slice(-5);
    const row = {
      at: now(),
      mode: 'shadow',
      env: { key, platform: env?.platform || 'unknown', visibility: env?.visibility || 'public', place: env?.place || '' },
      wouldInject: true,
      chars,
      block,
      // v0.6：shadow 预览加「环境文化」一栏（只列候选/聚合，不含个人原话）
      // review v0.7 P1-1：preview 和 live 块用**同一套检索规则**（默认只同 env.key），
      // 避免 live 块更宽、泄漏在 preview 里看不见。
      culture: (() => {
        try {
          return relevantCulture({ key, platform: env?.platform || 'unknown', place: env?.place || '' }, 5)
            .map((c) => ({
              dimension: c.dimension, description: c.description,
              prevalence: c.prevalence, confidence: c.confidence, status: c.status, weight: c.weight,
              envKey: c.env?.key,
            }));
        } catch { return []; }
      })(),
      // v0.4：素材 → 可能用到（只列候选，status 一律 pending，P0 不做模型判定）
      potentialUses: potentialUsesFor(key),
      // v0.5：shadow 要能看出「抽到了什么观察样本」（本环境 + 外部）
      observed: observedForPreview(key),
      observedExternal: (() => {
        try {
          const out = [];
          for (const [k, listObs] of observedByKey) {
            if (!String(k).startsWith('external:')) continue;
            out.push(...listObs.slice(-3));
          }
          return out.sort((a, b) => Number(b.at || 0) - Number(a.at || 0)).slice(0, 5).map((r) => ({
            at: Number(r.at || 0),
            other: r.other?.name || '外部信息',
            type: r.observation?.type || '',
            what: r.observation?.what || '',
            result: r.observation?.result || '',
            reliability: r.reliability,
            judge: r.judge || 'pending_deep',
          }));
        } catch { return []; }
      })(),
      judgments: list.map((r) => {
        const fb = feedbackOf(r) || {};
        return {
          id: r.id,
          at: Number(r.at || 0),
          actionType: actionTypeOf(r),
          actionSteps: actionStepsOf(r).slice(0, 6).map((st) => ({ type: st.type, what: clip(st.what, 40) })),
          whatLen: actionTextOf(r).length,
          goalReached: goalReachedOf(r),
          outcome: {
            type: fb.type,
            valence: fb.valence,
            direct: fb.direct,
            confidence: fb.confidence,
            judge: fb.judge,
          },
          evidence: (Array.isArray(fb.evidence) ? fb.evidence : []).slice(0, 2).map((e) => ({
            at: Number(e?.at || 0), personId: e?.personId, name: e?.name, text: e?.text,
          })),
          signal: r.signal || '',
        };
      }),
    };
    appendJsonl(files.preview, row);
    previewRows += 1;
    compactPreview();
  }

  // ── 给外部的只读/维护入口 ───────────────────────────────────────────────────
  function getStats() {
    ensureLoaded();
    const keys = [...recordsByKey.keys()];
    return {
      enabled,
      mode: cfg.mode,
      records: [...recordsByKey.values()].reduce((n, l) => n + l.length, 0),
      pending: pending.size,
      profiles: profiles.size,
      keys,
      retentionDays: cfg.retentionDays,
      perEnvRecordsMax: cfg.perEnvRecordsMax,
      sourcesEnabled: cfg.sources.enabled === true,
      sources: sources.size,
      links: links.length,
      observeEnabled: cfg.observe.enabled === true,
      observed: [...observedByKey.values()].reduce((cnt, l) => cnt + l.length, 0),
      observeQuotaLeft: observeQuotaLeft(),
      skills: skills.size,
      culture: culture.size,
      cultureEnabled: cfg.culture.enabled === true,
      envs: keys,
    };
  }

  /** 测试/维护用：等所有异步写入落盘。 */
  async function drain() {
    try { await writeChain; } catch {}
  }

  return {
    version: EXPERIENCE_VERSION,
    enabled,
    enabledByConfig: cfg.enabled === true,
    killedGlobal: cfg.killSwitch?.global === true,
    mode: cfg.mode,
    configWarnings: cfg.configWarnings || [],
    __warnTier1: () => safeLog('tier1.enabled=true 但 P0 未实现深度归纳（不会调模型），已按关闭处理'),
    // 当前是否启用（桥接三处接线都先问它）
    cfg,
    observeExperience,
    noteExperienceOutcome,
    noteActionOutcome,      // v0.7 P1-2：adapter 直接给结构化动作结果（身体动作）
    buildExperienceBlock,
    updateSceneProfiles,
    // v0.4 外部素材：登记 + 候选链接（P0 只登记，不注入、不调模型）
    observeSource,
    notePotentialUse,
    // v0.5 观察样本：「她看到的」（环境内互动 / 外部某人→结果），结构化摘要 + 每日 30 条上限
    collectObservations,
    // v0.7 三类经验：程序技能 + 环境文化
    noteSkill,
    noteCulture,
    deriveCultureCandidates,
    refreshCulture,
    judgeOutcome,
    getStats,
    drain,
    // P1 接口预留：深度判定（P0 不接模型，返回 null；桥接不调用）
    deepJudge: null,
    // P1 接口预留：给因果核心回写 quality（P0 返回 null，不写）
    causalQualityPatch: () => null,
  };
}

// ── 单例（桥接按设计文档用模块级函数调它；测试可以 reset）────────────────────
let singleton = null;

/**
 * 初始化经验核心（桥接 main() 调一次）。
 * @returns {object} 经验核心实例
 */
export function initExperienceCore(deps = {}) {
  // review-bugs P2：替换单例前先让旧实例把排队写盘排空，避免两个实例同目录双写
  const prev = singleton;
  singleton = createExperienceCore(deps);
  try { if (prev && typeof prev.drain === 'function') prev.drain(); } catch {}
  // review-hardcode P2-1：tier1 在 P0 还没实现，配置成 true 只会让人误以为深度判定生效
  try {
    if (singleton.cfg.tier1.enabled) singleton.__warnTier1?.();
  } catch {}
  return singleton;
}

/** 关闭/替换单例（测试与热重载用）。 */
export function resetExperienceCore() {
  singleton = null;
}

/** 当前是否启用（桥接三处接线都先问它，关闭时走早退分支）。 */
export function isExperienceEnabled() {
  try { return singleton?.enabled === true; } catch { return false; }
}

export function observeExperience(args) {
  if (!singleton) return Promise.resolve({ ok: false });
  return singleton.observeExperience(args);
}

export function noteExperienceOutcome(args) {
  if (!singleton) return Promise.resolve({ ok: false });
  return singleton.noteExperienceOutcome(args);
}

/** v0.7 P1-2：adapter 直接给结构化动作结果（goalReached/feedback/cost/signals），不走聊天启发式。 */
export function noteActionOutcome(args) {
  if (!singleton) return Promise.resolve({ ok: false });
  return singleton.noteActionOutcome(args);
}

export function buildExperienceBlock(env, opts) {
  if (!singleton) return '';
  try { return singleton.buildExperienceBlock(env, opts); } catch { return ''; }
}

export function updateSceneProfiles(opts) {
  if (!singleton) return Promise.resolve({ ok: false, profiles: 0 });
  return singleton.updateSceneProfiles(opts);
}

/** v0.4：素材登记是否可用（experience.enabled 且 experience.sources.enabled）。 */
export function isExperienceSourcesEnabled() {
  try { return singleton?.enabled === true && singleton?.cfg?.sources?.enabled === true; } catch { return false; }
}

/** v0.4：登记一条外部素材（搜索/视频/图片/文档/环境历史）；异步、永不抛。 */
export function observeSource(args) {
  if (!singleton) return Promise.resolve({ ok: false });
  return singleton.observeSource(args);
}

/** v0.4：她说话/做事时记「素材 → 可能用到」候选（P0 只记 pending）。 */
export function notePotentialUse(text, env) {
  if (!singleton) return Promise.resolve({ ok: false, links: 0 });
  return singleton.notePotentialUse(text, env);
}

/** v0.5：观察样本采集是否可用（experience.enabled 且 experience.observe.enabled）。 */
export function isExperienceObserveEnabled() {
  try { return singleton?.enabled === true && singleton?.cfg?.observe?.enabled === true; } catch { return false; }
}

/** v0.5：唤醒时扫窗口抽观察样本（「她看到的」），异步、永不抛、不阻塞。 */
export function collectObservations(args) {
  if (!singleton) return Promise.resolve({ ok: false, added: 0 });
  return singleton.collectObservations(args);
}

/** v0.7：记/更新一条程序技能（只作参考，不直接执行；身体 adapter 按 capability 分级门控）。 */
export function noteSkill(args) {
  if (!singleton) return Promise.resolve({ ok: false });
  return singleton.noteSkill(args);
}

/** v0.7：记/更新一条环境文化（环境级聚合，不引个人原话）。 */
export function noteCulture(args) {
  if (!singleton) return Promise.resolve({ ok: false });
  return singleton.noteCulture(args);
}

/** v0.6/v0.7：从观察样本确定性聚合环境文化候选（P0 无模型，pending_deep）。 */
export function deriveCultureCandidates(opts) {
  if (!singleton) return Promise.resolve({ ok: false, added: 0 });
  try { return Promise.resolve(singleton.deriveCultureCandidates(opts)); } catch { return Promise.resolve({ ok: false, added: 0 }); }
}

/** v0.6/v0.7：环境文化周期刷新/衰减（每周）。 */
export function refreshCulture(opts) {
  if (!singleton) return Promise.resolve({ ok: false, refreshed: 0 });
  try { return Promise.resolve(singleton.refreshCulture(opts)); } catch { return Promise.resolve({ ok: false, refreshed: 0 }); }
}

/**
 * P1 预留：把经验判定回写成因果核心的 `quality` 字段（设计 v0.2「可选，P1 后再开」）。
 * P0 明确不写，只留接口；返回值 null 表示「没有要回写的东西」。
 */
export function causalQualityPatch() {
  return null;
}

export const __test = { sharedBigrams, envAllowed, envKilled, normalizeContextItem };
