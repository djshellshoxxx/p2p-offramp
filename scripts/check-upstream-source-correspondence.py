#!/usr/bin/env python3
"""Offline comparison to retained GitHub source-tree metadata; never fetches or executes provider source."""
from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
from pathlib import Path, PurePath
import re
import stat
import sys
import unicodedata


DEFAULT_EVIDENCE_PATH = 'docs/evidence/g06-official-source-tree-20261026.json'
MAX_EVIDENCE_BYTES = 4 * 1024 * 1024
MAX_FILE_BYTES = 4 * 1024 * 1024
MAX_PACKAGES = 256
MAX_FILES_PER_PACKAGE = 4096
MAX_WALK_ENTRIES = 65536
MAX_WALK_DEPTH = 64
MAX_PACKAGE_NAME_LEN = 214
MAX_PATH_LEN = 512

UNSCOPED_PKG_RE = re.compile(r'^[a-z0-9][a-z0-9._-]{0,213}\Z')
SCOPED_PKG_RE = re.compile(r'^@[a-z0-9][a-z0-9._-]{0,211}/[a-z0-9][a-z0-9._-]{0,211}\Z')
SHA1_HEX_RE = re.compile(r'^[0-9a-f]{40}\Z')
WINDOWS_DRIVE_RE = re.compile(r'^[A-Za-z]:')
FORBIDDEN_UNICODE_CATEGORIES = frozenset({'Cc', 'Cf', 'Cs', 'Zl', 'Zp'})

O_BINARY = getattr(os, 'O_BINARY', 0)
SUPPORTS_DIR_FD = (
    os.name != 'nt'
    and hasattr(os, 'O_DIRECTORY')
    and hasattr(os, 'O_NOFOLLOW')
    and os.open in os.supports_dir_fd
    and os.lstat in os.supports_dir_fd
    and os.scandir in os.supports_fd
)


def _has_forbidden_chars(value: str) -> bool:
    for ch in value:
        code = ord(ch)
        if code < 0x20 or 0x7F <= code <= 0x9F or 0xD800 <= code <= 0xDFFF:
            return True
        if unicodedata.category(ch) in FORBIDDEN_UNICODE_CATEGORIES:
            return True
    return False


def _is_symlink_or_reparse(st: os.stat_result) -> bool:
    if stat.S_ISLNK(st.st_mode):
        return True
    return bool(getattr(st, 'st_reparse_tag', 0))


def _is_junction_path(path: Path) -> bool:
    isjunction = getattr(os.path, 'isjunction', None)
    if callable(isjunction):
        try:
            return bool(isjunction(path))
        except OSError:
            return True
    return False


def _is_symlink_or_junction_entry(entry: os.DirEntry[str]) -> bool:
    if entry.is_symlink():
        return True
    is_junction = getattr(entry, 'is_junction', None)
    if callable(is_junction):
        try:
            if is_junction():
                return True
        except OSError:
            return True
    return False


def _resolve_strict(path: Path, label: str) -> Path:
    try:
        return path.resolve(strict=True)
    except (OSError, RuntimeError) as exc:
        raise ValueError(f'Unable to resolve path safely: {label!r}') from exc


def _resolve_root(root: Path) -> Path:
    raw = str(root)
    if '\x00' in raw or _has_forbidden_chars(raw):
        raise ValueError(f'Invalid repository root path: {raw!r}')
    resolved = _resolve_strict(root, raw)
    if not resolved.is_dir():
        raise ValueError(f'Repository root is not a directory: {raw!r}')
    return resolved


def _validate_rel_parts(parts: tuple[str, ...], label: str) -> None:
    if not parts or WINDOWS_DRIVE_RE.match(parts[0]):
        raise ValueError(f'Invalid relative path: {label!r}')
    for part in parts:
        if (
            part in ('', '.', '..')
            or '/' in part
            or '\\' in part
            or ':' in part
            or part.endswith('.')
            or part.endswith(' ')
            or _has_forbidden_chars(part)
        ):
            raise ValueError(f'Invalid relative path: {label!r}')


