import crypto from 'node:crypto';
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
export const RULE_MAX_CHARS = 1200;
export const MAX_RULES_FILES = 12;
export const TOTAL_RULES_MAX_CHARS = 6000;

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

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchesKeyword(text, keyword) {
  const k = String(keyword).toLowerCase();
  if (!k) return false;
  if (/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(k)) {
    return new RegExp(`(^|[^a-z0-9_])${escapeRegExp(k)}($|[^a-z0-9_])`).test(text);
  }
  return text.includes(k);
}

export function isSafeBotSubpath(botRoot, targetPath, { expectDir = false } = {}) {
  try {
    const resolvedRoot = path.resolve(botRoot);
    const rootSt = fs.lstatSync(resolvedRoot);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return false;
    const resolvedTarget = path.resolve(targetPath);
    const rel = path.relative(resolvedRoot, resolvedTarget);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    let cur = resolvedRoot;
    const parts = rel.split(path.sep).filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === '.' || parts[i] === '..') return false;
      cur = path.join(cur, parts[i]);
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return false;
      if (i < parts.length - 1 && !st.isDirectory()) return false;
      if (i === parts.length - 1) {
        return expectDir ? st.isDirectory() : st.isFile();
      }
    }
    return false;
  } catch {
    return false;
  }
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

const AUTO_TOPIC_STOPWORDS = new Set([
  'http', 'https', 'json', 'jsonl', 'yaml', 'toml', 'html', 'bash', 'node', 'python', 'python3',
  'true', 'false', 'null', 'none', 'todo', 'readme', 'skill', 'memory', 'data', 'library', 'topics',
  'core', 'guide', 'archive', 'summary', 'version', 'updates', 'first', 'principles', 'full', 'case',
  'content', 'master', 'persona', 'profile', 'profiles', 'note', 'notes', 'plan', 'list', 'info', 'status',
  '核心', '总结', '概览', '指南', '配置', '记录', '架构', '方案', '日常', '其他', '注意', '事项', '注意事项',
  '使用', '说明', '使用说明', '原则', '基本原则', '规范', '问题', '常见', '常见问题', '基本', '当前', '最新',
  '最新进展', '核心结论', '历史', '分卷', '专题', '资料库', '实战', '实战经验', '版本', '经验', '技巧',
  '方法', '流程', '步骤', '详情', '对比', '分析', '评测', '笔记', '清单', '汇总', '目录', '简介', '背景',
  '附录', '参考', '示例', '模板', '草稿', '文件', '提醒', '分钟', '小时', '秒钟', '排障', '心得', '教程',
  '手册', '档案', '合集', '资料',
]);

const GENERIC_CJK_SUFFIX_RE = /(?:注意事项|常见问题|使用说明|实战经验|排障|评测|记录|笔记|总结|指南|方案|分析|对比|配置|说明|教程|合集|档案|手册|资料|心得)$/;
const MEASURE_TOKEN_RE = /^\d+\s*(?:分钟|小时|秒钟?|天|周|个月|年|次|条|个|字|页|步|版|点|号|月|日)$/;
const autoTopicTermsCache = new Map();

