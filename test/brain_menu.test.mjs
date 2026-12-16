import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MENU_TTL_MS,
  HIDDEN_MODEL,
  parseAgyModels,
  listAgyModels,
  brainMenuItems,
  modelMenuItems,
  menuPick,
  parseCodexModels,
} from '../core/brain_menu.js';
import { createSandboxEnv } from './helpers/sandbox_env.mjs';

test('parseAgyModels parses tab-separated output and listAgyModels filters HIDDEN_MODEL claude-* entries', async (t) => {
  const raw = [
    'Fetching available models...',
    'gemini-2.5-pro\tGemini 2.5 Pro',
    'claude-sonnet-4-5\tClaude Sonnet 4.5',
    'Claude-Opus-4-1\tClaude Opus 4.1',
    'gemini-2.5-flash\tGemini 2.5 Flash',
    'gemini-2.5-pro\tGemini 2.5 Pro Duplicate',
    '',
  ].join('\n');

  const parsed = parseAgyModels(raw);
  assert.deepEqual(parsed, [
    { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
    { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
    { id: 'Claude-Opus-4-1', name: 'Claude Opus 4.1' },
    { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
  ]);
  assert.deepEqual(
    parsed.filter((m) => !HIDDEN_MODEL.test(m.id)),
    [
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
    ]
  );

  const sb = createSandboxEnv();
  t.after(() => sb.cleanup());
  sb.createFakeBinary(
    'agy',
    `process.stdout.write(${JSON.stringify(raw)});\n`
  );

  const listed = await listAgyModels({ cwd: sb.botDir, env: sb.env() });
  assert.equal(listed.ok, true);
  assert.equal(listed.hidden, 2);
  assert.deepEqual(listed.models, [
    { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
    { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
  ]);
});

test('brainMenuItems, modelMenuItems, and menuPick enforce MENU_TTL_MS 5-minute window and numeric-only input', () => {
  assert.equal(MENU_TTL_MS, 5 * 60 * 1000);

  const brainItems = brainMenuItems();
  assert.deepEqual(brainItems, [{ brain: 'agy' }, { brain: 'codex' }]);

  const models = [
    { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
    { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
  ];
  const modelItems = modelMenuItems(models);
  assert.deepEqual(modelItems, [
    { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
    { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
    { reset: true, name: '恢复默认' },
  ]);

  const openedAt = 1_750_000_000_000;
  const brainState = {
    menu: {
      kind: 'model',
      at: openedAt,
      items: modelItems,
    },
  };

  const pick2 = menuPick('2', brainState, openedAt + 120_000);
  assert.ok(pick2);
  assert.equal(pick2.n, 2);
  assert.deepEqual(pick2.item, { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' });

  const pickReset = menuPick('小助理，３。', brainState, openedAt + MENU_TTL_MS - 1);
  assert.ok(pickReset);
  assert.equal(pickReset.n, 3);
  assert.deepEqual(pickReset.item, { reset: true, name: '恢复默认' });

  const pickOutOfRange = menuPick('8', brainState, openedAt + 10_000);
  assert.ok(pickOutOfRange);
  assert.equal(pickOutOfRange.n, 8);
  assert.equal(pickOutOfRange.item, null);

  assert.equal(menuPick('1', brainState, openedAt + MENU_TTL_MS), null);
  assert.equal(menuPick('1', brainState, openedAt + MENU_TTL_MS + 60_000), null);
  assert.equal(menuPick('帮我写一份周报', brainState, openedAt + 5_000), null);
  assert.equal(menuPick('2个苹果', brainState, openedAt + 5_000), null);
});

test('parseCodexModels keeps only visibility === list models sorted ascending by priority', () => {
  const catalogJson = JSON.stringify({
    models: [
      {
        slug: 'gpt-hidden-internal',
        display_name: 'GPT Internal',
        visibility: 'hidden',
        priority: 1,
        supported_reasoning_levels: ['low', 'high'],
        default_reasoning_level: 'high',
      },
      {
        slug: 'gpt-secondary',
        display_name: 'GPT Secondary',
        visibility: 'list',
        priority: 20,
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
        default_reasoning_level: 'medium',
      },
      {
        slug: 'gpt-primary',
        display_name: 'GPT Primary',
        visibility: 'list',
        priority: 5,
        supported_reasoning_levels: ['medium', 'high', 'xhigh'],
        default_reasoning_level: 'high',
      },
      {
        slug: 'gpt-fallback',
        visibility: 'list',
        supported_reasoning_levels: [],
      },
    ],
  });

  const models = parseCodexModels(catalogJson);
  assert.deepEqual(models, [
    {
      id: 'gpt-primary',
      name: 'GPT Primary',
      levels: ['medium', 'high', 'xhigh'],
      defaultLevel: 'high',
    },
    {
      id: 'gpt-secondary',
      name: 'GPT Secondary',
      levels: ['low', 'medium', 'high'],
      defaultLevel: 'medium',
    },
    {
      id: 'gpt-fallback',
      name: 'gpt-fallback',
      levels: [],
      defaultLevel: '',
    },
  ]);
});
