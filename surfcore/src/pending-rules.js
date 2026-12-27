/**
 * 候选规则池（2026-11-05）
 *
 * 管理员的话分两路：
 *   私聊 / @她 / 带「你」 → 立刻进规则核心（准确率高，他就是在跟她说）
 *   其他（群里旁听来的）  → 进这里，等她自己在日记里认
 *
 * 为什么要有这个池子：文本判断「是不是在教她」天花板很低
 * （实测 9/17，误收 3 条、误拦 0 条），继续加正则只会越写越歪。
 * 但也不能全都直接进——11-04 一天就混进 16 条闲聊，把规则核心顶到 6323 字符（上限 6000）。
 *
 * 设计上跟表情包整理同一个思路：不替她判断，只把东西摆到她面前，让她自己认。
 *
 * 2026-12-01（P2 分诊接线）：入池时补 env / 说话人 / 消息 id，供后台分诊定位作用域与溯源。
 *   · envKey：会话 key（group:<群号> / private:<QQ>），旧条目没有 = 未知，分诊时 scope 留空不猜；
 *   · speakerId / nameHash：都在本模块内 hash 脱敏（不落原始 QQ 号/昵称）；
 *   · msgId：QQ 消息 id，用于回溯原消息（不含个人身份信息）。
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const FILE = 'pending-rules.json';
const EXPIRE_MS = 7 * 24 * 60 * 60 * 1000;   // 7 天没人认就丢

// All writers share the same short critical section. Never hold it across
// a model call. A crashed process leaves a visible fail-closed lock.
export function withPendingWrite(stateDir, work) {
  const lock = path.join(stateDir, FILE + '.lock');
  for (let i = 0; ; i++) {
    try { fs.closeSync(fs.openSync(lock, 'wx', 0o600)); break; }
    catch (e) {
      if (e.code !== 'EEXIST' || i >= 20) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4);
    }
  }
  try { return work(); } finally { fs.unlinkSync(lock); }
}

export function readPending(file) {
  if (!fs.existsSync(file)) return { items: [] };
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(data?.items) || data.items.some(x => !x || typeof x !== 'object')) throw new Error('invalid pending pool');
  return data;
}

function write(file, data) {
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, file);
}

// A zero-confidence legacy "needs her input" was also used for missing
// completions. It has no authority to become a rule.
export function pendingEligible(item) {
  const t = item?.triage;
  return Number.isSafeInteger(item?.at) && item.at > 0 && t?.kind === 'needs_her_input' && Number.isFinite(t.confidence) && t.confidence > 0 &&
    t.confidence <= 1 && !t.failedToClassify && !item.failedToClassify &&
    Number.isSafeInteger(t.at) && t.at > 0 && t.at >= item.at &&
    typeof item.text === 'string' && item.text.trim().replace(/\s+/g, ' ') === item.text &&
    item.text.length >= 2 && (item.text.length < 80 || (item.text.length === 80 && Boolean(item.pendingId))) && !item.truncated && !/[\r\n]/.test(item.text);
}

// The display counter alone is not a content revision.
export function pendingRevision(item) {
  const { seen, ...version } = item;
  return crypto.createHash('sha256').update(JSON.stringify(version)).digest('hex');
}

function shortHash(input = '', len = 12) {
  return crypto.createHash('sha1').update(String(input)).digest('hex').slice(0, Math.max(1, Number(len) || 12));
}
/** 说话人 id 脱敏：原文只用于分组，不落盘。 */
export function maskSpeakerId(id = '') {
  const s = String(id || '').trim();
  return s ? `sp_${shortHash(s)}` : '';
}
// The source label is not authority. Group statements remain available to
// the existing culture/lesson paths. Only a verified speaker can teach here.
export function pendingOwner(item, ownerQQ) {
  const owner = maskSpeakerId(ownerQQ);
  if (!owner || item?.speakerId !== owner) return false;
  const env = item.envKey || item.env?.key || '';
  if (item.source === 'group') return !env || /^group:[A-Za-z0-9_.-]+$/.test(env);
  return ['owner-extract-miss', 'private'].includes(item.source) && (!env || env === 'private:' + ownerQQ);
}

