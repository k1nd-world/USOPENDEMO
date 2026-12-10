"""Verify and replay independently held erasure records on an offline restore."""
import argparse
from contextlib import closing
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import sqlite3
import stat
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "assets" / "server"))

from account_deletion import AccountDeletion, REQUEST_ID, record_completion
from account_erasure import erase_account, initialize_erasure_schema
from account_erasure_checkpoint import CHECKPOINT_MAX_BYTES, decode_checkpoint
from account_erasure_journal import read_records, subject_tag
from deletion_receipt_retention import (
    CANCELLED_DAYS, COMPLETED_DAYS, MAX_PROTECTED_REQUESTS, expire_resolved_deletion_receipts,
)


MAX_CHECKPOINT_FILES = 1000
MAX_REGISTER_BYTES = 64 * 1024
MAX_SIGNING_KEY_BYTES = 1024
REQUEST_FIELDS = ("id", "subject", "requestedAt", "dueAt")


def _read_regular_file(path, limit, *, directory_fd=None, private=False):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)
    with os.fdopen(fd, "rb") as source:
        mode = os.fstat(source.fileno()).st_mode
        if not stat.S_ISREG(mode) or (private and mode & 0o077):
            raise ValueError("Use a regular file for each restore record.")
        data = source.read(limit + 1)
    if not data or len(data) > limit:
        raise ValueError("A restore record exceeds the file limit.")
    return data


