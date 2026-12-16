import { execFile, spawn } from 'node:child_process';

const failWhy = (error) => (error?.killed ? '超时了' : error ? `出错了（退出码 ${error.code ?? '?'}）` : '没给结果');

export function parseAgyUsage(stdout) {
  const rows = [];
  for (const line of String(stdout || '').split('\n')) {
    const p = line.split('\t').map((s) => s.trim());
    if (p.length < 4) continue;
    const m = p[1].match(/^(Weekly|Five Hour) Limit Remaining$/i);
    const pct = Number(String(p[2]).replace('%', ''));
    if (!m || !p[0] || !Number.isFinite(pct)) continue;
    const t = Date.parse(p[3]);
    rows.push({ group: p[0], window: /^weekly$/i.test(m[1]) ? 'week' : '5h', remaining: Math.round(pct), resetsAt: Number.isFinite(t) && t > 86_400_000 ? t : null });
  }
  return rows;
}

export function readAgyUsage({ exe = 'agy', cwd, env = process.env, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    const child = execFile(exe, ['-p', '/usage'], { cwd, env, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      const rows = parseAgyUsage(stdout);
      resolve(rows.length ? { ok: true, rows } : { ok: false, rows: [], why: failWhy(error) });
    });
    child.stdin?.end();
  });
}

export function readCodexLimits({ exe = 'codex', cwd, env = process.env, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    let done = false;
    let buf = '';
    let child;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child?.kill('SIGTERM'); } catch {}
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, why: '超时了' }), timeoutMs);
    const win = (x) => (x && Number.isFinite(Number(x.usedPercent))
      ? { usedPercent: Math.round(Number(x.usedPercent)), windowMins: Number(x.windowDurationMins) || null, resetsAt: Number(x.resetsAt) || null }
      : null);
    try {
      child = spawn(exe, ['app-server'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (e) {
      return finish({ ok: false, why: `启动不了（${e.code || e.message}）` });
    }
    child.on('error', (e) => finish({ ok: false, why: `启动不了（${e.code || e.message}）` }));
    child.on('close', (code) => finish({ ok: false, why: `提前退出了（退出码 ${code}）` }));
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m?.id === 1 && m.error) return finish({ ok: false, why: '握手出错' });
        if (m?.id !== 2) continue;
        if (m.error) return finish({ ok: false, why: String(m.error.message || '出错了').slice(0, 80) });
        const rl = m.result?.rateLimits || {};
        const primary = win(rl.primary);
        const secondary = win(rl.secondary);
        return finish(primary || secondary ? { ok: true, primary, secondary } : { ok: false, why: '没给额度数字' });
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.write([
      { id: 1, method: 'initialize', params: { clientInfo: { name: 'clawbot', version: '1' } } },
      { method: 'initialized' },
      { id: 2, method: 'account/rateLimits/read' },
    ].map((x) => JSON.stringify(x)).join('\n') + '\n');
  });
}

export function parseAgyQuotaError(text, now = Date.now()) {
  const s = String(text || '');
  if (!/RESOURCE_EXHAUSTED|Individual quota reached|quota reached/i.test(s)) return null;
  const m = s.match(/Resets in\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i);
  const ms = m ? ((Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0)) * 1000 : 0;
  return { resetsAt: ms > 0 ? now + ms : null };
}

const GROUP_NAMES = { 'gemini models': 'Gemini', 'claude and gpt models': 'Claude 和 GPT 系列' };
const pctLeft = (left, when, verb) => `${left <= 0 ? '已经用完' : `还剩 ${left}%`}${when ? `（${when} ${verb}）` : ''}`;

