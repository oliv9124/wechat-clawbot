#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  CREDENTIAL_SPECS,
  addBot,
  enforceBotConfigPermissions,
  getStatus,
  listAuth,
  logoutAuth,
  resolveAdminPaths,
  runDoctor,
  setBotBrains,
  syncAuth,
} from '../core/auth_admin.js';

function printUsage(stream = process.stdout) {
  const brainChoices = `${Object.keys(CREDENTIAL_SPECS).join('|')}|all`;
  stream.write(
    [
      'Usage: clawbot <command> [options]',
      '',
      'Commands:',
      '  bot add <name> [--port <n>] [--role admin|user] [--default-brain <id>] [--allow-brains <csv>] [--json]',
      '  bot brains <name> [--enable <csv>] [--disable <csv>] [--set <csv>] [--default <id>] [--json]',
      '  status [--json]',
      '  doctor [--json]',
      '  auth list [--json]',
      `  auth sync [--brain ${brainChoices}] [--bot <name>|--all] [--from <dir>] [--json]`,
      `  auth logout [--brain ${brainChoices}] [--bot <name>|--all] [--include-root] [--json]`,
      '  login [bot]',
      '  start [bot]',
      '',
    ].join('\n'),
  );
}

function parseFlags(argv) {
  const positionals = [];
  const flags = {};
  const booleanFlags = new Set(['json', 'all', 'include-root', 'help', 'h']);
  const valueFlags = new Set([
    'port',
    'role',
    'default-brain',
    'allow-brains',
    'enable',
    'disable',
    'set',
    'default',
    'brain',
    'bot',
    'from',
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('-')) {
      positionals.push(token);
      continue;
    }
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      throw new Error(`Unknown option: ${token}`);
    }
    const eqIdx = token.indexOf('=');
    const key = eqIdx > 0 ? token.slice(2, eqIdx) : token.slice(2);
    if (booleanFlags.has(key)) {
      flags[key] = eqIdx > 0 ? token.slice(eqIdx + 1) !== 'false' : true;
      continue;
    }
    if (valueFlags.has(key)) {
      const val = eqIdx > 0 ? token.slice(eqIdx + 1) : argv[++i];
      if (val === undefined) {
        throw new Error(`Option --${key} requires a value`);
      }
      flags[key] = val;
      continue;
    }
    throw new Error(`Unknown option: ${token}`);
  }
  return { positionals, flags };
}

function formatLimits(sliceLimits) {
  if (!sliceLimits) return 'unbounded';
  const parts = [];
  if (sliceLimits.memory) parts.push(`mem=${sliceLimits.memory}`);
  if (sliceLimits.cpu) parts.push(`cpu=${sliceLimits.cpu}`);
  if (sliceLimits.tasks) parts.push(`tasks=${sliceLimits.tasks}`);
  return parts.length > 0 ? parts.join(',') : 'unbounded';
}

function resolveSingleBotTarget(paths, explicitBot) {
  if (explicitBot) return explicitBot;
  const status = getStatus(paths);
  if (status.bots.length === 1) return status.bots[0].name;
  if (status.bots.length === 0) {
    throw new Error('No configured bots found. Run "clawbot bot add <name>" first.');
  }
  throw new Error(`Multiple bots exist (${status.bots.map((b) => b.name).join(', ')}). Specify a bot name.`);
}

