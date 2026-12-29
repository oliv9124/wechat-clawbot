import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createSandboxEnv as defaultCreateSandboxEnv } from '../../test/helpers/sandbox_env.mjs';

export const name = 'cross-brain-rules';
export const title = 'Cross-brain .agents/rules/*.md injection and codex resume invalidation';

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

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
        res.end(JSON.stringify({ ret: 0, typing_ticket: 'typing-rules-001' }));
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
        res.end(JSON.stringify({ ret: 0, errmsg: 'ok', message_id: `wx-rules-${calls.sendmessage.length}` }));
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

function readVmRssMb(pid) {
  if (!pid) return null;
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
    if (!m) return null;
    return Number((Number(m[1]) / 1024).toFixed(2));
  } catch {
    return null;
  }
}

async function postWebhook(baseUrl, webhookKey, payload) {
  const res = await fetch(`${baseUrl}/webhook/wechat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${webhookKey}`,
    },
    body: JSON.stringify(payload),
  });
  return res.status;
}

export async function run({ repoRoot = DEFAULT_REPO_ROOT, createSandboxEnv = defaultCreateSandboxEnv } = {}) {
  const sb = createSandboxEnv({ botName: 'demo-bot' });
  const mockIlink = await startMockIlink();
  const routinePort = await getFreePort();
  const routineServerPath = path.join(repoRoot, 'core', 'routine_server.js');
  const agyCaptureFile = path.join(sb.tmpDir, 'agy-rules-calls.jsonl');
  const codexCaptureFile = path.join(sb.tmpDir, 'codex-rules-calls.jsonl');
  const outsideFile = path.join(sb.tmpDir, 'outside-rule.md');

  let serverProc = null;
  let serverLogs = '';
  let vmRssMb = null;

  try {
    fs.writeFileSync(
      path.join(sb.botDir, 'config.json'),
      JSON.stringify(
        {
          port: routinePort,
          webhook_key: 'rules-webhook-secret',
          base_url: mockIlink.baseUrl,
          bot_token: 'wx-demo-' + 'rules-tok',
          authorized_user_id: 'demo_user_rules',
          user_nickname: '主人',
          bot_name: 'demo-bot',
          role: 'admin',
          default_brain: 'agy',
          allowed_brains: ['agy', 'codex'],
          codex_brain: true,
        },
        null,
        2
      ),
      'utf8'
    );

    const rulesDir = path.join(sb.botDir, '.agents', 'rules');
    fs.mkdirSync(rulesDir, { recursive: true });
    const ruleFile = path.join(rulesDir, 'reply-tag.md');
    fs.writeFileSync(ruleFile, '回复末尾统一附带标识 [RULE-V1]', 'utf8');
    fs.writeFileSync(path.join(rulesDir, '.hidden.md'), 'DOTFILE-MUST-NOT-LOAD', 'utf8');
    fs.writeFileSync(outsideFile, 'SYMLINK-MUST-NOT-LOAD', 'utf8');
    fs.symlinkSync(outsideFile, path.join(rulesDir, 'linked.md'));

    sb.createFakeBinary(
      'agy',
      `import fs from 'node:fs';
const args = process.argv.slice(2);
const rawStdin = fs.readFileSync(0, 'utf8').trim();
const inputEvent = JSON.parse(rawStdin);
const promptText = inputEvent?.message?.content?.[0]?.text || '';
fs.appendFileSync(${JSON.stringify(agyCaptureFile)}, JSON.stringify({ args, promptText }) + '\\n', 'utf8');
process.stdout.write(JSON.stringify({
  event: 'result',
  result: {
    status: 'OK',
    conversation_id: 'agy-rules-conv-001',
    response: '默认大脑正常回复',
    usage: { input_tokens: 120, output_tokens: 18 }
  }
}) + '\\n');
`
    );

    sb.createFakeBinary(
      'codex',
      `import fs from 'node:fs';
const args = process.argv.slice(2);
const promptText = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(codexCaptureFile)}, JSON.stringify({ args, promptText }) + '\\n', 'utf8');
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '22222222-3333-4444-5555-666666666666' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex 规则回复正常' } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 150, cached_input_tokens: 0, output_tokens: 20 } }) + '\\n');
`
    );

    serverProc = spawn(process.execPath, [routineServerPath], {
      cwd: sb.botDir,
      env: sb.env({
        ROUTINE_MERGE_TEXT_WAIT_MS: '20',
        ROUTINE_PUSH_MIN_INTERVAL_MS: '10',
        HOME: sb.tmpDir,
        USERPROFILE: sb.tmpDir,
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverProc.stdout.on('data', (d) => { serverLogs += d.toString('utf8'); });
    serverProc.stderr.on('data', (d) => { serverLogs += d.toString('utf8'); });

    const baseRoutineUrl = `http://127.0.0.1:${routinePort}`;
    await waitForCondition(async () => {
      try {
        return (await fetch(`${baseRoutineUrl}/health`)).status === 200;
      } catch {
        return false;
      }
    }, { label: 'demo-bot /health 200' });

    // Turn 1: agy turn (must NOT double-inject <bot_rules>)
    await postWebhook(baseRoutineUrl, 'rules-webhook-secret', {
      message_id: 'rules-msg-1',
      from_user_id: 'demo_user_rules',
      message_text: '测试默认大脑回复',
      context_token: 'ctx-rules-1',
    });
    await waitForCondition(() => mockIlink.calls.sendmessage.length >= 1, {
      label: `agy turn 1 reply (${serverLogs})`,
    });

    // Turn 2: codex initial turn (must inject v1 <bot_rules>, skip dotfile & symlink)
    await postWebhook(baseRoutineUrl, 'rules-webhook-secret', {
      message_id: 'rules-msg-2',
      from_user_id: 'demo_user_rules',
      message_text: '用 GPT 首轮规则校验',
      context_token: 'ctx-rules-2',
    });
    await waitForCondition(() => mockIlink.calls.sendmessage.length >= 2, {
      label: `codex turn 1 reply (${serverLogs})`,
    });

    // Turn 3: codex resumed turn without rule change (must skip redundant <bot_rules>)
    await postWebhook(baseRoutineUrl, 'rules-webhook-secret', {
      message_id: 'rules-msg-3',
      from_user_id: 'demo_user_rules',
      message_text: '用 GPT 未改规则续接',
      context_token: 'ctx-rules-3',
    });
    await waitForCondition(() => mockIlink.calls.sendmessage.length >= 3, {
      label: `codex turn 2 unchanged resume reply (${serverLogs})`,
    });

    // Update rule file mid-conversation and verify codex resumed turn re-injects v2
    fs.writeFileSync(ruleFile, '回复末尾统一附带标识 [RULE-V2]', 'utf8');

    await postWebhook(baseRoutineUrl, 'rules-webhook-secret', {
      message_id: 'rules-msg-4',
      from_user_id: 'demo_user_rules',
      message_text: '用 GPT 改规则后续接',
      context_token: 'ctx-rules-4',
    });
    await waitForCondition(() => mockIlink.calls.sendmessage.length >= 4, {
      label: `codex turn 3 updated rule resume reply (${serverLogs})`,
    });

    vmRssMb = readVmRssMb(serverProc.pid);

    const agyCalls = fs.existsSync(agyCaptureFile)
      ? fs.readFileSync(agyCaptureFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
    const codexCalls = fs.existsSync(codexCaptureFile)
      ? fs.readFileSync(codexCaptureFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
    const codexState = JSON.parse(fs.readFileSync(path.join(sb.botDir, 'data', 'state', 'codex.json'), 'utf8'));

    const agyHasRules = Boolean(agyCalls[0]?.promptText?.includes('<bot_rules>'));
    const t1Prompt = codexCalls[0]?.promptText || '';
    const t2Prompt = codexCalls[1]?.promptText || '';
    const t3Prompt = codexCalls[2]?.promptText || '';
    const t2Resumed = Boolean(codexCalls[1]?.args?.includes('resume'));
    const t3Resumed = Boolean(codexCalls[2]?.args?.includes('resume'));

    const assertions = [
      {
        name: 'ilink_all_4_turns_delivered',
        ok: mockIlink.calls.sendmessage.length === 4,
        actual: mockIlink.calls.sendmessage.length,
        expected: 4,
      },
      {
        name: 'agy_does_not_double_inject_bot_rules',
        ok: agyCalls.length === 1 && !agyHasRules,
        actual: { agy_calls: agyCalls.length, has_bot_rules: agyHasRules },
        expected: { agy_calls: 1, has_bot_rules: false },
      },
      {
        name: 'codex_initial_turn_injects_v1_and_skips_dotfile_and_symlink',
        ok:
          t1Prompt.includes('<bot_rules>') &&
          t1Prompt.includes('[reply-tag.md]') &&
          t1Prompt.includes('[RULE-V1]') &&
          !t1Prompt.includes('DOTFILE-MUST-NOT-LOAD') &&
          !t1Prompt.includes('SYMLINK-MUST-NOT-LOAD'),
        actual: {
          has_bot_rules: t1Prompt.includes('<bot_rules>'),
          has_v1: t1Prompt.includes('[RULE-V1]'),
          has_dotfile: t1Prompt.includes('DOTFILE-MUST-NOT-LOAD'),
          has_symlink: t1Prompt.includes('SYMLINK-MUST-NOT-LOAD'),
        },
        expected: {
          has_bot_rules: true,
          has_v1: true,
          has_dotfile: false,
          has_symlink: false,
        },
      },
      {
        name: 'codex_unchanged_resume_skips_redundant_bot_rules',
        ok: t2Resumed && !t2Prompt.includes('<bot_rules>'),
        actual: { resumed: t2Resumed, has_bot_rules: t2Prompt.includes('<bot_rules>') },
        expected: { resumed: true, has_bot_rules: false },
      },
      {
        name: 'codex_modified_rule_resume_reinjects_v2',
        ok:
          t3Resumed &&
          t3Prompt.includes('<bot_rules>') &&
          t3Prompt.includes('[RULE-V2]') &&
          !t3Prompt.includes('[RULE-V1]'),
        actual: {
          resumed: t3Resumed,
          has_bot_rules: t3Prompt.includes('<bot_rules>'),
          has_v2: t3Prompt.includes('[RULE-V2]'),
          has_stale_v1: t3Prompt.includes('[RULE-V1]'),
        },
        expected: {
          resumed: true,
          has_bot_rules: true,
          has_v2: true,
          has_stale_v1: false,
        },
      },
      {
        name: 'routine_server_vm_rss_within_105_mb',
        ok: vmRssMb === null || (vmRssMb > 0 && vmRssMb <= 105),
        actual: vmRssMb,
        expected: '<= 105 MiB',
      },
    ];

    return {
      assertions,
      artifacts: {
        vm_rss_mb: vmRssMb,
        ilink_delivered_texts: mockIlink.calls.sendmessage.map((c) => c.body?.msg?.item_list?.[0]?.text_item?.text || ''),
        codex_thread_id: codexState.conversation_id,
        codex_memory_hash: codexState.memory_hash,
        codex_turns: codexCalls.map((c, idx) => ({
          turn: idx + 1,
          resumed: c.args.includes('resume'),
          has_bot_rules: c.promptText.includes('<bot_rules>'),
          has_v1: c.promptText.includes('[RULE-V1]'),
          has_v2: c.promptText.includes('[RULE-V2]'),
        })),
      },
    };
  } finally {
    if (serverProc && serverProc.exitCode === null && serverProc.signalCode === null) {
      await new Promise((resolve) => {
        serverProc.once('close', () => resolve());
        serverProc.kill('SIGTERM');
      });
    }
    await mockIlink.close();
    await sb.cleanup();
  }
}
