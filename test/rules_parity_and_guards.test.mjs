import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSandboxEnv } from './helpers/sandbox_env.mjs';
import {
  MAX_RULES_FILES,
  RULE_MAX_CHARS,
  TOTAL_RULES_MAX_CHARS,
  ensureRuleTriggerFrontmatter,
  hasRuleTriggerFrontmatter,
  hashBotRules,
  loadBotMemory,
  loadBotRules,
  syncBotRuleTriggersOnDisk,
} from '../core/routine/memory_loader.js';
import { buildTurnPrompts } from '../core/brains/index.js';
import {
  LEGACY_IMPORT_CYCLES,
  checkAgentsGatePaths,
  checkImportDag,
  checkMemoryAndRuleBudgets,
  checkShareableBuild,
  runAllGuards,
} from '../scripts/check_guards.mjs';
import { run as runCrossBrainRulesScenario } from '../scripts/verify_scenarios/cross-brain-rules.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('loadBotRules and hashBotRules enforce alphabetical order, symlink/dotfile skipping, and per-file/count/total budgets', async (t) => {
  const sb = createSandboxEnv({ botName: 'demo-bot' });
  t.after(async () => {
    await sb.cleanup();
  });

  assert.equal(RULE_MAX_CHARS, 1200);
  assert.equal(MAX_RULES_FILES, 12);
  assert.equal(TOTAL_RULES_MAX_CHARS, 6000);

  // Missing .agents/rules returns empty string and deterministic 16-char hash
  assert.equal(loadBotRules(sb.botDir), '');
  const emptyHash = hashBotRules(sb.botDir);
  assert.equal(emptyHash.length, 16);

  const rulesDir = path.join(sb.botDir, '.agents', 'rules');
  fs.mkdirSync(rulesDir, { recursive: true });

  fs.writeFileSync(path.join(rulesDir, 'z-tail.md'), '规则Z：结尾简洁', 'utf8');
  fs.writeFileSync(path.join(rulesDir, 'a-head.md'), '规则A：开头先给结论', 'utf8');
  fs.writeFileSync(path.join(rulesDir, '.hidden.md'), 'DOTFILE_SECRET', 'utf8');
  fs.writeFileSync(path.join(rulesDir, 'ignored.txt'), 'NON_MD_CONTENT', 'utf8');
  const outsideRule = path.join(sb.tmpDir, 'outside.md');
  fs.writeFileSync(outsideRule, 'SYMLINK_OUTSIDE_CONTENT', 'utf8');
  fs.symlinkSync(outsideRule, path.join(rulesDir, 'b-symlink.md'));

  const loaded = loadBotRules(sb.botDir);
  assert.ok(loaded.startsWith('<bot_rules>\n'));
  assert.ok(loaded.endsWith('\n</bot_rules>'));
  const idxA = loaded.indexOf('[a-head.md]');
  const idxZ = loaded.indexOf('[z-tail.md]');
  assert.ok(idxA >= 0 && idxZ > idxA, 'rules must be sorted alphabetically');
  assert.equal(loaded.includes('DOTFILE_SECRET'), false);
  assert.equal(loaded.includes('NON_MD_CONTENT'), false);
  assert.equal(loaded.includes('SYMLINK_OUTSIDE_CONTENT'), false);

  const hashV1 = hashBotRules(sb.botDir);
  assert.notEqual(hashV1, emptyHash);

  // Modifying rule updates hash
  fs.writeFileSync(path.join(rulesDir, 'a-head.md'), '规则A：开头先给结论（已修订）', 'utf8');
  const hashV2 = hashBotRules(sb.botDir);
  assert.notEqual(hashV2, hashV1);

  // Symlinked .agents/rules directory itself is rejected
  const sbSymDir = createSandboxEnv({ botName: 'demo-bot-sym' });
  t.after(async () => {
    await sbSymDir.cleanup();
  });
  fs.mkdirSync(path.join(sbSymDir.botDir, '.agents'), { recursive: true });
  fs.symlinkSync(rulesDir, path.join(sbSymDir.botDir, '.agents', 'rules'));
  assert.equal(loadBotRules(sbSymDir.botDir), '');

  // Per-file cap at RULE_MAX_CHARS = 1200
  const sbCap = createSandboxEnv({ botName: 'demo-bot-cap' });
  t.after(async () => {
    await sbCap.cleanup();
  });
  const capRulesDir = path.join(sbCap.botDir, '.agents', 'rules');
  fs.mkdirSync(capRulesDir, { recursive: true });
  fs.writeFileSync(path.join(capRulesDir, 'oversize.md'), '汉'.repeat(1750), 'utf8');
  const singleCapped = loadBotRules(sbCap.botDir);
  const hanMatches = singleCapped.match(/汉/g) || [];
  assert.equal(hanMatches.length, RULE_MAX_CHARS);

  // File count cap at MAX_RULES_FILES = 12
  fs.rmSync(capRulesDir, { recursive: true, force: true });
  fs.mkdirSync(capRulesDir, { recursive: true });
  for (let i = 1; i <= 15; i++) {
    const slug = `rule-${String(i).padStart(2, '0')}.md`;
    fs.writeFileSync(path.join(capRulesDir, slug), `ITEM_${String(i).padStart(2, '0')}`, 'utf8');
  }
  const countCapped = loadBotRules(sbCap.botDir);
  assert.equal(countCapped.includes('ITEM_01'), true);
  assert.equal(countCapped.includes('ITEM_12'), true);
  assert.equal(countCapped.includes('ITEM_13'), false);
  assert.equal(countCapped.includes('ITEM_15'), false);

  // Total content cap at TOTAL_RULES_MAX_CHARS = 6000
  fs.rmSync(capRulesDir, { recursive: true, force: true });
  fs.mkdirSync(capRulesDir, { recursive: true });
  for (let i = 1; i <= 7; i++) {
    const slug = `chunk-${i}.md`;
    const ch = String.fromCharCode(64 + i); // A..G
    fs.writeFileSync(path.join(capRulesDir, slug), ch.repeat(1000), 'utf8');
  }
  const totalCapped = loadBotRules(sbCap.botDir);
  let totalRuleBodyChars = 0;
  for (let i = 1; i <= 6; i++) {
    const ch = String.fromCharCode(64 + i);
    const count = (totalCapped.match(new RegExp(ch, 'g')) || []).length;
    assert.equal(count, 1000);
    totalRuleBodyChars += count;
  }
  assert.equal((totalCapped.match(/G/g) || []).length, 0);
  assert.equal(totalRuleBodyChars, TOTAL_RULES_MAX_CHARS);
});

