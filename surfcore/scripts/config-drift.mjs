#!/usr/bin/env node
/**
 * 配置双源漂移检查（只读报告；不改任何文件、不阻断）
 * ------------------------------------------------------------------
 * 背景（2026-12-14 审计 F6 / 12-15 整改 task-25）：
 *   - `config.json` 是 live 配置；`config.example.json` 是出厂模板，
 *     同时被插件 `readQqConfig()` 当默认层 deepMerge（见 plugins/surfcore/lib/store.js）。
 *   - 两边长期漂移：live 有 148 个键 example 没有；example 有 33 个键 live 没显式写；
 *     44 个共同键取值不同；example 还缺 memoryCard / vision.endpoint 等关键节。
 *   - 本脚本只报告差异，不合并、不改文件、不退出非 0（只报告不阻断）。
 *
 * 报告四块：
 *   1. missingInExample：live 有、example 没有的键（标 sensitive；敏感键本就不该复制进模板）
 *   2. exampleOnly：example 有、live 没显式写的键（模板默认层——live 实际也吃到这些默认值）
 *   3. changed：两边都有但值不同的键（敏感键只列路径、不打印值；非敏感数值/布尔才显示取值）
 *   4. sensitiveLeaks（high）：live 的敏感值/个人 ID（token、key、QQ/群号、个人路径等）
 *      出现在 example 里 → 脱敏失败。**应为 0**；>0 只报 high 告警，退出码仍为 0（不阻断）。
 *
 * 敏感键判定（isSensitivePath）：按路径分段匹配，不靠整串子串（避免 tokenGuard 被误判）：
 *   - 数字段（5~12 位）→ QQ/群号（ID 键或数组项路径）
 *   - 精确段名：ownerQQ / ownerUin / admin / allow / deny / private / groups / members /
 *     allowGroups / groupAliases / groupInterests / groupWakesPerDay / groupHourlyWakes /
 *     selfAliases / selfNicknames / speakerIds / webhook / location / envs 等
 *   - 段尾：*token / *secret / *password / *passwd / *apiKey / *accessKey / *authKey / *nasaKey
 *   - 显式：socialV2.draw.selfPrompt（人格化出图提示词，不复制进模板）
 *
 * 用法：
 *   node scripts/config-drift.mjs                 # 人读报告（默认读仓库 config.json / config.example.json）
 *   node scripts/config-drift.mjs --json          # 机读 JSON（stdout 只有 JSON）
 *   node scripts/config-drift.mjs --live <file> --example <file>   # 测试/对比其它副本
 *   node scripts/config-drift.mjs --help
 *
 * 退出码：0 = 报告成功（无论有没有漂移/泄漏，只报告不阻断）；2 = 参数/文件读取错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DEFAULT_LIVE = path.join(ROOT, 'config.json');
const DEFAULT_EXAMPLE = path.join(ROOT, 'config.example.json');
const DEFAULT_MAX_LIST = 200;

// ── 敏感路径判定 ──────────────────────────────────────────────────────────
// 只按「明确位置 + 段尾特征 + 数字段」判定；不做「整串含 groups/allow/token」的粗匹配
// （否则 moodPatience.groups / quietHours.allow / tokenGuard 都会被误判成敏感，误报 leak）。
const SENSITIVE_PREFIXES = [
  'allow', 'deny', 'admin',
  'ownerQQ', 'purpose.ownerUin', 'greetings.morning.uin',
  'snowluma.accessToken', 'dsh.authToken', 'webSearch.apiKey', 'consoleToken',
  'socialV2.groupAliases', 'socialV2.groupInterests',
  'socialV2.tokenGuard.groupWakesPerDay', 'socialV2.tokenGuard.groupHourlyWakes',
  'socialV2.voice.opportunity.allowGroups', 'socialV2.voice.trigger.groups', 'socialV2.voice.trigger.members',
  'socialV2.groupSilence.groups', 'socialV2.draw.selfPrompt',
  'biliBridge.dynamics.groups', 'biliBridge.share.groups',
  'experience.envs', 'realityIntel.location', 'realityIntel.nasaKey',
];
// 段名精确匹配（仅用于 ID/名单类字段；不含 allow/groups/token 这类泛词）
const SENSITIVE_EXACT = new Set([
  'ownerqq', 'owneruin', 'admin', 'selfaliases', 'selfnicknames',
  'speakerids', 'userids', 'memberids', 'ownerids',
  'webhook', 'webhookurl', 'whitelist', 'blacklist', 'allowgroups',
]);
// 段尾匹配：accessToken / consoleToken / authToken / apiKey / nasaKey / webhook 等
// （tokenGuard 不匹配：它是 token + Guard，不以 token 结尾）
const SENSITIVE_SUFFIX_RE = /(token|secret|password|passwd|apikey|accesskey|authkey|nasakey|webhook)$/i;
const ID_SEG_RE = /^\d{5,12}$/;

/** 路径是否敏感（按前缀/段名/段尾/数字段判定）。 */
export function isSensitivePath(input) {
  const p = String(input ?? '');
  if (!p) return false;
  for (const pref of SENSITIVE_PREFIXES) {
    if (p === pref || p.startsWith(`${pref}.`)) return true;
  }
  for (const seg of p.split('.')) {
    if (ID_SEG_RE.test(seg)) return true;
    const l = seg.toLowerCase();
    if (SENSITIVE_EXACT.has(l)) return true;
    if (SENSITIVE_SUFFIX_RE.test(l)) return true;
  }
  return false;
}

const isPlainObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** 拍平成 `路径 → 叶子值`；空对象不产出叶子（`{}` 占位不算多出来的键）。 */
export function flattenConfig(obj, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(obj ?? {})) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (isPlainObject(v)) flattenConfig(v, p, out);
    else out[p] = v;
  }
  return out;
}

function typeName(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function isDisplayableScalar(v) {
  return v === null || typeof v === 'number' || typeof v === 'boolean';
}

function sameValue(a, b) {
  // 叶子只可能是数组/原始值；数组按 JSON 序列化比对（元素顺序有意义）。
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
  }
  return Object.is(a, b) || a === b;
}

function isCredentialPath(p) {
  if (p === 'socialV2.draw.selfPrompt') return true;
  return p.split('.').some((seg) => SENSITIVE_SUFFIX_RE.test(seg.toLowerCase()));
}

/** 把 live 里所有敏感值/个人 ID 收集成 `token → 来源路径`，供 example 脱敏扫描。 */
export function collectSensitiveTokens(live) {
  const tokens = new Map();
  const add = (val, origin) => {
    if (val == null) return;
    const raw = typeof val === 'string' ? val.trim() : String(val);
    if (!raw) return;
    const idLike = /^\d{5,12}$/.test(raw) && !/^0+$/.test(raw);
    const envKey = /^(?:group|private):\d{5,12}(?:,|$)/.test(raw);
    if (idLike || envKey) {
      if (!tokens.has(raw)) tokens.set(raw, origin);
    } else if (typeof val === 'string' && raw.length >= 6) {
      // 仅凭据类/出图提示词等「整串都要保护」的字段才收集普通长串；
      // 群兴趣关键词/群名这类短文本不当作 secret，避免和 example 里通用词误撞。
      if (credentialOrigins.has(origin) && !tokens.has(raw)) tokens.set(raw, origin);
    }
    if (typeof raw === 'string') {
      for (const m of raw.matchAll(/\d{5,12}/g)) {
        if (!tokens.has(m[0])) tokens.set(m[0], origin);
      }
    }
  };
  const credentialOrigins = new Set();
  const collect = (x, origin, mode) => {
    if (Array.isArray(x)) { for (const it of x) collect(it, origin, mode); return; }
    if (isPlainObject(x)) { for (const it of Object.values(x)) collect(it, origin, mode); return; }
    if (mode === 'credential') {
      // 凭据/出图提示词：整串（>=6 字符）都算敏感值
      if (x != null && String(x).trim()) credentialOrigins.add(origin);
      add(x, origin);
      return;
    }
    // ID 模式：只收数字 ID / env key（group:123…），不把内容文本当 secret
    add(x, origin);
  };
  const walk = (o, p = '') => {
    if (Array.isArray(o)) {
      o.forEach((v, i) => walk(v, p ? `${p}.${i}` : String(i)));
      return;
    }
    if (!isPlainObject(o)) return;
    for (const [k, v] of Object.entries(o)) {
      const q = p ? `${p}.${k}` : k;
      // 群号/QQ 号作为键：无论在哪一层都不该出现在模板里
      if (ID_SEG_RE.test(k) && !tokens.has(k)) tokens.set(k, q);
      if (isSensitivePath(q)) collect(v, q, isCredentialPath(q) ? 'credential' : 'id');
      walk(v, q);
    }
  };
  walk(live, '');
  return tokens;
}

