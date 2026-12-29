import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { loadTopicsConfig, isResetEntry } from './memory_config.js';
import { getAutoTopicKeywords, isSafeBotSubpath, matchesKeyword, recentUserTexts, scoreTopicHit } from './routine/memory_loader.js';

function fastBeijingDateStr(offsetDays = 0, nowMs = Date.now()) {
  const d = new Date(nowMs + offsetDays * 86_400_000 + 8 * 3_600_000);
  return d.toISOString().slice(0, 10);
}

export const TELEMETRY_KINDS = Object.freeze([
  'tool_error',
  'topic_miss',
  'user_correction',
  'undo_feedback',
  'brain_failover',
  'slow_task_90s',
]);

const VALID_KIND_SET = new Set(TELEMETRY_KINDS);

export const MAX_EVENT_LINE_BYTES = 2048;
export const MAX_DAILY_EVENTS_BYTES = 512 * 1024;
export const MAX_FIELD_CHARS = 300;
export const USER_CORRECTION_WINDOW_MS = 10 * 60 * 1000;

export const USER_CORRECTION_RE =
  /^(?:不对(?![劲外称等立])|错了|搞错了|弄错了|不是这样|别这样|重来|重新来|重新发|发错了|别脑补|别瞎编|少脑补|少瞎编|你怎么又|你确定(?:有|真|看|查|读|抓)[^。！!\n]*[吗？?])|说了多少次|不要用.+发|不要用[^\s，,。.!！?？]{1,24}|不是这个意思|^(?!.*(?:润色|改写|翻译|台词|剧本|小说|面试官|如果.*问))[^\n]*(?:(?:^|[，,。！？!?\s])(?:你怎么又|你又(?:忘|搞错|弄错|发错|乱|瞎|这样)|为啥你(?:不|没))|(?:^|[，,。！？!?\s])(?:我(?:之前|刚才|上次|早)?|咱(?:们)?)?不是(?:跟你说|和你说|对你说|早就说|已经说|都说|说(?:过|了)\s*(?:要|不要|别|不准|不能|必须|得|用|发|只)))/;

const TOPIC_FILE_REF_RE = /data\\?\/memory\\?\/topics\\?\/([A-Za-z0-9_.-]+\.md)/g;
const KNOWN_PATH_PREFIX_RE = /^(?:\.{0,2}\/|data\/|core\/|scripts\/|bots\/|\.agents\/|skills(?:-store)?\/|test\/|tmp\/|home\/|var\/|opt\/|etc\/|usr\/)/i;
const KNOWN_FILE_EXT_RE = /\.(?:md|m?js|cjs|ts|tsx|json|jsonl|py|sh|log|txt|ya?ml|toml|html?|css|csv|pdf|docx?|xlsx?|pptx?|png|jpe?g|webp|gif|mp4|mov|mp3|wav|zip|gz)$/i;
const REDACTED_MARKER_RE = /^\[REDACTED(?:_[A-Z]+)?\]$/;
const SENSITIVE_DETAIL_KEY_RE =
  /(?:bot_token|webhook_key|api[-_]?key|access_token|refresh_token|client_secret|password|secret|cookie|authorization)/i;

const MAX_OFFSET_CACHE_ENTRIES = 256;
const MAX_INITIAL_TRANSCRIPT_SCAN_BYTES = 2 * 1024 * 1024;
const agyOffsets = new Map();
const codexOffsets = new Map();
const pendingTelemetryJobs = new Set();

