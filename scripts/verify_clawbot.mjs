#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSandboxEnv as baseCreateSandboxEnv } from '../test/helpers/sandbox_env.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
export const DEFAULT_SCENARIOS_DIR = path.join(SCRIPT_DIR, 'verify_scenarios');

export function parseVerifyArgs(argv = process.argv.slice(2)) {
  const opts = {
    outDir: null,
    scenarios: [],
    doctor: false,
    scenariosDir: DEFAULT_SCENARIOS_DIR,
    repoRoot: DEFAULT_REPO_ROOT,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--doctor') {
      opts.doctor = true;
    } else if (arg === '--out-dir') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --out-dir');
      opts.outDir = path.resolve(val);
    } else if (arg.startsWith('--out-dir=')) {
      opts.outDir = path.resolve(arg.slice('--out-dir='.length));
    } else if (arg === '--scenario') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --scenario');
      for (const part of val.split(',').map((s) => s.trim()).filter(Boolean)) {
        opts.scenarios.push(part);
      }
    } else if (arg.startsWith('--scenario=')) {
      const val = arg.slice('--scenario='.length);
      for (const part of val.split(',').map((s) => s.trim()).filter(Boolean)) {
        opts.scenarios.push(part);
      }
    } else if (arg === '--scenarios-dir') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --scenarios-dir');
      opts.scenariosDir = path.resolve(val);
    } else if (arg.startsWith('--scenarios-dir=')) {
      opts.scenariosDir = path.resolve(arg.slice('--scenarios-dir='.length));
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!opts.scenarios.length) {
    opts.scenarios.push('all');
  }

  return opts;
}

