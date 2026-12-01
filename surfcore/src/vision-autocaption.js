// 视觉自动描述（感知层，不是工具调用）
//
// 2026-11-23 管理员拍板：把「看图」从「她可选调用的工具」改成**底层感知**——
// 图片一到，视觉模型自己看，把画面信息注入她的唤醒 prompt，就像眼睛一直在给大脑喂信息。
// 她不需要决定「要不要看」，也不需要先调用 qq_describe_image 才知道画面；
// 换机器/换模型时也只用改这里，不碰规则核心、不碰记忆卡（caption 只进唤醒 prompt）。
//
// 两条路径：
//   ① 到达即看（异步、fire-and-forget）：albumKeep 存图成功后 enqueueCaption() 入队，
//      后台串行调用本地视觉服务（127.0.0.1:8768 /describe），把英文 caption 写回相册条目
//      （caption / captionModel / captionAt）。失败只记日志、最多重试 1 次、绝不影 albumKeep 返回。
//   ② 醒来即有（同步兜底）：buildWakePromptV2 拼 prompt 时，对本轮 wakeMedia 最多取 maxPerWake 张：
//      已有 caption 的直接用；还没有的当场补调（总预算 wakeBudgetMs，默认/硬上限 2000ms，最多补 2 张），
//      然后注入【你看到的画面】块。只给画面信息，不写「请翻译 / 请引用」这类指令——这是感知，不是任务。
//
// 「图」只指照片/截图：表情包（kind=sticker / image 段 subType=1 / 有 emojiId / summary 含「动画表情」）
// 和系统小表情（face）在 picks 阶段就跳过——既不会占 maxPerWake 名额，也绝不会为它调视觉服务、复读画面。
// 判定不自己造轮子：复用 bridge 也在用的 media-types.mediaTypeOf()，再兜一层显式字段判断。
//
// 硬约束（任何一条被破坏都算 bug）：
//   · 唤醒侧绝不因为视觉服务慢/挂而阻塞超过 2000ms，也绝不抛错——异常一律静默降级（保留原 prompt）；
//   · 同步兜底同一进程同一时刻只允许一个（重入/并发直接跳过，不排队）；后台异步 describe 正在占服务时，
//     同步兜底也跳过本轮——视觉服务是单线程的，两边一起打只会更慢；
//   · dry 预览模式只读：不调服务、不写 index（真实唤醒会先用 dry 建一份丢弃，这里再调就是双倍阻塞）；
//   · 视觉服务没起 / 关了 / 401 / 超时：只写一行日志，不重试超过 1 次，不缓存失败；
//   · caption 一律是英文、单行、截断 ≤220 字符（模型输出可能带换行/多句）；
//   · captionModel 优先用服务 /health 自报的 model 名（带缓存），失败/还没探到时退回 'model-500m'。
//
// ⚠️ 开关语义（2026-11-24 审查 P2-4）：**删掉 config.json 的 vision 段不会关功能**——
//    enabled 默认 true 是设计如此（感知层默认开着，没有配置也能工作）。要关必须显式写
//    `vision.autoCaption.enabled=false`；`vision.enabled=false` 则连她的 describe-image 工具一起关。
//
// 依赖注入是为了能测：桥接在 main() 里把 cfg / 相册读写 / 日志传进来，
// 测试脚本可以传假视觉服务，不需要起真桥接、不碰生产 state。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
// 表情包判定和 bridge 同源（bridge.js / media-types.js 都用它），避免「模块口径比 bridge 窄」
// 导致表情包又被当图片描述（2026-11-24 审查 P1）。
import { mediaTypeOf } from './media-types.js';

// 默认值（config.json 的 vision.autoCaption 缺省时按这份走）。改默认值前先想清楚：
// 这份是「没有配置也要能工作」的兜底，不是建议值。
// ⚠️ enabled 默认 true：**删除 config.json 的 vision 段不等于关功能**；要关必须显式写 enabled:false。
export const AUTO_CAPTION_DEFAULTS = Object.freeze({
  enabled: true,
  maxPerWake: 3,          // 一次唤醒最多注入几张图的画面
  maxCharsPerCaption: 220, // caption 落盘/注入的字符上限
  timeoutMs: 8000,         // 异步单张图的超时
  wakeBudgetMs: 2000,      // 唤醒侧同步补看的**总**预算（硬上限，配置调大也会被夹到 2000）
  queueMax: 200,           // 后台排队上限
});

