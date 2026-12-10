"""A labelled rota exercise using the same outbox as real urgent alerts."""
from contextlib import closing
from datetime import datetime, timedelta, timezone
from uuid import uuid4


DRILL_WINDOW = timedelta(minutes=25)
MODES = ("handoff", "delivery")


class SafetyDrill:
    def __init__(self, platform, alerts):
        self.platform = platform
        self.alerts = alerts
        with platform.lock, closing(platform.connect()) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS safety_drills (
                case_id TEXT PRIMARY KEY REFERENCES safety_intake(id),
                expires_at TEXT NOT NULL, acknowledged_by TEXT,
                acknowledged_at TEXT, mode TEXT NOT NULL DEFAULT 'handoff'
            )""")
            columns = {column[1] for column in db.execute("PRAGMA table_info(safety_drills)")}
            if "mode" not in columns:
                db.execute("ALTER TABLE safety_drills ADD COLUMN mode TEXT NOT NULL DEFAULT 'handoff'")

    def _latest(self, db, now):
        row = db.execute("""SELECT d.*,i.created_at FROM safety_drills d
            JOIN safety_intake i ON i.id=d.case_id ORDER BY i.created_at DESC LIMIT 1""").fetchone()
        if not row:
            return None
        deliveries = {}
        for delivery in db.execute("""SELECT tier,next_attempt_at,sent_at,exhausted_at,acknowledged_at
            FROM safety_alert_outbox WHERE case_id=?""", (row["case_id"],)):
            tier = delivery["tier"]
            status = "accepted" if delivery["sent_at"] else "cancelled" if delivery["acknowledged_at"] else (
                "failed" if delivery["exhausted_at"] or row["expires_at"] <= now else "pending")
            deliveries[tier] = {"status":status, "sentAt":delivery["sent_at"],
                                "nextAttemptAt":delivery["next_attempt_at"] if status == "pending" else None}
        return {"id":row["case_id"], "mode":row["mode"], "startedAt":row["created_at"], "expiresAt":row["expires_at"],
                "acknowledgedBy":row["acknowledged_by"], "acknowledgedAt":row["acknowledged_at"],
                "active":not row["acknowledged_at"] and row["expires_at"] > now, "deliveries":deliveries}

    def view(self, actor):
        ready = self.alerts.status()
        with self.platform.lock, closing(self.platform.connect()) as db:
            return {"role":actor, "emailReady":ready["ready"] and ready["workerRunning"],
                    "drill":self._latest(db, datetime.now(timezone.utc).isoformat())}

    def start(self, owner_id, authorize, mode="handoff"):
        if mode not in MODES:
            raise ValueError("Choose a delivery check or a backup escalation test.")
        now = datetime.now(timezone.utc)
        expires = now + DRILL_WINDOW
        if not self.view("primary")["emailReady"]:
            raise ValueError("The email worker must be running before starting a drill.")
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if not authorize(db):
                raise PermissionError("Unlock Owner controls to start the drill.")
            previous = self._latest(db, now.isoformat())
            if previous and previous["active"]:
                return previous
            case = "drill_" + uuid4().hex
            db.execute("""INSERT INTO safety_intake
                (id,reference_hash,kind,link,details,contact,standing,good_faith,created_at,updated_at)
                VALUES (?,?,'rota-drill','','Labelled rota delivery exercise','','',0,?,?)""",
                (case, case, now.isoformat(), now.isoformat()))
            db.execute("INSERT INTO safety_drills(case_id,expires_at,mode) VALUES (?,?,?)",
                       (case, expires.isoformat(), mode))
            self.alerts.enqueue(db, case, now, expires, send_together=mode == "delivery")
            db.execute("""INSERT INTO safety_intake_events(case_id,actor,status,reply,created_at)
                VALUES (?,?,'drill-started','',?)""", (case, owner_id, now.isoformat()))
            return self._latest(db, now.isoformat())

    def acknowledge(self, case_id, actor, user_id):
        if not isinstance(case_id, str):
            raise ValueError("Choose the active safety drill.")
        now = datetime.now(timezone.utc).isoformat()
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            drill = self._latest(db, now)
            if not drill or case_id != drill["id"]:
                raise ValueError("This safety drill is unavailable.")
            if drill["acknowledgedAt"]:
                return drill
            if not drill["active"]:
                raise ValueError("This safety drill has expired.")
            accepted = {tier for tier, delivery in drill["deliveries"].items() if delivery["status"] == "accepted"}
            if drill["mode"] == "delivery" and not {"primary", "backup"} <= accepted:
                raise ValueError("Wait for both test emails before acknowledging the drill.")
            if actor == "backup" and "backup" not in accepted:
                raise ValueError("Wait for the backup alert before acknowledging the drill.")
            db.execute("UPDATE safety_drills SET acknowledged_by=?,acknowledged_at=? WHERE case_id=?", (actor, now, case_id))
            self.alerts.acknowledge(db, case_id, now)
            db.execute("UPDATE safety_intake SET status='closed',updated_at=? WHERE id=?", (now, case_id))
            db.execute("""INSERT INTO safety_intake_events(case_id,actor,status,reply,created_at)
                VALUES (?,?,'drill-acknowledged','',?)""", (case_id, user_id, now))
            return self._latest(db, now)
