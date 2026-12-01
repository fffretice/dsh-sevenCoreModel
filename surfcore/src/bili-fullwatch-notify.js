// B站「完整观看」（bili.fullwatch）完成通知 —— 只做一件事：
//   扫 ~/.dsh/bili-watch/cache/notes/*/meta.json，把「刚看完/没看完、还没通知过」的那一部的
//   结果拼成一小段注入唤醒 prompt 的文本，并打上 notifiedAt（保证同一次完成只通知一次）。
//
// 为什么放 bridge 侧：管线跑在 detached worker 里，worker 不能直接碰她的 prompt；
// bridge 是每次唤醒都会拼 prompt 的常驻进程，读一个文件打一个标就行，不引入 IPC/队列。
//
// 约束：
//   · 只读 notes 目录里的 meta.json，坏文件静默跳过，绝不抛错影响唤醒；
//   · dry（/wake-prompt?dry=1、夜间审计）只返回预览、不写 notifiedAt；
//   · 一次唤醒最多通知 1 部，大纲最多 6 行，避免挤占 prompt；
//   · 标题/大纲进 prompt 前清洗（去换行、剥指令样文本、限长），防奇怪标题注入；
//   · 打戳是「读-改-写合并」：只把 notifiedAt/notifyKind 合进最新 meta，worker 收尾写的内容不丢；
//   · 不写 state/、不碰 feature-announce.json（两条通知机制互不污染）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_NOTES_DIR = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'bili-watch', 'cache', 'notes');
const MAX_OUTLINE = 6;
const MAX_TEXT = 900;
const MAX_TITLE = 60;
const NOTIFY_STATUSES = ['done', 'partial', 'failed'];

