import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  sendWechatReply,
  sendWechatTyping,
  uploadAndSendWechatImage,
  uploadAndSendWechatFile,
  uploadAndSendWechatVideo,
  loadConfig,
  loadRuntimeState,
  saveRuntimeState,
  describeText,
  describePath,
  writeJsonAtomic,
} from '../wechat_reply.js';
import { raiseAlert } from '../alert.js';

const ALLOWED_DELIVERY_DOCS = /\.(md|html|htm|pdf|docx|doc|xlsx|xls|pptx|ppt|csv|txt|zip|tar\.gz|mp3|m4a|wav)$/i;
const ALLOWED_DELIVERY_VIDEOS = /\.(mp4|mov|m4v)$/i;
const IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;
const INTERNAL_DIRS = ['data/memory', 'data/memory-history', 'data/state', 'data/history', 'data/requests', '.agents'];
const MENTION_RE = /([^\s/\\`'"<>()（）【】「」《》：:，,；;]+\.(?:png|jpe?g|webp|gif|pdf|docx?|xlsx?|pptx?|csv|txt|zip|mp3|m4a|wav|mp4|mov|m4v))/gi;
const MENTION_SKIP_DIRS = new Set(['.venv', 'node_modules', '.git', '.agents', 'state', 'history', 'downloads', 'memory', 'inbox', 'alerts', 'reply-tags', 'clipper', 'cloud_cuts', 'tmp', 'temp', 'cache']);
const SENT_MEDIA_TTL_MS = 3600_000;
const RESEND_REQUEST = /再发|重发|重新发|没收到|收不到|发不出|打不开|看不了/;

export const CONVERSATION_LOST_NOTICE = '（提示：原来的会话没能接上，已经开了一个新会话，之前聊过的细节可能记不全了。）';

export const agentLoginNotice = (botName) => `${botName}这会儿连不上智能体（登录失效了），已经通知去处理了，稍后再试哦～`;

export const durationLabel = (ms) => (ms >= 60000 ? `${Math.round(ms / 60000)} 分钟` : `${Math.round(ms / 1000)} 秒`);

export function bjWhen(sec) {
  const ms = Number(sec) * 1000;
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms + 8 * 3600_000);
  const t = new Date(Date.now() + 8 * 3600_000);
  const hm = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  const days = Math.round((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate())) / 86400_000);
  return days === 0 ? `今天 ${hm}` : days === 1 ? `明天 ${hm}` : `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${hm}`;
}

export function timeoutNotice(userNickname, timeoutMs = Number(process.env.ROUTINE_AGENT_TIMEOUT_MS) || 60 * 60_000) {
  return `${userNickname}，这个任务做了 ${durationLabel(timeoutMs)}还没做完，按时间上限停掉了。停之前可能已经改了一部分文件、做了一部分事；要接着做，跟我说"接着做完"就行，也可以把任务拆小一点再发。`;
}

export function readStateAt(name, botRoot = process.cwd()) {
  if (path.resolve(botRoot) === path.resolve(process.cwd())) {
    return loadRuntimeState(name);
  }
  const p = path.join(botRoot, 'data', 'state', `${name}.json`);
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

export function writeStateAt(name, updates, botRoot = process.cwd()) {
  if (path.resolve(botRoot) === path.resolve(process.cwd())) {
    return saveRuntimeState(name, updates);
  }
  const p = path.join(botRoot, 'data', 'state', `${name}.json`);
  const next = { ...readStateAt(name, botRoot), ...updates };
  writeJsonAtomic(p, next);
  return next;
}

export function isExecutableOnPath(exe, env = process.env) {
  if (!exe) return false;
  if (exe.includes('/') || exe.includes(path.sep)) {
    try {
      fs.accessSync(exe, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  const dirs = String(env?.PATH || process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    try {
      fs.accessSync(path.join(dir, exe), fs.constants.X_OK);
      return true;
    } catch {}
  }
  return false;
}

export class PushRateLimiter {
  constructor({
    minIntervalMs = Number(process.env.ROUTINE_PUSH_MIN_INTERVAL_MS ?? 12000),
    maxPerWindow = Number(process.env.ROUTINE_PUSH_MAX_PER_WINDOW ?? 3),
    windowMs = Number(process.env.ROUTINE_PUSH_WINDOW_MS ?? 5 * 60 * 1000),
  } = {}) {
    this.lastPushTime = 0;
    this.pushTimestamps = [];
    this.minIntervalMs = minIntervalMs;
    this.maxPerWindow = maxPerWindow;
    this.windowMs = windowMs;
  }

  isCoolingDown() {
    const now = Date.now();
    this.pushTimestamps = this.pushTimestamps.filter((t) => now - t < this.windowMs);
    if (this.pushTimestamps.length >= this.maxPerWindow) {
      const oldest = this.pushTimestamps[0];
      return Math.max(0, Math.ceil((this.windowMs - (now - oldest) + 1500) / 1000));
    }
    return 0;
  }

  async acquirePermission() {
    const now = Date.now();
    this.pushTimestamps = this.pushTimestamps.filter((t) => now - t < this.windowMs);

    if (this.pushTimestamps.length >= this.maxPerWindow) {
      const oldest = this.pushTimestamps[0];
      const waitTime = this.windowMs - (now - oldest) + 1500;
      console.warn(`[防封流控触发]: 5分钟内主动推送已达上限(${this.maxPerWindow}条)，安全冷却 ${Math.ceil(waitTime / 1000)} 秒...`);
      await new Promise((r) => setTimeout(r, waitTime));
    }

    const elapsed = Date.now() - this.lastPushTime;
    if (elapsed < this.minIntervalMs) {
      const waitTime = this.minIntervalMs - elapsed;
      console.log(`[防封冷却]: 间隔保护，等待 ${waitTime}ms 后再下发微信消息...`);
      await new Promise((r) => setTimeout(r, waitTime));
    }

    this.lastPushTime = Date.now();
    this.pushTimestamps.push(this.lastPushTime);
  }
}

export function isDeliverableFile(filePath) {
  if (!ALLOWED_DELIVERY_DOCS.test(filePath)) return false;
  const lower = filePath.toLowerCase();
  if (
    lower.includes('/.system_generated/') ||
    lower.includes('/node_modules/') ||
    lower.includes('/.git/') ||
    lower.includes('config.') ||
    lower.includes('package.json') ||
    lower.endsWith('gemini.md') ||
    lower.endsWith('agents.md') ||
    lower.endsWith('soul.md') ||
    lower.endsWith('identity.md') ||
    lower.endsWith('user.md') ||
    lower.endsWith('tools.md') ||
    lower.endsWith('memory.md') ||
    lower.endsWith('heartbeat.md') ||
    lower.endsWith('readme.md') ||
    lower.endsWith('skill.md')
  ) {
    return false;
  }
  return true;
}

export function isInternalPath(p, botRoot = process.cwd()) {
  let real = p;
  try { real = fs.realpathSync(p); } catch {}
  let rootReal = botRoot;
  try { rootReal = fs.realpathSync(botRoot); } catch {}
  return INTERNAL_DIRS.some(
    (d) => real.startsWith(path.join(botRoot, d) + path.sep) || real.startsWith(path.join(rootReal, d) + path.sep)
  );
}

export function isPathAllowedForThisBot(p, botRoot = process.cwd()) {
  let real;
  try {
    real = fs.realpathSync(p);
  } catch {
    return false;
  }
  let rootReal = botRoot;
  try { rootReal = fs.realpathSync(botRoot); } catch {}
  if (real.startsWith(botRoot + path.sep) || real.startsWith(rootReal + path.sep)) {
    return true;
  }
  const botsParent = path.dirname(rootReal);
  if (botsParent !== '/' && real.startsWith(botsParent + path.sep)) {
    return false;
  }
  if (real.startsWith('/tmp/')) {
    try {
      return fs.statSync(real).uid === process.getuid();
    } catch {
      return false;
    }
  }
  return false;
}

const INLINE_MEDIA_EXT_END_RE = /\.(?:tar\.gz|jpg|jpeg|png|gif|webp|pdf|docx|doc|xlsx|xls|pptx|ppt|csv|txt|zip|md|html|htm|mp4|mov|m4v|mp3|m4a|wav)/gi;

function resolveExistingCandidatePath(rawCandidate) {
  let cand = String(rawCandidate || '').trim();
  if (!cand) return '';
  if (fs.existsSync(cand)) return cand;
  for (let i = 0; i < 6 && cand; i += 1) {
    const next = cand.replace(/['"`,;。，；！!？?\]>）)】」』]+$/, '');
    if (next !== cand) {
      cand = next;
      if (fs.existsSync(cand)) return cand;
      continue;
    }
    if (cand.endsWith(')')) {
      const opens = (cand.match(/\(/g) || []).length;
      const closes = (cand.match(/\)/g) || []).length;
      if (closes > opens) {
        cand = cand.slice(0, -1);
        if (fs.existsSync(cand)) return cand;
        continue;
      }
    }
    break;
  }
  // Handle inline Chinese/Markdown prose pasted directly after extension without whitespace (e.g. "（file:///.../a.mp4）请查收")
  const endOffsets = [];
  for (const m of cand.matchAll(INLINE_MEDIA_EXT_END_RE)) {
    endOffsets.push(m.index + m[0].length);
  }
  for (let i = endOffsets.length - 1; i >= 0; i -= 1) {
    const prefix = cand.slice(0, endOffsets[i]);
    if (prefix && fs.existsSync(prefix)) return prefix;
  }
  return cand;
}

