"""Hardening regression tests for contracts/solana/vectors/acceptance.py."""
import ast
import importlib.util
import os
import pathlib
import stat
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
                    "import importlib.util, pathlib; "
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

    def test_cofactored_verify_and_b58encode_and_b58_64_guards(self):
        self.assertFalse(self.mod.cofactored_verify(b"\x00" * 63, b"msg", b"\x00" * 32))
        self.assertFalse(self.mod.cofactored_verify(b"\x00" * 64, b"msg", b"\x00" * 31))

        for bad in ("abc", [1, 2, 3], None, b"\x01" * 2049):
            with self.assertRaises((TypeError, ValueError)):
                self.mod.b58encode(bad)

        # Canonical 64-byte signature decoder used by agave_cross_check
        sig_bytes = bytes(range(64))
        sig_b58 = self.mod.b58encode(sig_bytes)
        self.assertEqual(self.mod.b58decode64(sig_b58), sig_bytes)
        for bad_sig in ("", "0OIl", "1" + sig_b58, "1" * 129, self.mod.b58encode(b"\xff" * 65)):
            self.assertIsNone(self.mod.b58decode64(bad_sig))

    def test_g16_enforces_d5_and_valid_keys(self):
        seller = self.mod.b58encode(self.mod.Wallet("seller").public)
        buyer = self.mod.b58encode(self.mod.Wallet("buyer").public)
        spl_terms = self.mod.make_terms("spl", seller, buyer)
        self.assertEqual(len(self.mod.g16(spl_terms)), 383)

        # Unknown assetKind refused
        with self.assertRaises((ValueError, self.mod.Refused)):
            self.mod.g16({**spl_terms, "assetKind": "token2022"})

        # D5: Token-2022 program refused
        with self.assertRaises((ValueError, self.mod.Refused)):
            self.mod.g16({**spl_terms, "tokenProgram": TOKEN_2022})

        # D5: wSOL and zero mints refused
        for bad_mint in (WSOL_SPL, WSOL_2022, ZERO_KEY):
            with self.assertRaises((ValueError, self.mod.Refused)):
                self.mod.g16({**spl_terms, "mint": bad_mint})

        # Native terms with non-null mint or tokenProgram refused
        native_terms = self.mod.make_terms("native", seller, buyer)
        with self.assertRaises((ValueError, self.mod.Refused)):
            self.mod.g16({**native_terms, "mint": self.mod.MINT})
        with self.assertRaises((ValueError, self.mod.Refused)):
            self.mod.g16({**native_terms, "tokenProgram": self.mod.TOKENKEG})

        # Invalid base58 key raises clean ValueError/Refused (not TypeError)
        with self.assertRaises((ValueError, self.mod.Refused)):
            self.mod.g16({**native_terms, "seller": "not-valid-base58!!!"})

    def test_verify_refuses_malformed_types_and_hex_with_invalid_input(self):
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

        for bad_ctx in (None, "bad", []):
            with self.assertRaises(self.mod.Refused) as cm:
                self.mod.verify(trade, bad_ctx, {"statement": stmt, "termsSignatureHex": valid_sig, "acceptanceSignatureHex": valid_sig})
            self.assertEqual(cm.exception.code, "INVALID_INPUT")

        for bad_proof in (None, "bad", []):
            with self.assertRaises(self.mod.Refused) as cm:
                self.mod.verify(trade, ctx, bad_proof)
            self.assertEqual(cm.exception.code, "INVALID_INPUT")

        for bad_hex in (None, 123, "ZZ" * 64, "AA" * 64, "00 " * 42 + "00", "0" * 127):
            with self.assertRaises(self.mod.Refused) as cm:
                self.mod.verify(trade, ctx, {"statement": stmt, "termsSignatureHex": bad_hex, "acceptanceSignatureHex": valid_sig})
            self.assertEqual(cm.exception.code, "INVALID_INPUT")

    def test_nofollow_io_and_cli_reject_symlinks_ancestors_fifos_and_oversize(self):
        with tempfile.TemporaryDirectory(prefix="p2p-sol-acc-io-") as tmp:
            base = pathlib.Path(tmp).resolve()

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

            # Symlinked ancestor directory with existing real subdir refused
            outside = base / "outside"
            outside_sub = outside / "existing-sub"
            outside_sub.mkdir(parents=True)
            escape = base / "escape-link"
            escape.symlink_to(outside)
            with self.assertRaises(OSError):
                self.mod._write_atomic_text_nofollow(escape / "existing-sub" / "out.json", "{}")
            self.assertFalse((outside_sub / "out.json").exists())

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

            # CLI --check refuses symlink to real fixture and FIFO without hanging
            sym_fixture = base / "sym-fixture.json"
            sym_fixture.symlink_to(FIXTURE)
            res_sym = subprocess.run(
                [sys.executable, "-I", str(SCRIPT), "--check", str(sym_fixture)],
                cwd=ROOT, capture_output=True, text=True, timeout=120,
            )
            self.assertNotEqual(res_sym.returncode, 0)

            res_fifo = subprocess.run(
                [sys.executable, "-I", str(SCRIPT), "--check", str(fifo)],
                cwd=ROOT, capture_output=True, text=True, timeout=120,
            )
            self.assertNotEqual(res_fifo.returncode, 0)

    def test_agave_cli_validation_rejects_unsafe_paths(self):
        with tempfile.TemporaryDirectory(prefix="p2p-sol-acc-cli-") as tmp:
            base = pathlib.Path(tmp).resolve()
            ww = base / "ww"
            ww.mkdir(mode=0o777)
            os.chmod(ww, 0o777)
            evil = ww / "solana"
            evil.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            os.chmod(evil, 0o755)

            for bad_cli in ("", "solana", "./solana", "/nonexistent/solana", str(evil), f"{evil}\x00bad"):
                with self.assertRaises((ValueError, OSError)):
                    self.mod._validate_cli_executable(bad_cli)


if __name__ == "__main__":
    unittest.main()
