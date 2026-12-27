/**
 * 通用社交边界状态 —— bridge 侧 shadow 适配层（2026-12-18，task-61 follow-up v2）
 *
 * 定位：**只记录 state/审计，不改任何行为**（不拦发送、不提示、不改 presend/唤醒/概率/情绪）。
 * 本轮只接 shadow；soft/live 也按 shadow 记录（effectiveMode='shadow'）。
 *
 * 2026-12-18 三审修复要点：
 *  - reserved2 可达：入站由 bridge 在 `recordMemoryInboxEvent` / 纯媒体入库后调用（早于所有模式分支）；
 *    tick 由 bridge 独立 unref 定时器 + 入站/发送前顺带结算（不再依赖 isSocialEnabled）。
 *  - 归因：显式 action（initiate/interject/reply/unknown）；无证据记 unknown、**不建 openInitiative**；
 *    private 发送恒 reply；followsSelf 用「最近自己发言时间」（state.lastReplyAt/lastInitiatedAt + meta.lastSelfAt）。
 *  - answered 收紧：只有 directed/引用/叫名（由 bridge isDirectedText 判）或「短窗/同主题弱接话」才算；
 *    否则留观察窗，到期 tick 先结算 ignored；观察窗与 pendingMaxAge 对齐（10min）。
 *  - 纠正去重：按 type+文本哈希+时间窗（不靠 matchWeakCue 跳过）；同句 cue 与既有因果检测只记一次。
 *  - 隐私：私聊 evidence 只存类型/长度/哈希/是否 cue，绝不存原文；群默认最小化（只存 cue 短词 + 长度/哈希），
 *    `evidenceMode:'full'` 可开；state 文件与审计 0600。
 *  - 策略：driveMultiplier/willingness/hint 阈值/窗口均在 core policy；evaluateOpportunity 不建空 env；
 *    热切 stateFile 重载；坏 state 先备份/拒绝覆盖；off 由 bridge 缓存避免每次 loadConfig；tick 批量 save；
 *    审计按大小轮转。
 *
 * 平台/环境细节由 bridge 注入（stateDir、loadSettings、isDirectedText、log、now）；
 * QQ 弱 cue 适配器在 `src/adapters/qq-group.js`（边缘层），核心 `src/social-initiative.js` 零平台依赖。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  createState, normalizeState, applyEvent, evaluateAction, getSnapshot, resolvePending,
  envKey, mergePolicy, POLICY_VERSION,
} from './social-initiative.js';
import { mapCueToBoundaryEvent, matchWeakCue, matchReengageCue } from './adapters/qq-group.js';

export const STORE_SCHEMA = 'social-initiative-store.v1';
export const INTENT_TTL_MS = 5 * 60_000;
export const FOLLOWS_SELF_WINDOW_MS = 120_000;
export const SHORT_ANSWER_WINDOW_MS = 60_000;
export const RECENT_INBOUND_REPLY_MS = 90_000;
export const CORRECTION_DEDUP_MS = 60_000;
export const DEFAULT_AUDIT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_EVIDENCE = 80;

/** 主动类唤醒 reason：这类回合里她发的第一条消息算「自己起题/主动插话」。 */
export const AUTONOMOUS_WAKE_REASONS = new Set(['drive', 'purpose', 'selftime', 'proactivecheck', 'narrative', 'kfc', 'research', 'sticker-review']);
/** 回应类唤醒 reason：被叫到/被问/概率/图/拍一拍/收尾检查等，发的消息算正常接话。 */
export const REPLY_WAKE_REASONS = new Set(['atmention', 'namemention', 'question', 'keyword', 'probability', 'image', 'sticker', 'media', 'poke', 'answer', 'bootstrap', 'admin', 'history', 'timeout', 'replycheck', 'retry', 'reply']);

