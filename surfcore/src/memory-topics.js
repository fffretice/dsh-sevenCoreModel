// 记忆主题层（2026-11-06）
// 起因：claude cookbook 的「dreaming」把记忆做成 wiki 式小文件 + _index.md，
// 下次会话只读挂载。我们的卡是 2000 条平铺记录、注入只能截 2800 字。
// 这里补一层「按主题切文件 + 索引」：索引必看，细节按需读。
//
// 结构：
//   memory/topics/_index.md        一行一主题
//   memory/topics/<主题>.md        带日期的事实行，旧的可以被标 superseded
//   memory/runs/<时间戳>.json      每次重建改了哪些文件（可审计）
//   memory/runs/snapshots/<时间戳>/  重建前的旧文件
import fs from 'node:fs';
import path from 'node:path';
// 2026-12-15（task-38，记忆不分区）：默认/all 统一读全量主题（私聊+所有群），all 带出处；
// 显式 view='group' 仅保留旧群视角过滤兼容旧调用；来源判断复用 memory-card 的 originKindOf/originBadgeOf。
import { isNoteRecord, isPureMediaPlaceholderText, originBadgeOf, originKindOf, resolveMemoryCardPaths } from './memory-card.js';
// 2026-11-22：主题事实行要能标出「这条记忆带图」——指针落回相册路径的逻辑在 memory-media。
import { DEFAULT_ALBUM_DIR, formatMediaMarker, projectMediaList } from './memory-media.js';
// 2026-11-29（P1 记忆卡 self 标注）：主题行也要标「谁说的/谁发的」，她自己的记录一律「你自己」——
// 她的 QQ 昵称里带「管理员」，直接写进主题页会被她当成管理员说的。
import { SELF_SPEAKER_LABEL } from './memory-attribution.js';

// 核心主题：管理员定的那几个（B 方案）。keywords 越靠前权重越高。
export const CORE_TOPICS = [
  { name: '群友A', keywords: ['群友A'] },
  { name: '头像', keywords: ['头像', 'qlogo', '自拍'] },
  { name: '学马', keywords: ['学马', '学园偶像大师', '卡池', 'フェス', '初星'] },
  { name: '群里的规矩', keywords: ['群里别', '不在群里', '别在群里', '私聊', '转述', '规矩', '规则'] },
  { name: '玩闹', keywords: ['啵', '逗', '玩笑', '耍赖', '欺负', '损'] },
  { name: '表情包', keywords: ['表情'] },
  { name: 'B站和兴趣', keywords: ['B站', 'bili', '视频'] },
  { name: '画画', keywords: ['画画', '画一', '画了', '生图', '出图', '画张'] },
  { name: '这台机器', keywords: ['DSH', '助手', '桥接', 'token', '额度'] },
];

// 2026-11-22（PM3 fix3 P1-3 兜底）：带 media 但没命中任何核心主题的记录（纯图/图文混排）归到这里。
// 不加兜底的话，发图人昵称不含核心关键词（如「小夜from野指针」）时纯媒体记忆进不了任何主题，
// 事后 searchTopics 永远搜不到——P0-1 等于白做。
export const FALLBACK_TOPIC = '看过的图';

// 参与主题文件重建/索引的主题集合 = 核心主题 + 兜底主题。
// 兜底主题没有关键词（只由 classifyRecord 的兜底分支产出），所以不混进 CORE_TOPICS 的关键词循环；
// 放进这里是为了让 rebuildTopics 给它建文件、索引/累积/群视角都沿用既有逻辑。
const REBUILD_TOPICS = [...CORE_TOPICS, { name: FALLBACK_TOPIC, keywords: [] }];

const MAX_FACTS_PER_TOPIC = 40;

// 2026-11-22（PM3 fix P1-2）：「一条事实正文多宽」是写盘 + 建媒体索引 + 追加写入三处共用的口径，
// 以前是三个字面量 80 + 一个 120 的第二个写入器，>80 字的事实行就永远对不上媒体索引（静默丢图）。
// 收成单源常量：以后要调宽度只改这里，三处自动一致。检索侧 mediaKeyText 的 120 是历史长行兜底，
// 新写入的事实行都 ≤ FACT_TEXT_MAX，那里不会触发（旧长行匹配问题见 P2-1，不在本次范围）。
export const FACT_TEXT_MAX = 80;

// 「状态型」主题：只有最新一条算数，旧的要标成已被取代（CLAUDE cookbook 里那条「事实会过期」）。
const STATE_TOPICS = new Set(['头像']);

export function resolveTopicPaths(memoryDir) {
  const dir = path.join(memoryDir, 'topics');
  const runs = path.join(memoryDir, 'runs');
  return {
    dir,
    index: path.join(dir, '_index.md'),
    // 群聊视角索引：只含「群里能说」的样本；没有合适样本的主题不列（task-12）。
    indexGroup: path.join(dir, '_index-group.md'),
    runs,
    snapshots: path.join(runs, 'snapshots'),
  };
}

function safeName(name) {
  return String(name || '').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) || '未命名';
}

function dayOf(record) {
  return String(record?.createdAt || '').slice(0, 10) || '';
}

/** 把一条记录归类到主题；命中多个取第一个（核心主题按顺序优先），都没命中再按「带图」兜底。 */
export function classifyRecord(record) {
  const body = `${record?.title || ''} ${record?.text || ''}`;
  for (const t of CORE_TOPICS) {
    if (t.keywords.some((k) => body.includes(k))) return t.name;
  }
  // 2026-11-22（PM3 fix3 P1-3 兜底）：只对带 media 的记录兜底（纯图/图文混排）；
  // 普通文字记录没命中核心主题时仍返回 ''，行为逐字不变。
  if (Array.isArray(record?.media) && record.media.length) return FALLBACK_TOPIC;
  return '';
}

