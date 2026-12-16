#!/usr/bin/python3 -I
from datetime import datetime, timezone, timedelta
import grp
import json
import os
import pwd
import re
import secrets
import shutil
import stat
import subprocess
import sys
import time

MAX_TOKEN_BYTES = 1048576
AGY_TOKEN_NAMES = ('antigravity-oauth-token-unified', 'antigravity-oauth-token')
AGY_WRITABLE_COMPANIONS = ('antigravity-oauth-token-unified-session',)
OTHER_SHARED_PRIMARY = (
    ('claude', '.credentials.json'),
    ('gemini', 'oauth_creds.json'),
)
ISO_TS_RE = re.compile(
    r'^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$'
)


def parse_iso_utc(value):
    if not isinstance(value, str):
        return None
    m = ISO_TS_RE.match(value.strip())
    if not m:
        return None
    year, month, day, hour, minute, second, frac, tz_str = m.groups()
    micro = int((frac or '0')[:6].ljust(6, '0'))
    if tz_str == 'Z':
        tz = timezone.utc
    else:
        sign = 1 if tz_str[0] == '+' else -1
        tz_h, tz_m = int(tz_str[1:3]), int(tz_str[4:6])
        tz = timezone(timedelta(hours=sign * tz_h, minutes=sign * tz_m))
    try:
        dt = datetime(int(year), int(month), int(day), int(hour), int(minute), int(second), micro, tzinfo=tz)
    except ValueError:
        return None
    return dt.timestamp()


def resolve_config(env=None):
    env = os.environ if env is None else env
    default_repo = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
    repo_dir = os.path.abspath(env.get('CLAWBOT_REPO_DIR') or default_repo)
    root_home = os.path.abspath(env.get('CLAWBOT_ROOT_HOME') or '/root')
    homebase = os.path.abspath(env.get('CLAWBOT_HOMEBASE') or '/var/lib/clawbot/home')
    system_home = os.path.abspath(env.get('CLAWBOT_SYSTEM_HOME') or '/home')
    shared_auth = os.path.abspath(env.get('CLAWBOT_SHARED_AUTH_DIR') or '/var/lib/clawbot/auth')
    auth_group = (env.get('CLAWBOT_AUTH_GROUP') or 'clawbot-auth').strip() or 'clawbot-auth'
    node_bin = env.get('CLAWBOT_NODE_BIN') or shutil.which('node') or '/usr/bin/node'
    raw_brains = env.get('CLAWBOT_AUTH_SYNC_BRAINS') or 'agy,codex,claude,gemini'
    brains = tuple(b.strip().lower() for b in raw_brains.split(',') if b.strip())
    raw_subdirs = env.get('CLAWBOT_CODEX_SUBDIRS') or '.codex,.codex-clawbot'
    codex_subdirs = tuple(s.strip() for s in raw_subdirs.split(',') if s.strip())
    is_root = hasattr(os, 'geteuid') and os.geteuid() == 0
    auth_gid = None
    if is_root:
        try:
            auth_gid = grp.getgrnam(auth_group).gr_gid
        except KeyError:
            auth_gid = None
    return {
        'repo_dir': repo_dir,
        'clawbot_bin': os.path.join(repo_dir, 'bin', 'clawbot.js'),
        'root_home': root_home,
        'homebase': homebase,
        'system_home': system_home,
        'shared_auth': shared_auth,
        'auth_group': auth_group,
        'auth_gid': auth_gid,
        'is_root': is_root,
        'node_bin': node_bin,
        'brains': brains,
        'codex_subdirs': codex_subdirs,
        'env': dict(env),
    }


def open_dir_nofollow(base_path, rel_parts=()):
    cur_fd = None
    try:
        cur_fd = os.open(base_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        for part in rel_parts:
            nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=cur_fd)
            os.close(cur_fd)
            cur_fd = nxt
        return cur_fd
    except OSError:
        if cur_fd is not None:
            os.close(cur_fd)
        return None


