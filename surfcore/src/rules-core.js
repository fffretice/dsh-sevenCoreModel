/**
 * 规则核心的自动写入与遗忘（2026-10-30 管理员定的规则）
 *
 *   · 管理员教的 → 直接进规则核心，但**语义是「强倾向」而不是硬规则**：
 *     分量比其他习惯重，遇到状态/场合不合适可以只做一半，不必机械执行。
 *   · 其他人/群里学到的 → 先走学习账本，达到门槛才进规则核心
 *   · 规则核心里的条目长期不用 → 删掉，只留一句「印象」
 *     （这样被人问起她可以「诶…好像有这么件事，但记不清了」，比硬编好）
 */

import fs from 'node:fs';
import path from 'node:path';

const MARKERS = {
  owner: '<!-- AUTO:owner -->',
  group: '<!-- AUTO:group -->',
  impression: '<!-- AUTO:impression -->',
};

const SECTIONS = {
  owner: '## 管理员教过的（分量最重，但不是命令）',
  group: '## 群里学到的（够了才进来）',
  impression: '## 模糊印象（记得有这么回事，细节忘了）',
};

function readFileSafe(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (err) {
    // An unreadable rules file is not an empty first-run file.
    if (err?.code === 'ENOENT' && !fs.existsSync(file)) return '';
    throw err;
  }
}

/** 把文件按「自动区段」切开；没有标记的文件原样返回。 */
export function parseSections(text) {
  const src = String(text || '');
  const idx = {};
  for (const [k, m] of Object.entries(MARKERS)) idx[k] = src.indexOf(m);
  return { text: src, idx };
}

/** 确保文件里存在三个自动区段（不存在就追加）。 */
export function ensureSections(file) {
  let text = readFileSafe(file);
  let changed = false;
  for (const [key, heading] of Object.entries(SECTIONS)) {
    if (!text.includes(MARKERS[key])) {
      text = `${text.trimEnd()}\n\n${heading}\n${MARKERS[key]}\n`;
      changed = true;
    }
  }
  if (changed) fs.writeFileSync(file, text);
  return text;
}

/** 取某区段里的自动条目（- 开头的行）。 */
export function listAutoRules(text, section) {
  const src = String(text || '');
  const start = src.indexOf(MARKERS[section]);
  if (start < 0) return [];
  const rest = src.slice(start);
  const nextMark = Object.values(MARKERS)
    .map((m) => rest.indexOf(m, MARKERS[section].length))
    .filter((i) => i > 0)
    .sort((a, b) => a - b)[0];
  const block = nextMark ? rest.slice(0, nextMark) : rest;
  return block.split('\n').filter((l) => l.trim().startsWith('- ')).map((l) => l.trim().slice(2));
}

function insertAfterMarker(text, section, line) {
  const marker = MARKERS[section];
  const at = text.indexOf(marker);
  if (at < 0) return text;
  const insertAt = at + marker.length;
  return `${text.slice(0, insertAt)}\n${line}${text.slice(insertAt)}`;
}

function removeLine(text, section, ruleText) {
  const lines = text.split('\n');
  const markerIdx = lines.findIndex((l) => l.includes(MARKERS[section]));
  if (markerIdx < 0) return text;
  // 2026-11-25 P0：线上规则行都带「（M/D）」后缀，而调用方（decay 候选、日记自评）传的是 meta
  // 里的文本，没有后缀——原来精确相等比不到，删不掉原文却照样加印象，于是每条降级都
  // 变成「原文 + 印象」重复（11-23/11-24 那两次 dupimp 的真根因）。
  const norm = (v) => String(v || '').trim().replace(/^-\s*/, '').replace(/（\d{1,2}\/\d{1,2}）$/, '').trim();
  const want = norm(ruleText);
  for (let i = markerIdx + 1; i < lines.length; i++) {
    if (lines[i].includes('<!-- AUTO:')) break;
    const cur = norm(lines[i]);
    if (cur === want || (want.length >= 8 && cur.includes(want))) {
      lines.splice(i, 1);
      break;
    }
  }
  return lines.join('\n');
}