/** 昵称脱敏：不落原文，只留 hash 供分诊时区分不同人。 */
export function maskSpeakerName(name = '') {
  const s = String(name || '').trim();
  return s ? `nm_${shortHash(s, 8)}` : '';
}
function cleanEnvKey(envKey = '') {
  const s = String(envKey || '').trim();
  if (!s) return '';
  // 只接受受控形态，避免把任意长文本写进池子
  if (!/^(group|private|solo|env):?[A-Za-z0-9_:.-]{1,64}$/.test(s)) return '';
  return s.slice(0, 72);
}
function cleanMsgId(msgId = '') {
  const s = String(msgId ?? '').trim();
  if (!s) return '';
  return s.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
}

export function createPendingRules({ stateDir, log = () => {} }) {
  const file = path.join(stateDir, FILE);
  const load = () => {
    const d = readPending(file);
    const now = Date.now();
    const items = d.items.filter(x => now - Number(x.at || 0) < EXPIRE_MS);
    return { ...d, items };
  };
  const save = (d) => write(file, d);

  return {
    /**
     * 同一来源、场合和说话人仍在池中的原话只收一次。
     * opts: context/source/envKey/speakerId/speakerName/msgId
     *   envKey 未知时留空（旧条目兼容），分诊时不会猜环境。
     */
    add(text, {
      context = '', source = 'group', envKey = '', speakerId = '', speakerName = '', msgId = '',
    } = {}) {
      const body = String(text || '').trim();
      if (!body) return false;
      return withPendingWrite(stateDir, () => {
        const d = load();
        const item = { pendingId: crypto.randomUUID(), text: body.slice(0, 80),
          ...(body.length > 80 ? { truncated: true } : {}), context: String(context || '').slice(-120), source, at: Date.now(), seen: 0 };
        const ek = cleanEnvKey(envKey);
        const sid = maskSpeakerId(speakerId);
        const nmh = maskSpeakerName(speakerName);
        const mid = cleanMsgId(msgId);
        // 群友复述不能抢先占走后来的本人教导，旧截断行也不能代表完整原件。
        // 同一场景反复刷同一句不增加调用。新到的字段缺失时不能据此推定独立。
        if (d.items.some(x => {
          if (x.text !== item.text) return false;
          if (x.truncated && !item.truncated) return false;
          if (x.source !== source && [x.source, source].includes('group')) return false;
          if (ek && x.envKey !== ek) return false;
          if (sid && x.speakerId !== sid) return false;
          return true;
        })) return false;
        if (ek) item.envKey = ek;
        if (sid) item.speakerId = sid;
        if (nmh) item.nameHash = nmh;
        if (mid) item.msgId = mid;
        d.items.push(item);
        save(d);
        log(`[候选] 进池：${body.slice(0, 30)}（池里 ${d.items.length} 条）`);
        return true;
      });
    },

    /** Preview only. A counter is advanced only after a matching delivery. */
    take(n = 2, visible = () => true) {
      const { items } = load();
      return items.filter(x => pendingEligible(x) && x.triage.at <= Date.now() && visible(x))
        .sort((a, b) => Number(a.seen || 0) - Number(b.seen || 0) || a.at - b.at).slice(0, n);
    },

    // Only exact, unique, unchanged rows from the delivered snapshot. A
    // failed core write must leave that candidate available for later.
    review(picked, action, writeCore) {
      if (!picked || !pendingEligible(picked)) return false;
      return withPendingWrite(stateDir, () => {
        const d = load();
        // 旧数据仍要求原文唯一。新数据同时核版本号、说话人、作用域和完整快照；
        // 同一编号被两行占用或同一来源存在两条可认领的同文时，整次判断无效。
        const matches = d.items.filter(x => picked.pendingId
          ? x.pendingId === picked.pendingId || (x.text === picked.text && pendingEligible(x)
             && x.speakerId === picked.speakerId && x.envKey === picked.envKey)
          : x.text === picked.text);
        const row = matches[0];
        if (matches.length !== 1 || !pendingEligible(row) || row.triage.at > Date.now() ||
            pendingRevision(row) !== pendingRevision(picked)) return false;
        if (action === 'seen') row.seen = Number(row.seen || 0) + 1;
        else {
          if (action !== 'reject' && (action !== 'confirm' || writeCore(row) !== true)) return false;
          d.items.splice(d.items.indexOf(row), 1);
        }
        save(d);
        return true;
      });
    },

    list() { return load().items; },
    size() { return load().items.length; },
  };
}

