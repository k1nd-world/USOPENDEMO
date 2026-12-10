"""Verify and replay the private erasure journal on an offline restore."""
import argparse
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "assets" / "server"))

from account_deletion import AccountDeletion, REQUEST_ID, record_completion
from account_erasure import erase_account, initialize_erasure_schema
from account_erasure_journal import read_records, subject_tag


def reconcile(database, journal, secret, *, apply=False):
    records = list(read_records(journal, secret))
    if not all(REQUEST_ID.fullmatch(record["id"]) for record in records):
        raise ValueError("The erasure journal contains an unexpected request ID.")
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
        matches = 0
        if apply:
            AccountDeletion.initialize(db)
            initialize_erasure_schema(db)
        for record in records:
            user_id = subjects.pop(record["subject"], None)
            if user_id:
                matches += 1
                if apply:
                    erase_account(db, user_id, now=record["resolvedAt"])
            if apply:
                record_completion(db, secret, record)
    return {"verifiedRecords": len(records), "matchedAccounts": matches, "applied": apply}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", required=True, type=Path, help="SQLite database in the offline restore")
    parser.add_argument("--journal", required=True, type=Path, help="Current private erasure journal")
    parser.add_argument("--signing-key", required=True, type=Path, help="Matching private application key")
    parser.add_argument("--apply", action="store_true", help="Apply changes to the offline restore")
    args = parser.parse_args()
    try:
        result = reconcile(args.database, args.journal, args.signing_key.read_bytes(), apply=args.apply)
    except (OSError, PermissionError, ValueError, sqlite3.Error):
        parser.exit(1, "Could not reconcile erasures. Keep the restore offline and check with the privacy lead.\n")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
