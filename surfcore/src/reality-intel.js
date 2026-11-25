// 现实情报（reality-intel）：只负责「取数 + 拼一句人话」，不决定什么时候说。
//
// 设计原则（开发原则第五节）：
//   - 不写死「说什么」——只给数据源和拼装规则，什么时候用、怎么用由桥接/她决定
//   - 每个源独立失败：一个挂了不影响其他
//   - 缓存 TTL 分开配：天气 30min、空气 60min、天文 6h、历史今天 24h
//   - 整体可关：cfg.realityIntel.enabled === false 时所有函数返回空
//
// 数据源全部免费、无需 API key（NASA 用 DEMO_KEY，可换成正式 key）。

import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_LOCATION = { lat: 31.23, lon: 121.47, name: '上海', timezone: 'Asia/Shanghai' }; // 可被 cfg.realityIntel.location 覆盖（含 timezone）
const CACHE_TTL = {
  weather: 30 * 60 * 1000,
  air: 60 * 60 * 1000,
  sun: 6 * 60 * 60 * 1000,
  iss: 5 * 60 * 1000,
  quake: 30 * 60 * 1000,
  onthisday: 24 * 60 * 60 * 1000,
  apod: 24 * 60 * 60 * 1000,
};

function ttlCache(file) {
  let disk = null;
  try { disk = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  return {
    get(key, ttl) {
      const v = disk && disk[key];
      if (v && Date.now() - (v.at || 0) < ttl) return v.data;
      return null;
    },
    set(key, data) {
      disk = disk || {};
      disk[key] = { at: Date.now(), data };
      try { fs.writeFileSync(file, JSON.stringify(disk)); } catch {}
    },
    save() { try { fs.writeFileSync(file, JSON.stringify(disk || {})); } catch {} },
  };
}

async function fetchJson(url, timeoutMs = 8000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'character-reality/1.0' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function fetchText(url, timeoutMs = 8000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'character-reality/1.0' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

function createRealityIntel({ cfg = {}, stateDir } = {}) {
  const enabled = cfg?.realityIntel?.enabled !== false;
  const loc = { ...DEFAULT_LOCATION, ...(cfg?.realityIntel?.location || {}) };
  const cacheFile = path.join(stateDir || '.', 'reality-cache.json');
  const cache = ttlCache(cacheFile);

  async function source(name, fn) {
    if (!enabled) return null;
    try {
      return await fn();
    } catch (e) {
      return { error: String(e && e.message ? e.message : e).slice(0, 100) };
    }
  }

  // 天气：wttr.in 文本（免费、无需 key、国内直连）
  async function weather() {
    const hit = cache.get('weather', CACHE_TTL.weather);
    if (hit) return hit;
    const txt = (await fetchText(`https://wttr.in/${encodeURIComponent(loc.name)}?format=%C+%t+%w+%h&lang=zh`)).trim();
    // 格式：Sunny +10°C ↘15km/h 51%
    const data = { raw: txt, city: loc.name };
    cache.set('weather', data);
    return data;
  }

  // 空气质量：Open-Meteo（免费无 key）
  async function air() {
    const hit = cache.get('air', CACHE_TTL.air);
    if (hit) return hit;
    const d = await fetchJson(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${loc.lat}&longitude=${loc.lon}&current=pm2_5,pm10,us_aqi`);
    const c = d.current || {};
    const data = { pm25: c.pm2_5, pm10: c.pm10, aqi: c.us_aqi };
    cache.set('air', data);
    return data;
  }

  // 日出日落（免费无 key）
  async function sun() {
    const day = new Date().toISOString().slice(0, 10);
    const hit = cache.get('sun:' + day, CACHE_TTL.sun);
    if (hit) return hit;
    const d = await fetchJson(`https://api.sunrise-sunset.org/json?lat=${loc.lat}&lng=${loc.lon}&formatted=0`);
    const r = d.results || {};
    const data = { sunrise: r.sunrise, sunset: r.sunset, dayLength: r.day_length };
    cache.set('sun:' + day, data);
    return data;
  }

  // ISS 位置（免费无 key）
  async function iss() {
    const hit = cache.get('iss', CACHE_TTL.iss);
    if (hit) return hit;
    const d = await fetchJson('https://api.wheretheiss.at/v1/satellites/25544');
    const data = { lat: d.latitude, lon: d.longitude, altKm: d.altitude, fetchedAt: Date.now() };
    cache.set('iss', data);
    return data;
  }

  // 地震：USGS 过去 24h M4.5+（免费无 key）
  async function quake() {
    const hit = cache.get('quake', CACHE_TTL.quake);
    if (hit) return hit;
    const d = await fetchJson('https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_day.geojson');
    // 2026-11-18（review-reality-hardcode P2）：USGS feed 按时间倒序，不是按震级——要自己排
    const list = (d.features || [])
      .map((f) => ({ mag: f.properties?.mag, place: f.properties?.place }))
      .filter((x) => x.mag != null)
      .sort((a, b) => b.mag - a.mag)
      .slice(0, 5);
    const data = { count: (d.features || []).length, top: list };
    cache.set('quake', data);
    return data;
  }

  // 历史上的今天：Wikipedia（免费无 key）
  async function onthisday() {
    const day = new Date().toISOString().slice(0, 10);
    const hit = cache.get('onthisday:' + day, CACHE_TTL.onthisday);
    if (hit) return hit;
    const now = new Date();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const d = await fetchJson(`https://en.wikipedia.org/api/rest_v1/feed/onthisday/events/${mm}/${dd}`);
    const picks = (d.events || []).filter((e) => e && e.year >= 1900 && e.text).slice(0, 3).map((e) => ({ year: e.year, text: String(e.text) }));
    const data = { date: `${mm}-${dd}`, events: picks };
    cache.set('onthisday:' + day, data);
    return data;
  }

  // NASA APOD（DEMO_KEY 可用，正式 key 可配）
  async function apod() {
    const hit = cache.get('apod', CACHE_TTL.apod);
    if (hit) return hit;
    const key = cfg?.realityIntel?.nasaKey || 'DEMO_KEY';
    const d = await fetchJson(`https://api.nasa.gov/planetary/apod?api_key=${encodeURIComponent(key)}`);
    const data = { title: d.title, date: d.date, explanation: (d.explanation || '').slice(0, 300), mediaType: d.media_type, url: d.url };
    cache.set('apod', data);
    return data;
  }

  // 全量拉取（并发，单源失败不影响）
  async function getAll() {
    const [w, a, s, i, q, o, p] = await Promise.all([
      source('weather', weather), source('air', air), source('sun', sun),
      source('iss', iss), source('quake', quake), source('onthisday', onthisday), source('apod', apod),
    ]);
    return { weather: w, air: a, sun: s, iss: i, quake: q, onthisday: o, apod: p, city: loc.name, at: Date.now() };
  }

  // 拼一句人话（给提示词注入用；拿不到就返回空）
  function toLine(data) {
    if (!data) return '';
    const parts = [];
    if (data.weather && !data.weather.error && data.weather.raw) parts.push(`天气：${data.weather.raw}`);
    if (data.air && !data.air.error && data.air.pm25 != null) parts.push(`PM2.5 ${Math.round(data.air.pm25)}`);
    if (data.sun && !data.sun.error && data.sun.sunrise) {
      const fmt = (iso) => new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', timeZone: loc.timezone || 'Asia/Shanghai' });
      parts.push(`日出 ${fmt(data.sun.sunrise)} / 日落 ${fmt(data.sun.sunset)}`);
    }
    // 2026-11-18（review-reality-hardcode P1-5）：ISS 5 分钟就飞 2300km，超过 10 分钟的数据不配叫「现在」
    if (data.iss && !data.iss.error && Number.isFinite(data.iss.lat) && data.iss.fetchedAt && Date.now() - data.iss.fetchedAt < 10 * 60000) {
      parts.push(`ISS 现在 ${data.iss.lat > 0 ? '北纬' : '南纬'}${Math.abs(data.iss.lat).toFixed(0)}°`);
    }
    if (data.quake && !data.quake.error && data.quake.count > 0 && data.quake.top?.[0]) {
      const t = data.quake.top[0];
      parts.push(`过去24h M4.5+ 地震 ${data.quake.count} 次，最大在 ${t.place}（M${t.mag}）`);
    }
    if (data.onthisday && !data.onthisday.error && data.onthisday.events?.length) {
      const e = data.onthisday.events[0];
      parts.push(`历史上的今天：${e.year} 年，${e.text.slice(0, 60)}`);
    }
    // 2026-11-18（review-reality-regression P2）：DEMO_KEY 有时返回 title="NASA Science"（默认值），
    // 那不是天文图标题。取不到真标题就用说明的第一句。
    if (data.apod && !data.apod.error) {
      const t = data.apod.title && data.apod.title !== 'NASA Science' ? data.apod.title : '';
      const d = String(data.apod.explanation || '').split(/[.。]/)[0].slice(0, 60);
      const pick = t || d;
      if (pick) parts.push(`今日天文图：${pick}`);
    }
    if (!parts.length) return '';
    return `【现实情报·${data.city || ''}】\n${parts.map((x) => '- ' + x).join('\n')}`;
  }

  const api = { enabled, lastData: null, getAll, toLine, weather, air, sun, iss, quake, onthisday, apod, cache };
  return api;
}

export { createRealityIntel, DEFAULT_LOCATION };
