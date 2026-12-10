"""Authenticated restore records kept outside the application database."""
import hmac
import json
import os
from pathlib import Path
import stat


def subject_tag(secret, row):
    profile = json.loads(row["profile_json"])
    identity = json.dumps([row["user_id"], profile["createdAt"]], separators=(",", ":"))
    return hmac.digest(secret, b"account-erasure-subject\0" + identity.encode(), "sha256").hex()


def _signature(secret, record):
    encoded = json.dumps(record, sort_keys=True, separators=(",", ":")).encode()
    return hmac.digest(secret, b"account-erasure-journal\0" + encoded, "sha256").hex()


def _open(path):
    descriptor = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise OSError("Use a private, regular erasure journal owned by this service.")
        return os.fdopen(descriptor, "ab", buffering=0)
    except BaseException:
        os.close(descriptor)
        raise


def configured_journal(environ, data_dir, secret):
    if environ.get("K1ND_ACCOUNT_ERASURE_POLICY") != "approved-v1":
        return None
    location = Path(environ.get("K1ND_ACCOUNT_ERASURE_JOURNAL", ""))
    try:
        if not location.is_absolute() or location.resolve().is_relative_to(data_dir.resolve()):
            return None
        with _open(location):
            pass
        read_records(location, secret)
        return location
    except (OSError, RuntimeError, ValueError):
        return None


def append_record(path, secret, record):
    stamped = {**record, "signature": _signature(secret, record)}
    line = (json.dumps(stamped, separators=(",", ":")) + "\n").encode()
    with _open(path) as journal:
        if journal.write(line) != len(line):
            raise OSError("The erasure journal record was incomplete.")
        os.fsync(journal.fileno())


def read_records(path, secret):
    records = {}
    with Path(path).open(encoding="utf-8") as journal:
        for line in journal:
            try:
                if not line.endswith("\n"):
                    raise ValueError
                signed = json.loads(line)
                signature = signed.pop("signature")
                if (set(signed) != {"id", "subject", "requestedAt", "dueAt", "resolvedAt"}
                        or not all(isinstance(value, str) for value in signed.values())
                        or not isinstance(signature, str)
                        or not hmac.compare_digest(signature, _signature(secret, signed))):
                    raise ValueError
                previous = records.setdefault(signed["id"], signed)
                if previous["subject"] != signed["subject"]:
                    raise ValueError
            except (AttributeError, KeyError, TypeError, ValueError):
                raise ValueError("The erasure journal contains an invalid record. Keep the restore offline.") from None
    return records.values()