def _parse_evidence_rel(evidence_rel: str | PurePath) -> tuple[str, ...]:
    if isinstance(evidence_rel, str):
        raw = evidence_rel
        if (
            not raw
            or len(raw) > MAX_PATH_LEN
            or '\\' in raw
            or raw.startswith('/')
            or raw.endswith('/')
            or WINDOWS_DRIVE_RE.match(raw)
            or _has_forbidden_chars(raw)
        ):
            raise ValueError(f'Evidence path must be a safe repository-relative path: {raw!r}')
        parts = tuple(raw.split('/'))
        _validate_rel_parts(parts, raw)
        return parts
    if isinstance(evidence_rel, PurePath):
        raw = str(evidence_rel)
        if (
            not raw
            or len(raw) > MAX_PATH_LEN
            or evidence_rel.is_absolute()
            or evidence_rel.drive
            or evidence_rel.root
            or _has_forbidden_chars(raw)
        ):
            raise ValueError(f'Evidence path must be a safe repository-relative path: {raw!r}')
        parts = evidence_rel.parts
        _validate_rel_parts(parts, raw)
        return parts
    raise ValueError(f'Evidence path must be a string or PurePath: {evidence_rel!r}')


def _open_rel_dir_fd(anchor: Path, dir_parts: tuple[str, ...]) -> int:
    """Walk dir_parts below anchor strictly via dir_fd + O_NOFOLLOW."""
    cur_fd = os.open(anchor, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in dir_parts:
            next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=cur_fd)
            os.close(cur_fd)
            cur_fd = next_fd
        return cur_fd
    except Exception:
        os.close(cur_fd)
        raise


def _read_fd_bounded(fd: int, expected_st: os.stat_result, rel_posix: str, max_bytes: int) -> bytes:
    try:
        fd_st = os.fstat(fd)
    except OSError as exc:
        raise ValueError(f'Unable to inspect open file descriptor: {rel_posix!r}') from exc
    if (
        not stat.S_ISREG(fd_st.st_mode)
        or fd_st.st_size > max_bytes
        or (fd_st.st_dev, fd_st.st_ino) != (expected_st.st_dev, expected_st.st_ino)
    ):
        raise ValueError(f'File changed or is non-regular: {rel_posix!r}')
    chunks: list[bytes] = []
    total = 0
    while True:
        try:
            chunk = os.read(fd, 65536)
        except OSError as exc:
            raise ValueError(f'Unable to read file safely: {rel_posix!r}') from exc
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise ValueError(f'File exceeds {max_bytes} bytes: {rel_posix!r}')
        chunks.append(chunk)
    return b''.join(chunks)


def _assert_safe_fallback_dir(root_resolved: Path, target_dir: Path, expected_parts: tuple[str, ...], label: str) -> None:
    if _is_junction_path(target_dir):
        raise ValueError(f'Junction or symlinked directory refused: {label!r}')
    try:
        st = os.lstat(target_dir)
    except OSError as exc:
        raise ValueError(f'Missing, non-directory, or symlinked directory refused: {label!r}') from exc
    if _is_symlink_or_reparse(st) or not stat.S_ISDIR(st.st_mode):
        raise ValueError(f'Non-directory or symlinked directory refused: {label!r}')
    resolved = _resolve_strict(target_dir, label)
    try:
        rel_resolved = resolved.relative_to(root_resolved)
    except ValueError as exc:
        raise ValueError(f'Directory escaped repository root: {label!r}') from exc
    if resolved != target_dir or rel_resolved.parts != expected_parts:
        raise ValueError(f'Directory resolved through symlink or junction: {label!r}')