test('buildTurnPrompts injects <bot_rules> for codex/claude/gemini, avoids double injection on agy, and re-syncs codex resume on rule updates', async (t) => {
  const sb = createSandboxEnv({ botName: 'demo-bot' });
  t.after(async () => {
    await sb.cleanup();
  });

  fs.writeFileSync(path.join(sb.botDir, 'MEMORY.md'), '核心偏好：直奔主题', 'utf8');
  const rulesDir = path.join(sb.botDir, '.agents', 'rules');
  fs.mkdirSync(rulesDir, { recursive: true });
  const rulePath = path.join(rulesDir, 'format-rule.md');
  fs.writeFileSync(rulePath, '输出格式规则 V1：使用编号列表', 'utf8');

  // agy must NOT get <bot_rules> injected into prompt context
  const agyTurn = buildTurnPrompts({
    brainId: 'agy',
    currentConvId: null,
    messageText: '帮我整理要点',
    botRoot: sb.botDir,
  });
  assert.equal(agyTurn.fullMessage.includes('<bot_rules>'), false);
  assert.equal(agyTurn.freshMessage.includes('<bot_rules>'), false);

  // claude and gemini MUST get <bot_rules> injected
  for (const brainId of ['claude', 'gemini']) {
    const turn = buildTurnPrompts({
      brainId,
      currentConvId: 'existing-session-1',
      messageText: '帮我整理要点',
      botRoot: sb.botDir,
    });
    assert.equal(turn.fullMessage.includes('<bot_rules>'), true, `${brainId} fullMessage must contain <bot_rules>`);
    assert.equal(turn.fullMessage.includes('输出格式规则 V1'), true);
    assert.equal(turn.freshMessage.includes('<bot_rules>'), true, `${brainId} freshMessage must contain <bot_rules>`);
  }

  // codex turn 1 (fresh): injects <bot_rules>
  const codexTurn1 = buildTurnPrompts({
    brainId: 'codex',
    currentConvId: null,
    codexState: {},
    messageText: '第一问',
    botRoot: sb.botDir,
  });
  assert.equal(codexTurn1.fullMessage.includes('<bot_rules>'), true);
  assert.equal(codexTurn1.fullMessage.includes('输出格式规则 V1'), true);

  // codex turn 2 (resumed, rules unchanged): skips re-sending <bot_rules> in fullMessage, preserves in freshMessage
  const codexTurn2 = buildTurnPrompts({
    brainId: 'codex',
    currentConvId: 'thread-abc',
    codexState: { memory_hash: codexTurn1.memoryHash },
    messageText: '第二问',
    botRoot: sb.botDir,
  });
  assert.equal(codexTurn2.memoryHash, codexTurn1.memoryHash);
  assert.equal(codexTurn2.fullMessage.includes('<bot_rules>'), false);
  assert.equal(codexTurn2.freshMessage.includes('<bot_rules>'), true);

  // codex turn 3 (resumed AFTER rule file modification, MEMORY.md untouched): invalidates memoryHash and re-injects <bot_rules>
  fs.writeFileSync(rulePath, '输出格式规则 V2：改用简短表格', 'utf8');
  const codexTurn3 = buildTurnPrompts({
    brainId: 'codex',
    currentConvId: 'thread-abc',
    codexState: { memory_hash: codexTurn1.memoryHash },
    messageText: '第三问',
    botRoot: sb.botDir,
  });
  assert.notEqual(codexTurn3.memoryHash, codexTurn1.memoryHash);
  assert.equal(codexTurn3.fullMessage.includes('[记忆有更新，以下面这份为准]'), true);
  assert.equal(codexTurn3.fullMessage.includes('<bot_rules>'), true);
  assert.equal(codexTurn3.fullMessage.includes('输出格式规则 V2'), true);
  assert.equal(codexTurn3.fullMessage.includes('输出格式规则 V1'), false);
});