export function extractMediaPaths(text, botRoot = process.cwd()) {
  const isIncomingWechatMedia = (filepath) => /\/downloads\/wechat\//i.test(filepath.split(path.sep).join('/'));
  const isExplicitOnlyVideoDir = (filepath) =>
    /(?:^|\/)data\/(?:downloads\/(?:douyin|bilibili|xiaohongshu)|clipper)\//i.test(filepath.split(path.sep).join('/'))
    || /(?:^|\/)downloads\/(?:douyin|bilibili|xiaohongshu)\//i.test(filepath.split(path.sep).join('/'));

  if (!text) return { images: [], files: [], videos: [] };
  const images = new Set();
  const files = new Set();
  const videos = new Set();

  const classify = (rawPath, { explicitFileUri = false } = {}) => {
    const p = resolveExistingCandidatePath(rawPath);
    if (!p) return;
    if (!isPathAllowedForThisBot(p, botRoot) || isIncomingWechatMedia(p) || isInternalPath(p, botRoot)) return;
    if (!explicitFileUri && ALLOWED_DELIVERY_VIDEOS.test(p) && isExplicitOnlyVideoDir(p)) return;
    try {
      const stats = fs.statSync(p);
      if (!stats.isFile()) return;
      const isRecent = explicitFileUri || (Date.now() - stats.mtimeMs) < 600000;
      if (!isRecent) return;
      if (/\.(jpg|jpeg|png|gif|webp)$/i.test(p)) {
        images.add(p);
      } else if (ALLOWED_DELIVERY_VIDEOS.test(p)) {
        videos.add(p);
      } else if (isDeliverableFile(p)) {
        files.add(p);
      }
    } catch {}
  };

  for (const m of text.matchAll(/^[ \t]*file:\/\/(\/[^\r\n]+?)[ \t]*$/gim)) {
    classify(m[1], { explicitFileUri: true });
  }

  const fileUrlRegex = /file:\/\/(\/[^\s"<>\r\n]+)/gi;
  for (const m of text.matchAll(fileUrlRegex)) {
    classify(m[1], { explicitFileUri: true });
  }

  const absPathRegex = /(\/(?:srv|root|tmp)[^\s\)\"\'\<\>]+?\.(?:jpg|jpeg|png|gif|webp|pdf|docx|doc|xlsx|xls|pptx|ppt|csv|txt|zip|tar\.gz|md|html|htm|mp4|mov|m4v|mp3|m4a|wav))/gi;
  for (const m of text.matchAll(absPathRegex)) classify(m[1], { explicitFileUri: false });

  const quotedPathRegex = /[`"'](\/(?:srv|root|tmp)[^`"'\r\n]+?\.(?:jpg|jpeg|png|gif|webp|pdf|docx|doc|xlsx|xls|pptx|ppt|csv|txt|zip|tar\.gz|md|html|htm|mp4|mov|m4v|mp3|m4a|wav))[`"']/gi;
  for (const m of text.matchAll(quotedPathRegex)) classify(m[1].trim(), { explicitFileUri: false });

  return {
    images: Array.from(images),
    files: Array.from(files),
    videos: Array.from(videos),
  };
}

export function findTurnFilesByName(names, sinceMs, botRoot = process.cwd()) {
  const found = new Map();
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!MENTION_SKIP_DIRS.has(e.name)) walk(p, depth + 1);
        continue;
      }
      if (!e.isFile() || !names.has(e.name)) continue;
      try {
        const t = fs.statSync(p).mtimeMs;
        if (t >= sinceMs && (!found.has(e.name) || found.get(e.name).t < t)) found.set(e.name, { p, t });
      } catch {}
    }
  };
  walk(botRoot, 0);
  return [...found.values()].map((x) => x.p);
}

