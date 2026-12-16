import fs from 'node:fs';
import path from 'node:path';
import {
  isResetEntry,
  loadTopicsConfig,
  capForLoading,
  MEMORY_MAX_CHARS,
  TOPIC_MAX_CHARS,
  MAX_TOPICS_PER_MESSAGE,
  TIMELINE_LOAD_MAX_CHARS,
  LIBRARY_DIR,
  TIMELINE_DIR,
} from '../memory_config.js';

export const FULL_REPLIES_ON_NEW_SESSION = 2;
export const FULL_REPLY_MAX_CHARS = 2000;

const TIME_QUESTION = /上上?个?月|上上?周|上个?星期|上次|那天|那次|当时|前几天|前阵子|前段时间|去年|几号|哪天|哪一天|什么时候|多久以前|(?:之前|以前)(?:说|聊|讲|定|提|问|做)|\d{1,2}\s*月\s*\d{1,2}\s*[日号]|\d{1,2}\s*月份/;

export function getBeijingDateStr(offsetDays = 0, now = Date.now()) {
  const d = new Date(now + offsetDays * 86400000);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const obj = {};
  for (const p of parts) obj[p.type] = p.value;
  return `${obj.year}-${obj.month}-${obj.day}`;
}

export function getDailyLogPath(offsetDays = 0, botRoot = process.cwd()) {
  const dateStr = getBeijingDateStr(offsetDays);
  return path.join(botRoot, 'data', 'history', `chat_${dateStr}.log`);
}

export function createChatLogger(botRoot = process.cwd()) {
  const dataDir = path.join(botRoot, 'data');
  const historyDir = path.join(dataDir, 'history');
  if (!fs.existsSync(historyDir)) {
    try { fs.mkdirSync(historyDir, { recursive: true }); } catch {}
  }
  const logFile = path.join(dataDir, 'chat_history.log');
  const writeLog = (line) => {
    const timestamp = new Date().toISOString();
    const entry = `[${timestamp}] ${line}\n`;
    try {
      fs.mkdirSync(historyDir, { recursive: true });
      fs.appendFileSync(getDailyLogPath(0, botRoot), entry, 'utf-8');
    } catch (err) {
      console.warn('[写入按天切片日志失败]:', err.message);
    }
    try {
      fs.appendFileSync(logFile, entry, 'utf-8');
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > 3 * 1024 * 1024) {
        const content = fs.readFileSync(logFile, 'utf-8');
        const lines = content.split('\n');
        const trimmed = lines.slice(Math.floor(lines.length / 2)).join('\n');
        fs.writeFileSync(logFile, trimmed, 'utf-8');
      }
    } catch {}
  };
  writeLog.appendLog = writeLog;
  return writeLog;
}

export function appendLog(line, botRoot = process.cwd()) {
  return createChatLogger(botRoot)(line);
}

export function parseTurnsFromLog(filePath, maxTurns = 10) {
  if (!fs.existsSync(filePath)) return { turns: [], hitReset: false };
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const lines = raw.split(/\n(?=\[\d{4}-\d{2}-\d{2}T)/);
    const parsedTurns = [];

    for (let i = lines.length - 1; i >= 0 && parsedTurns.length < maxTurns; i--) {
      const block = lines[i].trim();
      if (!block) continue;

      if (isResetEntry(block)) {
        return { turns: parsedTurns, hitReset: true };
      }
      if (block.includes('[后台接管预告]')) {
        continue;
      }

      const userMatch = block.match(/\[.*?\]\s*微信接收\s*\([^)]+\):\s*([\s\S]*)/);
      if (userMatch) {
        const text = userMatch[1].trim();
        if (text) parsedTurns.unshift({ role: '用户', text });
        continue;
      }

      const aiMatch = block.match(/\[.*?\]\s*AI回复(?:\([^)]*\))?:\s*([\s\S]*)/);
      if (aiMatch) {
        let text = aiMatch[1].trim();
        text = text.replace(/^🔔\s*【后台任务完成通知】\s*[\r\n]*/, '');
        text = text.replace(/^[^\n]*您交办的长任务已全部处理完成[^\n]*[\r\n]*/, '');
        const condensed = text.split('\n').map((l) => l.trim()).filter(Boolean).join(' ').slice(0, 200);
        if (condensed) {
          parsedTurns.unshift({ role: '助手', text: condensed + (text.length > 200 ? '...' : ''), full: text.trim() });
        }
        continue;
      }
    }
    return { turns: parsedTurns, hitReset: false };
  } catch {
    return { turns: [], hitReset: false };
  }
}

