#!/usr/bin/env node
/**
 * 群风格归纳 CLI（env-culture）v1 —— 2026-11-30
 *
 * 用途：
 *   · 手动跑一次/只读查看某几个群的聊天窗口与归纳 prompt（不发模型、不写盘）
 *   · 低峰/手动真跑归纳，落库 state/experience/env-culture.jsonl（证据够→active，不够→candidate）
 *   · 运维：看 stats/list、回滚（active→draft）、owner 确认（candidate→active）
 *
 * 只读命令：--samples / --dry-run / --stats / --list 不写任何文件（哪怕 --dry-run 也不写）。
 * 真跑需要 config.webSearch.apiKey（或 DEEPSEEK_API_KEY）——与 deepJudge 同一把 key，成本单列账本。
 *
 * 示例：
 *   node scripts/env-culture-once.mjs --samples --env group:1000000002
 *   node scripts/env-culture-once.mjs --dry-run
 *   node scripts/env-culture-once.mjs --force --env group:1000000002,group:1000000003
 *   node scripts/env-culture-once.mjs --stats
 *   node scripts/env-culture-once.mjs --set-status group:1000000002=draft
 *   node scripts/env-culture-once.mjs --confirm group:1000000004
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEnvCulture } from '../src/env-culture.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE_DIR = (() => {
  const i = process.argv.indexOf('--state-dir');
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return path.resolve(process.argv[i + 1]);
  return path.join(ROOT, 'state');
})();

function arg(name, dft = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true) : dft;
}
function has(flag) { return process.argv.includes(`--${flag}`); }

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); } catch { return {}; }
}
function apiFromConfig(cfg) {
  const w = cfg.webSearch || {};
  return { apiKey: String(w.apiKey || ''), apiKeyEnv: String(w.apiKeyEnv || 'DEEPSEEK_API_KEY'), baseURL: String(w.baseURL || '') };
}
/** 自动发现：social-v2 里的 group:* 会话 + 观察样本里的 group:* env。 */
function discoverEnvKeys() {
  const keys = new Set();
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'social-v2.json'), 'utf8'));
    for (const k of Object.keys(raw?.conversations || {})) if (String(k).startsWith('group:')) keys.add(String(k));
  } catch {}
  try {
    for (const line of fs.readFileSync(path.join(STATE_DIR, 'experience', 'records.jsonl'), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const r = JSON.parse(line); const k = String(r?.env?.key || ''); if (r?.kind === 'observed' && k.startsWith('group:')) keys.add(k); } catch {}
    }
  } catch {}
  return [...keys].sort();
}
function envKeysFromArgs(prefix = 'env') {
  const raw = arg(prefix, '');
  if (!raw || raw === true) return [];
  return String(raw).split(',').map((x) => x.trim()).filter(Boolean);
}
function fmtCost(n) { return `¥${(Number(n) || 0).toFixed(4)}`; }
function printEntry(entry) {
  console.log(`\n── ${entry.envKey} [${entry.status}] confidence=${entry.confidence} version=${entry.version} ──`);
  console.log(`impression: ${entry.impression}`);
  if (entry.detail) console.log(`detail: ${entry.detail}`);
  if (entry.attributes) {
    for (const [k, v] of Object.entries(entry.attributes)) if (v) console.log(`  ${k}: ${v}`);
  }
  console.log(`evidence (${(entry.evidence || []).length}):`);
  for (const e of entry.evidence || []) console.log(`  - [${e.dim}] ${e.obsId}: ${e.quote}`);
  if (entry.sampleStats) console.log(`samples: ${entry.sampleStats.sampleCount}/${entry.sampleStats.rawCount} 条，跨 ${entry.sampleStats.days} 天；来源 ${JSON.stringify(entry.sampleStats.sources)}`);
  if (entry.run) console.log(`run: model=${entry.run.model} tokens=${entry.run.tokens} cost=${fmtCost(entry.run.costCny)}`);
}