function rememberOffset(map, filePath, offset) {
  if (map.has(filePath)) map.delete(filePath);
  map.set(filePath, offset);
  while (map.size > MAX_OFFSET_CACHE_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

export function resetTelemetryOffsets() {
  agyOffsets.clear();
  codexOffsets.clear();
}

function isOpaqueTokenSegment(seg) {
  if (!seg || seg.length < 32) return false;
  if (REDACTED_MARKER_RE.test(seg)) return false;
  if (/^[0-9a-fA-F]{32,}$/.test(seg)) return true;
  if (/[+=]/.test(seg)) return true;
  if (/\d/.test(seg)) return true;
  if (/[a-z]/.test(seg) && /[A-Z]/.test(seg)) return true;
  const sepCount = (seg.match(/[_-]/g) || []).length;
  return sepCount <= 1;
}

function looksLikeFilePath(candidate) {
  if (!candidate.includes('/')) return false;
  if (candidate.includes('+') || candidate.endsWith('=')) return false;
  return KNOWN_PATH_PREFIX_RE.test(candidate) || KNOWN_FILE_EXT_RE.test(candidate);
}

function capCodePointsAndUtf16(str, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
  if (str.length <= maxChars) return str;
  const cps = [...str];
  if (cps.length <= maxChars && str.length <= maxChars) return str;
  let take = Math.min(cps.length, Math.max(1, maxChars - 1));
  let prefix = cps.slice(0, take).join('');
  while (prefix.length + 1 > maxChars && take > 0) {
    take -= 1;
    prefix = cps.slice(0, take).join('');
  }
  return maxChars === 1 ? '…' : `${prefix}…`;
}

export function scrubTelemetryText(input, maxChars = MAX_FIELD_CHARS) {
  if (input === null || input === undefined) return '';
  let text = String(input);
  if (!text) return '';

  // 1. Authorization / Bearer / Basic / custom scheme headers & tokens (including JSON-escaped quotes)
  text = text.replace(
    /((?:\\+['"]|['"])?\bAuthorization\b(?:\\+['"]|['"])?\s*[:=]\s*)(?:\\+['"]|['"])?(?:[A-Za-z][A-Za-z0-9-]{1,19}\s+[A-Za-z0-9._~+/=-]+(?!\s*[:=])|[^\s"'\\,;&}\]\r\n]+)(?:\\+['"]|['"])?/gi,
    '$1[REDACTED]'
  );
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  text = text.replace(/\bBasic\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Basic [REDACTED]');

  // 2. Cookie / Set-Cookie / *_cookie headers, JSON properties (including escaped \"), and explicit session cookies
  text = text.replace(
    /((?:\\+['"]|['"])?\b(?:Set-Cookie|(?:[A-Za-z0-9-]*_)?cookie)\b(?:\\+['"]|['"])?\s*[:=]\s*)(?:\\*"[^"\r\n]*"|\\*'[^'\r\n]*'|(?:\\*['"])?[^\s"'\\,;}\]\r\n]+(?:;\s*(?:HttpOnly|Secure|Partitioned|SameSite=[A-Za-z]+|Path=[^\s;,]+|Domain=[^\s;,]+|Max-Age=\d+|Expires=[^;,\r\n]+|[A-Za-z0-9_.%-]+=[^\s"'\\,;}\]\r\n]*))*)/gi,
    '$1[REDACTED]'
  );
  text = text.replace(/(--cookie(?:-jar)?\s+)(?:\\*"[^"\r\n]*"|\\*'[^'\r\n]*'|\S+)/gi, '$1[REDACTED]');
  text = text.replace(/\b(SESSDATA|bili_jct|DedeUserID|buvid3)\s*=\s*[^\s;,"'\\}\]]+/gi, '$1=[REDACTED]');

  // 3. Named secret keys (including underscore-prefixed e.g. db_password, app_secret) in JSON, query strings, CLI flags, headers, or env assignments
  text = text.replace(
    /((?:\\+['"]|['"])?\b(?:[A-Za-z0-9-]*_)?(?:bot_token|webhook_key|x-webhook-key|api[-_]?key|apikey|access_token|refresh_token|client_secret|secret_key|auth_token|session_token|private_key|password|secret)\b(?:\\+['"]|['"])?\s*[:=]\s*)(?:\\*"[^"\r\n]*"|\\*'[^'\r\n]*'|(?:\\*['"])?[^\s"'\\,;&}\]\r\n]+)/gi,
    '$1[REDACTED]'
  );
  text = text.replace(
    /(--(?:bot[-_]token|webhook[-_]key|api[-_]key|access[-_]token|client[-_]secret|password|secret)\s+)(?:\\*"[^"\r\n]*"|\\*'[^'\r\n]*'|\S+)/gi,
    '$1[REDACTED]'
  );

  // 4. Provider API keys & tokens (OpenAI/Anthropic sk-..., Google AIza..., GitHub ghp_/github_pat_, WeChat openid, JWT)
  text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]');
  text = text.replace(/\bAIza[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]');
  text = text.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{12,})\b/g, '[REDACTED_KEY]');
  text = text.replace(/\bo9cq[0-9A-Za-z_-]{8,}\b/g, '[REDACTED_WXID]');
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9._-]{8,}/g, '[REDACTED_TOKEN]');

  // 5. Mainland 11-digit mobile phone numbers (without matching inside longer numeric IDs/timestamps)
  text = text.replace(/(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]');

  // 6. Long opaque hex / base64 / token strings (>= 32 chars), preserving legitimate file path structure
  text = text.replace(/\b[0-9a-fA-F]{32,}\b/g, '[REDACTED_TOKEN]');
  text = text.replace(/[A-Za-z0-9+/_-]{30,}={0,2}/g, (match) => {
    if (match.length < 32) return match;
    if (REDACTED_MARKER_RE.test(match)) return match;
    if (match.includes('/')) {
      if (looksLikeFilePath(match)) {
        return match
          .split('/')
          .map((seg) => (isOpaqueTokenSegment(seg) ? '[REDACTED_TOKEN]' : seg))
          .join('/');
      }
      return '[REDACTED_TOKEN]';
    }
    return isOpaqueTokenSegment(match) ? '[REDACTED_TOKEN]' : match;
  });

  text = text.replace(/\r\n/g, '\n');
  return capCodePointsAndUtf16(text, maxChars);
}

function redactSensitiveKeysDeep(val, seenDepth = 0) {
  if (val === null || val === undefined || typeof val !== 'object' || seenDepth > 12) return val;
  if (Array.isArray(val)) {
    return val.slice(0, 16).map((item) => redactSensitiveKeysDeep(item, seenDepth + 1));
  }
  const out = {};
  for (const k of Object.keys(val).slice(0, 24)) {
    if (SENSITIVE_DETAIL_KEY_RE.test(k)) out[k] = '[REDACTED]';
    else out[k] = redactSensitiveKeysDeep(val[k], seenDepth + 1);
  }
  return out;
}

function sanitizeDetailValue(value, maxChars = MAX_FIELD_CHARS, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return scrubTelemetryText(value, maxChars);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (depth >= 3) return scrubTelemetryText(JSON.stringify(redactSensitiveKeysDeep(value)), maxChars);
  if (Array.isArray(value)) {
    return value.slice(0, 12).map((item) => sanitizeDetailValue(item, maxChars, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value).slice(0, 16);
    for (const k of keys) {
      const safeKey = scrubTelemetryText(k, 48);
      if (!safeKey) continue;
      const v = value[k];
      if (v === undefined) continue;
      if (SENSITIVE_DETAIL_KEY_RE.test(k) || SENSITIVE_DETAIL_KEY_RE.test(safeKey)) {
        out[safeKey] = '[REDACTED]';
      } else {
        out[safeKey] = sanitizeDetailValue(v, maxChars, depth + 1);
      }
    }
    return out;
  }
  return scrubTelemetryText(String(value), maxChars);
}

export function getDailyEventsPath({ botRoot = process.cwd(), day = null, nowMs = Date.now() } = {}) {
  const dayStr = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)
    ? day
    : fastBeijingDateStr(0, nowMs);
  return path.join(botRoot, 'data', 'history', `events_${dayStr}.jsonl`);
}

function generateShortTurnId(nowMs = Date.now()) {
  return `t-${nowMs.toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

export function buildTelemetryEvent(rawEvent, { nowMs } = {}) {
  if (!rawEvent || typeof rawEvent !== 'object') {
    throw new Error('TelemetryEvent must be an object');
  }
  const kind = String(rawEvent.kind || '').trim();
  if (!VALID_KIND_SET.has(kind)) {
    throw new Error(`Invalid TelemetryEvent kind: "${kind}"`);
  }

  const resolvedNow = Number.isFinite(nowMs)
    ? nowMs
    : (typeof rawEvent.ts === 'string' && Number.isFinite(Date.parse(rawEvent.ts))
      ? Date.parse(rawEvent.ts)
      : Date.now());
  const ts = typeof rawEvent.ts === 'string' && rawEvent.ts.trim()
    ? scrubTelemetryText(rawEvent.ts.trim(), 40)
    : new Date(resolvedNow).toISOString();
  const day = typeof rawEvent.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawEvent.day)
    ? rawEvent.day
    : fastBeijingDateStr(0, resolvedNow);
  const rawTurnId = rawEvent.turn_id ?? rawEvent.turnId ?? generateShortTurnId(resolvedNow);
  const turn_id = scrubTelemetryText(String(rawTurnId), 64) || generateShortTurnId(resolvedNow);
  const brain = scrubTelemetryText(String(rawEvent.brain || 'unknown').trim() || 'unknown', 32);

  const rawSummary = rawEvent.summary ?? '';
  const rawDetail = rawEvent.detail === undefined ? {} : rawEvent.detail;

  const candidateCaps = [MAX_FIELD_CHARS, 180, 110, 64, 32];
  for (const cap of candidateCaps) {
    const candidate = {
      ts,
      day,
      turn_id,
      brain,
      kind,
      summary: scrubTelemetryText(rawSummary, cap),
      detail: sanitizeDetailValue(rawDetail, cap, 0),
    };
    const jsonLine = JSON.stringify(candidate);
    if (Buffer.byteLength(`${jsonLine}\n`, 'utf8') <= MAX_EVENT_LINE_BYTES) {
      return { event: candidate, jsonLine };
    }
  }

  // Fallback compact detail string guaranteeing <= MAX_EVENT_LINE_BYTES
  let detailFallback = scrubTelemetryText(
    typeof rawDetail === 'string' ? rawDetail : JSON.stringify(sanitizeDetailValue(rawDetail, 64, 0)),
    160
  );
  let summaryFallback = scrubTelemetryText(rawSummary, 120);
  for (let limit = 160; limit >= 16; limit -= 24) {
    const candidate = {
      ts,
      day,
      turn_id,
      brain,
      kind,
      summary: capCodePointsAndUtf16(summaryFallback, limit),
      detail: capCodePointsAndUtf16(detailFallback, limit),
    };
    const jsonLine = JSON.stringify(candidate);
    if (Buffer.byteLength(`${jsonLine}\n`, 'utf8') <= MAX_EVENT_LINE_BYTES) {
      return { event: candidate, jsonLine };
    }
  }

  const minimal = { ts, day, turn_id: capCodePointsAndUtf16(turn_id, 24), brain: capCodePointsAndUtf16(brain, 16), kind, summary: '', detail: {} };
  return { event: minimal, jsonLine: JSON.stringify(minimal) };
}

function isSafePathUnderBot(resolvedRoot, filePath, { allowMissingRoot = false } = {}) {
  let rootStat = null;
  try {
    rootStat = fs.lstatSync(resolvedRoot);
  } catch (err) {
    if (!allowMissingRoot || !err || err.code !== 'ENOENT') return false;
  }
  if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
    return false;
  }

  let anchorDir = resolvedRoot;
  while (!fs.existsSync(anchorDir)) {
    const up = path.dirname(anchorDir);
    if (up === anchorDir) return false;
    anchorDir = up;
  }
  let anchorStat;
  try {
    anchorStat = fs.lstatSync(anchorDir);
  } catch {
    return false;
  }
  if (!anchorStat.isDirectory()) return false;

  let rootReal = null;
  if (rootStat) {
    try {
      rootReal = fs.realpathSync(resolvedRoot);
    } catch {
      return false;
    }
  }

  const resolvedFile = path.resolve(filePath);
  const rel = path.relative(resolvedRoot, resolvedFile);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return false;
  }
  const parts = rel.split(path.sep);
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    return false;
  }

  let cur = resolvedRoot;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      return false;
    }
    if (st.isSymbolicLink()) {
      return false;
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      return false;
    }
    if (i === parts.length - 1 && !st.isFile()) {
      return false;
    }
    if (rootReal) {
      let curReal;
      try {
        curReal = fs.realpathSync(cur);
      } catch {
        return false;
      }
      if (curReal !== rootReal && !curReal.startsWith(`${rootReal}${path.sep}`)) {
        return false;
      }
    }
  }
  return true;
}

function syncPathToBotOwner(botRoot, targetPath) {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return;
  try {
    const targetStat = fs.lstatSync(targetPath);
    if (targetStat.isSymbolicLink()) return;
    let refStat;
    try {
      const dataStat = fs.lstatSync(path.join(botRoot, 'data'));
      refStat = !dataStat.isSymbolicLink() ? dataStat : fs.lstatSync(botRoot);
    } catch {
      refStat = fs.lstatSync(botRoot);
    }
    if (refStat.isSymbolicLink()) return;
    fs.chownSync(targetPath, refStat.uid, refStat.gid);
  } catch {}
}

export function appendTelemetryEvent(botRoot, rawEvent, { nowMs, maxDailyBytes = MAX_DAILY_EVENTS_BYTES } = {}) {
  const { event, jsonLine } = buildTelemetryEvent(rawEvent, { nowMs });
  const filePath = getDailyEventsPath({ botRoot, day: event.day, nowMs });
  const lineBuf = Buffer.from(`${jsonLine}\n`, 'utf8');

  if (lineBuf.length > MAX_EVENT_LINE_BYTES) {
    return { written: false, reason: 'line_cap_exceeded', event, filePath, byteLength: lineBuf.length };
  }

  const resolvedRoot = path.resolve(botRoot);
  if (!isSafePathUnderBot(resolvedRoot, filePath, { allowMissingRoot: true })) {
    return { written: false, reason: 'symlink_blocked', event, filePath, byteLength: lineBuf.length };
  }

  if (!fs.existsSync(resolvedRoot)) {
    fs.mkdirSync(resolvedRoot, { recursive: true });
  }
  if (!isSafePathUnderBot(resolvedRoot, filePath)) {
    return { written: false, reason: 'symlink_blocked', event, filePath, byteLength: lineBuf.length };
  }

  const parentDir = path.dirname(filePath);
  const missingDirs = [];
  for (let d = parentDir; d !== resolvedRoot && !fs.existsSync(d); d = path.dirname(d)) {
    missingDirs.unshift(d);
  }
  for (const d of missingDirs) {
    fs.mkdirSync(d, { recursive: true });
    if (!isSafePathUnderBot(resolvedRoot, filePath)) {
      return { written: false, reason: 'symlink_blocked', event, filePath, byteLength: lineBuf.length };
    }
    syncPathToBotOwner(resolvedRoot, d);
  }

  let rootReal;
  let parentReal;
  try {
    rootReal = fs.realpathSync(resolvedRoot);
    parentReal = fs.realpathSync(parentDir);
  } catch {
    return { written: false, reason: 'symlink_blocked', event, filePath, byteLength: lineBuf.length };
  }
  if (
    (parentReal !== rootReal && !parentReal.startsWith(`${rootReal}${path.sep}`)) ||
    !isSafePathUnderBot(resolvedRoot, filePath)
  ) {
    return { written: false, reason: 'symlink_blocked', event, filePath, byteLength: lineBuf.length };
  }

  let currentSize = 0;
  let existedBefore = true;
  try {
    const fileStat = fs.lstatSync(filePath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return { written: false, reason: 'symlink_blocked', event, filePath, byteLength: lineBuf.length };
    }
    currentSize = fileStat.size;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    existedBefore = false;
  }

  if (currentSize >= maxDailyBytes || currentSize + lineBuf.length > maxDailyBytes) {
    return { written: false, reason: 'daily_cap_exceeded', event, filePath, byteLength: lineBuf.length };
  }

  fs.appendFileSync(filePath, lineBuf);
  if (!existedBefore) {
    syncPathToBotOwner(resolvedRoot, filePath);
  }
  return { written: true, event, filePath, byteLength: lineBuf.length };
}

export function readDailyTelemetryEvents(botRoot, day) {
  const filePath = getDailyEventsPath({ botRoot, day });
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  const events = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') events.push(parsed);
    } catch {}
  }
  return events;
}

export function extractPreloadedTopicsFromPrompt(promptHead = '', botRoot = process.cwd()) {
  const text = String(promptHead || '');
  if (!text) return [];
  const preloaded = [];
  for (const topic of loadTopicsConfig(botRoot)) {
    if (topic?.file && text.includes(`(${topic.file})】：`)) {
      preloaded.push(path.basename(topic.file));
    }
  }
  return [...new Set(preloaded)];
}

export function resolvePreloadedTopics(messageText = '', botRoot = process.cwd()) {
  const resolvedRoot = path.resolve(botRoot);
  const topicsDir = path.join(resolvedRoot, 'data', 'memory', 'topics');
  const current = String(messageText || '').toLowerCase();
  const earlier = recentUserTexts(2, messageText, resolvedRoot).join('\n').toLowerCase();
  const hits = [];
  for (const topic of loadTopicsConfig(resolvedRoot)) {
    const topicPath = path.join(topicsDir, topic.file);
    if (!isSafeBotSubpath(resolvedRoot, topicPath, { expectDir: false })) continue;
    let content = '';
    try {
      content = fs.readFileSync(topicPath, 'utf8').trim();
    } catch {}
    if (!content) continue;
    const now = topic.keywords.filter((k) => matchesKeyword(current, k)).length;
    const before = now ? 0 : topic.keywords.filter((k) => matchesKeyword(earlier, k)).length;
    const autoNow = getAutoTopicKeywords(topic.file, content, resolvedRoot).filter((k) =>
      matchesKeyword(current, k)
    ).length;
    if (!now && !before && !autoNow) continue;
    hits.push({ file: path.basename(topic.file), score: scoreTopicHit({ now, autoNow, before }) });
  }
  return hits
    .sort((a, b) => b.score - a.score)
    .slice(0, 2)
    .map((h) => h.file);
}

export function findLastBotReplyAt(botRoot = process.cwd(), beforeMs = Infinity) {
  const refNow = Number.isFinite(beforeMs) ? beforeMs : Date.now();
  const candidateFiles = [
    path.join(botRoot, 'data', 'history', `chat_${fastBeijingDateStr(0, refNow)}.log`),
    path.join(botRoot, 'data', 'history', `chat_${fastBeijingDateStr(-1, refNow)}.log`),
    path.join(botRoot, 'data', 'chat_history.log'),
  ];

  for (const filePath of candidateFiles) {
    if (!fs.existsSync(filePath)) continue;
    let raw = '';
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    const blocks = raw.split(/\n(?=\[\d{4}-\d{2}-\d{2}T)/);
    for (let i = blocks.length - 1; i >= 0; i--) {
      const block = blocks[i].trim();
      if (!block) continue;
      if (isResetEntry(block)) return 0;
      const m = block.match(/^\[(\d{4}-\d{2}-\d{2}T[^\]]+)\]\s*AI回复(?:\([^)]*\))?:/);
      if (!m) continue;
      const ts = Date.parse(m[1]);
      if (Number.isFinite(ts) && ts <= beforeMs) {
        return ts;
      }
    }
  }
  return 0;
}

export function matchUserCorrectionCue(messageText) {
  const raw = String(messageText || '').trim();
  if (!raw) return null;
  const candidates = [raw];
  for (const line of raw.split('\n')) {
    const stripped = line.trim().replace(/^\d+\.\s*/, '').trim();
    if (stripped && !candidates.includes(stripped)) candidates.push(stripped);
  }
  for (const c of candidates) {
    const m = c.match(USER_CORRECTION_RE);
    if (m) return m[0];
  }
  return null;
}

export function detectUserCorrection({
  botRoot = process.cwd(),
  userMessage = '',
  nowMs = Date.now(),
  priorBotReplyAt = undefined,
} = {}) {
  const cue = matchUserCorrectionCue(userMessage);
  if (!cue) return { matched: false, cue: null, elapsedMs: null };

  const memTs = Number.isFinite(Number(priorBotReplyAt)) && Number(priorBotReplyAt) > 0
    ? Number(priorBotReplyAt)
    : 0;
  const diskTs = findLastBotReplyAt(botRoot, nowMs) || 0;
  const effectivePrior = Math.max(memTs, diskTs);

  if (effectivePrior <= 0) {
    return { matched: false, cue, elapsedMs: null };
  }
  const elapsedMs = nowMs - effectivePrior;
  if (elapsedMs < 0 || elapsedMs > USER_CORRECTION_WINDOW_MS) {
    return { matched: false, cue, elapsedMs };
  }
  return { matched: true, cue, elapsedMs };
}

function readIncrementalJsonLines(filePath, offsetMap, turnStartedAt = 0) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    return [];
  }
  if (!st.isFile() || st.size === 0) return [];

  const hadOffset = offsetMap.has(filePath);
  let startOffset = hadOffset ? offsetMap.get(filePath) : 0;
  if (!Number.isInteger(startOffset) || startOffset < 0 || startOffset > st.size) {
    startOffset = 0;
  }
  if (!hadOffset && st.size > MAX_INITIAL_TRANSCRIPT_SCAN_BYTES) {
    startOffset = st.size - MAX_INITIAL_TRANSCRIPT_SCAN_BYTES;
  }

  const readLen = st.size - startOffset;
  if (readLen <= 0) {
    rememberOffset(offsetMap, filePath, st.size);
    return [];
  }

  const buf = Buffer.allocUnsafe(readLen);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buf, 0, readLen, startOffset);
  } finally {
    fs.closeSync(fd);
  }
  rememberOffset(offsetMap, filePath, st.size);

  const checkLineTimestamp = !hadOffset && Number.isFinite(turnStartedAt) && turnStartedAt > 0;
  const parsed = [];
  const lines = buf.toString('utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!trimmed.includes('exit_code') && !trimmed.includes('topics')) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    if (checkLineTimestamp) {
      const rawLineTs = obj.timestamp ?? obj.ts ?? obj.created_at ?? null;
      if (rawLineTs !== null && rawLineTs !== undefined) {
        const lineMs = typeof rawLineTs === 'number'
          ? (rawLineTs > 1e11 ? rawLineTs : rawLineTs * 1000)
          : Date.parse(String(rawLineTs));
        if (Number.isFinite(lineMs) && lineMs < turnStartedAt - 1000) {
          continue;
        }
      }
    }
    parsed.push({ obj, hasTopics: trimmed.includes('topics') });
  }
  return parsed;
}

function extractTopicFilesFromText(rawText) {
  const text = String(rawText || '');
  if (!text.includes('topics')) return [];
  const files = [];
  TOPIC_FILE_REF_RE.lastIndex = 0;
  for (let m = TOPIC_FILE_REF_RE.exec(text); m; m = TOPIC_FILE_REF_RE.exec(text)) {
    const file = path.basename(m[1]);
    if (file && !files.includes(file)) files.push(file);
  }
  return files;
}

function resolveAgyTranscriptPath(conversationId, env = process.env) {
  if (!conversationId) return null;
  const home = env?.HOME || process.env.HOME || '';
  if (!home) return null;
  return path.join(home, '.gemini', 'antigravity-cli', 'brain', String(conversationId), '.system_generated', 'logs', 'transcript.jsonl');
}

function listDirSortedDesc(dir) {
  try {
    return fs.readdirSync(dir).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  } catch {
    return [];
  }
}

export function locateCodexRolloutPath(conversationId, { botRoot = process.cwd(), env = process.env } = {}) {
  if (!conversationId) return null;
  const cid = String(conversationId);
  const home = env?.HOME || process.env.HOME || '';
  const candidates = [
    env?.CLAWBOT_CODEX_HOME,
    process.env.CLAWBOT_CODEX_HOME,
    env?.CODEX_HOME,
    process.env.CODEX_HOME,
    home ? path.join(home, '.codex-clawbot') : '',
    home ? path.join(home, '.codex') : '',
    botRoot ? path.join(botRoot, '.codex') : '',
  ].filter(Boolean);

  const uniqueHomes = [...new Set(candidates.map((p) => path.resolve(p)))];
  for (const codexHome of uniqueHomes) {
    const sessionsDir = path.join(codexHome, 'sessions');
    if (!fs.existsSync(sessionsDir)) continue;
    for (const year of listDirSortedDesc(sessionsDir)) {
      const yearDir = path.join(sessionsDir, year);
      for (const month of listDirSortedDesc(yearDir)) {
        const monthDir = path.join(yearDir, month);
        for (const day of listDirSortedDesc(monthDir)) {
          const dayDir = path.join(monthDir, day);
          const names = listDirSortedDesc(dayDir);
          const hit = names.find(
            (n) =>
              (n.startsWith('rollout-') && n.endsWith(`-${cid}.jsonl`)) ||
              n.endsWith(`-${cid}.jsonl`) ||
              n === `${cid}.jsonl`
          );
          if (hit) return path.join(dayDir, hit);
        }
      }
    }
  }
  return null;
}

function extractAgyEvents(records, { preloadedSet, userMessage }) {
  const out = [];
  const missedTopics = new Set();

  for (const entry of records) {
    const rec = entry.obj;
    if (rec.type === 'GENERIC' && Number.isInteger(rec.exit_code) && rec.exit_code !== 0) {
      const rawContent = typeof rec.content === 'string'
        ? rec.content
        : JSON.stringify(rec.content ?? rec.output ?? '');
      const toolName = String(rec.tool_name || rec.name || 'command');
      out.push({
        kind: 'tool_error',
        summary: `agy tool exited with code ${rec.exit_code}`,
        detail: {
          exit_code: rec.exit_code,
          tool: toolName,
          output: rawContent,
        },
      });
    }

    if (entry.hasTopics && Array.isArray(rec.tool_calls)) {
      for (const tc of rec.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const argsRaw = typeof tc.args === 'string'
          ? tc.args
          : JSON.stringify(tc.args ?? tc.arguments ?? {});
        for (const topicFile of extractTopicFilesFromText(argsRaw)) {
          if (preloadedSet.has(topicFile) || missedTopics.has(topicFile)) continue;
          missedTopics.add(topicFile);
          out.push({
            kind: 'topic_miss',
            summary: `Topic not preloaded: ${topicFile}`,
            detail: {
              topic_file: topicFile,
              preloaded_topics: [...preloadedSet],
              tool: String(tc.name || 'tool'),
              user_message: String(userMessage || ''),
            },
          });
        }
      }
    }
  }

  return out;
}

function stringifyCommandField(val) {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) {
    return val.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  }
  return JSON.stringify(val);
}

function extractCodexEvents(records, { preloadedSet, userMessage }) {
  const out = [];
  const missedTopics = new Set();

  for (const entry of records) {
    const rec = entry.obj;
    const pl = rec?.payload && typeof rec.payload === 'object' ? rec.payload : rec;
    if (!pl || (pl.type !== 'item_completed' && pl.type !== 'item.completed')) continue;
    const item = pl.item;
    if (!item || (item.type !== 'CommandExecution' && item.type !== 'command_execution')) continue;

    const cmdText = stringifyCommandField(item.command);
    const parsedCmdText = stringifyCommandField(item.parsed_cmd);
    const combinedCmd = [cmdText, parsedCmdText].filter(Boolean).join(' ');

    if (Number.isInteger(item.exit_code) && item.exit_code !== 0) {
      const rawOut = typeof item.aggregated_output === 'string'
        ? item.aggregated_output
        : String(item.output ?? item.stderr ?? '');
      out.push({
        kind: 'tool_error',
        summary: `codex command exited with code ${item.exit_code}`,
        detail: {
          exit_code: item.exit_code,
          command: cmdText || parsedCmdText,
          output: rawOut,
        },
      });
    }

    for (const topicFile of extractTopicFilesFromText(combinedCmd)) {
      if (preloadedSet.has(topicFile) || missedTopics.has(topicFile)) continue;
      missedTopics.add(topicFile);
      out.push({
        kind: 'topic_miss',
        summary: `Topic not preloaded: ${topicFile}`,
        detail: {
          topic_file: topicFile,
          preloaded_topics: [...preloadedSet],
          command: cmdText || parsedCmdText,
          user_message: String(userMessage || ''),
        },
      });
    }
  }

  return out;
}

export async function collectPostTurnEvents({
  botRoot = process.cwd(),
  brainId = 'agy',
  requestedBrainId = null,
  conversationId = null,
  turnStartedAt = 0,
  priorBotReplyAt = undefined,
  skipUserCorrection = false,
  preloadedTopics = undefined,
  userMessage = '',
  turnResult = null,
  turnId = null,
  day = null,
  nowMs = Date.now(),
  env = process.env,
} = {}) {
  const t0 = performance.now();
  const effectiveBrain = String(turnResult?.brain || brainId || 'agy').trim().toLowerCase() || 'agy';
  const reqBrain = requestedBrainId ? String(requestedBrainId).trim().toLowerCase() : '';
  const cid = turnResult?.conversationId || conversationId || null;
  const resolvedTurnId = turnId || generateShortTurnId(turnStartedAt || nowMs);

  const normalizedPreloaded = preloadedTopics !== undefined && preloadedTopics !== null
    ? [...preloadedTopics].map((f) => path.basename(String(f).trim())).filter(Boolean)
    : resolvePreloadedTopics(userMessage, botRoot);
  const preloadedSet = new Set(normalizedPreloaded);

  const drafts = [];

  if (!skipUserCorrection && userMessage) {
    const corr = detectUserCorrection({
      botRoot,
      userMessage,
      nowMs: turnStartedAt > 0 ? turnStartedAt : nowMs,
      priorBotReplyAt,
    });
    if (corr.matched) {
      drafts.push({
        kind: 'user_correction',
        brain: effectiveBrain,
        summary: `User correction cue "${corr.cue}" within ${Math.max(0, Math.round((corr.elapsedMs || 0) / 1000))}s`,
        detail: {
          cue: corr.cue,
          elapsed_ms: corr.elapsedMs,
          user_message: String(userMessage),
        },
      });
    }
  }

  const failoverMeta = turnResult?.failover && typeof turnResult.failover === 'object'
    ? turnResult.failover
    : null;
  const brainSwitched = Boolean(
    turnResult?.brain &&
    reqBrain &&
    String(turnResult.brain).trim().toLowerCase() !== reqBrain
  );

  if (failoverMeta || brainSwitched) {
    const fromBrain = String(failoverMeta?.from || reqBrain || brainId || 'unknown');
    const toBrain = String(failoverMeta?.to || turnResult?.brain || effectiveBrain || 'unknown');
    const reason = String(failoverMeta?.reason || (turnResult?.notice ? 'quota_fallback' : 'failover'));
    drafts.push({
      kind: 'brain_failover',
      brain: toBrain,
      summary: `Brain failover: ${fromBrain} -> ${toBrain}`,
      detail: {
        from: fromBrain,
        to: toBrain,
        reason,
        pre_skipped: Boolean(failoverMeta?.pre_skipped),
        ...(failoverMeta?.resets_at ? { resets_at: failoverMeta.resets_at } : {}),
      },
    });
  }

  if (effectiveBrain === 'agy' && cid) {
    const transcriptPath = resolveAgyTranscriptPath(cid, env);
    if (transcriptPath && fs.existsSync(transcriptPath)) {
      const records = readIncrementalJsonLines(transcriptPath, agyOffsets, turnStartedAt);
      for (const item of extractAgyEvents(records, { preloadedSet, userMessage })) {
        drafts.push({ ...item, brain: 'agy' });
      }
    }
  } else if (effectiveBrain === 'codex' && cid) {
    const rolloutPath = locateCodexRolloutPath(cid, { botRoot, env });
    if (rolloutPath && fs.existsSync(rolloutPath)) {
      const records = readIncrementalJsonLines(rolloutPath, codexOffsets, turnStartedAt);
      for (const item of extractCodexEvents(records, { preloadedSet, userMessage })) {
        drafts.push({ ...item, brain: 'codex' });
      }
    }
  }

  const events = [];
  let writtenCount = 0;
  let filePath = getDailyEventsPath({ botRoot, day, nowMs });

  for (const draft of drafts) {
    const res = appendTelemetryEvent(
      botRoot,
      {
        ...draft,
        turn_id: resolvedTurnId,
        ...(day ? { day } : {}),
      },
      { nowMs }
    );
    filePath = res.filePath;
    if (res.written) {
      writtenCount += 1;
      events.push(res.event);
    }
  }

  const scanDurationMs = Math.round((performance.now() - t0) * 100) / 100;
  return { events, writtenCount, scanDurationMs, filePath };
}

export function recordUndoFeedback({
  botRoot = process.cwd(),
  userMessage = '',
  brain = 'system',
  turnId = null,
  undoneItems = [],
  delegatedToManager = false,
  day = null,
  nowMs = Date.now(),
} = {}) {
  const itemNums = Array.isArray(undoneItems)
    ? undoneItems.map((it) => (typeof it === 'object' && it !== null ? it.n : it)).filter((x) => x !== undefined)
    : [undoneItems];
  const labels = Array.isArray(undoneItems)
    ? undoneItems
        .map((it) => (typeof it === 'object' && it !== null ? it.label || it.rel || '' : ''))
        .filter(Boolean)
    : [];

  return appendTelemetryEvent(
    botRoot,
    {
      turn_id: turnId || generateShortTurnId(nowMs),
      brain,
      kind: 'undo_feedback',
      ...(day ? { day } : {}),
      summary: `Undo command executed (${itemNums.join(', ') || 'items'})`,
      detail: {
        command: String(userMessage || ''),
        items: itemNums,
        ...(labels.length ? { labels } : {}),
        ...(delegatedToManager ? { delegated_to_manager: true } : {}),
      },
    },
    { nowMs }
  );
}

export function recordSlowTask90s({
  botRoot = process.cwd(),
  userMessage = '',
  brain = 'agy',
  turnId = null,
  softTimeoutMs = 90_000,
  taskLabel = '',
  day = null,
  nowMs = Date.now(),
} = {}) {
  return appendTelemetryEvent(
    botRoot,
    {
      turn_id: turnId || generateShortTurnId(nowMs),
      brain,
      kind: 'slow_task_90s',
      ...(day ? { day } : {}),
      summary: `Turn exceeded ${Math.round(softTimeoutMs / 1000)}s soft timeout and moved to background`,
      detail: {
        soft_timeout_ms: softTimeoutMs,
        ...(taskLabel ? { task_label: taskLabel } : {}),
        user_message: String(userMessage || ''),
      },
    },
    { nowMs }
  );
}

export function snapshotReviewUndoneItems(botRoot = process.cwd()) {
  const reviewPath = path.join(botRoot, 'data', 'memory-history', 'review.json');
  try {
    const state = JSON.parse(fs.readFileSync(reviewPath, 'utf8'));
    const bot = path.basename(botRoot);
    const shown = state?.shown_by?.[bot] || state?.shown || null;
    if (!Array.isArray(shown?.items)) return null;
    const pending = new Map();
    for (const it of shown.items) {
      if (it && Number.isInteger(it.n) && !it.undone) {
        pending.set(it.n, {
          n: it.n,
          label: it.label || '',
          rel: it.rel || (Array.isArray(it.files) ? it.files.join(',') : ''),
        });
      }
    }
    return pending;
  } catch {
    return null;
  }
}

export function diffNewlyUndoneItems(botRoot = process.cwd(), beforePendingMap = null) {
  if (!beforePendingMap || beforePendingMap.size === 0) return [];
  const reviewPath = path.join(botRoot, 'data', 'memory-history', 'review.json');
  try {
    const state = JSON.parse(fs.readFileSync(reviewPath, 'utf8'));
    const bot = path.basename(botRoot);
    const shown = state?.shown_by?.[bot] || state?.shown || null;
    if (!Array.isArray(shown?.items)) return [];
    const newlyUndone = [];
    for (const it of shown.items) {
      if (it && Number.isInteger(it.n) && it.undone && beforePendingMap.has(it.n)) {
        newlyUndone.push(beforePendingMap.get(it.n));
      }
    }
    return newlyUndone;
  } catch {
    return [];
  }
}

export function schedulePostTurnTelemetry(taskFn) {
  let job;
  const p = new Promise((resolve) => {
    setImmediate(async () => {
      try {
        resolve(await taskFn());
      } catch (err) {
        console.warn('[telemetry] post-turn sidecar warning:', err?.message || err);
        resolve(null);
      }
    });
  }).finally(() => {
    pendingTelemetryJobs.delete(job);
  });
  job = p;
  pendingTelemetryJobs.add(job);
  return p;
}

export async function flushPendingTelemetry() {
  while (pendingTelemetryJobs.size > 0) {
    await Promise.allSettled([...pendingTelemetryJobs]);
  }
}
