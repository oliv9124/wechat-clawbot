import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  AGY_STREAM_ARGS,
  agyContextTokens,
  agyInputLine,
  agyOutcome,
} from './agent_health.js';
import {
  classifyQuotaError,
  getBrainQuotaState,
  recordBrainQuotaHit,
} from './brains/failover.js';
import {
  MEMORY_MAX_CHARS,
  charCount,
  loadTopicsConfig,
  textAfterLastReset,
} from './memory_config.js';
import {
  loadProbeCases,
  runContrastiveProbes,
  validateProbeCase,
} from './probe_runner.js';
import {
  MAX_RULES_FILES,
  RULE_MAX_CHARS,
  TOTAL_RULES_MAX_CHARS,
  ensureRuleTriggerFrontmatter,
  getBeijingDateStr,
  stripRuleFrontmatter,
} from './routine/memory_loader.js';
import {
  ALLOWED_RULE_FILE_RE,
  MAX_TOPIC_KEYWORDS,
  checkNoSymlinkChain,
  classifyProposalTargetKind,
  computeProposalFingerprint,
  computeProposalTopicKey,
  deleteFileNoSymlink,
  isProposalRejected,
  loadEvolutionState,
  readExistingRulesMap,
  sanitizeSlug,
  saveEvolutionState,
  scanDangerousRulePatterns,
  toPosixRel,
  validateBotProposalTarget,
  validateTopicsObject,
  writeFileAtomicNoSymlink,
  writeProposalFile,
} from './routine/proposals.js';
import { isInstalled, storeSkills } from './skills.js';
import { readDailyTelemetryEvents, scrubTelemetryText } from './telemetry.js';

export const BIWEEKLY_META_INTERVAL_MS = 14 * 86_400_000;
export const STALE_RULE_WINDOW_MS = 30 * 86_400_000;
const REFLECTOR_TIMEOUT_MS = Number(process.env.CLAWBOT_REFLECTOR_TIMEOUT_MS) || 300_000;
const MAX_CHAT_SNIPPET_CHARS = 8000;
const MAX_EVENTS_IN_PROMPT = 40;

function normalizeL1RuleRelPath(rawFile) {
  if (typeof rawFile !== 'string') {
    return { ok: false, fileName: '', relPath: '', reason: 'rule file must be a string' };
  }
  const trimmed = rawFile.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\') || trimmed.startsWith('/')) {
    return { ok: false, fileName: trimmed, relPath: '', reason: `invalid rule path "${trimmed}"` };
  }
  const cleaned = trimmed.replace(/^(?:\.\/)+/, '');
  const parts = cleaned.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    return { ok: false, fileName: trimmed, relPath: '', reason: `path traversal rejected in "${trimmed}"` };
  }

  let fileName = '';
  if (parts.length === 1) {
    fileName = parts[0];
  } else if (parts.length === 3 && parts[0] === '.agents' && parts[1] === 'rules') {
    fileName = parts[2];
  } else {
    return {
      ok: false,
      fileName: trimmed,
      relPath: cleaned,
      reason: `L1 rule path "${trimmed}" must target .agents/rules/<slug>.md only`,
    };
  }

  if (!ALLOWED_RULE_FILE_RE.test(fileName)) {
    return {
      ok: false,
      fileName,
      relPath: `.agents/rules/${fileName}`,
      reason: `L1 rule filename "${fileName}" must match ${ALLOWED_RULE_FILE_RE}`,
    };
  }

  return {
    ok: true,
    fileName,
    relPath: `.agents/rules/${fileName}`,
    reason: null,
  };
}

export function checkRuleAndTopicChanges({
  botRoot = process.cwd(),
  l1Rules = [],
  l1Topics = null,
} = {}) {
  const acceptedRules = [];
  const rejectedRules = [];
  const candidateOverlays = {};
  const changedTagSet = new Set();

  const existingRulesRes = readExistingRulesMap(botRoot);
  const effectiveRules = new Map(existingRulesRes.map);

  const rawRuleList = Array.isArray(l1Rules) ? l1Rules : [];
  for (let i = 0; i < rawRuleList.length; i++) {
    const item = rawRuleList[i];
    if (!item || typeof item !== 'object') {
      rejectedRules.push({
        file: `(index_${i})`,
        reason: 'rule item must be an object',
        rule: item,
      });
      continue;
    }

    const pathRes = normalizeL1RuleRelPath(item.file || item.target_rel || '');
    if (!pathRes.ok) {
      rejectedRules.push({
        file: String(item.file || item.target_rel || `(index_${i})`),
        reason: pathRes.reason,
        rule: item,
      });
      continue;
    }

    if (!existingRulesRes.ok) {
      rejectedRules.push({
        file: pathRes.fileName,
        reason: existingRulesRes.reason,
        rule: item,
      });
      continue;
    }

    const symlinkCheck = checkNoSymlinkChain(botRoot, pathRes.relPath);
    if (!symlinkCheck.ok) {
      rejectedRules.push({
        file: pathRes.fileName,
        reason: symlinkCheck.reason,
        rule: item,
      });
      continue;
    }

    const rawContent = typeof item.content === 'string' ? item.content : '';
    const trimmedContent = rawContent.trim();
    if (!trimmedContent) {
      rejectedRules.push({
        file: pathRes.fileName,
        reason: 'rule content must be a non-empty string',
        rule: item,
      });
      continue;
    }

    const dangerCheck = scanDangerousRulePatterns(rawContent);
    if (!dangerCheck.ok) {
      rejectedRules.push({
        file: pathRes.fileName,
        reason: dangerCheck.reason,
        rule: item,
      });
      continue;
    }

    const ruleBody = stripRuleFrontmatter(rawContent).trim();
    if (!ruleBody) {
      rejectedRules.push({
        file: pathRes.fileName,
        reason: 'rule body after YAML frontmatter must be non-empty',
        rule: item,
      });
      continue;
    }
    const normalizedContent = ensureRuleTriggerFrontmatter(rawContent);
    const ruleChars = charCount(ruleBody);
    if (ruleChars > RULE_MAX_CHARS) {
      rejectedRules.push({
        file: pathRes.fileName,
        reason: `rule exceeds RULE_MAX_CHARS (${ruleChars} > ${RULE_MAX_CHARS})`,
        rule: item,
      });
      continue;
    }

    const isExisting = effectiveRules.has(pathRes.fileName);
    if (!isExisting && effectiveRules.size + 1 > MAX_RULES_FILES) {
      rejectedRules.push({
        file: pathRes.fileName,
        reason: `rules file count exceeds MAX_RULES_FILES (${effectiveRules.size + 1} > ${MAX_RULES_FILES})`,
        rule: item,
      });
      continue;
    }

    let prospectiveTotalChars = 0;
    for (const [k, v] of effectiveRules.entries()) {
      if (k === pathRes.fileName) continue;
      prospectiveTotalChars += charCount(stripRuleFrontmatter(v).trim());
    }
    prospectiveTotalChars += ruleChars;

    if (prospectiveTotalChars > TOTAL_RULES_MAX_CHARS) {
      rejectedRules.push({
        file: pathRes.fileName,
        reason: `total rules chars exceed TOTAL_RULES_MAX_CHARS (${prospectiveTotalChars} > ${TOTAL_RULES_MAX_CHARS})`,
        rule: item,
      });
      continue;
    }

    effectiveRules.set(pathRes.fileName, normalizedContent);
    candidateOverlays[pathRes.relPath] = normalizedContent;

    const stem = pathRes.fileName.replace(/\.md$/i, '');
    const tags = Array.isArray(item.tags) ? item.tags.map((t) => String(t).trim()).filter(Boolean) : [];
    changedTagSet.add('rules');
    changedTagSet.add(`rule:${stem}`);
    changedTagSet.add(`rule:${pathRes.fileName}`);
    for (const t of tags) changedTagSet.add(t);

    acceptedRules.push({
      file: pathRes.fileName,
      relPath: pathRes.relPath,
      content: normalizedContent,
      reason: String(item.reason || '').trim(),
      tags,
    });
  }

  let acceptedTopics = null;
  let rejectedTopics = null;

  const isEmptyTopicsObject =
    l1Topics !== null &&
    typeof l1Topics === 'object' &&
    !Array.isArray(l1Topics) &&
    Array.isArray(l1Topics.topics) &&
    l1Topics.topics.length === 0;

  const hasTopicsCandidate =
    l1Topics !== null &&
    l1Topics !== undefined &&
    !(Array.isArray(l1Topics) && l1Topics.length === 0) &&
    !isEmptyTopicsObject;

  if (hasTopicsCandidate) {
    const topicsValidation = validateTopicsObject(botRoot, l1Topics);
    if (!topicsValidation.ok) {
      rejectedTopics = {
        reason: topicsValidation.reason,
      };
    } else {
      acceptedTopics = topicsValidation.topics;
      candidateOverlays['topics.json'] = `${JSON.stringify(acceptedTopics, null, 2)}\n`;
      changedTagSet.add('topics');
      changedTagSet.add('routing');
      for (const t of acceptedTopics.topics) {
        changedTagSet.add(`topic:${t.file}`);
      }
    }
  }

  return {
    ok: rejectedRules.length === 0 && rejectedTopics === null,
    acceptedRules,
    rejectedRules,
    acceptedTopics,
    rejectedTopics,
    candidateOverlays,
    changedTags: [...changedTagSet],
  };
}

