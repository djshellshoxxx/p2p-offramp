"""Independent G16 reference encoder written from the specification text (not from the TypeScript source).

Produces packages/domain/test/fixtures/g16-vectors.json. Synthetic inputs only; no real order, key or account.
"""
import errno
import hashlib
import json
import os
import pathlib
import re
import secrets
import stat
import sys

B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
HEX64 = re.compile(r"^[0-9a-f]{64}$")
DEC_UINT = re.compile(r"^(?:0|[1-9][0-9]*)$")
MAX_FIXTURE_BYTES = 4 * 1024 * 1024
_FILE_NOFOLLOW_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
_DIR_NOFOLLOW_FLAGS = (
    os.O_RDONLY
    | getattr(os, "O_DIRECTORY", 0)
    | getattr(os, "O_NOFOLLOW", 0)
    | getattr(os, "O_NONBLOCK", 0)
)


def _hex32(value, label: str) -> bytes:
    if not isinstance(value, str) or not HEX64.fullmatch(value):
        raise ValueError(f"Expected 64-char lowercase hex for {label}")
    return bytes.fromhex(value)


def _uint(value, bits: int, label: str) -> int:
    if isinstance(value, bool):
        raise ValueError(f"Boolean not permitted for {label}")
    if isinstance(value, str):
        if not DEC_UINT.fullmatch(value):
            raise ValueError(f"Invalid unsigned decimal for {label}")
        n = int(value)
    elif isinstance(value, int):
        n = value
    else:
        raise ValueError(f"Invalid unsigned integer for {label}")
    if n < 0 or n >= (1 << bits):
        raise ValueError(f"Unsigned integer out of {bits}-bit range for {label}")
    return n