export function agyTurnImages(conversationId, sinceMs, botRoot = process.cwd()) {
  const out = [];
  const scan = (dir, re) => {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      if (!re.test(n)) continue;
      const p = path.join(dir, n);
      try {
        const st = fs.statSync(p);
        if (st.isFile() && st.mtimeMs >= sinceMs) out.push({ p, t: st.mtimeMs });
      } catch {}
    }
  };
  if (conversationId) {
    scan(path.join(process.env.HOME || '', '.gemini', 'antigravity-cli', 'brain', String(conversationId)), /_\d{13}\.(png|jpe?g|webp)$/i);
  }
  scan(path.join(botRoot, 'data', 'images'), IMAGE_RE);
  return out;
}

export function attachTurnMedia(reply, sinceMs, drawnImages = [], botRoot = process.cwd()) {
  const text = String(reply || '');
  const have = extractMediaPaths(text, botRoot);
  const haveAll = new Set([...have.images, ...have.files, ...have.videos]);
  const add = [];
  const names = new Set();
  for (const m of text.matchAll(MENTION_RE)) {
    if (m.index > 0 && /[\/\\]/.test(text[m.index - 1])) continue;
    names.add(m[1]);
  }
  if (names.size) {
    for (const p of findTurnFilesByName(names, sinceMs, botRoot)) {
      if (ALLOWED_DELIVERY_VIDEOS.test(p)) continue;
      if (!haveAll.has(p)) add.push(p);
    }
  }
  if (!have.images.length && !add.some((p) => IMAGE_RE.test(p)) && drawnImages.length) {
    const latest = [...drawnImages].sort((a, b) => a.t - b.t).pop().p;
    if (latest.startsWith(botRoot + path.sep)) add.push(latest);
    else {
      const dir = path.join(botRoot, 'data', 'images');
      fs.mkdirSync(dir, { recursive: true });
      const dest = path.join(dir, path.basename(latest).replace(/_\d{13}(\.[a-z]+)$/i, '$1'));
      fs.copyFileSync(latest, dest);
      add.push(dest);
    }
  }
  if (!add.length) return text;
  console.log(`[补发] 回复里没写完整路径，系统补上：${add.map((p) => describePath(p)).join('、')}`);
  return `${text}\n${add.map((p) => `file://${p}`).join('\n')}`;
}

