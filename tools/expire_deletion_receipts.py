#!/usr/bin/env python3
"""Preview or apply one private batch of resolved deletion-receipt expiry."""

import argparse
from contextlib import ExitStack, closing, contextmanager
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "assets" / "server"))
from account_erasure_checkpoint import CHECKPOINT_MAX_BYTES, decode_checkpoint
from deletion_receipt_retention import (
    CANCELLED_DAYS, COMPLETED_DAYS, MAX_BATCH, MAX_PROTECTED_REQUESTS, expire_resolved_deletion_receipts,
)


REQUEST_ID = re.compile(r"acd_[0-9a-f]{32}")
MAX_REGISTER_BYTES = 64 * 1024
SIGNING_KEY_BYTES = 32


def _read_local_file(path, maximum, *, directory_fd=None, owner_only=False):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(file.fileno())
        mode = stat.S_IMODE(info.st_mode)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                or mode & 0o022 or (owner_only and mode != 0o600)
                or not 0 < info.st_size <= maximum):
            raise ValueError("Use a regular, private record.")
        content = file.read(maximum + 1)
    if not 0 < len(content) <= maximum:
        raise ValueError("The private record is outside its allowed size.")
    return content


def _preservation_ids(path):
    entries = json.loads(_read_local_file(path, MAX_REGISTER_BYTES, owner_only=True))
    if (not isinstance(entries, list) or len(entries) > MAX_PROTECTED_REQUESTS
            or any(not isinstance(entry, str) or not REQUEST_ID.fullmatch(entry) for entry in entries)):
        raise ValueError("Use a bounded JSON list of protected request IDs.")
    return set(entries)


@contextmanager
def _private_archive(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) & 0o077:
            raise ValueError("Use an owner-only archive directory.")
        yield fd
    finally:
        os.close(fd)


def _archive_checkpoint(directory_fd, secret, filename):
    try:
        text = _read_local_file(filename, CHECKPOINT_MAX_BYTES, directory_fd=directory_fd).decode("utf-8")
    except FileNotFoundError:
        return None
    checkpoint = decode_checkpoint(secret, text)
    return checkpoint["phase"], checkpoint["record"]


def _terminal_is_archived(directory_fd, secret, row):
    if directory_fd is None:
        return False
    phase = row["state"]
    record = {"id": row["id"], "subject": row["subject"], "requestedAt": row["requested_at"],
              "dueAt": row["due_at"], "preparedAt": row["prepared_at"], "resolvedAt": row["resolved_at"]}
    prefix = f"k1nd-erasure-{record['id']}-"
    try:
        if _archive_checkpoint(directory_fd, secret, prefix + phase + ".json") != (phase, record):
            return False
        opposite = "completed" if phase == "cancelled" else "cancelled"
        if _archive_checkpoint(directory_fd, secret, prefix + opposite + ".json") is not None:
            return False
        prepared = _archive_checkpoint(directory_fd, secret, prefix + "prepared.json")
        return prepared is None or prepared == ("prepared", {**record, "resolvedAt": None})
    except (OSError, ValueError, RecursionError):
        # A missing match, an unsafe file or conflicting archive evidence
        # keeps the request and its checkpoint binding available for review.
        return False