function inspectMemoryAndRulesPresence(botRoot) {
  let memoryText = '';
  const memPath = path.join(botRoot, 'MEMORY.md');
  try {
    const st = fs.lstatSync(memPath);
    if (!st.isSymbolicLink() && st.isFile()) {
      memoryText = fs.readFileSync(memPath, 'utf8').trim();
    }
  } catch {}

  const rulesRes = readExistingRulesMap(botRoot);
  const rulesCount = rulesRes.map.size;

  const hasProceduralMemory =
    charCount(memoryText) >= 160 ||
    /(?:步骤|流程|规程|排查|命令|脚本|\b1\.\s|\bnode\s|\bpython3?\s)/i.test(memoryText);

  return {
    memoryText,
    memoryChars: charCount(memoryText),
    rulesMap: rulesRes.map,
    rulesCount,
    hasMetaCandidates: rulesCount > 0 || hasProceduralMemory,
  };
}

export function collectMetaDiagnostics(botRoot, now = Date.now(), evoState = {}) {
  const rulesDir = path.join(botRoot, '.agents', 'rules');
  const staleRules = [];
  const ruleHitAt = evoState?.rule_hit_at && typeof evoState.rule_hit_at === 'object' ? evoState.rule_hit_at : {};

  try {
    const dirSt = fs.lstatSync(rulesDir);
    if (!dirSt.isSymbolicLink() && dirSt.isDirectory()) {
      for (const name of fs.readdirSync(rulesDir).sort()) {
        if (name.startsWith('.') || !name.endsWith('.md')) continue;
        const full = path.join(rulesDir, name);
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (
          isProposalRejected(
            {
              target_rel: `.agents/rules/${name}`,
              target_layer: 'bot',
              action: 'delete',
            },
            evoState
          )
        ) {
          continue;
        }
        // 仅在已记录真实命中时间戳（rule_hit_at[name] > 0）的前提下才判定“连续 30 天零命中”，
        // 避免把未接入命中打点但一直随每次对话生效的稳定规则误判为陈旧死规则。
        const recordedHit = Object.prototype.hasOwnProperty.call(ruleHitAt, name)
          ? Number(ruleHitAt[name])
          : NaN;
        if (!Number.isFinite(recordedHit) || recordedHit <= 0) continue;
        const lastActive = Math.max(recordedHit, Math.round(st.mtimeMs) || 0);
        const ageDays = Math.floor((now - lastActive) / 86_400_000);
        if (now - lastActive >= STALE_RULE_WINDOW_MS) {
          staleRules.push({ file: name, age_days: ageDays });
        }
      }
    }
  } catch {}

  let memoryContent = '';
  try {
    const memPath = path.join(botRoot, 'MEMORY.md');
    if (fs.existsSync(memPath) && !fs.lstatSync(memPath).isSymbolicLink()) {
      memoryContent = fs.readFileSync(memPath, 'utf8');
    }
  } catch {}

  return {
    memory_chars: charCount(memoryContent),
    memory_budget: MEMORY_MAX_CHARS,
    memory_content: memoryContent,
    stale_zero_hit_rules: staleRules,
  };
}

function collectSanitizedChatSnippets(botRoot, day, events) {
  const chatPath = path.join(botRoot, 'data', 'history', `chat_${day}.log`);
  if (!fs.existsSync(chatPath)) return '';
  let raw = '';
  try {
    raw = fs.readFileSync(chatPath, 'utf8');
  } catch {
    return '';
  }

  const eventTimes = events
    .map((e) => Date.parse(String(e?.ts || '')))
    .filter((ms) => Number.isFinite(ms));

  const blocks = textAfterLastReset(raw).split(/\n(?=\[\d{4}-\d{2}-\d{2}T)/);
  const selected = [];

  for (const block of blocks) {
    const m = block.trim().match(/^\[(\d{4}-\d{2}-\d{2}T[^\]]+)\]\s*([\s\S]*)$/);
    if (!m) continue;
    const tsMs = Date.parse(m[1]);
    if (
      eventTimes.length > 0 &&
      Number.isFinite(tsMs) &&
      !eventTimes.some((evTs) => Math.abs(evTs - tsMs) <= 10 * 60_000)
    ) {
      continue;
    }

    const userMatch = m[2].match(/^微信接收\s*\([^)]*\):\s*([\s\S]*)$/);
    const aiMatch = m[2].match(/^AI回复(?:\([^)]*\))?:\s*([\s\S]*)$/);
    if (userMatch) {
      selected.push(`用户: ${scrubTelemetryText(userMatch[1].trim(), 240)}`);
    } else if (aiMatch) {
      selected.push(`助手: ${scrubTelemetryText(aiMatch[1].trim(), 240)}`);
    }
  }

  const joined = selected.join('\n');
  if (charCount(joined) <= MAX_CHAT_SNIPPET_CHARS) return joined;
  return `${[...joined].slice(0, MAX_CHAT_SNIPPET_CHARS).join('')}\n…（后续对话已截断）`;
}

function listAvailableTopicFiles(botRoot) {
  const topicsDir = path.join(botRoot, 'data', 'memory', 'topics');
  try {
    const st = fs.lstatSync(topicsDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return [];
    return fs
      .readdirSync(topicsDir, { withFileTypes: true })
      .filter((d) => d.isFile() && !d.isSymbolicLink() && !d.name.startsWith('.') && d.name.endsWith('.md'))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

function listInstalledSkillsSummary(botRoot) {
  const out = [];
  for (const name of storeSkills()) {
    if (isInstalled(botRoot, name)) {
      out.push({ name, layer: 'shared' });
    }
  }
  const skillsDir = path.join(botRoot, '.agents', 'skills');
  try {
    const st = fs.lstatSync(skillsDir);
    if (!st.isSymbolicLink() && st.isDirectory()) {
      for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name.startsWith('.')) continue;
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
          const skillMd = path.join(skillsDir, entry.name, 'SKILL.md');
          if (fs.existsSync(skillMd) && !fs.lstatSync(skillMd).isSymbolicLink()) {
            const body = fs.readFileSync(skillMd, 'utf8').slice(0, 4000);
            out.push({ name: entry.name, layer: 'bot', current_content: body });
          }
        }
      }
    }
  } catch {}
  return out;
}