async function main() {
  const cfg = loadConfig();
  const ecfg = { ...((cfg.experience || {}).envCulture || {}) };
  const ec = createEnvCulture({
    cfg: { ...ecfg, enabled: true },     // CLI 显式命令：不写配置也能只读查看/手动跑
    paths: { stateDir: STATE_DIR, rootDir: ROOT },
    api: apiFromConfig(cfg),
    log: (line) => console.log(line),
  });

  if (has('stats')) {
    const s = ec.getStats();
    console.log(JSON.stringify(s, null, 1));
    return 0;
  }
  if (has('list')) {
    for (const e of ec.listEntries()) printEntry(e);
    return 0;
  }
  const setStatusRaw = arg('set-status', '');
  if (setStatusRaw && setStatusRaw !== true) {
    const [envKey, status] = String(setStatusRaw).split('=');
    const r = ec.setStatus({ envKey, status, note: String(arg('note', 'manual_cli')) });
    console.log(JSON.stringify({ ok: r.ok, reason: r.reason, envKey, status }, null, 1));
    return r.ok ? 0 : 1;
  }
  const confirmEnv = arg('confirm', '');
  if (confirmEnv && confirmEnv !== true) {
    const entries = Array.isArray(ec.listEntries()) ? ec.listEntries() : [];
    const target = entries.find((e) => String(e.envKey) === String(arg('confirm')));
    if (!target) { console.error(`未找到 env: ${arg('confirm')}`); return 1; }
    if (target.status === 'active') { console.log(`${target.envKey} 已是 active`); return 0; }
    const r = ec.confirm({ envKey: target.envKey });
    if (r.ok) printEntry(r.entry);
    return r.ok ? 0 : 1;
  }

  const keys = envKeysFromArgs() .length ? envKeysFromArgs() : discoverEnvKeys();
  if (!keys.length) { console.error('没有可归纳的群 env（--env 指定或 social-v2/records 里有 group:*）'); return 1; }
  const samplesOnly = has('samples');
  const dryRun = has('dry-run');
  const force = has('force') || !has('low-peak');

  let totalTokens = 0; let totalCost = 0; let failed = 0;
  for (const envKey of keys) {
    if (samplesOnly || dryRun) {
      const c = ec.buildGroupSamples({ envKey });
      if (!c.ok) { console.log(`\n── ${envKey}：${c.reason}`); failed += 1; continue; }
      console.log(`\n── ${envKey}：样本 ${c.samples.length}/${c.stats.rawCount} 条，跨 ${c.stats.days} 天；来源 ${JSON.stringify(c.stats.sources)}；媒体 ${c.stats.mediaCount}，引用 ${c.stats.quotedCount}，管理员 ${c.stats.ownerCount}，有人接 ${c.stats.replyYes}，没人接 ${c.stats.replyNo}`);
      console.log(`  每天：${JSON.stringify(c.stats.perDay)}；时段：${JSON.stringify(c.stats.daypart)}；平均 ${c.stats.avgTextLen} 字`);
      if (samplesOnly) {
        const n = Number(arg('limit', 40)) || 40;
        c.samples.slice(-n).forEach((s, i) => console.log(`  ${i + 1}. [${s.source}] ${s.role}: ${s.text}${s.media ? `（${s.media}）` : ''}${s.reply === true ? ' #有人接' : s.reply === false ? ' #没人接' : ''}${s.quoted ? ' #引用' : ''}`));
        continue;
      }
      const p = ec.buildPrompt(c);
      console.log('\n--- system ---\n' + p.system);
      console.log('\n--- user ---\n' + p.user);
      continue;
    }
    const r = await ec.runInduction({ envKey, force });
    if (r.ok) {
      totalTokens += Number(r.tokens) || 0; totalCost += Number(r.costCny) || 0;
      if (r.entry) printEntry(r.entry);
      else console.log(`\n── ${envKey}：${r.reason}`);
    } else {
      failed += 1;
      console.log(`\n── ${envKey}：失败/跳过 ${r.reason || ''}`);
    }
  }
  const s = ec.getStats();
  console.log(`\n成本账本：today tokens=${s.budget.tokens}/${s.budget.cap}，calls=${s.budget.calls}，cost=${fmtCost(s.budget.costCny)}；本次≈${totalTokens} tokens / ${fmtCost(totalCost)}`);
  if (!samplesOnly && !dryRun) console.log(`入库：active=${s.active} candidate=${s.candidate} draft=${s.draft}（${s.entries} 个 env）`);
  return failed ? 1 : 0;
}

main().then((code) => process.exit(code)).catch((e) => { console.error(String(e?.stack || e)); process.exit(2); });
