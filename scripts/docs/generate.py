from pathlib import Path
from urllib.parse import unquote_to_bytes, urlsplit
import argparse, hashlib, ipaddress, json, os, posixpath, re, secrets, stat, subprocess, sys, tempfile, time, unicodedata

root = Path(__file__).resolve().parents[2]
sha = lambda b: hashlib.sha256(b).hexdigest()
MAIN_REF = 'refs/remotes/origin/main'
MAX_PAGE_BYTES = 65536
MAX_FILE_BYTES = 1048576
MAX_LINKS_PER_PAGE = 128
MAX_LINKS_TOTAL = 256
SAFE_ENV_KEYS = ('PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'PATHEXT')
SEGMENT_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')
SCHEME_RE = re.compile(r'^[a-z][a-z0-9+.-]*:', re.IGNORECASE)
FORBIDDEN_CLAIM_RE = re.compile(
    r'^[ \t\v\f\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]*(?:This app is|We provide|Guaranteed)[ \t\v\f\n\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]+(?:anonymous|trustless fiat|audited|guaranteed recovery)',
    re.IGNORECASE | re.MULTILINE,
)
HEADING_RE = re.compile(r'^#+ ')
DISALLOWED_URL_CHARS_RE = re.compile(r'[\s\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]')
FORBIDDEN_HOST_CHARS_RE = re.compile(r'[\x00-\x20\x7f-\x9f #%/:<>?@\[\\\]^|`{}]')
DISALLOWED_IDNA_CATEGORIES = frozenset(('Cc', 'Cf', 'Cs', 'Co', 'Cn', 'Zl', 'Zp', 'Zs'))
SUPPORTS_DIR_FD = (
    os.name != 'nt'
    and hasattr(os, 'O_DIRECTORY')
    and hasattr(os, 'O_NOFOLLOW')
    and os.open in os.supports_dir_fd
    and os.lstat in os.supports_dir_fd
    and (os.replace in os.supports_dir_fd or os.rename in os.supports_dir_fd)
    and os.unlink in os.supports_dir_fd
)

GIT_ENV = {}
NODE_ENV = {}
GIT_BIN = ''
NODE_BIN = ''
ROOT_IDENTITY = None


def refuse(code, detail):
    sys.exit(f'refused {code}: {detail}')


def base_env():
    env = {}
    for key in SAFE_ENV_KEYS:
        value = os.environ.get(key)
        if isinstance(value, str) and value and '\0' not in value:
            env[key] = value
    return env


def safe_git_env():
    env = base_env()
    env['GIT_CONFIG_GLOBAL'] = os.devnull
    env['GIT_CONFIG_NOSYSTEM'] = '1'
    env['GIT_TERMINAL_PROMPT'] = '0'
    env['GIT_NO_REPLACE_OBJECTS'] = '1'
    return env


def safe_node_env():
    return base_env()


def _is_within_root(path, root_dir):
    try:
        real = os.path.realpath(path)
    except OSError:
        return False
    return real == root_dir or real.startswith(root_dir + os.sep)


def _trusted_ci_toolcache_root():
    # GitHub Actions hosted runners pre-chmod $RUNNER_TOOL_CACHE (/opt/hostedtoolcache) to 0777.
    if os.name == 'nt' or os.environ.get('GITHUB_ACTIONS') != 'true':
        return None
    raw = os.environ.get('RUNNER_TOOL_CACHE', '')
    if not isinstance(raw, str) or not raw or '\0' in raw or not os.path.isabs(raw):
        return None
    try:
        real = os.path.realpath(raw)
        forbidden = {'/', '/tmp', '/var/tmp', os.path.realpath(tempfile.gettempdir())}
        if real in forbidden:
            return None
        info = os.stat(real)
    except OSError:
        return None
    if not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, os.getuid()):
        return None
    return real


def _is_unsafe_path(path, expect_dir, ci_cache_root=None):
    try:
        info = os.stat(path)
    except OSError:
        return True
    if expect_dir:
        if not stat.S_ISDIR(info.st_mode):
            return True
    else:
        if not stat.S_ISREG(info.st_mode):
            return True
    if os.name != 'nt' and (info.st_mode & 0o002) != 0:
        if ci_cache_root is None:
            return True
        if info.st_uid not in (0, os.getuid()) or not _is_within_root(path, ci_cache_root):
            return True
    return False