// One ephemeral offer per accepted diary request. The MCP arguments alone,
// or an unrelated diary write, are never evidence of which rows were shown.
export function createDiaryReview({ seen, commit, now = Date.now, ttl = 15 * 60000 }) {
  const offers = new Map(), turns = new Map(), consumed = new Map();
  const id = x => typeof x === 'string' && x.length > 0 && x.length < 256;
  const ordinal = x => Number.isSafeInteger(x) && x >= 0;
  const hash = text => crypto.createHash('sha256').update(text).digest('hex');
  function clean() {
    for (const set of [offers, turns, consumed]) {
      for (const [k, v] of set) if (v.at > now() || now() - v.at >= ttl) set.delete(k);
      while (set.size > 16) set.delete(set.keys().next().value);
    }
  }
  function finish(t) {
    turns.delete(t.session);
    if (!t.rpc) return;
    offers.delete(t.rpc);
    consumed.set(t.rpc, { at: now() });
  }
  function bind(t) {
    const a = offers.get(t.rpc);
    if (!a || t.offer) return;
    if (a.key !== t.key || a.session !== t.session || a.prompt !== t.prompt || !a.current()) return finish(t);
    t.offer = a;
    seen(a.pending);
  }
  function accepted({ key, session, token, rpc, prompt, review, current }) {
    clean();
    if (!id(key) || !id(session) || !id(rpc) || !id(token) || !review?.block ||
        typeof prompt !== 'string' || !prompt.includes(review.block) ||
        prompt.indexOf(review.block) !== prompt.lastIndexOf(review.block) ||
        consumed.has(rpc) || offers.has(rpc) || !current()) return;
    const { rules, pending, day, file, body } = review;
    offers.set(rpc, { key, session, day, token: hash(token), prompt: hash(prompt),
      rules, pending, file, body, current, at: now() });
    const t = turns.get(session);
    if (t?.rpc === rpc) bind(t);
  }
  function frame({ key, session, event }) {
    const { type, data: d = {} } = event || {};
    if (!id(key) || !id(session) || !['turn/start', 'turn/end', 'user/message', 'tool/call', 'tool/result'].includes(type)) return;
    clean();
    const t = turns.get(session);
    if (type === 'turn/start') {
      if (t) finish(t);
      if (ordinal(d.turn)) turns.set(session, { key, session, turn: d.turn, at: now() });
      return;
    }
    if (!t) return;
    if (key !== t.key || type === 'turn/end') return finish(t);
    if (type === 'user/message') {
      const rpc = d.source?.rpcId;
      if (rpc == null && ['runtime-context','compact-checkpoint','repeat-tool-reminder'].includes(d.source?.kind)) return;
      const first = d.content?.[0];
      if (t.rpc || d.source?.kind !== 'user' || !id(d.id) || !id(rpc) || consumed.has(rpc) ||
          d.content?.length !== 1 || first?.type !== 'text' || !first.text || typeof first.text !== 'string') return finish(t);
      t.rpc = rpc;
      t.prompt = hash(first.text);
      return bind(t);
    }
    if (type === 'tool/call' && ['mcp__snowluma__qq_write_diary','qq_write_diary'].includes(d.name)) {
      if (!t.offer || t.call || !id(d.callId) || !ordinal(d.step) || d.turn !== t.turn) return finish(t);
      let a;
      try { a = typeof d.arguments === 'string' ? JSON.parse(d.arguments) : d.arguments; } catch { return finish(t); }
      if (a?.key !== key || !id(a.token) || hash(a.token) !== t.offer.token ||
          typeof a.text !== 'string' || !a.text.trim() || a.text.trim().length > 4000) return finish(t);
      t.call = d.callId;
      t.step = d.step;
      t.body = hash(a.text.trim());
      return;
    }
    if (type !== 'tool/result' || !t.call) return;
    const m = d.message;
    if (m?.toolCallId !== t.call && m?.source?.callId !== t.call) return;
    const a = t.offer;
    finish(t);
    if (m.toolCallId !== t.call || m.source?.callId !== t.call || d.turn !== t.turn || d.step !== t.step ||
        m.isError !== false || d.error || m.content?.length !== 1 || m.content[0]?.type !== 'text' ||
        m.content[0].isError || !t.text || hash(t.text) !== t.body || now() - a.at >= ttl || !a.current()) return;
    let result;
    try { result = JSON.parse(m.content[0].text); } catch { return; }
    if (result?.ok === true && result.date === a.day && result.file === a.day + '.md') commit(a, t.text);
  }
  function written({ key, session, token, day, text }) {
    clean();
    const t = turns.get(session);
    if (!t) return;
    if (!t.offer || t.text || key !== t.key || day !== t.offer.day || !id(token) ||
        hash(token) !== t.offer.token || !text || text.length > 4000) return finish(t);
    t.text = text;
  }
  function reset() { offers.clear(); turns.clear(); }
  return { accepted, written, frame, reset };
}

