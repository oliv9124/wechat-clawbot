import fs from 'node:fs';
import path from 'node:path';
import { bjWhen, writeStateAt } from '../routine/delivery.js';

export const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60 * 1000;
export const BRAIN_FAILOVER_PRIORITY = Object.freeze(['codex', 'agy', 'claude', 'gemini']);

export const FAILOVER_BRAIN_NAMES = Object.freeze({
  agy: 'Antigravity',
  codex: 'Codex',
  claude: 'Claude',
  gemini: 'Gemini',
});

const QUOTA_ERROR_PATTERN =
  /RESOURCE_EXHAUSTED|Individual quota reached|quota reached|exhausted your capacity|quota will reset after|usage[ _-]?limit|hit your (?:usage )?limit|rate[ _-]?limit|too many requests|credit balance is too low|\b429\b/i;

export function normalizeBrainId(brainId) {
  return String(brainId || '').trim().toLowerCase();
}

export function normalizeTimestampMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
}

function windowUsedPct(win) {
  if (!win || typeof win !== 'object') return 0;
  return Math.round(Number(win.used_percent ?? win.usedPercent) || 0);
}

function windowResetsMs(win) {
  if (!win || typeof win !== 'object') return null;
  return normalizeTimestampMs(win.resets_at ?? win.resetsAt);
}

function readQuotaStateRaw(brainId, botRoot = process.cwd()) {
  const id = normalizeBrainId(brainId);
  if (!id) return {};
  const filePath = path.join(botRoot, 'data', 'state', `${id}_quota.json`);
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function parseQuotaResetMs(text, now = Date.now()) {
  const s = String(text || '');
  if (!s) return null;

  const relRe =
    /(?:Resets?\s+in|reset\s+after|retry\s+(?:in|after)|try\s+again\s+in)\s*(?:(\d+)\s*h(?:ours?)?)?\s*(?:(\d+)\s*m(?:in(?:ute)?s?)?)?\s*(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?/i;
  const relMatch = s.match(relRe);
  if (relMatch && (relMatch[1] || relMatch[2] || relMatch[3])) {
    const hours = Number(relMatch[1]) || 0;
    const mins = Number(relMatch[2]) || 0;
    const secs = Number(relMatch[3]) || 0;
    const deltaMs = (hours * 3600 + mins * 60 + secs) * 1000;
    if (deltaMs > 0) return now + deltaMs;
  }

  const isoMatch = s.match(/(?:resets?\s+(?:at|on)|until)\s+(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/i);
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1]);
    if (Number.isFinite(parsed) && parsed > now) return parsed;
  }

  return null;
}

export function classifyQuotaError(err, fallbackBrainId = '', now = Date.now()) {
  if (!err) return null;
  const failure = String(err.agentFailure || '').trim().toLowerCase();
  if (failure === 'auth' || failure === 'model' || failure === 'timeout') {
    return null;
  }

  const msg = String(err.message || '');
  const explicitQuota = failure === 'quota' || failure === 'agy_quota';
  if (!explicitQuota && !QUOTA_ERROR_PATTERN.test(msg)) {
    return null;
  }

  const brain = normalizeBrainId(err.brain || (failure === 'agy_quota' ? 'agy' : fallbackBrainId));
  const resetsAt =
    normalizeTimestampMs(
      err.agyQuota?.resetsAt ??
      err.agyQuota?.resets_at ??
      err.quota?.resetsAt ??
      err.quota?.resets_at
    ) ?? parseQuotaResetMs(msg, now);

  return {
    isQuota: true,
    brain,
    resetsAt,
    message: msg.slice(0, 240),
  };
}

