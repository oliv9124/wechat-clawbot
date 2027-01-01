import fs from 'node:fs';
import path from 'node:path';

export const QUOTE_CACHE_MAX_ENTRIES = 300;
export const QUOTE_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const QUOTE_TEXT_MAX_CHARS = 4000;

/**
 * Quote 16+ digit integer IDs in raw iLink JSON before JSON.parse so 64-bit WeChat
 * message_id / msg_id / svr_id values do not lose low-bit precision in IEEE-754 floats.
 */
export function quoteLargeJsonIds(rawJson) {
  if (typeof rawJson !== 'string' || !rawJson) return rawJson;
  return rawJson.replace(
    /"(message_id|msg_id|svr_id|refer_msg_id)"(\s*:\s*)(-?\d{16,})(?=\s*[,}\]\r\n])/g,
    '"$1"$2"$3"',
  );
}

export function parseIlinkJson(rawJson) {
  return JSON.parse(quoteLargeJsonIds(String(rawJson ?? '')));
}

export function normalizeIdCandidates(rawId) {
  if (rawId === undefined || rawId === null) return [];
  const exact = String(rawId).trim();
  if (!exact) return [];
  const out = [exact];
  if (/^-?\d{16,}$/.test(exact)) {
    const rounded = String(Number(exact));
    if (rounded && rounded !== 'NaN' && !out.includes(rounded)) {
      out.push(rounded);
    }
  }
  return out;
}

function getQuoteCachePath(botDir = process.cwd()) {
  return path.join(path.resolve(botDir), 'data', 'state', 'quote_cache.json');
}

function writeQuoteCacheAtomic(targetPath, data) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmpPath, targetPath);
}

export function loadQuoteCache(botDir = process.cwd()) {
  const filePath = getQuoteCachePath(botDir);
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { version: 1, by_id: {}, by_svr: {} };
    }
    const byId = parsed.by_id && typeof parsed.by_id === 'object' && !Array.isArray(parsed.by_id)
      ? { ...parsed.by_id }
      : {};
    const bySvr = parsed.by_svr && typeof parsed.by_svr === 'object' && !Array.isArray(parsed.by_svr)
      ? { ...parsed.by_svr }
      : {};
    return { version: 1, by_id: byId, by_svr: bySvr };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { version: 1, by_id: {}, by_svr: {} };
    }
    console.warn(`[quote_cache] 缓存文件损坏，已自动降级为空缓存: ${err.message}`);
    return { version: 1, by_id: {}, by_svr: {} };
  }
}

function pruneQuoteCache(cache, nowMs = Date.now(), { maxEntries = QUOTE_CACHE_MAX_ENTRIES, ttlMs = QUOTE_CACHE_TTL_MS } = {}) {
  const byId = cache.by_id || {};
  const cutoff = nowMs - ttlMs;

  for (const [key, entry] of Object.entries(byId)) {
    const at = Number(entry?.at) || 0;
    if (!entry || typeof entry !== 'object' || (at > 0 && at < cutoff)) {
      delete byId[key];
    }
  }

  const keys = Object.keys(byId);
  if (keys.length > maxEntries) {
    keys.sort((a, b) => (Number(byId[a]?.at) || 0) - (Number(byId[b]?.at) || 0));
    const removeCount = keys.length - maxEntries;
    for (let i = 0; i < removeCount; i += 1) {
      delete byId[keys[i]];
    }
  }

  const bySvr = cache.by_svr || {};
  for (const [svr, targetId] of Object.entries(bySvr)) {
    if (!targetId || !byId[targetId]) {
      delete bySvr[svr];
    }
  }
  return cache;
}