export function newReplyTagsFile(botRoot = process.cwd()) {
  const dir = path.join(botRoot, 'data', 'state', 'reply-tags');
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  return path.join(dir, `${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
}

export function peekReplyTags(file) {
  try {
    const tags = [];
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const tag = line.trim();
      if (/^[A-Za-z0-9一-龥_-]{1,12}$/.test(tag) && !tags.includes(tag)) tags.push(tag);
    }
    return tags.slice(0, 3);
  } catch {
    return [];
  }
}

export function takeReplyTags(file) {
  const tags = peekReplyTags(file);
  try { fs.unlinkSync(file); } catch {}
  return tags;
}

export const withReplyTags = (tags, text) => (tags && tags.length ? `${tags.map((t) => `【${t}】`).join('')}${text}` : text);

export function cleanOldReplyTags(botRoot = process.cwd()) {
  const dir = path.join(botRoot, 'data', 'state', 'reply-tags');
  try {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      if (Date.now() - fs.statSync(p).mtimeMs > 86400_000) fs.unlinkSync(p);
    }
  } catch {}
}

export function lastRotationBoundary(now = Date.now()) {
  const rotateAtMinutes = Number(process.env.ROUTINE_ROTATE_AT_MINUTES || 210);
  const bj = new Date(now + 8 * 3600000);
  let boundary = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()) - 8 * 3600000 + rotateAtMinutes * 60000;
  if (boundary > now) boundary -= 86400000;
  return boundary;
}

export function conversationRotationReason(state, convId) {
  if (!convId) return null;
  const startedAt = Number(state?.conversation_started_at) || 0;
  if (startedAt < lastRotationBoundary()) return '已经过了凌晨整理记忆的时间';
  const rotateMaxTokens = Number(process.env.ROUTINE_ROTATE_MAX_TOKENS) || 80000;
  const tokens = Number(state?.conversation_tokens) || 0;
  if (tokens > rotateMaxTokens) return `会话已经有 ${(tokens / 10000).toFixed(1)} 万 token`;
  const rotateMaxBytes = Number(process.env.ROUTINE_ROTATE_MAX_BYTES) || 20 * 1024 * 1024;
  try {
    const db = path.join(process.env.HOME || '', '.gemini', 'antigravity-cli', 'conversations', `${convId}.db`);
    const size = fs.statSync(db).size;
    if (size > rotateMaxBytes) return `会话库已经有 ${(size / 1048576).toFixed(1)}MB`;
  } catch {}
  return null;
}

export function formatFriendlyError(execErr, botName, userNickname) {
  const msg = String(execErr?.message || execErr || '');
  if (/503|UNAVAILABLE|No capacity available|overloaded/i.test(msg)) {
    return `${userNickname}，AI 模型服务器当前网络负载较高（正在排队），小助理的大脑正在稍作缓冲～请您稍等 1~2 分钟再发我试下～`;
  }
  if (/429|RESOURCE_EXHAUSTED|rate limit|quota/i.test(msg)) {
    return `${userNickname}，智能体这会儿触发了用量或频率限制，这次没处理成，请稍后再发我一次试试～`;
  }
  if (/stream idle timeout|context deadline exceeded|timeout|SIGTERM/i.test(msg)) {
    return `${userNickname}，由于该任务内容较长，处理耗时超过了网络保护上限，稍候您可以精简一下内容或分段发我试下～`;
  }
  if (/prepare failed/i.test(msg)) {
    return `${userNickname}，微信消息窗口已休眠，请您在微信中回复任意文字即可重新激活对话～`;
  }
  if (/exit 1|exit [0-9]|status ERROR|Agent processing failed/i.test(msg)) {
    return `${userNickname}，刚才处理这段内容时中断了，这次没处理成。您换个更简洁的问法，或者稍后再发我一次试试～`;
  }
  return `${userNickname}，刚才的任务没处理成，您稍后再发我一次试试～`;
}

function mediaKey(p) {
  try {
    const st = fs.statSync(p);
    return crypto.createHash('sha1').update(`${p}|${st.mtimeMs}|${st.size}`).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

function recentSentMedia(botRoot = process.cwd()) {
  const now = Date.now();
  return (readStateAt('sent_media', botRoot).items || []).filter((x) => now - x.at < SENT_MEDIA_TTL_MS);
}

export function unsentMedia(media, userText, botRoot = process.cwd()) {
  if (RESEND_REQUEST.test(userText || '')) return media;
  const sent = new Set(recentSentMedia(botRoot).map((x) => x.key));
  const keep = (list = []) => list.filter((p) => {
    if (!sent.has(mediaKey(p))) return true;
    console.log(`[媒体去重]: ${describePath(p)} 1 小时内已经发过，这次只发文字`);
    return false;
  });
  return { images: keep(media.images), videos: keep(media.videos), files: keep(media.files) };
}

export function markMediaSent(p, botRoot = process.cwd()) {
  const key = mediaKey(p);
  if (key) writeStateAt('sent_media', { items: [...recentSentMedia(botRoot), { key, at: Date.now() }].slice(-200) }, botRoot);
}

export function createDeliverer({ botRoot = process.cwd(), pushRateLimiter = new PushRateLimiter(), appendLog = () => {} } = {}) {
  return async function deliver(toUserId, contextToken, textReply, rawAgentReply, isAsyncCallback = false, userText = '') {
    const customCfg = path.resolve(botRoot) === path.resolve(process.cwd()) ? null : path.join(botRoot, 'config.json');
    const config = loadConfig(customCfg);
    const plainReply = textReply;

    if (isAsyncCallback) {
      await pushRateLimiter.acquirePermission();
    }

    try {
      await sendWechatReply(toUserId, contextToken, plainReply, config, { botDir: botRoot });
      console.log(`[已成功将${isAsyncCallback ? '异步' : '同步'}文本发送至微信]`);
      appendLog(`AI回复(${isAsyncCallback ? '后台回调' : '实时'}): ${plainReply}`);
    } catch (replyErr) {
      console.error('[回复微信文本失败]:', replyErr.message);
      raiseAlert('reply_failed', `一条回复没发出去：${replyErr.message}`);
    }

    const media = unsentMedia(extractMediaPaths(rawAgentReply || textReply, botRoot), userText, botRoot);

    if (media.images && media.images.length > 0) {
      const latestImg = media.images[media.images.length - 1];
      try {
        if (isAsyncCallback) await pushRateLimiter.acquirePermission();
        console.log(`[正在上传并发送图片至微信]: ${describePath(latestImg)}`);
        await uploadAndSendWechatImage(toUserId, contextToken, latestImg, config, { botDir: botRoot });
        markMediaSent(latestImg, botRoot);
        console.log(`[已成功将图片卡片发送至微信]: ${describePath(latestImg)}`);
      } catch (imgErr) {
        console.error('[发送微信图片卡片失败]:', imgErr.message);
      }
    }

    if (media.videos && media.videos.length > 0) {
      const latestVideo = media.videos[media.videos.length - 1];
      try {
        if (isAsyncCallback) await pushRateLimiter.acquirePermission();
        console.log(`[正在上传并发送原生视频卡片至微信]: ${describePath(latestVideo)}`);
        const sent = await uploadAndSendWechatVideo(toUserId, contextToken, latestVideo, config, { botDir: botRoot });
        markMediaSent(latestVideo, botRoot);
        if (sent?.fallback) {
          console.log(`[视频卡片没发成，改成文件发了]: ${describePath(latestVideo)}`);
          const note = '（这个视频的播放卡片微信那边没传上去，先按文件发你了，点开一样能看。要卡片的话，过一会儿跟我说"再发一次"。）';
          try {
            if (isAsyncCallback) await pushRateLimiter.acquirePermission();
            await sendWechatReply(toUserId, contextToken, note, config, { botDir: botRoot });
            appendLog(`AI回复(提示): ${note}`);
          } catch (noteErr) {
            console.error('[视频改成文件发的提示没发出去]:', noteErr.message);
          }
        } else {
          console.log(`[已成功将原生视频卡片发送至微信]: ${describePath(latestVideo)}`);
        }
      } catch (vidErr) {
        console.error('[发送微信原生视频卡片失败]:', vidErr.message);
      }
    }

    if (media.files && media.files.length > 0) {
      const latestFile = media.files[media.files.length - 1];
      try {
        if (isAsyncCallback) await pushRateLimiter.acquirePermission();
        console.log(`[正在上传并发送文件至微信]: ${describePath(latestFile)}`);
        await uploadAndSendWechatFile(toUserId, contextToken, latestFile, config, { botDir: botRoot });
        markMediaSent(latestFile, botRoot);
        console.log(`[已成功将文件发送至微信]: ${describePath(latestFile)}`);
      } catch (fileErr) {
        console.error('[发送微信文件失败]:', fileErr.message);
      }
    }
  };
}

export async function deliverResultToWechat(toUserId, contextToken, textReply, rawAgentReply, isAsyncCallback = false, userText = '', opts = {}) {
  return createDeliverer(opts)(toUserId, contextToken, textReply, rawAgentReply, isAsyncCallback, userText);
}

export async function deliverFastTurnResult({
  raceResult,
  brainLabel,
  fromUserId,
  contextToken,
  messageText,
  config,
  deliver,
  rememberConversation,
  formatSyncError,
}) {
  let plainReply = '';
  let rawReply = '';
  if (raceResult.err) {
    console.error('[runAgent 异常]:', raceResult.err.message);
    plainReply = formatSyncError(raceResult.err);
  } else {
    rawReply = raceResult.res.reply;
    plainReply = rawReply;
    rememberConversation(raceResult.res);
  }
  if (!plainReply || !plainReply.trim()) plainReply = '收到你的消息了，正在处理中。';
  if (raceResult.res?.resumeFailed) plainReply = `${plainReply}\n\n${CONVERSATION_LOST_NOTICE}`;
  plainReply = withReplyTags(raceResult.res?.tags || raceResult.err?.tags, plainReply);
  if (raceResult.res?.notice) plainReply = `${plainReply.trimEnd()}\n\n${raceResult.res.notice}`;
  console.log(`[${brainLabel} 回复]: ${describeText(plainReply)}`);
  if (fromUserId && contextToken) {
    await deliver(fromUserId, contextToken, plainReply, rawReply, false, messageText);
    await sendWechatTyping(fromUserId, contextToken, 2, config);
  }
}

export async function runBackgroundTurnDelivery({
  agentPromise,
  fromUserId,
  contextToken,
  messageText,
  userNickname,
  botName,
  taskLabel,
  startedAt,
  replyTagsFile,
  config,
  pushRateLimiter,
  appendLog = () => {},
  deliver,
  rememberConversation,
  formatBackgroundError,
  onSettled = () => {},
}) {
  const handoverNotice = `${userNickname}，这个要多花点时间，${botName}在后台接着弄，好了马上发你～`;
  if (fromUserId && contextToken) {
    try {
      await sendWechatReply(fromUserId, contextToken, handoverNotice, config);
      await sendWechatTyping(fromUserId, contextToken, 2, config);
      appendLog(`[后台接管预告]: ${handoverNotice}`);
      console.log('✅ [已向微信下发后台接管预告 (第 1 条消息)]');
    } catch (e) {
      console.warn('[发送接管预告异常]:', e.message);
    }
  }

  const progressPingMs = Number(process.env.ROUTINE_PROGRESS_PING_MS) || 15 * 60_000;
  const progressPingMax = process.env.ROUTINE_PROGRESS_PING_MAX !== undefined ? Number(process.env.ROUTINE_PROGRESS_PING_MAX) : 3;
  let pingsSent = 0;
  const pingTimer = progressPingMax > 0 ? setInterval(async () => {
    if (pingsSent >= progressPingMax) return clearInterval(pingTimer);
    pingsSent++;
    const minutes = Math.max(1, Math.round((Date.now() - startedAt) / 60000));
    const text = withReplyTags(peekReplyTags(replyTagsFile), `${userNickname}，还在做，已经 ${minutes} 分钟了，好了马上发你～`);
    try {
      await pushRateLimiter.acquirePermission();
      const latestConfig = loadConfig();
      await sendWechatReply(
        latestConfig.authorized_user_id || fromUserId,
        contextToken || loadRuntimeState('forwarder').last_context_token,
        text,
        latestConfig
      );
      appendLog(`[后台进度]: ${text}`);
      console.log(`⏳ [已报进度 ${pingsSent}/${progressPingMax}]: ${minutes} 分钟`);
    } catch (e) {
      console.warn('[后台进度没发出去，这个任务不再报进度]:', e.message);
      clearInterval(pingTimer);
    }
  }, progressPingMs) : null;
  const stopPings = () => { if (pingTimer) clearInterval(pingTimer); };
  const withConversationNotice = (res, text) => (res?.resumeFailed ? `${text}\n\n${CONVERSATION_LOST_NOTICE}` : text);

  const background = agentPromise
    .then(async (agentRes) => {
      stopPings();
      try {
        console.log(`\n🎉 [后台长任务执行成功]: ${taskLabel}`);
        const rawReply = agentRes.reply;
        rememberConversation(agentRes);
        const latestConfig = loadConfig();
        const toUser = latestConfig.authorized_user_id || fromUserId;
        const targetToken = contextToken || loadRuntimeState('forwarder').last_context_token;
        const headerPrefix = `🔔 【后台任务完成通知】\n${userNickname}，您交办的长任务已全部处理完成：\n\n`;
        let finalReply = withReplyTags(agentRes.tags, headerPrefix + withConversationNotice(agentRes, rawReply));
        if (agentRes.notice) finalReply = `${finalReply.trimEnd()}\n\n${agentRes.notice}`;
        await deliver(toUser, targetToken, finalReply, rawReply, true, messageText);
        console.log('✅ [后台长任务结果已成功推送至微信 (第 2 条消息)]\n');
      } catch (postErr) {
        console.error('[后台任务结果交付异常]:', postErr.message);
      }
    })
    .catch(async (execErr) => {
      stopPings();
      try {
        console.error(`❌ [后台长任务执行异常]: ${taskLabel}`, execErr.message);
        const latestConfig = loadConfig();
        const toUser = latestConfig.authorized_user_id || fromUserId;
        const targetToken = contextToken || loadRuntimeState('forwarder').last_context_token;
        const errorNotice = formatBackgroundError(execErr);
        await deliver(toUser, targetToken, withReplyTags(execErr.tags, errorNotice), '', true, messageText);
      } catch (postErr) {
        console.error('[后台异常通知发送失败]:', postErr.message);
      }
    })
    .finally(() => {
      stopPings();
      onSettled();
    });
  return { background };
}
