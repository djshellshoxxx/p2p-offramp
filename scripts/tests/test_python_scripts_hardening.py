"""Adversarial hardening tests for Python verification, ledger, and vector scripts:
  - scripts/check-crypto-cache.py
  - scripts/consolidation/branch-ledger.py
  - scripts/vectors/check_g16_evm_openssl.py
  - scripts/vectors/check_qr_codec.py
  - scripts/vectors/g16_vectors.py
Isolated temporary fixtures and synthetic keys only; never contacts network or modifies repo fixtures.
"""
import base64
import gzip
import hashlib
import importlib.util
import io
import json
import os
import pathlib
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
import unittest.mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
CHECK_CACHE = ROOT / "scripts/check-crypto-cache.py"
BRANCH_LEDGER = ROOT / "scripts/consolidation/branch-ledger.py"
CHECK_G16_OPENSSL = ROOT / "scripts/vectors/check_g16_evm_openssl.py"
CHECK_QR_CODEC = ROOT / "scripts/vectors/check_qr_codec.py"
G16_VECTORS = ROOT / "scripts/vectors/g16_vectors.py"


def load_module(name: str, path: pathlib.Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def make_tar_gz(entries):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for item in entries:
            if len(item) == 2:
                arcname, data = item
                info = tarfile.TarInfo(name=arcname)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
            else:
                arcname, kind, linkname = item
                info = tarfile.TarInfo(name=arcname)
                info.type = kind
                info.linkname = linkname
                tar.addfile(info)
    return buf.getvalue()


def make_streaming_bomb_tar_gz(expanded_size: int) -> bytes:
    """Builds a tiny compressed .tar.gz with a GNU longname header expanding past MAX_DECOMPRESSED_BYTES."""
    buf = io.BytesIO()
    with gzip.GzipFile(fileobj=buf, mode="wb", compresslevel=9) as gz:
        info = tarfile.TarInfo(name="././@LongLink")
        info.type = tarfile.GNUTYPE_LONGNAME
        info.size = expanded_size
        gz.write(info.tobuf())
        block = b"a" * (1024 * 1024)
        remaining = expanded_size
        while remaining > 0:
            chunk = block if remaining >= len(block) else b"a" * remaining
            gz.write(chunk)
            remaining -= len(chunk)
        pad = (-expanded_size) % 512
        if pad:
            gz.write(b"\x00" * pad)
        gz.write(b"\x00" * 1024)
    return buf.getvalue()


def stage_crypto_cache(base: pathlib.Path, pkg_files=None, raw_archives=None):
    pkg_files = pkg_files if pkg_files is not None else {
        "@noble/hashes": [("package/index.js", b"export const h = 1;\n")],
        "@noble/curves": [("package/secp256k1.js", b"export const c = 2;\n")],
    }
    raw_archives = raw_archives or {}
    root = base / "repo"
    cache = base / "npm-cache"
    root.mkdir(parents=True)
    cache.mkdir(parents=True)
    packages = {}
    for name in ("@noble/hashes", "@noble/curves"):
        entries = pkg_files.get(name, [])
        archive_bytes = raw_archives[name] if name in raw_archives else make_tar_gz(entries)
        sha512_raw = hashlib.sha512(archive_bytes).digest()
        sha512_hex = sha512_raw.hex()
        integrity = "sha512-" + base64.b64encode(sha512_raw).decode("ascii")
        archive_path = cache / "_cacache/content-v2/sha512" / sha512_hex[:2] / sha512_hex[2:4] / sha512_hex[4:]
        archive_path.parent.mkdir(parents=True, exist_ok=True)
        archive_path.write_bytes(archive_bytes)
        packages["node_modules/" + name] = {"version": "1.0.0", "integrity": integrity}
        installed = root / "node_modules" / name
        installed.mkdir(parents=True, exist_ok=True)
        for item in entries:
            if len(item) == 2 and item[0].startswith("package/") and ".." not in item[0] and "\\" not in item[0]:
                rel = item[0][len("package/"):]
                out = installed / rel
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(item[1])
    (root / "package-lock.json").write_text(json.dumps({"packages": packages}), encoding="utf-8")
    return root, cache


class CheckCryptoCacheHardeningTests(unittest.TestCase):
    def test_import_is_inert_and_happy_path_passes_via_library_and_cli(self):
        mod = load_module("check_crypto_cache", CHECK_CACHE)
        self.assertTrue(callable(getattr(mod, "check_crypto_cache", None)))
        self.assertTrue(callable(getattr(mod, "main", None)))
        with tempfile.TemporaryDirectory(prefix="p2p-cache-ok-") as tmp:
            root, cache = stage_crypto_cache(pathlib.Path(tmp))
            result = mod.check_crypto_cache(cache, root=root)
            self.assertEqual(len(result["providers"]), 2)
            self.assertTrue(all(p["allInstalledFilesMatch"] for p in result["providers"]))
            self.assertEqual(len(result["packageLockSha256"]), 64)

            cli_ok = subprocess.run([sys.executable, "-I", str(CHECK_CACHE), str(cache)], cwd=root, capture_output=True, text=True)
            self.assertEqual(cli_ok.returncode, 0, cli_ok.stderr)
            self.assertEqual(json.loads(cli_ok.stdout), result)

            cli_bad = subprocess.run([sys.executable, "-I", str(CHECK_CACHE)], cwd=root, capture_output=True, text=True)
            self.assertNotEqual(cli_bad.returncode, 0)
            self.assertIn("Pass an existing npm cache directory", cli_bad.stderr)

    def test_rejects_decompression_bombs_truncated_gzip_empty_archive_and_tar_attacks(self):
        mod = load_module("check_crypto_cache", CHECK_CACHE)
        with tempfile.TemporaryDirectory(prefix="p2p-cache-tar-") as tmp:
            base = pathlib.Path(tmp)

            # 1) Gzip decompression bomb (>32 MiB expanded from ~35 KiB compressed) strictly hits _BoundedReader (H1).
            bomb_bytes = make_streaming_bomb_tar_gz(36 * 1024 * 1024)
            self.assertLess(len(bomb_bytes), 200_000, "test bomb must be tiny compressed")
            r_bomb, c_bomb = stage_crypto_cache(base / "bomb", raw_archives={"@noble/hashes": bomb_bytes})
            with self.assertRaisesRegex(ValueError, r"Decompressed archive exceeds maximum allowed size"):
                mod.check_crypto_cache(c_bomb, root=r_bomb)

            # 2) Truncated gzip raises ValueError('Corrupt package archive'), not uncaught EOFError/zlib.error (H1).
            valid_tar = make_tar_gz([("package/index.js", b"export const h = 1;\n")])
            r_trunc, c_trunc = stage_crypto_cache(base / "trunc", raw_archives={"@noble/hashes": valid_tar[:-10]})
            with self.assertRaisesRegex(ValueError, r"Corrupt package archive"):
                mod.check_crypto_cache(c_trunc, root=r_trunc)

            # 3) Member count > MAX_MEMBERS refused before reading full archive (H1).
            many_dirs = [(f"package/d{i}", tarfile.DIRTYPE, "") for i in range(mod.MAX_MEMBERS + 1)]
            r_many, c_many = stage_crypto_cache(
                base / "many",
                pkg_files={"@noble/hashes": [("package/index.js", b"x")], "@noble/curves": [("package/secp256k1.js", b"x")]},
                raw_archives={"@noble/hashes": make_tar_gz(many_dirs)},
            )
            with self.assertRaisesRegex(ValueError, r"Package archive exceeds member limit"):
                mod.check_crypto_cache(c_many, root=r_many)

            # 4) Empty zero-file archive refused (L2).
            r_empty, c_empty = stage_crypto_cache(
                base / "empty",
                pkg_files={"@noble/hashes": [], "@noble/curves": [("package/secp256k1.js", b"x")]},
            )
            with self.assertRaisesRegex(ValueError, r"contains no files"):
                mod.check_crypto_cache(c_empty, root=r_empty)

            # 5) Backslash, dot segment, .. traversal, symlink, and hardlink members all refused.
            for label, bad_entries in (
                ("backslash", [("package/sub\\evil.js", b"x")]),
                ("dot-seg", [("package/./index.js", b"x")]),
                ("dotdot", [("package/../escape.js", b"x")]),
                ("symlink", [("package/link.js", tarfile.SYMTYPE, "/etc/passwd")]),
                ("hardlink", [("package/index.js", b"x"), ("package/hard.js", tarfile.LNKTYPE, "package/index.js")]),
            ):
                r, c = stage_crypto_cache(base / f"tar-{label}", {
                    "@noble/hashes": bad_entries,
                    "@noble/curves": [("package/secp256k1.js", b"export const c = 2;\n")],
                })
                with self.subTest(label=label):
                    with self.assertRaisesRegex(ValueError, r"Unexpected package archive member"):
                        mod.check_crypto_cache(c, root=r)

    def test_rejects_bad_integrity_symlinks_dangling_links_unreadable_subdir_and_fifos(self):
        mod = load_module("check_crypto_cache", CHECK_CACHE)
        with tempfile.TemporaryDirectory(prefix="p2p-cache-fs-") as tmp:
            base = pathlib.Path(tmp)

            # 1) Non-64-byte sha512 integrity refused.
            root1, cache1 = stage_crypto_cache(base / "short-int")
            lock = json.loads((root1 / "package-lock.json").read_text(encoding="utf-8"))
            lock["packages"]["node_modules/@noble/hashes"]["integrity"] = "sha512-" + base64.b64encode(b"\x01\x02").decode("ascii")
            (root1 / "package-lock.json").write_text(json.dumps(lock), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, r"digest length"):
                mod.check_crypto_cache(cache1, root=root1)

            # 2) Dangling symlink inside installed provider dir detected and refused.
            root2, cache2 = stage_crypto_cache(base / "dangling")
            os.symlink(base / "nonexistent-target", root2 / "node_modules/@noble/hashes/dangling.js")
            with self.assertRaisesRegex(ValueError, r"Unexpected symlink"):
                mod.check_crypto_cache(cache2, root=root2)

            # 3) Symlinked directory inside installed provider dir refused.
            root3, cache3 = stage_crypto_cache(base / "symdir")
            ext_dir = base / "ext-empty"
            ext_dir.mkdir()
            os.symlink(ext_dir, root3 / "node_modules/@noble/hashes/sub")
            with self.assertRaisesRegex(ValueError, r"Unexpected symlink"):
                mod.check_crypto_cache(cache3, root=root3)

            # 4) Symlinked node_modules/@noble directory refused.
            root4, cache4 = stage_crypto_cache(base / "sym-scope")
            ext_scope = base / "ext-scope"
            (root4 / "node_modules/@noble").rename(ext_scope)
            os.symlink(ext_scope, root4 / "node_modules/@noble")
            with self.assertRaisesRegex(ValueError, r"Directory must not be a symlink"):
                mod.check_crypto_cache(cache4, root=root4)

            # 5) Symlinked repo_root refused (M2).
            root5, cache5 = stage_crypto_cache(base / "sym-root-target")
            sym_root = base / "sym-root-link"
            os.symlink(root5, sym_root)
            with self.assertRaisesRegex(ValueError, r"Directory must not be a symlink: root"):
                mod.check_crypto_cache(cache5, root=sym_root)

            # 6) Symlinked intermediate dir inside cache refused (M2).
            root6, cache6 = stage_crypto_cache(base / "sym-cache-sub")
            ext_cacache = base / "ext-cacache"
            (cache6 / "_cacache").rename(ext_cacache)
            os.symlink(ext_cacache, cache6 / "_cacache")
            with self.assertRaisesRegex(ValueError, r"Directory must not be a symlink"):
                mod.check_crypto_cache(cache6, root=root6)

            # 7) Unreadable chmod 000 subdir inside installed dir fails closed (M2; root-container safe).
            root7, cache7 = stage_crypto_cache(base / "unreadable-sub")
            hidden_dir = root7 / "node_modules/@noble/hashes/secret-sub"
            hidden_dir.mkdir()
            (hidden_dir / "extra.js").write_text("evil", encoding="utf-8")
            os.chmod(hidden_dir, 0o000)
            try:
                bypassed = False
                try:
                    os.listdir(hidden_dir)
                    bypassed = True
                except PermissionError:
                    bypassed = False
                if not bypassed:
                    with self.assertRaisesRegex(ValueError, r"Unreadable|Unable to open directory"):
                        mod.check_crypto_cache(cache7, root=root7)
                else:
                    # Privileged root environments (e.g. CAP_DAC_OVERRIDE) bypass chmod 000;
                    # verify extra files are still refused and test explicit PermissionError below.
                    with self.assertRaisesRegex(ValueError, r"Unexpected installed provider files"):
                        mod.check_crypto_cache(cache7, root=root7)
            finally:
                os.chmod(hidden_dir, 0o700)
            # Deterministically verify fail-closed handling when os.listdir raises PermissionError (works under root too).
            real_listdir = os.listdir
            def deny_second_listdir(arg="."):
                if isinstance(arg, int) and os.path.sameopenfile(arg, hidden_fd):
                    raise PermissionError("simulated unreadable subdir")
                return real_listdir(arg)
            hidden_fd = os.open(hidden_dir, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
            try:
                with unittest.mock.patch.object(mod.os, "listdir", side_effect=deny_second_listdir):
                    with self.assertRaisesRegex(ValueError, r"Unreadable directory inside installed provider"):
                        mod.check_crypto_cache(cache7, root=root7)
            finally:
                os.close(hidden_fd)

            # 8) Symlinked package-lock.json refused.
            root8, cache8 = stage_crypto_cache(base / "sym-lock")
            ext_lock = base / "ext-lock.json"
            (root8 / "package-lock.json").rename(ext_lock)
            os.symlink(ext_lock, root8 / "package-lock.json")
            with self.assertRaisesRegex(ValueError, r"Expected regular file"):
                mod.check_crypto_cache(cache8, root=root8)

            # 9) FIFO package-lock.json refused promptly without blocking.
            root9, cache9 = stage_crypto_cache(base / "fifo-lock")
            (root9 / "package-lock.json").unlink()
            os.mkfifo(root9 / "package-lock.json")
            t0 = time.monotonic()
            with self.assertRaisesRegex(ValueError, r"Expected regular file"):
                mod.check_crypto_cache(cache9, root=root9)
            self.assertLess(time.monotonic() - t0, 1.0)


class BranchLedgerHardeningTests(unittest.TestCase):
    def _make_git_fixture(self, base: pathlib.Path):
        env = {
            **os.environ,
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
        }
        remote = base / "remote.git"
        work = base / "work"
        subprocess.run(["git", "init", "--bare", str(remote)], check=True, capture_output=True, env=env)
        subprocess.run(["git", "clone", str(remote), str(work)], check=True, capture_output=True, env=env)
        subprocess.run(["git", "-C", str(work), "checkout", "-b", "main"], check=True, capture_output=True, env=env)
        (work / "README.md").write_text("base\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(work), "add", "README.md"], check=True, capture_output=True, env=env)
        subprocess.run(["git", "-C", str(work), "commit", "-m", "init"], check=True, capture_output=True, env=env)
        subprocess.run(["git", "-C", str(work), "push", "-u", "origin", "main"], check=True, capture_output=True, env=env)
        subprocess.run(["git", "-C", str(work), "checkout", "-b", "feat/sample"], check=True, capture_output=True, env=env)
        # Include both valid non-ASCII UTF-8 and raw non-UTF-8 POSIX filename bytes to verify git diff -z handling.
        (work / "docs").mkdir()
        (work / "docs/café.md").write_text("bonjour\n", encoding="utf-8")
        raw_name_path = os.path.join(os.fsencode(work / "docs"), b"raw-\xff.md")
        with open(raw_name_path, "wb") as handle:
            handle.write(b"raw bytes filename\n")
        subprocess.run(["git", "-C", str(work), "add", "docs/café.md", os.fsdecode(b"docs/raw-\xff.md")], check=True, capture_output=True, env=env)
        subprocess.run(["git", "-C", str(work), "commit", "-m", "feat non-ascii and raw bytes"], check=True, capture_output=True, env=env)
        subprocess.run(["git", "-C", str(work), "push", "-u", "origin", "feat/sample"], check=True, capture_output=True, env=env)
        subprocess.run(["git", "-C", str(work), "fetch", "origin"], check=True, capture_output=True, env=env)
        return work

    def test_import_inert_non_ascii_diff_flag_injection_symlinks_parent_symlink_and_markdown_escaping(self):
        mod = load_module("branch_ledger", BRANCH_LEDGER)
        self.assertTrue(callable(getattr(mod, "build_ledger", None)))
        self.assertTrue(callable(getattr(mod, "render_markdown", None)))
        self.assertTrue(callable(getattr(mod, "main", None)))

        with tempfile.TemporaryDirectory(prefix="p2p-ledger-") as tmp:
            base = pathlib.Path(tmp)
            work = self._make_git_fixture(base)
            before_dispositions = dict(mod.DISPOSITIONS)

            # Option-like candidate refs rejected before invoking git.
            for bad_ref in ("--all", "-n", "--help", "", "bad\x00ref"):
                with self.assertRaisesRegex(ValueError, r"Invalid git ref"):
                    mod.build_ledger(work, bad_ref)

            # Non-ASCII UTF-8 (docs/café.md) and raw non-UTF-8 POSIX (docs/raw-\xff.md) paths are both counted safely.
            ledger = mod.build_ledger(work, "origin/main")
            self.assertEqual(mod.DISPOSITIONS, before_dispositions, "build_ledger must not mutate global DISPOSITIONS")
            names = [r["branch"] for r in ledger["branches"]]
            self.assertEqual(names, ["feat/sample", "main"])
            feat_row = next(r for r in ledger["branches"] if r["branch"] == "feat/sample")
            self.assertFalse(feat_row["in_main"])
            self.assertEqual(feat_row["unique_commits"], 1)
            self.assertEqual(feat_row["branch_files"], 2)
            self.assertEqual(feat_row["files_not_matching_candidate"], 2)
            self.assertEqual(feat_row["missing_in_candidate"], 2)
            # Ensure JSON encoding with ensure_ascii=False succeeds cleanly without lone-surrogate UnicodeEncodeError.
            json.dumps(ledger, ensure_ascii=False).encode("utf-8")
            self.assertIn("docs/raw-\ufffd.md", feat_row["absent_by_area"])

            # Markdown renderer escapes backslash-before-pipe (\|), backticks in head, HTML tags, and Unicode linebreaks (L1).
            md = mod.render_markdown([
                {"branch": "feat/a\\|b\u2028c", "head": "ab`cd" + "0" * 35, "prs": ["#1-><script>"], "ahead_main": 1, "behind_main": 0,
                 "in_main": False, "in_candidate": False, "unique_commits": 1, "equivalent_commits": 0,
                 "files_not_matching_candidate": 1, "branch_files": 1, "missing_in_candidate": 1},
            ])
            lines = md.splitlines()
            self.assertEqual(len(lines), 3, f"Unicode linebreak broke markdown table: {lines!r}")
            data_line = lines[2]
            self.assertIn(r"`feat/a\\\|b c`", data_line)
            self.assertIn("`ab'cd00000`", data_line)
            self.assertIn("&lt;script&gt;", data_line)
            self.assertEqual(data_line.replace(r"\|", "").count("|"), 10)

            # Happy-path CLI writes both out.json and out.md cleanly.
            out_json = base / "out-dir/ledger.json"
            out_md = base / "out-dir/ledger.md"
            cli_ok = subprocess.run(
                [sys.executable, "-I", str(BRANCH_LEDGER), "origin/main", str(out_json), str(out_md)],
                cwd=ROOT,
                env={**os.environ, "LEDGER_REPO": str(work)},
                capture_output=True,
                text=True,
            )
            self.assertEqual(cli_ok.returncode, 0, cli_ok.stderr)
            self.assertEqual(len(json.loads(out_json.read_text(encoding="utf-8"))["branches"]), 2)
            self.assertIn("feat/sample", out_md.read_text(encoding="utf-8"))

            # Bad CLI arg count returns exit 2.
            cli_bad = subprocess.run([sys.executable, "-I", str(BRANCH_LEDGER), "origin/main"], capture_output=True, text=True)
            self.assertEqual(cli_bad.returncode, 2)

            # Symlinked output, dangling symlink, FIFO, symlinked parent dir, and symlinked nested parent all refused (H2).
            victim_dir = base / "victim-dir"
            victim_dir.mkdir()
            victim = victim_dir / "victim.json"
            victim.write_text("KEEP_VICTIM", encoding="utf-8")

            sym_file = base / "out-sym.json"
            os.symlink(victim, sym_file)
            dangling = base / "out-dangling.json"
            os.symlink(victim_dir / "does-not-exist.json", dangling)
            fifo_out = base / "out-fifo.json"
            os.mkfifo(fifo_out)
            sym_parent = base / "sym-parent"
            os.symlink(victim_dir, sym_parent)

            for bad_out in (sym_file, dangling, fifo_out, sym_parent / "victim.json", sym_parent / "nested/new.json"):
                with self.subTest(bad_out=str(bad_out)):
                    with self.assertRaisesRegex(ValueError, r"Refusing"):
                        mod.write_text_atomic_no_symlink(bad_out, '{"hijacked":true}\n')
            self.assertEqual(victim.read_text(encoding="utf-8"), "KEEP_VICTIM")
            self.assertFalse((victim_dir / "nested").exists())

            # Symlinked out.md via CLI also refused without modifying victim.
            sym_md = base / "out-sym.md"
            os.symlink(victim, sym_md)
            res_md = subprocess.run(
                [sys.executable, "-I", str(BRANCH_LEDGER), "origin/main", str(base / "ok2.json"), str(sym_md)],
                cwd=ROOT,
                env={**os.environ, "LEDGER_REPO": str(work)},
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(res_md.returncode, 0)
            self.assertEqual(victim.read_text(encoding="utf-8"), "KEEP_VICTIM")


class CheckG16OpenSSLHardeningTests(unittest.TestCase):
    def test_import_inert_low_s_v_binding_range_checks_and_python_dash_O(self):
        mod = load_module("check_g16_evm_openssl", CHECK_G16_OPENSSL)
        self.assertTrue(callable(getattr(mod, "verify_g16_evm_vectors", None)))
        self.assertTrue(callable(getattr(mod, "main", None)))

        committed = json.loads((ROOT / "packages/wallet/test/fixtures/g16-evm-independent.json").read_text(encoding="utf-8"))

        with tempfile.TemporaryDirectory(prefix="p2p-g16-ssl-") as tmp:
            base = pathlib.Path(tmp)

            # Committed fixture passes under python3 -O -I.
            good = base / "good.json"
            good.write_text(json.dumps(committed), encoding="utf-8")
            ok = subprocess.run([sys.executable, "-O", "-I", str(CHECK_G16_OPENSSL), str(good)], capture_output=True, text=True)
            self.assertEqual(ok.returncode, 0, ok.stderr)
            self.assertIn("4 independently verified", ok.stdout)

            # Mismatched public key MUST fail even under python3 -O with explicit publicKey error.
            bad_pub = json.loads(json.dumps(committed))
            signed = next(v for v in bad_pub["vectors"] if v.get("acceptances"))
            signed["acceptances"][0]["publicKey"] = signed["acceptances"][1]["publicKey"]
            bad_pub_path = base / "bad-pub.json"
            bad_pub_path.write_text(json.dumps(bad_pub), encoding="utf-8")
            res_o = subprocess.run([sys.executable, "-O", "-I", str(CHECK_G16_OPENSSL), str(bad_pub_path)], capture_output=True, text=True)
            self.assertNotEqual(res_o.returncode, 0, "python3 -O must still refuse publicKey mismatch")
            self.assertIn("publicKey", res_o.stderr)

            # M1: High-S malleated twin (r, N - s, flipped v) MUST be refused (EIP-2 low-S).
            high_s_doc = json.loads(json.dumps(committed))
            vec = next(v for v in high_s_doc["vectors"] if v.get("acceptances"))
            sig_hex = vec["acceptances"][0]["signature"]
            orig_r = int(sig_hex[:64], 16)
            orig_s = int(sig_hex[64:128], 16)
            orig_v = int(sig_hex[128:130], 16)
            high_s = mod.SECP256K1_ORDER - orig_s
            flipped_v = 28 if orig_v == 27 else 27
            vec["acceptances"][0]["signature"] = f"{orig_r:064x}{high_s:064x}{flipped_v:02x}"
            with self.assertRaisesRegex(ValueError, r"low-S|out of range"):
                mod.verify_g16_evm_vectors(high_s_doc)

            # M1: Valid (r, s) with flipped recovery id v (27 <-> 28) MUST be refused!
            bad_v_parity_doc = json.loads(json.dumps(committed))
            vec2 = next(v for v in bad_v_parity_doc["vectors"] if v.get("acceptances"))
            vec2["acceptances"][0]["signature"] = f"{orig_r:064x}{orig_s:064x}{flipped_v:02x}"
            with self.assertRaisesRegex(ValueError, r"recovery id v does not match"):
                mod.verify_g16_evm_vectors(bad_v_parity_doc)

            # Malformed hex, whitespace, lengths, r=0, s=0, r>=N, bad v=0x00, short termsHash all refused.
            for label, pattern, mutate in (
                ("ws-sig", r"65-byte EVM signature", lambda a, v: a.__setitem__("signature", " " + a["signature"])),
                ("64b-sig", r"65-byte EVM signature", lambda a, v: a.__setitem__("signature", a["signature"][:128])),
                ("66b-sig", r"65-byte EVM signature", lambda a, v: a.__setitem__("signature", a["signature"] + "00")),
                ("r-zero", r"out of range", lambda a, v: a.__setitem__("signature", "00" * 32 + a["signature"][64:])),
                ("s-zero", r"out of range", lambda a, v: a.__setitem__("signature", a["signature"][:64] + "00" * 32 + a["signature"][128:])),
                ("r-ge-n", r"out of range", lambda a, v: a.__setitem__("signature", f"{mod.SECP256K1_ORDER:064x}" + a["signature"][64:])),
                ("bad-v-00", r"out of range", lambda a, v: a.__setitem__("signature", a["signature"][:128] + "00")),
                ("short-hash", r"termsHash", lambda a, v: v.__setitem__("termsHash", v["termsHash"][:62])),
            ):
                mutated = json.loads(json.dumps(committed))
                mv = next(v for v in mutated["vectors"] if v.get("acceptances"))
                mutate(mv["acceptances"][0], mv)
                with self.subTest(label=label):
                    with self.assertRaisesRegex(ValueError, pattern):
                        mod.verify_g16_evm_vectors(mutated)

            # Symlinked input file and FIFO input file refused cleanly without blocking.
            sym_in = base / "sym.json"
            os.symlink(good, sym_in)
            res_sym = subprocess.run([sys.executable, "-I", str(CHECK_G16_OPENSSL), str(sym_in)], capture_output=True, text=True)
            self.assertNotEqual(res_sym.returncode, 0)
            self.assertIn("regular file", res_sym.stderr)

            fifo_in = base / "fifo.json"
            os.mkfifo(fifo_in)
            t0 = time.monotonic()
            res_fifo = subprocess.run([sys.executable, "-I", str(CHECK_G16_OPENSSL), str(fifo_in)], capture_output=True, text=True, timeout=5)
            self.assertNotEqual(res_fifo.returncode, 0)
            self.assertLess(time.monotonic() - t0, 1.0)

            # Missing AND extra CLI arguments refused cleanly.
            for cli_args in ([], [str(good), "extra"]):
                res_cli = subprocess.run([sys.executable, "-I", str(CHECK_G16_OPENSSL), *cli_args], capture_output=True, text=True)
                self.assertNotEqual(res_cli.returncode, 0)
                self.assertIn("Usage:", res_cli.stderr)


class CheckQrCodecHardeningTests(unittest.TestCase):
    def test_qr_oracle_rejects_bad_cli_args_symlinks_sidecars_fifos_cycles_non_str_keys_and_works_under_dash_O(self):
        mod = load_module("check_qr_codec_hardening", CHECK_QR_CODEC)

        # Untampered committed vectors pass under python3 -O -I.
        ok_o = subprocess.run([sys.executable, "-O", "-I", str(CHECK_QR_CODEC)], cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(ok_o.returncode, 0, ok_o.stderr)
        self.assertIn("PASS:", ok_o.stdout)

        # Cyclic objects in jcs() fail with Refused("DEPTH_EXCEEDED"), and non-str dict keys raise Refused("UNSUPPORTED_VALUE") (L2).
        cyc = {}
        cyc["self"] = cyc
        with self.assertRaises(mod.Refused) as ctx:
            mod.jcs(cyc)
        self.assertEqual(ctx.exception.code, "DEPTH_EXCEEDED")

        with self.assertRaises(mod.Refused) as ctx_key:
            mod.jcs({1: "a"})
        self.assertEqual(ctx_key.exception.code, "UNSUPPORTED_VALUE")

        # Bad CLI invocations return exit 2 cleanly (no raw IndexError).
        for bad_args in (["--vectors"], ["--unknown"], ["--vectors", "a", "--vectors", "b"], ["extra"]):
            res = subprocess.run([sys.executable, "-I", str(CHECK_QR_CODEC), *bad_args], cwd=ROOT, capture_output=True, text=True)
            self.assertEqual(res.returncode, 2, f"must refuse {bad_args}")
            self.assertNotIn("Traceback", res.stderr)

        # Damaged symbol module MUST still fail under python3 -O (proving read_symbol does not rely on `assert`).
        doc = json.loads((ROOT / "packages/qr/test/fixtures/vectors.json").read_text(encoding="utf-8"))
        matrix = next(m for m in doc["vectors"]["qrSymbol"]["matrices"] if m["name"] == "hello-world-Q")
        size = matrix["size"]
        rows = ["".join(f"{int(d, 16):04b}" for d in row)[:size] for row in matrix["rowsHex"]]
        rows[-1] = rows[-1][:-1] + ("0" if rows[-1][-1] == "1" else "1")
        padded = [row.ljust(-(-size // 4) * 4, "0") for row in rows]
        matrix["rowsHex"] = ["".join(f"{int(row[k:k + 4], 2):x}" for k in range(0, len(row), 4)) for row in padded]
        matrix["rowsSha256"] = hashlib.sha256("\n".join(rows).encode()).hexdigest()
        doc["meta"]["contentSha256"] = hashlib.sha256(mod.jcs_bytes(doc["vectors"])).hexdigest()

        with tempfile.TemporaryDirectory(prefix="p2p-qr-hardening-") as tmp:
            base = pathlib.Path(tmp)
            tampered = base / "vectors.json"
            body = json.dumps(doc, indent=2, ensure_ascii=False) + "\n"
            tampered.write_text(body, encoding="utf-8")
            sidecar = base / "vectors.json.sha256"
            sidecar.write_text(hashlib.sha256(body.encode()).hexdigest() + "  vectors.json\n", encoding="utf-8")

            res_o = subprocess.run([sys.executable, "-O", "-I", str(CHECK_QR_CODEC), "--vectors", str(tampered)], cwd=ROOT, capture_output=True, text=True)
            self.assertNotEqual(res_o.returncode, 0, "python3 -O must still catch RS block damage")
            self.assertIn("RS block", res_o.stderr)

            # Empty sidecar produces clean FAIL (no IndexError traceback).
            sidecar.write_text("   \n", encoding="utf-8")
            res_empty = subprocess.run([sys.executable, "-I", str(CHECK_QR_CODEC), "--vectors", str(tampered)], cwd=ROOT, capture_output=True, text=True)
            self.assertNotEqual(res_empty.returncode, 0)
            self.assertIn("sidecar SHA-256", res_empty.stderr)
            self.assertNotIn("Traceback", res_empty.stderr)

            # Symlinked sidecar, dangling sidecar, and FIFO sidecar all refused cleanly without blocking.
            valid_copy = base / "valid.json"
            valid_body = (ROOT / "packages/qr/test/fixtures/vectors.json").read_bytes()
            valid_copy.write_bytes(valid_body)
            valid_sidecar = base / "valid.json.sha256"
            real_sha = base / "real.sha256"
            real_sha.write_text(hashlib.sha256(valid_body).hexdigest() + "  valid.json\n", encoding="utf-8")
            os.symlink(real_sha, valid_sidecar)
            res_sym_sc = subprocess.run([sys.executable, "-I", str(CHECK_QR_CODEC), "--vectors", str(valid_copy)], cwd=ROOT, capture_output=True, text=True)
            self.assertNotEqual(res_sym_sc.returncode, 0)
            self.assertIn("sidecar SHA-256 unreadable", res_sym_sc.stderr)

            valid_sidecar.unlink()
            os.symlink(base / "missing.sha256", valid_sidecar)
            res_dang_sc = subprocess.run([sys.executable, "-I", str(CHECK_QR_CODEC), "--vectors", str(valid_copy)], cwd=ROOT, capture_output=True, text=True)
            self.assertNotEqual(res_dang_sc.returncode, 0)
            self.assertIn("sidecar SHA-256 unreadable", res_dang_sc.stderr)

            valid_sidecar.unlink()
            os.mkfifo(valid_sidecar)
            t0 = time.monotonic()
            res_fifo_sc = subprocess.run([sys.executable, "-I", str(CHECK_QR_CODEC), "--vectors", str(valid_copy)], cwd=ROOT, capture_output=True, text=True, timeout=5)
            self.assertNotEqual(res_fifo_sc.returncode, 0)
            self.assertLess(time.monotonic() - t0, 1.0)

            # Symlinked vectors file and FIFO vectors file refused cleanly.
            sym_vec = base / "sym-vectors.json"
            os.symlink(ROOT / "packages/qr/test/fixtures/vectors.json", sym_vec)
            res_sym = subprocess.run([sys.executable, "-I", str(CHECK_QR_CODEC), "--vectors", str(sym_vec)], cwd=ROOT, capture_output=True, text=True)
            self.assertNotEqual(res_sym.returncode, 0)
            self.assertNotIn("Traceback", res_sym.stderr)

            fifo_vec = base / "fifo-vectors.json"
            os.mkfifo(fifo_vec)
            t0 = time.monotonic()
            res_fifo_v = subprocess.run([sys.executable, "-I", str(CHECK_QR_CODEC), "--vectors", str(fifo_vec)], cwd=ROOT, capture_output=True, text=True, timeout=5)
            self.assertNotEqual(res_fifo_v.returncode, 0)
            self.assertLess(time.monotonic() - t0, 1.0)


class G16VectorsHardeningTests(unittest.TestCase):
    def test_g16_vectors_validates_inputs_under_dash_O_atomic_io_symlinks_and_cli(self):
        mod = load_module("g16_vectors_hardening", G16_VECTORS)

        # b58decode32 rejects wrong length / empty / bad chars with ValueError even under python3 -O.
        probe = subprocess.run(
            [sys.executable, "-O", "-I", "-c",
             f"import importlib.util; "
             f"s = importlib.util.spec_from_file_location('g', {str(G16_VECTORS)!r}); "
             f"m = importlib.util.module_from_spec(s); s.loader.exec_module(m); "
             f"m.b58decode32('1111')"],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(probe.returncode, 0, "b58decode32 must fail on 4-byte input even under python3 -O")
        self.assertIn("ValueError", probe.stderr)
        self.assertIn("32 bytes", probe.stderr)

        # Unknown CLI typo flag MUST fail with exit 2 and NEVER overwrite committed fixture.
        fixture_before = (ROOT / "packages/domain/test/fixtures/g16-vectors.json").read_bytes()
        for bad_args in (["--chekc"], ["--check", "--extra"], ["positional"]):
            res = subprocess.run([sys.executable, "-I", str(G16_VECTORS), *bad_args], cwd=ROOT, capture_output=True, text=True)
            self.assertEqual(res.returncode, 2, f"unexpected exit for {bad_args}: {res.stderr}")
        self.assertEqual((ROOT / "packages/domain/test/fixtures/g16-vectors.json").read_bytes(), fixture_before)

        # solana() rejects unknown assetKind and native with non-null mint/tokenProgram.
        sample = mod.build()["solanaTerms"][0]["input"]
        with self.assertRaisesRegex(ValueError, r"Unsupported Solana assetKind"):
            mod.solana({**sample, "assetKind": "token2022", "mint": mod.key(5), "tokenProgram": mod.key(6)})
        with self.assertRaisesRegex(ValueError, r"null mint and tokenProgram"):
            mod.solana({**sample, "assetKind": "native", "mint": mod.key(5), "tokenProgram": None})

        # private_agreement() rejects v != 1, v = True, bad salt, bool/negative/leading-zero/overflow uints (L2).
        pa = mod.build()["privateAgreements"][0]["input"]
        with self.assertRaisesRegex(ValueError, r"version"):
            mod.private_agreement({**pa, "v": 2})
        with self.assertRaisesRegex(ValueError, r"version"):
            mod.private_agreement({**pa, "v": True})
        with self.assertRaisesRegex(ValueError, r"agreementSalt"):
            mod.private_agreement({**pa, "agreementSalt": "abcd"})
        with self.assertRaisesRegex(ValueError, r"Boolean"):
            mod.private_agreement({**pa, "fiatScale": True})
        with self.assertRaisesRegex(ValueError, r"decimal"):
            mod.private_agreement({**pa, "revision": "01"})
        with self.assertRaisesRegex(ValueError, r"out of 8-bit range"):
            mod.private_agreement({**pa, "fiatScale": 256})

        # Atomic write, --check match/mismatch, symlink/dangling-symlink/symlink-parent/FIFO/oversized refusal (H2, M4).
        with tempfile.TemporaryDirectory(prefix="p2p-g16-io-") as tmp:
            base = pathlib.Path(tmp)
            target = base / "g16-vectors.json"
            self.assertEqual(mod.main([], fixture_path=target), 0)
            self.assertEqual(mod.main(["--check"], fixture_path=target), 0)
            self.assertEqual(target.read_bytes(), fixture_before)

            target.write_text("tampered\n", encoding="utf-8")
            self.assertEqual(mod.main(["--check"], fixture_path=target), 1)

            victim_dir = base / "victim-dir"
            victim_dir.mkdir()
            victim = victim_dir / "victim.json"
            victim.write_text("KEEP_G16_VICTIM", encoding="utf-8")

            sym_file = base / "sym.json"
            os.symlink(victim, sym_file)
            dangling = base / "dangling.json"
            os.symlink(victim_dir / "missing.json", dangling)
            fifo_path = base / "fifo.json"
            os.mkfifo(fifo_path)
            sym_parent = base / "sym-parent"
            os.symlink(victim_dir, sym_parent)

            for bad_target in (sym_file, dangling, fifo_path, sym_parent / "victim.json"):
                with self.subTest(bad_target=str(bad_target)):
                    with self.assertRaisesRegex(ValueError, r"Refusing"):
                        mod.main([], fixture_path=bad_target)
                    self.assertEqual(mod.main(["--check"], fixture_path=bad_target), 1)
            self.assertEqual(victim.read_text(encoding="utf-8"), "KEEP_G16_VICTIM")

            oversized = base / "huge.json"
            oversized.write_bytes(b" " * (mod.MAX_FIXTURE_BYTES + 1))
            self.assertEqual(mod.main(["--check"], fixture_path=oversized), 1)


if __name__ == "__main__":
    unittest.main()