export function getBrainQuotaState(
  brainId,
  botRoot = process.cwd(),
  now = Date.now(),
  cooldownMs = DEFAULT_QUOTA_COOLDOWN_MS
) {
  const id = normalizeBrainId(brainId);
  const raw = readQuotaStateRaw(id, botRoot);
  const hitAt = normalizeTimestampMs(raw.hit_at);
  const rawResetsAt = normalizeTimestampMs(raw.resets_at);

  let codexWindowResetsAt = null;
  if (id === 'codex') {
    const activeWindowResets = [raw.secondary, raw.primary]
      .filter((w) => w && windowUsedPct(w) >= 100)
      .map((w) => windowResetsMs(w))
      .filter((ms) => ms !== null && ms > now);
    if (activeWindowResets.length > 0) {
      codexWindowResetsAt = Math.max(...activeWindowResets);
    }
  }

  const futureResets = [rawResetsAt, codexWindowResetsAt].filter((ms) => ms !== null && ms > now);
  const resetsAt = futureResets.length > 0 ? Math.max(...futureResets) : rawResetsAt;

  let blocked = false;
  let untilMs = null;
  let hasExactReset = false;

  if (resetsAt !== null && resetsAt > now) {
    blocked = true;
    untilMs = resetsAt;
    hasExactReset = true;
  } else if (!resetsAt && hitAt !== null && now - hitAt < cooldownMs) {
    blocked = true;
    untilMs = hitAt + cooldownMs;
    hasExactReset = false;
  }

  const hitToken = blocked ? (hitAt || resetsAt || untilMs) : null;
  const notifiedHitAt = normalizeTimestampMs(raw.notified_hit_at);
  const alreadyNotified = Boolean(blocked && hitToken && notifiedHitAt === hitToken);
  const message = typeof raw.message === 'string' && raw.message
    ? raw.message
    : (typeof raw.detail === 'string' ? raw.detail : '');

  return {
    brainId: id,
    blocked,
    hitAt,
    resetsAt,
    untilMs,
    hasExactReset,
    hitToken,
    notifiedHitAt,
    alreadyNotified,
    message,
    raw,
  };
}

export function isBrainQuotaBlocked(
  brainId,
  botRoot = process.cwd(),
  now = Date.now(),
  cooldownMs = DEFAULT_QUOTA_COOLDOWN_MS
) {
  return getBrainQuotaState(brainId, botRoot, now, cooldownMs).blocked;
}

export function recordBrainQuotaHit(
  brainId,
  { hitAt = null, resetsAt = null, message = '' } = {},
  botRoot = process.cwd(),
  now = undefined
) {
  const id = normalizeBrainId(brainId);
  if (!id) return null;
  const effectiveNow =
    now !== undefined && now !== null
      ? (normalizeTimestampMs(now) ?? Date.now())
      : (normalizeTimestampMs(hitAt) ?? Date.now());
  const prev = readQuotaStateRaw(id, botRoot);
  const prevState = getBrainQuotaState(id, botRoot, effectiveNow);
  const prevHitAt = normalizeTimestampMs(prev.hit_at);
  const prevResetsAt = normalizeTimestampMs(prev.resets_at);
  const existingNotified = normalizeTimestampMs(prev.notified_hit_at);
  const reuseRecentAdapterHit =
    hitAt === null &&
    prevHitAt !== null &&
    existingNotified !== prevHitAt &&
    Math.abs(effectiveNow - prevHitAt) < 5000;

  const candidateHitAt = normalizeTimestampMs(hitAt) ?? (reuseRecentAdapterHit ? prevHitAt : effectiveNow);
  const parsedReset = normalizeTimestampMs(resetsAt) ?? parseQuotaResetMs(message, candidateHitAt);
  const effectiveResetsAt =
    parsedReset ?? (prevResetsAt !== null && prevResetsAt > effectiveNow ? prevResetsAt : null);
  const effectiveHitAt =
    parsedReset === null && prevState.blocked === true && prevHitAt !== null
      ? prevHitAt
      : candidateHitAt;

  const cleanMsg = String(message || prev.message || '').trim().slice(0, 240);
  const patch = {
    hit_at: effectiveHitAt,
    resets_at: effectiveResetsAt,
    ...(cleanMsg ? { message: cleanMsg } : {}),
  };
  writeStateAt(`${id}_quota`, patch, botRoot);
  return getBrainQuotaState(id, botRoot, effectiveNow);
}

export function clearBrainQuotaHit(brainId, botRoot = process.cwd(), now = Date.now()) {
  const id = normalizeBrainId(brainId);
  if (!id) return false;
  const filePath = path.join(botRoot, 'data', 'state', `${id}_quota.json`);
  if (!fs.existsSync(filePath)) return false;

  const raw = readQuotaStateRaw(id, botRoot);
  const hasRuntimeHit =
    raw.hit_at != null ||
    raw.resets_at != null ||
    raw.notified_hit_at != null ||
    Boolean(raw.message);

  let patchCodexWindows = null;
  if (id === 'codex') {
    const updatedRecently = Number.isFinite(Number(raw.at)) && Math.abs(now - Number(raw.at)) < 100;
    if (!updatedRecently) {
      const pExhausted = raw.primary && windowUsedPct(raw.primary) >= 100 && (windowResetsMs(raw.primary) || 0) > now;
      const sExhausted = raw.secondary && windowUsedPct(raw.secondary) >= 100 && (windowResetsMs(raw.secondary) || 0) > now;
      if (pExhausted || sExhausted) {
        patchCodexWindows = {
          ...(pExhausted ? { primary: { ...raw.primary, used_percent: 0, usedPercent: 0 } } : {}),
          ...(sExhausted ? { secondary: { ...raw.secondary, used_percent: 0, usedPercent: 0 } } : {}),
        };
      }
    }
  }

  if (!hasRuntimeHit && !patchCodexWindows) {
    return false;
  }

  const patch = {
    hit_at: null,
    resets_at: null,
    message: null,
    notified_hit_at: null,
    ...(raw.detail !== undefined ? { detail: null } : {}),
    ...(patchCodexWindows || {}),
  };
  writeStateAt(`${id}_quota`, patch, botRoot);
  return true;
}

