import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const name = 'consolidation';
export const title = 'Nightly chat consolidation and over-limit memory_slim relocation';

export async function run({ repoRoot, createSandboxEnv }) {
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  const targetDay = '2026-11-20';
  const agyCallsPath = path.join(sb.tmpDir, 'consolidation-agy.jsonl');
  const driverPath = path.join(sb.tmpDir, 'consolidation-driver.mjs');

  try {
    fs.writeFileSync(
      path.join(sb.botDir, 'config.json'),
      JSON.stringify(
        {
          bot_name: '小助理',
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

    const archivalBlocks = Array.from(
      { length: 32 },
      (_, idx) =>
        `- 历史技术备忘条目第 ${idx + 1} 项：详细记录隔离沙箱验收环境中的模块依赖边界校验、按天会话日志滚动保留周期、本地桩服务超时重试退避参数、临时工作副本核对门禁以及配置文件原子落盘替换操作规范细节说明〔10-${String((idx % 20) + 1).padStart(2, '0')}〕`
    );

    const initialMemory = [
      '# 核心档案',
      '',
      '- 📌 始终使用中文简洁准确回复并严格遵守数据边界',
      '- 习惯每天早上八点阅读工作简报〔11-10〕',
      ...archivalBlocks,
      '',
    ].join('\n');

    const initialMemoryChars = [...initialMemory].length;
    fs.writeFileSync(path.join(sb.botDir, 'MEMORY.md'), initialMemory, 'utf8');

    fs.writeFileSync(
      path.join(sb.botDir, 'topics.json'),
      JSON.stringify(
        {
          topics: [
            {
              name: '工程运维',
              file: 'ops.md',
              keywords: ['演练', '部署', '备份'],
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );
    fs.mkdirSync(path.join(sb.botDir, 'data', 'memory', 'topics'), { recursive: true });
    fs.writeFileSync(
      path.join(sb.botDir, 'data', 'memory', 'topics', 'ops.md'),
      '# 工程运维\n\n- 每次发版前先执行静态语法检查〔11-01〕\n',
      'utf8'
    );

    const historyDir = path.join(sb.botDir, 'data', 'history');
    fs.mkdirSync(historyDir, { recursive: true });
    const chatTranscript = [
      '[2026-11-20T01:15:00.000Z] 微信接收 (user_001): 从下周开始我把早间阅读工作简报的时间改到早上七点半了，帮我更新一下长期习惯记录。',
      '[2026-11-20T01:15:06.000Z] AI回复(实时): 好的，已经记下您把早间阅读工作简报的时间调整为早上七点半。',
      '[2026-11-20T06:30:00.000Z] 微信接收 (user_001): 另外我们已经确定每周三下午固定做一次隔离沙箱全链路回归演练，步骤是先跑静态语法门禁再跑四个端到端场景，把这套标准步骤也归档起来。',
      '[2026-11-20T06:30:08.000Z] AI回复(实时): 明白，每周三下午的隔离沙箱全链路回归演练安排与标准执行步骤都已记录归档。',
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(historyDir, `chat_${targetDay}.log`), chatTranscript, 'utf8');

    sb.createFakeBinary(
      'agy',
      `import fs from 'node:fs';
const rawStdin = fs.readFileSync(0, 'utf8').trim();
const inputEvent = rawStdin ? JSON.parse(rawStdin) : {};
const promptText = inputEvent?.message?.content?.[0]?.text || '';
const isSlim = promptText.includes('搬家清单');
const isConsolidation = promptText.includes('改动清单的格式');
const kind = isSlim ? 'slim' : isConsolidation ? 'consolidation' : 'other';
fs.appendFileSync(${JSON.stringify(agyCallsPath)}, JSON.stringify({ kind, cwd: process.cwd(), promptLen: promptText.length }) + '\\n', 'utf8');

let payload;
if (isConsolidation) {
  payload = {
    replace: [
      { id: '#2', text: '- 习惯每天早上七点半阅读工作简报〔11-20〕' }
    ],
    insert: [
      { after: 'MEMORY.md', text: '- 每周三下午固定执行隔离沙箱全链路回归演练〔11-20〕' }
    ],
    library: [
      { file: 'ops/verify-steps.md', text: '- 回归演练步骤：先跑静态语法门禁，再跑四个隔离端到端场景验收' }
    ],
    timeline: [
      '将早间工作简报阅读时间调整为七点半，并确立每周三下午隔离沙箱回归演练制度'
    ],
    new_topics: []
  };
} else if (isSlim) {
  payload = {
    moves: [
      {
        blocks: ['B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9', 'B10', 'B11', 'B12', 'B13', 'B14'],
        to: 'archive/tech-notes.md',
        leave: '早期十二条历史技术备忘已归档至资料库'
      }
    ]
  };
} else {
  payload = { l1_rules: [], l1_topics: [], l2_proposals: [] };
}

process.stdout.write(JSON.stringify({
  event: 'result',
  result: {
    status: 'OK',
    conversation_id: 'conv-nightly-' + kind,
    response: JSON.stringify(payload),
    usage: { input_tokens: 420, output_tokens: 95 }
  }
}) + '\\n');
`
    );

    const schedulerUrl = pathToFileURL(path.join(repoRoot, 'core', 'scheduler.js')).href;
    fs.writeFileSync(
      driverPath,
      `import { runNightlyConsolidation } from ${JSON.stringify(schedulerUrl)};
await runNightlyConsolidation({ day: ${JSON.stringify(targetDay)} });
`,
      'utf8'
    );

    await execFileAsync(process.execPath, [driverPath], {
      cwd: sb.botDir,
      env: sb.env({
        HOME: sb.tmpDir,
        USERPROFILE: sb.tmpDir,
        CLAWBOT_MEMORY_MODE: 'off',
      }),
      timeout: 15_000,
    });

    const statePath = path.join(sb.botDir, 'data', 'state', 'memory_consolidation.json');
    const consolidationState = fs.existsSync(statePath)
      ? JSON.parse(fs.readFileSync(statePath, 'utf8'))
      : null;

    const slimStatePath = path.join(sb.botDir, 'data', 'state', 'memory_slim.json');
    const slimState = fs.existsSync(slimStatePath)
      ? JSON.parse(fs.readFileSync(slimStatePath, 'utf8'))
      : null;

    const updatedMemory = fs.readFileSync(path.join(sb.botDir, 'MEMORY.md'), 'utf8');
    const updatedMemoryChars = [...updatedMemory].length;

    const timelinePath = path.join(sb.botDir, 'data', 'memory', 'timeline', '2026-11.md');
    const timelineText = fs.existsSync(timelinePath) ? fs.readFileSync(timelinePath, 'utf8') : '';

    const libraryRunbookPath = path.join(sb.botDir, 'data', 'memory', 'library', 'ops', 'verify-steps.md');
    const libraryRunbookText = fs.existsSync(libraryRunbookPath) ? fs.readFileSync(libraryRunbookPath, 'utf8') : '';

    const slimArchivePath = path.join(sb.botDir, 'data', 'memory', 'library', 'archive', 'tech-notes.md');
    const slimArchiveText = fs.existsSync(slimArchivePath) ? fs.readFileSync(slimArchivePath, 'utf8') : '';

    const agyCalls = fs.existsSync(agyCallsPath)
      ? fs.readFileSync(agyCallsPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];

    const assertions = [
      {
        name: 'consolidation_state_recorded_ok',
        ok:
          consolidationState?.day === targetDay &&
          consolidationState?.result === 'ok' &&
          consolidationState?.running === false &&
          consolidationState?.chunks_done === 1 &&
          consolidationState?.last_error === null,
        actual: consolidationState,
        expected: { day: targetDay, result: 'ok', running: false, chunks_done: 1, last_error: null },
      },
      {
        name: 'memory_md_updated_and_pinned_line_preserved',
        ok:
          updatedMemory.includes('📌 始终使用中文简洁准确回复并严格遵守数据边界') &&
          updatedMemory.includes('习惯每天早上七点半阅读工作简报〔11-20〕') &&
          updatedMemory.includes('每周三下午固定执行隔离沙箱全链路回归演练〔11-20〕'),
        actual: {
          has_pinned: updatedMemory.includes('📌 始终使用中文简洁准确回复并严格遵守数据边界'),
          has_replaced: updatedMemory.includes('习惯每天早上七点半阅读工作简报〔11-20〕'),
          has_inserted: updatedMemory.includes('每周三下午固定执行隔离沙箱全链路回归演练〔11-20〕'),
        },
        expected: { has_pinned: true, has_replaced: true, has_inserted: true },
      },
      {
        name: 'timeline_and_library_appended',
        ok:
          timelineText.includes('## 11-20') &&
          timelineText.includes('确立每周三下午隔离沙箱回归演练制度') &&
          libraryRunbookText.includes('先跑静态语法门禁，再跑四个隔离端到端场景验收'),
        actual: {
          timeline_updated: timelineText.includes('## 11-20'),
          library_updated: libraryRunbookText.includes('先跑静态语法门禁'),
        },
        expected: { timeline_updated: true, library_updated: true },
      },
      {
        name: 'over_limit_memory_slimmed_into_library_without_data_loss',
        ok:
          initialMemoryChars > 3000 &&
          updatedMemoryChars <= 3000 &&
          slimArchiveText.includes('历史技术备忘条目第 1 项') &&
          slimArchiveText.includes('历史技术备忘条目第 10 项') &&
          Array.isArray(slimState?.entries) &&
          slimState.entries.length === 1,
        actual: {
          before_chars: initialMemoryChars,
          after_chars: updatedMemoryChars,
          archive_has_relocated_items:
            slimArchiveText.includes('历史技术备忘条目第 1 项') &&
            slimArchiveText.includes('历史技术备忘条目第 10 项'),
          slim_entries: slimState?.entries?.length || 0,
        },
        expected: {
          before_chars_gt: 3000,
          after_chars_lte: 3000,
          archive_has_relocated_items: true,
          slim_entries: 1,
        },
      },
    ];

    return {
      assertions,
      artifacts: {
        consolidation_state: consolidationState,
        memory_chars_before: initialMemoryChars,
        memory_chars_after: updatedMemoryChars,
        slim_entries: slimState?.entries || [],
        agy_calls: agyCalls,
      },
    };
  } finally {
    await sb.cleanup();
  }
}