export async function discoverScenarios(scenariosDir = DEFAULT_SCENARIOS_DIR) {
  if (!fs.existsSync(scenariosDir)) return [];
  const entries = fs
    .readdirSync(scenariosDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.mjs'))
    .sort((a, b) => a.name.localeCompare(b.name));

  const loaded = [];
  for (const entry of entries) {
    const fullPath = path.join(scenariosDir, entry.name);
    const mod = await import(pathToFileURL(fullPath).href);
    const slug = typeof mod.name === 'string' && mod.name.trim()
      ? mod.name.trim()
      : entry.name.replace(/\.mjs$/, '');
    const title = typeof mod.title === 'string' && mod.title.trim()
      ? mod.title.trim()
      : slug;
    if (typeof mod.run !== 'function') {
      throw new Error(`Scenario module ${entry.name} must export async function run(...)`);
    }
    loaded.push({ name: slug, title, run: mod.run, filePath: fullPath });
  }

  loaded.sort((a, b) => a.name.localeCompare(b.name));
  return loaded;
}

function readGitStatusPorcelain(repoRoot) {
  if (!fs.existsSync(path.join(repoRoot, '.git'))) {
    return { ok: true, skipped: true, porcelain: '', error: null };
  }
  try {
    const stdout = execFileSync(
      'git',
      ['-C', repoRoot, '--no-optional-locks', 'status', '--porcelain'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return { ok: true, skipped: false, porcelain: stdout.trim(), error: null };
  } catch (err) {
    const detail = Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf8').trim() : String(err.message);
    return { ok: false, skipped: false, porcelain: '', error: detail };
  }
}

export function runDoctor({ repoRoot, outDir, gitBefore = null }) {
  const t0 = performance.now();
  const nodeVersion = process.version;
  const nodeMajor = Number(process.versions.node.split('.')[0]) || 0;
  const nodeMajorOk = nodeMajor >= 22;

  fs.mkdirSync(outDir, { recursive: true });
  const realRepo = fs.realpathSync(repoRoot);
  const realOut = fs.realpathSync(outDir);
  const outDirOutsideRepo = realOut !== realRepo && !realOut.startsWith(`${realRepo}${path.sep}`);

  const beforeStatus = gitBefore || readGitStatusPorcelain(repoRoot);
  const afterStatus = readGitStatusPorcelain(repoRoot);
  const repoGitStatusClean =
    beforeStatus.ok &&
    afterStatus.ok &&
    beforeStatus.porcelain === '' &&
    afterStatus.porcelain === '';

  let shareableBuildOk = false;
  let shareableError = null;
  let shareableDurationMs = 0;
  const shareableScript = path.join(repoRoot, 'dist', 'build_shareable.py');
  const shareTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawbot-doctor-share-'));
  const shareT0 = performance.now();
  try {
    if (!fs.existsSync(shareableScript)) {
      shareableBuildOk = true;
    } else {
      const res = spawnSync(
        'python3',
        ['-B', shareableScript, '--source', repoRoot, '--out', shareTmpDir],
        {
          encoding: 'utf8',
          timeout: 30_000,
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
        }
      );
      if (res.status === 0) {
        shareableBuildOk = true;
      } else {
        shareableError = `${res.stdout || ''}\n${res.stderr || ''}`.trim().slice(-600) || `exit ${res.status}`;
      }
    }
  } catch (err) {
    shareableError = String(err?.message || err);
  } finally {
    shareableDurationMs = Math.round((performance.now() - shareT0) * 100) / 100;
    fs.rmSync(shareTmpDir, { recursive: true, force: true });
  }

  const durationMs = Math.round((performance.now() - t0) * 100) / 100;
  const passed = nodeMajorOk && outDirOutsideRepo && repoGitStatusClean && shareableBuildOk;

  const report = {
    passed,
    checked_at: new Date().toISOString(),
    duration_ms: durationMs,
    node_version: nodeVersion,
    node_major: nodeMajor,
    node_major_ok: nodeMajorOk,
    repo_root: realRepo,
    out_dir: realOut,
    out_dir_outside_repo: outDirOutsideRepo,
    isolated_tmpdir: outDirOutsideRepo,
    repo_git_status_clean: repoGitStatusClean,
    live_bots_untouched: repoGitStatusClean,
    git_status_porcelain: afterStatus.porcelain || beforeStatus.porcelain || '',
    git_error: afterStatus.error || beforeStatus.error || null,
    shareable_build_ok: shareableBuildOk,
    shareable_duration_ms: shareableDurationMs,
    shareable_error: shareableError,
  };

  fs.writeFileSync(path.join(outDir, 'doctor.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return report;
}

function normalizeAssertions(rawAssertions) {
  if (!Array.isArray(rawAssertions)) return [];
  return rawAssertions.map((a, idx) => ({
    name: typeof a?.name === 'string' && a.name.trim() ? a.name.trim() : `assertion_${idx + 1}`,
    ok: Boolean(a?.ok),
    actual: a?.actual === undefined ? null : a.actual,
    expected: a?.expected === undefined ? null : a.expected,
  }));
}

export async function runVerifyClawbot({
  outDir = null,
  scenarios = ['all'],
  doctor = false,
  scenariosDir = DEFAULT_SCENARIOS_DIR,
  repoRoot = DEFAULT_REPO_ROOT,
  quiet = false,
} = {}) {
  const totalT0 = performance.now();
  const resolvedOutDir = outDir
    ? path.resolve(outDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'clawbot-verify-'));
  fs.mkdirSync(resolvedOutDir, { recursive: true });

  const gitBefore = doctor ? readGitStatusPorcelain(repoRoot) : null;
  const discovered = await discoverScenarios(scenariosDir);
  const byName = new Map(discovered.map((s) => [s.name, s]));

  const runAll = scenarios.includes('all');
  const selected = [];
  const unknownSlugs = [];

  if (runAll) {
    selected.push(...discovered);
  } else {
    const seen = new Set();
    for (const slug of scenarios) {
      if (seen.has(slug)) continue;
      seen.add(slug);
      const hit = byName.get(slug);
      if (!hit) unknownSlugs.push(slug);
      else selected.push(hit);
    }
  }

  const scenarioReports = [];

  for (const slug of unknownSlugs) {
    const missingReport = {
      scenario: slug,
      title: slug,
      passed: false,
      duration_ms: 0,
      assertions: [],
      artifacts: {},
      error: `Unknown scenario "${slug}". Available: ${discovered.map((d) => d.name).join(', ') || '(none)'}`,
    };
    scenarioReports.push(missingReport);
    fs.writeFileSync(
      path.join(resolvedOutDir, `${slug}.json`),
      `${JSON.stringify(missingReport, null, 2)}\n`,
      'utf8'
    );
    if (!quiet) {
      process.stderr.write(`[FAIL] ${slug}: ${missingReport.error}\n`);
    }
  }

  for (const sc of selected) {
    const sandboxes = [];
    const trackedCreateSandboxEnv = (opts) => {
      const sb = baseCreateSandboxEnv(opts);
      sandboxes.push(sb);
      return sb;
    };

    const t0 = performance.now();
    let assertions = [];
    let artifacts = {};
    let error = null;

    try {
      const res = await sc.run({
        repoRoot,
        outDir: resolvedOutDir,
        createSandboxEnv: trackedCreateSandboxEnv,
      });
      assertions = normalizeAssertions(res?.assertions);
      artifacts = res?.artifacts && typeof res.artifacts === 'object' ? res.artifacts : {};
      if (assertions.length === 0) {
        error = 'Scenario returned zero assertions';
      }
    } catch (err) {
      error = String(err?.stack || err?.message || err);
    } finally {
      for (const sb of sandboxes) {
        try {
          await sb.cleanup();
        } catch {}
      }
    }

    const durationMs = Math.round((performance.now() - t0) * 100) / 100;
    const passed = error === null && assertions.length > 0 && assertions.every((a) => a.ok === true);

    const report = {
      scenario: sc.name,
      title: sc.title,
      passed,
      duration_ms: durationMs,
      assertions,
      artifacts,
      error,
    };

    scenarioReports.push(report);
    fs.writeFileSync(
      path.join(resolvedOutDir, `${sc.name}.json`),
      `${JSON.stringify(report, null, 2)}\n`,
      'utf8'
    );

    if (!quiet) {
      const okCount = assertions.filter((a) => a.ok).length;
      const rssNote = Number.isFinite(artifacts?.vm_rss_mb) ? ` rss=${artifacts.vm_rss_mb}MiB` : '';
      const statusTag = passed ? 'PASS' : 'FAIL';
      const stream = passed ? process.stdout : process.stderr;
      stream.write(`[${statusTag}] ${sc.name} (${durationMs}ms, ${okCount}/${assertions.length} assertions${rssNote})\n`);
      if (!passed) {
        for (const failedAssertion of assertions.filter((a) => !a.ok)) {
          process.stderr.write(
            `  - assertion failed: ${failedAssertion.name} (actual=${JSON.stringify(failedAssertion.actual)}, expected=${JSON.stringify(failedAssertion.expected)})\n`
          );
        }
        if (error) {
          process.stderr.write(`  - error: ${error}\n`);
        }
      }
    }
  }

  let doctorReport = null;
  if (doctor) {
    doctorReport = runDoctor({ repoRoot, outDir: resolvedOutDir, gitBefore });
    if (!quiet) {
      const tag = doctorReport.passed ? 'PASS' : 'FAIL';
      const stream = doctorReport.passed ? process.stdout : process.stderr;
      stream.write(
        `[DOCTOR] ${tag} (${doctorReport.duration_ms}ms) node=${doctorReport.node_version} outside_repo=${doctorReport.out_dir_outside_repo} git_clean=${doctorReport.repo_git_status_clean} shareable=${doctorReport.shareable_build_ok}\n`
      );
    }
  }

  const passedCount = scenarioReports.filter((r) => r.passed).length;
  const failedCount = scenarioReports.length - passedCount;
  const totalDurationMs = Math.round((performance.now() - totalT0) * 100) / 100;
  const overallPassed =
    scenarioReports.length > 0 &&
    failedCount === 0 &&
    (!doctorReport || doctorReport.passed === true);

  const summary = {
    passed: overallPassed,
    passed_count: passedCount,
    failed_count: failedCount,
    total_duration_ms: totalDurationMs,
    doctor_passed: doctorReport ? doctorReport.passed : null,
    out_dir: resolvedOutDir,
    scenarios: scenarioReports.map((r) => ({
      scenario: r.scenario,
      title: r.title,
      passed: r.passed,
      duration_ms: r.duration_ms,
      assertion_count: r.assertions.length,
      failed_assertions: r.assertions.filter((a) => !a.ok).map((a) => a.name),
      artifacts: r.artifacts,
      error: r.error,
    })),
  };

  fs.writeFileSync(
    path.join(resolvedOutDir, 'summary.json'),
    `${JSON.stringify(summary, null, 2)}\n`,
    'utf8'
  );

  if (!quiet) {
    const stream = overallPassed ? process.stdout : process.stderr;
    stream.write(
      `Summary: ${overallPassed ? 'PASS' : 'FAIL'} (${passedCount} passed, ${failedCount} failed, ${totalDurationMs}ms) -> ${path.join(resolvedOutDir, 'summary.json')}\n`
    );
  }

  return { summary, doctor: doctorReport, reports: scenarioReports, outDir: resolvedOutDir };
}

function printUsage() {
  process.stdout.write(
    [
      'Usage: node scripts/verify_clawbot.mjs [options]',
      '',
      'Options:',
      '  --out-dir <dir>         Directory for JSON evidence artifacts (defaults to os.tmpdir())',
      '  --scenario <slug|all>   Comma-separated or repeatable scenario slugs (default: all)',
      '  --doctor                Verify Node >= 22, outDir outside repo, clean git tree, and shareable build',
      '  --scenarios-dir <dir>   Override scenario plugin directory (for isolated negative-control tests)',
      '',
    ].join('\n')
  );
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  try {
    const opts = parseVerifyArgs(process.argv.slice(2));
    if (opts.help) {
      printUsage();
      process.exit(0);
    }
    const { summary } = await runVerifyClawbot(opts);
    process.exit(summary.passed ? 0 : 1);
  } catch (err) {
    process.stderr.write(`verify_clawbot error: ${err?.message || err}\n`);
    process.exit(1);
  }
}