function maskSecret(s) {
  const t = String(s);
  if (t.length <= 4) return '***';
  if (t.length <= 8) return `${t.slice(0, 1)}…${t.slice(-1)}`;
  return `${t.slice(0, 2)}…${t.slice(-2)}`;
}

/** example 里有没有出现 live 的敏感值/个人 ID（脱敏检查；high 应为 0）。 */
export function findSensitiveLeaks(live, exampleRaw) {
  let text = '';
  if (typeof exampleRaw === 'string') text = exampleRaw;
  else {
    try { text = JSON.stringify(exampleRaw ?? {}); } catch { text = ''; }
  }
  const tokens = collectSensitiveTokens(live);
  const leaks = [];
  for (const [tok, origin] of tokens) {
    if (!text.includes(tok)) continue;
    leaks.push({
      severity: 'high',
      kind: 'sensitive-value-in-example',
      path: origin,
      masked: maskSecret(tok),
    });
  }
  leaks.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || (a.masked < b.masked ? -1 : 1));
  return leaks;
}

function describeChange(p, liveValue, exampleValue) {
  const sensitive = isSensitivePath(p);
  const item = {
    path: p,
    sensitive,
    liveType: typeName(liveValue),
    exampleType: typeName(exampleValue),
  };
  // 只有「非敏感 + 两边都是数字/布尔/null」才展示取值；字符串/数组一律不打印，避免把个人文本带进报告。
  if (!sensitive && isDisplayableScalar(liveValue) && isDisplayableScalar(exampleValue)) {
    item.live = liveValue;
    item.example = exampleValue;
  }
  return item;
}

/**
 * 对比 live 与 example（纯函数，不读盘）。
 * @returns {{missingInExample:Array, exampleOnly:Array, changed:Array, sensitiveLeaks:Array, counts:object}}
 */
export function diffConfigs(live, example, { exampleRaw = null } = {}) {
  const fl = flattenConfig(live);
  const fe = flattenConfig(example);
  const missingInExample = [];
  const exampleOnly = [];
  const changed = [];

  for (const [p, v] of Object.entries(fl)) {
    if (!(p in fe)) {
      missingInExample.push({ path: p, sensitive: isSensitivePath(p) });
      continue;
    }
    if (!sameValue(v, fe[p])) changed.push(describeChange(p, v, fe[p]));
  }
  for (const p of Object.keys(fe)) {
    if (!(p in fl)) exampleOnly.push({ path: p, sensitive: isSensitivePath(p) });
  }
  const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  missingInExample.sort(byPath);
  exampleOnly.sort(byPath);
  changed.sort(byPath);

  const raw = exampleRaw == null ? example : exampleRaw;
  const sensitiveLeaks = findSensitiveLeaks(live, raw);

  const counts = {
    liveKeys: Object.keys(fl).length,
    exampleKeys: Object.keys(fe).length,
    missingInExample: missingInExample.length,
    missingSensitive: missingInExample.filter((x) => x.sensitive).length,
    missingNonSensitive: missingInExample.filter((x) => !x.sensitive).length,
    exampleOnly: exampleOnly.length,
    exampleOnlySensitive: exampleOnly.filter((x) => x.sensitive).length,
    changed: changed.length,
    changedSensitive: changed.filter((x) => x.sensitive).length,
    sensitiveLeaks: sensitiveLeaks.length,
    high: sensitiveLeaks.length,
  };
  return { missingInExample, exampleOnly, changed, sensitiveLeaks, counts, ok: counts.high === 0 };
}

