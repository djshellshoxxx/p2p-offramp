#!/usr/bin/env python3
"""Inventory specification readiness. Structure is evidence, never approval."""
from __future__ import annotations
import argparse
from collections import Counter
from dataclasses import asdict, dataclass
import json
import os
from pathlib import Path
import re
import secrets
import stat
import sys
from urllib.parse import quote, unquote, urlsplit


MAX_SPEC_BYTES = 4 * 1024 * 1024
MAX_SPECS = 4096
MAX_WALK_ENTRIES = 65536
BACKTICK_RUN_RE = re.compile(r'`+')
FENCE_RE = re.compile(r'^ {0,3}(`{3,}|~{3,})')
STATUS_LINE_RE = re.compile(r'^[ \t]*(?:-[ \t]*)?(?:\*\*)?Status:(?:\*\*)?[ \t]*([^\n]+)\Z', re.I)
STATUS_TABLE_RE = re.compile(r'^\|[ \t]*Status[ \t]*\|[ \t]*([^|\n \t][^|\n]*)\|[ \t]*\Z', re.I)
SECTION_HEADING_RE = re.compile(r'^##[ \t]+([1-7])\.[ \t]+')
TOP_SPEC_DIR_RE = re.compile(r'^[0-9]{2}_[^\n]+\Z')
SPEC_FILE_RE = re.compile(r'^spec-[^\n]+\.md\Z')
WINDOWS_DRIVE_RE = re.compile(r'^[A-Za-z]:')
O_BINARY = getattr(os, 'O_BINARY', 0)
SUPPORTS_DIR_FD = (
    os.name != 'nt'
    and hasattr(os, 'O_DIRECTORY')
    and hasattr(os, 'O_NOFOLLOW')
    and os.open in os.supports_dir_fd
    and os.lstat in os.supports_dir_fd
    and (os.replace in os.supports_dir_fd or os.rename in os.supports_dir_fd)
    and os.unlink in os.supports_dir_fd
    and os.mkdir in os.supports_dir_fd
)
_DIR_FD_REPLACE = os.replace if os.replace in os.supports_dir_fd else os.rename


def _match_optional_title_and_close(
    paragraph: str,
    pos: int,
    n: int,
    quote_fail_horizon: int,
) -> tuple[int, int]:
    """Match optional whitespace + double-quoted title + ')' at pos. Returns (end_idx_or_-1, updated_quote_fail_horizon)."""
    if pos >= n:
        return -1, quote_fail_horizon
    if paragraph[pos] == ')':
        return pos + 1, quote_fail_horizon
    if not paragraph[pos].isspace():
        return -1, quote_fail_horizon
    ws = pos
    while ws < n and paragraph[ws].isspace():
        ws += 1
    if ws >= n or paragraph[ws] != '"':
        return -1, quote_fail_horizon
    q = ws + 1
    if q < quote_fail_horizon:
        return -1, quote_fail_horizon
    while q < n:
        c = paragraph[q]
        if c == '\\':
            if q + 1 < n and paragraph[q + 1] != '\n':
                q += 2
                continue
            return -1, max(quote_fail_horizon, q + 1)
        if c == '\n':
            return -1, max(quote_fail_horizon, q)
        if c == '"':
            if q + 1 < n and paragraph[q + 1] == ')':
                return q + 2, quote_fail_horizon
            return -1, quote_fail_horizon
        q += 1
    return -1, n


