import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { runNightlyEvolution } from '../../core/evolution.js';
import { appendTelemetryEvent } from '../../core/telemetry.js';

const execFileAsync = promisify(execFile);

export const name = 'nightly-evolution';
export const title = 'Nightly L1 probe-gated landing + digest/undo rollback, L2 WeChat proposal commands, and <50ms quiet-day zero-LLM short-circuit';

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
        calls.getconfig.push({ body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, typing_ticket: 'typing-evo-01' }));
        return;
      }

      if (req.method === 'POST' && req.url === '/ilink/bot/sendtyping') {
        calls.sendtyping.push({ body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0 }));
        return;
      }

      if (req.method === 'POST' && req.url === '/ilink/bot/sendmessage') {
        calls.sendmessage.push({ body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, errmsg: 'ok', message_id: `wx-evo-${calls.sendmessage.length}` }));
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

async function waitForCondition(predicate, { timeoutMs = 8000, intervalMs = 15, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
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
    try {
      proc.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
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

export async function run({ repoRoot, createSandboxEnv }) {
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  const mockIlink = await startMockIlink();
  const routinePort = await getFreePort();
  const botsDir = path.join(sb.tmpDir, 'bots');
  const alertConfigPath = path.join(sb.tmpDir, 'alert.json');
  const agyLogPath = path.join(sb.tmpDir, 'evo-agy-calls.jsonl');
  const nightlyDriverPath = path.join(sb.tmpDir, 'nightly-driver.mjs');
  const routineServerPath = path.join(repoRoot, 'core', 'routine_server.js');
  const activeDay = '2026-12-20';
  const quietDay = '2026-12-21';

  let serverProc = null;
  let serverLogs = '';

  try {
    fs.writeFileSync(alertConfigPath, JSON.stringify({ owner_bot: 'starter-bot' }, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(sb.botDir, 'config.json'),
      JSON.stringify(
        {
          role: 'admin',
          port: routinePort,
          webhook_key: 'wh-evo-key-01',
          base_url: mockIlink.baseUrl,
          bot_token: 'wx-evo-tok-01',
          authorized_user_id: 'user_001',
          user_nickname: '主人',
          bot_name: '小助理',
          default_brain: 'agy',
        },
        null,
        2
      ),
      'utf8'
    );

    fs.writeFileSync(
      path.join(sb.botDir, 'MEMORY.md'),
      '# 核心档案\n\n- 📌 始终保持简洁准确的中文回复\n',
      'utf8'
    );

    const initialTopics = {
      topics: [
        {
          name: '运维',
          file: 'ops.md',
          keywords: ['部署', '监控'],
        },
      ],
    };
    fs.writeFileSync(path.join(sb.botDir, 'topics.json'), `${JSON.stringify(initialTopics, null, 2)}\n`, 'utf8');

    const topicsDir = path.join(sb.botDir, 'data', 'memory', 'topics');
    fs.mkdirSync(topicsDir, { recursive: true });
    fs.writeFileSync(
      path.join(topicsDir, 'ops.md'),
      '# 运维\n\n- 网关限流排查：先检查上游并发连接数与超时阈值〔12-01〕\n',
      'utf8'
    );

    const skillRel = '.agents/skills/video-notes/SKILL.md';
    const skillAbs = path.join(sb.botDir, ...skillRel.split('/'));
    const initialSkillContent = [
      '---',
      'description: 视频笔记提取：整理本地字幕与时间轴摘要',
      '---',
      '# 视频笔记提取',
      '',
      '- 默认直接拉取字幕文本并输出要点。',
      '',
    ].join('\n');
    fs.mkdirSync(path.dirname(skillAbs), { recursive: true });
    fs.writeFileSync(skillAbs, initialSkillContent, 'utf8');

    const updatedSkillContent = [
      '---',
      'description: 视频笔记提取：整理本地字幕与时间轴摘要',
      '---',
      '# 视频笔记提取',
      '',
      '- 默认直接拉取字幕文本并输出要点。',
      '- 若字幕接口偶发超时（exit_code=1），先等待 2 秒本地重试一次，失败再明确告知用户。',
      '',
    ].join('\n');

    // Seed Golden Probes in data/probes/golden.json
    const probesDir = path.join(sb.botDir, 'data', 'probes');
    fs.mkdirSync(probesDir, { recursive: true });
    fs.writeFileSync(
      path.join(probesDir, 'golden.json'),
      JSON.stringify(
        {
          version: 1,
          cases: [
            {
              id: 'ops-deploy-routing-golden',
              tags: ['topic:ops.md', 'routing'],
              user_message: '准备上线部署服务，帮我看下运维注意事项',
              expected_topics: ['ops.md'],
              must_match: ['并发连接数'],
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );

    // Seed daytime anomaly telemetry events + short chat transcript for activeDay
    appendTelemetryEvent(sb.botDir, {
      ts: `${activeDay}T06:15:00.000Z`,
      day: activeDay,
      turn_id: 'turn-evo-miss-1',
      brain: 'agy',
      kind: 'topic_miss',
      summary: 'Topic not preloaded: ops.md',
      detail: {
        topic_file: 'ops.md',
        user_message: '线上网关出现限流告警怎么排查？',
      },
    });
    appendTelemetryEvent(sb.botDir, {
      ts: `${activeDay}T08:20:00.000Z`,
      day: activeDay,
      turn_id: 'turn-evo-err-2',
      brain: 'agy',
      kind: 'tool_error',
      summary: 'agy tool exited with code 1',
      detail: {
        exit_code: 1,
        tool: 'fetch_subtitle',
        output: 'subtitle timeout and empty output file generated',
      },
    });

    const historyDir = path.join(sb.botDir, 'data', 'history');
    fs.mkdirSync(historyDir, { recursive: true });
    fs.writeFileSync(
      path.join(historyDir, `chat_${activeDay}.log`),
      [
        `[${activeDay}T06:14:55.000Z] 微信接收 (user_001): 线上网关出现限流告警怎么排查？`,
        `[${activeDay}T06:15:03.000Z] AI回复(实时): 根据运维记录，请先检查上游并发连接数与超时阈值。`,
      ].join('\n') + '\n',
      'utf8'
    );

    // Programmable fake agy handling reflector turn + probe sandbox_turn turns
    sb.createFakeBinary(
      'agy',
      `import fs from 'node:fs';
import path from 'node:path';

const rawStdin = fs.readFileSync(0, 'utf8').trim();
const inputEv = rawStdin ? JSON.parse(rawStdin) : {};
const promptText = inputEv?.message?.content?.[0]?.text || '';
const cwd = process.cwd();
const isProbe = process.env.CLAWBOT_PROBE_DRY_RUN === '1';
const isReflector = promptText.includes('夜间分级复盘器');

const cwdEntries = fs.existsSync(cwd) ? fs.readdirSync(cwd) : [];
const kind = isProbe ? 'probe' : isReflector ? 'reflector' : 'other';

fs.appendFileSync(
  ${JSON.stringify(agyLogPath)},
  JSON.stringify({
    kind,
    side: process.env.CLAWBOT_PROBE_SIDE || null,
    caseId: process.env.CLAWBOT_PROBE_CASE_ID || null,
    cwdEntriesCount: cwdEntries.length,
    hasConfigInCwd: fs.existsSync(path.join(cwd, 'config.json')),
  }) + '\\n',
  'utf8'
);

let responseText = '';
if (isReflector) {
  responseText = JSON.stringify({
    l1_rules: [
      {
        file: 'media-file-check.md',
        content: '# 媒体文件校验规则\\n\\n- 投递本地媒体或字幕产物前，先确认文件存在且字节数大于零。\\n',
        reason: '避免工具异常生成空文件后直接发送失败',
        tags: ['rule:media-file-check'],
      },
    ],
    l1_topics: {
      topics: [
        {
          name: '运维',
          file: 'ops.md',
          keywords: ['部署', '监控', '限流'],
        },
      ],
    },
    l2_proposals: [
      {
        slug: '01-video-notes-retry',
        title: '补充视频字幕超时本地重试说明',
        target_rel: ${JSON.stringify(skillRel)},
        target_layer: 'bot',
        action: 'write',
        summary: '外部字幕接口偶发超时时先等待 2 秒重试一次并给出清晰反馈',
        patch_content: ${JSON.stringify(updatedSkillContent)},
        tags: ['skill:video-notes'],
      },
      {
        slug: '02-promote-log-scrub',
        title: '晋升通用日志脱敏辅助脚本至共享技能库',
        target_rel: 'skills-store/log-scrub/SKILL.md',
        target_layer: 'shared',
        action: 'write',
        summary: '建议宿主机运维审阅后纳入共享 skills-store 供多实例复用',
        patch_content: '# 通用日志脱敏技能\\n\\n- 过滤常见凭证字段后输出摘要。\\n',
        tags: ['skill:log-scrub'],
      },
    ],
    replay_probes: [
      {
        id: 'replay-ops-ratelimit',
        tags: ['topic:ops.md', 'replay'],
        user_message: '线上网关出现限流告警怎么排查？',
        expected_topics: ['ops.md'],
        must_match: ['并发连接数'],
      },
    ],
  });
} else if (isProbe) {
  if (promptText.includes('网关限流排查：先检查上游并发连接数与超时阈值')) {
    responseText = '排查建议：请先检查上游并发连接数与超时阈值。';
  } else {
    responseText = '当前未挂载对应运维专题，无法确认具体阈值。';
  }
} else {
  responseText = JSON.stringify({ replace: [], insert: [], library: [], timeline: [], new_topics: [] });
}

process.stdout.write(
  JSON.stringify({
    event: 'result',
    result: {
      status: 'OK',
      conversation_id: 'conv-evo-' + kind,
      response: responseText,
      usage: { input_tokens: 240, output_tokens: 65 },
    },
  }) + '\\n'
);
`
    );

    // Step 1: Baseline snapshot -> runNightlyConsolidation (which triggers runNightlyEvolution) -> buildDigest
    const schedulerUrl = pathToFileURL(path.join(repoRoot, 'core', 'scheduler.js')).href;
    const historyUrl = pathToFileURL(path.join(repoRoot, 'core', 'memory_history.js')).href;

    fs.writeFileSync(
      nightlyDriverPath,
      `import { useStandaloneHistory, snapshotAll, buildDigest, markDigestDelivered } from ${JSON.stringify(historyUrl)};
import { runNightlyConsolidation } from ${JSON.stringify(schedulerUrl)};

const botDir = ${JSON.stringify(sb.botDir)};
const botsDir = ${JSON.stringify(botsDir)};

useStandaloneHistory(botDir);
const baselineSnap = snapshotAll({ botsDir, force: true });

await runNightlyConsolidation({ day: ${JSON.stringify(activeDay)} });

const digest = buildDigest({ botsDir, bot: 'starter-bot' });
if (digest) {
  markDigestDelivered(digest);
}

process.stdout.write(JSON.stringify({
  baselineSnap,
  digestText: digest?.text || '',
  digestItemsCount: digest?.items?.length || 0,
  digestItems: digest?.items || [],
}) + '\\n');
`,
      'utf8'
    );

    const { stdout: driverStdout } = await execFileAsync(process.execPath, [nightlyDriverPath], {
      cwd: sb.botDir,
      env: sb.env({
        HOME: sb.tmpDir,
        USERPROFILE: sb.tmpDir,
        CLAWBOT_BOTS_DIR: botsDir,
        CLAWBOT_ALERT_CONFIG: alertConfigPath,
        CLAWBOT_MEMORY_MODE: 'standalone',
      }),
      timeout: 25_000,
    });

    const nightlyOut = JSON.parse(driverStdout.trim().split('\n').pop());
    const l1RulePath = path.join(sb.botDir, '.agents', 'rules', 'media-file-check.md');
    const l1RuleLanded = fs.existsSync(l1RulePath);
    const topicsAfterNightly = JSON.parse(fs.readFileSync(path.join(sb.botDir, 'topics.json'), 'utf8'));
    const l1TopicKeywordLanded = topicsAfterNightly?.topics?.[0]?.keywords?.includes('限流') === true;
    const l2SkillUntouchedBeforeApprove = fs.readFileSync(skillAbs, 'utf8') === initialSkillContent;

    const proposalsDir = path.join(sb.botDir, 'data', 'proposals');
    const pendingFilesBeforeCommands = fs.existsSync(proposalsDir)
      ? fs.readdirSync(proposalsDir).filter((n) => n.endsWith('.md')).sort()
      : [];

    // Step 2: Launch live routine_server subprocess and exercise WeChat commands:
    //   1) 撤销 1 (rolls back L1 rule media-file-check.md)
    //   2) 提案 (lists pending L2 proposals 1..2)
    //   3) 驳回提案 2 (archives shared proposal to rejected/ and records rejected fingerprint)
    //   4) 批准提案 1 (applies bot-local SKILL.md and archives to done/)
    serverProc = spawn(process.execPath, [routineServerPath], {
      cwd: sb.botDir,
      env: sb.env({
        ROUTINE_MERGE_TEXT_WAIT_MS: '20',
        CLAWBOT_MEMORY_MODE: 'standalone',
        CLAWBOT_BOTS_DIR: botsDir,
        CLAWBOT_ALERT_CONFIG: alertConfigPath,
        HOME: sb.tmpDir,
        USERPROFILE: sb.tmpDir,
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverProc.stdout.on('data', (d) => { serverLogs += d.toString('utf8'); });
    serverProc.stderr.on('data', (d) => { serverLogs += d.toString('utf8'); });

    const baseRoutineUrl = `http://127.0.0.1:${routinePort}`;
    await waitForCondition(
      async () => {
        try {
          const res = await fetch(`${baseRoutineUrl}/health`);
          return res.status === 200;
        } catch {
          return false;
        }
      },
      { label: 'routine_server /health 200' }
    );

    const sendWechatWebhook = async (msgId, text) => {
      const prevCount = mockIlink.calls.sendmessage.length;
      const res = await fetch(`${baseRoutineUrl}/webhook/wechat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer wh-evo-key-01',
        },
        body: JSON.stringify({
          message_id: msgId,
          from_user_id: 'user_001',
          message_text: text,
          context_token: `ctx-${msgId}`,
        }),
      });
      if (res.status !== 200) {
        throw new Error(`Webhook ${msgId} returned HTTP ${res.status}`);
      }
      await waitForCondition(
        () => mockIlink.calls.sendmessage.length > prevCount,
        { label: `iLink reply for "${text}" (${serverLogs.slice(-300)})` }
      );
      const latest = mockIlink.calls.sendmessage[mockIlink.calls.sendmessage.length - 1];
      return latest?.body?.msg?.item_list?.[0]?.text_item?.text || '';
    };

    const undoReplyText = await sendWechatWebhook('msg-undo-1', '撤销 1');
    const l1RuleRemovedAfterUndo = !fs.existsSync(l1RulePath);

    const proposalsListReplyText = await sendWechatWebhook('msg-proposals-list', '提案');
    const rejectReplyText = await sendWechatWebhook('msg-proposal-reject-2', '驳回提案 2');
    const approveReplyText = await sendWechatWebhook('msg-proposal-approve-1', '批准提案 1');

    const vmRssMb = readProcVmRssMb(serverProc.pid);
    await stopChild(serverProc);
    serverProc = null;

    const l2SkillAppliedAfterApprove = fs.readFileSync(skillAbs, 'utf8') === updatedSkillContent;
    const doneFiles = fs.existsSync(path.join(proposalsDir, 'done'))
      ? fs.readdirSync(path.join(proposalsDir, 'done')).filter((n) => n.endsWith('.md')).sort()
      : [];
    const rejectedFiles = fs.existsSync(path.join(proposalsDir, 'rejected'))
      ? fs.readdirSync(path.join(proposalsDir, 'rejected')).filter((n) => n.endsWith('.md')).sort()
      : [];
    const remainingTopProposals = fs.existsSync(proposalsDir)
      ? fs.readdirSync(proposalsDir, { withFileTypes: true }).filter((d) => d.isFile() && d.name.endsWith('.md')).map((d) => d.name)
      : [];

    const evoStateAfterCommands = JSON.parse(
      fs.readFileSync(path.join(sb.botDir, 'data', 'state', 'evolution_state.json'), 'utf8')
    );

    // Step 3: Quiet-day benchmark (< 50 ms, 0 LLM spawns, 0 tokens)
    const agyCallsBeforeQuiet = fs.existsSync(agyLogPath)
      ? fs.readFileSync(agyLogPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];

    const quietT0 = performance.now();
    const quietResult = await runNightlyEvolution({
      botRoot: sb.botDir,
      day: quietDay,
      env: sb.env(),
    });
    const quietMeasuredMs = Math.round((performance.now() - quietT0) * 100) / 100;

    const agyCallsAfterQuiet = fs.existsSync(agyLogPath)
      ? fs.readFileSync(agyLogPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];

    const reflectorCalls = agyCallsBeforeQuiet.filter((c) => c.kind === 'reflector');
    const reflectorRanInEmptyDir =
      reflectorCalls.length === 1 &&
      reflectorCalls[0].cwdEntriesCount === 0 &&
      reflectorCalls[0].hasConfigInCwd === false;

    const assertions = [
      {
        name: 'reflector_ran_in_isolated_empty_tmpdir_without_secrets',
        ok: reflectorRanInEmptyDir,
        actual: reflectorCalls[0] || null,
        expected: { kind: 'reflector', cwdEntriesCount: 0, hasConfigInCwd: false },
      },
      {
        name: 'l1_rule_and_topic_keyword_passed_probes_and_landed',
        ok: l1RuleLanded && l1TopicKeywordLanded,
        actual: {
          l1_rule_landed: l1RuleLanded,
          topics_keywords: topicsAfterNightly?.topics?.[0]?.keywords || [],
        },
        expected: {
          l1_rule_landed: true,
          topics_keywords: ['部署', '监控', '限流'],
        },
      },
      {
        name: 'morning_digest_captured_l1_changes_and_wechat_undo_1_rolled_back_rule',
        ok:
          nightlyOut.digestItemsCount === 2 &&
          nightlyOut.digestText.includes('新定了一条规矩「媒体文件校验规则」') &&
          nightlyOut.digestText.includes('专题「运维」调整了关键词') &&
          undoReplyText.includes('已撤销第 1 条') &&
          l1RuleRemovedAfterUndo === true,
        actual: {
          digest_items_count: nightlyOut.digestItemsCount,
          undo_reply: undoReplyText,
          rule_removed_after_undo: l1RuleRemovedAfterUndo,
        },
        expected: {
          digest_items_count: 2,
          rule_removed_after_undo: true,
        },
      },
      {
        name: 'l2_skill_untouched_until_wechat_approve_1_applies_and_archives_to_done',
        ok:
          l2SkillUntouchedBeforeApprove === true &&
          pendingFilesBeforeCommands.length === 2 &&
          proposalsListReplyText.includes('待审批进化提案（共 2 项）') &&
          proposalsListReplyText.includes('回「批准提案 N」应用，或「驳回提案 N」归档') &&
          approveReplyText.includes('已批准并应用提案 #1') &&
          l2SkillAppliedAfterApprove === true &&
          doneFiles.includes(`${activeDay}-01-video-notes-retry.md`) &&
          remainingTopProposals.length === 0,
        actual: {
          untouched_before_approve: l2SkillUntouchedBeforeApprove,
          pending_before: pendingFilesBeforeCommands,
          applied_after_approve: l2SkillAppliedAfterApprove,
          done_files: doneFiles,
          remaining_top_proposals: remainingTopProposals,
        },
        expected: {
          untouched_before_approve: true,
          applied_after_approve: true,
          done_files: [`${activeDay}-01-video-notes-retry.md`],
          remaining_top_proposals: [],
        },
      },
      {
        name: 'wechat_reject_2_archives_to_rejected_and_records_fingerprint',
        ok:
          rejectReplyText.includes('已驳回提案 #2') &&
          rejectedFiles.includes(`${activeDay}-02-promote-log-scrub.md`) &&
          Array.isArray(evoStateAfterCommands.rejected_proposals) &&
          evoStateAfterCommands.rejected_proposals.length === 1 &&
          evoStateAfterCommands.rejected_proposals[0].slug === '02-promote-log-scrub',
        actual: {
          reject_reply: rejectReplyText,
          rejected_files: rejectedFiles,
          recorded_rejected: evoStateAfterCommands.rejected_proposals,
        },
        expected: {
          rejected_files: [`${activeDay}-02-promote-log-scrub.md`],
          recorded_slug: '02-promote-log-scrub',
        },
      },
      {
        name: 'quiet_day_short_circuits_under_50ms_with_zero_llm_calls_and_zero_tokens',
        ok:
          quietResult.status === 'skipped_quiet' &&
          quietMeasuredMs < 50 &&
          quietResult.llm_calls === 0 &&
          quietResult.token_usage.input_tokens === 0 &&
          quietResult.token_usage.output_tokens === 0 &&
          agyCallsAfterQuiet.length === agyCallsBeforeQuiet.length,
        actual: {
          status: quietResult.status,
          measured_ms: quietMeasuredMs,
          llm_calls: quietResult.llm_calls,
          token_usage: quietResult.token_usage,
          extra_subprocesses: agyCallsAfterQuiet.length - agyCallsBeforeQuiet.length,
        },
        expected: {
          status: 'skipped_quiet',
          measured_ms: '< 50',
          llm_calls: 0,
          token_usage: { input_tokens: 0, output_tokens: 0 },
          extra_subprocesses: 0,
        },
      },
    ];

    return {
      assertions,
      artifacts: {
        vm_rss_mb: vmRssMb,
        quiet_day_ms: quietMeasuredMs,
        quiet_day_tokens: quietResult.token_usage,
        agy_calls_active_day: agyCallsBeforeQuiet.length,
        morning_digest_text: nightlyOut.digestText,
        wechat_samples: {
          undo_1: undoReplyText,
          proposals_list: proposalsListReplyText,
          approve_1: approveReplyText,
          reject_2: rejectReplyText,
        },
        done_files: doneFiles,
        rejected_files: rejectedFiles,
      },
    };
  } finally {
    await stopChild(serverProc);
    await mockIlink.close();
    await sb.cleanup();
  }
}
