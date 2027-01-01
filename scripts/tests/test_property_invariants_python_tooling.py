"""Deterministic seeded property-based invariant suite for Python verification, vector, audit & tooling scripts.

Covers 8 Python production modules with zero production edits:
  1. scripts/vectors/check_qr_codec.py
  2. contracts/solana/vectors/acceptance.py
  3. scripts/vectors/g16_vectors.py
  4. scripts/vectors/check_g16_evm_openssl.py
  5. scripts/spec_audit.py
  6. scripts/check-crypto-cache.py
  7. scripts/check-upstream-source-correspondence.py
  8. scripts/consolidation/branch-ledger.py

All randomness uses isolated seeded random.Random instances; all filesystem fixtures use
TemporaryDirectory context managers; every assertion carries seed=0x... tag=<name>.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import importlib.util
import io
import json
import os
import pathlib
import random
import subprocess
import sys
import tarfile
import tempfile
import unittest

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, utils

ROOT = pathlib.Path(__file__).resolve().parents[2]


def _load_module(name: str, rel_path: str):
    path = ROOT / rel_path
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load module spec for {rel_path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


qr_oracle = _load_module("pbt_check_qr_codec", "scripts/vectors/check_qr_codec.py")
sol_accept = _load_module("pbt_solana_acceptance", "contracts/solana/vectors/acceptance.py")
g16_mod = _load_module("pbt_g16_vectors", "scripts/vectors/g16_vectors.py")
spec_audit = _load_module("pbt_spec_audit", "scripts/spec_audit.py")

QR_VECTORS_PATH = ROOT / "packages/qr/test/fixtures/vectors.json"
OPENSSL_CHECK = ROOT / "scripts/vectors/check_g16_evm_openssl.py"
CRYPTO_CACHE_CHECK = ROOT / "scripts/check-crypto-cache.py"
UPSTREAM_CHECK = ROOT / "scripts/check-upstream-source-correspondence.py"
BRANCH_LEDGER = ROOT / "scripts/consolidation/branch-ledger.py"
G16_SCRIPT = ROOT / "scripts/vectors/g16_vectors.py"
SPEC_AUDIT_SCRIPT = ROOT / "scripts/spec_audit.py"


def _rand_hex(rng: random.Random, n_bytes: int) -> str:
    return rng.randbytes(n_bytes).hex()


def _rand_nonzero_bytes(rng: random.Random, n_bytes: int) -> bytes:
    raw = rng.randbytes(n_bytes)
    if not any(raw):
        raw = b"\x01" + raw[1:]
    return raw


def _make_qr_test_profile():
    return {
        "key": hashlib.sha256(b"qr-test-only-hmac-key").digest(),
        "publicKey": hashlib.sha256(b"qr-test-only-key-id").hexdigest(),
        "boundAuthor": hashlib.sha256(b"qr-seller").hexdigest(),
        "publicKeyBytes": 32,
        "signatureBytes": 32,
    }


def _encode_qr_envelope(env: dict) -> str:
    return qr_oracle.PREFIX + qr_oracle.b45encode(qr_oracle.jcs_bytes(env))


def _sign_qr_invite(env: dict, profile: dict, *, profile_name: str = "test-hmac-v1") -> dict:
    unsigned = {k: v for k, v in env.items() if k != "signature"}
    digest = qr_oracle.signing_digest(unsigned)
    sig_hex = hmac.new(profile["key"], digest, hashlib.sha256).hexdigest()
    return {
        **unsigned,
        "signature": {
            "profile": profile_name,
            "publicKey": profile["publicKey"],
            "value": sig_hex,
        },
    }


def _git_blob_sha1(data: bytes) -> str:
    return hashlib.sha1(f"blob {len(data)}\0".encode("ascii") + data).hexdigest()


def _build_tar_gz(entries: list[tuple[str, bytes | str, str]]) -> bytes:
    """entries: list of (tar_name, content_or_linktarget, kind in {'file','dir','symlink'})."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz", format=tarfile.PAX_FORMAT) as tar:
        for name, payload, kind in entries:
            info = tarfile.TarInfo(name=name)
            info.mtime = 1700000000
            info.uid = 0
            info.gid = 0
            info.uname = ""
            info.gname = ""
            if kind == "dir":
                info.type = tarfile.DIRTYPE
                info.mode = 0o755
                tar.addfile(info)
            elif kind == "symlink":
                info.type = tarfile.SYMTYPE
                info.mode = 0o777
                info.linkname = str(payload)
                tar.addfile(info)
            else:
                raw = payload if isinstance(payload, bytes) else payload.encode("utf-8")
                info.type = tarfile.REGTYPE
                info.mode = 0o644
                info.size = len(raw)
                tar.addfile(info, io.BytesIO(raw))
    return buf.getvalue()


def _hamming_weight(n: int) -> int:
    return n.bit_count()