def inline_links(body: str):
    """Yield ordinary inline destinations with balanced labels in the same paragraph (strict O(N))."""
    normalized = body.replace('\r\n', '\n').replace('\r', '\n')
    for paragraph in re.split(r'\n[ \t]*\n', normalized):
        runs_by_len: dict[int, list[tuple[int, int]]] = {}
        for match in BACKTICK_RUN_RE.finditer(paragraph):
            runs_by_len.setdefault(match.end() - match.start(), []).append((match.start(), match.end()))
        cursors: dict[int, int] = {length: 0 for length in runs_by_len}
        n = len(paragraph)
        # Precompute exact balanced parenthesis matches within every whitespace-delimited token
        # in one O(N) pass so unbalanced '(' can never corrupt destinations or swallow links.
        match_rparen: dict[int, int] = {}
        unmatched_tok_end: dict[int, int] = {}
        t = 0
        while t < n:
            if paragraph[t].isspace():
                t += 1
                continue
            pstack: list[int] = []
            while t < n and not paragraph[t].isspace():
                c = paragraph[t]
                if c == '(':
                    pstack.append(t)
                elif c == ')' and pstack:
                    match_rparen[pstack.pop()] = t
                t += 1
            if pstack:
                # Only the rightmost unmatched '(' in the token has strictly balanced parens
                # in paragraph[lp + 1 : t]; earlier unmatched '(' contain this later '('.
                unmatched_tok_end[pstack[-1]] = t

        depth = 0
        i = 0
        next_rparen = paragraph.find(')')
        angle_fail_horizon = -1
        quote_fail_horizon = -1
        while i < n:
            ch = paragraph[i]
            if ch == '\\':
                i += 2 if i + 1 < n and paragraph[i + 1] != '\n' else 1
            elif ch == '`':
                j = i + 1
                while j < n and paragraph[j] == '`':
                    j += 1
                k = j - i
                runs = runs_by_len.get(k)
                if runs is None:
                    i = j
                    continue
                ptr = cursors[k]
                while ptr < len(runs) and runs[ptr][0] < j:
                    ptr += 1
                if ptr < len(runs):
                    cursors[k] = ptr + 1
                    i = runs[ptr][1]
                else:
                    cursors[k] = ptr
                    i = j
            elif ch == '[':
                depth += 1
                i += 1
            elif ch == ']' and depth:
                depth -= 1
                i += 1
                if i < n and paragraph[i] == '(' and next_rparen != -1:
                    if i > next_rparen:
                        next_rparen = paragraph.find(')', i)
                        if next_rparen == -1:
                            continue
                    pos = i + 1
                    if pos >= n:
                        continue
                    if paragraph[pos] == '<':
                        if pos >= angle_fail_horizon:
                            p = pos + 1
                            while p < n and paragraph[p] not in ('>', '<', '\n'):
                                if paragraph[p] == '\\' and p + 1 < n and paragraph[p + 1] != '\n':
                                    p += 2
                                else:
                                    p += 1
                            if p < n and paragraph[p] == '>':
                                end_idx, quote_fail_horizon = _match_optional_title_and_close(
                                    paragraph, p + 1, n, quote_fail_horizon
                                )
                                if end_idx != -1 and p > pos + 1:
                                    yield paragraph[pos + 1:p]
                                    i = end_idx
                            else:
                                angle_fail_horizon = max(angle_fail_horizon, p)
                    else:
                        rp = match_rparen.get(i)
                        if rp is not None:
                            if rp > pos:
                                yield paragraph[pos:rp]
                                i = rp + 1
                        else:
                            tok_end = unmatched_tok_end.get(i)
                            if tok_end is not None and tok_end > pos:
                                end_idx, quote_fail_horizon = _match_optional_title_and_close(
                                    paragraph, tok_end, n, quote_fail_horizon
                                )
                                if end_idx != -1:
                                    yield paragraph[pos:tok_end]
                                    i = end_idx
            else:
                i += 1


@dataclass(frozen=True)
class Spec:
    path: str
    status: str
    category: str
    missing_sections: list[int]
    broken_links: list[str]


def prose(text: str) -> str:
    """Exclude CommonMark §4.5 fenced examples from metadata and heading checks."""
    lines, fence, marker, width = [], False, '', 0
    normalized = text.replace('\r\n', '\n').replace('\r', '\n')
    for line in normalized.split('\n'):
        m = FENCE_RE.match(line)
        if m:
            if not fence:
                # CommonMark §4.5: backtick fence info strings cannot contain backticks.
                if m.group(1)[0] == '`' and '`' in line[m.end():]:
                    lines.append(line)
                    continue
                fence, marker, width = True, m.group(1)[0], len(m.group(1))
            elif m.group(1)[0] == marker and len(m.group(1)) >= width and line[m.end():].strip(' \t') == '':
                fence = False
            continue
        if not fence:
            lines.append(line)
    return '\n'.join(lines)


