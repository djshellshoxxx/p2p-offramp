import importlib.util
import os
from pathlib import Path
import sys
import subprocess
import tempfile
import unittest

MODULE = Path(__file__).resolve().parents[1] / 'spec_audit.py'
spec = importlib.util.spec_from_file_location('spec_audit', MODULE)
audit = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = audit
spec.loader.exec_module(audit)


class AuditTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.path = self.root / '00_PLANNING/f/m/spec-example.md'
        self.path.parent.mkdir(parents=True)

    def _symlink(self, link_path: Path, target: Path):
        try:
            link_path.symlink_to(target)
        except OSError as exc:
            if os.name == 'nt':
                self.skipTest(f'Symlink creation unavailable on Windows: {exc}')
            raise

    def inspect(self, text):
        self.path.write_text(text)
        return audit.audit(self.root)[0]

    def test_placeholder_with_all_headings_is_not_complete(self):
        result = self.inspect('- **Status:** Placeholder — awaiting Iteration 3\n' +
                              '\n'.join(f'## {n}. Section' for n in range(1, 8)))
        self.assertEqual(result.category, 'scaffold')
        self.assertEqual(result.missing_sections, [])

    def test_missing_status_and_code_examples_do_not_claim_readiness(self):
        result = self.inspect('```md\nStatus: Expanded baseline\n## 1. Example\n```\n')
        self.assertEqual(result.category, 'manual-review-needed')
        self.assertEqual(result.missing_sections, list(range(1, 8)))

    def test_plain_status_and_missing_sections(self):
        result = self.inspect('Status: planning, not implemented.\n## 2. Objective\n')
        self.assertEqual(result.category, 'planning')
        self.assertNotIn(2, result.missing_sections)

    def test_links_ignore_remote_and_fragment_but_check_files(self):
        (self.path.parent / 'other file.md').touch()
        result = self.inspect('[ok](other%20file.md#section) [bad](missing.md) '
                              '[remote](https://example.com/no.md) [anchor](#here)')
        self.assertEqual(result.broken_links, ['missing.md'])

    def test_links_cannot_escape_repository(self):
        result = self.inspect('[escape](../../../../outside.md)')
        self.assertEqual(len(result.broken_links), 1)

    def test_design_baseline_still_requires_review(self):
        result = self.inspect('- **Status:** Expanded technical baseline — review required\n')
        self.assertEqual(result.category, 'design-review-pending')
        self.assertEqual(len(result.missing_sections), 7)

    def test_report_is_deterministic_and_links_from_docs(self):
        self.inspect('Status: Placeholder\n')
        specs = audit.audit(self.root)
        self.assertEqual(audit.render(specs), audit.render(specs))
        self.assertIn('../00_PLANNING/f/m/spec-example.md', audit.render(specs))

    def test_catalog_coverage_detects_missing_specs(self):
        self.inspect('Status: Placeholder\n')
        self.assertEqual(audit.unindexed(self.root, audit.audit(self.root)),
                         ['00_PLANNING/f/m/spec-example.md'])
        catalog = self.path.parent / 'spec-master-specification-index.md'
        catalog.write_text('Status: Navigation catalog\n[Example](spec-example.md)\n')
        self.assertEqual(audit.unindexed(self.root, audit.audit(self.root)), [])

    def test_titled_catalog_link_counts_toward_coverage(self):
        self.inspect('Status: planning\n')
        catalog = self.path.parent / 'spec-master-specification-index.md'
        catalog.write_text('[Example](spec-example.md#overview "Overview and requirements")\n')
        specs = audit.audit(self.root)
        self.assertTrue(all(not spec.broken_links for spec in specs))
        self.assertEqual(audit.unindexed(self.root, specs), [])

    def test_catalog_accepts_nested_and_multiline_link_labels(self):
        self.inspect('Status: planning\n')
        catalog = self.path.parent / 'spec-master-specification-index.md'
        for label in ('Read [appendix] first', 'Read the\nappendix', r'Closing \] delimiter',
                      'Read `]` then follow the link'):
            with self.subTest(label=label):
                catalog.write_text(f'[{label}](spec-example.md "Appendix") [{label}](missing.md)\n')
                specs = audit.audit(self.root)
                self.assertEqual(audit.unindexed(self.root, specs), [])
                self.assertEqual(next(s.broken_links for s in specs if s.category == 'catalog'), ['missing.md'])

    def test_link_lookalikes_do_not_index_specs_or_report_missing_files(self):
        self.inspect('Status: planning\n')
        catalog = self.path.parent / 'spec-master-specification-index.md'
        (self.path.parent / 'elsewhere.md').touch()
        for example in ('orphan](PATH)', r'\[escaped](PATH)', '`[example](PATH)`',
                        '[read](elsewhere.md "example [label](PATH)")',
                        '[earlier paragraph\n\norphan](PATH)'):
            with self.subTest(example=example):
                catalog.write_text(example.replace('PATH', 'spec-example.md') + '\n' +
                                   example.replace('PATH', 'missing.md'))
                specs = audit.audit(self.root)
                self.assertEqual(audit.unindexed(self.root, specs), [self.path.relative_to(self.root).as_posix()])
                self.assertTrue(all(not spec.broken_links for spec in specs))

    def test_fence_with_trailing_text_does_not_expose_example_links(self):
        self.inspect('Status: planning\n')
        catalog = self.path.parent / 'spec-master-specification-index.md'
        catalog.write_text('~~~~markdown\n~~~~ not a closing fence\n'
                           '[Example](spec-example.md) [Draft](missing.md)\n~~~~\n')
        specs = audit.audit(self.root)
        self.assertEqual(audit.unindexed(self.root, specs), [self.path.relative_to(self.root).as_posix()])
        self.assertTrue(all(not spec.broken_links for spec in specs))

    def test_cli_readiness_fails_even_when_links_pass(self):
        self.inspect('Status: Placeholder\n')
        catalog = self.path.parent / 'spec-master-specification-index.md'
        catalog.write_text('[Example](spec-example.md)\n')
        for flag, expected in [('--check', 1), ('--check-links', 0)]:
            result = subprocess.run([sys.executable, str(MODULE), '--root', str(self.root), flag],
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, expected, result.stderr)

    def test_shorter_fence_does_not_end_example(self):
        result = self.inspect('````md\n```\nStatus: Expanded baseline\n## 1. Example\n````\n')
        self.assertEqual(result.category, 'manual-review-needed')
        self.assertEqual(result.missing_sections, list(range(1, 8)))

    def test_table_metadata_is_read_as_pending_design(self):
        result = self.inspect('| Status | Detailed engineering specification; implementation and independent review pending |\n')
        self.assertEqual(result.category, 'design-review-pending')
        self.assertIn('implementation and independent review pending', result.status)

    def test_inline_links_backticks_are_linear_time_and_handle_crlf(self):
        import time
        # Backtick ReDoS (original LINK_TOKEN) + HIGH-1 destination ReDoS payloads must stay strictly linear.
        payloads = [
            ' '.join('`' * i for i in range(1, 450)),
            '[' * 8000 + '](' * 8000,
            '[' * 4000 + '](' * 4000 + ' "unclosed)',
            '[' * 4000 + '](x' + '](y)' * 2000 + ' "unclosed)',
            '[' * 4000 + '](<' * 4000 + ')',
        ]
        for payload in payloads:
            t0 = time.perf_counter()
            list(audit.inline_links(payload))
            elapsed = time.perf_counter() - t0
            self.assertLess(elapsed, 0.5, f'inline_links took {elapsed:.3f}s on adversarial payload')
        # HIGH-4: Escaped multi-backtick runs must never raise KeyError.
        self.assertEqual(list(audit.inline_links(r'\``')), [])
        self.assertEqual(list(audit.inline_links(r'\```foo``` [ok](spec-example.md)')), ['spec-example.md'])
        # CRLF paragraph boundary must stop unclosed brackets from spanning paragraphs.
        self.assertEqual(list(audit.inline_links('[earlier\r\n\r\norphan](missing.md)')), [])
        # Backslash inside a code span is literal (CommonMark), so `]` still closes the span.
        self.assertEqual(list(audit.inline_links(r'`foo\` [ok](spec-example.md)')), ['spec-example.md'])
        # Escaped backtick outside code span does not open a code span.
        self.assertEqual(list(audit.inline_links(r'\`[ok](spec-example.md)`')), ['spec-example.md'])
        # MEDIUM-5: Escaped quotes in title, angle-bracketed destination, and balanced parens in destination.
        self.assertEqual(
            list(audit.inline_links(r'[read](elsewhere.md "example \" [label](missing.md)")')),
            ['elsewhere.md'],
        )
        self.assertEqual(list(audit.inline_links('[a](<spec example.md>) [b](foo(1).md)')), ['spec example.md', 'foo(1).md'])

    def test_status_and_heading_parsing_is_linear_time_and_single_line(self):
        import time
        # HIGH-2: Adversarial newlines and unclosed status tables must complete in linear time.
        for bad_text in ['\n' * 20000, '|Status|' + ' ' * 20000]:
            t0 = time.perf_counter()
            result = self.inspect(bad_text)
            elapsed = time.perf_counter() - t0
            self.assertLess(elapsed, 0.5, f'inspect took {elapsed:.3f}s (possible ReDoS)')
            self.assertEqual(result.category, 'manual-review-needed')
        # Cross-line status and cross-line heading must not match.
        cross = self.inspect('Status:\nExpanded baseline\n| Status | Expanded\nbaseline |\n##\n1. Fake section\n')
        self.assertEqual(cross.category, 'manual-review-needed')
        self.assertEqual(cross.missing_sections, list(range(1, 8)))

    def test_inline_triple_backtick_and_commonmark_fences(self):
        result = self.inspect('```inline``` text\n- **Status:** Expanded baseline\n[bad](missing.md)\n## 1. Scope\n')
        self.assertEqual(result.category, 'design-review-pending')
        self.assertNotIn(1, result.missing_sections)
        self.assertEqual(result.broken_links, ['missing.md'])
        # MEDIUM-5: 4-space indented ``` is not a CommonMark fence opener, and \u2028 is not a line break.
        indented = self.inspect('    ```\nStatus: Expanded baseline\nfoo\u2028## 1. NotAHeading\n## 2. Real\n')
        self.assertEqual(indented.category, 'design-review-pending')
        self.assertIn(1, indented.missing_sections)
        self.assertNotIn(2, indented.missing_sections)

    def test_local_links_reject_malformed_urls_control_chars_normpath_tricks_and_unsafe_schemes(self):
        (self.path.parent / 'real.md').write_text('ok\n', encoding='utf-8')
        (self.path.parent / 'subdir').mkdir()
        self._symlink(self.path.parent / 'sym.md', self.path.parent / 'real.md')
        sym_dir = self.path.parent / 'symdir'
        self._symlink(sym_dir, self.path.parent / 'subdir')
        abs_inside = str((self.path.parent / 'real.md').resolve())
        bad_links = [
            '.', 'subdir', 'sym.md', 'real%00.md', 'subdir%5Creal.md', abs_inside, 'C:/Windows/win.ini',
            # HIGH-5: invalid IPv6 URLs must report as broken instead of crashing urlsplit
            'http://[host]/api', 'http://[invalid',
            # HIGH-6: raw leading NUL / C0 control byte must not be stripped by urlsplit
            '\x00real.md', '\x01real.md',
            # MEDIUM-4 + R2-LOW-1: trailing slash, double slash, nonexistent/../real.md, file://, //host/path, bare //
            'real.md/', 'subdir//real.md', 'nonexistent/../real.md', 'real.md/../real.md',
            'file:///etc/passwd', '//etc/passwd', '//', '//#frag', '//?q',
        ]
        # Remove symdir before audit() walks the tree (since symlinked dirs inside spec tree are refused),
        # and verify _resolve_local_link rejects symdir/../real.md directly too.
        self.assertEqual(audit._resolve_local_link(self.root.resolve(), self.path.resolve(), 'symdir/../real.md'), (True, None))
        sym_dir.unlink()
        doc = '[ok](real.md) ' + ' '.join(f'[b{i}]({u})' for i, u in enumerate(bad_links))
        result = self.inspect(doc)
        self.assertEqual(result.broken_links, sorted(bad_links))
        # Catalog containing %00, invalid IPv6, or raw \x00 must not crash unindexed() or count as indexing.
        catalog = self.path.parent / 'spec-master-specification-index.md'
        catalog.write_text('[nul](spec-example%00.md) [raw](\x00spec-example.md) [v6](http://[host]/x) [sym](sym.md)\n', encoding='utf-8')
        specs = audit.audit(self.root)
        self.assertEqual(audit.unindexed(self.root, specs), [self.path.relative_to(self.root).as_posix()])

    def test_symlinked_spec_file_directory_fifo_oversize_and_traversal_are_refused(self):
        outside = tempfile.TemporaryDirectory()
        self.addCleanup(outside.cleanup)
        secret = Path(outside.name) / 'secret.md'
        secret.write_text('Status: Expanded baseline\n', encoding='utf-8')
        # Leaf symlink spec file
        self._symlink(self.path, secret)
        with self.assertRaises(ValueError):
            audit.audit(self.root)
        self.path.unlink()
        # Symlinked directory inside spec tree
        sym_dir = self.root / '00_PLANNING/f/linked'
        self._symlink(sym_dir, Path(outside.name))
        with self.assertRaises(ValueError):
            audit.audit(self.root)
        sym_dir.unlink()
        # Top-level symlinked 01_* directory
        top_sym = self.root / '01_LINKED'
        self._symlink(top_sym, Path(outside.name))
        with self.assertRaises(ValueError):
            audit.audit(self.root)
        top_sym.unlink()
        # Directory impersonating spec-*.md
        fake_dir = self.path.parent / 'spec-dir.md'
        fake_dir.mkdir()
        with self.assertRaises(ValueError):
            audit.audit(self.root)
        fake_dir.rmdir()
        # HIGH-7: Lexical '..' traversal in inspect() and unindexed() must fail before opening external files.
        with self.assertRaises(ValueError):
            audit.inspect(self.root, self.root / '00_PLANNING/../../etc/passwd')
        with self.assertRaises(ValueError):
            audit.unindexed(self.root, [audit.Spec('../../etc/passwd', 'catalog', 'catalog', [], [])])
        with self.assertRaises(ValueError):
            audit.unindexed(self.root, [audit.Spec('../outside.md', 'planning', 'planning', [], [])])
        # Non-UTF-8 spec file fails closed.
        self.path.write_bytes(b'\xff\xfeinvalid')
        with self.assertRaises(ValueError):
            audit.audit(self.root)
        self.path.unlink()
        # Oversize spec file (> MAX_SPEC_BYTES) fails closed.
        self.path.write_bytes(b'x' * (audit.MAX_SPEC_BYTES + 1))
        with self.assertRaises(ValueError):
            audit.audit(self.root)
        self.path.unlink()
        # FIFO impersonating spec-*.md fails closed without hanging.
        if hasattr(os, 'mkfifo'):
            os.mkfifo(self.path)
            try:
                with self.assertRaises(ValueError):
                    audit.audit(self.root)
            finally:
                self.path.unlink()

    def test_markdown_output_refuses_symlink_leaf_and_ancestors_and_writes_atomically(self):
        self.inspect('Status: planning\n')
        catalog = self.path.parent / 'spec-master-specification-index.md'
        catalog.write_text('[Example](spec-example.md)\n', encoding='utf-8')
        outside = tempfile.TemporaryDirectory()
        self.addCleanup(outside.cleanup)
        victim = Path(outside.name) / 'victim.md'
        victim.write_text('DO NOT OVERWRITE\n', encoding='utf-8')
        out_link = self.root / 'docs' / 'SPEC_READINESS.md'
        out_link.parent.mkdir(parents=True)
        self._symlink(out_link, victim)
        res = subprocess.run(
            [sys.executable, str(MODULE), '--root', str(self.root), '--markdown', str(out_link)],
            capture_output=True, text=True,
        )
        self.assertEqual(res.returncode, 2)
        self.assertEqual(victim.read_text(encoding='utf-8'), 'DO NOT OVERWRITE\n')
        out_link.unlink()
        # HIGH-3: Symlinked grandparent directory (docs -> outside) must not create outside/sub or write outside.
        out_link.parent.rmdir()
        self._symlink(self.root / 'docs', Path(outside.name))
        nested_out = self.root / 'docs' / 'sub' / 'SPEC_READINESS.md'
        res_ancestor = subprocess.run(
            [sys.executable, str(MODULE), '--root', str(self.root), '--markdown', str(nested_out)],
            capture_output=True, text=True,
        )
        self.assertEqual(res_ancestor.returncode, 2)
        self.assertFalse((Path(outside.name) / 'sub').exists())
        (self.root / 'docs').unlink()
        # Parent traversal '..' in --markdown is refused.
        res_dotdot = subprocess.run(
            [sys.executable, str(MODULE), '--root', str(self.root), '--markdown', str(self.root / 'docs/../escape.md')],
            capture_output=True, text=True,
        )
        self.assertEqual(res_dotdot.returncode, 2)
        # Real target writes cleanly with no lingering temp files.
        ok = subprocess.run(
            [sys.executable, str(MODULE), '--root', str(self.root), '--markdown', str(out_link)],
            capture_output=True, text=True,
        )
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertTrue(out_link.is_file())
        self.assertEqual([p.name for p in out_link.parent.iterdir()], ['SPEC_READINESS.md'])

    def test_invalid_root_fails_closed_and_render_escapes_special_chars(self):
        missing = self.root / 'does-not-exist'
        res = subprocess.run(
            [sys.executable, str(MODULE), '--root', str(missing)],
            capture_output=True, text=True,
        )
        self.assertEqual(res.returncode, 2)
        tricky = audit.Spec('00_PLANNING/a|b `c` <d> (1)/spec-x.md', 'planning', 'cat|<b>', [], [])
        rendered = audit.render([tricky])
        self.assertIn(r'[00_PLANNING/a\|b \`c\` &lt;d&gt; (1)/spec-x.md](../00_PLANNING/a%7Cb%20%60c%60%20%3Cd%3E%20%281%29/spec-x.md)', rendered)
        self.assertIn(r'| cat\|&lt;b&gt; |', rendered)

    def test_non_dir_fd_fallback_matches_hardening(self):
        from unittest import mock
        self.inspect('Status: planning\n')
        catalog = self.path.parent / 'spec-master-specification-index.md'
        catalog.write_text('[Example](spec-example.md)\n', encoding='utf-8')
        outside = tempfile.TemporaryDirectory()
        self.addCleanup(outside.cleanup)
        with mock.patch.object(audit, 'SUPPORTS_DIR_FD', False):
            specs = audit.audit(self.root)
            self.assertEqual(len(specs), 2)
            self.assertEqual(audit.unindexed(self.root, specs), [])
            out_ok = self.root / 'out_fallback' / 'SPEC_READINESS.md'
            audit._write_markdown_atomic(out_ok, audit.render(specs), raw_root=self.root, root_resolved=self.root.resolve())
            self.assertTrue(out_ok.is_file())
            self.assertEqual([p.name for p in out_ok.parent.iterdir()], ['SPEC_READINESS.md'])
            sym_parent = self.root / 'sym_parent'
            self._symlink(sym_parent, Path(outside.name))
            with self.assertRaises(ValueError):
                audit._write_markdown_atomic(
                    sym_parent / 'sub' / 'SPEC_READINESS.md',
                    audit.render(specs),
                    raw_root=self.root,
                    root_resolved=self.root.resolve(),
                )
            self.assertFalse((Path(outside.name) / 'sub').exists())

    def test_wide_spec_tree_uses_bounded_dir_fds(self):
        from unittest import mock
        wide_root = self.root / '00_PLANNING' / 'wide'
        wide_root.mkdir(parents=True)
        for idx in range(150):
            d = wide_root / f'sub_{idx:03d}'
            d.mkdir()
            (d / 'spec-item.md').write_text('Status: planning\n', encoding='utf-8')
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

        with mock.patch.object(audit.os, 'open', side_effect=tracked_open), \
             mock.patch.object(audit.os, 'close', side_effect=tracked_close):
            found = audit._walk_specs(self.root.resolve())
        self.assertEqual(len(found), 150)
        self.assertEqual(open_fds, set())
        self.assertLessEqual(peak_fds, 4)

    def test_unbalanced_paren_links_do_not_hide_following_links_or_corrupt_destinations(self):
        import time
        # R2-MEDIUM-2: Unbalanced '(' inside an earlier unclosed bracket must not corrupt or hide later broken links.
        result = self.inspect('[see [note](https://example.com/a(b](missing.md)\n')
        self.assertEqual(result.broken_links, ['missing.md'])
        self.assertEqual(list(audit.inline_links('[[a](x(y](missing.md "ok")')), ['missing.md'])
        self.assertEqual(list(audit.inline_links('[a](foo((bar)')), [])
        self.assertEqual(list(audit.inline_links('[a](foo((1) "title")')), [])
        self.assertEqual(list(audit.inline_links('([a](spec-example.md)) ([b](spec-example.md "t")) [c](foo(1).md "t")')),
                         ['spec-example.md', 'spec-example.md', 'foo(1).md'])
        t0 = time.perf_counter()
        self.assertEqual(list(audit.inline_links('[' * 4000 + '](a(' * 4000 + ')')), [])
        self.assertLess(time.perf_counter() - t0, 0.5)

    def test_concurrent_mkdir_race_and_drive_relative_markdown_paths(self):
        from pathlib import PureWindowsPath
        from unittest import mock
        # R2-LOW-3: Windows drive-relative and root-relative non-absolute output paths must fail closed.
        for bad_win in (PureWindowsPath('C:docs/SPEC_READINESS.md'), PureWindowsPath('\\docs\\SPEC_READINESS.md')):
            with self.assertRaises(ValueError):
                audit._markdown_anchor_and_parts(bad_win, self.root, self.root.resolve())
        # R2-LOW-2: Concurrent FileExistsError during directory creation still opens safely via O_NOFOLLOW.
        real_mkdir = os.mkdir
        raced = False

        def racing_mkdir(path, mode=0o777, *, dir_fd=None):
            nonlocal raced
            if not raced:
                raced = True
                real_mkdir(path, mode, dir_fd=dir_fd)
                raise FileExistsError(path)
            return real_mkdir(path, mode, dir_fd=dir_fd)

        target = self.root / 'raced_docs' / 'SPEC_READINESS.md'
        with mock.patch.object(audit.os, 'mkdir', side_effect=racing_mkdir):
            audit._write_markdown_atomic(target, '# ok\n', raw_root=self.root, root_resolved=self.root.resolve())
        self.assertTrue(raced)
        self.assertEqual(target.read_text(encoding='utf-8'), '# ok\n')


if __name__ == '__main__':
    unittest.main()
