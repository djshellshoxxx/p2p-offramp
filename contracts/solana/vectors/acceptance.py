#!/usr/bin/env python3
"""Independent Solana peer-acceptance implementation and frozen vector generator.

Written from packages/chain-solana/docs/acceptance.md and the cited specifications, not from the TypeScript source.
It encodes G16 terms, the Solana off-chain message v1 envelope and both statements, signs with fixed TEST-ONLY seeds
through `cryptography` (OpenSSL Ed25519), and evaluates every vector with its own strict verifier, decoder and replay
ledger model. Edwards arithmetic for the strictness checks is implemented here from RFC 8032 section 5.1.

    /opt/tools/venv-oracle/bin/python -I contracts/solana/vectors/acceptance.py --write   # regenerate
    /opt/tools/venv-oracle/bin/python -I contracts/solana/vectors/acceptance.py --check   # exit 1 if stale

Every key below is derived from a public label. It is synthetic test data: never use it for funds.
"""
import hashlib
import json
import os
import pathlib
import re
import secrets
import stat
import subprocess
import sys
import tempfile

import cryptography
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

HERE = pathlib.Path(__file__).resolve().parent
FIXTURE = HERE / "peer-acceptance-v1.json"
FORMAT = "p2p-offramp/solana/peer-acceptance-vectors/v1"
MAX_B58_BYTES = 1024
MAX_FIXTURE_BYTES = 8 * 1024 * 1024
MAX_SYMLINK_HOPS = 40
ZERO_KEY = "11111111111111111111111111111111"
WRAPPED_SOL_MINTS = frozenset({
    "So11111111111111111111111111111111111111112",
    "9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP",
})

_REGISTRY_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
_U64_RE = re.compile(r"0|[1-9][0-9]{0,19}")
_BODY_VER_RE = re.compile(r"(.+/v)(0|[1-9][0-9]{0,2})")
_HEX_64_RE = re.compile(r"[0-9a-f]{64}")
_HEX_128_RE = re.compile(r"[0-9a-f]{128}")


def ensure(condition: bool, detail: object = "") -> None:
    """Runtime invariant check that is never stripped under `python -O`."""
    if not condition:
        raise ValueError(f"self-check failed: {detail}")

