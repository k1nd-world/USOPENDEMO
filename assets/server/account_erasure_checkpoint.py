"""Signed, pseudonymous restore checkpoints for an independent archive."""

from datetime import datetime
import hmac
import json
import re


CHECKPOINT_MAX_BYTES = 2048
_POLICY = "pilot-erasure-v1"
_ID = re.compile(r"acd_[0-9a-f]{32}")
_DIGEST = re.compile(r"[0-9a-f]{64}")
_FIELDS = {"id", "subject", "requestedAt", "dueAt", "preparedAt", "resolvedAt"}


def _invalid():
    return ValueError("Choose the original signed backup file for this request.")


def _signature(secret, document):
    encoded = json.dumps(document, sort_keys=True, separators=(",", ":")).encode()
    return hmac.digest(secret, b"account-erasure-checkpoint\0" + encoded, "sha256").hex()


def _time(value):
    if not isinstance(value, str) or len(value) > 40:
        raise _invalid()
    result = datetime.fromisoformat(value)
    if result.utcoffset() is None:
        raise _invalid()
    return result


def _unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise _invalid()
    return result


def decode_checkpoint(secret, text):
    try:
        if not isinstance(text, str) or len(text.encode()) > CHECKPOINT_MAX_BYTES:
            raise _invalid()
        checkpoint = json.loads(text, object_pairs_hook=_unique_object)
        if not isinstance(checkpoint, dict) or set(checkpoint) != {"version", "policy", "phase", "record", "signature"}:
            raise _invalid()
        version, policy, phase, record, signature = (checkpoint[key] for key in
            ("version", "policy", "phase", "record", "signature"))
        if (type(version) is not int or version != 1 or policy != _POLICY
                or phase not in ("prepared", "completed", "cancelled")
                or not isinstance(record, dict) or set(record) != _FIELDS
                or not isinstance(signature, str) or not _DIGEST.fullmatch(signature)
                or not isinstance(record["id"], str) or not _ID.fullmatch(record["id"])
                or not isinstance(record["subject"], str) or not _DIGEST.fullmatch(record["subject"])):
            raise _invalid()
        requested, due, prepared = (_time(record[key]) for key in ("requestedAt", "dueAt", "preparedAt"))
        if due < requested or prepared < requested:
            raise _invalid()
        if phase == "prepared" and record["resolvedAt"] is not None:
            raise _invalid()
        if phase != "prepared" and _time(record["resolvedAt"]) < prepared:
            raise _invalid()
        unsigned = {key: value for key, value in checkpoint.items() if key != "signature"}
        if not hmac.compare_digest(signature, _signature(secret, unsigned)):
            raise _invalid()
    except (ValueError, OverflowError, RecursionError):
        raise _invalid() from None
    return checkpoint


def encode_checkpoint(secret, record, phase):
    unsigned = {"version": 1, "policy": _POLICY, "phase": phase, "record": record}
    return json.dumps({**unsigned, "signature": _signature(secret, unsigned)}, sort_keys=True, indent=2) + "\n"