export const INTENT_ACTION = Object.freeze({
  '主动开话题': 'initiate',
  '冷场试探': 'initiate',
  '活跃期回应': 'interject',
  '触发进入活跃': 'interject',
  '私聊即时回应': 'reply',
  '活跃超时退场': 'reply',
});

export function normalizeAction(v) {
  const a = String(v ?? '').trim().toLowerCase();
  return ['initiate', 'interject', 'reply', 'unknown'].includes(a) ? a : '';
}

/** 显式 action > private/replyTarget > 本回合 wake reason；无证据返回 unknown（调用方不得据此建 pending）。 */
export function actionForSend({ kind = 'group', wakeReason = '', hasReplyTarget = false, explicitAction = '' } = {}) {
  const ex = normalizeAction(explicitAction);
  if (ex) return ex;
  if (kind === 'private') return 'reply';
  if (hasReplyTarget) return 'reply';
  const r = String(wakeReason || '').toLowerCase().split(':')[0];
  if (AUTONOMOUS_WAKE_REASONS.has(r)) return 'initiate';
  if (REPLY_WAKE_REASONS.has(r)) return 'reply';
  return 'unknown';
}

export function envFromKey(key) {
  const raw = String(key || '').trim();
  const i = raw.indexOf(':');
  if (i <= 0) return { kind: 'other', id: raw };
  return { kind: raw.slice(0, i), id: raw.slice(i + 1) };
}

function shortText(v, max = MAX_EVIDENCE) { return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max); }
function hashText(v) { return crypto.createHash('sha1').update(String(v ?? '')).digest('hex').slice(0, 12); }
const ANCHOR_STOP = /[的了呢吗啊吧呀哦我你他她它是在有就都也还和与及把被给对说这那哪什么怎么一个不没很太]/;
function contentAnchors(text) {
  const s = String(text || '').toLowerCase();
  const out = new Set();
  for (const w of s.match(/[a-z][a-z0-9_+-]{1,}/g) || []) if (w.length >= 2) out.add(w);
  const han = s.replace(/[^\u4e00-\u9fff]+/g, ' ');
  for (const seg of han.split(/\s+/).filter(Boolean)) {
    for (let i = 0; i + 1 < seg.length; i += 1) {
      const bg = seg.slice(i, i + 2);
      if (!ANCHOR_STOP.test(bg[0]) && !ANCHOR_STOP.test(bg[1])) out.add(bg);
    }
  }
  return out;
}
export function sharesAnchor(a, b) {
  const A = contentAnchors(a); if (!A.size) return false;
  const B = contentAnchors(b); if (!B.size) return false;
  for (const x of A) if (B.has(x)) return true;
  return false;
}

/**
 * @param {object} deps
 * @param {string} deps.stateDir 持久化目录（bridge STATE_DIR）
 * @param {() => {enabled:boolean, mode?:string, effectiveMode?:string, policy?:object, stateFile:string, auditFile:string, evidenceMode?:'minimal'|'full', auditMaxBytes?:number}} deps.loadSettings
 * @param {(info:{text:string,textContent?:string,quoteTargetIsSelf?:boolean,isOwner?:boolean,kind?:string,event?:object}) => boolean} deps.isDirectedText
 * @param {(msg:string) => void} [deps.log]
 * @param {() => number} [deps.now]
 */
