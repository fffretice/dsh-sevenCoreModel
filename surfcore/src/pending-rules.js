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

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { items: [] }; }
}
function write(file, data) {
  try { fs.writeFileSync(file, JSON.stringify(data, null, 2)); } catch {}
}
function shortHash(input = '', len = 12) {
  return crypto.createHash('sha1').update(String(input)).digest('hex').slice(0, Math.max(1, Number(len) || 12));
}
/** 说话人 id 脱敏：原文只用于分组，不落盘。 */
export function maskSpeakerId(id = '') {
  const s = String(id || '').trim();
  return s ? `sp_${shortHash(s)}` : '';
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
    const d = read(file);
    const now = Date.now();
    const items = (Array.isArray(d.items) ? d.items : []).filter((x) => x && now - Number(x.at || 0) < EXPIRE_MS);
    return { items };
  };
  const save = (d) => write(file, d);

  return {
    /**
     * 收一条候选。同样的文本不重复收。
     * opts: context/source/envKey/speakerId/speakerName/msgId
     *   envKey 未知时留空（旧条目兼容），分诊时不会猜环境。
     */
    add(text, {
      context = '', source = 'group', envKey = '', speakerId = '', speakerName = '', msgId = '',
    } = {}) {
      const body = String(text || '').trim();
      if (!body) return false;
      const d = load();
      if (d.items.some((x) => x.text === body)) return false;
      const item = { text: body, context: String(context || '').slice(-120), source, at: Date.now(), seen: 0 };
      const ek = cleanEnvKey(envKey);
      const sid = maskSpeakerId(speakerId);
      const nmh = maskSpeakerName(speakerName);
      const mid = cleanMsgId(msgId);
      if (ek) item.envKey = ek;
      if (sid) item.speakerId = sid;
      if (nmh) item.nameHash = nmh;
      if (mid) item.msgId = mid;
      d.items.push(item);
      save(d);
      log(`[候选] 进池：${body.slice(0, 30)}（池里 ${d.items.length} 条）`);
      return true;
    },

    /** 取最多 n 条没展示过的，供 prompt 注入。 */
    take(n = 2) {
      const d = load();
      // 2026-12-02（PM3）：只注入已完成分诊且判定为「需要她认」的候选；
      // 未分诊的群聊碎片（实测每天几十条）不摆到她的日记里。
      const eligible = d.items.filter((x) => x && x.triage && x.triage.kind === 'needs_her_input');
      const picked = eligible.sort((a, b) => Number(a.seen || 0) - Number(b.seen || 0) || a.at - b.at).slice(0, n);
      for (const p of picked) p.seen = Number(p.seen || 0) + 1;
      save(d);
      return picked;
    },

    /** 她认了 → 交给调用方写进规则核心，然后从池里删掉。 */
    confirm(text) {
      const d = load();
      const i = d.items.findIndex((x) => x.text === String(text || '').trim());
      if (i < 0) return null;
      const [gone] = d.items.splice(i, 1);
      save(d);
      log(`[候选] 她认了：${gone.text.slice(0, 30)}`);
      return gone;
    },

    /** 她说不认 → 直接删。 */
    reject(text) {
      const d = load();
      const i = d.items.findIndex((x) => x.text === String(text || '').trim());
      if (i < 0) return false;
      d.items.splice(i, 1);
      save(d);
      return true;
    },

    list() { return load().items; },
    size() { return load().items.length; },
  };
}
