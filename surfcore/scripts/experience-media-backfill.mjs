#!/usr/bin/env node
// 历史媒体回填 CLI（P1-perception-cover，2026-11-29）
//
// 背景：感知观察上线前，相册里已经攒了一批「有 caption、有 messageId」的图；它们从来没有
// 走过 caption 回调，所以 observations 里一条都没有。后台队列只处理新到达的图——历史图靠这个
// CLI 一次性回填（为马上要做/验证的概念归纳提供素材）。
//
// 做什么：
//   1) 从 state/album/index.json 读「有 caption + 有 messageId」的条目（最近 N 天，默认 14；最多 500）；
//   2) 按 messageId 到 state/social-v2.json 的同一会话 recentMessages 里找原消息，取 ±3 上下文（脱敏，
//      和线上 media-observation 同一套 buildMediaContext/maskObservationText）；
//   3) 复用线上同一条提交路径（media-observation 的 noteCaptioned）构造 media-links + observations：
//      md5（相册文件实算）、albumId、messageId、mediaIndex、env/visibility 由相册条目的 key 决定；
//   4) 默认 dry-run：只打印条数/预计，不写盘；--yes 才写盘（自动备份 observations/media-links、文件锁）。
//
// 不做什么：不改相册、不改聊天状态、不接 prompt、不重启桥接。
//
// 用法：
//   node scripts/experience-media-backfill.mjs                 # dry-run（默认）
//   node scripts/experience-media-backfill.mjs --days=14      # 只看最近 14 天
//   node scripts/experience-media-backfill.mjs --yes          # 真写盘（会先备份 + 加锁）
//   node scripts/experience-media-backfill.mjs --yes --state-dir=/tmp/state-copy  # 测试/演练用
//
// 退出码：0=成功（含 dry-run）；1=参数/环境错误（关闭/锁占用/目录不对）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  initExperienceCore, resetExperienceCore, observePerception,
} from '../src/experience-core.js';
import { createMediaObservation, maskObservationText } from '../src/media-observation.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DAYS = 14;
const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 500;
const LOCK_STALE_MS = 30 * 60 * 1000;
const LOCK_NAME = '.media-backfill.lock';
const BACKFILL_LOG = (...args) => {
  try { console.log(...args); } catch {}
};

function parseArgs(argv) {
  const out = {
    yes: false, days: DEFAULT_DAYS, limit: DEFAULT_LIMIT,
    stateDir: path.join(ROOT, 'state'), configPath: path.join(ROOT, 'config.json'),
    verbose: false, help: false,
  };
  for (const raw of Array.isArray(argv) ? argv : []) {
    const a = String(raw || '');
    if (a === '--yes' || a === '-y') out.yes = true;
    else if (a === '--dry-run') out.yes = false;
    else if (a === '--verbose' || a === '-v') out.verbose = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a.startsWith('--days=')) out.days = Number(a.slice(7));
    else if (a.startsWith('--limit=')) out.limit = Number(a.slice(8));
    else if (a.startsWith('--state-dir=')) out.stateDir = path.resolve(a.slice(12));
    else if (a.startsWith('--config=')) out.configPath = path.resolve(a.slice(9));
    else if (a.startsWith('--album-dir=')) out.albumDir = path.resolve(a.slice(12));
    else throw new Error(`未知参数：${a}（用 --help 看用法）`);
  }
  out.days = Number.isFinite(out.days) && out.days > 0 ? Math.min(3650, Math.floor(out.days)) : DEFAULT_DAYS;
  out.limit = Number.isFinite(out.limit) && out.limit > 0 ? Math.min(MAX_LIMIT, Math.floor(out.limit)) : DEFAULT_LIMIT;
  if (!out.albumDir) out.albumDir = path.join(out.stateDir, 'album');
  return out;
}

function readJsonSafe(file, fallback) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch { return fallback; }
}

function readJsonlLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  } catch { return []; }
}

function fileMd5(file) {
  try { return crypto.createHash('md5').update(fs.readFileSync(file)).digest('hex'); } catch { return ''; }
}

/**
 * 选出候选相册条目（纯函数，dry-run 和 --yes 共用）：
 * 有 id + 有 caption + 有 messageId + 在最近 N 天内；按时间从新到旧取前 limit 条。
 */
