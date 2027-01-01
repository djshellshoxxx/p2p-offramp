"""Hardening regression tests for contracts/solana/vectors/acceptance.py."""
import ast
import importlib.util
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "contracts/solana/vectors/acceptance.py"
FIXTURE = ROOT / "contracts/solana/vectors/peer-acceptance-v1.json"

TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
WSOL_SPL = "So11111111111111111111111111111111111111112"
WSOL_2022 = "9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP"
ZERO_KEY = "11111111111111111111111111111111"


def load_module():
    spec = importlib.util.spec_from_file_location("solana_acceptance_vectors", SCRIPT)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class SolanaAcceptanceHardeningTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load_module()

    def test_no_assert_statements_in_source_and_python_O_enforces_invariants(self):
        tree = ast.parse(SCRIPT.read_text(encoding="utf-8"), filename=str(SCRIPT))
        asserts = [node.lineno for node in ast.walk(tree) if isinstance(node, ast.Assert)]
        self.assertEqual(asserts, [], f"assert statements stripped under python -O found at lines {asserts}")

        # Verify ensure() fails even under python -O
        probe = subprocess.run(
            [
                sys.executable, "-O", "-I", "-c",
                (
                    "import importlib.util; "
                    f"spec = importlib.util.spec_from_file_location('m', {str(SCRIPT)!r}); "
                    "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); "
                    "m.ensure(False, 'must-raise')"
                ),
            ],
            capture_output=True, text=True, timeout=30,
        )
        self.assertNotEqual(probe.returncode, 0)
        self.assertIn("must-raise", probe.stderr)

        # Verify --check passes under python -O
        chk = subprocess.run(
            [sys.executable, "-O", "-I", str(SCRIPT), "--check"],
            cwd=ROOT, capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(chk.returncode, 0, chk.stderr)
        self.assertIn("matches the independent generator", chk.stdout)

    def test_strict_and_cofactored_verify_bytearray_and_b58_guards(self):
        # M2: strict_verify and cofactored_verify both support bytearray inputs cleanly
        w = self.mod.Wallet("seller")
        msg = b"hello-solana-acceptance"
        sig = w.sign(msg)
        self.assertTrue(self.mod.strict_verify(bytearray(sig), bytearray(msg), bytearray(w.public)))
        self.assertTrue(self.mod.cofactored_verify(bytearray(sig), bytearray(msg), bytearray(w.public)))

        self.assertFalse(self.mod.strict_verify(b"\x00" * 63, msg, w.public))
        self.assertFalse(self.mod.cofactored_verify(b"\x00" * 63, b"msg", b"\x00" * 32))
        self.assertFalse(self.mod.cofactored_verify(b"\x00" * 64, b"msg", b"\x00" * 31))

        for bad in ("abc", [1, 2, 3], None, b"\x01" * 1025):
            with self.assertRaises((TypeError, ValueError)):
                self.mod.b58encode(bad)

        # Canonical 64-byte signature decoder used by agave_cross_check
        sig_bytes = bytes(range(64))
        sig_b58 = self.mod.b58encode(sig_bytes)
        self.assertEqual(self.mod.b58decode64(sig_b58), sig_bytes)
        for bad_sig in ("", "0OIl", "1" + sig_b58, "1" * 129, self.mod.b58encode(b"\xff" * 65)):
            self.assertIsNone(self.mod.b58decode64(bad_sig))

    def test_g16_enforces_d5_seller_buyer_distinct_exact_keys_and_unhashable_mint(self):
        seller = self.mod.b58encode(self.mod.Wallet("seller").public)
        buyer = self.mod.b58encode(self.mod.Wallet("buyer").public)
        spl_terms = self.mod.make_terms("spl", seller, buyer)
        self.assertEqual(len(self.mod.g16(spl_terms)), 383)

        # Unknown assetKind refused
        with self.assertRaises(ValueError):
            self.mod.g16({**spl_terms, "assetKind": "token2022"})

        # M4: seller == buyer refused
        with self.assertRaises(ValueError):
            self.mod.g16({**spl_terms, "buyer": seller})

        # M4: unhashable mint/tokenProgram raise clean ValueError (not TypeError)
        for unhashable in ([], {}):
            with self.assertRaises(ValueError):
                self.mod.g16({**spl_terms, "mint": unhashable})
            with self.assertRaises(ValueError):
                self.mod.g16({**spl_terms, "tokenProgram": unhashable})

        # M4: missing key or extra unknown key refused
        missing = {k: v for k, v in spl_terms.items() if k != "mint"}
        with self.assertRaises(ValueError):
            self.mod.g16(missing)
        with self.assertRaises(ValueError):
            self.mod.g16({**spl_terms, "extra": "nope"})

        # D5: Token-2022 program refused
        with self.assertRaises(ValueError):
            self.mod.g16({**spl_terms, "tokenProgram": TOKEN_2022})

        # D5: wSOL and zero mints refused
        for bad_mint in (WSOL_SPL, WSOL_2022, ZERO_KEY):
            with self.assertRaises(ValueError):
                self.mod.g16({**spl_terms, "mint": bad_mint})

        # Native terms with non-null mint or tokenProgram refused
        native_terms = self.mod.make_terms("native", seller, buyer)
        with self.assertRaises(ValueError):
            self.mod.g16({**native_terms, "mint": self.mod.MINT})
        with self.assertRaises(ValueError):
            self.mod.g16({**native_terms, "tokenProgram": self.mod.TOKENKEG})

        # Invalid base58 key raises clean ValueError (not TypeError)
        with self.assertRaises(ValueError):
            self.mod.g16({**native_terms, "seller": "not-valid-base58!!!"})

    def test_verify_refuses_malformed_trade_non_string_keys_and_bad_hex_with_invalid_input(self):
        seller = self.mod.Wallet("seller")
        buyer = self.mod.Wallet("buyer")
        sb58, bb58 = self.mod.b58encode(seller.public), self.mod.b58encode(buyer.public)
        trade = self.mod.trade_of(self.mod.make_terms("native", sb58, bb58))
        ctx = {
            "role": "seller",
            "ownMessagingKey": self.mod.messaging_key("seller"),
            "counterpartyMessagingKey": self.mod.messaging_key("buyer"),
            "nowSeconds": str(self.mod.NOW),
            "envelopeExpiresAtSeconds": str(self.mod.NOW + 3600),
        }
        stmt = {
            "v": 1, "role": "seller", "wallet": sb58,
            "ownMessagingKey": ctx["ownMessagingKey"],
            "counterpartyMessagingKey": ctx["counterpartyMessagingKey"],
            "networkId": self.mod.NETWORK_ID, "deploymentId": self.mod.DEPLOYMENT_ID,
            "genesisHash": self.mod.GENESIS, "programId": self.mod.PROGRAM,
            "termsHash": trade["termsHash"], "notAfterSeconds": str(self.mod.NOW + 300),
        }
        valid_sig = "00" * 64
        valid_proof = {"statement": stmt, "termsSignatureHex": valid_sig, "acceptanceSignatureHex": valid_sig}

        # M3: incomplete trade dict raises Refused("INVALID_INPUT") (not KeyError)
        for bad_trade in (None, {}, {"terms": {}}, {**trade, "terms": {}}):
            with self.assertRaises(self.mod.Refused) as cm:
                self.mod.verify(bad_trade, ctx, valid_proof)
            self.assertEqual(cm.exception.code, "INVALID_INPUT")

        # M3: non-string keys in statement/consent/context/proof raise Refused("INVALID_INPUT") (not TypeError)
        with self.assertRaises(self.mod.Refused) as cm:
            self.mod.check_statement({1: "x", "v": 1})
        self.assertEqual(cm.exception.code, "INVALID_INPUT")
        with self.assertRaises(self.mod.Refused) as cm:
            self.mod.check_consent({1: "x", "v": 1})
        self.assertEqual(cm.exception.code, "INVALID_INPUT")

        for bad_ctx in (None, "bad", [], {1: "x", "role": "seller"}):
            with self.assertRaises(self.mod.Refused) as cm:
                self.mod.verify(trade, bad_ctx, valid_proof)
            self.assertEqual(cm.exception.code, "INVALID_INPUT")

        for bad_proof in (None, "bad", [], {1: "x", "statement": stmt}):
            with self.assertRaises(self.mod.Refused) as cm:
                self.mod.verify(trade, ctx, bad_proof)
            self.assertEqual(cm.exception.code, "INVALID_INPUT")

        for bad_hex in (None, 123, "ZZ" * 64, "AA" * 64, "00 " * 42 + "00", "0" * 127):
            with self.assertRaises(self.mod.Refused) as cm:
                self.mod.verify(trade, ctx, {"statement": stmt, "termsSignatureHex": bad_hex, "acceptanceSignatureHex": valid_sig})
            self.assertEqual(cm.exception.code, "INVALID_INPUT")

    def test_nofollow_io_and_cli_reject_symlinks_ancestors_fifos_dir_paths_bool_cap_and_oversize(self):
        with tempfile.TemporaryDirectory(prefix="p2p-sol-acc-io-") as tmp:
            base = pathlib.Path(tmp).resolve()

            # L4: bool max_bytes and directory-style paths refused
            regular = base / "regular.json"
            self.mod._write_atomic_text_nofollow(regular, "{}")
            self.assertEqual(self.mod._read_regular_utf8_nofollow(regular), "{}")
            with self.assertRaises(ValueError):
                self.mod._read_regular_utf8_nofollow(regular, max_bytes=True)
            for dir_style in (f"{regular}/", f"{base}/foo/.", f"{base}/foo/..", ".", ".."):
                with self.assertRaises(ValueError):
                    self.mod._read_regular_utf8_nofollow(dir_style)
                with self.assertRaises(ValueError):
                    self.mod._write_atomic_text_nofollow(dir_style, "{}")

            # Symlink target refused by atomic write (target untouched) and read
            keep = base / "keep.json"
            keep.write_text("untouched", encoding="utf-8")
            sym = base / "sym.json"
            sym.symlink_to(keep)
            with self.assertRaises(OSError):
                self.mod._write_atomic_text_nofollow(sym, "overwritten")
            self.assertEqual(keep.read_text(encoding="utf-8"), "untouched")
            with self.assertRaises(OSError):
                self.mod._read_regular_utf8_nofollow(sym)

            # M1: symlinked ancestor directory with existing real subdir refused on BOTH write AND read (incl. CLI --check)
            outside = base / "outside"
            outside_sub = outside / "existing-sub"
            outside_sub.mkdir(parents=True)
            outside_fixture = outside_sub / "peer-acceptance-v1.json"
            outside_fixture.write_text(FIXTURE.read_text(encoding="utf-8"), encoding="utf-8")
            escape = base / "escape-link"
            escape.symlink_to(outside)
            with self.assertRaises(OSError):
                self.mod._write_atomic_text_nofollow(escape / "existing-sub" / "out.json", "{}")
            self.assertFalse((outside_sub / "out.json").exists())
            with self.assertRaises(OSError):
                self.mod._read_regular_utf8_nofollow(escape / "existing-sub" / "peer-acceptance-v1.json")

            res_anc = subprocess.run(
                [sys.executable, "-I", str(SCRIPT), "--check", str(escape / "existing-sub" / "peer-acceptance-v1.json")],
                cwd=ROOT, capture_output=True, text=True, timeout=120,
            )
            self.assertNotEqual(res_anc.returncode, 0)
            self.assertIn("cannot be read safely", res_anc.stderr)

            # FIFO refused without blocking
            fifo = base / "fifo.json"
            os.mkfifo(fifo)
            with self.assertRaises(OSError):
                self.mod._read_regular_utf8_nofollow(fifo)
            with self.assertRaises(OSError):
                self.mod._write_atomic_text_nofollow(fifo, "{}")

            # Oversized file refused
            big = base / "big.json"
            big.write_text("x" * 4096, encoding="utf-8")
            with self.assertRaises(ValueError):
                self.mod._read_regular_utf8_nofollow(big, max_bytes=1024)

            # CLI --check refuses symlink to real fixture and FIFO with explicit safety stderr
            sym_fixture = base / "sym-fixture.json"
            sym_fixture.symlink_to(FIXTURE)
            res_sym = subprocess.run(
                [sys.executable, "-I", str(SCRIPT), "--check", str(sym_fixture)],
                cwd=ROOT, capture_output=True, text=True, timeout=120,
            )
            self.assertNotEqual(res_sym.returncode, 0)
            self.assertIn("cannot be read safely", res_sym.stderr)

            res_fifo = subprocess.run(
                [sys.executable, "-I", str(SCRIPT), "--check", str(fifo)],
                cwd=ROOT, capture_output=True, text=True, timeout=120,
            )
            self.assertNotEqual(res_fifo.returncode, 0)
            self.assertIn("cannot be read safely", res_fifo.stderr)

    def test_agave_cli_validation_accepts_safe_executable_and_rejects_unsafe_paths(self):
        with tempfile.TemporaryDirectory(prefix="p2p-sol-acc-cli-") as tmp:
            base = pathlib.Path(tmp).resolve()
            safe_dir = base / "safe-bin"
            safe_dir.mkdir(mode=0o700)
            good_cli = safe_dir / "solana"
            good_cli.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            os.chmod(good_cli, 0o755)
            self.assertEqual(self.mod._validate_cli_executable(str(good_cli)), str(good_cli))

            # Non-executable file (0o644) and world-writable executable (0o757) refused
            non_exec = safe_dir / "non-exec"
            non_exec.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            os.chmod(non_exec, 0o644)
            ww_bin = safe_dir / "ww-bin"
            ww_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            os.chmod(ww_bin, 0o757)

            # World-writable dir, intermediate symlink hop through world-writable dir, and symlink loop refused
            ww = base / "ww"
            ww.mkdir(mode=0o777)
            os.chmod(ww, 0o777)
            evil = ww / "solana"
            evil.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            os.chmod(evil, 0o755)

            ww_hop = ww / "hop-solana"
            ww_hop.symlink_to(good_cli)
            via_ww_hop = safe_dir / "via-ww-hop"
            via_ww_hop.symlink_to(ww_hop)

            loop_a = safe_dir / "loop-a"
            loop_b = safe_dir / "loop-b"
            loop_a.symlink_to(loop_b)
            loop_b.symlink_to(loop_a)

            for bad_cli in (
                "", "solana", "./solana", "/nonexistent/solana",
                str(evil), f"{evil}\x00bad", str(non_exec), str(ww_bin), str(via_ww_hop), str(loop_a),
            ):
                with self.assertRaises((ValueError, OSError)):
                    self.mod._validate_cli_executable(bad_cli)


if __name__ == "__main__":
    unittest.main()