// 2026-11-22（PM3 fix2 P1-3）：纯图/纯视频记忆的正文只是占位符（`[图片]`/`[视频]`），
// 真正有信息的是「谁发的」。主题行（rebuildTopics）和媒体索引（buildRecallMediaIndex）必须
// 用同一个口径，否则主题行永远匹配不到 📎：
//   · 占位正文 + 带 media + 有 speaker → `群友A：[图片]`——她搜群友名字能捞到「他发过图」这类记忆；
//   · 没有 speaker / 不是占位正文 / 占位但没 media → 原样返回（非占位记录的行文逐字不变，这是硬约束）。
// 必须要求 media：卡里还有历史遗留的纯文本 `[视频]` 记录（无 media，且「视频」命中 B站主题关键词），
// 给它们加前缀会和主题页里已累积的旧行 `[视频]` 撞成两行——那不是本次要修的「纯媒体记忆」。
// 占位判定收口到 memory-card 的 isPureMediaPlaceholderText（提示词/主题/回顾三处同源），
// 占位集合只有图片/视频：纯表情/转发/拍一拍不会带 media 进记忆（bridge 纯媒体分支不收表情）。

/** 一条记录的事实正文（归一化空白 + 压到 FACT_TEXT_MAX；带 media 的占位正文加 speaker 前缀）。 */
function factTextOf(record) {
  const text = String(record?.text || '').replace(/\s+/g, ' ').trim().slice(0, FACT_TEXT_MAX);
  // 2026-11-22（PM3 fix3 P2-2）：正则从「单个占位」扩成「纯占位序列」——
  // 一条消息 2 张图时正文是 `[图片][图片]`，以前匹配不上就不加 speaker，
  // 主题行变成没有发送人的 `[图片][图片]`，按群友名字搜不到，不同人同日还会并成一行。
  if (!isPureMediaPlaceholderText(text)) return text;
  if (!Array.isArray(record?.media) || !record.media.length) return text;
  // 2026-11-29（P1）：self 记录的 sender 不能当说话人——统一「你自己」，绝不显示 QQ 昵称。
  const speaker = record?.isSelf === true
    ? SELF_SPEAKER_LABEL
    : String(record?.speaker || '').replace(/\s+/g, ' ').trim();
  if (!speaker) return text;
  return `${speaker}：${text}`.slice(0, FACT_TEXT_MAX);
}

/** 一条记录 → 一行事实（去掉换行，压到 FACT_TEXT_MAX 字）。 */
function factLine(record) {
  const day = dayOf(record);
  const text = factTextOf(record);
  if (!day || !text) return '';
  return `- ${day} ${text}`;
}

// ── 2026-11-09（task-9 B3）：主题 wiki 升级（累积 + 结论式索引 + 规则档案进目录）──────
// 旧实现每次只从热卡重建：卡里记录一淘汰，旧事实就消失（facts 在 190~250 波动），
// 索引也只是「最原话前 46 字」。现在：
//   · 累积：读现有主题页事实，与新事实合并去重（40 条/主题上限），历史不再随热卡蒸发；
//   · 结论式索引：`- **主题**（N 条，最近 D）：<≤32 字结论>`（## 摘要 > 状态主题最新事实 >
//     规则型短句 > 完整短句 > 截断兜底）；
//   · 规则档案：`规则-*.md`（机制岗 task-8 归档）以「规矩档案」小节进目录，不重写它们；
//   · 群聊目录 `_index-group.md`：结论只从 group/public 来源事实取，避免私聊样本进群。
const MAX_CONCLUSION_CHARS = 32;
const INDEX_SOFT_MAX_CHARS = 1000; // readTopicIndex 注入上限 1100，留余量防截半行
const RULE_LIKE_RE = /记得|以后|别|不要|不准|先|要|规矩|规则|说好|约定|注意|不能|可以|该|最好/;
const SENTENCE_END_RE = /[。！？!?）)]$/;

/** 解析主题页里的一行事实。 */
function parseFactLine(line) {
  const m = String(line).match(/^- (\d{4}-\d{2}-\d{2}) (?:\[([a-z]+)\] )?(.+)$/);
  if (!m) return null;
  const text = String(m[3]).trim();
  return { date: m[1], status: m[2] || '', text, superseded: /（已被取代/.test(text) };
}

function stripMarkers(text) {
  return String(text || '')
    .replace(/（已被取代[^）]*）/g, '')
    .replace(/^（触发：.*$/u, '')
    .trim();
}

// ── 2026-12-14（task-9）：回顾笔记不进主题层 ────────────────────────────────
// 起因（审查 B）：桥接 digest 写的回顾是 source='manual' + tag 回顾，不是 source='digest'；
// rebuildTopics 只跳过 source==='digest'，于是 137 条回顾摘要被当事实累积进主题页
// （群里的规矩.md 里混入 24 条私聊回顾），group prompt 的 topic 目录和 qq_memory_topic 都被污染。
// 这里用「回顾」本身的口径（digest 源 / 回顾标签 / 回顾标题 / 回顾正文格式）识别，避免误伤
// source='manual' 的正常手动记忆、以及 qq-action 的「她做过：画了一张图」这类主题事实。
const RECAP_TITLE_RE = /^(?:最近回顾|昨天你们聊过|每日回顾)/;
const RECAP_FACT_RE = /^(?:\d{4}-\d{2}-\d{2}[~～]\d{4}-\d{2}-\d{2}\s*(?:私聊|群\s*\d*|桌宠)|昨天你们聊过|最近回顾|每日回顾)/;

/** 一条卡记录是不是「回顾笔记」（不是原始事实）。 */
export function isRecapRecord(record) {
  if (!record) return false;
  if (String(record.source || '') === 'digest') return true;
  const tags = Array.isArray(record.tags) ? record.tags : [];
  if (tags.includes('回顾')) return true;
  if (RECAP_TITLE_RE.test(String(record.title || ''))) return true;
  return isNoteRecord(record) && RECAP_FACT_RE.test(String(record.text || '').trim());
}

/** 一行主题事实（不含 `- 日期 ` 前缀）是不是旧回顾摘要。 */
export function isRecapFactText(text) {
  const t = stripMarkers(text);
  return RECAP_FACT_RE.test(t);
}

function normFactKey(text) {
  return stripMarkers(text).replace(/\s+/g, '').slice(0, 40);
}