function runBotCommand(args) {
  const { positionals, flags } = parseFlags(args);
  const sub = positionals[0];

  if (sub === 'add' && positionals[1]) {
    const result = addBot({
      name: positionals[1],
      port: flags.port,
      role: flags.role,
      defaultBrain: flags['default-brain'],
      allowBrains: flags['allow-brains'],
    });

    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }

    const ownerTag = result.isOwnerBot ? ' (owner_bot)' : '';
    process.stdout.write(
      [
        `${result.created ? 'Created' : 'Updated'} bots/${result.name} (port=${result.port}, role=${result.role}${ownerTag}, config=${result.configMode})`,
        `  default_brain=${result.defaultBrain}  allowed_brains=${result.allowedBrains.join(',')}`,
        `  Next: clawbot login ${result.name} && clawbot start ${result.name}`,
      ].join('\n') + '\n',
    );
    return 0;
  }

  if (sub === 'brains' && positionals[1]) {
    const result = setBotBrains({
      name: positionals[1],
      enable: flags.enable,
      disable: flags.disable,
      set: flags.set,
      defaultBrain: flags.default,
    });

    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }

    process.stdout.write(
      [
        `Updated brains for bots/${result.name} (role=${result.role}, config=${result.configMode})`,
        `  default_brain=${result.defaultBrain}  allowed_brains=${result.allowedBrains.join(',')}`,
      ].join('\n') + '\n',
    );
    return 0;
  }

  throw new Error(
    'Usage: clawbot bot <add|brains> <name> [options]',
  );
}

function runStatusCommand(args) {
  const { flags } = parseFlags(args);
  const status = getStatus();
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return 0;
  }

  process.stdout.write(`owner_bot: ${status.ownerBot || 'NONE'} (${status.alertConfigPath})\n`);
  if (status.bots.length === 0) {
    process.stdout.write('bots: NONE\n');
    return 0;
  }
  for (const bot of status.bots) {
    const roleTag = bot.isOwnerBot ? `${bot.role}(owner_bot)` : bot.role;
    process.stdout.write(
      `${bot.name}\tport=${bot.port}\trole=${roleTag}\tisolation=${bot.isolationMode}\tlimits=${formatLimits(bot.sliceLimits)}\tdefault=${bot.defaultBrain}\tallowed=${bot.allowedBrains.join(',')}\tconfig=${bot.configMode}\n`,
    );
  }
  return 0;
}

function runDoctorCommand(args) {
  const { flags } = parseFlags(args);
  const report = runDoctor();
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }

  for (const check of report.checks) {
    const badge = check.status.toUpperCase();
    process.stdout.write(`[${badge}] ${check.id}: ${check.summary}\n`);
  }
  process.stdout.write(`Verdict: ${report.ok ? 'HEALTHY' : 'FAILED'}\n`);
  return report.ok ? 0 : 1;
}

function formatSlotSummary(brainId, slot) {
  if (!slot?.present) {
    return slot?.linkState === 'broken-link' ? `${brainId}=BROKEN_LINK` : `${brainId}=NONE`;
  }
  return `${brainId}=PRESENT(link=${slot.linkState},mode=${slot.modeOctal},size=${slot.size},sha256=${slot.fingerprint})`;
}

