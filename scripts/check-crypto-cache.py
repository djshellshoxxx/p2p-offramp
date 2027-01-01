"""Offline correspondence check for the locked G16 npm providers. Never downloads or installs."""
import base64
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import stat
import sys
import tarfile

PROVIDERS = ('@noble/hashes', '@noble/curves')
MAX_LOCK_BYTES = 16 * 1024 * 1024
MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
MAX_MEMBER_BYTES = 8 * 1024 * 1024
MAX_MEMBERS = 4096
_NOFOLLOW_FLAGS = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)


def _assert_real_dir(path: Path, label: str) -> None:
    try:
        info = os.lstat(path)
    except OSError as exc:
        raise ValueError(f'Missing or unreadable directory: {label}') from exc
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
        raise ValueError(f'Directory must not be a symlink: {label}')


def _read_regular_bytes_nofollow(path: Path, max_bytes: int, label: str) -> bytes:
    try:
        initial = os.lstat(path)
    except OSError as exc:
        raise ValueError(f'Missing or unreadable file: {label}') from exc
    if stat.S_ISLNK(initial.st_mode) or not stat.S_ISREG(initial.st_mode):
        raise ValueError(f'Expected regular file (no symlinks or FIFOs): {label}')
    if initial.st_size > max_bytes:
        raise ValueError(f'File exceeds maximum allowed size: {label}')
    try:
        fd = os.open(path, _NOFOLLOW_FLAGS)
    except OSError as exc:
        raise ValueError(f'Unable to open regular file safely: {label}') from exc
    try:
        opened = os.fstat(fd)
        if (not stat.S_ISREG(opened.st_mode) or opened.st_dev != initial.st_dev
                or opened.st_ino != initial.st_ino or opened.st_size != initial.st_size):
            raise ValueError(f'File changed during open: {label}')
        chunks = []
        total = 0
        limit = initial.st_size + 1
        while total < limit:
            chunk = os.read(fd, min(65536, limit - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        after = os.fstat(fd)
        if (total > max_bytes or total != initial.st_size or after.st_dev != initial.st_dev
                or after.st_ino != initial.st_ino or after.st_size != initial.st_size):
            raise ValueError(f'File changed or exceeded size bound during read: {label}')
        return b''.join(chunks)
    finally:
        os.close(fd)


def _validate_archive_parts(raw_name: str, require_file: bool) -> PurePosixPath:
    if not isinstance(raw_name, str) or not raw_name or '\x00' in raw_name or '\\' in raw_name:
        raise ValueError('Unexpected package archive member')
    if raw_name.startswith('/'):
        raise ValueError('Unexpected package archive member')
    raw_segments = raw_name.rstrip('/').split('/') if not require_file else raw_name.split('/')
    if not raw_segments or raw_segments[0] != 'package':
        raise ValueError('Unexpected package archive member')
    if require_file and len(raw_segments) < 2:
        raise ValueError('Unexpected package archive member')
    for seg in raw_segments:
        if seg in ('', '.', '..'):
            raise ValueError('Unexpected package archive member')
    return PurePosixPath(*raw_segments)


def _assert_no_symlink_subdirs(base: Path, rel_parts: tuple[str, ...], label: str) -> None:
    current = base
    for part in rel_parts[:-1]:
        current = current / part
        _assert_real_dir(current, f'{label}/{part}')


def _walk_installed_regular_files(installed: Path, name: str) -> set[str]:
    actual: set[str] = set()
    for dirpath, dirnames, filenames in os.walk(installed, followlinks=False):
        cur_dir = Path(dirpath)
        for dname in dirnames:
            dpath = cur_dir / dname
            info = os.lstat(dpath)
            if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
                raise ValueError('Unexpected symlink or non-directory inside installed provider: ' + name)
        for fname in filenames:
            fpath = cur_dir / fname
            info = os.lstat(fpath)
            if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
                raise ValueError('Unexpected symlink or non-regular file inside installed provider: ' + name)
            actual.add(fpath.relative_to(installed).as_posix())
    return actual


def check_crypto_cache(cache_dir, root=Path('.')) -> dict:
    if not isinstance(cache_dir, (str, os.PathLike)) or not isinstance(root, (str, os.PathLike)):
        raise ValueError('Invalid cache or root path')
    cache_str = os.fspath(cache_dir)
    root_str = os.fspath(root)
    if not cache_str or '\x00' in cache_str or not root_str or '\x00' in root_str:
        raise ValueError('Invalid cache or root path')
    cache = Path(cache_str)
    repo_root = Path(root_str)
    _assert_real_dir(cache, 'cache')

    lock_bytes = _read_regular_bytes_nofollow(repo_root / 'package-lock.json', MAX_LOCK_BYTES, 'package-lock.json')
    try:
        lock = json.loads(lock_bytes.decode('utf-8'))
    except (UnicodeDecodeError, ValueError) as exc:
        raise ValueError('Invalid package-lock.json') from exc
    if not isinstance(lock, dict) or not isinstance(lock.get('packages'), dict):
        raise ValueError('Invalid package-lock.json structure')

    node_modules = repo_root / 'node_modules'
    _assert_real_dir(node_modules, 'node_modules')
    _assert_real_dir(node_modules / '@noble', 'node_modules/@noble')

    results = []
    for name in PROVIDERS:
        pkg_key = 'node_modules/' + name
        entry = lock['packages'].get(pkg_key)
        if not isinstance(entry, dict) or not isinstance(entry.get('integrity'), str) or not isinstance(entry.get('version'), str):
            raise ValueError('Missing locked provider entry: ' + name)
        if '-' not in entry['integrity']:
            raise ValueError('Unexpected locked integrity format: ' + name)
        algorithm, encoded = entry['integrity'].split('-', 1)
        if algorithm != 'sha512':
            raise ValueError('Unexpected locked integrity algorithm')
        try:
            expected = base64.b64decode(encoded, validate=True)
        except Exception as exc:
            raise ValueError('Invalid locked integrity encoding: ' + name) from exc
        if len(expected) != 64:
            raise ValueError('Unexpected locked integrity digest length: ' + name)
        digest = expected.hex()
        archive_rel = ('_cacache', 'content-v2', 'sha512', digest[:2], digest[2:4], digest[4:])
        _assert_no_symlink_subdirs(cache, archive_rel, 'cache')
        archive = cache.joinpath(*archive_rel)
        data = _read_regular_bytes_nofollow(archive, MAX_ARCHIVE_BYTES, f'cached archive for {name}')
        if hashlib.sha512(data).digest() != expected:
            raise ValueError('Cached package does not match locked integrity: ' + name)

        installed = node_modules / name
        _assert_real_dir(installed, pkg_key)
        files = {}
        member_count = 0
        total_bytes = 0
        try:
            with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as tar:
                for member in tar.getmembers():
                    member_count += 1
                    if member_count > MAX_MEMBERS:
                        raise ValueError('Package archive exceeds member limit: ' + name)
                    if member.isdir():
                        _validate_archive_parts(member.name, require_file=False)
                        continue
                    if not member.isfile() or member.size < 0 or member.size > MAX_MEMBER_BYTES:
                        raise ValueError('Unexpected package archive member')
                    total_bytes += member.size
                    if total_bytes > MAX_ARCHIVE_BYTES:
                        raise ValueError('Package archive exceeds extracted byte limit: ' + name)
                    path = _validate_archive_parts(member.name, require_file=True)
                    rel_path = path.relative_to('package')
                    relative = rel_path.as_posix()
                    if relative in files:
                        raise ValueError('Duplicate package archive member: ' + name + '/' + relative)
                    _assert_no_symlink_subdirs(installed, rel_path.parts, pkg_key)
                    target = installed.joinpath(*rel_path.parts)
                    extracted_stream = tar.extractfile(member)
                    if extracted_stream is None:
                        raise ValueError('Unreadable package archive member: ' + name + '/' + relative)
                    with extracted_stream:
                        expected_bytes = extracted_stream.read(MAX_MEMBER_BYTES + 1)
                    if len(expected_bytes) != member.size:
                        raise ValueError('Archive member length mismatch: ' + name + '/' + relative)
                    actual_bytes = _read_regular_bytes_nofollow(target, MAX_MEMBER_BYTES, f'{name}/{relative}')
                    if actual_bytes != expected_bytes:
                        raise ValueError('Installed provider differs from locked package: ' + name + '/' + relative)
                    files[relative] = hashlib.sha256(actual_bytes).hexdigest()
        except tarfile.TarError as exc:
            raise ValueError('Corrupt package archive: ' + name) from exc

        actual_files = _walk_installed_regular_files(installed, name)
        if actual_files != set(files):
            raise ValueError('Unexpected installed provider files: ' + name)
        results.append({
            'package': name,
            'version': entry['version'],
            'lockedIntegrity': entry['integrity'],
            'cachedArchiveSha256': hashlib.sha256(data).hexdigest(),
            'allInstalledFilesMatch': True,
            'files': files,
        })

    return {
        'scope': 'Installed files match retained npm archives and lock; not upstream authenticity or security approval',
        'packageLockSha256': hashlib.sha256(lock_bytes).hexdigest(),
        'providers': results,
    }


def main(argv=None) -> int:
    args = sys.argv[1:] if argv is None else list(argv)
    if len(args) != 1 or not args[0] or '\x00' in args[0]:
        raise SystemExit('Pass an existing npm cache directory.')
    report = check_crypto_cache(args[0])
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0


if __name__ == '__main__':
    sys.exit(main())