function shortenConclusion(text, max = MAX_CONCLUSION_CHARS) {
  let t = String(text || '')
    .replace(/^@[^\s]+[\s:：]*/u, '')
    .replace(/（已被取代[^）]*）/g, '')
    .trim();
  if (t.length <= max) return t;
  const window = t.slice(0, max);
  const sentence = window.match(/^([\s\S]*?[。！？；])/);
  if (sentence && sentence[1].length >= 8) return sentence[1].replace(/[。！？；]$/, '');
  const clause = window.match(/^([\s\S]*?[，,])/);
  if (clause && clause[1].length >= 10) return clause[1].replace(/[，,]$/, '');
  return `${t.slice(0, max - 2)}…`;
}

/** 从一组事实里挑一句「结论」。确定性，无模型。 */
function pickConclusion(facts, { stateTopic = false, isRuleArchive = false, summary = '' } = {}) {
  if (summary) return { text: shortenConclusion(summary, 80), source: 'summary' };
  const list = Array.isArray(facts) ? facts : [];
  if (isRuleArchive && list.length) return { text: shortenConclusion(stripMarkers(list[0].text), 40), source: 'rule-archive' };
  if (stateTopic && list.length) {
    for (const f of list.slice(0, 3)) {
      const t = stripMarkers(f.text);
      if (t.length >= 6 && t.length <= MAX_CONCLUSION_CHARS) return { text: t, source: 'state-latest' };
    }
    return { text: shortenConclusion(list[0].text), source: 'state-latest-trunc' };
  }
  const ruleLike = list.filter((f) => {
    const t = stripMarkers(f.text);
    return t.length >= 12 && t.length <= 34 && RULE_LIKE_RE.test(t);
  });
  ruleLike.sort((a, b) => (Number(SENTENCE_END_RE.test(stripMarkers(b.text))) - Number(SENTENCE_END_RE.test(stripMarkers(a.text)))));
  if (ruleLike.length) return { text: stripMarkers(ruleLike[0].text), source: 'rule-like' };
  const shortSentence = list.filter((f) => {
    const t = stripMarkers(f.text);
    return t.length >= 10 && t.length <= MAX_CONCLUSION_CHARS;
  });
  shortSentence.sort((a, b) => (Number(SENTENCE_END_RE.test(stripMarkers(b.text))) - Number(SENTENCE_END_RE.test(stripMarkers(a.text)))));
  if (shortSentence.length) return { text: stripMarkers(shortSentence[0].text), source: 'short-sentence' };
  if (list.length) return { text: shortenConclusion(list[0].text), source: 'latest-fragment' };
  return { text: '', source: 'empty' };
}

