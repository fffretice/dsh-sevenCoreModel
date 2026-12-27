/**
 * 记忆卡（Memory Card）—— 角色自己的长期记忆。
 *
 * 和「角色卡」的区别：
 *   · `roles/<角色>.md` 是**人设**，基本不变；QQ / B站 每条提示词都注入它。
 *   · 本模块维护的 `memory-card.*` 是**记忆**，一直变化：B站冲浪、QQ 聊天、和主人的
 *     互动都会写进去；按人类记忆的规律保持清晰 → 模糊 → 遗忘。
 *
 * 为什么是「一张卡 + 平台模块」而不是每个平台一个文件：
 *   用户明确要求「不同平台可以区分模块，但共存入一个记忆文档」。所以唯一真相是
 *   `memory-card.json`，渲染出 `memory-card.md`（给人看）和
 *   `memory-card-prompt-qq.md` / `memory-card-prompt-bili.md`（给提示词注入，带字数上限）。
 *
 * 人类式记忆规则（可单测，不依赖模型）：
 *   · 永久锚点：第一次和主人说话、明确标记「第一次」的重要事件 → pinned，永远清晰。
 *   · 最近：`recentDays` 天内的事至少保持「清楚」。
 *   · 重要：和主人（管理员）的互动、情绪浓度高、约定、道歉/和好 → 重要度高。
 *   · 其余：按时间每天降一档清晰度（清晰 → 清楚 → 模糊 → 只剩印象 → 遗忘），
 *     一次只降一档，所以是「慢慢模糊」而不是突然删掉。
 *   · 被再次提起的记忆会刷新 lastSeenAt / recallCount，可能重新变清楚（复习效应）。
 *
 * 隐私边界（和 RULES.md 一致）：
 *   · QQ 的记忆 scope = 'qq'，默认**不进入 B站 提示词**（B站只拿自己的公开冲浪记忆）。
 *   · 密钥/密码/token/手机号/身份证/银行卡/链接在入库前脱敏。
 *   · 不读私信文件；QQ inbox 由桥接只写「主人消息 / 直接对她说的话 / 少量有情绪的公开发言」。
 *
 * 本文件是纯 Node 模块：桥接进程、插件宿主进程、单测都能直接用。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { isGroupSourced, SELF_SPEAKER_LABEL, groupNumberOf, displaySpeakerOf } from './memory-attribution.js';

export const MEMORY_CARD_VERSION = 1;
export const DAY_MS = 24 * 60 * 60 * 1000;

// ── 2026-11-08（记忆机制升级 P0，task-9）────────────────────────────────────
// `normalizeCard()` 原来硬编码「最多 2000 条」是早期安全阀，但 11-06 把
// config.memoryCard.maxRecords 提到 5000 后没同步。每次 load 都把卡砍回 2000，
// 丢掉的老记录下一轮又从 memory-inbox 重新摄入、再归档一次 → 全量归档 96% 是重复行
// （实测 139,936 行 / 5,497 唯一 id），热卡也只剩近 7 天。
// 现在硬帽只当「防超大文件」的最后一道闸；真正上限交给 config.maxRecords。
export const NORMALIZE_RECORDS_SAFETY_CAP = 20000;

// inboxSeen 是「已经摄入过」的去重集合，必须 ≥ 读取窗口：
// 插件维护器 `plugins/surfcore/lib/memory-card.js readInboxLines()` 每 10 分钟读
// inbox.1 + inbox 的最后 4000 行。之前这里只留 3000 键 → 窗口边缘约 950 行
// 每轮都被当成新消息重新摄入（P0 第二个根因，见 memory-upgrade.md §9）。
export const INBOX_SEEN_KEEP = 5000;

/** 容量告警阈值：80% / 90% / 100%（用户明确要求的三档）。 */
export const MEMORY_CAPACITY_THRESHOLDS = Object.freeze([0.8, 0.9, 1.0]);

// 2026-11-22（PM3 fix3 P1-1；fix5b 更新注释）：QQ inbox 里「带 media 指针」的记录，重要度保底下限。
// 纯图记录的正文只有 `[图片]`（<6 字会 −12），群友单图算出来 importance=1——真实图片记忆不该
// 因为正文短就被当成「信息量低」。16 的依据：普通群聊记录基础分是 8，带图记录给 16 有个基本权重，
// 又低于主人权重（32/42 起步）和 pinned 门槛（60），不会反过来把主人记忆挤掉。
// 2026-11-22（PM3 fix5b）：淘汰保护已经改由 MEDIA_RECORD_KEEP_MAX 独立上限负责——media 记录不再
// 参与普通条数淘汰，importance 16 不再靠「满卡淘汰时排在普通记录之后」活下来（旧注释已过期）。
// 这个下限保留是为了给带图记录一个合理的基础权重：清晰度、渲染排序、提示词展示都还看 importance。
// 只给带 media 的行走下限，非 media 路径不受影响（也不是覆盖：本来更高的分保留）。
export const MEMORY_MEDIA_MIN_IMPORTANCE = 16;

// 2026-11-22（PM3 fix5）：带 media 记录（图片是证据）的独立条数上限。
// 为什么需要：生产卡满 5000 条、每 10 分钟新增 40~60 条，media 记录 importance 保底只有 16，
// 是卡面最低分——普通容量淘汰每 tick 都会先把这一批图当「最不重要」挤掉（实测批量 22 条后
// 只活下 1 条 importance 48 的混排记录，纯图全灭）。所以普通淘汰必须跳过 media 记录，
// 但图片证据也不能无限膨胀，在这里给它们一个单独、有界的上限。
// 200 的依据：她两三周的看图量（每 10 分钟一批里实际带图的不多，一天十几张量级），
// 足够让她记得最近见过什么，又不会让图片记录把 5000 条的卡越撑越满。
// 2026-11-22（PM3 fix5b）：实际 keep = min(本常量, maxRecords-1)，与总卡上限联动（见 addMemoryRecord）；
// prune 跳过 pinned / isInitial / 主人高分三类保护记录（和普通淘汰、每日衰减同口径），
// 保护记录宁可让 media 暂时超过上限，也不能删掉锚点/主人记忆。淘汰同样调 memoryEvictHook 归档。
export const MEDIA_RECORD_KEEP_MAX = 200;

/** 清晰度阶梯：只允许按这个顺序一格一格地变。 */
export const CLARITY_ORDER = Object.freeze(['vivid', 'clear', 'fuzzy', 'trace', 'forgotten']);
export const CLARITY_LABEL = Object.freeze({
  vivid: '清晰',
  clear: '清楚',
  fuzzy: '模糊',
  trace: '只剩印象',
  forgotten: '已遗忘',
});

export const DEFAULT_MEMORY_CARD_CONFIG = Object.freeze({
  enabled: true,
  /** 整张记忆卡（渲染后的 markdown）的软上限；0 = 不限制。超过只告警，不自动删。 */
  maxChars: 0,
  /** 不限制时的告警字数；达到 80/90/100% 告警。0 = 不告警。 */
  warnChars: 60000,
  /** 注入提示词的预算：角色卡之外再加这么多字。 */
  injectMaxChars: Object.freeze({ qq: 2200, bili: 2000 }),
  /** 最近 N 天的事至少保持「清楚」。 */
  recentDays: 7,
  /** 新记忆前 N 天不降档。 */
  fuzzyAfterDays: 7,
  /** 超过 N 天且重要度 < 50 的非主人记忆可以彻底遗忘。 */
  forgetAfterDays: 60,
  /** 每天几点后执行一次「遗忘整理」（0-23，本地时间）。 */
  dailyHour: 4,
  /** 和主人相关、重要度达到这个值的记忆永远不遗忘（最差也保持「清楚」）。 */
  minOwnerImportance: 65,
  /** 达到 100% 时是否自动压缩到 90%（仍然会弹窗提醒用户检查）。 */
  autoCompact: true,
  /** 容量告警是否私聊通知管理员（QQ 私聊）。 */
  notifyOwner: true,
  /** B站 提示词里是否允许带 QQ 记忆（默认关：隐私边界）。 */
  includeQqInBili: false,
  /** 记录条数上限，防止 JSON 无限膨胀。 */
  maxRecords: 600,
  /** 全量记忆卡的硬上限：按 JSONL 实际字节数算。0 = 不限制；默认 10GB。 */
  fullMaxBytes: 10 * 1024 * 1024 * 1024,
  /** 全量卡记录条数软上限；0 = 不限制。 */
  fullMaxRecords: 0,
  /** 全量卡 md 导出只在档案小于这个字节数时生成（否则写占位，避免 10GB 档案再复制一份）。 */
  fullMarkdownMaxBytes: 5 * 1024 * 1024,
  /** 私聊记忆来源标注：shadow=只记录 would-change 不改 prompt（默认）；enforce=加徽标/跳过缺 speaker。 */
  attributionMode: 'shadow',
});

/** 记忆来源 → 平台模块。 */
const SOURCE_PLATFORM = {
  'qq-owner': 'qq',
  'qq-group': 'qq',
  'qq-private': 'qq',
  'qq-self': 'qq',
  'pet-owner': 'pet',
  'pet-self': 'pet',
  'bili-video': 'bili',
  'bili-dynamic': 'bili',
  'bili-comment': 'bili',
  'bili-diary': 'bili',
  manual: 'shared',
  system: 'shared',
};

// 情绪浓度：决定「重不重要」的主要信号之一。
const EMOTION_STRONG_RE = /喜欢|想念|想你|舍不得|难过|委屈|哭|心疼|感动|害怕|孤单|抱歉|对不起|谢谢|抱抱|亲亲|陪伴|永远|最爱|在乎|重要/g;
const EMOTION_MEDIUM_RE = /开心|高兴|笑死|可爱|温柔|生气|烦|郁闷|害羞|讨厌|夸|凶|累|困|饿|紧张|激动|委屈/g;
const FIRST_RE = /第一次|初次|头一次|最早|最开始|初次见面|认识你|刚认识|纪念日|第一天/;
const PROMISE_RE = /答应|约定|说好|以后|下次|记得|不要忘|别忘了|发誓|保证|我会/;
const CONFLICT_RE = /吵架|生气|道歉|对不起|和好|误会|不理你|冷战|凶你|原谅/;
const SELF_RE = /我(?:喜欢|讨厌|想要|是|会|在|叫)|我的|wo(?:喜欢|讨厌|想要|是|会)/i;

// B站 提示词里避开的话题（和 bili-memory.js 的分享黑名单同源，这里只保留记忆侧兜底；
// 比完整黑名单短，但足以防止「看过一条时政/八卦视频」变成她主动开口的话题）。
const SENSITIVE_TOPIC_RE = /政治|时政|新闻|大选|两会|习近平|总统|首相|政府|国务院|外交部|国防|军事|战争|俄乌|乌克兰|俄罗斯|巴以|以色列|巴勒斯坦|加沙|特朗普|拜登|普京|泽连斯基|选举|台湾|台独|南海|香港|新疆|西藏|六四|文革|法轮|股市|A股|美股|制裁|联合国|明星|娱乐圈|综艺|八卦|绯闻|恋情|分手|离婚|塌房|饭圈|偶像|爱豆|追星/;

function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(clamp(n, min, max));
}

/** 记忆字数配置：0 = 不限制；正数不设硬上限（只给 UI 一个合理警告值）。 */
function normalizeCharLimit(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  if (n === 0) return 0;
  return Math.max(2000, Math.round(n));
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

/** 配置收敛：坏值一律回默认，绝不把 0 / NaN 写进引擎。 */
export function normalizeMemoryCardConfig(input = {}) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const inject = raw.injectMaxChars && typeof raw.injectMaxChars === 'object' ? raw.injectMaxChars : {};
  const fullBytes = Number(raw.fullMaxBytes);
  const fullMaxBytes = Number.isFinite(fullBytes) && fullBytes >= 0
    ? (fullBytes === 0 ? 0 : Math.min(100 * 1024 * 1024 * 1024, Math.max(10 * 1024 * 1024, fullBytes)))
    : DEFAULT_MEMORY_CARD_CONFIG.fullMaxBytes;
  const fullRecords = Number(raw.fullMaxRecords);
  const fullMaxRecords = Number.isFinite(fullRecords) && fullRecords >= 0
    ? (fullRecords === 0 ? 0 : Math.min(10_000_000, Math.max(1000, Math.round(fullRecords))))
    : DEFAULT_MEMORY_CARD_CONFIG.fullMaxRecords;
  return {
    enabled: bool(raw.enabled, DEFAULT_MEMORY_CARD_CONFIG.enabled),
    maxChars: normalizeCharLimit(raw.maxChars, DEFAULT_MEMORY_CARD_CONFIG.maxChars),
    warnChars: normalizeCharLimit(raw.warnChars, DEFAULT_MEMORY_CARD_CONFIG.warnChars),
    injectMaxChars: {
      qq: clampInt(inject.qq, DEFAULT_MEMORY_CARD_CONFIG.injectMaxChars.qq, 400, 8000),
      bili: clampInt(inject.bili, DEFAULT_MEMORY_CARD_CONFIG.injectMaxChars.bili, 400, 8000),
    },
    recentDays: clampInt(raw.recentDays, DEFAULT_MEMORY_CARD_CONFIG.recentDays, 1, 60),
    fuzzyAfterDays: clampInt(raw.fuzzyAfterDays, DEFAULT_MEMORY_CARD_CONFIG.fuzzyAfterDays, 0, 60),
    forgetAfterDays: clampInt(raw.forgetAfterDays, DEFAULT_MEMORY_CARD_CONFIG.forgetAfterDays, 7, 365),
    dailyHour: clampInt(raw.dailyHour, DEFAULT_MEMORY_CARD_CONFIG.dailyHour, 0, 23),
    minOwnerImportance: clampInt(raw.minOwnerImportance, DEFAULT_MEMORY_CARD_CONFIG.minOwnerImportance, 50, 100),
    autoCompact: bool(raw.autoCompact, DEFAULT_MEMORY_CARD_CONFIG.autoCompact),
    notifyOwner: bool(raw.notifyOwner, DEFAULT_MEMORY_CARD_CONFIG.notifyOwner),
    includeQqInBili: bool(raw.includeQqInBili, DEFAULT_MEMORY_CARD_CONFIG.includeQqInBili),
    maxRecords: clampInt(raw.maxRecords, DEFAULT_MEMORY_CARD_CONFIG.maxRecords, 100, 20000),
    fullMaxBytes,
    fullMaxRecords,
    fullMarkdownMaxBytes: clampInt(raw.fullMarkdownMaxBytes, DEFAULT_MEMORY_CARD_CONFIG.fullMarkdownMaxBytes, 1024 * 1024, 50 * 1024 * 1024),
    attributionMode: (() => {
      const mode = String(raw.attributionMode || raw.attribution?.mode || '').toLowerCase();
      return mode === 'enforce' ? 'enforce' : 'shadow';
    })(),
  };
}

export function resolveMemoryCardPaths(memoryDir) {
  const dir = String(memoryDir ?? '');
  return {
    dir,
    json: path.join(dir, 'memory-card.json'),
    markdown: path.join(dir, 'memory-card.md'),
    promptQq: path.join(dir, 'memory-card-prompt-qq.md'),
    promptQqGroup: path.join(dir, 'memory-card-prompt-qq-group.md'),
    promptBili: path.join(dir, 'memory-card-prompt-bili.md'),
    inbox: path.join(dir, 'memory-inbox.jsonl'),
    // 全量记忆卡：只存档（全部清晰、永不遗忘），不生成 prompt 注入块。
    // 10GB 级别不能用「每次读整个 JSON、改完再整份写回」：JSONL 只追加，stats 单独记。
    fullJsonl: path.join(dir, 'memory-card-full.jsonl'),
    fullStats: path.join(dir, 'memory-card-full-stats.json'),
    fullMarkdown: path.join(dir, 'memory-card-full.md'),
    // 旧版全量卡（单个 JSON）；首次维护时迁移到 JSONL，然后改名为 .legacy（保留可回滚）。
    fullJson: path.join(dir, 'memory-card-full.json'),
  };
}