def _resolve_root(root: Path) -> Path:
    if '\x00' in str(root):
        raise ValueError('Invalid audit root path')
    try:
        resolved = root.resolve(strict=True)
    except OSError as exc:
        raise ValueError(f'Audit root does not exist: {root}') from exc
    if not resolved.is_dir():
        raise ValueError(f'Audit root is not a directory: {root}')
    return resolved


def _validate_rel_parts(parts: tuple[str, ...], label: str) -> None:
    if not parts or any(p in ('', '.', '..') or '\x00' in p or '\\' in p or '/' in p for p in parts):
        raise ValueError(f'Invalid relative specification path: {label}')


def _join_safe_relpath(root_resolved: Path, rel_str: str) -> Path:
    if not isinstance(rel_str, str) or not rel_str or '\x00' in rel_str or '\\' in rel_str or rel_str.startswith('/'):
        raise ValueError(f'Invalid relative specification path: {rel_str!r}')
    if WINDOWS_DRIVE_RE.match(rel_str):
        raise ValueError(f'Invalid relative specification path: {rel_str!r}')
    parts = tuple(rel_str.split('/'))
    _validate_rel_parts(parts, rel_str)
    return root_resolved.joinpath(*parts)


def _open_rel_dir_fd(anchor: Path, dir_parts: tuple[str, ...], create_missing: bool = False) -> int:
    """Walk dir_parts below anchor strictly via dir_fd + O_NOFOLLOW."""
    cur_fd = os.open(anchor, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in dir_parts:
            try:
                next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=cur_fd)
            except FileNotFoundError:
                if not create_missing:
                    raise
                try:
                    os.mkdir(part, 0o755, dir_fd=cur_fd)
                except FileExistsError:
                    pass
                next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=cur_fd)
            os.close(cur_fd)
            cur_fd = next_fd
        return cur_fd
    except Exception:
        os.close(cur_fd)
        raise


def _read_bounded_utf8(root_resolved: Path, path: Path) -> str:
    try:
        rel = path.relative_to(root_resolved)
    except ValueError as exc:
        raise ValueError(f'Spec path escapes root: {path}') from exc
    _validate_rel_parts(rel.parts, rel.as_posix())
    rel_posix = rel.as_posix()
    dir_parts = rel.parts[:-1]
    leaf_name = rel.parts[-1]

    if SUPPORTS_DIR_FD:
        try:
            parent_fd = _open_rel_dir_fd(root_resolved, dir_parts, create_missing=False)
        except OSError as exc:
            raise ValueError(f'Non-directory or symlink ancestor refused: {rel_posix}') from exc
        try:
            try:
                leaf_st = os.lstat(leaf_name, dir_fd=parent_fd)
            except OSError as exc:
                raise ValueError(f'Unable to stat spec file: {rel_posix}') from exc
            if stat.S_ISLNK(leaf_st.st_mode) or not stat.S_ISREG(leaf_st.st_mode):
                raise ValueError(f'Non-regular or symlink spec file refused: {rel_posix}')
            if leaf_st.st_size > MAX_SPEC_BYTES:
                raise ValueError(f'Spec file exceeds {MAX_SPEC_BYTES} bytes: {rel_posix}')
            flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, 'O_NONBLOCK', 0) | O_BINARY
            try:
                fd = os.open(leaf_name, flags, dir_fd=parent_fd)
            except OSError as exc:
                raise ValueError(f'Unable to open spec file safely: {rel_posix}') from exc
            try:
                data = _read_fd_bounded(fd, leaf_st, rel_posix)
                post_st = os.lstat(leaf_name, dir_fd=parent_fd)
                fd_st = os.fstat(fd)
                if (
                    stat.S_ISLNK(post_st.st_mode)
                    or not stat.S_ISREG(post_st.st_mode)
                    or (post_st.st_dev, post_st.st_ino) != (fd_st.st_dev, fd_st.st_ino)
                ):
                    raise ValueError(f'Spec file changed during read: {rel_posix}')
            finally:
                os.close(fd)
        finally:
            os.close(parent_fd)
    else:
        current = root_resolved
        for part in dir_parts:
            current = current / part
            try:
                st = os.lstat(current)
            except OSError as exc:
                raise ValueError(f'Non-directory or symlink ancestor refused: {rel_posix}') from exc
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                raise ValueError(f'Non-directory or symlink ancestor refused: {rel_posix}')
        try:
            leaf_st = os.lstat(path)
        except OSError as exc:
            raise ValueError(f'Unable to stat spec file: {rel_posix}') from exc
        if stat.S_ISLNK(leaf_st.st_mode) or not stat.S_ISREG(leaf_st.st_mode):
            raise ValueError(f'Non-regular or symlink spec file refused: {rel_posix}')
        if leaf_st.st_size > MAX_SPEC_BYTES:
            raise ValueError(f'Spec file exceeds {MAX_SPEC_BYTES} bytes: {rel_posix}')
        flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0) | O_BINARY
        try:
            fd = os.open(path, flags)
        except OSError as exc:
            raise ValueError(f'Unable to open spec file safely: {rel_posix}') from exc
        try:
            data = _read_fd_bounded(fd, leaf_st, rel_posix)
            fd_st = os.fstat(fd)
            resolved = path.resolve(strict=True)
            if resolved != path or resolved.relative_to(root_resolved).parts != rel.parts:
                raise ValueError(f'Spec file resolved through symlink: {rel_posix}')
            post_st = os.lstat(path)
            if (
                stat.S_ISLNK(post_st.st_mode)
                or not stat.S_ISREG(post_st.st_mode)
                or (post_st.st_dev, post_st.st_ino) != (fd_st.st_dev, fd_st.st_ino)
            ):
                raise ValueError(f'Spec file changed during read: {rel_posix}')
        finally:
            os.close(fd)
    try:
        return data.decode('utf-8', errors='strict')
    except UnicodeDecodeError as exc:
        raise ValueError(f'Spec file is not valid UTF-8: {rel_posix}') from exc


