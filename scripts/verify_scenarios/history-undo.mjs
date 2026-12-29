import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const name = 'history-undo';
export const title = 'Git-backed memory_history snapshots, morning digest, and undoItems([1, 2]) rollback';

export async function run({ repoRoot, createSandboxEnv }) {
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  const botsDir = path.join(sb.tmpDir, 'bots');
  const historyDir = path.join(sb.tmpDir, 'memory-history');
  const alertConfigPath = path.join(sb.tmpDir, 'alert.json');
  const driverPath = path.join(sb.tmpDir, 'history-undo-driver.mjs');

  try {
    fs.writeFileSync(alertConfigPath, JSON.stringify({ owner_bot: 'starter-bot' }, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(sb.botDir, 'config.json'),
      JSON.stringify(
        {
          bot_name: 'starter-bot',
          user_nickname: '用户',
          authorized_user_id: 'user_001',
          bot_token: 'wx-tok-01',
          webhook_key: 'wh-key-01',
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
    const initialTopicsRaw = `${JSON.stringify(initialTopics, null, 2)}\n`;
    fs.writeFileSync(path.join(sb.botDir, 'topics.json'), initialTopicsRaw, 'utf8');

    fs.mkdirSync(path.join(sb.botDir, 'data', 'memory', 'topics'), { recursive: true });
    fs.writeFileSync(
      path.join(sb.botDir, 'data', 'memory', 'topics', 'ops.md'),
      '# 运维\n\n- 每次上线前核对健康检查接口\n',
      'utf8'
    );

    const historyModuleUrl = pathToFileURL(path.join(repoRoot, 'core', 'memory_history.js')).href;
    fs.writeFileSync(
      driverPath,
      `import fs from 'node:fs';
import path from 'node:path';
import { snapshotAll, buildDigest, markDigestDelivered, undoItems } from ${JSON.stringify(historyModuleUrl)};

const botsDir = ${JSON.stringify(botsDir)};
const botDir = ${JSON.stringify(sb.botDir)};

const baselineSnap = snapshotAll({ botsDir, force: true });

const rulePath = path.join(botDir, '.agents', 'rules', 'video-card.md');
fs.mkdirSync(path.dirname(rulePath), { recursive: true });
fs.writeFileSync(
  rulePath,
  '# 视频投递防坑规则\\n\\n- 投递视频卡片前先确认本地文件存在且字节数大于零。\\n',
  'utf8'
);

const updatedTopics = {
  topics: [
    {
      name: '运维',
      file: 'ops.md',
      keywords: ['部署', '监控', '沙箱演练'],
    },
  ],
};
fs.writeFileSync(path.join(botDir, 'topics.json'), JSON.stringify(updatedTopics, null, 2) + '\\n', 'utf8');

const editSnap = snapshotAll({ botsDir, force: true });
const digest = buildDigest({ botsDir, bot: 'starter-bot' });
if (digest) {
  markDigestDelivered(digest);
}

const ruleExistsBeforeUndo = fs.existsSync(rulePath);
const undoReply = undoItems([1, 2], { botsDir, viewer: 'starter-bot' });
const repeatUndoReply = undoItems([1, 2], { botsDir, viewer: 'starter-bot' });
const ruleExistsAfterUndo = fs.existsSync(rulePath);
const topicsAfterUndo = JSON.parse(fs.readFileSync(path.join(botDir, 'topics.json'), 'utf8'));

process.stdout.write(JSON.stringify({
  baselineSnap,
  editSnap,
  digestText: digest?.text || '',
  digestItemsCount: digest?.items?.length || 0,
  ruleExistsBeforeUndo,
  undoReply,
  repeatUndoReply,
  ruleExistsAfterUndo,
  topicsAfterUndo,
}) + '\\n');
`,
      'utf8'
    );

    const { stdout } = await execFileAsync(process.execPath, [driverPath], {
      cwd: sb.botDir,
      env: sb.env({
        HOME: sb.tmpDir,
        USERPROFILE: sb.tmpDir,
        CLAWBOT_MEMORY_HISTORY_DIR: historyDir,
        CLAWBOT_BOTS_DIR: botsDir,
        CLAWBOT_ALERT_CONFIG: alertConfigPath,
      }),
      timeout: 15_000,
    });

    const out = JSON.parse(stdout.trim().split('\n').pop());
    const gitRepoExists = fs.existsSync(path.join(historyDir, 'starter-bot', '.git'));
    const reviewJsonExists = fs.existsSync(path.join(historyDir, 'review.json'));

    const assertions = [
      {
        name: 'isolated_history_git_repo_and_snapshots_created',
        ok:
          gitRepoExists &&
          reviewJsonExists &&
          out.baselineSnap.length === 1 &&
          out.editSnap.length === 1,
        actual: {
          git_repo: gitRepoExists,
          review_json: reviewJsonExists,
          baseline_count: out.baselineSnap.length,
          edit_count: out.editSnap.length,
        },
        expected: {
          git_repo: true,
          review_json: true,
          baseline_count: 1,
          edit_count: 1,
        },
      },
      {
        name: 'morning_digest_describes_new_rule_and_topic_keywords',
        ok:
          out.digestItemsCount === 2 &&
          out.digestText.includes('新定了一条规矩「视频投递防坑规则」') &&
          out.digestText.includes('专题「运维」调整了关键词'),
        actual: {
          items_count: out.digestItemsCount,
          has_rule_line: out.digestText.includes('新定了一条规矩「视频投递防坑规则」'),
          has_topic_line: out.digestText.includes('专题「运维」调整了关键词'),
        },
        expected: {
          items_count: 2,
          has_rule_line: true,
          has_topic_line: true,
        },
      },
      {
        name: 'undo_items_1_2_removes_rule_and_restores_topics_json',
        ok:
          out.ruleExistsBeforeUndo === true &&
          out.ruleExistsAfterUndo === false &&
          /已撤销 2 条：第 1、2 条/.test(out.undoReply) &&
          JSON.stringify(out.topicsAfterUndo) === JSON.stringify(initialTopics),
        actual: {
          undo_reply: out.undoReply,
          rule_before: out.ruleExistsBeforeUndo,
          rule_after: out.ruleExistsAfterUndo,
          keywords_after: out.topicsAfterUndo?.topics?.[0]?.keywords,
        },
        expected: {
          rule_before: true,
          rule_after: false,
          keywords_after: ['部署', '监控'],
        },
      },
      {
        name: 'repeat_undo_idempotent_and_marked_undone',
        ok: /第 1、2 条之前已经撤销过了/.test(out.repeatUndoReply),
        actual: out.repeatUndoReply,
        expected: '第 1、2 条之前已经撤销过了。',
      },
    ];

    return {
      assertions,
      artifacts: {
        baseline_commit: out.baselineSnap[0]?.commit || null,
        edit_commit: out.editSnap[0]?.commit || null,
        digest_text: out.digestText,
        undo_reply: out.undoReply,
        restored_topics: out.topicsAfterUndo,
      },
    };
  } finally {
    await sb.cleanup();
  }
}