def _read_rel_file_bounded(root_resolved: Path, rel_parts: tuple[str, ...], max_bytes: int) -> bytes:
    rel_posix = '/'.join(rel_parts)
    _validate_rel_parts(rel_parts, rel_posix)
    dir_parts = rel_parts[:-1]
    leaf_name = rel_parts[-1]

    if SUPPORTS_DIR_FD:
        try:
            parent_fd = _open_rel_dir_fd(root_resolved, dir_parts)
        except OSError as exc:
            raise ValueError(f'Missing, non-directory, or symlinked ancestor refused: {rel_posix!r}') from exc
        try:
            try:
                leaf_st = os.lstat(leaf_name, dir_fd=parent_fd)
            except OSError as exc:
                raise ValueError(f'Unable to stat file: {rel_posix!r}') from exc
            if _is_symlink_or_reparse(leaf_st) or not stat.S_ISREG(leaf_st.st_mode):
                raise ValueError(f'Non-regular or symlink file refused: {rel_posix!r}')
            if leaf_st.st_size > max_bytes:
                raise ValueError(f'File exceeds {max_bytes} bytes: {rel_posix!r}')
            flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, 'O_NONBLOCK', 0) | O_BINARY
            try:
                fd = os.open(leaf_name, flags, dir_fd=parent_fd)
            except OSError as exc:
                raise ValueError(f'Unable to open file safely: {rel_posix!r}') from exc
            try:
                data = _read_fd_bounded(fd, leaf_st, rel_posix, max_bytes)
                try:
                    post_st = os.lstat(leaf_name, dir_fd=parent_fd)
                    fd_st = os.fstat(fd)
                except OSError as exc:
                    raise ValueError(f'Unable to verify file identity after read: {rel_posix!r}') from exc
                if (
                    _is_symlink_or_reparse(post_st)
                    or not stat.S_ISREG(post_st.st_mode)
                    or (post_st.st_dev, post_st.st_ino) != (fd_st.st_dev, fd_st.st_ino)
                ):
                    raise ValueError(f'File changed during read: {rel_posix!r}')
                return data
            finally:
                os.close(fd)
        finally:
            os.close(parent_fd)

    current = root_resolved
    for idx, part in enumerate(dir_parts):
        current = current / part
        _assert_safe_fallback_dir(root_resolved, current, dir_parts[: idx + 1], rel_posix)
    target = current / leaf_name
    if _is_junction_path(target):
        raise ValueError(f'Junction or symlink file refused: {rel_posix!r}')
    try:
        leaf_st = os.lstat(target)
    except OSError as exc:
        raise ValueError(f'Unable to stat file: {rel_posix!r}') from exc
    if _is_symlink_or_reparse(leaf_st) or not stat.S_ISREG(leaf_st.st_mode):
        raise ValueError(f'Non-regular or symlink file refused: {rel_posix!r}')
    if leaf_st.st_size > max_bytes:
        raise ValueError(f'File exceeds {max_bytes} bytes: {rel_posix!r}')
    pre_resolved = _resolve_strict(target, rel_posix)
    try:
        pre_rel = pre_resolved.relative_to(root_resolved)
    except ValueError as exc:
        raise ValueError(f'File resolved outside repository root: {rel_posix!r}') from exc
    if pre_resolved != target or pre_rel.parts != rel_parts:
        raise ValueError(f'File resolved through symlink or junction: {rel_posix!r}')

    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0) | O_BINARY
    try:
        fd = os.open(target, flags)
    except OSError as exc:
        raise ValueError(f'Unable to open file safely: {rel_posix!r}') from exc
    try:
        data = _read_fd_bounded(fd, leaf_st, rel_posix, max_bytes)
        try:
            fd_st = os.fstat(fd)
            post_st = os.lstat(target)
        except OSError as exc:
            raise ValueError(f'Unable to verify file identity after read: {rel_posix!r}') from exc
        resolved = _resolve_strict(target, rel_posix)
        try:
            post_rel = resolved.relative_to(root_resolved)
        except ValueError as exc:
            raise ValueError(f'File resolved outside repository root: {rel_posix!r}') from exc
        if (
            resolved != target
            or post_rel.parts != rel_parts
            or _is_symlink_or_reparse(post_st)
            or not stat.S_ISREG(post_st.st_mode)
            or (post_st.st_dev, post_st.st_ino) != (fd_st.st_dev, fd_st.st_ino)
        ):
            raise ValueError(f'File changed during read: {rel_posix!r}')
        return data
    finally:
        os.close(fd)


def _no_duplicate_keys(pairs: list[tuple[str, object]]) -> dict[str, object]:
    out: dict[str, object] = {}
    for key, val in pairs:
        if key in out:
            raise ValueError(f'Duplicate JSON key refused: {key!r}')
        out[key] = val
    return out


def _reject_json_constant(token: str) -> object:
    raise ValueError(f'Non-standard JSON constant refused: {token!r}')