/** 读现有主题页的摘要段/手写段（重建时逐字节保留手写，摘要作为结论优先级最高）。 */
function readPreservedSections(body) {
  const old = String(body || '');
  const manualMatch = old.match(/^## 手写\s*$/m);
  const manual = manualMatch ? `\n${old.slice(manualMatch.index).trim()}\n` : '';
  const summaryMatch = old.match(/^## 摘要\s*\n([\s\S]*?)(?:\n## |\n*$)/m);
  const summary = summaryMatch
    ? summaryMatch[1].split('\n').map((l) => l.replace(/^-\s*/, '').trim()).filter(Boolean)[0] || ''
    : '';
  return { manual, summary };
}

/** 合并现有文件事实 + 卡内新事实（按 日期+归一化文本 去重；现有措辞优先）。
 *  2026-11-22（PM3 fix3 P2-2）：不同发送人同日同图的记录不会被合并——纯图事实正文由
 *  factTextOf 带上 `发送人：` 前缀，正文不同 → 去重键天然不同（主题行各自一行、各能按名字搜到）。
 *  这里故意不另加 speaker 字段做键：主题文件只存 `- 日期 正文`，历史行解析出来没有 speaker，
 *  用 speaker 做键会让旧行每次重建都被当成新行、重复累积。 */
function mergeFacts(existingFacts, incomingFacts, cap = MAX_FACTS_PER_TOPIC) {
  const byKey = new Map();
  for (const f of existingFacts) {
    if (!f) continue;
    const key = `${f.date}|${normFactKey(f.text)}`;
    if (!byKey.has(key)) byKey.set(key, { ...f, from: 'file' });
  }
  let added = 0;
  for (const f of incomingFacts) {
    const key = `${f.date}|${normFactKey(f.text)}`;
    if (byKey.has(key)) {
      const cur = byKey.get(key);
      if (!cur.originKind) cur.originKind = f.originKind;
      cur.importance = Math.max(Number(cur.importance) || 0, Number(f.importance) || 0);
      continue;
    }
    byKey.set(key, { ...f, from: 'card' });
    added += 1;
  }
  const merged = [...byKey.values()]
    .sort((a, b) => (String(b.date).localeCompare(String(a.date))) || ((Number(b.importance) || 0) - (Number(a.importance) || 0)));
  return { facts: merged.slice(0, cap), added, total: merged.length };
}

/** 索引行：一行一主题 + 一句结论。 */
function indexLineFor(name, facts, conclusion, { withRulePrefix = false } = {}) {
  const latest = facts.length ? facts[0].date : '—';
  const label = withRulePrefix ? name.replace(/^规则-/, '') : name;
  return `- **${label}**（${facts.length} 条，最近 ${latest}）：${conclusion}`;
}

function writeWithSnapshot(paths, file, body, oldBody, snapDir, name, changed) {
  if (body === oldBody) return false;
  if (oldBody) {
    try { fs.mkdirSync(snapDir, { recursive: true }); fs.writeFileSync(path.join(snapDir, name), oldBody, 'utf8'); } catch {}
  }
  fs.writeFileSync(file, body, 'utf8');
  changed.push(name);
  return true;
}

/** 从卡里重建主题文件（累积 + 结论式索引 + 规则档案进目录）。 */
export function rebuildTopics(card, memoryDir, now = Date.now()) {
  const paths = resolveTopicPaths(memoryDir);
  fs.mkdirSync(paths.dir, { recursive: true });
  fs.mkdirSync(paths.runs, { recursive: true });

  // ① 卡内新事实（按核心主题 + 兜底主题分桶）
  const NOISE = /(里聊到|你自己说了|没干啥|规则退成印象|体检跑完|记忆整理|助手指令|\[助手\])/;
  const buckets = new Map(REBUILD_TOPICS.map((t) => [t.name, []]));
  for (const record of card?.records || []) {
    // 2026-12-14（task-9）：回顾摘要不是主题事实；跳过回顾笔记，避免私聊回顾混进主题页/群目录。
    if (isRecapRecord(record)) continue;
    const body = `${record?.title || ''} ${record?.text || ''}`;
    if (NOISE.test(body)) continue;
    const name = classifyRecord(record);
    if (!name) continue;
    const day = dayOf(record);
    // 2026-11-22（PM3 fix2 P1-3）：主题行正文走 factTextOf（占位正文会带 speaker 前缀），
    // 和下面媒体索引同一个口径——否则纯图行只有 `[图片]`，搜群友名字搜不到、📎 也挂不上。
    const text = factTextOf(record);
    if (!day || !text) continue;
    buckets.get(name).push({
      date: day,
      text,
      importance: Number(record.importance) || 0,
      originKind: originKindOf(record),
      recordId: record.id,
      createdAt: String(record.createdAt || ''),
    });
  }

  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const snapDir = path.join(paths.snapshots, stamp);
  const changed = [];
  const topicStats = [];
  const groupFactsByTopic = new Map();

  // ② 逐主题：读旧文件 → 合并累积 → 结论 → 写盘（保留摘要/手写段）
  // 兜底主题「看过的图」也走同一条链路：自动建文件、进索引、群视角按 originKind 过滤。
  // 但兜底主题按需出现：没有媒体事实、也还没有旧文件时不建空文件（生产 0 条 media 时产物零变化）；
  // 一旦出现带 media 的事实就自动建 `看过的图.md`，之后按累积逻辑保留。
  const topicDefs = REBUILD_TOPICS.filter((t) => t.name !== FALLBACK_TOPIC
    || (buckets.get(FALLBACK_TOPIC) || []).length > 0
    || fs.existsSync(path.join(paths.dir, `${safeName(t.name)}.md`)));
  for (const t of topicDefs) {
    const name = t.name;
    const file = path.join(paths.dir, `${safeName(name)}.md`);
    let old = '';
    try { old = fs.readFileSync(file, 'utf8'); } catch {}
    const preserved = readPreservedSections(old);
    // 2026-12-14（task-9）：累积模式会把旧文件里的行一直保留——旧版本写进来的回顾摘要
    // 也要在重建时一并剔除，否则“跳过新回顾”只能止血、旧回顾仍永久留在主题页。
    const existingFacts = old.split('\n').filter((l) => l.startsWith('- ')).map(parseFactLine).filter(Boolean)
      .filter((f) => !isRecapFactText(f.text));
    const incoming = buckets.get(name) || [];
    const merged = mergeFacts(existingFacts, incoming);
    let facts = merged.facts;
    // 状态型主题：只保留最新一条算数，其余标已取代（先清旧标记再按最新重标）
    if (STATE_TOPICS.has(name) && facts.length > 1) {
      const newestDate = facts[0].date;
      facts = facts.map((f, i) => ({
        ...f,
        text: i === 0 ? stripMarkers(f.text) : `${stripMarkers(f.text)}（已被取代 ${newestDate}）`,
      }));
    }
    // 群聊视角：只用本轮 from=card 且 group/public 来源的事实（旧文件事实来源未知，不进群结论）
    // 群聊视角：只取已知 group/public 来源的事实（旧文件事实若本轮能从卡里匹配到，originKind 会被补上；
    // 匹配不上 = originKind 未知 → 不进群结论，宁缺毋滥）。
    const groupFacts = facts.filter((f) => f.originKind === 'group' || f.originKind === 'public');
    groupFactsByTopic.set(name, groupFacts);
    const conclusion = pickConclusion(facts, { stateTopic: STATE_TOPICS.has(name), summary: preserved.summary });
    const lines = facts.map((f) => {
      const status = f.status ? `[${f.status}] ` : '';
      return `- ${f.date} ${status}${f.text}`;
    });
    const body = [
      `# ${name}`,
      '',
      `> 自动从记忆卡整理（${new Date(now).toLocaleString('zh-CN', { hour12: false })}；累积模式，重建保留历史事实与手写段）。带日期，越靠前越新。`,
      '',
      ...(preserved.summary ? ['## 摘要', `- ${preserved.summary}`, ''] : []),
      ...lines,
      '',
    ].join('\n');
    const finalBody = preserved.manual ? `${body}${preserved.manual}` : body;
    writeWithSnapshot(paths, file, finalBody, old, snapDir, `${safeName(name)}.md`, changed);
    topicStats.push({
      name,
      latest: facts.length ? facts[0].date : '—',
      facts: facts.length,
      beforeFacts: existingFacts.length,
      added: merged.added,
      dropped: merged.total - merged.facts.length,
      conclusion: conclusion.text,
      conclusionSource: conclusion.source,
      hasSummary: Boolean(preserved.summary),
      groupFacts: groupFacts.length,
    });
  }

  // ③ 规则档案（机制岗 task-8 归档页）：不重写，只读进索引
  const ruleArchives = [];
  try {
    for (const f of fs.readdirSync(paths.dir).filter((x) => x.startsWith('规则-') && x.endsWith('.md')).sort()) {
      const body = fs.readFileSync(path.join(paths.dir, f), 'utf8');
      const facts = body.split('\n').filter((l) => l.startsWith('- ')).map(parseFactLine).filter(Boolean);
      const preserved = readPreservedSections(body);
      const conclusion = pickConclusion(facts, { isRuleArchive: true, summary: preserved.summary });
      if (!conclusion.text) continue;
      ruleArchives.push({ name: f.replace(/\.md$/, ''), facts: facts.length, conclusion: conclusion.text, conclusionSource: conclusion.source });
    }
  } catch {}

  // ④ 索引（私聊）：核心主题结论 + 规矩档案小节；软上限 1000 字防注入截半行
  const buildIndex = ({ group = false } = {}) => {
    const lines = [group ? '# 记忆主题索引（群聊视角）' : '# 记忆主题索引', ''];
    lines.push(group
      ? '> 一行一主题：只列群里发生过/公开的事；没有合适样本的主题不列。'
      : '> 一行一主题，带一句结论。细节在各主题文件里；记不清就说记不清，别编。');
    lines.push('');
    let topics = 0;
    for (const stat of topicStats) {
      const groupFacts = groupFactsByTopic.get(stat.name) || [];
      if (group) {
        // 2026-12-14（task-9）：没有 group/public 事实的主题不进群目录（旧实现有 ## 摘要 就列，
        // 哪怕样本全是私聊）。有 group 事实且有人工摘要时保留摘要（它是主题级策展结论；
        // 全量/群正文已由 readTopic/searchTopics 的 view 过滤，摘要本身如需严格按来源拆分，
        // 需要单独的群摘要字段，本任务不改文件格式，已列给 root）。
        if (!groupFacts.length) continue;
        if (stat.hasSummary) {
          lines.push(indexLineFor(stat.name, groupFacts, stat.conclusion));
          topics += 1;
          continue;
        }
        const gConc = pickConclusion(groupFacts, { stateTopic: STATE_TOPICS.has(stat.name) });
        lines.push(indexLineFor(stat.name, groupFacts, gConc.text));
        topics += 1;
      } else {
        if (!stat.facts) continue;
        lines.push(`- **${stat.name}**（${stat.facts} 条，最近 ${stat.latest}）：${stat.conclusion}`);
        topics += 1;
      }
    }
    if (ruleArchives.length) {
      lines.push('', '## 规矩档案');
      for (const ra of ruleArchives) lines.push(`- **${ra.name.replace(/^规则-/, '')}**（${ra.facts} 条）：${ra.conclusion}`);
    }
    return { lines, topics };
  };
  const privateIndex = buildIndex({ group: false });
  const groupIndex = buildIndex({ group: true });
  let indexBody = `${privateIndex.lines.join('\n')}\n`;
  let groupIndexBody = `${groupIndex.lines.join('\n')}\n`;

  // 软上限：先压结论长度 → 再从「规矩档案」尾部删 → 再从主题尾部删；绝不把行截一半。
  const HARD_INDEX_MAX = 1080; // readTopicIndex 注入上限 1100，留 20 字余量
  const fitIndex = (body) => {
    let lines = String(body).split('\n');
    const length = () => lines.join('\n').length;
    if (length() <= INDEX_SOFT_MAX_CHARS) return `${lines.join('\n')}\n`;
    // 第一轮：结论压到 20 字
    lines = lines.map((l) => (l.startsWith('- ') ? l.replace(/：(.+)$/, (m, p1) => `：${shortenConclusion(p1, 20)}`) : l));
    if (length() <= INDEX_SOFT_MAX_CHARS) return `${lines.join('\n')}\n`;
    // 第二轮：从后往前删「规矩档案」小节的条目
    const ruleStart = lines.findIndex((l) => l.trim() === '## 规矩档案');
    if (ruleStart >= 0) {
      for (let i = lines.length - 1; i > ruleStart && length() > INDEX_SOFT_MAX_CHARS; i -= 1) {
        if (lines[i].startsWith('- ')) lines.splice(i, 1);
      }
    }
    if (length() <= INDEX_SOFT_MAX_CHARS) return `${lines.join('\n')}\n`;
    // 第三轮：从后往前删主题条目（保头部说明）
    for (let i = lines.length - 1; i > 0 && length() > HARD_INDEX_MAX; i -= 1) {
      if (lines[i].startsWith('- ')) lines.splice(i, 1);
    }
    return `${lines.join('\n')}\n`;
  };
  indexBody = fitIndex(indexBody);
  groupIndexBody = fitIndex(groupIndexBody);

  let oldIndex = '';
  try { oldIndex = fs.readFileSync(paths.index, 'utf8'); } catch {}
  writeWithSnapshot(paths, paths.index, indexBody, oldIndex, snapDir, '_index.md', changed);
  let oldGroupIndex = '';
  try { oldGroupIndex = fs.readFileSync(paths.indexGroup, 'utf8'); } catch {}
  writeWithSnapshot(paths, paths.indexGroup, groupIndexBody, oldGroupIndex, snapDir, '_index-group.md', changed);

  // ⑤ 审计
  const audit = {
    at: new Date(now).toISOString(),
    topics: topicStats.length,
    groupTopics: groupIndex.topics,
    facts: topicStats.reduce((n, t) => n + t.facts, 0),
    factsAdded: topicStats.reduce((n, t) => n + t.added, 0),
    factsDropped: topicStats.reduce((n, t) => n + t.dropped, 0),
    ruleArchives: ruleArchives.length,
    indexChars: indexBody.length,
    groupIndexChars: groupIndexBody.length,
    conclusions: topicStats.reduce((a, t) => { a[t.conclusionSource] = (a[t.conclusionSource] || 0) + 1; return a; }, {}),
    changed,
    snapshot: changed.length ? stamp : null,
  };
  try {
    fs.writeFileSync(path.join(paths.runs, `${stamp}.json`), JSON.stringify(audit, null, 2), 'utf8');
  } catch {}

  return audit;
}

/**
 * 读索引（给提示词注入用）。
 * 2026-12-15（task-38 记忆不分区）：默认 / 'all' / 'private' 都读统一索引 `_index.md`（含私聊+所有群）；
 * 显式 view='group' 仍保留旧群视角索引 `_index-group.md`（兼容旧调用；bridge 已统一传 'all'）。
 * 文件不存在就返回空。
 */
export function readTopicIndex(memoryDir, maxChars = 1200, { view = 'private' } = {}) {
  const paths = resolveTopicPaths(memoryDir);
  const file = String(view ?? '').trim().toLowerCase() === 'group' ? paths.indexGroup : paths.index;
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
  } catch {
    return '';
  }
}

/**
 * 列出主题（内存里读，给工具用）。
 *
 * 2026-12-15（task-38 记忆不分区）：默认 / 'all' / 'private' 统一列出全部主题（私聊+所有群）；
 * 事实条数/最近日期按全量主题页统计。view='all' 为 bridge 显式统一读取口径（与默认内容一致）。
 * 显式 view='group' 仍保留旧群视角过滤（只列有 group/public 事实的主题；规则档案页保留；
 * 热卡读不到时 fail-closed 返回空），仅为兼容旧调用；新代码应传 'all'/不传。
 */
export function listTopics(memoryDir, { view = 'private' } = {}) {
  const paths = resolveTopicPaths(memoryDir);
  const viewKey = String(view ?? '').trim().toLowerCase();
  const groupView = viewKey === 'group';
  const includeSources = !groupView;
  let originIndex = null;
  if (groupView || includeSources) originIndex = buildRecallOriginIndex(memoryDir);
  if (groupView && !originIndex) return [];
  try {
    return fs.readdirSync(paths.dir)
      .filter((f) => f.endsWith('.md') && f !== '_index.md' && f !== '_index-group.md')
      .map((f) => {
        const name = f.replace(/\.md$/, '');
        const body = fs.readFileSync(path.join(paths.dir, f), 'utf8');
        const allFacts = body.split('\n').filter((l) => l.startsWith('- '));
        // 规则档案页（规则-*.md）与 _index-group.md 的「规矩档案」同口径保留；其余主题只算 group/public 事实。
        const ruleArchive = /^规则-/.test(name);
        const facts = groupView && !ruleArchive
          ? allFacts.filter((l) => isGroupVisibleFactText(l.slice(2), originIndex))
          : allFacts;
        if (groupView && !facts.length) return null;
        const item = { name, facts: facts.length, latest: facts[0] ? facts[0].slice(2, 12) : '' };
        // 2026-12-15（task-38）：默认/private/all 统一带 sources（各来源出现的条数；可能有同一行多来源）。
        if (includeSources) {
          const sources = { private: 0, group: 0, pet: 0, public: 0, old: 0 };
          if (originIndex) {
            for (const line of allFacts) {
              for (const entry of factOriginEntries(line.slice(2), originIndex)) {
                const key = entry.kind === 'private' || entry.kind === 'group' || entry.kind === 'pet' || entry.kind === 'public'
                  ? entry.kind
                  : 'old';
                sources[key] += 1;
              }
            }
          }
          item.sources = sources;
        }
        return item;
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** bridge 侧惯用别名（`listTopics as listMemoryTopics`）；语义同 listTopics(memoryDir, { view })。 */
export const listMemoryTopics = listTopics;

// ── 2026-11-22：检索带图 ────────────────────────────────────────────────────
// 主题事实是「一行文字」，重建时 record.media 没写进 md（主题文件格式不动，旧文件照常能读）。
// 所以检索时按同一个口径回到热卡里对：日期 + 归一化正文（和 rebuildTopics 一样压 80 字），
// 对上了就把 media 指针一起返回，并拼出相册里的真实路径（见 memory-media.js）。
// 对不上/没带图的记录，输出和以前完全一样（不多任何字段/标记）。
const RECALL_MEDIA_INDEX_CACHE = new Map(); // cardPath -> { mtimeMs, size, map }

/** 事实行的归一化正文：去掉 supersede 标记和所有空白，和写盘/读盘两边口径一致。 */
function mediaKeyText(text) {
  return String(text || '')
    .replace(/（已被取代[^）]*）/g, '')
    .replace(/\s+/g, '')
    .trim()
    .slice(0, 120);
}

/**
 * 建「日期|归一化正文 → media 指针」索引（只读热卡）。
 * 按 mtime+size 缓存：热卡是 MB 级，不能每次搜索都全量 JSON.parse。
 * 读不到/解析失败返回 null（检索退化成不带图，不能因此搜不了记忆）。
 */
function buildRecallMediaIndex(memoryDir) {
  const cardPath = resolveMemoryCardPaths(memoryDir).json;
  let stat = null;
  try { stat = fs.statSync(cardPath); } catch { return null; }
  // 2026-11-22：mtimeMs 在同一秒内多次写时不变，size 也可能一样——缓存会命中旧的空 map，
  // 导致「明明加了 media 却查不到」。加 ino + 更细的 ctime 一起判断。
  const cached = RECALL_MEDIA_INDEX_CACHE.get(cardPath);
  if (cached
    && cached.mtimeMs === stat.mtimeMs
    && cached.size === stat.size
    && cached.ino === stat.ino
    && cached.ctimeMs === stat.ctimeMs) return cached.map;
  const map = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(cardPath, 'utf8'));
    for (const record of Array.isArray(raw?.records) ? raw.records : []) {
      const media = Array.isArray(record?.media) ? record.media : [];
      if (!media.length) continue;
      // 日期和写进主题文件的口径一致：dayOf(record) = createdAt 前 10 位。
      const day = String(record?.createdAt || '').slice(0, 10);
      // 2026-11-22（PM3 fix2 P1-3）：正文和 rebuildTopics 同源（factTextOf），
      // 主题行写 `群友A：[图片]`、索引键也必须是 `群友A：[图片]`，否则纯图行永远匹配不到 media。
      const text = factTextOf(record);
      if (!day || !text) continue;
      const key = `${day}|${mediaKeyText(text)}`;
      const list = map.get(key);
      if (list) list.push(...media);
      else map.set(key, [...media]);
    }
  } catch {
    return null;
  }
  RECALL_MEDIA_INDEX_CACHE.set(cardPath, { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, ctimeMs: stat.ctimeMs, map });
  return map;
}

/** 懒加载检索索引：没有命中就不必读热卡。 */
function recallMediaIndex(memoryDir, albumDir) {
  const map = buildRecallMediaIndex(memoryDir);
  if (!map || !map.size) return null;
  return { map, albumDir: albumDir || DEFAULT_ALBUM_DIR };
}

/** 一行事实（去掉 `- ` 前缀后的文本）→ media 指针；没带图返回空数组。 */
function mediaForFactText(text, index) {
  if (!index) return [];
  const m = String(text || '').match(/^(\d{4}-\d{2}-\d{2}) (?:\[[a-z]+\] )?(.+)$/);
  if (!m) return [];
  const raw = index.map.get(`${m[1]}|${mediaKeyText(m[2])}`);
  if (!raw || !raw.length) return [];
  return projectMediaList(raw, { albumDir: index.albumDir });
}

// ── 2026-12-14（task-9）→ 2026-12-15（task-38）：主题出处索引 ──────────────────
// 主题正文把私聊/群事实混在同一个文件里。这里按「日期+正文」回查热卡，补 originKind + 出处标签：
//   · 默认/all/private：统一全文可读；all 用标签给出处；bridge 统一传 all；
//   · 显式 view='group'：仅保留旧群视角过滤（group/public + 跳过摘要/手写），兼容旧调用。
const RECALL_ORIGIN_INDEX_CACHE = new Map(); // cardPath -> { mtimeMs,size,ino,ctimeMs,map }
const ORIGIN_KIND_ORDER = { private: 0, group: 1, pet: 2, public: 3, unknown: 4 };
const ORIGIN_KIND_LABEL = { private: 'private', group: 'group', pet: 'pet', public: 'public', unknown: 'unknown' };

/**
 * 2026-12-15（task-38）：出处索引从「只给群视角判 group/public」扩成「kind + 显示标签」。
 * key = 日期|归一化正文（与 rebuildTopics/media 索引同口径）→ [{kind,label}]；
 *  - group 旧视角仍只放 kind=group/public；
 *  - view='all' 用 label 给事实行加【私聊】/【群号·说话人】/【桌宠】/【公开】/【旧记录】。
 * 同一行在卡里对应多个来源时保留多个 label；无法对上热卡的历史行不硬造出处。
 */
function buildRecallOriginIndex(memoryDir) {
  const cardPath = resolveMemoryCardPaths(memoryDir).json;
  let stat = null;
  try { stat = fs.statSync(cardPath); } catch { return null; }
  const cached = RECALL_ORIGIN_INDEX_CACHE.get(cardPath);
  if (cached
    && cached.mtimeMs === stat.mtimeMs
    && cached.size === stat.size
    && cached.ino === stat.ino
    && cached.ctimeMs === stat.ctimeMs) return cached.map;
  const map = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(cardPath, 'utf8'));
    for (const record of Array.isArray(raw?.records) ? raw.records : []) {
      const day = String(record?.createdAt || '').slice(0, 10);
      const text = factTextOf(record);
      if (!day || !text) continue;
      const key = `${day}|${mediaKeyText(text)}`;
      const kind = ORIGIN_KIND_LABEL[originKindOf(record)] ? originKindOf(record) : 'unknown';
      const label = originBadgeOf(record);
      let bucket = map.get(key);
      if (!bucket) { bucket = []; map.set(key, bucket); }
      if (!bucket.some((item) => item.label === label)) bucket.push({ kind, label });
    }
    for (const bucket of map.values()) {
      bucket.sort((a, b) => (ORIGIN_KIND_ORDER[a.kind] ?? 9) - (ORIGIN_KIND_ORDER[b.kind] ?? 9) || a.label.localeCompare(b.label));
    }
  } catch {
    return null;
  }
  RECALL_ORIGIN_INDEX_CACHE.set(cardPath, { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, ctimeMs: stat.ctimeMs, map });
  return map;
}

/** 一行事实正文（去掉 `- ` 前缀/或带完整行）→ 出处条目。 */
function factOriginEntries(text, originIndex) {
  if (!originIndex) return [];
  const m = String(text || '').match(/^(\d{4}-\d{2}-\d{2}) (?:\[[a-z]+\] )?(.+)$/);
  if (!m) return [];
  return originIndex.get(`${m[1]}|${mediaKeyText(m[2])}`) || [];
}

function isGroupVisibleFactText(text, originIndex) {
  const entries = factOriginEntries(text, originIndex);
  return entries.some((item) => item.kind === 'group' || item.kind === 'public');
}

/** 给一行主题事实加出处标签（只给能对上热卡来源的行；摘要/手写/旧行原样）。 */
function annotateTopicFactLine(line, originIndex) {
  if (!originIndex || !String(line).startsWith('- ')) return line;
  const m = String(line).match(/^(- \d{4}-\d{2}-\d{2})((?: \[[a-z]+\])?) ([\s\S]*)$/);
  if (!m) return line;
  const entries = factOriginEntries(String(line).slice(2), originIndex);
  if (!entries.length) return line;
  const labels = [...new Set(entries.map((item) => item.label))].join('');
  return `${m[1]}${m[2]} ${labels} ${m[3]}`;
}

/** 群视角：只留 group/public 事实行；摘要/手写段无来源依据，一并跳过。没有可展示事实则返回 ''。 */
function filterTopicTextForView(text, memoryDir, view) {
  if (view !== 'group') return text;
  const originIndex = buildRecallOriginIndex(memoryDir);
  if (!originIndex) return '';
  const preserved = readPreservedSections(text);
  const summaryLine = preserved.summary ? `- ${preserved.summary}` : '';
  let summaryDropped = false;
  let inManual = false;
  const out = [];
  let keptFacts = 0;
  for (const line of String(text || '').split('\n')) {
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      const section = `## ${heading[1]}`;
      inManual = section === '## 手写';
      if (section === '## 摘要' || section === '## 手写') continue;
      out.push(line);
      continue;
    }
    if (inManual) continue;
    if (!summaryDropped && summaryLine && line.trim() === summaryLine) { summaryDropped = true; continue; }
    if (line.startsWith('- ')) {
      if (!isGroupVisibleFactText(line.slice(2), originIndex)) continue;
      keptFacts += 1;
    }
    out.push(line);
  }
  return keptFacts ? out.join('\n') : '';
}