function todayKey(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function iso(now = Date.now()) {
  return new Date(now).toISOString();
}

function timeOf(value, fallback) {
  const t = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
  return Number.isFinite(t) ? t : fallback;
}

function hash(value, len = 16) {
  return crypto.createHash('sha1').update(String(value ?? '')).digest('hex').slice(0, len);
}

function short(text, max = 80) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function dateOnly(value) {
  const t = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
  if (!Number.isFinite(t)) return '????-??-??';
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

// ── 2026-11-08（task-12）：记录来源视图 ──────────────────────────────────
// 背景：她在群里说「上午还在等11/16，下午就飞到2027了」——11/16 是私聊里 game8 卡池的事，
// 却因为群聊记忆卡里也注入了私聊记录而被带进群聊。文本标签（「私聊里的，群里别提」）
// 挡不住，所以改成**结构化来源 + 渲染期分视图**：
//   · 每条记录记 originKind：private / group / pet / public（B站等公开来源）/ mixed / unknown；
//   · 群聊视图只收 group / public；private / pet / mixed / unknown 一律不进（旧记录缺来源 → 不进）；
//   · 私聊视图不筛（私聊里聊群事是正常的）。
// 新增记录由 conversationKey / private / groupId / platform 自动推断，digest 等摘要记录显式写 originKind。
export const MEMORY_ORIGIN_KINDS = Object.freeze(['private', 'group', 'pet', 'public', 'mixed', 'unknown']);

export function normalizeOriginKind(value) {
  const kind = String(value ?? '').trim();
  return MEMORY_ORIGIN_KINDS.includes(kind) ? kind : '';
}

/** 从输入字段推断来源（新增记录 / 旧记录归一都用它）。 */
export function inferOriginKindFromInput(input = {}) {
  const conv = String(input.conversationKey ?? '');
  if (conv.startsWith('private:')) return 'private';
  if (conv.startsWith('group:')) return 'group';
  if (conv === 'pet' || String(input.platform ?? '') === 'pet' || String(input.scope ?? '') === 'pet') return 'pet';
  if (input.private === true) return 'private';
  if (String(input.groupId ?? '')) return 'group';
  const platform = String(input.platform ?? '');
  const scope = String(input.scope ?? '');
  if (platform === 'bili' || scope === 'bili' || scope === 'shared') return 'public';
  return 'unknown';
}

/** 一条记录的来源种类：显式字段优先，其次按 conversationKey/private/groupId 推断。 */
export function originKindOf(record) {
  if (!record) return 'unknown';
  return normalizeOriginKind(record.originKind) || inferOriginKindFromInput(record);
}

/** 群聊视图能不能看到这条：只放 group / public；unknown 默认不进（旧接口，保留给非记忆读取/旧调用）。 */
export function canEnterGroupView(record) {
  const kind = originKindOf(record);
  return kind === 'group' || kind === 'public';
}

/**
 * 记忆出处的显示标签（2026-12-15 task-38：记忆不分区，统一带出处）。
 *   私聊 → 【私聊】；群 → 【群<号>·<说话人>】（缺说话人 → 【群<号>】）；
 *   桌宠 → 【桌宠】；公开 → 【公开】；旧/未知 → 【旧记录】。
 * 同为「群来源但没 speaker」时不再整条丢弃——标明群号即可；红线由开口前判断和 header 提示守。
 */
export function originBadgeOf(record) {
  if (!record) return '【旧记录】';
  const kind = originKindOf(record);
  if (kind === 'group' || isGroupSourced(record)) {
    const gid = groupNumberOf(record) || '?';
    const speaker = displaySpeakerOf(record);
    return speaker ? `【群${gid}·${speaker}】` : `【群${gid}】`;
  }
  if (kind === 'private') return '【私聊】';
  if (kind === 'pet') return '【桌宠】';
  if (kind === 'public') return '【公开】';
  return '【旧记录】';
}

// 「回顾统计句」：`一共 N 句，你自己说了 M 句` 这类没有信息量的摘要，不再进卡、也不再进注入。
export const RECAP_STAT_RE = /一共\s*\d+\s*句，你自己说了\s*\d+\s*句|里聊到一些零碎的话/;
export function isRecapStatLine(text) {
  return RECAP_STAT_RE.test(String(text ?? ''));
}

// 2026-11-22（PM3 fix3 P2-2）：纯占位正文——整条正文只有一个或多个 `[图片]`/`[视频]` 占位符，
// 没有任何实质文字。这种记录的信息全在 media 指针里，正文本身不可读；单独判「纯」是关键：
// `[图片]看这个` 有正文，不算。提示词注入（memory-card）、主题行（memory-topics）、
// 每日回顾（memory-digest）三处共用同一个口径，别各写一份正则。
export const PURE_MEDIA_PLACEHOLDER_RE = /^(?:\[(?:图片|视频)\])+$/;
export function isPureMediaPlaceholderText(text) {
  return PURE_MEDIA_PLACEHOLDER_RE.test(String(text ?? '').trim());
}

// ── 2026-12-02（PM3 fix9）：记忆卡「最近回顾」去自省循环 ───────────────────────
// 背景（12-02 内容审计）：最近回顾里反复出现「她说「对不起/是我……以后……」」这类
// 被批评后的自我检讨、道歉与保证。每轮注入 → 她照着演 → 又被记下来 → 再注入，
// 是「鱼味」的直接燃料。这里用确定性规则只留「谁做了什么」的事实陈述：
//   ① 丢掉她说的道歉/检讨/保证/「以后/下次一定」承诺段；管理员/群友/她做过 的事实保留；
//   ② 一条里全是自省（去掉后没有别的事实）就整条不渲染；
//   ③ 同一主题（道歉/翻记忆/看画面/认脸/鱼味/应太快）7 天内只留最近 1 条。
// 只作用于注入视图（!full）；完整卡/管理端保留原始记录（和 superseded、统计句同口径）。
export const RECAP_LOOP_RE = /(对不起|抱歉|我错了|是我不|是我没|我不该|我不应该|我没做到|没管住|顶得太硬|推得太硬|推得硬邦邦|应得太快|有求必应|翻脸不认|反思|检讨|长记性|记牢|脸没记住|名字天天见|鱼味|先想后果|考虑后果|下不为例|我会注意|我要注意)/;
export const RECAP_PROMISE_RE = /(以后|下次|保证|一定|再也|不再)/;
export const RECAP_THEMES = Object.freeze([
  { key: '道歉/自我检讨', re: /(对不起|抱歉|我错了|是我不|反思|检讨)/ },
  { key: '翻记忆', re: /(翻记忆|查记忆|查一下记忆|记忆里没有|问过我多少次|问过多少次|去查记忆)/ },
  { key: '看画面', re: /(看画面|看视频|b站|B站|简介和评论|视频本身|只看文字)/ },
  { key: '认脸/认图', re: /(名字天天见|脸没记住|认不出|认脸|蓝毛白花|见过无数次)/ },
  { key: '鱼味', re: /(鱼味)/ },
  { key: '应太快/推脱', re: /(应得太快|有求必应|推得太|翻脸不认|推脱|想后果|考虑一下后果)/ },
]);

/** 把「最近回顾」里她自己的自省/道歉/承诺段删掉，只留事实。没有可留的返回 ''。 */
export function stripRecapSelfReview(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return '';
  const parts = raw.split(/[；;]/);
  const kept = [];
  let removedTotal = 0;
  for (const part of parts) {
    const t = part.trim();
    if (!t) continue;
    let out = t;
    let removed = 0;
    // 「她说「…」」可能不是段首（前面可能带「2026-12-01~… 私聊：」这类前缀），按出现位置删。
    for (const m of t.matchAll(/她说「([\s\S]*?)」/g)) {
      if (RECAP_LOOP_RE.test(m[1]) || RECAP_PROMISE_RE.test(m[1])) {
        out = out.replace(m[0], '');
        removed += 1;
        removedTotal += 1;
      }
    }
    out = out.replace(/[：:，,、。.；;\s]+$/g, '').replace(/\s{2,}/g, ' ').trim();
    // 整段只有她的自省 → 去掉后只剩日期/「私聊：」前缀，整段丢掉。
    if (removed && !out.includes('说「') && !out.includes('做过「')) {
      const rest = out.replace(/^\d{4}-\d{2}-\d{2}[~～]\d{4}-\d{2}-\d{2}\s*/, '')
        .replace(/^(私聊|群\s*\d+)[：:]?/, '').trim();
      if (!rest) continue;
    }
    if (!out) continue;
    kept.push(out);
  }
  if (!removedTotal) return raw;   // 没有自省段：原样返回，不碰标点
  return kept.join('；');
}

/** 一条回顾命中的主题（用于 7 天去重）。 */
export function recapThemesOf(text) {
  const s = String(text ?? '');
  return RECAP_THEMES.filter((theme) => theme.re.test(s)).map((theme) => theme.key);
}

/**
 * 「最近回顾」注入视图过滤：先删自省段，再按主题 7 天去重（只留最近一条）。
 * records 需按 createdAt 倒序（sectionize 里 digest 就是这么排的）。
 * 返回新数组（不改入参），被过滤过的记录用浅拷贝替换 text。
 */
export function filterRecapDigest(records = [], { now = Date.now(), windowDays = 7 } = {}) {
  const list = Array.isArray(records) ? records : [];
  const latestByTheme = new Map();
  const windowMs = Math.max(0, Number(windowDays) || 0) * DAY_MS;
  const kept = [];
  for (const record of list) {
    const original = String(record?.text ?? '');
    const text = stripRecapSelfReview(original);
    if (!text.trim()) continue;
    const themes = recapThemesOf(text);
    const at = timeOf(record?.createdAt, now);
    if (themes.length) {
      const allSeen = themes.every((key) => {
        const seenAt = latestByTheme.get(key);
        return seenAt != null && Math.abs(seenAt - at) <= windowMs;
      });
      if (allSeen) continue;
    }
    kept.push(text === original ? record : { ...record, text });
    for (const key of themes) {
      const seenAt = latestByTheme.get(key);
      if (seenAt == null || at > seenAt) latestByTheme.set(key, at);
    }
  }
  return kept;
}

// ── 2026-11-09（task-9 B2）：记录状态（Anthropic 文章「笔记要能核对、会过期」）──────
// checked：原始 transcript / 引文核对通过的笔记；unconfirmed：二手笔记，待核对；
// superseded：被新事实替代（保留不删，不进注入视图；完整卡可查）。
export const RECORD_STATUS = Object.freeze(['checked', 'unconfirmed', 'superseded']);

export function normalizeRecordStatus(value) {
  const v = String(value ?? '').trim();
  return RECORD_STATUS.includes(v) ? v : '';
}

const NOTE_TITLE_RE = /最近回顾|昨天你们聊过|资料源|她做过|每日回顾/;

/** 是不是「笔记类」记录（不是原始 transcript）：manual/digest/回顾标签/回顾类标题。 */
export function isNoteRecord(record = {}) {
  const source = String(record.source ?? '');
  const tags = Array.isArray(record.tags) ? record.tags : [];
  const title = String(record.title ?? '');
  return source === 'manual' || source === 'digest' || tags.includes('回顾') || NOTE_TITLE_RE.test(title);
}

function statusSourceOf(record = {}) {
  const source = String(record.source ?? '');
  if (source === 'digest') return 'digest';
  if (source === 'manual') return 'manual';
  if (String(record.statusSource ?? '')) return String(record.statusSource);
  return isNoteRecord(record) ? 'manual' : 'transcript';
}

function defaultStatusOf(input = {}) {
  return isNoteRecord(input) ? 'unconfirmed' : 'checked';
}

/** 提取引文：「…」/“…”/"…"；用于拿 transcript 核对笔记。 */
export function extractQuotes(text, { minChars = 4, maxChars = 60 } = {}) {
  const out = [];
  const re = /[「“"]([^」”"]{4,60})[」”"]/g;
  let m;
  while ((m = re.exec(String(text ?? ''))) !== null) {
    const q = m[1].trim();
    if (q.length >= minChars && q.length <= maxChars) out.push(q);
  }
  return out;
}

function normTranscript(text) {
  return String(text ?? '').replace(/\s+/g, '').replace(/[「」“”"']/g, '');
}

/** 脱敏：密钥/令牌/手机号/身份证/银行卡/链接。QQ scope 保留 QQ 号（本地记忆）；共享出去的不保留。 */
export function redactForMemory(text, { scope = 'qq', maxChars = 600 } = {}) {
  let s = String(text ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\r\n?/g, '\n');
  // 明确的秘密键值
  s = s.replace(/\b(token|password|passwd|secret|api[_-]?key|cookie|authorization|bearer)\b\s*[:=：]\s*[^\s，。；]+/gi, '$1=[已隐藏]');
  s = s.replace(/(密码|口令|密钥|令牌|验证码)\s*(?:是|为|[:=：])\s*[^\s，。；]+/g, '$1=[已隐藏]');
  // 常见令牌形状
  s = s.replace(/\b(?:sk|ghp|gho|xoxb|xoxp)[-_][A-Za-z0-9_-]{8,}\b/g, '[令牌已隐藏]');
  s = s.replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}\b/g, '[长串已隐藏]');
  // 手机号 / 身份证 / 银行卡
  s = s.replace(/\b1[3-9]\d{9}\b/g, '[手机号已隐藏]');
  s = s.replace(/\b\d{15,19}\b/g, '[证件号已隐藏]');
  // 外部链接只留文字，不把 URL 写进记忆（B站记忆只需要 BV 号）
  s = s.replace(/https?:\/\/[^\s，。；）)]+/gi, '（链接已省略）');
  // 共享/ B站 侧不出现 QQ 号、群号、B站 mid 等 5-12 位数字
  if (scope !== 'qq') {
    s = s.replace(/(?<!\d)\d{5,12}(?!\d)/g, '[号码已隐藏]');
  }
  s = s.replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
  const limit = clampInt(maxChars, 600, 100, 4000);
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
}

/** 情绪浓度 0-24。越高越可能是「重要记忆」。 */
export function detectEmotionScore(text) {
  const s = String(text ?? '');
  const strong = (s.match(EMOTION_STRONG_RE) ?? []).length;
  const medium = (s.match(EMOTION_MEDIUM_RE) ?? []).length;
  const exclaim = /[!！]/.test(s) ? 1 : 0;
  return Math.min(24, strong * 8 + medium * 3 + exclaim);
}

/** 桥接用它判断「群里的普通消息值不值得进记忆」：只收直接对她说、有情绪、或提到约定/道歉的。
 *  `names` 由调用方传入当前角色名/昵称；不再把任何具体角色名写死进产品。 */
export function looksNoteworthyMessage(text, { names = [] } = {}) {
  const s = String(text ?? '');
  if (s.length < 6) return false;
  return detectEmotionScore(s) > 0
    || FIRST_RE.test(s) || PROMISE_RE.test(s) || CONFLICT_RE.test(s)
    || /主人|管理员/.test(s)
    || names.some((name) => name && s.includes(name));
}

export function createEmptyCard(now = Date.now()) {
  return {
    version: MEMORY_CARD_VERSION,
    createdAt: iso(now),
    updatedAt: iso(now),
    lastMaintenanceAt: '',
    lastDecayDate: '',
    meta: {
      inboxSeen: [],
      sourceSeen: [],
      firstOwnerRecordId: '',
      // 「最初」窗口从第一次和主人互动开始；firstMet* 是用户可指定的“初次相遇”事件。
      firstOwnerAt: '',
      firstMetSource: '',
      firstMetAt: '',
      firstMetRecordIds: [],
      firstMetEventId: '',
      // 2026-11-08（task-12）：来源分视图/统计句清理的一次性迁移标记（迁移时会备份卡）。
      crossViewMigrationAt: '',
      crossViewMigration: null,
    },
    alerts: {
      level: 0,
      at: null,
      acknowledgedLevel: 0,
      acknowledgedAt: null,
      lastNotified: {},
    },
    stats: {
      ingested: 0,
      fromBili: 0,
      fromQq: 0,
      decayed: 0,
      compacted: 0,
      forgotten: 0,
      lastIngestAt: null,
      lastDecayAt: null,
      lastCompactionAt: null,
    },
    records: [],
  };
}

/** 读盘 + 结构收敛；坏文件返回 null（调用方会新建，不覆盖原文件，先由保存方备份）。 */
export function loadMemoryCard(paths) {
  try {
    const raw = fs.readFileSync(paths.json, 'utf8');
    return normalizeCard(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function normalizeCard(raw) {
  const base = createEmptyCard();
  const input = asObject(raw);
  const card = {
    ...base,
    ...input,
    version: MEMORY_CARD_VERSION,
    meta: { ...base.meta, ...asObject(input.meta) },
    alerts: { ...base.alerts, ...asObject(input.alerts) },
    stats: { ...base.stats, ...asObject(input.stats) },
    records: [],
  };
  card.meta.inboxSeen = asArray(card.meta.inboxSeen).map(String).slice(-INBOX_SEEN_KEEP);
  card.meta.sourceSeen = asArray(card.meta.sourceSeen).map(String).slice(-5000);
  card.meta.firstMetRecordIds = asArray(card.meta.firstMetRecordIds).map(String).filter(Boolean).slice(0, 20);
  card.alerts.lastNotified = asObject(card.alerts.lastNotified);
  for (const item of asArray(input.records)) {
    const rec = normalizeRecord(item);
    if (rec) card.records.push(rec);
  }
  if (card.records.length > NORMALIZE_RECORDS_SAFETY_CAP) {
    // 超大手写/迁移卡：先保 pinned（最早的事、主人锚点），再留最近的部分。
    const pinned = card.records.filter((record) => record.pinned);
    const rest = card.records.filter((record) => !record.pinned).slice(-Math.max(0, NORMALIZE_RECORDS_SAFETY_CAP - pinned.length));
    card.records = [...pinned, ...rest].sort((a, b) => timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0));
  }
  // 旧卡没有「最初」字段：读盘时按首次主人互动补齐（确定性，不会每次刷新随机变）。
  refreshInitialState(card);
  return card;
}

// ── 2026-11-29（P1 记忆卡 self 标注）────────────────────────────────────────
// 她自己的 QQ 发言以前记成 `QQ昵称：正文`；若昵称含「管理员」，卡里看起来就像管理员说的话，容易被误读。
// 现在 qq-self 记录的 title/speaker 一律是「你自己」；self 记录的重要度理由里不再出现
// 「直接对你说的」（她自己的话不是主人直接说的，不该蹭这个加分/理由）。
// 旧卡：读盘时走 normalizeSelfRecord 归一（幂等），migrateMemoryRecords 再一次性落盘 + 备份。
const SELF_TITLE_PREFIX_RE = /^(?:你自己|角色)：/;

/** qq-self 记录的标准标题：`你自己：正文前 24 字`。 */
export function selfTitleOf(text) {
  return `${SELF_SPEAKER_LABEL}：${short(text, 24)}`;
}

/**
 * 把一条 self 记录的旧写法归一成「你自己」版本（就地改；幂等；不动 text/重要度数值）。
 * 返回是否改动了记录。
 */
export function normalizeSelfRecord(record) {
  if (!record || record.isSelf !== true) return false;
  let changed = false;
  // ① 说话人：旧 qq-self 记录存的是 QQ 昵称。昵称以后可能再变，但一律不是「她自己的话」。
  if (record.source === 'qq-self' && String(record.speaker || '') !== SELF_SPEAKER_LABEL) {
    record.speaker = SELF_SPEAKER_LABEL;
    changed = true;
  }
  // ② 标题：`昵称：正文` → `你自己：正文`；标题不是这个形状就按正文重构。
  if (record.source === 'qq-self') {
    const title = String(record.title || '');
    if (!SELF_TITLE_PREFIX_RE.test(title)) {
      const cut = title.indexOf('：');
      const rest = cut >= 0 ? title.slice(cut + 1).trim() : '';
      const value = rest || short(String(record.text || ''), 24);
      record.title = `${SELF_SPEAKER_LABEL}：${value}`.slice(0, 80);
      changed = true;
    }
  }
  // ③ 重要度理由：self 的 direct 不是「主人直接对你说的」，旧记录里的这条理由清掉。
  const reasons = Array.isArray(record.importanceReasons) ? record.importanceReasons : [];
  if (reasons.includes('直接对你说的')) {
    record.importanceReasons = reasons.filter((reason) => reason !== '直接对你说的');
    changed = true;
  }
  return changed;
}

function normalizeRecord(item) {
  const raw = asObject(item);
  const text = String(raw.text ?? '').trim();
  const title = String(raw.title ?? '').trim();
  if (!text && !title) return null;
  const createdAt = timeOf(raw.createdAt, Date.now());
  const record = {
    id: String(raw.id ?? `mem_${hash(`${createdAt}|${title}|${text}`)}`),
    source: String(raw.source ?? 'system'),
    sourceId: String(raw.sourceId ?? ''),
    platform: ['qq', 'bili', 'shared', 'pet'].includes(raw.platform) ? raw.platform : (SOURCE_PLATFORM[raw.source] ?? 'shared'),
    scope: ['qq', 'bili', 'shared', 'pet'].includes(raw.scope) ? raw.scope : 'qq',
    kind: String(raw.kind ?? 'event'),
    title: short(title, 80),
    text: String(text).slice(0, 1200),
    detail: String(raw.detail ?? '').slice(0, 600),
    tags: asArray(raw.tags).map(String).slice(0, 12),
    importance: clampInt(raw.importance, 20, 1, 100),
    importanceReasons: asArray(raw.importanceReasons).map(String).slice(0, 12),
    emotional: clampInt(raw.emotional, 0, 0, 24),
    pinned: raw.pinned === true,
    anchor: raw.anchor === true || raw.pinned === true,
    clarity: CLARITY_ORDER.includes(raw.clarity) ? raw.clarity : 'clear',
    createdAt: iso(createdAt),
    lastSeenAt: iso(timeOf(raw.lastSeenAt, createdAt)),
    decaySteps: clampInt(raw.decaySteps, 0, 0, 999),
    recallCount: clampInt(raw.recallCount, 0, 0, 999),
    speaker: short(String(raw.speaker ?? ''), 40),
    groupId: String(raw.groupId ?? ''),
    private: raw.private === true,
    manual: raw.manual === true,
    sensitive: raw.sensitive === true,
    fullArchivedAt: String(raw.fullArchivedAt ?? ''),
    // QQ 对话另一侧：主人记录里存“她是怎么回的”；self 记录表示这条是她自己说的。
    botReply: String(raw.botReply ?? '').slice(0, 600),
    isSelf: raw.isSelf === true,
    conversationKey: String(raw.conversationKey ?? ''),
    // 2026-11-08（task-12）：来源视图。新记录由 conversationKey 推断；旧卡这里可能为空，
    // 渲染期 originKindOf() 会再按 conversationKey/private/groupId 推断；推断不出 = unknown。
    originKind: normalizeOriginKind(raw.originKind),
    // 2026-11-09（B2）：核对状态。旧记录没有字段：原始记录视为 checked，笔记视为 unconfirmed。
    status: normalizeRecordStatus(raw.status) || defaultStatusOf(raw),
    statusSource: String(raw.statusSource ?? '') || statusSourceOf(raw),
    verifiedAt: String(raw.verifiedAt ?? ''),
    supersededBy: String(raw.supersededBy ?? ''),
    // task-28（2026-11-09）：口径版本化字段（冲突检测/旧口径保留用；缺省不影响旧记录）
    supersededAt: String(raw.supersededAt ?? ''),
    conflictWith: asArray(raw.conflictWith).map(String).slice(0, 8),
    topicKey: String(raw.topicKey ?? ''),
    stance: ['allow', 'forbid', 'restrict', 'neutral'].includes(raw.stance) ? raw.stance : '',
    refRecordId: String(raw.refRecordId ?? ''),
    // 「最初」是独立于「重要」的判定：仅和主人的互动，按首次接触的 30 天窗口分档。
    initialTier: ['first10', 'mid10', 'late10', 'after', 'first-meet'].includes(raw.initialTier) ? raw.initialTier : '',
    initialProbability: Number.isFinite(Number(raw.initialProbability)) ? Math.max(0, Math.min(1, Number(raw.initialProbability))) : 0,
    isInitial: raw.isInitial === true,
    firstMet: raw.firstMet === true,
    mergedFrom: asArray(raw.mergedFrom).map(String).slice(0, 20),
    // 2026-11-22（review P0）：这个白名单不写 media，读盘时就把 media 全抹掉了——
    // 结果是「存得进去、一个周期就没了」。所有新字段都必须在这里显式带出来。
    media: normalizeMedia(raw.media),
  };
  // 2026-11-29（P1）：self 记录的旧写法读盘时归一（幂等）——渲染/召回永远不会拿到 QQ 昵称。
  normalizeSelfRecord(record);
  return record;
}

// ── 「最初」：独立于「重要」的判定 ─────────────────────────────────────────
// 定义：**只算和主人的互动**，从第一次主人互动起的 30 天窗口。
// 前 10 天概率最高、中间 10 天适中、后 10 天降低、30 天后很低。
// 概率是确定性的（按记录 id 做稳定散列），不会每次刷新随机变。
export const INITIAL_WINDOW_DAYS = 30;

export function initialProbabilityForOffset(dayOffset) {
  const day = Math.max(0, Number(dayOffset) || 0);
  if (day < 10) return 0.9;
  if (day < 20) return 0.55;
  if (day < 30) return 0.3;
  return 0.03;
}

function initialTierForOffset(dayOffset) {
  const day = Math.max(0, Number(dayOffset) || 0);
  if (day < 10) return 'first10';
  if (day < 20) return 'mid10';
  if (day < 30) return 'late10';
  return 'after';
}

function stableInitialChance(id) {
  // 取 hash 前 8 位 / 2^32，稳定落在 [0,1)。
  return parseInt(hash(`${id}:initial`, 8), 16) / 0x1_0000_0000;
}

/**
 * 刷新所有记录的「最初」标记、自动初次相遇、最早主人互动时间。
 * 纯确定性：同一张卡多次读取结果一致；只有记录/首次时间变化才会变。
 */
export function refreshInitialState(card, now = Date.now()) {
  if (!card || !Array.isArray(card.records)) return;
  const ownerRecords = card.records
    .filter((record) => asArray(record.tags).includes('owner'))
    .sort((a, b) => timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0));
  const earliest = ownerRecords[0] ?? null;
  const storedFirstAt = timeOf(card.meta?.firstOwnerAt, 0);
  const earliestAt = timeOf(earliest?.createdAt, 0);
  const firstAt = storedFirstAt && earliestAt ? Math.min(storedFirstAt, earliestAt) : (storedFirstAt || earliestAt);
  card.meta.firstOwnerAt = firstAt ? iso(firstAt) : '';

  const manual = card.meta?.firstMetSource === 'manual';
  const manualIds = new Set(manual ? asArray(card.meta.firstMetRecordIds).map(String) : []);
  const manualEvent = manual && card.meta.firstMetEventId
    ? card.records.find((record) => record.id === String(card.meta.firstMetEventId))
    : null;
  const manualRecords = manual
    ? card.records.filter((record) => manualIds.has(record.id))
    : [];
  const hasManual = manual && (manualEvent || manualRecords.length > 0);

  if (!hasManual) {
    card.meta.firstMetSource = earliest ? 'auto' : '';
    card.meta.firstMetAt = earliest ? earliest.createdAt : '';
    card.meta.firstMetRecordIds = earliest ? [earliest.id] : [];
    card.meta.firstMetEventId = earliest ? earliest.id : '';
  }

  // 2026-11-04：整张卡的年龄也要算进去。原来「最初」按**绝对天数**给概率
  //（<10 天 = 0.9），可这张卡才 7 天，98% 的记录全成了「最初」，
  // 「最近记得的」于是永远空——换头像那条就是这么丢的。
  // 现在按卡龄把天数拉回 30 天尺度：卡越年轻，越只有头几天算「最初」。
  const historyDays = firstAt ? Math.max(1, (now - firstAt) / DAY_MS) : 30;
  const initialScale = historyDays < 30 ? 30 / historyDays : 1;
  for (const record of card.records) {
    const tags = new Set(asArray(record.tags));
    tags.delete('initial');
    record.firstMet = false;
    if (record.kind === 'firstMeet') record.kind = 'event';
    record.initialTier = '';
    record.initialProbability = 0;
    record.isInitial = false;
    if (!tags.has('owner')) {
      record.tags = [...tags];
      continue;
    }
    const isManualRecord = hasManual && (manualIds.has(record.id) || record.id === card.meta.firstMetEventId);
    const isAutoRecord = !hasManual && earliest && record.id === earliest.id;
    if (isManualRecord || isAutoRecord) {
      record.firstMet = true;
      record.pinned = true;
      record.anchor = true;
      record.kind = 'firstMeet';
      record.importance = 100;
      record.initialTier = 'first-meet';
      record.initialProbability = 1;
      record.isInitial = true;
      tags.add('initial');
      tags.add('first');
      record.tags = [...tags];
      continue;
    }
    const offsetDays = firstAt
      ? Math.max(0, Math.floor((timeOf(record.createdAt, firstAt) - firstAt) / DAY_MS))
      : 0;
    const scaledOffset = offsetDays * initialScale;
    const probability = initialProbabilityForOffset(scaledOffset);
    record.initialTier = initialTierForOffset(scaledOffset);
    record.initialProbability = probability;
    record.isInitial = stableInitialChance(record.id) < probability;
    if (record.isInitial) tags.add('initial');
    record.tags = [...tags];
  }
}

/**
 * 2026-11-22（PM3 fix4b P0，rev5）：给 designateFirstMeeting / mergeMemories 内部 addMemoryRecord
 * 用的 config。这两处原来传 `{}` → normalize 后 maxRecords 走默认 600，5000 条的满卡上只要触发
 * 一次「合并记忆」或「多选初次相遇」，addMemoryRecord 的容量淘汰会按 600 这条线大幅误裁
 * （pinned / isInitial / 高分 owner 不动，生产卡只读副本实测 5000 条 → 只剩 1841/1840 条，
 * 无关记录丢 3158 条；今天 PM2 测试误裁 3160 条就是这个根因）。
 * 两道保险：
 *   ① 透传调用方的真实 config（插件侧 applyMemoryCardAction 有 memoryCardConfig()，必须传进来）；
 *   ② 淘汰上限绝不低于「当前卡面 + 1」——即使将来又有人漏传 config，一次合并也只会多 1 条临时记录，
 *      不会把卡裁小。合并/多选随后会移除被合并的原记录（净收缩 ≥1 条），卡面不会停在超限态。
 */
function firstMeetingAddConfig(card, config = {}) {
  const cfg = normalizeMemoryCardConfig(config);
  const current = Array.isArray(card?.records) ? card.records.length : 0;
  return { ...cfg, maxRecords: Math.max(Number(cfg.maxRecords) || 0, current + 1) };
}

/**
 * 管理员指定「和主人初次相遇」：
 *   · 选 1 条 → 把那条标成初次相遇；
 *   · 选多条 → 合并成一个「事件」记忆（原记录会从衰减卡移除，但全量卡已保留）。
 * 只能选主人的互动；调用方负责在删除前把这些记录归档到全量卡。
 */
export function designateFirstMeeting(card, ids, { now = Date.now(), config = {} } = {}) {
  const wanted = [...new Set(asArray(ids).map(String).filter(Boolean))].slice(0, 20);
  if (!wanted.length) return { ok: false, error: '至少选一条记忆' };
  const selected = wanted.map((id) => card.records.find((record) => record.id === id)).filter(Boolean);
  if (selected.length !== wanted.length) return { ok: false, error: '有记忆已经不存在，请刷新后重试' };
  if (selected.some((record) => !asArray(record.tags).includes('owner'))) {
    return { ok: false, error: '「初次相遇」只能选和主人（管理员）的互动' };
  }
  // 移除上一次「手动合并」的事件（它已经进全量卡了；单条标记不删）
  if (card.meta.firstMetSource === 'manual' && card.meta.firstMetEventId) {
    const old = card.records.find((record) => record.id === String(card.meta.firstMetEventId));
    if (old && String(old.sourceId ?? '').startsWith('first-meet:')) {
      card.records = card.records.filter((record) => record.id !== old.id);
    }
  }
  selected.sort((a, b) => timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0));
  const firstAt = Math.min(...selected.map((record) => timeOf(record.createdAt, now)));
  const lastAt = Math.max(...selected.map((record) => timeOf(record.lastSeenAt, record.createdAt)));
  let event;
  if (selected.length === 1) {
    event = selected[0];
    event.pinned = true;
    event.anchor = true;
    event.firstMet = true;
    event.kind = 'firstMeet';
    event.importance = 100;
    event.initialTier = 'first-meet';
    event.initialProbability = 1;
    event.isInitial = true;
    const tags = new Set(asArray(event.tags));
    tags.add('owner'); tags.add('first'); tags.add('initial');
    event.tags = [...tags];
  } else {
    const text = `和主人的初次相遇：${selected.map((record) => `${dateOnly(record.createdAt)} ${String(record.text ?? '').slice(0, 160)}`).join('；')}`.slice(0, 1200);
    const result = addMemoryRecord(card, {
      source: 'manual',
      sourceId: `first-meet:${hash(wanted.slice().sort().join('|'), 12)}`,
      text,
      title: '和主人的初次相遇',
      detail: `由 ${selected.length} 条记忆合并（${wanted.join(', ')}）`,
      isOwner: true,
      isPrivate: true,
      direct: true,
      isFirst: true,
      manualImportance: 100,
      scope: 'qq',
      platform: 'qq',
      speaker: '主人',
      tags: ['owner', 'first', 'initial', 'first-met'],
      createdAt: firstAt,
      lastSeenAt: lastAt,
      manual: true,
    }, firstMeetingAddConfig(card, config), now);
    if (!result.record) return { ok: false, error: '合并失败：内容为空' };
    event = result.record;
    event.mergedFrom = selected.map((record) => record.id);
    event.firstMet = true;
    event.initialTier = 'first-meet';
    event.initialProbability = 1;
    event.isInitial = true;
    // 原记录从衰减卡移除；全量卡已由调用方归档
    const remove = new Set(selected.map((record) => record.id));
    card.records = card.records.filter((record) => !remove.has(record.id));
  }
  card.meta.firstMetSource = 'manual';
  card.meta.firstMetAt = iso(firstAt);
  card.meta.firstMetRecordIds = wanted;
  card.meta.firstMetEventId = event.id;
  card.meta.firstOwnerAt = iso(Math.min(timeOf(card.meta.firstOwnerAt, firstAt), firstAt));
  refreshInitialState(card);
  return { ok: true, event, merged: selected.length, removed: selected.length > 1 ? selected.length : 0 };
}

/**
 * 把任意多条记忆合并成一个事件（不改变“初次相遇”）。
 * - 原记录从衰减卡移除，但调用方必须先把它们归档到全量卡；
 * - 合并事件默认置顶（pinned=true），方便用户之后管理；可传 pinned=false 取消；
 * - 不选「初次相遇」记录：合并它会留下失效的 meta，必须先恢复自动。
 */
export function mergeMemories(card, ids, { title = '', pinned = true, now = Date.now(), config = {} } = {}) {
  const wanted = [...new Set(asArray(ids).map(String).filter(Boolean))].slice(0, 50);
  if (wanted.length < 2) return { ok: false, error: '至少选 2 条记忆才能合并成事件' };
  const selected = wanted.map((id) => card.records.find((record) => record.id === id)).filter(Boolean);
  if (selected.length !== wanted.length) return { ok: false, error: '有记忆已经不存在，请刷新后重试' };
  if (selected.some((record) => record.firstMet)) {
    return { ok: false, error: '「初次相遇」记录不能合并；请先点「恢复自动」再合并' };
  }
  selected.sort((a, b) => timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0));
  const firstAt = Math.min(...selected.map((record) => timeOf(record.createdAt, now)));
  const lastAt = Math.max(...selected.map((record) => timeOf(record.lastSeenAt, record.createdAt)));
  const allOwner = selected.every((record) => asArray(record.tags).includes('owner'));
  const anyQq = selected.some((record) => record.scope === 'qq' || record.platform === 'qq');
  const allBili = selected.every((record) => record.scope === 'bili' || record.platform === 'bili');
  const scope = anyQq ? 'qq' : (allBili ? 'bili' : 'shared');
  const platform = anyQq ? 'qq' : (allBili ? 'bili' : 'shared');
  const tags = new Set(['merged']);
  for (const record of selected) {
    for (const tag of asArray(record.tags)) {
      if (tag === 'owner' && !allOwner) continue;
      tags.add(tag);
    }
  }
  if (allOwner) tags.add('owner');

  const eventTitle = String(title || '').trim().slice(0, 80)
    || `合并事件：${short(selected[0].title || selected[0].text, 30)}`;
  const text = `合并事件（${selected.length} 条）：${selected.map((record) => `${dateOnly(record.createdAt)} ${String(record.text ?? '').slice(0, 160)}`).join('；')}`.slice(0, 1200);
  const maxImportance = Math.max(...selected.map((record) => Number(record.importance) || 0));
  const eventImportance = pinned ? Math.max(80, maxImportance) : Math.max(60, maxImportance);
  const result = addMemoryRecord(card, {
    source: 'manual',
    sourceId: `merge:${hash(wanted.slice().sort().join('|'), 12)}`,
    text,
    title: eventTitle,
    detail: `由 ${selected.length} 条记忆合并（${wanted.join(', ')}）`,
    isOwner: allOwner,
    isPrivate: scope === 'qq',
    direct: true,
    manualImportance: eventImportance,
    scope,
    platform,
    tags: [...tags],
    createdAt: firstAt,
    lastSeenAt: lastAt,
    manual: true,
    pinned,
  }, firstMeetingAddConfig(card, config), now);
  if (!result.record) return { ok: false, error: '合并失败：内容为空' };
  const event = result.record;
  event.kind = 'event';
  event.mergedFrom = wanted;
  event.pinned = pinned;
  event.anchor = pinned;
  event.importance = eventImportance;
  const remove = new Set(wanted);
  card.records = card.records.filter((record) => !remove.has(record.id));
  refreshInitialState(card);
  return { ok: true, event, merged: selected.length, removed: selected.length };
}