// 硬上限：规格里的数字，配置只能往小调，不能突破。
const HARD_MAX_PER_WAKE = 3;
const HARD_MAX_CHARS = 220;
// 2026-11-24（审查 P2-1）：同步兜底实测 2516ms > 2500，超出的是 curl 进程启动/退出开销。
// 改成硬上限 2000，并在下面给进程开销留 SYNC_SPAWN_MARGIN_MS，保证实测墙钟也 ≤2000。
const HARD_MAX_WAKE_BUDGET_MS = 2000;
const HARD_MAX_QUEUE = 200;
const SYNC_MAX_PER_WAKE = 2;        // 一次唤醒最多当场补几张
const SYNC_MIN_REMAINING_MS = 400;  // 剩余预算低于这个就不起 curl 了（必须 > describeSyncOne 的 300ms 下限）
const SYNC_SPAWN_MARGIN_MS = 120;   // curl 进程启动/退出/调度开销的预留（从预算里扣，避免实测超预算）
const RETRY_DELAY_MS = 300;         // 失败后重试前等多久
const DEFAULT_ENDPOINT = 'http://127.0.0.1:8768';
// captionModel 元数据：优先用服务 /health 自报的 model 名，失败/未探到时退回这个兜底值
// （生产服务 /health 现在报的就是 model-500m；以前写死 smolvlm2-500m 名不符）。
const CAPTION_MODEL_FALLBACK = 'model-500m';
const MODEL_CACHE_TTL_MS = 5 * 60 * 1000; // 探到的模型名缓存 5 分钟
const MODEL_FAIL_RETRY_MS = 30 * 1000;    // 探测失败时，30 秒后再试（期间用兜底名）
const MODEL_PROBE_TIMEOUT_MS = 1200;      // /health 探测超时（只走异步路径，不占唤醒预算）
const CAPTION_QUESTION = 'Describe what is in this image in one short sentence, focusing on what is clearly visible.';
// curl 在 macOS/Linux 都是系统自带；不走 shell，避免图片路径里的字符被解释。
const CURL_BIN = '/usr/bin/curl';

// 视觉服务是单线程的（本地 Python HTTP server），整个进程共用一份。
//   · visionAsyncBusy > 0：后台异步 describe 正在占服务 → 唤醒同步兜底跳过本轮，不跟它抢；
//   · visionSyncBusy：同一进程同一时刻只允许一个同步补看 → 第二个（重入/并发唤醒）直接跳过，不排队。
// 都是模块级（不是单实例）标记：生产一个进程只创建一个实例，多实例测试时也共享同一台服务的事实。
let visionAsyncBusy = 0;
let visionSyncBusy = false;


