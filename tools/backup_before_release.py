"""Make a consistent SQLite recovery copy without printing records or secrets."""

import argparse
from contextlib import closing
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import tempfile


DATABASE = "k1nd_platform_v4_24_1.sqlite3"
SIGNING_KEY = ".k1nd_server_secret"
PUSH_KEY = ".k1nd_web_push_key"


def private_directory(path):
    if path.is_symlink():
        raise ValueError("Use a private backup directory without symlinks.")
    info = path.stat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise ValueError("The backup directory must be private and owned by the operator.")
    return path.resolve()


def make_backup(data_dir, *, archive_directory=None, now=None):
    data_dir = data_dir.resolve(strict=True)
    database = data_dir / DATABASE
    signing_key = data_dir / SIGNING_KEY
    if not database.is_file() or not signing_key.is_file():
        raise ValueError("The existing SQLite database and recovery signing key are required.")

    independent = archive_directory is not None
    if independent:
        destination = private_directory(archive_directory)
        if (destination.is_relative_to(data_dir) or destination.stat().st_dev == data_dir.stat().st_dev):
            raise ValueError("Use a company-controlled encrypted archive on a separate mounted filesystem.")
    else:
        destination = data_dir / "release-backups"
        destination.mkdir(mode=0o700, exist_ok=True)
        destination = private_directory(destination)

    now = now or datetime.now(timezone.utc)
    final = destination / now.strftime("%Y%m%dT%H%M%S%fZ")
    if final.exists():
        raise FileExistsError("A recovery copy already exists for this timestamp.")
    staging = Path(tempfile.mkdtemp(prefix=".incomplete-", dir=destination))
    try:
        copy = staging / DATABASE
        copy.touch(mode=0o600, exist_ok=False)
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as source, \
                closing(sqlite3.connect(copy)) as target:
            source.backup(target)
            if target.execute("PRAGMA journal_mode=DELETE").fetchone()[0] != "delete":
                raise ValueError("The recovery copy could not be converted into a standalone database.")
            if target.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise ValueError("The recovery copy did not pass the SQLite integrity check.")
            if target.execute("PRAGMA foreign_key_check").fetchone() is not None:
                raise ValueError("The recovery copy did not pass the SQLite relationship check.")
        if not independent:
            for key in (signing_key, data_dir / PUSH_KEY):
                if key.is_file():
                    private_key = staging / key.name
                    private_key.touch(mode=0o600, exist_ok=False)
                    shutil.copyfile(key, private_key)
        manifest = {"createdAt": now.isoformat(), "expiresAt": (now + timedelta(days=30)).isoformat(),
                    "scope": "independent-database" if independent else "on-disk-release-recovery",
                    "databaseIntegrity": "ok", "foreignKeys": "ok"}
        info = staging / "backup.json"
        info.touch(mode=0o600, exist_ok=False)
        info.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        for entry in staging.iterdir():
            with entry.open("rb") as source:
                os.fsync(source.fileno())
        staging.rename(final)
        for folder in (final, destination):
            descriptor = os.open(folder, os.O_RDONLY)
            try:
                os.fsync(descriptor)
            finally:
                os.close(descriptor)
    finally:
        if staging.exists():
            shutil.rmtree(staging)
    return manifest, final


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive-directory", type=Path,
                        help="Existing private mount for the independent database copy. Keep matching keys separately.")
    parser.add_argument("--confirm-encrypted-archive", action="store_true",
                        help="Confirm the independent mount is company-controlled and encrypted with a 30-day lifecycle.")
    options = parser.parse_args()
    if bool(options.archive_directory) != options.confirm_encrypted_archive:
        parser.error("Pair the independent destination with --confirm-encrypted-archive after checking its controls.")
    data_dir = os.environ.get("K1ND_DATA_DIR")
    if not data_dir or not Path(data_dir).is_absolute():
        parser.error("Set K1ND_DATA_DIR to the absolute path of the existing service data.")
    try:
        manifest, folder = make_backup(Path(data_dir), archive_directory=options.archive_directory)
    except ValueError as error:
        parser.exit(1, f"Backup stopped. {error}\n")
    except (OSError, sqlite3.Error):
        parser.exit(1, "Backup stopped. Check the database and private destination on the operator's machine.\n")
    print(json.dumps({"backupCreated": True, "databaseIntegrity": manifest["databaseIntegrity"],
                      "scope": manifest["scope"], "expiresAt": manifest["expiresAt"], "copy": folder.name}))


if __name__ == "__main__":
    main()
