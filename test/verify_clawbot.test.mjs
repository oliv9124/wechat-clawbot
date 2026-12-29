import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERIFY_BIN = path.join(REPO_ROOT, 'scripts', 'verify_clawbot.mjs');

async function runVerifyCli(args, opts = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [VERIFY_BIN, ...args], {
      cwd: REPO_ROOT,
      timeout: 30_000,
      ...opts,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout || '',
      stderr: err.stderr || '',
    };
  }
}

test('verify_clawbot passes all 4 trunk scenarios, preserves JSON evidence after teardown, and stays within perf/RSS budgets', async (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawbot-verify-pass-test-'));
  const isolatedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawbot-verify-isolated-tmp-'));
  t.after(() => {
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(isolatedTmp, { recursive: true, force: true });
  });

  const res = await runVerifyCli(
    ['--scenario', 'consolidation,history-undo,quota-state,webhook-merge', '--out-dir', outDir],
    { env: { ...process.env, TMPDIR: isolatedTmp, TMP: isolatedTmp, TEMP: isolatedTmp } }
  );
  assert.equal(
    res.code,
    0,
    `Expected verify_clawbot exit 0, got ${res.code}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );

  const afterTmpEntries = fs
    .readdirSync(isolatedTmp)
    .filter((n) => n.startsWith('clawbot-test-'));
  assert.deepEqual(afterTmpEntries, [], 'All temporary clawbot-test-* sandboxes must be cleaned up');

  const summaryPath = path.join(outDir, 'summary.json');
  assert.equal(fs.existsSync(summaryPath), true);
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));

  assert.equal(summary.passed, true);
  assert.equal(summary.failed_count, 0);
  assert.ok(summary.passed_count >= 4);
  assert.ok(
    summary.total_duration_ms < 8000,
    `Expected total_duration_ms < 8000ms, got ${summary.total_duration_ms}ms`
  );

  const expectedSlugs = ['consolidation', 'history-undo', 'quota-state', 'webhook-merge'];
  for (const slug of expectedSlugs) {
    const scenarioFile = path.join(outDir, `${slug}.json`);
    assert.equal(fs.existsSync(scenarioFile), true, `Missing artifact ${scenarioFile}`);
    const report = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
    assert.equal(report.scenario, slug);
    assert.equal(typeof report.title, 'string');
    assert.ok(report.title.length > 0);
    assert.equal(report.passed, true);
    assert.equal(report.error, null);
    assert.ok(Array.isArray(report.assertions) && report.assertions.length >= 4);
    for (const a of report.assertions) {
      assert.equal(a.ok, true, `Scenario ${slug} assertion ${a.name} failed`);
    }
    assert.equal(typeof report.artifacts, 'object');
  }

  const webhookReport = JSON.parse(fs.readFileSync(path.join(outDir, 'webhook-merge.json'), 'utf8'));
  assert.ok(
    Number.isFinite(webhookReport.artifacts.vm_rss_mb) &&
      webhookReport.artifacts.vm_rss_mb > 0 &&
      webhookReport.artifacts.vm_rss_mb <= 105,
    `Expected routine_server VmRSS <= 105 MiB, got ${webhookReport.artifacts.vm_rss_mb}`
  );
});

test('verify_clawbot negative control exits 1 and records passed: false when a temporary scenario assertion fails', async (t) => {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawbot-verify-neg-test-'));
  const scenariosDir = path.join(scratchDir, 'scenarios');
  const outDir = path.join(scratchDir, 'out');
  fs.mkdirSync(scenariosDir, { recursive: true });

  t.after(() => {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });

  fs.writeFileSync(
    path.join(scenariosDir, 'good-control.mjs'),
    `export const name = 'good-control';
export const title = 'Passing control scenario';
export async function run({ createSandboxEnv }) {
  const sb = createSandboxEnv();
  try {
    return {
      assertions: [{ name: 'control_truthy', ok: true, actual: 1, expected: 1 }],
      artifacts: { note: 'ok' },
    };
  } finally {
    await sb.cleanup();
  }
}
`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(scenariosDir, 'bad-control.mjs'),
    `export const name = 'bad-control';
export const title = 'Deliberately failing negative control scenario';
export async function run({ createSandboxEnv }) {
  const sb = createSandboxEnv();
  try {
    return {
      assertions: [
        { name: 'setup_ok', ok: true, actual: 'ready', expected: 'ready' },
        { name: 'deliberate_mismatch', ok: false, actual: 'wrong-reply', expected: 'expected-reply' },
      ],
      artifacts: { injected_fault: true },
    };
  } finally {
    await sb.cleanup();
  }
}
`,
    'utf8'
  );

  const res = await runVerifyCli([
    '--scenarios-dir',
    scenariosDir,
    '--scenario',
    'all',
    '--out-dir',
    outDir,
  ]);
  assert.equal(res.code, 1, 'Expected non-zero exit code 1 when a scenario assertion fails');

  const summary = JSON.parse(fs.readFileSync(path.join(outDir, 'summary.json'), 'utf8'));
  assert.equal(summary.passed, false);
  assert.equal(summary.passed_count, 1);
  assert.equal(summary.failed_count, 1);

  const badReport = JSON.parse(fs.readFileSync(path.join(outDir, 'bad-control.json'), 'utf8'));
  assert.equal(badReport.passed, false);
  assert.deepEqual(
    badReport.assertions.filter((a) => !a.ok).map((a) => a.name),
    ['deliberate_mismatch']
  );

  const goodReport = JSON.parse(fs.readFileSync(path.join(outDir, 'good-control.json'), 'utf8'));
  assert.equal(goodReport.passed, true);
});

test('verify_clawbot --doctor writes doctor.json with node_major, out_dir_outside_repo, git status, and shareable check', async (t) => {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawbot-verify-doc-test-'));
  const scenariosDir = path.join(scratchDir, 'scenarios');
  const outDir = path.join(scratchDir, 'out');
  fs.mkdirSync(scenariosDir, { recursive: true });

  t.after(() => {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });

  fs.writeFileSync(
    path.join(scenariosDir, 'quick-pass.mjs'),
    `export const name = 'quick-pass';
export const title = 'Quick pass scenario for doctor gate test';
export async function run() {
  return {
    assertions: [{ name: 'noop_ok', ok: true, actual: true, expected: true }],
    artifacts: {},
  };
}
`,
    'utf8'
  );

  const hasGit = fs.existsSync(path.join(REPO_ROOT, '.git'));
  const porcelain = hasGit
    ? execFileSync(
        'git',
        ['-C', REPO_ROOT, '--no-optional-locks', 'status', '--porcelain'],
        { encoding: 'utf8' }
      ).trim()
    : '';
  const expectClean = porcelain === '';

  const res = await runVerifyCli([
    '--doctor',
    '--scenarios-dir',
    scenariosDir,
    '--scenario',
    'quick-pass',
    '--out-dir',
    outDir,
  ]);

  const doctorPath = path.join(outDir, 'doctor.json');
  assert.equal(fs.existsSync(doctorPath), true);
  const doctor = JSON.parse(fs.readFileSync(doctorPath, 'utf8'));

  assert.ok(doctor.node_major >= 22);
  assert.equal(doctor.node_major_ok, true);
  assert.equal(doctor.out_dir_outside_repo, true);
  assert.equal(doctor.shareable_build_ok, true);
  assert.equal(doctor.repo_git_status_clean, expectClean);
  assert.equal(doctor.passed, expectClean);
  assert.equal(res.code, expectClean ? 0 : 1);
});