/**
 * 读一个主题的正文。withMedia=true 时在带图的事实行尾加 ` 📎` 标记（只加在内存里，不改文件）。
 * 2026-12-15（task-38 记忆不分区）：
 *   · 默认 / 'private' / 'all'：全文可读（私聊+所有群+摘要/手写）；bridge 统一传 'all'；
 *   · view='all' 额外给能对上热卡来源的事实行加出处：【私聊】/【群号·说话人】/【群号】/【桌宠】/【公开】/【旧记录】；
 *     对不上热卡的历史行、摘要/手写段原样保留；
 *   · 显式 view='group'：保留旧群视角过滤（只 group/public，跳过摘要/手写），仅为兼容旧调用。
 */
export function readTopic(memoryDir, name, { withMedia = true, albumDir = DEFAULT_ALBUM_DIR, view = 'private' } = {}) {
  const paths = resolveTopicPaths(memoryDir);
  const file = path.join(paths.dir, `${safeName(name)}.md`);
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
  const viewKey = String(view ?? '').trim().toLowerCase();
  if (viewKey === 'group') {
    text = filterTopicTextForView(text, memoryDir, 'group');
    if (!text.trim()) return '';
  }
  const allView = viewKey === 'all';
  const originIndex = allView ? buildRecallOriginIndex(memoryDir) : null;
  const index = withMedia ? recallMediaIndex(memoryDir, albumDir) : null;
  const lines = text.split('\n').map((line) => {
    const annotated = allView ? annotateTopicFactLine(line, originIndex) : line;
    if (!index || !line.startsWith('- ')) return annotated;
    // 媒体索引按原始行（不带出处标签）查；标签只加在展示行上。
    const media = mediaForFactText(line.slice(2), index);
    if (!media.length) return annotated;
    // 主题正文一行一条事实，只给相册 id（检索结果那边才带真实路径，免得正文被路径撑爆）。
    return `${annotated}${formatMediaMarker(media, { withPath: false })}`;
  });
  return lines.join('\n');
}

