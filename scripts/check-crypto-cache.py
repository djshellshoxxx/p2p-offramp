"""Offline correspondence check for the locked G16 npm providers. Never downloads or installs."""
import base64
import binascii
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import stat
import sys
import tarfile
import zlib

PROVIDERS = ('@noble/hashes', '@noble/curves')
MAX_LOCK_BYTES = 16 * 1024 * 1024
MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024
MAX_MEMBER_BYTES = 8 * 1024 * 1024
MAX_MEMBERS = 4096
MAX_WALK_DEPTH = 64
_FILE_NOFOLLOW_FLAGS = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
_DIR_NOFOLLOW_FLAGS = (
    os.O_RDONLY
    | getattr(os, 'O_DIRECTORY', 0)
    | getattr(os, 'O_NOFOLLOW', 0)
    | getattr(os, 'O_NONBLOCK', 0)
)


class _BoundedReader:
    """Bounds total decompressed bytes read from a streaming gzip object before tarfile consumes it."""

    def __init__(self, stream, max_bytes: int):
        self._stream = stream
        self._max_bytes = max_bytes
        self._total = 0

    def read(self, size: int = -1) -> bytes:
        remaining = self._max_bytes - self._total
        if remaining < 0:
            raise ValueError('Decompressed archive exceeds maximum allowed size')
        request = remaining + 1 if size is None or size < 0 else min(size, remaining + 1)
        chunk = self._stream.read(request)
        if not chunk:
            return b''
        self._total += len(chunk)
        if self._total > self._max_bytes:
            raise ValueError('Decompressed archive exceeds maximum allowed size')
        return chunk


def _open_dir_nofollow(path_or_name, label: str, *, dir_fd=None) -> int:
    try:
        info = os.lstat(path_or_name, dir_fd=dir_fd)
    except OSError as exc:
        raise ValueError(f'Missing or unreadable directory: {label}') from exc
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
        raise ValueError(f'Directory must not be a symlink: {label}')
    try:
        fd = os.open(path_or_name, _DIR_NOFOLLOW_FLAGS, dir_fd=dir_fd)
    except OSError as exc:
        raise ValueError(f'Unable to open directory safely: {label}') from exc
    try:
        opened = os.fstat(fd)
        if not stat.S_ISDIR(opened.st_mode) or opened.st_dev != info.st_dev or opened.st_ino != info.st_ino:
            raise ValueError(f'Directory changed during open: {label}')
        return fd
    except BaseException:
        os.close(fd)
        raise


def _read_regular_bytes_at(dir_fd: int, name: str, max_bytes: int, label: str) -> bytes:
    try:
        initial = os.lstat(name, dir_fd=dir_fd)
    except OSError as exc:
        raise ValueError(f'Missing or unreadable file: {label}') from exc
    if stat.S_ISLNK(initial.st_mode) or not stat.S_ISREG(initial.st_mode):
        raise ValueError(f'Expected regular file (no symlinks or FIFOs): {label}')
    if initial.st_size > max_bytes:
        raise ValueError(f'File exceeds maximum allowed size: {label}')
    try:
        fd = os.open(name, _FILE_NOFOLLOW_FLAGS, dir_fd=dir_fd)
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


def _read_nested_regular_bytes(base_fd: int, parts: tuple[str, ...], max_bytes: int, label: str) -> bytes:
    if not parts:
        raise ValueError(f'Empty relative path: {label}')
    opened_fds: list[int] = []
    cur_fd = base_fd
    try:
        for segment in parts[:-1]:
            next_fd = _open_dir_nofollow(segment, f'{label}/{segment}', dir_fd=cur_fd)
            opened_fds.append(next_fd)
            cur_fd = next_fd
        return _read_regular_bytes_at(cur_fd, parts[-1], max_bytes, label)
    finally:
        for fd in reversed(opened_fds):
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


def _walk_dir_fd_regular_files(dir_fd: int, prefix: PurePosixPath, name: str, out: set[str], depth: int = 0) -> None:
    if depth > MAX_WALK_DEPTH:
        raise ValueError('Installed provider directory depth exceeded: ' + name)
    try:
        entries = os.listdir(dir_fd)
    except OSError as exc:
        raise ValueError('Unreadable directory inside installed provider: ' + name) from exc
    for entry in entries:
        try:
            info = os.lstat(entry, dir_fd=dir_fd)
        except OSError as exc:
            raise ValueError('Unreadable entry inside installed provider: ' + name) from exc
        rel = prefix / entry
        if stat.S_ISLNK(info.st_mode):
            raise ValueError('Unexpected symlink inside installed provider: ' + name)
        if stat.S_ISDIR(info.st_mode):
            sub_fd = _open_dir_nofollow(entry, f'{name}/{rel.as_posix()}', dir_fd=dir_fd)
            try:
                _walk_dir_fd_regular_files(sub_fd, rel, name, out, depth + 1)
            finally:
                os.close(sub_fd)
        elif stat.S_ISREG(info.st_mode):
            out.add(rel.as_posix())
        else:
            raise ValueError('Unexpected non-regular file inside installed provider: ' + name)