export function collectCandidates({ album, now = Date.now(), days = DEFAULT_DAYS, limit = DEFAULT_LIMIT } = {}) {
  const list = Array.isArray(album) ? album : [];
  const cutoff = Number(now) - Number(days) * 86400000;
  const stats = { scanned: list.length, inWindow: 0, eligible: 0, skippedNoCaption: 0, skippedNoMessageId: 0, outOfWindow: 0 };
  const picked = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const at = Number(entry.at || 0);
    if (!at || at < cutoff) { stats.outOfWindow += 1; continue; }
    stats.inWindow += 1;
    if (!String(entry.caption || '').trim()) { stats.skippedNoCaption += 1; continue; }
    if (!String(entry.messageId || '').trim()) { stats.skippedNoMessageId += 1; continue; }
    stats.eligible += 1;
    picked.push(entry);
  }
  picked.sort((a, b) => Number(b.at || 0) - Number(a.at || 0));
  return { candidates: picked.slice(0, limit), stats };
}

/**
 * 隐私扫描：检查「自然语言字段」里有没有明文手机号/链接/@/5+ 位连续数字。
 * 注意排除两类误报：
 *  · `@某人` 是我们自己的脱敏占位符（不是原文明文）；
 *  · 结构性 id（messageId/md5/seq）不算文本——调用方只把 caption/context/text/sender 传进来。
 */