def _read_fd_bounded(fd: int, expected_st: os.stat_result, rel_posix: str) -> bytes:
    fd_st = os.fstat(fd)
    if (
        not stat.S_ISREG(fd_st.st_mode)
        or fd_st.st_size > MAX_SPEC_BYTES
        or (fd_st.st_dev, fd_st.st_ino) != (expected_st.st_dev, expected_st.st_ino)
    ):
        raise ValueError(f'Spec file changed or is non-regular: {rel_posix}')
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_SPEC_BYTES:
            raise ValueError(f'Spec file exceeds {MAX_SPEC_BYTES} bytes: {rel_posix}')
        chunks.append(chunk)
    return b''.join(chunks)


def _has_control_chars(value: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in value)


def _resolve_local_link(root_resolved: Path, source_path: Path, raw_link: str) -> tuple[bool, Path | None]:
    if not raw_link or _has_control_chars(raw_link):
        return True, None
    try:
        url = urlsplit(raw_link)
    except ValueError:
        return True, None
    scheme_lower = url.scheme.lower()
    if len(scheme_lower) == 1 or scheme_lower == 'file':
        # Windows drive-letter prefix (C:/...) or file:// URI is not a portable remote URL.
        return True, None
    if raw_link.startswith('//') or (not scheme_lower and url.netloc):
        # Protocol-relative / UNC path (// or //host/path) is refused as a broken local link.
        return True, None
    if url.scheme or url.netloc or not url.path:
        return False, None
    try:
        rel_raw = unquote(url.path, encoding='utf-8', errors='strict')
    except UnicodeDecodeError:
        return True, None
    if (
        not rel_raw
        or _has_control_chars(rel_raw)
        or '\\' in rel_raw
        or rel_raw.startswith('/')
        or rel_raw.endswith('/')
        or WINDOWS_DRIVE_RE.match(rel_raw)
    ):
        return True, None
    segments = rel_raw.split('/')
    if any(seg == '' for seg in segments):
        return True, None

    source_rel = source_path.relative_to(root_resolved)
    stack = list(source_rel.parent.parts)
    try:
        # Walk component-by-component without pre-collapsing via normpath so nonexistent,
        # non-directory, or symlinked intermediate segments before '..' cannot be hidden.
        for seg in segments[:-1]:
            if seg == '.':
                cur = root_resolved.joinpath(*stack)
                st = os.lstat(cur)
                if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                    return True, None
            elif seg == '..':
                cur = root_resolved.joinpath(*stack)
                st = os.lstat(cur)
                if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                    return True, None
                if not stack:
                    return True, None
                stack.pop()
            else:
                stack.append(seg)
                cur = root_resolved.joinpath(*stack)
                st = os.lstat(cur)
                if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                    return True, None

        leaf = segments[-1]
        if leaf in ('.', '..'):
            return True, None
        stack.append(leaf)
        candidate = root_resolved.joinpath(*stack)
        leaf_st = os.lstat(candidate)
        if stat.S_ISLNK(leaf_st.st_mode) or not stat.S_ISREG(leaf_st.st_mode):
            return True, None
        resolved = candidate.resolve(strict=True)
        if (
            not resolved.is_relative_to(root_resolved)
            or resolved.relative_to(root_resolved).parts != tuple(stack)
        ):
            return True, None
    except (OSError, ValueError):
        return True, None
    return True, candidate


