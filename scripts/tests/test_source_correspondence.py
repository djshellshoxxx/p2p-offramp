import hashlib
import importlib.util
import json
import os
from pathlib import Path, PureWindowsPath
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

CHECK = Path(__file__).resolve().parents[1] / 'check-upstream-source-correspondence.py'


def _git_blob_sha1(content: bytes) -> str:
    return hashlib.sha1(f'blob {len(content)}\0'.encode('ascii') + content).hexdigest()


class SourceCorrespondenceTests(unittest.TestCase):
    def _symlink(self, link_path: Path, target: Path) -> None:
        try:
            link_path.symlink_to(target)
        except OSError as exc:
            if os.name == 'nt':
                self.skipTest(f'Symlink creation unavailable on Windows: {exc}')
            raise

    def _make_fixture(
        self,
        root: Path,
        pkg: str = 'example',
        files: dict[str, bytes] | None = None,
        tree_override: list[dict[str, object]] | None = None,
        evidence_raw: str | None = None,
    ) -> Path:
        if files is None:
            files = {'LICENSE': b'fixture license', 'src/index.ts': b'export {};\n'}
        pkg_dir = root / 'node_modules' / pkg
        (pkg_dir / 'src').mkdir(parents=True, exist_ok=True)
        tree: list[dict[str, object]] = []
        for name, content in files.items():
            target = pkg_dir / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
            tree.append({'path': name, 'gitBlobSha1': _git_blob_sha1(content)})
        evidence = root / 'docs/evidence/g06-official-source-tree-20261026.json'
        evidence.parent.mkdir(parents=True, exist_ok=True)
        if evidence_raw is not None:
            evidence.write_text(evidence_raw, encoding='utf-8')
        else:
            evidence.write_text(
                json.dumps([
                    {
                        'package': pkg,
                        'commit': 'fixture',
                        'source': 'fixture',
                        'tree': tree_override if tree_override is not None else tree,
                    }
                ]),
                encoding='utf-8',
            )
        return pkg_dir

    def _run(self, root: Path, extra_args: list[str] | None = None) -> subprocess.CompletedProcess[str]:
        cmd = [sys.executable, str(CHECK), *(extra_args or [])]
        return subprocess.run(cmd, cwd=root, text=True, capture_output=True)

    def _load_module(self):
        spec = importlib.util.spec_from_file_location('check_upstream_source_correspondence', CHECK)
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        return module

    def test_all_recorded_sources_must_be_installed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            package = root / 'node_modules/example'
            (package / 'src').mkdir(parents=True)
            evidence = root / 'docs/evidence/g06-official-source-tree-20261026.json'
            evidence.parent.mkdir(parents=True)
            files = {'LICENSE': b'fixture license', 'src/index.ts': b'export {};\n'}
            tree = []
            for name, content in files.items():
                (package / name).write_bytes(content)
                header = f'blob {len(content)}\0'.encode()
                tree.append({'path': name, 'gitBlobSha1': hashlib.sha1(header + content).hexdigest()})
            evidence.write_text(json.dumps([{
                'package': 'example', 'commit': 'fixture', 'source': 'fixture', 'tree': tree
            }]))

            command = [sys.executable, str(CHECK)]
            matched = subprocess.run(command, cwd=root, text=True, capture_output=True)
            self.assertEqual(matched.returncode, 0, matched.stderr)
            report, = json.loads(matched.stdout)
            self.assertEqual({entry['path'] for entry in report['files']}, set(files))

            (package / 'src/index.ts').unlink()
            missing = subprocess.run(command, cwd=root, text=True, capture_output=True)
            self.assertNotEqual(missing.returncode, 0)
            self.assertIn('src/index.ts', missing.stderr)
            self.assertEqual(missing.stdout, '')

    def test_module_import_has_no_side_effects_and_matches_component_tuple_order(self):
        mod = self._load_module()
        self.assertTrue(callable(getattr(mod, 'verify_correspondence', None)))
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            # LOW-3: Sibling file/dir prefix ordering matches POSIX Path sort (src/utils/helper.ts before src/utils.ts).
            self._make_fixture(
                root,
                pkg='@scope/pkg',
                files={
                    'LICENSE': b'fixture license',
                    'src/utils.ts': b'export const a = 1;\n',
                    'src/utils/helper.ts': b'export const b = 2;\n',
                },
            )
            reports = mod.verify_correspondence(root)
            self.assertEqual(len(reports), 1)
            self.assertEqual(reports[0]['package'], '@scope/pkg')
            self.assertEqual(reports[0]['allIncludedTypeScriptAndLicenseMatch'], True)
            self.assertEqual(
                [f['path'] for f in reports[0]['files']],
                ['src/utils/helper.ts', 'src/utils.ts', 'LICENSE'],
            )

    def test_windows_evidence_paths_and_cli_evidence_and_root_validation(self):
        mod = self._load_module()
        # HIGH-1: PureWindowsPath relative path works cross-platform; absolute/drive-relative/root-relative refused.
        self.assertEqual(
            mod._parse_evidence_rel(PureWindowsPath('docs/evidence/g06-official-source-tree-20261026.json')),
            ('docs', 'evidence', 'g06-official-source-tree-20261026.json'),
        )
        for bad_ev in (
            PureWindowsPath('C:docs/file.json'),
            PureWindowsPath('\\docs\\file.json'),
            PureWindowsPath('C:\\docs\\file.json'),
            PureWindowsPath('docs/../file.json'),
            'docs/./evidence/file.json',
            'docs//evidence/file.json',
            'docs/evidence/file.json/',
            'docs/a.json:$DATA',
            'docs/evidence/file.json.',
            '/etc/passwd',
            'docs\\evidence\\file.json',
        ):
            with self.subTest(evidence=bad_ev):
                with self.assertRaises(ValueError):
                    mod._parse_evidence_rel(bad_ev)

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self._make_fixture(root, pkg='example')
            # LOW-1: CLI --evidence does not pre-normalize '.', '//', or trailing '/'.
            for bad_arg in (
                'docs/./evidence/g06-official-source-tree-20261026.json',
                'docs//evidence/g06-official-source-tree-20261026.json',
                'docs/evidence/g06-official-source-tree-20261026.json/',
                '../escape.json',
            ):
                res = self._run(root, ['--evidence', bad_arg])
                self.assertEqual(res.returncode, 1)
                self.assertEqual(res.stdout, '')
                self.assertIn('source-correspondence error:', res.stderr)
                self.assertNotIn('Traceback', res.stderr)
            # Valid explicit --root and --evidence succeeds.
            ok = self._run(root, ['--root', str(root), '--evidence', 'docs/evidence/g06-official-source-tree-20261026.json'])
            self.assertEqual(ok.returncode, 0, ok.stderr)

    def test_package_name_traversal_duplicates_and_empty_evidence_are_refused(self):
        with tempfile.TemporaryDirectory() as outside_dir, tempfile.TemporaryDirectory() as directory:
            outside = Path(outside_dir)
            (outside / 'src').mkdir()
            (outside / 'src/index.ts').write_bytes(b'export {};\n')
            (outside / 'LICENSE').write_bytes(b'outside')
            tree = [
                {'path': 'LICENSE', 'gitBlobSha1': _git_blob_sha1(b'outside')},
                {'path': 'src/index.ts', 'gitBlobSha1': _git_blob_sha1(b'export {};\n')},
            ]
            root = Path(directory)
            (root / 'node_modules').mkdir()
            evidence = root / 'docs/evidence/g06-official-source-tree-20261026.json'
            evidence.parent.mkdir(parents=True)

            rel_escape = os.path.relpath(outside, root / 'node_modules')
            bad_packages = [
                str(outside),
                rel_escape,
                '../escape',
                '@scope/../../escape',
                'a/b',
                '@scope/a/b',
                'foo\\bar',
                'UPPER',
                'example.',
                '@scope./pkg',
                'a:b',
                '',
                '.',
                '..',
            ]
            for pkg in bad_packages:
                with self.subTest(package=pkg):
                    evidence.write_text(json.dumps([
                        {'package': pkg, 'commit': 'fixture', 'source': 'fixture', 'tree': tree}
                    ]), encoding='utf-8')
                    res = self._run(root)
                    self.assertEqual(res.returncode, 1, f'should reject package={pkg!r}')
                    self.assertEqual(res.stdout, '')
                    self.assertIn('source-correspondence error:', res.stderr)

            # Empty top-level list refused
            evidence.write_text('[]', encoding='utf-8')
            res = self._run(root)
            self.assertEqual(res.returncode, 1)
            self.assertEqual(res.stdout, '')

            # Duplicate package entries refused
            self._make_fixture(root, pkg='example')
            entry = json.loads(evidence.read_text(encoding='utf-8'))[0]
            evidence.write_text(json.dumps([entry, entry]), encoding='utf-8')
            res = self._run(root)
            self.assertEqual(res.returncode, 1)
            self.assertEqual(res.stdout, '')

    def test_duplicate_tree_paths_duplicate_json_keys_bidi_bom_and_malformed_schema_are_refused(self):
        mod = self._load_module()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self._make_fixture(root, pkg='example')
            evidence = root / 'docs/evidence/g06-official-source-tree-20261026.json'
            valid = json.loads(evidence.read_text(encoding='utf-8'))[0]
            lic_sha = _git_blob_sha1(b'fixture license')
            idx_sha = _git_blob_sha1(b'export {};\n')

            # Duplicate path in tree
            dup_tree = [
                {'path': 'LICENSE', 'gitBlobSha1': '0' * 40},
                {'path': 'LICENSE', 'gitBlobSha1': lic_sha},
                {'path': 'src/index.ts', 'gitBlobSha1': idx_sha},
            ]
            evidence.write_text(json.dumps([{**valid, 'tree': dup_tree}]), encoding='utf-8')
            res = self._run(root)
            self.assertEqual(res.returncode, 1)
            self.assertEqual(res.stdout, '')

            # Duplicate JSON object key
            raw_dup_key = (
                '[{"package":"example","commit":"fixture","source":"fixture","tree":['
                f'{{"path":"LICENSE","gitBlobSha1":"{"0" * 40}","gitBlobSha1":"{lic_sha}"}},'
                f'{{"path":"src/index.ts","gitBlobSha1":"{idx_sha}"}}'
                ']}]'
            )
            evidence.write_text(raw_dup_key, encoding='utf-8')
            res = self._run(root)
            self.assertEqual(res.returncode, 1)
            self.assertEqual(res.stdout, '')

            # Malformed payloads: extra key, uppercase SHA-1, dot-dot, non-src, src/.ts, bidi/separator, ADS, trailing dot, NaN, deep recursion
            bad_payloads = [
                json.dumps([{**valid, 'extra': True}]),
                json.dumps([{**valid, 'tree': [{'path': 'LICENSE', 'gitBlobSha1': lic_sha.upper()}, {'path': 'src/index.ts', 'gitBlobSha1': idx_sha}]}]),
                json.dumps([{**valid, 'tree': [{'path': 'LICENSE', 'gitBlobSha1': lic_sha}, {'path': 'src/../index.ts', 'gitBlobSha1': idx_sha}]}]),
                json.dumps([{**valid, 'tree': [{'path': 'LICENSE', 'gitBlobSha1': lic_sha}, {'path': 'README.md', 'gitBlobSha1': idx_sha}]}]),
                json.dumps([{**valid, 'tree': [{'path': 'LICENSE', 'gitBlobSha1': lic_sha}, {'path': 'src/.ts', 'gitBlobSha1': idx_sha}]}]),
                json.dumps([{**valid, 'tree': [{'path': 'LICENSE', 'gitBlobSha1': lic_sha}, {'path': 'src/foo\u202e.js.ts', 'gitBlobSha1': idx_sha}]}]),
                json.dumps([{**valid, 'tree': [{'path': 'LICENSE', 'gitBlobSha1': lic_sha}, {'path': 'src/a:b.ts', 'gitBlobSha1': idx_sha}]}]),
                json.dumps([{**valid, 'tree': [{'path': 'LICENSE', 'gitBlobSha1': lic_sha}, {'path': 'src/foo./a.ts', 'gitBlobSha1': idx_sha}]}]),
                json.dumps([{**valid, 'commit': 'bad\u2028commit'}]),
                '[{"package":"example","commit":NaN,"source":"fixture","tree":[]}]',
                '[' * 2000 + ']' * 2000,
            ]
            for payload in bad_payloads:
                with self.subTest(payload=payload[:80]):
                    evidence.write_text(payload, encoding='utf-8')
                    res = self._run(root)
                    self.assertEqual(res.returncode, 1)
                    self.assertEqual(res.stdout, '')
                    self.assertIn('source-correspondence error:', res.stderr)
                    self.assertNotIn('\u202e', res.stderr)

            # UTF-8 BOM and invalid UTF-8 bytes refused
            evidence.write_bytes(b'\xef\xbb\xbf' + json.dumps([valid]).encode('utf-8'))
            with self.assertRaises(ValueError):
                mod.verify_correspondence(root)
            evidence.write_bytes(b'\xff\xfeinvalid')
            with self.assertRaises(ValueError):
                mod.verify_correspondence(root)

            # MAX_PACKAGES limit enforced
            with mock.patch.object(mod, 'MAX_PACKAGES', 1):
                evidence.write_text(json.dumps([valid, {**valid, 'package': 'other'}]), encoding='utf-8')
                with self.assertRaises(ValueError):
                    mod.verify_correspondence(root)

    def test_non_symlink_filesystem_guards_case_sensitivity_and_resource_limits(self):
        mod = self._load_module()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pkg = self._make_fixture(root, pkg='example')

            # Extra unrecorded .ts and uppercase .TS files refused (MEDIUM-2)
            for extra_name in ('src/injected.ts', 'src/injected.TS', 'src/Index.Ts'):
                extra = pkg / extra_name
                extra.write_bytes(b'export const bad = 1;\n')
                try:
                    with self.assertRaises(ValueError):
                        mod.verify_correspondence(root)
                finally:
                    extra.unlink()

            # Directory impersonating .ts or .TS refused (MEDIUM-2)
            for fake_name in ('src/fake.ts', 'src/fake.TS'):
                fake_dir = pkg / fake_name
                fake_dir.mkdir()
                try:
                    with self.assertRaises(ValueError):
                        mod.verify_correspondence(root)
                finally:
                    fake_dir.rmdir()

            # Missing LICENSE or directory impersonating LICENSE refused
            lic_bytes = (pkg / 'LICENSE').read_bytes()
            (pkg / 'LICENSE').unlink()
            with self.assertRaises(ValueError):
                mod.verify_correspondence(root)
            (pkg / 'LICENSE').mkdir()
            with self.assertRaises(ValueError):
                mod.verify_correspondence(root)
            (pkg / 'LICENSE').rmdir()
            (pkg / 'LICENSE').write_bytes(lic_bytes)

            # FIFO impersonating .ts or LICENSE refused without hanging
            if hasattr(os, 'mkfifo'):
                fifo = pkg / 'src/fifo.ts'
                os.mkfifo(fifo)
                try:
                    with self.assertRaises(ValueError):
                        mod.verify_correspondence(root)
                finally:
                    fifo.unlink()

            # Resource caps: MAX_FILE_BYTES, MAX_EVIDENCE_BYTES, MAX_WALK_ENTRIES, MAX_WALK_DEPTH (MEDIUM-1)
            with mock.patch.object(mod, 'MAX_FILE_BYTES', 8):
                with self.assertRaises(ValueError):
                    mod.verify_correspondence(root)
            with mock.patch.object(mod, 'MAX_EVIDENCE_BYTES', 16):
                with self.assertRaises(ValueError):
                    mod.verify_correspondence(root)
            with mock.patch.object(mod, 'MAX_WALK_ENTRIES', 0):
                with self.assertRaises(ValueError):
                    mod.verify_correspondence(root)
            deep = pkg / 'src/a/b/c'
            deep.mkdir(parents=True)
            try:
                with mock.patch.object(mod, 'MAX_WALK_DEPTH', 2):
                    with self.assertRaises(ValueError):
                        mod.verify_correspondence(root)
            finally:
                for p in (pkg / 'src/a/b/c', pkg / 'src/a/b', pkg / 'src/a'):
                    p.rmdir()

            # HIGH-2: Simulated Windows NTFS reparse point / junction rejected in fallback mode before open/scandir
            with mock.patch.object(mod, 'SUPPORTS_DIR_FD', False):
                real_lstat = os.lstat

                class FakeReparseStat:
                    def __init__(self, inner):
                        self._inner = inner
                        self.st_reparse_tag = 0xA0000003  # IO_REPARSE_TAG_MOUNT_POINT

                    def __getattr__(self, name):
                        return getattr(self._inner, name)

                def patched_lstat(p, *args, **kwargs):
                    st = real_lstat(p, *args, **kwargs)
                    if Path(p) == pkg / 'src':
                        return FakeReparseStat(st)
                    return st

                with mock.patch.object(mod.os, 'lstat', side_effect=patched_lstat):
                    with self.assertRaises(ValueError):
                        mod.verify_correspondence(root)

    def test_symlinks_leaf_ancestors_and_eloop_are_refused_in_both_modes(self):
        mod = self._load_module()
        with tempfile.TemporaryDirectory() as outside_dir, tempfile.TemporaryDirectory() as directory:
            outside = Path(outside_dir)
            (outside / 'LICENSE').write_bytes(b'fixture license')
            (outside / 'index.ts').write_bytes(b'export {};\n')
            root = Path(directory)
            pkg = self._make_fixture(root, pkg='@scope/pkg')
            evidence = root / 'docs/evidence/g06-official-source-tree-20261026.json'
            saved_evidence = evidence.read_bytes()
            (outside / 'ev.json').write_bytes(saved_evidence)

            for dir_fd_mode in (mod.SUPPORTS_DIR_FD, False):
                with mock.patch.object(mod, 'SUPPORTS_DIR_FD', dir_fd_mode):
                    # Symlinked source file
                    (pkg / 'src/index.ts').unlink()
                    self._symlink(pkg / 'src/index.ts', outside / 'index.ts')
                    with self.assertRaises(ValueError):
                        mod.verify_correspondence(root)
                    (pkg / 'src/index.ts').unlink()
                    (pkg / 'src/index.ts').write_bytes(b'export {};\n')

                    # Symlinked LICENSE
                    (pkg / 'LICENSE').unlink()
                    self._symlink(pkg / 'LICENSE', outside / 'LICENSE')
                    with self.assertRaises(ValueError):
                        mod.verify_correspondence(root)
                    (pkg / 'LICENSE').unlink()
                    (pkg / 'LICENSE').write_bytes(b'fixture license')

                    # Symlinked directory inside src/
                    self._symlink(pkg / 'src/linked', outside)
                    with self.assertRaises(ValueError):
                        mod.verify_correspondence(root)
                    (pkg / 'src/linked').unlink()

                    # Symlinked evidence JSON
                    evidence.unlink()
                    self._symlink(evidence, outside / 'ev.json')
                    with self.assertRaises(ValueError):
                        mod.verify_correspondence(root)
                    evidence.unlink()
                    evidence.write_bytes(saved_evidence)

                    # Symlinked ancestor directory (@scope -> outside)
                    scope_dir = root / 'node_modules/@scope'
                    backup_scope = root / 'node_modules/backup_scope'
                    scope_dir.rename(backup_scope)
                    self._symlink(scope_dir, backup_scope)
                    try:
                        with self.assertRaises(ValueError):
                            mod.verify_correspondence(root)
                    finally:
                        scope_dir.unlink()
                        backup_scope.rename(scope_dir)

            # MEDIUM-3: Symlink loop on --root exits cleanly with code 1 and no traceback.
            loop_a = root / 'loop_a'
            loop_b = root / 'loop_b'
            self._symlink(loop_a, loop_b)
            self._symlink(loop_b, loop_a)
            res = self._run(root, ['--root', str(loop_a)])
            self.assertEqual(res.returncode, 1)
            self.assertEqual(res.stdout, '')
            self.assertIn('source-correspondence error:', res.stderr)
            self.assertNotIn('Traceback', res.stderr)

    def test_wide_src_tree_uses_bounded_fds_and_non_dir_fd_fallback_matches(self):
        mod = self._load_module()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            files = {'LICENSE': b'license'}
            for idx in range(120):
                files[f'src/sub_{idx:03d}/mod.ts'] = f'export const n = {idx};\n'.encode('ascii')
            self._make_fixture(root, pkg='wide-pkg', files=files)

            open_fds: set[int] = set()
            peak_fds = 0
            real_open = os.open
            real_close = os.close

            def tracked_open(*args, **kwargs):
                nonlocal peak_fds
                fd = real_open(*args, **kwargs)
                open_fds.add(fd)
                peak_fds = max(peak_fds, len(open_fds))
                return fd

            def tracked_close(fd):
                open_fds.discard(fd)
                return real_close(fd)

            with mock.patch.object(mod.os, 'open', side_effect=tracked_open), \
                 mock.patch.object(mod.os, 'close', side_effect=tracked_close):
                reports = mod.verify_correspondence(root)
            self.assertEqual(len(reports[0]['files']), 121)
            self.assertEqual(open_fds, set())
            self.assertLessEqual(peak_fds, 4)

            # Non-dir_fd fallback produces identical output without needing symlinks.
            with mock.patch.object(mod, 'SUPPORTS_DIR_FD', False):
                fallback_reports = mod.verify_correspondence(root)
                self.assertEqual(fallback_reports, reports)