test('check_guards passes on repository and catches cycles, stale ratchets, layering violations, budget overruns, broken gate paths, and shareable leaks', async (t) => {
  // Real repository passes all 4 gates
  const repoResult = runAllGuards(REPO_ROOT);
  assert.equal(repoResult.ok, true, `Expected repo guards to pass, got: ${repoResult.errors.join('; ')}`);
  assert.equal(LEGACY_IMPORT_CYCLES.length, 1);

  // 1a. Import cycle detection negative control
  const cycleFixture = makeTempDir('clawbot-guard-cycle-');
  t.after(() => fs.rmSync(cycleFixture, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cycleFixture, 'core'), { recursive: true });
  fs.writeFileSync(path.join(cycleFixture, 'core', 'alpha.js'), "import { b } from './beta.js';\nexport const a = b;\n", 'utf8');
  fs.writeFileSync(path.join(cycleFixture, 'core', 'beta.js'), "import { a } from './alpha.js';\nexport const b = a;\n", 'utf8');
  const cycleCheck = checkImportDag(cycleFixture);
  assert.equal(cycleCheck.ok, false);
  assert.ok(cycleCheck.errors.some((e) => e.includes('ESM import cycle detected: core/alpha.js -> core/beta.js -> core/alpha.js')));

  // 1b. Stale legacy ratchet negative control (ratchet can only shrink)
  const staleFixture = makeTempDir('clawbot-guard-ratchet-');
  t.after(() => fs.rmSync(staleFixture, { recursive: true, force: true }));
  fs.mkdirSync(path.join(staleFixture, 'core', 'routine'), { recursive: true });
  fs.writeFileSync(path.join(staleFixture, 'core', 'routine', 'commands.js'), 'export const cmd = 1;\n', 'utf8');
  fs.writeFileSync(path.join(staleFixture, 'core', 'routine', 'merger.js'), "import { cmd } from './commands.js';\nexport const m = cmd;\n", 'utf8');
  const staleCheck = checkImportDag(staleFixture);
  assert.equal(staleCheck.ok, false);
  assert.ok(staleCheck.errors.some((e) => e.includes('Stale legacy import cycle ratchet')));

  // 1c. Layering violation negative control (direct and transitive)
  const layerFixture = makeTempDir('clawbot-guard-layer-');
  t.after(() => fs.rmSync(layerFixture, { recursive: true, force: true }));
  fs.mkdirSync(path.join(layerFixture, 'core', 'brains'), { recursive: true });
  fs.mkdirSync(path.join(layerFixture, 'core', 'routine'), { recursive: true });
  fs.writeFileSync(path.join(layerFixture, 'core', 'scheduler.js'), 'export const run = () => {};\n', 'utf8');
  fs.writeFileSync(path.join(layerFixture, 'core', 'bridge.js'), "import { run } from './scheduler.js';\nexport { run };\n", 'utf8');
  fs.writeFileSync(path.join(layerFixture, 'core', 'brains', 'bad_adapter.js'), "import { run } from '../bridge.js';\nexport const x = run;\n", 'utf8');
  fs.writeFileSync(path.join(layerFixture, 'core', 'routine', 'memory_loader.js'), "import '../routine_server.js';\n", 'utf8');
  fs.writeFileSync(path.join(layerFixture, 'core', 'routine_server.js'), 'export const srv = 1;\n', 'utf8');
  const layerCheck = checkImportDag(layerFixture);
  assert.equal(layerCheck.ok, false);
  assert.ok(layerCheck.errors.some((e) => e.includes('core/brains/bad_adapter.js -> core/bridge.js -> core/scheduler.js')));
  assert.ok(layerCheck.errors.some((e) => e.includes('core/routine/memory_loader.js -> core/routine_server.js')));

  // 2. Memory & rule budget negative controls
  const budgetFixture = makeTempDir('clawbot-guard-budget-');
  t.after(() => fs.rmSync(budgetFixture, { recursive: true, force: true }));
  const starterRules = path.join(budgetFixture, 'bots', 'starter-bot', '.agents', 'rules');
  fs.mkdirSync(starterRules, { recursive: true });
  fs.writeFileSync(path.join(budgetFixture, 'bots', 'starter-bot', 'MEMORY.md'), '字'.repeat(3005), 'utf8');
  fs.writeFileSync(path.join(starterRules, 'too-long.md'), '规'.repeat(1205), 'utf8');
  for (let i = 1; i <= 13; i++) {
    fs.writeFileSync(path.join(starterRules, `extra-${String(i).padStart(2, '0')}.md`), '内'.repeat(500), 'utf8');
  }
  const budgetCheck = checkMemoryAndRuleBudgets(budgetFixture);
  assert.equal(budgetCheck.ok, false);
  assert.ok(budgetCheck.errors.some((e) => e.includes('exceeds MEMORY_MAX_CHARS')));
  assert.ok(budgetCheck.errors.some((e) => e.includes('exceeds RULE_MAX_CHARS')));
  assert.ok(budgetCheck.errors.some((e) => e.includes('exceeds MAX_RULES_FILES')));
  assert.ok(budgetCheck.errors.some((e) => e.includes('exceed TOTAL_RULES_MAX_CHARS')));
  assert.ok(budgetCheck.errors.some((e) => e.includes('missing YAML frontmatter')));

  // 3. AGENTS.md & dist/public/AGENTS.md gate-path negative control
  const agentsFixture = makeTempDir('clawbot-guard-agents-');
  t.after(() => fs.rmSync(agentsFixture, { recursive: true, force: true }));
  fs.mkdirSync(path.join(agentsFixture, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(agentsFixture, 'dist', 'public'), { recursive: true });
  fs.writeFileSync(path.join(agentsFixture, 'scripts', 'check.mjs'), '// ok\n', 'utf8');
  fs.writeFileSync(
    path.join(agentsFixture, 'AGENTS.md'),
    '# Gates\n- Valid: `scripts/check.mjs`\n- Missing: `scripts/nonexistent_gate.mjs`\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(agentsFixture, 'dist', 'public', 'AGENTS.md'),
    '# Gates\n- Broken link: [missing](test/nonexistent_suite.test.mjs)\n',
    'utf8'
  );
  const agentsCheck = checkAgentsGatePaths(agentsFixture);
  assert.equal(agentsCheck.ok, false);
  assert.ok(agentsCheck.errors.some((e) => e.includes('AGENTS.md references missing gate path: scripts/nonexistent_gate.mjs')));
  assert.ok(agentsCheck.errors.some((e) => e.includes('dist/public/AGENTS.md references missing gate path: test/nonexistent_suite.test.mjs')));

  // 4. Shareable build leak negative control (synthetic private bot config + synthetic token leak)
  const leakRepo = makeTempDir('clawbot-guard-leak-');
  t.after(() => fs.rmSync(leakRepo, { recursive: true, force: true }));
  for (const rel of [
    '.dockerignore',
    'Dockerfile',
    'LICENSE',
    'README.en.md',
    'README.md',
    'docker-compose.yml',
    'SECURITY.md',
    'SKILL.md',
    'install.sh',
    'package.json',
  ]) {
    if (fs.existsSync(path.join(REPO_ROOT, rel))) {
      fs.copyFileSync(path.join(REPO_ROOT, rel), path.join(leakRepo, rel));
    }
  }
  fs.mkdirSync(path.join(leakRepo, 'deploy'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'deploy', 'set_alert_email.sh'), path.join(leakRepo, 'deploy', 'set_alert_email.sh'));
  for (const dirRel of ['.github', 'bin', 'bots/starter-bot', 'core', 'deploy/sandbox', 'dist', 'docs', 'scripts', 'skills-store']) {
    const src = path.join(REPO_ROOT, dirRel);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(leakRepo, dirRel), {
        recursive: true,
        filter: (item) => {
          const buildDir = path.join(REPO_ROOT, 'dist', 'build');
          const cloneDir = path.join(REPO_ROOT, 'dist', 'wechat-clawbot-shareable');
          return (
            item !== buildDir &&
            !item.startsWith(buildDir + path.sep) &&
            item !== cloneDir &&
            !item.startsWith(cloneDir + path.sep)
          );
        },
      });
    }
  }
  fs.mkdirSync(path.join(leakRepo, 'test'), { recursive: true });
  fs.writeFileSync(path.join(leakRepo, 'test', 'placeholder.test.mjs'), '// minimal test dir\n', 'utf8');

  // Inject synthetic private instance config and leak its secret token + synthetic wxid into core/
  const privBotDir = path.join(leakRepo, 'bots', 'private-fixture-bot');
  fs.mkdirSync(privBotDir, { recursive: true });
  fs.writeFileSync(
    path.join(privBotDir, 'config.json'),
    JSON.stringify({
      bot_name: 'PrivateFixtureAlias',
      bot_token: ('secret-fixtur' + 'e-token-987654'),
    }),
    'utf8'
  );
  const syntheticWxId = `${'o9cq'}${'SyntheticFixtureId998877'}`;
  fs.writeFileSync(
    path.join(leakRepo, 'core', 'leaked_probe.js'),
    `export const leaked = 'secret-fixture-token-987654 ${syntheticWxId}';\n`,
    'utf8'
  );

  const leakCheck = checkShareableBuild(leakRepo);
  if (fs.existsSync(path.join(REPO_ROOT, 'dist', 'build_shareable.py'))) {
    assert.equal(leakCheck.ok, false);
    assert.ok(leakCheck.errors.some((e) => e.includes('Shareable build leak/integrity check failed')));
  } else {
    assert.equal(leakCheck.ok, true);
    assert.equal(leakCheck.skipped, true);
  }
  assert.equal(fs.existsSync(path.join(leakRepo, 'dist', 'build')), false);

  // 5. Batched scripts/check.mjs syntax error negative control
  const syntaxFixture = makeTempDir('clawbot-check-syntax-');
  t.after(() => fs.rmSync(syntaxFixture, { recursive: true, force: true }));
  fs.mkdirSync(path.join(syntaxFixture, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(syntaxFixture, 'core', 'routine'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(syntaxFixture, 'package.json'));
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'check.mjs'), path.join(syntaxFixture, 'scripts', 'check.mjs'));
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'check_guards.mjs'), path.join(syntaxFixture, 'scripts', 'check_guards.mjs'));
  fs.copyFileSync(path.join(REPO_ROOT, 'core', 'memory_config.js'), path.join(syntaxFixture, 'core', 'memory_config.js'));
  fs.copyFileSync(path.join(REPO_ROOT, 'core', 'routine', 'memory_loader.js'), path.join(syntaxFixture, 'core', 'routine', 'memory_loader.js'));
  fs.writeFileSync(path.join(syntaxFixture, 'core', 'broken_syntax.js'), 'export const broken = ;\n', 'utf8');
  const syntaxRes = spawnSync(process.execPath, [path.join(syntaxFixture, 'scripts', 'check.mjs')], {
    cwd: syntaxFixture,
    encoding: 'utf8',
  });
  assert.notEqual(syntaxRes.status, 0);
  assert.match(syntaxRes.stderr, /Syntax check failed: core\/broken_syntax\.js/);
});