function safeMessage(error) {
  try { return String(error?.message ?? error ?? '').slice(0, 200); } catch { return '未知错误'; }
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * 单张媒体是不是「表情包 / 系统表情」——这些不是照片，不进【你看到的画面】。
 *
 * 2026-11-24（审查 P1-1/P1-3）：以前只跳过 kind==='face'，但 bridge 口径是
 * `kind==='sticker' || mediaTypeOf()==='sticker'`；image 段里的表情包（subType=1 /
 * 有 emojiId / summary 含「动画表情」）照常占 maxPerWake 名额并被描述，和 prompt 里
 * 「表情包是反应，不解读画面」自相矛盾。这里和 bridge 用同一个 mediaTypeOf 判定（单源），
 * 再兜一层显式字段判断，防止只改一处时又漏掉某种形态。
 */
function isStickerOrFaceMedia(media) {
  if (!media || typeof media !== 'object') return false;
  const kind = String(media.kind ?? media.type ?? '');
  if (kind === 'face' || kind === 'mface') return true; // 系统小表情 / 市场表情段：本来就不该看图
  const summary = String(media.summary ?? '');
  const subType = String(media.subType ?? media.sub_type ?? '');
  const emojiId = String(media.emojiId ?? media.emoji_id ?? '');
  // 显式口径（审查点名要覆盖的三种形态）：
  if (/sticker/i.test(kind) || subType === '1' || Boolean(emojiId) || /动画表情/.test(summary)) return true;
  // 再和 bridge 同源判一次（mediaTypeOf 还会认 kind/type 的 sticker 写法与 [表情] 占位）：
  try {
    if (mediaTypeOf({ mediaList: [media] }) === 'sticker') return true;
  } catch { /* 判定失败不拦真图（宁可按照片处理） */ }
  return false;
}

/**
 * caption 归一化：单行 + 截断。
 * 视觉模型（SmolVLM2）偶尔会输出多句/换行，直接塞进 prompt 会把块撑乱，所以压成一行。
 * 截断到 ≤maxChars（含结尾省略号），保证「注入的块体积可预期」。
 */
export function normalizeCaption(text, maxChars = AUTO_CAPTION_DEFAULTS.maxCharsPerCaption) {
  const oneLine = String(text || '').replace(/\s+/g, ' ').trim();
  if (!oneLine) return '';
  const max = Math.min(HARD_MAX_CHARS, Math.max(20, Number(maxChars) || AUTO_CAPTION_DEFAULTS.maxCharsPerCaption));
  if (oneLine.length <= max) return oneLine;
  return `${oneLine.slice(0, max - 1).replace(/\s+$/, '')}…`;
}

/**
 * 创建自动描述器。
 *
 * @param {object} deps
 * @param {() => object} deps.getConfig     返回 cfg.vision（{ enabled, endpoint, autoCaption }）
 * @param {() => string} deps.endpoint      视觉服务地址（默认读 cfg.vision.endpoint）
 * @param {string} deps.albumDir            相册目录（caption 写回 + 文件白名单校验）
 * @param {() => Array} deps.readAlbum      读相册索引（返回数组）
 * @param {(list: Array) => void} deps.writeAlbum 写相册索引（整份写回）
 * @param {(line: string) => void} [deps.log]
 * @param {() => number} [deps.now]
 * @param {Function|null} [deps.fetchImpl]  测试可注入；默认用运行时 fetch
 * @param {(info: {albumId: string, caption: string}) => void} [deps.onCaptioned]
 *        caption 落盘后的通知钩子（2026-11-29 P1-medialink：桥接用它登记媒体感知观察）。
 *        异步、失败静默；不注入时行为与以前逐字节一致。
 */
export function createVisionAutoCaption(deps = {}) {
  const {
    getConfig = () => ({}),
    endpoint = () => DEFAULT_ENDPOINT,
    albumDir = '',
    readAlbum = () => [],
    writeAlbum = () => {},
    log = () => {},
    now = () => Date.now(),
    fetchImpl = (typeof fetch === 'function' ? fetch : null),
    onCaptioned = null,
  } = deps || {};

  const queue = [];              // 普通队列（唤醒带图 / 到达即收）：[{ albumId, file, from, attempt }]
  const queuedIds = new Set();   // 普通队列里的 albumId
  const inflightIds = new Set(); // 正在看的 albumId（两条队列共用，防同一张被看两遍）
  let pumping = false;
  // 2026-11-29（P1-perception-cover）：低优先「后台补 caption」队列（媒体到达但没唤醒时不至于永远没 caption）。
  // 唤醒带图 > 后台：后台只在普通队列空、唤醒同步补看空闲、视觉请求没在途时才开始下一张；
  // 后台在途时普通队列来了活，就等它让位（最多一张的超时），不会让她的唤醒侧卡住。
  const backgroundQueue = [];        // [{ albumId, file, from, attempt, lowPriority:true }]
  const backgroundQueuedIds = new Set();
  let backgroundPumping = false;
  let backgroundTimer = null;
  let normalDeferTimer = null;
  const HARD_MAX_BACKGROUND_QUEUE = 200; // 后台排队硬上限（和普通队列同量级；超出丢弃，靠下次到达/回填补）

  const safeLog = (line) => {
    try { log(String(line)); } catch {}
  };

  function scheduleTimer(fn, delay) {
    const t = setTimeout(fn, Math.max(30, Number(delay) || 0));
    t.unref?.();
    return t;
  }
  // 普通队列被后台占着时延迟重试；单飞，不叠定时器。
  function scheduleNormalPump(delay = 200) {
    if (normalDeferTimer) return;
    normalDeferTimer = scheduleTimer(() => { normalDeferTimer = null; pumpQueue(); }, delay);
  }
  function scheduleBackgroundPump(delay = 300) {
    if (backgroundTimer) return;
    backgroundTimer = scheduleTimer(() => { backgroundTimer = null; pumpBackgroundQueue(); }, delay);
  }

  function resolveEndpoint() {
    try {
      const e = String(endpoint() || '').trim().replace(/\/+$/, '');
      return e || DEFAULT_ENDPOINT;
    } catch { return DEFAULT_ENDPOINT; }
  }

  // 配置读取失败时按「关闭」处理：宁可不看，也不能因为读配置异常影响唤醒。
  function resolveCfg() {
    try {
      const vision = getConfig() || {};
      const ac = vision && typeof vision.autoCaption === 'object' && !Array.isArray(vision.autoCaption)
        ? vision.autoCaption
        : {};
      return {
        // 服务总开关 vision.enabled=false 时整条感知链也停（工具/自动描述共用一个服务）。
        // enabled 默认 true 是设计如此：**删掉 config 的 vision 段不会关功能**，要关必须显式 enabled:false。
        enabled: vision?.enabled !== false && ac.enabled !== false,
        maxPerWake: clampInt(ac.maxPerWake, AUTO_CAPTION_DEFAULTS.maxPerWake, 0, HARD_MAX_PER_WAKE),
        maxCharsPerCaption: clampInt(ac.maxCharsPerCaption, AUTO_CAPTION_DEFAULTS.maxCharsPerCaption, 20, HARD_MAX_CHARS),
        timeoutMs: clampInt(ac.timeoutMs, AUTO_CAPTION_DEFAULTS.timeoutMs, 500, 30000),
        wakeBudgetMs: clampInt(ac.wakeBudgetMs, AUTO_CAPTION_DEFAULTS.wakeBudgetMs, 0, HARD_MAX_WAKE_BUDGET_MS),
        queueMax: clampInt(ac.queueMax, AUTO_CAPTION_DEFAULTS.queueMax, 1, HARD_MAX_QUEUE),
      };
    } catch {
      return { ...AUTO_CAPTION_DEFAULTS, enabled: false };
    }
  }

  // captionModel 元数据：优先用视觉服务 /health 自报的 model 名（带缓存），失败退回兜底名。
  // 只在异步路径探测——唤醒兜底是同步函数，不能为了一个元数据字段多花一次唤醒预算。
  let captionModelName = '';
  let captionModelAt = 0;
  let captionModelOk = false;
  let captionModelProbe = null;

  function currentCaptionModel() {
    return captionModelName || CAPTION_MODEL_FALLBACK;
  }

  /**
   * 解析当前视觉服务的模型名（不抛、不缓存失败值）。
   * 缓存成功值 MODEL_CACHE_TTL_MS；失败时用兜底名并隔 MODEL_FAIL_RETRY_MS 再试。
   * 并发调用共享同一个探测 Promise，不会对 /health 打一串请求。
   */
  async function resolveCaptionModel() {
    try {
      const ttl = captionModelOk ? MODEL_CACHE_TTL_MS : MODEL_FAIL_RETRY_MS;
      if (captionModelName && now() - captionModelAt < ttl) return captionModelName;
      if (captionModelProbe) return await captionModelProbe;
      captionModelProbe = (async () => {
        let reported = '';
        if (typeof fetchImpl === 'function') {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), MODEL_PROBE_TIMEOUT_MS);
          try {
            const resp = await fetchImpl(`${resolveEndpoint()}/health`, { signal: ctrl.signal });
            const data = await resp.json().catch(() => ({}));
            const model = String(data?.model ?? '').trim().slice(0, 80);
            if (data?.ok === true && model) reported = model;
          } catch { /* 探不到就用兜底名，下次再试 */ } finally {
            clearTimeout(timer);
          }
        }
        captionModelName = reported || CAPTION_MODEL_FALLBACK;
        captionModelOk = Boolean(reported);
        captionModelAt = now();
        return captionModelName;
      })().finally(() => { captionModelProbe = null; });
      return await captionModelProbe;
    } catch {
      return currentCaptionModel();
    }
  }

  /** 相册目录白名单：只认 albumDir 里的普通文件（和视觉服务那边的目录白名单同口径）。 */
  function safeAlbumFile(p) {
    try {
      const root = String(albumDir || '');
      if (!root) return '';
      const realRoot = fs.realpathSync(path.resolve(root));
      const real = fs.realpathSync(path.resolve(String(p || '')));
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return '';
      return fs.statSync(real).isFile() ? real : '';
    } catch { return ''; }
  }

  function albumIndexOfMessage(messageId, mediaIndex) {
    const mid = String(messageId ?? '');
    if (!mid) return -1;
    const idx = Number.isInteger(mediaIndex) && mediaIndex >= 0 ? mediaIndex : 0;
    let list = [];
    try { list = readAlbum(); } catch { return -1; }
    if (!Array.isArray(list)) return -1;
    return list.findIndex((x) => {
      if (!x || String(x.messageId ?? '') !== mid) return false;
      const mi = Number.isInteger(x.mediaIndex) && x.mediaIndex >= 0 ? x.mediaIndex : 0;
      return mi === idx;
    });
  }

  // 2026-11-29（P1-medialink）：caption 落盘后通知钩子（桥接登记媒体感知观察）。
  // 异步、失败静默；钩子不存在时零开销。放在这里而不是各个调用点，是为了让
  // 「后台异步看图」和「唤醒同步补看」两条写回路径都覆盖到，避免以后新增调用点漏通知。
  function notifyCaptioned(albumId, caption) {
    try {
      if (typeof onCaptioned !== 'function') return;
      const info = { albumId: String(albumId || ''), caption: String(caption || '') };
      Promise.resolve().then(() => onCaptioned(info)).catch(() => {});
    } catch {}
  }

  /**
   * 把 caption 写回相册条目（非 dry 才调用）。
   * 已有 caption 不覆盖：异步路径和唤醒兜底可能同时命中同一张，先写的人算数。
   * 条目已经被相册删掉就跳过（失败不缓存）。
   */
  function writeCaption(albumId, caption) {
    try {
      if (!caption) return false;
      const list = readAlbum();
      if (!Array.isArray(list)) return false;
      const entry = list.find((x) => x && String(x.id) === String(albumId));
      if (!entry) return false;
      if (entry.caption) {
        // 已有 caption（并发/重放）：还是通知一次——观察登记按 sourceRef 幂等，
        // 这次通知正好补上「caption 已写好但进程重启/上次没登记」的观察。
        notifyCaptioned(albumId, entry.caption);
        return true;
      }
      entry.caption = caption;
      entry.captionModel = currentCaptionModel(); // 2026-11-24：服务自报的模型名（缓存），失败退回 model-500m
      entry.captionAt = now();
      writeAlbum(list);
      notifyCaptioned(albumId, caption);
      return true;
    } catch (e) {
      safeLog(`[视觉] 写回 caption 失败（已忽略）albumId=${String(albumId)}：${safeMessage(e)}`);
      return false;
    }
  }

  /** 异步调视觉服务（单张图）。任何异常都变成 { ok:false }，不抛。 */
  async function describeAsync(file, c) {
    const t0 = now();
    try {
      if (typeof fetchImpl !== 'function') return { ok: false, error: '运行时没有 fetch' };
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), Math.max(300, c.timeoutMs));
      // 「视觉服务忙」标记（审查 P2-2）：异步 describe 在途时，唤醒同步兜底要跳过，
      // 别让后台队列和同步补看同时打这台单线程服务。只在请求在途期间置位。
      visionAsyncBusy += 1;
      try {
        const resp = await fetchImpl(`${resolveEndpoint()}/describe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ images: [file], question: CAPTION_QUESTION }),
          signal: ctrl.signal,
        });
        const data = await resp.json().catch(() => ({}));
        if (data?.ok !== true) {
          return { ok: false, error: String(data?.error || `HTTP ${resp.status}`), ms: now() - t0 };
        }
        return { ok: true, text: String(data.text || ''), ms: Number(data.ms) || (now() - t0) };
      } finally {
        visionAsyncBusy = Math.max(0, visionAsyncBusy - 1);
        clearTimeout(timer);
      }
    } catch (e) {
      const aborted = e?.name === 'AbortError';
      return { ok: false, error: aborted ? `超时（>${c.timeoutMs}ms）` : safeMessage(e), ms: now() - t0 };
    }
  }

  /**
   * 同步调视觉服务（唤醒兜底专用）。
   * buildWakePromptV2 是同步函数，Node 里没有同步 HTTP，只能拉一个 curl 子进程把阻塞时长
   * 钉死在预算内（--max-time + spawnSync timeout 双保险）。服务挂/慢/返回垃圾一律 { ok:false }。
   *
   * 2026-11-24（审查 P2-1）：不再「--max-time = 预算 + spawnSync 再兜 300ms」——
   * 旧写法实测 2516ms > 2500（多出来的是 curl 进程开销）。现在把进程开销从预算里预留：
   * 本次允许阻塞 spawnBudget ≤ 硬上限 2000 - SYNC_SPAWN_MARGIN_MS，curl 的 --max-time 再短一点，
   * spawnSync timeout 也不超过 spawnBudget，保证实测墙钟（含进程开销）≤ 调用方给的预算。
   */
  function describeSyncOne(file, budgetMs) {
    const t0 = now();
    const capBudget = Math.max(300, Math.min(HARD_MAX_WAKE_BUDGET_MS, Number(budgetMs) || 0));
    const spawnBudget = Math.max(300, Math.min(capBudget, HARD_MAX_WAKE_BUDGET_MS - SYNC_SPAWN_MARGIN_MS));
    const curlMaxTimeMs = Math.max(200, spawnBudget - SYNC_SPAWN_MARGIN_MS);
    try {
      const r = spawnSync(CURL_BIN, [
        '-sS',
        '--max-time', (curlMaxTimeMs / 1000).toFixed(2),
        '--connect-timeout', '1',
        '-X', 'POST', `${resolveEndpoint()}/describe`,
        '-H', 'Content-Type: application/json',
        '--data-binary', '@-',
      ], {
        input: JSON.stringify({ images: [file], question: CAPTION_QUESTION }),
        timeout: spawnBudget,   // curl 自己不退时的最后一道闸；实测阻塞不会超过这个值
        maxBuffer: 2 * 1024 * 1024,
        encoding: 'utf8',
      });
      const ms = now() - t0;
      if (r.error) return { ok: false, error: safeMessage(r.error), ms };
      if (r.status !== 0) {
        const errText = String(r.stderr || '').replace(/\s+/g, ' ').trim().slice(0, 160);
        return { ok: false, error: `curl 退出码 ${r.status}${errText ? `：${errText}` : ''}`, ms };
      }
      let data = {};
      try { data = JSON.parse(String(r.stdout || '')); } catch {
        return { ok: false, error: '视觉服务返回的不是 JSON', ms };
      }
      if (data?.ok !== true) return { ok: false, error: String(data?.error || '视觉服务返回 ok=false'), ms };
      return { ok: true, text: String(data.text || ''), ms: Number(data.ms) || ms };
    } catch (e) {
      return { ok: false, error: safeMessage(e), ms: now() - t0 };
    }
  }

  /** 后台任务：看一眼 + 写回。失败重试最多 1 次；不缓存失败、不抛。 */
  async function captionJob(job) {
    const c = resolveCfg();
    if (!c.enabled) return;   // 跑起来之后配置被关掉也立刻停
    // 2026-11-24（审查 P2-3）：captionModel 改用服务 /health 自报的模型名。探测和 describe 并行
    // （最多 MODEL_PROBE_TIMEOUT_MS，写在 request 之间不额外拖慢单张图）；写回前再等结果，
    // 探不到就退回 CAPTION_MODEL_FALLBACK（'model-500m'）。
    const modelTask = resolveCaptionModel();
    let lastError = '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const r = await describeAsync(job.file, c);
      const caption = r.ok ? normalizeCaption(r.text, c.maxCharsPerCaption) : '';
      if (caption) {
        try { await modelTask; } catch { /* 探测内部已兜底，不会抛到这里 */ }
        const wrote = writeCaption(job.albumId, caption);
        safeLog(`[视觉] 自动看图${job.lowPriority ? '（后台）' : ''} albumId=${job.albumId} ms=${r.ms ?? '?'} chars=${caption.length}`
          + `${wrote ? '' : '（相册条目已不在，未写回）'}`);
        return;
      }
      lastError = r.error || '空描述';
      if (attempt === 0) {
        safeLog(`[视觉] 自动看图${job.lowPriority ? '（后台）' : ''}失败 albumId=${job.albumId} 第 1 次：${lastError}（最多重试 1 次）`);
        await new Promise((resolve) => { const t = setTimeout(resolve, RETRY_DELAY_MS); t.unref?.(); });
      } else {
        safeLog(`[视觉] 自动看图${job.lowPriority ? '（后台）' : ''}失败 albumId=${job.albumId}：${lastError}（已重试 1 次，放弃；不缓存失败）`);
      }
    }
  }

  function pumpQueue() {
    if (pumping) return;
    // 后台 caption 正在占单线程视觉服务：普通（唤醒）队列等它让位，最多等一张的超时。
    if (backgroundPumping) { scheduleNormalPump(250); return; }
    const job = queue.shift();
    if (!job) return;
    queuedIds.delete(job.albumId);
    inflightIds.add(job.albumId);
    pumping = true;
    Promise.resolve()
      .then(() => captionJob(job))
      .catch((e) => safeLog(`[视觉] 自动看图外层异常 albumId=${job.albumId}：${safeMessage(e)}`))
      .finally(() => {
        inflightIds.delete(job.albumId);
        pumping = false;
        pumpQueue();
      });
  }

  // 2026-11-29（P1-perception-cover）：低优先后台队列的泵。单并发 + 让位唤醒。
  function pumpBackgroundQueue() {
    if (backgroundPumping) return;
    if (!backgroundQueue.length) return;
    const c = resolveCfg();
    if (!c.enabled) { backgroundQueue.length = 0; backgroundQueuedIds.clear(); return; }
    // 唤醒带图优先：普通队列/唤醒同步补看/在途请求任一存在，就先等（不抢单线程服务）。
    if (pumping || queue.length || visionSyncBusy || visionAsyncBusy > 0) {
      scheduleBackgroundPump(350);
      return;
    }
    const job = backgroundQueue.shift();
    if (!job) return;
    backgroundQueuedIds.delete(job.albumId);
    // 已经有人写好 caption（唤醒路径/同步补看）就不花模型调用；条目没了也跳过。
    try {
      const list = readAlbum();
      const entry = Array.isArray(list) ? list.find((x) => x && String(x.id || '') === String(job.albumId)) : null;
      if (!entry || entry.caption) { scheduleBackgroundPump(60); return; }
    } catch {}
    backgroundPumping = true;
    Promise.resolve()
      .then(() => captionJob(job))
      .catch((e) => safeLog(`[视觉] 后台看图外层异常 albumId=${job.albumId}：${safeMessage(e)}`))
      .finally(() => {
        backgroundPumping = false;
        // 后台期间如果来了唤醒图，先让普通队列跑；两张后台之间留一口气。
        if (queue.length) scheduleNormalPump(50);
        scheduleBackgroundPump(400);
      });
  }

  /**
   * 到达即看入口：albumKeep 存图成功后会 fire-and-forget 调这里。
   * 并发 1、排队上限 queueMax（默认 200）、每张 timeoutMs（默认 8s）。
   * priority='low'（2026-11-29，P1-perception-cover）走低优先后台队列：
   * 只在唤醒路径空闲时跑，用来补「没醒/没被唤醒带图」的媒体 caption。
   * 返回 false 只表示「没入队」（关了/已在队里/队列满），调用方不需要处理。
   */
  function enqueueCaption(input = {}) {
    try {
      const c = resolveCfg();
      if (!c.enabled) return false;
      const albumId = String(input?.albumId || '');
      const file = safeAlbumFile(input?.file);
      if (!albumId || !file) return false;
      const lowPriority = input?.priority === 'low';
      // 同一张不重复看：普通队列 / 在途 / 后台队列都算。
      if (queuedIds.has(albumId) || inflightIds.has(albumId) || backgroundQueuedIds.has(albumId)) return true;
      if (lowPriority) {
        if (backgroundQueue.length >= HARD_MAX_BACKGROUND_QUEUE) {
          safeLog(`[视觉] 后台看图排队已满（上限 ${HARD_MAX_BACKGROUND_QUEUE}），跳过 albumId=${albumId}`);
          return false;
        }
        backgroundQueue.push({ albumId, file, from: String(input?.from || ''), attempt: 0, lowPriority: true });
        backgroundQueuedIds.add(albumId);
        scheduleBackgroundPump(200);
        return true;
      }
      if (queue.length >= c.queueMax) {
        safeLog(`[视觉] 自动看图排队已满（上限 ${c.queueMax}），跳过 albumId=${albumId}`);
        return false;
      }
      queue.push({ albumId, file, from: String(input?.from || ''), attempt: 0 });
      queuedIds.add(albumId);
      pumpQueue();
      return true;
    } catch (e) {
      safeLog(`[视觉] 自动看图入队异常（已忽略）：${safeMessage(e)}`);
      return false;
    }
  }

  /**
   * 醒来即有：构建【你看到的画面】块。
   *
   * @param {Array} mediaList  本轮要随消息附上的媒体数组（顺序 = 给图的顺序）
   * @param {Array} sources    与 mediaList 一一对应的来源（sender/messageId/mediaIndex）
   * @param {{dry?: boolean}} [opts] dry=true 只读：只用已有 caption，绝不调服务、不写 index
   * @returns {string} 形如 '\n【你看到的画面】（你的视觉，不是别人转述的）\n- 图1（昵称）：…\n'
   *                   没有可说的画面时返回 ''（调用方直接拼空串，不影响原 prompt）
   */
  function buildVisionBlock(mediaList, sources, opts = {}) {
    const dry = opts?.dry === true;
    try {
      const c = resolveCfg();
      if (!c.enabled || c.maxPerWake <= 0) return '';
      const list = Array.isArray(mediaList) ? mediaList : [];
      const srcs = Array.isArray(sources) ? sources : [];
      const picks = [];
      for (let i = 0; i < list.length && picks.length < c.maxPerWake; i += 1) {
        const media = list[i];
        // 2026-11-24（审查 P1）：表情包 / 系统小表情都不是「画面」——不占 maxPerWake 名额、
        // 不进 picks、更不会为它调视觉服务（以前只过滤 face，生产把 4 条表情包当图描述了）。
        if (isStickerOrFaceMedia(media)) continue;
        const src = srcs[i] || {};
        const mid = String(src?.messageId || '');
        if (!mid) continue;   // 定位不到是哪条消息的图，就没法从相册拿 caption
        picks.push({
          order: i + 1,   // 编号跟「第 N 张」一致：随消息附上的顺序
          sender: String(src?.sender || ''),
          messageId: mid,
          mediaIndex: Number.isInteger(src?.mediaIndex) && src.mediaIndex >= 0 ? src.mediaIndex : 0,
          entry: null,
          caption: '',
        });
      }
      if (!picks.length) return '';

      // 第 1 步（只读）：本轮图的相册条目 / 已有 caption
      const list0 = (() => { try { const l = readAlbum(); return Array.isArray(l) ? l : []; } catch { return []; } })();
      for (const p of picks) {
        const idx = albumIndexOfMessage(p.messageId, p.mediaIndex);
        if (idx < 0) continue;
        const entry = list0[idx];
        p.entry = entry;
        if (entry?.caption) p.caption = normalizeCaption(entry.caption, c.maxCharsPerCaption);
      }

      // 第 2 步（同步兜底）：还没有 caption 的当场补看。
      // · dry 绝不调服务：真实唤醒会先用 dry:true 建一份丢弃，这里再调就是双倍阻塞；
      //   预览接口也不该把「看一眼 prompt」变成一次真实视觉调用。
      // · 后台队列正在看/排队中的同一张直接跳过（服务是单线程的，排它后面只会白等）。
      // · 最多补 SYNC_MAX_PER_WAKE 张，总阻塞 ≤ wakeBudgetMs（其余没补到的下次醒来补）。
      // · 2026-11-24（审查 P2-2/P2-5）：视觉服务单线程——异步 describe 在途时本轮直接跳过，
      //   不和后台队列抢；同一进程同一时刻也只允许一个同步补看（重入/并发唤醒直接跳过，不排队）。
      if (!dry) {
        if (visionSyncBusy) {
          safeLog('[视觉] 唤醒补看跳过：同一进程已有同步补看在进行（不排队）');
        } else if (visionAsyncBusy > 0) {
          safeLog(`[视觉] 唤醒补看跳过：后台异步看图正在调用视觉服务（${visionAsyncBusy} 个请求在途，避免抢单线程服务）`);
        } else {
          visionSyncBusy = true;
          try {
            const deadline = now() + c.wakeBudgetMs;
            let fetched = 0;
            for (const p of picks) {
              if (p.caption) continue;
              if (fetched >= SYNC_MAX_PER_WAKE) break;
              const entry = p.entry;
              if (!entry) continue;   // 还没收进相册（到达即收在途），交给后台路径
              const entryId = String(entry.id || '');
              if (!entryId) continue;
              if (inflightIds.has(entryId) || queuedIds.has(entryId)) continue;
              const file = safeAlbumFile(path.join(String(albumDir || ''), String(entry.file || '')));
              if (!file) continue;
              const remain = deadline - now();
              if (remain < SYNC_MIN_REMAINING_MS) {
                // 超预算直接放弃本轮：不再起新的 curl（没补到的下次醒来补）。
                safeLog(`[视觉] 唤醒补看预算不足（剩余 ${Math.max(0, remain)}ms < ${SYNC_MIN_REMAINING_MS}ms），放弃本轮剩余 ${picks.length - fetched} 张`);
                break;
              }
              fetched += 1;
              const r = describeSyncOne(file, Math.min(remain, c.timeoutMs));
              const caption = r.ok ? normalizeCaption(r.text, c.maxCharsPerCaption) : '';
              if (caption) {
                p.caption = caption;
                writeCaption(entryId, caption);   // 非 dry：写回，下次醒来不用再算
                safeLog(`[视觉] 唤醒补看 albumId=${entryId} ms=${r.ms} chars=${caption.length}`);
              } else {
                safeLog(`[视觉] 唤醒补看失败 albumId=${entryId}：${r.error || '空描述'}`);
              }
            }
          } finally {
            visionSyncBusy = false;
          }
        }
      }

      // 第 3 步：只给画面信息，不给指令（感知层，不是任务）。
      const lines = [];
      for (const p of picks) {
        if (!p.caption) continue;
        const who = String(p.sender || '').replace(/\s+/g, ' ').trim().slice(0, 20) || '某人';
        lines.push(`- 图${p.order}（${who}）：${p.caption}`);
      }
      if (!lines.length) return '';
      return `\n【你看到的画面】（你的视觉，不是别人转述的）\n${lines.join('\n')}\n`;
    } catch (e) {
      // 唤醒侧最后一道兜底：任何异常都只记一行日志，返回空串（保留原 prompt）。
      safeLog(`[视觉] 构建画面块异常（已静默降级）：${safeMessage(e)}`);
      return '';
    }
  }

  return {
    enqueueCaption,
    buildVisionBlock,
    // 给测试/排查用的只读快照（syncBusy/asyncBusy 是模块级「视觉服务忙」标记，正常跑完都是 0/false）
    stats() {
      return {
        queued: queue.length,
        inflight: inflightIds.size,
        queuedIds: [...queuedIds],
        syncBusy: visionSyncBusy,
        asyncBusy: visionAsyncBusy,
        backgroundQueued: backgroundQueue.length,
        backgroundPumping,
        captionModel: currentCaptionModel(),
      };
    },
  };
}