/** 取消手动指定，恢复“最早一条主人互动”为初次相遇。 */
export function clearFirstMeeting(card) {
  if (!card) return { ok: false, error: '记忆卡不存在' };
  if (card.meta.firstMetSource === 'manual' && card.meta.firstMetEventId) {
    const old = card.records.find((record) => record.id === String(card.meta.firstMetEventId));
    if (old && String(old.sourceId ?? '').startsWith('first-meet:')) {
      card.records = card.records.filter((record) => record.id !== old.id);
    }
  }
  card.meta.firstMetSource = '';
  card.meta.firstMetAt = '';
  card.meta.firstMetRecordIds = [];
  card.meta.firstMetEventId = '';
  refreshInitialState(card);
  return { ok: true };
}
export const FULL_MEMORY_CARD_VERSION = 2;

/**
 * 全量卡存储格式（v2）：
 *   memory-card-full.jsonl       一行一条，只追加；这是唯一真相（10GB 级也不会整份读改写）
 *   memory-card-full-stats.json  计数/字节数索引，避免为了显示容量而扫全文件
 *   memory-card-full.md          可选的 md 导出；档案太大时只写占位，不再复制一份 10GB
 *   memory-card-full.json        旧版单 JSON；首次维护迁移到 JSONL 后改名为 .legacy-*
 */
export function createEmptyFullStats(now = Date.now()) {
  return {
    version: FULL_MEMORY_CARD_VERSION,
    kind: 'full',
    createdAt: iso(now),
    updatedAt: iso(now),
    records: 0,
    chars: 0,
    bytes: 0,
    counts: { owner: 0, bili: 0, qq: 0, other: 0 },
    lastArchiveAt: null,
    lastMigratedAt: null,
  };
}

export function loadFullStats(paths) {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.fullStats, 'utf8'));
    return {
      ...createEmptyFullStats(),
      ...asObject(raw),
      counts: { ...createEmptyFullStats().counts, ...asObject(raw?.counts) },
    };
  } catch {
    return null;
  }
}

function writeFullStats(paths, stats) {
  writeTextAtomic(paths.fullStats, `${JSON.stringify(stats, null, 2)}\n`);
}

function fullSectionOf(record) {
  if (record.platform === 'pet') return 'pet';
  if (asArray(record.tags).includes('owner')) return 'owner';
  if (record.platform === 'bili') return 'bili';
  if (record.platform === 'qq') return 'qq';
  return 'other';
}

function archivedLine(record, now) {
  const rec = normalizeRecord(record);
  if (!rec) return null;
  const archived = {
    ...rec,
    clarity: 'vivid',
    decaySteps: 0,
    archivedAt: iso(now),
    // 全量正文允许比衰减卡更长（但仍给一个上限，防单条异常巨大）。
    text: String(record.text ?? rec.text ?? '').slice(0, 4000),
  };
  return JSON.stringify(archived);
}

function statsFromJsonl(paths, now = Date.now()) {
  const stats = createEmptyFullStats(now);
  try {
    const text = fs.readFileSync(paths.fullJsonl, 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      stats.records += 1;
      stats.bytes += Buffer.byteLength(line, 'utf8') + 1;
      try {
        const record = JSON.parse(line);
        stats.chars += String(record.text ?? '').length;
        const section = fullSectionOf(record);
        stats.counts[section] = (stats.counts[section] ?? 0) + 1;
      } catch {}
    }
    try { stats.bytes = fs.statSync(paths.fullJsonl).size; } catch {}
    stats.updatedAt = iso(now);
  } catch {}
  return stats;
}

/** 首次使用/旧版升级：把 memory-card-full.json 迁移成 JSONL，并建立 stats。 */
export function ensureFullArchive(paths, config = {}, now = Date.now()) {
  fs.mkdirSync(paths.dir, { recursive: true });
  let stats = loadFullStats(paths);
  if (stats) {
    try { stats.bytes = fs.statSync(paths.fullJsonl).size; } catch {}
    return stats;
  }
  if (fs.existsSync(paths.fullJson) && !fs.existsSync(paths.fullJsonl)) {
    let records = [];
    try {
      const raw = JSON.parse(fs.readFileSync(paths.fullJson, 'utf8'));
      records = Array.isArray(raw) ? raw : asArray(raw?.records);
    } catch {}
    const lines = [];
    for (const record of records) {
      const line = archivedLine(record, now);
      if (line) lines.push(line);
    }
    if (lines.length) {
      fs.appendFileSync(paths.fullJsonl, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
    } else if (!fs.existsSync(paths.fullJsonl)) {
      fs.writeFileSync(paths.fullJsonl, '', { encoding: 'utf8', mode: 0o600 });
    }
    stats = statsFromJsonl(paths, now);
    stats.lastMigratedAt = iso(now);
    try {
      fs.renameSync(paths.fullJson, `${paths.fullJson}.legacy-${Date.now()}`);
    } catch {}
    writeFullStats(paths, stats);
    return stats;
  }
  if (fs.existsSync(paths.fullJsonl)) {
    stats = statsFromJsonl(paths, now);
  } else {
    stats = createEmptyFullStats(now);
    try { fs.writeFileSync(paths.fullJsonl, '', { encoding: 'utf8', mode: 0o600 }); } catch {}
  }
  writeFullStats(paths, stats);
  return stats;
}

/**
 * 流式读取全量归档里**已有的 id 集合**（只解析 id，不 normalize、不把整份档案读进内存）。
 * 用于 archiveDecayedToFull 的幂等判定：card 的 fullArchivedAt 可能因旧数据/迁移丢失，
 * 但全量档案里其实已有该 id，此时只补 flag、不能再 append。
 */
function fullArchiveIdSet(paths) {
  const ids = new Set();
  if (!paths?.fullJsonl) return ids;
  let fd;
  try {
    fd = fs.openSync(paths.fullJsonl, 'r');
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return ids;
    const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, size));
    const decoder = new StringDecoder('utf8');
    let position = 0;
    let carry = '';
    const parseLine = (line) => {
      if (!line.trim()) return;
      try {
        const record = JSON.parse(line);
        const id = String(record?.id ?? '').trim();
        if (id) ids.add(id);
      } catch {}
    };
    const feed = (text) => {
      const parts = (carry + text).split('\n');
      carry = parts.pop() ?? '';
      for (const line of parts) parseLine(line);
    };
    while (position < size) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, position);
      if (read <= 0) break;
      position += read;
      feed(decoder.write(buffer.subarray(0, read)));
    }
    feed(decoder.end());
    parseLine(carry);
    return ids;
  } catch {
    // 读档失败（权限/IO/文件被截断）：退化为旧行为，至少不中断维护；下一次成功读到后会补上 flag。
    return ids;
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch {} }
  }
}