def _inspect_resolved(root_resolved: Path, spec_path: Path) -> Spec:
    body = prose(_read_bounded_utf8(root_resolved, spec_path))
    lines = body.split('\n')
    status = 'Missing explicit status'
    for line in lines:
        m = STATUS_LINE_RE.match(line)
        if m:
            status = m.group(1).strip()
            break
    else:
        for line in lines:
            m = STATUS_TABLE_RE.match(line)
            if m:
                status = m.group(1).strip()
                break
    lowered = status.lower()
    if spec_path.name == 'spec-master-specification-index.md':
        category = 'catalog'
    elif 'placeholder' in lowered or 'scaffold' in lowered:
        category = 'scaffold'
    elif 'outline' in lowered:
        category = 'outline'
    elif 'planning' == lowered or lowered.startswith('planning,'):
        category = 'planning'
    elif any(word in lowered for word in ('baseline', 'expanded', 'design complete', 'detailed engineering specification')):
        category = 'design-review-pending'
    else:
        category = 'manual-review-needed'
    present: set[int] = set()
    for line in lines:
        hm = SECTION_HEADING_RE.match(line)
        if hm:
            present.add(int(hm.group(1)))
    broken = []
    for link in inline_links(body):
        is_local, target = _resolve_local_link(root_resolved, spec_path, link)
        if is_local and target is None:
            broken.append(link)
    return Spec(spec_path.relative_to(root_resolved).as_posix(), status, category,
                sorted(set(range(1, 8)) - present), sorted(set(broken)))


def inspect(root: Path, path: Path) -> Spec:
    root_resolved = _resolve_root(root)
    try:
        rel = path.relative_to(root_resolved) if (path.is_absolute() and path.is_relative_to(root_resolved)) else path.relative_to(root)
    except ValueError as exc:
        raise ValueError(f'Spec path escapes root: {path}') from exc
    _validate_rel_parts(rel.parts, rel.as_posix())
    return _inspect_resolved(root_resolved, root_resolved.joinpath(*rel.parts))


