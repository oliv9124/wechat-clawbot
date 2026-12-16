import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  CLAUDE_EFFORT_LEVELS,
   CLAUDE_MODEL_ERROR,
  STANDARD_CLAUDE_MODELS,
  chosenClaudeEffort,
  chosenClaudeModel,
  claudeSettingsConfig,
  listClaudeModels,
} from './brains/claude.js';
import {
  GEMINI_MODEL_ERROR,
  STANDARD_GEMINI_MODELS,
  chosenGeminiModel,
  geminiSettingsConfig,
  listGeminiModels,
} from './brains/gemini.js';

export {
  CLAUDE_EFFORT_LEVELS,
  STANDARD_CLAUDE_MODELS,
  chosenClaudeEffort,
  chosenClaudeModel,
  claudeSettingsConfig,
  listClaudeModels,
  STANDARD_GEMINI_MODELS,
  chosenGeminiModel,
  geminiSettingsConfig,
  listGeminiModels,
};

export const MENU_TTL_MS = (Number(process.env.ROUTINE_MENU_TTL_SECONDS) || 300) * 1000;
const TTL_TEXT = MENU_TTL_MS % 60_000 === 0 ? `${MENU_TTL_MS / 60_000} 分钟` : `${Math.round(MENU_TTL_MS / 1000)} 秒`;

export const HIDDEN_MODEL = /^claude-/i;

export function parseAgyModels(stdout) {
  const out = [];
  const seen = new Set();
  for (const line of String(stdout || '').split('\n')) {
    const m = line.match(/^\s*([A-Za-z0-9][\w.:-]*)\t+(\S.*?)\s*$/);
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]);
    out.push({ id: m[1], name: m[2] });
  }
  return out;
}

const failWhy = (error) => (error?.killed ? '超时了' : error ? `出错了（退出码 ${error.code ?? '?'}）` : '给的列表是空的');

export function listAgyModels({ cwd, env = process.env, exe = 'agy', timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    const child = execFile(exe, ['models'], { cwd, env, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      const all = parseAgyModels(stdout);
      if (!all.length) return resolve({ ok: false, models: [], hidden: 0, why: failWhy(error), detail: String(stderr || '').trim().slice(-200) });
      const models = all.filter((m) => !HIDDEN_MODEL.test(m.id));
      resolve({ ok: true, models, hidden: all.length - models.length });
    });
    child.stdin?.end();
  });
}

export function accountDefaultModel(home = process.env.HOME) {
  if (!home) return '';
  try {
    const s = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
    return typeof s.model === 'string' ? s.model.trim() : '';
  } catch {
    return '';
  }
}

export function chosenModel(brain) {
  const id = typeof brain?.agy_model === 'string' ? brain.agy_model.trim() : '';
  return id ? { id, name: String(brain.agy_model_name || id) } : null;
}

export function parseMenuNumber(text) {
  const raw = String(text || '').normalize('NFKC').trim();
  const named = raw.replace(/^[@＠]?[^\s，,：:。.!！?？\d]{1,6}[，,：:\s]+/, '');
  for (const t of [raw, named]) {
    const m = t.match(/^(\d{1,3})\s*[。.!！]?$/);
    if (m) return Number(m[1]);
  }
  return null;
}

export const MENU_KINDS = ['brain', 'model', 'gpt_model', 'effort', 'claude_model', 'claude_effort', 'gemini_model'];

export function activeMenu(brain, now = Date.now()) {
  const m = brain?.menu;
  if (!m || !MENU_KINDS.includes(m.kind) || !Array.isArray(m.items) || !m.items.length) return null;
  const age = now - Number(m.at);
  return age >= 0 && age < MENU_TTL_MS ? m : null;
}

export function menuPick(text, brain, now = Date.now()) {
  const n = parseMenuNumber(text);
  if (n === null) return null;
  const menu = activeMenu(brain, now);
  if (!menu) return null;
  return { menu, n, item: n >= 1 ? menu.items[n - 1] || null : null };
}

export function brainMenuItems(allowed = ['agy', 'codex']) {
  const list = Array.isArray(allowed) && allowed.length > 0 ? allowed : ['agy', 'codex'];
  return list.map((brain) => ({ brain }));
}