export function consumeFailoverNoticeToken(brainId, botRoot = process.cwd(), now = Date.now()) {
  const st = getBrainQuotaState(brainId, botRoot, now);
  const token = st.hitToken || st.hitAt || st.resetsAt || now;
  if (st.notifiedHitAt !== null && st.notifiedHitAt === token) {
    return { shouldNotify: false, state: st };
  }
  if (st.brainId) {
    writeStateAt(`${st.brainId}_quota`, { notified_hit_at: token }, botRoot);
  }
  return {
    shouldNotify: true,
    state: {
      ...st,
      notifiedHitAt: token,
      alreadyNotified: true,
    },
  };
}

export function formatRecoveryClock(targetMs, now = Date.now()) {
  const ms = normalizeTimestampMs(targetMs);
  if (!ms) return '';
  const bjTarget = new Date(ms + 8 * 3600_000);
  const bjNow = new Date(now + 8 * 3600_000);
  const hm = `${String(bjTarget.getUTCHours()).padStart(2, '0')}:${String(bjTarget.getUTCMinutes()).padStart(2, '0')}`;
  const days = Math.round(
    (Date.UTC(bjTarget.getUTCFullYear(), bjTarget.getUTCMonth(), bjTarget.getUTCDate()) -
      Date.UTC(bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate())) /
      86400_000
  );
  if (days <= 0) return hm;
  if (days === 1) return `明天 ${hm}`;
  return `${bjTarget.getUTCMonth() + 1}月${bjTarget.getUTCDate()}日 ${hm}`;
}

export function formatFailoverNotice({
  fromBrain,
  toBrain,
  resetsAt = null,
  untilMs = null,
  now = Date.now(),
} = {}) {
  const fromKey = normalizeBrainId(fromBrain);
  const toKey = normalizeBrainId(toBrain);
  const fromName = FAILOVER_BRAIN_NAMES[fromKey] || fromBrain || '原大脑';
  const toName = FAILOVER_BRAIN_NAMES[toKey] || toBrain || '备用大脑';
  const targetMs =
    (normalizeTimestampMs(resetsAt) && normalizeTimestampMs(resetsAt) > now
      ? normalizeTimestampMs(resetsAt)
      : normalizeTimestampMs(untilMs));
  const clock = targetMs && targetMs > now ? formatRecoveryClock(targetMs, now) : '';
  const recoveryPart = clock ? `，预计 ${clock} 自动切回` : '，额度恢复后自动切回';
  return `（注：${fromName} 额度冷却中，已自动切至 ${toName} 处理${recoveryPart}）`;
}

export function formatBrainHealthNote(brainId, botRoot = process.cwd(), now = Date.now()) {
  const st = getBrainQuotaState(brainId, botRoot, now);
  if (st.blocked) {
    const targetMs = st.resetsAt && st.resetsAt > now ? st.resetsAt : st.untilMs;
    const whenText = targetMs ? bjWhen(targetMs / 1000) : '';
    const probeSuffix = !st.hasExactReset && targetMs ? '，15分钟探测' : '';
    return `状态：额度冷却中${whenText ? `，预计${whenText} 恢复` : ''}${probeSuffix}`;
  }
  if (st.brainId === 'codex') {
    const week = st.raw?.secondary;
    const pct = windowUsedPct(week);
    const resetMs = windowResetsMs(week);
    if (week && pct > 0 && pct < 100 && resetMs && resetMs > now) {
      return `状态：正常，本周已用 ${pct}%`;
    }
  }
  return '状态：正常';
}

function normalizeAllowedBrainsInput(allowedBrains, fallbackDefault = 'agy') {
  const rawList = Array.isArray(allowedBrains)
    ? allowedBrains
    : (typeof allowedBrains === 'string' ? allowedBrains.split(',') : []);
  const out = [];
  for (const item of rawList) {
    const id = normalizeBrainId(item);
    if (id && !out.includes(id)) out.push(id);
  }
  if (out.length === 0) {
    out.push(normalizeBrainId(fallbackDefault) || 'agy');
  }
  return out;
}

