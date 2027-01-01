"""Optional offline cross-check using installed cryptography/OpenSSL, never an app dependency."""
import json
import os
from pathlib import Path
import re
import stat
import sys
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, utils

SECP256K1_P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F
SECP256K1_ORDER = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
SECP256K1_HALF_ORDER = SECP256K1_ORDER // 2
SECP256K1_G = (
    0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798,
    0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8,
)
HEX64 = re.compile(r"^[0-9a-f]{64}$")
PUBKEY_HEX = re.compile(r"^04[0-9a-f]{128}$")
SIG65_HEX = re.compile(r"^[0-9a-f]{130}$")
MAX_FIXTURE_BYTES = 16 * 1024 * 1024
_NOFOLLOW_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)


def _secp256k1_add(p1, p2):
    if p1 is None:
        return p2
    if p2 is None:
        return p1
    x1, y1 = p1
    x2, y2 = p2
    if x1 == x2:
        if (y1 + y2) % SECP256K1_P == 0:
            return None
        lam = (3 * x1 * x1 * pow(2 * y1, -1, SECP256K1_P)) % SECP256K1_P
    else:
        lam = ((y2 - y1) * pow(x2 - x1, -1, SECP256K1_P)) % SECP256K1_P
    x3 = (lam * lam - x1 - x2) % SECP256K1_P
    y3 = (lam * (x1 - x3) - y1) % SECP256K1_P
    return (x3, y3)


def _secp256k1_mul(k: int, point):
    result = None
    addend = point
    while k:
        if k & 1:
            result = _secp256k1_add(result, addend)
        addend = _secp256k1_add(addend, addend)
        k >>= 1
    return result


def _read_regular_bytes_nofollow(path: Path) -> bytes:
    initial = os.lstat(path)
    if stat.S_ISLNK(initial.st_mode) or not stat.S_ISREG(initial.st_mode):
        raise ValueError("Fixture path must be a regular file, not a symlink or FIFO.")
    if initial.st_size > MAX_FIXTURE_BYTES:
        raise ValueError("Fixture file exceeds maximum allowed size.")
    fd = os.open(path, _NOFOLLOW_FLAGS)
    try:
        opened = os.fstat(fd)
        if (not stat.S_ISREG(opened.st_mode) or opened.st_dev != initial.st_dev
                or opened.st_ino != initial.st_ino or opened.st_size != initial.st_size):
            raise ValueError("Fixture file changed during open.")
        chunks = []
        total = 0
        limit = initial.st_size + 1
        while total < limit:
            chunk = os.read(fd, min(65536, limit - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        after = os.fstat(fd)
        if (total > MAX_FIXTURE_BYTES or total != initial.st_size or after.st_dev != initial.st_dev
                or after.st_ino != initial.st_ino or after.st_size != initial.st_size):
            raise ValueError("Fixture file changed or exceeded size bound.")
        return b"".join(chunks)
    finally:
        os.close(fd)


def verify_g16_evm_vectors(data) -> int:
    if not isinstance(data, dict) or not isinstance(data.get("vectors"), list):
        raise ValueError("Invalid G16 fixture structure.")
    checked = 0
    for vector in data["vectors"]:
        if not isinstance(vector, dict):
            raise ValueError("Malformed vector entry.")
        acceptances = vector.get("acceptances")
        if acceptances is None:
            continue
        if not isinstance(acceptances, list):
            raise ValueError("Malformed acceptances list.")
        if not acceptances:
            continue
        terms_hash_hex = vector.get("termsHash")
        if not isinstance(terms_hash_hex, str) or not HEX64.fullmatch(terms_hash_hex):
            raise ValueError("Invalid termsHash hex.")
        terms_hash = bytes.fromhex(terms_hash_hex)
        z = int.from_bytes(terms_hash, "big")
        for index, acceptance in enumerate(acceptances, 1):
            if not isinstance(acceptance, dict):
                raise ValueError("Malformed acceptance entry.")
            public_key_hex = acceptance.get("publicKey")
            signature_hex = acceptance.get("signature")
            if not isinstance(public_key_hex, str) or not PUBKEY_HEX.fullmatch(public_key_hex):
                raise ValueError("Invalid uncompressed secp256k1 publicKey hex.")
            if not isinstance(signature_hex, str) or not SIG65_HEX.fullmatch(signature_hex):
                raise ValueError("Invalid 65-byte EVM signature hex.")
            public = ec.derive_private_key(index, ec.SECP256K1()).public_key()
            encoded = public.public_numbers()
            expected_pub = "04" + f"{encoded.x:064x}{encoded.y:064x}"
            if expected_pub != public_key_hex:
                raise ValueError("Derived secp256k1 publicKey does not match fixture acceptance.")
            raw = bytes.fromhex(signature_hex)
            r = int.from_bytes(raw[:32], "big")
            s = int.from_bytes(raw[32:64], "big")
            v = raw[64]
            # G16/EIP-2 requires canonical low-S and recovery id v in {27, 28}.
            if not (1 <= r < SECP256K1_ORDER and 1 <= s <= SECP256K1_HALF_ORDER and v in (27, 28)):
                raise ValueError("Signature scalars or recovery id out of range (EIP-2 low-S required).")
            der = utils.encode_dss_signature(r, s)
            # Prehashed SHA256 specifies only the 32-byte digest size: OpenSSL does NOT hash again.
            public.verify(der, terms_hash, ec.ECDSA(utils.Prehashed(hashes.SHA256())))
            # Cryptographically bind recovery id v to R.y parity: R = s^-1 * (z*G + r*Q).
            s_inv = pow(s, -1, SECP256K1_ORDER)
            r_point = _secp256k1_add(
                _secp256k1_mul((z * s_inv) % SECP256K1_ORDER, SECP256K1_G),
                _secp256k1_mul((r * s_inv) % SECP256K1_ORDER, (encoded.x, encoded.y)),
            )
            if r_point is None or r_point[0] != r or (r_point[1] & 1) != (v - 27):
                raise ValueError("Signature recovery id v does not match R.y parity.")
            checked += 1
    if checked == 0:
        raise ValueError("No G16 fixture signatures to verify.")
    return checked


def main(argv=None) -> int:
    args = sys.argv[1:] if argv is None else list(argv)
    if len(args) != 1 or not args[0] or "\x00" in args[0]:
        raise SystemExit("Usage: python3 -I scripts/vectors/check_g16_evm_openssl.py <fixture.json>")
    raw_bytes = _read_regular_bytes_nofollow(Path(args[0]))
    data = json.loads(raw_bytes.decode("utf-8"))
    checked = verify_g16_evm_vectors(data)
    print(f"OpenSSL secp256k1: {checked} independently verified G16 fixture signatures")
    return 0


if __name__ == "__main__":
    sys.exit(main())
