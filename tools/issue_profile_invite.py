"""Issue one 24-hour, single-use profile invitation from the host operator console."""
import argparse
from datetime import datetime, timedelta, timezone
import hashlib
from pathlib import Path
import secrets
import sqlite3


def issue(database):
    token = secrets.token_urlsafe(24)
    expires = datetime.now(timezone.utc) + timedelta(hours=24)
    # Open the running app's existing database only. Issuing an invite never seeds users.
    with sqlite3.connect(database.resolve().as_uri() + "?mode=rw", uri=True, timeout=10) as db:
        db.execute("INSERT INTO profile_invitations (token_hash,expires_at) VALUES (?,?)",
                   (hashlib.sha256(token.encode("ascii")).hexdigest(), expires.isoformat()))
    return token


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=Path, required=True, help="Existing SQLite database of the running preview")
    print(issue(parser.parse_args().database))
