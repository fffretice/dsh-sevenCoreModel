/**
 * 候选池每日自动分诊调度器（2026-12-01，P2 接线）
 *
 * 职责只有「什么时候跑、跑几次、失败重试、状态落盘/日志」，真正分诊由注入的 runTriage() 执行
 * （bridge 里接 runPendingRulesTriage；测试里接 mock）。
 *
 * 规则（lead 2026-12-01）：
 *   · 换代完成后（04:00 起，默认 04:05 窗口）异步跑一轮，--limit 40；
 *   · 开关 pendingTriage.autoEnabled（默认 true）/ killSwitch（true 或 {global:true}）；
 *   · 每天一次；失败静默重试 ≤1（默认 1 次，退避 3 分钟）；
 *   · 成功后由 runTriage 自己写 state/pending-triage.json；本模块只留调度账本
 *     state/pending-triage-auto.json（day/status/attempts/counts/lastError），并打一行日志；
 *   · 进程重启后：当天 done 不重跑；running 超过 30 分钟视为僵尸、允许重跑；
 *   · 异步执行、不 await 主链路、失败只写日志（不给她/管理员发消息）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const PENDING_TRIAGE_AUTO_DEFAULTS = Object.freeze({
  autoEnabled: true,
  killSwitch: false,
  hour: 4,
  minute: 5,
  maxItems: 40,
  days: 7,
  retryLimit: 1,
  retryDelayMs: 3 * 60 * 1000,
  concurrency: 4,
  batchSize: 8,
});

const STATE_FILE = 'pending-triage-auto.json';
const STALE_RUNNING_MS = 30 * 60 * 1000;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function normalizePendingTriageConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const ks = src.killSwitch;
  const killSwitch = ks === true || Boolean(ks && typeof ks === 'object' && ks.global === true);
  return {
    autoEnabled: src.autoEnabled !== false,
    killSwitch,
    hour: clampInt(src.hour, PENDING_TRIAGE_AUTO_DEFAULTS.hour, 0, 23),
    minute: clampInt(src.minute, PENDING_TRIAGE_AUTO_DEFAULTS.minute, 0, 59),
    maxItems: clampInt(src.maxItems, PENDING_TRIAGE_AUTO_DEFAULTS.maxItems, 1, 200),
    days: clampInt(src.days, PENDING_TRIAGE_AUTO_DEFAULTS.days, 1, 30),
    retryLimit: clampInt(src.retryLimit, PENDING_TRIAGE_AUTO_DEFAULTS.retryLimit, 0, 2),
    retryDelayMs: clampInt(src.retryDelayMs, PENDING_TRIAGE_AUTO_DEFAULTS.retryDelayMs, 1000, 3600000),
    concurrency: clampInt(src.concurrency, PENDING_TRIAGE_AUTO_DEFAULTS.concurrency, 1, 8),
    batchSize: clampInt(src.batchSize, PENDING_TRIAGE_AUTO_DEFAULTS.batchSize, 1, 20),
  };
}

export function triageDayKey(at = Date.now()) {
  const d = new Date(Number(at) || 0);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function isPendingTriageDue(cfg, at = Date.now()) {
  const d = new Date(Number(at) || 0);
  const hm = d.getHours() * 60 + d.getMinutes();
  return hm >= cfg.hour * 60 + cfg.minute;
}

function writeJsonAtomic(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

/**
 * @param {object} deps
 * @param {string} deps.stateDir
 * @param {(line:string)=>void} [deps.log]
 * @param {(args:{cfg:object, day:string, at:number, attempt:number})=>Promise<any>} deps.runTriage
 * @param {()=>object} [deps.loadConfig]  返回完整 config（读 pendingTriage / 每次热读）
 * @param {()=>number} [deps.now]
 * @param {Function} [deps.setTimeoutImpl] 测试可注入；默认 setTimeout（unref）
 */