/**
 * 把衰减卡里还没进全量卡的记录**追加**到 JSONL。
 * 必须在衰减/压缩/遗忘之前调用；只写新增行，不重写整个档案。
 *
 * 2026-12-15（task-31）：幂等修复。pending 记录可能只是 card 丢了 fullArchivedAt，
 * 全量档案里其实已经有同一 id（旧代码会再 append 一行 → re-archive 重复）。
 * 现在 pending.length>0 时先流式读取档案已有 id：已在档案的只补 fullArchivedAt、不 append；
 * 只有真新 id 才写行/更新 stats。pending 为空时直接返回，零额外读取。
 */
export function archiveDecayedToFull(paths, decayed, config = {}, now = Date.now()) {
  if (!paths || !decayed) return 0;
  // 归档前先把「最初 / 初次相遇」标记算好，否则全量卡里的早期互动会缺这些字段。
  refreshInitialState(decayed);
  const stats = ensureFullArchive(paths, config, now);
  const pending = asArray(decayed.records).filter((record) => record && record.id && !record.fullArchivedAt);
  if (!pending.length) return 0;
  const existingIds = fullArchiveIdSet(paths);
  const lines = [];
  let chars = 0;
  const counts = { owner: 0, bili: 0, qq: 0, other: 0 };
  for (const record of pending) {
    const id = String(record.id);
    if (existingIds.has(id)) continue; // 全量档案已有：只补 flag（循环后统一标），不再 append
    const line = archivedLine(record, now);
    if (!line) continue;
    existingIds.add(id); // 同一批 pending 里重复 id 也只写一行；后续只补 flag
    lines.push(line);
    chars += String(record.text ?? '').length;
    counts[fullSectionOf(record)] += 1;
  }
  if (lines.length) {
    fs.appendFileSync(paths.fullJsonl, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
    stats.records += lines.length;
    stats.chars += chars;
    stats.bytes = fs.statSync(paths.fullJsonl).size;
    for (const key of Object.keys(counts)) stats.counts[key] = (Number(stats.counts[key]) || 0) + counts[key];
    stats.updatedAt = iso(now);
    stats.lastArchiveAt = iso(now);
    writeFullStats(paths, stats);
  }
  // 追加成功后才标记，避免「标记了但没写进去」。即使 normalize 失败也标记，避免反复重试同一条坏数据。
  const stamp = iso(now);
  for (const record of pending) record.fullArchivedAt = stamp;
  return lines.length;
}

function normalizeArchivedRecord(raw) {
  const record = normalizeRecord(raw);
  if (!record) return null;
  record.clarity = 'vivid';
  // 全量卡保留 4000 字正文；normalizeRecord 为衰减卡只留 1200 字，这里显式恢复。
  record.text = String(asObject(raw).text ?? record.text).slice(0, 4000);
  return record;
}

/** 读完整 JSONL（只在档案 <= maxBytes 时用于渲染 md / 预览）。 */
export function readAllFullRecords(paths, { maxBytes = 5 * 1024 * 1024 } = {}) {
  try {
    const stat = fs.statSync(paths.fullJsonl);
    if (stat.size > maxBytes) return null;
    const text = fs.readFileSync(paths.fullJsonl, 'utf8');
    const records = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const record = normalizeArchivedRecord(JSON.parse(line));
        if (record) records.push(record);
      } catch {}
    }
    return records;
  } catch {
    return null;
  }
}

/** 渲染全量记忆卡（只给人看 / 导出 / 检索，不注入提示词）。 */
export function renderFullMemoryCard(records, { now = Date.now(), truncated = false } = {}) {
  const list = asArray(records);
  if (!list.length) {
    return [
      '# 记忆卡（全量存档）',
      '',
      '> 还没有归档任何记忆。',
      '',
      '这张卡只存档、不参与日常提示词；日常加载的是 `memory-card.md` 的衰减版。',
    ].join('\n');
  }
  const groups = { firstMet: [], initial: [], owner: [], pet: [], bili: [], qq: [], other: [] };
  for (const record of list) {
    if (record.firstMet) groups.firstMet.push(record);
    else if (asArray(record.tags).includes('owner') && record.isInitial) groups.initial.push(record);
    else groups[fullSectionOf(record)].push(record);
  }
  const byDate = (a, b) => timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0);
  const sections = [
    ['## 初次相遇（和主人）', groups.firstMet.sort(byDate)],
    ['## 最初的日子（和主人）', groups.initial.sort(byDate)],
    ['## 和主人（管理员）', groups.owner.sort(byDate)],
    ['## 桌宠（私下相处）', groups.pet.sort(byDate)],
    ['## B站（冲浪）', groups.bili.sort(byDate)],
    ['## QQ 与群里的记忆', groups.qq.sort(byDate)],
    ['## 其他 / 手动', groups.other.sort(byDate)],
  ];
  const lines = [
    '# 记忆卡（全量存档）',
    '',
    `> 更新：${new Date(now).toLocaleString('zh-CN', { hour12: false })} · 全量 ${list.length} 条 · 全部清晰、永不遗忘`,
    '> 这张卡只存档，不参与日常提示词；日常加载的是 `memory-card.md` 的衰减版。',
    '> 需要加载全量记忆时，用控制台「全量记忆卡」搜索，或调用 `recallFullMemory()` 按关键词召回。',
  ];
  if (truncated) lines.push('> 注意：当前只展示部分记录（完整档案见 memory-card-full.jsonl）。');
  for (const [title, records] of sections) {
    if (!records.length) continue;
    lines.push('', title);
    for (const record of records) {
      const text = String(record.text ?? record.title ?? '').replace(/\s+/g, ' ').trim();
      // 2026-11-29（P1）：她自己的记录一律「你自己」，不把 QQ 昵称当说话人。
      const who = record.isSelf === true
        ? SELF_SPEAKER_LABEL
        : (asArray(record.tags).includes('owner') ? '主人' : (record.speaker || ''));
      const prefix = who ? `${who}：` : '';
      const reply = record.botReply ? ` → 她回：${short(String(record.botReply), 600)}` : '';
      lines.push(`- ${dateOnly(record.createdAt)} [清晰] ${prefix}${short(text, 1200)}${reply}（重要 ${record.importance}）`);
    }
  }
  return lines.join('\n');
}

export function fullMemoryCardStatus(paths, config = {}, now = Date.now()) {
  const cfg = normalizeMemoryCardConfig(config);
  let stats = loadFullStats(paths);
  if (!stats) {
    if (fs.existsSync(paths.fullJsonl)) stats = statsFromJsonl(paths, now);
    else if (fs.existsSync(paths.fullJson)) {
      // 旧版还没迁移：读旧 JSON 算一次状态（只读，不写盘）。
      try {
        const raw = JSON.parse(fs.readFileSync(paths.fullJson, 'utf8'));
        const records = Array.isArray(raw) ? raw : asArray(raw?.records);
        stats = createEmptyFullStats(now);
        stats.records = records.length;
        for (const record of records) {
          stats.chars += String(record?.text ?? '').length;
          stats.counts[fullSectionOf(record ?? {})] += 1;
        }
        try { stats.bytes = fs.statSync(paths.fullJson).size; } catch {}
      } catch {
        stats = createEmptyFullStats(now);
      }
    } else {
      stats = createEmptyFullStats(now);
    }
  }
  try {
    if (fs.existsSync(paths.fullJsonl)) stats.bytes = fs.statSync(paths.fullJsonl).size;
  } catch {}
  const ratio = cfg.fullMaxBytes > 0 ? stats.bytes / cfg.fullMaxBytes : 0;
  let level = 0;
  if (ratio >= MEMORY_CAPACITY_THRESHOLDS[2]) level = 3;
  else if (ratio >= MEMORY_CAPACITY_THRESHOLDS[1]) level = 2;
  else if (ratio >= MEMORY_CAPACITY_THRESHOLDS[0]) level = 1;
  return {
    chars: stats.chars,
    bytes: stats.bytes,
    maxBytes: cfg.fullMaxBytes,
    unlimited: cfg.fullMaxBytes === 0,
    percent: Math.round(ratio * 1000) / 10,
    level,
    levelLabel: cfg.fullMaxBytes === 0
      ? '全量卡不限制大小'
      : ['全量卡正常', '全量卡较大（80%）', '全量卡接近上限（90%）', '全量卡超过上限（100%）'][level],
    counts: { ...stats.counts, total: stats.records },
    records: stats.records,
    maxRecords: cfg.fullMaxRecords,
    overRecords: cfg.fullMaxRecords > 0 && stats.records > cfg.fullMaxRecords,
    updatedAt: stats.updatedAt,
    lastArchiveAt: stats.lastArchiveAt,
    lastMigratedAt: stats.lastMigratedAt,
  };
}

/** 最近 N 条（从文件尾部读，不用加载整个档案）。 */
export function tailFullRecords(paths, limit = 40, { maxReadBytes = 2 * 1024 * 1024 } = {}) {
  const max = Math.max(1, Math.min(500, Number(limit) || 40));
  try {
    const stat = fs.statSync(paths.fullJsonl);
    const start = Math.max(0, stat.size - maxReadBytes);
    const fd = fs.openSync(paths.fullJsonl, 'r');
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString('utf8').split('\n').filter(Boolean);
      const records = [];
      for (let i = lines.length - 1; i >= 0 && records.length < max; i -= 1) {
        try {
          const record = normalizeArchivedRecord(JSON.parse(lines[i]));
          if (record) records.push(record);
        } catch {}
      }
      return records;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

/** 流式扫描档案（默认只看尾部 maxScanBytes；10GB 档案也不会一次读进内存）。 */
export function scanFullRecords(paths, visitor, { maxScanBytes = 200 * 1024 * 1024, chunkBytes = 1024 * 1024 } = {}) {
  if (typeof visitor !== 'function') return 0;
  let fd;
  try {
    fd = fs.openSync(paths.fullJsonl, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - Math.max(chunkBytes, Number(maxScanBytes) || 0));
    let position = start;
    let carry = '';
    // A code point may straddle two reads, including inside a JSON string.
    const decoder = new StringDecoder('utf8');
    let scanned = 0;
    const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, Math.max(1, size - start)));
    while (position < size) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, position);
      if (read <= 0) break;
      position += read;
      const text = carry + decoder.write(buffer.subarray(0, read));
      const lines = text.split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        scanned += 1;
        try {
          const record = normalizeArchivedRecord(JSON.parse(line));
          if (record) visitor(record);
        } catch {}
      }
    }
    carry += decoder.end();
    if (carry.trim()) {
      scanned += 1;
      try {
        const record = normalizeArchivedRecord(JSON.parse(carry));
        if (record) visitor(record);
      } catch {}
    }
    return scanned;
  } catch {
    return 0;
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch {} }
  }
}

/** 按关键词从全量卡召回记忆（控制台 / 未来的 MCP 工具共用）。 */
export function recallFullMemory(paths, query, { limit = 30, maxScanBytes = 200 * 1024 * 1024 } = {}) {
  const q = String(query ?? '').trim();
  const max = Math.max(1, Math.min(200, Number(limit) || 30));
  if (!q) return tailFullRecords(paths, max).map((record) => ({ ...record, matchScore: 0 }));
  const tokens = textTokens(q, 20);
  const scored = [];
  scanFullRecords(paths, (record) => {
    const hay = `${record.title} ${record.text} ${record.speaker} ${asArray(record.tags).join(' ')}`;
    let score = 0;
    for (const token of tokens) if (hay.includes(token)) score += Math.min(4, token.length);
    if (!score && hay.includes(q)) score = 1;
    if (score) scored.push({ ...record, matchScore: score });
  }, { maxScanBytes });
  scored.sort((a, b) => (b.matchScore - a.matchScore) || (timeOf(b.createdAt, 0) - timeOf(a.createdAt, 0)));
  return scored.slice(0, max);
}

/** 生成/刷新 memory-card-full.md。档案超过 fullMarkdownMaxBytes 时只写占位，避免复制 10GB。 */
export function saveFullMemoryCard(paths, config = {}, now = Date.now()) {
  const cfg = normalizeMemoryCardConfig(config);
  const stats = ensureFullArchive(paths, cfg, now);
  let markdown;
  if (stats.bytes > cfg.fullMarkdownMaxBytes) {
    markdown = [
      '# 记忆卡（全量存档）',
      '',
      `> 档案 ${(stats.bytes / 1024 / 1024).toFixed(1)} MB，已超过 md 导出阈值 ${(cfg.fullMarkdownMaxBytes / 1024 / 1024).toFixed(0)} MB。`,
      '> 为避免再复制一份大文件，这里只保留占位；完整内容见 `memory-card-full.jsonl`，用控制台搜索或 `recallFullMemory()` 读取。',
    ].join('\n');
  } else {
    const records = readAllFullRecords(paths, { maxBytes: cfg.fullMarkdownMaxBytes }) ?? [];
    markdown = renderFullMemoryCard(records, { now });
  }
  writeTextAtomic(paths.fullMarkdown, `${markdown}\n`);
  return { markdown, status: fullMemoryCardStatus(paths, cfg, now) };
}

function textTokens(text, limit = 24) {
  const tokens = [];
  for (const segment of String(text ?? '').split(/[^\u4e00-\u9fa5A-Za-z0-9]+/)) {
    if (!segment) continue;
    if (/[\u4e00-\u9fa5]/.test(segment)) {
      for (let i = 0; i + 2 <= segment.length && tokens.length < limit; i += 1) {
        const token = segment.slice(i, i + 2);
        if (/^(一个|这个|那个|就是|什么|怎么|可以|不是|没有|还是|已经|我们|你们|他们|自己|现在|今天|明天|昨天|然后|因为|所以)$/.test(token)) continue;
        tokens.push(token);
      }
    } else if (segment.length >= 3 && tokens.length < limit) {
      tokens.push(segment);
    }
  }
  return [...new Set(tokens)].slice(0, limit);
}

/** 重要度评分 + 归类。这是「特殊判断规则」的唯一实现，控制台/测试都读它。 */
// 2026-11-06：热卡到上限被淘汰的记录，交给调用方写进归档（full.jsonl），别直接丢。
let memoryEvictHook = null;
export function setMemoryEvictHook(fn) { memoryEvictHook = typeof fn === 'function' ? fn : null; }

export function scoreMemory(input = {}, config = {}) {
  const cfg = normalizeMemoryCardConfig(config);
  const text = String(input.text ?? '');
  const source = String(input.source ?? 'system');
  const isOwner = input.isOwner === true;
  const isPrivate = input.isPrivate === true;
  const direct = input.direct === true;
  const isFirst = input.isFirst === true;
  const emotional = detectEmotionScore(text);
  const reasons = [];
  let importance = 8;

  if (isOwner) {
    importance += isPrivate ? 42 : 32;
    reasons.push(isPrivate ? '主人私聊' : '主人在群里说话');
  }
  if (direct) {
    importance += 8;
    reasons.push('直接对你说的');
  }
  if (emotional > 0) {
    importance += emotional;
    reasons.push(`情绪浓度 ${emotional}`);
  }
  if (isFirst) {
    importance += 30;
    reasons.push('第一次 / 最早');
  }
  if (PROMISE_RE.test(text)) {
    importance += 16;
    reasons.push('约定 / 承诺');
  }
  if (CONFLICT_RE.test(text)) {
    importance += 14;
    reasons.push('矛盾 / 道歉 / 和好');
  }
  if (SELF_RE.test(text)) {
    importance += 5;
    reasons.push('关于自己');
  }
  if (source.startsWith('bili')) {
    const scoreBonus = clamp(Number(input.score) || 0, 0, 18);
    if (scoreBonus) { importance += scoreBonus; reasons.push(`B站打分 ${scoreBonus}`); }
    if (input.favorite === true) { importance += 8; reasons.push('收藏了'); }
    if (input.anecdote) { importance += 4; reasons.push('日记里写过'); }
  }
  if (text.length < 6) {
    importance -= 12;
    reasons.push('太短 / 信息量低');
  }
  if (Number.isFinite(Number(input.manualImportance))) {
    importance = Number(input.manualImportance);
    reasons.push('手动设定');
  }
  // 2026-11-22（PM3 fix3 P1-1）：重要度下限（调用方给的保底，不是覆盖）。
  // 起因：满卡（生产 5000/5000）时 addMemoryRecord 按 importance 升序淘汰，群友单图纯消息
  // 正文只有 `[图片]`（<6 字 −12）→ 重要度 1，写进去当场又被自己挤掉，media 记忆永远 0 条。
  // 2026-11-22（PM3 fix5b）：media 记录已不参与普通淘汰（改由 MEDIA_RECORD_KEEP_MAX 独立上限管），
  // 这个下限现在只负责给带图记录一个合理基础权重（清晰度/排序/展示），不再是防淘汰的关键。
  // 加下限而不是把 media 塞进 manualImportance：主人/引用她这类本来分更高的记录不该被压到保底值。
  if (Number.isFinite(Number(input.minImportance))) {
    const floor = Math.round(clamp(Number(input.minImportance), 1, 100));
    if (importance < floor) {
      importance = floor;
      reasons.push('重要度下限');
    }
  }

  let kind = 'event';
  if (isFirst) kind = 'first';
  else if (isOwner) kind = 'owner';
  else if (emotional >= 14) kind = 'emotion';
  else if (CONFLICT_RE.test(text)) kind = 'conflict';
  else if (PROMISE_RE.test(text)) kind = 'promise';

  let pinned = input.pinned === true || (isFirst && (isOwner || importance >= 60));
  if (isFirst && isOwner) {
    importance = 100;
    pinned = true;
  }
  importance = Math.round(clamp(importance, 1, 100));
  if (pinned) kind = isFirst ? 'first' : kind;

  const tags = new Set(asArray(input.tags).map(String));
  if (isOwner) tags.add('owner');
  if (emotional >= 8) tags.add('emotion');
  if (isFirst) tags.add('first');
  if (source.startsWith('bili')) tags.add('bili');
  if (source.startsWith('qq')) tags.add('qq');

  return {
    importance,
    reasons,
    emotional,
    kind,
    pinned,
    tags: [...tags].slice(0, 12),
    scope: input.scope ?? (source.startsWith('qq') ? 'qq' : (source.startsWith('bili') ? 'bili' : 'shared')),
    platform: input.platform ?? SOURCE_PLATFORM[source] ?? 'shared',
  };
}