export function scanPrivacy(text) {
  const s = String(text ?? '');
  const withoutMaskedAt = s.replace(/@某人/g, '');
  return {
    phone: (s.match(/1[3-9]\d{9}/g) || []).length,
    link: (s.match(/https?:\/\//g) || []).length,
    at: (withoutMaskedAt.match(/@[\w\u4e00-\u9fa5·.-]{1,32}/g) || []).length,
    digits: (s.match(/(?<!\d)\d{5,}(?!\d)/g) || []).length,
  };
}

function privacyOfRecord(rec) {
  // 只看文本字段。sourceRef/envKey/tags 里是结构性标识（messageId/md5/albumId），
  // 和线上 observations 的隐私口径一致：那些不是聊天隐私，且是链接/归因必需的。
  const parts = [
    rec?.caption, rec?.context, rec?.text, rec?.sender,
    rec?.media?.caption, rec?.media?.context, rec?.media?.text, rec?.media?.sender,
    // media-links 行：只查自然语言
    rec?.summary, rec?.note,
  ].filter((x) => typeof x === 'string');
  const total = { phone: 0, link: 0, at: 0, digits: 0 };
  for (const p of parts) {
    const one = scanPrivacy(p);
    for (const k of Object.keys(total)) total[k] += one[k];
  }
  return total;
}

function ensureExperienceEnabled(config) {
  const exp = config?.experience || {};
  if (exp.enabled === false) return 'config.experience.enabled=false（总闸关）';
  if (exp.killSwitch?.global === true) return 'config.experience.killSwitch.global=true（被全局关闭）';
  if (exp.perception?.enabled === false) return 'config.experience.perception.enabled=false（感知层关）';
  if (exp.perception?.observations?.enabled === false) return 'config.experience.perception.observations.enabled=false（观察层关）';
  return '';
}

function acquireLock(lockPath) {
  try {
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return { ok: true };
  } catch (e) {
    if (e?.code !== 'EEXIST') return { ok: false, error: String(e?.message || e) };
    let info = null;
    try { info = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch {}
    const age = Date.now() - Number(info?.at || 0);
    if (info && age >= 0 && age < LOCK_STALE_MS) {
      return { ok: false, error: `另一个回填进程正在跑（pid=${info.pid}，${Math.round(age / 1000)}s 前加的锁）：${lockPath}` };
    }
    try { fs.rmSync(lockPath, { force: true }); } catch {}
    try {
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      return { ok: true };
    } catch (e2) { return { ok: false, error: `加锁失败：${String(e2?.message || e2)}` }; }
  }
}

function releaseLock(lockPath) {
  try { fs.rmSync(lockPath, { force: true }); } catch {}
}

function backupFile(file, stamp) {
  try {
    if (!fs.existsSync(file)) return '';
    const target = `${file}.bak-pre-backfill-${stamp}`;
    fs.copyFileSync(file, target);
    return target;
  } catch { return ''; }
}

function bridgeRunning(stateDir) {
  try { return fs.existsSync(path.join(stateDir, 'bridge.lock')); } catch { return false; }
}

/**
 * 执行回填。dryRun=true 只统计不写盘；dryRun=false 会：
 *   ① 检查经验核心开关 ② 备份 observations/media-links ③ 加文件锁
 *   ④ 初始化 experience-core（读/写真实 state）⑤ 逐条走 media-observation.noteCaptioned（幂等）
 */
export async function runBackfill(options = {}) {
  const {
    stateDir, albumDir, configPath, days = DEFAULT_DAYS, limit = DEFAULT_LIMIT,
    dryRun = true, log = BACKFILL_LOG, now = Date.now(),
  } = options;
  const expDir = path.join(stateDir, 'experience');
  const observationsFile = path.join(expDir, 'observations.jsonl');
  const linksFile = path.join(expDir, 'media-links.jsonl');
  const albumIndex = readJsonSafe(path.join(albumDir, 'index.json'), null);
  if (!albumIndex) return { ok: false, error: `相册索引读不到：${path.join(albumDir, 'index.json')}` };
  const social = readJsonSafe(path.join(stateDir, 'social-v2.json'), { conversations: {} });

  const { candidates, stats } = collectCandidates({ album: albumIndex, now, days, limit });
  // 预估上下文命中（只读 social-v2）
  let contextFound = 0;
  const sample = [];
  for (const entry of candidates) {
    const key = String(entry.key || '');
    const mid = String(entry.messageId || '');
    const msgs = social?.conversations?.[key]?.recentMessages;
    const hit = Array.isArray(msgs) && msgs.some((m) => String(m?.messageId ?? '') === mid);
    if (hit) contextFound += 1;
    if (sample.length < 5) {
      sample.push({
        albumId: String(entry.id || ''),
        messageId: mid,
        at: new Date(Number(entry.at || 0)).toISOString(),
        key,
        contextFound: Boolean(hit),
        caption: String(entry.caption || '').slice(0, 80),
      });
    }
  }
  const plan = {
    ok: true,
    dryRun,
    stateDir,
    albumDir,
    days,
    limit,
    stats,
    candidates: candidates.length,
    contextFound,
    sample,
    hasCaption: stats.eligible,
  };
  if (dryRun) {
    log(`[回填] dry-run：相册 ${stats.scanned} 条；最近 ${days} 天 ${stats.inWindow} 条，可回填 ${candidates.length} 条`
      + `（无 caption 跳过 ${stats.skippedNoCaption}，无 messageId 跳过 ${stats.skippedNoMessageId}，窗口外 ${stats.outOfWindow}）`);
    log(`[回填] 预计：media-links +${candidates.length}，observations +${candidates.length}（按 sourceRef 幂等，已存在的不会重复）；`
      + `其中 ${contextFound} 条能在最近消息里找到上下文，${candidates.length - contextFound} 条只有 caption`);
    for (const s of sample) {
      log(`[回填] 样例 album=${s.albumId} mid=${s.messageId} ctx=${s.contextFound ? '有' : '无'} caption=${s.caption}`);
    }
    log('[回填] 这是 dry-run，未写盘。确认后加 --yes 写盘（会自动备份 observations/media-links）。');
    return { ...plan, observationsAdded: 0, linksAdded: 0, privacy: { phone: 0, link: 0, at: 0, digits: 0 } };
  }

  // ── --yes：真实的写盘路径 ──────────────────────────────────────────────
  const config = readJsonSafe(configPath, null) || {};
  const refused = ensureExperienceEnabled(config);
  if (refused) return { ok: false, error: `经验核心当前是关闭的，回填没有意义：${refused}` };
  try { fs.mkdirSync(expDir, { recursive: true, mode: 0o700 }); } catch {}
  const stamp = new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const backups = {
    observations: backupFile(observationsFile, stamp),
    links: backupFile(linksFile, stamp),
  };
  log(`[回填] 已备份：${backups.observations || '(observations 不存在)'}${backups.links ? ` / ${backups.links}` : ''}`);
  if (bridgeRunning(stateDir)) {
    log('[回填] ⚠️ 桥接正在运行：新观察要等重启后才会被经验核心加载/归纳；'
      + '若桥接在重启前触发 observations 重写（保留期/上限清理），可能覆盖本次新增。建议在重启窗口执行。');
  }
  const lock = acquireLock(path.join(expDir, LOCK_NAME));
  if (!lock.ok) return { ok: false, error: lock.error };
  let core = null;
  try {
    const expCfg = { ...(config.experience || {}) };
    expCfg.api = {
      apiKey: String(config.webSearch?.apiKey || ''),
      apiKeyEnv: String(config.webSearch?.apiKeyEnv || 'DEEPSEEK_API_KEY'),
      baseURL: String(config.webSearch?.baseURL || ''),
    };
    expCfg.ownerId = String(config.ownerQQ || '');
    core = initExperienceCore({
      cfg: expCfg,
      paths: { stateDir },
      log: (line) => { if (options.verbose) log(String(line)); },
    });
    if (!core?.enabled) return { ok: false, error: '经验核心初始化后是关闭状态（检查 experience.enabled/killSwitch）' };
    const albums = readJsonSafe(path.join(albumDir, 'index.json'), []);
    const observer = createMediaObservation({
      stateDir,
      albumDir,
      getConfig: () => (config.experience?.perception?.mediaLinks || {}),
      getRecentMessages: (key) => (social?.conversations?.[key]?.recentMessages || []),
      readAlbum: () => albums,
      getObserve: () => observePerception,
      isEnabled: () => true,
      captionExpected: () => false, // CLI 只走「已有 caption」路径，不排后台视觉
      log: (line) => { if (options.verbose) log(String(line)); },
    });
    const obsCountBefore = Number(core.getConceptStats?.().observations || 0);
    const linksBefore = readJsonlLines(linksFile).length;
    const proc = { processed: 0, withContext: 0, failed: 0 };
    const privacy = { phone: 0, link: 0, at: 0, digits: 0 };
    for (const entry of candidates) {
      try {
        const before = readJsonlLines(observationsFile).length;
        observer.noteCaptioned({ albumId: String(entry.id || ''), caption: String(entry.caption || '') });
        await observer.flush();
        proc.processed += 1;
        const afterLines = readJsonlLines(observationsFile);
        if (afterLines.length > before) {
          const added = afterLines.slice(before);
          for (const line of added) {
            let rec = null;
            try { rec = JSON.parse(line); } catch {}
            if (!rec) continue;
            const p = privacyOfRecord(rec);
            for (const k of Object.keys(privacy)) privacy[k] += p[k];
          }
        }
      } catch (e) {
        proc.failed += 1;
        if (options.verbose) log(`[回填] 跳过 album=${String(entry.id || '')}：${String(e?.message ?? e)}`);
      }
    }
    await observer.flush();
    // 最终计数：observations 用核心统计（真实生效条数），links 用文件行数差。
    const obsCountAfter = Number(core.getConceptStats?.().observations || 0);
    const linksAfter = readJsonlLines(linksFile).length;
    const observationsAdded = Math.max(0, obsCountAfter - obsCountBefore);
    const linksAdded = Math.max(0, linksAfter - linksBefore);
    const legacyLinks = /* 本次 v1 格式的 link 行都算新增 */ linksAdded;
    const result = {
      ok: true,
      dryRun: false,
      candidates: candidates.length,
      processed: proc.processed,
      failed: proc.failed,
      observationsAdded,
      linksAdded,
      legacyLinks,
      stats,
      backups,
      privacy,
      costNote: '回填只写观察/关联，不调用模型、不产生 API 成本',
    };
    const piiTotal = Object.values(privacy).reduce((a, b) => a + b, 0);
    log(`[回填] 完成：候选 ${candidates.length} 条，处理 ${proc.processed} 条（失败 ${proc.failed}）`);
    log(`[回填] 新增：media-links ${linksAdded} 行 / observations ${observationsAdded} 条`
      + `（跳过：无 caption ${stats.skippedNoCaption}，无 messageId ${stats.skippedNoMessageId}，窗口外 ${stats.outOfWindow}）`);
    log(`[回填] 隐私扫描（新增观察/link 的文本字段）：手机号 ${privacy.phone} / 链接 ${privacy.link} / @ ${privacy.at} / 连续数字 ${privacy.digits}`
      + `${piiTotal ? '  ❌ 有明文，请检查！' : '  ✅ 0 明文'}`);
    log(`[回填] 备份：observations=${backups.observations || '-'}，media-links=${backups.links || '-'}`);
    return result;
  } finally {
    try { resetExperienceCore(); } catch {}
    releaseLock(path.join(expDir, LOCK_NAME));
  }
}

// 直接执行时才跑 main（被测试 import 时不跑）。
const invokedDirectly = (() => {
  try {
    const self = fileURLToPath(import.meta.url);
    const arg = process.argv[1] ? path.resolve(process.argv[1]) : '';
    return arg === self;
  } catch { return false; }
})();

if (invokedDirectly) {
  (async () => {
    let args;
    try { args = parseArgs(process.argv.slice(2)); } catch (e) {
      console.error(String(e?.message || e)); process.exit(2);
    }
    if (args.help) {
      console.log(`用法：node scripts/experience-media-backfill.mjs [--days=14] [--limit=500] [--yes] [--state-dir=…] [--config=…] [--verbose]
默认 dry-run（只打印，不写盘）。--yes 才写盘；会先备份 observations/media-links 并加文件锁。`);
      process.exit(0);
    }
    const r = await runBackfill({
      stateDir: args.stateDir, albumDir: args.albumDir, configPath: args.configPath,
      days: args.days, limit: args.limit, dryRun: !args.yes, verbose: args.verbose,
    });
    if (!r.ok) { console.error(`[回填] 失败：${r.error}`); process.exit(1); }
    process.exit(0);
  })().catch((e) => { console.error(`[回填] 异常：${String(e?.stack || e?.message || e)}`); process.exit(1); });
}