export function brainMenuText({
  mode,
  allowed = null,
  defaultBrain = 'agy',
  codexEnabled = false,
  codexNote = '',
  claudeNote = '',
  geminiNote = '',
  modelName = '',
} = {}) {
  const brains = Array.isArray(allowed) && allowed.length > 0
    ? allowed
    : (codexEnabled ? ['agy', 'codex'] : ['agy']);
  const normalizedMode = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  const activeBrain = brains.includes(normalizedMode)
    ? normalizedMode
    : (brains.includes(defaultBrain) ? defaultBrain : brains[0]);

  const rowForBrain = (brainId) => {
    if (brainId === 'agy') return `Antigravity（模型：${modelName || '账号默认'}）`;
    if (brainId === 'codex') return `GPT（${codexNote || '已开启'}）`;
    if (brainId === 'claude') return `Claude（${claudeNote || '已开启'}）`;
    if (brainId === 'gemini') return `Gemini（${geminiNote || '已开启'}）`;
    return `${brainId}（已开启）`;
  };

  const lines = ['现在能用的大脑：'];
  brains.forEach((brainId, idx) => {
    const mark = brainId === activeBrain ? ' 👈 正在用' : '';
    lines.push(`${idx + 1}. ${rowForBrain(brainId)}${mark}`);
  });

  const modelCommands = ['模型'];
  if (brains.includes('codex')) modelCommands.push('GPT 模型');
  if (brains.includes('claude')) modelCommands.push('Claude 模型');
  if (brains.includes('gemini')) modelCommands.push('Gemini 模型');
  const hasEffort = brains.includes('codex') || brains.includes('claude');

  if (brains.length === 1) {
    if (brains[0] === 'agy') {
      lines.push('换 Antigravity 的模型，回「模型」。');
    } else {
      const cmdHint = modelCommands.map((c) => `「${c}」`).join('或');
      lines.push(`换模型回${cmdHint}${hasEffort ? '，推理强度回「推理」。' : '。'}`);
    }
    return lines.join('\n');
  }

  const rangeHint = brains.length === 2
    ? `回 1 或 2 切换（${TTL_TEXT}内有效）。`
    : `回 1–${brains.length} 切换（${TTL_TEXT}内有效）。`;

  if (brains.length === 2 && brains[0] === 'agy' && brains[1] === 'codex') {
    lines.push(`${rangeHint}换模型回「模型」或「GPT 模型」，GPT 的推理强度回「推理」。`);
    return lines.join('\n');
  }

  const cmdHint = modelCommands.map((c) => `「${c}」`).join('或');
  lines.push(`${rangeHint}换模型回${cmdHint}${hasEffort ? '，推理强度回「推理」。' : '。'}`);
  return lines.join('\n');
}

export const modelMenuItems = (models) => [...models.map((m) => ({ id: m.id, name: m.name })), { reset: true, name: '恢复默认' }];

export function modelMenuText({ models, chosen = null, defaultName = '' }) {
  const lines = ['Antigravity 能用的模型：'];
  const defaultIdx = chosen ? -1 : models.findIndex((m) => m.name === defaultName);
  models.forEach((m, i) => {
    const mark = chosen ? (m.id === chosen.id ? ' 👈 正在用' : '') : i === defaultIdx ? ' 👈 正在用（默认）' : '';
    lines.push(`${i + 1}. ${m.name}${mark}`);
  });
  const resetMark = !chosen && defaultIdx < 0 ? ' 👈 正在用' : '';
  lines.push(`${models.length + 1}. 恢复默认（跟着账号设置走${defaultName ? `：${defaultName}` : ''}）${resetMark}`);
  if (chosen && !models.some((m) => m.id === chosen.id)) lines.push(`（现在选的「${chosen.name}」不在这个列表里了，换一个或恢复默认吧）`);
  lines.push(`回序号切换，比如回「${Math.min(3, models.length + 1)}」（${TTL_TEXT}内有效）。`);
  return lines.join('\n');
}

export function isModelSelectionError(text) {
  return /invalid model selection|not recognized as a known model/i.test(String(text || ''));
}

export const modelUnavailableNotice = (name) => `「${name}」现在用不了（可能下线了，或者这个号没有权限）。回「切回默认」换回默认模型，或回「模型」重新选。`;
export const modelErrorHint = (name) => `（现在用的模型是「${name}」。如果一直出错，回「切回默认」换回默认模型。）`;

export const EFFORTS = {
  low: { name: '低', hint: '回得快，想得浅' },
  medium: { name: '中', hint: '日常够用' },
  high: { name: '高', hint: '复杂问题' },
  xhigh: { name: '极高', hint: '更复杂的问题' },
  max: { name: '最高', hint: '最难的问题' },
  ultra: { name: '超高', hint: '最深，还会自动分派子任务，最费额度' },
};

