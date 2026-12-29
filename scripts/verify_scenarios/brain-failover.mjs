import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

export const name = 'brain-failover';
export const title = 'Bidirectional agy<->codex quota circuit breaker, 0-spawn cooldown pre-skip, auto-recovery, ai_copy degradation, and /brain status';

const RSS_BUDGET_MB = 105;
const LATENCY_MEDIAN_BUDGET_MS = 290;

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const raw = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(raw * 100) / 100;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function startMockIlink() {
  const calls = {
    getconfig: [],
    sendtyping: [],
    sendmessage: [],
  };

  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};

      if (req.method === 'POST' && req.url === '/ilink/bot/getconfig') {
        calls.getconfig.push({ at: performance.now(), body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, typing_ticket: 'typing-failover-01' }));
        return;
      }

      if (req.method === 'POST' && req.url === '/ilink/bot/sendtyping') {
        calls.sendtyping.push({ at: performance.now(), body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0 }));
        return;
      }

      if (req.method === 'POST' && req.url === '/ilink/bot/sendmessage') {
        calls.sendmessage.push({ at: performance.now(), body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, errmsg: 'ok', message_id: `wx-failover-${calls.sendmessage.length}` }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        calls,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function waitForCondition(predicate, { timeoutMs = 8000, intervalMs = 10, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

function readProcVmRssMb(pid) {
  try {
    const statusText = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = statusText.match(/^VmRSS:\s+(\d+)\s+kB$/m);
    if (!match) return null;
    return Math.round((Number(match[1]) / 1024) * 100) / 100;
  } catch {
    return null;
  }
}

async function stopChild(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
    }, 2000);
    proc.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
    try { proc.kill('SIGTERM'); } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export async function run({ repoRoot, createSandboxEnv }) {
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  const mockIlink = await startMockIlink();
  const routinePort = await getFreePort();
  const routineServerPath = path.join(repoRoot, 'core', 'routine_server.js');
  const aiCopyUrl = pathToFileURL(path.join(repoRoot, 'core', 'ai_copy.js')).href;
  const failoverUrl = pathToFileURL(path.join(repoRoot, 'core', 'brains', 'failover.js')).href;

  const agyControlFile = path.join(sb.tmpDir, 'agy-mode.txt');
  const agyCallsFile = path.join(sb.tmpDir, 'agy-calls.jsonl');
  const codexCallsFile = path.join(sb.tmpDir, 'codex-calls.jsonl');

  let serverProc = null;
  let serverLogs = '';

  try {
    fs.writeFileSync(
      path.join(sb.botDir, 'config.json'),
      JSON.stringify(
        {
          port: routinePort,
          webhook_key: 'failover-wh-secret',
          base_url: mockIlink.baseUrl,
          bot_token: 'wx-failover-tok',
          authorized_user_id: 'user_failover_01',
          user_nickname: '用户',
          bot_name: '小助理',
          default_brain: 'agy',
          allowed_brains: 'agy,codex',
        },
        null,
        2
      ),
      'utf8'
    );

    const rulesDir = path.join(sb.botDir, '.agents', 'rules');
    fs.mkdirSync(rulesDir, { recursive: true });
    fs.writeFileSync(
      path.join(rulesDir, 'failover-style.md'),
      '跨脑容灾期间必须保持简洁结论先行 [FAILOVER-RULE-OK]',
      'utf8'
    );

    // Pre-seed an existing agy conversation ID to verify cross-brain session isolation
    const stateDir = path.join(sb.botDir, 'data', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'routine.json'),
      JSON.stringify({
        conversation_id: 'agy-conv-preexisting-01',
        conversation_started_at: Date.now(),
        conversation_tokens: 1200,
      }),
      'utf8'
    );

    fs.writeFileSync(agyControlFile, 'quota_wall', 'utf8');

    sb.createFakeBinary(
      'agy',
      `import fs from 'node:fs';
const args = process.argv.slice(2);
const mode = fs.existsSync(${JSON.stringify(agyControlFile)})
  ? fs.readFileSync(${JSON.stringify(agyControlFile)}, 'utf8').trim()
  : 'healthy';
const rawStdin = args[0] === 'models' || args[0] === '-p' ? '' : fs.readFileSync(0, 'utf8').trim();
const inputEvent = rawStdin ? JSON.parse(rawStdin) : null;
const promptText = inputEvent?.message?.content?.[0]?.text || '';
fs.appendFileSync(${JSON.stringify(agyCallsFile)}, JSON.stringify({ at: Date.now(), mode, args, promptText }) + '\\n', 'utf8');

if (args[0] === 'models') {
  process.stdout.write('gemini-2.5-pro\\tGemini 2.5 Pro\\n');
  process.exit(0);
}

if (mode === 'quota_wall') {
  process.stderr.write('RESOURCE_EXHAUSTED: You have exhausted your capacity on this model. Your quota will reset after 2h15m (Resets in 2h15m)\\n');
  process.exit(1);
}

process.stdout.write(JSON.stringify({
  event: 'result',
  result: {
    status: 'OK',
    conversation_id: 'agy-conv-preexisting-01',
    response: 'Antigravity 恢复后正常回复：已完成处理。',
    usage: { input_tokens: 120, output_tokens: 22 }
  }
}) + '\\n');
`
    );

    sb.createFakeBinary(
      'codex',
      `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'debug' && args[1] === 'models') {
  fs.appendFileSync(${JSON.stringify(codexCallsFile)}, JSON.stringify({ at: Date.now(), kind: 'catalog', args }) + '\\n', 'utf8');
  process.stdout.write(JSON.stringify({
    models: [
      {
        slug: 'gpt-5.4',
        display_name: 'GPT-5.4',
        visibility: 'list',
        priority: 1,
        supported_reasoning_levels: ['low', 'medium', 'high'],
        default_reasoning_level: 'high',
      },
    ],
  }) + '\\n');
  process.exit(0);
}

const promptText = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(codexCallsFile)}, JSON.stringify({ at: Date.now(), kind: 'turn', args, promptText }) + '\\n', 'utf8');
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'codex-failover-thread-01' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex 备用大脑接管回复：请求已妥善处理。' } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 160, cached_input_tokens: 0, output_tokens: 24 } }) + '\\n');
`
    );

    const sandboxEnv = sb.env({
      ROUTINE_MERGE_TEXT_WAIT_MS: '20',
      ROUTINE_PUSH_MIN_INTERVAL_MS: '5',
      CLAWBOT_MEMORY_MODE: 'off',
      HOME: sb.tmpDir,
      USERPROFILE: sb.tmpDir,
    });

    serverProc = spawn(process.execPath, [routineServerPath], {
      cwd: sb.botDir,
      env: sandboxEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverProc.stdout.on('data', (d) => { serverLogs += d.toString('utf8'); });
    serverProc.stderr.on('data', (d) => { serverLogs += d.toString('utf8'); });

    const baseRoutineUrl = `http://127.0.0.1:${routinePort}`;
    await waitForCondition(
      async () => {
        try {
          return (await fetch(`${baseRoutineUrl}/health`)).status === 200;
        } catch {
          return false;
        }
      },
      { label: 'routine_server /health 200' }
    );

    let msgSeq = 0;
    const sendWebhookAndAwaitReply = async (text) => {
      msgSeq += 1;
      const beforeCount = mockIlink.calls.sendmessage.length;
      const t0 = performance.now();
      const res = await fetch(`${baseRoutineUrl}/webhook/wechat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer failover-wh-secret',
        },
        body: JSON.stringify({
          message_id: `msg-fo-${msgSeq}`,
          from_user_id: 'user_failover_01',
          message_text: text,
          context_token: `ctx-fo-${msgSeq}`,
        }),
      });
      if (res.status !== 200) {
        throw new Error(`Webhook returned ${res.status}`);
      }
      await waitForCondition(
        () => mockIlink.calls.sendmessage.length > beforeCount,
        { label: `iLink reply #${beforeCount + 1} (${serverLogs.slice(-400)})` }
      );
      const delivered = mockIlink.calls.sendmessage[mockIlink.calls.sendmessage.length - 1];
      const elapsedMs = Math.round((delivered.at - t0) * 100) / 100;
      const replyText = delivered.body?.msg?.item_list?.[0]?.text_item?.text || '';
      return { replyText, elapsedMs };
    };

    // 1) Turn 1: agy hits capacity exhausted (reset after 2h15m) -> mid-turn failover to codex with first-switch notice
    const turn1 = await sendWebhookAndAwaitReply('第1条：触发主脑额度耗尽当轮无感切换');

    const agyCallsAfterTurn1 = readJsonl(agyCallsFile).filter((c) => !c.args.includes('models'));
    const codexCallsAfterTurn1 = readJsonl(codexCallsFile).filter((c) => c.kind === 'turn');
    const agyQuotaAfterTurn1 = JSON.parse(fs.readFileSync(path.join(stateDir, 'agy_quota.json'), 'utf8'));
    const codexStateAfterTurn1 = JSON.parse(fs.readFileSync(path.join(stateDir, 'codex.json'), 'utf8'));
    const routineStateAfterTurn1 = JSON.parse(fs.readFileSync(path.join(stateDir, 'routine.json'), 'utf8'));

    // 2) /brain status panel during cooldown
    const brainStatusCooldown = await sendWebhookAndAwaitReply('/brain');

    // 3) ai_copy.js circuit-breaker degradation during cooldown (must spawn 0 LLM subprocesses)
    const agyCountBeforeCopy = readJsonl(agyCallsFile).length;
    const codexCountBeforeCopy = readJsonl(codexCallsFile).length;
    const { callAiCopy } = await import(aiCopyUrl);
    const degradedCopy = await callAiCopy(
      '你是用户的微信助理【小助理】，请根据实时天气写一条早上 8:30 的天气播报问候。天气数据：晴朗微风 22°C。要求：亲切自然。',
      {
        botRoot: sb.botDir,
        env: sandboxEnv,
      }
    );
    const agyCountAfterCopy = readJsonl(agyCallsFile).length;
    const codexCountAfterCopy = readJsonl(codexCallsFile).length;
    const aiCopySpawnsDuringCooldown =
      (agyCountAfterCopy - agyCountBeforeCopy) + (codexCountAfterCopy - codexCountBeforeCopy);

    // 4) 5 cooldown turns (pre_skipped === true): verify 0 agy spawns, silent notice, and median <= 290 ms
    const agyTurnsBeforeCooldown = readJsonl(agyCallsFile).filter((c) => !c.args.includes('models')).length;
    const preskipLatencies = [];
    const preskipReplies = [];
    for (let i = 0; i < 5; i++) {
      const r = await sendWebhookAndAwaitReply(`冷却期第${i + 1}条预跳过测试消息`);
      preskipLatencies.push(r.elapsedMs);
      preskipReplies.push(r.replyText);
    }
    const agyTurnsAfterCooldown = readJsonl(agyCallsFile).filter((c) => !c.args.includes('models')).length;
    const blockedBrainSpawnsDuringCooldown = agyTurnsAfterCooldown - agyTurnsBeforeCooldown;
    const preskipMedianMs = median(preskipLatencies);

    // 5) Rewind agy_quota.json resets_at to the past and switch fake agy to healthy -> automatic recovery back to agy!
    fs.writeFileSync(agyControlFile, 'healthy', 'utf8');
    const rewoundQuota = {
      ...agyQuotaAfterTurn1,
      resets_at: Date.now() - 1000,
    };
    fs.writeFileSync(path.join(stateDir, 'agy_quota.json'), JSON.stringify(rewoundQuota, null, 2), 'utf8');

    const codexTurnsBeforeRecovery = readJsonl(codexCallsFile).filter((c) => c.kind === 'turn').length;
    const normalLatencies = [];
    const normalReplies = [];
    for (let i = 0; i < 5; i++) {
      const r = await sendWebhookAndAwaitReply(`恢复期第${i + 1}条主脑自动切回消息`);
      normalLatencies.push(r.elapsedMs);
      normalReplies.push(r.replyText);
    }
    const codexTurnsAfterRecovery = readJsonl(codexCallsFile).filter((c) => c.kind === 'turn').length;
    const normalMedianMs = median(normalLatencies);
    const agyQuotaAfterRecovery = JSON.parse(fs.readFileSync(path.join(stateDir, 'agy_quota.json'), 'utf8'));
    const brainStatusHealthy = await sendWebhookAndAwaitReply('大脑');

    // 6) Disk circuit-breaker decision overhead micro-probe (n = 30)
    const { selectCandidateBrains } = await import(failoverUrl);
    const diskProbeSamples = [];
    for (let i = 0; i < 30; i++) {
      const p0 = performance.now();
      selectCandidateBrains({
        preferredBrain: 'agy',
        defaultBrain: 'agy',
        allowedBrains: ['agy', 'codex'],
        botRoot: sb.botDir,
      });
      diskProbeSamples.push(performance.now() - p0);
    }
    const diskDecisionMedianMs = median(diskProbeSamples);

    const vmRssMb = readProcVmRssMb(serverProc.pid);
    const allCodexTurns = readJsonl(codexCallsFile).filter((c) => c.kind === 'turn');

    const turn1CodexArgs = codexCallsAfterTurn1[0]?.args || [];
    const turn1CodexPrompt = codexCallsAfterTurn1[0]?.promptText || '';
    const turn2CodexArgs = allCodexTurns[1]?.args || [];

    const expectedDeltaMs = (2 * 3600 + 15 * 60) * 1000;
    const actualDeltaMs = (agyQuotaAfterTurn1.resets_at || 0) - (agyQuotaAfterTurn1.hit_at || 0);

    const assertions = [
      {
        name: 'turn1_agy_quota_wall_fails_over_to_codex_with_first_switch_notice',
        ok:
          agyCallsAfterTurn1.length === 1 &&
          codexCallsAfterTurn1.length === 1 &&
          /Codex 备用大脑接管回复/.test(turn1.replyText) &&
          /（注：Antigravity 额度冷却中，已自动切至 Codex 处理，预计 .* 自动切回）/.test(turn1.replyText) &&
          Math.abs(actualDeltaMs - expectedDeltaMs) < 10_000,
        actual: {
          agy_calls: agyCallsAfterTurn1.length,
          codex_calls: codexCallsAfterTurn1.length,
          reply_text: turn1.replyText,
          resets_delta_ms: actualDeltaMs,
        },
        expected: {
          agy_calls: 1,
          codex_calls: 1,
          has_first_switch_notice: true,
          resets_delta_ms_approx: expectedDeltaMs,
        },
      },
      {
        name: 'cross_brain_session_and_rules_isolated_properly',
        ok:
          !turn1CodexArgs.includes('agy-conv-preexisting-01') &&
          turn1CodexPrompt.includes('<bot_rules>') &&
          turn1CodexPrompt.includes('[FAILOVER-RULE-OK]') &&
          codexStateAfterTurn1.conversation_id === 'codex-failover-thread-01' &&
          Boolean(codexStateAfterTurn1.memory_hash) &&
          routineStateAfterTurn1.conversation_id === 'agy-conv-preexisting-01',
        actual: {
          codex_passed_agy_conv: turn1CodexArgs.includes('agy-conv-preexisting-01'),
          codex_has_bot_rules: turn1CodexPrompt.includes('<bot_rules>'),
          codex_saved_thread: codexStateAfterTurn1.conversation_id,
          codex_saved_hash: Boolean(codexStateAfterTurn1.memory_hash),
          routine_preserved_agy_conv: routineStateAfterTurn1.conversation_id,
        },
        expected: {
          codex_passed_agy_conv: false,
          codex_has_bot_rules: true,
          codex_saved_thread: 'codex-failover-thread-01',
          codex_saved_hash: true,
          routine_preserved_agy_conv: 'agy-conv-preexisting-01',
        },
      },
      {
        name: 'brain_command_displays_active_cooldown_and_recovery_timestamp',
        ok:
          /Antigravity.*状态：额度冷却中，预计.*恢复/.test(brainStatusCooldown.replyText) &&
          /GPT.*状态：正常/.test(brainStatusCooldown.replyText) &&
          /自动容灾生效中：首选 Antigravity 额度冷却中，当前消息暂由 Codex 接管/.test(brainStatusCooldown.replyText),
        actual: brainStatusCooldown.replyText,
        expected: 'Contains Antigravity cooldown recovery timestamp, GPT healthy status, and failover routing banner',
      },
      {
        name: 'ai_copy_degrades_to_deterministic_fallback_with_zero_spawns',
        ok:
          aiCopySpawnsDuringCooldown === 0 &&
          typeof degradedCopy === 'string' &&
          degradedCopy.includes('晴朗微风 22°C'),
        actual: { spawns: aiCopySpawnsDuringCooldown, text: degradedCopy },
        expected: { spawns: 0, includes_weather: true },
      },
      {
        name: 'cooldown_turns_preskip_agy_with_zero_spawns_and_silent_routing',
        ok:
          blockedBrainSpawnsDuringCooldown === 0 &&
          turn2CodexArgs.includes('resume') &&
          turn2CodexArgs.includes('codex-failover-thread-01') &&
          preskipReplies.every((txt) => /Codex 备用大脑接管回复/.test(txt) && !txt.includes('额度冷却中')),
        actual: {
          blocked_agy_spawns: blockedBrainSpawnsDuringCooldown,
          codex_resumed: turn2CodexArgs.includes('resume'),
          any_duplicate_notice: preskipReplies.some((txt) => txt.includes('额度冷却中')),
        },
        expected: {
          blocked_agy_spawns: 0,
          codex_resumed: true,
          any_duplicate_notice: false,
        },
      },
      {
        name: 'expired_resets_at_automatically_recovers_to_agy_and_clears_quota_hit',
        ok:
          codexTurnsAfterRecovery === codexTurnsBeforeRecovery &&
          normalReplies.every((txt) => txt === 'Antigravity 恢复后正常回复：已完成处理。') &&
          agyQuotaAfterRecovery.hit_at === null &&
          agyQuotaAfterRecovery.resets_at === null &&
          /Antigravity.*状态：正常/.test(brainStatusHealthy.replyText) &&
          !brainStatusHealthy.replyText.includes('自动容灾生效中'),
        actual: {
          extra_codex_turns: codexTurnsAfterRecovery - codexTurnsBeforeRecovery,
          sample_reply: normalReplies[0],
          cleared_quota: {
            hit_at: agyQuotaAfterRecovery.hit_at,
            resets_at: agyQuotaAfterRecovery.resets_at,
          },
          healthy_brain_status: brainStatusHealthy.replyText,
        },
        expected: {
          extra_codex_turns: 0,
          sample_reply: 'Antigravity 恢复后正常回复：已完成处理。',
          cleared_quota: { hit_at: null, resets_at: null },
        },
      },
      {
        name: 'webhook_to_reply_median_latency_and_disk_overhead_within_budget',
        ok:
          preskipMedianMs <= LATENCY_MEDIAN_BUDGET_MS &&
          normalMedianMs <= LATENCY_MEDIAN_BUDGET_MS &&
          diskDecisionMedianMs <= 2,
        actual: {
          preskip_median_ms: preskipMedianMs,
          normal_median_ms: normalMedianMs,
          disk_decision_median_ms: diskDecisionMedianMs,
        },
        expected: {
          preskip_median_ms: `<= ${LATENCY_MEDIAN_BUDGET_MS}`,
          normal_median_ms: `<= ${LATENCY_MEDIAN_BUDGET_MS}`,
          disk_decision_median_ms: '<= 2',
        },
      },
      {
        name: 'routine_server_vm_rss_within_105_mib',
        ok: Number.isFinite(vmRssMb) && vmRssMb > 0 && vmRssMb <= RSS_BUDGET_MB,
        actual: vmRssMb,
        expected: `<= ${RSS_BUDGET_MB}`,
      },
    ];

    return {
      assertions,
      artifacts: {
        vm_rss_mb: vmRssMb,
        preskip_median_ms: preskipMedianMs,
        preskip_latencies_ms: preskipLatencies,
        normal_median_ms: normalMedianMs,
        normal_latencies_ms: normalLatencies,
        disk_decision_median_ms: diskDecisionMedianMs,
        blocked_brain_spawns_during_cooldown: blockedBrainSpawnsDuringCooldown,
        ai_copy_spawns_during_cooldown: aiCopySpawnsDuringCooldown,
        degraded_ai_copy_sample: degradedCopy,
        first_switch_wechat_reply: turn1.replyText,
        silent_cooldown_wechat_reply: preskipReplies[0],
        recovered_wechat_reply: normalReplies[0],
        brain_status_during_cooldown: brainStatusCooldown.replyText,
        brain_status_after_recovery: brainStatusHealthy.replyText,
      },
    };
  } finally {
    await stopChild(serverProc);
    await mockIlink.close();
    await sb.cleanup();
  }
}