/**
 * 在主题文件里搜关键词，返回 [{ topic, line, media?, origin? }]。
 * media 只在命中记录带图时出现（[{kind, albumId, messageId, desc, path}]），
 * 不带图的命中结构和以前完全一样。
 * 2026-12-15（task-38）：默认/'private'/'all' 搜全部主题（私聊+所有群）；'all' 下命中能对上
 * 热卡来源时，line 前加【私聊】/【群号·说话人】/... 并多带一个 origin 字段（多个来源用空格连接）。
 * 显式 view='group' 保留旧群/public 过滤（兼容旧调用）。
 */
export function searchTopics(memoryDir, query, limit = 12, { withMedia = true, albumDir = DEFAULT_ALBUM_DIR, view = 'private' } = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const paths = resolveTopicPaths(memoryDir);
  const out = [];
  let files = [];
  try {
    // 2026-12-15（task-38）：_index / _index-group 是目录不是主题；搜索只搜主题页，避免旧群目录摘要混进 all 结果。
    files = fs.readdirSync(paths.dir).filter((f) => f.endsWith('.md') && f !== '_index.md' && f !== '_index-group.md');
  } catch {
    return [];
  }
  const viewKey = String(view ?? '').trim().toLowerCase();
  const groupView = viewKey === 'group';
  const allView = viewKey === 'all';
  let mediaIndex; // undefined=还没算; null=算过但没有可用索引
  const getMediaIndex = () => {
    if (mediaIndex === undefined) mediaIndex = withMedia ? recallMediaIndex(memoryDir, albumDir) : null;
    return mediaIndex;
  };
  let originIndex; // undefined=还没算; 仅 group / all 视角需要
  const getOriginIndex = () => {
    if (originIndex === undefined) originIndex = (groupView || allView) ? buildRecallOriginIndex(memoryDir) : null;
    return originIndex;
  };
  for (const f of files) {
    let body = '';
    try { body = fs.readFileSync(path.join(paths.dir, f), 'utf8'); } catch { continue; }
    for (const line of body.split('\n')) {
      if (!line.startsWith('- ')) continue;
      if (!line.includes(q)) continue;
      if (groupView && !isGroupVisibleFactText(line.slice(2), getOriginIndex())) continue;
      const rawLine = line.slice(2, 140);
      const hit = { topic: f.replace(/\.md$/, ''), line: rawLine };
      if (allView) {
        const entries = factOriginEntries(line.slice(2), getOriginIndex());
        if (entries.length) {
          const labels = [...new Set(entries.map((item) => item.label))];
          hit.line = `${labels.join('')} ${rawLine}`;
          hit.origin = labels.join(' ');
        }
      }
      if (withMedia) {
        const media = mediaForFactText(rawLine, getMediaIndex());
        if (media.length) hit.media = media;
      }
      out.push(hit);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/** 把一条新事实写进某个主题（digest 用）。同主题里明显冲突的旧行会被标 superseded。 */
export function appendTopicFact(memoryDir, topicName, fact, { at = new Date(), supersede = [] } = {}) {
  const paths = resolveTopicPaths(memoryDir);
  fs.mkdirSync(paths.dir, { recursive: true });
  const name = safeName(topicName);
  const file = path.join(paths.dir, `${name}.md`);
  let body = '';
  try { body = fs.readFileSync(file, 'utf8'); } catch {}
  if (!body) {
    body = `# ${topicName}\n\n> 自动整理。带日期，越靠前越新。\n\n`;
  }
  const day = at.toISOString().slice(0, 10);
  // 2026-11-22（PM3 fix P1-2）：以前这里写 120，和 rebuildTopics 的 80 是两个宽度——
  // 长事实写进来之后，媒体索引（按 80 建键）永远匹配不到这一行。统一用 FACT_TEXT_MAX。
  const line = `- ${day} ${String(fact).replace(/\s+/g, ' ').slice(0, FACT_TEXT_MAX)}`;
  const lines = body.split('\n');
  // supersede：把旧行标成「已被取代」
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    if (!l.startsWith('- ') || l.includes('（已被取代')) continue;
    if (supersede.some((k) => l.includes(k))) {
      lines[i] = `${l}（已被取代 ${day}）`;
    }
  }
  // 新行插在第一个空行之后（标题下方），保持“新的在上前”
  const insertAt = Math.max(2, lines.findIndex((l, idx) => idx > 1 && l === ''));
  lines.splice(insertAt + 1, 0, line);
  const out = lines.join('\n');
  fs.writeFileSync(file, out, 'utf8');
  return { file, line };
}