function fastTextHash(str) {
  const s = String(str || '');
  let h1 = 0xdeadbeef ^ s.length;
  let h2 = 0x41c6ce57 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16)}_${(h1 >>> 0).toString(16)}`;
}

export function scoreTopicHit({ now = 0, autoNow = 0, before = 0 } = {}) {
  return now * 200 + Math.min(autoNow, 5) * 35 + before;
}

export function getAutoTopicKeywords(topicFile, topicContent, botRoot = process.cwd()) {
  const cleanFile = typeof topicFile === 'string' ? topicFile.trim() : '';
  if (
    !cleanFile ||
    cleanFile !== path.basename(cleanFile) ||
    cleanFile.includes('..') ||
    cleanFile.startsWith('.') ||
    !cleanFile.toLowerCase().endsWith('.md')
  ) {
    return [];
  }

  const resolvedRoot = path.resolve(botRoot);
  const topicsPath = path.join(resolvedRoot, 'data', 'memory', 'topics', cleanFile);
  const stem = cleanFile.replace(/\.md$/i, '');
  const libDir = path.join(resolvedRoot, LIBRARY_DIR, stem);

  let tMtime = 0;
  if (isSafeBotSubpath(resolvedRoot, topicsPath, { expectDir: false })) {
    try { tMtime = fs.lstatSync(topicsPath).mtimeMs; } catch {}
  }

  const validLibFiles = [];
  if (isSafeBotSubpath(resolvedRoot, libDir, { expectDir: true })) {
    try {
      for (const d of fs.readdirSync(libDir, { withFileTypes: true })) {
        if (!d.isFile() || d.isSymbolicLink()) continue;
        if (!d.name.endsWith('.md') || d.name.startsWith('.')) continue;
        validLibFiles.push(d.name);
      }
      validLibFiles.sort();
    } catch {}
  }

  const contentHash = fastTextHash(topicContent);
  const libSig = validLibFiles.join('|');
  const cacheKey = topicsPath;
  const cached = autoTopicTermsCache.get(cacheKey);
  if (cached && cached.tMtime === tMtime && cached.contentHash === contentHash && cached.libSig === libSig) {
    return cached.terms;
  }

  const stemTerms = new Set();
  const libTerms = new Set();
  const headingTerms = new Set();

  const lowerStem = stem.toLowerCase();
  if (lowerStem.length >= 3 && !AUTO_TOPIC_STOPWORDS.has(lowerStem)) {
    stemTerms.add(lowerStem);
    stemTerms.add(`${lowerStem}.md`);
  }

  const addSingleCandidate = (targetSet, rawToken) => {
    const s = String(rawToken || '').trim().toLowerCase().replace(/^[#*-\s]+|[#*-\s]+$/g, '');
    if (!s || AUTO_TOPIC_STOPWORDS.has(s)) return;
    if (/^\d+$/.test(s) || /^\d{4}-\d{1,2}(?:-\d{1,2})?$/.test(s) || MEASURE_TOKEN_RE.test(s)) return;
    if (/^[a-z0-9._-]+$/.test(s)) {
      const isShortAlnumTag = /^\d+[a-z][a-z0-9]*$|^[a-z]\d+$/.test(s) && s.length >= 2;
      if ((s.length >= 4 || isShortAlnumTag) && !AUTO_TOPIC_STOPWORDS.has(s)) {
        targetSet.add(s);
      }
      return;
    }
    const len = [...s].length;
    if (len < 2 || len > 24) return;
    if (/^(?:第[一二三四五六七八九十百\d]+[章节部分条篇]?|[一二三四五六七八九十]+)$/.test(s)) return;
    targetSet.add(s);
    if (len > 4) {
      const stripped = s.replace(GENERIC_CJK_SUFFIX_RE, '').trim();
      const sLen = [...stripped].length;
      if (stripped && stripped !== s && sLen >= 2 && !AUTO_TOPIC_STOPWORDS.has(stripped)) {
        targetSet.add(stripped);
      }
    }
  };

  const addClauseCandidates = (targetSet, rawSeg) => {
    const cleaned = String(rawSeg || '')
      .trim()
      .replace(/^\s*(?:第[一二三四五六七八九十百\d]+[章节部分条篇]\s*|[一二三四五六七八九十]+\s*[、.．]\s*|\d+(?:\.\d+)*\s*[、.．)\）]\s*)/, '');
    if (!cleaned) return;
    addSingleCandidate(targetSet, cleaned);
    for (const sub of cleaned.split(/(?:与|及|以及|和|或|跟|关于)/)) {
      const trimmedSub = sub.trim().replace(/^的+|的+$/g, '');
      if (trimmedSub && trimmedSub !== cleaned) {
        addSingleCandidate(targetSet, trimmedSub);
      }
    }
  };

  for (const fn of validLibFiles) {
    const baseNoExt = fn.replace(/\.md$/i, '');
    addClauseCandidates(libTerms, baseNoExt);
    for (const seg of baseNoExt.split(/[_\-\s、，,。：:；;（）()【】「」《》/+|]+/)) {
      addClauseCandidates(libTerms, seg);
    }
  }

  let inFence = false;
  for (const line of String(topicContent || '').split('\n')) {
    if (/^\s*(?:`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const hm = line.match(/^#{1,4}\s+(.+)$/);
    if (!hm) continue;
    const headingBody = hm[1]
      .trim()
      .replace(/^\s*(?:第[一二三四五六七八九十百\d]+[章节部分条篇]\s*|[一二三四五六七八九十]+\s*[、.．]\s*|\d+(?:\.\d+)*\s*[、.．)\）]\s*)/, '');
    for (const seg of headingBody.split(/[\s、，,。：:；;（）()【】「」《》/+|—&_~`]+/)) {
      addClauseCandidates(headingTerms, seg);
    }
  }

  // Prioritize stem + library filenames first so long heading lists never starve library files!
  const combined = new Set([...stemTerms, ...[...libTerms].slice(0, 60), ...headingTerms]);
  const out = [...combined].slice(0, 120);
  autoTopicTermsCache.set(cacheKey, { tMtime, contentHash, libSig, terms: out });
  if (autoTopicTermsCache.size > 128) {
    const firstKey = autoTopicTermsCache.keys().next().value;
    if (firstKey !== undefined) autoTopicTermsCache.delete(firstKey);
  }
  return out;
}

export function loadTopicMemory(messageText, botRoot = process.cwd()) {
  const resolvedRoot = path.resolve(botRoot);
  const topicsDir = path.join(resolvedRoot, 'data', 'memory', 'topics');
  const current = String(messageText || '').toLowerCase();
  const earlier = recentUserTexts(2, messageText, resolvedRoot).join('\n').toLowerCase();
  const hits = [];
  for (const topic of loadTopicsConfig(resolvedRoot)) {
    const topicPath = path.join(topicsDir, topic.file);
    if (!isSafeBotSubpath(resolvedRoot, topicPath, { expectDir: false })) continue;
    let content = '';
    try { content = fs.readFileSync(topicPath, 'utf-8').trim(); } catch {}
    if (!content) continue;
    const now = topic.keywords.filter((k) => matchesKeyword(current, k)).length;
    const before = now ? 0 : topic.keywords.filter((k) => matchesKeyword(earlier, k)).length;
    const autoNow = getAutoTopicKeywords(topic.file, content, resolvedRoot).filter((k) =>
      matchesKeyword(current, k)
    ).length;
    if (!now && !before && !autoNow) continue;
    hits.push({ ...topic, content, score: scoreTopicHit({ now, autoNow, before }) });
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

export function hasRuleTriggerFrontmatter(raw) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return false;
  return /^[ \t]*trigger[ \t]*:[ \t]*\S+/m.test(m[1]);
}

export function stripRuleFrontmatter(raw) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '');
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n)+/, '');
}

export function ensureRuleTriggerFrontmatter(raw) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const trimmed = text.trim();
  if (!trimmed) return '';
  if (hasRuleTriggerFrontmatter(text)) {
    return text.endsWith('\n') ? text : `${text}\n`;
  }
  const fmMatch = text.match(/^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/);
  if (fmMatch) {
    const fmBody = fmMatch[1].trimEnd();
    const rest = (fmMatch[2] ?? '').replace(/^\n+/, '');
    const combined = `---\ntrigger: always_on\n${fmBody ? `${fmBody}\n` : ''}---\n${rest ? `\n${rest}` : ''}`;
    return combined.endsWith('\n') ? combined : `${combined}\n`;
  }
  return `---\ntrigger: always_on\n---\n\n${trimmed}\n`;
}

export function syncBotRuleTriggersOnDisk(botRoot = process.cwd()) {
  const agentsDir = path.join(botRoot, '.agents');
  const rulesDir = path.join(agentsDir, 'rules');
  try {
    const aSt = fs.lstatSync(agentsDir);
    if (aSt.isSymbolicLink() || !aSt.isDirectory()) return [];
    const rSt = fs.lstatSync(rulesDir);
    if (rSt.isSymbolicLink() || !rSt.isDirectory()) return [];
  } catch {
    return [];
  }

  let names = [];
  try {
    names = fs.readdirSync(rulesDir)
      .filter((name) => !name.startsWith('.') && name.endsWith('.md'))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return [];
  }

  const healed = [];
  for (const name of names) {
    const filePath = path.join(rulesDir, name);
    let st;
    try {
      st = fs.lstatSync(filePath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf-8');
    } catch {
      continue;
    }
    if (!raw.trim() || hasRuleTriggerFrontmatter(raw)) continue;
    const updated = ensureRuleTriggerFrontmatter(raw);
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, updated, { encoding: 'utf-8', mode: st.mode & 0o777 });
      if (typeof process.getuid === 'function' && process.getuid() === 0) {
        try { fs.chownSync(tmpPath, st.uid, st.gid); } catch {}
      }
      fs.renameSync(tmpPath, filePath);
      healed.push(name);
    } catch {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
  }
  return healed;
}

export function loadBotRules(botRoot = process.cwd()) {
  const agentsDir = path.join(botRoot, '.agents');
  const rulesDir = path.join(agentsDir, 'rules');
  try {
    const agentsStat = fs.lstatSync(agentsDir);
    if (agentsStat.isSymbolicLink() || !agentsStat.isDirectory()) return '';
    const rulesStat = fs.lstatSync(rulesDir);
    if (rulesStat.isSymbolicLink() || !rulesStat.isDirectory()) return '';
  } catch {
    return '';
  }

  let names = [];
  try {
    names = fs.readdirSync(rulesDir)
      .filter((name) => !name.startsWith('.') && name.endsWith('.md'))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return '';
  }

  const sections = [];
  let filesCount = 0;
  let remainingChars = TOTAL_RULES_MAX_CHARS;

  for (const name of names) {
    if (filesCount >= MAX_RULES_FILES || remainingChars <= 0) break;
    const filePath = path.join(rulesDir, name);
    let st;
    try {
      st = fs.lstatSync(filePath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;

    let raw = '';
    try {
      raw = stripRuleFrontmatter(fs.readFileSync(filePath, 'utf-8')).trim();
    } catch {
      continue;
    }
    filesCount += 1;
    if (!raw) continue;

    const perFileChars = [...raw].slice(0, RULE_MAX_CHARS);
    const allowedChars = perFileChars.slice(0, remainingChars);
    if (!allowedChars.length) break;
    remainingChars -= allowedChars.length;
    sections.push(`[${name}]\n${allowedChars.join('')}`);
  }

  if (!sections.length) return '';
  return `<bot_rules>\n${sections.join('\n\n')}\n</bot_rules>`;
}

export function hashBotRules(botRoot = process.cwd()) {
  return crypto.createHash('sha1').update(loadBotRules(botRoot)).digest('hex').slice(0, 16);
}