// Numbers are local to the displayed snapshot, never the live pool order.
// Legacy full quotes work only if the slang lane did not already own them.
export function diaryVotes({ pending, rules }, text, isSlang) {
  const votes = new Map();
  function vote(row, action) {
    if (!row) return;
    votes.set(row, votes.has(row) && votes.get(row) !== action ? null : action);
  }
  // Examples and reported speech can contain their own numbered lines.
  // Only a standalone line in the diary's own voice can carry feedback.
  let fence = '';
  const closing = { '「':'」', '『':'』', '“':'”', '‘':'’', '"':'"' };
  const quotes = [];
  for (const raw of text.split(/\r?\n/)) {
    const delimiter = /^(`{3,}|~{3,})/.exec(raw.trim())?.[1];
    if (fence) { if (delimiter?.startsWith(fence)) fence = ''; continue; }
    if (delimiter) { fence = delimiter; continue; }
    const quotedBefore = quotes.length > 0;
    for (const c of raw) {
      if (c === quotes.at(-1)) quotes.pop();
      else if (closing[c]) quotes.push(closing[c]);
    }
    if (quotedBefore || quotes.length || /^(?: {4}|\t|\s*>)/.test(raw)) continue;
    const line = raw.trim().replace(/^[-·•]\s*/, '');
    const index = /^(用过|不适合|认规则|不认规则)\s*[：:]\s*([1-9])$/.exec(line);
    if (index) {
      const [, label, n] = index;
      if (label.endsWith('规则')) vote(pending[n - 1], label === '认规则' ? 'confirm' : 'reject');
      else vote(rules[n - 1], label === '用过' ? 'used' : 'unfit');
      continue;
    }
    const legacy = /^(不?认)\s*[：:]\s*(.{2,80})$/.exec(line);
    if (!legacy || isSlang(legacy[2])) continue;
    const quoted = /^「([^「」]+)」(?:\s*——.+)?$/.exec(legacy[2]);
    const matches = pending.filter(p => p.text === (quoted?.[1] || legacy[2]));
    if (matches.length === 1) vote(matches[0], legacy[1] === '认' ? 'confirm' : 'reject');
  }
  return [...votes].filter(([, action]) => action);
}
