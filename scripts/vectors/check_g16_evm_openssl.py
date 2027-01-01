"""Optional offline cross-check using installed cryptography/OpenSSL, never an app dependency."""
import json
import os
from pathlib import Path
import re
import stat
import sys
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, utils

SECP256K1_ORDER = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
HEX64 = re.compile(r"^[0-9a-f]{64}$")
PUBKEY_HEX = re.compile(r"^04[0-9a-f]{128}$")
SIG65_HEX = re.compile(r"^[0-9a-f]{130}$")
MAX_FIXTURE_BYTES = 16 * 1024 * 1024
_NOFOLLOW_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)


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
            if not (1 <= r < SECP256K1_ORDER and 1 <= s < SECP256K1_ORDER and v in (27, 28)):
                raise ValueError("Signature scalars or recovery id out of range.")
            der = utils.encode_dss_signature(r, s)
            # Prehashed SHA256 specifies only the 32-byte digest size: OpenSSL does NOT hash again.
            public.verify(der, terms_hash, ec.ECDSA(utils.Prehashed(hashes.SHA256())))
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