def _parse_json_strict(raw_bytes: bytes, label: str) -> object:
    if raw_bytes.startswith(b'\xef\xbb\xbf'):
        raise ValueError(f'UTF-8 BOM refused in JSON evidence: {label!r}')
    try:
        text = raw_bytes.decode('utf-8', errors='strict')
    except UnicodeDecodeError as exc:
        raise ValueError(f'Evidence file is not valid UTF-8: {label!r}') from exc
    try:
        return json.loads(
            text,
            object_pairs_hook=_no_duplicate_keys,
            parse_constant=_reject_json_constant,
        )
    except (json.JSONDecodeError, RecursionError) as exc:
        raise ValueError(f'Invalid evidence JSON: {label!r}') from exc


def _validate_non_empty_text(value: object, max_len: int, label: str) -> str:
    if not isinstance(value, str) or not value or len(value) > max_len or not value.strip() or _has_forbidden_chars(value):
        raise ValueError(f'Invalid {label}')
    return value


def _validate_package_name(value: object) -> tuple[str, tuple[str, ...]]:
    if not isinstance(value, str) or not value or len(value) > MAX_PACKAGE_NAME_LEN:
        raise ValueError(f'Invalid npm package name: {value!r}')
    if value.startswith('@'):
        if not SCOPED_PKG_RE.match(value):
            raise ValueError(f'Invalid scoped npm package name: {value!r}')
        scope, name = value.split('/')
        parts = (scope, name)
    else:
        if not UNSCOPED_PKG_RE.match(value):
            raise ValueError(f'Invalid npm package name: {value!r}')
        parts = (value,)
    _validate_rel_parts(parts, value)
    return value, parts


def _validate_tree_path(value: object) -> str:
    if (
        not isinstance(value, str)
        or not value
        or len(value) > MAX_PATH_LEN
        or '\\' in value
        or value.startswith('/')
        or value.endswith('/')
        or _has_forbidden_chars(value)
    ):
        raise ValueError(f'Invalid recorded tree path: {value!r}')
    parts = tuple(value.split('/'))
    _validate_rel_parts(parts, value)
    if value == 'LICENSE':
        return value
    if parts[0] == 'src' and len(parts) >= 2 and parts[-1].endswith('.ts') and len(parts[-1]) > 3:
        return value
    raise ValueError(f'Recorded tree path outside allowed src/**/*.ts and LICENSE scope: {value!r}')


def _parse_sources(raw: object) -> list[tuple[str, tuple[str, ...], str, str, dict[str, str]]]:
    if not isinstance(raw, list) or not raw:
        raise ValueError('Evidence JSON must be a non-empty list of package records')
    if len(raw) > MAX_PACKAGES:
        raise ValueError(f'Evidence package count exceeds limit ({MAX_PACKAGES})')
    parsed: list[tuple[str, tuple[str, ...], str, str, dict[str, str]]] = []
    seen_packages: set[str] = set()
    for item in raw:
        if not isinstance(item, dict) or set(item.keys()) != {'package', 'commit', 'source', 'tree'}:
            raise ValueError('Evidence package record must contain exact keys: package, commit, source, tree')
        pkg_name, pkg_parts = _validate_package_name(item['package'])
        if pkg_name in seen_packages:
            raise ValueError(f'Duplicate package entry in evidence: {pkg_name!r}')
        seen_packages.add(pkg_name)
        commit = _validate_non_empty_text(item['commit'], 256, 'commit')
        source = _validate_non_empty_text(item['source'], 2048, 'source')
        tree_raw = item['tree']
        if not isinstance(tree_raw, list) or not tree_raw:
            raise ValueError(f'Package tree must be a non-empty list: {pkg_name!r}')
        if len(tree_raw) > MAX_FILES_PER_PACKAGE:
            raise ValueError(f'Package tree exceeds file limit ({MAX_FILES_PER_PACKAGE}): {pkg_name!r}')
        remote: dict[str, str] = {}
        for entry in tree_raw:
            if not isinstance(entry, dict) or set(entry.keys()) != {'path', 'gitBlobSha1'}:
                raise ValueError(f'Tree entry must contain exact keys path and gitBlobSha1: {pkg_name!r}')
            rel_path = _validate_tree_path(entry['path'])
            if rel_path in remote:
                raise ValueError(f'Duplicate recorded tree path in {pkg_name!r}: {rel_path!r}')
            blob_sha1 = entry['gitBlobSha1']
            if not isinstance(blob_sha1, str) or not SHA1_HEX_RE.match(blob_sha1):
                raise ValueError(f'Invalid gitBlobSha1 for {pkg_name!r}/{rel_path!r}')
            remote[rel_path] = blob_sha1
        parsed.append((pkg_name, pkg_parts, commit, source, remote))
    return parsed