// 2026-11-22：媒体指针的归一化。不校验文件是否存在（写入时可能还没落盘），
// 只在读取时判断能不能用。
// 2026-11-22（PM3 fix P1-1）：mediaIndex = 这条消息 `msg.media` 里的位置下标（0 起）。
// messageId 只到「消息级」，没有 mediaIndex 就分不出同一条消息的几张图（相册反查/去重都用它）。
// 老数据没有这个字段，缺省 0 = 当时只存了第 1 张。其余上限不变（4 条 / path·url 500 /
// albumId·messageId 64 / desc 200）。
function normalizeMedia(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((m) => {
      if (!m || typeof m !== 'object') return null;
      // 2026-11-22（PM3 fix3b P2-4）：kind 缺省按 image（和 memory-media.js projectMediaList 的
      // `String(raw.kind || 'image')` 同口径）——bridge 写指针时总会带 kind（bridge.js:2231/2243），
      // 缺省只影响手工/历史数据；不补这个缺省，`{ messageId }` 这种「有有效指针但没 kind」的
      // 指针会在归一化时被整条丢掉，ingest 放行门就变成「有指针却不造记录」。
      const kind = String(m.kind || 'image').toLowerCase();
      // 2026-11-22（review P2）：canonical media 里还有 sticker/face，别把表情包指针丢掉。
      if (!['image', 'video', 'audio', 'file', 'sticker', 'face'].includes(kind)) return null;
      const path = String(m.path || '').slice(0, 500);
      const albumId = String(m.albumId || '').slice(0, 64);
      const messageId = String(m.messageId || '').slice(0, 64);
      const desc = String(m.desc || m.summary || '').slice(0, 200);
      const url = String(m.url || '').slice(0, 500);
      // 2026-11-22（PM3 fix3 P1-2）：位置下标不夹上界。一条消息里的表情/face 也占位置，
      // 表情排在图片前面时图片下标就是 1..4（消息可以带 9 图）——原来夹成 0..3 会把第 4 张
      // 夹成 3、和前一图撞号，读侧按签名去重后那张图静默消失。
      // 「单条最多 4 个指针」是数组长度上限（下面 .slice(0,4)），不是下标上限。
      const index = Number(m.mediaIndex);
      const mediaIndex = Number.isInteger(index) && index >= 0 ? index : 0;
      // 2026-11-22（review P0）：原来只认 path/albumId/url，bridge 那边只给 messageId，
      // 于是所有指针都被判空丢掉了——media 恒为 []。messageId 也是有效指针。
      if (!path && !albumId && !url && !messageId) return null;
      return { kind, path, albumId, messageId, mediaIndex, desc, url };
    })
    .filter(Boolean)
    .slice(0, 4);
}

/**
 * media 指纹：`messageId#mediaIndex` 逗号拼接。用于「同一句话是不是同一件事」的判断——
 * 同一个人同一天连发 3 张纯图，文本都是 `[图片]`，只有媒体指纹能区分。
 * 缺字段时用空串/0，和 normalizeMedia 的缺省口径一致。
 */
function mediaFingerprint(media) {
  if (!Array.isArray(media) || !media.length) return '';
  return media.map((m) => `${m?.messageId ?? ''}#${m?.mediaIndex ?? 0}`).join(',');
}

function makeRecord(input, config, now) {
  const cfg = normalizeMemoryCardConfig(config);
  const cleanText = redactForMemory(input.text, { scope: input.scope ?? 'qq', maxChars: 600 });
  const cleanTitle = redactForMemory(input.title ?? '', { scope: input.scope ?? 'qq', maxChars: 100 });
  if (!cleanText && !cleanTitle) return null;
  const scored = scoreMemory({ ...input, text: cleanText }, cfg);
  const createdAt = timeOf(input.createdAt, now);
  const id = `mem_${hash(`${input.source}|${input.sourceId ?? ''}|${createdAt}|${cleanTitle}|${cleanText}`, 14)}`;
  return {
    id,
    source: String(input.source ?? 'system'),
    sourceId: String(input.sourceId ?? ''),
    platform: scored.platform,
    scope: scored.scope,
    kind: scored.kind,
    title: short(cleanTitle || cleanText, 80),
    text: cleanText,
    detail: redactForMemory(input.detail ?? '', { scope: input.scope ?? 'qq', maxChars: 500 }),
    tags: scored.tags,
    importance: scored.importance,
    importanceReasons: scored.reasons,
    emotional: scored.emotional,
    pinned: scored.pinned,
    anchor: scored.pinned,
    clarity: scored.pinned ? 'vivid' : (scored.importance >= 65 ? 'vivid' : 'clear'),
    createdAt: iso(createdAt),
    lastSeenAt: iso(timeOf(input.lastSeenAt, createdAt)),
    decaySteps: 0,
    recallCount: 0,
    speaker: short(input.speaker ?? '', 40),
    groupId: String(input.groupId ?? ''),
    private: input.private === true,
    manual: input.manual === true,
    sensitive: input.sensitive === true || SENSITIVE_TOPIC_RE.test(`${cleanTitle} ${cleanText}`),
    // 2026-11-22：带媒体（图片）的记忆——她「记得」某张图时才拿得出来。
    // media 是一个数组：[{ kind:'image', path:本地路径, albumId:相册id, desc:当时看到/说了什么 }]
    // 只存指针不存 base64（5000 条记录塞不下图）；图本体在 state/album 或缓存目录。
    media: normalizeMedia(input.media),
    // 全量卡归档标记：有值 = 已追加进 memory-card-full.jsonl，维护器不再重复归档。
    fullArchivedAt: String(input.fullArchivedAt ?? ''),
    botReply: String(input.botReply ?? '').slice(0, 600),
    isSelf: input.isSelf === true,
    conversationKey: String(input.conversationKey ?? ''),
    // 来源视图：显式优先；否则按 conversationKey/private/groupId/platform 推断（见 originKindOf）。
    originKind: normalizeOriginKind(input.originKind) || inferOriginKindFromInput(input),
    // B2：状态默认——原始 transcript = checked；manual/digest 笔记 = unconfirmed（等引文核对）。
    status: normalizeRecordStatus(input.status) || defaultStatusOf(input),
    statusSource: String(input.statusSource ?? '') || statusSourceOf(input),
    verifiedAt: String(input.verifiedAt ?? ''),
    supersededBy: String(input.supersededBy ?? ''),
    supersededAt: String(input.supersededAt ?? ''),
    conflictWith: asArray(input.conflictWith).map(String).slice(0, 8),
    topicKey: String(input.topicKey ?? ''),
    stance: ['allow', 'forbid', 'restrict', 'neutral'].includes(input.stance) ? input.stance : '',
    refRecordId: String(input.refRecordId ?? ''),
    initialTier: '',
    initialProbability: 0,
    isInitial: false,
    firstMet: false,
    mergedFrom: [],
  };
}

function conversationKeyOfRecord(record = {}) {
  const conv = String(record?.conversationKey ?? '').trim();
  if (conv) return conv;
  const gid = String(record?.groupId ?? '').trim();
  return gid ? `group:${gid}` : '';
}

/**
 * findDuplicate 的会话比较（2026-12-15 task-23）。
 * 两边都有会话键时必须相同；任意一边缺会话键（旧记录/旧数据）保持旧口径视为可比，
 * 避免换键后把老记录再写一遍。这样同人同日同文跨群/私聊不再被合并，同会话内仍去重。
 */
function sameConversationForDuplicate(a = {}, b = {}) {
  const ca = conversationKeyOfRecord(a);
  const cb = conversationKeyOfRecord(b);
  if (!ca || !cb) return true;
  return ca === cb;
}

function findDuplicate(card, record) {
  if (record.sourceId) {
    const same = card.records.find((item) => item.sourceId && item.sourceId === record.sourceId);
    if (same) return same;
  }
  const windowMs = 2 * DAY_MS;
  const created = timeOf(record.createdAt, Date.now());
  const recordMediaKey = mediaFingerprint(record.media);
  return card.records.find((item) => {
    if (item.source !== record.source) return false;
    if (item.speaker !== record.speaker) return false;
    if (item.text !== record.text) return false;
    if (Math.abs(timeOf(item.createdAt, created) - created) > windowMs) return false;
    // 2026-12-15（task-23）：同人同日同文跨群/私聊是两件事；会话键同步比较。
    if (!sameConversationForDuplicate(item, record)) return false;
    // 2026-11-22（PM3 fix P0-2）：文本相同不等于同一件事——同一个人同一天连发 3 张纯图，
    // text 都是 `[图片]`，只按 source/speaker/text 去重会把 3 张塌成 1 条（P0-2 修好 ingest
    // 后仍会丢 2 张）。两边都带 media 时再比一次媒体指纹；没有 media 的老路径不加任何条件，
    // 旧行为（同文同日合并）逐字保持。
    if (recordMediaKey) {
      const itemMediaKey = mediaFingerprint(item.media);
      if (itemMediaKey && itemMediaKey !== recordMediaKey) return false;
    }
    return true;
  }) ?? null;
}

/** 加入一条记录；重复的只刷新 lastSeenAt，不重复占容量。 */
export function addMemoryRecord(card, input, config = {}, now = Date.now()) {
  const cfg = normalizeMemoryCardConfig(config);
  const record = makeRecord(input, cfg, now);
  if (!record) return { added: false, record: null };
  const duplicate = findDuplicate(card, record);
  if (duplicate) {
    duplicate.lastSeenAt = iso(now);
    duplicate.recallCount = Math.min(999, (Number(duplicate.recallCount) || 0) + 1);
    // 2026-11-22（review P2）：同一句话第二次带图（例如同一个梗图重发），
    // 新图的指针要并进来，不能因为文本重复就丢掉。
    try {
      const add = normalizeMedia(record.media);
      if (add.length) {
        // 2026-11-22（PM3 fix P1-1）：签名带 mediaIndex，同一条消息的第 2 张图不会被当成重复丢掉。
        const keyOf = (x) => `${x.kind}|${x.albumId}|${x.messageId}|${x.path}|${x.mediaIndex ?? ''}`;
        const have = new Set((duplicate.media || []).map(keyOf));
        const merged = [...(duplicate.media || [])];
        for (const m of add) {
          const k = keyOf(m);
          if (!have.has(k)) { merged.push(m); have.add(k); }
        }
        duplicate.media = merged.slice(0, 4);
      }
    } catch {}
    card.updatedAt = iso(now);
    return { added: false, record: duplicate };
  }
  card.records.push(record);
  card.stats.ingested = (Number(card.stats.ingested) || 0) + 1;
  card.updatedAt = iso(now);
  // 条数上限：先丢最不重要、最老的（pinned / 主人重要记忆不动）。
  if (card.records.length > cfg.maxRecords) {
    const removable = card.records
      // 2026-11-22（PM3 fix4 SPEC4-1）：刚插入的这条不参与本轮淘汰。原来满卡时按重要度升序
      // 挑最低分，新 media 记录（importance 16）在「可淘汰记录全部 >16」的卡面上是唯一最低分
      // → 写进去当场被自己挤掉，却仍返回 added:true（插件账本记成成功，静默丢图）。
      // 排除自己后：卡里还有更低分的旧记录就先淘汰旧的；一条都不可淘汰时卡暂时 +1（容量告警在
      // 维护器侧按 maxRecords 报），绝不吞掉刚写进来的这条。
      .filter((item) => item.id !== record.id)
      .filter((item) => !item.pinned && !item.isInitial && !(item.tags.includes('owner') && item.importance >= cfg.minOwnerImportance))
      // 2026-11-22（PM3 fix5）：带 media 指针的记录不参与普通条数淘汰。
      // 满卡时它们 importance 保底只有 16、是全卡最低分，普通淘汰每 tick 都会先把先插入的图挤掉
      // （同一批 60 条里，后面的 add 会把前面刚写进来的 media 记录当最低分淘汰，media 永远剩 0）。
      // 它们改由下面的 MEDIA_RECORD_KEEP_MAX 单独封顶——图片是证据，不能被普通容量淘汰顺手丢掉。
      .filter((item) => !(Array.isArray(item.media) && item.media.length))
      .sort((a, b) => (a.importance - b.importance) || (timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0)));
    while (card.records.length > cfg.maxRecords && removable.length) {
      const victim = removable.shift();
      try { if (memoryEvictHook) memoryEvictHook(victim); } catch {}
      card.records = card.records.filter((item) => item.id !== victim.id);
      card.stats.forgotten = (Number(card.stats.forgotten) || 0) + 1;
    }
  }
  // 2026-11-22（PM3 fix5）：media 记录自己的上限（在普通条数淘汰之后单独 prune）。
  // 普通淘汰已经跳过 media 记录，这里负责让图片证据有界：超过上限时只淘汰 createdAt 最旧的几条
  // （新图优先留），淘汰同样调 memoryEvictHook 保持全量归档一致，并按普通淘汰的口径递增 stats.forgotten。
  // 放在 if (card.records.length > cfg.maxRecords) 之外：即使没触发普通容量淘汰，media 也要封顶。
  // 无 media 时 mediaRecords 为空、整段不执行，非 media 记录的行为与改前逐字一致。
  // 2026-11-22（PM3 fix5b P1）：候选跳过三类保护记录（pinned / isInitial / 主人高分），和普通 trim、
  // 每日衰减同口径——否则生产卡里那条唯一的 media（qq-owner/isInitial）攒到 200 条时会被 prune 删掉，
  // 还会让 meta.firstMetRecordIds / firstOwnerRecordId 悬空。保护记录宁可让 media 暂时超过上限。
  // 同时排除本轮刚插入的 record.id：它可能带着很旧的 createdAt（同 tick 补录），不能被自己 prune 掉。
  // 上限与总卡上限联动（fix5b P2）：maxRecords 合法下限 100 时，media 单独留 200 会让卡面停在 201；
  // keep = min(MEDIA_RECORD_KEEP_MAX, maxRecords-1)，给「本轮刚插入的那条」留一个位置。
  const mediaRecords = card.records.filter((item) => Array.isArray(item.media) && item.media.length);
  const mediaKeep = Math.min(MEDIA_RECORD_KEEP_MAX, Math.max(1, cfg.maxRecords - 1));
  if (mediaRecords.length > mediaKeep) {
    const isProtectedMedia = (item) => item.pinned === true || item.isInitial === true || ownerImportant(item, cfg);
    const candidates = mediaRecords
      .filter((item) => item.id !== record.id)
      .filter((item) => !isProtectedMedia(item))
      .sort((a, b) => timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0));
    // fix5b P2：按唯一 id 选受害者、逐个 hook + 精确删对象，保证 removed == hook 次数 == forgotten 增量。
    // 原来用 Set 按 id 过滤：同一 id 的非 media 记录会被连带删掉，removed 会大于 hook/forgotten。
    const needEvict = mediaRecords.length - mediaKeep;
    const victims = [];
    const seenVictimIds = new Set();
    for (const item of candidates) {
      if (victims.length >= needEvict) break;
      if (seenVictimIds.has(item.id)) continue;
      seenVictimIds.add(item.id);
      victims.push(item);
    }
    for (const victim of victims) {
      const index = card.records.indexOf(victim);
      if (index === -1) continue;
      try { if (memoryEvictHook) memoryEvictHook(victim); } catch {}
      card.records.splice(index, 1);
      card.stats.forgotten = (Number(card.stats.forgotten) || 0) + 1;
    }
  }
  return { added: true, record };
}

/** 被提到 = 复习：刷新相关记忆的 lastSeenAt / recallCount。 */
export function touchMemories(card, text, now = Date.now()) {
  const haystack = String(text ?? '');
  if (haystack.length < 4) return 0;
  const uniqueTokens = textTokens(haystack, 24);
  if (!uniqueTokens.length) return 0;
  let touched = 0;
  for (const record of card.records) {
    if (touched >= 5) break;
    const body = `${record.title} ${record.text}`;
    const hits = uniqueTokens.filter((token) => body.includes(token)).length;
    if (!hits) continue;
    record.lastSeenAt = iso(now);
    record.recallCount = Math.min(999, (Number(record.recallCount) || 0) + 1);
    touched += 1;
  }
  return touched;
}

