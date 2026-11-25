// 记忆媒体层（2026-11-22）
// 起因：她记得某件事，但「那件事带着一张图」这件事以前记不住——记忆卡里只有文字。
// 现在记忆记录的 media 只存**指针**（kind/albumId/messageId/path/desc），图本体在相册目录。
// 这个模块负责把指针变成两样东西：
//   1. 检索结果里的结构化 media（只保留能找回图的字段，不把整条 record 塞回去）；
//   2. 相册里的真实文件路径（相册 index.json 的 id / messageId → file）。
// 之所以单独一层：memory-topics（记忆检索）和 mcp-snowluma-safe（工具输出）都要用，
// 放在 memory-card 里会让「卡的数据结构」和「相册的文件系统」缠在一起。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// 相册目录：桥接里 STATE_DIR/album（STATE_DIR = ROOT/state）。调用方可以传 albumDir 覆盖，
// 测试/换目录时不用改这里；默认值只作为「没传时」的兜底，和 bridge.js 的约定保持一致。
export const DEFAULT_ALBUM_DIR = path.join(ROOT, 'state', 'album');

const MEDIA_KINDS = new Set(['image', 'video', 'audio', 'file', 'sticker', 'face']);
const MAX_MEDIA_ITEMS = 4; // 和记忆卡 media 的存储上限一致

/** 读相册索引（小文件，读坏/不存在都当空数组——检索不能因为相册坏了整个失败）。 */
export function loadAlbumIndex(albumDir = DEFAULT_ALBUM_DIR) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(String(albumDir), 'index.json'), 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

// 2026-11-22（PM3 fix P1-1）：一条消息最多带 4 张图，messageId 是「消息级」不是「图级」，
// 所以相册条目必须再带一个 mediaIndex（消息内第几张，0 起）才能区分同一条消息的几张图。
// 老条目没有这个字段 = 当时只收了第 1 张，按 0 处理；这里统一口径，免得反查拿到错的那张。
function mediaIndexOf(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

/**
 * 在相册索引里按 albumId（优先）或 messageId+mediaIndex 找一条。
 * albumId 是相册条目自己的唯一 id，找到就用它；只有 messageId 时按 mediaIndex 区分同消息的多张图。
 */
export function findAlbumEntry(albumIndex, { albumId = '', messageId = '', mediaIndex = 0 } = {}) {
  const list = Array.isArray(albumIndex) ? albumIndex : [];
  const id = String(albumId || '');
  if (id) {
    const hit = list.find((item) => String(item?.id ?? '') === id);
    if (hit) return hit;
  }
  const mid = String(messageId || '');
  if (mid) {
    const wantIndex = mediaIndexOf(mediaIndex);
    const hit = list.find((item) => String(item?.messageId ?? '') === mid
      && mediaIndexOf(item?.mediaIndex) === wantIndex);
    if (hit) return hit;
  }
  return null;
}

/**
 * 记忆记录 media → 检索用指针。
 * 输出只保留 {kind, albumId, messageId, desc, path}，空字段不出（不是每张图都能拼出路径）。
 * albumIndex 可由调用方预加载，避免一处检索读多次文件。
 */
export function projectMediaList(rawMedia, { albumDir = DEFAULT_ALBUM_DIR, albumIndex = null } = {}) {
  const list = Array.isArray(rawMedia) ? rawMedia : [];
  if (!list.length) return [];
  const directory = String(albumDir || DEFAULT_ALBUM_DIR);
  const index = Array.isArray(albumIndex) ? albumIndex : loadAlbumIndex(directory);
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const kind = String(raw.kind || 'image').toLowerCase();
    const desc = String(raw.desc ?? raw.summary ?? '').slice(0, 200);
    let albumId = String(raw.albumId || '').slice(0, 64);
    const messageId = String(raw.messageId || '').slice(0, 64);
    const rawPath = String(raw.path || '').slice(0, 500);
    // 2026-11-22（PM3 fix P1-1）：mediaIndex 是「同一条消息里第几张图」，老指针没有 = 第 0 张。
    // 有没有这个字段要原样传下去（输出侧只给有值的，老输出不多字段）。
    const hasMediaIndex = raw.mediaIndex !== undefined && raw.mediaIndex !== null && raw.mediaIndex !== '';
    const mediaIndex = mediaIndexOf(raw.mediaIndex);

    // 有 albumId 按 id 找；只有 messageId 就按「消息 id + 第几张」找（bridge 的 inbox 事件里
    // 只写了 messageId/mediaIndex，albumKeep 收图时记的也是这两个，两边能对上）。
    const albumEntry = findAlbumEntry(index, { albumId, messageId, mediaIndex });
    let filePath = '';
    if (albumEntry) {
      if (!albumId) albumId = String(albumEntry.id || '').slice(0, 64);
      const file = String(albumEntry.file || '');
      if (file) {
        const candidate = path.join(directory, file);
        if (fs.existsSync(candidate)) filePath = candidate;
      }
    }
    if (!filePath && rawPath && fs.existsSync(rawPath)) filePath = rawPath;

    const item = { kind: MEDIA_KINDS.has(kind) ? kind : 'image' };
    if (albumId) item.albumId = albumId;
    if (messageId) item.messageId = messageId;
    if (hasMediaIndex) item.mediaIndex = mediaIndex;
    if (desc) item.desc = desc;
    if (filePath) item.path = filePath;
    // 一个能找回图的指针都没有就不算「带图」，别给她一个空标记。
    if (!item.albumId && !item.path && !item.messageId) continue;
    // 2026-11-22（PM3 fix P1-1）：去重签名带 mediaIndex——同一条消息的第 1 张和第 2 张
    // 在相册没对上时字段完全一样，不带索引会被塌成 1 张。
    const signature = `${item.kind}|${item.albumId}|${item.messageId}|${item.path}|${item.mediaIndex ?? ''}`;
    if (seen.has(signature)) continue;
    seen.add(signature);
    out.push(item);
    if (out.length >= MAX_MEDIA_ITEMS) break;
  }
  return out;
}

/**
 * 工具输出里的「带图」标记，例如 ` 📎1张图（album:pmwpsbreakjhh · /…/pmwpsbreakjhh.jpg）`。
 * 没有媒体时返回空串——没带图的行输出必须和以前一模一样。
 * · withPath=true（检索结果用）：相册 id + 真实路径都给——album:<id> 给 qq_send_image 发图，
 *   路径给 qq_describe_image / 别的看图工具；
 * · withPath=false（主题正文用）：只留 album:<id>，一行事实不要因为带图长出半屏幕。
 */
export function formatMediaMarker(media, { withPath = true } = {}) {
  const list = Array.isArray(media) ? media.filter((item) => item && typeof item === 'object') : [];
  if (!list.length) return '';
  const allImages = list.every((item) => {
    const kind = String(item.kind || 'image').toLowerCase();
    return kind === 'image' || kind === 'sticker' || kind === 'face';
  });
  const label = `${list.length}${allImages ? '张图' : '个附件'}`;
  const refs = [];
  for (const item of list) {
    const parts = [];
    if (item.albumId) parts.push(`album:${item.albumId}`);
    // 路径只在「检索结果」里给；取不到 albumId 时路径是唯一线索，主题正文也保留。
    if (item.path && (withPath || !item.albumId)) parts.push(item.path);
    if (!parts.length && item.messageId) parts.push(`messageId:${item.messageId}`);
    const ref = parts.join(' · ');
    if (ref && !refs.includes(ref)) refs.push(ref);
  }
  return refs.length ? ` 📎${label}（${refs.join('；')}）` : ` 📎${label}`;
}
