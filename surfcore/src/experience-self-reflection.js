/**
 * 2026-11-30：她自己房间/日记里的经验总结 → candidate culture（self_reflection）。
 * 纯函数：只提取，不写盘、不调模型；写盘/激活由 experience-core 负责。
 * 规则：只认明确的「以后/下次/学到/经验/记一句」句式；不把普通日记叙事当经验。
 */
const REFLECTION_RE = /^(以后|下次|下回|学到|经验[:：]|记一句|记牢|总结一下|别再)|(?:^|[。！？；;：:，,])(以后(?:遇到|看到|碰到|再|要|别|先|开口|有人)|下次(?:遇到|看到|碰到|再|要|别|先)|下回(?:遇到|看到|碰到)|学到|经验[:：])/;
const SKIP_RE = /^(#|<!--|```|>|\[|（|\(|—|-\s*$)/;

function cleanLine(line = '') {
  return String(line || '')
    .replace(/^#{1,6}\s*/g, '')
    .replace(/^[-*+]\s+/g, '')
    .replace(/^>\s*/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
function candidateFromSentence(sentence, meta) {
  const text = cleanLine(sentence);
  if (!text || text.length < 12 || text.length > 160) return null;
  if (SKIP_RE.test(text) || !REFLECTION_RE.test(text)) return null;
  if (/https?:\/\/|www\./i.test(text)) return null;
  // PII：号码/长数字/@昵称先脱敏；脱敏后仍要有实质内容。
  const safe = text
    .replace(/(?:https?:\/\/|www\.)\S+/gi, '[链接]')
    .replace(/\b\d{7,}\b/g, '[号码]')
    .replace(/@[\w\u4e00-\u9fa5·.-]{1,32}/g, '@某人')
    .trim();
  if (safe.length < 12) return null;
  const topic = safe.slice(0, 20).replace(/[，,。；;：:！!？?]+$/, '') || '自己总结的经验';
  const impression = safe.slice(0, 40);
  return { topic, impression, detail: safe, at: Number(meta?.at) || 0, source: String(meta?.source || 'room'), file: String(meta?.file || '') };
}

export function extractSelfReflectionCandidates({ texts = [], now = Date.now(), max = 6 } = {}) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(texts) ? texts : []) {
    const body = String(item?.text || '');
    if (!body.trim()) continue;
    for (const line of body.split('\n')) {
      for (const sentence of line.split(/(?<=[。！？!?])/)) {
        const c = candidateFromSentence(sentence, { at: item.at || now, source: item.source || 'room', file: item.file || '' });
        if (!c) continue;
        const sig = c.detail.slice(0, 80);
        if (seen.has(sig)) continue;
        seen.add(sig);
        out.push(c);
        if (out.length >= Math.max(1, Number(max) || 6)) return out;
      }
    }
  }
  return out;
}