export function quotaReportText({
  agy = null,
  agyEnabled = true,
  codex = null,
  codexEnabled = false,
  codexRecorded = '',
  claude = null,
  claudeEnabled = false,
  gemini = null,
  geminiEnabled = false,
  agyHit = null,
  defaultBrain = 'agy',
  mode = 'agy',
  when = () => '',
  now = Date.now(),
} = {}) {
  const sec = (ms) => (ms ? ms / 1000 : 0);
  const lines = ['额度（刚查的，查额度本身不花额度）：'];

  if (agyEnabled) {
    lines.push(defaultBrain === 'agy' ? '【默认大脑 Antigravity】' : '【Antigravity】');
    if (agy?.ok) {
      const groups = [...new Set(agy.rows.map((r) => r.group))];
      for (const g of groups) {
        const five = agy.rows.find((r) => r.group === g && r.window === '5h');
        const week = agy.rows.find((r) => r.group === g && r.window === 'week');
        const name = GROUP_NAMES[g.toLowerCase()] || g;
        const unused = [five, week].every((r) => !r || (r.remaining >= 100 && !r.resetsAt));
        if (unused) {
          lines.push(`· ${name}：没用过，都还剩 100%`);
          continue;
        }
        const parts = [];
        if (five) parts.push(`5 小时内${pctLeft(five.remaining, when(sec(five.resetsAt)), '恢复')}`);
        if (week) parts.push(`本周${pctLeft(week.remaining, when(sec(week.resetsAt)), '重置')}`);
        lines.push(`· ${name}：${parts.join('；')}`);
      }
    } else {
      lines.push(`· 这会儿查不到（agy ${agy?.why || '没给结果'}）`);
      if (agyHit?.resets_at && agyHit.resets_at > now) lines.push(`· ${when(sec(agyHit.hit_at))} 用完过一次，大约 ${when(sec(agyHit.resets_at))} 恢复`);
    }
  }

  if (codexEnabled) {
    const codexHeader = defaultBrain === 'codex' ? '【默认大脑 GPT】' : '【GPT】';
    if (codex?.ok) {
      const parts = [];
      if (codex.primary) parts.push(`5 小时内${pctLeft(100 - codex.primary.usedPercent, when(codex.primary.resetsAt), '恢复')}`);
      if (codex.secondary) parts.push(`本周${pctLeft(100 - codex.secondary.usedPercent, when(codex.secondary.resetsAt), '重置')}`);
      lines.push(`${codexHeader}${parts.join('；')}`);
    } else {
      lines.push(`${codexHeader}实时查不到（${codex?.why || '没给结果'}）`);
      if (codexRecorded) lines.push(codexRecorded);
    }
  }

  if (claudeEnabled) {
    const claudeHeader = defaultBrain === 'claude' ? '【默认大脑 Claude】' : '【Claude】';
    if (claude?.hit_at && (!claude.resets_at || claude.resets_at > now) && (now - claude.hit_at < 86_400_000)) {
      const hitWhen = when(sec(claude.hit_at));
      const resetPart = claude.resets_at && claude.resets_at > now ? `，大约 ${when(sec(claude.resets_at))} 恢复` : '';
      lines.push(`${claudeHeader}${hitWhen ? `${hitWhen} ` : ''}触发过用量限制${resetPart}${claude.detail ? `（${claude.detail}）` : ''}`);
    } else if (claude && claude.available === false) {
      lines.push(`${claudeHeader}这会儿不可用（${claude.why || '未安装 claude 命令'}）`);
    } else {
      lines.push(`${claudeHeader}已开启（按账号订阅或 API 额度计费，当前无受限记录）`);
    }
  }

  if (geminiEnabled) {
    const geminiHeader = defaultBrain === 'gemini' ? '【默认大脑 Gemini】' : '【Gemini】';
    if (gemini?.hit_at && (!gemini.resets_at || gemini.resets_at > now) && (now - gemini.hit_at < 86_400_000)) {
      const hitWhen = when(sec(gemini.hit_at));
      const resetPart = gemini.resets_at && gemini.resets_at > now ? `，大约 ${when(sec(gemini.resets_at))} 恢复` : '';
      lines.push(`${geminiHeader}${hitWhen ? `${hitWhen} ` : ''}触发过用量限制${resetPart}${gemini.detail ? `（${gemini.detail}）` : ''}`);
    } else if (gemini && gemini.available === false) {
      lines.push(`${geminiHeader}这会儿不可用（${gemini.why || '未安装 gemini 命令'}）`);
    } else {
      lines.push(`${geminiHeader}已开启（按账号订阅或 API 额度计费，当前无受限记录）`);
    }
  }

  const normalizedMode = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  if (codexEnabled && normalizedMode === 'codex' && defaultBrain !== 'codex') {
    lines.push('现在用的是 GPT。');
  } else if (claudeEnabled && normalizedMode === 'claude' && defaultBrain !== 'claude') {
    lines.push('现在用的是 Claude。');
  } else if (geminiEnabled && normalizedMode === 'gemini' && defaultBrain !== 'gemini') {
    lines.push('现在用的是 Gemini。');
  } else if (agyEnabled && normalizedMode === 'agy' && defaultBrain !== 'agy') {
    lines.push('现在用的是 Antigravity。');
  } else {
    lines.push('现在用的是默认大脑。');
  }

  return lines.join('\n');
}