export const effortName = (e) => EFFORTS[e]?.name || String(e || '');

export function parseCodexModels(stdout) {
  let data;
  try {
    data = JSON.parse(String(stdout || ''));
  } catch {
    return [];
  }
  const list = Array.isArray(data?.models) ? data.models : [];
  return list
    .filter((m) => m && typeof m.slug === 'string' && m.slug && m.visibility === 'list')
    .sort((a, b) => (Number(a.priority) || 999) - (Number(b.priority) || 999))
    .map((m) => ({
      id: m.slug,
      name: String(m.display_name || m.slug),
      levels: (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [])
        .map((x) => (typeof x === 'string' ? x : x?.effort))
        .filter((x) => typeof x === 'string' && /^[a-z]+$/.test(x)),
      defaultLevel: typeof m.default_reasoning_level === 'string' ? m.default_reasoning_level : '',
    }));
}

export function listCodexModels({ exe = 'codex', cwd, env = process.env, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    const child = execFile(exe, ['debug', 'models'], { cwd, env, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const models = parseCodexModels(stdout);
      if (!models.length) return resolve({ ok: false, models: [], why: failWhy(error), detail: String(stderr || '').trim().slice(-200) });
      resolve({ ok: true, models });
    });
    child.stdin?.end();
  });
}

export function codexConfig(codexHome) {
  const out = { model: '', effort: '' };
  if (!codexHome) return out;
  let text = '';
  try {
    text = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
  } catch {
    return out;
  }
  for (const line of text.split('\n')) {
    if (/^\s*\[/.test(line)) break;
    const m = line.match(/^\s*(model|model_reasoning_effort)\s*=\s*"([^"]*)"/);
    if (m) out[m[1] === 'model' ? 'model' : 'effort'] = m[2].trim();
  }
  return out;
}

export function codexDefaultModel(models, cfg = {}) {
  return models.find((m) => m.id === cfg.model) || (cfg.model ? { id: cfg.model, name: cfg.model, levels: [], defaultLevel: '' } : models[0] || null);
}

export const codexDefaultEffort = (model, cfg = {}) => cfg.effort || model?.defaultLevel || '';

export function chosenCodexModel(brain) {
  const id = typeof brain?.gpt_model === 'string' ? brain.gpt_model.trim() : '';
  return id ? { id, name: String(brain.gpt_model_name || id) } : null;
}

export function chosenEffort(brain) {
  const e = typeof brain?.gpt_effort === 'string' ? brain.gpt_effort.trim() : '';
  return /^[a-z]+$/.test(e) ? e : null;
}

export const codexModelMenuItems = (models, def) => [
  ...models.map((m) => ({ id: m.id, name: m.name, levels: m.levels, defaultLevel: m.defaultLevel })),
  { reset: true, name: '恢复默认', levels: def?.levels || [], defaultLevel: def?.defaultLevel || '' },
];

export function codexModelMenuText({ models, chosen = null, def = null }) {
  const lines = ['GPT 能用的模型：'];
  const defaultIdx = chosen || !def ? -1 : models.findIndex((m) => m.id === def.id);
  models.forEach((m, i) => {
    const mark = chosen ? (m.id === chosen.id ? ' 👈 正在用' : '') : i === defaultIdx ? ' 👈 正在用（默认）' : '';
    lines.push(`${i + 1}. ${m.name}${mark}`);
  });
  const resetMark = !chosen && defaultIdx < 0 ? ' 👈 正在用' : '';
  lines.push(`${models.length + 1}. 恢复默认（跟着 GPT 自己的默认走${def ? `：${def.name}` : ''}）${resetMark}`);
  if (chosen && !models.some((m) => m.id === chosen.id)) lines.push(`（现在选的「${chosen.name}」不在这个列表里了，换一个或恢复默认吧）`);
  lines.push(`回序号切换，比如回「${Math.min(3, models.length + 1)}」（${TTL_TEXT}内有效）。推理强度回「推理」改。`);
  return lines.join('\n');
}

export const effortMenuItems = (levels) => levels.map((e) => ({ effort: e }));

