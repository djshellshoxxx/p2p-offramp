"""Adversarial hardening tests for Python verification, ledger, and vector scripts:
  - scripts/check-crypto-cache.py
  - scripts/consolidation/branch-ledger.py
  - scripts/vectors/check_g16_evm_openssl.py
  - scripts/vectors/check_qr_codec.py
  - scripts/vectors/g16_vectors.py
Isolated temporary fixtures and synthetic keys only; never contacts network or modifies repo fixtures.
"""
import base64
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


def stage_crypto_cache(base: pathlib.Path, pkg_files=None):
    pkg_files = pkg_files or {
        "@noble/hashes": [("package/index.js", b"export const h = 1;\n")],
        "@noble/curves": [("package/secp256k1.js", b"export const c = 2;\n")],
    }
    root = base / "repo"
    cache = base / "npm-cache"
    root.mkdir(parents=True)
    cache.mkdir(parents=True)
    packages = {}
    for name, entries in pkg_files.items():
        archive_bytes = make_tar_gz(entries)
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
            if len(item) == 2 and item[0].startswith("package/"):
                rel = item[0][len("package/"):]
                out = installed / rel
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(item[1])
    (root / "package-lock.json").write_text(json.dumps({"packages": packages}), encoding="utf-8")
    return root, cache