export function selectCandidateBrains({
  preferredBrain,
  defaultBrain = 'agy',
  allowedBrains = [],
  botRoot = process.cwd(),
  now = Date.now(),
  cooldownMs = DEFAULT_QUOTA_COOLDOWN_MS,
} = {}) {
  const def = normalizeBrainId(defaultBrain) || 'agy';
  const allowedList = normalizeAllowedBrainsInput(allowedBrains, def);
  const prefRaw = normalizeBrainId(preferredBrain);
  const pref = prefRaw && allowedList.includes(prefRaw)
    ? prefRaw
    : (allowedList.includes(def) ? def : allowedList[0]);

  const priorityOrder = [def, ...BRAIN_FAILOVER_PRIORITY, ...allowedList];
  const orderedAllowed = [pref];
  for (const id of priorityOrder) {
    const norm = normalizeBrainId(id);
    if (norm && allowedList.includes(norm) && !orderedAllowed.includes(norm)) {
      orderedAllowed.push(norm);
    }
  }

  const states = new Map();
  for (const id of orderedAllowed) {
    states.set(id, getBrainQuotaState(id, botRoot, now, cooldownMs));
  }

  const healthy = orderedAllowed.filter((id) => !states.get(id).blocked);
  let candidates;
  let allBlocked = false;

  if (healthy.length > 0) {
    candidates = healthy;
  } else {
    allBlocked = true;
    let bestId = orderedAllowed[0];
    let bestExpiry = Infinity;
    for (const id of orderedAllowed) {
      const st = states.get(id);
      const expiry = st.untilMs ?? st.resetsAt ?? Infinity;
      if (expiry < bestExpiry) {
        bestExpiry = expiry;
        bestId = id;
      }
    }
    candidates = [bestId];
  }

  const preferredState = states.get(pref);
  const preSkipped = Boolean(preferredState?.blocked && candidates[0] !== pref);

  const blockedExpiries = orderedAllowed
    .map((id) => states.get(id))
    .filter((st) => st?.blocked)
    .map((st) => st.untilMs ?? st.resetsAt)
    .filter((ms) => Number.isFinite(ms) && ms > 0);
  const earliestResetAt = blockedExpiries.length > 0 ? Math.min(...blockedExpiries) : null;

  const result = [...candidates];
  Object.defineProperties(result, {
    candidates: { value: [...candidates], enumerable: false },
    preSkipped: { value: preSkipped, enumerable: false },
    allBlocked: { value: allBlocked, enumerable: false },
    preferredBrain: { value: pref, enumerable: false },
    orderedAllowed: { value: orderedAllowed, enumerable: false },
    states: { value: states, enumerable: false },
    preferredState: { value: preferredState, enumerable: false },
    earliestResetAt: { value: earliestResetAt, enumerable: false },
  });
  return result;
}

export class BrainQuotaCircuit {
  constructor({ botRoot = process.cwd(), cooldownMs = DEFAULT_QUOTA_COOLDOWN_MS } = {}) {
    this.botRoot = botRoot;
    this.cooldownMs = cooldownMs;
  }

  static getState(brainId, botRoot = process.cwd(), now = Date.now(), cooldownMs = DEFAULT_QUOTA_COOLDOWN_MS) {
    return getBrainQuotaState(brainId, botRoot, now, cooldownMs);
  }

  static isBlocked(brainId, botRoot = process.cwd(), now = Date.now(), cooldownMs = DEFAULT_QUOTA_COOLDOWN_MS) {
    return isBrainQuotaBlocked(brainId, botRoot, now, cooldownMs);
  }

  static recordHit(brainId, hit = {}, botRoot = process.cwd(), now = Date.now()) {
    return recordBrainQuotaHit(brainId, hit, botRoot, now);
  }

  static clearHit(brainId, botRoot = process.cwd(), now = Date.now()) {
    return clearBrainQuotaHit(brainId, botRoot, now);
  }

  static selectCandidates(opts = {}) {
    return selectCandidateBrains(opts);
  }

  getState(brainId, now = Date.now()) {
    return getBrainQuotaState(brainId, this.botRoot, now, this.cooldownMs);
  }

  isBlocked(brainId, now = Date.now()) {
    return isBrainQuotaBlocked(brainId, this.botRoot, now, this.cooldownMs);
  }

  recordHit(brainId, hit = {}, now = Date.now()) {
    return recordBrainQuotaHit(brainId, hit, this.botRoot, now);
  }

  clearHit(brainId, now = Date.now()) {
    return clearBrainQuotaHit(brainId, this.botRoot, now);
  }

  selectCandidates(opts = {}) {
    return selectCandidateBrains({
      botRoot: this.botRoot,
      cooldownMs: this.cooldownMs,
      ...opts,
    });
  }
}