test('cross-brain-rules live scenario passes end-to-end against real routine_server child process', async () => {
  const report = await runCrossBrainRulesScenario({ repoRoot: REPO_ROOT });
  for (const assertion of report.assertions) {
    assert.equal(
      assertion.ok,
      true,
      `Scenario assertion ${assertion.name} failed: actual=${JSON.stringify(assertion.actual)} expected=${JSON.stringify(assertion.expected)}`
    );
  }
  assert.equal(report.artifacts.codex_turns.length, 3);
});

test('loadBotMemory + loadBotRules combined latency stays under 10ms median across 50 runs with 8 topics and 12 rules', async (t) => {
  const sb = createSandboxEnv({ botName: 'demo-bot-perf' });
  t.after(async () => {
    await sb.cleanup();
  });

  fs.writeFileSync(path.join(sb.botDir, 'MEMORY.md'), '核'.repeat(2800), 'utf8');
  const topicsDir = path.join(sb.botDir, 'data', 'memory', 'topics');
  fs.mkdirSync(topicsDir, { recursive: true });
  const topics = [];
  for (let i = 1; i <= 8; i++) {
    const file = `topic-${i}.md`;
    topics.push({ name: `专题${i}`, file, keywords: [`关键词${i}`, `标签${i}`] });
    fs.writeFileSync(path.join(topicsDir, file), '专'.repeat(2875), 'utf8');
  }
  fs.writeFileSync(path.join(sb.botDir, 'topics.json'), JSON.stringify({ topics }), 'utf8');

  const rulesDir = path.join(sb.botDir, '.agents', 'rules');
  fs.mkdirSync(rulesDir, { recursive: true });
  for (let i = 1; i <= 12; i++) {
    fs.writeFileSync(path.join(rulesDir, `rule-${String(i).padStart(2, '0')}.md`), '规'.repeat(500), 'utf8');
  }

  const samples = [];
  for (let i = 0; i < 50; i++) {
    const t0 = performance.now();
    const mem = loadBotMemory('请结合关键词2与关键词5给出建议', sb.botDir);
    const rules = loadBotRules(sb.botDir);
    samples.push(performance.now() - t0);
    assert.ok(mem.length > 5000);
    assert.ok(rules.includes('<bot_rules>'));
  }
  samples.sort((a, b) => a - b);
  const medianMs = (samples[24] + samples[25]) / 2;
  assert.ok(medianMs < 10, `Expected median < 10ms, got ${medianMs.toFixed(2)}ms`);
});

