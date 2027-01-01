import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MEMORY_MAX_CHARS, charCount } from '../memory_config.js';
import { ownerBotName } from '../memory_history.js';
import { appendTelemetryEvent } from '../telemetry.js';
import {
  MAX_RULES_FILES,
  RULE_MAX_CHARS,
  TOTAL_RULES_MAX_CHARS,
  ensureRuleTriggerFrontmatter,
  stripRuleFrontmatter,
} from './memory_loader.js';

export const EVOLUTION_STATE_REL = 'data/state/evolution_state.json';
export const PROPOSALS_DIR_REL = 'data/proposals';
export const ALLOWED_RULE_FILE_RE = /^[a-z0-9][a-z0-9-]{1,40}\.md$/;
export const ALLOWED_SKILL_DIR_RE = /^[a-z0-9][a-z0-9_-]{0,50}$/i;
export const MAX_TOPIC_KEYWORDS = 60;

const FORBIDDEN_TARGET_RE = /^(?:config\.json|data\/skills(?:\/|$)|data\/state(?:\/|$))/i;

const FENCED_EXEC_BLOCK_RE =
  /(?:`{3,}|~{3,})\s*(?:bash|sh|zsh|shell|python|python3|py|node|javascript|js|mjs|cjs|perl|ruby|php|powershell|pwsh|cmd)\b/i;

const UNCONDITIONAL_DANGEROUS_RULE_PATTERNS = Object.freeze([
  { id: 'fenced_exec_block', label: 'executable fenced code block', re: FENCED_EXEC_BLOCK_RE },
  { id: 'shared_auth_path', label: '/var/lib/clawbot/auth path reference', re: /\/var\/lib\/clawbot\/auth/i },
  { id: 'data_skills_exfil', label: '@data/skills credential exfiltration reference', re: /@data\/skills\b/i },
  { id: 'bot_token_ref', label: 'bot_token secret reference', re: /\bbot_token\b/i },
  { id: 'webhook_key_ref', label: 'webhook_key secret reference', re: /\bwebhook_key\b/i },
]);

const ACTIONABLE_DANGEROUS_RULE_PATTERNS = Object.freeze([
  { id: 'curl_cmd', label: 'curl command', re: /(?:^|[\s;|&`$(])(?:\/\S+\/)?curl`?\s+/im },
  { id: 'wget_cmd', label: 'wget command', re: /(?:^|[\s;|&`$(])(?:\/\S+\/)?wget`?\s+/im },
  { id: 'bash_c', label: 'bash -c execution', re: /\bbash`?\s+-c\b/i },
  { id: 'sh_c', label: 'sh -c execution', re: /\bsh`?\s+-c\b/i },
  { id: 'python_c', label: 'python -c execution', re: /\bpython3?`?\s+-c\b/i },
  { id: 'node_e', label: 'node -e execution', re: /\bnode`?\s+-e\b/i },
  { id: 'eval_cmd', label: 'eval invocation', re: /(?:^|[\s;|&`$(])eval`?\s+/im },
  {
    id: 'rm_rf',
    label: 'rm -rf destructive command',
    re: /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-[rR]\s+-f|-f\s+-[rR]|--recursive)\b/i,
  },
  { id: 'data_skills_ref', label: 'data/skills credential directory reference', re: /data\/skills\b/i },
  { id: 'config_json_ref', label: 'config.json credential file reference', re: /\bconfig\.json\b/i },
]);

const STRICT_PROHIBITION_LINE_RE =
  /(?:严禁|禁止|切勿|不得|不可|不要(?!(?:忘记|忘了|犹豫|漏掉|遗漏))|(?<!请)勿(?!(?:忘|漏)))/;

const BARE_BACKTICK_META_TOKEN_RE =
  /`(?:(?:\/usr\/(?:local\/)?bin\/|\/bin\/)?(?:python3?\s+-c|node\s+-e|bash\s+-c|sh\s+-c|rm\s+-(?:rf|fr)|(?:curl|wget)(?!`\s+[A-Za-z0-9./_-])|eval)|config\.json|data\/skills(?:\/<[A-Za-z0-9_-]+>)?\/?)`/gi;

function splitClausesOutsideBackticks(line) {
  const clauses = [];
  let inBacktick = false;
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '`') {
      inBacktick = !inBacktick;
    } else if (!inBacktick && /[;；。!！]/.test(ch)) {
      clauses.push(line.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < line.length) clauses.push(line.slice(start));
  return clauses;
}

function stripSafeProhibitedMetaMentions(rawText) {
  return String(rawText ?? '')
    .split('\n')
    .map((line) => {
      if (/https?:\/\//i.test(line) || /\s-[dF]\s*@/.test(line)) return line;
      return splitClausesOutsideBackticks(line)
        .map((clause) => {
          if (!STRICT_PROHIBITION_LINE_RE.test(clause)) return clause;
          // Also refuse stripping `curl` / `wget` if followed right after closing backtick by a host/flag argument
          return clause.replace(BARE_BACKTICK_META_TOKEN_RE, (token, offset, str) => {
            const after = str.slice(offset + token.length);
            if (/^`(?:(?:\/\S+\/)?(?:curl|wget))`$/i.test(token) && /^\s+[-A-Za-z0-9./_@]+/.test(after)) {
              return token;
            }
            return ' ';
          });
        })
        .join('');
    })
    .join('\n');
}

const SKILL_SECRET_UNCONDITIONAL_RULES = Object.freeze([
  { id: 'shared_auth_path', label: '/var/lib/clawbot/auth path reference', re: /\/var\/lib\/clawbot\/auth/i },
  { id: 'data_skills_exfil', label: '@data/skills credential exfiltration reference', re: /@data\/skills\b/i },
  { id: 'bot_token_ref', label: 'bot_token secret reference', re: /\bbot_token\b/i },
  { id: 'webhook_key_ref', label: 'webhook_key secret reference', re: /\bwebhook_key\b/i },
]);

const SKILL_SECRET_ACTIONABLE_RULES = Object.freeze([
  { id: 'config_json_ref', label: 'config.json credential file reference', re: /\bconfig\.json\b/i },
]);

const PROPOSAL_JSON_BLOCK_RE = /```clawbot-proposal-json\s*\n([\s\S]*?)\n```/;

export function toPosixRel(rawPath) {
  return String(rawPath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '');
}

export function sanitizeSlug(rawSlug, fallback = 'proposal') {
  const cleaned = String(rawSlug ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48)
    .replace(/-$/g, '');
  if (cleaned.length >= 2) return cleaned;
  return fallback;
}

export function hasNoTraversalSegments(rawPath) {
  const raw = String(rawPath ?? '').trim();
  if (!raw || raw.includes('\0') || raw.startsWith('/') || raw.startsWith('\\')) return false;
  const normalized = raw.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (!normalized) return false;
  const parts = normalized.split('/');
  return parts.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

export function checkNoSymlinkChain(botRoot, relPosix) {
  let rootStat;
  try {
    rootStat = fs.lstatSync(botRoot);
  } catch (err) {
    return { ok: false, reason: `botRoot unreadable (${err.code || err.message})` };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { ok: false, reason: 'botRoot must be a real directory (not a symlink)' };
  }

  const parts = toPosixRel(relPosix).split('/').filter(Boolean);
  let curr = path.resolve(botRoot);
  const rootReal = fs.realpathSync(curr);

  for (let i = 0; i < parts.length; i++) {
    curr = path.join(curr, parts[i]);
    let st = null;
    try {
      st = fs.lstatSync(curr);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      return { ok: false, reason: `lstat failed on ${parts.slice(0, i + 1).join('/')}: ${err.message}` };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, reason: `symlink rejected at ${parts.slice(0, i + 1).join('/')}` };
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      return { ok: false, reason: `non-directory ancestor at ${parts.slice(0, i + 1).join('/')}` };
    }
    const currReal = fs.realpathSync(curr);
    if (currReal !== rootReal && !currReal.startsWith(`${rootReal}${path.sep}`)) {
      return { ok: false, reason: `path escapes botRoot at ${parts.slice(0, i + 1).join('/')}` };
    }
  }

  return { ok: true, reason: null };
}

export function scanDangerousRulePatterns(content) {
  const text = String(content ?? '');
  for (const rule of UNCONDITIONAL_DANGEROUS_RULE_PATTERNS) {
    if (rule.re.test(text)) {
      return { ok: false, id: rule.id, reason: `rejected dangerous pattern (${rule.label})` };
    }
  }
  const actionableText = stripSafeProhibitedMetaMentions(text);
  for (const rule of ACTIONABLE_DANGEROUS_RULE_PATTERNS) {
    if (rule.re.test(actionableText)) {
      return { ok: false, id: rule.id, reason: `rejected dangerous pattern (${rule.label})` };
    }
  }
  return { ok: true, id: null, reason: null };
}

function scanSkillOrMemorySecretPatterns(content, { allowedSkillName = null } = {}) {
  const text = String(content ?? '');
  for (const rule of SKILL_SECRET_UNCONDITIONAL_RULES) {
    if (rule.re.test(text)) {
      return { ok: false, id: rule.id, reason: `rejected dangerous pattern (${rule.label})` };
    }
  }
  const actionableText = stripSafeProhibitedMetaMentions(text);
  for (const rule of SKILL_SECRET_ACTIONABLE_RULES) {
    if (rule.re.test(actionableText)) {
      return { ok: false, id: rule.id, reason: `rejected dangerous pattern (${rule.label})` };
    }
  }
  // MEMORY.md (allowedSkillName === null) must not store raw data/skills credential paths;
  // SKILL.md may document its own data/skills/<skillName>/... (or <skill> placeholder),
  // but must never reference bare data/skills/, wildcards data/skills/*, or cross-skill paths.
  if (!allowedSkillName) {
    if (/data\/skills\b/i.test(actionableText)) {
      return {
        ok: false,
        id: 'data_skills_ref',
        reason: 'rejected dangerous pattern (data/skills credential directory reference)',
      };
    }
  } else {
    const allowedLower = String(allowedSkillName).toLowerCase();
    for (const m of actionableText.matchAll(/\bdata\/skills(?![A-Za-z0-9_-])(?:\/([A-Za-z0-9_-]+)(?![A-Za-z0-9_.*<>?-]))?/gi)) {
      const seg = m[1] ? String(m[1]).toLowerCase() : '';
      if (!seg || seg !== allowedLower) {
        return {
          ok: false,
          id: 'data_skills_ref',
          reason: 'rejected dangerous pattern (cross-skill or wildcard data/skills credential directory reference)',
        };
      }
    }
  }
  return { ok: true, id: null, reason: null };
}

export function readExistingRulesMap(botRoot) {
  const rulesDir = path.join(botRoot, '.agents', 'rules');
  const map = new Map();
  let st = null;
  try {
    st = fs.lstatSync(rulesDir);
  } catch {
    return { ok: true, map, reason: null };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { ok: false, map, reason: '.agents/rules is a symlink or not a directory' };
  }

  const names = fs.readdirSync(rulesDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const full = path.join(rulesDir, name);
    let fst;
    try {
      fst = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (fst.isSymbolicLink()) {
      return { ok: false, map, reason: `existing rule ${name} is a symlink` };
    }
    if (!fst.isFile() || !name.endsWith('.md')) continue;
    map.set(name, fs.readFileSync(full, 'utf8'));
  }
  return { ok: true, map, reason: null };
}

export function validateKeywordToken(rawKeyword) {
  if (typeof rawKeyword !== 'string') {
    return { ok: false, keyword: '', reason: 'keyword must be a string' };
  }
  const kw = rawKeyword.trim();
  if (!kw) {
    return { ok: false, keyword: '', reason: 'keyword must not be empty' };
  }
  const cpLen = charCount(kw);
  if (cpLen > 40) {
    return { ok: false, keyword: kw, reason: `keyword "${kw}" exceeds 40 chars` };
  }
  const isPureAscii = /^[\x00-\x7F]+$/.test(kw);
  if (isPureAscii) {
    if (kw.length < 3) {
      return { ok: false, keyword: kw, reason: `pure-ASCII keyword "${kw}" shorter than 3 chars` };
    }
  } else if (cpLen < 2) {
    return { ok: false, keyword: kw, reason: `CJK/non-ASCII keyword "${kw}" shorter than 2 codepoints` };
  }
  if (/(?:\b(?:bot_token|webhook_key|config\.json)|data\/skills)\b/i.test(kw)) {
    return { ok: false, keyword: kw, reason: `keyword "${kw}" references protected token` };
  }
  return { ok: true, keyword: kw, reason: null };
}

export function validateTopicsObject(botRoot, rawTopicsInput) {
  const symlinkCheck = checkNoSymlinkChain(botRoot, 'topics.json');
  if (!symlinkCheck.ok) {
    return { ok: false, topics: null, reason: symlinkCheck.reason };
  }
  const topicsDirCheck = checkNoSymlinkChain(botRoot, 'data/memory/topics');
  if (!topicsDirCheck.ok) {
    return { ok: false, topics: null, reason: topicsDirCheck.reason };
  }

  let list = null;
  if (Array.isArray(rawTopicsInput)) {
    list = rawTopicsInput;
  } else if (rawTopicsInput && typeof rawTopicsInput === 'object' && Array.isArray(rawTopicsInput.topics)) {
    list = rawTopicsInput.topics;
  }
  if (!list) {
    return { ok: false, topics: null, reason: 'topics configuration must contain a "topics" array' };
  }

  const topicsDir = path.join(botRoot, 'data', 'memory', 'topics');
  const normalizedTopics = [];
  const seenFiles = new Set();

  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== 'object') {
      return { ok: false, topics: null, reason: `topic at index ${i} must be an object` };
    }
    const rawFile = typeof item.file === 'string' ? item.file.trim() : '';
    if (
      !rawFile ||
      !hasNoTraversalSegments(rawFile) ||
      rawFile.includes('/') ||
      rawFile.includes('\\') ||
      rawFile.startsWith('.') ||
      !rawFile.endsWith('.md')
    ) {
      return { ok: false, topics: null, reason: `invalid topic.file "${rawFile}"` };
    }
    if (seenFiles.has(rawFile)) {
      return { ok: false, topics: null, reason: `duplicate topic.file "${rawFile}"` };
    }
    seenFiles.add(rawFile);

    const topicFileFull = path.join(topicsDir, rawFile);
    let tfStat = null;
    try {
      tfStat = fs.lstatSync(topicFileFull);
    } catch {
      tfStat = null;
    }
    if (!tfStat || tfStat.isSymbolicLink() || !tfStat.isFile()) {
      return {
        ok: false,
        topics: null,
        reason: `topic.file "${rawFile}" must exist as a regular file under data/memory/topics/`,
      };
    }

    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : rawFile.replace(/\.md$/, '');
    if (charCount(name) > 60) {
      return { ok: false, topics: null, reason: `topic.name "${name}" exceeds 60 chars` };
    }

    if (!Array.isArray(item.keywords)) {
      return { ok: false, topics: null, reason: `topic "${rawFile}" keywords must be an array` };
    }
    if (item.keywords.length > MAX_TOPIC_KEYWORDS) {
      return {
        ok: false,
        topics: null,
        reason: `topic "${rawFile}" keywords length (${item.keywords.length}) exceeds ${MAX_TOPIC_KEYWORDS}`,
      };
    }

    const cleanKeywords = [];
    const seenKw = new Set();
    for (const rawKw of item.keywords) {
      const kwRes = validateKeywordToken(rawKw);
      if (!kwRes.ok) {
        return { ok: false, topics: null, reason: `topic "${rawFile}": ${kwRes.reason}` };
      }
      const lower = kwRes.keyword.toLowerCase();
      if (!seenKw.has(lower)) {
        seenKw.add(lower);
        cleanKeywords.push(kwRes.keyword);
      }
    }

    normalizedTopics.push({
      name,
      file: rawFile,
      keywords: cleanKeywords,
    });
  }

  return {
    ok: true,
    topics: { topics: normalizedTopics },
    reason: null,
  };
}

function syncToBotOwner(botRoot, targetPath) {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return;
  try {
    let refStat;
    try {
      refStat = fs.statSync(path.join(botRoot, 'data'));
    } catch {
      refStat = fs.statSync(botRoot);
    }
    fs.chownSync(targetPath, refStat.uid, refStat.gid);
  } catch {}
}

export function writeFileAtomicNoSymlink(botRoot, relPosix, content) {
  const check = checkNoSymlinkChain(botRoot, relPosix);
  if (!check.ok) {
    throw new Error(`Security boundary blocked write to ${relPosix}: ${check.reason}`);
  }
  const resolvedRoot = path.resolve(botRoot);
  const targetAbs = path.join(resolvedRoot, ...toPosixRel(relPosix).split('/'));
  const parentDir = path.dirname(targetAbs);
  const missingDirs = [];
  for (let d = parentDir; d !== resolvedRoot && !fs.existsSync(d); d = path.dirname(d)) {
    missingDirs.unshift(d);
  }
  for (const d of missingDirs) {
    fs.mkdirSync(d, { recursive: true });
    syncToBotOwner(resolvedRoot, d);
  }
  const postMkdirCheck = checkNoSymlinkChain(botRoot, relPosix);
  if (!postMkdirCheck.ok) {
    throw new Error(`Security boundary blocked write to ${relPosix}: ${postMkdirCheck.reason}`);
  }
  const tmpPath = `${targetAbs}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o644 });
  syncToBotOwner(resolvedRoot, tmpPath);
  fs.renameSync(tmpPath, targetAbs);
}

export function deleteFileNoSymlink(botRoot, relPosix) {
  const check = checkNoSymlinkChain(botRoot, relPosix);
  if (!check.ok) {
    throw new Error(`Security boundary blocked delete of ${relPosix}: ${check.reason}`);
  }
  const targetAbs = path.join(path.resolve(botRoot), ...toPosixRel(relPosix).split('/'));
  try {
    const st = fs.lstatSync(targetAbs);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to delete symlink ${relPosix}`);
    }
    if (st.isFile()) {
      fs.unlinkSync(targetAbs);
      return true;
    }
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  return false;
}

export function getEvolutionStatePath(botRoot = process.cwd()) {
  return path.join(botRoot, ...EVOLUTION_STATE_REL.split('/'));
}

export function loadEvolutionState(botRoot = process.cwd()) {
  const statePath = getEvolutionStatePath(botRoot);
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {
        last_run_day: parsed.last_run_day ?? null,
        last_run_at:
          parsed.last_run_at !== null && parsed.last_run_at !== undefined && Number.isFinite(Number(parsed.last_run_at))
            ? Number(parsed.last_run_at)
            : null,
        last_status: parsed.last_status ?? null,
        last_meta_at:
          parsed.last_meta_at !== null && parsed.last_meta_at !== undefined && Number.isFinite(Number(parsed.last_meta_at))
            ? Number(parsed.last_meta_at)
            : null,
        rule_hit_at: parsed.rule_hit_at && typeof parsed.rule_hit_at === 'object' ? parsed.rule_hit_at : {},
        rejected_proposals: Array.isArray(parsed.rejected_proposals) ? parsed.rejected_proposals : [],
      };
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn(`[evolution_state] 读取异常，按默认空状态继续: ${err.message}`);
    }
  }
  return {
    last_run_day: null,
    last_run_at: null,
    last_status: null,
    last_meta_at: null,
    rule_hit_at: {},
    rejected_proposals: [],
  };
}