def _checkpoint_protections(db, now, authorised_holds, directory_fd, secret):
    storage = db.execute("SELECT type FROM main.sqlite_schema WHERE name='account_erasure_checkpoints'").fetchone()
    if not storage:
        return set(), 0
    if storage[0] != "table":
        raise ValueError("The checkpoint records are not in the expected table.")
    checkpoint_rows = db.execute("""SELECT r.id,r.state,r.requested_at,r.due_at,r.resolved_at,c.subject,c.prepared_at
        FROM main.account_deletion_requests r JOIN main.account_erasure_checkpoints c ON c.request_id=r.id
        WHERE r.user_id IS NULL
          AND ((r.state='completed' AND julianday(r.resolved_at) <= julianday(?))
               OR (r.state='cancelled' AND julianday(r.resolved_at) <= julianday(?)))
        LIMIT ?""", ((now - timedelta(days=COMPLETED_DAYS)).isoformat(),
                    (now - timedelta(days=CANCELLED_DAYS)).isoformat(), MAX_PROTECTED_REQUESTS + 1)).fetchall()
    if len(checkpoint_rows) > MAX_PROTECTED_REQUESTS:
        raise ValueError("The checkpoint review exceeds the local batch safety limit.")
    protected = set()
    verified = 0
    for row in checkpoint_rows:
        request_id = row["id"]
        if not isinstance(request_id, str) or not REQUEST_ID.fullmatch(request_id):
            raise ValueError("A checkpoint binding has an invalid request ID.")
        if request_id not in authorised_holds and _terminal_is_archived(directory_fd, secret, row):
            verified += 1
        else:
            protected.add(request_id)
    return protected, verified


def expire(database, preserve_from, *, checkpoint_dir=None, signing_key=None, apply=False, limit=MAX_BATCH, now=None):
    if (checkpoint_dir is None) != (signing_key is None):
        raise ValueError("Supply both the archive directory and its private signing key.")
    now = datetime.now(timezone.utc) if now is None else now
    if not isinstance(now, datetime) or now.utcoffset() is None:
        raise ValueError("Use a timezone-aware retention review time.")
    now = now.astimezone(timezone.utc)
    holds = _preservation_ids(preserve_from)
    database = database.resolve(strict=True)
    if not stat.S_ISREG(database.stat().st_mode):
        raise ValueError("Choose a regular SQLite database file.")
    with ExitStack() as stack:
        archive = stack.enter_context(_private_archive(checkpoint_dir)) if checkpoint_dir else None
        secret = _read_local_file(signing_key, SIGNING_KEY_BYTES, owner_only=True) if signing_key else None
        if secret is not None and len(secret) != SIGNING_KEY_BYTES:
            raise ValueError("Use the private application signing key.")
        mode = "rw" if apply else "ro"
        db = stack.enter_context(closing(sqlite3.connect(database.as_uri() + "?mode=" + mode, uri=True)))
        stack.enter_context(db)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA secure_delete=ON" if apply else "PRAGMA query_only=ON")
        db.execute("BEGIN IMMEDIATE" if apply else "BEGIN")
        protected, verified = _checkpoint_protections(db, now, holds, archive, secret)
        report = expire_resolved_deletion_receipts(db, now=now, protected_request_ids=holds | protected,
                                                  apply=apply, limit=limit)
    return {**report, "checkpointProtected":len(protected), "archiveVerified":verified}


class PrivateParser(argparse.ArgumentParser):
    def error(self, _message):
        self.exit(2, "Provide the private database and --preserve-from list. Use --help for options.\n")


def main(argv=None):
    parser = PrivateParser(description=__doc__)
    parser.add_argument("--database", type=Path, required=True, help="Existing SQLite application database.")
    parser.add_argument("--preserve-from", type=Path, required=True, help="Owner-mode-600 preservation list.")
    parser.add_argument("--checkpoint-dir", type=Path, help="Owner-only directory of archived checkpoints.")
    parser.add_argument("--signing-key", type=Path, help="Matching owner-mode-600 application signing key.")
    parser.add_argument("--limit", type=int, default=MAX_BATCH, help=f"Maximum receipts in the batch (1–{MAX_BATCH}).")
    parser.add_argument("--apply", action="store_true", help="Commit the batch. The default is a read-only preview.")
    args = parser.parse_args(argv)
    try:
        report = expire(args.database, args.preserve_from, checkpoint_dir=args.checkpoint_dir,
                        signing_key=args.signing_key, apply=args.apply, limit=args.limit)
    except (OSError, ValueError, RuntimeError, sqlite3.Error):
        print("Receipt expiry could not complete. Review the private inputs and database state.", file=sys.stderr)
        return 2
    print(json.dumps(report, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