export function getRecentChatContext(maxRounds = 5, { fullReplies = 0, botRoot = process.cwd() } = {}) {
  const neededTurns = maxRounds * 2;
  const todayFile = getDailyLogPath(0, botRoot);
  const yesterdayFile = getDailyLogPath(-1, botRoot);
  const legacyLogFile = path.join(botRoot, 'data', 'chat_history.log');

  const today = parseTurnsFromLog(todayFile, neededTurns);
  let turns = today.turns;
  let hitReset = today.hitReset;

  if (!hitReset && turns.length < neededTurns && fs.existsSync(yesterdayFile)) {
    const yesterday = parseTurnsFromLog(yesterdayFile, neededTurns - turns.length);
    turns = [...yesterday.turns, ...turns];
    hitReset = yesterday.hitReset;
  }

  if (!hitReset && turns.length === 0 && fs.existsSync(legacyLogFile)) {
    turns = parseTurnsFromLog(legacyLogFile, neededTurns).turns;
  }

  if (turns.length > 0) {
    const replyIdx = turns.map((t, i) => (t.full ? i : -1)).filter((i) => i >= 0);
    const fullIdx = new Set(fullReplies > 0 ? replyIdx.slice(-fullReplies) : []);
    const formatted = turns.map((t, i) => {
      if (!fullIdx.has(i) || t.full === t.text) return `- ${t.role}: ${t.text}`;
      const chars = [...t.full];
      const body = chars.length > FULL_REPLY_MAX_CHARS
        ? `${chars.slice(0, FULL_REPLY_MAX_CHARS).join('')}…（这条回复共 ${chars.length} 字，后面省略）`
        : t.full;
      return `- ${t.role}（回复全文）: ${body}`;
    }).join('\n');
    return `\n\n【最近对话历史上下文 (跨天连续记忆)】：\n${formatted}\n`;
  }
  return '';
}

export function matchesKeyword(text, keyword) {
  const k = String(keyword).toLowerCase();
  if (!k) return false;
  if (/^[a-z0-9]+$/.test(k)) return new RegExp(`(^|[^a-z])${k}($|[^a-z])`).test(text);
  return text.includes(k);
}

export function recentUserTexts(count, currentText, botRoot = process.cwd()) {
  const today = parseTurnsFromLog(getDailyLogPath(0, botRoot), 30);
  let turns = today.turns;
  if (!today.hitReset && turns.filter((t) => t.role === '用户').length <= count) {
    turns = [...parseTurnsFromLog(getDailyLogPath(-1, botRoot), 30).turns, ...turns];
  }
  const users = turns.filter((t) => t.role === '用户').map((t) => t.text);
  if (users.length && users[users.length - 1] === String(currentText || '').trim()) users.pop();
  return users.slice(-count);
}

export function loadTopicMemory(messageText, botRoot = process.cwd()) {
  const topicsDir = path.join(botRoot, 'data', 'memory', 'topics');
  const current = String(messageText || '').toLowerCase();
  const earlier = recentUserTexts(2, messageText, botRoot).join('\n').toLowerCase();
  const hits = [];
  for (const topic of loadTopicsConfig(botRoot)) {
    const now = topic.keywords.filter((k) => matchesKeyword(current, k)).length;
    const before = now ? 0 : topic.keywords.filter((k) => matchesKeyword(earlier, k)).length;
    if (!now && !before) continue;
    let content = '';
    try { content = fs.readFileSync(path.join(topicsDir, topic.file), 'utf-8').trim(); } catch {}
    if (content) hits.push({ ...topic, content, score: now * 100 + before });
  }
  if (!hits.length) return '';
  const ranked = [...hits].sort((a, b) => b.score - a.score);
  const chosen = ranked.slice(0, MAX_TOPICS_PER_MESSAGE);
  const sections = chosen.map((t) => {
    const { text: content, truncated } = capForLoading(t.content, TOPIC_MAX_CHARS);
    if (truncated) console.warn(`[专题分卷] ${t.file} 超过上限太多，这次只带了前 ${TOPIC_MAX_CHARS * 2} 字`);
    return `【${t.name} (${t.file})】：\n${content}`;
  });
  const left = ranked.slice(MAX_TOPICS_PER_MESSAGE);
  if (left.length) {
    sections.push(`（这次也提到了${left.map((t) => `「${t.name}」`).join('')}，没有带上；需要时读 ${left.map((t) => `data/memory/topics/${t.file}`).join('、')}）`);
  }
  return `\n\n${sections.join('\n\n')}\n`;
}