/** 加一条规则（自动去重）。返回 true 表示真的写进去了。 */
export function addRule(file, { section = 'owner', text, date = new Date() } = {}) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!clean) return false;
  let body = ensureSections(file);
  const existing = listAutoRules(body, section);
  if (existing.some((r) => r.includes(clean) || clean.includes(r))) return false;
  const stamp = `${date.getMonth() + 1}/${date.getDate()}`;
  body = insertAfterMarker(body, section, `- ${clean}（${stamp}）`);
  body = trimAutoRules(body, section, section === 'owner' ? 18 : 12);
  fs.writeFileSync(file, body);
  return true;
}

/** 自动区段封顶：只留最新的 N 条，旧的直接丢掉（不进印象，避免越堆越多）。 */
function trimAutoRules(text, section, max) {
  const marker = MARKERS[section];
  const at = text.indexOf(marker);
  if (at < 0) return text;
  const head = text.slice(0, at + marker.length);
  const rest = text.slice(at + marker.length);
  const lines = rest.split('\n');
  let kept = 0;
  const out = [];
  for (const line of lines) {
    if (line.trim().startsWith('- ')) {
      if (kept < max) { out.push(line); kept += 1; }
      continue;
    }
    if (line.includes('<!-- AUTO:') && line !== marker) {
      out.push(...lines.slice(lines.indexOf(line)));
      break;
    }
    out.push(line);
  }
  return head + out.join('\n');
}

/** 降级：从规则区段移除，进「模糊印象」。 */
export function demoteRule(file, { section = 'owner', text } = {}) {
  let body = ensureSections(file);
  const target = String(text || '').trim();
  if (!target) return false;
  if (!listAutoRules(body, section).some((r) => r.includes(target))) return false;
  const before = body;
  body = removeLine(body, section, target);
  const impression = target.replace(/（\d+\/\d+）$/, '').trim();
  const impPrefix = `- 好像有过「${impression.slice(0, 40)}」这回事`;
  const hasImp = body.includes(impPrefix);
  const removed = body !== before;
  // 2026-11-25 P0（审查）：原文没删掉就不能返回 true——调用方（桥接日记自评）收到 true
  // 会把 meta 条目删掉，规则却还在文件里注入，变成永久脱管。已不在且已有印象 = 幂等成功。
  if (!removed) return hasImp;
  // 去重：同一句话只留一条印象（自动降级和手工整理可能先后碰同一句）。
  if (hasImp) { fs.writeFileSync(file, body); return true; }
  body = insertAfterMarker(body, 'impression', `${impPrefix}这回事，但细节记不清了`.replace('这回事这回事', '这回事'));
  // 2026-11-06：降级从 14 天缩到 48 小时后，这节会涨得很快。
  // 只留最近 15 条——细节反正都写进记忆库了，这里只负责「提醒有这么回事」。
  body = trimImpressionSection(body, 15);
  fs.writeFileSync(file, body);
  return true;
}