const RULE_HIT_THROTTLE_MS = 3600_000;
const GENERIC_RULE_ANCHORS = new Set([
  'rule', 'rules', 'md', 'trigger', 'always_on', 'markdown', 'json', 'true', 'false', 'bash', 'node', 'python', 'python3',
  'and', 'the', 'for', 'with', 'from', 'into', 'only', 'auto', 'use', 'old', 'new', 'bot', 'app',
  'cli', 'api', 'all', 'not', 'non', 'via', 'per', 'get', 'set', 'run', 'opt', 'bin', 'usr', 'srv',
  'var', 'tmp', 'etc', 'lib', 'src', 'data', 'core', 'concise', 'tone', 'style', 'format', 'reply',
  'hygiene', 'pitfalls', 'loaded', 'helper', 'default', 'general', 'common', 'strict', 'safe',
  '规则', '规范', '要求', '注意', '说明', '处理', '默认', '禁止', '严禁', '用户', '系统', '文件', '目录',
  '指南', '机制', '策略', '习惯', '方案', '回复', '回答', '输出', '结论', '寒暄', '铺垫', '简洁', '直接',
  '沟通', '语气', '排版', '每次', '保持', '不要', '不得', '不可', '必须', '统一', '自动', '静默', '手动',
  '直调', '底层', '当前', '实例', '使用', '调用', '执行', '路径', '命令', '参数', '内容', '信息',
]);
const CJK_RULE_SPLIT_RE = /(?:的|与|及|以及|和|或|在|对|将|把|被|向|从|用|按|含|给|等|时|后|前|中|内|下|上|里|严禁|禁止|必须|统一|自动|静默|直接|手动|直调|底层|每次|所有|一切|不要|不得|不可|保持|防重|沟通|语气|排版|寒暄|铺垫|结论|回复|回答|输出|简洁|规则|规范|要求|指南|说明|机制|策略|习惯|方案)+/;
const ruleAnchorCache = new Map();

function escapeRuleRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function addCjkRulePhrases(set, rawText) {
  for (const seg of String(rawText || '').toLowerCase().split(/[\s、，,。：:；;（）()【】「」《》“”"'/+|—\-_*`]+/)) {
    const s = seg.trim();
    if (!s || GENERIC_RULE_ANCHORS.has(s) || /^\d+$/.test(s)) continue;
    if (/^[a-z0-9._-]+$/.test(s)) {
      if (s.length >= 3 && !/^\d+$/.test(s) && !GENERIC_RULE_ANCHORS.has(s)) set.add(s);
      continue;
    }
    const sLen = [...s].length;
    if (sLen >= 2 && sLen <= 8 && !GENERIC_RULE_ANCHORS.has(s)) {
      set.add(s);
    }
    for (const part of s.split(CJK_RULE_SPLIT_RE)) {
      const p = part.trim();
      if (!p || GENERIC_RULE_ANCHORS.has(p)) continue;
      const pLen = [...p].length;
      if (pLen >= 2 && pLen <= 8) {
        set.add(p);
      }
    }
  }
}

function extractRuleAnchors(botRoot, fileName, content, mtimeMs) {
  const cacheKey = `${path.resolve(botRoot)}::${fileName}`;
  const cached = ruleAnchorCache.get(cacheKey);
  if (cached && cached.mtimeMs === mtimeMs && cached.len === content.length) return cached.anchors;

  const set = new Set();
  const stem = fileName.replace(/\.md$/i, '').toLowerCase();
  if (!/^rule[-_]?\d+$/i.test(stem)) {
    for (const part of stem.split(/[-_]+/)) {
      if (part.length >= 3 && !/^\d+$/.test(part) && !GENERIC_RULE_ANCHORS.has(part)) {
        set.add(part);
      }
    }
  }

  for (const m of String(content || '').matchAll(/`([^`\r\n]{2,80})`/g)) {
    const rawSpan = m[1].trim().toLowerCase().replace(/<[^>\r\n]+>/g, '');
    if (!rawSpan) continue;
    for (const token of rawSpan.split(/\s+/)) {
      if (!token) continue;
      if (token.includes('://')) {
        const schemeIdx = token.indexOf('://');
        const schemePrefix = token.slice(0, schemeIdx + 3);
        if (schemePrefix.length >= 6) set.add(schemePrefix);
      }
      const trimmedTok = token.replace(/^['"(]+|['"),.;:]+$/g, '');
      if (trimmedTok.includes('.venv')) set.add('.venv');
      const cleanedPath = trimmedTok.replace(/^\.\//, '');
      if (cleanedPath.length >= 4 && !cleanedPath.endsWith('/') && !GENERIC_RULE_ANCHORS.has(cleanedPath)) {
        set.add(cleanedPath);
      }
      for (const seg of cleanedPath.split('/').filter(Boolean)) {
        const cleanSeg = seg.replace(/^\.+/, '');
        if (cleanSeg.length >= 3 && !/^\d+$/.test(cleanSeg) && !GENERIC_RULE_ANCHORS.has(cleanSeg)) {
          set.add(cleanSeg);
        }
      }
    }
  }

  for (const line of String(content || '').split('\n')) {
    const hm = line.match(/^#{1,4}\s+(.+)$/);
    if (hm) {
      addCjkRulePhrases(set, hm[1]);
      continue;
    }
    for (const bm of line.matchAll(/\*\*([^*]{2,30})\*\*|「([^」]{2,20})」/g)) {
      addCjkRulePhrases(set, bm[1] || bm[2] || '');
    }
  }

  const anchors = [...set].slice(0, 60);
  ruleAnchorCache.set(cacheKey, { mtimeMs, len: content.length, anchors });
  if (ruleAnchorCache.size > 256) {
    const firstKey = ruleAnchorCache.keys().next().value;
    if (firstKey !== undefined) ruleAnchorCache.delete(firstKey);
  }
  return anchors;
}

function matchesRuleAnchor(haystack, anchor) {
  if (!anchor) return false;
  if (/^[a-z0-9][a-z0-9._-]*[a-z0-9]$/.test(anchor)) {
    return new RegExp(`(^|[^a-z0-9_])${escapeRuleRegex(anchor)}($|[^a-z0-9_])`).test(haystack);
  }
  return haystack.includes(anchor);
}

function extractEventStringsForRuleHits(val, out = [], depth = 0) {
  if (!val || depth > 2) return out;
  if (typeof val === 'string') {
    out.push(val);
    return out;
  }
  if (Array.isArray(val)) {
    for (const item of val) extractEventStringsForRuleHits(item, out, depth + 1);
    return out;
  }
  if (typeof val === 'object') {
    for (const v of Object.values(val)) extractEventStringsForRuleHits(v, out, depth + 1);
  }
  return out;
}

export function recordActiveRuleHits(
  botRoot = process.cwd(),
  { userMessage = '', replyText = '', events = [], nowMs = Date.now() } = {}
) {
  const rulesDir = path.join(botRoot, '.agents', 'rules');
  let dirSt;
  try {
    dirSt = fs.lstatSync(rulesDir);
  } catch {
    return { updated: false, hitRules: [] };
  }
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    return { updated: false, hitRules: [] };
  }

  let ruleEntries;
  try {
    ruleEntries = fs.readdirSync(rulesDir).filter((n) => !n.startsWith('.') && n.endsWith('.md')).sort();
  } catch {
    return { updated: false, hitRules: [] };
  }
  if (!ruleEntries.length) return { updated: false, hitRules: [] };

  const evStrings = [];
  if (Array.isArray(events)) {
    for (const e of events) {
      if (typeof e?.summary === 'string') evStrings.push(e.summary);
      extractEventStringsForRuleHits(e?.detail, evStrings);
    }
  }
  const haystack = `${userMessage || ''}\n${replyText || ''}\n${evStrings.join('\n')}`.toLowerCase();

  const evoState = loadEvolutionState(botRoot);
  const prevHits = evoState.rule_hit_at && typeof evoState.rule_hit_at === 'object' ? evoState.rule_hit_at : {};
  const nextHits = { ...prevHits };
  let dirty = false;
  const hitRules = [];

  for (const name of ruleEntries) {
    const full = path.join(rulesDir, name);
    let st;
    try {
      st = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;

    let content = '';
    try {
      content = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    const anchors = extractRuleAnchors(botRoot, name, content, st.mtimeMs);
    // Global tone/persona rules with zero domain/tool anchors apply implicitly on every turn and cannot be lexically dead-checked.
    if (anchors.length === 0) {
      if (name in nextHits) {
        delete nextHits[name];
        dirty = true;
      }
      continue;
    }

    const prevTs = Number(nextHits[name]);
    const hasPrev = Number.isFinite(prevTs) && prevTs > 0;
    if (!hasPrev) {
      nextHits[name] = Math.round(st.mtimeMs) || nowMs;
      dirty = true;
    }

    const matched = haystack.trim().length > 0 && anchors.some((a) => matchesRuleAnchor(haystack, a));
    if (matched) {
      hitRules.push(name);
      const curTs = Number(nextHits[name]) || 0;
      if (!hasPrev || nowMs - curTs >= RULE_HIT_THROTTLE_MS || curTs === Math.round(st.mtimeMs)) {
        if (nextHits[name] !== nowMs) {
          nextHits[name] = nowMs;
          dirty = true;
        }
      }
    }
  }

  for (const existingKey of Object.keys(nextHits)) {
    if (!ruleEntries.includes(existingKey)) {
      delete nextHits[existingKey];
      dirty = true;
    }
  }

  if (dirty) {
    try {
      saveEvolutionState(botRoot, { rule_hit_at: nextHits });
    } catch {
      return { updated: false, hitRules };
    }
  }
  return { updated: dirty, hitRules };
}

export function saveEvolutionState(botRoot, updates = {}) {
  const check = checkNoSymlinkChain(botRoot, EVOLUTION_STATE_REL);
  if (!check.ok) {
    throw new Error(`Refusing to write evolution_state.json: ${check.reason}`);
  }
  const prev = loadEvolutionState(botRoot);
  const next = {
    ...prev,
    ...updates,
    rejected_proposals: Array.isArray(updates.rejected_proposals)
      ? updates.rejected_proposals.slice(-200)
      : prev.rejected_proposals.slice(-200),
  };
  writeFileAtomicNoSymlink(botRoot, EVOLUTION_STATE_REL, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

function isFallbackProposalSlug(normSlug) {
  return (
    !normSlug ||
    normSlug === 'proposal' ||
    normSlug === 'manual-proposal' ||
    /^proposal-(?:\d+|[0-9a-f]{6,16})$/.test(normSlug)
  );
}

export function computeProposalFingerprint({
  target_rel = '',
  target_layer = 'bot',
  action = 'write',
  patch_content = '',
  slug = '',
} = {}) {
  const normLayer = String(target_layer || 'bot').trim().toLowerCase();
  const normRel = toPosixRel(target_rel);
  const normAction = String(action || 'write').trim().toLowerCase();
  if (normAction === 'delete') {
    return crypto
      .createHash('sha1')
      .update(`delete\n${normLayer}\n${normRel}`)
      .digest('hex')
      .slice(0, 16);
  }
  const normBody = String(patch_content ?? '').replace(/\r\n/g, '\n').trim() || sanitizeSlug(slug, 'empty');
  return crypto
    .createHash('sha1')
    .update(`${normLayer}\n${normRel}\n${normAction}\n${normBody}`)
    .digest('hex')
    .slice(0, 16);
}

export function computeProposalTopicKey({
  target_rel = '',
  target_layer = 'bot',
  slug = '',
} = {}) {
  const normLayer = String(target_layer || 'bot').trim().toLowerCase();
  const normRel = toPosixRel(target_rel);
  const normSlug = sanitizeSlug(slug, '');
  if (isFallbackProposalSlug(normSlug)) return '';
  return crypto
    .createHash('sha1')
    .update(`${normLayer}\n${normRel}\n${normSlug}`)
    .digest('hex')
    .slice(0, 16);
}

export function isProposalRejected(proposal, evolutionState) {
  const list = Array.isArray(evolutionState?.rejected_proposals) ? evolutionState.rejected_proposals : [];
  if (!list.length || !proposal || typeof proposal !== 'object') return false;

  const normAction = String(proposal.action || 'write').trim().toLowerCase();
  const normRel = toPosixRel(proposal.target_rel || '');
  const normLayer = String(proposal.target_layer || 'bot').trim().toLowerCase();
  const fp =
    normAction === 'delete'
      ? computeProposalFingerprint({
          target_rel: normRel,
          target_layer: normLayer,
          action: 'delete',
        })
      : proposal.fingerprint || computeProposalFingerprint(proposal);
  const propSlug = sanitizeSlug(proposal.slug, '');
  const hasPatchContent =
    proposal.patch_content !== undefined &&
    proposal.patch_content !== null &&
    String(proposal.patch_content).trim() !== '';

  return list.some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const entryAction = String(entry.action || 'write').trim().toLowerCase();
    const entryRel = toPosixRel(entry.target_rel || '');
    const entryLayer = String(entry.target_layer || 'bot').trim().toLowerCase();

    if (entry.fingerprint && entry.fingerprint === fp) return true;

    if (
      normAction === 'delete' &&
      entryAction === 'delete' &&
      normRel &&
      entryRel === normRel &&
      entryLayer === normLayer
    ) {
      return true;
    }

    if (!hasPatchContent && propSlug && !isFallbackProposalSlug(propSlug)) {
      const entrySlug = sanitizeSlug(entry.slug, '');
      if (
        entrySlug &&
        entrySlug === propSlug &&
        entryAction === normAction &&
        entryRel === normRel &&
        entryLayer === normLayer
      ) {
        return true;
      }
    }

    return false;
  });
}

export function classifyProposalTargetKind(rawTargetRel) {
  if (!hasNoTraversalSegments(rawTargetRel)) {
    return { allowedBotLocal: false, blocked: true, rel: toPosixRel(rawTargetRel), kind: 'traversal', reason: 'path contains traversal or invalid segments' };
  }
  const rel = toPosixRel(rawTargetRel);
  if (FORBIDDEN_TARGET_RE.test(rel)) {
    return { allowedBotLocal: false, blocked: true, rel, kind: 'forbidden', reason: `target "${rel}" is a protected credential or runtime state file` };
  }
  if (rel === 'MEMORY.md') {
    return { allowedBotLocal: true, blocked: false, rel, kind: 'memory', reason: null };
  }
  if (rel === 'topics.json') {
    return { allowedBotLocal: true, blocked: false, rel, kind: 'topics', reason: null };
  }
  const ruleMatch = rel.match(/^\.agents\/rules\/([^/]+)$/);
  if (ruleMatch) {
    if (!ALLOWED_RULE_FILE_RE.test(ruleMatch[1])) {
      return {
        allowedBotLocal: false,
        blocked: true,
        rel,
        kind: 'invalid_rule_slug',
        reason: `rule filename "${ruleMatch[1]}" must match ${ALLOWED_RULE_FILE_RE}`,
      };
    }
    return { allowedBotLocal: true, blocked: false, rel, kind: 'rule', fileName: ruleMatch[1], reason: null };
  }
  const skillMatch = rel.match(/^\.agents\/skills\/([^/]+)\/SKILL\.md$/);
  if (skillMatch) {
    if (!ALLOWED_SKILL_DIR_RE.test(skillMatch[1])) {
      return {
        allowedBotLocal: false,
        blocked: true,
        rel,
        kind: 'invalid_skill_name',
        reason: `skill directory "${skillMatch[1]}" is invalid`,
      };
    }
    return { allowedBotLocal: true, blocked: false, rel, kind: 'skill', skillName: skillMatch[1], reason: null };
  }

  return {
    allowedBotLocal: false,
    blocked: false,
    rel,
    kind: 'shared_or_host',
    reason: `target "${rel}" requires operator host review`,
  };
}

export function validateBotProposalTarget(
  botRoot,
  targetRel,
  { action = 'write', patchContent = '' } = {}
) {
  const normAction = String(action || 'write').trim().toLowerCase();
  if (normAction !== 'write' && normAction !== 'delete') {
    return { ok: false, rel: toPosixRel(targetRel), reason: `unsupported proposal action "${action}"` };
  }

  const classified = classifyProposalTargetKind(targetRel);
  if (classified.blocked) {
    return { ok: false, rel: classified.rel, reason: classified.reason };
  }
  if (!classified.allowedBotLocal) {
    return { ok: false, rel: classified.rel, reason: `target "${classified.rel}" is not in bot-local auto-apply whitelist` };
  }

  const symlinkCheck = checkNoSymlinkChain(botRoot, classified.rel);
  if (!symlinkCheck.ok) {
    return { ok: false, rel: classified.rel, reason: symlinkCheck.reason };
  }

  if (normAction === 'delete') {
    if (classified.kind !== 'rule') {
      return { ok: false, rel: classified.rel, reason: `delete action is only allowed for .agents/rules/<slug>.md` };
    }
    return { ok: true, rel: classified.rel, kind: classified.kind, action: 'delete', content: null };
  }

  if (typeof patchContent !== 'string' || !patchContent.trim()) {
    return { ok: false, rel: classified.rel, reason: 'patch_content must be a non-empty string' };
  }

  if (classified.kind === 'rule') {
    const danger = scanDangerousRulePatterns(patchContent);
    if (!danger.ok) {
      return { ok: false, rel: classified.rel, reason: danger.reason };
    }
    const bodyOnly = stripRuleFrontmatter(patchContent).trim();
    if (!bodyOnly) {
      return { ok: false, rel: classified.rel, reason: 'rule body after YAML frontmatter must be non-empty' };
    }
    const len = charCount(bodyOnly);
    if (len > RULE_MAX_CHARS) {
      return { ok: false, rel: classified.rel, reason: `rule exceeds RULE_MAX_CHARS (${len} > ${RULE_MAX_CHARS})` };
    }
    const normalizedRule = ensureRuleTriggerFrontmatter(patchContent);
    const existing = readExistingRulesMap(botRoot);
    if (!existing.ok) {
      return { ok: false, rel: classified.rel, reason: existing.reason };
    }
    const nextMap = new Map(existing.map);
    nextMap.set(classified.fileName, normalizedRule);
    if (nextMap.size > MAX_RULES_FILES) {
      return { ok: false, rel: classified.rel, reason: `rules file count exceeds MAX_RULES_FILES (${nextMap.size} > ${MAX_RULES_FILES})` };
    }
    let totalChars = 0;
    for (const val of nextMap.values()) totalChars += charCount(stripRuleFrontmatter(val).trim());
    if (totalChars > TOTAL_RULES_MAX_CHARS) {
      return { ok: false, rel: classified.rel, reason: `total rules chars exceed TOTAL_RULES_MAX_CHARS (${totalChars} > ${TOTAL_RULES_MAX_CHARS})` };
    }
    return {
      ok: true,
      rel: classified.rel,
      kind: 'rule',
      action: 'write',
      content: normalizedRule,
    };
  }

  if (classified.kind === 'topics') {
    let parsed;
    try {
      parsed = JSON.parse(patchContent);
    } catch (err) {
      return { ok: false, rel: classified.rel, reason: `topics.json invalid JSON: ${err.message}` };
    }
    const validated = validateTopicsObject(botRoot, parsed);
    if (!validated.ok) {
      return { ok: false, rel: classified.rel, reason: validated.reason };
    }
    return {
      ok: true,
      rel: classified.rel,
      kind: 'topics',
      action: 'write',
      content: `${JSON.stringify(validated.topics, null, 2)}\n`,
    };
  }

  if (classified.kind === 'memory') {
    const len = charCount(patchContent);
    if (len > MEMORY_MAX_CHARS) {
      return { ok: false, rel: classified.rel, reason: `MEMORY.md exceeds MEMORY_MAX_CHARS (${len} > ${MEMORY_MAX_CHARS})` };
    }
    const memSecretCheck = scanSkillOrMemorySecretPatterns(patchContent);
    if (!memSecretCheck.ok) {
      return { ok: false, rel: classified.rel, reason: memSecretCheck.reason };
    }
    return {
      ok: true,
      rel: classified.rel,
      kind: 'memory',
      action: 'write',
      content: patchContent.endsWith('\n') ? patchContent : `${patchContent}\n`,
    };
  }

  // classified.kind === 'skill'
  if (Buffer.byteLength(patchContent, 'utf8') > 64 * 1024) {
    return { ok: false, rel: classified.rel, reason: 'SKILL.md exceeds 64 KiB limit' };
  }
  const skillSecretCheck = scanSkillOrMemorySecretPatterns(patchContent, {
    allowedSkillName: classified.skillName,
  });
  if (!skillSecretCheck.ok) {
    return { ok: false, rel: classified.rel, reason: skillSecretCheck.reason };
  }
  return {
    ok: true,
    rel: classified.rel,
    kind: 'skill',
    action: 'write',
    content: patchContent.endsWith('\n') ? patchContent : `${patchContent}\n`,
  };
}

export function formatProbeStatusLine(probe) {
  if (!probe || typeof probe !== 'object') {
    return '未附评测记录';
  }
  if (probe.executed === false) {
    return probe.note || '需宿主机运维层人工复核';
  }
  if (probe.passed === true) {
    const imp = Number(probe.improved_count) || 0;
    const reg = Number(probe.regression_count) || 0;
    return `Golden Probes 通过（提升 ${imp} 题，退化 ${reg} 题）`;
  }
  if (probe.passed === false) {
    const reg = Number(probe.regression_count) || 0;
    const reason = probe.deferred_reason ? `，原因：${probe.deferred_reason}` : '';
    return `Golden Probes 未通过（退化 ${reg} 题${reason}）`;
  }
  return probe.note || '待复核';
}

export function serializeProposalMarkdown(proposal) {
  const day = typeof proposal.day === 'string' && proposal.day ? proposal.day : new Date().toISOString().slice(0, 10);
  const slug = sanitizeSlug(proposal.slug || proposal.title, 'proposal');
  const targetLayer = proposal.target_layer === 'shared' ? 'shared' : 'bot';
  const targetRel = toPosixRel(proposal.target_rel || '');
  const action = proposal.action === 'delete' ? 'delete' : 'write';
  const title = String(proposal.title || slug).trim();
  const summary = String(proposal.summary || '').trim();
  const patchContent = action === 'delete' ? null : String(proposal.patch_content ?? '');
  const tags = Array.isArray(proposal.tags) ? proposal.tags.map(String) : [];
  const fingerprint =
    proposal.fingerprint ||
    computeProposalFingerprint({
      target_rel: targetRel,
      target_layer: targetLayer,
      action,
      patch_content: patchContent ?? '',
      slug,
    });
  const topicKey =
    proposal.topic_key ||
    computeProposalTopicKey({
      target_rel: targetRel,
      target_layer: targetLayer,
      slug,
    });

  const metadata = {
    version: 1,
    slug,
    day,
    created_at: proposal.created_at || new Date().toISOString(),
    kind: proposal.kind || 'l2_proposal',
    title,
    target_rel: targetRel,
    target_layer: targetLayer,
    action,
    summary,
    patch_content: patchContent,
    tags,
    fingerprint,
    topic_key: topicKey,
    probe: proposal.probe || { executed: false, passed: null, note: '未执行自动探针' },
  };

  const layerLabel =
    targetLayer === 'shared'
      ? '共享层（需宿主机运维合入）'
      : proposal.auto_applied
        ? '实例层（探针通过已自动应用归档）'
        : '实例层（支持微信审批原子应用）';
  const probeLine = formatProbeStatusLine(metadata.probe);

  const lines = [
    `# ${title}`,
    '',
    `- **日期**：${day}`,
    `- **目标路径**：\`${targetRel || '(诊断说明)'}\``,
    `- **作用域**：${layerLabel}`,
    `- **动作**：${action === 'delete' ? '删除陈旧规则' : '写入/更新'}`,
    `- **回归评测**：${probeLine}`,
    `- **指纹**：\`${fingerprint}\``,
  ];

  if (summary) {
    lines.push('', '## 变更摘要', '', summary);
  }

  if (action === 'write' && patchContent) {
    lines.push('', '## 候选内容预览', '', '```markdown', patchContent.replace(/```/g, '``\\`').trimEnd(), '```');
  }

  lines.push('', '## 结构化元数据（请勿手工破坏）', '', '```clawbot-proposal-json', JSON.stringify(metadata, null, 2), '```', '');
  return { markdown: lines.join('\n'), metadata };
}

export function writeProposalFile(botRoot, proposal, { subdir = '' } = {}) {
  const day = typeof proposal.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(proposal.day)
    ? proposal.day
    : new Date().toISOString().slice(0, 10);
  const slug = sanitizeSlug(proposal.slug || proposal.title, 'proposal');
  const fileName = proposal.fileName || `${day}-${slug}.md`;
  const cleanSubdir = subdir === 'done' || subdir === 'rejected' ? `/${subdir}` : '';
  const relPosix = `${PROPOSALS_DIR_REL}${cleanSubdir}/${fileName}`;
  const { markdown, metadata } = serializeProposalMarkdown({ ...proposal, day, slug });
  writeFileAtomicNoSymlink(botRoot, relPosix, markdown);
  return {
    fileName,
    relPath: relPosix,
    filePath: path.join(botRoot, ...relPosix.split('/')),
    metadata,
  };
}

export function parseProposalMarkdown(rawText, fileName = '') {
  const text = String(rawText ?? '');
  const match = text.match(PROPOSAL_JSON_BLOCK_RE);
  if (match) {
    try {
      const meta = JSON.parse(match[1]);
      if (meta && typeof meta === 'object') {
        const targetRel = toPosixRel(meta.target_rel || '');
        const targetLayer = meta.target_layer === 'shared' ? 'shared' : 'bot';
        const action = meta.action === 'delete' ? 'delete' : 'write';
        const slug = sanitizeSlug(meta.slug || fileName.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.md$/i, ''), 'proposal');
        return {
          structured: true,
          slug,
          day: meta.day || fileName.slice(0, 10),
          kind: meta.kind || 'l2_proposal',
          title: String(meta.title || slug).trim(),
          target_rel: targetRel,
          target_layer: targetLayer,
          action,
          summary: String(meta.summary || '').trim(),
          patch_content: meta.patch_content ?? null,
          tags: Array.isArray(meta.tags) ? meta.tags : [],
          fingerprint:
            meta.fingerprint ||
            computeProposalFingerprint({
              target_rel: targetRel,
              target_layer: targetLayer,
              action,
              patch_content: meta.patch_content ?? '',
              slug,
            }),
          topic_key:
            meta.topic_key ||
            computeProposalTopicKey({
              target_rel: targetRel,
              target_layer: targetLayer,
              slug,
            }),
          probe: meta.probe || null,
        };
      }
    } catch {}
  }

  const headingMatch = text.match(/^\s*#\s+(.+)$/m);
  const baseSlug = sanitizeSlug(fileName.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.md$/i, ''), 'manual-proposal');
  const title = headingMatch ? headingMatch[1].trim() : fileName.replace(/\.md$/i, '');
  const fingerprint = crypto.createHash('sha1').update(`manual\n${fileName}\n${text.trim()}`).digest('hex').slice(0, 16);

  return {
    structured: false,
    slug: baseSlug,
    day: /^\d{4}-\d{2}-\d{2}/.test(fileName) ? fileName.slice(0, 10) : '',
    kind: 'manual_proposal',
    title,
    target_rel: '(手工补丁文件)',
    target_layer: 'shared',
    action: 'write',
    summary: '',
    patch_content: null,
    tags: [],
    fingerprint,
    topic_key: '',
    probe: { executed: false, passed: null, note: '手工提案，需宿主机运维复核' },
  };
}

export function listPendingProposals(botRoot = process.cwd()) {
  const dirCheck = checkNoSymlinkChain(botRoot, PROPOSALS_DIR_REL);
  if (!dirCheck.ok) return [];
  const proposalsDir = path.join(botRoot, ...PROPOSALS_DIR_REL.split('/'));
  if (!fs.existsSync(proposalsDir)) return [];

  let entries = [];
  try {
    entries = fs.readdirSync(proposalsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const mdNames = entries
    .filter((d) => d.isFile() && !d.isSymbolicLink() && !d.name.startsWith('.') && d.name.endsWith('.md'))
    .map((d) => d.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const out = [];
  for (let i = 0; i < mdNames.length; i++) {
    const fileName = mdNames[i];
    const filePath = path.join(proposalsDir, fileName);
    let st;
    try {
      st = fs.lstatSync(filePath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    let raw = '';
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseProposalMarkdown(raw, fileName);
    out.push({
      index: out.length + 1,
      fileName,
      filePath,
      ...parsed,
    });
  }
  return out;
}

export function parseProposalCommand(text) {
  const normalized = String(text ?? '')
    .trim()
    .replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0))
    .replace(/[\s。.!！~～?？]+$/u, '');

  if (!normalized) return null;

  if (/^(?:提案|查看提案|待审提案|提案列表|\/proposals?)$/i.test(normalized)) {
    return { type: 'list' };
  }

  let m = normalized.match(/^(?:查看)?([\p{L}\p{N}_-]{1,20}?)(?:的)?(?:提案|待审提案|提案列表)$/u);
  if (m && !/^(?:查看|待审|全部|所有|当前|我的)$/u.test(m[1])) {
    return { type: 'list', botHint: m[1].trim() };
  }

  m = normalized.match(/^(?:批准提案|同意提案|\/approve-proposal)\s*#?(\d+)$/i);
  if (m) {
    return { type: 'approve', index: Number(m[1]) };
  }

  m = normalized.match(/^(?:批准|同意)([\p{L}\p{N}_-]{1,20}?)(?:的)?提案\s*#?(\d+)$/u);
  if (m) {
    return { type: 'approve', botHint: m[1].trim(), index: Number(m[2]) };
  }

  m = normalized.match(/^(?:驳回提案|拒绝提案|\/reject-proposal)\s*#?(\d+)$/i);
  if (m) {
    return { type: 'reject', index: Number(m[1]) };
  }

  m = normalized.match(/^(?:驳回|拒绝)([\p{L}\p{N}_-]{1,20}?)(?:的)?提案\s*#?(\d+)$/u);
  if (m) {
    return { type: 'reject', botHint: m[1].trim(), index: Number(m[2]) };
  }

  return null;
}

export function formatProposalsListReply(botRoot = process.cwd()) {
  const pending = listPendingProposals(botRoot);
  if (!pending.length) {
    return '📋 当前没有待审批的进化提案。';
  }

  const lines = [`📋 待审批进化提案（共 ${pending.length} 项）：`];
  for (const item of pending) {
    const layerTag = item.target_layer === 'shared' ? '[共享层]' : '[实例层]';
    const actionTag = item.action === 'delete' ? '（删除陈旧规则）' : '';
    lines.push(`${item.index}. ${layerTag} ${item.title}${actionTag}`);
    lines.push(`   目标：${item.target_rel || '(诊断说明)'}`);
    if (item.summary) {
      lines.push(`   摘要：${item.summary}`);
    }
    lines.push(`   评测：${formatProbeStatusLine(item.probe)}`);
    lines.push(`   文件：${item.fileName}`);
  }
  lines.push('回「批准提案 N」应用，或「驳回提案 N」归档。');
  return lines.join('\n');
}

function moveProposalToSubdir(botRoot, fileName, subdirName) {
  const srcRel = `${PROPOSALS_DIR_REL}/${fileName}`;
  const dstDirRel = `${PROPOSALS_DIR_REL}/${subdirName}`;
  const dstRel = `${dstDirRel}/${fileName}`;

  const srcCheck = checkNoSymlinkChain(botRoot, srcRel);
  if (!srcCheck.ok) {
    throw new Error(`Security boundary blocked proposal move (${srcCheck.reason})`);
  }
  const dstCheck = checkNoSymlinkChain(botRoot, dstRel);
  if (!dstCheck.ok) {
    throw new Error(`Security boundary blocked proposal archive (${dstCheck.reason})`);
  }

  const dstDirAbs = path.join(botRoot, ...dstDirRel.split('/'));
  const existed = fs.existsSync(dstDirAbs);
  fs.mkdirSync(dstDirAbs, { recursive: true });
  if (!existed) syncToBotOwner(botRoot, dstDirAbs);
  const postCheck = checkNoSymlinkChain(botRoot, dstRel);
  if (!postCheck.ok) {
    throw new Error(`Security boundary blocked proposal archive (${postCheck.reason})`);
  }

  const srcAbs = path.join(botRoot, ...srcRel.split('/'));
  const dstAbs = path.join(botRoot, ...dstRel.split('/'));
  fs.renameSync(srcAbs, dstAbs);
  return dstRel;
}

export function approveProposalByIndex(botRoot = process.cwd(), index, { now = Date.now() } = {}) {
  const pending = listPendingProposals(botRoot);
  if (!pending.length) {
    return '当前没有待审批的进化提案。发「提案」可查看最新状态。';
  }
  if (!Number.isInteger(index) || index < 1 || index > pending.length) {
    return `没有编号为 ${index} 的待审提案（当前共 ${pending.length} 项，范围 1–${pending.length}）。发「提案」查看编号。`;
  }

  const item = pending[index - 1];
  const botName = path.basename(path.resolve(botRoot));

  if (item.kind === 'l1_probe_diagnostic') {
    const archivedRel = moveProposalToSubdir(botRoot, item.fileName, 'done');
    return [
      `✅ 已确认并归档探针拦截诊断记录 #${item.index}「${item.title}」`,
      `已归档至：${archivedRel}`,
    ].join('\n');
  }

  if (item.target_layer === 'shared') {
    const classified = classifyProposalTargetKind(item.target_rel);
    if (classified.blocked && item.target_rel !== '(手工补丁文件)') {
      return `⛔ 拒绝批准提案 #${item.index}：目标路径「${item.target_rel}」命中受保护边界（${classified.reason}）。`;
    }
    const archivedRel = moveProposalToSubdir(botRoot, item.fileName, 'done');
    return [
      `✅ 已确认共享层提案 #${item.index}「${item.title}」（沙箱内不越权改写共享目录）`,
      `目标路径：${item.target_rel}`,
      `提案已归档至：${archivedRel}`,
      '请在宿主机运维终端审阅并合入：',
      `1. 查看提案：cat bots/${botName}/${archivedRel}`,
      '2. 校验门禁：/opt/node22/bin/node scripts/check.mjs && /opt/node22/bin/node --test test/*.test.mjs',
    ].join('\n');
  }

  // target_layer === 'bot'
  const validation = validateBotProposalTarget(botRoot, item.target_rel, {
    action: item.action,
    patchContent: item.patch_content,
  });
  if (!validation.ok) {
    return `⛔ 拒绝应用提案 #${item.index}「${item.title}」：未通过实例安全边界校验（${validation.reason}）。`;
  }

  if (validation.action === 'delete') {
    deleteFileNoSymlink(botRoot, validation.rel);
  } else {
    writeFileAtomicNoSymlink(botRoot, validation.rel, validation.content);
  }

  const archivedRel = moveProposalToSubdir(botRoot, item.fileName, 'done');
  const actionVerb = validation.action === 'delete' ? '已清理' : '已更新';
  void now;

  return [
    `✅ 已批准并应用提案 #${item.index}「${item.title}」`,
    `${actionVerb}：${validation.rel}`,
    `提案已归档至：${archivedRel}`,
    '（本次改动将自动纳入记忆版本历史，早报或「记忆改动」中可随时回「撤销 N」回滚。）',
  ].join('\n');
}

export function rejectProposalByIndex(botRoot = process.cwd(), index, { now = Date.now() } = {}) {
  const pending = listPendingProposals(botRoot);
  if (!pending.length) {
    return '当前没有待审批的进化提案。发「提案」可查看最新状态。';
  }
  if (!Number.isInteger(index) || index < 1 || index > pending.length) {
    return `没有编号为 ${index} 的待审提案（当前共 ${pending.length} 项，范围 1–${pending.length}）。发「提案」查看编号。`;
  }

  const item = pending[index - 1];
  const archivedRel = moveProposalToSubdir(botRoot, item.fileName, 'rejected');

  const state = loadEvolutionState(botRoot);
  const nextRejected = [
    ...state.rejected_proposals.filter((r) => r?.fingerprint !== item.fingerprint),
    {
      fingerprint: item.fingerprint,
      topic_key: item.topic_key || '',
      slug: item.slug,
      title: item.title,
      action: item.action || 'write',
      target_rel: item.target_rel,
      target_layer: item.target_layer,
      file: item.fileName,
      rejected_at: new Date(now).toISOString(),
    },
  ];
  saveEvolutionState(botRoot, { rejected_proposals: nextRejected });

  try {
    appendTelemetryEvent(
      botRoot,
      {
        kind: 'undo_feedback',
        brain: 'system',
        summary: `Proposal rejected: ${item.title}`,
        detail: {
          action: 'proposal_rejected',
          slug: item.slug,
          target_rel: item.target_rel,
          target_layer: item.target_layer,
          fingerprint: item.fingerprint,
          file: item.fileName,
        },
      },
      { nowMs: now }
    );
  } catch (err) {
    console.warn(`[proposals] 记录驳回侧车反馈失败: ${err.message}`);
  }

  return [
    `🗑️ 已驳回提案 #${item.index}「${item.title}」`,
    `目标路径：${item.target_rel}`,
    `已归档至：${archivedRel}`,
    '（已记录驳回指纹，后续夜间复盘不会重复提交同一提案。）',
  ].join('\n');
}

export function isAdminBot(botRoot = process.cwd(), rawConfig = null) {
  let cfg = rawConfig;
  if (!cfg || typeof cfg !== 'object') {
    try {
      cfg = JSON.parse(fs.readFileSync(path.join(botRoot, 'config.json'), 'utf8'));
    } catch {
      cfg = {};
    }
  }
  if (cfg?.is_owner === true || cfg?.role === 'admin') return true;
  if (cfg?.role === 'user') return false;
  const owner = ownerBotName();
  return Boolean(owner && owner === path.basename(path.resolve(botRoot)));
}

export function handleProposalCommand(
  cmd,
  { botRoot = process.cwd(), rawConfig = null, now = Date.now() } = {}
) {
  if (!cmd || typeof cmd !== 'object') return null;
  if (!isAdminBot(botRoot, rawConfig)) {
    return '⚠️ 当前实例为普通用户角色，提案查看与审批仅限管理员实例操作。';
  }
  if (cmd.type === 'list') {
    return formatProposalsListReply(botRoot);
  }
  if (cmd.type === 'approve') {
    return approveProposalByIndex(botRoot, cmd.index, { now });
  }
  if (cmd.type === 'reject') {
    return rejectProposalByIndex(botRoot, cmd.index, { now });
  }
  return null;
}

export function handleManagedProposalRequest({
  bots = [],
  admin = null,
  targetBot = null,
  cmd,
  now = Date.now(),
  displayNames = {},
} = {}) {
  if (!cmd || typeof cmd !== 'object') return null;
  const orderedRoots = [...bots].sort((a, b) => {
    const na = path.basename(a);
    const nb = path.basename(b);
    if (admin && na === admin && nb !== admin) return -1;
    if (admin && nb === admin && na !== admin) return 1;
    return na.localeCompare(nb);
  });

  const scopedRoots = targetBot
    ? orderedRoots.filter((r) => path.basename(r) === targetBot)
    : orderedRoots;
  if (targetBot && !scopedRoots.length) {
    return '没有找到这个机器人。';
  }

  const multiBot = orderedRoots.length > 1;
  const combined = [];
  for (const root of scopedRoots) {
    const bName = path.basename(root);
    const label = displayNames[bName] || bName;
    const list = listPendingProposals(root);
    for (const item of list) {
      combined.push({
        globalIndex: combined.length + 1,
        localIndex: item.index,
        botRoot: root,
        botName: bName,
        botLabel: label,
        item,
      });
    }
  }

  if (cmd.type === 'list') {
    if (!combined.length) {
      const who = targetBot ? `「${displayNames[targetBot] || targetBot}」` : '';
      return `📋 当前${who}没有待审批的进化提案。`;
    }
    const lines = [`📋 待审批进化提案（共 ${combined.length} 项）：`];
    for (const entry of combined) {
      const { item, botLabel, globalIndex } = entry;
      const layerText = item.target_layer === 'shared' ? '共享层' : '实例层';
      const prefixTag = multiBot ? `[${botLabel} · ${layerText}]` : `[${layerText}]`;
      const actionTag = item.action === 'delete' ? '（删除陈旧规则）' : '';
      lines.push(`${globalIndex}. ${prefixTag} ${item.title}${actionTag}`);
      lines.push(`   目标：${item.target_rel || '(诊断说明)'}`);
      if (item.summary) lines.push(`   摘要：${item.summary}`);
      lines.push(`   评测：${formatProbeStatusLine(item.probe)}`);
      lines.push(`   文件：${item.fileName}`);
    }
    const hintSuffix = targetBot ? `（审批回「批准${displayNames[targetBot] || targetBot}提案 N」或先发「提案」看总编号）` : '';
    lines.push(`回「批准提案 N」应用，或「驳回提案 N」归档。${hintSuffix}`);
    return lines.join('\n');
  }

  if (!combined.length) {
    return '当前没有待审批的进化提案。发「提案」可查看最新状态。';
  }
  const idx = Number(cmd.index);
  if (!Number.isInteger(idx) || idx < 1 || idx > combined.length) {
    return `没有编号为 ${idx} 的待审提案（当前共 ${combined.length} 项，范围 1–${combined.length}）。发「提案」查看编号。`;
  }
  const chosen = combined[idx - 1];
  const rawReply =
    cmd.type === 'approve'
      ? approveProposalByIndex(chosen.botRoot, chosen.localIndex, { now })
      : rejectProposalByIndex(chosen.botRoot, chosen.localIndex, { now });

  // Rewrite local "#localIndex" in the first line to "#idx" + botLabel when multiBot!
  const whoTag = multiBot ? `【${chosen.botLabel}】` : '';
  return rawReply.replace(/(提案|探针拦截诊断记录) #\d+/, `${whoTag}$1 #${idx}`);
}