class QrCodecOraclePropertyInvariants(unittest.TestCase):
    """PBT Suite 1: scripts/vectors/check_qr_codec.py."""

    def test_base45_bijection_length_and_overflow_refusal(self):
        seed = 0x10410001
        rng = random.Random(seed)
        tag = f"seed=0x{seed:x} tag=qr-base45"

        # 1. RFC 9285 known-answer examples.
        for raw, expected in qr_oracle.RFC9285_EXAMPLES:
            self.assertEqual(qr_oracle.b45encode(raw), expected, f"{tag}: RFC 9285 encode {raw!r}")
            self.assertEqual(qr_oracle.b45decode(expected), raw, f"{tag}: RFC 9285 decode {expected!r}")

        # 2. Seeded arbitrary byte arrays + edge buffers (empty, single bytes 0..255, all-0, all-FF).
        samples = [b"", b"\x00", b"\xff", b"\x00\x00", b"\xff\xff", b"\x00\xff\x00", bytes(range(256))]
        samples += [bytes([v]) for v in (0, 1, 44, 45, 46, 127, 128, 254, 255)]
        samples += [rng.randbytes(rng.randint(0, 120)) for _ in range(80)]
        b45_set = set(qr_oracle.B45)
        for idx, data in enumerate(samples):
            enc = qr_oracle.b45encode(data)
            expected_len = (len(data) // 2) * 3 + (2 if len(data) % 2 else 0)
            self.assertEqual(len(enc), expected_len, f"{tag} sample={idx}: exact base45 length")
            self.assertTrue(set(enc).issubset(b45_set), f"{tag} sample={idx}: alphabet confinement")
            self.assertEqual(qr_oracle.b45decode(enc), data, f"{tag} sample={idx}: roundtrip bijection")

        # 3. Exact 16-bit and 8-bit overflow boundaries and illegal lengths/characters.
        max_3 = qr_oracle.B45[15] + qr_oracle.B45[16] + qr_oracle.B45[32]  # 15 + 16*45 + 32*2025 = 65535
        ovf_3 = qr_oracle.B45[16] + qr_oracle.B45[16] + qr_oracle.B45[32]  # 65536
        max_2 = qr_oracle.B45[30] + qr_oracle.B45[5]  # 30 + 5*45 = 255
        ovf_2 = qr_oracle.B45[31] + qr_oracle.B45[5]  # 256
        self.assertEqual(qr_oracle.b45decode(max_3), b"\xff\xff", f"{tag}: max 3-char value 65535 accepted")
        self.assertEqual(qr_oracle.b45decode(max_2), b"\xff", f"{tag}: max 2-char value 255 accepted")

        for label, bad in (
            ("len-mod-3-eq-1-single", "A"),
            ("len-mod-3-eq-1-four", "BB8A"),
            ("lowercase-char", "ab"),
            ("underscore-char", "A_"),
            ("newline-char", "A\n"),
            ("unicode-char", "Aé"),
            ("overflow-3-exact-65536", ovf_3),
            ("overflow-3-max", ":::"),
            ("overflow-2-exact-256", ovf_2),
            ("overflow-2-max", "::"),
        ):
            with self.assertRaises(qr_oracle.Refused, msg=f"{tag} bad={label}: must refuse") as ctx:
                qr_oracle.b45decode(bad)
            self.assertEqual(ctx.exception.code, "INVALID_ENCODING", f"{tag} bad={label}: code")

    def test_jcs_and_strict_json_utf16_sort_escapes_and_refusals(self):
        seed = 0x10410002
        rng = random.Random(seed)
        tag = f"seed=0x{seed:x} tag=qr-jcs"

        # 1. UTF-16BE key sort order differs from Unicode code-point order: U+1F4B6 (0xD83D 0xDCB6) < U+E000 (0xE000)!
        utf16_obj = {"\ue000": 1, "\U0001f4b6": 2, "a": 3, "Z": 4}
        canonical = qr_oracle.jcs(utf16_obj)
        self.assertEqual(
            canonical,
            '{"Z":4,"a":3,"\U0001f4b6":2,"\ue000":1}',
            f"{tag}: UTF-16BE code-unit key sort puts supplementary plane before U+E000",
        )
        self.assertEqual(qr_oracle.jcs(qr_oracle.strict_json(canonical, 8)), canonical, f"{tag}: UTF-16 JCS idempotent")

        # 2. Control-character & short-escape quoting in RFC 8785.
        ctrl_str = "".join(chr(c) for c in range(0x20)) + '"\\'
        quoted = qr_oracle.quote(ctrl_str)
        self.assertEqual(json.loads(quoted), ctrl_str, f"{tag}: quote decodes back to exact control string")
        for short_esc in ('\\"', "\\\\", "\\b", "\\t", "\\n", "\\f", "\\r", "\\u0000", "\\u001f"):
            self.assertIn(short_esc, quoted, f"{tag}: escape {short_esc} present in RFC 8785 quote")

        # 3. Seeded random JSON value trees: idempotence & UTF-8 byte roundtrip.
        def gen_value(depth: int):
            if depth >= 3:
                kind = rng.randint(0, 3)
            else:
                kind = rng.randint(0, 5)
            if kind == 0:
                return None
            if kind == 1:
                return rng.choice([True, False])
            if kind == 2:
                return rng.choice([0, 1, -1, qr_oracle.SAFE, -qr_oracle.SAFE, rng.randint(-10**9, 10**9)])
            if kind == 3:
                alphabet = ["a", "Z", "\n", "\t", '"', "\\", "\x01", "é", "\U0001f4b6", "\ue000"]
                return "".join(rng.choice(alphabet) for _ in range(rng.randint(0, 10)))
            if kind == 4:
                return [gen_value(depth + 1) for _ in range(rng.randint(0, 4))]
            key_pool = ["z", "a", "A", "\ue000", "\U0001f4b6", "k1", "k2", "k_3"]
            keys = rng.sample(key_pool, rng.randint(0, 5))
            return {k: gen_value(depth + 1) for k in keys}

        for trial in range(40):
            val = gen_value(0)
            c1 = qr_oracle.jcs(val)
            parsed = qr_oracle.strict_json(c1, 8)
            c2 = qr_oracle.jcs(parsed)
            self.assertEqual(c1, c2, f"{tag} trial={trial}: jcs(strict_json(jcs(v))) idempotence")
            self.assertEqual(qr_oracle.jcs_bytes(val), c1.encode("utf-8"), f"{tag} trial={trial}: jcs_bytes UTF-8")

        # 4. Exact depth boundary: depth == max_depth accepted, depth == max_depth + 1 refused.
        depth_3 = {"a": {"b": [1]}}
        self.assertEqual(qr_oracle.strict_json(json.dumps(depth_3), 3), depth_3, f"{tag}: exact max_depth accepted")
        with self.assertRaises(qr_oracle.Refused, msg=f"{tag}: depth_3 under max_depth=2") as ctx:
            qr_oracle.strict_json(json.dumps(depth_3), 2)
        self.assertEqual(ctx.exception.code, "DEPTH_EXCEEDED", f"{tag}: depth refusal code")

        # 5. Rejection matrix for strict_json, quote, and jcs.
        strict_bad = [
            ("neg-zero", "-0", "UNSUPPORTED_NUMBER"),
            ("above-safe", str(qr_oracle.SAFE + 1), "UNSUPPORTED_NUMBER"),
            ("below-neg-safe", str(-(qr_oracle.SAFE + 1)), "UNSUPPORTED_NUMBER"),
            ("float-zero", "1.0", "UNSUPPORTED_NUMBER"),
            ("float-sci", "1e2", "UNSUPPORTED_NUMBER"),
            ("nan-const", "NaN", "INVALID_JSON"),
            ("inf-const", "Infinity", "INVALID_JSON"),
            ("syntax-err", "{bad", "INVALID_JSON"),
            ("dup-key", '{"a":1,"a":2}', "DUPLICATE_KEY"),
            ("lone-surrogate-val", '"\\ud800"', "INVALID_UNICODE"),
            ("lone-surrogate-key", '{"\\udfff":1}', "INVALID_UNICODE"),
        ]
        for label, raw, code in strict_bad:
            with self.assertRaises(qr_oracle.Refused, msg=f"{tag} strict={label}") as ctx:
                qr_oracle.strict_json(raw, 8)
            self.assertEqual(ctx.exception.code, code, f"{tag} strict={label}: code")

        for label, val, code in (
            ("jcs-above-safe", qr_oracle.SAFE + 1, "UNSUPPORTED_NUMBER"),
            ("jcs-below-safe", -(qr_oracle.SAFE + 1), "UNSUPPORTED_NUMBER"),
            ("jcs-float", 1.5, "UNSUPPORTED_VALUE"),
            ("jcs-tuple", (1, 2), "UNSUPPORTED_VALUE"),
            ("jcs-surrogate", "\ud800", "INVALID_UNICODE"),
        ):
            with self.assertRaises(qr_oracle.Refused, msg=f"{tag} jcs={label}") as ctx:
                qr_oracle.jcs(val)
            self.assertEqual(ctx.exception.code, code, f"{tag} jcs={label}: code")

    def test_gf256_reed_solomon_bch_geometry_and_read_symbol_invariants(self):
        seed = 0x10410003
        rng = random.Random(seed)
        tag = f"seed=0x{seed:x} tag=qr-symbol-algebra"

        # 1. GF(256) field axioms + primitive polynomial 0x11D + multiplicative inverse uniqueness.
        self.assertEqual(qr_oracle.gf_mul(0x80, 2), 0x1D, f"{tag}: GF(256) primitive polynomial 0x11D")
        for a in range(1, 256):
            self.assertEqual(qr_oracle.gf_mul(a, 0), 0, f"{tag} a={a}: zero annihilation")
            self.assertEqual(qr_oracle.gf_mul(a, 1), a, f"{tag} a={a}: multiplicative identity")
            inv = qr_oracle.GF_EXP[255 - qr_oracle.GF_LOG[a]]
            self.assertEqual(qr_oracle.gf_mul(a, inv), 1, f"{tag} a={a}: multiplicative inverse")
        for trial in range(120):
            a, b, c = rng.randint(0, 255), rng.randint(0, 255), rng.randint(0, 255)
            self.assertEqual(qr_oracle.gf_mul(a, b), qr_oracle.gf_mul(b, a), f"{tag} t={trial}: commutativity")
            self.assertEqual(
                qr_oracle.gf_mul(qr_oracle.gf_mul(a, b), c),
                qr_oracle.gf_mul(a, qr_oracle.gf_mul(b, c)),
                f"{tag} t={trial}: associativity",
            )
            self.assertEqual(
                qr_oracle.gf_mul(a, b ^ c),
                qr_oracle.gf_mul(a, b) ^ qr_oracle.gf_mul(a, c),
                f"{tag} t={trial}: distributivity over XOR",
            )

        # 2. Reed-Solomon systematic parity, linearity, zero syndrome, and single-byte error detection.
        for deg in (7, 10, 13, 17, 22, 30):
            d1 = rng.randbytes(rng.randint(8, 32))
            d2 = rng.randbytes(len(d1))
            e1 = qr_oracle.rs_ecc(d1, deg)
            e2 = qr_oracle.rs_ecc(d2, deg)
            self.assertEqual(len(e1), deg, f"{tag} deg={deg}: ecc length")
            cw1 = list(d1) + list(e1)
            self.assertTrue(qr_oracle.syndromes_zero(cw1, deg), f"{tag} deg={deg}: valid codeword has zero syndrome")
            dx = bytes(x ^ y for x, y in zip(d1, d2))
            ex = bytes(x ^ y for x, y in zip(e1, e2))
            self.assertEqual(qr_oracle.rs_ecc(dx, deg), ex, f"{tag} deg={deg}: RS linearity over GF(256)")
            # Every single-byte corruption (data or parity) breaks zero syndrome.
            for pos in rng.sample(range(len(cw1)), min(10, len(cw1))):
                corrupted = list(cw1)
                corrupted[pos] ^= rng.randint(1, 255)
                self.assertFalse(
                    qr_oracle.syndromes_zero(corrupted, deg),
                    f"{tag} deg={deg} pos={pos}: single-byte error detected",
                )

        # 3. BCH(15,5) format words (32 distinct, min Hamming distance 7) & BCH(18,6) version words (34 distinct, min distance 8).
        fmt_words = [qr_oracle.format_word(lvl, m) for lvl in qr_oracle.LEVELS for m in range(8)]
        self.assertEqual(len(set(fmt_words)), 32, f"{tag}: all 32 format words distinct")
        min_fmt_dist = min(
            _hamming_weight(fmt_words[i] ^ fmt_words[j])
            for i in range(len(fmt_words))
            for j in range(i + 1, len(fmt_words))
        )
        self.assertEqual(min_fmt_dist, 7, f"{tag}: BCH(15,5) format words minimum Hamming distance == 7")

        ver_words = [qr_oracle.version_word(v) for v in range(7, 41)]
        self.assertEqual(len(set(ver_words)), 34, f"{tag}: all 34 version words distinct")
        min_ver_dist = min(
            _hamming_weight(ver_words[i] ^ ver_words[j])
            for i in range(len(ver_words))
            for j in range(i + 1, len(ver_words))
        )
        self.assertEqual(min_ver_dist, 8, f"{tag}: BCH(18,6) version words minimum Hamming distance == 8")

        # 4. Alignment centres, reserved_map, and capacity monotonicity across versions 1..40.
        self.assertEqual(qr_oracle.alignment_centres(1), [], f"{tag}: v1 has no alignment centres")
        self.assertEqual(
            qr_oracle.alignment_centres(32),
            [6, 34, 60, 86, 112, 138],
            f"{tag}: v32 special step=26 alignment centres",
        )
        for v in range(1, 41):
            size = 17 + 4 * v
            centres = qr_oracle.alignment_centres(v)
            if v >= 2:
                self.assertEqual(centres[0], 6, f"{tag} v={v}: first centre == 6")
                self.assertEqual(centres[-1], size - 7, f"{tag} v={v}: last centre == size - 7")
                self.assertEqual(centres, sorted(set(centres)), f"{tag} v={v}: strictly increasing centres")
            for mode in ("alphanumeric", "byte"):
                caps = [qr_oracle.capacity(v, lvl, mode) for lvl in ("L", "M", "Q", "H")]
                self.assertTrue(
                    caps[0] >= caps[1] >= caps[2] >= caps[3] > 0,
                    f"{tag} v={v} mode={mode}: L >= M >= Q >= H > 0",
                )
                if v > 1:
                    for lvl in ("L", "M", "Q", "H"):
                        self.assertGreater(
                            qr_oracle.capacity(v, lvl, mode),
                            qr_oracle.capacity(v - 1, lvl, mode),
                            f"{tag} v={v} lvl={lvl} mode={mode}: strictly monotonic capacity with version",
                        )
            for lvl in ("L", "M", "Q", "H"):
                self.assertGreater(
                    qr_oracle.capacity(v, lvl, "alphanumeric"),
                    qr_oracle.capacity(v, lvl, "byte"),
                    f"{tag} v={v} lvl={lvl}: alphanumeric capacity exceeds byte capacity",
                )

        # 5. read_symbol tampering controls against committed matrices (v1 and v>=7).
        doc = json.loads(QR_VECTORS_PATH.read_text(encoding="utf-8"))
        matrices = doc["vectors"]["qrSymbol"]["matrices"]
        v1_mat = next(m for m in matrices if m["version"] == 1)
        v7_mat = next(m for m in matrices if m["version"] >= 7)

        def to_rows(m):
            return ["".join(f"{int(d, 16):04b}" for d in hr)[: m["size"]] for hr in m["rowsHex"]]

        def flip_bit(rows: list[str], x: int, y: int) -> list[str]:
            copy = list(rows)
            row = copy[y]
            copy[y] = row[:x] + ("0" if row[x] == "1" else "1") + row[x + 1 :]
            return copy

        rows1 = to_rows(v1_mat)
        self.assertEqual(
            qr_oracle.read_symbol(rows1),
            (v1_mat["ecLevel"], v1_mat["mask"], v1_mat["version"], v1_mat["mode"], v1_mat["text"]),
            f"{tag}: committed v1 matrix decodes cleanly",
        )
        # Format copy mismatch: flip one bit of first format copy at (8, 0).
        with self.assertRaisesRegex(AssertionError, "format copies differ", msg=f"{tag}: format copy mismatch"):
            qr_oracle.read_symbol(flip_bit(rows1, 8, 0))
        # Invalid format codeword: flip matching bit 0 in BOTH copies (8, 0) and (size-1, 8).
        size1 = len(rows1)
        both_fmt = flip_bit(flip_bit(rows1, 8, 0), size1 - 1, 8)
        with self.assertRaisesRegex(AssertionError, "format information", msg=f"{tag}: invalid format codeword"):
            qr_oracle.read_symbol(both_fmt)
        # Dark module missing at (8, size - 8).
        with self.assertRaisesRegex(AssertionError, "dark module missing", msg=f"{tag}: dark module missing"):
            qr_oracle.read_symbol(flip_bit(rows1, 8, size1 - 8))
        # RS block failure on bottom-right data module.
        with self.assertRaisesRegex(AssertionError, "RS block", msg=f"{tag}: RS block error detected"):
            qr_oracle.read_symbol(flip_bit(rows1, size1 - 1, size1 - 1))

        # Version >= 7: version info mismatch in both top-right and bottom-left copies.
        rows7 = to_rows(v7_mat)
        self.assertEqual(
            qr_oracle.read_symbol(rows7),
            (v7_mat["ecLevel"], v7_mat["mask"], v7_mat["version"], v7_mat["mode"], v7_mat["text"]),
            f"{tag}: committed v>=7 matrix decodes cleanly",
        )
        size7 = len(rows7)
        with self.assertRaisesRegex(AssertionError, "version information", msg=f"{tag}: top-right version info mismatch"):
            qr_oracle.read_symbol(flip_bit(rows7, size7 - 11, 0))
        with self.assertRaisesRegex(AssertionError, "version information", msg=f"{tag}: bottom-left version info mismatch"):
            qr_oracle.read_symbol(flip_bit(rows7, 0, size7 - 11))

        # Version 2 byte-mode matrix: decodes UTF-8 byte mode cleanly, and flipping final remainder bit is refused!
        v2_byte = next(m for m in matrices if m["name"] == "byte-utf8-L")
        rows2 = to_rows(v2_byte)
        self.assertEqual(
            qr_oracle.read_symbol(rows2),
            (v2_byte["ecLevel"], v2_byte["mask"], v2_byte["version"], v2_byte["mode"], v2_byte["text"]),
            f"{tag}: committed v2 byte-mode matrix decodes cleanly",
        )
        # Walk zigzag to find exact last non-reserved coordinate (one of the 7 remainder bits on v2).
        size2 = len(rows2)
        res2 = qr_oracle.reserved_map(2)
        last_xy = None
        col, up = size2 - 1, True
        while col > 0:
            if col == 6:
                col -= 1
            for y in (range(size2 - 1, -1, -1) if up else range(size2)):
                for x in (col, col - 1):
                    if not res2[y][x]:
                        last_xy = (x, y)
            up, col = not up, col - 2
        self.assertIsNotNone(last_xy, f"{tag}: located v2 remainder bit coordinate")
        with self.assertRaisesRegex(AssertionError, "remainder bits", msg=f"{tag}: non-zero remainder bit refused"):
            qr_oracle.read_symbol(flip_bit(rows2, last_xy[0], last_xy[1]))

        # Valid-RS Version 1 EC-L symbol builder (19 data codewords, 7 RS parity codewords, mask 0) to reach post-RS
        # terminator bits, byte-alignment pad bits, and 0xEC/0x11 pad codeword assertions (M1).
        def build_v1l_rows(data_bytes: bytes) -> list[str]:
            self.assertEqual(len(data_bytes), 19, f"{tag}: v1L requires 19 data codewords")
            full_cw = list(data_bytes) + list(qr_oracle.rs_ecc(data_bytes, 7))
            stream_bits = [int(b) for cw in full_cw for b in f"{cw:08b}"]
            size = 21
            grid = [[False] * size for _ in range(size)]
            res = qr_oracle.reserved_map(1)
            # Write both format copies for level L, mask 0 and the dark module.
            fw = qr_oracle.format_word("L", 0)
            first_fmt = [(8, i) for i in range(6)] + [(8, 7), (8, 8), (7, 8)] + [(14 - i, 8) for i in range(9, 15)]
            second_fmt = [(size - 1 - i, 8) for i in range(8)] + [(8, size - 15 + i) for i in range(8, 15)]
            for spots in (first_fmt, second_fmt):
                for i, (x, y) in enumerate(spots):
                    grid[y][x] = bool((fw >> i) & 1)
            grid[size - 8][8] = True
            bit_idx = 0
            c, upward = size - 1, True
            while c > 0:
                if c == 6:
                    c -= 1
                for y in (range(size - 1, -1, -1) if upward else range(size)):
                    for x in (c, c - 1):
                        if not res[y][x]:
                            grid[y][x] = bool(stream_bits[bit_idx]) ^ qr_oracle.MASK_RULES[0](y, x)
                            bit_idx += 1
                upward, c = not upward, c - 2
            return ["".join("1" if cell else "0" for cell in row) for row in grid]

        def bits_to_19_bytes(bit_str: str) -> bytes:
            self.assertEqual(len(bit_str), 19 * 8, f"{tag}: v1L stream is 152 bits")
            return bytes(int(bit_str[k : k + 8], 2) for k in range(0, 152, 8))

        # Alphanumeric mode ("0010"), count=1 (9 bits), "A" = index 10 (6 bits) -> 19 bits total + 4-bit terminator ("0000") -> 23 bits + 1 alignment bit ("0") -> 24 bits (3 bytes) + 16 alternating pad bytes (0xEC, 0x11, ...).
        alpha_prefix = "0010" + f"{1:09b}" + f"{qr_oracle.B45.index('A'):06b}"
        pad_tail = "".join(f"{(0xEC, 0x11)[k % 2]:08b}" for k in range(16))
        good_v1l = build_v1l_rows(bits_to_19_bytes(alpha_prefix + "0000" + "0" + pad_tail))
        self.assertEqual(qr_oracle.read_symbol(good_v1l), ("L", 0, 1, "alphanumeric", "A"), f"{tag}: valid-RS synthetic v1L decodes cleanly (M1)")

        # Non-zero terminator bit (valid RS).
        bad_term = build_v1l_rows(bits_to_19_bytes(alpha_prefix + "0100" + "0" + pad_tail))
        with self.assertRaises(AssertionError, msg=f"{tag}: non-zero terminator bit refused (M1)"):
            qr_oracle.read_symbol(bad_term)

        # Non-zero byte-alignment bit after 4-bit terminator (valid RS).
        bad_align = build_v1l_rows(bits_to_19_bytes(alpha_prefix + "0000" + "1" + pad_tail))
        with self.assertRaises(AssertionError, msg=f"{tag}: non-zero byte-alignment pad bit refused (M1)"):
            qr_oracle.read_symbol(bad_align)

        # Corrupted pad codeword (valid RS, good terminator & alignment, final pad byte 0x00 instead of 0x11).
        bad_pad_tail = "".join(f"{(0xEC, 0x11)[k % 2]:08b}" for k in range(15)) + f"{0x00:08b}"
        bad_pads = build_v1l_rows(bits_to_19_bytes(alpha_prefix + "0000" + "0" + bad_pad_tail))
        with self.assertRaisesRegex(AssertionError, "pad codewords", msg=f"{tag}: invalid pad codeword refused (M1)"):
            qr_oracle.read_symbol(bad_pads)

    def test_d6_envelope_roundtrip_all_types_and_complete_refusal_matrix(self):
        seed = 0x10410004
        rng = random.Random(seed)
        tag = f"seed=0x{seed:x} tag=qr-envelope"
        profile = _make_qr_test_profile()
        sol_chain = "solana:" + g16_mod.b58encode(_rand_nonzero_bytes(rng, 32))
        evm_chain = "evm:31337"
        now = 1_800_000_000

        def ctx(**overrides):
            base = {
                "chains": [evm_chain, sol_chain],
                "now": now,
                "verifierProfile": "test-hmac-v1",
                "requireInviteSignature": True,
            }
            base.update(overrides)
            return base

        def make_env(kind: str, payload: dict, *, chain=None, created=now, expires=None, origin="app.example"):
            return {
                "protocol": qr_oracle.PROTOCOL,
                "v": 1,
                "type": kind,
                "requestId": _rand_hex(rng, 16),
                "createdAt": created,
                "expiresAt": expires,
                "chain": chain,
                "originHint": origin,
                "payload": payload,
                "payloadSha256": hashlib.sha256(qr_oracle.jcs_bytes(payload)).hexdigest(),
            }

        evm_addr = "0x" + _rand_nonzero_bytes(rng, 20).hex()
        sol_addr = g16_mod.b58encode(_rand_nonzero_bytes(rng, 32))
        ad_str = f"30078:{profile['boundAuthor']}:p2p-offramp:v1:{_rand_hex(rng, 32)}"

        # 1. All 5 payload types across EVM, Solana, signed invite, 40-hex git SHA-1 releaseId exemption, and recovery formats.
        valid_cases = [
            ("public-address-evm", make_env("public-address", {"address": evm_addr}, chain=evm_chain), False),
            ("public-address-sol", make_env("public-address", {"address": sol_addr}, chain=sol_chain), False),
            (
                "payment-request-evm-max",
                make_env(
                    "payment-request",
                    {"recipient": evm_addr, "asset": "native", "amount": str(2**256 - 1)},
                    chain=evm_chain,
                ),
                False,
            ),
            (
                "payment-request-sol-spl-max",
                make_env(
                    "payment-request",
                    {"recipient": sol_addr, "asset": g16_mod.b58encode(_rand_nonzero_bytes(rng, 32)), "amount": str(2**64 - 1)},
                    chain=sol_chain,
                ),
                False,
            ),
            (
                "trade-invite-signed",
                _sign_qr_invite(
                    make_env(
                        "trade-invite",
                        {"ad": ad_str, "termsHash": _rand_hex(rng, 32)},
                        chain=evm_chain,
                        expires=now + qr_oracle.MAX_INVITE,
                    ),
                    profile,
                ),
                True,
            ),
            (
                "release-fingerprint-git-sha1",
                make_env(
                    "release-fingerprint",
                    {
                        "channel": "demo-v1",
                        "releaseId": _rand_hex(rng, 20),  # 40 lowercase hex chars exempted as git SHA-1
                        "sequence": 7,
                        "manifestSha256": _rand_hex(rng, 32),
                    },
                    chain=None,
                    origin=None,
                ),
                False,
            ),
            (
                "recovery-fingerprint-backup",
                make_env(
                    "recovery-fingerprint",
                    {
                        "format": "p2p-offramp-backup/v1",
                        "byteLength": 12 * 1024 * 1024,
                        "sha256": _rand_hex(rng, 32),
                    },
                    chain=None,
                ),
                False,
            ),
            (
                "recovery-fingerprint-refs",
                make_env(
                    "recovery-fingerprint",
                    {
                        "format": "p2p-offramp/offline-recovery-references/v1",
                        "byteLength": 128 * 1024,
                        "sha256": _rand_hex(rng, 32),
                    },
                    chain=None,
                ),
                False,
            ),
        ]

        for label, env, expect_auth in valid_cases:
            encoded = _encode_qr_envelope(env)
            decoded, auth = qr_oracle.decode(encoded, ctx(), profile)
            self.assertEqual(decoded, env, f"{tag} valid={label}: roundtrip envelope")
            self.assertEqual(auth, expect_auth, f"{tag} valid={label}: authenticated flag")

        # 2. signing_digest invariance to signature field presence.
        signed_inv = valid_cases[4][1]
        unsigned_inv = {k: v for k, v in signed_inv.items() if k != "signature"}
        self.assertEqual(
            qr_oracle.signing_digest(signed_inv),
            qr_oracle.signing_digest(unsigned_inv),
            f"{tag}: signing_digest ignores signature field",
        )

        # 3. Exact time boundary checks: SKEW (120) and MARGIN (60).
        skew_ok = make_env("public-address", {"address": evm_addr}, chain=evm_chain, created=now + qr_oracle.SKEW)
        _, _ = qr_oracle.decode(_encode_qr_envelope(skew_ok), ctx(), profile)
        skew_bad = make_env("public-address", {"address": evm_addr}, chain=evm_chain, created=now + qr_oracle.SKEW + 1)
        with self.assertRaises(qr_oracle.Refused, msg=f"{tag}: skew+1 refused") as e:
            qr_oracle.decode(_encode_qr_envelope(skew_bad), ctx(), profile)
        self.assertEqual(e.exception.code, "NOT_YET_VALID", f"{tag}: skew+1 code")

        margin_ok = make_env("public-address", {"address": evm_addr}, chain=evm_chain, expires=now + qr_oracle.MARGIN + 1)
        _, _ = qr_oracle.decode(_encode_qr_envelope(margin_ok), ctx(), profile)
        margin_bad = make_env("public-address", {"address": evm_addr}, chain=evm_chain, expires=now + qr_oracle.MARGIN)
        with self.assertRaises(qr_oracle.Refused, msg=f"{tag}: margin exact refused") as e:
            qr_oracle.decode(_encode_qr_envelope(margin_bad), ctx(), profile)
        self.assertEqual(e.exception.code, "EXPIRED", f"{tag}: margin exact code")

        # 4. requireInviteSignature=False vs verifierProfile=None vs matching-profile forged signature (H1, L1).
        decoded_unreq, auth_unreq = qr_oracle.decode(
            _encode_qr_envelope(unsigned_inv), ctx(requireInviteSignature=False), profile
        )
        self.assertEqual(decoded_unreq, unsigned_inv, f"{tag}: unsigned invite allowed when requireInviteSignature=False")
        self.assertFalse(auth_unreq, f"{tag}: unsigned invite is unauthenticated")

        other_prof_inv = _sign_qr_invite(unsigned_inv, profile, profile_name="other-profile-v1")
        _, auth_other = qr_oracle.decode(
            _encode_qr_envelope(other_prof_inv), ctx(requireInviteSignature=False), profile
        )
        self.assertFalse(auth_other, f"{tag}: foreign profile allowed unauthenticated when requireInviteSignature=False")

        # R2-L1: Valid matching-profile signed invite under requireInviteSignature=False MUST still return authenticated=True!
        decoded_opt_signed, auth_opt_signed = qr_oracle.decode(
            _encode_qr_envelope(signed_inv), ctx(requireInviteSignature=False), profile
        )
        self.assertEqual(decoded_opt_signed, signed_inv, f"{tag}: signed invite decodes cleanly with requireInviteSignature=False (R2-L1)")
        self.assertTrue(auth_opt_signed, f"{tag}: signed invite returns authenticated=True with requireInviteSignature=False (R2-L1)")

        # H1: When requireInviteSignature=False AND verifierProfile matches the signature profile, a forged signature MUST STILL raise SIGNATURE_INVALID!
        forged_matching_inv = {**signed_inv, "signature": {**signed_inv["signature"], "value": "00" * 32}}
        with self.assertRaises(qr_oracle.Refused, msg=f"{tag}: forged matching-profile sig refused even with requireInviteSignature=False (H1)") as e:
            qr_oracle.decode(_encode_qr_envelope(forged_matching_inv), ctx(requireInviteSignature=False), profile)
        self.assertEqual(e.exception.code, "SIGNATURE_INVALID", f"{tag}: H1 refusal code SIGNATURE_INVALID")

        # L1: verifierProfile=None with requireInviteSignature=True accepts unsigned invite as unauthenticated (does not raise SIGNATURE_REQUIRED).
        decoded_nover, auth_nover = qr_oracle.decode(
            _encode_qr_envelope(unsigned_inv), ctx(verifierProfile=None, requireInviteSignature=True), profile
        )
        self.assertEqual(decoded_nover, unsigned_inv, f"{tag}: verifierProfile=None accepts unsigned invite (L1)")
        self.assertFalse(auth_nover, f"{tag}: verifierProfile=None marks invite unauthenticated (L1)")

        # 5. Complete refusal matrix covering every D6 refusal code & secret heuristic.
        base_pub = valid_cases[0][1]

        def with_rehashed(env_base: dict, **changes) -> str:
            e_copy = {**env_base, **changes}
            if "payload" in changes and "payloadSha256" not in changes:
                e_copy["payloadSha256"] = hashlib.sha256(qr_oracle.jcs_bytes(e_copy["payload"])).hexdigest()
            return _encode_qr_envelope(e_copy)

        mnemonic_12 = " ".join(["abandon"] * 12)
        b58_52 = "G" * 52
        outer_refusals = [
            ("qr-too-large-text", qr_oracle.PREFIX + "A" * (qr_oracle.MAX_TEXT - len(qr_oracle.PREFIX) + 1), ctx(), "QR_TOO_LARGE"),
            ("family-v2", "P2POFFRAMP:2:BB8", ctx(), "VERSION_UNSUPPORTED"),
            ("wc-session-lower", "wc:deadbeef@2?relay-protocol=irn", ctx(), "WALLET_SESSION_REFUSED"),
            ("wc-session-upper", "WC:deadbeef@2", ctx(), "WALLET_SESSION_REFUSED"),
            ("outer-secret-nsec", "nsec1" + "a" * 58, ctx(), "SECRET_REFUSED"),
            ("outer-secret-mnemonic", mnemonic_12, ctx(), "SECRET_REFUSED"),
            ("outer-secret-b58", b58_52, ctx(), "SECRET_REFUSED"),
            ("outer-url-https", "https://example.invalid/pay", ctx(), "URL_REFUSED"),
            ("outer-url-www", "www.example.invalid", ctx(), "URL_REFUSED"),
            ("outer-url-proto-rel", "//example.invalid", ctx(), "URL_REFUSED"),
            ("outer-format-unknown", "hello world plain text", ctx(), "FORMAT_UNSUPPORTED"),
            ("invalid-base45", qr_oracle.PREFIX + "A", ctx(), "INVALID_ENCODING"),
            ("invalid-utf8", qr_oracle.PREFIX + qr_oracle.b45encode(b"\xff\xfe"), ctx(), "INVALID_UNICODE"),
            ("invalid-json", qr_oracle.PREFIX + qr_oracle.b45encode(b"{not-json"), ctx(), "INVALID_JSON"),
            ("decode-max-depth-9", qr_oracle.PREFIX + qr_oracle.b45encode(b"[[[[[[[[[1]]]]]]]]]"), ctx(), "INVALID_JSON"),
            ("invalid-unicode-surrogate", qr_oracle.PREFIX + qr_oracle.b45encode(b'{"a":"\\ud800"}'), ctx(), "INVALID_UNICODE"),
            ("non-canonical-ws", qr_oracle.PREFIX + qr_oracle.b45encode(b'{ "v": 1 }'), ctx(), "NON_CANONICAL"),
            ("non-dict-env", qr_oracle.PREFIX + qr_oracle.b45encode(b"[1,2]"), ctx(), "INVALID_ENVELOPE"),
            ("secret-key-name", with_rehashed(base_pub, secretNote="x"), ctx(), "SECRET_REFUSED"),
            ("secret-origin-32hex", with_rehashed(base_pub, originHint="a" * 16 + "." + "b" * 16), ctx(), "SECRET_REFUSED"),
            (
                "secret-text-slot-channel-32hex",
                with_rehashed(
                    valid_cases[5][1],
                    payload={**valid_cases[5][1]["payload"], "channel": "a" * 16 + "-" + "b" * 16},
                ),
                ctx(),
                "SECRET_REFUSED",
            ),
            (
                "secret-release-id-32hex-not-40",
                with_rehashed(
                    valid_cases[5][1],
                    payload={**valid_cases[5][1]["payload"], "releaseId": "a" * 32},
                ),
                ctx(),
                "SECRET_REFUSED",
            ),
            (
                "secret-release-id-upper-40hex",
                with_rehashed(
                    valid_cases[5][1],
                    payload={**valid_cases[5][1]["payload"], "releaseId": "A" * 40},
                ),
                ctx(),
                "SECRET_REFUSED",
            ),
            ("url-in-payload", with_rehashed(base_pub, payload={"address": "https://evil.invalid"}), ctx(), "URL_REFUSED"),
            ("bad-protocol", with_rehashed(base_pub, protocol="other"), ctx(), "PROTOCOL_UNSUPPORTED"),
            ("bad-version-2", with_rehashed(base_pub, v=2), ctx(), "VERSION_UNSUPPORTED"),
            ("bad-version-bool", with_rehashed(base_pub, v=True), ctx(), "VERSION_UNSUPPORTED"),
            ("bad-type", with_rehashed(base_pub, type="unknown-type"), ctx(), "TYPE_UNSUPPORTED"),
            ("extra-env-field", with_rehashed(base_pub, extraField=1), ctx(), "FIELD_UNSUPPORTED"),
            ("missing-env-field", _encode_qr_envelope({k: v for k, v in base_pub.items() if k != "originHint"}), ctx(), "INVALID_ENVELOPE"),
            ("bad-request-id", with_rehashed(base_pub, requestId="not-hex"), ctx(), "INVALID_ENVELOPE"),
            ("expires-lte-created", with_rehashed(base_pub, expiresAt=now), ctx(), "INVALID_ENVELOPE"),
            ("chain-missing-on-bound", with_rehashed(base_pub, chain=None), ctx(), "INVALID_ENVELOPE"),
            ("chain-present-on-unbound", with_rehashed(valid_cases[5][1], chain=evm_chain), ctx(), "INVALID_ENVELOPE"),
            ("bad-origin-host", with_rehashed(base_pub, originHint="-bad.host"), ctx(), "INVALID_ENVELOPE"),
            ("bad-payload-sha-format", _encode_qr_envelope({**base_pub, "payloadSha256": "xyz"}), ctx(), "INVALID_ENVELOPE"),
            ("extra-payload-field", with_rehashed(base_pub, payload={"address": evm_addr, "extra": 1}), ctx(), "FIELD_UNSUPPORTED"),
            ("missing-payload-field", with_rehashed(base_pub, payload={}), ctx(), "INVALID_PAYLOAD"),
            ("zero-evm-address", with_rehashed(base_pub, payload={"address": "0x" + "0" * 40}), ctx(), "INVALID_PAYLOAD"),
            ("zero-sol-address", with_rehashed(valid_cases[1][1], payload={"address": "1" * 32}), ctx(), "INVALID_PAYLOAD"),
            (
                "evm-amount-overflow",
                with_rehashed(valid_cases[2][1], payload={"recipient": evm_addr, "asset": "native", "amount": str(2**256)}),
                ctx(),
                "INVALID_PAYLOAD",
            ),
            (
                "sol-amount-overflow",
                with_rehashed(valid_cases[3][1], payload={"recipient": sol_addr, "asset": "native", "amount": str(2**64)}),
                ctx(),
                "INVALID_PAYLOAD",
            ),
            (
                "recovery-length-overflow",
                with_rehashed(
                    valid_cases[7][1],
                    payload={**valid_cases[7][1]["payload"], "byteLength": 128 * 1024 + 1},
                ),
                ctx(),
                "INVALID_PAYLOAD",
            ),
            ("sig-on-non-invite", _encode_qr_envelope({**base_pub, "signature": signed_inv["signature"]}), ctx(), "SIGNATURE_UNSUPPORTED"),
            ("malformed-sig", _encode_qr_envelope({**unsigned_inv, "signature": {"profile": "p"}}), ctx(), "INVALID_ENVELOPE"),
            (
                "sig-oversize-pubkey",
                _encode_qr_envelope({**signed_inv, "signature": {**signed_inv["signature"], "publicKey": "aa" * 129}}),
                ctx(verifierProfile=None),
                "INVALID_ENVELOPE",
            ),
            ("invite-missing-expires", with_rehashed(unsigned_inv, expiresAt=None), ctx(), "INVALID_ENVELOPE"),
            ("invite-lifetime-exceeded", with_rehashed(unsigned_inv, expiresAt=now + qr_oracle.MAX_INVITE + 1), ctx(), "LIFETIME_EXCEEDED"),
            ("chain-unsupported", _encode_qr_envelope(base_pub), ctx(chains=[sol_chain]), "CHAIN_UNSUPPORTED"),
            ("chain-mismatch", _encode_qr_envelope(base_pub), ctx(expectedChain=sol_chain), "CHAIN_MISMATCH"),
            ("hash-mismatch", _encode_qr_envelope({**base_pub, "payloadSha256": "0" * 64}), ctx(), "HASH_MISMATCH"),
            ("sig-required", _encode_qr_envelope(unsigned_inv), ctx(), "SIGNATURE_REQUIRED"),
            ("profile-unsupported", _encode_qr_envelope(other_prof_inv), ctx(), "PROFILE_UNSUPPORTED"),
            (
                "sig-wrong-len",
                _encode_qr_envelope({**signed_inv, "signature": {**signed_inv["signature"], "value": "aa" * 16}}),
                ctx(),
                "SIGNATURE_INVALID",
            ),
            (
                "sig-wrong-hmac",
                _encode_qr_envelope({**signed_inv, "signature": {**signed_inv["signature"], "value": "00" * 32}}),
                ctx(),
                "SIGNATURE_INVALID",
            ),
            (
                "sig-wrong-pubkey",
                _encode_qr_envelope({**signed_inv, "signature": {**signed_inv["signature"], "publicKey": "11" * 32}}),
                ctx(),
                "SIGNATURE_INVALID",
            ),
            ("outer-secret-symkey", "hello symkey=deadbeef", ctx(), "SECRET_REFUSED"),
            ("outer-secret-xprv", "xprv" + "A" * 104, ctx(), "SECRET_REFUSED"),
            ("outer-secret-pem", "-----BEGIN PRIVATE KEY-----", ctx(), "SECRET_REFUSED"),
            ("outer-secret-jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig", ctx(), "SECRET_REFUSED"),
            ("outer-secret-bearer", "  Bearer abc123", ctx(), "SECRET_REFUSED"),
            ("outer-secret-token-kv", "token=abcdef", ctx(), "SECRET_REFUSED"),
            ("outer-secret-0x64hex", "0x" + "ab" * 32, ctx(), "SECRET_REFUSED"),
            ("created-zero", with_rehashed(base_pub, createdAt=0), ctx(), "INVALID_ENVELOPE"),
            ("created-oob", with_rehashed(base_pub, createdAt=253402300800), ctx(), "INVALID_ENVELOPE"),
            ("bad-chain-evm-zero", with_rehashed(base_pub, chain="evm:0"), ctx(), "INVALID_ENVELOPE"),
            ("bad-chain-sol-short", with_rehashed(base_pub, chain="solana:" + "1" * 33), ctx(), "INVALID_ENVELOPE"),
            (
                "payment-bad-asset",
                with_rehashed(valid_cases[2][1], payload={"recipient": evm_addr, "asset": "0x" + "0" * 40, "amount": "100"}),
                ctx(),
                "INVALID_PAYLOAD",
            ),
            (
                "invite-bad-ad",
                with_rehashed(unsigned_inv, payload={"ad": "not-an-ad", "termsHash": _rand_hex(rng, 32)}),
                ctx(),
                "INVALID_PAYLOAD",
            ),
            (
                "release-seq-zero",
                with_rehashed(valid_cases[5][1], payload={**valid_cases[5][1]["payload"], "sequence": 0}),
                ctx(),
                "INVALID_PAYLOAD",
            ),
            (
                "recovery-unknown-format",
                with_rehashed(valid_cases[7][1], payload={**valid_cases[7][1]["payload"], "format": "unknown/v1"}),
                ctx(),
                "INVALID_PAYLOAD",
            ),
            (
                "recovery-zero-bytes",
                with_rehashed(valid_cases[7][1], payload={**valid_cases[7][1]["payload"], "byteLength": 0}),
                ctx(),
                "INVALID_PAYLOAD",
            ),
        ]
        # Build proper unbound-author envelope with valid payloadSha256 so it reaches SIGNATURE_INVALID!
        unbound_payload = {"ad": f"30078:{'ab' * 32}:p2p-offramp:v1:{_rand_hex(rng, 32)}", "termsHash": _rand_hex(rng, 32)}
        unbound_inv = _sign_qr_invite(
            make_env("trade-invite", unbound_payload, chain=evm_chain, expires=now + 600), profile
        )
        outer_refusals.append(("sig-unbound-author-valid-hash", _encode_qr_envelope(unbound_inv), ctx(), "SIGNATURE_INVALID"))

        # Verify exact boundary 2048 bytes passes text-length check and hits INVALID_JSON instead of QR_TOO_LARGE.
        raw_2048 = qr_oracle.PREFIX + qr_oracle.b45encode(b"{" + b" " * 2047)
        self.assertEqual(len(raw_2048), qr_oracle.MAX_TEXT, f"{tag}: 2048 raw bytes == MAX_TEXT exactly")
        outer_refusals.append(("raw-2048-not-too-large", raw_2048, ctx(), "INVALID_JSON"))

        for label, text, context_obj, expected_code in outer_refusals:
            with self.assertRaises(qr_oracle.Refused, msg=f"{tag} refusal={label}") as e:
                qr_oracle.decode(text, context_obj, profile)
            self.assertEqual(e.exception.code, expected_code, f"{tag} refusal={label}: refusal code")

        # L1: Verify signature oversize value (> 2048 hex chars) triggers check_envelope directly (exceeds MAX_BYTES if encoded through decode).
        with self.assertRaises(qr_oracle.Refused, msg=f"{tag}: check_envelope refuses signature value > 2048 hex chars (L1)") as e:
            qr_oracle.check_envelope({**signed_inv, "signature": {**signed_inv["signature"], "value": "bb" * 1025}})
        self.assertEqual(e.exception.code, "INVALID_ENVELOPE", f"{tag}: check_envelope oversize sig value code (L1)")


class SolanaAcceptancePropertyInvariants(unittest.TestCase):
    """PBT Suite 2: contracts/solana/vectors/acceptance.py."""

    def test_ed25519_curve_arithmetic_torsion_and_strict_vs_cofactored_verify(self):
        seed = 0x10420001
        rng = random.Random(seed)
        tag = f"seed=0x{seed:x} tag=sol-ed25519"

        # 1. Group law: identity, commutativity, associativity, scalar distributivity, order L.
        scalars = [rng.randint(1, 10**6) for _ in range(6)]
        pts = [sol_accept.scalar_mult(s, sol_accept.BASE) for s in scalars]
        self.assertTrue(sol_accept.prime_order(sol_accept.BASE), f"{tag}: BASE has prime order L")
        self.assertFalse(sol_accept.prime_order(sol_accept.IDENTITY), f"{tag}: IDENTITY not prime order")
        self.assertTrue(
            sol_accept.point_equal(sol_accept.scalar_mult(sol_accept.L, sol_accept.BASE), sol_accept.IDENTITY),
            f"{tag}: [L]B == IDENTITY",
        )
        for i in range(0, len(pts) - 2, 2):
            a, b, c = pts[i], pts[i + 1], pts[i + 2]
            self.assertTrue(sol_accept.point_equal(sol_accept.point_add(a, sol_accept.IDENTITY), a), f"{tag} i={i}: identity")
            self.assertTrue(sol_accept.point_equal(sol_accept.point_add(a, b), sol_accept.point_add(b, a)), f"{tag} i={i}: commutativity")
            self.assertTrue(
                sol_accept.point_equal(
                    sol_accept.point_add(sol_accept.point_add(a, b), c),
                    sol_accept.point_add(a, sol_accept.point_add(b, c)),
                ),
                f"{tag} i={i}: associativity",
            )
            self.assertTrue(
                sol_accept.point_equal(
                    sol_accept.scalar_mult(scalars[i] + scalars[i + 1], sol_accept.BASE),
                    sol_accept.point_add(a, b),
                ),
                f"{tag} i={i}: scalar distributivity",
            )
            enc = sol_accept.encode_point(a)
            dec = sol_accept.decode_point(enc)
            self.assertIsNotNone(dec, f"{tag} i={i}: decode_point succeeds on valid encoded point")
            self.assertTrue(sol_accept.point_equal(dec, a), f"{tag} i={i}: encode/decode roundtrip")
            self.assertTrue(sol_accept.prime_order(a), f"{tag} i={i}: [s]B has prime order")

        # 2. decode_point strict refusals: wrong length, y >= P, negative zero (x == 0, sign == 1), off-curve y.
        self.assertIsNone(sol_accept.decode_point(b"\x00" * 31), f"{tag}: 31-byte rejected")
        self.assertIsNone(sol_accept.decode_point(sol_accept.P.to_bytes(32, "little")), f"{tag}: y == P rejected")
        neg_zero = (1 | (1 << 255)).to_bytes(32, "little")  # y=1 => x=0, sign=1 => negative zero!
        self.assertIsNone(sol_accept.decode_point(neg_zero), f"{tag}: negative zero (y=1, sign=1) rejected")
        pos_zero = (1).to_bytes(32, "little")
        self.assertTrue(
            sol_accept.point_equal(sol_accept.decode_point(pos_zero), sol_accept.IDENTITY),
            f"{tag}: positive zero (y=1, sign=0) decodes to IDENTITY",
        )
        # M2: Independently verify off-curve y=2 via Legendre symbol (x^2 is non-square mod P) & on-curve y=3 (square) — zero circular while-loop!
        def ed_x2(y_val: int) -> int:
            return (y_val * y_val - 1) * pow(sol_accept.D * y_val * y_val + 1, sol_accept.P - 2, sol_accept.P) % sol_accept.P

        self.assertEqual(pow(ed_x2(2), (sol_accept.P - 1) // 2, sol_accept.P), sol_accept.P - 1, f"{tag}: y=2 x^2 is Legendre non-residue (M2)")
        self.assertIsNone(sol_accept.decode_point((2).to_bytes(32, "little")), f"{tag}: off-curve y=2 rejected (M2)")
        self.assertEqual(pow(ed_x2(3), (sol_accept.P - 1) // 2, sol_accept.P), 1, f"{tag}: y=3 x^2 is Legendre residue (M2)")
        self.assertIsNotNone(sol_accept.decode_point((3).to_bytes(32, "little")), f"{tag}: on-curve y=3 accepted (M2)")

        # 3. Order-8 torsion points + TorsionWallet & identity-R separation between cofactored and strict verification.
        torsions = sol_accept.order_eight_points()
        self.assertEqual(len(torsions), 4, f"{tag}: exactly 4 exact order-8 torsion points")
        for idx, t in enumerate(torsions):
            self.assertTrue(
                sol_accept.point_equal(sol_accept.scalar_mult(8, t), sol_accept.IDENTITY),
                f"{tag} t={idx}: [8]T == IDENTITY",
            )
            self.assertFalse(
                sol_accept.point_equal(sol_accept.scalar_mult(4, t), sol_accept.IDENTITY),
                f"{tag} t={idx}: [4]T != IDENTITY",
            )
            self.assertFalse(sol_accept.prime_order(t), f"{tag} t={idx}: torsion point not prime order")
            mixed = sol_accept.point_add(pts[0], t)
            self.assertFalse(sol_accept.prime_order(mixed), f"{tag} t={idx}: mixed-order point not prime order")

        w = sol_accept.Wallet("pbt-strict-1")
        msg = rng.randbytes(48)
        sig = w.sign(msg)
        self.assertTrue(sol_accept.strict_verify(sig, msg, w.public), f"{tag}: genuine signature passes strict_verify")
        self.assertTrue(sol_accept.cofactored_verify(sig, msg, w.public), f"{tag}: genuine signature passes cofactored_verify")
        # Flip bit in R, S, msg, and add L to S.
        self.assertFalse(sol_accept.strict_verify(bytes([sig[0] ^ 1]) + sig[1:], msg, w.public), f"{tag}: flipped R refused")
        self.assertFalse(sol_accept.strict_verify(sig[:32] + bytes([sig[32] ^ 1]) + sig[33:], msg, w.public), f"{tag}: flipped S refused")
        self.assertFalse(sol_accept.strict_verify(sig, msg + b"\x00", w.public), f"{tag}: modified msg refused")
        self.assertFalse(sol_accept.strict_verify(sig[:63], msg, w.public), f"{tag}: short sig refused")
        high_s = sig[:32] + (int.from_bytes(sig[32:], "little") + sol_accept.L).to_bytes(32, "little")
        self.assertFalse(sol_accept.strict_verify(high_s, msg, w.public), f"{tag}: S + L refused")

        tw = sol_accept.TorsionWallet(w, torsions[0])
        tsig = tw.sign(msg)
        self.assertTrue(sol_accept.cofactored_verify(tsig, msg, tw.public), f"{tag}: TorsionWallet passes cofactored_verify")
        self.assertFalse(sol_accept.strict_verify(tsig, msg, tw.public), f"{tag}: TorsionWallet refused by strict_verify")

        # H4: Grind deterministic message with k == 0 mod 8 so cofactorless equation AND OpenSSL both pass; ONLY prime_order(a_point) rejects!
        k0_msg = None
        k0_sig = None
        for attempt in range(512):
            cand_m = f"pbt-k0-torsion-{attempt}".encode("ascii")
            cand_s = tw.sign(cand_m)
            if tw.challenge(cand_s[:32], cand_m) % 8 == 0:
                k0_msg, k0_sig = cand_m, cand_s
                break
        self.assertIsNotNone(k0_msg, f"{tag}: found deterministic k == 0 mod 8 torsion message (H4)")
        sol_accept.Ed25519PublicKey.from_public_bytes(tw.public).verify(k0_sig, k0_msg)
        k0_a = sol_accept.decode_point(tw.public)
        k0_r = sol_accept.decode_point(k0_sig[:32])
        k0_s = int.from_bytes(k0_sig[32:], "little")
        k0_k = tw.challenge(k0_sig[:32], k0_msg)
        self.assertTrue(
            sol_accept.point_equal(sol_accept.scalar_mult(k0_s, sol_accept.BASE), sol_accept.point_add(k0_r, sol_accept.scalar_mult(k0_k, k0_a))),
            f"{tag}: k==0 mod 8 torsion signature satisfies cofactorless equation (H4)",
        )
        self.assertTrue(sol_accept.cofactored_verify(k0_sig, k0_msg, tw.public), f"{tag}: k==0 mod 8 passes cofactored_verify (H4)")
        self.assertFalse(sol_accept.strict_verify(k0_sig, k0_msg, tw.public), f"{tag}: k==0 mod 8 refused ONLY by prime_order(a_point) (H4)")

        # Identity R forgery: passes cofactored_verify, refused by strict_verify.
        r_id = sol_accept.encode_point(sol_accept.IDENTITY)
        k_id = int.from_bytes(hashlib.sha512(r_id + w.public + msg).digest(), "little") % sol_accept.L
        id_sig = r_id + ((k_id * w.scalar) % sol_accept.L).to_bytes(32, "little")
        self.assertTrue(sol_accept.cofactored_verify(id_sig, msg, w.public), f"{tag}: identity-R passes cofactored")
        self.assertFalse(sol_accept.strict_verify(id_sig, msg, w.public), f"{tag}: identity-R refused by strict")

    def test_x_only_b58_offchain_decode_verify_and_ledger_state_machine(self):
        seed = 0x10420002
        rng = random.Random(seed)
        tag = f"seed=0x{seed:x} tag=sol-accept-ledger"

        # 1. BIP-340 x_only_valid & Base58 32-byte canonical roundtrip (M3).
        for i in range(10):
            mk = sol_accept.messaging_key(f"pbt-key-{i}")
            self.assertTrue(sol_accept.x_only_valid(mk), f"{tag} i={i}: generated messaging key valid")
        self.assertFalse(sol_accept.x_only_valid(sol_accept.invalid_x_only()), f"{tag}: invalid_x_only rejected")
        # M3: x = SECP_P + 1 has (x^3 + 7) % SECP_P == 8 (a quadratic residue mod SECP_P), so ONLY x < SECP_P rejects it!
        x_p_plus_1 = sol_accept.SECP_P + 1
        self.assertEqual(
            pow((x_p_plus_1**3 + 7) % sol_accept.SECP_P, (sol_accept.SECP_P - 1) // 2, sol_accept.SECP_P),
            1,
            f"{tag}: (SECP_P+1)^3+7 is a quadratic residue mod SECP_P (M3)",
        )
        for bad_x in (123, "ab" * 31, "AB" * 32, sol_accept.SECP_P.to_bytes(32, "big").hex(), x_p_plus_1.to_bytes(32, "big").hex()):
            self.assertFalse(sol_accept.x_only_valid(bad_x), f"{tag} bad_x={bad_x!r}: rejected (M3)")

        b58_samples = [b"\x00" * 32, b"\xff" * 32, b"\x00" * 5 + rng.randbytes(27)] + [rng.randbytes(32) for _ in range(30)]
        for idx, raw in enumerate(b58_samples):
            enc = sol_accept.b58encode(raw)
            self.assertEqual(sol_accept.b58decode32(enc), raw, f"{tag} b58={idx}: roundtrip")
        for bad_b58 in (
            42,
            "1" * 31,
            "1" * 45,
            "0" + "1" * 31,  # '0' not in Base58
            "1" + sol_accept.b58encode(b"\x01" + b"\x00" * 31),  # 33 bytes
            sol_accept.b58encode(b"\x01" + b"\x00" * 30),  # 31 bytes
        ):
            self.assertIsNone(sol_accept.b58decode32(bad_b58), f"{tag} bad_b58={bad_b58!r}: rejected")

        # L2: u64 leading-zero, zero-when-disallowed, and 2**64 overflow boundaries.
        self.assertEqual(sol_accept.u64("0", True), 0, f"{tag}: u64('0', allow_zero=True) == 0 (L2)")
        self.assertEqual(sol_accept.u64(str(2**64 - 1), False), 2**64 - 1, f"{tag}: u64 max u64 accepted (L2)")
        for bad_u64, allow_z in (("01", True), ("00", True), ("0", False), (str(2**64), True), ("-1", True)):
            self.assertEqual(
                sol_accept.outcome(lambda v=bad_u64, az=allow_z: sol_accept.u64(v, az)),
                "INVALID_INPUT",
                f"{tag} bad_u64={bad_u64!r}: refused (L2)",
            )

        # 2. Seeded trades + decode & verify roundtrip + refusal checks.
        seller_w = sol_accept.Wallet("pbt-seller")
        buyer_w = sol_accept.Wallet("pbt-buyer")
        mallory_w = sol_accept.Wallet("pbt-mallory")
        s_b58, b_b58 = sol_accept.b58encode(seller_w.public), sol_accept.b58encode(buyer_w.public)
        mk_s, mk_b, mk_o = sol_accept.messaging_key("pbt-s"), sol_accept.messaging_key("pbt-b"), sol_accept.messaging_key("pbt-o")
        t0 = sol_accept.NOW

        def make_signed_pair(label: str, accept_before: int, not_after: int, *, kind: str = "native"):
            terms = sol_accept.make_terms(kind, s_b58, b_b58, accept_before=accept_before, label=label)
            trade = sol_accept.trade_of(terms)
            consent = sol_accept.consent_of(trade)
            t_msg = sol_accept.terms_message(consent)
            out = {}
            for role, w, own_mk, cp_mk in (
                ("seller", seller_w, mk_s, mk_b),
                ("buyer", buyer_w, mk_b, mk_s),
            ):
                stmt = {
                    "v": 1,
                    "role": role,
                    "wallet": consent[role],
                    "ownMessagingKey": own_mk,
                    "counterpartyMessagingKey": cp_mk,
                    "networkId": consent["networkId"],
                    "deploymentId": consent["deploymentId"],
                    "genesisHash": consent["genesisHash"],
                    "programId": consent["programId"],
                    "termsHash": consent["termsHash"],
                    "notAfterSeconds": str(not_after),
                }
                a_msg = sol_accept.acceptance_message(stmt)
                ctx = {
                    "role": role,
                    "ownMessagingKey": own_mk,
                    "counterpartyMessagingKey": cp_mk,
                    "nowSeconds": str(t0),
                    "envelopeExpiresAtSeconds": str(accept_before + 500),
                }
                proof = {
                    "statement": stmt,
                    "termsSignatureHex": w.sign(t_msg).hex(),
                    "acceptanceSignatureHex": w.sign(a_msg).hex(),
                }
                out[role] = (ctx, proof, t_msg, a_msg, stmt, consent)
            return trade, out

        trade_nat, pair_nat = make_signed_pair("pbt-nat", t0 + 1000, t0 + 500, kind="native")
        trade_spl, pair_spl = make_signed_pair("pbt-spl", t0 + 1000, t0 + 500, kind="spl")
        for label, tr, pair in (("native", trade_nat, pair_nat), ("spl", trade_spl, pair_spl)):
            for role in ("seller", "buyer"):
                ctx, proof, t_msg, a_msg, stmt, consent = pair[role]
                self.assertEqual(sol_accept.decode("terms", t_msg), consent, f"{tag} {label}-{role}: decode terms")
                self.assertEqual(sol_accept.decode("acceptance", a_msg), stmt, f"{tag} {label}-{role}: decode acceptance")
                res = sol_accept.verify(tr, ctx, proof)
                self.assertEqual(res["termsMessageSha256"], hashlib.sha256(t_msg).hexdigest(), f"{tag} {label}-{role}: terms sha")
                self.assertEqual(res["acceptanceMessageSha256"], hashlib.sha256(a_msg).hexdigest(), f"{tag} {label}-{role}: accept sha")
                self.assertEqual(res["effectiveNotAfterSeconds"], str(t0 + 500), f"{tag} {label}-{role}: min deadline")

        # Verify exact EXPIRED boundaries across ALL THREE min() terms: notAfterSeconds, acceptBeforeSeconds, envelopeExpiresAtSeconds (H3)!
        ctx_s, proof_s, t_msg_s, a_msg_s, stmt_s, _ = pair_nat["seller"]
        self.assertEqual(
            sol_accept.outcome(lambda: sol_accept.verify(trade_nat, {**ctx_s, "nowSeconds": str(t0 + 499)}, proof_s)),
            "ok",
            f"{tag}: now == notAfter - 1 passes",
        )
        self.assertEqual(
            sol_accept.outcome(lambda: sol_accept.verify(trade_nat, {**ctx_s, "nowSeconds": str(t0 + 500)}, proof_s)),
            "EXPIRED",
            f"{tag}: now == notAfter refused as EXPIRED",
        )
        # H3a: acceptBeforeSeconds (t0 + 1000) is the tightest deadline (notAfter=t0+1400, envelope=t0+1500).
        late_na_stmt = {**stmt_s, "notAfterSeconds": str(t0 + 1400)}
        late_na_proof = {**proof_s, "statement": late_na_stmt, "acceptanceSignatureHex": seller_w.sign(sol_accept.acceptance_message(late_na_stmt)).hex()}
        res_ab = sol_accept.verify(trade_nat, {**ctx_s, "nowSeconds": str(t0 + 999)}, late_na_proof)
        self.assertEqual(res_ab["effectiveNotAfterSeconds"], str(t0 + 1000), f"{tag}: acceptBefore is min deadline (H3)")
        self.assertEqual(
            sol_accept.outcome(lambda: sol_accept.verify(trade_nat, {**ctx_s, "nowSeconds": str(t0 + 1000)}, late_na_proof)),
            "EXPIRED",
            f"{tag}: now == acceptBefore refused as EXPIRED even when notAfter > now (H3)",
        )
        # H3b: envelopeExpiresAtSeconds (t0 + 200) is the tightest deadline (notAfter=t0+500, acceptBefore=t0+1000).
        res_env = sol_accept.verify(trade_nat, {**ctx_s, "nowSeconds": str(t0 + 199), "envelopeExpiresAtSeconds": str(t0 + 200)}, proof_s)
        self.assertEqual(res_env["effectiveNotAfterSeconds"], str(t0 + 200), f"{tag}: envelopeExpiresAt is min deadline (H3)")
        self.assertEqual(
            sol_accept.outcome(lambda: sol_accept.verify(trade_nat, {**ctx_s, "nowSeconds": str(t0 + 200), "envelopeExpiresAtSeconds": str(t0 + 200)}, proof_s)),
            "EXPIRED",
            f"{tag}: now == envelopeExpiresAt refused as EXPIRED even when notAfter & acceptBefore > now (H3)",
        )

        self.assertEqual(
            sol_accept.outcome(lambda: sol_accept.verify(trade_nat, ctx_s, {**proof_s, "statement": {**stmt_s, "v": True}})),
            "UNSUPPORTED_VERSION",
            f"{tag}: v=True bool rejected as UNSUPPORTED_VERSION",
        )
        # WRONG_CHAIN on each domain field.
        for field, bad_val in (
            ("networkId", "other-net"),
            ("deploymentId", "other-dep"),
            ("genesisHash", sol_accept.OTHER_GENESIS),
            ("programId", sol_accept.OTHER_PROGRAM),
        ):
            mod_stmt = {**stmt_s, field: bad_val}
            mod_proof = {**proof_s, "statement": mod_stmt, "acceptanceSignatureHex": seller_w.sign(sol_accept.acceptance_message(mod_stmt)).hex()}
            self.assertEqual(
                sol_accept.outcome(lambda: sol_accept.verify(trade_nat, ctx_s, mod_proof)),
                "WRONG_CHAIN",
                f"{tag} field={field}: WRONG_CHAIN",
            )
        # Registry id '..' rejection.
        self.assertEqual(
            sol_accept.outcome(lambda: sol_accept.registry_id("a..b")),
            "INVALID_INPUT",
            f"{tag}: registry_id refuses ..",
        )
        # Oversize offchain message -> LIMIT_EXCEEDED, plus decode & direct decode_offchain structural refusal matrix (L2).
        self.assertEqual(
            sol_accept.outcome(lambda: sol_accept.decode("acceptance", a_msg_s + b"0" * (sol_accept.MAX_MESSAGE + 1 - len(a_msg_s)))),
            "LIMIT_EXCEEDED",
            f"{tag}: decode refuses > MAX_MESSAGE",
        )
        sorted_two = sorted([seller_w.public, buyer_w.public])
        unsorted_terms = t_msg_s[:18] + sorted_two[1] + sorted_two[0] + t_msg_s[82:]
        dup_terms = t_msg_s[:18] + sorted_two[0] + sorted_two[0] + t_msg_s[82:]
        # L2: direct decode_offchain() signer-ordering & duplicate-signer assertions (unshadowed by decode() canonical check).
        self.assertEqual(
            sol_accept.outcome(lambda: sol_accept.decode_offchain(unsorted_terms)),
            "INVALID_INPUT",
            f"{tag}: decode_offchain directly refuses unsorted signers (L2)",
        )
        self.assertEqual(
            sol_accept.outcome(lambda: sol_accept.decode_offchain(dup_terms)),
            "INVALID_INPUT",
            f"{tag}: decode_offchain directly refuses duplicate signers (L2)",
        )
        decode_bad = [
            ("header-v0", "acceptance", a_msg_s[:16] + b"\x00" + a_msg_s[17:], "UNSUPPORTED_VERSION"),
            ("bad-domain", "acceptance", b"\xfe" + a_msg_s[1:], "INVALID_INPUT"),
            ("zero-signers", "acceptance", a_msg_s[:17] + b"\x00" + a_msg_s[50:], "INVALID_INPUT"),
            ("unsorted-signers", "terms", unsorted_terms, "INVALID_INPUT"),
            ("dup-signers", "terms", dup_terms, "INVALID_INPUT"),
            ("wallet-not-signer", "acceptance", sol_accept.offchain_v1([mallory_w.public], a_msg_s[50:]), "INVALID_INPUT"),
            ("body-v2", "acceptance", a_msg_s[:50] + (sol_accept.ACCEPTANCE_DOMAIN[:-1] + "2").encode("ascii") + a_msg_s[50 + len(sol_accept.ACCEPTANCE_DOMAIN) :], "UNSUPPORTED_VERSION"),
            ("body-v01", "acceptance", a_msg_s[:50] + (sol_accept.ACCEPTANCE_DOMAIN[:-1] + "01").encode("ascii") + a_msg_s[50 + len(sol_accept.ACCEPTANCE_DOMAIN) :], "INVALID_INPUT"),
            ("crlf", "acceptance", a_msg_s[:50] + b"\r\n".join(a_msg_s[50:].split(b"\n")), "INVALID_INPUT"),
            ("non-ascii", "acceptance", a_msg_s[:-1] + b"\xc3\xb6", "INVALID_INPUT"),
            ("wrong-sentence", "acceptance", a_msg_s[:50] + b"\n".join([a_msg_s[50:].split(b"\n")[0], b"Wrong sentence."] + a_msg_s[50:].split(b"\n")[2:]), "INVALID_INPUT"),
        ]
        for label, kind, raw_msg, exp_code in decode_bad:
            self.assertEqual(
                sol_accept.outcome(lambda k=kind, m=raw_msg: sol_accept.decode(k, m)),
                exp_code,
                f"{tag} decode_bad={label}: refusal code",
            )

        # verify() UNSHADOWED field-isolated UNAUTHORIZED & INVALID_INPUT controls (H2):
        # Every single binding check has valid signatures over the mutated statement so ONLY the targeted binding rejects!
        stmt_mal_wallet = {**stmt_s, "wallet": sol_accept.b58encode(mallory_w.public)}
        proof_mal_wallet = {
            "statement": stmt_mal_wallet,
            "termsSignatureHex": mallory_w.sign(t_msg_s).hex(),
            "acceptanceSignatureHex": mallory_w.sign(sol_accept.acceptance_message(stmt_mal_wallet)).hex(),
        }
        stmt_role_only = {**stmt_s, "role": "buyer"}
        proof_role_only = {
            "statement": stmt_role_only,
            "termsSignatureHex": proof_s["termsSignatureHex"],
            "acceptanceSignatureHex": seller_w.sign(sol_accept.acceptance_message(stmt_role_only)).hex(),
        }
        stmt_th_only = {**stmt_s, "termsHash": trade_spl["termsHash"]}
        proof_th_only = {
            "statement": stmt_th_only,
            "termsSignatureHex": proof_s["termsSignatureHex"],
            "acceptanceSignatureHex": seller_w.sign(sol_accept.acceptance_message(stmt_th_only)).hex(),
        }
        verify_bad = [
            ("wrong-terms-signer", ctx_s, {**proof_s, "termsSignatureHex": mallory_w.sign(t_msg_s).hex()}, "UNAUTHORIZED"),
            ("wrong-accept-signer", ctx_s, {**proof_s, "acceptanceSignatureHex": mallory_w.sign(a_msg_s).hex()}, "UNAUTHORIZED"),
            ("wallet-binding-mallory-signed", ctx_s, proof_mal_wallet, "UNAUTHORIZED"),
            ("role-only-binding-signed", ctx_s, proof_role_only, "UNAUTHORIZED"),
            ("terms-hash-only-binding-signed", ctx_s, proof_th_only, "UNAUTHORIZED"),
            ("wrong-role-ctx", {**ctx_s, "role": "buyer"}, proof_s, "UNAUTHORIZED"),
            ("wrong-own-mk", {**ctx_s, "ownMessagingKey": mk_o}, proof_s, "UNAUTHORIZED"),
            ("wrong-cp-mk", {**ctx_s, "counterpartyMessagingKey": mk_o}, proof_s, "UNAUTHORIZED"),
            ("same-mk-ctx", {**ctx_s, "counterpartyMessagingKey": mk_s}, proof_s, "INVALID_INPUT"),
            ("short-sig", ctx_s, {**proof_s, "acceptanceSignatureHex": proof_s["acceptanceSignatureHex"][:126]}, "INVALID_INPUT"),
        ]
        for label, c_bad_v, p_bad_v, exp_code in verify_bad:
            self.assertEqual(
                sol_accept.outcome(lambda c=c_bad_v, p=p_bad_v: sol_accept.verify(trade_nat, c, p)),
                exp_code,
                f"{tag} verify_bad={label}: refusal code (H2)",
            )

        # 3. LedgerModel duplicate, conflict (renewal, both reciprocity halves, domain, tombstone), status() eviction, tombstone eviction & idempotence, capacity caps, HORIZON, watermark (H5, M4, L2)!
        sem_model = sol_accept.LedgerModel()
        c_nat_s = {k: v for k, v in pair_nat["seller"][0].items() if k != "nowSeconds"}
        c_nat_b = {k: v for k, v in pair_nat["buyer"][0].items() if k != "nowSeconds"}
        self.assertEqual(sem_model.admit(trade_nat, c_nat_s, pair_nat["seller"][1], t0), "recorded", f"{tag}: first seller admit recorded")
        self.assertEqual(sem_model.admit(trade_nat, c_nat_s, pair_nat["seller"][1], t0 + 1), "duplicate", f"{tag}: identical re-admit returns duplicate")
        # Conflicting renewal (different notAfterSeconds).
        renewed_stmt = {**stmt_s, "notAfterSeconds": str(t0 + 600)}
        renewed_proof = {**proof_s, "statement": renewed_stmt, "acceptanceSignatureHex": seller_w.sign(sol_accept.acceptance_message(renewed_stmt)).hex()}
        self.assertEqual(
            sol_accept.outcome(lambda: sem_model.admit(trade_nat, c_nat_s, renewed_proof, t0)),
            "CONFLICT",
            f"{tag}: conflicting seller renewal returns CONFLICT",
        )
        # M4.1: Domain conflict (same termsHash admitted under a different networkId).
        other_dom_trade = {**trade_nat, "networkId": "solana-other-net"}
        other_dom_consent = sol_accept.consent_of(other_dom_trade)
        other_dom_b_stmt = {**pair_nat["buyer"][4], "networkId": "solana-other-net"}
        other_dom_b_proof = {
            "statement": other_dom_b_stmt,
            "termsSignatureHex": buyer_w.sign(sol_accept.terms_message(other_dom_consent)).hex(),
            "acceptanceSignatureHex": buyer_w.sign(sol_accept.acceptance_message(other_dom_b_stmt)).hex(),
        }
        self.assertEqual(
            sol_accept.outcome(lambda: sem_model.admit(other_dom_trade, c_nat_b, other_dom_b_proof, t0)),
            "CONFLICT",
            f"{tag}: different networkId sharing termsHash returns CONFLICT (M4)",
        )
        # First half of reciprocity: buyer counterpartyMessagingKey != seller ownMessagingKey -> CONFLICT.
        bad_buyer_stmt = {**pair_nat["buyer"][4], "counterpartyMessagingKey": mk_o}
        bad_buyer_proof = {
            **pair_nat["buyer"][1],
            "statement": bad_buyer_stmt,
            "acceptanceSignatureHex": buyer_w.sign(sol_accept.acceptance_message(bad_buyer_stmt)).hex(),
        }
        self.assertEqual(
            sol_accept.outcome(lambda: sem_model.admit(trade_nat, {**c_nat_b, "counterpartyMessagingKey": mk_o}, bad_buyer_proof, t0)),
            "CONFLICT",
            f"{tag}: non-reciprocal buyer counterparty key returns CONFLICT",
        )
        # M4.2: Second half of reciprocity: buyer counterpartyMessagingKey == seller ownMessagingKey, ONLY buyer ownMessagingKey != seller counterpartyMessagingKey -> CONFLICT!
        bad_buyer_own_stmt = {**pair_nat["buyer"][4], "ownMessagingKey": mk_o}
        bad_buyer_own_proof = {
            **pair_nat["buyer"][1],
            "statement": bad_buyer_own_stmt,
            "acceptanceSignatureHex": buyer_w.sign(sol_accept.acceptance_message(bad_buyer_own_stmt)).hex(),
        }
        self.assertEqual(
            sol_accept.outcome(lambda: sem_model.admit(trade_nat, {**c_nat_b, "ownMessagingKey": mk_o}, bad_buyer_own_proof, t0)),
            "CONFLICT",
            f"{tag}: non-reciprocal buyer ownMessagingKey returns CONFLICT (M4)",
        )
        # Matching buyer succeeds, then tombstone clears active acceptances & blocks future admits.
        self.assertEqual(sem_model.admit(trade_nat, c_nat_b, pair_nat["buyer"][1], t0), "recorded", f"{tag}: reciprocal buyer recorded")
        self.assertEqual(sem_model.status(trade_nat, t0), {"tombstoned": False, "seller": True, "buyer": True}, f"{tag}: both roles active")
        self.assertEqual(sem_model.tombstone(trade_nat, t0), "ok", f"{tag}: tombstone after acceptance succeeds")
        self.assertEqual(sem_model.status(trade_nat, t0), {"tombstoned": True, "seller": False, "buyer": False}, f"{tag}: tombstone clears roles")
        self.assertEqual(
            sol_accept.outcome(lambda: sem_model.admit(trade_nat, c_nat_s, pair_nat["seller"][1], t0)),
            "CONFLICT",
            f"{tag}: admit after tombstone returns CONFLICT",
        )
        # M4.3: status() itself must advance eviction & raise watermark when clock >= acceptBefore!
        evict_status_model = sol_accept.LedgerModel()
        self.assertEqual(evict_status_model.admit(trade_nat, c_nat_s, pair_nat["seller"][1], t0), "recorded", f"{tag}: admit for status eviction (M4)")
        self.assertEqual(evict_status_model.status(trade_nat, t0), {"tombstoned": False, "seller": True, "buyer": False}, f"{tag}: active before acceptBefore (M4)")
        self.assertEqual(evict_status_model.status(trade_nat, t0 + 1000), {"tombstoned": False, "seller": False, "buyer": False}, f"{tag}: status() evicts expired entry (M4)")
        self.assertEqual(evict_status_model.watermark, t0 + 1000, f"{tag}: status() raises watermark on eviction (M4)")

        # R2-L2: Degenerate same-wallet self-trade (seller == buyer) with reciprocal messaging keys -> second role MUST return CONFLICT!
        same_w_trade = sol_accept.trade_of(sol_accept.make_terms("native", s_b58, s_b58, accept_before=t0 + 1000, label="same-wallet"))
        same_w_consent = sol_accept.consent_of(same_w_trade)
        same_w_t_msg = sol_accept.terms_message(same_w_consent)
        same_w_model = sol_accept.LedgerModel()
        for role_sw, own_sw, cp_sw, exp_sw in (("seller", mk_s, mk_b, "recorded"), ("buyer", mk_b, mk_s, "CONFLICT")):
            stmt_sw = {
                "v": 1,
                "role": role_sw,
                "wallet": s_b58,
                "ownMessagingKey": own_sw,
                "counterpartyMessagingKey": cp_sw,
                "networkId": same_w_consent["networkId"],
                "deploymentId": same_w_consent["deploymentId"],
                "genesisHash": same_w_consent["genesisHash"],
                "programId": same_w_consent["programId"],
                "termsHash": same_w_consent["termsHash"],
                "notAfterSeconds": str(t0 + 500),
            }
            proof_sw = {
                "statement": stmt_sw,
                "termsSignatureHex": seller_w.sign(same_w_t_msg).hex(),
                "acceptanceSignatureHex": seller_w.sign(sol_accept.acceptance_message(stmt_sw)).hex(),
            }
            ctx_sw = {
                "role": role_sw,
                "ownMessagingKey": own_sw,
                "counterpartyMessagingKey": cp_sw,
                "envelopeExpiresAtSeconds": str(t0 + 1500),
            }
            actual_sw = sol_accept.outcome(lambda c=ctx_sw, p=proof_sw: same_w_model.admit(same_w_trade, c, p, t0)) if exp_sw == "CONFLICT" else same_w_model.admit(same_w_trade, ctx_sw, proof_sw, t0)
            self.assertEqual(actual_sw, exp_sw, f"{tag} same_wallet role={role_sw}: {exp_sw} (R2-L2)")

        # Already-expired tombstone raises watermark without consuming tombstone slot.
        exp_tomb = sol_accept.LedgerModel()
        self.assertEqual(exp_tomb.tombstone(trade_nat, t0 + 1000), "ok", f"{tag}: expired tombstone ok")
        self.assertEqual(len(exp_tomb.tombstones), 0, f"{tag}: expired tombstone consumes no slot")
        self.assertEqual(exp_tomb.watermark, t0 + 1000, f"{tag}: expired tombstone raises watermark")

        model = sol_accept.LedgerModel()
        # Horizon boundary: exact HORIZON passes, HORIZON + 1 fails LIMIT_EXCEEDED.
        tr_h_ok, pr_h_ok = make_signed_pair("horizon-ok", t0 + sol_accept.HORIZON, t0 + sol_accept.HORIZON)
        tr_h_bad, pr_h_bad = make_signed_pair("horizon-bad", t0 + sol_accept.HORIZON + 1, t0 + sol_accept.HORIZON + 1)
        c_ok = {k: v for k, v in pr_h_ok["seller"][0].items() if k != "nowSeconds"}
        c_bad = {k: v for k, v in pr_h_bad["seller"][0].items() if k != "nowSeconds"}
        self.assertEqual(
            sol_accept.outcome(lambda: model.admit(tr_h_bad, c_bad, pr_h_bad["seller"][1], t0)),
            "LIMIT_EXCEEDED",
            f"{tag}: HORIZON + 1 refused by admit",
        )
        self.assertEqual(
            sol_accept.outcome(lambda: model.tombstone(tr_h_bad, t0)),
            "LIMIT_EXCEEDED",
            f"{tag}: HORIZON + 1 refused by tombstone",
        )
        self.assertEqual(model.admit(tr_h_ok, c_ok, pr_h_ok["seller"][1], t0), "recorded", f"{tag}: exact HORIZON accepted")

        # Drive MAX_ACCEPTANCES (64) cap + eviction + watermark monotonicity!
        cap_model = sol_accept.LedgerModel()
        trades_65 = []
        for i in range(sol_accept.MAX_ACCEPTANCES + 1):
            tr_i, pr_i = make_signed_pair(f"cap-acc-{i}", t0 + 100 + i, t0 + 100 + i)
            ctx_i = {k: v for k, v in pr_i["seller"][0].items() if k != "nowSeconds"}
            trades_65.append((tr_i, ctx_i, pr_i["seller"][1]))
        for i in range(sol_accept.MAX_ACCEPTANCES):
            res = cap_model.admit(trades_65[i][0], trades_65[i][1], trades_65[i][2], t0)
            self.assertEqual(res, "recorded", f"{tag} i={i}: admit up to MAX_ACCEPTANCES")
        self.assertEqual(len(cap_model.acceptances), sol_accept.MAX_ACCEPTANCES, f"{tag}: table full at 64")
        self.assertEqual(
            sol_accept.outcome(lambda: cap_model.admit(trades_65[64][0], trades_65[64][1], trades_65[64][2], t0)),
            "LIMIT_EXCEEDED",
            f"{tag}: 65th acceptance refused with LIMIT_EXCEEDED",
        )
        # Advance clock to evict item 0 (acceptBefore = t0 + 100), watermark rises to t0 + 100, and 65th now succeeds!
        res_65 = cap_model.admit(trades_65[64][0], trades_65[64][1], trades_65[64][2], t0 + 100)
        self.assertEqual(res_65, "recorded", f"{tag}: 65th acceptance admitted after eviction")
        self.assertEqual(cap_model.watermark, t0 + 100, f"{tag}: watermark raised to evicted acceptBefore")
        # Attempting to re-admit item 0 with an earlier clock still sees watermark >= t0 + 100 -> EXPIRED!
        self.assertEqual(
            sol_accept.outcome(lambda: cap_model.admit(trades_65[0][0], trades_65[0][1], trades_65[0][2], t0)),
            "EXPIRED",
            f"{tag}: regressed clock cannot undo watermark eviction",
        )

        # Drive MAX_TOMBSTONES (64) cap + idempotence at capacity (L2) + tombstone eviction & watermark raise (H5)!
        tomb_model = sol_accept.LedgerModel()
        for i in range(sol_accept.MAX_TOMBSTONES):
            self.assertEqual(tomb_model.tombstone(trades_65[i][0], t0), "ok", f"{tag} i={i}: tombstone up to 64")
        # L2: Re-tombstoning an already-tombstoned key while at 64 capacity must remain idempotent "ok" (not LIMIT_EXCEEDED)!
        self.assertEqual(tomb_model.tombstone(trades_65[0][0], t0), "ok", f"{tag}: duplicate tombstone at capacity 64 is idempotent (L2)")
        self.assertEqual(
            sol_accept.outcome(lambda: tomb_model.tombstone(trades_65[64][0], t0)),
            "LIMIT_EXCEEDED",
            f"{tag}: 65th tombstone refused with LIMIT_EXCEEDED",
        )
        # H5: Advance clock to t0 + 100 to evict tombstone 0 (acceptBefore = t0 + 100) -> watermark rises, status flips tombstoned=False, and 65th tombstone succeeds!
        self.assertEqual(tomb_model.tombstone(trades_65[64][0], t0 + 100), "ok", f"{tag}: 65th tombstone succeeds after tombstone eviction (H5)")
        self.assertEqual(tomb_model.watermark, t0 + 100, f"{tag}: tombstone eviction raises watermark (H5)")
        self.assertFalse(tomb_model.status(trades_65[0][0], t0 + 100)["tombstoned"], f"{tag}: evicted tombstone no longer reported tombstoned (H5)")

        # Seeded randomized state-machine walk verifying watermark monotonicity & table invariants.
        walk = sol_accept.LedgerModel()
        pool = [make_signed_pair(f"walk-{i}", t0 + 200 + 50 * i, t0 + 180 + 50 * i) for i in range(8)]
        prev_wm = 0
        for step in range(80):
            idx = rng.randrange(len(pool))
            tr_w, pr_w = pool[idx]
            clock = t0 + rng.randint(0, 600)
            op = rng.choice(("admit-seller", "admit-buyer", "tombstone", "status"))
            if op == "status":
                st = walk.status(tr_w, clock)
                if st["tombstoned"]:
                    self.assertFalse(st["seller"] or st["buyer"], f"{tag} step={step}: tombstoned excludes active roles")
            elif op == "tombstone":
                sol_accept.outcome(lambda: walk.tombstone(tr_w, clock))
            else:
                role = "seller" if op == "admit-seller" else "buyer"
                ctx_w = {k: v for k, v in pr_w[role][0].items() if k != "nowSeconds"}
                sol_accept.outcome(lambda: walk.admit(tr_w, ctx_w, pr_w[role][1], clock))
            self.assertGreaterEqual(walk.watermark, prev_wm, f"{tag} step={step}: watermark monotonic")
            prev_wm = walk.watermark
            self.assertLessEqual(len(walk.acceptances), sol_accept.MAX_ACCEPTANCES, f"{tag} step={step}: acceptance cap")
            self.assertLessEqual(len(walk.tombstones), sol_accept.MAX_TOMBSTONES, f"{tag} step={step}: tombstone cap")
            self.assertEqual(
                set(walk.acceptances) & set(walk.tombstones),
                set(),
                f"{tag} step={step}: acceptances and tombstones strictly disjoint",
            )


class G16AndOpenSSLPropertyInvariants(unittest.TestCase):
    """PBT Suite 3 & 4: scripts/vectors/g16_vectors.py & scripts/vectors/check_g16_evm_openssl.py."""

    def test_g16_vectors_encoding_bijection_and_determinism(self):
        seed = 0x10430001
        rng = random.Random(seed)
        tag = f"seed=0x{seed:x} tag=g16-vectors"

        # 1. Base58 32-byte roundtrip + non-32-byte assertion failure.
        for idx, raw in enumerate([b"\x00" * 32, b"\xff" * 32] + [rng.randbytes(32) for _ in range(25)]):
            enc = g16_mod.b58encode(raw)
            self.assertEqual(g16_mod.b58decode32(enc), raw, f"{tag} b58={idx}: roundtrip")
        with self.assertRaises(AssertionError, msg=f"{tag}: 31-byte b58decode32 must fail"):
            g16_mod.b58decode32(g16_mod.b58encode(b"\x01" * 31))

        # 2. lp() 4-byte big-endian framing & caps() count-zero / multi-entry framing.
        for idx in range(20):
            payload = rng.randbytes(rng.randint(0, 64))
            framed = g16_mod.lp(payload)
            self.assertEqual(int.from_bytes(framed[:4], "big"), len(payload), f"{tag} lp={idx}: length prefix")
            self.assertEqual(framed[4:], payload, f"{tag} lp={idx}: payload bytes")
        self.assertEqual(g16_mod.caps([]), b"\x00", f"{tag}: empty caps encodes to single zero byte")

        # 3. private_agreement() and solana() exact domain prefix, endianness, native vs SPL zeroing.
        for trial in range(12):
            ag = {
                "v": 1,
                "orderId": _rand_hex(rng, 32),
                "revision": str(rng.choice([0, 1, 2**64 - 1, rng.randint(2, 10**9)])),
                "fiatCurrency": rng.choice(["USD", "EUR", "JPY"]),
                "fiatMinorUnits": str(rng.choice([0, 1, 2**128 - 1, rng.randint(2, 10**12)])),
                "fiatScale": rng.randint(0, 6),
                "paymentInstructions": f"Ref #{trial} été \U0001f4b6",
                "capabilities": [
                    {"id": f"cap.{k}", "version": f"{k}.0", "policyHash": _rand_hex(rng, 32)}
                    for k in range(rng.randint(0, 3))
                ],
                "agreementSalt": _rand_hex(rng, 32),
            }
            enc_ag = g16_mod.private_agreement(ag)
            self.assertTrue(
                enc_ag.startswith(b"p2p-offramp/private-agreement/v1\x00\x01"),
                f"{tag} trial={trial}: private_agreement domain + v1 byte",
            )
            # Parse private_agreement byte layout sequentially to verify every field & big-endian integer!
            pos = len(b"p2p-offramp/private-agreement/v1\x00\x01")
            oid_len = int.from_bytes(enc_ag[pos : pos + 4], "big")
            self.assertEqual(enc_ag[pos + 4 : pos + 4 + oid_len], ag["orderId"].encode(), f"{tag} trial={trial}: orderId lp")
            pos += 4 + oid_len
            self.assertEqual(int.from_bytes(enc_ag[pos : pos + 8], "big"), int(ag["revision"]), f"{tag} trial={trial}: revision u64 BE")
            pos += 8
            cur_len = int.from_bytes(enc_ag[pos : pos + 4], "big")
            self.assertEqual(enc_ag[pos + 4 : pos + 4 + cur_len], ag["fiatCurrency"].encode(), f"{tag} trial={trial}: fiatCurrency lp")
            pos += 4 + cur_len
            self.assertEqual(int.from_bytes(enc_ag[pos : pos + 16], "big"), int(ag["fiatMinorUnits"]), f"{tag} trial={trial}: fiatMinorUnits u128 BE")
            pos += 16
            self.assertEqual(enc_ag[pos], ag["fiatScale"], f"{tag} trial={trial}: fiatScale u8")
            pos += 1
            pi_len = int.from_bytes(enc_ag[pos : pos + 4], "big")
            self.assertEqual(enc_ag[pos + 4 : pos + 4 + pi_len], ag["paymentInstructions"].encode("utf-8"), f"{tag} trial={trial}: paymentInstructions UTF-8 lp")
            pos += 4 + pi_len
            # M5: Independently parse caps() binary layout (1-byte count + per-entry lp(id)+lp(version)+lp(policyHash)) — zero circular oracle!
            expected_caps = bytearray([len(ag["capabilities"])])
            for cap in ag["capabilities"]:
                for part in (cap["id"].encode(), cap["version"].encode(), cap["policyHash"].encode()):
                    expected_caps += len(part).to_bytes(4, "big") + part
            expected_caps_bytes = bytes(expected_caps)
            self.assertEqual(g16_mod.caps(ag["capabilities"]), expected_caps_bytes, f"{tag} trial={trial}: independent caps() encoding (M5)")
            self.assertEqual(enc_ag[pos : pos + len(expected_caps_bytes)], expected_caps_bytes, f"{tag} trial={trial}: private_agreement caps bytes (M5)")
            pos += len(expected_caps_bytes)
            self.assertEqual(enc_ag[pos:], bytes.fromhex(ag["agreementSalt"]), f"{tag} trial={trial}: trailing 32-byte salt")

            gen_raw = rng.randbytes(32)
            prog_raw = rng.randbytes(32)
            seller_raw = rng.randbytes(32)
            buyer_raw = rng.randbytes(32)
            sol_base = {
                "genesisHash": g16_mod.b58encode(gen_raw),
                "programId": g16_mod.b58encode(prog_raw),
                "orderId": ag["orderId"],
                "seller": g16_mod.b58encode(seller_raw),
                "buyer": g16_mod.b58encode(buyer_raw),
                "privateAgreementHash": hashlib.sha256(enc_ag).hexdigest(),
                "capabilitiesHash": hashlib.sha256(expected_caps_bytes).hexdigest(),
                "sellerNonce": _rand_hex(rng, 32),
                "revision": ag["revision"],
                "amountBaseUnits": str(rng.choice([1, 2**64 - 1, rng.randint(2, 10**9)])),
                "acceptBeforeSeconds": str(rng.randint(1, 2**40)),
                "escrowExpirySeconds": str(rng.randint(2**40, 2**41)),
            }
            nat_bytes = g16_mod.solana({**sol_base, "assetKind": "native", "mint": None, "tokenProgram": None})
            spl_mint = rng.randbytes(32)
            spl_prog = rng.randbytes(32)
            spl_bytes = g16_mod.solana(
                {**sol_base, "assetKind": "spl", "mint": g16_mod.b58encode(spl_mint), "tokenProgram": g16_mod.b58encode(spl_prog)}
            )
            # Fixed length: 28 (domain) + 10*32 (hashes/keys) + 1 (v) + 8 (rev) + 1 (asset) + 3*8 (u64s) + 1 (pad) = 383 bytes!
            self.assertEqual(len(nat_bytes), 383, f"{tag} trial={trial}: native solana terms exact 383 bytes")
            self.assertEqual(len(spl_bytes), 383, f"{tag} trial={trial}: spl solana terms exact 383 bytes")
            self.assertEqual(nat_bytes[:28], b"p2p-offramp/solana/basic/v1\x00", f"{tag} trial={trial}: solana domain prefix")
            # M5: Verify ALL ten 32-byte slots in exact order!
            expected_nat_slots = [
                gen_raw,
                prog_raw,
                bytes.fromhex(sol_base["orderId"]),
                seller_raw,
                buyer_raw,
                b"\x00" * 32,
                b"\x00" * 32,
                bytes.fromhex(sol_base["privateAgreementHash"]),
                bytes.fromhex(sol_base["capabilitiesHash"]),
                bytes.fromhex(sol_base["sellerNonce"]),
            ]
            expected_spl_slots = expected_nat_slots[:5] + [spl_mint, spl_prog] + expected_nat_slots[7:]
            for slot_idx, (nat_exp, spl_exp) in enumerate(zip(expected_nat_slots, expected_spl_slots)):
                off = 28 + slot_idx * 32
                self.assertEqual(nat_bytes[off : off + 32], nat_exp, f"{tag} trial={trial} slot={slot_idx}: native 32-byte slot (M5)")
                self.assertEqual(spl_bytes[off : off + 32], spl_exp, f"{tag} trial={trial} slot={slot_idx}: spl 32-byte slot (M5)")
            tail = 28 + 10 * 32
            self.assertEqual(nat_bytes[tail], 1, f"{tag} trial={trial}: solana version byte == 1")
            self.assertEqual(int.from_bytes(nat_bytes[tail + 1 : tail + 9], "little"), int(sol_base["revision"]), f"{tag} trial={trial}: solana revision u64 LE")
            self.assertEqual(nat_bytes[tail + 9], 0, f"{tag} trial={trial}: native asset tag == 0")
            self.assertEqual(spl_bytes[tail + 9], 2, f"{tag} trial={trial}: spl asset tag == 2")
            self.assertEqual(int.from_bytes(nat_bytes[tail + 10 : tail + 18], "little"), int(sol_base["amountBaseUnits"]), f"{tag} trial={trial}: amountBaseUnits u64 LE")
            self.assertEqual(int.from_bytes(nat_bytes[tail + 18 : tail + 26], "little"), int(sol_base["acceptBeforeSeconds"]), f"{tag} trial={trial}: acceptBeforeSeconds u64 LE")
            self.assertEqual(int.from_bytes(nat_bytes[tail + 26 : tail + 34], "little"), int(sol_base["escrowExpirySeconds"]), f"{tag} trial={trial}: escrowExpirySeconds u64 LE")
            self.assertEqual(nat_bytes[tail + 34], 0, f"{tag} trial={trial}: trailing pad byte == 0")

        # 4. build() determinism & CLI --check passes cleanly.
        self.assertEqual(g16_mod.build(), g16_mod.build(), f"{tag}: build() deterministic")
        chk = subprocess.run([sys.executable, "-I", str(G16_SCRIPT), "--check"], cwd=ROOT, capture_output=True, text=True, timeout=30)
        self.assertEqual(chk.returncode, 0, f"{tag}: g16_vectors.py --check exits 0: {chk.stderr}")

    def test_check_g16_evm_openssl_dynamic_secp256k1_and_tamper_controls(self):
        seed = 0x10440001
        rng = random.Random(seed)
        tag = f"seed=0x{seed:x} tag=g16-openssl"

        def sign_fixture(n_vectors: int, n_acceptances: int):
            vectors = []
            for _ in range(n_vectors):
                digest = rng.randbytes(32)
                acceptances = []
                for idx in range(1, n_acceptances + 1):
                    priv = ec.derive_private_key(idx, ec.SECP256K1())
                    nums = priv.public_key().public_numbers()
                    pubkey = "04" + f"{nums.x:064x}{nums.y:064x}"
                    der = priv.sign(digest, ec.ECDSA(utils.Prehashed(hashes.SHA256())))
                    r_int, s_int = utils.decode_dss_signature(der)
                    sig_hex = r_int.to_bytes(32, "big").hex() + s_int.to_bytes(32, "big").hex() + "1b"
                    acceptances.append({"publicKey": pubkey, "signature": sig_hex})
                vectors.append({"termsHash": digest.hex(), "acceptances": acceptances})
            return {"vectors": vectors}

        def run_check(payload: dict):
            with tempfile.TemporaryDirectory(prefix="pbt-g16-ossl-") as d:
                f = pathlib.Path(d) / "fixture.json"
                f.write_text(json.dumps(payload), encoding="utf-8")
                return subprocess.run(
                    [sys.executable, "-I", str(OPENSSL_CHECK), str(f)],
                    cwd=ROOT,
                    capture_output=True,
                    text=True,
                    timeout=30,
                )

        # 1. Dynamic seeded multi-vector valid fixture passes with exact verified count.
        valid = sign_fixture(3, 2)
        ok = run_check(valid)
        self.assertEqual(ok.returncode, 0, f"{tag}: valid 3x2 fixture passes: {ok.stderr}")
        self.assertIn("6 independently verified G16 fixture signatures", ok.stdout, f"{tag}: exact count 6 reported")

        # 2. Tamper controls: flipped R bit, flipped S bit, flipped digest bit, public-key-only tamper (H9), swapped key indices, empty acceptances.
        tampers = []
        # Flipped R bit
        t_r = json.loads(json.dumps(valid))
        s0 = bytearray(bytes.fromhex(t_r["vectors"][0]["acceptances"][0]["signature"]))
        s0[0] ^= 1
        t_r["vectors"][0]["acceptances"][0]["signature"] = s0.hex()
        tampers.append(("flipped-r", t_r))
        # Flipped S bit
        t_s = json.loads(json.dumps(valid))
        s1 = bytearray(bytes.fromhex(t_s["vectors"][1]["acceptances"][1]["signature"]))
        s1[35] ^= 1
        t_s["vectors"][1]["acceptances"][1]["signature"] = s1.hex()
        tampers.append(("flipped-s", t_s))
        # Flipped digest bit
        t_d = json.loads(json.dumps(valid))
        d0 = bytearray(bytes.fromhex(t_d["vectors"][2]["termsHash"]))
        d0[15] ^= 1
        t_d["vectors"][2]["termsHash"] = d0.hex()
        tampers.append(("flipped-digest", t_d))
        # H9: Mutate ONLY publicKey while keeping the valid signature intact (kills deleting L13 pubkey assertion!).
        t_pk = json.loads(json.dumps(valid))
        pk0 = t_pk["vectors"][0]["acceptances"][0]["publicKey"]
        t_pk["vectors"][0]["acceptances"][0]["publicKey"] = pk0[:-1] + ("0" if pk0[-1] != "0" else "1")
        tampers.append(("public-key-only-tamper", t_pk))
        # Swapped acceptance key indices (1 vs 2)
        t_k = json.loads(json.dumps(valid))
        t_k["vectors"][0]["acceptances"].reverse()
        tampers.append(("swapped-key-order", t_k))
        # Zero work
        tampers.append(("zero-acceptances", {"vectors": [{"termsHash": "00" * 32, "acceptances": []}]}))

        for label, mutated in tampers:
            res = run_check(mutated)
            self.assertNotEqual(res.returncode, 0, f"{tag} tamper={label}: must exit nonzero")
            self.assertNotIn("independently verified", res.stdout, f"{tag} tamper={label}: no false success output")


class SpecAuditPropertyInvariants(unittest.TestCase):
    """PBT Suite 5: scripts/spec_audit.py."""

    def test_prose_links_categories_sections_render_and_cli_matrix(self):
        seed = 0x10450001
        rng = random.Random(seed)
        tag = f"seed=0x{seed:x} tag=spec-audit"

        # 1. prose() fence parsing: backtick & tilde fences, nested shorter fences, cross-marker non-closers (M6), trailing-text non-closers.
        sample = "\n".join([
            "outside-1",
            "````md",
            "```",
            "~~~~",
            "inside-1",
            "```` trailing text does not close",
            "inside-2",
            "````",
            "outside-2",
            "~~~",
            "```",
            "inside-tilde",
            "~~~",
            "outside-3",
        ])
        self.assertEqual(spec_audit.prose(sample), "outside-1\noutside-2\noutside-3", f"{tag}: prose fence stripping exact (M6)")

        # 2. inline_links() extraction vs lookalike rejection.
        md = (
            "[plain](a.md) [nested [x]](b.md \"title\") [esc \\]](c.md) [code `]` ok](d.md)\n"
            "[multi\nline](e.md)\n\n"
            "orphan](bad1.md) \\[esc](bad2.md) `[code](bad3.md)` [ok](f.md \"inner [fake](bad4.md)\")\n\n"
            "[split\n\npara](bad5.md)"
        )
        self.assertEqual(
            list(spec_audit.inline_links(md)),
            ["a.md", "b.md", "c.md", "d.md", "e.md", "f.md"],
            f"{tag}: inline_links exact matches without lookalikes",
        )

        # 3. All 6 categories (splitting 'baseline' vs 'expanded' independently for L3), exact heading complement, EXISTING-file repo-escape link (H6), render count conservation.
        status_matrix = [
            ("Status: Placeholder — draft", "scaffold"),
            ("- **Status:** Scaffold only", "scaffold"),
            ("Status: Outline of protocol", "outline"),
            ("Status: planning", "planning"),
            ("Status: planning, not implemented", "planning"),
            ("Status: planning-other", "manual-review-needed"),
            ("Status: Technical baseline ready", "design-review-pending"),
            ("Status: Expanded draft spec", "design-review-pending"),
            ("Status: Design complete pending audit", "design-review-pending"),
            ("| Status | Detailed engineering specification; review pending |", "design-review-pending"),
            ("No status header at all", "manual-review-needed"),
        ]
        with tempfile.TemporaryDirectory(prefix="pbt-spec-audit-") as d:
            outer = pathlib.Path(d)
            # H6: Create an EXISTING file strictly outside `root` so `target.exists() == True` and ONLY `is_relative_to(root)` rejects it!
            outside_file = outer / "outside.md"
            outside_file.write_text("outside-repo\n", encoding="utf-8")
            root = outer / "repo"
            folder = root / "01_SPEC/sub"
            folder.mkdir(parents=True)
            (folder / "ref file.md").write_text("target\n", encoding="utf-8")
            self.assertTrue((folder / "../../../outside.md").resolve().exists(), f"{tag}: outside escape target exists on disk (H6)")

            expected_paths = []
            for idx, (header, expected_cat) in enumerate(status_matrix):
                present_secs = sorted(rng.sample(range(1, 8), rng.randint(0, 7)))
                headings = "\n".join(f"## {n}. Heading {n}" for n in present_secs)
                links = "[ok](ref%20file.md#sec) [remote](https://example.invalid/x) [frag](#top)"
                if idx == 0:
                    links += " [miss](nope.md) [esc](../../../outside.md) [miss2](nope.md)"
                p = folder / f"spec-case-{idx:02d}.md"
                p.write_text(f"{header}\n{headings}\n{links}\n", encoding="utf-8")
                expected_paths.append(p.name)

                res = spec_audit.inspect(root, p)
                self.assertEqual(res.category, expected_cat, f"{tag} case={idx}: category (L3)")
                self.assertEqual(res.missing_sections, sorted(set(range(1, 8)) - set(present_secs)), f"{tag} case={idx}: missing sections")
                if idx == 0:
                    self.assertEqual(res.broken_links, ["../../../outside.md", "nope.md"], f"{tag} case=0: existing outside escape & dedup missing links (H6)")
                else:
                    self.assertEqual(res.broken_links, [], f"{tag} case={idx}: no broken links")

            # Add catalog indexing half the specs -> unindexed returns exact other half.
            catalog = folder / "spec-master-specification-index.md"
            indexed_names = expected_paths[:5]
            catalog.write_text(
                "Status: Navigation catalog\n" + "\n".join(f"[s]({n})" for n in indexed_names) + "\n",
                encoding="utf-8",
            )
            specs = spec_audit.audit(root)
            self.assertEqual(len(specs), len(status_matrix) + 1, f"{tag}: audit finds all specs + catalog")
            unidx = spec_audit.unindexed(root, specs)
            self.assertEqual(
                unidx,
                [f"01_SPEC/sub/{n}" for n in expected_paths[5:]],
                f"{tag}: unindexed returns exact uncovered specs",
            )
            rendered = spec_audit.render(specs)
            self.assertIn(f"Total: **{len(specs)}** specifications.", rendered, f"{tag}: render total count")
            self.assertEqual(rendered, spec_audit.render(specs), f"{tag}: render deterministic")

        # 4. CLI exit codes across empty, incomplete-ready, broken-links (H7), unexpanded categories (H7), and fully-ready synthetic repos.
        with tempfile.TemporaryDirectory(prefix="pbt-spec-cli-") as d:
            root = pathlib.Path(d)
            # Empty repo fails both --check and --check-links.
            for flag in ("--check", "--check-links"):
                r = subprocess.run([sys.executable, "-I", str(SPEC_AUDIT_SCRIPT), "--root", str(root), flag], capture_output=True, text=True)
                self.assertEqual(r.returncode, 1, f"{tag} empty {flag}: must fail")

            # Fully valid repo (planning without sections + design-review-pending with all 7 sections + catalog indexing both).
            sub = root / "00_PLANNING/a"
            sub.mkdir(parents=True)
            all_seven = "\n".join(f"## {n}. Sec {n}" for n in range(1, 8))
            (sub / "spec-plan.md").write_text("Status: planning\n", encoding="utf-8")
            (sub / "spec-full.md").write_text(f"Status: Technical baseline\n{all_seven}\n", encoding="utf-8")
            (sub / "spec-master-specification-index.md").write_text(
                "Status: catalog\n[p](spec-plan.md)\n[f](spec-full.md)\n",
                encoding="utf-8",
            )
            md_out = root / "out/SPEC_READINESS.md"
            r_ok = subprocess.run(
                [sys.executable, "-I", str(SPEC_AUDIT_SCRIPT), "--root", str(root), "--markdown", str(md_out), "--json", "--check", "--check-links"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(r_ok.returncode, 0, f"{tag} full-ready CLI: exits 0: {r_ok.stderr}")
            self.assertTrue(md_out.exists(), f"{tag} full-ready CLI: wrote markdown output")
            parsed_json = json.loads(r_ok.stdout)
            self.assertEqual(len(parsed_json), 3, f"{tag} full-ready CLI: --json lists 3 specs")

            # H7a: Indexed spec with all 7 sections + a broken local link -> BOTH --check and --check-links MUST fail (1)!
            (sub / "spec-full.md").write_text(f"Status: Technical baseline\n{all_seven}\n[bad](missing-target.md)\n", encoding="utf-8")
            for flag in ("--check", "--check-links"):
                r_brk = subprocess.run([sys.executable, "-I", str(SPEC_AUDIT_SCRIPT), "--root", str(root), flag], capture_output=True, text=True)
                self.assertEqual(r_brk.returncode, 1, f"{tag} broken-link {flag}: must fail (H7)")
                self.assertEqual(json.loads(r_brk.stdout)["broken_links"], 1, f"{tag} broken-link {flag}: reports 1 broken link (H7)")

            # H7b: Unexpanded categories (scaffold, outline, manual-review-needed) WITH all 7 sections, indexed, 0 broken links -> --check MUST fail (1) while --check-links passes (0)!
            for unexp_label, unexp_status in (
                ("scaffold", "Status: Scaffold"),
                ("outline", "Status: Outline"),
                ("manual-review-needed", "Status: Custom unreviewed"),
            ):
                (sub / "spec-full.md").write_text(f"{unexp_status}\n{all_seven}\n", encoding="utf-8")
                r_uc = subprocess.run([sys.executable, "-I", str(SPEC_AUDIT_SCRIPT), "--root", str(root), "--check"], capture_output=True, text=True)
                r_ul = subprocess.run([sys.executable, "-I", str(SPEC_AUDIT_SCRIPT), "--root", str(root), "--check-links"], capture_output=True, text=True)
                self.assertEqual(r_uc.returncode, 1, f"{tag} unexpanded={unexp_label}: --check must fail (H7)")
                self.assertEqual(r_ul.returncode, 0, f"{tag} unexpanded={unexp_label}: --check-links passes (H7)")

            # Remove section 7 from design-review-pending -> --check fails (1), --check-links passes (0)!
            (sub / "spec-full.md").write_text(
                "Status: Technical baseline\n" + "\n".join(f"## {n}. Sec {n}" for n in range(1, 7)) + "\n",
                encoding="utf-8",
            )
            r_chk = subprocess.run([sys.executable, "-I", str(SPEC_AUDIT_SCRIPT), "--root", str(root), "--check"], capture_output=True, text=True)
            r_lnk = subprocess.run([sys.executable, "-I", str(SPEC_AUDIT_SCRIPT), "--root", str(root), "--check-links"], capture_output=True, text=True)
            self.assertEqual(r_chk.returncode, 1, f"{tag}: missing section fails --check")
            self.assertEqual(r_lnk.returncode, 0, f"{tag}: missing section passes --check-links")
            summary = json.loads(r_lnk.stdout)
            self.assertEqual(summary["total"], 3, f"{tag}: default summary total == 3")
            self.assertEqual(summary["broken_links"], 0, f"{tag}: default summary broken_links == 0")
            self.assertEqual(summary["unindexed"], [], f"{tag}: default summary unindexed empty")

            # Restore section 7, drop link from catalog -> BOTH --check and --check-links fail on unindexed spec!
            (sub / "spec-full.md").write_text(f"Status: Technical baseline\n{all_seven}\n", encoding="utf-8")
            (sub / "spec-master-specification-index.md").write_text("Status: catalog\n[p](spec-plan.md)\n", encoding="utf-8")
            for flag in ("--check", "--check-links"):
                r_un = subprocess.run([sys.executable, "-I", str(SPEC_AUDIT_SCRIPT), "--root", str(root), flag], capture_output=True, text=True)
                self.assertEqual(r_un.returncode, 1, f"{tag} unindexed {flag}: fails")
                self.assertEqual(json.loads(r_un.stdout)["unindexed"], ["00_PLANNING/a/spec-full.md"], f"{tag} unindexed {flag}: reported")


class CryptoCacheAndSourceCorrespondenceInvariants(unittest.TestCase):
    """PBT Suite 6 & 7: scripts/check-crypto-cache.py & scripts/check-upstream-source-correspondence.py."""

    def test_check_crypto_cache_valid_and_complete_tamper_matrix(self):
        seed = 0x10460001
        rng = random.Random(seed)
        tag = f"seed=0x{seed:x} tag=crypto-cache"

        def setup_workspace(
            root: pathlib.Path,
            *,
            algo="sha512",
            corrupt_archive=False,
            extra_tar=None,
            duplicate_identical=False,
            bare_package_file=False,
            install_symlink=False,
            drift_file=False,
            extra_installed=False,
        ):
            cache = root / "npm-cache"
            lock_pkgs = {}
            expected_hashes = {}
            for pkg in ("@noble/hashes", "@noble/curves"):
                f_idx = f"export const v = '{_rand_hex(rng, 8)}';\n".encode("utf-8")
                f_lic = f"MIT {_rand_hex(rng, 6)}\n".encode("utf-8")
                if bare_package_file and pkg == "@noble/hashes":
                    # L4: Regular file literally named "package" -> len(path.parts) == 1 < 2!
                    tar_entries: list[tuple[str, bytes | str, str]] = [
                        ("package", b"bare-package-file", "file"),
                    ]
                else:
                    tar_entries = [
                        ("package", b"", "dir"),
                        ("package/src", b"", "dir"),
                        ("package/LICENSE", f_lic, "file"),
                        ("package/src/index.js", f_idx, "file"),
                    ]
                    if duplicate_identical and pkg == "@noble/hashes":
                        # H8: Duplicate member with IDENTICAL bytes to installed LICENSE so ONLY `relative in files` catches it!
                        tar_entries.append(("package/LICENSE", f_lic, "file"))
                    if extra_tar and pkg == "@noble/hashes":
                        tar_entries.append(extra_tar)
                tgz = _build_tar_gz(tar_entries)
                digest_bytes = hashlib.sha512(tgz).digest()
                digest_hex = digest_bytes.hex()
                integrity = f"{algo}-{base64.b64encode(digest_bytes).decode('ascii')}"
                lock_pkgs[f"node_modules/{pkg}"] = {"version": "2.4.0", "integrity": integrity}
                cache_file = cache / "_cacache/content-v2/sha512" / digest_hex[:2] / digest_hex[2:4] / digest_hex[4:]
                cache_file.parent.mkdir(parents=True, exist_ok=True)
                cache_file.write_bytes((b"\x00" + tgz[1:]) if (corrupt_archive and pkg == "@noble/hashes") else tgz)

                inst = root / "node_modules" / pkg
                (inst / "src").mkdir(parents=True, exist_ok=True)
                (inst / "LICENSE").write_bytes(f_lic)
                if install_symlink and pkg == "@noble/hashes":
                    real_target = root / "outside.js"
                    real_target.write_bytes(f_idx)
                    (inst / "src/index.js").symlink_to(real_target)
                elif drift_file and pkg == "@noble/hashes":
                    (inst / "src/index.js").write_bytes(f_idx + b"//drift\n")
                else:
                    (inst / "src/index.js").write_bytes(f_idx)
                if extra_installed and pkg == "@noble/curves":
                    (inst / "src/extra.js").write_bytes(b"export {};\n")
                expected_hashes[pkg] = {
                    "archiveSha256": hashlib.sha256(tgz).hexdigest(),
                    "LICENSE": hashlib.sha256(f_lic).hexdigest(),
                    "src/index.js": hashlib.sha256(f_idx).hexdigest(),
                }
            lock_bytes = json.dumps({"packages": lock_pkgs}, indent=2).encode("utf-8")
            (root / "package-lock.json").write_bytes(lock_bytes)
            return cache, hashlib.sha256(lock_bytes).hexdigest(), expected_hashes

        # 1. Valid workspace passes with exact JSON report.
        with tempfile.TemporaryDirectory(prefix="pbt-cache-ok-") as d:
            root = pathlib.Path(d)
            cache, lock_sha, exp = setup_workspace(root)
            res = subprocess.run([sys.executable, "-I", str(CRYPTO_CACHE_CHECK), str(cache)], cwd=root, capture_output=True, text=True, timeout=30)
            self.assertEqual(res.returncode, 0, f"{tag} valid: exits 0: {res.stderr}")
            report = json.loads(res.stdout)
            self.assertEqual(report["packageLockSha256"], lock_sha, f"{tag} valid: packageLockSha256")
            self.assertEqual(len(report["providers"]), 2, f"{tag} valid: 2 providers")
            for p in report["providers"]:
                self.assertTrue(p["allInstalledFilesMatch"], f"{tag} valid {p['package']}: allInstalledFilesMatch")
                self.assertEqual(p["cachedArchiveSha256"], exp[p["package"]]["archiveSha256"], f"{tag} valid {p['package']}: archive sha")
                self.assertEqual(p["files"]["LICENSE"], exp[p["package"]]["LICENSE"], f"{tag} valid {p['package']}: LICENSE sha")
                self.assertEqual(p["files"]["src/index.js"], exp[p["package"]]["src/index.js"], f"{tag} valid {p['package']}: index.js sha")

            # Missing CLI arg -> SystemExit nonzero.
            no_arg = subprocess.run([sys.executable, "-I", str(CRYPTO_CACHE_CHECK)], cwd=root, capture_output=True, text=True, timeout=30)
            self.assertNotEqual(no_arg.returncode, 0, f"{tag}: missing arg exits nonzero")

        # 2. Complete refusal matrix (incl. H8 identical-bytes duplicate & L4 bare 'package' file).
        refusal_cases = [
            ("non-sha512-algo", {"algo": "sha256"}, "Unexpected locked integrity algorithm"),
            ("corrupt-archive", {"corrupt_archive": True}, "does not match locked integrity"),
            ("tar-bad-prefix", {"extra_tar": ("other/evil.js", b"x", "file")}, "Unexpected package archive member"),
            ("tar-dotdot", {"extra_tar": ("package/../evil.js", b"x", "file")}, "Unexpected package archive member"),
            ("tar-bare-package-file", {"bare_package_file": True}, "Unexpected package archive member"),
            ("tar-symlink", {"extra_tar": ("package/link", "LICENSE", "symlink")}, "Unexpected package archive member"),
            ("tar-duplicate-identical", {"duplicate_identical": True}, "Installed provider differs"),
            ("installed-symlink", {"install_symlink": True}, "Installed provider differs"),
            ("installed-drift", {"drift_file": True}, "Installed provider differs"),
            ("extra-installed-file", {"extra_installed": True}, "Unexpected installed provider files"),
        ]
        for label, kwargs, err_substr in refusal_cases:
            with tempfile.TemporaryDirectory(prefix="pbt-cache-bad-") as d:
                root = pathlib.Path(d)
                cache, _, _ = setup_workspace(root, **kwargs)
                res = subprocess.run([sys.executable, "-I", str(CRYPTO_CACHE_CHECK), str(cache)], cwd=root, capture_output=True, text=True, timeout=30)
                self.assertNotEqual(res.returncode, 0, f"{tag} bad={label}: exits nonzero")
                self.assertEqual(res.stdout, "", f"{tag} bad={label}: empty stdout on failure")
                self.assertIn(err_substr, res.stderr, f"{tag} bad={label}: expected diagnostic")

    def test_upstream_source_correspondence_seeded_and_tamper_controls(self):
        seed = 0x10470001
        rng = random.Random(seed)
        tag = f"seed=0x{seed:x} tag=upstream-correspondence"

        def setup_correspondence(root: pathlib.Path, *, mutate_ts=False, mutate_lic=False, omit_file=False, extra_ts=False):
            pkg = root / "node_modules/@noble/pbt-example"
            (pkg / "src/sub").mkdir(parents=True)
            files = {
                "LICENSE": f"MIT {_rand_hex(rng, 8)}\n".encode("utf-8"),
                "src/a.ts": f"export const a = '{_rand_hex(rng, 10)}';\n".encode("utf-8"),
                "src/sub/b.ts": f"export const b = '{_rand_hex(rng, 10)}';\n".encode("utf-8"),
            }
            tree = []
            for rel, content in files.items():
                tree.append({"path": rel, "gitBlobSha1": _git_blob_sha1(content)})
                if omit_file and rel == "src/sub/b.ts":
                    continue
                written = content
                if mutate_ts and rel == "src/a.ts":
                    written = content + b"//tamper\n"
                if mutate_lic and rel == "LICENSE":
                    written = content + b"extra\n"
                (pkg / rel).write_bytes(written)
            if extra_ts:
                (pkg / "src/unrecorded.ts").write_bytes(b"export const u = 1;\n")
            ev = root / "docs/evidence/g06-official-source-tree-20261026.json"
            ev.parent.mkdir(parents=True, exist_ok=True)
            ev.write_text(
                json.dumps([{"package": "@noble/pbt-example", "commit": _rand_hex(rng, 20), "source": "fixture", "tree": tree}]),
                encoding="utf-8",
            )
            return files

        with tempfile.TemporaryDirectory(prefix="pbt-up-ok-") as d:
            root = pathlib.Path(d)
            files = setup_correspondence(root)
            res = subprocess.run([sys.executable, "-I", str(UPSTREAM_CHECK)], cwd=root, capture_output=True, text=True, timeout=30)
            self.assertEqual(res.returncode, 0, f"{tag} valid: exits 0: {res.stderr}")
            (entry,) = json.loads(res.stdout)
            self.assertTrue(entry["allIncludedTypeScriptAndLicenseMatch"], f"{tag} valid: match flag True")
            by_path = {row["path"]: row for row in entry["files"]}
            self.assertEqual(set(by_path), set(files), f"{tag} valid: exact file set")
            for rel, content in files.items():
                self.assertEqual(by_path[rel]["gitBlobSha1"], _git_blob_sha1(content), f"{tag} valid {rel}: gitBlobSha1")
                self.assertEqual(by_path[rel]["sha256"], hashlib.sha256(content).hexdigest(), f"{tag} valid {rel}: sha256")

        for label, kwargs, err_substr in (
            ("mutated-ts", {"mutate_ts": True}, "Packaged source differs"),
            ("mutated-license", {"mutate_lic": True}, "Packaged source differs"),
            ("missing-recorded-ts", {"omit_file": True}, "Missing recorded source files"),
            ("extra-unrecorded-ts", {"extra_ts": True}, "Packaged source differs"),
        ):
            with tempfile.TemporaryDirectory(prefix="pbt-up-bad-") as d:
                root = pathlib.Path(d)
                setup_correspondence(root, **kwargs)
                res = subprocess.run([sys.executable, "-I", str(UPSTREAM_CHECK)], cwd=root, capture_output=True, text=True, timeout=30)
                self.assertNotEqual(res.returncode, 0, f"{tag} bad={label}: exits nonzero")
                self.assertEqual(res.stdout, "", f"{tag} bad={label}: empty stdout on failure")
                self.assertIn(err_substr, res.stderr, f"{tag} bad={label}: expected error")


class BranchLedgerPropertyInvariants(unittest.TestCase):
    """PBT Suite 8: scripts/consolidation/branch-ledger.py."""

    def test_branch_ledger_git_metrics_dispositions_and_markdown_table(self):
        seed = 0x10480001
        rng = random.Random(seed)
        tag = f"seed=0x{seed:x} tag=branch-ledger"

        with tempfile.TemporaryDirectory(prefix="pbt-ledger-") as d:
            repo = pathlib.Path(d) / "repo"
            repo.mkdir()
            git_env = {
                **os.environ,
                "GIT_CONFIG_GLOBAL": "/dev/null",
                "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_AUTHOR_NAME": "PBT Tester",
                "GIT_AUTHOR_EMAIL": "pbt@example.invalid",
                "GIT_COMMITTER_NAME": "PBT Tester",
                "GIT_COMMITTER_EMAIL": "pbt@example.invalid",
                "GIT_AUTHOR_DATE": "1700000000 +0000",
                "GIT_COMMITTER_DATE": "1700000000 +0000",
            }

            def git(*args: str) -> str:
                r = subprocess.run(["git", "-C", str(repo), *args], env=git_env, capture_output=True, text=True, check=True)
                return r.stdout.strip()

            git("init", "-b", "main")
            (repo / "base.txt").write_text(f"base-{_rand_hex(rng, 4)}\n", encoding="utf-8")
            (repo / "to-delete.txt").write_text("will-be-deleted\n", encoding="utf-8")
            git("add", ".")
            git("commit", "-m", "root commit")
            c_root = git("rev-parse", "HEAD")

            # Advance main by 1 commit.
            (repo / "main-only.txt").write_text("main-line\n", encoding="utf-8")
            git("add", ".")
            git("commit", "-m", "main advance")
            c_main = git("rev-parse", "HEAD")

            # Candidate branch based on main with a shared patch (for git cherry equivalence) + candidate file.
            git("checkout", "-b", "cand", c_main)
            (repo / "shared-patch.txt").write_text("identical-patch-body\n", encoding="utf-8")
            git("add", ".")
            git("commit", "-m", "shared patch on cand")
            c_cand_pre = git("rev-parse", "HEAD")
            (repo / "cand-only.txt").write_text("cand-body\n", encoding="utf-8")
            git("add", ".")
            git("commit", "-m", "cand tip")
            c_cand = git("rev-parse", "HEAD")

            # Diverged branch from c_root (M7 asymmetric counts): 1 patch-equivalent commit + 2 unique commits
            # (deletes 1 file to-delete.txt, modifies 1 file base.txt, adds 2 files missing in candidate: packages/sub/new1.txt & packages/sub/new2.txt).
            git("checkout", "-b", "div", c_root)
            (repo / "shared-patch.txt").write_text("identical-patch-body\n", encoding="utf-8")
            git("add", ".")
            git("commit", "-m", "shared patch on div")
            (repo / "to-delete.txt").unlink()
            (repo / "base.txt").write_text("diverged-base\n", encoding="utf-8")
            (repo / "packages/sub").mkdir(parents=True)
            (repo / "packages/sub/new1.txt").write_text("only-on-div-1\n", encoding="utf-8")
            git("add", "-A")
            git("commit", "-m", "unique div commit 1")
            (repo / "packages/sub/new2.txt").write_text("only-on-div-2\n", encoding="utf-8")
            git("add", "-A")
            git("commit", "-m", "unique div commit 2")
            c_div = git("rev-parse", "HEAD")

            # Register synthetic origin/* remote-tracking refs covering every disposition class!
            remote_refs = {
                "main": c_main,
                "ancestor-main": c_root,
                "ancestor-cand": c_cand_pre,
                "integration/candidate": c_cand,
                "unassessed-diverged": c_div,
                "chatgpt/zero-codex/d9-sample": c_div,
                "claude/loving-einstein-xgzvdy-m0-s01-tooling": c_div,
                "claude/loving-einstein-xgzvdy-s01-old": c_div,
                "claude/quirky-knuth-3s6ysy": c_div,
            }
            for name, sha in remote_refs.items():
                git("update-ref", f"refs/remotes/origin/{name}", sha)

            out_json = pathlib.Path(d) / "ledger.json"
            out_md = pathlib.Path(d) / "ledger.md"
            run_env = {**git_env, "LEDGER_REPO": str(repo)}
            res = subprocess.run(
                [sys.executable, "-I", str(BRANCH_LEDGER), "origin/integration/candidate", str(out_json), str(out_md)],
                env=run_env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(res.returncode, 0, f"{tag}: branch-ledger exits 0: {res.stderr}")
            data = json.loads(out_json.read_text(encoding="utf-8"))
            self.assertEqual(data["candidate"], c_cand, f"{tag}: candidate SHA recorded")
            self.assertEqual(data["main"], c_main, f"{tag}: main SHA recorded")
            self.assertEqual(len(data["branches"]), len(remote_refs), f"{tag}: exact branch count")

            by_branch = {r["branch"]: r for r in data["branches"]}
            # Ancestor of main.
            self.assertTrue(by_branch["ancestor-main"]["in_main"], f"{tag}: ancestor-main in_main")
            self.assertTrue(by_branch["ancestor-main"]["in_candidate"], f"{tag}: ancestor-main in_candidate")
            self.assertEqual((by_branch["ancestor-main"]["ahead_main"], by_branch["ancestor-main"]["behind_main"]), (0, 1), f"{tag}: ancestor-main ahead/behind")
            # Ancestor of candidate but not main.
            self.assertFalse(by_branch["ancestor-cand"]["in_main"], f"{tag}: ancestor-cand not in_main")
            self.assertTrue(by_branch["ancestor-cand"]["in_candidate"], f"{tag}: ancestor-cand in_candidate")
            self.assertEqual((by_branch["ancestor-cand"]["ahead_main"], by_branch["ancestor-cand"]["behind_main"]), (1, 0), f"{tag}: ancestor-cand ahead/behind")
            # Diverged branch metrics (M7 asymmetric): 3 ahead of root (1 behind main), 2 unique commits, 1 equivalent commit,
            # 5 branch files (shared-patch matches cand; base differs, to-delete deleted, packages/sub/new1 & new2 missing in candidate -> 4 not matching, 2 missing).
            div_row = by_branch["unassessed-diverged"]
            self.assertFalse(div_row["in_main"], f"{tag}: diverged not in_main")
            self.assertFalse(div_row["in_candidate"], f"{tag}: diverged not in_candidate")
            self.assertEqual((div_row["ahead_main"], div_row["behind_main"]), (3, 1), f"{tag}: diverged ahead/behind main (M7)")
            self.assertEqual(div_row["unique_commits"], 2, f"{tag}: diverged unique_commits == 2 (M7)")
            self.assertEqual(div_row["equivalent_commits"], 1, f"{tag}: diverged equivalent_commits == 1 (M7)")
            self.assertEqual(div_row["branch_files"], 5, f"{tag}: diverged branch_files == 5 (M7)")
            self.assertEqual(div_row["files_not_matching_candidate"], 4, f"{tag}: 4 differing/missing/deleted files (M7)")
            self.assertEqual(div_row["missing_in_candidate"], 2, f"{tag}: 2 missing_in_candidate files (M7)")
            self.assertEqual(div_row["absent_by_area"].get("packages/sub"), 2, f"{tag}: absent_by_area groups top-2 path segments (M7)")
            # Known PR mapping on m0-s01-tooling (#37->main).
            self.assertEqual(
                by_branch["claude/loving-einstein-xgzvdy-m0-s01-tooling"]["prs"],
                ["#37->main"],
                f"{tag}: known PR map attaches #37->main",
            )

            # Markdown dispositions & unassessed stdout line.
            md_text = out_md.read_text(encoding="utf-8")
            self.assertIn("`unassessed-diverged`", md_text, f"{tag}: md lists unassessed branch")
            self.assertIn("| UNASSESSED |", md_text, f"{tag}: md marks UNASSESSED")
            self.assertIn("already integrated (ancestor of main)", md_text, f"{tag}: md marks ancestor of main")
            self.assertIn("integrate: ancestor of the integration candidate", md_text, f"{tag}: md marks ancestor of candidate")
            self.assertIn("all 9 D9 regression tests", md_text, f"{tag}: md applies d9-* rule")
            self.assertIn("(reviewed m0 split)", md_text, f"{tag}: md applies m0-* rule")
            self.assertIn("superseded by the reviewed m0 split", md_text, f"{tag}: md applies s* rule")
            self.assertIn("stale next-run prompt", md_text, f"{tag}: md applies explicit DISPOSITIONS entry")
            self.assertIn("unassessed: ['unassessed-diverged']", res.stdout, f"{tag}: stdout reports exact unassessed list")

            # Invalid candidate ref fails cleanly.
            bad = subprocess.run(
                [sys.executable, "-I", str(BRANCH_LEDGER), "refs/heads/does-not-exist", str(out_json)],
                env=run_env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertNotEqual(bad.returncode, 0, f"{tag}: bad candidate ref exits nonzero")


if __name__ == "__main__":
    unittest.main()