function scrubDetailRecursive(val, depth = 0) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') return scrubTelemetryText(val, 240);
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  if (depth >= 3) return scrubTelemetryText(JSON.stringify(val), 240);
  if (Array.isArray(val)) return val.slice(0, 12).map((item) => scrubDetailRecursive(item, depth + 1));
  if (typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val).slice(0, 16)) {
      out[scrubTelemetryText(k, 48)] = scrubDetailRecursive(val[k], depth + 1);
    }
    return out;
  }
  return scrubTelemetryText(String(val), 240);
}

function replayMatchesProposal(replayCase, targetRel, propTags = []) {
  const caseTags = (replayCase.tags || []).map((t) => String(t).toLowerCase());
  const matchPool = new Set(propTags.map((t) => String(t).toLowerCase()));
  const relLower = toPosixRel(targetRel).toLowerCase();
  matchPool.add(relLower);
  const parts = relLower.split('/');
  if (relLower.startsWith('.agents/skills/') && parts[2]) {
    matchPool.add(parts[2]);
    matchPool.add(`skill:${parts[2]}`);
  } else if (relLower.startsWith('.agents/rules/') && parts[2]) {
    const stem = parts[2].replace(/\.md$/i, '');
    matchPool.add(parts[2]);
    matchPool.add(stem);
    matchPool.add(`rule:${stem}`);
    matchPool.add(`rule:${parts[2]}`);
  } else if (relLower === 'memory.md') {
    matchPool.add('memory');
    matchPool.add('persona');
  } else if (relLower === 'topics.json') {
    matchPool.add('topics');
    matchPool.add('routing');
  }
  return caseTags.some((ct) => matchPool.has(ct));
}

function buildReflectorPrompt({
  day,
  events,
  chatSnippets,
  rulesMap,
  topicsConfig,
  topicFiles,
  installedSkills,
  rejectedProposals,
  metaDue,
  metaDiagnostics,
}) {
  const sanitizedEvents = events.slice(0, MAX_EVENTS_IN_PROMPT).map((ev) => ({
    ts: ev.ts,
    kind: ev.kind,
    brain: ev.brain,
    summary: scrubTelemetryText(ev.summary || '', 240),
    detail: scrubDetailRecursive(ev.detail ?? {}),
  }));

  const currentRulesSection = rulesMap.size
    ? [...rulesMap.entries()]
        .map(([name, body]) => `### ${name} (${charCount(body)}/${RULE_MAX_CHARS} chars)\n${body.trim()}`)
        .join('\n\n')
    : '（暂无实例规则）';

  const rejectedSection = rejectedProposals.length
    ? rejectedProposals
        .slice(-30)
        .map((r) => `- slug=${r.slug || ''} target=${r.target_rel || ''} fingerprint=${r.fingerprint || ''} title=${r.title || ''}`)
        .join('\n')
    : '（无）';

  const metaSection = metaDue && metaDiagnostics
    ? [
        '【双周元体检（Meta-Reflector）已到期】：',
        `- MEMORY.md 当前字数：${metaDiagnostics.memory_chars}/${metaDiagnostics.memory_budget}`,
        `- 连续 30 天零命中陈旧规则候选：${
          metaDiagnostics.stale_zero_hit_rules.length
            ? metaDiagnostics.stale_zero_hit_rules.map((r) => `${r.file} (${r.age_days}d)`).join(', ')
            : '无'
        }`,
        '- 若 MEMORY.md 混入了具体工具/流程操作规程，请生成 L2 瘦身提案（target_rel: "MEMORY.md" 或提取至技能/规则），绝不静默删改用户手工核心偏好；若存在 30 天陈旧规则需要清理，也一律作为 L2 提案（action: "delete"）输出等待人工审批。',
        '',
        '【当前 MEMORY.md 内容】：',
        metaDiagnostics.memory_content || '（空）',
      ].join('\n')
    : '';

  return [
    `你是 ClawBot 夜间分级复盘器（Experience & Meta Reflector）。请根据 ${day} 的结构化异常侧车事件与上下文，输出严格的单个 JSON 对象（不要调用任何工具，不要输出 JSON 以外的解释）。`,
    '',
    '分级与安全边界要求：',
    `1. L1 自动修复层（仅限 .agents/rules/<slug>.md 与 topics.json）：`,
    `   - 规则文件名必须匹配 ^[a-z0-9][a-z0-9-]{1,40}\\.md$，单文件 <= ${RULE_MAX_CHARS} 字，总文件数 <= ${MAX_RULES_FILES}，总字数 <= ${TOTAL_RULES_MAX_CHARS}；优先在同主题现有 .agents/rules/*.md 上增量合并与精炼，避免碎片化新建过多小文件（现有规则 >= 8 个时除非全新独立领域否则必须合并）；严禁包含可执行脚本代码块或危险命令（curl/wget/bash -c/rm -rf/config.json/bot_token/webhook_key）。`,
    `   - topics.json 引用的 file 必须已存在于 data/memory/topics/（可用文件：${topicFiles.join(', ') || '无'}）；单专题关键词 <= ${MAX_TOPIC_KEYWORDS} 个；优先保留已有高频有效词并增量补充漏命中词（除非接近 ${MAX_TOPIC_KEYWORDS} 上限否则不要删减旧有效词）；中文关键词 >= 2 字，纯英文 ASCII 关键词 >= 3 字符（禁止 "ai" 等宽泛短词）。`,
    '2. L2 人工审批提案层（写入 data/proposals/）：',
    '   - 凡涉及 .agents/skills/<name>/SKILL.md、scripts/*、tasks.js、skills-store/* 晋升或双周 MEMORY.md 瘦身 / 陈旧规则清理，必须放入 l2_proposals（target_layer 为 "bot" 或 "shared"）；修改实例层 SKILL.md 时必须在已提供的 current_content 全文基础上增量合并，严禁丢失原有的脚本路径、API 接口或鉴权说明。',
    '   - 严禁重复提交【已驳回提案指纹列表】中的废案。',
    '3. replay_probes：针对本次修复的异常构造 1~2 道可验证 ProbeCase（含 id, tags, user_message, expected_topics / prompt_must_include / must_match 等）。',
    '',
    '输出 JSON Schema：',
    '{"l1_rules":[{"file":"slug-name.md","content":"# 规则标题\\n- 规则正文","reason":"原因","tags":["rule:slug-name"]}],"l1_topics":{"topics":[{"name":"专题名","file":"existing.md","keywords":["关键词"]}]},"l2_proposals":[{"slug":"short-slug","title":"提案标题","target_rel":".agents/skills/demo/SKILL.md","target_layer":"bot","action":"write","summary":"改动原因与效果","patch_content":"完整新文件内容","tags":["skill:demo"]}],"replay_probes":[{"id":"replay-1","tags":["routing"],"user_message":"用户原句","expected_topics":["existing.md"]}]}',
    '（若无 L1 topics 变更，l1_topics 填 null；无变更的数组填空数组 []。）',
    '',
    `【当日异常侧车事件 (${sanitizedEvents.length} 条)】：`,
    JSON.stringify(sanitizedEvents, null, 2),
    '',
    '【关联脱敏对话片段】：',
    chatSnippets || '（无关联对话片段）',
    '',
    '【当前 .agents/rules/*.md】：',
    currentRulesSection,
    '',
    '【当前 topics.json】：',
    JSON.stringify({ topics: topicsConfig }, null, 2),
    '',
    '【已安装技能摘要】：',
    JSON.stringify(installedSkills),
    '',
    '【已驳回提案指纹列表（严禁重提）】：',
    rejectedSection,
    ...(metaSection ? ['', metaSection] : []),
  ].join('\n');
}