def _walk_src_ts_files(root_resolved: Path, pkg_parts: tuple[str, ...]) -> list[tuple[str, ...]]:
    src_prefix = ('node_modules', *pkg_parts, 'src')
    found: list[tuple[str, ...]] = []
    seen_entries = 0

    def bump_entries() -> None:
        nonlocal seen_entries
        seen_entries += 1
        if seen_entries > MAX_WALK_ENTRIES:
            raise ValueError(f'Package source walk exceeds entry limit ({MAX_WALK_ENTRIES})')

    def collect_children(scandir_target: int | Path, cur_label: str) -> list[os.DirEntry[str]]:
        children: list[os.DirEntry[str]] = []
        try:
            with os.scandir(scandir_target) as entries:
                for entry in entries:
                    bump_entries()
                    children.append(entry)
        except OSError as exc:
            raise ValueError(f'Unable to scan package source directory: {cur_label!r}') from exc
        children.sort(key=lambda e: e.name)
        return children

    if SUPPORTS_DIR_FD:
        try:
            init_fd = _open_rel_dir_fd(root_resolved, src_prefix)
        except OSError as exc:
            raise ValueError(f'Missing, non-directory, or symlinked source tree refused: {"/".join(src_prefix)!r}') from exc
        os.close(init_fd)

        stack: list[tuple[str, ...]] = [()]
        while stack:
            rel_under_src = stack.pop()
            cur_rel = (*src_prefix, *rel_under_src)
            cur_label = '/'.join(cur_rel)
            try:
                cur_fd = _open_rel_dir_fd(root_resolved, cur_rel)
            except OSError as exc:
                raise ValueError(f'Symlink or invalid directory in package source tree refused: {cur_label!r}') from exc
            try:
                children = collect_children(cur_fd, cur_label)
                subdirs: list[tuple[str, ...]] = []
                for entry in children:
                    name = entry.name
                    if (
                        name in ('', '.', '..')
                        or '/' in name
                        or '\\' in name
                        or ':' in name
                        or name.endswith('.')
                        or name.endswith(' ')
                        or _has_forbidden_chars(name)
                    ):
                        raise ValueError(f'Unsafe filename in package source tree refused: {name!r}')
                    child_under_src = (*rel_under_src, name)
                    rel_display = '/'.join(('src', *child_under_src))
                    if _is_symlink_or_junction_entry(entry):
                        raise ValueError(f'Symlink in package source tree refused: {rel_display!r}')
                    if entry.is_dir(follow_symlinks=False):
                        if name.lower().endswith('.ts'):
                            raise ValueError(f'Directory impersonating TypeScript source file refused: {rel_display!r}')
                        if len(child_under_src) > MAX_WALK_DEPTH:
                            raise ValueError(f'Package source directory depth exceeds limit ({MAX_WALK_DEPTH}): {rel_display!r}')
                        subdirs.append(child_under_src)
                    elif name.lower().endswith('.ts'):
                        if not entry.is_file(follow_symlinks=False):
                            raise ValueError(f'Non-regular TypeScript source file refused: {rel_display!r}')
                        found.append(('src', *child_under_src))
                        if len(found) > MAX_FILES_PER_PACKAGE:
                            raise ValueError(f'TypeScript source count exceeds limit ({MAX_FILES_PER_PACKAGE})')
                stack.extend(reversed(subdirs))
            finally:
                os.close(cur_fd)
    else:
        current = root_resolved
        for idx, part in enumerate(src_prefix):
            current = current / part
            _assert_safe_fallback_dir(root_resolved, current, src_prefix[: idx + 1], '/'.join(src_prefix))
        src_root = current
        stack_paths: list[tuple[str, ...]] = [()]
        while stack_paths:
            rel_under_src = stack_paths.pop()
            cur_dir = src_root.joinpath(*rel_under_src)
            cur_parts = (*src_prefix, *rel_under_src)
            cur_label = '/'.join(cur_parts)
            _assert_safe_fallback_dir(root_resolved, cur_dir, cur_parts, cur_label)
            children = collect_children(cur_dir, cur_label)
            subdirs_fb: list[tuple[str, ...]] = []
            for entry in children:
                name = entry.name
                if (
                    name in ('', '.', '..')
                    or '/' in name
                    or '\\' in name
                    or ':' in name
                    or name.endswith('.')
                    or name.endswith(' ')
                    or _has_forbidden_chars(name)
                ):
                    raise ValueError(f'Unsafe filename in package source tree refused: {name!r}')
                child_under_src = (*rel_under_src, name)
                rel_display = '/'.join(('src', *child_under_src))
                if _is_symlink_or_junction_entry(entry):
                    raise ValueError(f'Symlink or junction in package source tree refused: {rel_display!r}')
                try:
                    entry_st = entry.stat(follow_symlinks=False)
                except OSError as exc:
                    raise ValueError(f'Unable to stat package source entry: {rel_display!r}') from exc
                if _is_symlink_or_reparse(entry_st):
                    raise ValueError(f'Symlink or reparse point in package source tree refused: {rel_display!r}')
                if stat.S_ISDIR(entry_st.st_mode):
                    if name.lower().endswith('.ts'):
                        raise ValueError(f'Directory impersonating TypeScript source file refused: {rel_display!r}')
                    if len(child_under_src) > MAX_WALK_DEPTH:
                        raise ValueError(f'Package source directory depth exceeds limit ({MAX_WALK_DEPTH}): {rel_display!r}')
                    subdirs_fb.append(child_under_src)
                elif name.lower().endswith('.ts'):
                    if not stat.S_ISREG(entry_st.st_mode):
                        raise ValueError(f'Non-regular TypeScript source file refused: {rel_display!r}')
                    found.append(('src', *child_under_src))
                    if len(found) > MAX_FILES_PER_PACKAGE:
                        raise ValueError(f'TypeScript source count exceeds limit ({MAX_FILES_PER_PACKAGE})')
            stack_paths.extend(reversed(subdirs_fb))

    # Component-tuple sort matches POSIX Path sort order deterministically across platforms.
    found.sort()
    return found