function runAuthCommand(args) {
  const { positionals, flags } = parseFlags(args);
  const sub = positionals[0];

  if (sub === 'list') {
    const report = listAuth();
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return 0;
    }
    const sharedParts = Object.keys(CREDENTIAL_SPECS).map((brainId) =>
      formatSlotSummary(brainId, report.sharedStore.slots[brainId]?.primary),
    );
    process.stdout.write(`shared-store\t${report.sharedStore.path}\t${sharedParts.join('\t')}\n`);
    if (report.homes.length === 0) {
      process.stdout.write('No credential homes discovered.\n');
      return 0;
    }
    for (const home of report.homes) {
      const label = home.bot ? `${home.kind}:${home.bot}` : home.kind;
      const slotParts = Object.keys(CREDENTIAL_SPECS).map((brainId) =>
        formatSlotSummary(brainId, home.slots[brainId]?.primary),
      );
      process.stdout.write(`${label}\t${home.path}\t${slotParts.join('\t')}\n`);
    }
    return 0;
  }

  if (sub === 'sync') {
    const result = syncAuth({
      brain: flags.brain || 'agy',
      bot: flags.bot,
      all: Boolean(flags.all),
      fromHome: flags.from,
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    for (const item of result.synced) {
      process.stdout.write(`Synced ${item.brain} -> ${item.bot} (${item.home})\n`);
    }
    for (const item of result.skipped) {
      process.stdout.write(`Skipped ${item.brain} -> ${item.bot} (${item.reason})\n`);
    }
    return 0;
  }

  if (sub === 'logout') {
    const result = logoutAuth({
      brain: flags.brain || 'agy',
      bot: flags.bot,
      all: Boolean(flags.all),
      includeRoot: Boolean(flags['include-root']),
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(
      `Removed ${result.removedFiles.length} credential file(s); ${result.alreadyAbsent.length} already absent.\n`,
    );
    for (const filePath of result.removedFiles) {
      process.stdout.write(`  removed: ${filePath}\n`);
    }
    if (result.lingeringProcesses.length > 0) {
      process.stdout.write(`Warning: ${result.lingeringProcesses.length} lingering process(es) still running:\n`);
      for (const proc of result.lingeringProcesses) {
        process.stdout.write(`  pid=${proc.pid} cmd=${proc.command} matcher=${proc.matcher}\n`);
      }
    }
    return 0;
  }

  throw new Error('Usage: clawbot auth <list|sync|logout> [options]');
}

function runLoginCommand(args) {
  const { positionals } = parseFlags(args);
  const paths = resolveAdminPaths();
  const botName = resolveSingleBotTarget(paths, positionals[0]);
  const botDir = path.join(paths.botsDir, botName);
  const configPath = path.join(botDir, 'config.json');
  if (!fs.existsSync(configPath)) {
    throw new Error(`Bot "${botName}" is not configured yet. Run "clawbot bot add ${botName}" first.`);
  }

  const loginScript = path.join(paths.repoDir, 'core', 'login.js');
  const child = spawnSync(process.execPath, [loginScript], {
    cwd: botDir,
    stdio: 'inherit',
  });
  if (child.status === 0 && fs.existsSync(configPath)) {
    const status = getStatus(paths);
    const botMeta = status.bots.find((b) => b.name === botName);
    if (botMeta) {
      enforceBotConfigPermissions({
        botDir,
        configPath,
        name: botName,
        role: botMeta.role,
        uid: paths.uid,
        userLookup: paths.userLookup,
      });
    }
  }
  return child.status ?? 1;
}

function runStartCommand(args) {
  const { positionals } = parseFlags(args);
  const paths = resolveAdminPaths();
  const botName = resolveSingleBotTarget(paths, positionals[0]);
  const botDir = path.join(paths.botsDir, botName);
  const configPath = path.join(botDir, 'config.json');
  if (!fs.existsSync(configPath)) {
    throw new Error(`Bot "${botName}" is not configured yet. Run "clawbot bot add ${botName}" first.`);
  }

  const wantedUnit = path.join(paths.systemdDir, 'multi-user.target.wants', `clawbot-routine@${botName}.service`);
  if (paths.uid === 0 && fs.existsSync(wantedUnit)) {
    const units = ['routine', 'forwarder', 'scheduler'].map((r) => `clawbot-${r}@${botName}`);
    const child = spawnSync('systemctl', ['restart', ...units], { stdio: 'inherit' });
    return child.status ?? 1;
  }

  const startScript = path.join(botDir, 'start.sh');
  const child = spawnSync('bash', [startScript], {
    cwd: botDir,
    stdio: 'inherit',
  });
  return child.status ?? 1;
}

function main(argv) {
  if (argv.length === 0 || argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') {
    printUsage(process.stdout);
    return 0;
  }

  const [cmd, ...rest] = argv;
  if (rest.includes('--help') || rest.includes('-h')) {
    printUsage(process.stdout);
    return 0;
  }

  switch (cmd) {
    case 'bot':
      return runBotCommand(rest);
    case 'status':
      return runStatusCommand(rest);
    case 'doctor':
      return runDoctorCommand(rest);
    case 'auth':
      return runAuthCommand(rest);
    case 'login':
      return runLoginCommand(rest);
    case 'start':
      return runStartCommand(rest);
    default:
      printUsage(process.stderr);
      throw new Error(`Unknown command: ${cmd}`);
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exitCode = 1;
}
