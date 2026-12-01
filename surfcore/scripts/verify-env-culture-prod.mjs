#!/usr/bin/env node
/**
 * 群风格归纳（env-culture）生产态验证 —— 只读，不归纳、不写盘
 *
 * 验收项（对真实 state）：
 *  1) env-culture.jsonl 里每个群：字段/schema/长度合法，证据逐字可在真实聊天样本里找到；
 *  2) active 的群才有一行注入文本（≤80 字、前缀「这个群的气氛：」）；A 群的行不进 B 群、私聊不进群；
 *  3) 旧词频垃圾不再进注入块：真实 buildExperienceBlock(dry) 里没有「这个环境常见的」
 *     /「话题常集中在…」/「反向文化」模板句；
 *  4) 配置闸：culture.heuristicEnabled=false；envCulture.enabled/inject.enabled 与实际状态一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEnvCulture } from '../src/env-culture.js';
import { initExperienceCore, resetExperienceCore } from '../src/experience-core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE = path.join(ROOT, 'state');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const expCfg = cfg.experience || {};
const envCfg = expCfg.envCulture || {};

const failures = [];
function check(cond, msg) { if (!cond) failures.push(msg); }
function ok(cond, msg) { if (cond) console.log(`  ✓ ${msg}`); else { failures.push(msg); console.log(`  ✗ ${msg}`); } }

function hayOf(sample) {
  if (!sample) return [];
  const norm = (t) => String(t || '').replace(/\s+/g, '');
  return [
    norm(sample.text),
    norm(`${sample.text}（${sample.media}）`),
    norm(`（${sample.media}）`),
    norm(`${sample.text}（附${sample.media}）`),
  ].filter(Boolean);
}

// 生产态回查用：忽略空白/标点差异（只比中文/字母/数字），避免「全角逗号」这类噪音误报。
function looseNorm(t) {
  return String(t || '').normalize('NFKC').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').toLowerCase();
}
/** quote 里可能有脱敏后的「某群友/管理员」，按通配位置顺序匹配。 */
function containsLoose(hay, quote) {
  const parts = String(quote || '').split(/某群友|群友|管理员/).map(looseNorm).filter(Boolean);
  if (!parts.length) return false;
  let idx = 0;
  for (const p of parts) {
    const j = hay.indexOf(p, idx);
    if (j < 0) return false;
    idx = j + p.length;
  }
  return true;
}