def _checkpoints(directory, secret):
    fd = os.open(directory, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        with os.scandir(fd) as entries:
            for number, entry in enumerate(entries, start=1):
                if number > MAX_CHECKPOINT_FILES or not entry.name.endswith(".json"):
                    raise ValueError("Use a bounded directory of signed checkpoint JSON files.")
                text = _read_regular_file(entry.name, CHECKPOINT_MAX_BYTES, directory_fd=fd).decode("utf-8")
                envelope = decode_checkpoint(secret, text)
                yield envelope["phase"], envelope["record"]
    finally:
        os.close(fd)


def _same_request(first, second):
    return all(first[field] == second[field] for field in REQUEST_FIELDS)


def _timestamp(value):
    if not isinstance(value, str):
        raise ValueError("Restore records must have valid timestamps.")
    date = datetime.fromisoformat(value)
    if date.utcoffset() is None:
        raise ValueError("Restore records must have time zones.")
    return date


def _verified_terminals(journal, checkpoint_dir, secret):
    prepared = {}
    terminals = {}
    if journal is not None:
        for record in read_records(journal, secret):
            if not REQUEST_ID.fullmatch(record["id"]):
                raise ValueError("The erasure journal contains an unexpected request ID.")
            terminals[record["id"]] = ("completed", record)
    if checkpoint_dir is not None:
        for phase, record in _checkpoints(checkpoint_dir, secret):
            identifier = record["id"]
            if phase == "prepared":
                previous = prepared.get(identifier)
                if previous and previous != record:
                    raise ValueError("Prepared checkpoints disagree about the request.")
                prepared[identifier] = record
                continue
            previous = terminals.get(identifier)
            if previous:
                previous_phase, previous_record = previous
                if (phase != previous_phase or not _same_request(previous_record, record)
                        or previous_record["resolvedAt"] != record["resolvedAt"]
                        or previous_record.get("preparedAt") not in (None, record["preparedAt"])):
                    raise ValueError("Terminal restore records conflict.")
            terminals[identifier] = (phase, record)
    for identifier, prepared_record in prepared.items():
        if identifier not in terminals:
            raise ValueError("A prepared erasure lacks a terminal checkpoint.")
        phase, terminal = terminals[identifier]
        if (not _same_request(prepared_record, terminal)
                or terminal.get("preparedAt", prepared_record["preparedAt"]) != prepared_record["preparedAt"]
                or _timestamp(prepared_record["preparedAt"]) > _timestamp(terminal["resolvedAt"])):
            raise ValueError("The prepared checkpoint and terminal record disagree.")
        if "preparedAt" not in terminal:
            terminals[identifier] = (phase, {**terminal, "preparedAt": prepared_record["preparedAt"]})
    if checkpoint_dir is not None and not terminals:
        raise ValueError("Neither the checkpoint directory nor the legacy journal verifies any terminal record.")
    return sorted(terminals.values(), key=lambda entry: (_timestamp(entry[1]["resolvedAt"]), entry[1]["id"]))


def _table_exists(db, table):
    return db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", (table,)).fetchone() is not None


def _existing_receipt(db, record, user_id, phase):
    row = db.execute("SELECT * FROM account_deletion_requests WHERE id=?", (record["id"],)).fetchone()
    if not row:
        return None
    if row["requested_at"] != record["requestedAt"] or row["due_at"] != record["dueAt"]:
        raise ValueError("The restored receipt and signed request dates disagree.")
    if row["state"] == "pending":
        if user_id is None or row["user_id"] != user_id:
            raise ValueError("The restored pending request and signed subject disagree.")
    elif row["state"] != phase or row["resolved_at"] != record["resolvedAt"] or row["user_id"] is not None:
        raise ValueError("The restored receipt and signed terminal record disagree.")
    return row


def _protected_receipts(register):
    if register is None:
        return None
    try:
        values = json.loads(_read_regular_file(register, MAX_REGISTER_BYTES).decode("utf-8"))
    except RecursionError:
        raise ValueError("Use a JSON list of receipt IDs protected from expiry.") from None
    if (not isinstance(values, list) or len(values) > MAX_PROTECTED_REQUESTS
            or any(not isinstance(value, str) or not REQUEST_ID.fullmatch(value) for value in values)):
        raise ValueError("Use a bounded JSON list of receipt IDs protected from expiry.")
    return frozenset(values)


def _verify_restored_bindings(db, records):
    terminals = {record["id"]: record for _, record in records}
    for row in db.execute("SELECT request_id,subject,prepared_at FROM account_erasure_checkpoints"):
        terminal = terminals.get(row["request_id"])
        if terminal is None:
            raise ValueError("A restored checkpoint binding lacks verified independent terminal evidence.")
        if (row["subject"] != terminal["subject"]
                or row["prepared_at"] != terminal.get("preparedAt", row["prepared_at"])
                or _timestamp(row["prepared_at"]) > _timestamp(terminal["resolvedAt"])):
            raise ValueError("The restored checkpoint and signed binding disagree.")


def _save_checkpoint_binding(db, record):
    if "preparedAt" in record:
        db.execute("""INSERT INTO account_erasure_checkpoints (request_id,subject,prepared_at)
            VALUES (?,?,?) ON CONFLICT(request_id) DO NOTHING""",
                   (record["id"], record["subject"], record["preparedAt"]))


def reconcile(database, journal, secret, *, checkpoint_dir=None, retention_register=None, apply=False, now=None):
    if journal is None and checkpoint_dir is None:
        raise ValueError("Provide a verified journal or checkpoint directory.")
    records = _verified_terminals(journal, checkpoint_dir, secret)
    protected = _protected_receipts(retention_register)
    now = datetime.now(timezone.utc) if now is None else now
    expiry = {"completed": now - timedelta(days=COMPLETED_DAYS), "cancelled": now - timedelta(days=CANCELLED_DAYS)}
    mode = "rw" if apply else "ro"
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=" + mode, uri=True)) as db, db:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        if apply:
            db.execute("PRAGMA secure_delete=ON")
        db.execute("BEGIN IMMEDIATE" if apply else "BEGIN")
        subjects = {subject_tag(secret, row): row["user_id"] for row in db.execute("""
            SELECT user_id,profile_json FROM platform_users WHERE active=1
                AND json_type(profile_json,'$.personalProfile')='true'
        """)}
        if apply:
            AccountDeletion.initialize(db)
            initialize_erasure_schema(db)
        has_receipts = _table_exists(db, "account_deletion_requests")
        if _table_exists(db, "account_erasure_checkpoints"):
            _verify_restored_bindings(db, records)
        matches, cancelled = 0, 0
        erased_subjects = set()
        for phase, record in records:
            subject = record["subject"]
            user_id = subjects.get(subject)
            row = _existing_receipt(db, record, user_id, phase) if has_receipts else None
            needs_receipt = (row is None and phase == "completed") or (row is not None and row["state"] == "pending")
            expired = needs_receipt and _timestamp(record["resolvedAt"]) <= expiry[phase]
            if expired and protected is None:
                raise ValueError("Verify the current receipt retention register first.")
            if phase == "cancelled":
                if needs_receipt:
                    cancelled += 1
                    if apply:
                        db.execute("""UPDATE account_deletion_requests SET state='cancelled',user_id=NULL,resolved_at=?
                            WHERE id=?""", (record["resolvedAt"], record["id"]))
                if apply and row is not None:
                    _save_checkpoint_binding(db, record)
                continue
            if user_id is not None and subject not in erased_subjects:
                matches += 1
                erased_subjects.add(subject)
                if apply:
                    erase_account(db, user_id, now=record["resolvedAt"])
            if apply:
                if needs_receipt and (row is not None or not expired or record["id"] in protected):
                    row = record_completion(db, secret, record)
                if row is not None:
                    _save_checkpoint_binding(db, record)
        result = {"verifiedRecords": len(records), "matchedAccounts": matches, "applied": apply}
        if checkpoint_dir is not None:
            result["matchedCancellations"] = cancelled
        if protected is not None:
            result["retention"] = expire_resolved_deletion_receipts(
                db, now=now, protected_request_ids=protected, apply=apply,
            ) if has_receipts else {"completed": 0, "cancelled": 0, "applied": apply, "batchLimited": False}
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", required=True, type=Path, help="SQLite database in the offline restore")
    parser.add_argument("--journal", type=Path, help="Current legacy private erasure journal")
    parser.add_argument("--checkpoint-dir", type=Path, help="Dedicated directory of signed checkpoint JSON files")
    parser.add_argument("--retention-register", type=Path, help="Verified JSON list of receipt IDs protected from expiry")
    parser.add_argument("--signing-key", required=True, type=Path, help="Matching private application key")
    parser.add_argument("--apply", action="store_true", help="Apply changes to the offline restore")
    args = parser.parse_args()
    try:
        secret = _read_regular_file(args.signing_key, MAX_SIGNING_KEY_BYTES, private=True)
        result = reconcile(args.database, args.journal, secret, checkpoint_dir=args.checkpoint_dir,
                           retention_register=args.retention_register, apply=args.apply)
    except (OSError, ValueError, sqlite3.Error):
        parser.exit(1, "Could not reconcile erasures. Keep the restore offline and check with the privacy lead.\n")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