// ── CLI ───────────────────────────────────────────────────────────────────
function usage() {
  return [
    '配置双源漂移检查（只读报告，不改文件、不阻断；退出码 0）',
    '',
    '用法：node scripts/config-drift.mjs [选项]',
    '  --json             只输出 JSON（机读）',
    '  --live <file>      live 配置路径（默认仓库 config.json）',
    '  --example <file>   example 路径（默认仓库 config.example.json）',
    '  --max-list <n>     人读输出里每类最多列多少条（默认 200；--json 不受限）',
    '  --help             显示本帮助',
    '',
    '敏感键只列路径/掩码，不打印值；example 里出现 live 的敏感值/个人 ID 记为 high（应为 0）。',
    '退出码：0=报告成功（无论有没有漂移/泄漏）；2=参数或文件读取错误。',
  ].join('\n');
}

function parseArgs(argv) {
  const out = { json: false, live: DEFAULT_LIVE, example: DEFAULT_EXAMPLE, maxList: DEFAULT_MAX_LIST, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const take = () => { i += 1; return argv[i]; };
    if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--live') out.live = take();
    else if (a === '--example') out.example = take();
    else if (a === '--max-list') {
      const n = Number(take());
      if (!Number.isFinite(n) || n < 1) throw new Error('--max-list 必须是正整数');
      out.maxList = Math.floor(n);
    } else throw new Error(`未知参数：${a}`);
  }
  if (!out.live || !out.example) throw new Error('--live / --example 缺少路径');
  return out;
}

function readJsonFile(file, label) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    throw new Error(`${label} 读取失败：${file}（${e?.code || e?.message || e}）`);
  }
  try {
    const obj = JSON.parse(raw);
    if (!isPlainObject(obj)) throw new Error('顶层必须是 JSON 对象');
    return { raw, obj };
  } catch (e) {
    throw new Error(`${label} JSON 解析失败：${file}（${e?.message || e}）`);
  }
}

function fmtVal(v) {
  if (typeof v === 'string') return JSON.stringify(v);
  return String(v);
}

function printList(lines, items, { showValues = false } = {}) {
  for (const it of items) {
    const tag = it.sensitive ? ' [sensitive]' : '';
    if (showValues && !it.sensitive && ('live' in it) && ('example' in it)) {
      lines.push(`  - ${it.path}: live=${fmtVal(it.live)} example=${fmtVal(it.example)}${tag}`);
    } else if (showValues) {
      const types = it.sensitive ? '值不同（敏感键，不展示取值）' : `值不同（live:${it.liveType} / example:${it.exampleType}）`;
      lines.push(`  - ${it.path}${tag}：${types}`);
    } else {
      lines.push(`  - ${it.path}${tag}`);
    }
  }
}