def resolve_tool(name, env):
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}', name):
        refuse('TOOL_UNAVAILABLE', f'invalid tool name {name}')
    search_path = env.get('PATH', '')
    suffixes = ['']
    if os.name == 'nt':
        pathext = [ext for ext in env.get('PATHEXT', '.EXE;.CMD;.BAT').split(';') if ext]
        suffixes = [''] + pathext
    directories = [d for d in search_path.split(os.pathsep) if d and '\0' not in d and os.path.isabs(d)]
    # Pass 1: strictly require non-world-writable directories and executables.
    for directory in directories:
        if _is_unsafe_path(directory, True):
            continue
        for suffix in suffixes:
            candidate = os.path.join(directory, name + suffix)
            if _is_unsafe_path(candidate, False):
                continue
            if os.access(candidate, os.X_OK):
                return candidate
    # Pass 2: on GitHub Actions only, permit owned executables inside $RUNNER_TOOL_CACHE.
    ci_cache_root = _trusted_ci_toolcache_root()
    if ci_cache_root is not None:
        for directory in directories:
            if not _is_within_root(directory, ci_cache_root) or _is_unsafe_path(directory, True, ci_cache_root):
                continue
            for suffix in suffixes:
                candidate = os.path.join(directory, name + suffix)
                if _is_unsafe_path(candidate, False, ci_cache_root):
                    continue
                if os.access(candidate, os.X_OK):
                    return candidate
    refuse('TOOL_UNAVAILABLE', f'could not locate safe executable {name}')


def run_git(*args):
    try:
        return subprocess.run(
            [GIT_BIN, '--no-replace-objects', *args],
            cwd=root,
            env=GIT_ENV,
            stdin=subprocess.DEVNULL,
            text=True,
            capture_output=True,
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired):
        refuse('MAIN_ANCESTRY_UNAVAILABLE', 'could not execute git')


def git_output(code, *args):
    result = run_git(*args)
    if result.returncode != 0:
        refuse(code, 'git could not establish the requested source binding')
    return result.stdout.strip()


