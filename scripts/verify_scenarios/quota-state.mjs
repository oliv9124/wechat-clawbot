import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const name = 'quota-state';
export const title = 'Quota error parsing, agy_quota.json persistence, usage probes, and codex->agy fallback';

export async function run({ repoRoot, createSandboxEnv }) {
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  const quotaHitBotDir = path.join(sb.tmpDir, 'bots', 'quota-hit-bot');
  const fallbackBotDir = path.join(sb.tmpDir, 'bots', 'fallback-bot');
  fs.mkdirSync(quotaHitBotDir, { recursive: true });
  fs.mkdirSync(fallbackBotDir, { recursive: true });

  const callsLogPath = path.join(sb.tmpDir, 'brain-calls.jsonl');
  const driverPath = path.join(sb.tmpDir, 'quota-driver.mjs');

  try {
    sb.createFakeBinary(
      'agy',
      `import fs from 'node:fs';
const args = process.argv.slice(2);
const mode = process.env.FAKE_AGY_MODE || 'ok';
fs.appendFileSync(${JSON.stringify(callsLogPath)}, JSON.stringify({ bin: 'agy', mode, args }) + '\\n', 'utf8');

if (args[0] === '-p' && args[1] === '/usage') {
  process.stdout.write([
    'Model Group\\tWindow\\tRemaining\\tResets At',
    'Gemini Models\\tFive Hour Limit Remaining\\t72%\\t2026-12-25T10:00:00Z',
    'Gemini Models\\tWeekly Limit Remaining\\t58%\\t2026-12-28T00:00:00Z',
    'Claude and GPT Models\\tWeekly Limit Remaining\\t100%\\t1970-01-01T00:00:00Z',
  ].join('\\n') + '\\n');
  process.exit(0);
}

const rawStdin = fs.readFileSync(0, 'utf8').trim();
const inputEvent = rawStdin ? JSON.parse(rawStdin) : {};
const promptText = inputEvent?.message?.content?.[0]?.text || '';

if (mode === 'quota_exhausted') {
  process.stderr.write('AGY_ERROR: RESOURCE_EXHAUSTED: Individual quota reached. Resets in 1h30m\\n');
  process.exit(1);
}

process.stdout.write(JSON.stringify({
  event: 'result',
  result: {
    status: 'OK',
    conversation_id: 'conv-fallback-agy-01',
    response: '默认大脑兜底回复：已接管并完成请求处理。',
    usage: { input_tokens: 120, output_tokens: 24 },
    echo_has_prompt: promptText.length > 0
  }
}) + '\\n');
`
    );

    sb.createFakeBinary(
      'codex',
      `import fs from 'node:fs';
import readline from 'node:readline';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsLogPath)}, JSON.stringify({ bin: 'codex', args }) + '\\n', 'utf8');

if (args[0] === 'app-server') {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id === 1 && msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ id: 1, result: { serverInfo: { name: 'fake-codex', version: '1.0' } } }) + '\\n');
    } else if (msg.id === 2 && msg.method === 'account/rateLimits/read') {
      process.stdout.write(JSON.stringify({
        id: 2,
        result: {
          rateLimits: {
            primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1766600000 },
            secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1767000000 }
          }
        }
      }) + '\\n');
    }
  });
} else {
  fs.readFileSync(0, 'utf8');
  process.stderr.write('Error: 429 Too Many Requests - you have hit your usage limit\\n');
  process.exit(1);
}
`
    );

    const quotaModuleUrl = pathToFileURL(path.join(repoRoot, 'core', 'quota.js')).href;
    const agyModuleUrl = pathToFileURL(path.join(repoRoot, 'core', 'brains', 'agy.js')).href;
    const brainsModuleUrl = pathToFileURL(path.join(repoRoot, 'core', 'brains', 'index.js')).href;

    fs.writeFileSync(
      driverPath,
      `import fs from 'node:fs';
import path from 'node:path';
import { parseAgyQuotaError, readAgyUsage, readCodexLimits, quotaReportText } from ${JSON.stringify(quotaModuleUrl)};
import { agyAdapter } from ${JSON.stringify(agyModuleUrl)};
import { executeBrainTurn } from ${JSON.stringify(brainsModuleUrl)};

const quotaHitBotDir = ${JSON.stringify(quotaHitBotDir)};
const fallbackBotDir = ${JSON.stringify(fallbackBotDir)};

const fixedNow = 1_760_000_000_000;
const parsedHit = parseAgyQuotaError('AGY_ERROR: RESOURCE_EXHAUSTED: Individual quota reached. Resets in 2h15m', fixedNow);
const parsedNonQuota = parseAgyQuotaError('Error: ECONNRESET socket closed', fixedNow);

let agyFailureCode = null;
const beforeHitMs = Date.now();
try {
  await agyAdapter.runTurn({
    promptText: '触发配额撞墙记录测试',
    botRoot: quotaHitBotDir,
    env: { ...process.env, FAKE_AGY_MODE: 'quota_exhausted' },
    rawConfig: { default_brain: 'agy' },
  });
} catch (err) {
  agyFailureCode = err?.agentFailure || err?.message || 'unknown';
}

const agyQuotaFile = path.join(quotaHitBotDir, 'data', 'state', 'agy_quota.json');
const agyQuotaState = fs.existsSync(agyQuotaFile)
  ? JSON.parse(fs.readFileSync(agyQuotaFile, 'utf8'))
  : null;

const [agyUsage, codexUsage] = await Promise.all([
  readAgyUsage({ exe: 'agy', cwd: fallbackBotDir, env: process.env }),
  readCodexLimits({ exe: 'codex', cwd: fallbackBotDir, env: process.env }),
]);

const reportText = quotaReportText({
  agy: { ok: false, rows: [], why: '额度冷却中' },
  codex: codexUsage,
  codexEnabled: true,
  agyHit: agyQuotaState,
  defaultBrain: 'agy',
  mode: 'agy',
  now: beforeHitMs + 1000,
  when: (sec) => 'T@' + Math.round(sec),
});

process.chdir(fallbackBotDir);
const fallbackRes = await executeBrainTurn({
  brainId: 'codex',
  fullMessage: '[系统备注]\\n用户: 请处理这条需要回退的请求',
  currentConvId: null,
  freshMessage: '[系统备注]\\n用户: 请处理这条需要回退的请求',
  replyTagsFile: null,
  useMainConversation: true,
  promptHead: '[系统备注]',
  promptTail: '\\n[微信用户 用户]: 请处理这条需要回退的请求',
  freshRecent: '',
  botRoot: fallbackBotDir,
  rawConfig: { default_brain: 'agy', allowed_brains: 'agy,codex' },
});

process.stdout.write(JSON.stringify({
  parsedHit,
  expectedParsedResetsAt: fixedNow + (2 * 3600 + 15 * 60) * 1000,
  parsedNonQuota,
  beforeHitMs,
  agyFailureCode,
  agyQuotaState,
  agyUsage,
  codexUsage,
  reportText,
  fallbackRes: {
    brain: fallbackRes.brain,
    reply: fallbackRes.reply,
    conversationId: fallbackRes.conversationId,
    notice: fallbackRes.notice || null,
    failover: fallbackRes.failover || null,
  },
}) + '\\n');
`,
      'utf8'
    );

    const { stdout } = await execFileAsync(process.execPath, [driverPath], {
      cwd: fallbackBotDir,
      env: sb.env({
        HOME: sb.tmpDir,
        USERPROFILE: sb.tmpDir,
        CLAWBOT_MEMORY_MODE: 'off',
      }),
      timeout: 10_000,
    });

    const out = JSON.parse(stdout.trim().split('\n').pop());
    const calls = fs.existsSync(callsLogPath)
      ? fs.readFileSync(callsLogPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];

    const expectedWindowMs = 90 * 60 * 1000;
    const resetsDeltaMs = out.agyQuotaState?.resets_at
      ? out.agyQuotaState.resets_at - out.agyQuotaState.hit_at
      : 0;
    const quotaStateValid =
      Boolean(out.agyQuotaState) &&
      Number.isFinite(out.agyQuotaState.hit_at) &&
      out.agyQuotaState.hit_at >= out.beforeHitMs &&
      Math.abs(resetsDeltaMs - expectedWindowMs) < 5000;

    const codexExecCalls = calls.filter((c) => c.bin === 'codex' && c.args[0] === 'exec').length;
    const agyTurnCalls = calls.filter((c) => c.bin === 'agy' && c.args[0] !== '-p').length;

    const assertions = [
      {
        name: 'parse_agy_quota_duration_and_ignore_network_error',
        ok:
          out.parsedHit?.resetsAt === out.expectedParsedResetsAt &&
          out.parsedNonQuota === null,
        actual: { resetsAt: out.parsedHit?.resetsAt, nonQuota: out.parsedNonQuota },
        expected: { resetsAt: out.expectedParsedResetsAt, nonQuota: null },
      },
      {
        name: 'agy_quota_hit_records_agy_quota_json',
        ok: out.agyFailureCode === 'agy_quota' && quotaStateValid,
        actual: { failure: out.agyFailureCode, state: out.agyQuotaState },
        expected: { failure: 'agy_quota', resets_delta_ms_approx: expectedWindowMs },
      },
      {
        name: 'live_usage_and_recorded_hit_report_parsed',
        ok:
          out.agyUsage?.ok === true &&
          out.codexUsage?.ok === true &&
          /用完过一次/.test(out.reportText) &&
          /【GPT】5 小时内还剩 65%/.test(out.reportText),
        actual: {
          agy_ok: out.agyUsage?.ok,
          codex_ok: out.codexUsage?.ok,
          has_hit_line: /用完过一次/.test(out.reportText),
          has_codex_line: /【GPT】5 小时内还剩 65%/.test(out.reportText),
        },
        expected: {
          agy_ok: true,
          codex_ok: true,
          has_hit_line: true,
          has_codex_line: true,
        },
      },
      {
        name: 'codex_quota_exhaustion_falls_back_to_agy',
        ok:
          codexExecCalls === 1 &&
          agyTurnCalls === 2 &&
          out.fallbackRes?.brain === 'agy' &&
          /默认大脑兜底回复/.test(out.fallbackRes?.reply || ''),
        actual: {
          codex_exec_calls: codexExecCalls,
          agy_turn_calls: agyTurnCalls,
          brain: out.fallbackRes?.brain,
          reply: out.fallbackRes?.reply,
        },
        expected: {
          codex_exec_calls: 1,
          agy_turn_calls: 2,
          brain: 'agy',
          reply: '默认大脑兜底回复：已接管并完成请求处理。',
        },
      },
    ];

    return {
      assertions,
      artifacts: {
        agy_quota_state: out.agyQuotaState,
        agy_usage_rows: out.agyUsage?.rows || [],
        codex_usage: out.codexUsage,
        fallback_result: out.fallbackRes,
        binary_invocations: calls.length,
      },
    };
  } finally {
    await sb.cleanup();
  }
}