def _walk_specs(root_resolved: Path) -> list[Path]:
    found: list[Path] = []
    seen_entries = 0

    def bump_entries() -> None:
        nonlocal seen_entries
        seen_entries += 1
        if seen_entries > MAX_WALK_ENTRIES:
            raise ValueError(f'Directory traversal exceeds entry limit ({MAX_WALK_ENTRIES})')

    if SUPPORTS_DIR_FD:
        root_fd = os.open(root_resolved, os.O_RDONLY | os.O_DIRECTORY)
        try:
            with os.scandir(root_fd) as entries:
                top_entries = sorted(entries, key=lambda e: e.name)
            stack: list[tuple[str, ...]] = []
            for entry in top_entries:
                bump_entries()
                if not TOP_SPEC_DIR_RE.match(entry.name):
                    continue
                if entry.is_symlink():
                    raise ValueError(f'Symlinked spec root directory refused: {entry.name}')
                if entry.is_dir(follow_symlinks=False):
                    stack.append((entry.name,))
        finally:
            os.close(root_fd)
        stack.reverse()
        while stack:
            rel_parts = stack.pop()
            try:
                cur_fd = _open_rel_dir_fd(root_resolved, rel_parts, create_missing=False)
            except OSError as exc:
                raise ValueError(f'Symlink or invalid directory in specification tree refused: {"/".join(rel_parts)}') from exc
            try:
                with os.scandir(cur_fd) as entries:
                    children = sorted(entries, key=lambda e: e.name)
                subdirs: list[tuple[str, ...]] = []
                for entry in children:
                    bump_entries()
                    child_parts = (*rel_parts, entry.name)
                    rel_name = '/'.join(child_parts)
                    if entry.is_symlink():
                        if SPEC_FILE_RE.match(entry.name) or entry.is_dir(follow_symlinks=True):
                            raise ValueError(f'Symlink in specification tree refused: {rel_name}')
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        if SPEC_FILE_RE.match(entry.name):
                            raise ValueError(f'Directory impersonating specification file refused: {rel_name}')
                        subdirs.append(child_parts)
                    elif SPEC_FILE_RE.match(entry.name):
                        if not entry.is_file(follow_symlinks=False):
                            raise ValueError(f'Non-regular specification file refused: {rel_name}')
                        found.append(root_resolved.joinpath(*child_parts))
                        if len(found) > MAX_SPECS:
                            raise ValueError(f'Specification count exceeds limit ({MAX_SPECS})')
                stack.extend(reversed(subdirs))
            finally:
                os.close(cur_fd)
    else:
        stack_paths: list[Path] = []
        with os.scandir(root_resolved) as entries:
            top_entries = sorted(entries, key=lambda e: e.name)
        for entry in top_entries:
            bump_entries()
            if not TOP_SPEC_DIR_RE.match(entry.name):
                continue
            if entry.is_symlink():
                raise ValueError(f'Symlinked spec root directory refused: {entry.name}')
            if entry.is_dir(follow_symlinks=False):
                stack_paths.append(root_resolved / entry.name)
        while stack_paths:
            current = stack_paths.pop()
            with os.scandir(current) as entries:
                children = sorted(entries, key=lambda e: e.name)
            subdirs_paths: list[Path] = []
            for entry in children:
                bump_entries()
                rel_name = (current / entry.name).relative_to(root_resolved).as_posix()
                if entry.is_symlink():
                    if SPEC_FILE_RE.match(entry.name) or entry.is_dir(follow_symlinks=True):
                        raise ValueError(f'Symlink in specification tree refused: {rel_name}')
                    continue
                if entry.is_dir(follow_symlinks=False):
                    if SPEC_FILE_RE.match(entry.name):
                        raise ValueError(f'Directory impersonating specification file refused: {rel_name}')
                    subdirs_paths.append(current / entry.name)
                elif SPEC_FILE_RE.match(entry.name):
                    if not entry.is_file(follow_symlinks=False):
                        raise ValueError(f'Non-regular specification file refused: {rel_name}')
                    found.append(current / entry.name)
                    if len(found) > MAX_SPECS:
                        raise ValueError(f'Specification count exceeds limit ({MAX_SPECS})')
            stack_paths.extend(reversed(subdirs_paths))

    found.sort(key=lambda p: p.relative_to(root_resolved).as_posix())
    return found


def audit(root: Path) -> list[Spec]:
    root_resolved = _resolve_root(root)
    return [_inspect_resolved(root_resolved, p) for p in _walk_specs(root_resolved)]


def unindexed(root: Path, specs: list[Spec]) -> list[str]:
    root_resolved = _resolve_root(root)
    validated_paths: list[tuple[Spec, Path]] = [(s, _join_safe_relpath(root_resolved, s.path)) for s in specs]
    targets: set[Path] = set()
    for spec, spec_path in validated_paths:
        if spec.category != 'catalog':
            continue
        body = prose(_read_bounded_utf8(root_resolved, spec_path))
        for link in inline_links(body):
            is_local, target = _resolve_local_link(root_resolved, spec_path, link)
            if is_local and target is not None:
                targets.add(target)
    return [spec.path for spec, spec_path in validated_paths if spec.category != 'catalog' and spec_path not in targets]