def b58decode32(text: str) -> bytes:
    if not isinstance(text, str) or not text:
        raise ValueError("Invalid base58 input")
    n = 0
    for ch in text:
        pos = B58.find(ch)
        if pos < 0:
            raise ValueError(f"Invalid base58 character in {text!r}")
        n = n * 58 + pos
    body = n.to_bytes((n.bit_length() + 7) // 8, "big") if n else b""
    out = b"\x00" * (len(text) - len(text.lstrip("1"))) + body
    if len(out) != 32:
        raise ValueError(f"Decoded base58 length must be 32 bytes: {text!r}")
    return out


def b58encode(raw: bytes) -> str:
    if not isinstance(raw, (bytes, bytearray)):
        raise ValueError("Expected bytes for base58 encoding")
    n = int.from_bytes(raw, "big")
    out = ""
    while n:
        n, r = divmod(n, 58)
        out = B58[r] + out
    return "1" * (len(raw) - len(raw.lstrip(b"\x00"))) + out


def lp(data: bytes) -> bytes:
    if not isinstance(data, (bytes, bytearray)) or len(data) >= (1 << 32):
        raise ValueError("Invalid length-prefixed byte string")
    return len(data).to_bytes(4, "big") + bytes(data)


def caps(entries) -> bytes:
    if not isinstance(entries, list) or len(entries) > 255:
        raise ValueError("Invalid capabilities list")
    out = bytes([len(entries)])
    for e in entries:
        if not isinstance(e, dict) or not all(isinstance(e.get(k), str) for k in ("id", "version", "policyHash")):
            raise ValueError("Malformed capability entry")
        out += lp(e["id"].encode("utf-8")) + lp(e["version"].encode("utf-8")) + lp(e["policyHash"].encode("utf-8"))
    return out


def private_agreement(a) -> bytes:
    if not isinstance(a, dict):
        raise ValueError("Invalid private agreement object")
    if isinstance(a.get("v"), bool) or a.get("v") != 1:
        raise ValueError(f"Unsupported private agreement version: {a.get('v')!r}")
    order_id = a.get("orderId")
    fiat_currency = a.get("fiatCurrency")
    payment_instructions = a.get("paymentInstructions")
    if not isinstance(order_id, str) or not isinstance(fiat_currency, str) or not isinstance(payment_instructions, str):
        raise ValueError("Invalid string fields in private agreement")
    revision = _uint(a.get("revision"), 64, "revision")
    fiat_minor = _uint(a.get("fiatMinorUnits"), 128, "fiatMinorUnits")
    fiat_scale = _uint(a.get("fiatScale"), 8, "fiatScale")
    salt = _hex32(a.get("agreementSalt"), "agreementSalt")
    return (b"p2p-offramp/private-agreement/v1\x00" + bytes([1]) + lp(order_id.encode("utf-8"))
            + revision.to_bytes(8, "big") + lp(fiat_currency.encode("utf-8"))
            + fiat_minor.to_bytes(16, "big") + bytes([fiat_scale])
            + lp(payment_instructions.encode("utf-8")) + caps(a.get("capabilities")) + salt)


def solana(t) -> bytes:
    if not isinstance(t, dict):
        raise ValueError("Invalid Solana terms object")
    asset_kind = t.get("assetKind")
    if asset_kind not in ("native", "spl"):
        raise ValueError(f"Unsupported Solana assetKind: {asset_kind!r}")
    native = asset_kind == "native"
    if native and (t.get("mint") is not None or t.get("tokenProgram") is not None):
        raise ValueError("Native Solana terms must have null mint and tokenProgram")
    zero = b"\x00" * 32
    return (b"p2p-offramp/solana/basic/v1\x00" + b58decode32(t.get("genesisHash")) + b58decode32(t.get("programId"))
            + _hex32(t.get("orderId"), "orderId") + b58decode32(t.get("seller")) + b58decode32(t.get("buyer"))
            + (zero if native else b58decode32(t.get("mint"))) + (zero if native else b58decode32(t.get("tokenProgram")))
            + _hex32(t.get("privateAgreementHash"), "privateAgreementHash")
            + _hex32(t.get("capabilitiesHash"), "capabilitiesHash")
            + _hex32(t.get("sellerNonce"), "sellerNonce")
            + bytes([1]) + _uint(t.get("revision"), 64, "revision").to_bytes(8, "little") + bytes([0 if native else 2])
            + _uint(t.get("amountBaseUnits"), 64, "amountBaseUnits").to_bytes(8, "little")
            + _uint(t.get("acceptBeforeSeconds"), 64, "acceptBeforeSeconds").to_bytes(8, "little")
            + _uint(t.get("escrowExpirySeconds"), 64, "escrowExpirySeconds").to_bytes(8, "little") + bytes([0]))


def key(seed: int) -> str:
    seed_byte = _uint(seed, 8, "seed")
    return b58encode(hashlib.sha256(b"g16-synthetic-key-" + bytes([seed_byte])).digest())


def build():
    hx = lambda label: hashlib.sha256(label.encode()).hexdigest()
    agreements = [
        {"v": 1, "orderId": hx("order-1"), "revision": "1", "fiatCurrency": "EUR", "fiatMinorUnits": "12345",
         "fiatScale": 2, "paymentInstructions": "", "capabilities": [], "agreementSalt": hx("salt-1")},
        {"v": 1, "orderId": hx("order-2"), "revision": "18446744073709551615", "fiatCurrency": "JPY",
         "fiatMinorUnits": "340282366920938463463374607431768211455", "fiatScale": 0,
         "paymentInstructions": "Bank été — réf. \U0001F4B6 #42",
         "capabilities": [{"id": "a.cap", "version": "1", "policyHash": hx("pa")}, {"id": "b-cap", "version": "2.0.1", "policyHash": hx("pb")}],
         "agreementSalt": hx("salt-2")},
    ]
    vectors = {"generator": "scripts/vectors/g16_vectors.py", "privateAgreements": [], "solanaTerms": []}
    for a in agreements:
        enc = private_agreement(a)
        vectors["privateAgreements"].append({"input": a, "bytesHex": enc.hex(), "privateAgreementHash": hashlib.sha256(enc).hexdigest(),
                                             "capabilitiesHash": hashlib.sha256(caps(a["capabilities"])).hexdigest()})
    base = {"genesisHash": key(1), "programId": key(2), "orderId": agreements[0]["orderId"], "seller": key(3), "buyer": key(4),
            "privateAgreementHash": vectors["privateAgreements"][0]["privateAgreementHash"],
            "capabilitiesHash": vectors["privateAgreements"][0]["capabilitiesHash"], "sellerNonce": hx("nonce-1"),
            "revision": "1", "amountBaseUnits": "1000000", "acceptBeforeSeconds": "1700000000", "escrowExpirySeconds": "1700086400"}
    for extra in ({"assetKind": "native", "mint": None, "tokenProgram": None},
                  {"assetKind": "spl", "mint": key(5), "tokenProgram": key(6), "amountBaseUnits": "18446744073709551615"}):
        t = {**base, **extra}
        enc = solana(t)
        vectors["solanaTerms"].append({"input": t, "bytesHex": enc.hex(), "termsHash": hashlib.sha256(enc).hexdigest()})
    return vectors


def _open_parent_dir_nofollow(parent: pathlib.Path) -> int:
    info = os.lstat(parent)
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
        raise ValueError(f"Refusing symlink or non-directory parent: {parent}")
    return os.open(parent, _DIR_NOFOLLOW_FLAGS)


def _fsync_dir_fd(dir_fd: int) -> None:
    try:
        os.fsync(dir_fd)
    except OSError as exc:
        if exc.errno not in (errno.EINVAL, errno.EBADF, errno.EPERM, errno.EISDIR):
            raise


def _read_regular_utf8_nofollow(path: pathlib.Path) -> str:
    dir_fd = _open_parent_dir_nofollow(path.parent)
    try:
        initial = os.lstat(path.name, dir_fd=dir_fd)
        if stat.S_ISLNK(initial.st_mode) or not stat.S_ISREG(initial.st_mode) or initial.st_size > MAX_FIXTURE_BYTES:
            raise ValueError(f"Refusing non-regular or oversized fixture: {path}")
        fd = os.open(path.name, _FILE_NOFOLLOW_FLAGS, dir_fd=dir_fd)
        try:
            opened = os.fstat(fd)
            if (not stat.S_ISREG(opened.st_mode) or opened.st_dev != initial.st_dev
                    or opened.st_ino != initial.st_ino or opened.st_size != initial.st_size):
                raise ValueError(f"Fixture changed during open: {path}")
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
                raise ValueError(f"Fixture changed during read: {path}")
            return b"".join(chunks).decode("utf-8")
        finally:
            os.close(fd)
    finally:
        os.close(dir_fd)


def _write_atomic_no_symlink(path: pathlib.Path, text: str) -> None:
    name = path.name
    if not name or name in (".", ".."):
        raise ValueError(f"Invalid fixture filename: {path}")
    dir_fd = _open_parent_dir_nofollow(path.parent)
    tmp_name = f".{name}.{os.getpid()}.{secrets.token_hex(8)}.tmp"
    created_tmp = False
    fd = None
    try:
        try:
            info = os.lstat(name, dir_fd=dir_fd)
        except FileNotFoundError:
            info = None
        if info is not None and (stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode)):
            raise ValueError(f"Refusing to overwrite symlink or non-regular fixture: {path}")
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
        data = text.encode("utf-8")
        fd = os.open(tmp_name, flags, 0o644, dir_fd=dir_fd)
        created_tmp = True
        view = memoryview(data)
        written = 0
        while written < len(data):
            n = os.write(fd, view[written:])
            if n <= 0:
                raise OSError("Short write returned 0 bytes")
            written += n
        os.fsync(fd)
        close_fd = fd
        fd = None
        os.close(close_fd)
        os.replace(tmp_name, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        created_tmp = False
        _fsync_dir_fd(dir_fd)
    except BaseException:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        if created_tmp:
            try:
                os.unlink(tmp_name, dir_fd=dir_fd)
            except OSError:
                pass
        raise
    finally:
        os.close(dir_fd)


FIXTURE = pathlib.Path(__file__).resolve().parents[2] / "packages/domain/test/fixtures/g16-vectors.json"


def main(argv=None, fixture_path: pathlib.Path = FIXTURE) -> int:
    args = sys.argv[1:] if argv is None else list(argv)
    if args not in ([], ["--check"]):
        print("Usage: python3 -I scripts/vectors/g16_vectors.py [--check]", file=sys.stderr)
        return 2
    text = json.dumps(build(), indent=1, ensure_ascii=False) + "\n"
    if args == ["--check"]:
        try:
            return 0 if _read_regular_utf8_nofollow(fixture_path) == text else 1
        except (OSError, ValueError, UnicodeDecodeError):
            return 1
    _write_atomic_no_symlink(fixture_path, text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