export function createSocialInitiativeShadow(deps = {}) {
  const { stateDir, loadSettings, isDirectedText, log = () => {}, now = () => Date.now() } = deps || {};
  if (typeof stateDir !== 'string' || !stateDir) throw new Error('createSocialInitiativeShadow: stateDir required');
  if (typeof loadSettings !== 'function') throw new Error('createSocialInitiativeShadow: loadSettings required');
  if (typeof isDirectedText !== 'function') throw new Error('createSocialInitiativeShadow: isDirectedText required');

  const S = {
    loaded: false, loadedFile: '', loadedAt: 0,
    envs: new Map(),            // envKey -> state
    lastSelfAt: new Map(),      // envKey -> ms（另与 state.lastReplyAt/lastInitiatedAt 取 max；meta 持久化）
    lastSelfText: new Map(),    // envKey -> 最近自己一句（仅内存，用于 answered 弱接话；不落盘/不审计）
    lastInboundAt: new Map(),   // envKey -> ms
    intent: new Map(),          // envKey -> {action,label,reason,source,at}
    recentCorrections: new Map(), // envKey -> [{hash, at, id}]
    corruptBackup: '', saveBlocked: false,
  };
  const safeLog = (msg) => { try { log(msg); } catch {} };

  function settings() {
    let raw = null;
    try { raw = loadSettings(); } catch (error) { safeLog(`[社交边界] 读配置失败（按 off 处理）：${String(error?.message || error)}`); }
    if (!raw) return { enabled: false, mode: 'off', effectiveMode: 'off', policy: mergePolicy({}), stateFile: '', auditFile: '', evidenceMode: 'minimal', auditMaxBytes: DEFAULT_AUDIT_MAX_BYTES };
    const mode = raw.mode != null ? String(raw.mode) : (raw.enabled === true ? 'shadow' : 'off');
    const effective = raw.effectiveMode != null ? String(raw.effectiveMode) : (raw.enabled === true ? 'shadow' : 'off');
    if (raw.enabled === false || mode === 'off' || effective === 'off') {
      return { enabled: false, mode: 'off', effectiveMode: 'off', policy: mergePolicy({}), stateFile: '', auditFile: '', evidenceMode: 'minimal', auditMaxBytes: DEFAULT_AUDIT_MAX_BYTES };
    }
    let policy;
    try { policy = mergePolicy(raw.policy && typeof raw.policy === 'object' ? raw.policy : {}); } catch { policy = mergePolicy({}); }
    const maxBytes = Number(raw.auditMaxBytes);
    return {
      enabled: true,
      mode,
      effectiveMode: effective || 'shadow',
      policy,
      stateFile: String(raw.stateFile || ''),
      auditFile: String(raw.auditFile || ''),
      evidenceMode: raw.evidenceMode === 'full' ? 'full' : 'minimal',
      auditMaxBytes: Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_AUDIT_MAX_BYTES,
    };
  }

  function stateFileOf(s) { return path.resolve(stateDir, s.stateFile || 'social-initiative.json'); }
  function auditFileOf(s) { return path.resolve(stateDir, s.auditFile || 'social-initiative-audit.jsonl'); }

  function backupBadState(file, why) {
    try {
      if (!fs.existsSync(file)) return '';
      const bak = `${file}.bad-${now()}`;
      fs.copyFileSync(file, bak);
      try { fs.chmodSync(bak, 0o600); } catch {}
      safeLog(`[社交边界] state 文件异常（${why}），已备份 ${path.basename(bak)} 并拒绝覆盖原文件`);
      return bak;
    } catch (error) {
      S.saveBlocked = true;
      safeLog(`[社交边界] state 文件异常且备份失败（${why}）：${String(error?.message || error)}；本次 shadow 不覆盖原文件`);
      return '';
    }
  }

  function ensureLoaded(s) {
    const file = stateFileOf(s);
    if (S.loaded && S.loadedFile === file) return; // 热切 stateFile → 重新加载
    S.loaded = true; S.loadedFile = file; S.loadedAt = now();
    S.envs.clear(); S.lastSelfAt.clear(); S.lastSelfText.clear();
    S.corruptBackup = ''; S.saveBlocked = false;
    let rawText;
    try { rawText = fs.readFileSync(file, 'utf8'); } catch (error) {
      if (error?.code !== 'ENOENT') safeLog(`[社交边界] 读取 state 失败（按空状态）：${String(error?.message || error)}`);
      return;
    }
    let raw;
    try { raw = JSON.parse(rawText); } catch (error) {
      S.corruptBackup = backupBadState(file, 'json_parse');
      S.saveBlocked = true; // 坏 state：先备份、本次拒绝覆盖原文件
      return;
    }
    if (!raw || typeof raw !== 'object' || raw.schema !== STORE_SCHEMA || (raw.envs != null && typeof raw.envs !== 'object')) {
      S.corruptBackup = backupBadState(file, 'schema_mismatch');
      S.saveBlocked = true;
      return;
    }
    const envs = raw.envs || {};
    for (const [k, v] of Object.entries(envs)) {
      try { S.envs.set(k, normalizeState(v, envFromKey(k), { now: now() })); } catch {}
    }
    const meta = raw.meta && typeof raw.meta === 'object' ? raw.meta : {};
    if (meta.lastSelfAt && typeof meta.lastSelfAt === 'object') {
      for (const [k, v] of Object.entries(meta.lastSelfAt)) {
        const t = Number(v);
        if (Number.isFinite(t) && t > 0) S.lastSelfAt.set(k, t);
      }
    }
  }

  function save(s) {
    if (S.saveBlocked) { safeLog('[社交边界] 坏 state 未备份成功：本次跳过写盘，避免覆盖原文件'); return; }
    try {
      const file = stateFileOf(s);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const envs = {};
      for (const [k, st] of S.envs) envs[k] = st;
      const meta = { lastSelfAt: Object.fromEntries([...S.lastSelfAt.entries()].filter(([, v]) => Number.isFinite(Number(v)) && Number(v) > 0)) };
      const payload = { schema: STORE_SCHEMA, policyVersion: POLICY_VERSION, updatedAt: new Date(now()).toISOString(), meta, envs };
      const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, file);
        try { fs.chmodSync(file, 0o600); } catch {}
      } catch (error) {
        try { fs.unlinkSync(tmp); } catch {}
        throw error;
      }
    } catch (error) {
      safeLog(`[社交边界] 写 state 失败（仅 shadow 记录，忽略）：${String(error?.message || error)}`);
    }
  }

  function rotateAuditIfNeeded(file, s) {
    try {
      const st = fs.statSync(file);
      if (st.size >= s.auditMaxBytes) {
        const bak = `${file}.1`;
        try { fs.rmSync(bak, { force: true }); } catch {}
        fs.renameSync(file, bak);
      }
    } catch {}
  }

  function audit(s, entry) {
    try {
      const file = auditFileOf(s);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      rotateAuditIfNeeded(file, s);
      const row = { at: new Date(now()).toISOString(), requestedMode: s.mode, effectiveMode: s.effectiveMode, shadowOnly: true, ...entry };
      fs.appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 });
      try { fs.chmodSync(file, 0o600); } catch {}
    } catch (error) {
      safeLog(`[社交边界] 写审计失败（仅 shadow 记录，忽略）：${String(error?.message || error)}`);
    }
  }

  function envKeyOf(key) { return envKey(envFromKey(key)); }
  function stateOf(key) {
    const env = envFromKey(key); const k = envKey(env);
    if (!S.envs.has(k)) S.envs.set(k, createState(env, { now: now() }));
    return S.envs.get(k);
  }
  function peekState(key) {
    const env = envFromKey(key); const k = envKey(env);
    return S.envs.get(k) || createState(env, { now: now() });
  }

  function fieldsOf(state, s, at) {
    try {
      const snap = getSnapshot(state, { now: at, policy: s.policy });
      return {
        cooling: snap.cooling, restraint: snap.restraint, unanswered: snap.unanswered, engagement: snap.engagement,
        threshold: snap.initiativeThreshold, topicFitFloor: snap.topicFitFloor, tendency: snap.initiativeTendency,
        driveMultiplier: snap.driveMultiplier, pending: Boolean(snap.pending), reentryKind: snap.reentry?.kind || 'none',
      };
    } catch { return {}; }
  }

  /** 证据最小化 + 私聊脱敏：私聊永不存原文；群默认只留 cue 短词 + 长度/哈希；full 可开。 */
  function evidenceFor(s, key, text, cue) {
    const t = String(text ?? '');
    const kind = envFromKey(key).kind;
    const base = { evidenceLen: t.length, evidenceHash: hashText(t), cue: cue ? shortText(cue, 24) : '' };
    if (kind === 'private') return { evidence: '', evidenceMode: 'private_redacted', ...base };
    if (s.evidenceMode === 'full') return { evidence: shortText(t, MAX_EVIDENCE), evidenceMode: 'group_full', ...base };
    return { evidence: cue ? shortText(cue, 24) : '', evidenceMode: 'group_minimal', ...base };
  }

  function applyRaw(key, event, s, meta = {}) {
    const env = envFromKey(key); const k = envKey(env);
    const at = Number.isFinite(Number(event.at)) ? Number(event.at) : now();
    const cur = stateOf(key);
    let next;
    try { next = applyEvent(cur, { ...event, at, env }, { policy: s.policy, now: at }); } catch (error) {
      safeLog(`[社交边界] 应用事件失败（仅 shadow，忽略）：${String(error?.message || error)}`); return null;
    }
    S.envs.set(k, next);
    save(s);
    audit(s, {
      kind: meta.kind || 'event', key: String(key), env: k,
      eventType: event.type, action: meta.action || event.action || '', actor: event.actor?.role || '',
      ...fieldsOf(next, s, at),
      ...(meta.extra || {}),
      evidence: shortText(event.evidence), basis: Array.isArray(event.basis) ? event.basis.slice(0, 6) : [], source: event.source || '',
    });
    return { state: next, event: { ...event, at, env } };
  }

  function settleStale(key, s, at) {
    const k = envKeyOf(key);
    const cur = S.envs.get(k);
    if (!cur || !cur.openInitiative) return false;
    let out;
    try { out = resolvePending(cur, { now: at, policy: s.policy }); } catch { return false; }
    if (!out || !out.event) return false;
    S.envs.set(k, out.state);
    audit(s, {
      kind: 'resolved', key: String(key), env: k, eventType: 'ignored', action: '', actor: 'system',
      ...fieldsOf(out.state, s, at), evidence: '', evidenceMode: 'none', basis: out.event.basis || [], source: out.event.source || '',
      note: 'observation_window_elapsed_before_next_event',
    });
    return true;
  }

  function dedupCorrection(key, text, at, eventId = '') {
    const k = envKeyOf(key);
    const list = (S.recentCorrections.get(k) || []).filter((x) => at - x.at <= CORRECTION_DEDUP_MS);
    const h = eventId ? `id:${eventId}` : hashText(text);
    if (list.some((x) => x.hash === h)) { S.recentCorrections.set(k, list); return true; }
    list.push({ hash: h, at });
    S.recentCorrections.set(k, list.slice(-20));
    return false;
  }

  function inbound(key, info = {}) {
    const s = settings(); if (!s.enabled) return null;
    ensureLoaded(s);
    const at = now();
    const text = String(info.text ?? '');
    const env = envFromKey(key); const k = envKey(env);
    const settled = settleStale(key, s, at); // 过期 pending 先结算 ignored，再处理新消息
    const cur = stateOf(key);
    // followsSelf 用「最近自己发言时间」——不再用 openInitiative（避免卡死 pending 永久为真）
    const lastSelf = Math.max(Number(S.lastSelfAt.get(k) || 0), Number(cur.lastReplyAt || 0), Number(cur.lastInitiatedAt || 0));
    const followsSelf = lastSelf > 0 && at - lastSelf <= FOLLOWS_SELF_WINDOW_MS;
    let directed = false;
    try { directed = Boolean(isDirectedText({ ...info, text })); } catch { directed = false; }
    const actorRole = info.isOwner ? 'owner' : 'other';
    const mapped = mapCueToBoundaryEvent({ text, outcomeLabel: '', actorRole, at, env, followsSelf, source: 'bridge:adapter-weak-cue' });
    let event = null; let cue = ''; let confidence = 'cue'; let answeredBasis = '';
    if (mapped.event) {
      if (mapped.event.type === 'correction' && dedupCorrection(key, text, at, info.eventId || '')) return null;
      event = mapped.event; cue = mapped.cue?.cue || ''; confidence = mapped.fallback ? 'low' : 'cue';
    } else {
      const re = matchReengageCue(text);
      if (re && (followsSelf || directed)) {
        cue = re.cue; confidence = 'cue';
        event = { type: 'reengage', at, env, actor: { role: actorRole }, strength: 0.75, confidence: 0.6, basis: [`cue:${re.cue}`, 'follows_self_or_directed'], source: 'bridge:adapter-weak-cue' };
      } else if (directed) {
        confidence = 'explicit';
        event = { type: 'directed', at, env, actor: { role: actorRole }, strength: 0.8, confidence: 0.8, basis: ['bridge:isDirectedText'], source: 'bridge:bridge-direct' };
      } else if (cur.openInitiative) {
        // answered 收紧：仅短窗（≤60s）或与她自己上一句有同主题弱锚点；否则留观察窗（到期 ignored）
        const shortWindow = lastSelf > 0 && at - lastSelf <= SHORT_ANSWER_WINDOW_MS;
        const related = sharesAnchor(text, S.lastSelfText.get(k) || '');
        if (shortWindow || related) {
          answeredBasis = shortWindow && related ? 'short+related' : shortWindow ? 'short' : 'related';
          confidence = 'weak';
          event = { type: 'answered', at, env, actor: { role: actorRole }, strength: related ? 0.55 : 0.5, confidence: 0.55, basis: [`bridge:pending_uptake:${answeredBasis}`], source: 'bridge:heuristic' };
        }
      }
    }
    S.lastInboundAt.set(k, at);
    if (!event) { if (settled) save(s); return null; }
    const evd = evidenceFor(s, key, text, cue);
    event = { ...event, evidence: evd.evidence };
    return applyRaw(key, event, s, {
      kind: 'inbound',
      extra: {
        directed, followsSelf, confidence, cue: evd.cue, cueFallback: mapped.fallback === true,
        answeredBasis, evidenceMode: evd.evidenceMode, evidenceLen: evd.evidenceLen, evidenceHash: evd.evidenceHash,
        note: answeredBasis ? `answered_${answeredBasis}` : '',
      },
    });
  }

  function observeCorrection(key, info = {}) {
    const s = settings(); if (!s.enabled) return null;
    ensureLoaded(s);
    const text = String(info.text ?? '');
    if (!text) return null;
    const at = now();
    const k = envKeyOf(key);
    // 去重按 type+文本哈希+时间窗（或显式 eventId），不再用「是否命中弱 cue」跳过：
    // 否则 cue 未覆盖/入站不可达时，既有因果检测到的纠正会被静默丢掉。
    if (dedupCorrection(key, text, at, info.eventId || '')) return null;
    settleStale(key, s, at);
    const env = envFromKey(key);
    const actorRole = info.isOwner ? 'owner' : 'other';
    const cue = matchWeakCue(text)?.cue || '';
    const evd = evidenceFor(s, key, text, cue);
    return applyRaw(key, {
      type: 'correction', at, env, actor: { role: actorRole }, strength: 0.7, confidence: 0.7,
      evidence: evd.evidence, basis: ['bridge:causal_correction'], source: 'bridge:causal',
    }, s, {
      kind: 'inbound',
      extra: {
        directed: false, followsSelf: false, confidence: 'causal', cue: evd.cue,
        evidenceMode: evd.evidenceMode, evidenceLen: evd.evidenceLen, evidenceHash: evd.evidenceHash,
        note: 'existing_causal_detection_no_new_vocab',
      },
    });
  }

  function noteIntent(key, spec) {
    const s = settings(); if (!s.enabled) return;
    const k = envKeyOf(key);
    let x = spec;
    if (typeof x === 'string') x = { label: x, action: normalizeAction(x) || INTENT_ACTION[x] || '' };
    if (!x || typeof x !== 'object') return;
    const action = normalizeAction(x.action) || INTENT_ACTION[String(x.label || '')] || '';
    if (!action || action === 'unknown') { S.intent.delete(k); return; }
    S.intent.set(k, {
      action, label: String(x.label || ''), reason: String(x.reason || ''), source: String(x.source || ''), at: now(),
    });
  }

  function clearIntent(key) {
    try { S.intent.delete(envKeyOf(key)); } catch {}
  }

  function sendOutcome(key, info = {}) {
    const s = settings(); if (!s.enabled) return null;
    ensureLoaded(s);
    const at = now();
    const env = envFromKey(key); const k = envKey(env);
    settleStale(key, s, at); // 旧 pending 过期先结算，再记本次发送
    const intentRaw = S.intent.get(k);
    S.intent.delete(k);
    const intent = intentRaw && at - Number(intentRaw.at || 0) <= INTENT_TTL_MS ? intentRaw : null;
    const hasReplyTarget = info.replyToMessageId != null || info.atUserId != null;
    const text = String(info.rawText || (Array.isArray(info.messages) ? info.messages.join('\n') : ''));
    const explicit = normalizeAction(info.action) || (intent ? normalizeAction(intent.action) : '');
    const wakeReason = String(info.wakeReason || intent?.reason || '');
    let action = actionForSend({ kind: env.kind, wakeReason, hasReplyTarget, explicitAction: explicit });
    let confidence = explicit ? 'explicit' : (wakeReason ? 'wake_reason' : (hasReplyTarget ? 'reply_target' : ''));
    if (env.kind === 'private') { action = 'reply'; confidence = confidence || 'private'; }
    if (!explicit && action === 'unknown') {
      const lastIn = Number(S.lastInboundAt.get(k) || 0);
      if (lastIn > 0 && at - lastIn <= RECENT_INBOUND_REPLY_MS) { action = 'reply'; confidence = 'recent_inbound'; }
    }
    // 无论是否建 pending，都记「最近自己发言」；文本仅内存（answered 弱接话用），不落盘、不审计。
    S.lastSelfAt.set(k, at);
    S.lastSelfText.set(k, text.slice(0, 500));
    const evidenceMeta = { evidenceMode: env.kind === 'private' ? 'private_redacted' : 'none', evidenceLen: text.length, evidenceHash: hashText(text) };
    if (action === 'unknown') {
      save(s); // 只持久化 meta.lastSelfAt；不建 env/pending
      audit(s, {
        kind: 'send', key: String(key), env: k, eventType: 'none', action: 'unknown', actor: 'self',
        ...fieldsOf(peekState(key), s, at),
        intentLabel: intent?.label || '', intentReason: intent?.reason || '', intentSource: intent?.source || '',
        hasReplyTarget, wakeReason, confidence: 'unknown', verdict: 'unknown', allowed: true, gated: false,
        note: 'no_evidence_no_pending; openInitiative_not_created', ...evidenceMeta,
      });
      return null;
    }
    const cur = stateOf(key);
    let evaluation = null;
    try {
      evaluation = action === 'reply'
        ? evaluateAction(cur, { now: at, policy: s.policy, action: 'reply' })
        : evaluateAction(cur, { now: at, policy: s.policy, action, topicFit: 0.5 });
    } catch {}
    const event = action === 'reply'
      ? { type: 'reply', at, env, actor: { role: 'self' }, source: 'bridge:send' }
      : { type: 'initiative', at, env, actor: { role: 'self' }, action: action === 'interject' ? 'interject' : 'initiate', source: 'bridge:send' };
    return applyRaw(key, event, s, {
      kind: 'send', action,
      extra: {
        intentLabel: intent?.label || '', intentReason: intent?.reason || '', intentSource: intent?.source || '',
        hasReplyTarget, wakeReason, confidence,
        verdict: evaluation?.verdict || (action === 'reply' ? 'reply' : 'allow'),
        allowed: evaluation?.allowed ?? true, gated: evaluation?.gated ?? false,
        gate: evaluation?.gate ?? null, willingness: evaluation?.willingness ?? null,
        topicFit: evaluation?.topicFit ?? null, topicFitSource: action === 'reply' ? '' : 'unknown_0.5',
        note: 'record_only_no_behavior', ...evidenceMeta,
      },
    });
  }

  function tick() {
    const s = settings(); if (!s.enabled) return 0;
    ensureLoaded(s);
    const at = now();
    let resolved = 0; let changed = false;
    for (const [k, cur] of [...S.envs.entries()]) {
      if (!cur || !cur.openInitiative) continue;
      let out;
      try { out = resolvePending(cur, { now: at, policy: s.policy }); } catch { continue; }
      if (!out || !out.event) continue;
      S.envs.set(k, out.state); resolved += 1; changed = true;
      audit(s, {
        kind: 'resolved', key: k, env: k, eventType: 'ignored', action: '', actor: 'system',
        ...fieldsOf(out.state, s, at), evidence: '', evidenceMode: 'none', basis: out.event.basis || [], source: out.event.source || '',
        note: 'observation_window_elapsed',
      });
    }
    if (changed) save(s); // 批量 save
    return resolved;
  }

  function evaluateOpportunity(key, type, topicFit = 0.5) {
    const s = settings(); if (!s.enabled) return null;
    ensureLoaded(s);
    const at = now();
    const env = envFromKey(key); const k = envKey(env);
    const cur = S.envs.get(k) || createState(env, { now: at }); // 不建空 env、不写 state
    let r;
    try {
      r = evaluateAction(cur, {
        now: at, policy: s.policy, action: 'initiate',
        topicFit: Number.isFinite(Number(topicFit)) ? Number(topicFit) : 0.5,
      });
    } catch { return null; }
    audit(s, {
      kind: 'opportunity', key: String(key), env: k, opportunity: String(type || 'unknown'), action: 'initiate', actor: 'self',
      ...fieldsOf(cur, s, at), verdict: r.verdict, allowed: r.allowed, gated: r.gated,
      gate: r.gate, willingness: r.willingness, topicFit: r.topicFit, topicFitSource: 'unknown_0.5',
      evidence: '', evidenceMode: 'none', basis: ['record_only_no_behavior'], source: 'bridge:opportunity',
      note: 'record_only_no_behavior',
    });
    return r;
  }

  function status() {
    const s = settings();
    return {
      settings: { enabled: s.enabled, mode: s.mode, effectiveMode: s.effectiveMode, stateFile: s.stateFile ? path.basename(s.stateFile) : '', evidenceMode: s.evidenceMode },
      loaded: S.loaded, loadedFile: S.loadedFile ? path.basename(S.loadedFile) : '', loadedAt: S.loadedAt,
      corruptBackup: S.corruptBackup ? path.basename(S.corruptBackup) : '', saveBlocked: S.saveBlocked,
      envs: [...S.envs.keys()],
      pending: [...S.envs.entries()].filter(([, st]) => st?.openInitiative).map(([k, st]) => ({ env: k, at: st.openInitiative.at })),
      intentKeys: [...S.intent.keys()],
    };
  }

  return { inbound, observeCorrection, noteIntent, clearIntent, sendOutcome, tick, evaluateOpportunity, status, envFromKey };
}

export default createSocialInitiativeShadow;