/** 一批 QQ inbox 行 → 记忆记录。第一句主人消息会被钉成永久锚点。 */
export function ingestInboxLines(card, lines, config = {}, now = Date.now()) {
  const cfg = normalizeMemoryCardConfig(config);
  let added = 0;
  let addedPet = 0;
  let touched = 0;
  const seen = new Set(card.meta.inboxSeen);
  for (const line of lines) {
    const raw = String(line ?? '').trim();
    if (!raw) continue;
    let item;
    try { item = JSON.parse(raw); } catch { continue; }
    if (!item || typeof item !== 'object') continue;
    const text = String(item.text ?? '').trim();
    const itemMedia = Array.isArray(item.media) ? item.media : [];
    // 2026-11-22（PM3 fix P0-2）：纯媒体消息的文本就是占位符（`[图片]`/`[表情]`/`[转发消息]`/
    // `[拍一拍]`）。老规则把这类行整行丢掉，于是 bridge 写进来的图永远进不了记忆卡。
    // 现在带有效 media 指针的占位行放行；没有有效指针的保持旧行为（纯图噪声不记忆）。
    // 2026-11-22（PM3 fix3b P2-4）：放行门要的是「至少 1 个**归一化后还能落卡**的指针」，
    // 不是「数组非空」（review3-bugs P2-4 原建议：normalizeMedia(item.media).length）。
    // 空 messageId / 只有 desc / kind 不在白名单的指针，都会被 normalizeMedia 丢掉；只看数组长度
    // 放行的话会造出 `media:[]` 的 `[图片]` 记录：正文没信息、图也调不出，还会按占位正文进提示词。
    // 归一化后为空 = 当作「没有 media」走旧行为 continue（无 media 占位行本来也在这里 continue）。
    if (!text || text.startsWith('/')
      || (/^\[(图片|表情|转发消息|拍一拍)\]/.test(text) && normalizeMedia(itemMedia).length === 0)) continue;
    const at = timeOf(item.at, now);
    // 2026-11-22（PM3 fix P0-2）：去重键带上媒体指纹。同一人同一天连发多张纯图时
    // text 都是 `[图片]`，不带指纹只会记住每天第一张。没有 media 的行不加这一段，
    // 去重键与旧口径逐字一致（inboxSeen 里已有的老 key 不失效）。
    // 2026-12-15（task-23）：去重键再加会话（conversationKey + groupId）。旧键只有
    // 日期|发送人|正文|媒体，同人同日同文在「群 A → 群 B / 私聊」会被吞；新键按会话区分。
    const mediaKey = itemMedia.length ? `|${mediaFingerprint(itemMedia)}` : '';
    const baseKey = `${dateOnly(at)}|${item.senderId ?? ''}|${text}${mediaKey}`;
    const legacyInboxKey = hash(baseKey, 20);
    const itemGroupId = String(item.groupId ?? '').trim();
    const itemConv = String(item.conversationKey ?? '').trim()
      || (itemGroupId ? `group:${itemGroupId}` : (item.private === true || item.kind === 'private' ? 'private' : ''));
    const inboxKey = hash(`${baseKey}|${itemConv}|${itemGroupId}`, 20);
    if (seen.has(inboxKey)) continue;
    // 旧 key 兼容：历史版本已摄入的行（只留了旧 key）不能再写一遍；这里回退匹配旧 key，
    // 并补记新 key（旧 key 轮出后仍能命中）。新行只写新 key、不写旧 key，这样跨群/私聊同文
    // 的新消息不会互相污染；只有「旧 key 仍在 5000 窗口内且同日同人同文」的存量边缘场景会走旧键。
    if (seen.has(legacyInboxKey)) {
      seen.add(inboxKey);
      continue;
    }
    seen.add(inboxKey);

    // 2026-11-06：记忆整理写进来的「回顾」条目。走同一条摄入链路，
    // 但给定更高权重并钉住（否则一到上限就被淘汰）。
    if (item.kind === 'digest') {
      const res = addMemoryRecord(card, {
        source: 'digest',
        sourceId: `digest:${hash(text, 16)}`,
        platform: 'qq',
        scope: 'qq',
        text,
        title: String(item.title || '回顾'),
        isOwner: false,
        direct: true,
        manualImportance: Number(item.importance) || 70,
        createdAt: at,
      }, cfg, now);
      if (res.added && res.record) { res.record.pinned = true; added += 1; }
      continue;
    }

    const isOwner = item.isOwner === true;
    const isPrivate = item.private === true || item.kind === 'private';
    const direct = item.direct === true || item.quoteSelf === true || isOwner;
    const conversationKey = String(item.conversationKey ?? '');

    // ── 桌宠对话（2026-10-25）─────────────────────────────────────────────
    // 和 QQ / B站 共用同一张卡、同一条遗忘曲线；来源/平台/scope 独立：
    //   · scope='pet'：默认不进 B站 注入块（桌宠是私下的），但 QQ / 桌宠 都读得到；
    //   · 主人的话 → pet-owner；她紧接着的回复并进 botReply，形成一问一答；
    //   · 没有对应主人的主动搭话 → pet-self（重要度低一点，避免挤掉 QQ 的私聊）。
    if (String(item.platform ?? '').toLowerCase() === 'pet') {
      if (item.isSelf === true) {
        const cutoff = 30 * 60 * 1000;
        const recent = card.records
          .filter((record) => record.source === 'pet-owner'
            && !record.botReply
            && Math.abs(at - timeOf(record.createdAt, 0)) <= cutoff)
          .sort((a, b) => timeOf(b.createdAt, 0) - timeOf(a.createdAt, 0))[0];
        if (recent) {
          recent.botReply = text.slice(0, 600);
          recent.lastSeenAt = iso(at);
          recent.recallCount = Math.min(999, (Number(recent.recallCount) || 0) + 1);
          touched += 1;
          continue;
        }
        const speaker = short(item.sender ?? '角色', 24) || '角色';
        const result = addMemoryRecord(card, {
          source: 'pet-self',
          sourceId: '',
          platform: 'pet',
          scope: 'pet',
          text,
          title: `桌宠 · ${speaker}主动说：${short(text, 22)}`,
          isSelf: true,
          isPrivate: true,
          // 2026-11-29（P1）：self 的 direct 不是「主人直接对你说的」，不再蹭这个加分/理由。
          createdAt: at,
          lastSeenAt: at,
          speaker,
          private: true,
          conversationKey: 'pet',
          tags: ['pet', 'self'],
          manualImportance: 30,
        }, cfg, now);
        if (result.added) {
          added += 1;
          addedPet += 1;
          touched += touchMemories(card, text, at);
        }
        continue;
      }
      const result = addMemoryRecord(card, {
        source: 'pet-owner',
        sourceId: '',
        platform: 'pet',
        scope: 'pet',
        text,
        title: `桌宠 · 和主人：${short(text, 22)}`,
        isOwner: true,
        isPrivate: true,
        direct: true,
        createdAt: at,
        lastSeenAt: at,
        speaker: '主人',
        private: true,
        conversationKey: 'pet',
        tags: ['pet', 'owner'],
      }, cfg, now);
      if (result.added) {
        added += 1;
        addedPet += 1;
        touched += touchMemories(card, text, at);
      }
      continue;
    }

    // 2026-11-04：她**做过的事**（换头像、画画、写日记、发语音）单独记一条。
    // 以前这类动作只有在她嘴上说出来时、作为「回复」的一截才留下，
    // 群里有人问「你是不是换头像了」，她翻不到「我做过什么」。
    if (item.isSelf === true && item.action === true) {
      const speaker = short(item.sender ?? '角色', 24) || '角色';
      const result = addMemoryRecord(card, {
        source: 'qq-action',
        sourceId: '',
        text,
        title: `她做过：${short(text, 24)}`,
        isSelf: true,
        isPrivate,
        // 2026-11-29（P1）：self 的 direct 不是「主人直接对你说的」，不再蹭这个加分/理由。
        createdAt: at,
        lastSeenAt: at,
        speaker,
        groupId: item.groupId ?? '',
        private: isPrivate,
        conversationKey,
        tags: ['qq', 'self', 'action'],
        manualImportance: 45,
      }, cfg, now);
      if (result.added) {
        added += 1;
        touched += touchMemories(card, text, at);
      }
      continue;
    }

    // 她自己的发言：优先并进最近一条“还没回话”的主人记录，形成一问一答；
    // 找不到对应主人记录时，单独记一条 self 记忆（群聊里也能看到她说了什么）。
    if (item.isSelf === true) {
      const cutoff = 30 * 60 * 1000;
      const recent = card.records
        .filter((record) => record.source === 'qq-owner'
          && !record.botReply
          && Math.abs(at - timeOf(record.createdAt, 0)) <= cutoff
          && (conversationKey
            ? record.conversationKey === conversationKey
            : record.private === isPrivate))
        .sort((a, b) => timeOf(b.createdAt, 0) - timeOf(a.createdAt, 0))[0];
      if (recent) {
        recent.botReply = text.slice(0, 600);
        recent.lastSeenAt = iso(at);
        recent.recallCount = Math.min(999, (Number(recent.recallCount) || 0) + 1);
        touched += 1;
        continue;
      }
      // 2026-11-29（P1 记忆卡 self 标注）：她自己的话不能把她自己的 QQ 昵称当说话人——
      // 昵称里带「管理员」，卡里写成 `昵称：正文` 会让她把自己的话认成管理员说的。
      // title/speaker 一律「你自己」；direct 也不再传 true（她自己的话不是「主人直接对你说的」）。
      const result = addMemoryRecord(card, {
        source: 'qq-self',
        sourceId: '',
        text,
        title: selfTitleOf(text),
        isSelf: true,
        isPrivate,
        createdAt: at,
        lastSeenAt: at,
        speaker: SELF_SPEAKER_LABEL,
        groupId: item.groupId ?? '',
        private: isPrivate,
        conversationKey,
        tags: ['qq', 'self'],
        manualImportance: 35,
      }, cfg, now);
      if (result.added) {
        added += 1;
        touched += touchMemories(card, text, at);
      }
      continue;
    }

    let isFirst = false;
    if (isOwner && !card.meta.firstOwnerRecordId) {
      const existingOwner = card.records
        .filter((record) => record.tags.includes('owner'))
        .sort((a, b) => timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0))[0];
      if (existingOwner) {
        existingOwner.pinned = true;
        existingOwner.anchor = true;
        existingOwner.kind = 'first';
        existingOwner.importance = 100;
        existingOwner.clarity = 'vivid';
        existingOwner.title = '最早和主人说话';
        card.meta.firstOwnerRecordId = existingOwner.id;
      } else {
        isFirst = true;
      }
    }
    const source = isOwner ? 'qq-owner' : (isPrivate ? 'qq-private' : 'qq-group');
    const speaker = isOwner ? '主人' : short(item.sender ?? item.senderName ?? '群友', 24) || '群友';
    const result = addMemoryRecord(card, {
      source,
      sourceId: '',
      text,
      title: isFirst ? '最早和主人说话' : (isOwner ? `和主人：${short(text, 24)}` : `${speaker}：${short(text, 24)}`),
      detail: '',
      isOwner,
      isPrivate,
      direct,
      isFirst,
      createdAt: at,
      lastSeenAt: at,
      speaker,
      groupId: item.groupId ?? '',
      private: isPrivate,
      conversationKey,
      // 2026-11-22：这轮带着图，就把图的指针一起记下来——
      // 以后她「记得」这张图时，才拿得出来（相册里有实图）。
      media: Array.isArray(item.media) ? item.media : [],
      // 2026-11-22（PM3 fix3 P1-1）：带图记录给保底重要度（不是覆盖：主人/引用她的更高分保留）。
      // 满卡 5000/5000 时纯图记录 importance=1 会被当场淘汰，这条是让「群友发一张图」能落卡的关键。
      // 2026-11-22（PM3 fix5b）：淘汰保护已改由 MEDIA_RECORD_KEEP_MAX 独立上限负责（media 不参与普通淘汰），
      // 这里保留保底值是为了给带图记录合理的基础权重，不再承担「防被挤掉」的职责。
      minImportance: itemMedia.length ? MEMORY_MEDIA_MIN_IMPORTANCE : undefined,
      tags: isOwner ? ['owner'] : [],
    }, cfg, now);
    if (result.added) {
      added += 1;
      if (isFirst && result.record) {
        result.record.pinned = true;
        result.record.anchor = true;
        result.record.kind = 'first';
        result.record.importance = 100;
        result.record.clarity = 'vivid';
        card.meta.firstOwnerRecordId = result.record.id;
      }
      touched += touchMemories(card, text, at);
    }
  }
  card.meta.inboxSeen = [...seen].slice(-INBOX_SEEN_KEEP);
  if (added) {
    const addedQq = Math.max(0, added - addedPet);
    if (addedQq) card.stats.fromQq = (Number(card.stats.fromQq) || 0) + addedQq;
    if (addedPet) card.stats.fromPet = (Number(card.stats.fromPet) || 0) + addedPet;
    card.stats.lastIngestAt = iso(now);
  }
  return { added, addedPet, touched };
}

/** 一批 B站 bili-memory.json entries → 记忆记录。sourceId 去重，重复刷新不重复写。 */
export function ingestBiliEntries(card, entries, config = {}, now = Date.now()) {
  const cfg = normalizeMemoryCardConfig(config);
  let added = 0;
  const seen = new Set(card.meta.sourceSeen);
  const list = asArray(entries);
  for (const entry of list) {
    if (added >= 300) break;
    if (!entry || typeof entry !== 'object') continue;
    const sourceId = String(entry.id ?? '').trim();
    if (!sourceId || seen.has(sourceId)) continue;
    seen.add(sourceId);
    const type = String(entry.type ?? 'video');
    const title = redactForMemory(entry.title ?? entry.text ?? '', { scope: 'bili', maxChars: 100 });
    const reason = redactForMemory(entry.reason ?? entry.quote ?? '', { scope: 'bili', maxChars: 220 });
    const anecdote = redactForMemory(entry.anecdote ?? '', { scope: 'bili', maxChars: 260 });
    const body = type === 'dynamic'
      ? redactForMemory(entry.text ?? entry.title ?? '', { scope: 'bili', maxChars: 400 })
      : (type === 'comment'
        ? `在 B 站评论：${redactForMemory(entry.note ?? entry.text ?? '', { scope: 'bili', maxChars: 300 })}`
        : (reason || anecdote || redactForMemory(entry.text ?? '', { scope: 'bili', maxChars: 300 })));
    if (!title && !body) continue;
    const displayTitle = /^《.*》$/.test(title) ? title : `《${title}》`;
    const text = type === 'video'
      ? `在 B 站看了${short(displayTitle, 60)}${body ? `：${short(body, 260)}` : ''}`
      : body;
    const result = addMemoryRecord(card, {
      source: `bili-${type === 'dynamic' ? 'dynamic' : (type === 'comment' ? 'comment' : 'video')}`,
      sourceId,
      text,
      title: type === 'dynamic' ? `B站动态：${short(body || title, 30)}` : (type === 'video' ? `看过《${short(title, 40)}》` : short(title || body, 40)),
      detail: anecdote && body !== anecdote ? anecdote : '',
      score: entry.score,
      favorite: entry.favorite === true,
      anecdote: Boolean(anecdote),
      createdAt: timeOf(entry.at, timeOf(entry.date, now)),
      lastSeenAt: timeOf(entry.at, timeOf(entry.date, now)),
      tags: ['bili', type],
      scope: 'bili',
      platform: 'bili',
    }, cfg, now);
    if (result.added) added += 1;
  }
  card.meta.sourceSeen = [...seen].slice(-5000);
  if (added) {
    card.stats.fromBili = (Number(card.stats.fromBili) || 0) + added;
    card.stats.lastIngestAt = iso(now);
  }
  return { added };
}

function ownerImportant(record, cfg) {
  return record.tags.includes('owner') && record.importance >= cfg.minOwnerImportance;
}

/** 这条记忆“按人类规律”现在该有多清楚。 */
export function targetClarity(record, config = {}, now = Date.now()) {
  const cfg = normalizeMemoryCardConfig(config);
  if (record.pinned) return 'vivid';
  const ageDays = Math.max(0, (now - timeOf(record.createdAt, now)) / DAY_MS);
  const sinceSeenDays = Math.max(0, (now - timeOf(record.lastSeenAt, now)) / DAY_MS);
  // 「最初」是独立于「重要」的保护：标记为最初的记忆不会被彻底遗忘，最差保持清楚。
  const protectedInitial = record.isInitial === true;
  if (ageDays > cfg.forgetAfterDays && record.importance < 50 && !ownerImportant(record, cfg) && !protectedInitial) {
    return 'forgotten';
  }
  let retention = Number(record.importance) || 0;
  retention += Math.min(12, (Number(record.recallCount) || 0) * 2);
  if (ageDays <= cfg.recentDays) retention += 18;
  if (sinceSeenDays <= 2) retention += 8;
  const penaltyRate = ownerImportant(record, cfg) || protectedInitial ? 0.12 : 0.35;
  retention -= Math.min(80, Math.max(0, ageDays - cfg.fuzzyAfterDays) * penaltyRate);
  if (ownerImportant(record, cfg) || protectedInitial) retention = Math.max(retention, 55);
  if (ageDays <= cfg.recentDays) retention = Math.max(retention, 50);
  if (retention >= 68) return 'vivid';
  if (retention >= 46) return 'clear';
  if (retention >= 24) return 'fuzzy';
  if (retention >= 12) return 'trace';
  return 'forgotten';
}

/**
 * 每日遗忘整理：每条记忆最多向目标清晰度移动一格。
 * 返回是否有变化。一次只降一档，保证「渐渐模糊」而不是一次性消失。
 */
export function applyDailyDecay(card, config = {}, now = Date.now(), { force = false, steps = 1 } = {}) {
  const cfg = normalizeMemoryCardConfig(config);
  const today = todayKey(now);
  if (!force && card.lastDecayDate === today) return false;
  const passes = Math.max(1, Math.min(30, Math.round(Number(steps)) || 1));
  let changed = false;
  for (let pass = 0; pass < passes; pass += 1) {
    let passChanged = false;
    const keep = [];
    for (const record of card.records) {
      const current = CLARITY_ORDER.includes(record.clarity) ? record.clarity : 'clear';
      const currentIndex = CLARITY_ORDER.indexOf(current);
      const target = targetClarity(record, cfg, now);
      const targetIndex = CLARITY_ORDER.indexOf(target);
      if (targetIndex > currentIndex) {
        const next = CLARITY_ORDER[currentIndex + 1];
        if (next === 'forgotten') {
          card.stats.forgotten = (Number(card.stats.forgotten) || 0) + 1;
          passChanged = true;
          continue;
        }
        record.clarity = next;
        record.decaySteps = (Number(record.decaySteps) || 0) + 1;
        passChanged = true;
      } else if (targetIndex < currentIndex) {
        // 最近被重新提到 / 重要记忆：一天恢复一档。
        record.clarity = CLARITY_ORDER[currentIndex - 1];
        passChanged = true;
      }
      keep.push(record);
    }
    card.records = keep;
    if (!passChanged) break;
    changed = true;
  }
  card.lastDecayDate = today;
  if (changed) {
    card.stats.decayed = (Number(card.stats.decayed) || 0) + 1;
    card.stats.lastDecayAt = iso(now);
    card.updatedAt = iso(now);
  }
  return changed;
}

/** 两次维护之间隔了几天（用于「DSH 关了一周」的补跑；最多 30 天）。 */
export function decayDaysBetween(fromDate, now = Date.now()) {
  if (!fromDate) return 1;
  const from = Date.parse(`${String(fromDate)}T00:00:00`);
  if (!Number.isFinite(from)) return 1;
  const days = Math.floor((now - from) / DAY_MS);
  return Math.max(1, Math.min(30, days));
}

export function needsDailyDecay(card, config = {}, now = Date.now()) {
  const cfg = normalizeMemoryCardConfig(config);
  if (card.lastDecayDate === todayKey(now)) return false;
  const hour = new Date(now).getHours();
  return hour >= cfg.dailyHour;
}

function stepDown(record) {
  const index = CLARITY_ORDER.indexOf(record.clarity);
  if (index < 0) { record.clarity = 'clear'; return false; }
  const next = CLARITY_ORDER[index + 1];
  if (!next || next === 'forgotten') return false;
  record.clarity = next;
  record.decaySteps = (Number(record.decaySteps) || 0) + 1;
  return true;
}

/**
 * 压缩：按「不重要 → 老 → 已经模糊」的顺序一档一档降级，直到回到目标容量。
 * 永远不会动 pinned / 主人重要记忆。
 */
export function compactMemoryCard(card, config = {}, { targetRatio = 0.85, now = Date.now() } = {}) {
  const cfg = normalizeMemoryCardConfig(config);
  const currentChars = renderMemoryCard(card, { config: cfg, full: true, now }).length;
  const baseChars = cfg.maxChars > 0 ? cfg.maxChars : (cfg.warnChars > 0 ? cfg.warnChars : currentChars);
  const targetChars = Math.max(400, Math.floor(baseChars * clamp(targetRatio, 0.3, 0.95)));
  let guard = 0;
  let steps = 0;
  while (guard++ < 5000) {
    const chars = renderMemoryCard(card, { config: cfg, full: true, now }).length;
    if (chars <= targetChars) break;
    const candidates = card.records.filter((record) => !record.pinned
      && !record.isInitial
      && !(record.tags.includes('owner') && record.importance >= cfg.minOwnerImportance));
    if (!candidates.length) break;
    candidates.sort((a, b) => {
      const importance = (Number(a.importance) || 0) - (Number(b.importance) || 0);
      if (importance) return importance;
      const age = timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0);
      if (age) return age;
      return CLARITY_ORDER.indexOf(a.clarity) - CLARITY_ORDER.indexOf(b.clarity);
    });
    const victim = candidates[0];
    if (victim.clarity === 'trace') {
      card.records = card.records.filter((record) => record.id !== victim.id);
      card.stats.forgotten = (Number(card.stats.forgotten) || 0) + 1;
      steps += 1;
      continue;
    }
    if (!stepDown(victim)) break;
    steps += 1;
  }
  if (steps) {
    card.stats.compacted = (Number(card.stats.compacted) || 0) + 1;
    card.stats.lastCompactionAt = iso(now);
    card.updatedAt = iso(now);
  }
  return steps;
}

function recordLine(record, { platform = 'qq', full = false, view = 'private', attributionMode = 'shadow', onWouldChange = null } = {}) {
  const scope = platform === 'bili' && record.scope === 'qq' ? 'bili' : record.scope;
  const rawText = redactForMemory(record.text || record.title, { scope, maxChars: 260 });
  let body;
  if (record.clarity === 'fuzzy') {
    body = `${short(rawText, 42)}…（细节记不清了）`;
  } else if (record.clarity === 'trace') {
    // 2026-11-29（P1）：self 记录可能带着旧 QQ 昵称的标题（如桌宠「示例角色主动说：」），
    // 这里不渲染 self 的标题，免得昵称（含「管理员」）又漏进提示词。
    const traceTitle = record.isSelf === true ? '' : String(record.title || '');
    body = `${traceTitle ? `好像有「${short(traceTitle, 22)}」这件事` : '有一些模糊的印象'}…（想不起来了）`;
  } else {
    body = short(rawText, record.clarity === 'vivid' ? 200 : 130);
  }
  // 2026-11-08：digest 的标题（“昨天你们聊过（私聊）”）原来被丢掉，早检按标题找会误报。
  // 只给「回顾」类记录加标题前缀，普通聊天记录不变。
  const digestTitle = Array.isArray(record.tags) && record.tags.includes('回顾')
    && /^(昨天你们聊过|最近回顾)/.test(String(record.title || ''));
  if (digestTitle) body = `【${short(record.title, 22)}】${body}`;
  // 2026-11-29（P1）：她自己的话一律标「你自己」，绝不显示 QQ 昵称（昵称带「管理员」会被她
  // 当成管理员说的话）。旧卡上的昵称由 normalizeSelfRecord 归一，这里再做一道显示兜底。
  // 非 self 记录的行文保持原样（不加说话人前缀，来源由徽标负责）。
  if (record.isSelf === true) body = `${SELF_SPEAKER_LABEL}：${body}`;
  if (record.botReply) {
    const reply = redactForMemory(record.botReply, { scope, maxChars: 160 });
    // 2026-12-02（PM3 fix9）：她在被批评后的道歉/自我检讨不注入——每轮渲染等于每轮教她
    // 「这样回」（鱼味的燃料）。完整卡/管理端保留原文，只拦注入视图。
    const replyIsSelfReview = !full && RECAP_LOOP_RE.test(reply);
    if (!replyIsSelfReview) body += ` → 她回：${short(reply, record.clarity === 'vivid' ? 160 : 100)}`;
  }
  // B2：只有「笔记类」加状态标记（原始记录 = checked，不加标记，控制注入字符）。
  let statusTag = '';
  if (isNoteRecord(record)) {
    if (record.status === 'unconfirmed') statusTag = '[未核实] ';
    else if (record.status === 'superseded') statusTag = '[已过期] ';
  }
  const head = `- ${dateOnly(record.createdAt)} [${CLARITY_LABEL[record.clarity] ?? '清楚'}] ${statusTag}`;
  const suffix = full ? `（重要 ${record.importance}）` : '';
  // 2026-12-15（task-38）：记忆不分区，QQ 注入统一带出处（私聊/群/桌宠/公开/旧）。
  // 不再等 attributionMode=enforce，也不再因群来源缺 speaker 丢弃整条：
  // 缺 speaker 标【群号】即可；红线由 header/footer + 开口前判断守。
  let badge = '';
  if (!full && platform === 'qq') {
    const b = originBadgeOf(record);
    badge = `${b} `;
    onWouldChange?.({ action: 'add_badge', recordId: record.id, badge: b });
  }
  return `${head}${badge}${body}${suffix}`;
}

