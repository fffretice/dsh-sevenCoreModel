/**
 * 群兴趣画像 + 热点追踪（2026-10-30）
 *
 * 两件事：
 *   1. 每个群有一份「长期兴趣」（手办模型 / PCR / 偶像大师 …），写在 config 里；
 *   2. 从最近聊天里数关键词，得到「这几天在聊什么」，带时间衰减。
 *
 * 输出一行注入：这个群最近在聊什么，优先级从高到低。
 */

const HOUR = 3600 * 1000;

// 通用兴趣词表，可由 config 的 groupInterests 补充。
const DEFAULT_TOPICS = {
  '手办/模型': ['手办', '景品', '高达', '拼装', '模型', '万代', '寿屋', 'MG', 'HG', 'RG', 'PG', 'GK', '雕像', '粘土人', 'figma', '手涂', '喷涂', '渗线', '水贴'],
  'PCR': ['PCR', '公主连结', '公主连接', '公会战', '抽卡', '井', '妈', '可可萝', '佩可', '凯露', '优衣'],
  '偶像大师': ['偶像大师', '学马', '学マス', '灰姑娘', '百万', '闪耀色彩', 'シャニ', 'imas', 'Pさん', '担当', 'live', '演唱会'],
  'AI/模型': ['token', '模型', 'AI', '提示词', '插件', 'agent', 'DSH'],
  '游戏': ['原神', '崩铁', '明日方舟', '碧蓝', '打游戏', 'steam'],
};

function normalizeTopicMap(cfg) {
  const map = {};
  for (const [k, v] of Object.entries(DEFAULT_TOPICS)) map[k] = [...v];
  // 群配置里可以写 topics: { "主题名": ["关键词", ...] }，只合并主题，不把群名当主题
  for (const g of Object.values(cfg || {})) {
    const topics = g?.topics;
    if (!topics || typeof topics !== 'object') continue;
    for (const [name, words] of Object.entries(topics)) {
      const key = String(name || '').trim();
      const add = Array.isArray(words) ? words.map(String).filter(Boolean) : [];
      if (!key || !add.length) continue;
      map[key] = [...new Set([...(map[key] || []), ...add])];
    }
  }
  return map;
}

// 简称可紧挨汉字，但落在更长的拉丁单词或编号里不能单独作证。
function hasTopicWord(s, word) {
  const part = /[\p{Script=Latin}\p{N}_]/u;
  for (let i = s.indexOf(word); i !== -1; i = s.indexOf(word, i + 1)) {
    if (part.test(word[0]) && part.test(s.charAt(i - 1))) continue;
    // 保留简称后的独立数字（型号、版本）；数字后又连字母的仍是较长标识。
    if (part.test(word.at(-1)) && /^\p{N}*[\p{Script=Latin}_]/u.test(s.slice(i + word.length))) continue;
    return true;
  }
  return false;
}

/** 一条消息每类最多记一次，单字、跨类共用词都需同类的明确线索。 */
function topicsOf(text, topicMap) {
  // 只识别有明确前缀或路径的链接，避免吞掉编号后的术语。保留紧随链接的中文说明。
  const link = /(?:https?:\/\/|www\.|(?<![a-z0-9.-])[a-z][a-z0-9.-]*\.[a-z]{2,}[/?#])[^\s<>"'，。！？；、：,;【】（）\[\]]*/gu;
  const s = String(text || '').toLowerCase().replace(link, url => {
    if (/[?#=&]/.test(url)) return ' ';
    const caption = url.search(/(?<=[a-z0-9)])\p{Script=Han}/u);
    return caption < 0 ? ' ' : ' ' + url.slice(caption);
  });
  if (s.length < 2) return [];
  const owners = new Map();
  for (const [name, words] of Object.entries(topicMap)) {
    for (const w of words) {
      const word = String(w || '').trim().toLowerCase();
      if ([...word].length < 2) continue;
      if (!owners.has(word)) owners.set(word, name);
      else if (owners.get(word) !== name) owners.set(word, null);
    }
  }
  const hit = new Set();
  for (const [word, name] of owners) {
    if (name !== null && !hit.has(name) && hasTopicWord(s, word)) hit.add(name);
  }
  return [...hit];
}

/** store: { groups: { [groupId]: { topic: [{n, lastAt}] } } } */
export function trackTopics(store, { groupId, text, now = Date.now(), topicMap }) {
  const st = store && typeof store === 'object' ? store : { groups: {} };
  st.groups = st.groups || {};
  const g = (st.groups[groupId] = st.groups[groupId] || {});
  for (const name of topicsOf(text, topicMap || normalizeTopicMap())) {
    const arr = (g[name] = g[name] || []);
    arr.push({ n: 1, lastAt: now });
    if (arr.length > 200) arr.splice(0, arr.length - 200);
  }
  return st;
}

/** 带衰减的统计：越久远权重越低。 */
export function summarizeTopics(store, { groupId, hours = 12, now = Date.now(), limit = 5 }) {
  const g = store?.groups?.[groupId] || {};
  const rows = [];
  for (const [name, arr] of Object.entries(g)) {
    let score = 0, lastAt = 0;
    for (const it of arr || []) {
      const age = (now - Number(it.lastAt || 0)) / HOUR;
      if (!isFinite(age) || age > hours) continue;
      score += Math.exp(-age / (hours / 2));
      lastAt = Math.max(lastAt, Number(it.lastAt || 0));
    }
    if (score > 0.01) rows.push({ name, score: Math.round(score * 10) / 10, lastAt });
  }
  rows.sort((a, b) => b.score - a.score);
  return rows.slice(0, limit);
}

/** 注入用的一行。 */
export function topicPromptLine(store, { groupId, interests = [], hours = 12, now = Date.now() }) {
  const hot = summarizeTopics(store, { groupId, hours, now, limit: 4 });
  if (!hot.length && !interests.length) return '';
  const bits = [];
  if (interests.length) bits.push(`这个群平时主要聊：${interests.join('、')}`);
  if (hot.length) bits.push(`最近半天在聊：${hot.map((h) => `${h.name}（${h.score}）`).join('、')}`);
  if (!bits.length) return '';
  return (
    `\n【这个群】${bits.join('；')}。\n` +
    `- 别人聊你懂的就自然接一句；不懂的就听着，偶尔问一句「这是啥」也行，别硬装懂\n` +
    `- 聊到你熟的（手办/角色/游戏），可以接，但别科普、别当解说\n`
  );
}

export { normalizeTopicMap };
export const __test = { topicsOf, DEFAULT_TOPICS };