def git_bytes(code, *args):
    deadline = time.monotonic() + 30.0
    try:
        proc = subprocess.Popen(
            [GIT_BIN, '--no-replace-objects', *args],
            cwd=root,
            env=GIT_ENV,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
    except OSError:
        refuse(code, 'could not execute git to read committed bytes')
    chunks = []
    total = 0
    oversized = False
    try:
        assert proc.stdout is not None
        while True:
            if time.monotonic() > deadline:
                proc.kill()
                proc.wait()
                refuse(code, 'timed out reading committed bytes from git')
            chunk = proc.stdout.read(min(65536, MAX_FILE_BYTES + 1 - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
            if total > MAX_FILE_BYTES:
                oversized = True
                proc.kill()
                break
        remaining = max(0.1, deadline - time.monotonic())
        returncode = proc.wait(timeout=remaining)
    except (OSError, subprocess.TimeoutExpired):
        try:
            proc.kill()
            proc.wait()
        except OSError:
            pass
        refuse(code, 'could not read bounded committed bytes from git')
    finally:
        if proc.stdout is not None:
            proc.stdout.close()
    if oversized or returncode != 0 or total > MAX_FILE_BYTES:
        refuse(code, 'git could not read bounded committed bytes')
    return b''.join(chunks)


def require_repo_toplevel():
    top = git_output('MAIN_ANCESTRY_UNAVAILABLE', 'rev-parse', '--show-toplevel')
    if Path(top).resolve() != root:
        refuse('MAIN_ANCESTRY_UNAVAILABLE', 'root is not the repository top level')


def require_main_ancestor(commit):
    require_repo_toplevel()
    if git_output('MAIN_ANCESTRY_UNAVAILABLE', 'rev-parse', '--is-shallow-repository') != 'false':
        refuse('SHALLOW_HISTORY', 'fetch the complete main history before generating records')
    symbolic = run_git('symbolic-ref', '--quiet', MAIN_REF)
    if symbolic.returncode != 1:
        refuse('MAIN_REF_UNAVAILABLE', f'{MAIN_REF} must be a direct reference')
    # Even a full-name revision lookup can fall back to a similarly named local tag or branch.
    # Read only this exact ref, then compare immutable commit IDs rather than resolving its name again.
    main = git_output('MAIN_REF_UNAVAILABLE', 'show-ref', '--verify', '--hash', MAIN_REF)
    if not re.fullmatch(r'[0-9a-f]{40}', main) or git_output('MAIN_REF_UNAVAILABLE', 'cat-file', '-t', main) != 'commit':
        refuse('MAIN_REF_UNAVAILABLE', f'{MAIN_REF} must name a commit')
    ancestry = run_git('merge-base', '--is-ancestor', commit, main)
    if ancestry.returncode == 1:
        refuse('COMMIT_NOT_ON_MAIN', f'sourceCommit is not reachable from {MAIN_REF}; pass a main commit or --allow-local for fixtures')
    if ancestry.returncode != 0:
        refuse('MAIN_ANCESTRY_UNAVAILABLE', 'git could not establish main ancestry')


def safe_rel_path(rel_path, code='INVALID_DOCUMENT'):
    if not isinstance(rel_path, str) or not rel_path or len(rel_path) > 240 or '\\' in rel_path or '\0' in rel_path:
        refuse(code, 'invalid relative path')
    parts = rel_path.split('/')
    for part in parts:
        if part in ('', '.', '..') or not SEGMENT_RE.fullmatch(part):
            refuse(code, 'invalid path segment')
    return parts


def open_pinned_dir(parts, code):
    dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    try:
        cur_fd = os.open(root, dir_flags)
    except OSError:
        refuse(code, 'repository root unavailable')
    try:
        st = os.fstat(cur_fd)
        if not stat.S_ISDIR(st.st_mode) or (st.st_dev, st.st_ino) != ROOT_IDENTITY:
            refuse(code, 'repository root identity mismatch')
        for part in parts:
            next_fd = os.open(part, dir_flags, dir_fd=cur_fd)
            os.close(cur_fd)
            cur_fd = next_fd
            st = os.fstat(cur_fd)
            if not stat.S_ISDIR(st.st_mode):
                refuse(code, f'non-directory component {part}')
        return cur_fd
    except BaseException:
        try:
            os.close(cur_fd)
        except OSError:
            pass
        raise


def read_regular_file(rel_path, max_bytes, code='INVALID_DOCUMENT'):
    parts = safe_rel_path(rel_path, code)
    if SUPPORTS_DIR_FD:
        parent_fd = None
        fd = None
        try:
            parent_fd = open_pinned_dir(parts[:-1], code)
            leaf = parts[-1]
            before = os.lstat(leaf, dir_fd=parent_fd)
            if stat.S_ISLNK(before.st_mode) or not stat.S_ISREG(before.st_mode) or before.st_size > max_bytes:
                refuse(code, f'non-regular or oversized file {rel_path}')
            flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
            fd = os.open(leaf, flags, dir_fd=parent_fd)
            st_fd = os.fstat(fd)
            if not stat.S_ISREG(st_fd.st_mode) or st_fd.st_dev != before.st_dev or st_fd.st_ino != before.st_ino or st_fd.st_size != before.st_size:
                refuse(code, f'file identity changed for {rel_path}')
            chunks = []
            total = 0
            while total <= max_bytes:
                chunk = os.read(fd, min(65536, max_bytes + 1 - total))
                if not chunk:
                    break
                chunks.append(chunk)
                total += len(chunk)
            st_after = os.fstat(fd)
            if total > max_bytes or total != st_fd.st_size or st_after.st_size != st_fd.st_size or st_after.st_mtime_ns != st_fd.st_mtime_ns or st_after.st_ctime_ns != st_fd.st_ctime_ns:
                refuse(code, f'file changed during read for {rel_path}')
            leaf_after = os.lstat(leaf, dir_fd=parent_fd)
            if stat.S_ISLNK(leaf_after.st_mode) or not stat.S_ISREG(leaf_after.st_mode) or leaf_after.st_dev != st_fd.st_dev or leaf_after.st_ino != st_fd.st_ino:
                refuse(code, f'leaf path changed for {rel_path}')
            return b''.join(chunks)
        except OSError:
            refuse(code, f'failed reading {rel_path}')
        finally:
            if fd is not None:
                os.close(fd)
            if parent_fd is not None:
                os.close(parent_fd)

    try:
        root_stat = os.lstat(root)
    except OSError:
        refuse(code, 'repository root unavailable')
    if stat.S_ISLNK(root_stat.st_mode) or not stat.S_ISDIR(root_stat.st_mode) or (root_stat.st_dev, root_stat.st_ino) != ROOT_IDENTITY:
        refuse(code, 'repository root is not the pinned directory')
    current = root
    dir_checks = []
    before = None
    for index, part in enumerate(parts):
        current = current / part
        try:
            st = os.lstat(current)
        except OSError:
            refuse(code, f'missing path {rel_path}')
        if stat.S_ISLNK(st.st_mode):
            refuse(code, f'symlink refused at {rel_path}')
        if index == len(parts) - 1:
            if not stat.S_ISREG(st.st_mode) or st.st_size > max_bytes:
                refuse(code, f'non-regular or oversized file {rel_path}')
            before = st
        else:
            if not stat.S_ISDIR(st.st_mode):
                refuse(code, f'non-directory ancestor for {rel_path}')
            dir_checks.append((current, st.st_dev, st.st_ino))
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
    try:
        fd = os.open(current, flags)
    except OSError:
        refuse(code, f'could not safely open {rel_path}')
    try:
        st_fd = os.fstat(fd)
        if not stat.S_ISREG(st_fd.st_mode) or st_fd.st_dev != before.st_dev or st_fd.st_ino != before.st_ino or st_fd.st_size != before.st_size:
            refuse(code, f'file identity changed for {rel_path}')
        for dir_path, dev, ino in dir_checks:
            d_stat = os.lstat(dir_path)
            if stat.S_ISLNK(d_stat.st_mode) or not stat.S_ISDIR(d_stat.st_mode) or d_stat.st_dev != dev or d_stat.st_ino != ino:
                refuse(code, f'ancestor directory changed for {rel_path}')
        chunks = []
        total = 0
        while total <= max_bytes:
            chunk = os.read(fd, min(65536, max_bytes + 1 - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        st_after = os.fstat(fd)
        if total > max_bytes or total != st_fd.st_size or st_after.st_size != st_fd.st_size or st_after.st_mtime_ns != st_fd.st_mtime_ns or st_after.st_ctime_ns != st_fd.st_ctime_ns:
            refuse(code, f'file changed during read for {rel_path}')
        root_after = os.lstat(root)
        if stat.S_ISLNK(root_after.st_mode) or not stat.S_ISDIR(root_after.st_mode) or (root_after.st_dev, root_after.st_ino) != ROOT_IDENTITY:
            refuse(code, 'repository root changed during read')
        leaf_after = os.lstat(current)
        if stat.S_ISLNK(leaf_after.st_mode) or not stat.S_ISREG(leaf_after.st_mode) or leaf_after.st_dev != st_fd.st_dev or leaf_after.st_ino != st_fd.st_ino:
            refuse(code, f'leaf path changed for {rel_path}')
        return b''.join(chunks)
    except OSError:
        refuse(code, f'failed reading {rel_path}')
    finally:
        os.close(fd)


def normalize_newlines(text):
    return text.replace('\r\n', '\n').replace('\r', '\n').replace('\u2028', '\n').replace('\u2029', '\n')


def is_horiz_space(ch):
    code = ord(ch)
    return (
        code in (9, 11, 12, 32, 160, 0x1680, 0x202F, 0x205F, 0x3000, 0xFEFF)
        or (0x2000 <= code <= 0x200A)
    )


def is_any_space(ch):
    return ch == '\n' or is_horiz_space(ch)


def has_disallowed_markdown(normalized):
    if '```' in normalized or '~~~' in normalized:
        return True
    cursor = 0
    n = len(normalized)
    while cursor < n:
        open_idx = normalized.find('<', cursor)
        if open_idx < 0:
            break
        close_idx = normalized.find('>', open_idx + 1)
        if close_idx < 0:
            break
        if close_idx > open_idx + 1:
            return True
        cursor = close_idx + 1
    # Reference link definition: strictly O(N) via monotonic next_close.
    line_start = 0
    next_close = -1
    while line_start < n:
        pos = line_start
        while pos < n and is_horiz_space(normalized[pos]):
            pos += 1
        if pos < n and normalized[pos] == '[':
            if next_close <= pos:
                next_close = normalized.find(']', pos + 1)
                if next_close < 0:
                    break
            if next_close > pos + 1 and next_close + 1 < n and normalized[next_close + 1] == ':':
                return True
        nl = normalized.find('\n', pos)
        if nl < 0:
            break
        line_start = nl + 1
    # Reference-style link: strictly O(N).
    cursor = 0
    while cursor < n:
        open1 = normalized.find('[', cursor)
        if open1 < 0:
            break
        close1 = normalized.find(']', open1 + 1)
        if close1 < 0:
            break
        pos = close1 + 1
        while pos < n and is_any_space(normalized[pos]):
            pos += 1
        if pos < n and normalized[pos] == '[':
            if normalized.find(']', pos + 1) >= 0:
                return True
            break
        cursor = close1 + 1
    return False


def doc_link_targets(text):
    if len(text.encode('utf-8')) > MAX_PAGE_BYTES:
        refuse('INVALID_DOCUMENT', 'page exceeds UTF-8 byte bound')
    targets = []
    cursor = 0
    n = len(text)
    while cursor < n:
        label = text.find('[', cursor)
        if label < 0:
            break
        close = text.find(']', label + 1)
        if close < 0:
            break
        cursor = close + 1
        if cursor >= n or text[cursor] != '(':
            continue
        start = cursor + 1
        end = text.find(')', start)
        if end < 0:
            break
        cursor = end + 1
        if end == start:
            continue
        if len(targets) >= MAX_LINKS_PER_PAGE or end - start > 240:
            refuse('INVALID_LINK', 'link count or length limit exceeded')
        targets.append(text[start:end])
    return targets


def _parse_whatwg_ipv4_number(part):
    if not part:
        return None
    if len(part) >= 2 and part[:2] in ('0x', '0X'):
        digits = part[2:]
        if not digits:
            return 0
        if not all(ch in '0123456789abcdefABCDEF' for ch in digits):
            return None
        return int(digits, 16)
    if len(part) >= 2 and part[0] == '0':
        digits = part[1:]
        if not all(ch in '01234567' for ch in digits):
            return None
        return int(digits, 8)
    if not all(ch in '0123456789' for ch in part):
        return None
    return int(part, 10)


def _ends_in_number(host):
    parts = host.split('.')
    if parts and parts[-1] == '':
        if len(parts) == 1:
            return False
        parts.pop()
    last = parts[-1]
    if last and last.isascii() and last.isdigit():
        return True
    return _parse_whatwg_ipv4_number(last) is not None


def _validate_whatwg_ipv4(host):
    parts = host.split('.')
    if parts and parts[-1] == '':
        parts.pop()
    if not parts or len(parts) > 4:
        return False
    numbers = []
    for part in parts:
        value = _parse_whatwg_ipv4_number(part)
        if value is None:
            return False
        numbers.append(value)
    if any(n > 255 for n in numbers[:-1]):
        return False
    if numbers[-1] >= 256 ** (5 - len(numbers)):
        return False
    return True


def _normalize_whatwg_domain(host_part):
    try:
        decoded = unquote_to_bytes(host_part).decode('utf-8')
    except UnicodeDecodeError:
        return None
    if not decoded or FORBIDDEN_HOST_CHARS_RE.search(decoded):
        return None
    # Normalize UTS #46 ideographic / fullwidth label separators to ASCII '.'.
    decoded = decoded.replace('\u3002', '.').replace('\uff0e', '.').replace('\uff61', '.')
    trailing_dot = decoded.endswith('.')
    body = decoded[:-1] if trailing_dot else decoded
    if not body:
        return None
    ascii_labels = []
    for label in body.split('.'):
        if not label:
            return None
        if label.isascii():
            lowered = label.lower()
        else:
            if any(unicodedata.category(ch) in DISALLOWED_IDNA_CATEGORIES for ch in label):
                return None
            try:
                lowered = label.replace('\u00df', 'ss').replace('\u03c2', '\u03c3').encode('idna').decode('ascii').lower()
            except UnicodeError:
                return None
            if not lowered or '.' in lowered or FORBIDDEN_HOST_CHARS_RE.search(lowered):
                return None
        if lowered.startswith('xn--'):
            ace = lowered[4:]
            if not ace:
                return None
            try:
                uni = ace.encode('ascii').decode('punycode')
            except UnicodeError:
                return None
            if (
                not uni
                or uni.isascii()
                or uni.lower() != uni
                or unicodedata.normalize('NFC', uni) != uni
                or uni.startswith('-')
                or uni.endswith('-')
                or uni[2:4] == '--'
                or unicodedata.category(uni[0]) in ('Mn', 'Mc', 'Me')
                or any(unicodedata.category(ch) in DISALLOWED_IDNA_CATEGORIES for ch in uni)
                or FORBIDDEN_HOST_CHARS_RE.search(uni)
                or any(ch in '.\u3002\uff0e\uff61' for ch in uni)
            ):
                return None
            try:
                if uni.encode('punycode').decode('ascii').lower() != ace:
                    return None
                # Validate Unicode code points under IDNA while allowing IDNA2008 ß and final sigma ς.
                uni.replace('\u00df', 'ss').replace('\u03c2', '\u03c3').encode('idna')
            except UnicodeError:
                return None
        ascii_labels.append(lowered)
    normalized = '.'.join(ascii_labels) + ('.' if trailing_dot else '')
    if not normalized or FORBIDDEN_HOST_CHARS_RE.search(normalized):
        return None
    return normalized


def validate_https_target(target):
    if not target.startswith('https://') or DISALLOWED_URL_CHARS_RE.search(target) or '\\' in target:
        refuse('INVALID_LINK', 'malformed https target')
    after_scheme = target[len('https://'):]
    authority = re.split(r'[/?#]', after_scheme, maxsplit=1)[0]
    if not authority or '@' in authority:
        refuse('INVALID_LINK', 'https target authority invalid or contains credentials')
    try:
        parsed = urlsplit(target)
        _ = parsed.port
    except ValueError:
        refuse('INVALID_LINK', 'unparseable https target or invalid port')
    if parsed.scheme != 'https' or not parsed.hostname or parsed.username is not None or parsed.password is not None:
        refuse('INVALID_LINK', 'invalid https URL')
    if authority.startswith('['):
        bracket_end = authority.find(']')
        if bracket_end < 0:
            refuse('INVALID_LINK', 'malformed IPv6 host')
        ipv6_body = authority[1:bracket_end]
        if '%' in ipv6_body:
            refuse('INVALID_LINK', 'IPv6 scope ID not allowed in https URL')
        try:
            ipaddress.IPv6Address(ipv6_body)
        except ValueError:
            refuse('INVALID_LINK', 'invalid IPv6 host')
    else:
        host_part = authority.split(':', 1)[0]
        normalized_host = _normalize_whatwg_domain(host_part)
        if not normalized_host:
            refuse('INVALID_LINK', 'invalid host or IDNA domain in https URL')
        if _ends_in_number(normalized_host) and not _validate_whatwg_ipv4(normalized_host):
            refuse('INVALID_LINK', 'invalid numeric IPv4 host in https URL')


def resolve_local_target(doc_source_path, target):
    if target.count('#') > 1 or '%' in target or '?' in target or target.startswith('/') or '\\' in target or DISALLOWED_URL_CHARS_RE.search(target) or SCHEME_RE.match(target):
        refuse('INVALID_LINK', f'disallowed local target {target}')
    if '#' in target:
        rel_target, anchor = target.split('#', 1)
        if not anchor:
            refuse('INVALID_LINK', 'empty anchor refused')
    else:
        rel_target, anchor = target, ''
    if not rel_target:
        refuse('INVALID_LINK', 'bare anchor without target path refused')
    doc_dir = posixpath.dirname(doc_source_path)
    normalized = posixpath.normpath(posixpath.join(doc_dir, rel_target))
    if normalized in ('', '.', '..') or normalized.startswith('../') or normalized.startswith('/'):
        refuse('INVALID_LINK', 'local target escapes repository root')
    return normalized, anchor


def heading_slug(line):
    return re.sub(r'[^a-z0-9 -]', '', HEADING_RE.sub('', line).lower()).replace(' ', '-')


def write_atomic_records(records):
    if SUPPORTS_DIR_FD:
        wiki_fd = None
        staged = []
        try:
            wiki_fd = open_pinned_dir(['docs', 'wiki-source'], 'OUTPUT_SYMLINK')
            for filename, _ in records:
                try:
                    dest_st = os.lstat(filename, dir_fd=wiki_fd)
                except FileNotFoundError:
                    continue
                if stat.S_ISLNK(dest_st.st_mode) or not stat.S_ISREG(dest_st.st_mode):
                    refuse('OUTPUT_SYMLINK', f'refusing to write through non-regular/symlink {filename}')
            for filename, payload in records:
                tmp_name = f'.{filename}.{os.getpid()}.{secrets.token_hex(8)}.tmp'
                flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
                fd = os.open(tmp_name, flags, 0o644, dir_fd=wiki_fd)
                staged.append((tmp_name, filename))
                try:
                    data = payload.encode('utf-8')
                    view = memoryview(data)
                    written = 0
                    while written < len(data):
                        written += os.write(fd, view[written:])
                    os.fsync(fd)
                finally:
                    os.close(fd)
            for _, filename in staged:
                try:
                    dest_st = os.lstat(filename, dir_fd=wiki_fd)
                except FileNotFoundError:
                    continue
                if stat.S_ISLNK(dest_st.st_mode) or not stat.S_ISREG(dest_st.st_mode):
                    refuse('OUTPUT_SYMLINK', f'destination {filename} became non-regular/symlink')
            for tmp_name, filename in list(staged):
                os.replace(tmp_name, filename, src_dir_fd=wiki_fd, dst_dir_fd=wiki_fd)
                staged.pop(0)
        except OSError:
            refuse('OUTPUT_WRITE_FAILED', 'could not atomically write documentation records')
        finally:
            if wiki_fd is not None:
                for tmp_name, _ in staged:
                    try:
                        os.unlink(tmp_name, dir_fd=wiki_fd)
                    except OSError:
                        pass
                os.close(wiki_fd)
        return

    docs_dir = root / 'docs'
    wiki_dir = docs_dir / 'wiki-source'
    try:
        root_st = os.lstat(root)
        docs_st = os.lstat(docs_dir)
        wiki_st = os.lstat(wiki_dir)
    except OSError:
        refuse('OUTPUT_UNAVAILABLE', 'wiki-source directory unavailable')
    if (root_st.st_dev, root_st.st_ino) != ROOT_IDENTITY:
        refuse('OUTPUT_SYMLINK', 'repository root identity mismatch')
    for st in (root_st, docs_st, wiki_st):
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            refuse('OUTPUT_SYMLINK', 'output directory is a symlink or non-directory')
    for filename, _ in records:
        dest = wiki_dir / filename
        try:
            dest_st = os.lstat(dest)
        except FileNotFoundError:
            continue
        except OSError:
            refuse('OUTPUT_UNAVAILABLE', f'cannot inspect {filename}')
        if stat.S_ISLNK(dest_st.st_mode) or not stat.S_ISREG(dest_st.st_mode):
            refuse('OUTPUT_SYMLINK', f'refusing to write through non-regular/symlink {filename}')

    staged = []
    try:
        for filename, payload in records:
            tmp_name = f'.{filename}.{os.getpid()}.{secrets.token_hex(8)}.tmp'
            tmp_path = wiki_dir / tmp_name
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
            fd = os.open(tmp_path, flags, 0o644)
            staged.append((tmp_path, wiki_dir / filename))
            try:
                data = payload.encode('utf-8')
                view = memoryview(data)
                written = 0
                while written < len(data):
                    written += os.write(fd, view[written:])
                os.fsync(fd)
            finally:
                os.close(fd)
        for path_ref, expected in ((root, root_st), (docs_dir, docs_st), (wiki_dir, wiki_st)):
            cur = os.lstat(path_ref)
            if stat.S_ISLNK(cur.st_mode) or cur.st_dev != expected.st_dev or cur.st_ino != expected.st_ino:
                refuse('OUTPUT_SYMLINK', 'output directory changed before commit')
        for _, dest in staged:
            try:
                dest_st = os.lstat(dest)
            except FileNotFoundError:
                continue
            if stat.S_ISLNK(dest_st.st_mode) or not stat.S_ISREG(dest_st.st_mode):
                refuse('OUTPUT_SYMLINK', f'destination {dest.name} became non-regular/symlink')
        for tmp_path, dest in list(staged):
            os.replace(tmp_path, dest)
            staged.pop(0)
    except OSError:
        refuse('OUTPUT_WRITE_FAILED', 'could not atomically write documentation records')
    finally:
        for tmp_path, _ in staged:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def main():
    global GIT_ENV, NODE_ENV, GIT_BIN, NODE_BIN, ROOT_IDENTITY
    # Records bind immutable source bytes; the validator reports later working-tree drift as stale.
    parser = argparse.ArgumentParser(description='Generate unapproved documentation records bound to a main commit.', allow_abbrev=False)
    parser.add_argument('--allow-local', action='store_true', help='skip main ancestry checks for local fixtures only')
    parser.add_argument('commit', nargs='?', default='HEAD', help='source revision (default: HEAD)')
    args = parser.parse_args()

    try:
        _root_st = os.lstat(root)
    except OSError:
        refuse('MAIN_ANCESTRY_UNAVAILABLE', 'repository root unavailable')
    if stat.S_ISLNK(_root_st.st_mode) or not stat.S_ISDIR(_root_st.st_mode):
        refuse('MAIN_ANCESTRY_UNAVAILABLE', 'repository root is not a real directory')
    ROOT_IDENTITY = (_root_st.st_dev, _root_st.st_ino)

    GIT_ENV = safe_git_env()
    NODE_ENV = safe_node_env()
    GIT_BIN = resolve_tool('git', GIT_ENV)
    NODE_BIN = resolve_tool('node', NODE_ENV)

    require_repo_toplevel()
    baseline = git_output('INVALID_COMMIT', 'rev-parse', '--verify', '--end-of-options', f'{args.commit}^{{commit}}')
    if not re.fullmatch(r'[0-9a-f]{40}', baseline):
        refuse('INVALID_COMMIT', 'source revision must resolve to one commit')
    if args.allow_local:
        print(f'warning: --allow-local skips the {MAIN_REF} ancestry check; use it only for fixtures', file=sys.stderr)
    else:
        require_main_ancestor(baseline)

    data = [
        ('vault-at-rest', 'vault', 'Selected local records use authenticated encryption at rest.', 'packages/storage/src/vault-crypto.ts', 'packages/storage/test/vault-crypto.test.mjs', ['Unlocked origin, weak passphrases, backups and OS compromise remain risks.']),
        ('message-content', 'messaging', 'Local test messaging encrypts selected message content.', 'packages/nostr-crypto/src/nip44.ts', 'packages/nostr-crypto/test/nip44.test.mjs', ['Relay metadata and recipient copies remain visible; no forward secrecy claim.']),
        ('selected-route', 'routing', 'Only explicitly verified selected channels may show private routing.', 'packages/transport/src/policy.ts', 'packages/transport/test/policy.test.mjs', ['Wallet routing, DNS, OS, extensions and timing correlation remain separate.']),
    ]
    claims = []
    evidence = []
    for cid, cap, copy, src, test, ex in data:
        claims.append(dict(version=1, id=cid, capability=cap, exactCopy=copy, preconditions=['Matching current configuration and maintained scope review required.'], exclusions=ex, evidencePaths=[src, test], status='proposed', reviewedAt=None))
        for path in [src, test]:
            committed = git_bytes('INVALID_COMMIT', 'cat-file', 'blob', f'{baseline}:{path}')
            evidence.append(dict(path=path, sha256=sha(committed)))
    for cid, cap, copy, ex in [
        ('stealth-local', 'stealth', 'Local stealth reduces casual discovery only.', 'No protection against OS, origin or forensic inspection.'),
        ('location-scope', 'location', 'Location privacy is unsupported without a separately reviewed route.', 'DNS, wallet, OS and timing correlation remain outside this scope.'),
        ('logical-removal', 'deletion', 'Selected local records can be logically removed.', 'Backups, other profiles, browser remnants and physical erasure remain outside scope.'),
    ]:
        claims.append(dict(version=1, id=cid, capability=cap, exactCopy=copy, preconditions=['No approved runtime claim.'], exclusions=[ex], evidencePaths=[], status='unsupported', reviewedAt=None))

    copy_path = 'apps/web/src/ui/locale/en.ts'
    # Derive strings from the same immutable bytes as copySource, without executing historical source.
    copy_bytes = git_bytes('INVALID_COMMIT', 'cat-file', 'blob', f'{baseline}:{copy_path}')
    try:
        copy_proc = subprocess.run(
            [
                NODE_BIN,
                '--import', './scripts/test-support/register-tsx.mjs',
                '--input-type=module',
                '-e',
                "import{readFileSync}from'node:fs';import{claimCopyTextsFromSource}from'./scripts/docs/copy-source.mjs';import{CLAIM_COPY_BINDINGS}from'./packages/claims/index.ts';const texts=claimCopyTextsFromSource(readFileSync(0));console.log(JSON.stringify(Object.entries(CLAIM_COPY_BINDINGS).map(([key,claimId])=>({key,claimId,text:texts[key]}))))",
            ],
            cwd=root,
            env=NODE_ENV,
            input=copy_bytes,
            capture_output=True,
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired):
        refuse('COPY_EXTRACT_FAILED', 'could not run node copy extractor')
    if copy_proc.returncode != 0:
        refuse('COPY_EXTRACT_FAILED', 'copy extractor refused committed catalog bytes')
    try:
        copy_rows = json.loads(copy_proc.stdout.decode('utf-8'))
    except (UnicodeDecodeError, json.JSONDecodeError):
        refuse('COPY_EXTRACT_FAILED', 'invalid copy extractor output')

    reg = dict(
        version=1,
        sourceCommit=baseline,
        reviewers=[],
        approvedRelease=None,
        claims=claims,
        evidence=evidence,
        copySource=dict(path=copy_path, sha256=sha(copy_bytes)),
        copyKeys=[dict(key=row['key'], claimId=row['claimId'], sourceTextSha256=sha(row['text'].encode('utf-8'))) for row in copy_rows],
    )

    # Pages are maintained by hand; the generator binds their current bytes and never rewrites them.
    page_names = ['Home', 'Getting-Started', 'Privacy-and-Recovery', 'Wallet-and-QR-Safety', 'Architecture-and-Development', 'Codespaces-Test-Lab', 'Security-and-Release']
    docs = []
    reports = []
    for name in page_names:
        path = f'docs/wiki-source/{name}.md'
        page_bytes = read_regular_file(path, MAX_PAGE_BYTES, 'INVALID_DOCUMENT')
        try:
            text = page_bytes.decode('utf-8')
        except UnicodeDecodeError:
            refuse('INVALID_DOCUMENT', f'invalid UTF-8 in {path}')
        normalized = normalize_newlines(text)
        if has_disallowed_markdown(normalized) or FORBIDDEN_CLAIM_RE.search(normalized):
            refuse('INVALID_DOCUMENT', f'disallowed markdown or claim syntax in {path}')
        docs.append(dict(
            locale='en',
            topic=name,
            sourcePath=path,
            sha256=sha(page_bytes),
            implementedCapabilities={'Getting-Started': ['vault'], 'Privacy-and-Recovery': ['vault', 'messaging', 'routing'], 'Architecture-and-Development': ['vault', 'messaging', 'routing']}.get(name, []),
            lastVerifiedRelease=None,
        ))
        for target in doc_link_targets(text):
            if len(reports) >= MAX_LINKS_TOTAL:
                refuse('INVALID_LINK', 'global link bound exceeded')
            if target.startswith('https://'):
                validate_https_target(target)
                reports.append(dict(source=path, target=target, status='remote-unverified'))
                continue
            target_rel, anchor = resolve_local_target(path, target)
            target_bytes = read_regular_file(target_rel, MAX_FILE_BYTES, 'INVALID_LINK')
            try:
                target_text = target_bytes.decode('utf-8')
            except UnicodeDecodeError:
                refuse('INVALID_LINK', f'invalid UTF-8 in link target {target_rel}')
            if anchor and not any(HEADING_RE.match(line) and heading_slug(line) == anchor for line in normalize_newlines(target_text).split('\n')):
                refuse('INVALID_LINK', f'missing heading anchor #{anchor} in {target_rel}')
            reports.append(dict(source=path, target=target, status='local-valid', sha256=sha(target_bytes)))

    # Deterministic comparator matching JS JSON.stringify byte-for-byte.
    reports.sort(key=lambda x: json.dumps(x, separators=(',', ':'), ensure_ascii=False))
    manifest = dict(
        version=1,
        releaseId='local-unapproved-draft',
        sourceCommit=baseline,
        dirtyDraft=True,
        reviewers=[],
        approvedRelease=None,
        documents=docs,
        linkReportDigest=sha(json.dumps(reports, separators=(',', ':'), ensure_ascii=False).encode('utf-8')),
    )

    write_atomic_records([
        ('claims-register.json', json.dumps(reg, indent=2, ensure_ascii=False) + '\n'),
        ('docs-manifest.json', json.dumps(manifest, indent=2, ensure_ascii=False) + '\n'),
    ])


if __name__ == '__main__':
    main()
