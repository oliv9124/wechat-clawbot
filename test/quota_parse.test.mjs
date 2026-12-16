import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAgyUsage,
  parseAgyQuotaError,
  readAgyUsage,
  readCodexLimits,
  quotaReportText,
} from '../core/quota.js';
import { createSandboxEnv } from './helpers/sandbox_env.mjs';

test('parseAgyUsage parses Weekly and Five Hour tab rows and treats 1970-01-01 as unused', () => {
  const stdout = [
    'Model Group\tWindow\tRemaining\tResets At',
    'Gemini Models\tFive Hour Limit Remaining\t84%\t2026-12-01T10:00:00Z',
    'Gemini Models\tWeekly Limit Remaining\t62%\t2026-12-06T00:00:00Z',
    'Claude and GPT Models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z',
    'Claude and GPT Models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z',
  ].join('\n');

  const rows = parseAgyUsage(stdout);
  assert.deepEqual(rows, [
    {
      group: 'Gemini Models',
      window: '5h',
      remaining: 84,
      resetsAt: Date.parse('2026-12-01T10:00:00Z'),
    },
    {
      group: 'Gemini Models',
      window: 'week',
      remaining: 62,
      resetsAt: Date.parse('2026-12-06T00:00:00Z'),
    },
    {
      group: 'Claude and GPT Models',
      window: '5h',
      remaining: 100,
      resetsAt: null,
    },
    {
      group: 'Claude and GPT Models',
      window: 'week',
      remaining: 100,
      resetsAt: null,
    },
  ]);
});

test('parseAgyQuotaError computes resetsAt from RESOURCE_EXHAUSTED Resets in duration and ignores unrelated errors', () => {
  const now = 1_750_000_000_000;
  const parsed = parseAgyQuotaError('AGY_ERROR: RESOURCE_EXHAUSTED: Individual quota reached. Resets in 2h35m', now);
  assert.deepEqual(parsed, {
    resetsAt: now + (2 * 3600 + 35 * 60) * 1000,
  });

  const withSeconds = parseAgyQuotaError('Individual quota reached (Resets in 1h 10m 15s)', now);
  assert.deepEqual(withSeconds, {
    resetsAt: now + (3600 + 10 * 60 + 15) * 1000,
  });

  const withoutDuration = parseAgyQuotaError('RESOURCE_EXHAUSTED: quota reached without timer', now);
  assert.deepEqual(withoutDuration, { resetsAt: null });

  assert.equal(parseAgyQuotaError('Error: ECONNRESET socket hang up', now), null);
});

test('readAgyUsage and readCodexLimits query fake agy and codex binaries over CLI and JSON-RPC', async (t) => {
  const sb = createSandboxEnv();
  t.after(() => sb.cleanup());

  sb.createFakeBinary(
    'agy',
    `const args = process.argv.slice(2);
if (args[0] !== '-p' || args[1] !== '/usage') {
  process.stderr.write('unexpected args: ' + args.join(' '));
  process.exit(2);
}
process.stdout.write([
  'Gemini Models\\tFive Hour Limit Remaining\\t75%\\t2026-12-01T12:00:00Z',
  'Gemini Models\\tWeekly Limit Remaining\\t50%\\t2026-12-07T00:00:00Z',
  'Claude and GPT Models\\tWeekly Limit Remaining\\t100%\\t1970-01-01T00:00:00Z',
].join('\\n') + '\\n');
`
  );

  sb.createFakeBinary(
    'codex',
    `import readline from 'node:readline';
if (process.argv[2] !== 'app-server') {
  process.exit(2);
}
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
          primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1750018000 },
          secondary: { usedPercent: 45, windowDurationMins: 10080, resetsAt: 1750600000 }
        }
      }
    }) + '\\n');
  }
});
`
  );

  const env = sb.env();
  const [agy, codex] = await Promise.all([
    readAgyUsage({ exe: 'agy', cwd: sb.botDir, env }),
    readCodexLimits({ exe: 'codex', cwd: sb.botDir, env }),
  ]);

  assert.equal(agy.ok, true);
  assert.equal(agy.rows.length, 3);
  assert.equal(agy.rows[0].remaining, 75);

  assert.equal(codex.ok, true);
  assert.deepEqual(codex.primary, { usedPercent: 30, windowMins: 300, resetsAt: 1750018000 });
  assert.deepEqual(codex.secondary, { usedPercent: 45, windowMins: 10080, resetsAt: 1750600000 });

  const liveReport = quotaReportText({
    agy,
    codex,
    codexEnabled: true,
    mode: 'codex',
    when: (sec) => `T@${sec}`,
  });
  assert.match(liveReport, /Gemini：5 小时内还剩 75%.*本周还剩 50%/);
  assert.match(liveReport, /Claude 和 GPT 系列：没用过，都还剩 100%/);
  assert.match(liveReport, /【GPT】5 小时内还剩 70%（T@1750018000 恢复）；本周还剩 55%（T@1750600000 重置）/);
  assert.match(liveReport, /现在用的是 GPT。$/);

  const now = 1_750_000_000_000;
  const fallbackReport = quotaReportText({
    agy: { ok: false, rows: [], why: '超时了' },
    codex: { ok: false, why: '提前退出了（退出码 1）' },
    codexEnabled: true,
    codexRecorded: 'GPT 额度（5 分钟前用 GPT 时看到的）：\n本周已用 45%',
    agyHit: { hit_at: now - 600_000, resets_at: now + 3_600_000 },
    mode: 'agy',
    now,
    when: (sec) => `T@${Math.round(sec)}`,
  });
  assert.match(fallbackReport, /这会儿查不到（agy 超时了）/);
  assert.match(fallbackReport, /用完过一次，大约 T@1750003600 恢复/);
  assert.match(fallbackReport, /【GPT】实时查不到/);
  assert.match(fallbackReport, /GPT 额度（5 分钟前用 GPT 时看到的）/);
  assert.match(fallbackReport, /现在用的是默认大脑。$/);
});