export function effortMenuText({ levels, chosen = null, defaultEffort = '', modelName = '' }) {
  const lines = [`GPT 的推理强度${modelName ? `（模型：${modelName}）` : ''}：`];
  const current = chosen || defaultEffort;
  levels.forEach((e, i) => {
    const mark = e === current ? (chosen ? ' 👈 正在用' : ' 👈 正在用（默认）') : '';
    lines.push(`${i + 1}. ${effortName(e)}：${EFFORTS[e]?.hint || e}${mark}`);
  });
  lines.push(`回序号切换（${TTL_TEXT}内有效）。`);
  return lines.join('\n');
}

export function isCodexModelError(text) {
  return /model is not supported when using Codex|model_not_found|does not have access to (the )?model/i.test(String(text || ''));
}

export const claudeModelMenuItems = (models, def = null) => [
  ...models.map((m) => ({
    id: m.id,
    name: m.name,
    levels: m.levels || [...CLAUDE_EFFORT_LEVELS],
    defaultLevel: m.defaultLevel || 'high',
  })),
  {
    reset: true,
    name: '恢复默认',
    levels: def?.levels || [...CLAUDE_EFFORT_LEVELS],
    defaultLevel: def?.defaultLevel || 'high',
  },
];

export function claudeModelMenuText({ models, chosen = null, def = null }) {
  const lines = ['Claude 能用的模型：'];
  const defaultIdx = chosen || !def ? -1 : models.findIndex((m) => m.id === def.id);
  models.forEach((m, i) => {
    const mark = chosen ? (m.id === chosen.id ? ' 👈 正在用' : '') : i === defaultIdx ? ' 👈 正在用（默认）' : '';
    lines.push(`${i + 1}. ${m.name}${mark}`);
  });
  const resetMark = !chosen && defaultIdx < 0 ? ' 👈 正在用' : '';
  lines.push(`${models.length + 1}. 恢复默认（跟着 Claude 自己的默认走${def ? `：${def.name}` : ''}）${resetMark}`);
  if (chosen && !models.some((m) => m.id === chosen.id)) lines.push(`（现在选的「${chosen.name}」不在这个列表里了，换一个或恢复默认吧）`);
  lines.push(`回序号切换，比如回「${Math.min(3, models.length + 1)}」（${TTL_TEXT}内有效）。推理强度回「claude 推理」或「推理」改。`);
  return lines.join('\n');
}

export function claudeEffortMenuText({ levels = CLAUDE_EFFORT_LEVELS, chosen = null, defaultEffort = 'high', modelName = '' }) {
  const lines = [`Claude 的推理强度${modelName ? `（模型：${modelName}）` : ''}：`];
  const current = chosen || defaultEffort;
  levels.forEach((e, i) => {
    const mark = e === current ? (chosen ? ' 👈 正在用' : ' 👈 正在用（默认）') : '';
    lines.push(`${i + 1}. ${effortName(e)}：${EFFORTS[e]?.hint || e}${mark}`);
  });
  lines.push(`回序号切换（${TTL_TEXT}内有效）。`);
  return lines.join('\n');
}

export function isClaudeModelError(text) {
  return CLAUDE_MODEL_ERROR.test(String(text || ''));
}

export const geminiModelMenuItems = (models) => [
  ...models.map((m) => ({ id: m.id, name: m.name })),
  { reset: true, name: '恢复默认' },
];

export function geminiModelMenuText({ models, chosen = null, def = null }) {
  const lines = ['Gemini 能用的模型：'];
  const defaultIdx = chosen || !def ? -1 : models.findIndex((m) => m.id === def.id);
  models.forEach((m, i) => {
    const mark = chosen ? (m.id === chosen.id ? ' 👈 正在用' : '') : i === defaultIdx ? ' 👈 正在用（默认）' : '';
    lines.push(`${i + 1}. ${m.name}${mark}`);
  });
  const resetMark = !chosen && defaultIdx < 0 ? ' 👈 正在用' : '';
  lines.push(`${models.length + 1}. 恢复默认（跟着 Gemini 自己的默认走${def ? `：${def.name}` : ''}）${resetMark}`);
  if (chosen && !models.some((m) => m.id === chosen.id)) lines.push(`（现在选的「${chosen.name}」不在这个列表里了，换一个或恢复默认吧）`);
  lines.push(`回序号切换，比如回「${Math.min(3, models.length + 1)}」（${TTL_TEXT}内有效）。`);
  return lines.join('\n');
}

export function isGeminiModelError(text) {
  return GEMINI_MODEL_ERROR.test(String(text || ''));
}