def _escape_table_cell(text: str) -> str:
    return (
        text.replace('\\', '\\\\')
        .replace('|', '\\|')
        .replace('[', '\\[')
        .replace(']', '\\]')
        .replace('`', '\\`')
        .replace('<', '&lt;')
        .replace('>', '&gt;')
        .replace('\r', ' ')
        .replace('\n', ' ')
    )


def render(specs: list[Spec]) -> str:
    counts = Counter(s.category for s in specs)
    lines = ['# Specification readiness inventory', '',
             'Generated by `python scripts/spec_audit.py --markdown docs/SPEC_READINESS.md`.', '',
             f'Total: **{len(specs)}** specifications. No document is automatically certified complete.', '',
             '| Category | Count |', '|---|---:|']
    lines += [f'| {_escape_table_cell(key)} | {value} |' for key, value in sorted(counts.items())]
    lines += ['', 'A numbered section check detects structure only. Semantic correctness, protocol interoperability,',
              'implementation evidence, and independent security review still require review. Catalogs and planning',
              'documents are inventoried but do not need the seven technical sections. Link checks validate local',
              'file targets; remote URLs, reference-style links, and heading fragments require separate review.', '',
              '| Specification | Category | Missing numbered sections | Broken local links |', '|---|---|---|---|']
    for spec in specs:
        link = '../' + quote(spec.path, safe='/-._~')
        label = _escape_table_cell(spec.path)
        category = _escape_table_cell(spec.category)
        lines.append(f'| [{label}]({link}) | {category} | ' +
                     (', '.join(map(str, spec.missing_sections)) or 'none') +
                     f' | {len(spec.broken_links)} |')
    return '\n'.join(lines) + '\n'


def _write_all(fd: int, payload: bytes) -> None:
    view = memoryview(payload)
    written = 0
    while written < len(view):
        n = os.write(fd, view[written:])
        if n <= 0:
            raise OSError('Short write while writing markdown output')
        written += n


def _markdown_anchor_and_parts(out_path: Path, raw_root: Path | None, root_resolved: Path | None) -> tuple[Path, tuple[str, ...]]:
    raw_str = str(out_path)
    if not raw_str or '\x00' in raw_str or out_path.name in ('', '.', '..'):
        raise ValueError(f'Invalid markdown output path: {out_path}')
    if (out_path.drive or out_path.root) and not out_path.is_absolute():
        raise ValueError(f'Partially relative markdown output path refused: {out_path}')
    if any(p == '..' for p in out_path.parts):
        raise ValueError(f'Parent traversal refused in markdown output path: {out_path}')
    if not out_path.is_absolute():
        anchor = Path.cwd().resolve(strict=True)
        rel_parts = tuple(p for p in out_path.parts if p != '.')
    elif root_resolved is not None and out_path.is_relative_to(root_resolved):
        anchor = root_resolved
        rel_parts = out_path.relative_to(root_resolved).parts
    elif raw_root is not None and root_resolved is not None and out_path.is_relative_to(raw_root):
        anchor = root_resolved
        rel_parts = out_path.relative_to(raw_root).parts
    else:
        anchor = Path(out_path.anchor)
        rel_parts = out_path.parts[1:]
    _validate_rel_parts(rel_parts, raw_str)
    return anchor, rel_parts