export function isSafeQuotedMediaPath(candidatePath, botDir) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return false;
  try {
    const realBot = fs.realpathSync(path.resolve(botDir));
    const realFile = fs.realpathSync(path.resolve(candidatePath));
    if (!fs.statSync(realFile).isFile()) return false;
    if (realFile !== realBot && !realFile.startsWith(realBot + path.sep)) return false;
    const rel = path.relative(realBot, realFile).split(path.sep).join('/');
    if (
      rel === 'config.json'
      || rel.startsWith('data/secrets/')
      || rel.startsWith('data/state/')
      || rel.startsWith('.agents/')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function buildQuoteEntry({
  messageId,
  svrId = null,
  from = 'user',
  at = Date.now(),
  text = '',
  images = [],
  files = [],
  voices = [],
} = {}) {
  const idCandidates = normalizeIdCandidates(messageId);
  const svrCandidates = normalizeIdCandidates(svrId);
  const primaryId = idCandidates[0] || (svrCandidates[0] ? `svr:${svrCandidates[0]}` : '');
  if (!primaryId) return null;

  const cleanText = String(text ?? '').trim().slice(0, QUOTE_TEXT_MAX_CHARS);
  const cleanImages = (Array.isArray(images) ? images : [])
    .filter((p) => typeof p === 'string' && p.trim())
    .map((p) => path.resolve(p));
  const cleanFiles = (Array.isArray(files) ? files : [])
    .filter((f) => f && typeof f.path === 'string' && f.path.trim())
    .map((f) => ({ path: path.resolve(f.path), name: String(f.name || path.basename(f.path)) }));
  const cleanVoices = (Array.isArray(voices) ? voices : [])
    .filter((v) => v && typeof v.path === 'string' && v.path.trim())
    .map((v) => ({
      path: path.resolve(v.path),
      ...(v.text ? { text: String(v.text).trim().slice(0, 1000) } : {}),
    }));

  if (!cleanText && cleanImages.length === 0 && cleanFiles.length === 0 && cleanVoices.length === 0) {
    return null;
  }

  return {
    primaryId,
    idCandidates,
    svrCandidates,
    entry: {
      id: primaryId,
      from: from === 'bot' ? 'bot' : 'user',
      at: Number(at) || Date.now(),
      ...(cleanText ? { text: cleanText } : {}),
      ...(cleanImages.length > 0 ? { images: cleanImages } : {}),
      ...(cleanFiles.length > 0 ? { files: cleanFiles } : {}),
      ...(cleanVoices.length > 0 ? { voices: cleanVoices } : {}),
    },
  };
}

export function insertBuiltQuoteEntry(store, built) {
  if (!store || !built) return;
  if (!store.by_id) store.by_id = {};
  if (!store.by_svr) store.by_svr = {};
  store.by_id[built.primaryId] = built.entry;
  for (const aliasId of built.idCandidates.slice(1)) {
    store.by_svr[`approx:${aliasId}`] = built.primaryId;
  }
  for (const svr of built.svrCandidates) {
    store.by_svr[svr] = built.primaryId;
  }
}

/**
 * Persist one or more quote entries into <botDir>/data/state/quote_cache.json.
 * Best-effort: never throws so cache I/O cannot disrupt message polling or sending.
 */
export function recordQuoteEntries(botDir, rawItems, opts = {}) {
  const targetDir = path.resolve(botDir || process.cwd());
  const builtList = (Array.isArray(rawItems) ? rawItems : [rawItems])
    .map((item) => buildQuoteEntry(item))
    .filter(Boolean);
  if (builtList.length === 0) return false;

  try {
    const cache = loadQuoteCache(targetDir);
    for (const built of builtList) {
      insertBuiltQuoteEntry(cache, built);
    }
    pruneQuoteCache(cache, opts.nowMs || Date.now(), opts);
    writeQuoteCacheAtomic(getQuoteCachePath(targetDir), cache);
    return true;
  } catch (err) {
    console.warn(`[quote_cache] 写入引用缓存失败（已忽略）: ${err.message}`);
    return false;
  }
}

export function recordQuoteEntry(botDir, rawItem, opts = {}) {
  return recordQuoteEntries(botDir, [rawItem], opts);
}

function lookupEntryInStore(store, rawTargetIds, rawSvrIds) {
  if (!store || typeof store !== 'object') return null;
  const byId = store.by_id || {};
  const bySvr = store.by_svr || {};

  for (const rawId of rawTargetIds) {
    for (const cand of normalizeIdCandidates(rawId)) {
      if (byId[cand]) return byId[cand];
      const mapped = bySvr[`approx:${cand}`];
      if (mapped && byId[mapped]) return byId[mapped];
    }
  }
  for (const rawSvr of rawSvrIds) {
    for (const cand of normalizeIdCandidates(rawSvr)) {
      const mapped = bySvr[cand] || byId[`svr:${cand}`]?.id;
      if (mapped && byId[mapped]) return byId[mapped];
      if (byId[`svr:${cand}`]) return byId[`svr:${cand}`];
    }
  }
  return null;
}

function filterLiveMediaEntry(entry, botDir) {
  if (!entry || typeof entry !== 'object') {
    return { images: [], files: [], voices: [] };
  }
  const safeLive = (p) => isSafeQuotedMediaPath(p, botDir);
  const images = (Array.isArray(entry.images) ? entry.images : []).filter(safeLive);
  const files = (Array.isArray(entry.files) ? entry.files : []).filter((f) => f && safeLive(f.path));
  const voices = (Array.isArray(entry.voices) ? entry.voices : []).filter((v) => v && safeLive(v.path));
  return { images, files, voices };
}

/**
 * Resolve WeChat iLink item.ref_msg against same-batch entries, persistent quote_cache.json,
 * and optional inline ref_msg.message_item CDN media payload.
 */
export async function resolveQuotedMessage(refMsg, {
  botDir = process.cwd(),
  batchStore = null,
  downloadMedia = null,
} = {}) {
  if (!refMsg || typeof refMsg !== 'object') return null;
  const resolvedBotDir = path.resolve(botDir);
  const msgItem = (refMsg.message_item && typeof refMsg.message_item === 'object')
    ? refMsg.message_item
    : {};

  const rawTargetIds = [
    msgItem.msg_id,
    msgItem.message_id,
    refMsg.msg_id,
    refMsg.message_id,
    refMsg.refer_msg_id,
  ].filter((v) => v !== undefined && v !== null && String(v).trim() !== '');

  const rawSvrIds = [
    msgItem.svr_id,
    refMsg.svr_id,
  ].filter((v) => v !== undefined && v !== null && String(v).trim() !== '');

  const diskCache = loadQuoteCache(resolvedBotDir);
  const entry = lookupEntryInStore(batchStore, rawTargetIds, rawSvrIds)
    || lookupEntryInStore(diskCache, rawTargetIds, rawSvrIds);

  let { images, files, voices } = filterLiveMediaEntry(entry, resolvedBotDir);

  // On-the-fly fallback: if cache missed (or file was cleaned up) and ref_msg.message_item carries encrypted CDN media
  const hasLiveMedia = images.length > 0 || files.length > 0 || voices.length > 0;
  if (!hasLiveMedia && typeof downloadMedia === 'function') {
    if (msgItem.type === 2 && msgItem.image_item) {
      const imgPath = await downloadMedia(msgItem.image_item, '.jpg');
      if (imgPath && isSafeQuotedMediaPath(imgPath, resolvedBotDir)) images = [path.resolve(imgPath)];
    } else if (msgItem.type === 3 && msgItem.voice_item) {
      const voicePath = await downloadMedia(msgItem.voice_item, '.silk');
      const asrText = msgItem.voice_item.text ? String(msgItem.voice_item.text).trim() : '';
      if (voicePath && isSafeQuotedMediaPath(voicePath, resolvedBotDir)) {
        voices = [{ path: path.resolve(voicePath), ...(asrText ? { text: asrText } : {}) }];
      }
    } else if (msgItem.type === 4 && msgItem.file_item) {
      const fileName = msgItem.file_item.file_name || 'document.bin';
      const ext = path.extname(fileName) || '.bin';
      const filePath = await downloadMedia(msgItem.file_item, ext, fileName);
      if (filePath && isSafeQuotedMediaPath(filePath, resolvedBotDir)) {
        files = [{ path: path.resolve(filePath), name: fileName }];
      }
    } else if (msgItem.type === 5 && msgItem.video_item) {
      const videoPath = await downloadMedia(msgItem.video_item, '.mp4');
      if (videoPath && isSafeQuotedMediaPath(videoPath, resolvedBotDir)) {
        files = [{ path: path.resolve(videoPath), name: 'video.mp4' }];
      }
    }

    if ((images.length > 0 || files.length > 0 || voices.length > 0) && (rawTargetIds.length > 0 || rawSvrIds.length > 0)) {
      recordQuoteEntry(resolvedBotDir, {
        messageId: rawTargetIds[0] || null,
        svrId: rawSvrIds[0] || null,
        from: entry?.from || 'user',
        text: entry?.text || String(refMsg.title || '').trim(),
        images,
        files,
        voices,
      });
    }
  }

  const refTitle = String(refMsg.title || '').trim();
  const inlineItemText = (msgItem.type === 1 && msgItem.text_item?.text)
    ? String(msgItem.text_item.text).trim()
    : '';
  const cachedText = String(entry?.text || '').trim();
  const quotedText = cachedText || inlineItemText || refTitle;

  const partial = (refMsg.partial_text && typeof refMsg.partial_text === 'object')
    ? refMsg.partial_text
    : null;
  const fragment = (partial && (partial.start || partial.end))
    ? { start: String(partial.start || ''), end: String(partial.end || '') }
    : null;

  if (!quotedText && images.length === 0 && files.length === 0 && voices.length === 0 && !fragment) {
    return null;
  }

  return {
    hit: Boolean(entry),
    from: entry?.from || null,
    title: refTitle,
    quotedText,
    fragment,
    images,
    files,
    voices,
  };
}

export function formatQuotedMessageContext(resolved) {
  if (!resolved) return '';
  const lines = [];
  const senderNote = resolved.from === 'bot' ? '（机器人此前发送）' : '';

  if (resolved.quotedText) {
    lines.push(`[引用微信消息${senderNote}: ${resolved.quotedText}]`);
  } else if (resolved.images.length > 0 || resolved.files.length > 0 || resolved.voices.length > 0) {
    lines.push(`[引用微信历史媒体消息${senderNote}]`);
  }

  if (resolved.fragment && (resolved.fragment.start || resolved.fragment.end)) {
    lines.push(`[引用局部选段: "${resolved.fragment.start}…${resolved.fragment.end}"]`);
  }

  for (const imgPath of resolved.images) {
    lines.push(`[引用历史图片文件: ${imgPath}，请查看此被引用图片并结合用户追问处理]`);
  }
  for (const fileObj of resolved.files) {
    lines.push(`[引用历史文件: ${fileObj.path} (原文件名: ${fileObj.name})，请结合此被引用文件回答用户追问]`);
  }
  for (const voiceObj of resolved.voices) {
    const asrSuffix = voiceObj.text ? ` (语音转写: ${voiceObj.text})` : '';
    lines.push(`[引用历史语音原文件: ${voiceObj.path}${asrSuffix}]`);
  }

  return lines.join('\n');
}