export function loadTimeline(messageText, botRoot = process.cwd()) {
  const text = String(messageText || '');
  if (!TIME_QUESTION.test(text)) return '';
  let files = [];
  try {
    files = fs.readdirSync(path.join(botRoot, TIMELINE_DIR)).filter((f) => /^\d{4}-\d{2}\.md$/.test(f)).sort().reverse();
  } catch {
    return '';
  }
  if (!files.length) return '';
  const month = text.match(/(\d{1,2})\s*月/);
  if (month) {
    const mm = `-${String(Number(month[1])).padStart(2, '0')}.md`;
    const hit = files.find((f) => f.endsWith(mm));
    if (hit) files = [hit, ...files.filter((f) => f !== hit)];
  }
  const parts = [];
  let left = TIMELINE_LOAD_MAX_CHARS;
  for (const f of files) {
    if (left <= 200) break;
    let content = '';
    try { content = fs.readFileSync(path.join(botRoot, TIMELINE_DIR, f), 'utf-8').trim(); } catch {}
    if (!content) continue;
    const chars = [...content];
    const piece = chars.length > left ? `…（前面省略）\n${chars.slice(chars.length - left).join('')}` : content;
    parts.push(`[${f.replace(/\.md$/, '')}]\n${piece}`);
    left -= Math.min(chars.length, left);
  }
  return parts.length ? `\n\n【大事记（data/memory/timeline/，按月）】：\n${parts.join('\n\n')}\n` : '';
}

export function libraryHint(botRoot = process.cwd()) {
  const root = path.join(botRoot, LIBRARY_DIR);
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return ''; }
  const shelves = [];
  let loose = 0;
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith('.')) continue;
    if (e.isDirectory()) {
      let n = 0;
      try { n = fs.readdirSync(path.join(root, e.name)).filter((f) => f.endsWith('.md')).length; } catch {}
      if (n) shelves.push(`${e.name}/（${n} 个文件）`);
    } else if (e.isFile() && e.name.endsWith('.md')) {
      loose++;
    }
  }
  if (loose) shelves.push(`另有 ${loose} 个文件`);
  if (!shelves.length) return '';
  return `\n\n（资料库 ${LIBRARY_DIR}/：${shelves.slice(0, 12).join('、')}${shelves.length > 12 ? ' 等' : ''}。专题里写着"细节见资料库…"或回答需要细节时，用文件工具去读；以前聊天的原话在 data/history/，按天保存一年。）\n`;
}

export function loadBotMemory(messageText = '', botRoot = process.cwd()) {
  let result = '';
  const memoryPath = path.join(botRoot, 'MEMORY.md');
  if (fs.existsSync(memoryPath)) {
    try {
      const content = fs.readFileSync(memoryPath, 'utf-8').trim();
      if (content) {
        const { text, truncated } = capForLoading(content, MEMORY_MAX_CHARS);
        if (truncated) console.warn(`[MEMORY.md] 超过上限太多，这次只带了前 ${MEMORY_MAX_CHARS * 2} 字`);
        result += `\n\n【核心记忆档案与人设 (MEMORY.md)】：\n${text}\n`;
      }
    } catch (e) {
      console.warn('[读取 MEMORY.md 异常]:', e.message);
    }
  }

  const topicContent = loadTopicMemory(messageText, botRoot);
  if (topicContent) {
    result += topicContent;
  }
  result += loadTimeline(messageText, botRoot);
  result += libraryHint(botRoot);

  return result;
}