def _write_markdown_atomic(
    out_path: Path,
    content: str,
    raw_root: Path | None = None,
    root_resolved: Path | None = None,
) -> None:
    anchor, rel_parts = _markdown_anchor_and_parts(out_path, raw_root, root_resolved)
    dir_parts = rel_parts[:-1]
    leaf_name = rel_parts[-1]
    payload = content.encode('utf-8')
    tmp_name = f'.{leaf_name}.{os.getpid()}.{secrets.token_hex(8)}.tmp'

    if SUPPORTS_DIR_FD:
        try:
            dir_fd = _open_rel_dir_fd(anchor, dir_parts, create_missing=True)
        except OSError as exc:
            raise ValueError(f'Refusing to write markdown through symlinked or invalid directory: {out_path}') from exc
        tmp_created = False
        try:
            try:
                cur_st = os.lstat(leaf_name, dir_fd=dir_fd)
            except FileNotFoundError:
                cur_st = None
            except OSError as exc:
                raise ValueError(f'Unable to inspect markdown target: {out_path}') from exc
            if cur_st is not None and (stat.S_ISLNK(cur_st.st_mode) or not stat.S_ISREG(cur_st.st_mode)):
                raise ValueError(f'Refusing to write markdown through symlink or non-regular file: {out_path}')
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | O_BINARY
            fd = os.open(tmp_name, flags, 0o644, dir_fd=dir_fd)
            tmp_created = True
            try:
                _write_all(fd, payload)
                os.fsync(fd)
            finally:
                os.close(fd)
            _DIR_FD_REPLACE(tmp_name, leaf_name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
            tmp_created = False
        finally:
            if tmp_created:
                try:
                    os.unlink(tmp_name, dir_fd=dir_fd)
                except OSError:
                    pass
            os.close(dir_fd)
    else:
        current = anchor
        for part in dir_parts:
            current = current / part
            try:
                st = os.lstat(current)
            except FileNotFoundError:
                try:
                    current.mkdir()
                except FileExistsError:
                    pass
                st = os.lstat(current)
            except OSError as exc:
                raise ValueError(f'Refusing to write markdown under invalid directory: {current}') from exc
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                raise ValueError(f'Refusing to write markdown under symlinked or non-directory parent: {current}')
        target_path = current / leaf_name
        try:
            cur_st = os.lstat(target_path)
        except FileNotFoundError:
            cur_st = None
        except OSError as exc:
            raise ValueError(f'Unable to inspect markdown target: {out_path}') from exc
        if cur_st is not None and (stat.S_ISLNK(cur_st.st_mode) or not stat.S_ISREG(cur_st.st_mode)):
            raise ValueError(f'Refusing to write markdown through symlink or non-regular file: {out_path}')
        tmp_path = current / tmp_name
        fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | O_BINARY, 0o644)
        tmp_created = True
        try:
            try:
                _write_all(fd, payload)
                os.fsync(fd)
            finally:
                os.close(fd)
            try:
                cur_st = os.lstat(target_path)
            except FileNotFoundError:
                cur_st = None
            if cur_st is not None and (stat.S_ISLNK(cur_st.st_mode) or not stat.S_ISREG(cur_st.st_mode)):
                raise ValueError(f'Refusing to write markdown through symlink or non-regular file: {out_path}')
            os.replace(tmp_path, target_path)
            tmp_created = False
        finally:
            if tmp_created:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--markdown', type=Path)
    parser.add_argument('--json', action='store_true')
    parser.add_argument('--check', action='store_true', help='Fail on unexpanded specs, malformed structure, or broken links')
    parser.add_argument('--check-links', action='store_true', help='Check local file links and catalog coverage only; does not certify readiness')
    args = parser.parse_args()
    try:
        root_resolved = _resolve_root(args.root)
        specs = audit(root_resolved)
        uncovered = unindexed(root_resolved, specs)
        if args.markdown:
            _write_markdown_atomic(args.markdown, render(specs), raw_root=args.root, root_resolved=root_resolved)
    except (ValueError, OSError) as exc:
        print(f'spec_audit error: {exc}', file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps([asdict(s) for s in specs], indent=2))
    else:
        print(json.dumps({'total': len(specs), 'categories': dict(Counter(s.category for s in specs)),
                          'broken_links': sum(len(s.broken_links) for s in specs),
                          'unindexed': uncovered}, sort_keys=True))
    incomplete = not specs or bool(uncovered) or any(s.broken_links or s.category in {'scaffold', 'outline', 'manual-review-needed'} or
        (s.category not in {'catalog', 'planning'} and s.missing_sections) for s in specs)
    broken = bool(uncovered) or any(s.broken_links for s in specs) or not specs
    return int((args.check and incomplete) or (args.check_links and broken))


if __name__ == '__main__':
    raise SystemExit(main())
