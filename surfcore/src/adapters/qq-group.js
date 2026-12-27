/**
 * QQ 群聊弱 cue 适配器（平台边缘层，2026-12-18 task-61 follow-up）
 *
 * 只做一件事：把 QQ 群聊里「像是边界/拒绝/纠正/重新邀请」的消息，结合上下文，
 * 映射成核心的通用事件输入（boundary / rejection / correction / reengage）。
 * - 不是生产硬规则：弱 cue + 紧跟她的发言（followsSelf）/ 结果标签 + 拿不准回退 null；
 * - 不写死原句/群号/作者；cue 表可替换/关闭；
 * - 被 `src/social-initiative-shadow.js`（bridge 生产 shadow）与 `scripts/group-boundary-shadow.mjs`（回放）共用；
 * - 核心 `src/social-initiative.js` 不 import 本文件、不认识这些词。
 */

export const CUE_SETS = Object.freeze({
  boundary: [/闭嘴/, /住口/, /别说了/, /少说两句/, /别吵/, /安静点/, /\bshut\s*up\b/i, /\bbe\s+quiet\b/i],
  rejection: [/没问你/, /谁问你了/, /不是问你/, /没人问你/, /别搞/, /别插嘴/, /轮不到你/, /关你什么事/, /没让你说/, /别接话/],
  correction: [/不是这个意思/, /理解错了/, /看错了/, /我说的是/, /你误会了/, /搞错了/, /说错了/],
});

// 明确重新邀请/解禁（边界之后把话头递回来）；仅作弱 cue，需 followsSelf 或 directed 才采用。
export const REENGAGE_CUES = Object.freeze([
  /你说吧/, /你说说/, /可以说了/, /没事了/, /继续聊/, /别憋着/, /想说什么就说/, /好了你说/,
]);
export function matchReengageCue(text) {
  const s = String(text || '');
  for (const re of REENGAGE_CUES) { const m = s.match(re); if (m) return { cue: m[0], pattern: String(re) }; }
  return null;
}

export function matchWeakCue(text) {
  const s = String(text || '');
  for (const type of ['boundary', 'rejection', 'correction']) {
    for (const re of CUE_SETS[type]) {
      const m = s.match(re);
      if (m) return { type, cue: m[0], pattern: String(re) };
    }
  }
  return null;
}

/**
 * 弱 cue + 结果标签 → 通用边界事件（boundary / rejection / correction）。
 * - 有结果标签（rejected/correction）时：cue 只用来决定 severity/type，无 cue 也能回退成 rejection/correction（较低置信）。
 * - 没有结果标签时：必须 cue + 紧跟她的贡献（followsSelf）才发事件；否则回退 null（不猜）。
 */
export function mapCueToBoundaryEvent({
  text, outcomeLabel = '', actorRole = 'other', at, env, followsSelf = true, source = 'adapter:weak_cue+outcome',
} = {}) {
  if (at == null || !Number.isFinite(Number(at))) return { event: null, cue: null, fallback: true, reason: 'missing_at' };
  const label = String(outcomeLabel || '').toLowerCase();
  const cue = matchWeakCue(text);
  const actor = { role: ['owner', 'other', 'system'].includes(actorRole) ? actorRole : 'other' };
  const base = { at: Number(at), env, actor, evidence: String(text || '').slice(0, 200), source };
  if (label === 'correction' || label === 'mild_rebuke') {
    const type = label === 'mild_rebuke' ? 'correction' : 'correction';
    const isCue = cue?.type === 'correction';
    return {
      event: { ...base, type, strength: isCue ? 0.75 : 0.6, confidence: isCue ? 0.9 : 0.7, basis: [...(isCue ? [`cue:${cue.pattern || cue.cue}`] : []), `outcome:${label}`, 'follows_self'] },
      cue, fallback: !isCue, reason: isCue ? 'cue+outcome' : 'outcome_only',
    };
  }
  if (label === 'rejected') {
    const boundaryCue = cue?.type === 'boundary';
    const rejectionCue = cue?.type === 'rejection';
    if (boundaryCue) {
      return {
        event: { ...base, type: 'boundary', strength: 1.0, confidence: 0.9, basis: [`cue:${cue.pattern || cue.cue}`, 'outcome:rejected', 'follows_self'] },
        cue, fallback: false, reason: 'cue_boundary+outcome',
      };
    }
    return {
      event: { ...base, type: 'rejection', strength: rejectionCue ? 0.95 : 0.85, confidence: rejectionCue ? 0.9 : 0.65, basis: [...(rejectionCue ? [`cue:${cue.pattern || cue.cue}`] : []), 'outcome:rejected', 'follows_self'] },
      cue, fallback: !rejectionCue, reason: rejectionCue ? 'cue_rejection+outcome' : 'outcome_only',
    };
  }
  // 没有结果标签：只接受「弱 cue + 紧跟她的贡献」；否则不猜（可回退）
  if (cue && followsSelf) {
    const strength = cue.type === 'boundary' ? 0.95 : cue.type === 'correction' ? 0.6 : 0.75;
    return {
      event: { ...base, type: cue.type, strength, confidence: 0.6, basis: [`cue:${cue.pattern || cue.cue}`, 'follows_self', 'no_outcome_label'] },
      cue, fallback: false, reason: 'cue+follows_self',
    };
  }
  return { event: null, cue, fallback: true, reason: cue ? 'cue_not_following_self' : 'no_cue_no_outcome' };
}