# ---------------------------------------------------------------- Ed25519 arithmetic (RFC 8032 section 5.1)
P = 2**255 - 19
L = 2**252 + 27742317777372353535851937790883648493
D = -121665 * pow(121666, P - 2, P) % P
SQRT_M1 = pow(2, (P - 1) // 4, P)
IDENTITY = (0, 1, 1, 0)


def point_add(a, b):
    """Extended homogeneous coordinates, a = -1 twisted Edwards addition (RFC 8032 5.1.4)."""
    x1, y1, z1, t1 = a
    x2, y2, z2, t2 = b
    aa = (y1 - x1) * (y2 - x2) % P
    bb = (y1 + x1) * (y2 + x2) % P
    cc = 2 * D * t1 * t2 % P
    dd = 2 * z1 * z2 % P
    e, f, g, h = bb - aa, dd - cc, dd + cc, bb + aa
    return (e * f % P, g * h % P, f * g % P, e * h % P)


def scalar_mult(k, point):
    result = IDENTITY
    while k > 0:
        if k & 1:
            result = point_add(result, point)
        point = point_add(point, point)
        k >>= 1
    return result


def point_equal(a, b):
    return (a[0] * b[2] - b[0] * a[2]) % P == 0 and (a[1] * b[2] - b[1] * a[2]) % P == 0


def encode_point(point):
    zinv = pow(point[2], P - 2, P)
    x, y = point[0] * zinv % P, point[1] * zinv % P
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


def decode_point(raw: bytes):
    """Strict RFC 8032 5.1.3 decoding: y < p and no negative zero. Returns None when invalid."""
    if len(raw) != 32:
        return None
    value = int.from_bytes(raw, "little")
    sign, y = value >> 255, value & ((1 << 255) - 1)
    if y >= P:
        return None
    x2 = (y * y - 1) * pow(D * y * y + 1, P - 2, P) % P
    x = pow(x2, (P + 3) // 8, P)
    if (x * x - x2) % P:
        x = x * SQRT_M1 % P
    if (x * x - x2) % P:
        return None
    if x == 0 and sign:
        return None
    if x & 1 != sign:
        x = P - x
    return (x, y, 1, x * y % P)


BASE = decode_point((4 * pow(5, P - 2, P) % P).to_bytes(32, "little"))


def prime_order(point):
    return point is not None and not point_equal(scalar_mult(8, point), IDENTITY) and \
        point_equal(scalar_mult(L, point), IDENTITY)


def strict_verify(signature: bytes, message: bytes, public_key: bytes) -> bool:
    """Accept only RFC 8032 signer output: S < L, canonical prime-order A and R, cofactorless equation,
    and OpenSSL's own Ed25519 verification of the same bytes."""
    if (not isinstance(signature, (bytes, bytearray)) or not isinstance(message, (bytes, bytearray))
            or not isinstance(public_key, (bytes, bytearray)) or len(signature) != 64 or len(public_key) != 32):
        return False
    s = int.from_bytes(signature[32:], "little")
    a_point, r_point = decode_point(public_key), decode_point(signature[:32])
    if s >= L or not prime_order(a_point) or not prime_order(r_point):
        return False
    k = int.from_bytes(hashlib.sha512(signature[:32] + public_key + message).digest(), "little") % L
    if not point_equal(scalar_mult(s, BASE), point_add(r_point, scalar_mult(k, a_point))):
        return False
    try:
        Ed25519PublicKey.from_public_bytes(bytes(public_key)).verify(bytes(signature), bytes(message))
    except InvalidSignature:
        return False
    return True


def cofactored_verify(signature: bytes, message: bytes, public_key: bytes) -> bool:
    """[8][S]B = [8]R + [8][k]A with strict decoding only; used to show what the strict policy adds."""
    if (not isinstance(signature, (bytes, bytearray)) or not isinstance(message, (bytes, bytearray))
            or not isinstance(public_key, (bytes, bytearray)) or len(signature) != 64 or len(public_key) != 32):
        return False
    s = int.from_bytes(signature[32:], "little")
    a_point, r_point = decode_point(public_key), decode_point(signature[:32])
    if s >= L or a_point is None or r_point is None:
        return False
    k = int.from_bytes(hashlib.sha512(signature[:32] + public_key + message).digest(), "little") % L
    left = scalar_mult(8, scalar_mult(s, BASE))
    return point_equal(left, scalar_mult(8, point_add(r_point, scalar_mult(k, a_point))))


class Wallet:
    """TEST-ONLY Ed25519 wallet from a 32-byte seed; signing goes through OpenSSL."""

    def __init__(self, label: str):
        self.seed = hashlib.sha256(f"p2p-offramp TEST-ONLY solana {label} wallet seed v1".encode()).digest()
        self.key = Ed25519PrivateKey.from_private_bytes(self.seed)
        self.public = self.key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
        digest = hashlib.sha512(self.seed).digest()
        scalar = bytearray(digest[:32])
        scalar[0] &= 248
        scalar[31] &= 127
        scalar[31] |= 64
        self.scalar, self.prefix = int.from_bytes(scalar, "little"), digest[32:]
        ensure(encode_point(scalar_mult(self.scalar, BASE)) == self.public, "pure-Python arithmetic disagrees with OpenSSL")

    def sign(self, message: bytes) -> bytes:
        return self.key.sign(message)


class TorsionWallet:
    """Mixed-order public key A' = aB + T (T of order 8). Signs by RFC 8032 arithmetic with the fixed scalar a."""

    def __init__(self, base: Wallet, torsion):
        self.scalar, self.prefix = base.scalar, base.prefix
        self.public = encode_point(point_add(scalar_mult(self.scalar, BASE), torsion))

    def challenge(self, r_bytes: bytes, message: bytes) -> int:
        return int.from_bytes(hashlib.sha512(r_bytes + self.public + message).digest(), "little") % L

    def sign(self, message: bytes) -> bytes:
        r = int.from_bytes(hashlib.sha512(self.prefix + message).digest(), "little") % L
        r_bytes = encode_point(scalar_mult(r, BASE))
        s = (r + self.challenge(r_bytes, message) * self.scalar) % L
        return r_bytes + s.to_bytes(32, "little")


def order_eight_points():
    """The four points of exact order 8, found as L*Q for curve points Q (deterministic)."""
    found, y = [], 2
    while len(found) < 4:
        q = decode_point(y.to_bytes(32, "little"))
        y += 1
        if q is None:
            continue
        t = scalar_mult(L, q)
        if not point_equal(scalar_mult(4, t), IDENTITY) and not any(point_equal(t, f) for f in found):
            found.append(t)
    return sorted(found, key=encode_point)


# ---------------------------------------------------------------- secp256k1 x-only messaging keys (BIP-340)
SECP_P = 2**256 - 2**32 - 977


def x_only_valid(text) -> bool:
    if not isinstance(text, str) or len(text) != 64 or any(c not in "0123456789abcdef" for c in text):
        return False
    x = int(text, 16)
    return x < SECP_P and pow((x**3 + 7) % SECP_P, (SECP_P - 1) // 2, SECP_P) == 1


def messaging_key(label: str) -> str:
    secret = int.from_bytes(hashlib.sha256(f"p2p-offramp TEST-ONLY nostr {label} key v1".encode()).digest(), "big")
    private = ec.derive_private_key(secret % (2**256 - 432420386565659656852420866394968145599) or 1, ec.SECP256K1())
    text = private.public_key().public_numbers().x.to_bytes(32, "big").hex()
    ensure(x_only_valid(text), "derived messaging key must be valid x-only secp256k1")
    return text


def invalid_x_only() -> str:
    x = 1
    while x_only_valid(x.to_bytes(32, "big").hex()):
        x += 1
    return x.to_bytes(32, "big").hex()


# ---------------------------------------------------------------- encodings
B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def b58encode(raw: bytes) -> str:
    if not isinstance(raw, (bytes, bytearray)):
        raise TypeError("b58encode: expected bytes or bytearray")
    if len(raw) > MAX_B58_BYTES:
        raise ValueError(f"b58encode: input exceeds maximum byte length ({MAX_B58_BYTES})")
    n, out = int.from_bytes(raw, "big"), ""
    while n:
        n, r = divmod(n, 58)
        out = B58[r] + out
    return "1" * (len(raw) - len(raw.lstrip(b"\x00"))) + out


def b58decode32(text):
    """Canonical 32-byte base58 or None."""
    if not isinstance(text, str) or not 32 <= len(text) <= 44 or any(c not in B58 for c in text):
        return None
    n = 0
    for c in text:
        n = n * 58 + B58.index(c)
    body = n.to_bytes((n.bit_length() + 7) // 8, "big") if n else b""
    raw = b"\x00" * (len(text) - len(text.lstrip("1"))) + body
    return raw if len(raw) == 32 and b58encode(raw) == text else None


def b58decode64(text):
    """Canonical 64-byte base58 or None."""
    if not isinstance(text, str) or not 64 <= len(text) <= 88 or any(c not in B58 for c in text):
        return None
    n = 0
    for c in text:
        n = n * 58 + B58.index(c)
    byte_len = (n.bit_length() + 7) // 8 if n else 0
    if byte_len > 64:
        return None
    body = n.to_bytes(byte_len, "big") if n else b""
    raw = b"\x00" * (len(text) - len(text.lstrip("1"))) + body
    return raw if len(raw) == 64 and b58encode(raw) == text else None


def _req_key(value, label: str) -> bytes:
    decoded = b58decode32(value)
    if decoded is None:
        raise ValueError(f"g16: invalid 32-byte base58 key for {label}")
    return decoded


def _req_hex32(value, label: str) -> bytes:
    if not isinstance(value, str) or not _HEX_64_RE.fullmatch(value):
        raise ValueError(f"g16: invalid 32-byte hex for {label}")
    return bytes.fromhex(value)


def _req_u64_le(value, label: str, allow_zero: bool) -> bytes:
    if not isinstance(value, str) or not _U64_RE.fullmatch(value):
        raise ValueError(f"g16: invalid canonical u64 for {label}")
    n = int(value)
    if n >= 2**64 or (not allow_zero and n == 0):
        raise ValueError(f"g16: u64 out of range for {label}")
    return n.to_bytes(8, "little")


_G16_FIELD_SET = frozenset({
    "genesisHash", "programId", "orderId", "seller", "buyer", "assetKind", "mint", "tokenProgram",
    "privateAgreementHash", "capabilitiesHash", "sellerNonce", "revision", "amountBaseUnits",
    "acceptBeforeSeconds", "escrowExpirySeconds",
})


def g16(t) -> bytes:
    """G16 Solana raw terms (spec-signed-trade-terms.md section 4)."""
    if not isinstance(t, dict) or set(t.keys()) != _G16_FIELD_SET:
        raise ValueError("g16: expected dict with exact G16 terms keys")
    asset_kind = t["assetKind"]
    if asset_kind not in ("native", "spl"):
        raise ValueError(f"g16: unsupported assetKind {asset_kind!r}")
    seller_bytes = _req_key(t["seller"], "seller")
    buyer_bytes = _req_key(t["buyer"], "buyer")
    if seller_bytes == buyer_bytes:
        raise ValueError("g16: seller and buyer must differ")
    native, zero = asset_kind == "native", b"\x00" * 32
    if native:
        if t["mint"] is not None or t["tokenProgram"] is not None:
            raise ValueError("g16: native terms require null mint and tokenProgram")
        mint_bytes, token_program_bytes = zero, zero
    else:
        mint = t["mint"]
        token_program = t["tokenProgram"]
        # Validate base58 strings before D5 membership checks so unhashable values fail cleanly with ValueError.
        mint_bytes = _req_key(mint, "mint")
        token_program_bytes = _req_key(token_program, "tokenProgram")
        # D5 invariant: original SPL Token program only; refuse Token-2022, wSOL, and zero-key mints.
        if token_program != TOKENKEG:
            raise ValueError(f"g16: D5 refuses non-original SPL tokenProgram {token_program!r}")
        if mint == ZERO_KEY or mint in WRAPPED_SOL_MINTS:
            raise ValueError(f"g16: D5 refuses wSOL or zero mint {mint!r}")
    return (b"p2p-offramp/solana/basic/v1\x00"
            + _req_key(t["genesisHash"], "genesisHash")
            + _req_key(t["programId"], "programId")
            + _req_hex32(t["orderId"], "orderId")
            + seller_bytes
            + buyer_bytes
            + mint_bytes
            + token_program_bytes
            + _req_hex32(t["privateAgreementHash"], "privateAgreementHash")
            + _req_hex32(t["capabilitiesHash"], "capabilitiesHash")
            + _req_hex32(t["sellerNonce"], "sellerNonce")
            + bytes([1])
            + _req_u64_le(t["revision"], "revision", False)
            + bytes([0 if native else 2])
            + _req_u64_le(t["amountBaseUnits"], "amountBaseUnits", False)
            + _req_u64_le(t["acceptBeforeSeconds"], "acceptBeforeSeconds", False)
            + _req_u64_le(t["escrowExpirySeconds"], "escrowExpirySeconds", False)
            + bytes([0]))


SIGNING_DOMAIN = b"\xffsolana offchain"
MAX_MESSAGE = 1232
TERMS_DOMAIN = "p2p-offramp/solana/terms-consent/v1"
ACCEPTANCE_DOMAIN = "p2p-offramp/solana/peer-acceptance/v1"
TERMS_SENTENCE = "Off-chain consent to the escrow terms below. Signing it moves no funds."
ACCEPTANCE_SENTENCE = "Off-chain acceptance binding this wallet to two chat keys. It moves no funds."
TERMS_LINES = [("network", "networkId"), ("deployment", "deploymentId"), ("genesis", "genesisHash"),
               ("program", "programId"), ("seller", "seller"), ("buyer", "buyer"), ("terms-sha256", "termsHash")]
ACCEPTANCE_LINES = [("role", "role"), ("wallet", "wallet"), ("own-messaging-key", "ownMessagingKey"),
                    ("counterparty-messaging-key", "counterpartyMessagingKey"), ("network", "networkId"),
                    ("deployment", "deploymentId"), ("genesis", "genesisHash"), ("program", "programId"),
                    ("terms-sha256", "termsHash"), ("not-after", "notAfterSeconds")]
ACCEPTANCE_FIELDS = ["v", "role", "wallet", "ownMessagingKey", "counterpartyMessagingKey", "networkId",
                     "deploymentId", "genesisHash", "programId", "termsHash", "notAfterSeconds"]
CONSENT_FIELDS = ["v", "networkId", "deploymentId", "genesisHash", "programId", "seller", "buyer", "termsHash"]
_ACCEPTANCE_FIELD_SET = frozenset(ACCEPTANCE_FIELDS)
_CONSENT_FIELD_SET = frozenset(CONSENT_FIELDS)
_CONTEXT_FIELD_SET = frozenset({"role", "ownMessagingKey", "counterpartyMessagingKey",
                                "nowSeconds", "envelopeExpiresAtSeconds"})
_PROOF_FIELD_SET = frozenset({"acceptanceSignatureHex", "statement", "termsSignatureHex"})


def offchain_v1(signers, body: bytes) -> bytes:
    """sRFC #3 version 1: domain, version 1, signer count, signers sorted ascending, body (no length prefix)."""
    ordered = sorted(signers)
    return SIGNING_DOMAIN + bytes([1, len(ordered)]) + b"".join(ordered) + body


def body(domain, sentence, layout, statement) -> bytes:
    return "\n".join([domain, sentence] + [f"{label}: {statement[field]}" for label, field in layout]).encode("ascii")


def terms_message(consent) -> bytes:
    return offchain_v1([b58decode32(consent["seller"]), b58decode32(consent["buyer"])],
                       body(TERMS_DOMAIN, TERMS_SENTENCE, TERMS_LINES, consent))


def acceptance_message(statement) -> bytes:
    return offchain_v1([b58decode32(statement["wallet"])],
                       body(ACCEPTANCE_DOMAIN, ACCEPTANCE_SENTENCE, ACCEPTANCE_LINES, statement))


# ---------------------------------------------------------------- strict validation shared by decoder and verifier
class Refused(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def require(condition, code="INVALID_INPUT"):
    if not condition:
        raise Refused(code)


def registry_id(value):
    require(isinstance(value, str) and _REGISTRY_ID_RE.fullmatch(value) and ".." not in value)
    return value


def u64(value, allow_zero):
    require(isinstance(value, str) and _U64_RE.fullmatch(value) and int(value) < 2**64)
    require(allow_zero or int(value) > 0)
    return int(value)


def hash32(value):
    require(isinstance(value, str) and bool(_HEX_64_RE.fullmatch(value)))
    return value


def solana_key(value):
    require(b58decode32(value) is not None)
    return value


def check_statement(raw):
    """Field order mirrors docs/acceptance.md: exact keys, version, then each value."""
    require(isinstance(raw, dict) and set(raw.keys()) == _ACCEPTANCE_FIELD_SET)
    require(raw["v"] == 1 and type(raw["v"]) is int, "UNSUPPORTED_VERSION")
    require(x_only_valid(raw["ownMessagingKey"]) and x_only_valid(raw["counterpartyMessagingKey"]))
    require(raw["ownMessagingKey"] != raw["counterpartyMessagingKey"])
    u64(raw["notAfterSeconds"], False)
    require(raw["role"] in ("seller", "buyer"))
    solana_key(raw["wallet"])
    registry_id(raw["networkId"])
    registry_id(raw["deploymentId"])
    solana_key(raw["genesisHash"])
    solana_key(raw["programId"])
    hash32(raw["termsHash"])
    return dict(raw)


def check_consent(raw):
    require(isinstance(raw, dict) and set(raw.keys()) == _CONSENT_FIELD_SET)
    require(raw["v"] == 1 and type(raw["v"]) is int, "UNSUPPORTED_VERSION")
    require(raw["seller"] != raw["buyer"])
    for field in ("networkId", "deploymentId"):
        registry_id(raw[field])
    for field in ("genesisHash", "programId", "seller", "buyer"):
        solana_key(raw[field])
    hash32(raw["termsHash"])
    return raw


def decode_offchain(message: bytes):
    require(isinstance(message, (bytes, bytearray)))
    require(len(message) <= MAX_MESSAGE, "LIMIT_EXCEEDED")
    require(len(message) >= 16 + 2 + 32 + 1)
    require(message[:16] == SIGNING_DOMAIN)
    require(message[16] == 1, "UNSUPPORTED_VERSION")
    count = message[17]
    start = 18 + 32 * count
    require(1 <= count <= 2 and start < len(message))
    signers = [message[18 + 32 * i:50 + 32 * i] for i in range(count)]
    require(all(signers[i - 1] < signers[i] for i in range(1, count)))
    content = message[start:]
    require(all(b == 0x0A or 0x20 <= b <= 0x7E for b in content))
    return signers, content.decode("ascii")


def split_lines(text, domain, sentence, count):
    parts = text.split("\n")
    if parts[0] != domain:
        match = _BODY_VER_RE.fullmatch(parts[0])
        raise Refused("UNSUPPORTED_VERSION" if match and match.group(1) == domain[:-1] else "INVALID_INPUT")
    require(len(parts) == count + 2 and parts[1] == sentence)
    return parts[2:]


def line_fields(values, layout):
    out = {}
    for (label, field), line in zip(layout, values):
        require(line.startswith(label + ": "))
        out[field] = line[len(label) + 2:]
    return out


def decode(kind, message: bytes):
    require(kind in ("terms", "acceptance"))
    signers, text = decode_offchain(message)
    if kind == "terms":
        require(len(signers) == 2)
        raw = line_fields(split_lines(text, TERMS_DOMAIN, TERMS_SENTENCE, len(TERMS_LINES)), TERMS_LINES)
        statement = check_consent({"v": 1, **raw})
        require(terms_message(statement) == message)
        return statement
    require(len(signers) == 1)
    raw = line_fields(split_lines(text, ACCEPTANCE_DOMAIN, ACCEPTANCE_SENTENCE, len(ACCEPTANCE_LINES)),
                      ACCEPTANCE_LINES)
    statement = check_statement({"v": 1, **raw})
    require(statement["wallet"] == b58encode(signers[0]))
    require(acceptance_message(statement) == message)
    return statement


def consent_of(trade):
    t = trade.get("terms") if isinstance(trade, dict) else None
    require(isinstance(trade, dict) and isinstance(t, dict))
    return {"v": 1, "networkId": trade.get("networkId"), "deploymentId": trade.get("deploymentId"),
            "genesisHash": t.get("genesisHash"), "programId": t.get("programId"),
            "seller": t.get("seller"), "buyer": t.get("buyer"),
            "termsHash": trade.get("termsHash")}


def _signature_bytes(value) -> bytes:
    require(isinstance(value, str) and bool(_HEX_128_RE.fullmatch(value)))
    return bytes.fromhex(value)


def verify(trade, context, proof):
    """Independent verifier. Returns the derived result or raises Refused(code)."""
    require(isinstance(trade, dict) and isinstance(trade.get("terms"), dict))
    consent = check_consent(consent_of(trade))
    require(isinstance(context, dict) and set(context.keys()) == _CONTEXT_FIELD_SET)
    require(isinstance(proof, dict) and set(proof.keys()) == _PROOF_FIELD_SET)
    require(context["role"] in ("seller", "buyer"))
    require(x_only_valid(context["ownMessagingKey"]) and x_only_valid(context["counterpartyMessagingKey"]))
    require(context["ownMessagingKey"] != context["counterpartyMessagingKey"])
    now, envelope = u64(context["nowSeconds"], True), u64(context["envelopeExpiresAtSeconds"], False)
    accept_before = u64(trade["terms"].get("acceptBeforeSeconds"), False)
    statement = check_statement(proof["statement"])
    signatures = [_signature_bytes(proof["termsSignatureHex"]), _signature_bytes(proof["acceptanceSignatureHex"])]
    require(all(statement[f] == consent[f] for f in ("networkId", "deploymentId", "genesisHash", "programId")),
            "WRONG_CHAIN")
    require(statement["termsHash"] == consent["termsHash"] and statement["role"] == context["role"]
            and statement["wallet"] == consent[context["role"]]
            and statement["ownMessagingKey"] == context["ownMessagingKey"]
            and statement["counterpartyMessagingKey"] == context["counterpartyMessagingKey"], "UNAUTHORIZED")
    deadline = min(int(statement["notAfterSeconds"]), accept_before, envelope)
    require(now < deadline, "EXPIRED")
    wallet = b58decode32(statement["wallet"])
    terms, acceptance = terms_message(consent), acceptance_message(statement)
    require(strict_verify(signatures[0], terms, wallet) and strict_verify(signatures[1], acceptance, wallet),
            "UNAUTHORIZED")
    return {"termsMessageSha256": hashlib.sha256(terms).hexdigest(),
            "acceptanceMessageSha256": hashlib.sha256(acceptance).hexdigest(),
            "effectiveNotAfterSeconds": str(deadline)}


def outcome(work):
    try:
        work()
        return "ok"
    except Refused as refused:
        return refused.code


# ---------------------------------------------------------------- independent replay-ledger model
MAX_ACCEPTANCES, MAX_TOMBSTONES, HORIZON = 64, 64, 604_800


class LedgerModel:
    def __init__(self):
        self.watermark, self.acceptances, self.tombstones = 0, {}, {}

    def _now(self, clock):
        now = max(clock, self.watermark)
        for table in (self.acceptances, self.tombstones):
            for key in [k for k, row in table.items() if row["acceptBefore"] <= now]:
                self.watermark = max(self.watermark, table.pop(key)["acceptBefore"])
        return now

    def admit(self, trade, context, proof, clock):
        now = self._now(clock)
        verify(trade, {**context, "nowSeconds": str(now)}, proof)
        statement, accept_before = proof["statement"], int(trade["terms"]["acceptBeforeSeconds"])
        require(accept_before - now <= HORIZON, "LIMIT_EXCEEDED")
        require(statement["termsHash"] not in self.tombstones, "CONFLICT")
        party = {f: statement[f] for f in ("wallet", "ownMessagingKey", "counterpartyMessagingKey", "notAfterSeconds")}
        domain = {f: statement[f] for f in ("networkId", "deploymentId", "genesisHash", "programId")}
        entry = self.acceptances.get(statement["termsHash"])
        require(entry is None or entry["domain"] == domain, "CONFLICT")
        role, other = statement["role"], "buyer" if statement["role"] == "seller" else "seller"
        if entry and entry[role]:
            require(entry[role] == party, "CONFLICT")
            return "duplicate"
        if entry:
            seller, buyer = (party, entry[other]) if role == "seller" else (entry[other], party)
            require(seller["wallet"] != buyer["wallet"]
                    and seller["ownMessagingKey"] == buyer["counterpartyMessagingKey"]
                    and buyer["ownMessagingKey"] == seller["counterpartyMessagingKey"], "CONFLICT")
        else:
            require(len(self.acceptances) < MAX_ACCEPTANCES, "LIMIT_EXCEEDED")
            entry = {"acceptBefore": accept_before, "domain": domain, "seller": None, "buyer": None}
            self.acceptances[statement["termsHash"]] = entry
        entry[role] = party
        return "recorded"

    def tombstone(self, trade, clock):
        now, accept_before, key = self._now(clock), int(trade["terms"]["acceptBeforeSeconds"]), trade["termsHash"]
        if accept_before <= now:
            self.watermark = max(self.watermark, accept_before)
            return "ok"
        if key in self.tombstones:
            return "ok"
        require(accept_before - now <= HORIZON and len(self.tombstones) < MAX_TOMBSTONES, "LIMIT_EXCEEDED")
        self.acceptances.pop(key, None)
        self.tombstones[key] = {"acceptBefore": accept_before}
        return "ok"

    def status(self, trade, clock):
        self._now(clock)
        entry = self.acceptances.get(trade["termsHash"])
        return {"tombstoned": trade["termsHash"] in self.tombstones,
                "seller": bool(entry and entry["seller"]), "buyer": bool(entry and entry["buyer"])}


# ---------------------------------------------------------------- fixture construction
NOW = 1_793_782_800
NETWORK_ID, DEPLOYMENT_ID = "solana-localnet", "escrow-v1"
GENESIS = b58encode(b"genesis-hash:p2p-offramp:localv1")
OTHER_GENESIS = b58encode(b"genesis-hash:p2p-offramp:otherv1")
PROGRAM = b58encode(b"escrow-program:p2p-offramp:local")
OTHER_PROGRAM = b58encode(b"escrow-program:p2p-offramp:other")
MINT = b58encode(b"mint-6dp-open:p2p-offramp:local1")
TOKENKEG = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
# EIP-712 digests copied from packages/wallet/test/fixtures/peer-acceptance-v1.json (native seller vector):
# the TradeTerms digest ("termsHash") and the PeerAcceptance digest ("digest"). Used only as foreign bytes.
EVM_TRADE_TERMS_DIGEST = "005201bb0d2410a9bf411023a96cfc57009fb52d8c7a69e9f71b511af3ce666a"
EVM_PEER_ACCEPTANCE_DIGEST = "821f6410f427914f12635640ecb3d40879d2411376ea4c9acec05699f4060f5e"


def sha_hex(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def make_terms(kind, seller, buyer, accept_before=NOW + 600, label=None):
    spl = kind == "spl"
    label = label or kind
    return {"genesisHash": GENESIS, "programId": PROGRAM, "orderId": sha_hex(f"peer-acceptance-order-{label}"),
            "seller": seller, "buyer": buyer, "assetKind": kind, "mint": MINT if spl else None,
            "tokenProgram": TOKENKEG if spl else None, "privateAgreementHash": sha_hex("agreement"),
            "capabilitiesHash": hashlib.sha256(b"\x00").hexdigest(), "sellerNonce": sha_hex(f"peer-acceptance-nonce-{label}"),
            "revision": "1", "amountBaseUnits": "25000000" if spl else "500000000",
            "acceptBeforeSeconds": str(accept_before), "escrowExpirySeconds": str(accept_before + 3000)}


def trade_of(terms):
    raw = g16(terms)
    return {"networkId": NETWORK_ID, "deploymentId": DEPLOYMENT_ID, "terms": terms, "g16Hex": raw.hex(),
            "termsHash": hashlib.sha256(raw).hexdigest()}


def shortvec(n):
    out = bytearray()
    while True:
        byte, n = n & 0x7F, n >> 7
        out.append(byte | (0x80 if n else 0))
        if not n:
            return bytes(out)


def legacy_transaction(wallet: bytes, blockhash: bytes, data: bytes, versioned=False) -> bytes:
    """A transaction message a wallet would sign through signTransaction; it embeds the statement text."""
    program = b58decode32(PROGRAM)
    message = (bytes([0x80]) if versioned else b"") + bytes([1, 0, 1]) + shortvec(2) + wallet + program + blockhash
    message += shortvec(1) + bytes([1]) + shortvec(1) + bytes([0]) + shortvec(len(data)) + data
    return message + (shortvec(0) if versioned else b"")


def build():
    seller, buyer, mallory = Wallet("seller"), Wallet("buyer"), Wallet("mallory")
    keys = {"seller": messaging_key("seller"), "buyer": messaging_key("buyer"), "other": messaging_key("other")}
    wallets = {"seller": seller, "buyer": buyer}
    b58 = {name: b58encode(w.public) for name, w in (("seller", seller), ("buyer", buyer), ("mallory", mallory))}
    trades = {"native": trade_of(make_terms("native", b58["seller"], b58["buyer"])),
              "spl": trade_of(make_terms("spl", b58["seller"], b58["buyer"])),
              "far": trade_of(make_terms("native", b58["seller"], b58["buyer"], NOW + HORIZON + 1, "far"))}
    not_after = str(NOW + 300)

    def context(role, now=NOW, envelope=NOW + 3600, own=None, counterparty=None):
        other = "buyer" if role == "seller" else "seller"
        return {"role": role, "ownMessagingKey": own or keys[role], "counterpartyMessagingKey": counterparty or keys[other],
                "nowSeconds": str(now), "envelopeExpiresAtSeconds": str(envelope)}

    def statement(trade_name, role, **changes):
        consent = consent_of(trades[trade_name])
        other = "buyer" if role == "seller" else "seller"
        base = {"v": 1, "role": role, "wallet": consent[role], "ownMessagingKey": keys[role],
                "counterpartyMessagingKey": keys[other], "networkId": consent["networkId"],
                "deploymentId": consent["deploymentId"], "genesisHash": consent["genesisHash"],
                "programId": consent["programId"], "termsHash": consent["termsHash"], "notAfterSeconds": not_after}
        base.update(changes)
        return {field: base[field] for field in ACCEPTANCE_FIELDS}

    def proof(trade_name, stmt, signer, terms_bytes=None, acceptance_bytes=None):
        terms_bytes = terms_message(consent_of(trades[trade_name])) if terms_bytes is None else terms_bytes
        acceptance_bytes = acceptance_message(stmt) if acceptance_bytes is None else acceptance_bytes
        return {"statement": stmt, "termsSignatureHex": signer.sign(terms_bytes).hex(),
                "acceptanceSignatureHex": signer.sign(acceptance_bytes).hex()}

    positive, variants, negative = [], [], []
    for trade_name in ("native", "spl"):
        for role in ("seller", "buyer"):
            stmt = statement(trade_name, role)
            consent = consent_of(trades[trade_name])
            item = {"id": f"{trade_name}-{role}", "trade": trade_name, "context": context(role),
                    "proof": proof(trade_name, stmt, wallets[role]),
                    "termsText": body(TERMS_DOMAIN, TERMS_SENTENCE, TERMS_LINES, consent).decode(),
                    "acceptanceText": body(ACCEPTANCE_DOMAIN, ACCEPTANCE_SENTENCE, ACCEPTANCE_LINES, stmt).decode(),
                    "termsMessageHex": terms_message(consent).hex(), "acceptanceMessageHex": acceptance_message(stmt).hex()}
            item["expect"] = verify(trades[trade_name], item["context"], item["proof"])
            positive.append(item)

    def variant(ident, trade_name, role, ctx, stmt):
        item = {"id": ident, "trade": trade_name, "context": ctx, "proof": proof(trade_name, stmt, wallets[role])}
        item["expect"] = verify(trades[trade_name], ctx, item["proof"])
        variants.append(item)

    variant("native-seller-renewed", "native", "seller", context("seller"),
            statement("native", "seller", notAfterSeconds=str(NOW + 400)))
    variant("native-buyer-foreign-counterparty", "native", "buyer", context("buyer", counterparty=keys["other"]),
            statement("native", "buyer", counterpartyMessagingKey=keys["other"]))
    variant("native-seller-last-second", "native", "seller", context("seller", now=NOW + 299),
            statement("native", "seller"))
    variant("far-seller", "far", "seller", context("seller"), statement("far", "seller"))

    base = positive[0]
    seller_stmt = base["proof"]["statement"]
    accept_body = body(ACCEPTANCE_DOMAIN, ACCEPTANCE_SENTENCE, ACCEPTANCE_LINES, seller_stmt)
    accept_bytes = bytes.fromhex(base["acceptanceMessageHex"])

    def neg(ident, description, expect, ctx=None, proof_value=None, trade="native", signed=None, **extra):
        item = {"id": ident, "description": description, "trade": trade, "context": ctx or context("seller"),
                "proof": base["proof"] if proof_value is None else proof_value, **extra}
        if signed is not None:
            slots = [slot for slot in ("terms", "acceptance")
                     if item["proof"][slot + "SignatureHex"] == seller.sign(signed).hex()]
            ensure(len(slots) == 1, ident)
            item["signedMessageHex"], item["signedBy"], item["signedSlot"] = signed.hex(), "seller", slots[0]
        actual = outcome(lambda: verify(trades[trade], item["context"], item["proof"]))
        ensure(actual == expect, (ident, actual, expect))
        item["expect"] = expect
        negative.append(item)

    def with_acceptance_over(message):
        return {**base["proof"], "acceptanceSignatureHex": seller.sign(message).hex()}

    def with_terms_over(message):
        return {**base["proof"], "termsSignatureHex": seller.sign(message).hex()}

    def flip(hex_text, index):
        raw = bytearray(bytes.fromhex(hex_text))
        raw[index] ^= 1
        return raw.hex()

    v2 = offchain_v1([seller.public], accept_body.replace(ACCEPTANCE_DOMAIN.encode(), ACCEPTANCE_DOMAIN[:-1].encode() + b"2"))
    neg("acceptance-signed-v2-domain", "Wallet signed the statement under a v2 body domain.", "UNAUTHORIZED",
        proof_value=with_acceptance_over(v2), signed=v2)
    neg("acceptance-slot-holds-terms-signature", "The terms signature is reused as the acceptance.", "UNAUTHORIZED",
        proof_value={**base["proof"], "acceptanceSignatureHex": base["proof"]["termsSignatureHex"]})
    neg("swapped-signatures", "Terms and acceptance signatures are swapped.", "UNAUTHORIZED",
        proof_value={**base["proof"], "termsSignatureHex": base["proof"]["acceptanceSignatureHex"],
                     "acceptanceSignatureHex": base["proof"]["termsSignatureHex"]})
    for field, other, label in (("genesisHash", OTHER_GENESIS, "cluster"), ("programId", OTHER_PROGRAM, "program"),
                                ("deploymentId", "escrow-v2", "deployment"), ("networkId", "solana-localnet-2", "network")):
        foreign = statement("native", "seller", **{field: other})
        signed = acceptance_message(foreign)
        neg(f"wrong-{label}-signed", f"Wallet signed for another {label}; the local {label} is presented.",
            "UNAUTHORIZED", proof_value=with_acceptance_over(signed), signed=signed)
        neg(f"wrong-{label}-claimed", f"The statement names another {label} and is signed for it.", "WRONG_CHAIN",
            proof_value={**base["proof"], "statement": foreign, "acceptanceSignatureHex": seller.sign(signed).hex()})
        foreign_consent = {**consent_of(trades["native"]), field: other}
        signed_terms = terms_message(foreign_consent)
        neg(f"terms-signed-other-{label}", f"Terms consent signed for another {label}.", "UNAUTHORIZED",
            proof_value=with_terms_over(signed_terms), signed=signed_terms)
    neg("flipped-bit-acceptance-r", "One bit flipped in the acceptance signature R.", "UNAUTHORIZED",
        proof_value={**base["proof"], "acceptanceSignatureHex": flip(base["proof"]["acceptanceSignatureHex"], 0)})
    neg("flipped-bit-acceptance-s", "One bit flipped in the acceptance signature S.", "UNAUTHORIZED",
        proof_value={**base["proof"], "acceptanceSignatureHex": flip(base["proof"]["acceptanceSignatureHex"], 40)})
    neg("flipped-bit-terms-signature", "One bit flipped in the terms signature.", "UNAUTHORIZED",
        proof_value={**base["proof"], "termsSignatureHex": flip(base["proof"]["termsSignatureHex"], 63)})
    flipped = bytes.fromhex(flip(accept_bytes.hex(), len(accept_bytes) - 1))
    neg("flipped-bit-signed-message", "Wallet signed the statement with one bit flipped.", "UNAUTHORIZED",
        proof_value=with_acceptance_over(flipped), signed=flipped)
    neg("wrong-role-context", "A seller acceptance offered where a buyer acceptance is expected.", "UNAUTHORIZED",
        ctx=context("buyer", own=keys["seller"], counterparty=keys["buyer"]))
    swapped_role = statement("native", "buyer", wallet=b58["seller"], ownMessagingKey=keys["seller"],
                             counterpartyMessagingKey=keys["buyer"])
    neg("role-swapped-statement", "The seller wallet signs a statement claiming the buyer role.", "UNAUTHORIZED",
        ctx=context("buyer", own=keys["seller"], counterparty=keys["buyer"]),
        proof_value=proof("native", swapped_role, seller))
    # Only the role field differs: the wallet, both messaging keys and the signatures all match the seller context.
    neg("role-field-only-mismatch", "The seller wallet signs its own statement with role buyer for a seller context.",
        "UNAUTHORIZED", proof_value=proof("native", {**statement("native", "seller"), "role": "buyer"}, seller))
    neg("wrong-signer-mallory", "A third wallet signs the seller's statement.", "UNAUTHORIZED",
        proof_value=proof("native", seller_stmt, mallory))
    neg("wrong-signer-buyer", "The buyer wallet signs the seller's statement.", "UNAUTHORIZED",
        proof_value=proof("native", seller_stmt, buyer))
    neg("foreign-wallet-statement", "The statement names a wallet that is not the seller in the terms.",
        "UNAUTHORIZED", proof_value=proof("native", statement("native", "seller", wallet=b58["mallory"]), mallory))
    neg("other-trade-terms-hash", "A valid spl acceptance replayed against the native trade.", "UNAUTHORIZED",
        proof_value=positive[2]["proof"])
    # Only the terms hash differs: the terms signature is the genuine one for this trade.
    other_hash = consent_of(trades["spl"])["termsHash"]
    neg("terms-hash-field-only-mismatch", "The seller signs its statement for another trade's terms hash.",
        "UNAUTHORIZED", proof_value=proof("native", statement("native", "seller", termsHash=other_hash), seller))
    neg("expired-not-after", "Local time equals notAfterSeconds.", "EXPIRED", ctx=context("seller", now=NOW + 300))
    late = statement("native", "seller", notAfterSeconds=str(NOW + 900))
    neg("expired-accept-before", "notAfter is later, but local time equals acceptBeforeSeconds.", "EXPIRED",
        ctx=context("seller", now=NOW + 600), proof_value=proof("native", late, seller))
    neg("expired-envelope", "Local time equals the envelope expiry.", "EXPIRED",
        ctx=context("seller", now=NOW + 100, envelope=NOW + 100))
    neg("wrong-own-messaging-key", "The session's sender key differs from the signed own key.", "UNAUTHORIZED",
        ctx=context("seller", own=keys["other"]))
    # Only the counterparty key differs: the signed statement names a third key, the session expects the buyer's.
    neg("wrong-counterparty-messaging-key", "The signed counterparty key differs from the session's counterparty key.",
        "UNAUTHORIZED",
        proof_value=proof("native", statement("native", "seller", counterpartyMessagingKey=keys["other"]), seller))
    neg("swapped-messaging-keys", "Own and counterparty keys are swapped in the session.", "UNAUTHORIZED",
        ctx=context("seller", own=keys["buyer"], counterparty=keys["seller"]))
    neg("invalid-messaging-key", "The statement's own key is not an x-only secp256k1 point.", "INVALID_INPUT",
        proof_value={**base["proof"], "statement": {**seller_stmt, "ownMessagingKey": invalid_x_only()}})
    neg("same-messaging-keys", "Own and counterparty keys are equal.", "INVALID_INPUT",
        proof_value={**base["proof"], "statement": {**seller_stmt, "counterpartyMessagingKey": keys["seller"]}})
    neg("unknown-statement-version", "Statement version 2.", "UNSUPPORTED_VERSION",
        proof_value={**base["proof"], "statement": {**seller_stmt, "v": 2}})
    for name, digest in (("evm-peer-acceptance-digest", EVM_PEER_ACCEPTANCE_DIGEST),
                         ("evm-trade-terms-digest", EVM_TRADE_TERMS_DIGEST)):
        raw = bytes.fromhex(digest)
        neg(name, "The Solana wallet signed a 32-byte EIP-712 digest.", "UNAUTHORIZED",
            proof_value=with_acceptance_over(raw) if "peer" in name else with_terms_over(raw), signed=raw)
    blockhash = bytes.fromhex(seller_stmt["termsHash"])
    for name, versioned in (("legacy-transaction-message", False), ("v0-transaction-message", True)):
        tx = legacy_transaction(seller.public, blockhash, accept_body, versioned)
        neg(name, "The wallet signed a transaction message embedding the statement text.", "UNAUTHORIZED",
            proof_value=with_acceptance_over(tx), signed=tx)
    neg("raw-body-without-preamble", "signMessage over the statement text without the off-chain preamble.",
        "UNAUTHORIZED", proof_value=with_acceptance_over(accept_body), signed=accept_body)
    raw_g16 = bytes.fromhex(trades["native"]["g16Hex"])
    neg("raw-g16-terms-signature", "Terms signature over the raw G16 bytes instead of the terms consent.",
        "UNAUTHORIZED", proof_value=with_terms_over(raw_g16), signed=raw_g16)
    short_v0 = SIGNING_DOMAIN + bytes([0, 1]) + len(accept_body).to_bytes(2, "little") + accept_body
    neg("offchain-v0-agave-cli", "Agave CLI layout: domain, version 0, format 1, u16 length, body.", "UNAUTHORIZED",
        proof_value=with_acceptance_over(short_v0), signed=short_v0)
    long_v0 = (SIGNING_DOMAIN + bytes([0]) + b58decode32(PROGRAM) + bytes([1, 1]) + seller.public
               + len(accept_body).to_bytes(2, "little") + accept_body)
    neg("offchain-v0-application-domain", "Version 0 with application domain = program id and one signer.",
        "UNAUTHORIZED", proof_value=with_acceptance_over(long_v0), signed=long_v0)
    signature = bytes.fromhex(base["proof"]["acceptanceSignatureHex"])
    high_s = signature[:32] + (int.from_bytes(signature[32:], "little") + L).to_bytes(32, "little")
    neg("non-canonical-s", "S + L: the same equation with a non-canonical scalar.", "UNAUTHORIZED",
        proof_value={**base["proof"], "acceptanceSignatureHex": high_s.hex()})
    neg("bare-terms-signature", "Only a terms signature: no statement and no acceptance signature.", "INVALID_INPUT",
        proof_value={"termsSignatureHex": base["proof"]["termsSignatureHex"]})
    neg("short-acceptance-signature", "A 63-byte acceptance signature.", "INVALID_INPUT",
        proof_value={**base["proof"], "acceptanceSignatureHex": base["proof"]["acceptanceSignatureHex"][:126]})

    # Mixed-order wallet key: valid under the cofactored equation, refused by the strict policy.
    for torsion in order_eight_points():
        torsioned = TorsionWallet(seller, torsion)
        trades["torsion"] = trade_of(make_terms("native", b58encode(torsioned.public), b58["buyer"], label="torsion"))
        stmt = statement("torsion", "seller")
        messages = [terms_message(consent_of(trades["torsion"])), acceptance_message(stmt)]
        sigs = [torsioned.sign(m) for m in messages]
        if all(cofactored_verify(s, m, torsioned.public) and not strict_verify(s, m, torsioned.public)
               and torsioned.challenge(s[:32], m) % 8 for s, m in zip(sigs, messages)):
            break
    else:
        raise SystemExit("no order-8 point gives a cofactored-only signature")
    neg("mixed-order-wallet-key", "Wallet key aB + T (T of order 8): cofactored-valid, cofactorless-invalid.",
        "UNAUTHORIZED", trade="torsion", proof_value={"statement": stmt, "termsSignatureHex": sigs[0].hex(),
                                                       "acceptanceSignatureHex": sigs[1].hex()},
        cofactoredValid=True, torsionPointHex=encode_point(torsion).hex(), scalarSource="seller seed (RFC 8032 clamp)")

    # A real key with a mixed-order R = rB + T: the cofactored equation holds, the cofactorless one does not.
    torsion = order_eight_points()[0]
    r = int.from_bytes(hashlib.sha512(seller.prefix + accept_bytes).digest(), "little") % L
    r_bytes = encode_point(point_add(scalar_mult(r, BASE), torsion))
    k = int.from_bytes(hashlib.sha512(r_bytes + seller.public + accept_bytes).digest(), "little") % L
    mixed_r = r_bytes + ((r + k * seller.scalar) % L).to_bytes(32, "little")
    ensure(cofactored_verify(mixed_r, accept_bytes, seller.public)
           and not strict_verify(mixed_r, accept_bytes, seller.public), "mixed-order-r invariant")
    neg("mixed-order-r", "The seller's own key signs with R = rB + T: cofactored-valid, cofactorless-invalid.",
        "UNAUTHORIZED", proof_value={**base["proof"], "acceptanceSignatureHex": mixed_r.hex()}, cofactoredValid=True)

    # The seller's own key with R = identity and S = k * a: the cofactored and cofactorless equations hold and OpenSSL
    # accepts it, so only the rule that R is not of small order refuses it.
    r_identity = encode_point(IDENTITY)
    k = int.from_bytes(hashlib.sha512(r_identity + seller.public + accept_bytes).digest(), "little") % L
    identity_r = r_identity + ((k * seller.scalar) % L).to_bytes(32, "little")
    Ed25519PublicKey.from_public_bytes(seller.public).verify(identity_r, accept_bytes)  # raises if OpenSSL refuses
    ensure(cofactored_verify(identity_r, accept_bytes, seller.public), "identity-r cofactored invariant")
    ensure(not strict_verify(identity_r, accept_bytes, seller.public), "identity-r strict refusal invariant")
    neg("identity-r", "The seller's own key signs with R = identity: every equation holds and OpenSSL accepts it; only "
        "the small-order R rule refuses it.", "UNAUTHORIZED",
        proof_value={**base["proof"], "acceptanceSignatureHex": identity_r.hex()},
        cofactoredValid=True, opensslValid=True)

    # Same kind of key, ground until k = 0 mod 8 for both messages: every equation holds (OpenSSL accepts too), and
    # only the prime-order-subgroup rule refuses it. Deterministic: the first matching label and notAfter are used.
    torsioned = TorsionWallet(seller, order_eight_points()[0])
    openssl = Ed25519PublicKey.from_public_bytes(torsioned.public)

    def zero_mod_8(message):
        signature = torsioned.sign(message)
        return signature if torsioned.challenge(signature[:32], message) % 8 == 0 else None

    for attempt in range(4096):
        trades["torsion-k0"] = trade_of(make_terms("native", b58encode(torsioned.public), b58["buyer"],
                                                   label=f"torsion-k0-{attempt}"))
        terms_signature = zero_mod_8(terms_message(consent_of(trades["torsion-k0"])))
        if terms_signature:
            break
    else:
        raise RuntimeError("torsion-k0 terms signature search exhausted")
    for offset in range(4096):
        stmt = statement("torsion-k0", "seller", notAfterSeconds=str(NOW + 300 + offset))
        acceptance_signature = zero_mod_8(acceptance_message(stmt))
        if acceptance_signature:
            break
    else:
        raise RuntimeError("torsion-k0 acceptance signature search exhausted")
    for signature, message in ((terms_signature, terms_message(consent_of(trades["torsion-k0"]))),
                               (acceptance_signature, acceptance_message(stmt))):
        openssl.verify(signature, message)  # raises if OpenSSL refuses
        ensure(cofactored_verify(signature, message, torsioned.public), "torsion-k0 cofactored invariant")
        ensure(not strict_verify(signature, message, torsioned.public), "torsion-k0 strict refusal invariant")
    neg("mixed-order-wallet-key-all-equations-hold", "Key aB + T with k = 0 mod 8: cofactored, cofactorless and "
        "OpenSSL verification all pass; only the prime-order key rule refuses it.", "UNAUTHORIZED", trade="torsion-k0",
        proof_value={"statement": stmt, "termsSignatureHex": terms_signature.hex(),
                     "acceptanceSignatureHex": acceptance_signature.hex()},
        cofactoredValid=True, opensslValid=True)

    decoding = build_decoding(positive, seller, buyer, mallory, keys)
    ledger = build_ledger(trades, positive, variants)
    return {
        "format": FORMAT,
        "generator": {"file": "contracts/solana/vectors/acceptance.py", "python": "3.12",
                      "cryptography": "50.0.0 (scripts/tests/requirements-crypto.txt)",
                      "independentOf": "packages/chain-solana/src (written from docs/acceptance.md)"},
        "warning": "TEST-ONLY synthetic keys derived from public labels. Never use them for funds.",
        "constants": {"nowSeconds": str(NOW), "networkId": NETWORK_ID, "deploymentId": DEPLOYMENT_ID,
                      "genesisHash": GENESIS, "programId": PROGRAM, "otherGenesisHash": OTHER_GENESIS,
                      "otherProgramId": OTHER_PROGRAM, "mint": MINT, "maxTermsHorizonSeconds": str(HORIZON)},
        "wallets": {name: {"seedHex": w.seed.hex(), "publicKey": b58encode(w.public)}
                    for name, w in (("seller", seller), ("buyer", buyer), ("mallory", mallory))},
        "messagingKeys": keys,
        "trades": trades,
        "positive": positive,
        "variants": variants,
        "negative": negative,
        "decoding": decoding,
        "ledger": ledger,
    }


def build_decoding(positive, seller, buyer, mallory, keys):
    vectors = []
    accept = bytes.fromhex(positive[0]["acceptanceMessageHex"])
    terms = bytes.fromhex(positive[0]["termsMessageHex"])
    stmt = positive[0]["proof"]["statement"]

    def add(ident, kind, message, expect):
        actual = outcome(lambda: decode(kind, message))
        ensure(actual == expect, (ident, actual, expect))
        item = {"id": ident, "kind": kind, "messageHex": message.hex(), "expect": expect}
        if expect == "ok":
            item["decoded"] = decode(kind, message)
        vectors.append(item)

    def accept_text(**changes):
        lines = [f"{label}: {changes.get(field, stmt[field])}" for label, field in ACCEPTANCE_LINES]
        return "\n".join([ACCEPTANCE_DOMAIN, ACCEPTANCE_SENTENCE] + lines).encode()

    def replaced(old: bytes, new: bytes, message=accept):
        ensure(message.count(old) == 1, old)
        return message.replace(old, new)

    add("acceptance-ok", "acceptance", accept, "ok")
    add("terms-ok", "terms", terms, "ok")
    add("version-0", "acceptance", accept[:16] + b"\x00" + accept[17:], "UNSUPPORTED_VERSION")
    add("version-2", "acceptance", accept[:16] + b"\x02" + accept[17:], "UNSUPPORTED_VERSION")
    add("bad-signing-domain", "acceptance", b"\xfe" + accept[1:], "INVALID_INPUT")
    add("zero-signers", "acceptance", accept[:17] + b"\x00" + accept[50:], "INVALID_INPUT")
    three = sorted([seller.public, buyer.public, mallory.public])
    add("three-signers", "acceptance", offchain_v1(three, accept[50:]), "INVALID_INPUT")
    signers = sorted([seller.public, buyer.public])
    add("unsorted-signers", "terms", terms[:18] + signers[1] + signers[0] + terms[82:], "INVALID_INPUT")
    add("duplicate-signers", "terms", terms[:18] + signers[0] + signers[0] + terms[82:], "INVALID_INPUT")
    add("terms-as-acceptance", "acceptance", terms, "INVALID_INPUT")
    add("acceptance-as-terms", "terms", accept, "INVALID_INPUT")
    add("trailing-lf", "acceptance", accept + b"\n", "INVALID_INPUT")
    add("trailing-letter", "acceptance", accept + b"x", "INVALID_INPUT")
    # Version 1 has no length prefix: an appended digit is a different, well-formed statement (notAfter * 10).
    add("trailing-digit-is-another-statement", "acceptance", accept + b"0", "ok")
    add("crlf", "acceptance", replaced(b"\nrole", b"\r\nrole"), "INVALID_INPUT")
    add("nul-byte", "acceptance", replaced(b"\nrole", b"\x00role"), "INVALID_INPUT")
    add("non-ascii", "acceptance", replaced(b"It moves", "It möves".encode()), "INVALID_INPUT")
    add("oversize", "acceptance", accept + b"x" * (MAX_MESSAGE + 1 - len(accept)), "LIMIT_EXCEEDED")
    add("truncated-preamble", "acceptance", accept[:50], "INVALID_INPUT")
    add("body-version-2", "acceptance", replaced(b"acceptance/v1\n", b"acceptance/v2\n"), "UNSUPPORTED_VERSION")
    add("body-version-01", "acceptance", replaced(b"acceptance/v1\n", b"acceptance/v01\n"), "INVALID_INPUT")
    add("wallet-not-signer", "acceptance", offchain_v1([mallory.public], accept[50:]), "INVALID_INPUT")
    add("uppercase-hex", "acceptance", offchain_v1([seller.public], accept_text(termsHash=stmt["termsHash"].upper())),
        "INVALID_INPUT")
    add("non-canonical-base58", "acceptance", offchain_v1([seller.public], accept_text(wallet="1" + stmt["wallet"])),
        "INVALID_INPUT")
    for ident, value in (("leading-zero-not-after", "0" + stmt["notAfterSeconds"]), ("zero-not-after", "0"),
                         ("u64-overflow-not-after", str(2**64))):
        add(ident, "acceptance", offchain_v1([seller.public], accept_text(notAfterSeconds=value)), "INVALID_INPUT")
    add("unknown-role", "acceptance", offchain_v1([seller.public], accept_text(role="arbiter")), "INVALID_INPUT")
    add("double-space", "acceptance", replaced(b"role: seller", b"role:  seller"), "INVALID_INPUT")
    reordered = accept[:50] + "\n".join([ACCEPTANCE_DOMAIN, ACCEPTANCE_SENTENCE] + [
        f"{label}: {stmt[field]}" for label, field in [ACCEPTANCE_LINES[1], ACCEPTANCE_LINES[0]] + ACCEPTANCE_LINES[2:]
    ]).encode()
    add("reordered-lines", "acceptance", reordered, "INVALID_INPUT")
    add("wrong-sentence", "acceptance", replaced(b"It moves no funds.", b"It moves funds."), "INVALID_INPUT")
    add("invalid-messaging-key", "acceptance",
        offchain_v1([seller.public], accept_text(ownMessagingKey=invalid_x_only())), "INVALID_INPUT")
    add("same-messaging-keys", "acceptance",
        offchain_v1([seller.public], accept_text(counterpartyMessagingKey=keys["seller"])), "INVALID_INPUT")
    return vectors


def build_ledger(trades, positive, variants):
    proofs = {item["id"]: item for item in positive + variants}
    scenarios = [
        ("duplicate-is-idempotent", [("admit", "native-seller", NOW, "recorded"), ("admit", "native-seller", NOW + 1, "duplicate")]),
        ("conflicting-expiry", [("admit", "native-seller", NOW, "recorded"), ("admit", "native-seller-renewed", NOW, "CONFLICT")]),
        ("non-reciprocal-keys", [("admit", "native-seller", NOW, "recorded"),
                                 ("admit", "native-buyer-foreign-counterparty", NOW, "CONFLICT")]),
        ("both-roles", [("admit", "native-seller", NOW, "recorded"), ("admit", "native-buyer", NOW, "recorded"),
                        ("status", "native", NOW, {"tombstoned": False, "seller": True, "buyer": True})]),
        ("tombstone-before-acceptance", [("tombstone", "native", NOW, "ok"), ("admit", "native-seller", NOW, "CONFLICT"),
                                         ("tombstone", "native", NOW, "ok")]),
        ("tombstone-after-acceptance", [("admit", "native-seller", NOW, "recorded"), ("tombstone", "native", NOW, "ok"),
                                        ("admit", "native-seller", NOW, "CONFLICT"), ("admit", "native-buyer", NOW, "CONFLICT"),
                                        ("admit", "spl-seller", NOW, "recorded"),
                                        ("status", "native", NOW, {"tombstoned": True, "seller": False, "buyer": False})]),
        ("eviction-watermark", [("admit", "native-seller", NOW, "recorded"), ("status", "native", NOW + 600,
                                {"tombstoned": False, "seller": False, "buyer": False}),
                                ("admit", "native-seller", NOW, "EXPIRED")]),
        ("expired-tombstone-raises-watermark", [("tombstone", "native", NOW + 600, "ok"),
                                                ("admit", "native-seller", NOW, "EXPIRED")]),
        ("horizon", [("admit", "far-seller", NOW, "LIMIT_EXCEEDED"), ("tombstone", "far", NOW, "LIMIT_EXCEEDED"),
                     ("admit", "far-seller", NOW + 2, "recorded")]),
        ("last-second-then-expired", [("admit", "native-seller-last-second", NOW + 299, "recorded"),
                                      ("admit", "native-seller", NOW + 300, "EXPIRED")]),
    ]
    out = []
    for ident, steps in scenarios:
        rendered = [{"op": op, ("vector" if op == "admit" else "trade"): ref, "clockSeconds": str(clock), "expect": expect}
                    for op, ref, clock, expect in steps]
        replay(rendered, trades, proofs)
        out.append({"id": ident, "steps": rendered})
    return out


def replay(model_steps, trades, proofs):
    """Runs one scenario on a fresh model and verifies every expected result."""
    model = LedgerModel()
    for step in model_steps:
        clock = int(step["clockSeconds"])
        try:
            if step["op"] == "admit":
                item = proofs[step["vector"]]
                ctx = {k: v for k, v in item["context"].items() if k != "nowSeconds"}
                actual = model.admit(trades[item["trade"]], ctx, item["proof"], clock)
            elif step["op"] == "tombstone":
                actual = model.tombstone(trades[step["trade"]], clock)
            else:
                actual = model.status(trades[step["trade"]], clock)
        except Refused as refused:
            actual = refused.code
        ensure(actual == step["expect"], (step, actual))


def render(data) -> str:
    return json.dumps(data, indent=2, ensure_ascii=True) + "\n"


def check_versions():
    if sys.version_info[:2] != (3, 12) or cryptography.__version__ != "50.0.0":
        raise SystemExit("write the fixture with the pinned oracle: CPython 3.12 and cryptography 50.0.0")


# ---------------------------------------------------------------- safe no-follow file I/O and CLI validation
def _normalize_tmp_alias(abs_path: str) -> str:
    raw_tmp = os.path.abspath(tempfile.gettempdir())
    if abs_path == raw_tmp or abs_path.startswith(raw_tmp + os.sep):
        try:
            real_tmp = os.path.realpath(raw_tmp)
            return real_tmp + abs_path[len(raw_tmp):]
        except OSError:
            return abs_path
    return abs_path


def _split_safe_file_path(path) -> tuple[str, str]:
    raw = os.fspath(path)
    if not isinstance(raw, str) or not raw or "\x00" in raw:
        raise ValueError("invalid file path")
    if (raw.endswith("/") or raw.endswith(os.sep) or raw in (".", "..")
            or raw.endswith("/.") or raw.endswith("/..")
            or raw.endswith(f"{os.sep}.") or raw.endswith(f"{os.sep}..")):
        raise ValueError("file path must name a file, not a directory")
    parent_raw, name = os.path.split(raw)
    if not name or name in (".", ".."):
        raise ValueError("invalid target file name")
    return parent_raw or ".", name


def _assert_no_symlink_existing_dir(dir_path) -> str:
    raw = os.fspath(dir_path)
    if not isinstance(raw, str) or not raw or "\x00" in raw:
        raise ValueError("invalid directory path")
    normalized = _normalize_tmp_alias(os.path.abspath(raw))
    info = os.lstat(normalized)
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
        raise OSError(f"parent directory must not be a symlink: {normalized}")
    if os.path.realpath(normalized) != normalized:
        raise OSError(f"ancestor directory must not be a symlink: {normalized}")
    return normalized


def _read_regular_utf8_nofollow(path, max_bytes: int = MAX_FIXTURE_BYTES) -> str:
    if type(max_bytes) is not int or max_bytes <= 0:
        raise ValueError("invalid max_bytes")
    parent_raw, name = _split_safe_file_path(path)
    parent = _assert_no_symlink_existing_dir(parent_raw)
    dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    dir_fd = os.open(parent, dir_flags)
    fd = None
    try:
        initial = os.lstat(name, dir_fd=dir_fd)
        if stat.S_ISLNK(initial.st_mode) or not stat.S_ISREG(initial.st_mode):
            raise OSError(f"path must be a regular file (no symlinks or FIFOs): {os.fspath(path)}")
        if initial.st_size > max_bytes:
            raise ValueError(f"file exceeds maximum size of {max_bytes} bytes: {os.fspath(path)}")
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        fd = os.open(name, flags, dir_fd=dir_fd)
        opened = os.fstat(fd)
        if (not stat.S_ISREG(opened.st_mode) or opened.st_dev != initial.st_dev
                or opened.st_ino != initial.st_ino or opened.st_size != initial.st_size):
            raise OSError(f"file changed during open: {os.fspath(path)}")
        chunks = []
        total = 0
        limit = max_bytes + 1
        while total < limit:
            chunk = os.read(fd, min(65536, limit - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        after = os.fstat(fd)
        if (total > max_bytes or total != initial.st_size
                or after.st_dev != initial.st_dev or after.st_ino != initial.st_ino
                or after.st_size != initial.st_size):
            raise OSError(f"file changed during read: {os.fspath(path)}")
        return b"".join(chunks).decode("utf-8")
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        os.close(dir_fd)


def _write_atomic_text_nofollow(path, text: str, mode: int = 0o644) -> None:
    if not isinstance(text, str):
        raise TypeError("content must be a str")
    parent_raw, name = _split_safe_file_path(path)
    parent = _assert_no_symlink_existing_dir(parent_raw)
    dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    dir_fd = os.open(parent, dir_flags)
    tmp_name = f".{name}.tmp-{os.getpid()}-{secrets.token_hex(6)}"
    fd = None
    created = False
    try:
        try:
            existing = os.lstat(name, dir_fd=dir_fd)
        except FileNotFoundError:
            existing = None
        if existing is not None and (stat.S_ISLNK(existing.st_mode) or not stat.S_ISREG(existing.st_mode)):
            raise OSError(f"target must not be a symlink or non-regular file: {os.fspath(path)}")
        payload = text.encode("utf-8")
        write_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(tmp_name, write_flags, mode, dir_fd=dir_fd)
        created = True
        view = memoryview(payload)
        written = 0
        while written < len(payload):
            n = os.write(fd, view[written:])
            if n <= 0:
                raise OSError("short write")
            written += n
        os.fsync(fd)
        close_fd = fd
        fd = None
        os.close(close_fd)
        os.replace(tmp_name, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        created = False
        try:
            os.fsync(dir_fd)
        except OSError:
            pass
    except BaseException:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        if created:
            try:
                os.unlink(tmp_name, dir_fd=dir_fd)
            except OSError:
                pass
        raise
    finally:
        os.close(dir_fd)


def _is_non_sticky_world_writable(mode: int) -> bool:
    return (mode & 0o002) != 0 and (mode & 0o1000) == 0


def _split_abs_parts(abs_path: str):
    p = pathlib.PurePath(os.path.normpath(abs_path))
    if not p.is_absolute():
        raise ValueError("CLI path must be absolute")
    return p.anchor, list(p.parts[1:])


def _validate_cli_executable(cli: str) -> str:
    if not isinstance(cli, str) or not cli or "\x00" in cli or not os.path.isabs(cli):
        raise ValueError("CLI path must be a non-empty absolute path")
    current, remaining = _split_abs_parts(cli)
    root_info = os.lstat(current)
    if not stat.S_ISDIR(root_info.st_mode) or _is_non_sticky_world_writable(root_info.st_mode):
        raise OSError("unsafe root directory")
    hops = 0
    while remaining:
        part = remaining.pop(0)
        parent_info = os.lstat(current)
        if not stat.S_ISDIR(parent_info.st_mode) or _is_non_sticky_world_writable(parent_info.st_mode):
            raise OSError(f"unsafe directory along CLI path: {current}")
        nxt = os.path.join(current, part)
        info = os.lstat(nxt)
        if stat.S_ISLNK(info.st_mode):
            if (parent_info.st_mode & 0o002) != 0:
                raise OSError(f"symlink inside world-writable directory refused: {nxt}")
            hops += 1
            if hops > MAX_SYMLINK_HOPS:
                raise OSError("too many symlink hops in CLI path")
            target = os.readlink(nxt)
            target_abs = target if os.path.isabs(target) else os.path.join(current, target)
            current, next_parts = _split_abs_parts(target_abs)
            remaining = next_parts + remaining
            continue
        if remaining:
            if not stat.S_ISDIR(info.st_mode) or _is_non_sticky_world_writable(info.st_mode):
                raise OSError(f"unsafe directory along CLI path: {nxt}")
            current = nxt
            continue
        if (parent_info.st_mode & 0o002) != 0:
            raise OSError(f"CLI parent directory must not be world-writable: {current}")
        if not stat.S_ISREG(info.st_mode) or (info.st_mode & 0o002) != 0:
            raise OSError(f"CLI target must be a non-world-writable regular file: {nxt}")
        if not os.access(nxt, os.X_OK):
            raise OSError(f"CLI target is not executable: {nxt}")
        return nxt
    raise ValueError("CLI path cannot be a directory")


def agave_cross_check(cli: str) -> int:
    """Optional, manual: the Agave CLI signs the statement text in its version-0 layout; the signature must equal
    the frozen `offchain-v0-agave-cli` negative, which the verifiers here refuse."""
    safe_cli = _validate_cli_executable(cli)
    data = json.loads(_read_regular_utf8_nofollow(FIXTURE))
    seller = Wallet("seller")
    item = next(n for n in data["negative"] if n["id"] == "offchain-v0-agave-cli")
    with tempfile.TemporaryDirectory(prefix="p2p-agave-offchain-") as directory:
        keypair = pathlib.Path(directory).resolve() / "test-only-seller.json"
        _write_atomic_text_nofollow(keypair, json.dumps(list(seller.seed + seller.public)), mode=0o600)
        text = data["positive"][0]["acceptanceText"]
        signed = subprocess.run([safe_cli, "sign-offchain-message", "-k", str(keypair), text], capture_output=True,
                                text=True, timeout=60, check=True).stdout.strip()
    sig_bytes = b58decode64(signed)
    same = sig_bytes is not None and sig_bytes.hex() == item["proof"]["acceptanceSignatureHex"]
    print("agave CLI signature equals the frozen offchain-v0-agave-cli negative:", same)
    return 0 if same else 1


def main(argv):
    if len(argv) == 2 and argv[0] == "--agave-cli":
        return agave_cross_check(argv[1])
    if not (argv == ["--write"] or argv[:1] == ["--check"] and len(argv) <= 2):
        raise SystemExit("usage: acceptance.py --write | --check [FIXTURE] | --agave-cli PATH")
    # build() verifies every expected outcome with the verifier, decoder and ledger model above.
    text = render(build())
    if argv == ["--write"]:
        check_versions()
        _write_atomic_text_nofollow(FIXTURE, text, mode=0o644)
        print(f"wrote {FIXTURE.name} sha256={hashlib.sha256(text.encode()).hexdigest()}")
        return 0
    raw_path = argv[1] if len(argv) == 2 else os.fspath(FIXTURE)
    display_name = pathlib.Path(raw_path).name or raw_path
    try:
        current = _read_regular_utf8_nofollow(raw_path)
    except FileNotFoundError:
        current = ""
    except (OSError, ValueError, UnicodeDecodeError) as error:
        print(f"{display_name} cannot be read safely: {error}", file=sys.stderr)
        return 1
    if current != text:
        print(f"{display_name} differs from the independent generator: regenerate with --write", file=sys.stderr)
        return 1
    print(f"{display_name} matches the independent generator sha256={hashlib.sha256(text.encode()).hexdigest()}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