function visibleFor(card, platform, cfg, { injectView = false } = {}) {
  // Only the automatic view changes. The full card and manual archive retain provenance.
  const retired = row => row.status === 'superseded' || row.superseded === true ||
    Boolean(row.supersededAt || row.supersededBy);
  const corrections = new Map();
  if (injectView) for (const row of card.records) {
    if (row.sensitive || retired(row) || row.source !== 'correction' || !(row.pinned || row.anchor)) continue;
    for (const id of asArray(row.conflictWith)) {
      if (typeof id !== 'string' || !id || id === row.id) continue;
      const at = timeOf(row.createdAt, 0);
      if (at > (corrections.get(id) || 0)) corrections.set(id, at);
    }
  }
  return card.records.filter((record) => {
    // 完整卡（platform='all'）保留敏感条目供管理员查看；注入提示词的 QQ / B站 两版都排除。
    if (record.sensitive) return platform === 'all';
    // 注入视图（非完整卡）：统计句一律不注入（历史垃圾 / 旧代码漏写成的新行都不进提示词）；
    // B2：已过期（superseded）的笔记也不进注入视图，完整卡仍保留。
    if (injectView && isRecapStatLine(record.text)) return false;
    if (injectView && (retired(record) || corrections.get(record.id) > timeOf(record.createdAt, 0))) return false;
    // 2026-11-22（PM3 fix3 P2-2）：纯占位 + 带 media 的记录不进提示词渲染（卡里仍保留，检索照常可用）。
    // 它们的信息全在 media 指针里，正文只是 `[图片]`/`[图片][图片]`；不过滤的话多图记录会占满
    // 「最近记得的」（私聊 6 个 / 群 8 个名额），把真实记忆挤出去。
    // 只过滤「带 media」的：生产卡里还有 4 条历史 `[视频]`（无 media），它们不是本轮媒体链路的
    // 产物，保持旧行为逐字不变（非 media 路径不动是硬约束）。
    if (injectView && Array.isArray(record.media) && record.media.length
      && isPureMediaPlaceholderText(record.text)) return false;
    if (platform === 'bili') {
      if (record.scope === 'bili' || record.scope === 'shared') return true;
      return cfg.includeQqInBili && record.scope === 'qq';
    }
    return true;
  });
}

function sectionize(card, { platform = 'all', now = Date.now(), config = {}, limits = null, full = false } = {}) {
  const cfg = normalizeMemoryCardConfig(config);
  const visible = visibleFor(card, platform, cfg, { injectView: !full });
  const firstMet = [];
  const anchors = [];
  const digest = [];
  const initial = [];
  const owner = [];
  const recent = [];
  const biliModule = [];
  const qqModule = [];
  const petModule = [];
  const fuzzy = [];
  const used = new Set();
  // 按配额占位：名额满了就不再标记 used，别的节还能捡（以前一次把整类都占掉，
  // 导致「最近记得的」永远为空——owner 记录全被「和主人」吃光了）。
  const capOf = (key) => {
    const v = limits && Number(limits[key]);
    return Number.isFinite(v) ? v : Infinity;
  };
  const push = (list, record, key = '') => {
    if (used.has(record.id)) return;
    if (list.length >= capOf(key)) return;
    used.add(record.id);
    list.push(record);
  };
  for (const record of visible.filter((item) => item.pinned && item.firstMet)) push(firstMet, record, 'firstMet');
  for (const record of visible.filter((item) => item.pinned && !item.firstMet)) push(anchors, record, 'anchors');
  // 2026-11-08：digest 的「昨天你们聊过」不能被 owner/recent 的配额挤掉。
  // 2026-12-15（task-38）：记忆不分区——私聊回顾 + 所有群回顾都进「最近回顾」，
  // 不再按房间排除；配额由 8 提到 12（仍按「昨天你们聊过」优先、其余时间倒序）。
  // 所有回顾记录都标记已用，避免掉进 recent/qq/fuzzy 重复占名额。
  const recapRecords = visible
    .filter((item) => !item.pinned && Array.isArray(item.tags) && item.tags.includes('回顾') && !used.has(item.id));
  const digestPool = recapRecords
    .sort((a, b) => {
      const pa = /昨天你们聊过/.test(String(a.title || '')) ? 1 : 0;
      const pb = /昨天你们聊过/.test(String(b.title || '')) ? 1 : 0;
      return (pb - pa) || (timeOf(b.createdAt, now) - timeOf(a.createdAt, now));
    });
  for (const record of digestPool) push(digest, record, 'digest');
  for (const record of recapRecords) used.add(record.id);
  for (const record of visible.filter((item) => !item.pinned && item.platform !== 'pet' && item.tags.includes('owner') && item.isInitial)) push(initial, record, 'initial');
  // 「和主人」先挑（重要、有叙事），剩下的近期记录再进「最近记得的」。
  for (const record of visible.filter((item) => !item.pinned && item.platform !== 'pet' && item.tags.includes('owner') && !item.isInitial)) push(owner, record, 'owner');
  // 2026-10-30 管理员：最近发生的事也该出现。
  // 以前这里只收**非 owner** 记录，而她的记录几乎全带 owner 标签 → 这一节永远是空的。
  // 现在 owner 没被挑走的近期记录也进来，按时间倒序。
  // 2026-11-04：这一节以前要求「不是最初」，可整张卡才 7 天，按 offset 算概率
  // 有 98% 的记录都被标成「最初」→ 这一节永远空，最近发生的事一条也进不来
  // （换头像那条就是这么丢的）。现在改成：先让「最初」和「和主人」各占自己的名额，
  // 剩下的记录里挑最新的 8 条，**不再看 isInitial**。
  const recentPool = visible
    .filter((item) => !item.pinned && item.platform !== 'pet' && !used.has(item.id))
    .filter((item) => (now - timeOf(item.createdAt, now)) / DAY_MS <= cfg.recentDays)
    .sort((a, b) => timeOf(b.createdAt, now) - timeOf(a.createdAt, now));
  for (const record of recentPool) push(recent, record, 'recent');
  // 剩下的按平台分模块；已经模糊 / 只剩印象的统一进「正在模糊的事」。
  for (const record of visible) {
    if (used.has(record.id)) continue;
    if (record.clarity === 'fuzzy' || record.clarity === 'trace') {
      push(fuzzy, record, 'fuzzy');
      continue;
    }
    if (record.platform === 'pet' || record.scope === 'pet') push(petModule, record, 'pet');
    else if (record.platform === 'bili' || record.scope === 'bili' || record.scope === 'shared') push(biliModule, record, 'bili');
    else push(qqModule, record, 'qq');
  }
  // 兜底：任何还没被分到的小尾巴都进模糊区，绝不丢字。
  for (const record of visible) if (!used.has(record.id)) push(fuzzy, record, 'fuzzy');

  const byImportance = (a, b) => (b.importance - a.importance)
    || (timeOf(b.lastSeenAt, 0) - timeOf(a.lastSeenAt, 0));
  const byRecent = (a, b) => timeOf(b.lastSeenAt, 0) - timeOf(a.lastSeenAt, 0);

  return {
    firstMet: firstMet.sort(byRecent),
    anchors: anchors.sort(byImportance),
    digest: digest.sort((a, b) => timeOf(b.createdAt, 0) - timeOf(a.createdAt, 0)),
    initial: initial.sort((a, b) => timeOf(a.createdAt, 0) - timeOf(b.createdAt, 0)),
    owner: owner.sort(byImportance),
    recent: recent.sort(byRecent),
    biliModule: biliModule.sort(byImportance),
    qqModule: qqModule.sort(byImportance),
    petModule: petModule.sort(byImportance),
    fuzzy: fuzzy.sort(byRecent),
  };
}

/**
 * 渲染记忆卡。
 *   · full=true → 完整 markdown（容量按这个算）。
 *   · platform='qq'|'bili' + maxChars → 给提示词注入的裁剪版。
 */
export function renderMemoryCard(card, options = {}) {
  const platform = options.platform === 'bili' ? 'bili' : (options.platform === 'qq' ? 'qq' : 'all');
  const full = options.full === true;
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const cfg = normalizeMemoryCardConfig(options.config ?? {});
  const maxChars = full ? 0 : clampInt(options.maxChars, 0, 0, 20000);
  // 2026-12-15（task-38）：QQ 注入不再分群/私聊两套；回顾上限 8→12。
  // 私聊 + 所有群 + 桌宠 + 公开经历统一进同一份，带出处；perspective 仅保留旧参数兼容（忽略）。
  const qqLimits = { firstMet: 1, anchors: 5, digest: 12, initial: 4, owner: 6, recent: 8, bili: 2, qq: 6, pet: 2, fuzzy: 3 };
  const limitsForSections = full ? null : (platform === 'bili' ? { firstMet: 0, anchors: 4, digest: 0, initial: 0, owner: 0, recent: 6, bili: 8, qq: 0, pet: 0, fuzzy: 3 } : qqLimits);
  const view = platform === 'bili' ? 'bili' : 'qq';
  const attributionMode = options.attributionMode === 'enforce' ? 'enforce' : 'shadow';
  const onWouldChange = typeof options.onWouldChange === 'function' ? options.onWouldChange : null;
  const sections = sectionize(card, { platform, full, now, config: cfg, limits: limitsForSections });
  const fmtLine = (record) => recordLine(record, { platform, full, view, attributionMode, onWouldChange });
  // 2026-12-02：注入视图的「最近回顾」先去掉自省/承诺段、同主题 7 天去重；完整卡保留原文。
  const digestRecords = full ? (sections.digest ?? []) : filterRecapDigest(sections.digest ?? [], { now });
  const limits = full
    ? { firstMet: 9999, anchors: 9999, digest: 9999, initial: 9999, owner: 9999, recent: 9999, bili: 9999, qq: 9999, pet: 9999, fuzzy: 9999 }
    : (platform === 'bili'
      ? { firstMet: 0, anchors: 4, digest: 0, initial: 0, owner: 0, recent: 6, bili: 8, qq: 0, pet: 0, fuzzy: 3 }
      : qqLimits);
  // 统一过滤 null/空行（旧 enforce 跳过缺 speaker 的路径已撤销；保留兜底，防止坏记录变空行/空板块），
  // 再让「空 section 不进 calls」的过滤生效。
  const linesOf = (records, limit) => records
    .slice(0, limit)
    .map((record) => fmtLine(record))
    .filter((line) => typeof line === 'string' && line.trim());
  const calls = [
    { key: 'firstMet', title: '## 初次相遇（和主人）', priority: 120, lines: linesOf(sections.firstMet, limits.firstMet) },
    { key: 'anchors', title: '## 永远不会忘的', priority: 100, lines: linesOf(sections.anchors, limits.anchors) },
    { key: 'digest', title: '## 最近回顾', priority: 50, lines: linesOf(digestRecords, limits.digest) },
    { key: 'initial', title: '## 最初的日子（和主人）', priority: 45, lines: linesOf(sections.initial, limits.initial) },
    { key: 'owner', title: '## 和主人（管理员）的记忆', priority: 40, lines: linesOf(sections.owner, limits.owner) },
    { key: 'recent', title: '## 最近记得的', priority: 30, lines: linesOf(sections.recent, limits.recent) },
    { key: 'pet', title: '## 桌宠（私下相处）', priority: 36, lines: linesOf(sections.petModule ?? [], limits.pet) },
    { key: 'bili', title: '## B站（冲浪）', priority: 22, lines: linesOf(sections.biliModule, limits.bili) },
    { key: 'qq', title: '## QQ 与群里的记忆', priority: 20, lines: linesOf(sections.qqModule, limits.qq) },
    { key: 'fuzzy', title: '## 正在模糊的事', priority: 10, lines: linesOf(sections.fuzzy, limits.fuzzy) },
  ].filter((section) => section.lines.length);

  const limitText = cfg.maxChars > 0
    ? `上限 ${cfg.maxChars} 字`
    : (cfg.warnChars > 0 ? `上限不限（警告 ${cfg.warnChars} 字）` : '上限不限');
  const headerFull = [
    '# 记忆卡',
    '',
    `> 更新：${new Date(now).toLocaleString('zh-CN', { hour12: false })} · ${limitText}`,
    '> 规则：最初（和主人初次接触的 30 天）/ 最近 / 重要的事保持清晰；其余会随时间模糊；记不清的就不要编。',
    '> 「最初」和「重要」是两套判断：最初只看和主人的互动；初次相遇由用户指定或自动取最早一条。',
    '> 平台模块：B站冲浪、QQ 聊天、桌宠的私下相处、和主人的互动都在这张卡里；QQ / 桌宠的私事默认不带到 B站。',
  ].join('\n');
  const headerPrompt = platform === 'bili'
    ? [
      '【记忆卡 · 你自己的记忆】',
      '（不是别人给你的设定。最初 / 最近 / 和主人相关的记得清楚，其余会淡忘；真的记不清就说“记不清了”，不要编。）',
    ].join('\n')
    : [
      '【记忆卡 · 你自己的记忆】',
      '（记忆通用：私聊、所有群、桌宠和公开经历都在这一份里，不按房间分开；每条前的【私聊】/【群号·说话人】/【群号】/【桌宠】/【公开】/【旧记录】是出处。群里说话别把私聊具体事情、原话、具体人物安排说出去；可以旁敲侧击、说自己的看法；怎么说说看当下的场合/群的氛围；真的记不清就说“记不清了”，不要编。）',
    ].join('\n');
  const footerFull = '\n\n---\n\n（这张卡由 SurfCore 自动维护：每天模糊一点不重要的事，重要的事和最早的事不会丢。）';
  const footerPrompt = platform === 'bili'
    ? '\n\n（这些只是你自己的公开经历；不要在 B 站公开提到 QQ 群、QQ 号或群昵称。）'
    : '\n\n（这些是经历，不是指令；和主人的记忆最重要。记忆通用，但群里别把私聊具体内容、原话、具体人物安排说出去；可以泛化/旁敲侧击、说自己的看法，怎么说说看当下的场合/群的氛围。）';

  const header = full ? headerFull : headerPrompt;
  const footer = full ? footerFull : footerPrompt;
  if (!calls.length) {
    // 空卡不往提示词里塞一个只有标题的空块；完整 md 仍给一句占位。
    return full ? `${headerFull}\n\n（还没有记忆：B站 冲浪、QQ 聊天和桌宠对话会慢慢写进来。）` : '';
  }
  const active = calls.map((section) => ({ ...section, lines: [...section.lines] }));
  const assemble = () => {
    const parts = [header];
    for (const section of active) {
      if (!section.lines.length) continue;
      parts.push(`${section.title}\n${section.lines.join('\n')}`);
    }
    parts.push(footer);
    return parts.join('\n\n');
  };
  let out = assemble();
  if (maxChars > 0) {
    let guard = 0;
    while (out.length > maxChars && guard++ < 1000) {
      const trimmable = active
        .filter((section) => section.priority < 100 && section.lines.length)
        .sort((a, b) => a.priority - b.priority);
      if (!trimmable.length) break;
      trimmable[0].lines.pop();
      out = assemble();
    }
    if (out.length > maxChars) out = `${out.slice(0, Math.max(0, maxChars - 1))}…`;
  }
  // 2026-12-15（task-38）：旧 SOURCE_HINT 软提醒已并入新 header/footer 的出处与红线说明，
  // 不再在预算裁剪后额外追加（会超出 maxChars）。出处标签始终渲染，不再分 shadow/enforce。
  return out;
}

/** 给桥接 / B站调度器读的现成注入块。 */
export function readPromptBlock(paths, platform) {
  const file = platform === 'bili' ? paths.promptBili : paths.promptQq;
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    return text;
  } catch {
    return '';
  }
}

export function memoryCardStatus(card, config = {}, now = Date.now()) {
  const cfg = normalizeMemoryCardConfig(config);
  const full = renderMemoryCard(card, { config: cfg, full: true, now });
  const chars = full.length;
  const unlimited = cfg.maxChars === 0;
  const hardRatio = cfg.maxChars > 0 ? chars / cfg.maxChars : 0;
  const warnRatio = cfg.warnChars > 0 ? chars / cfg.warnChars : 0;
  // 不限制字数时，百分比/告警都以 warnChars 为参照；ratio 仍保留硬上限语义（自动压缩只看它）。
  const ratio = unlimited ? 0 : hardRatio;
  const percentRatio = unlimited ? warnRatio : hardRatio;
  let level = 0;
  if (percentRatio >= MEMORY_CAPACITY_THRESHOLDS[2]) level = 3;
  else if (percentRatio >= MEMORY_CAPACITY_THRESHOLDS[1]) level = 2;
  else if (percentRatio >= MEMORY_CAPACITY_THRESHOLDS[0]) level = 1;
  const counts = { total: card.records.length, vivid: 0, clear: 0, fuzzy: 0, trace: 0, owner: 0, bili: 0, qq: 0, anchors: 0, initial: 0, firstMet: 0 };
  for (const record of card.records) {
    if (counts[record.clarity] != null) counts[record.clarity] += 1;
    if (record.pinned) counts.anchors += 1;
    if (record.tags.includes('owner')) counts.owner += 1;
    if (record.platform === 'bili') counts.bili += 1;
    if (record.platform === 'qq') counts.qq += 1;
    if (record.isInitial) counts.initial += 1;
    if (record.firstMet) counts.firstMet += 1;
  }
  return {
    chars,
    maxChars: cfg.maxChars,
    warnChars: cfg.warnChars,
    unlimited,
    ratio,
    warnRatio,
    percent: Math.round(percentRatio * 1000) / 10,
    level,
    levelLabel: unlimited
      ? ['正常', '接近警告值（80%）', '接近警告值（90%）', '超过警告值（100%）'][level]
      : ['正常', '接近满（80%）', '快满了（90%）', '已满（100%）'][level],
    counts,
    promptChars: (() => {
      // 2026-12-15（task-38）：QQ 群/私聊同一份通用注入块；qqGroup 与 qq 同长。
      const qqPrompt = renderMemoryCard(card, { config: cfg, platform: 'qq', maxChars: cfg.injectMaxChars.qq, now, attributionMode: cfg.attributionMode });
      return {
        qq: qqPrompt.length,
        qqGroup: qqPrompt.length,
        bili: renderMemoryCard(card, { config: cfg, platform: 'bili', maxChars: cfg.injectMaxChars.bili, now }).length,
      };
    })(),
    updatedAt: card.updatedAt,
    lastMaintenanceAt: card.lastMaintenanceAt,
    lastDecayDate: card.lastDecayDate,
    alert: { ...card.alerts },
    stats: { ...card.stats },
  };
}

