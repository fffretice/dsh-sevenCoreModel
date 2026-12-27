// 只读 HTTP(S) 安全抓取工具：供 qq-bridge / MCP 共用。
// 设计目标与 mcp-web-search-safe 一致：
// - 仅 http/https
// - 禁止 localhost / .local / 私有 IP / 环回 / 链路本地 / CGNAT 等内网地址
// - 域名先 DNS 解析并检查全部解析结果，避免 DNS rebinding
// - 手动跟随重定向，每一跳重新校验
// - 响应体限量读取，每次请求有包含响应体的总时限
import dns from 'node:dns';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { StringDecoder } from 'node:string_decoder';

const dnsLookup = dns.promises.lookup;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function ipv4FromLast32(lower) {
  const parts = String(lower || '').split(':');
  if (parts.length < 2) return null;
  const last = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(last)) return last;
  if (/^[0-9a-f]{1,4}$/.test(secondLast) && /^[0-9a-f]{1,4}$/.test(last)) {
    const num = (parseInt(secondLast, 16) << 16) + parseInt(last, 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

function parseEmbeddedIpv4(h) {
  const lower = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower.includes(':')) return null;
  const dotted = lower.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const m = lower.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (m) {
    const num = (parseInt(m[1], 16) << 16) + parseInt(m[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  // 兼容 ::ffff:0:7f00:1、::ffff:0:c0a8:101、::c0a8:101 等非规范 IPv4-mapped/compatible 写法。
  if (lower.startsWith('::ffff:') || lower.startsWith('::')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  // NAT64 前缀（64:ff9b::/96 与 64:ff9b:1::/48）内嵌 IPv4，例如 64:ff9b::c0a8:101 -> 192.168.1.1
  if (lower.startsWith('64:ff9b')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  const nat64 = lower.match(/^64:ff9b:(?:::)?(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/i);
  if (nat64) {
    if (nat64[3]) return nat64[3];
    const num = (parseInt(nat64[1], 16) << 16) + parseInt(nat64[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

export function isPrivateIp(ip) {
  let h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const family = net.isIP(h);
  // DNS 返回值也必须是有效 IP；不能把非法地址当成公网地址。
  if (!family || h.includes('%')) return true;
  if (family === 6) h = new URL(`http://[${h}]/`).hostname.slice(1, -1);

  if (net.isIP(h) === 4) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 10) return true;
    if (parts[0] === 127) return true;
    if (parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    if (parts[0] === 198 && parts[1] >= 18 && parts[1] <= 19) return true;
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) return true;
    if (parts[0] >= 224) return true;
    return false;
  }

  if (net.isIP(h) === 6) {
    if (h === '::' || h === '::1') return true;
    if (h.startsWith('fc') || h.startsWith('fd')) return true;
    if (/^fe[89ab]/.test(h)) return true;
    if (h.startsWith('fec') || h.startsWith('fed') || h.startsWith('fee') || h.startsWith('fef')) return true;
    // 本地 NAT64 前缀的 IPv4 位布局不等同 /96；整个本地前缀均不可供公网抓取。
    if (h.startsWith('64:ff9b:1:')) return true;
    const embedded = parseEmbeddedIpv4(h);
    if (embedded) return isPrivateIp(embedded);
    if (h.startsWith('2001:db8')) return true;
    if (h.startsWith('2001:2:') || h.startsWith('2001:10:') || h.startsWith('2001:20:')) return true;
    const sixth4 = h.match(/^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/i);
    if (sixth4) {
      const num = (parseInt(sixth4[1], 16) << 16) + parseInt(sixth4[2], 16);
      const ipv4 = `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
      if (isPrivateIp(ipv4)) return true;
    }
    if (h.startsWith('ff')) return true;
    return false;
  }

  return true;
}

/**
 * 把校验过的地址排成「尝试顺序」。
 *
 * 为什么不能只取第一个：DNS 返回顺序是**轮转/不确定**的，而本机常常只有 IPv4 出口。
 * QQ 的表情 CDN（gxh.vip.qq.com / p.qpic.cn / multimedia.nt.qq.com.cn）和
 * raw.githubusercontent.com 都同时有 AAAA/A 记录 —— 抢到第一个 AAAA 的那次请求会一路
 * 连到 20 秒超时，其余请求正常，于是表现为「**部分**表情包/图片/网页时好时坏」。
 * 这里优先 IPv4，并把两个族交替排布：v4 全部不可用时还能试 v6（v6-only 主机同理）。
 * @param {{address: string, family: number}[]} addresses
 * @returns {string[]} 地址字符串（已按尝试顺序排列）
 */
function orderAddresses(addresses) {
  const v4 = addresses.filter((item) => Number(item?.family) === 4).map((item) => item.address);
  const v6 = addresses.filter((item) => Number(item?.family) === 6).map((item) => item.address);
  const ordered = [];
  const max = Math.max(v4.length, v6.length);
  for (let i = 0; i < max; i += 1) {
    if (v4[i]) ordered.push(v4[i]);
    if (v6[i]) ordered.push(v6[i]);
  }
  return ordered;
}

async function lookupAll(h) {
  try {
    return await withTimeout(dnsLookup(h, { all: true, verbatim: true }), 5000, `DNS 解析 ${h}`);
  } catch (error) {
    throw new Error(`域名解析失败：${error?.message ?? error}`);
  }
}

/** 解析主机名并校验**全部**解析结果，返回可尝试的地址列表（IPv4 优先）。 */
export async function resolveSafeAddresses(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) throw new Error('主机名为空');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) {
    throw new Error('禁止访问内网/本机地址');
  }
  if (net.isIP(h)) {
    if (isPrivateIp(h)) throw new Error('禁止访问内网/本机地址');
    return [h];
  }
  const addresses = await lookupAll(h);
  if (!addresses.length) throw new Error('域名没有解析结果');
  for (const { address } of addresses) {
    if (isPrivateIp(address)) {
      const error = new Error('域名解析到内网/本机地址，已阻止');
      if (addresses.every(item => net.isIP(item.address) === 4 && /^198\.1[89]\./.test(item.address))) {
        error.code = 'ERR_DNS_ALL_FAKE_IP';
      }
      throw error;
    }
  }
  const ordered = orderAddresses(addresses);
  return ordered.length ? ordered : [addresses[0].address];
}

export async function resolveSafeHost(hostname) {
  const [first] = await resolveSafeAddresses(hostname);
  return first;
}

export async function validateFetchUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new Error('URL 无效');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅允许 http/https');
  if (url.username || url.password) throw new Error('URL 不能包含凭据');
  const addresses = await resolveSafeAddresses(url.hostname);
  return { url, ip: addresses[0], addresses };
}


/** 从响应头/HTML 头部猜字符集；默认 UTF-8。 */
function normalizeCharset(label) {
  const s = String(label || '').trim().toLowerCase().replace(/^["']|["']$/g, '');
  if (/^(euc-?jp|eucjp|x-euc-jp)$/.test(s)) return 'euc-jp';
  if (/^(shift[_-]?jis|sjis|windows-31j|cp932)$/.test(s)) return 'shift_jis';
  if (/^(gb2312|gbk|gb18030)$/.test(s)) return s === 'gb2312' ? 'gbk' : s;
  if (/^utf-?8$/.test(s) || !s) return 'utf-8';
  return s;
}
function pickCharset(contentType, buffer) {
  const ct = String(contentType || '');
  let m = ct.match(/charset\s*=\s*["']?([^;"'\s]+)/i);
  if (!m) {
    const head = buffer.subarray(0, 8192).toString('latin1');
    m = head.match(/<meta[^>]+charset\s*=\s*["']?([^"'\s/>]+)/i)
      || head.match(/content\s*=\s*["'][^"']*charset\s*=\s*([^"'\s;]+)/i);
  }
  return normalizeCharset(m && m[1] || 'utf-8');
}
function decodeBody(buffer, contentType) {
  const charset = pickCharset(contentType, buffer);
  try {
    return { text: new TextDecoder(charset).decode(buffer), charset };
  } catch {
    return { text: new TextDecoder('utf-8').decode(buffer), charset: 'utf-8' };
  }
}

const REQUEST_TIMEOUT_MS = 15000;
// 文本抓取：超时/中断时换一次新连接重试（seesaawiki 会偶发传到一半停住）。
const MAX_TEXT_ATTEMPTS = 3;
// 多地址时的单次尝试预算：够一次 TCP+TLS+首字节，又不至于让「第一个地址是坏的 IPv6」
// 把整个 20 秒总预算耗光。
const ATTEMPT_TIMEOUT_MS = 8000;
const MAX_ADDRESS_ATTEMPTS = 4;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function validateLimit(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} 必须为正整数`);
}

/**
 * 用**一个**已校验的地址发起一次尝试，保留原始 Host/SNI（禁止重新解析 DNS）。
 * 返回 `{ok:true,result}` 或 `{ok:false,error,retryable}`；retryable 只标记网络层失败
 * （连接失败/超时/正文中断），大小与图片签名等策略性拒绝不重试。
 */
function attemptOnce(url, address, limit, binary, budgetMs, contentTypeOut = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let req;
    let response;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const fail = (error, retryable) => settle({ ok: false, error, retryable: retryable === true });
    const done = (result) => settle({ ok: true, result });
    const timer = setTimeout(() => {
      const error = new Error(`请求超时：${url.hostname}`);
      fail(error, true);
      req?.destroy(error);
      response?.destroy();
    }, budgetMs);
    const mod = url.protocol === 'https:' ? https : http;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    try {
      req = mod.request({
        hostname: address,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method: 'GET',
        headers: {
          host: url.host,
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
          accept: binary ? 'image/*,*/*;q=0.8' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9',
          connection: 'close',
        },
        servername: url.protocol === 'https:' && !net.isIP(hostname) ? hostname : undefined,
        rejectUnauthorized: url.protocol === 'https:',
        timeout: budgetMs,
      }, (res) => {
        response = res;
        res.on('error', (error) => fail(error, true));
        res.on('aborted', () => fail(new Error('响应体读取中断'), true));
        res.on('close', () => {
          if (!res.complete) fail(new Error('响应体读取中断'), true);
        });
        if (settled) { res.destroy(); return; }
        const statusCode = res.statusCode || 0;
        if (REDIRECT_STATUSES.has(statusCode)) {
          done({ statusCode, redirect: String(res.headers.location || '') });
          // 不下载重定向正文：攻击者可以发送无限正文消耗连接和带宽。
          res.destroy();
          return;
        }
        const chunks = [];
        let size = 0;
        const contentType = String(res.headers['content-type'] || '');
        res.on('data', (chunk) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const remaining = limit - size;
          if (remaining <= 0) {
            done({ statusCode, buffer: Buffer.concat(chunks), truncated: true, contentType });
            res.destroy();
            return;
          }
          if (buf.length > remaining) {
            chunks.push(buf.subarray(0, remaining));
            size += remaining;
            done({ statusCode, buffer: Buffer.concat(chunks), truncated: true, contentType });
            res.destroy();
            return;
          }
          chunks.push(buf);
          size += buf.length;
        });
        res.on('end', () => {
          if (settled) return;
          done({ statusCode, buffer: Buffer.concat(chunks), truncated: false, contentType });
        });
      });
      req.on('timeout', () => {
        const error = new Error(`请求超时：${url.hostname}`);
        fail(error, true);
        req.destroy(error);
        response?.destroy();
      });
      req.on('error', (error) => fail(error, true));
      req.end();
    } catch (error) {
      fail(error, true);
      req?.destroy();
    }
  });
}

/**
 * 依次尝试已校验的地址（IPv4 优先，见 orderAddresses）。
 *
 * 单地址时沿用原来的「整个 20 秒总预算」，多地址时才启用单次尝试预算与失败切换：
 * 这样「只有一个地址、对方慢慢滴流」仍然会等满总时限（由总 deadline 兜底），
 * 而「第一个地址是坏的 IPv6」不会再白等 20 秒。
 * 所有地址都失败时抛最后一个错误（保留原始错误文案，便于日志排查）。
 */
async function requestOnce(url, addresses, limit, binary = false, deadline = Date.now() + REQUEST_TIMEOUT_MS) {
  const list = (Array.isArray(addresses) ? addresses : [addresses]).filter(Boolean);
  if (!list.length) throw new Error(`没有可用地址：${url.hostname}`);
  let lastError = null;
  const attempts = Math.min(list.length, MAX_ADDRESS_ATTEMPTS);
  for (let i = 0; i < attempts; i += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 250) break;
    const budget = list.length === 1
      ? Math.min(REQUEST_TIMEOUT_MS, remaining)
      : Math.min(ATTEMPT_TIMEOUT_MS, remaining);
    const outcome = await attemptOnce(url, list[i], limit, binary, budget);
    if (outcome.ok) return outcome.result;
    lastError = outcome.error;
    if (!outcome.retryable) throw outcome.error;
    if (i < attempts - 1) {
      // 换地址重试：只换连接目标，Host/SNI/路径全部不变（同一个站点）。
      continue;
    }
  }
  if (lastError && attempts > 1) {
    lastError.message = `${lastError.message}（已尝试 ${attempts} 个地址）`;
  }
  throw lastError ?? new Error(`请求失败：${url.hostname}`);
}

const TEXT_CACHE = new Map();
const TEXT_CACHE_TTL_MS = 5 * 60e3;
const TEXT_CACHE_MAX = 8;

function cacheGet(key, cache) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > TEXT_CACHE_TTL_MS) { cache.delete(key); return null; }
  return hit.result;
}
function cacheSet(key, result, cache) {
  cache.set(key, { at: Date.now(), result });
  while (cache.size > TEXT_CACHE_MAX) cache.delete(cache.keys().next().value);
}

export async function safeFetch(urlString, maxChars = 50000) {
  return fetchText(urlString, maxChars, TEXT_CACHE);
}

async function fetchText(urlString, maxChars, cache, firstHop) {
  validateLimit(maxChars, 'maxChars');
  // 多字节页面按字节留够余量：默认 1MB，最多 4MB。
  const byteLimit = Math.min(4 * 1024 * 1024, Math.max(1024 * 1024, maxChars * 4));
  const MAX_REDIRECTS = 5;
  const cacheKey = String(urlString);
  const cached = cacheGet(cacheKey, cache);
  // A short preview must never masquerade as the whole article on a longer read.
  if (cached && (!cached.truncated || Array.from(cached.body).length >= maxChars)) {
    const body = Array.from(cached.body).slice(0, maxChars).join('');
    return { ...cached, body, truncated: Boolean(cached.truncated || body.length < cached.body.length), cached: true };
  }
  let { url, addresses } = firstHop ?? await validateFetchUrl(urlString);
  // Retries share a single transfer deadline, including later hops.
  const deadline = Date.now() + REQUEST_TIMEOUT_MS;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    let result = null;
    let lastError = null;
    for (let attempt = 0; attempt < MAX_TEXT_ATTEMPTS; attempt++) {
      try {
        if (deadline - Date.now() <= 250) throw new Error('请求超时');
        result = await requestOnce(url, addresses, byteLimit, false, deadline);
        break;
      } catch (error) {
        lastError = error;
        const retryable = /超时|中断|ECONN|socket|EPIPE/i.test(String(error?.message || ''));
        if (!retryable || deadline - Date.now() <= 250 || attempt >= MAX_TEXT_ATTEMPTS - 1) throw error;
      }
    }
    if (!result) throw lastError || new Error(`请求失败：${url.hostname}`);
    if (firstHop?.noRedirect && result.statusCode >= 300 && result.statusCode < 400) {
      throw new Error('搜索结果不跟随重定向');
    }
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url);
      // 搜索首跳的复核资格不能传递给跳转目标，包括重新跳回原站。
      if (firstHop && next.protocol !== 'https:') throw new Error('搜索重定向必须是 HTTPS');
      ({ url, addresses } = await validateFetchUrl(next.toString()));
      continue;
    }
    const decoded = decodeBody(result.buffer || Buffer.alloc(0), result.contentType);
    let body = decoded.text;
    const tooLong = Array.from(body).length > maxChars;
    if (tooLong) body = Array.from(body).slice(0, maxChars).join('');
    const out = {
      url: url.toString(),
      statusCode: result.statusCode,
      truncated: Boolean(result.truncated || tooLong),
      charset: decoded.charset,
      contentType: result.contentType || '',
      body,
    };
    if (out.statusCode >= 200 && out.statusCode < 300) cacheSet(cacheKey, out, cache);
    return out;
  }
  throw new Error('重定向次数过多，已停止');
}

/** 仅接受 DSH 支持的四种图片格式：PNG/JPEG/GIF/WebP。 */
export function looksLikeImageBuffer(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return true;
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true;
  return false;
}

// 仅限四个 QQ 图床首跳及指定的表情分发跳转。系统全给了代理占位地址时，用本机已有的 AliDNS 加密复查。
// 查询只含域名，禁止跳转，绝不连接占位地址或把 URL 交给解析器。
const QQ_CDN = new Set(['multimedia.nt.qq.com.cn', 'gchat.qpic.cn', 'gxh.vip.qq.com', 'p.qpic.cn']);
const CDN_DNS = '223.5.5.5';
const cdnLookups = new Map();
const cdnAnswers = new Map();
async function readCdnA(host, { answers = cdnAnswers, strict = false, resultPage = false } = {}) {
  const cached = !resultPage && answers.get(host);
  if (cached && cached.until > Date.now()) return cached.addresses;
  const target = new URL(`https://${CDN_DNS}/resolve?name=${host}&type=A`);
  // 同一个 3 秒窗口内最多三次，仅重试瞬时传输失败，不重试拒绝、无效回答或证书错误。
  let out;
  for (const budget of [850, 950, 1200]) {
    if (resultPage) requireLocalResolver();
    out = await attemptOnce(target, CDN_DNS, 16384, false, budget);
    if (out.ok || !out.retryable) break;
    const err = out.error;
    if (!['ECONNRESET', 'ETIMEDOUT', 'EPIPE'].includes(err?.code) &&
        !/^(请求超时|响应体读取中断)/.test(err?.message || '')) break;
  }
  const res = out.result;
  if (!out.ok || res.statusCode !== 200 || res.truncated) throw new Error('图床解析失败');
  const data = JSON.parse(res.buffer.toString('utf8'));
  // 搜索只使用 A 记录，允许同一回答中出现 CNAME，不追查别名，不接收混入其他记录的回答。
  if (strict && data.Answer?.some(row => ![1, 5].includes(row.type))) {
    throw new Error('搜索解析结果无效');
  }
  const a = data.Answer?.filter(row => row.type === 1);
  if (data.Status !== 0 || data.TC || data.Question?.name !== host + '.' ||
      data.Question.type !== 1 || !a?.length || a.some(row =>
        net.isIP(row.data) !== 4 || isPrivateIp(row.data) || (strict && /^192\.88\.99\./.test(row.data)) ||
        /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\./.test(row.data))) {
    throw new Error('图床解析结果无效');
  }
  const addresses = [...new Set(a.map(row => row.data))];
  if (resultPage) {
    requireLocalResolver();
    checkResultAnswer(host, data);
    return addresses;
  }
  // 按整条 CNAME/A 链最短 TTL，最多缓存一分钟，过期绝不沿用。
  const ttl = Math.min(60, ...data.Answer.map(row => Number.isInteger(row.TTL) ? row.TTL : 0));
  if (ttl > 0) answers.set(host, { addresses, until: Date.now() + ttl * 1000 });
  return addresses;
}

// 搜索入口独立于通用抓取与 QQ 取图。复核只收固定域名，不接触查询、请求正文和凭据。
const searchAnswers = new Map();
const searchLookups = new Map();
const searchTextCache = new Map();
async function resolveFixedSearchHost(host) {
  try {
    const addresses = await resolveSafeAddresses(host);
    if (addresses.some(ip => /^(?:192\.0\.2|192\.88\.99|198\.51\.100|203\.0\.113)\./.test(ip))) {
      throw new Error('搜索地址不可用');
    }
    return addresses;
  }
  catch (error) {
    if (error.code !== 'ERR_DNS_ALL_FAKE_IP' || !dns.getServers().includes(CDN_DNS)) throw error;
    if (!searchLookups.has(host)) {
      searchLookups.set(host, readCdnA(host, { answers: searchAnswers, strict: true })
        .finally(() => searchLookups.delete(host)));
    }
    // 调用方不应持有或改写短缓存中的地址数组。
    try { return [...await searchLookups.get(host)]; }
    catch {
      throw Object.assign(new Error('搜索加密解析未通过，已停止请求'), { code: 'ERR_SEARCH_RESOLUTION' });
    }
  }
}

/** 仅供内建搜索 API 使用。自定义端点沿用普通地址校验。 */
export async function resolveSearchAddresses(url) {
  if (String(url) !== 'https://api.deepseek.com/anthropic/v1') throw new Error('非内建搜索端点');
  return resolveFixedSearchHost('api.deepseek.com');
}

/** 只允许内建的 Bing 文字和图片搜索首跳，其他页面照常走 safeFetch。 */
export async function safeSearchFetch(urlString, maxChars = 50000) {
  validateLimit(maxChars, 'maxChars');
  const raw = String(urlString);
  const url = new URL(raw);
  // www 文字页仅接受内建的两种请求形状。后续跳转仍逐跳走普通检查。
  const text = 'https://www.bing.com/search?q=' + encodeURIComponent(url.searchParams.get('q') || '');
  if (/[\x00-\x1f\x7f#]/.test(raw) || !url.searchParams.get('q')?.trim() ||
      (raw !== text && raw !== text + '&format=rss' &&
       !['https://cn.bing.com/search', 'https://www.bing.com/images/search'].includes(raw.split('?')[0]))) {
    throw new Error('非内建搜索页面');
  }
  // 短缓存、合并在途请求与页面缓存前都要先核当前系统地址及解析器。
  const addresses = await resolveFixedSearchHost(url.hostname);
  return fetchText(raw, maxChars, searchTextCache, { url, addresses });
}

// 动态域名只来自同次 web_search 选中的公开结果。通用网页、固定搜索与取图不使用此入口。
function checkResultHost(host) {
  if (typeof host !== 'string' || host.length > 253 || net.isIP(host) ||
      !/^[a-z0-9.-]+$/.test(host) || !/\.[a-z]{2,63}$/.test(host) ||
      host.split('.').some(s => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)) ||
      /\.(?:localhost|local|localdomain|internal|intranet|private|corp|lan|home|localnet|arpa|onion|alt|test|invalid|example)$/.test(host) ||
      /(?:^|\.)example\.(?:com|org|net)$/.test(host)) {
    throw new Error('搜索结果域名不符合要求');
  }
}

function requireLocalResolver() {
  const servers = dns.getServers();
  if (!Array.isArray(servers) || !servers.includes(CDN_DNS)) throw new Error('本机未使用指定解析器');
}

// 只认可同一回答里从原主机连续指向最终 A 记录的链，不再解析别名。
function checkResultAnswer(host, data) {
  const fail = () => { throw new Error('搜索解析结果无效'); };
  if (data.TC !== false || !Array.isArray(data.Answer)) fail();
  for (const extra of [data.Authority, data.Additional]) {
    if (extra !== undefined && (!Array.isArray(extra) || extra.length)) fail();
  }
  const name = raw => {
    if (typeof raw !== 'string' || !/^[a-zA-Z0-9.-]+$/.test(raw)) fail();
    const h = raw.toLowerCase().replace(/\.$/, '');
    checkResultHost(h);
    return h;
  };
  const aliases = new Map();
  const owners = new Set();
  for (const row of data.Answer) {
    const owner = name(row.name);
    if (row.TTL !== undefined && (!Number.isSafeInteger(row.TTL) || row.TTL < 0)) fail();
    if (row.type === 1) owners.add(owner);
    else if (row.type === 5 && !aliases.has(owner)) aliases.set(owner, name(row.data));
    else fail();
  }
  if (owners.size !== 1) fail();
  let end = host;
  while (aliases.has(end)) {
    if (owners.has(end)) fail();
    const target = aliases.get(end);
    aliases.delete(end);
    end = target;
  }
  if (aliases.size || !owners.has(end)) fail();
}

function publicResultAddress(address, family) {
  if (isPrivateIp(address)) return false;
  if (family === 4) return !/^(?:192\.0\.2|192\.88\.99|198\.51\.100|203\.0\.113)\./.test(address);
  // 仅接受原生全球单播，另排除特殊用途、文档及过渡前缀。
  const ip = new URL('http://[' + address + ']/').hostname.slice(1, -1);
  return /^[23][0-9a-f]{3}:/.test(ip) &&
    !/^(?:2001:(?:[0-9a-f]{0,2}|1[0-9a-f]{2}):|2002:|3fff:(?:[0-9a-f]{0,3}):|2620:4f:8000:)/.test(ip);
}

async function resolveResultAddresses(host) {
  // 绝对域名，不拼接本机搜索后缀。只有完整、全为代理占位的系统回答才有复核资格。
  const rows = await lookupAll(host + '.');
  if (!Array.isArray(rows) || !rows.length) throw new Error('搜索结果缺少地址');
  let placeholders = 0;
  for (const row of rows) {
    if (!row || ![4, 6].includes(row.family) || net.isIP(row.address) !== row.family) {
      throw new Error('搜索结果地址无效');
    }
    if (row.family === 4 && /^198\.1[89]\./.test(row.address)) placeholders++;
    else if (!publicResultAddress(row.address, row.family)) throw new Error('搜索结果地址不可用');
  }
  if (!placeholders) return orderAddresses(rows);
  if (placeholders !== rows.length) throw new Error('搜索结果地址混杂');
  try {
    return await readCdnA(host, { answers: null, strict: true, resultPage: true });
  } catch {
    throw new Error('搜索结果加密解析未通过');
  }
}

/** 只供内建 web_search 当次新结果首跳。调用方核实来源。禁止共享正文与解析缓存。 */
export async function safeSearchResultFetch(urlString, maxChars = 500000) {
  validateLimit(maxChars, 'maxChars');
  if (typeof urlString !== 'string' || /[\x00-\x20\x7f\\#]|%(?![a-f\d]{2})/i.test(urlString)) {
    throw new Error('搜索结果 URL 无效');
  }
  const url = new URL(urlString);
  if (url.href !== urlString || url.protocol !== 'https:' || url.port || url.username || url.password) {
    throw new Error('只允许规范的 HTTPS 搜索结果');
  }
  checkResultHost(url.hostname);
  const addresses = await resolveResultAddresses(url.hostname);
  return fetchText(urlString, maxChars, new Map(), { url, addresses, noRedirect: true });
}

async function validateImageUrl(raw, from = null) {
  try { return await validateFetchUrl(raw); }
  catch (error) {
    if (error.code !== 'ERR_DNS_ALL_FAKE_IP') throw error;
    const url = new URL(String(raw).trim());
    const host = url.hostname;
    const expected = from
      ? from.origin === 'https://gxh.vip.qq.com' && host === 'p.qpic.cn'
      : QQ_CDN.has(host);
    if (!expected || url.port || url.username || url.password ||
        (url.protocol !== 'https:' && !(url.protocol === 'http:' && host === 'gchat.qpic.cn')) ||
        !dns.getServers().includes(CDN_DNS)) throw error;
    url.protocol = 'https:';
    // 合并在途请求。每次先检查系统结果和解析器，只有满足条件才能使用短缓存。
    if (!cdnLookups.has(host)) {
      cdnLookups.set(host, readCdnA(host).finally(() => cdnLookups.delete(host)));
    }
    try { return { url, addresses: await cdnLookups.get(host) }; }
    catch { throw new Error('图床加密解析未通过，已停止取图'); }
  }
}

/** 抓取图片字节并返回 Buffer（带 SSRF 防护，且校验确实为图片）。 */
export async function safeFetchBuffer(urlString, maxBytes = 8 * 1024 * 1024) {
  validateLimit(maxBytes, 'maxBytes');
  const MAX_REDIRECTS = 5;
  let { url, addresses } = await validateImageUrl(urlString);
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const result = await requestOnce(url, addresses, maxBytes, true);
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      ({ url, addresses } = await validateImageUrl(next, url));
      continue;
    }
    if (result.statusCode < 200 || result.statusCode >= 300) {
      throw Object.assign(new Error(`图片抓取失败：HTTP ${result.statusCode}`), { statusCode: result.statusCode });
    }
    if (result.truncated) {
      throw new Error(`图片超过大小限制（${maxBytes} 字节）`);
    }
    if (!looksLikeImageBuffer(result.buffer)) {
      throw new Error(`抓取内容不是有效图片（PNG/JPEG/GIF/WebP）`);
    }
    return { url: url.toString(), statusCode: result.statusCode, buffer: result.buffer };
  }
  throw new Error('重定向次数过多，已停止');
}
