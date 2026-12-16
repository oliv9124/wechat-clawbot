import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { listMemoryFiles } from '../core/memory_config.js';
import {
  prepareWorkCopy,
  collectChanges,
  checkChanges,
  numberMemory,
  parseChangeList,
  applyChangeList,
} from '../core/memory_slim.js';
import { createSandboxEnv } from './helpers/sandbox_env.mjs';

function numberCoreAndTopics(workDir) {
  const files = listMemoryFiles(workDir).filter((f) => f.kind === 'core' || f.kind === 'topic');
  return numberMemory(workDir, files);
}

test('numberMemory assigns sequential IDs across MEMORY.md and topics and parseChangeList normalizes JSON edits', (t) => {
  const sb = createSandboxEnv();
  t.after(() => sb.cleanup());

  fs.writeFileSync(
    path.join(sb.botDir, 'MEMORY.md'),
    '# 核心档案\n\n- 📌 称呼用户为主人\n- 偏好简洁直接的回复风格\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(sb.botDir, 'topics.json'),
    JSON.stringify({ topics: [{ name: '工作项目', file: 'work.md', keywords: ['项目'] }] }, null, 2),
    'utf8'
  );
  fs.mkdirSync(path.join(sb.botDir, 'data', 'memory', 'topics'), { recursive: true });
  fs.writeFileSync(
    path.join(sb.botDir, 'data', 'memory', 'topics', 'work.md'),
    '# 工作项目\n\n- 每周五下午同步进度\n',
    'utf8'
  );

  const work = prepareWorkCopy(sb.botDir);
  const numbered = numberCoreAndTopics(work.dir);

  assert.equal(numbered.index.size, 3);
  assert.match(numbered.parts[0].listing, /\[#1\] - 📌 称呼用户为主人/);
  assert.match(numbered.parts[0].listing, /\[#2\] - 偏好简洁直接的回复风格/);
  assert.match(numbered.parts[1].listing, /\[#3\] - 每周五下午同步进度/);

  const changeList = parseChangeList(`整理结果如下：
\`\`\`json
{
  "replace": [{ "id": "2", "text": "- 偏好简洁直接、少寒暄的回复风格" }],
  "insert": [{ "after": "MEMORY.md", "text": "每天早上八点看简报" }],
  "library": [{ "file": "reading/notes", "text": "- 一份长期参考笔记条目" }],
  "timeline": ["完成了第一阶段测试建设"]
}
\`\`\`
`);
  assert.deepEqual(changeList.replace, [{ id: '#2', text: '- 偏好简洁直接、少寒暄的回复风格' }]);
  assert.deepEqual(changeList.insert, [{ after: 'MEMORY.md', text: '每天早上八点看简报' }]);
  assert.deepEqual(changeList.library, [{ file: 'reading/notes', text: '- 一份长期参考笔记条目' }]);
  assert.deepEqual(changeList.timeline, ['完成了第一阶段测试建设']);
});

test('applyChangeList and checkChanges protect 📌 pinned lines in MEMORY.md from deletion or unpinning', (t) => {
  const sb = createSandboxEnv();
  t.after(() => sb.cleanup());

  fs.writeFileSync(
    path.join(sb.botDir, 'MEMORY.md'),
    [
      '# 核心档案',
      '',
      '- 📌 永远使用中文回复并且不泄漏隐私',
      '- 📌 重要财务操作必须二次确认',
      '- 日常喝无糖美式咖啡',
      '',
    ].join('\n'),
    'utf8'
  );

  const work = prepareWorkCopy(sb.botDir);
  const numbered = numberCoreAndTopics(work.dir);
  const list = parseChangeList(
    JSON.stringify({
      replace: [
        { id: '#1', text: '' },
        { id: '#2', text: '- 重要财务操作必须二次确认' },
        { id: '#3', text: '- 日常喝冰美式咖啡' },
      ],
    })
  );

  const applied = applyChangeList(work.dir, list, { day: '2026-11-20', numbered });
  assert.equal(applied.counts.delete, 0);
  assert.equal(applied.counts.replace, 1);
  assert.equal(applied.notes.length, 2);

  const updatedMemory = fs.readFileSync(path.join(work.dir, 'MEMORY.md'), 'utf8');
  assert.match(updatedMemory, /📌 永远使用中文回复并且不泄漏隐私/);
  assert.match(updatedMemory, /📌 重要财务操作必须二次确认/);
  assert.match(updatedMemory, /日常喝冰美式咖啡/);

  const validCheck = checkChanges(work, collectChanges(work));
  assert.equal(validCheck.ok, true);

  fs.writeFileSync(
    path.join(work.dir, 'MEMORY.md'),
    '# 核心档案\n\n- 📌 永远使用中文回复并且不泄漏隐私\n- 重要财务操作必须二次确认\n- 日常喝冰美式咖啡\n',
    'utf8'
  );
  const tamperedCheck = checkChanges(work, collectChanges(work));
  assert.equal(tamperedCheck.ok, false);
  assert.match(tamperedCheck.reason, /📌/);
});

test('library and timeline allow appends via applyChangeList but checkChanges rejects edits or deletions to existing lines', (t) => {
  const sb = createSandboxEnv();
  t.after(() => sb.cleanup());

  const libRel = 'data/memory/library/specs/api.md';
  const timelineRel = 'data/memory/timeline/2026-11.md';
  fs.mkdirSync(path.join(sb.botDir, path.dirname(libRel)), { recursive: true });
  fs.mkdirSync(path.join(sb.botDir, path.dirname(timelineRel)), { recursive: true });
  fs.writeFileSync(path.join(sb.botDir, 'MEMORY.md'), '# 核心档案\n\n- 保持稳定运行\n', 'utf8');
  fs.writeFileSync(path.join(sb.botDir, libRel), '# api\n\n- 原有接口超时时间为三十秒\n', 'utf8');
  fs.writeFileSync(path.join(sb.botDir, timelineRel), '# 2026-11 大事记\n\n## 11-01\n- 初始上线运行平稳\n', 'utf8');

  const work = prepareWorkCopy(sb.botDir);
  const numbered = numberCoreAndTopics(work.dir);
  const appendList = parseChangeList(
    JSON.stringify({
      library: [{ file: 'specs/api.md', text: '- 新增重试上限为三次的约定' }],
      timeline: ['完成自动化回归测试接入'],
    })
  );
  applyChangeList(work.dir, appendList, { day: '2026-11-15', numbered });

  const appendCheck = checkChanges(work, collectChanges(work));
  assert.equal(appendCheck.ok, true);

  const workLibTamper = prepareWorkCopy(sb.botDir);
  fs.writeFileSync(path.join(workLibTamper.dir, libRel), '# api\n\n- 原有接口超时时间被改成十秒\n', 'utf8');
  const libCheck = checkChanges(workLibTamper, collectChanges(workLibTamper));
  assert.equal(libCheck.ok, false);
  assert.match(libCheck.reason, /资料库/);

  const workTimelineTamper = prepareWorkCopy(sb.botDir);
  fs.writeFileSync(path.join(workTimelineTamper.dir, timelineRel), '# 2026-11 大事记\n\n## 11-01\n', 'utf8');
  const timelineCheck = checkChanges(workTimelineTamper, collectChanges(workTimelineTamper));
  assert.equal(timelineCheck.ok, false);
  assert.match(timelineCheck.reason, /大事记/);
});

test('checkChanges rejects mass deletion of >50% of MEMORY.md lines unless relocated into library', (t) => {
  const sb = createSandboxEnv();
  t.after(() => sb.cleanup());

  const initialLines = [
    '# 核心档案',
    '',
    '- 第一条长期偏好记录：每天早上七点半起床锻炼身体',
    '- 第二条长期偏好记录：所有报告统一使用简洁表格汇总',
    '- 第三条长期偏好记录：周末不安排非紧急的工作提醒事项',
    '- 第四条长期偏好记录：出差默认优先选择高铁二等座车次',
    '- 第五条长期偏好记录：代码仓库提交说明保持清晰简短',
    '- 第六条长期偏好记录：重要备份文件保留至少三十天周期',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(sb.botDir, 'MEMORY.md'), initialLines, 'utf8');

  const smallDeleteWork = prepareWorkCopy(sb.botDir);
  const smallNumbered = numberCoreAndTopics(smallDeleteWork.dir);
  applyChangeList(
    smallDeleteWork.dir,
    parseChangeList(JSON.stringify({ replace: [{ id: '#6', text: '' }] })),
    { day: '2026-11-20', numbered: smallNumbered }
  );
  assert.equal(checkChanges(smallDeleteWork, collectChanges(smallDeleteWork)).ok, true);

  const massDeleteWork = prepareWorkCopy(sb.botDir);
  const massNumbered = numberCoreAndTopics(massDeleteWork.dir);
  applyChangeList(
    massDeleteWork.dir,
    parseChangeList(
      JSON.stringify({
        replace: [
          { id: '#1', text: '' },
          { id: '#2', text: '' },
          { id: '#3', text: '' },
          { id: '#4', text: '' },
        ],
      })
    ),
    { day: '2026-11-20', numbered: massNumbered }
  );
  const massCheck = checkChanges(massDeleteWork, collectChanges(massDeleteWork));
  assert.equal(massCheck.ok, false);
  assert.match(massCheck.reason, /MEMORY\.md/);

  const relocatedWork = prepareWorkCopy(sb.botDir);
  const relocatedNumbered = numberCoreAndTopics(relocatedWork.dir);
  applyChangeList(
    relocatedWork.dir,
    parseChangeList(
      JSON.stringify({
        replace: [
          { id: '#1', text: '' },
          { id: '#2', text: '' },
          { id: '#3', text: '' },
          { id: '#4', text: '' },
        ],
        library: [
          {
            file: 'archive/preferences.md',
            text: [
              '- 第一条长期偏好记录：每天早上七点半起床锻炼身体',
              '- 第二条长期偏好记录：所有报告统一使用简洁表格汇总',
              '- 第三条长期偏好记录：周末不安排非紧急的工作提醒事项',
              '- 第四条长期偏好记录：出差默认优先选择高铁二等座车次',
            ].join('\n'),
          },
        ],
      })
    ),
    { day: '2026-11-20', numbered: relocatedNumbered }
  );
  assert.equal(checkChanges(relocatedWork, collectChanges(relocatedWork)).ok, true);
});