export function createPendingTriageScheduler({
  stateDir,
  log = () => {},
  runTriage,
  loadConfig = () => ({}),
  now = () => Date.now(),
  setTimeoutImpl = null,
} = {}) {
  if (!stateDir) throw new Error('stateDir required');
  if (typeof runTriage !== 'function') throw new Error('runTriage required');
  const file = path.join(stateDir, STATE_FILE);
  const useTimer = setTimeoutImpl || ((fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; });
  let running = false;
  let current = null;

  const configNow = () => {
    let raw = {};
    try { raw = loadConfig()?.pendingTriage || {}; } catch { raw = {}; }
    return normalizePendingTriageConfig(raw);
  };
  const readState = () => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { return {}; }
  };
  const saveState = (o) => {
    try { writeJsonAtomic(file, o); } catch (e) { log(`[分诊] 调度账本写入失败：${String(e?.message ?? e).slice(0, 120)}`); }
  };
  const sleep = (ms) => new Promise((resolve) => { try { useTimer(resolve, ms); } catch { resolve(); } });

  async function attemptLoop({ cfg, day, startAttempts, reason = 'daily' }) {
    let attempts = startAttempts;
    let lastError = '';
    for (let i = 0; i <= cfg.retryLimit; i += 1) {
      attempts += 1;
      saveState({ version: 1, day, status: 'running', attempts, lastAt: now(), lastError, reason });
      try {
        const result = await runTriage({ cfg, day, at: now(), attempt: attempts });
        const report = result?.report && typeof result.report === 'object' ? result.report : (result || {});
        const counts = report.counts && typeof report.counts === 'object' ? report.counts : {};
        const written = report.written && typeof report.written === 'object' ? report.written : {};
        saveState({
          version: 1, day, status: 'done', attempts, lastAt: now(), lastError: '',
          counts, written, deleted: Number(report.deleted) || 0, keptForHer: Number(report.keptForHer) || 0,
          tokens: Number(report.tokens) || 0, costCny: Number(report.costCny) || 0, durationMs: Number(report.durationMs) || 0,
          reason,
        });
        log(`[分诊] 每日自动：hard ${Number(counts.hard_rule) || 0} / culture ${Number(counts.culture) || 0} / lessons ${Number(counts.hypothesis) || 0} / 留池 ${Number(counts.needs_her_input) || 0} / 删除 ${Number(report.deleted) || 0} · tokens ${Number(report.tokens) || 0} · 约¥${(Number(report.costCny) || 0).toFixed(3)} · ${((Number(report.durationMs) || 0) / 1000).toFixed(1)}s`);
        return { ok: true, ...report };
      } catch (e) {
        lastError = String(e?.message ?? e).slice(0, 160);
        log(`[分诊] 自动分诊失败（第 ${attempts} 次）：${lastError}`);
        if (i < cfg.retryLimit) await sleep(cfg.retryDelayMs);
      }
    }
    saveState({ version: 1, day, status: 'failed', attempts, lastAt: now(), lastError, reason });
    return { ok: false, error: lastError };
  }

  /**
   * 到点就跑一轮；返回 {started, done?}。done 是 Promise（测试/运维可等；bridge 忽略）。
   * manual=true 时忽略时间窗与 autoEnabled（手动补跑用），仍受 killSwitch 约束。
   */
  function maybeRunDaily({ manual = false, reason = 'daily' } = {}) {
    try {
      const cfg = configNow();
      if (cfg.killSwitch) return { started: false, skipped: 'killSwitch' };
      if (!cfg.autoEnabled && !manual) return { started: false, skipped: 'autoDisabled' };
      const at = now();
      if (!manual && !isPendingTriageDue(cfg, at)) return { started: false, skipped: 'notDue' };
      if (running) return { started: false, skipped: 'running' };
      const day = triageDayKey(at);
      const rec = readState();
      const sameDay = String(rec?.day || '') === day;
      if (sameDay && rec.status === 'done') return { started: false, skipped: 'doneToday', day, attempts: Number(rec.attempts) || 0 };
      if (sameDay && rec.status === 'running' && at - Number(rec.lastAt || 0) < STALE_RUNNING_MS) {
        return { started: false, skipped: 'runningFresh', day };
      }
      const attemptsSoFar = sameDay ? Number(rec.attempts) || 0 : 0;
      if (!manual && attemptsSoFar > cfg.retryLimit) return { started: false, skipped: 'retryLimit', day, attempts: attemptsSoFar };
      running = true;
      current = attemptLoop({ cfg, day, startAttempts: attemptsSoFar, reason })
        .catch((e) => ({ ok: false, error: String(e?.message ?? e) }))
        .finally(() => { running = false; current = null; });
      return { started: true, day, attempt: attemptsSoFar + 1, done: current };
    } catch (e) {
      log(`[分诊] 调度检查失败：${String(e?.message ?? e).slice(0, 120)}`);
      return { started: false, skipped: 'error', error: String(e?.message ?? e) };
    }
  }

  return {
    file,
    state: readState,
    config: configNow,
    maybeRunDaily,
    waitForIdle: () => current || Promise.resolve(null),
  };
}