def check_crypto_cache(cache_dir, root=Path('.')) -> dict:
    if not isinstance(cache_dir, (str, os.PathLike)) or not isinstance(root, (str, os.PathLike)):
        raise ValueError('Invalid cache or root path')
    cache_str = os.fspath(cache_dir)
    root_str = os.fspath(root)
    if not cache_str or '\x00' in cache_str or not root_str or '\x00' in root_str:
        raise ValueError('Invalid cache or root path')

    cache_fd = _open_dir_nofollow(Path(cache_str), 'cache')
    try:
        root_fd = _open_dir_nofollow(Path(root_str), 'root')
        try:
            lock_bytes = _read_regular_bytes_at(root_fd, 'package-lock.json', MAX_LOCK_BYTES, 'package-lock.json')
            try:
                lock = json.loads(lock_bytes.decode('utf-8'))
            except (UnicodeDecodeError, ValueError) as exc:
                raise ValueError('Invalid package-lock.json') from exc
            if not isinstance(lock, dict) or not isinstance(lock.get('packages'), dict):
                raise ValueError('Invalid package-lock.json structure')

            node_modules_fd = _open_dir_nofollow('node_modules', 'node_modules', dir_fd=root_fd)
            try:
                noble_fd = _open_dir_nofollow('@noble', 'node_modules/@noble', dir_fd=node_modules_fd)
                try:
                    results = []
                    for name in PROVIDERS:
                        pkg_key = 'node_modules/' + name
                        pkg_leaf = name.split('/', 1)[1]
                        entry = lock['packages'].get(pkg_key)
                        if (not isinstance(entry, dict) or not isinstance(entry.get('integrity'), str)
                                or not isinstance(entry.get('version'), str)):
                            raise ValueError('Missing locked provider entry: ' + name)
                        if '-' not in entry['integrity']:
                            raise ValueError('Unexpected locked integrity format: ' + name)
                        algorithm, encoded = entry['integrity'].split('-', 1)
                        if algorithm != 'sha512':
                            raise ValueError('Unexpected locked integrity algorithm')
                        try:
                            expected = base64.b64decode(encoded, validate=True)
                        except (binascii.Error, ValueError) as exc:
                            raise ValueError('Invalid locked integrity encoding: ' + name) from exc
                        if len(expected) != 64:
                            raise ValueError('Unexpected locked integrity digest length: ' + name)
                        digest = expected.hex()
                        archive_parts = ('_cacache', 'content-v2', 'sha512', digest[:2], digest[2:4], digest[4:])
                        data = _read_nested_regular_bytes(cache_fd, archive_parts, MAX_ARCHIVE_BYTES, f'cached archive for {name}')
                        if hashlib.sha512(data).digest() != expected:
                            raise ValueError('Cached package does not match locked integrity: ' + name)

                        installed_fd = _open_dir_nofollow(pkg_leaf, pkg_key, dir_fd=noble_fd)
                        try:
                            files: dict[str, str] = {}
                            member_count = 0
                            total_bytes = 0
                            try:
                                with gzip.GzipFile(fileobj=io.BytesIO(data), mode='rb') as gz_stream:
                                    bounded_gz = _BoundedReader(gz_stream, MAX_DECOMPRESSED_BYTES)
                                    with tarfile.open(fileobj=bounded_gz, mode='r|') as tar:
                                        for member in tar:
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
                                            extracted_stream = tar.extractfile(member)
                                            if extracted_stream is None:
                                                raise ValueError('Unreadable package archive member: ' + name + '/' + relative)
                                            with extracted_stream:
                                                expected_bytes = extracted_stream.read(member.size + 1)
                                            if len(expected_bytes) != member.size:
                                                raise ValueError('Archive member length mismatch: ' + name + '/' + relative)
                                            actual_bytes = _read_nested_regular_bytes(
                                                installed_fd, rel_path.parts, MAX_MEMBER_BYTES, f'{name}/{relative}',
                                            )
                                            if actual_bytes != expected_bytes:
                                                raise ValueError('Installed provider differs from locked package: ' + name + '/' + relative)
                                            files[relative] = hashlib.sha256(actual_bytes).hexdigest()
                            except (tarfile.TarError, gzip.BadGzipFile, zlib.error, EOFError, OSError) as exc:
                                raise ValueError('Corrupt package archive: ' + name) from exc

                            if not files:
                                raise ValueError('Package archive contains no files: ' + name)
                            actual_files: set[str] = set()
                            _walk_dir_fd_regular_files(installed_fd, PurePosixPath(), name, actual_files)
                            if actual_files != set(files):
                                raise ValueError('Unexpected installed provider files: ' + name)
                        finally:
                            os.close(installed_fd)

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
                finally:
                    os.close(noble_fd)
            finally:
                os.close(node_modules_fd)
        finally:
            os.close(root_fd)
    finally:
        os.close(cache_fd)


def main(argv=None) -> int:
    args = sys.argv[1:] if argv is None else list(argv)
    if len(args) != 1 or not args[0] or '\x00' in args[0]:
        raise SystemExit('Pass an existing npm cache directory.')
    report = check_crypto_cache(args[0])
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0


if __name__ == '__main__':
    sys.exit(main())