test('YAML trigger frontmatter is auto-healed for agy 1.6.7+, excluded from rule char budgets, and stripped from <bot_rules> (#1)', async (t) => {
  const sb = createSandboxEnv({ botName: 'starter-bot' });
  t.after(async () => {
    await sb.cleanup();
  });

  assert.equal(hasRuleTriggerFrontmatter('# No header'), false);
  const normalized = ensureRuleTriggerFrontmatter('# Header Rule\n- item');
  assert.equal(hasRuleTriggerFrontmatter(normalized), true);
  assert.equal(ensureRuleTriggerFrontmatter(normalized), normalized);

  const rulesDir = path.join(sb.botDir, '.agents', 'rules');
  fs.mkdirSync(rulesDir, { recursive: true });
  // Write exactly RULE_MAX_CHARS (1200) body chars without frontmatter, then auto-heal on disk
  fs.writeFileSync(path.join(rulesDir, 'exact-cap.md'), '规'.repeat(RULE_MAX_CHARS), 'utf8');
  const healed = syncBotRuleTriggersOnDisk(sb.botDir);
  assert.deepEqual(healed, ['exact-cap.md']);
  assert.deepEqual(syncBotRuleTriggersOnDisk(sb.botDir), []);

  const diskRaw = fs.readFileSync(path.join(rulesDir, 'exact-cap.md'), 'utf8');
  assert.equal(hasRuleTriggerFrontmatter(diskRaw), true);
  assert.ok(diskRaw.length > RULE_MAX_CHARS);

  // checkMemoryAndRuleBudgets counts body excluding frontmatter, so 1200 body chars + frontmatter passes!
  const budgetRes = checkMemoryAndRuleBudgets(sb.tmpDir);
  assert.equal(budgetRes.ok, true, `Expected 1200-char body + frontmatter to pass, got: ${budgetRes.errors.join('; ')}`);

  // Non-agy <bot_rules> strips YAML frontmatter so tokens aren't wasted on trigger metadata
  const loaded = loadBotRules(sb.botDir);
  assert.equal(loaded.includes('trigger:'), false);
  assert.equal((loaded.match(/规/g) || []).length, RULE_MAX_CHARS);
});