export function parseReflectorJson(rawOutput) {
  if (rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)) {
    return normalizeReflectorPayload(rawOutput);
  }
  let text = String(rawOutput ?? '').trim();
  if (!text) {
    throw new Error('Empty reflector response');
  }
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    text = fenced[1].trim();
  } else {
    const firstBrace = text.indexOf('{');
    const lastBrace = text.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      text = text.slice(firstBrace, lastBrace + 1);
    }
  }
  const parsed = JSON.parse(text);
  return normalizeReflectorPayload(parsed);
}

function normalizeReflectorPayload(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('Reflector payload must be a JSON object');
  }
  const l1Rules = Array.isArray(obj.l1_rules) ? obj.l1_rules : [];
  const l1Topics =
    obj.l1_topics && (Array.isArray(obj.l1_topics) || typeof obj.l1_topics === 'object')
      ? obj.l1_topics
      : null;
  const l2Proposals = Array.isArray(obj.l2_proposals) ? obj.l2_proposals : [];
  const rawReplays = Array.isArray(obj.replay_probes)
    ? obj.replay_probes
    : obj.replay_probe && typeof obj.replay_probe === 'object'
      ? [obj.replay_probe]
      : [];

  return {
    l1_rules: l1Rules,
    l1_topics: l1Topics,
    l2_proposals: l2Proposals,
    replay_probes: rawReplays,
  };
}

function runDefaultAgyReflector(promptText, { workDir, env = process.env } = {}) {
  const exe = env?.CLAWBOT_AGY_EXE || 'agy';
  const model = env?.CLAWBOT_CONSOLIDATION_MODEL || process.env.CLAWBOT_CONSOLIDATION_MODEL || '';
  const args = [
    '--dangerously-skip-permissions',
    ...(model ? ['--model', model] : []),
    ...AGY_STREAM_ARGS,
  ];

  return new Promise((resolve) => {
    const child = execFile(
      exe,
      args,
      {
        cwd: workDir,
        timeout: REFLECTOR_TIMEOUT_MS,
        env,
        maxBuffer: 10 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const outcome = agyOutcome(err, stdout, stderr);
        const usage = outcome.json?.usage || {};
        const inputTokens = Number(usage.input_tokens) || agyContextTokens(stdout) || 0;
        const outputTokens = Number(usage.output_tokens) || 0;
        resolve({
          ok: outcome.ok,
          outcome,
          response: outcome.json?.response ?? '',
          usage: { input_tokens: inputTokens, output_tokens: outputTokens },
          err,
          stdout,
          stderr,
        });
      }
    );
    child.stdin.on('error', () => {});
    child.stdin.end(agyInputLine(promptText));
  });
}

function loadBotGoldenProbes(botRoot) {
  const goldenPath = path.join(botRoot, 'data', 'probes', 'golden.json');
  if (!fs.existsSync(goldenPath)) return [];
  try {
    if (fs.lstatSync(goldenPath).isSymbolicLink()) return [];
    return loadProbeCases(goldenPath, { botRoot });
  } catch (err) {
    console.warn(`[evolution] 读取 golden.json 失败，按空基线题库继续: ${err.message}`);
    return [];
  }
}

function shouldAutoApproveBotProposals(botRoot, explicitOpt, env) {
  if (typeof explicitOpt === 'boolean') return explicitOpt;
  if (env?.CLAWBOT_AUTO_APPROVE_BOT_PROPOSALS === '1') return true;
  if (env?.CLAWBOT_AUTO_APPROVE_BOT_PROPOSALS === '0') return false;
  const check = checkNoSymlinkChain(botRoot, 'config.json');
  if (!check.ok) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(botRoot, 'config.json'), 'utf8'));
    return raw?.auto_approve_bot_proposals === true;
  } catch {
    return false;
  }
}