// 原始态（绕开采样/缓冲区滚动）回查：观察样本 records.jsonl + 当前 social-v2 消息。
function buildRawResolver() {
  const recordsById = new Map();
  try {
    for (const line of fs.readFileSync(path.join(STATE, 'experience', 'records.jsonl'), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const r = JSON.parse(line); if (r?.id) recordsById.set(String(r.id), r); } catch {}
    }
  } catch {}
  let social = {};
  try { social = JSON.parse(fs.readFileSync(path.join(STATE, 'social-v2.json'), 'utf8'))?.conversations || {}; } catch {}
  const cleanObs = (raw) => String(raw || '')
    .replace(/\[有人\]/g, '@某人')
    .replace(/\[表情[^\]]*\]/g, ' ').replace(/\[图片[^\]]*\]/g, ' ')
    .replace(/\[语音[^\]]*\]/g, ' ').replace(/\[视频[^\]]*\]/g, ' ')
    .replace(/\[转发消息[^\]]*\]/g, ' ').replace(/\[链接\]/g, ' ').trim();
  const stripMedia = (t) => String(t || '').replace(/^\[(图片|表情|语音|视频|转发消息)[^\]]*\]\s*/g, '').replace(/\[(图片|表情|语音|视频|转发消息)[^\]]*\]/g, ' ').trim();
  const haysByEnv = new Map();
  function collectEnvHays(envKey) {
    if (haysByEnv.has(envKey)) return haysByEnv.get(envKey);
    const hays = [];
    for (const rec of recordsById.values()) {
      if (String(rec?.env?.key || '') !== String(envKey)) continue;
      const raw = String(rec?.observation?.what || '');
      if (!raw) continue;
      const cleaned = cleanObs(raw);
      for (const t of [raw, cleaned]) {
        if (!t) continue;
        hays.push(looseNorm(t), looseNorm(`${t}（附图片）`), looseNorm(`${t}（附表情）`), looseNorm(`${t}（图片）`), looseNorm(`${t}（表情）`));
      }
    }
    for (const m of (Array.isArray(social?.[envKey]?.recentMessages) ? social[envKey].recentMessages : [])) {
      const raw = String(m.plain || m.text || '');
      if (!raw) continue;
      const cleaned = stripMedia(raw);
      const media = /^\[表情/.test(raw) || (m.media || []).some?.((x) => x?.kind === 'sticker') ? '表情'
        : /^\[图片/.test(raw) ? '图片' : '';
      for (const t of [raw, cleaned]) {
        if (!t) continue;
        hays.push(looseNorm(t), looseNorm(`${t}（附${media || '图片'}）`), looseNorm(`${t}（图片）`), looseNorm(`${t}（表情）`));
      }
    }
    haysByEnv.set(envKey, hays);
    return hays;
  }
  return function rawHays(envKey, obsId) {
    const hays = [...collectEnvHays(envKey)];
    // 精确到 obsId 时再补它的原文（多数情况下已在 env 全量里）
    const rec = recordsById.get(String(obsId));
    if (rec) {
      const raw = String(rec?.observation?.what || '');
      if (raw) hays.push(looseNorm(raw), looseNorm(cleanObs(raw)), looseNorm(`${cleanObs(raw)}（附图片）`));
    }
    return hays;
  };
}

async function main() {
  // ── A. env-culture 条目 / 证据 / 注入隔离（只读）─────────────────────────
  const ec = createEnvCulture({
    cfg: { ...envCfg, enabled: true },
    paths: { stateDir: STATE, rootDir: ROOT },
    api: {},
    log: () => {},
  });
  const entries = ec.listEntries();
  ok(entries.length >= 1, `env-culture 已入库 ${entries.length} 个群`);
  const lines = new Map();
  let rolledChecks = 0;
  for (const entry of entries) {
    const tag = entry.envKey;
    ok(entry.topic === '群风格', `${tag} topic=群风格`);
    ok(entry.impression && entry.impression.length <= 40, `${tag} impression ≤40（${Array.from(entry.impression || '').length}）`);
    ok(!entry.detail || entry.detail.length <= 300, `${tag} detail ≤300`);
    ok(entry.attributes && ['tone', 'len', 'meme', 'media', 'topics', 'taboo'].every((k) => k in entry.attributes), `${tag} attributes 六维齐全`);
    ok(Array.isArray(entry.evidence) && entry.evidence.length >= 1 && entry.evidence.length <= 6, `${tag} evidence 1~6 条（${entry.evidence?.length || 0}）`);
    ok(['candidate', 'active', 'draft', 'retired'].includes(String(entry.status)), `${tag} status 合法（${entry.status}）`);
    ok(Number.isFinite(Number(entry.confidence)) && entry.confidence >= 0 && entry.confidence <= 1, `${tag} confidence 0~1`);
    ok(Number(entry.version) >= 1, `${tag} version≥1`);
    // 证据逐字校验：用同一套确定性采样重建样本（数据没变时结果稳定）
    const collected = ec.buildGroupSamples({ envKey: tag, at: Number(entry.run?.at || entry.updatedAt || Date.now()), days: 30 });
    const byId = new Map((collected.samples || []).map((s) => [String(s.obsId), s]));
    const rawHays = buildRawResolver();
    for (const ev of entry.evidence || []) {
      const sample = byId.get(String(ev.obsId));
      let verified = false;
      if (sample) {
        const q = String(ev.quote || '').replace(/\s+/g, '');
        verified = hayOf(sample).some((h) => h.includes(q));
      }
      if (!verified) {
        // 最近消息缓冲区会滚动：按 obsId 找不到时，回原始态（观察样本/当前消息）逐字回查。
        const hayLoose = rawHays(tag, String(ev.obsId));
        verified = hayLoose.some((h) => containsLoose(h, ev.quote));
        if (verified) {
          rolledChecks += 1;
          console.log(`  ~ ${tag} 证据 ${ev.obsId} 已滚动，回原始态核对通过：${ev.quote}`);
        }
      }
      check(verified, `${tag} 证据 quote 必须逐字来自真实样本：${ev.quote}（obsId=${ev.obsId}）`);
    }
    // 注入行：只有 active 有；≤80；含本群 impression；不串群
    const line = ec.getInjectionLine(tag);
    lines.set(tag, line);
    if (entry.status === 'active') {
      ok(line.startsWith('这个群的气氛：'), `${tag} active 注入行前缀正确`);
      ok(Array.from(line).length <= 80, `${tag} 注入行 ≤80 字（${line.length}）`);
      ok(line.includes(entry.impression), `${tag} 注入行就是本群 impression`);
    } else {
      ok(line === '', `${tag} ${entry.status} 不注入`);
    }
  }
  // 互不串：A 的行里不能出现 B 的 impression
  for (const [a, la] of lines) {
    for (const [b, lb] of lines) {
      if (a === b || !la || !lb) continue;
      const eB = entries.find((e) => e.envKey === b);
      check(!la.includes(eB.impression), `注入串群：${a} 的行里出现了 ${b} 的画像`);
    }
  }
  ok(ec.getInjectionLine('private:1000000001') === '', '私聊不注入群风格');
  ok(ec.getInjectionLine('group:000000') === '', '未入库的群不注入');
  const st = ec.getStats();
  ok(st.budget.cap >= st.budget.tokens, `token cap 未超（${st.budget.tokens}/${st.budget.cap}）`);
  console.log(`  证据核对：${rolledChecks} 条因最近消息缓冲区滚动改为原始态回查（均通过）`);
  console.log(`  成本账本：day=${st.budget.day} tokens=${st.budget.tokens}/${st.budget.cap} calls=${st.budget.calls} cost=¥${Number(st.budget.costCny).toFixed(4)}`);

  // ── B. 旧词频垃圾不再注入（真实 experience-core 只读 dry）────────────────
  const core = initExperienceCore({
    cfg: {
      ...expCfg,
      api: {
        apiKey: String(cfg.webSearch?.apiKey || ''),
        apiKeyEnv: String(cfg.webSearch?.apiKeyEnv || 'DEEPSEEK_API_KEY'),
        baseURL: String(cfg.webSearch?.baseURL || ''),
      },
      ownerId: String(cfg.ownerQQ || ''),
    },
    paths: { stateDir: STATE },
    log: () => {},
  });
  ok(core.cfg.culture.heuristicEnabled === false, 'experience.culture.heuristicEnabled=false（旧聚合不再派生）');
  const envObj = (key) => ({ key, platform: 'qq', visibility: key.startsWith('private:') ? 'private' : 'public', place: '', people: [], objects: [], bodyState: {}, selfNames: [] });
  for (const entry of entries) {
    const block = await core.buildExperienceBlock(envObj(entry.envKey), { dry: true });
    const garbage = /这个环境常见的|话题常集中在|反向文化|这里常用简短表达|这里常用「/.test(block);
    ok(!garbage, `${entry.envKey} 注入块不含旧词频模板句`);
    const cultureRows = (() => {
      try {
        return fs.readFileSync(path.join(STATE, 'experience', 'records.jsonl'), 'utf8')
          .split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
          .filter((r) => r && r.experienceType === 'culture');
      } catch { return []; }
    })();
    if (cultureRows.length) {
      ok(cultureRows.every((r) => r.injectable === false || r.pendingDeep === true || r.evidenceGrade === 'heuristic' || r.status === 'decayed'),
        `旧 culture 行（${cultureRows.length} 条）都带审计标记/已衰减，不满足注入条件`);
    }
    if (block) console.log(`  注入块（${entry.envKey}）首 120 字：${block.replace(/\n/g, ' / ').slice(0, 120)}`);
  }
  // 私聊块也不能出现群风格行
  {
    const block = await core.buildExperienceBlock(envObj('private:1000000001'), { dry: true });
    ok(!/这个群的气氛：/.test(block), '私聊注入块不含群风格行');
  }

  // ── C. 配置闸 ────────────────────────────────────────────────────────────
  ok(envCfg.enabled === true, 'config.experience.envCulture.enabled=true');
  ok(envCfg.inject?.enabled === true, 'config.experience.envCulture.inject.enabled=true');
  ok(envCfg.inject?.maxChars <= 80, 'config inject.maxChars≤80');

  try { resetExperienceCore(); } catch {}

  // ── 汇总 ────────────────────────────────────────────────────────────────
  console.log('\n群风格注入预览：');
  for (const [k, v] of lines) console.log(`  ${k}: ${v || '(无 active)'}`);
  if (failures.length) {
    console.error(`\n生产态验证失败 ${failures.length} 项：`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log('\n生产态自验全部通过');
}

main().catch((e) => { console.error('FAILED:', e?.stack || e); process.exit(2); });