function printHuman(report, { liveFile, exampleFile, maxList }) {
  const c = report.counts;
  const lines = [];
  lines.push(`[config-drift] live=${path.basename(liveFile)}（${c.liveKeys} 个叶子键） · example=${path.basename(exampleFile)}（${c.exampleKeys} 个叶子键）`);
  lines.push(`[config-drift] missingInExample（live 有、example 无）：${c.missingInExample}（sensitive ${c.missingSensitive} / 非敏感 ${c.missingNonSensitive}）`);
  lines.push(`[config-drift] exampleOnly（example 有、live 未显式写；模板默认层）：${c.exampleOnly}（sensitive ${c.exampleOnlySensitive}）`);
  lines.push(`[config-drift] changed（两边都有但值不同）：${c.changed}（sensitive ${c.changedSensitive}）`);
  lines.push(`[config-drift] example 脱敏：high ${c.high}（live 敏感值/个人 ID 出现在 example 的数量；应为 0）`);
  lines.push('');

  const missNon = report.missingInExample.filter((x) => !x.sensitive);
  const missSens = report.missingInExample.filter((x) => x.sensitive);
  lines.push(`── 缺失：非敏感（${missNon.length}）—— 建议补进 example ──`);
  if (!missNon.length) lines.push('  （无）');
  else printList(lines, missNon.slice(0, maxList));
  if (missNon.length > maxList) lines.push(`  …另有 ${missNon.length - maxList} 条（--json 看全量）`);
  lines.push(`── 缺失：敏感（${missSens.length}）—— 模板不复制凭据/个人 ID，属预期 ──`);
  if (!missSens.length) lines.push('  （无）');
  else printList(lines, missSens.slice(0, maxList));
  if (missSens.length > maxList) lines.push(`  …另有 ${missSens.length - maxList} 条（--json 看全量）`);
  lines.push('');

  lines.push(`── 值不同（${report.changed.length}；敏感键只列路径/类型，不打印值）──`);
  if (!report.changed.length) lines.push('  （无）');
  else printList(lines, report.changed.slice(0, maxList), { showValues: true });
  if (report.changed.length > maxList) lines.push(`  …另有 ${report.changed.length - maxList} 条（--json 看全量）`);
  lines.push('');

  lines.push(`── example 多出（${report.exampleOnly.length}；模板默认层，live 未显式写也生效，不等于错误）──`);
  if (!report.exampleOnly.length) lines.push('  （无）');
  else printList(lines, report.exampleOnly.slice(0, maxList));
  if (report.exampleOnly.length > maxList) lines.push(`  …另有 ${report.exampleOnly.length - maxList} 条（--json 看全量）`);
  lines.push('');

  lines.push('── 脱敏检查（high）──');
  if (!report.sensitiveLeaks.length) {
    lines.push('  ✅ high 0：live 的敏感值/个人 ID 未出现在 example');
  } else {
    lines.push(`  ❌ high ${report.sensitiveLeaks.length}：example 里出现 live 的敏感值/个人 ID（只显示掩码，请从模板移除）`);
    for (const l of report.sensitiveLeaks.slice(0, maxList)) {
      lines.push(`  - [${l.severity}] ${l.path} → ${l.masked}`);
    }
  }
  lines.push('');
  lines.push('[config-drift] 只报告、不阻断（退出码 0）。修法：非敏感缺失补进 example；敏感项保持占位/不复制；example 里的脱敏 high 必须清零。');
  return `${lines.join('\n')}\n`;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) {
    console.error(`[config-drift] ${e.message}`);
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  if (opts.help) { process.stdout.write(`${usage()}\n`); return; }
  let live; let example;
  try {
    live = readJsonFile(opts.live, 'live');
    example = readJsonFile(opts.example, 'example');
  } catch (e) {
    console.error(`[config-drift] ${e.message}`);
    process.exitCode = 2;
    return;
  }
  const report = diffConfigs(live.obj, example.obj, { exampleRaw: example.raw });
  if (opts.json) {
    const out = {
      tool: 'config-drift',
      version: 1,
      ok: report.ok,
      live: path.basename(opts.live),
      example: path.basename(opts.example),
      counts: report.counts,
      missingInExample: report.missingInExample,
      exampleOnly: report.exampleOnly,
      changed: report.changed,
      sensitiveLeaks: report.sensitiveLeaks,
    };
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } else {
    process.stdout.write(printHuman(report, { liveFile: opts.live, exampleFile: opts.example, maxList: opts.maxList }));
  }
  process.exitCode = 0; // 只报告、不阻断
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
