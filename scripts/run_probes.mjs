#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  VALID_PROBE_MODES,
  buildBadControlOverlay,
  loadOverlaysFromDir,
  loadProbeCases,
  runContrastiveProbes,
} from '../core/probe_runner.js';

export function parseRunProbesArgs(argv = process.argv.slice(2)) {
  const opts = {
    botDir: null,
    overlayDir: null,
    casesPath: null,
    mode: 'full',
    outPath: null,
    seedBadControl: false,
    brainId: undefined,
    changedTags: [],
    maxLlmProbes: 5,
    perProbeTimeoutMs: 90_000,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--seed-bad-control') {
      opts.seedBadControl = true;
    } else if (arg === '--bot-dir') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --bot-dir');
      opts.botDir = path.resolve(val);
    } else if (arg.startsWith('--bot-dir=')) {
      opts.botDir = path.resolve(arg.slice('--bot-dir='.length));
    } else if (arg === '--overlay-dir') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --overlay-dir');
      opts.overlayDir = path.resolve(val);
    } else if (arg.startsWith('--overlay-dir=')) {
      opts.overlayDir = path.resolve(arg.slice('--overlay-dir='.length));
    } else if (arg === '--cases') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --cases');
      opts.casesPath = path.resolve(val);
    } else if (arg.startsWith('--cases=')) {
      opts.casesPath = path.resolve(arg.slice('--cases='.length));
    } else if (arg === '--mode') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --mode');
      opts.mode = val.trim().toLowerCase();
    } else if (arg.startsWith('--mode=')) {
      opts.mode = arg.slice('--mode='.length).trim().toLowerCase();
    } else if (arg === '--out') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --out');
      opts.outPath = path.resolve(val);
    } else if (arg.startsWith('--out=')) {
      opts.outPath = path.resolve(arg.slice('--out='.length));
    } else if (arg === '--brain') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --brain');
      opts.brainId = val.trim().toLowerCase();
    } else if (arg.startsWith('--brain=')) {
      opts.brainId = arg.slice('--brain='.length).trim().toLowerCase();
    } else if (arg === '--changed-tags') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --changed-tags');
      opts.changedTags.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith('--changed-tags=')) {
      const val = arg.slice('--changed-tags='.length);
      opts.changedTags.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg === '--max-llm-probes') {
      const val = Number(argv[++i]);
      if (!Number.isFinite(val) || val < 0) throw new Error('Invalid --max-llm-probes');
      opts.maxLlmProbes = Math.floor(val);
    } else if (arg.startsWith('--max-llm-probes=')) {
      const val = Number(arg.slice('--max-llm-probes='.length));
      if (!Number.isFinite(val) || val < 0) throw new Error('Invalid --max-llm-probes');
      opts.maxLlmProbes = Math.floor(val);
    } else if (arg === '--timeout-ms') {
      const val = Number(argv[++i]);
      if (!Number.isFinite(val) || val <= 0) throw new Error('Invalid --timeout-ms');
      opts.perProbeTimeoutMs = Math.floor(val);
    } else if (arg.startsWith('--timeout-ms=')) {
      const val = Number(arg.slice('--timeout-ms='.length));
      if (!Number.isFinite(val) || val <= 0) throw new Error('Invalid --timeout-ms');
      opts.perProbeTimeoutMs = Math.floor(val);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!opts.help) {
    if (!opts.botDir) {
      throw new Error('Missing required flag --bot-dir <dir>');
    }
    if (!VALID_PROBE_MODES.includes(opts.mode)) {
      throw new Error(`Invalid --mode "${opts.mode}". Expected routing or full`);
    }
  }

  return opts;
}