export async function runNightlyEvolution({
  botRoot = process.cwd(),
  day = null,
  now = Date.now(),
  runReflectorAgent = null,
  probeOptions = {},
  forceMeta = false,
  autoApproveBotProposals = undefined,
  env = process.env,
} = {}) {
  const t0 = performance.now();
  const resolvedBotRoot = path.resolve(botRoot);
  const targetDay =
    typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)
      ? day
      : getBeijingDateStr(-1, now);

  // 1. Quiet-day zero-LLM short-circuit (< 50 ms, 0 spawns, 0 tokens).
  const rawEvents = readDailyTelemetryEvents(resolvedBotRoot, targetDay);
  const hasTopicsSetup =
    fs.existsSync(path.join(resolvedBotRoot, 'topics.json')) ||
    fs.existsSync(path.join(resolvedBotRoot, 'data', 'memory', 'topics'));
  const actionableEvents = rawEvents.filter(
    (ev) => ev && typeof ev === 'object' && (ev.kind !== 'topic_miss' || hasTopicsSetup)
  );

  let evoState = loadEvolutionState(resolvedBotRoot);
  const presence = inspectMemoryAndRulesPresence(resolvedBotRoot);

  let metaDue = false;
  if (forceMeta) {
    metaDue = presence.hasMetaCandidates;
  } else if (evoState.last_meta_at === null || evoState.last_meta_at === undefined) {
    evoState = saveEvolutionState(resolvedBotRoot, { last_meta_at: now });
    metaDue = false;
  } else if (now - Number(evoState.last_meta_at) >= BIWEEKLY_META_INTERVAL_MS) {
    metaDue = presence.hasMetaCandidates;
  }

  if (actionableEvents.length === 0 && !metaDue) {
    return {
      status: 'skipped_quiet',
      day: targetDay,
      meta_due: false,
      llm_calls: 0,
      token_usage: { input_tokens: 0, output_tokens: 0 },
      l1_applied: [],
      l1_rejected: [],
      l2_written: [],
      l2_auto_applied: [],
      l2_skipped_rejected: [],
      duration_ms: Math.round((performance.now() - t0) * 100) / 100,
    };
  }

  // 2. Respect brain quota circuit breaker from core/brains/failover.js.
  const reflectorBrain = String(probeOptions.brainId || 'agy').trim().toLowerCase() || 'agy';
  const quotaBefore = getBrainQuotaState(reflectorBrain, resolvedBotRoot, now);
  if (quotaBefore.blocked) {
    return {
      status: 'deferred_quota',
      deferred_reason: 'quota_blocked',
      day: targetDay,
      brain: reflectorBrain,
      resets_at: quotaBefore.resetsAt || quotaBefore.untilMs || null,
      meta_due: metaDue,
      llm_calls: 0,
      token_usage: { input_tokens: 0, output_tokens: 0 },
      l1_applied: [],
      l1_rejected: [],
      l2_written: [],
      l2_auto_applied: [],
      l2_skipped_rejected: [],
      duration_ms: Math.round((performance.now() - t0) * 100) / 100,
    };
  }

  // 3. Single-turn Experience / Meta Reflector in an empty os.tmpdir() directory.
  const topicsConfig = loadTopicsConfig(resolvedBotRoot);
  const topicFiles = listAvailableTopicFiles(resolvedBotRoot);
  const installedSkills = listInstalledSkillsSummary(resolvedBotRoot);
  const chatSnippets = collectSanitizedChatSnippets(resolvedBotRoot, targetDay, actionableEvents);
  const metaDiagnostics = metaDue ? collectMetaDiagnostics(resolvedBotRoot, now, evoState) : null;

  const promptText = buildReflectorPrompt({
    day: targetDay,
    events: actionableEvents,
    chatSnippets,
    rulesMap: presence.rulesMap,
    topicsConfig,
    topicFiles,
    installedSkills,
    rejectedProposals: evoState.rejected_proposals,
    metaDue,
    metaDiagnostics,
  });

  let llmCalls = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;

  const invokeReflectorOnce = async (turnPrompt, { attempt = 1, retryFeedback = null } = {}) => {
    const emptyWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawbot-reflector-'));
    try {
      if (typeof runReflectorAgent === 'function') {
        llmCalls += 1;
        const customRes = await runReflectorAgent({
          prompt: turnPrompt,
          cwd: emptyWorkDir,
          botRoot: resolvedBotRoot,
          day: targetDay,
          metaDue,
          events: actionableEvents,
          rejectedProposals: evoState.rejected_proposals,
          attempt,
          retryFeedback,
        });
        if (customRes && typeof customRes === 'object' && ('response' in customRes || 'payload' in customRes)) {
          totalInputTokens += Number(customRes.usage?.input_tokens) || 0;
          totalOutputTokens += Number(customRes.usage?.output_tokens) || 0;
          return { ok: true, payload: parseReflectorJson(customRes.payload ?? customRes.response) };
        }
        return { ok: true, payload: parseReflectorJson(customRes) };
      }

      llmCalls += 1;
      const agyRes = await runDefaultAgyReflector(turnPrompt, { workDir: emptyWorkDir, env });
      totalInputTokens += agyRes.usage.input_tokens;
      totalOutputTokens += agyRes.usage.output_tokens;

      if (!agyRes.ok) {
        const combinedErrText = `${agyRes.outcome?.reason || ''}\n${agyRes.stderr || ''}\n${agyRes.stdout || ''}`;
        const quotaHit = classifyQuotaError({ message: combinedErrText }, reflectorBrain, now);
        if (quotaHit) {
          const updatedQuota = recordBrainQuotaHit(
            reflectorBrain,
            { message: quotaHit.message, resetsAt: quotaHit.resetsAt },
            resolvedBotRoot,
            now
          );
          return {
            ok: false,
            quotaDeferred: true,
            resetsAt: updatedQuota?.resetsAt || updatedQuota?.untilMs || null,
          };
        }
        return {
          ok: false,
          quotaDeferred: false,
          error: agyRes.outcome?.reason || 'reflector agent execution failed',
        };
      }
      return { ok: true, payload: parseReflectorJson(agyRes.response) };
    } catch (err) {
      const quotaHit = classifyQuotaError(err, reflectorBrain, now);
      if (quotaHit) {
        const updatedQuota = recordBrainQuotaHit(
          reflectorBrain,
          { message: quotaHit.message, resetsAt: quotaHit.resetsAt },
          resolvedBotRoot,
          now
        );
        return {
          ok: false,
          quotaDeferred: true,
          resetsAt: updatedQuota?.resetsAt || updatedQuota?.untilMs || null,
        };
      }
      return {
        ok: false,
        quotaDeferred: false,
        error: err.message || String(err),
      };
    } finally {
      fs.rmSync(emptyWorkDir, { recursive: true, force: true });
    }
  };

  const firstCall = await invokeReflectorOnce(promptText, { attempt: 1, retryFeedback: null });
  if (!firstCall.ok) {
    if (firstCall.quotaDeferred) {
      return {
        status: 'deferred_quota',
        deferred_reason: 'quota_blocked',
        day: targetDay,
        brain: reflectorBrain,
        resets_at: firstCall.resetsAt,
        meta_due: metaDue,
        llm_calls: llmCalls,
        token_usage: { input_tokens: totalInputTokens, output_tokens: totalOutputTokens },
        l1_applied: [],
        l1_rejected: [],
        l2_written: [],
        l2_auto_applied: [],
        l2_skipped_rejected: [],
        duration_ms: Math.round((performance.now() - t0) * 100) / 100,
      };
    }
    return {
      status: 'reflector_failed',
      error: firstCall.error,
      day: targetDay,
      meta_due: metaDue,
      llm_calls: llmCalls,
      token_usage: { input_tokens: totalInputTokens, output_tokens: totalOutputTokens },
      l1_applied: [],
      l1_rejected: [],
      l2_written: [],
      l2_auto_applied: [],
      l2_skipped_rejected: [],
      duration_ms: Math.round((performance.now() - t0) * 100) / 100,
    };
  }

  const goldenCases = Array.isArray(probeOptions.cases)
    ? probeOptions.cases.map((c, idx) => validateProbeCase(c, idx))
    : loadBotGoldenProbes(resolvedBotRoot);

  const hasCustomRunProbes = typeof probeOptions.runProbes === 'function';
  let anyProbeQuotaDeferred = false;
  const executeProbes = async (opts) => {
    if (!hasCustomRunProbes && (!opts.cases || opts.cases.length === 0) && (!opts.replayProbes || opts.replayProbes.length === 0)) {
      return {
        passed: true,
        mode: opts.mode || 'full',
        deferred_reason: null,
        skipped_llm_for_quota: false,
        improved_count: 0,
        regression_count: 0,
        replay_failed_count: 0,
        regressions: [],
        replay_failures: [],
        cases: [],
        token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0, llm_turns_executed: 0 },
      };
    }
    const fn = hasCustomRunProbes ? probeOptions.runProbes : runContrastiveProbes;
    const report = await fn(opts);
    if (report?.skipped_llm_for_quota || report?.deferred_reason === 'quota_blocked') {
      anyProbeQuotaDeferred = true;
      if (!report?.skipped_llm_for_quota) {
        const qe = Array.isArray(report?.execution_errors)
          ? report.execution_errors.find((e) => e?.quota_error)
          : null;
        const quotaMsg = qe?.error || '429 quota reached during probe execution';
        const parsed = classifyQuotaError({ message: quotaMsg }, reflectorBrain, now);
        recordBrainQuotaHit(
          reflectorBrain,
          { message: parsed?.message || quotaMsg, resetsAt: parsed?.resetsAt || null },
          resolvedBotRoot,
          now
        );
      }
    }
    return report;
  };

  // 4. Boundary Structural Firewall & Contrastive Probe Evaluation (with at most 1 error-feedback makeup retry).
  const evaluateL1Attempt = async (payload) => {
    const fw = checkRuleAndTopicChanges({
      botRoot: resolvedBotRoot,
      l1Rules: payload.l1_rules,
      l1Topics: payload.l1_topics,
    });
    const rej = [...fw.rejectedRules];
    if (fw.rejectedTopics) {
      rej.push({
        file: 'topics.json',
        reason: fw.rejectedTopics.reason,
      });
    }
    const replays = [];
    const seenIds = new Set();
    for (let i = 0; i < payload.replay_probes.length; i++) {
      try {
        const validated = validateProbeCase(payload.replay_probes[i], i);
        if (!seenIds.has(validated.id)) {
          seenIds.add(validated.id);
          replays.push(validated);
        }
      } catch (err) {
        console.warn(`[evolution] 跳过格式不合法的 replay_probe[${i}]: ${err.message}`);
      }
    }
    const hasCand = Object.keys(fw.candidateOverlays).length > 0;
    let report = null;
    if (hasCand) {
      report = await executeProbes({
        botRoot: resolvedBotRoot,
        candidateOverlays: fw.candidateOverlays,
        cases: goldenCases,
        changedTags: fw.changedTags,
        replayProbes: replays,
        mode: probeOptions.mode || 'full',
        brainId: probeOptions.brainId,
        maxLlmProbes: probeOptions.maxLlmProbes ?? 5,
        perProbeTimeoutMs: probeOptions.perProbeTimeoutMs ?? 90_000,
        env,
      });
      llmCalls += Number(report?.token_usage?.llm_turns_executed) || 0;
      totalInputTokens += Number(report?.token_usage?.input_tokens) || 0;
      totalOutputTokens += Number(report?.token_usage?.output_tokens) || 0;
    }
    return {
      payload,
      firewall: fw,
      l1Rejected: rej,
      validReplayProbes: replays,
      hasL1Candidates: hasCand,
      l1ProbeReport: report,
    };
  };

  const sanitizeDiagnosticReason = (raw) =>
    scrubTelemetryText(
      String(raw || '')
        .replace(/\/var\/lib\/clawbot\/auth\S*/gi, '[shared-auth-path]')
        .replace(/@?data\/skills\S*/gi, '[skill-credential-path]')
        .replace(/\bbot_token\b/gi, '[redacted-token-field]')
        .replace(/\bwebhook_key\b/gi, '[redacted-webhook-field]')
        .replace(/\brm\s+-[^\s;]+/gi, '[destructive-rm]'),
      240
    );

  const isPlausibleValidL2Proposal = (rawProp) => {
    if (!rawProp || typeof rawProp !== 'object') return false;
    const targetRel = toPosixRel(rawProp.target_rel || '');
    if (!targetRel) return false;
    const classified = classifyProposalTargetKind(targetRel);
    if (classified.blocked) return false;
    const action = rawProp.action === 'delete' ? 'delete' : 'write';
    let effectiveLayer =
      rawProp.target_layer === 'shared' || !classified.allowedBotLocal ? 'shared' : 'bot';
    if (effectiveLayer === 'bot' && classified.kind === 'skill') {
      if (!checkNoSymlinkChain(resolvedBotRoot, targetRel).ok) effectiveLayer = 'shared';
    }
    if (effectiveLayer === 'bot') {
      const check = validateBotProposalTarget(resolvedBotRoot, targetRel, {
        action,
        patchContent: action === 'delete' ? null : String(rawProp.patch_content ?? ''),
      });
      if (!check.ok) return false;
    }
    return true;
  };

  const mergeValidL2Proposals = (firstList, secondList) => {
    const out = Array.isArray(secondList) ? [...secondList] : [];
    const seenKeys = new Set(
      out
        .filter((p) => p && typeof p === 'object' && p.target_rel)
        .map((p) => `${toPosixRel(p.target_rel)}::${p.action === 'delete' ? 'delete' : 'write'}`)
    );
    for (const p of Array.isArray(firstList) ? firstList : []) {
      if (!isPlausibleValidL2Proposal(p)) continue;
      const key = `${toPosixRel(p.target_rel)}::${p.action === 'delete' ? 'delete' : 'write'}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        out.push(p);
      }
    }
    return out;
  };

  const buildL1RetryFeedback = (att) => {
    const lines = [
      '【⚠️ 第 1 版 L1 候选补丁未通过质检，现给你 1 次带错因补考机会（最多仅此 1 次）】',
      '你第 1 版提交的候选摘要：',
      JSON.stringify(
        {
          l1_rules: att.payload.l1_rules,
          l1_topics: att.payload.l1_topics,
          l2_proposals: att.payload.l2_proposals,
          replay_probes: att.payload.replay_probes,
        },
        null,
        2
      ).slice(0, 3600),
    ];
    if (att.l1Rejected.length > 0) {
      lines.push('⛔ 安全与结构防火墙拦截原因：');
      for (const item of att.l1Rejected) {
        lines.push(`- ${item.file}: ${item.reason}`);
      }
    }
    const regs = att.l1ProbeReport?.regressions || [];
    if (regs.length > 0) {
      lines.push('⛔ Golden Probes 老题退化明细（原本通过、打上你的补丁后失败）：');
      for (const r of regs) {
        const reasons = Array.isArray(r.candidate_failures) && r.candidate_failures.length
          ? r.candidate_failures.join('; ')
          : 'probe regression';
        lines.push(`- ${r.id}: ${reasons}`);
      }
    }
    const repFails = att.l1ProbeReport?.replay_failures || [];
    if (repFails.length > 0) {
      lines.push('⛔ 当日错题回放未通过明细：');
      for (const rf of repFails) {
        const reasons = Array.isArray(rf.candidate_failures) && rf.candidate_failures.length
          ? rf.candidate_failures.join('; ')
          : 'replay probe failed';
        lines.push(`- ${rf.id}: ${reasons}`);
      }
    }
    lines.push(
      '修正要求：请针对上述具体报错修订 L1 规则或关键词（例如保留被误删的旧有效词、收窄导致串戏的宽泛词、补齐缺失约束、裁剪超限字数或移除违规片段），并重新输出完整 JSON（务必保留第 1 版中合法的 l2_proposals 与有效的 replay_probes）。严禁为了逃避报错直接清空 L1 修复项；若确认该问题无法靠 L1 规则/索引解决，必须新增针对该问题的合法 l2_proposals。'
    );
    return lines.join('\n');
  };

  const firstAttempt = await evaluateL1Attempt(firstCall.payload);
  let activeAttempt = firstAttempt;
  let l1Retried = false;

  const maxL1Retries = Number.isInteger(probeOptions.maxL1Retries) ? Math.max(0, probeOptions.maxL1Retries) : 1;
  const firstProbeFailed = Boolean(
    firstAttempt.hasL1Candidates &&
      firstAttempt.l1ProbeReport &&
      !firstAttempt.l1ProbeReport.passed &&
      !firstAttempt.l1ProbeReport.skipped_llm_for_quota &&
      firstAttempt.l1ProbeReport.deferred_reason !== 'quota_blocked'
  );
  const firstFirewallFailed = firstAttempt.l1Rejected.length > 0;

  if (
    maxL1Retries >= 1 &&
    (firstProbeFailed || firstFirewallFailed) &&
    !anyProbeQuotaDeferred &&
    !getBrainQuotaState(reflectorBrain, resolvedBotRoot, now).blocked
  ) {
    const retryFeedback = buildL1RetryFeedback(firstAttempt);
    const secondCall = await invokeReflectorOnce(`${promptText}\n\n${retryFeedback}`, {
      attempt: 2,
      retryFeedback,
    });
    if (!secondCall.ok && secondCall.quotaDeferred) {
      return {
        status: 'deferred_quota',
        deferred_reason: 'quota_blocked',
        day: targetDay,
        brain: reflectorBrain,
        resets_at: secondCall.resetsAt,
        meta_due: metaDue,
        llm_calls: llmCalls,
        token_usage: { input_tokens: totalInputTokens, output_tokens: totalOutputTokens },
        l1_retried: false,
        l1_applied: [],
        l1_rejected: [],
        diagnostic_proposal: null,
        l2_written: [],
        l2_auto_applied: [],
        l2_skipped_rejected: [],
        l2_blocked: [],
        duration_ms: Math.round((performance.now() - t0) * 100) / 100,
      };
    }
    if (secondCall.ok) {
      l1Retried = true;
      const secondAttempt = await evaluateL1Attempt(secondCall.payload);
      const firstL2Keys = new Set(
        (Array.isArray(firstAttempt.payload.l2_proposals) ? firstAttempt.payload.l2_proposals : [])
          .filter(isPlausibleValidL2Proposal)
          .map((p) => `${toPosixRel(p.target_rel)}::${p.action === 'delete' ? 'delete' : 'write'}`)
      );
      const addedNewValidL2 = (Array.isArray(secondAttempt.payload.l2_proposals)
        ? secondAttempt.payload.l2_proposals
        : []
      ).some(
        (p) =>
          isPlausibleValidL2Proposal(p) &&
          !firstL2Keys.has(`${toPosixRel(p.target_rel)}::${p.action === 'delete' ? 'delete' : 'write'}`)
      );
      const lazyEmptyEscape =
        !secondAttempt.hasL1Candidates &&
        secondAttempt.l1Rejected.length === 0 &&
        !addedNewValidL2;

      const mergedL2 = mergeValidL2Proposals(
        firstAttempt.payload.l2_proposals,
        secondAttempt.payload.l2_proposals
      );
      if (!lazyEmptyEscape) {
        secondAttempt.payload = { ...secondAttempt.payload, l2_proposals: mergedL2 };
        activeAttempt = secondAttempt;
      } else {
        firstAttempt.payload = { ...firstAttempt.payload, l2_proposals: mergedL2 };
        activeAttempt = firstAttempt;
      }
    }
  }

  const reflectorPayload = activeAttempt.payload;
  const firewall = activeAttempt.firewall;
  const l1Rejected = activeAttempt.l1Rejected;
  const validReplayProbes = activeAttempt.validReplayProbes;
  const hasL1Candidates = activeAttempt.hasL1Candidates;
  const l1ProbeReport = activeAttempt.l1ProbeReport;

  // 5. Contrastive Probe Gate & Atomic L1 Write.
  const l1Applied = [];
  let diagnosticProposal = null;
  const safeRejectedItems = l1Rejected.map((r) => ({
    file: scrubTelemetryText(String(r.file || ''), 120),
    reason: sanitizeDiagnosticReason(r.reason),
  }));

  if (hasL1Candidates) {
    if (l1ProbeReport?.passed === true) {
      for (const rule of firewall.acceptedRules) {
        writeFileAtomicNoSymlink(resolvedBotRoot, rule.relPath, rule.content);
        l1Applied.push(rule.relPath);
      }
      if (firewall.acceptedTopics) {
        writeFileAtomicNoSymlink(
          resolvedBotRoot,
          'topics.json',
          firewall.candidateOverlays['topics.json']
        );
        l1Applied.push('topics.json');
      }
    } else if (!l1ProbeReport?.skipped_llm_for_quota && l1ProbeReport?.deferred_reason !== 'quota_blocked') {
      const regIds = (l1ProbeReport?.regressions || []).map((r) => r.id);
      const repFailIds = (l1ProbeReport?.replay_failures || []).map((r) => r.id);
      const attemptedPaths = Object.keys(firewall.candidateOverlays).join(', ');
      const retryTag = l1Retried ? '（已自动带错因补考 1 次仍未通过）' : '';
      diagnosticProposal = writeProposalFile(resolvedBotRoot, {
        day: targetDay,
        slug: 'l1-probe-blocked',
        kind: 'l1_probe_diagnostic',
        title: `L1 候选变更未通过回归探针已自动拦截${retryTag}`,
        target_rel: attemptedPaths,
        target_layer: 'shared',
        action: 'write',
        summary: [
          ...(l1Retried ? ['补考状态：已带错因自动重修补考 1 次仍未通过'] : []),
          `候选文件：${attemptedPaths}`,
          `退化题数：${l1ProbeReport?.regression_count ?? 0}${regIds.length ? ` (${regIds.join(', ')})` : ''}`,
          `错题回放未过数：${l1ProbeReport?.replay_failed_count ?? 0}${repFailIds.length ? ` (${repFailIds.join(', ')})` : ''}`,
          ...(safeRejectedItems.length
            ? [`同时存在防火墙拦截项：${safeRejectedItems.map((r) => `${r.file} (${r.reason})`).join('、')}`]
            : []),
          '线上 .agents/rules/*.md 与 topics.json 保持原状未改动。',
        ].join('；'),
        patch_content: JSON.stringify(
          {
            candidate_overlays: firewall.candidateOverlays,
            ...(safeRejectedItems.length ? { firewall_rejected: safeRejectedItems } : {}),
          },
          null,
          2
        ),
        probe: {
          executed: true,
          passed: false,
          retried: l1Retried,
          deferred_reason: l1ProbeReport?.deferred_reason || null,
          mode: l1ProbeReport?.mode || 'full',
          improved_count: l1ProbeReport?.improved_count ?? 0,
          regression_count: l1ProbeReport?.regression_count ?? 0,
          cases_checked: l1ProbeReport?.cases?.length ?? 0,
        },
      });
    }
  }

  if (!diagnosticProposal && safeRejectedItems.length > 0 && !anyProbeQuotaDeferred) {
    const attemptedFiles = safeRejectedItems.map((r) => r.file).join(', ');
    const retryTag = l1Retried ? '（已自动带错因补考 1 次仍未通过）' : '';
    diagnosticProposal = writeProposalFile(resolvedBotRoot, {
      day: targetDay,
      slug: 'l1-probe-blocked',
      kind: 'l1_probe_diagnostic',
      title: `L1 候选变更未通过安全结构防火墙已自动拦截${retryTag}`,
      target_rel: attemptedFiles,
      target_layer: 'shared',
      action: 'write',
      summary: [
        ...(l1Retried ? ['补考状态：已带错因自动重修补考 1 次仍未通过'] : []),
        `拦截项：${safeRejectedItems.map((r) => `${r.file} (${r.reason})`).join('、')}`,
        l1Applied.length
          ? `其余通过探针的 L1 项已正常生效（${l1Applied.join(', ')}）。`
          : '线上 .agents/rules/*.md 与 topics.json 保持原状未改动。',
      ].join('；'),
      patch_content: JSON.stringify({ rejected: safeRejectedItems }, null, 2),
      probe: {
        executed: false,
        passed: false,
        retried: l1Retried,
        note: '安全与结构防火墙拦截',
      },
    });
  }

  // 6. L2 Proposals & Bi-weekly Meta-Reflector Proposals.
  const autoApproveBot = shouldAutoApproveBotProposals(
    resolvedBotRoot,
    autoApproveBotProposals,
    env
  );
  const l2Written = [];
  const l2AutoApplied = [];
  const l2SkippedRejected = [];
  const l2Blocked = [];

  for (let i = 0; i < reflectorPayload.l2_proposals.length; i++) {
    const rawProp = reflectorPayload.l2_proposals[i];
    if (!rawProp || typeof rawProp !== 'object') continue;

    const targetRel = toPosixRel(rawProp.target_rel || '');
    if (!targetRel) continue;

    const action = rawProp.action === 'delete' ? 'delete' : 'write';
    const classified = classifyProposalTargetKind(targetRel);
    if (classified.blocked) {
      l2Blocked.push({ target_rel: targetRel, reason: classified.reason });
      continue;
    }

    let effectiveLayer =
      rawProp.target_layer === 'shared' || !classified.allowedBotLocal ? 'shared' : 'bot';

    // If .agents/skills/<name> is an installed symlink to shared skills-store, force shared layer so bot never mutates skills-store!
    if (effectiveLayer === 'bot' && classified.kind === 'skill') {
      const symlinkCheck = checkNoSymlinkChain(resolvedBotRoot, targetRel);
      if (!symlinkCheck.ok) {
        effectiveLayer = 'shared';
      }
    }

    const patchContent = action === 'delete' ? null : String(rawProp.patch_content ?? '');
    const explicitSlug = sanitizeSlug(rawProp.slug || '', '');
    const fallbackHash = crypto
      .createHash('sha1')
      .update(`${targetRel}\n${rawProp.title || ''}\n${patchContent || ''}`)
      .digest('hex')
      .slice(0, 6);
    const slug = explicitSlug || `proposal-${fallbackHash}`;
    const fingerprint = computeProposalFingerprint({
      target_rel: targetRel,
      target_layer: effectiveLayer,
      action,
      patch_content: patchContent ?? '',
      slug,
    });
    const topicKey = computeProposalTopicKey({
      target_rel: targetRel,
      target_layer: effectiveLayer,
      slug,
    });

    if (
      isProposalRejected(
        {
          slug,
          action,
          patch_content: patchContent,
          target_rel: targetRel,
          target_layer: effectiveLayer,
          fingerprint,
        },
        evoState
      )
    ) {
      l2SkippedRejected.push({ slug, target_rel: targetRel, fingerprint });
      continue;
    }

    let l2ProbeReport = null;
    let probeMeta = {
      executed: false,
      passed: null,
      note: '需宿主机运维层人工复核（共享只读层）',
    };

    if (effectiveLayer === 'bot') {
      const targetValidation = validateBotProposalTarget(resolvedBotRoot, targetRel, {
        action,
        patchContent,
      });
      if (!targetValidation.ok) {
        l2Blocked.push({ target_rel: targetRel, reason: targetValidation.reason });
        continue;
      }

      if (anyProbeQuotaDeferred || getBrainQuotaState(reflectorBrain, resolvedBotRoot, now).blocked) {
        anyProbeQuotaDeferred = true;
        probeMeta = {
          executed: false,
          passed: false,
          deferred_reason: 'quota_blocked',
          mode: probeOptions.mode || 'full',
          improved_count: 0,
          regression_count: 0,
          cases_checked: 0,
        };
      } else {
        const overlayValue =
          targetValidation.action === 'delete' ? null : targetValidation.content;
        const propTags = Array.isArray(rawProp.tags)
          ? rawProp.tags.map((t) => String(t).trim()).filter(Boolean)
          : [];
        const matchingL2Replays = validReplayProbes.filter((rp) =>
          replayMatchesProposal(rp, targetValidation.rel, propTags)
        );

        l2ProbeReport = await executeProbes({
          botRoot: resolvedBotRoot,
          candidateOverlays: { [targetValidation.rel]: overlayValue },
          cases: goldenCases,
          changedTags: propTags,
          replayProbes: matchingL2Replays,
          mode: probeOptions.mode || 'full',
          brainId: probeOptions.brainId,
          maxLlmProbes: probeOptions.maxLlmProbes ?? 5,
          perProbeTimeoutMs: probeOptions.perProbeTimeoutMs ?? 90_000,
          env,
        });

        llmCalls += Number(l2ProbeReport?.token_usage?.llm_turns_executed) || 0;
        totalInputTokens += Number(l2ProbeReport?.token_usage?.input_tokens) || 0;
        totalOutputTokens += Number(l2ProbeReport?.token_usage?.output_tokens) || 0;

        probeMeta = {
          executed: true,
          passed: Boolean(l2ProbeReport?.passed),
          deferred_reason: l2ProbeReport?.deferred_reason || null,
          mode: l2ProbeReport?.mode || 'full',
          improved_count: l2ProbeReport?.improved_count ?? 0,
          regression_count: l2ProbeReport?.regression_count ?? 0,
          cases_checked: l2ProbeReport?.cases?.length ?? 0,
        };
      }
    }

    // 删除规则（action === 'delete'）与改写核心档案（MEMORY.md）一律保留人工微信审批，绝不静默自动放行
    const isDestructiveOrCoreMemory =
      action === 'delete' || targetRel.toLowerCase() === 'memory.md';
    const skillHasLlmCoverage =
      classified.kind !== 'skill' ||
      hasCustomRunProbes ||
      Number(l2ProbeReport?.token_usage?.llm_turns_executed) > 0;
    const canAutoApply =
      autoApproveBot &&
      !isDestructiveOrCoreMemory &&
      effectiveLayer === 'bot' &&
      probeMeta.executed === true &&
      probeMeta.passed === true &&
      !probeMeta.deferred_reason &&
      skillHasLlmCoverage;

    if (canAutoApply) {
      const recheck = validateBotProposalTarget(resolvedBotRoot, targetRel, {
        action,
        patchContent,
      });
      if (recheck.ok) {
        if (recheck.action === 'delete') {
          deleteFileNoSymlink(resolvedBotRoot, recheck.rel);
        } else {
          writeFileAtomicNoSymlink(resolvedBotRoot, recheck.rel, recheck.content);
        }
        const archived = writeProposalFile(
          resolvedBotRoot,
          {
            day: targetDay,
            slug,
            kind: metaDue && rawProp.kind ? rawProp.kind : 'l2_proposal',
            title: String(rawProp.title || slug).trim(),
            target_rel: recheck.rel,
            target_layer: 'bot',
            action: recheck.action,
            summary: String(rawProp.summary || '').trim(),
            patch_content: patchContent,
            tags: Array.isArray(rawProp.tags) ? rawProp.tags : [],
            fingerprint,
            topic_key: topicKey,
            probe: probeMeta,
            auto_applied: true,
          },
          { subdir: 'done' }
        );
        l2AutoApplied.push({
          slug,
          fileName: archived.fileName,
          relPath: archived.relPath,
          target_rel: recheck.rel,
          target_layer: 'bot',
          action: recheck.action,
          fingerprint,
          probe: probeMeta,
        });
        continue;
      }
    }

    const written = writeProposalFile(resolvedBotRoot, {
      day: targetDay,
      slug,
      kind: metaDue && rawProp.kind ? rawProp.kind : 'l2_proposal',
      title: String(rawProp.title || slug).trim(),
      target_rel: targetRel,
      target_layer: effectiveLayer,
      action,
      summary: String(rawProp.summary || '').trim(),
      patch_content: patchContent,
      tags: Array.isArray(rawProp.tags) ? rawProp.tags : [],
      fingerprint,
      topic_key: topicKey,
      probe: probeMeta,
    });

    l2Written.push({
      slug,
      fileName: written.fileName,
      relPath: written.relPath,
      target_rel: targetRel,
      target_layer: effectiveLayer,
      fingerprint,
      probe: probeMeta,
    });
  }

  const status =
    anyProbeQuotaDeferred || l1ProbeReport?.skipped_llm_for_quota || l1ProbeReport?.deferred_reason === 'quota_blocked'
      ? 'deferred_quota'
      : hasL1Candidates && l1ProbeReport && !l1ProbeReport.passed
        ? 'l1_blocked_by_probes'
        : l1Applied.length === 0 && l1Rejected.length > 0
          ? 'l1_blocked_by_firewall'
          : 'ok';

  saveEvolutionState(resolvedBotRoot, {
    last_run_day: targetDay,
    last_run_at: now,
    last_status: status,
    ...(metaDue && status !== 'deferred_quota' ? { last_meta_at: now } : {}),
  });

  return {
    status,
    day: targetDay,
    meta_due: metaDue,
    llm_calls: llmCalls,
    token_usage: {
      input_tokens: totalInputTokens,
      output_tokens: totalOutputTokens,
    },
    l1_retried: l1Retried,
    l1_applied: l1Applied,
    l1_rejected: l1Rejected,
    l1_probe_report: l1ProbeReport,
    diagnostic_proposal: diagnosticProposal ? diagnosticProposal.relPath : null,
    l2_written: l2Written,
    l2_auto_applied: l2AutoApplied,
    l2_skipped_rejected: l2SkippedRejected,
    l2_blocked: l2Blocked,
    duration_ms: Math.round((performance.now() - t0) * 100) / 100,
  };
}