def verify_correspondence(
    root: Path | None = None,
    evidence_rel: str | PurePath = DEFAULT_EVIDENCE_PATH,
) -> list[dict[str, object]]:
    root_resolved = _resolve_root(Path.cwd() if root is None else root)
    evidence_parts = _parse_evidence_rel(evidence_rel)
    evidence_bytes = _read_rel_file_bounded(root_resolved, evidence_parts, MAX_EVIDENCE_BYTES)
    sources = _parse_sources(_parse_json_strict(evidence_bytes, '/'.join(evidence_parts)))

    results: list[dict[str, object]] = []
    for pkg_name, pkg_parts, commit, source, remote in sources:
        pkg_prefix = ('node_modules', *pkg_parts)
        ts_files = _walk_src_ts_files(root_resolved, pkg_parts)
        target_files = [*ts_files, ('LICENSE',)]
        files: list[dict[str, str]] = []
        checked: set[str] = set()
        for rel_parts in target_files:
            name = '/'.join(rel_parts)
            data = _read_rel_file_bounded(root_resolved, (*pkg_prefix, *rel_parts), MAX_FILE_BYTES)
            blob = hashlib.sha1(b'blob ' + str(len(data)).encode('ascii') + b'\0' + data).hexdigest()
            expected = remote.get(name)
            if expected is None or not hmac.compare_digest(expected, blob):
                raise ValueError(f'Packaged source differs from recorded upstream commit: {name!r}')
            checked.add(name)
            files.append({'path': name, 'gitBlobSha1': blob, 'sha256': hashlib.sha256(data).hexdigest()})
        missing = remote.keys() - checked
        if missing:
            missing_desc = ', '.join(repr(m) for m in sorted(missing))
            raise ValueError(f'Missing recorded source files in {pkg_name!r}: {missing_desc}')
        results.append({
            'package': pkg_name,
            'commit': commit,
            'source': source,
            'allIncludedTypeScriptAndLicenseMatch': True,
            'files': files,
        })
    return results


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=None)
    parser.add_argument('--evidence', type=str, default=DEFAULT_EVIDENCE_PATH)
    args = parser.parse_args(argv)
    try:
        results = verify_correspondence(root=args.root, evidence_rel=args.evidence)
    except (ValueError, OSError) as exc:
        print(f'source-correspondence error: {exc}', file=sys.stderr)
        return 1
    print(json.dumps(results, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