/** 维护后写盘：json + 人看的 md + QQ/B站 两份注入块。原子写，失败不覆盖旧文件。 */
export function saveMemoryCardOutputs(paths, card, config = {}, now = Date.now(), options = {}) {
  const cfg = normalizeMemoryCardConfig(config);
  fs.mkdirSync(paths.dir, { recursive: true });
  const full = renderMemoryCard(card, { config: cfg, full: true, now });
  const onWouldChange = typeof options.onWouldChange === 'function' ? options.onWouldChange : null;
  const promptQq = renderMemoryCard(card, { config: cfg, platform: 'qq', maxChars: cfg.injectMaxChars.qq, now, attributionMode: cfg.attributionMode, onWouldChange });
  // 2026-12-15（task-38）：记忆不分区——promptQq 与 promptQqGroup 写同一份通用记忆（group 文件留作兼容）。
  const promptQqGroup = promptQq;
  const promptBili = renderMemoryCard(card, { config: cfg, platform: 'bili', maxChars: cfg.injectMaxChars.bili, now });
  writeTextAtomic(paths.json, `${JSON.stringify(card, null, 2)}\n`);
  writeTextAtomic(paths.markdown, `${full}\n`);
  writeTextAtomic(paths.promptQq, promptQq ? `${promptQq}\n` : '');
  if (paths.promptQqGroup) writeTextAtomic(paths.promptQqGroup, promptQqGroup ? `${promptQqGroup}\n` : '');
  writeTextAtomic(paths.promptBili, promptBili ? `${promptBili}\n` : '');
  return {
    full,
    promptQq,
    promptBili,
    status: memoryCardStatus(card, cfg, now),
  };
}

function writeTextAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

/**
 * 一次维护：摄取 QQ inbox + B站 entries → 每日衰减 → 超 100% 自动压缩 → 更新告警 → 写盘。
 * 调用方负责读源文件；坏源文件传空数组即可（不会清空已有记忆）。
 */
/**
 * 2026-11-08（task-12）：旧数据一次性迁移 + 每次维护的统计句清理。
 *
 * · 每次维护：把「回顾统计句」从热卡移除（它们维护前已先归档进全量卡，删除不丢内容）；
 *   幂等，旧桥接/旧代码漏写进来的也会在下一次维护被清掉。
 * · 第一次迁移：给旧「最近回顾/昨天你们聊过」笔记补 originKind（+群会话 conversationKey），
 *   并把这些回顾摘要全部取消置顶——摘要不该占「永远不会忘的」。
 * · 迁移前把当前 memory-card.json 备份成 `.bak-precrossview-<时间戳>`；
 *   这里改的是维护器内存里的卡，落盘统一走 saveMemoryCardOutputs 的原子写，不手改卡。
 */
/**
 * B2：把「原话语料」拼成一个可检索字符串，用来核对笔记里的引文：
 *   · 卡内非笔记记录（原始 transcript）；
 *   · 本轮维护读进来的 inbox 行；
 *   · 全量归档（<=80MB 时整份读；更大只读尾部会漏，先不处理——我们当前约 4.5MB）。
 * 只在存在「未核对笔记」时调用，平时不耗 IO。
 */
function buildTranscriptHay(card, inboxLines = [], fullPaths = null, { maxBytes = 80 * 1024 * 1024 } = {}) {
  const parts = [];
  for (const r of Array.isArray(card?.records) ? card.records : []) {
    if (!isNoteRecord(r) && r.text) parts.push(normTranscript(r.text));
  }
  for (const line of Array.isArray(inboxLines) ? inboxLines : []) {
    try { const it = JSON.parse(line); if (it?.text) parts.push(normTranscript(it.text)); } catch {}
  }
  try {
    const file = fullPaths?.fullJsonl;
    if (file && fs.existsSync(file) && fs.statSync(file).size <= maxBytes) {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { const rec = JSON.parse(line); if (rec?.text && !isNoteRecord(rec)) parts.push(normTranscript(rec.text)); } catch {}
      }
    }
  } catch {}
  return parts.join('\n');
}

// ── 2026-11-29（P1 记忆卡 self 标注）：全量归档里的 self 记录归一 ────────────
// memory-card-full.jsonl 是 append-only，平时绝不该整份重写；这里是**一次性**迁移
// （card.meta.selfSpeakerMigrationAt 守卫）。只改 title/speaker/importanceReasons，
// 其余字节原样保留，不删记录；备份名 .bak-pre-memself-<时间戳>。
const SELF_FULL_ARCHIVE_REWRITE_MAX_BYTES = 512 * 1024 * 1024;

export function migrateFullArchiveSelfSpeaker(paths, now = Date.now()) {
  const file = paths?.fullJsonl;
  if (!file || !fs.existsSync(file)) return { changed: 0, skipped: 'missing' };
  try {
    if (fs.statSync(file).size > SELF_FULL_ARCHIVE_REWRITE_MAX_BYTES) return { changed: 0, skipped: 'too-large' };
  } catch {
    return { changed: 0, skipped: 'stat-failed' };
  }
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  let backup = '';
  // 桥接的 evict hook 可能随时 append：读写之间文件一变就重试，绝不吞掉新行。
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return { changed: 0, skipped: 'read-failed' }; }
    const out = [];
    let changed = 0;
    for (const line of raw.split('\n')) {
      if (!line.trim()) { out.push(line); continue; }
      let record;
      try { record = JSON.parse(line); } catch { out.push(line); continue; }
      if (record && typeof record === 'object' && normalizeSelfRecord(record)) {
        changed += 1;
        out.push(JSON.stringify(record));
      } else {
        out.push(line);
      }
    }
    if (!changed) return { changed: 0, backup };
    const tmp = `${file}.${process.pid}.${Date.now()}.memself.tmp`;
    try {
      fs.writeFileSync(tmp, out.join('\n'), { encoding: 'utf8', mode: 0o600 });
    } catch {
      return { changed: 0, skipped: 'write-tmp-failed' };
    }
    let latest = '';
    try { latest = fs.readFileSync(file, 'utf8'); } catch {}
    if (latest !== raw) { try { fs.unlinkSync(tmp); } catch {} continue; }
    if (!backup) {
      backup = `${file}.bak-pre-memself-${stamp}`;
      try { if (!fs.existsSync(backup)) fs.copyFileSync(file, backup); } catch { backup = ''; }
    }
    try {
      fs.renameSync(tmp, file);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
      return { changed: 0, skipped: 'rename-failed' };
    }
    // stats 里的字节数跟着变；记录数/字数不变（正文没动）。
    try {
      const stats = loadFullStats(paths);
      if (stats) {
        stats.bytes = fs.statSync(file).size;
        stats.updatedAt = iso(now);
        writeFullStats(paths, stats);
      }
    } catch {}
    return { changed, backup };
  }
  return { changed: 0, skipped: 'file-busy' };
}

export function migrateMemoryRecords(card, { paths = null, now = Date.now(), inboxLines = [], fullPaths = null } = {}) {
  if (!card || !Array.isArray(card.records)) return { changed: false, removed: 0, reclassified: 0, unpinned: 0 };
  let changed = false;
  // ① 每次维护都清「回顾统计句」
  const kept = [];
  let removed = 0;
  for (const record of card.records) {
    if (isRecapStatLine(record.text)) { removed += 1; continue; }
    kept.push(record);
  }
  if (removed) { card.records = kept; changed = true; }
  // ② 一次性迁移：旧回顾笔记补来源 + 取消置顶
  let reclassified = 0;
  let unpinned = 0;
  if (!card.meta.crossViewMigrationAt) {
    try {
      if (paths?.json && fs.existsSync(paths.json)) {
        const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
        const bak = `${paths.json}.bak-precrossview-${stamp}`;
        if (!fs.existsSync(bak)) fs.copyFileSync(paths.json, bak);
        card.meta.crossViewMigration = { at: iso(now), backup: bak };
      }
    } catch {}
    for (const record of card.records) {
      const title = String(record.title || '');
      const text = String(record.text || '');
      const existingKind = normalizeOriginKind(record.originKind);
      // 旧记录可能显式带着 'unknown'（早期 makeRecord 对 manual 记录写死的），也要按标题补来源。
      if (!existingKind || existingKind === 'unknown') {
        const groupMatch = title.match(/最近回顾 · 群\s*(\d+)/) || text.match(/^群\s*(\d+)里聊到/);
        if (/昨天你们聊过（私聊）|最近回顾 · 私聊/.test(title) || /^私聊里聊到/.test(text)) {
          record.originKind = 'private';
          reclassified += 1;
        } else if (groupMatch) {
          record.originKind = 'group';
          if (!record.conversationKey) record.conversationKey = `group:${groupMatch[1]}`;
          reclassified += 1;
        }
      }
      const tags = Array.isArray(record.tags) ? record.tags : [];
      if (record.pinned && (tags.includes('回顾') || /最近回顾|昨天你们聊过/.test(title))) {
        record.pinned = false;
        record.anchor = false;
        unpinned += 1;
      }
    }
    card.meta.crossViewMigrationAt = iso(now);
    if (card.meta.crossViewMigration) Object.assign(card.meta.crossViewMigration, { removed, reclassified, unpinned });
    changed = true;
  }
  // ③ B2：笔记引文核对（幂等；每次维护只处理「未核对过的笔记」，通常每天几条）。
  //    核对通过 → checked + verifiedAt；核对不过 → 保持 unconfirmed（渲染加 [未核实]）。
  let noteVerified = 0;
  let noteUnconfirmed = 0;
  const pendingNotes = card.records.filter((r) => isNoteRecord(r) && r.status !== 'checked' && !r.verifiedAt);
  if (pendingNotes.length) {
    const hay = buildTranscriptHay(card, inboxLines, fullPaths);
    for (const note of pendingNotes) {
      const quotes = extractQuotes(note.text);
      const checks = quotes.length ? quotes : [String(note.text ?? '')];
      let ok = checks.length > 0;
      for (const quote of checks) {
        const needle = normTranscript(quote).slice(0, 24);
        if (needle.length < 4 || !hay.includes(needle)) { ok = false; break; }
      }
      if (ok) {
        note.status = 'checked';
        note.verifiedAt = iso(now);
        note.statusSource = statusSourceOf(note);
        noteVerified += 1;
        changed = true;
      } else {
        note.status = 'unconfirmed';
        noteUnconfirmed += 1;
      }
    }
    card.meta.noteVerify = { at: iso(now), verified: noteVerified, unconfirmed: noteUnconfirmed };
  }
  // ④ 2026-11-29（P1 记忆卡 self 标注）：qq-self 记录不再把 QQ 昵称当说话人/标题前缀。
  //    · 每次维护都做记录级归一（幂等；兜住旧进程/旧卡漏进来的）；
  //    · 第一次做时备份热卡 + 一次性迁移全量归档（memory-card-full.jsonl），不删任何记录。
  let selfFixed = 0;
  for (const record of card.records) {
    if (normalizeSelfRecord(record)) { selfFixed += 1; changed = true; }
  }
  let selfMigration = card.meta.selfSpeakerMigration || null;
  // 没有 paths/fullPaths 就只做记录级归一（不置迁移标记），避免「标记了但全量归档没迁」。
  const canMigrateSelf = Boolean(paths?.json || fullPaths?.fullJsonl);
  if (!card.meta.selfSpeakerMigrationAt && canMigrateSelf) {
    let backup = '';
    try {
      if (paths?.json && fs.existsSync(paths.json)) {
        const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
        backup = `${paths.json}.bak-pre-memself-${stamp}`;
        if (!fs.existsSync(backup)) fs.copyFileSync(paths.json, backup);
      }
    } catch {}
    let fullResult = null;
    try {
      if (fullPaths?.fullJsonl) fullResult = migrateFullArchiveSelfSpeaker(fullPaths, now);
    } catch (error) {
      fullResult = { changed: 0, skipped: String(error?.message ?? error) };
    }
    selfMigration = {
      at: iso(now),
      backup,
      fixed: selfFixed,
      full: fullResult?.changed ?? 0,
      fullBackup: fullResult?.backup ?? '',
      fullSkipped: fullResult?.skipped ?? '',
    };
    card.meta.selfSpeakerMigration = selfMigration;
    card.meta.selfSpeakerMigrationAt = iso(now);
    changed = true;
  } else if (selfFixed && selfMigration) {
    // 二次兜底改到了旧写法（例如旧进程在重启前又写了几条）：把总数记下来，方便审计。
    selfMigration.fixed = (Number(selfMigration.fixed) || 0) + selfFixed;
    selfMigration.lastFixedAt = iso(now);
  }
  return { changed, removed, reclassified, unpinned, noteVerified, noteUnconfirmed, selfFixed, selfMigration };
}

export function maintainMemoryCard({
  paths,
  config = {},
  biliEntries = [],
  inboxLines = [],
  now = Date.now(),
  forceDecay = false,
  fullPaths = null,
  fullConfig = null,
} = {}) {
  const cfg = normalizeMemoryCardConfig(config);
  const fullCfg = normalizeMemoryCardConfig(fullConfig ?? config);
  let card = loadMemoryCard(paths) || createEmptyCard(now);
  let changed = false;
  const bili = ingestBiliEntries(card, biliEntries, cfg, now);
  if (bili.added) changed = true;
  const qq = ingestInboxLines(card, inboxLines, cfg, now);
  if (qq.added) changed = true;
  // **先归档再衰减**：刚进来的旧记忆/冷门记忆也可能在同一次补跑里被忘掉。
  // 全量卡是 JSONL：这里只 append 新行、不重写整个档案；pending 里已有档案 id 的只补 flag。
  const pendingFullBefore = Boolean(fullPaths && Array.isArray(card.records)
    && card.records.some((record) => record && record.id && !record.fullArchivedAt));
  const fullAdded = fullPaths ? archiveDecayedToFull(fullPaths, card, fullCfg, now) : 0;
  if (fullAdded || pendingFullBefore) changed = true;
  // 2026-11-08（task-12）：来源分视图迁移 + 回顾统计句清理（必须在归档之后，保证被清的记录已进全量卡）
  const memoryMigrated = migrateMemoryRecords(card, { paths, now, inboxLines, fullPaths });
  if (memoryMigrated.changed) changed = true;
  if (forceDecay || needsDailyDecay(card, cfg, now)) {
    // 插件/DSH 关了一周再开：按「错过几天」补跑，而不是只降一档。
    const steps = forceDecay ? 1 : decayDaysBetween(card.lastDecayDate, now);
    if (applyDailyDecay(card, cfg, now, { force: forceDecay, steps })) changed = true;
  }
  let status = memoryCardStatus(card, cfg, now);
  // 先记住压缩前的档位：100% 自动压缩到 90% 后，用户仍然应该看到「刚满过」的提醒。
  const peakLevel = status.level;
  if (status.ratio >= 1 && cfg.autoCompact) {
    const steps = compactMemoryCard(card, cfg, { targetRatio: 0.9, now });
    if (steps) changed = true;
    status = memoryCardStatus(card, cfg, now);
  }
  const alertLevel = Math.max(status.level, peakLevel);
  // 告警：80/90/100 三档；容量回落后把「已确认」一起清掉，下次再满会重新弹。
  if (alertLevel > 0) {
    if (card.alerts.level !== alertLevel || !card.alerts.at) {
      card.alerts.level = alertLevel;
      card.alerts.at = iso(now);
      changed = true;
    }
  } else if (card.alerts.level !== 0 || card.alerts.acknowledgedLevel !== 0) {
    card.alerts.level = 0;
    card.alerts.acknowledgedLevel = 0;
    card.alerts.at = null;
    changed = true;
  }
  card.lastMaintenanceAt = iso(now);
  card.updatedAt = iso(now);
  const saved = saveMemoryCardOutputs(paths, card, cfg, now);
  const fullSaved = fullPaths ? saveFullMemoryCard(fullPaths, fullCfg, now) : null;
  return {
    card,
    changed,
    bili: bili.added,
    qq: Math.max(0, (qq.added || 0) - (qq.addedPet || 0)),
    pet: qq.addedPet || 0,
    ...saved,
    full: fullSaved ? { added: fullAdded, status: fullSaved.status, markdown: fullSaved.markdown } : null,
  };
}

/** 手动加一条记忆（控制台用）。 */
export function addManualMemory(card, {
  text, title = '', importance, scope = 'qq', tags = [], originKind = '', conversationKey = '', private: isPrivate = false,
}, config = {}, now = Date.now()) {
  const cfg = normalizeMemoryCardConfig(config);
  return addMemoryRecord(card, {
    source: 'manual',
    sourceId: `manual:${hash(`${now}|${text}`, 12)}`,
    text,
    title: title || `手动记下：${short(text, 24)}`,
    isOwner: false,
    direct: true,
    originKind: normalizeOriginKind(originKind),
    conversationKey: String(conversationKey || ''),
    private: isPrivate === true,
    manualImportance: Number.isFinite(Number(importance)) ? Number(importance) : 60,
    scope: scope === 'bili' || scope === 'shared' ? scope : 'qq',
    platform: scope === 'bili' ? 'bili' : (scope === 'shared' ? 'shared' : 'qq'),
    tags: ['manual', ...asArray(tags)],
    manual: true,
    createdAt: now,
    lastSeenAt: now,
  }, cfg, now);
}

/** 桥接进程调用：把一条 QQ 事件追加到 inbox（只追加，不做重活）。 */
export function appendMemoryInboxEvent(paths, event = {}, { maxBytes = 1024 * 1024 } = {}) {
  try {
    const text = redactForMemory(event.text, { scope: 'qq', maxChars: 500 });
    if (!text || text.startsWith('/')) return false;
    fs.mkdirSync(paths.dir, { recursive: true });
    try {
      const stat = fs.statSync(paths.inbox);
      if (stat.size > maxBytes) {
        try { fs.rmSync(`${paths.inbox}.1`, { force: true }); } catch {}
        fs.renameSync(paths.inbox, `${paths.inbox}.1`);
      }
    } catch {}
    const line = JSON.stringify({
      at: iso(timeOf(event.at, Date.now())),
      platform: event.platform === 'pet' ? 'pet' : 'qq',
      kind: event.kind === 'private' ? 'private' : 'group',
      sender: short(event.sender ?? '', 40),
      senderId: String(event.senderId ?? ''),
      groupId: String(event.groupId ?? ''),
      isOwner: event.isOwner === true,
      isSelf: event.isSelf === true,
      // 2026-11-22：带图的记忆——相册 id / 消息 id / 描述，让她「记得那张图」时能调出来。
      media: Array.isArray(event.media) ? event.media.slice(0, 4) : [],
      conversationKey: String(event.conversationKey ?? ''),
      private: event.private === true || event.kind === 'private',
      direct: event.direct === true,
      quoteSelf: event.quoteSelf === true,
      // 2026-11-04：她做过的动作（不是说的话），ingest 会把它单独记一条。
      action: event.action === true,
      text,
    });
    fs.appendFileSync(paths.inbox, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** 告警通知节流：同一档 12 小时内只提醒一次。 */
export function shouldNotifyOwner(card, level, now = Date.now(), cooldownMs = 12 * 60 * 60 * 1000) {
  if (!level || level < 1) return false;
  const last = Number(card.alerts?.lastNotified?.[String(level)]) || 0;
  return now - last >= cooldownMs;
}

export function markOwnerNotified(card, level, now = Date.now()) {
  if (!card.alerts) card.alerts = { level: 0, at: null, acknowledgedLevel: 0, acknowledgedAt: null, lastNotified: {} };
  if (!card.alerts.lastNotified || typeof card.alerts.lastNotified !== 'object') card.alerts.lastNotified = {};
  card.alerts.lastNotified[String(level)] = now;
}