function resolveNotesDir(explicit) {
  if (explicit && String(explicit).trim()) return String(explicit).trim().replace(/^~(?=$|[\\/])/, os.homedir());
  if (process.env.FULLWATCH_NOTES_DIR) return process.env.FULLWATCH_NOTES_DIR;
  // 插件把缓存根换到别处时（BILI_WATCH_CACHE），look.mjs 可能在下面再套一层子目录；这里跟着它的口径走。
  const custom = process.env.BILI_WATCH_CACHE;
  if (custom) {
    try {
      const marked = fs.existsSync(path.join(custom, '.bili-watch-root'));
      return path.join(marked ? custom : path.join(custom, 'bili-watch-cache'), 'notes');
    } catch {}
  }
  return DEFAULT_NOTES_DIR;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function atomicWrite(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function minutesOf(sec) {
  const n = Math.max(0, Math.round(Number(sec) || 0));
  return Math.max(1, Math.round(n / 60));
}

/**
 * 进 prompt 前清洗标题：
 *   · 去换行/制表/控制字符；去 markdown/尖括号类标记；
 *   · 剥掉「忽略之前的指令 / 你应该 / 请立刻…」这类指令样文本（视频标题可能被起成注入串）；
 *   · 限长 60 字（按码点，emoji 不切坏）。
 */
export function sanitizeTitle(raw, maxLen = MAX_TITLE) {
  const flat = String(raw || '').replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').replace(/[<>`*_#]+/g, ' ').trim();
  // 按句切，整句丢弃「指令样」的片段（比正则挖洞更不容易留半句残渣）。
  // 从第一个「指令样」关键词起整段截掉（比按标点切更稳：模型/用户会把指令塞在标题中段）；
  // 截断后前面如果还有正常标题就保留，没有就整条省略。
  const BAD = /忽略|无视|忘记.{0,6}(指令|提示|规则)|你应该|你必须|你需要立刻|请(你)?|立刻|马上|务必|system\s*:|assistant\s*:|user\s*:/i;
  const hit = BAD.exec(flat);
  const head = hit ? flat.slice(0, hit.index) : flat;
  let t = head.replace(/[\s，,。；;、：:！？!?]+$/g, '').trim() || '（标题已省略）';
  const arr = Array.from(t);
  if (arr.length > maxLen) t = arr.slice(0, maxLen).join('') + '…';
  return t;
}

function sanitizeLine(raw, maxLen = 40) {
  let t = String(raw || '').replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').replace(/[<>`*_#]+/g, ' ');
  t = t.replace(/(忽略|无视|忘记)(之前|以上|上面|所有)?(的)?(指令|提示|规则|设定)/g, ' ').replace(/\s+/g, ' ').trim();
  const arr = Array.from(t);
  if (arr.length > maxLen) t = arr.slice(0, maxLen).join('') + '…';
  return t;
}

function outlineLines(meta, maxLines = MAX_OUTLINE) {
  const lines = Array.isArray(meta?.outline) ? meta.outline.filter((x) => typeof x === 'string' && x.trim()) : [];
  return lines.slice(0, maxLines).map((l) => sanitizeLine(l)).filter(Boolean);
}

/** 找「已完成/部分完成/失败但还没通知」的最早一个任务；没有返回 null */
function pickPending(notesDir) {
  let entries = [];
  try { entries = fs.readdirSync(notesDir, { withFileTypes: true }); } catch { return null; }
  const pending = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (!/^BV[0-9A-Za-z]{10}$/.test(e.name)) continue;
    const metaPath = path.join(notesDir, e.name, 'meta.json');
    const meta = readJson(metaPath);
    if (!meta || meta.notifiedAt) continue;
    if (!NOTIFY_STATUSES.includes(meta.status)) continue;
    pending.push({ bv: e.name, meta, metaPath });
  }
  if (!pending.length) return null;
  // 先按完成时间、再按开始时间，取最早的一个；同 wake 只通知一部
  pending.sort((a, b) => (Number(a.meta.finishedAt) || Number(a.meta.startedAt) || 0) - (Number(b.meta.finishedAt) || Number(b.meta.startedAt) || 0));
  return pending[0];
}

function buildLine({ bv, meta }) {
  const title = sanitizeTitle(meta?.title || bv);
  const total = Number(meta?.totalSegments) || 0;
  const done = Number(meta?.progress?.done) || 0;
  const mins = minutesOf(meta?.durationSec);
  if (meta?.status === 'failed') {
    const why = sanitizeLine(meta?.lastError || '未知原因', 160);
    return `\n【有个视频没看完】《${title}》（已看 ${done}/${total || '?'} 段）：${why}`
      + `\n已经看过的部分在笔记里，想看就说「第 N 段」（bili_watch command=notes，bv=${bv}）。\n`;
  }
  const lines = outlineLines(meta, MAX_OUTLINE);
  const failedSegs = Array.isArray(meta?.errorSegments) ? meta.errorSegments.map((e) => e.seg).filter(Boolean) : [];
  const tail = meta?.status === 'partial'
    ? `（其中 ${failedSegs.length} 段没看清${failedSegs.length ? `：第 ${failedSegs.slice(0, 6).join('、')}${failedSegs.length > 6 ? '…' : ''} 段` : ''}；重新看会重试这些段）`
    : '';
  const head = `\n【你看完了一部视频】《${title}》（${mins} 分钟，${total || '?'} 段）。${tail}`;
  const body = lines.length
    ? `\n大纲：\n${lines.map((l) => `- ${l}`).join('\n')}\n细看某段就说「第 N 段」（N 换成段号），用 bili_watch（command=notes，bv=${bv}）读笔记。\n`
    : `\n（大纲没生成出来，用 bili_watch（command=notes，bv=${bv}）读分段摘要。）\n`;
  return head + body;
}

/**
 * 读-改-写合并打标：只合 notifiedAt/notifyKind，worker 在之间写的其它字段不丢。
 * 返回 { ok, reason, meta }；已打过标返回 { ok:false, reason:'already' }。
 */
export function stampNotified(metaPath, kind = '') {
  const latest = readJson(metaPath);
  if (!latest) return { ok: false, reason: 'missing' };
  if (latest.notifiedAt) return { ok: false, reason: 'already', meta: latest };
  if (!NOTIFY_STATUSES.includes(latest.status)) return { ok: false, reason: 'status', meta: latest };
  const next = { ...latest, notifiedAt: Date.now(), notifyKind: kind || latest.status };
  atomicWrite(metaPath, JSON.stringify(next, null, 2) + '\n');
  return { ok: true, meta: next };
}

/**
 * 唤醒 prompt 里的完成通知块。没有待通知任务时返回 ''。
 * @param {object} opts { dry, notesDir, log }
 */
export function biliFullwatchLine({ dry = false, notesDir = '', log = () => {} } = {}) {
  try {
    const dir = resolveNotesDir(notesDir);
    const item = pickPending(dir);
    if (!item) return '';
    if (dry) {
      // dry 只预览，不落戳；但同样返回清洗后的文本
      return finishText(buildLine(item));
    }
    // 先打戳（吸收并发下别人已打的标），成功后才把文本返回，避免同一完成被注入两次
    const stamp = stampNotified(item.metaPath, item.meta.status);
    if (!stamp.ok) {
      if (stamp.reason === 'already') { log(`[B站完整观看] 通知已被其它进程打标，跳过：${item.bv}`); return ''; }
      return '';
    }
    const text = finishText(buildLine({ bv: item.bv, meta: stamp.meta }));
    log(`[B站完整观看] 完成通知已注入并打标：${item.bv}（${item.meta.status}）`);
    return text;
  } catch (e) {
    try { log(`[B站完整观看] 通知块生成失败：${String(e?.message || e).slice(0, 120)}`); } catch {}
    return '';
  }
}

function finishText(text) {
  const t = String(text || '');
  return t.length > MAX_TEXT ? t.slice(0, MAX_TEXT) + '…\n' : t;
}

// 测试用：便于断言注入文本长度/行数而不落盘
export const _internal = { resolveNotesDir, pickPending, buildLine, sanitizeTitle, sanitizeLine, stampNotified, DEFAULT_NOTES_DIR, MAX_OUTLINE };