class CheckCryptoCacheHardeningTests(unittest.TestCase):
    def test_import_is_inert_and_happy_path_passes(self):
        mod = load_module("check_crypto_cache", CHECK_CACHE)
        self.assertTrue(callable(getattr(mod, "check_crypto_cache", None)))
        self.assertTrue(callable(getattr(mod, "main", None)))
        with tempfile.TemporaryDirectory(prefix="p2p-cache-ok-") as tmp:
            root, cache = stage_crypto_cache(pathlib.Path(tmp))
            result = mod.check_crypto_cache(cache, root=root)
            self.assertEqual(len(result["providers"]), 2)
            self.assertTrue(all(p["allInstalledFilesMatch"] for p in result["providers"]))
            self.assertEqual(len(result["packageLockSha256"]), 64)

    def test_rejects_bad_integrity_symlinks_dangling_links_tar_attacks_and_fifos(self):
        mod = load_module("check_crypto_cache", CHECK_CACHE)
        with tempfile.TemporaryDirectory(prefix="p2p-cache-bad-") as tmp:
            base = pathlib.Path(tmp)

            # 1) Non-64-byte sha512 integrity refused.
            root1, cache1 = stage_crypto_cache(base / "short-int")
            lock = json.loads((root1 / "package-lock.json").read_text(encoding="utf-8"))
            lock["packages"]["node_modules/@noble/hashes"]["integrity"] = "sha512-" + base64.b64encode(b"\x01\x02").decode("ascii")
            (root1 / "package-lock.json").write_text(json.dumps(lock), encoding="utf-8")
            with self.assertRaises(ValueError):
                mod.check_crypto_cache(cache1, root=root1)

            # 2) Dangling symlink inside installed provider dir MUST be detected and refused.
            root2, cache2 = stage_crypto_cache(base / "dangling")
            os.symlink(base / "nonexistent-target", root2 / "node_modules/@noble/hashes/dangling.js")
            with self.assertRaises(ValueError):
                mod.check_crypto_cache(cache2, root=root2)

            # 3) Symlinked directory inside installed provider dir MUST be refused.
            root3, cache3 = stage_crypto_cache(base / "symdir")
            ext_dir = base / "ext-empty"
            ext_dir.mkdir()
            os.symlink(ext_dir, root3 / "node_modules/@noble/hashes/sub")
            with self.assertRaises(ValueError):
                mod.check_crypto_cache(cache3, root=root3)

            # 4) Symlinked node_modules/@noble directory refused.
            root4, cache4 = stage_crypto_cache(base / "sym-scope")
            ext_scope = base / "ext-scope"
            (root4 / "node_modules/@noble").rename(ext_scope)
            os.symlink(ext_scope, root4 / "node_modules/@noble")
            with self.assertRaises(ValueError):
                mod.check_crypto_cache(cache4, root=root4)

            # 5) Symlinked package-lock.json refused.
            root5, cache5 = stage_crypto_cache(base / "sym-lock")
            ext_lock = base / "ext-lock.json"
            (root5 / "package-lock.json").rename(ext_lock)
            os.symlink(ext_lock, root5 / "package-lock.json")
            with self.assertRaises(ValueError):
                mod.check_crypto_cache(cache5, root=root5)

            # 6) FIFO package-lock.json refused promptly without blocking.
            root6, cache6 = stage_crypto_cache(base / "fifo-lock")
            (root6 / "package-lock.json").unlink()
            os.mkfifo(root6 / "package-lock.json")
            t0 = time.monotonic()
            with self.assertRaises(ValueError):
                mod.check_crypto_cache(cache6, root=root6)
            self.assertLess(time.monotonic() - t0, 1.0)

            # 7) Tar member with backslash, dot segment, or symlink refused.
            for bad_entries in (
                [("package/sub\\evil.js", b"x")],
                [("package/./index.js", b"x")],
                [("package/link.js", tarfile.SYMTYPE, "/etc/passwd")],
            ):
                sub = base / f"tar-{abs(hash(str(bad_entries)))}"
                r, c = stage_crypto_cache(sub, {
                    "@noble/hashes": bad_entries,
                    "@noble/curves": [("package/secp256k1.js", b"export const c = 2;\n")],
                })
                with self.assertRaises(ValueError):
                    mod.check_crypto_cache(c, root=r)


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
        (work / "feature.txt").write_text("hello\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(work), "add", "feature.txt"], check=True, capture_output=True, env=env)
        subprocess.run(["git", "-C", str(work), "commit", "-m", "feat"], check=True, capture_output=True, env=env)
        subprocess.run(["git", "-C", str(work), "push", "-u", "origin", "feat/sample"], check=True, capture_output=True, env=env)
        subprocess.run(["git", "-C", str(work), "fetch", "origin"], check=True, capture_output=True, env=env)
        return work

    def test_import_is_inert_and_ledger_handles_flag_injection_symlinks_and_markdown_escaping(self):
        mod = load_module("branch_ledger", BRANCH_LEDGER)
        self.assertTrue(callable(getattr(mod, "build_ledger", None)))
        self.assertTrue(callable(getattr(mod, "render_markdown", None)))
        self.assertTrue(callable(getattr(mod, "main", None)))

        with tempfile.TemporaryDirectory(prefix="p2p-ledger-") as tmp:
            base = pathlib.Path(tmp)
            work = self._make_git_fixture(base)
            before_dispositions = dict(mod.DISPOSITIONS)

            # Option-like candidate refs must be rejected before invoking git.
            for bad_ref in ("--all", "-n", "--help", "", "bad\x00ref"):
                with self.assertRaises(ValueError):
                    mod.build_ledger(work, bad_ref)

            ledger = mod.build_ledger(work, "origin/main")
            self.assertEqual(mod.DISPOSITIONS, before_dispositions, "build_ledger must not mutate global DISPOSITIONS")
            names = [r["branch"] for r in ledger["branches"]]
            self.assertEqual(names, ["feat/sample", "main"])
            feat_row = next(r for r in ledger["branches"] if r["branch"] == "feat/sample")
            self.assertFalse(feat_row["in_main"])
            self.assertEqual(feat_row["unique_commits"], 1)
            self.assertEqual(feat_row["missing_in_candidate"], 1)

            # Markdown renderer escapes pipes and newlines so cells cannot break table structure.
            md = mod.render_markdown([
                {"branch": "feat/a|b\nc", "head": "0" * 40, "prs": [], "ahead_main": 1, "behind_main": 0,
                 "in_main": False, "in_candidate": False, "unique_commits": 1, "equivalent_commits": 0,
                 "files_not_matching_candidate": 1, "branch_files": 1, "missing_in_candidate": 1},
            ])
            lines = md.splitlines()
            self.assertEqual(len(lines), 3, f"newline broke markdown table into {len(lines)} lines")
            data_line = lines[2]
            self.assertIn(r"`feat/a\|b c`", data_line)
            self.assertEqual(data_line.replace(r"\|", "").count("|"), 10, f"unescaped pipe broke markdown row: {data_line!r}")

            # Symlinked output path must be refused without modifying victim file.
            victim = base / "victim.json"
            victim.write_text("KEEP_VICTIM", encoding="utf-8")
            link = base / "out.json"
            os.symlink(victim, link)
            res = subprocess.run(
                [sys.executable, "-I", str(BRANCH_LEDGER), "origin/main", str(link)],
                cwd=ROOT,
                env={**os.environ, "LEDGER_REPO": str(work)},
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(res.returncode, 0)
            self.assertEqual(victim.read_text(encoding="utf-8"), "KEEP_VICTIM")


class CheckG16OpenSSLHardeningTests(unittest.TestCase):
    def test_import_is_inert_and_enforces_checks_under_python_dash_O(self):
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

            # Mismatched public key MUST fail even under python3 -O (proving no `assert` used).
            bad_pub = json.loads(json.dumps(committed))
            signed = next(v for v in bad_pub["vectors"] if v.get("acceptances"))
            signed["acceptances"][0]["publicKey"] = signed["acceptances"][1]["publicKey"]
            bad_pub_path = base / "bad-pub.json"
            bad_pub_path.write_text(json.dumps(bad_pub), encoding="utf-8")
            res_o = subprocess.run([sys.executable, "-O", "-I", str(CHECK_G16_OPENSSL), str(bad_pub_path)], capture_output=True, text=True)
            self.assertNotEqual(res_o.returncode, 0, "python3 -O must still refuse publicKey mismatch")

            # Whitespace in signature hex, 64-byte or 66-byte signature, invalid v=0x00, or wrong termsHash length all fail.
            for label, mutate in (
                ("ws-sig", lambda a, v: a.__setitem__("signature", " " + a["signature"])),
                ("64b-sig", lambda a, v: a.__setitem__("signature", a["signature"][:128])),
                ("66b-sig", lambda a, v: a.__setitem__("signature", a["signature"] + "00")),
                ("bad-v", lambda a, v: a.__setitem__("signature", a["signature"][:128] + "00")),
                ("short-hash", lambda a, v: v.__setitem__("termsHash", v["termsHash"][:62])),
            ):
                mutated = json.loads(json.dumps(committed))
                vec = next(v for v in mutated["vectors"] if v.get("acceptances"))
                mutate(vec["acceptances"][0], vec)
                with self.subTest(label=label):
                    with self.assertRaises(ValueError):
                        mod.verify_g16_evm_vectors(mutated)

            # Symlinked input file refused cleanly.
            sym_in = base / "sym.json"
            os.symlink(good, sym_in)
            res_sym = subprocess.run([sys.executable, "-I", str(CHECK_G16_OPENSSL), str(sym_in)], capture_output=True, text=True)
            self.assertNotEqual(res_sym.returncode, 0)

            # Missing/extra CLI arg refused cleanly.
            res_noarg = subprocess.run([sys.executable, "-I", str(CHECK_G16_OPENSSL)], capture_output=True, text=True)
            self.assertNotEqual(res_noarg.returncode, 0)


class CheckQrCodecHardeningTests(unittest.TestCase):
    def test_qr_oracle_rejects_bad_cli_args_symlinks_empty_sidecar_cycles_and_works_under_dash_O(self):
        mod = load_module("check_qr_codec_hardening", CHECK_QR_CODEC)

        # Cyclic objects in jcs() fail with Refused, not RecursionError.
        cyc = {}
        cyc["self"] = cyc
        with self.assertRaises(mod.Refused) as ctx:
            mod.jcs(cyc)
        self.assertEqual(ctx.exception.code, "DEPTH_EXCEEDED")

        # Bad CLI invocations return non-zero cleanly (no raw IndexError).
        for bad_args in (["--vectors"], ["--unknown"], ["--vectors", "a", "--vectors", "b"], ["extra"]):
            res = subprocess.run([sys.executable, "-I", str(CHECK_QR_CODEC), *bad_args], cwd=ROOT, capture_output=True, text=True)
            self.assertNotEqual(res.returncode, 0, f"must refuse {bad_args}")
            self.assertNotIn("Traceback", res.stderr, f"should refuse cleanly without traceback for {bad_args}")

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
            (base / "vectors.json.sha256").write_text(hashlib.sha256(body.encode()).hexdigest() + "  vectors.json\n", encoding="utf-8")

            res_o = subprocess.run([sys.executable, "-O", "-I", str(CHECK_QR_CODEC), "--vectors", str(tampered)], cwd=ROOT, capture_output=True, text=True)
            self.assertNotEqual(res_o.returncode, 0, "python3 -O must still catch RS block damage")
            self.assertIn("RS block", res_o.stderr)

            # Empty sidecar produces clean FAIL (no IndexError traceback).
            (base / "vectors.json.sha256").write_text("   \n", encoding="utf-8")
            res_empty = subprocess.run([sys.executable, "-I", str(CHECK_QR_CODEC), "--vectors", str(tampered)], cwd=ROOT, capture_output=True, text=True)
            self.assertNotEqual(res_empty.returncode, 0)
            self.assertNotIn("Traceback", res_empty.stderr)

            # Symlinked vectors file refused cleanly.
            sym_vec = base / "sym-vectors.json"
            os.symlink(ROOT / "packages/qr/test/fixtures/vectors.json", sym_vec)
            res_sym = subprocess.run([sys.executable, "-I", str(CHECK_QR_CODEC), "--vectors", str(sym_vec)], cwd=ROOT, capture_output=True, text=True)
            self.assertNotEqual(res_sym.returncode, 0)
            self.assertNotIn("Traceback", res_sym.stderr)


class G16VectorsHardeningTests(unittest.TestCase):
    def test_g16_vectors_validates_inputs_under_dash_O_and_rejects_bad_cli_args(self):
        mod = load_module("g16_vectors_hardening", G16_VECTORS)

        # b58decode32 rejects wrong length / empty / bad chars with ValueError even under python3 -O.
        probe = subprocess.run(
            [sys.executable, "-O", "-I", "-c",
             f"import importlib.util, pathlib; "
             f"s = importlib.util.spec_from_file_location('g', {str(G16_VECTORS)!r}); "
             f"m = importlib.util.module_from_spec(s); s.loader.exec_module(m); "
             f"m.b58decode32('1111')"],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(probe.returncode, 0, "b58decode32 must fail on 4-byte input even under python3 -O")

        # Unknown CLI typo flag MUST fail non-zero and NEVER overwrite committed fixture.
        fixture_before = (ROOT / "packages/domain/test/fixtures/g16-vectors.json").read_bytes()
        for bad_args in (["--chekc"], ["--check", "--extra"], ["positional"]):
            res = subprocess.run([sys.executable, "-I", str(G16_VECTORS), *bad_args], cwd=ROOT, capture_output=True, text=True)
            self.assertEqual(res.returncode, 2, f"unexpected exit for {bad_args}: {res.stderr}")
        self.assertEqual((ROOT / "packages/domain/test/fixtures/g16-vectors.json").read_bytes(), fixture_before)

        # solana() rejects unknown assetKind instead of silently treating it as SPL.
        sample = mod.build()["solanaTerms"][0]["input"]
        bad_kind = {**sample, "assetKind": "token2022", "mint": mod.key(5), "tokenProgram": mod.key(6)}
        with self.assertRaises(ValueError):
            mod.solana(bad_kind)

        # private_agreement() rejects non-32-byte hex agreementSalt or out-of-range fiatScale.
        pa = mod.build()["privateAgreements"][0]["input"]
        with self.assertRaises(ValueError):
            mod.private_agreement({**pa, "agreementSalt": "abcd"})
        with self.assertRaises(ValueError):
            mod.private_agreement({**pa, "fiatScale": 256})


if __name__ == "__main__":
    unittest.main()