/** 判定哪些规则该忘（长期没用 + 放得够久）。 */
/** 只保留 impression 段最近 n 条，防止它撑爆规则文件。 */
function trimImpressionSection(body, keep = 15) {
  const marker = MARKERS.impression;
  const at = body.indexOf(marker);
  if (at < 0) return body;
  const head = body.slice(0, at + marker.length);
  const rest = body.slice(at + marker.length);
  const nextSection = rest.search(/\n## /);
  const secBody = nextSection >= 0 ? rest.slice(0, nextSection) : rest;
  const tail = nextSection >= 0 ? rest.slice(nextSection) : '';
  const lines = secBody.split('\n').filter((l) => l.trim().startsWith('- '));
  if (lines.length <= keep) return body;
  return head + '\n' + lines.slice(-keep).join('\n') + '\n' + tail;
}

export function pickForgotten(meta, { now = Date.now(), idleDays = 2, minAgeDays = 2 } = {}) {
  // 2026-11-06 管理员要求：从 14 天缩到 48 小时。
  // 规则核心常年贴着 6000 上限（今天还超限截掉了三条真规则），
  // 那些几十天没碰过的条目不腾地方，新规则就进不来。
  // 降级不是删除——印象会写进记忆库，她以后遇到类似情况能翻到。
  const day = 24 * 3600 * 1000;
  return (meta?.rules || []).filter((r) => {
    const added = Number(r.addedAt) || 0;
    const used = Number(r.lastUsedAt) || added;
    return added > 0 && now - used > idleDays * day && now - added > minAgeDays * day;
  });
}

export const __test = { MARKERS, SECTIONS };

// Older classifiers sometimes saved a failed decision as an automatic rule.
// Revoke only that decision's authority in the read view. Never edit the archive,
// reinterpret a manual rule, or identify two teachings by a shared prefix.
export function reviewedRuleView(body, rows, ownerKey, loadRoutes, protectedRule) {
  const unchanged = { body, rows };
  if (!body || !ownerKey || ownerKey === 'private:' || !protectedRule || !Array.isArray(rows)) return unchanged;
  const suspect = rows.filter(r => r?.section === 'owner' && r.source === 'owner' &&
    r.via === 'private-teaching-route' && r.gate === 'deep-route' &&
    r.gateReason === 'route_fallback' && r.fromKey === ownerKey &&
    Number.isSafeInteger(r.addedAt) && r.addedAt > 0 && typeof r.text === 'string' &&
    r.text.trim() && r.text.length < 80 && !protectedRule.test(r.text)); // route log clips at 80
  if (!suspect.length) return unchanged;
  const lines = body.split('\n');
  const marker = MARKERS.owner;
  const start = lines.indexOf(marker);
  if (start < 0 || start !== lines.lastIndexOf(marker)) return unchanged;
  const routes = loadRoutes();
  const hide = new Set(), held = new Set();
  for (const r of suspect) {
    if (rows.some(other => other !== r && other?.text === r.text)) continue;
    const same = routes.filter(e => e?.key === ownerKey && e.text === r.text);
    if (same.length !== 1) continue;
    const event = same[0];
    if (event.v !== 1 || event.kind !== 'fallback_hard_rule' || event.confidence !== 0 ||
        !Number.isSafeInteger(event.at) || event.at > r.addedAt || r.addedAt - event.at > 120000) continue;
    const date = new Date(r.addedAt);
    const stamp = '（' + (date.getMonth() + 1) + '/' + date.getDate() + '）';
    const item = '- ' + r.text.replace(/\s+/g, ' ').trim() + stamp;
    const i = lines.indexOf(item);
    if (i <= start || i !== lines.lastIndexOf(item) ||
        lines.slice(start + 1, i).some(l => /^\s*(?:#|<!--)/.test(l))) continue;
    hide.add(i);
    held.add(r);
  }
  if (!hide.size) return unchanged;
  return { body: lines.filter((_, i) => !hide.has(i)).join('\n'), rows: rows.filter(r => !held.has(r)) };
}

// Share the exact same eligibility check with the prompt delivery audit.
export function readRuleView(body, rows, ownerKey, stateDir, protectedRule) {
  try {
    return reviewedRuleView(body, rows, ownerKey, () => {
      const source = path.join(stateDir, 'teaching-route-log.jsonl');
      if (fs.statSync(source).size > 4 * 1024 * 1024) throw new Error('route history needs review');
      const routes = [];
      let skipped = false;
      for (const line of fs.readFileSync(source, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { routes.push(JSON.parse(line)); }
        catch (error) {
          // 只容忍一行没有 JSON 结构的杂字。半条路由有可能是后来确认，不能擅自跳过。
          if (skipped || /[{}\[\]"\\:]/.test(line)) throw error;
          skipped = true;
        }
      }
      return routes;
    }, protectedRule);
  } catch { return { body, rows }; }
}