def read_regular_nofollow(name, dir_fd=None):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_size > MAX_TOKEN_BYTES:
            return None
        chunks = []
        remaining = MAX_TOKEN_BYTES + 1
        while remaining > 0:
            chunk = os.read(fd, min(65536, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        raw = b''.join(chunks)
        if len(raw) > MAX_TOKEN_BYTES:
            return None
        return raw, st
    finally:
        os.close(fd)


def ensure_shared_perms(name, cfg, dir_fd=None):
    target_mode = 0o660 if (cfg['is_root'] and cfg['auth_gid'] is not None) else 0o600
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    except OSError:
        return False
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            return False
        cur_mode = stat.S_IMODE(st.st_mode)
        if cfg['is_root'] and cfg['auth_gid'] is not None:
            if (st.st_uid, st.st_gid, cur_mode) != (0, cfg['auth_gid'], target_mode):
                os.fchown(fd, 0, cfg['auth_gid'])
                os.fchmod(fd, target_mode)
                return True
        elif cur_mode != target_mode:
            os.fchmod(fd, target_mode)
            return True
    finally:
        os.close(fd)
    return False


def ensure_shared_dir(dir_path, cfg):
    dir_mode = 0o2770 if (cfg['is_root'] and cfg['auth_gid'] is not None) else 0o700
    os.makedirs(dir_path, exist_ok=True)
    fd = os.open(dir_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if cfg['is_root'] and cfg['auth_gid'] is not None:
            os.fchown(fd, 0, cfg['auth_gid'])
        os.fchmod(fd, dir_mode)
    finally:
        os.close(fd)


def atomic_write_shared(dir_fd, filename, raw, cfg):
    file_mode = 0o660 if (cfg['is_root'] and cfg['auth_gid'] is not None) else 0o600
    tmp = f'.{filename}.sync.{os.getpid()}.{secrets.token_hex(6)}'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dir_fd)
    try:
        view = memoryview(raw)
        written = 0
        while written < len(view):
            written += os.write(fd, view[written:])
        if cfg['is_root'] and cfg['auth_gid'] is not None:
            os.fchown(fd, 0, cfg['auth_gid'])
        os.fchmod(fd, file_mode)
        os.close(fd)
        fd = None
        os.replace(tmp, filename, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    except Exception:
        if fd is not None:
            os.close(fd)
        try:
            os.unlink(tmp, dir_fd=dir_fd)
        except OSError:
            pass
        raise


def atomic_replace_symlink(target, filename, owner, dir_fd):
    tmp = f'.{filename}.heal.{os.getpid()}.{secrets.token_hex(6)}'
    try:
        os.symlink(target, tmp, dir_fd=dir_fd)
        if owner is not None:
            os.chown(tmp, owner[0], owner[1], dir_fd=dir_fd, follow_symlinks=False)
        os.replace(tmp, filename, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    except Exception:
        try:
            os.unlink(tmp, dir_fd=dir_fd)
        except OSError:
            pass
        raise


def lookup_sandbox_owner(bot, cfg):
    if not cfg['is_root']:
        return None
    try:
        pw = pwd.getpwnam(f'clawbot-{bot}')
        return (pw.pw_uid, pw.pw_gid)
    except KeyError:
        return None


def discover_sandbox_homes(cfg):
    found = []
    seen = set()
    root_real = os.path.realpath(cfg['root_home']) if os.path.exists(cfg['root_home']) else cfg['root_home']
    for base, prefix in ((cfg['homebase'], ''), (cfg['system_home'], 'clawbot-')):
        if not os.path.isdir(base):
            continue
        for entry in sorted(os.listdir(base)):
            if prefix and not entry.startswith(prefix):
                continue
            bot = entry[len(prefix):] if prefix else entry
            if not bot:
                continue
            home_dir = os.path.join(base, entry)
            if not os.path.isdir(home_dir):
                continue
            real = os.path.realpath(home_dir)
            if real == root_real or real in seen:
                continue
            seen.add(real)
            found.append((bot, real, lookup_sandbox_owner(bot, cfg)))
    return found


def should_promote_agy(shared_json, cand):
    if not isinstance(shared_json, dict) or not isinstance(cand, dict):
        return False
    s_email = shared_json.get('id_token_email')
    c_email = cand.get('id_token_email')
    if not isinstance(s_email, str) or not s_email or c_email != s_email:
        return False
    s_tok = shared_json.get('token')
    c_tok = cand.get('token')
    if not isinstance(s_tok, dict) or not isinstance(c_tok, dict):
        return False
    s_rt = s_tok.get('refresh_token')
    if not isinstance(s_rt, str) or not s_rt or c_tok.get('refresh_token') != s_rt:
        return False
    if not isinstance(c_tok.get('access_token'), str) or not c_tok.get('access_token'):
        return False
    c_ts = parse_iso_utc(c_tok.get('expiry'))
    s_ts = parse_iso_utc(s_tok.get('expiry'))
    if c_ts is None:
        return False
    return s_ts is None or c_ts > s_ts


def should_promote_codex(shared_json, cand):
    if not isinstance(shared_json, dict) or not isinstance(cand, dict):
        return False
    s_toks = shared_json.get('tokens')
    c_toks = cand.get('tokens')
    if not isinstance(s_toks, dict) or not isinstance(c_toks, dict):
        return False
    s_acct = s_toks.get('account_id')
    c_acct = c_toks.get('account_id')
    if not isinstance(s_acct, str) or not s_acct or c_acct != s_acct:
        return False
    if not isinstance(c_toks.get('refresh_token'), str) or not c_toks.get('refresh_token'):
        return False
    if not isinstance(c_toks.get('access_token'), str) or not c_toks.get('access_token'):
        return False
    c_ts = parse_iso_utc(cand.get('last_refresh'))
    s_ts = parse_iso_utc(shared_json.get('last_refresh'))
    if c_ts is None:
        return False
    return s_ts is None or c_ts > s_ts


def run_clawbot_sync(brain, cfg):
    sub_env = dict(cfg['env'])
    sub_env['CLAWBOT_REPO_DIR'] = cfg['repo_dir']
    sub_env['CLAWBOT_ROOT_HOME'] = cfg['root_home']
    sub_env['CLAWBOT_HOMEBASE'] = cfg['homebase']
    sub_env['CLAWBOT_SYSTEM_HOME'] = cfg['system_home']
    sub_env['CLAWBOT_SHARED_AUTH_DIR'] = cfg['shared_auth']
    sub_env['CLAWBOT_AUTH_GROUP'] = cfg['auth_group']
    subprocess.run(
        [cfg['node_bin'], cfg['clawbot_bin'], 'auth', 'sync', '--brain', brain, '--all'],
        cwd=cfg['repo_dir'],
        env=sub_env,
        check=True,
    )


def sync_agy(cfg, sandboxes):
    root_agy_fd = open_dir_nofollow(cfg['root_home'], ('.gemini', 'antigravity-cli'))
    if root_agy_fd is not None:
        try:
            for name in AGY_TOKEN_NAMES:
                if read_regular_nofollow(name, dir_fd=root_agy_fd) is not None:
                    print(f'agy: detected new /root regular token ({name}); syncing all')
                    run_clawbot_sync('agy', cfg)
                    return
        finally:
            os.close(root_agy_fd)

    shared_agy_dir = os.path.join(cfg['shared_auth'], 'agy')
    shared_fd = open_dir_nofollow(shared_agy_dir)
    if shared_fd is None:
        return

    try:
        shared = None
        for name in AGY_TOKEN_NAMES:
            info = read_regular_nofollow(name, dir_fd=shared_fd)
            if info is not None:
                shared = (name, os.path.join(shared_agy_dir, name), info[0])
                break
        if shared is None:
            return

        tok_name, shared_path, shared_raw = shared
        fixed_perm = ensure_shared_perms(tok_name, cfg, dir_fd=shared_fd)
        active_companions = []
        for cname in AGY_WRITABLE_COMPANIONS:
            if read_regular_nofollow(cname, dir_fd=shared_fd) is not None:
                if ensure_shared_perms(cname, cfg, dir_fd=shared_fd):
                    fixed_perm = True
                active_companions.append((cname, os.path.join(shared_agy_dir, cname)))

        root_owner = (0, 0) if cfg['is_root'] else None
        if active_companions:
            rfd = open_dir_nofollow(cfg['root_home'], ('.gemini', 'antigravity-cli'))
            if rfd is not None:
                try:
                    for cname, shared_comp in active_companions:
                        if read_regular_nofollow(cname, dir_fd=rfd) is not None:
                            atomic_replace_symlink(shared_comp, cname, root_owner, dir_fd=rfd)
                finally:
                    os.close(rfd)

        try:
            shared_json = json.loads(shared_raw.decode('utf-8'))
        except (UnicodeDecodeError, json.JSONDecodeError):
            shared_json = None

        promoted = False
        healed = []
        for bot, home_dir, owner in sandboxes:
            cli_fd = open_dir_nofollow(home_dir, ('.gemini', 'antigravity-cli'))
            if cli_fd is None:
                continue
            try:
                info = read_regular_nofollow(tok_name, dir_fd=cli_fd)
                if info is not None:
                    raw, _ = info
                    cand = None
                    try:
                        cand = json.loads(raw.decode('utf-8'))
                    except (UnicodeDecodeError, json.JSONDecodeError):
                        cand = None
                    if cand is not None and should_promote_agy(shared_json, cand):
                        atomic_write_shared(shared_fd, tok_name, raw, cfg)
                        shared_json = cand
                        promoted = True
                    atomic_replace_symlink(shared_path, tok_name, owner, dir_fd=cli_fd)
                    healed.append(bot)
                for cname, shared_comp in active_companions:
                    if read_regular_nofollow(cname, dir_fd=cli_fd) is not None:
                        atomic_replace_symlink(shared_comp, cname, owner, dir_fd=cli_fd)
                        healed.append(f'{bot}:{cname}')
            finally:
                os.close(cli_fd)

        if fixed_perm or promoted or healed:
            print(f'agy heal: fixed_perm={fixed_perm} promoted={promoted} healed_links={healed}')
    finally:
        os.close(shared_fd)


def sync_codex(cfg, sandboxes):
    shared_codex_dir = os.path.join(cfg['shared_auth'], 'codex')
    shared_codex_auth = os.path.join(shared_codex_dir, 'auth.json')
    root_owner = (0, 0) if cfg['is_root'] else None

    for subdir in cfg['codex_subdirs']:
        root_codex_fd = open_dir_nofollow(cfg['root_home'], (subdir,))
        if root_codex_fd is None:
            continue
        try:
            root_info = read_regular_nofollow('auth.json', dir_fd=root_codex_fd)
            if root_info is None:
                continue
            raw, _ = root_info
            if subdir == '.codex':
                print('codex: detected new /root regular token (.codex/auth.json); syncing all')
                run_clawbot_sync('codex', cfg)
            else:
                ensure_shared_dir(cfg['shared_auth'], cfg)
                ensure_shared_dir(shared_codex_dir, cfg)
                sfd = open_dir_nofollow(shared_codex_dir)
                if sfd is None:
                    return
                try:
                    atomic_write_shared(sfd, 'auth.json', raw, cfg)
                finally:
                    os.close(sfd)
                atomic_replace_symlink(shared_codex_auth, 'auth.json', root_owner, dir_fd=root_codex_fd)
                relinked = []
                for bot, home_dir, owner in sandboxes:
                    cfd = open_dir_nofollow(home_dir, (subdir,))
                    if cfd is None:
                        continue
                    try:
                        atomic_replace_symlink(shared_codex_auth, 'auth.json', owner, dir_fd=cfd)
                        relinked.append(bot)
                    finally:
                        os.close(cfd)
                print(f'codex: synced new /root token ({subdir}/auth.json) to shared store and {relinked}')
            return
        finally:
            os.close(root_codex_fd)

    shared_fd = open_dir_nofollow(shared_codex_dir)
    if shared_fd is None:
        return

    try:
        shared_info = read_regular_nofollow('auth.json', dir_fd=shared_fd)
        if shared_info is None:
            return
        shared_raw, _ = shared_info
        fixed_perm = ensure_shared_perms('auth.json', cfg, dir_fd=shared_fd)
        try:
            shared_json = json.loads(shared_raw.decode('utf-8'))
        except (UnicodeDecodeError, json.JSONDecodeError):
            shared_json = None

        promoted = False
        healed = []
        for bot, home_dir, owner in sandboxes:
            for subdir in cfg['codex_subdirs']:
                cfd = open_dir_nofollow(home_dir, (subdir,))
                if cfd is None:
                    continue
                try:
                    info = read_regular_nofollow('auth.json', dir_fd=cfd)
                    if info is None:
                        continue
                    raw, _ = info
                    cand = None
                    try:
                        cand = json.loads(raw.decode('utf-8'))
                    except (UnicodeDecodeError, json.JSONDecodeError):
                        cand = None
                    if cand is not None and should_promote_codex(shared_json, cand):
                        atomic_write_shared(shared_fd, 'auth.json', raw, cfg)
                        shared_json = cand
                        promoted = True
                    atomic_replace_symlink(shared_codex_auth, 'auth.json', owner, dir_fd=cfd)
                    healed.append(f'{bot}:{subdir}')
                finally:
                    os.close(cfd)

        now = time.time()
        for n in os.listdir(shared_fd):
            if not n.startswith('.auth-'):
                continue
            try:
                st = os.lstat(n, dir_fd=shared_fd)
                if stat.S_ISREG(st.st_mode) and now - st.st_mtime > 600:
                    os.unlink(n, dir_fd=shared_fd)
            except OSError:
                pass

        if fixed_perm or promoted or healed:
            print(f'codex heal: fixed_perm={fixed_perm} promoted={promoted} healed_links={healed}')
    finally:
        os.close(shared_fd)


def sync_other_shared_perms(cfg):
    fixed = []
    for brain, filename in OTHER_SHARED_PRIMARY:
        if brain not in cfg['brains']:
            continue
        sfd = open_dir_nofollow(os.path.join(cfg['shared_auth'], brain))
        if sfd is None:
            continue
        try:
            if ensure_shared_perms(filename, cfg, dir_fd=sfd):
                fixed.append(f'{brain}/{filename}')
        finally:
            os.close(sfd)
    if fixed:
        print(f'shared auth perm heal: {fixed}')


def main(env=None):
    cfg = resolve_config(env)
    sandboxes = discover_sandbox_homes(cfg)
    rc = 0
    for name, fn in (
        ('agy', lambda: 'agy' in cfg['brains'] and sync_agy(cfg, sandboxes)),
        ('codex', lambda: 'codex' in cfg['brains'] and sync_codex(cfg, sandboxes)),
        ('other', lambda: sync_other_shared_perms(cfg)),
    ):
        try:
            fn()
        except Exception as err:
            print(f'{name} sync error: {err}', file=sys.stderr)
            rc = 1
    return rc


if __name__ == '__main__':
    sys.exit(main())