export function printRunProbesUsage() {
  process.stdout.write(
    [
      'Usage: node scripts/run_probes.mjs --bot-dir <dir> [options]',
      '',
      'Options:',
      '  --bot-dir <dir>          Target bot instance directory (staged read-only in os.tmpdir())',
      '  --overlay-dir <dir>      Directory of candidate overlay files (.agents/rules/*.md, topics.json, etc.)',
      '  --cases <json>           Path to probe cases JSON (defaults to <bot-dir>/data/probes/golden.json)',
      '  --mode <routing|full>    routing (0 LLM tokens) or full (routing + sequential sandbox_turn)',
      '  --out <json>             Write full contrastive evaluation report JSON to path',
      '  --seed-bad-control       Inject intentional regression overlay and exit non-zero when caught',
      '  --brain <id>             Override brain adapter id (agy, codex, claude, gemini)',
      '  --changed-tags <csv>     Comma-separated changed tags for targeted Tier-2 probe selection',
      '  --max-llm-probes <n>     Max Tier-2 contrastive probes (default: 5)',
      '  --timeout-ms <ms>        Per-probe child timeout in milliseconds (default: 90000)',
      '',
    ].join('\n')
  );
}

export async function runProbesCli(opts, { env = process.env } = {}) {
  const cases = loadProbeCases(opts.casesPath, { botRoot: opts.botDir });
  if (cases.length === 0) {
    throw new Error('No probe cases found to evaluate');
  }

  let candidateOverlays = opts.overlayDir ? loadOverlaysFromDir(opts.overlayDir) : {};
  if (opts.seedBadControl) {
    const badOverlays = buildBadControlOverlay({
      botRoot: opts.botDir,
      cases,
    });
    candidateOverlays = {
      ...candidateOverlays,
      ...badOverlays,
    };
  }

  const report = await runContrastiveProbes({
    botRoot: opts.botDir,
    candidateOverlays,
    cases,
    changedTags: opts.changedTags,
    mode: opts.mode,
    brainId: opts.brainId,
    maxLlmProbes: opts.maxLlmProbes,
    perProbeTimeoutMs: opts.perProbeTimeoutMs,
    env,
  });

  const enrichedReport = {
    ...report,
    seed_bad_control: Boolean(opts.seedBadControl),
  };

  if (opts.outPath) {
    fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
    fs.writeFileSync(opts.outPath, `${JSON.stringify(enrichedReport, null, 2)}\n`, 'utf8');
  }

  if (opts.seedBadControl) {
    const caught = enrichedReport.passed === false && enrichedReport.regression_count >= 1;
    return {
      report: enrichedReport,
      exitCode: caught ? 1 : 2,
      badControlCaught: caught,
    };
  }

  return {
    report: enrichedReport,
    exitCode: enrichedReport.passed ? 0 : 1,
    badControlCaught: null,
  };
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  try {
    const opts = parseRunProbesArgs(process.argv.slice(2));
    if (opts.help) {
      printRunProbesUsage();
      process.exit(0);
    }
    const { report, exitCode, badControlCaught } = await runProbesCli(opts);
    const finalExitCode = !report.passed && exitCode === 0 ? 1 : exitCode;
    process.stdout.write(
      `${JSON.stringify({
        passed: report.passed,
        mode: report.mode,
        brain: report.brain,
        improved_count: report.improved_count,
        regression_count: report.regression_count,
        execution_error_count: report.execution_error_count ?? 0,
        deferred_reason: report.deferred_reason,
        max_active_children: report.concurrency.max_active_children,
        total_ms: report.timing.total_ms,
        peak_rss_mb: report.peak_rss_mb,
        incremental_rss_mb: report.incremental_rss_mb,
        seed_bad_control: report.seed_bad_control,
        bad_control_caught: badControlCaught,
        out: opts.outPath || null,
      })}\n`
    );
    if (opts.seedBadControl && !badControlCaught) {
      process.stderr.write('ERROR: --seed-bad-control failed to trigger at least 1 regression!\n');
    }
    process.exit(finalExitCode);
  } catch (err) {
    process.stderr.write(`run_probes error: ${err?.message || err}\n`);
    process.exit(1);
  }
}
