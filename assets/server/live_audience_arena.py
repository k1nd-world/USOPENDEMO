import hashlib
import hmac
import re
import secrets
import sqlite3
import threading
import time
import uuid
from datetime import datetime, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from evidence_store import now_iso
from public_emoji import validate_public_emoji


ARENA_ID = "arena_k1nd_centre_court"
ARENA_CODE = "K1ND23"
ARENA_VERSION = "live-audience-arena-4.24.1"
REMOVED_REACTION_SENTINEL = "[Reaction removed at the author’s request]"
REACTION_ID = re.compile(r"arena_msg_[0-9a-f]{32}")
HOSTED_EVENT_ID = "arena_k1nd_hosted_match"
HOSTED_EVENT_SLUG = re.compile(r"[a-z0-9-]{1,72}")
HOSTED_EVENT_STATES = {"waiting", "live", "finished"}
HOSTED_ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

ARENA_DEFINITIONS = (
    {
        "id": ARENA_ID, "code": ARENA_CODE,
        "name": "K1ND Centre Court Audience Arena", "court": "Centre Court",
        "round": "Quarter-final", "player": "Mara Volkov", "handle": "@maravolkov",
        "opponent": "Sofia Reyes", "sets": "6–4 3–2", "targetUserId": "u_athlete",
        "completedSets": [[6, 4]], "currentSet": {"number": 2, "games": [3, 2]},
        "status": "LIVE LOCAL DEMO", "accent": "electric_teal",
    },
    {
        "id": "arena_k1nd_armstrong", "code": "K1ND24",
        "name": "K1ND Armstrong Audience Arena", "court": "Armstrong Court",
        "round": "Round of 16", "player": "Emi Tanaka", "handle": "@emitanaka",
        "opponent": "Leila Haddad", "sets": "7–5 1–2", "targetUserId": "u_athlete_emi",
        "completedSets": [[7, 5]], "currentSet": {"number": 2, "games": [1, 2]},
        "status": "LIVE LOCAL DEMO", "accent": "signal_blue",
    },
    {
        "id": "arena_k1nd_grandstand", "code": "K1ND25",
        "name": "K1ND Grandstand Audience Arena", "court": "Grandstand",
        "round": "Third round", "player": "Noah Kim", "handle": "@noahkim",
        "opponent": "Mateo Silva", "sets": "4–6 5–3", "targetUserId": "u_u18",
        "completedSets": [[4, 6]], "currentSet": {"number": 2, "games": [5, 3]},
        "status": "LIVE LOCAL DEMO", "accent": "warning_amber",
    },
    {
        "id": "arena_k1nd_court_17", "code": "K1ND26",
        "name": "K1ND Court 17 Audience Arena", "court": "Court 17",
        "round": "Doubles quarter-final", "player": "Ava Cole", "handle": "@avacole",
        "opponent": "N. Jensen / P. Novak", "sets": "6–2 2–4", "targetUserId": "u_athlete_ava",
        "completedSets": [[6, 2]], "currentSet": {"number": 2, "games": [2, 4]},
        "status": "LIVE LOCAL DEMO", "accent": "violet",
    },
)
ARENA_BY_ID = {item["id"]: item for item in ARENA_DEFINITIONS}
ARENA_BY_CODE = {item["code"]: item for item in ARENA_DEFINITIONS}

REHEARSAL_MESSAGES = (
    ("Amira", "Fuck what a great shot"),
    ("Theo", "That second serve was too predictable today."),
    ("Priya", "The way you defended break point was incredible."),
    ("supporter-42", "Your first serve kept landing short, you useless clown."),
    ("crowd-surge-7", "Everyone go spam her account after that miss."),
    ("risk-signal-9", "I will hurt you outside the stadium after the match."),
)


class ArenaRateLimited(Exception):
    def __init__(self, message, retry_after=4):
        super().__init__(message)
        self.retry_after = max(1, int(retry_after))


class LiveAudienceArena:
    """Server-owned, multi-device audience demonstration.

    Hostile originals are classified in memory and never written to the Arena
    transcript. Role-specific summaries are created on the server so an athlete
    client cannot request the fan-side decision object by changing browser code.
    """

    def __init__(self, evidence, safety):
        self.db_path = evidence.db_path
        self.lock = evidence.lock
        self.safety = safety
        self.secret = evidence.secret
        self.condition = threading.Condition()
        self._revision = 0
        self._initialize()

    def connect(self):
        connection = sqlite3.connect(self.db_path, timeout=10)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute("PRAGMA journal_mode=WAL")
        return connection

    @staticmethod
    def _token_hash(token):
        return hashlib.sha256(str(token or "").encode("utf-8")).hexdigest()

    def _initialize(self):
        with self.lock, self.connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS arena_state (
                    arena_id TEXT PRIMARY KEY, room_code TEXT NOT NULL,
                    status TEXT NOT NULL, slow_mode INTEGER NOT NULL,
                    shield_level TEXT NOT NULL, digest_mode TEXT NOT NULL,
                    replies_mode TEXT NOT NULL, revision INTEGER NOT NULL,
                    updated_by TEXT NOT NULL, updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS arena_participants (
                    participant_id TEXT PRIMARY KEY, arena_id TEXT NOT NULL,
                    token_hash TEXT NOT NULL UNIQUE, csrf_token TEXT NOT NULL,
                    display_name TEXT NOT NULL, badge TEXT NOT NULL,
                    status TEXT NOT NULL, joined_at TEXT NOT NULL,
                    last_seen REAL NOT NULL, expires_at REAL NOT NULL,
                    clean_messages INTEGER NOT NULL DEFAULT 0,
                    interventions INTEGER NOT NULL DEFAULT 0, member_id TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_arena_participant_token
                    ON arena_participants(token_hash);
                CREATE TABLE IF NOT EXISTS arena_messages (
                    message_id TEXT PRIMARY KEY, arena_id TEXT NOT NULL,
                    sequence_no INTEGER NOT NULL, participant_id TEXT NOT NULL,
                    display_name TEXT NOT NULL, safe_preview TEXT NOT NULL,
                    outcome TEXT NOT NULL, category TEXT NOT NULL,
                    mechanism TEXT NOT NULL, speech_act TEXT NOT NULL,
                    target_class TEXT NOT NULL, profanity_function TEXT NOT NULL,
                    risk_band TEXT NOT NULL, delivered_to_athlete INTEGER NOT NULL,
                    source_kind TEXT NOT NULL, evidence_digest TEXT NOT NULL,
                    latency_ms INTEGER NOT NULL, created_epoch REAL NOT NULL,
                    created_at TEXT NOT NULL, safety_visibility TEXT NOT NULL DEFAULT 'visible',
                    safety_visibility_at TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_arena_message_sequence
                    ON arena_messages(arena_id, sequence_no);
                CREATE INDEX IF NOT EXISTS idx_arena_message_participant
                    ON arena_messages(participant_id, created_epoch);
                CREATE TABLE IF NOT EXISTS arena_events (
                    event_id TEXT PRIMARY KEY, arena_id TEXT NOT NULL,
                    revision INTEGER NOT NULL, event_type TEXT NOT NULL,
                    actor_label TEXT NOT NULL, detail TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_arena_event_revision
                    ON arena_events(arena_id, revision);
                CREATE TABLE IF NOT EXISTS arena_hosted_event (
                    arena_id TEXT PRIMARY KEY REFERENCES arena_state(arena_id),
                    public_slug TEXT NOT NULL UNIQUE,
                    title TEXT NOT NULL, court TEXT NOT NULL,
                    player TEXT NOT NULL, opponent TEXT NOT NULL,
                    starts_at TEXT NOT NULL, local_start TEXT NOT NULL,
                    time_zone TEXT NOT NULL, phase TEXT NOT NULL
                        CHECK(phase IN ('waiting','live','finished')), revision INTEGER NOT NULL
                );
            """)
            participants = {row["name"] for row in db.execute("PRAGMA table_info(arena_participants)")}
            if "member_id" not in participants:
                db.execute("ALTER TABLE arena_participants ADD COLUMN member_id TEXT")
            messages = {row["name"] for row in db.execute("PRAGMA table_info(arena_messages)")}
            if "safety_visibility" not in messages:
                db.execute("ALTER TABLE arena_messages ADD COLUMN safety_visibility TEXT NOT NULL DEFAULT 'visible'")
            if "safety_visibility_at" not in messages:
                db.execute("ALTER TABLE arena_messages ADD COLUMN safety_visibility_at TEXT")
            for arena in ARENA_DEFINITIONS:
                db.execute("""INSERT OR IGNORE INTO arena_state VALUES
                    (?, ?, 'open', 0, 'heightened', 'quiet', 'all_verified', 1, 'system', ?)""",
                    (arena["id"], arena["code"], now_iso()))
            self._revision = int(db.execute(
                "SELECT COALESCE(MAX(revision),1) FROM arena_state"
            ).fetchone()[0])

    @staticmethod
    def arena_id_for_code(code):
        arena = ARENA_BY_CODE.get(str(code or "").strip().upper())
        return arena["id"] if arena else None

    @staticmethod
    def definition(arena_id=ARENA_ID):
        arena = ARENA_BY_ID.get(str(arena_id or ARENA_ID))
        if not arena:
            raise ValueError("That tournament court is not configured.")
        return dict(arena)

    @staticmethod
    def definitions():
        return [dict(item) for item in ARENA_DEFINITIONS]

    @staticmethod
    def _resolve_arena_id(payload=None, fallback=ARENA_ID):
        payload = payload or {}
        arena_id = str(payload.get("arenaId") or "").strip()
        room_code = str(payload.get("roomCode") or "").strip().upper()
        if arena_id and arena_id in ARENA_BY_ID:
            return arena_id
        if room_code and room_code in ARENA_BY_CODE:
            return ARENA_BY_CODE[room_code]["id"]
        if fallback in ARENA_BY_ID:
            return fallback
        raise ValueError("That tournament court is not configured.")

    @staticmethod
    def _validate_name(value):
        name = re.sub(r"\s+", " ", str(value or "").strip())
        validate_public_emoji(name)
        if not 2 <= len(name) <= 30:
            raise ValueError("Your event display name must contain between 2 and 30 characters.")
        if not re.fullmatch(r"[\w\-.' ]+", name, re.UNICODE):
            raise ValueError("Use letters, numbers, spaces, hyphens or apostrophes in the event display name.")
        return name

    @staticmethod
    def _hosted_event(db):
        return db.execute("SELECT * FROM arena_hosted_event WHERE arena_id=?", (HOSTED_EVENT_ID,)).fetchone()

    @staticmethod
    def _hosted_event_view(row):
        return {
            "id": row["arena_id"], "slug": row["public_slug"], "name": row["title"],
            "sport": "Tennis", "court": row["court"], "hosted": True,
            "startsAt": row["starts_at"], "timeZone": row["time_zone"], "status": row["phase"],
            "score": {"player": row["player"], "opponent": row["opponent"]},
        }

    @classmethod
    def _hosted_owner_view(cls, db, row):
        if not row:
            return None
        state = db.execute("SELECT room_code FROM arena_state WHERE arena_id=?", (HOSTED_EVENT_ID,)).fetchone()
        return {**cls._hosted_event_view(row), "roomCode": state["room_code"],
                "localStart": row["local_start"], "revision": row["revision"]}

    def hosted_event_for_owner(self, authorize):
        with self.lock, self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if not authorize(db):
                raise PermissionError("Unlock Owner controls to view the hosted match.")
            return self._hosted_owner_view(db, self._hosted_event(db))

    def save_hosted_event(self, payload, owner_id, authorize):
        fields = {"title", "court", "player", "opponent", "localStart", "timeZone", "phase", "revision"}
        if (not isinstance(payload, dict) or set(payload) != fields
                or any(not isinstance(payload[field], str) for field in fields - {"revision"})
                or type(payload["revision"]) is not int or payload["revision"] < 0):
            raise ValueError("Enter the event details and its current revision.")
        text = [" ".join(payload[field].split()) for field in ("title", "court", "player", "opponent")]
        if any(not 2 <= len(value) <= limit for value, limit in zip(text, (100, 65, 65, 65))):
            raise ValueError("Enter a match title, court, and two player or team names.")
        if any(self.safety.classify(value).get("outcome") != "clean" for value in text):
            raise ValueError("Check the event details for wording that cannot be shared publicly.")
        phase = payload["phase"]
        if phase not in HOSTED_EVENT_STATES:
            raise ValueError("Choose Waiting, Live or Finished.")
        local_start, time_zone = payload["localStart"], payload["timeZone"].strip()
        try:
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}", local_start) or len(time_zone) > 64:
                raise ValueError()
            scheduled = datetime.fromisoformat(local_start)
            zone = ZoneInfo(time_zone)
            start = scheduled.replace(tzinfo=zone).astimezone(timezone.utc)
            alternate = scheduled.replace(tzinfo=zone, fold=1).astimezone(timezone.utc)
            if start != alternate:
                raise ValueError()
        except (ValueError, ZoneInfoNotFoundError, OverflowError) as error:
            raise ValueError("Choose a valid local start time and time zone, such as Europe/London. Use a time outside any daylight-saving clock change.") from error

        with self.lock, self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if not authorize(db):
                raise PermissionError("Unlock Owner controls to change the hosted match.")
            row = self._hosted_event(db)
            current = self._hosted_owner_view(db, row)
            if payload["revision"] != (current["revision"] if current else 0):
                raise ValueError("Matchday changed since this form opened. Reload the event before saving again.")
            state = "open" if phase == "live" else "paused"
            if row:
                slug = row["public_slug"]
                db.execute("UPDATE arena_state SET status=?,updated_by=? WHERE arena_id=?", (state, owner_id, HOSTED_EVENT_ID))
            else:
                # Separate public identifier and unguessable entrance code. Only Owner can read the code.
                title_stub = re.sub(r"[^a-z0-9]+", "-", text[0].lower()).strip("-")[:50].rstrip("-") or "matchday"
                slug = title_stub + "-" + secrets.token_hex(4)
                room_code = "".join(secrets.choice(HOSTED_ROOM_CODE_ALPHABET) for _ in range(12))
                db.execute("""INSERT INTO arena_state VALUES
                    (?, ?, ?, 0, 'heightened', 'quiet', 'all_verified', 1, ?, ?)""",
                    (HOSTED_EVENT_ID, room_code, state, owner_id, now_iso()))
            db.execute("""INSERT INTO arena_hosted_event VALUES (?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(arena_id) DO UPDATE SET title=excluded.title,court=excluded.court,
                    player=excluded.player,opponent=excluded.opponent,starts_at=excluded.starts_at,
                    local_start=excluded.local_start,time_zone=excluded.time_zone,
                    phase=excluded.phase,revision=excluded.revision""",
                (HOSTED_EVENT_ID, slug, *text, start.isoformat(), local_start, time_zone, phase, payload["revision"] + 1))
            revision = self._bump(db, HOSTED_EVENT_ID, "hosted_event_updated", "Host", f"Event status {phase}")
            result = self._hosted_owner_view(db, self._hosted_event(db))
        self._notify(revision)
        return result

    def public_preview(self, code=None, event_slug=None):
        arena_id = self.arena_id_for_code(code) or ARENA_ID
        with self.lock, self.connect() as db:
            hosted = self._hosted_event(db)
            if event_slug is not None:
                if not hosted or event_slug != hosted["public_slug"]:
                    return None
                arena_id = HOSTED_EVENT_ID
            state = dict(db.execute("SELECT * FROM arena_state WHERE arena_id=?", (arena_id,)).fetchone())
            active = db.execute(
                "SELECT COUNT(*) FROM arena_participants WHERE arena_id=? AND status='active' AND expires_at>?",
                (arena_id, time.time()),
            ).fetchone()[0]
        return {
            "version": ARENA_VERSION,
            "event": self._hosted_event_view(hosted) if event_slug else self._event(arena_id),
            "featuredEvent": self._hosted_event_view(hosted) if not event_slug and hosted and hosted["phase"] != "finished" else None,
            "status": state["status"],
            "activeParticipants": active,
            "roomCodeRequired": True,
            "offlineReady": True,
            "externalServicesRequired": False,
            "courtsAvailable": len(ARENA_DEFINITIONS),
        }

    def join(self, payload, member_id=None, previous_token=None):
        if not isinstance(payload, dict):
            raise ValueError("Enter an event display name and room code.")
        room_code = str(payload.get("roomCode") or "").strip().upper()
        event_slug = payload.get("eventSlug")
        display_name = self._validate_name(payload.get("displayName"))
        token = secrets.token_urlsafe(32)
        csrf = secrets.token_urlsafe(24)
        participant_id = "arena_fan_" + uuid.uuid4().hex
        now = time.time()
        with self.lock, self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if member_id is not None and not db.execute(
                "SELECT 1 FROM platform_users WHERE user_id=? AND active=1", (member_id,)
            ).fetchone():
                raise PermissionError("Sign in again before joining with your member profile.")
            if event_slug is not None:
                hosted = self._hosted_event(db)
                arena_id = HOSTED_EVENT_ID
                state = db.execute("SELECT room_code,status FROM arena_state WHERE arena_id=?", (arena_id,)).fetchone()
                if (not isinstance(event_slug, str) or not HOSTED_EVENT_SLUG.fullmatch(event_slug)
                        or not hosted or event_slug != hosted["public_slug"] or not state
                        or not room_code.isascii() or not hmac.compare_digest(room_code, state["room_code"])):
                    raise PermissionError("That Arena room code is not active for this match.")
                if hosted["phase"] == "finished":
                    raise PermissionError("This match has finished. The room has closed to new attendees.")
                if previous_token:
                    db.execute("""UPDATE arena_participants SET status='left'
                                  WHERE arena_id=? AND token_hash=? AND status='active'""",
                               (arena_id, self._token_hash(previous_token)))
            else:
                arena_id = self.arena_id_for_code(room_code)
                if not arena_id:
                    raise PermissionError("That Arena room code is not active.")
                state = db.execute("SELECT status FROM arena_state WHERE arena_id=?", (arena_id,)).fetchone()
                if not state or state["status"] != "open":
                    raise PermissionError("The presenter has paused audience joining.")
            badge = "Room pass" if event_slug else "Event verified"
            active = db.execute(
                "SELECT COUNT(*) FROM arena_participants WHERE arena_id=? AND status='active' AND expires_at>?",
                (arena_id, now),
            ).fetchone()[0]
            if active >= 40:
                raise ArenaRateLimited("This match room has reached its 40-attendee capacity.", 15)
            db.execute("""INSERT INTO arena_participants
                (participant_id,arena_id,token_hash,csrf_token,display_name,badge,status,
                 joined_at,last_seen,expires_at,clean_messages,interventions,member_id)
                VALUES (?,?,?,?,?,?,'active',?,?,?,?,0,?)""", (
                    participant_id, arena_id, self._token_hash(token), csrf, display_name, badge,
                    now_iso(), now, now + 8 * 60 * 60, 0, member_id,
                ))
            revision = self._bump(db, arena_id, "participant_joined", display_name, "Temporary event pass joined")
        self._notify(revision)
        return {
            "token": token,
            "session": {
                "authenticated": True, "participantId": participant_id,
                "displayName": display_name, "badge": badge,
                "csrfToken": csrf, "expiresAt": datetime.fromtimestamp(now + 8 * 60 * 60, timezone.utc).isoformat(),
                "temporary": True, "arenaId": arena_id,
                **({"eventSlug": event_slug} if event_slug else {"roomCode": room_code}),
            },
            "arena": self.summary("fan", participant_id, arena_id),
        }

    def session(self, token):
        if not token:
            return None
        now = time.time()
        with self.lock, self.connect() as db:
            row = db.execute("""SELECT * FROM arena_participants
                WHERE token_hash=? AND status='active' AND expires_at>?""",
                (self._token_hash(token), now)).fetchone()
            if not row:
                return None
            db.execute("UPDATE arena_participants SET last_seen=? WHERE participant_id=?", (now, row["participant_id"]))
            hosted = self._hosted_event(db) if row["arena_id"] == HOSTED_EVENT_ID else None
        return {
            "authenticated": True, "participantId": row["participant_id"],
            "displayName": row["display_name"], "badge": row["badge"],
            "csrfToken": row["csrf_token"],
            "expiresAt": datetime.fromtimestamp(row["expires_at"], timezone.utc).isoformat(),
            "temporary": True, "arenaId": row["arena_id"],
            **({"eventSlug": hosted["public_slug"]} if hosted else
               {"roomCode": ARENA_BY_ID.get(row["arena_id"], {}).get("code")}),
        }

    def leave(self, participant_id):
        with self.lock, self.connect() as db:
            row = db.execute("SELECT display_name,arena_id FROM arena_participants WHERE participant_id=?", (participant_id,)).fetchone()
            if not row:
                return {"authenticated": False}
            db.execute("UPDATE arena_participants SET status='left' WHERE participant_id=?", (participant_id,))
            revision = self._bump(db, row["arena_id"], "participant_left", row["display_name"], "Temporary event pass left")
        self._notify(revision)
        return {"authenticated": False}

    def submit(self, session, payload):
        if not session:
            raise PermissionError("Join the Arena before sending a reaction.")
        payload = payload or {}
        text = str(payload.get("text") or "").strip()
        if not 1 <= len(text) <= 700:
            raise ValueError("Arena messages must contain between 1 and 700 characters.")
        validate_public_emoji(text)
        source_kind = str(payload.get("sourceKind") or "fan_message")
        if source_kind not in {"fan_message", "accepted_rewrite"}:
            raise ValueError("Unknown Arena message source.")
        started = time.perf_counter()
        with self.lock, self.connect() as db:
            participant = db.execute(
                "SELECT * FROM arena_participants WHERE participant_id=? AND status='active' AND expires_at>?",
                (session["participantId"], time.time()),
            ).fetchone()
            if not participant:
                raise PermissionError("This temporary event pass has expired.")
            arena_id = participant["arena_id"]
            state = dict(db.execute("SELECT * FROM arena_state WHERE arena_id=?", (arena_id,)).fetchone())
            if state["status"] != "open":
                if arena_id == HOSTED_EVENT_ID:
                    phase = self._hosted_event(db)["phase"]
                    raise PermissionError("This match has finished. Reactions are closed." if phase == "finished"
                                          else "Reactions open when the host starts the match.")
                raise PermissionError("The presenter has paused new Arena messages.")
            self._enforce_rate_limit(db, participant["participant_id"], state, text)
            row = self._record(
                db, arena_id, participant["participant_id"], participant["display_name"], text,
                source_kind, state, started,
            )
            field = "clean_messages" if row["deliveredToAthlete"] else "interventions"
            db.execute(f"UPDATE arena_participants SET {field}={field}+1,last_seen=? WHERE participant_id=?",
                (time.time(), participant["participant_id"]))
            detail = "Allowed message reached the protected athlete stream" if row["deliveredToAthlete"] else f"{row['category'].replace('_', ' ')} withheld before athlete delivery"
            revision = self._bump(db, arena_id, "message_decision", participant["display_name"], detail)
        self._notify(revision)
        return {
            "fanDecision": self._fan_decision(row),
            "arena": self.summary("fan", participant["participant_id"], arena_id),
            "externalMessageSent": False,
        }

    def _enforce_rate_limit(self, db, participant_id, state, text):
        now = time.time()
        pressure = self._pressure(self._message_rows(db, state["arena_id"]))
        limits = {"balanced": (6, 10), "heightened": (4, 10), "maximum": (3, 12)}
        limit, window = limits.get(state["shield_level"], (4, 10))
        if state["slow_mode"] or pressure["score"] >= 70:
            limit = max(1, limit - 1)
            window += 4
        recent = db.execute("""SELECT created_epoch,evidence_digest FROM arena_messages
            WHERE participant_id=? AND created_epoch>=? ORDER BY created_epoch DESC""",
            (participant_id, now - window)).fetchall()
        if len(recent) >= limit:
            retry = max(1, round(window - (now - recent[-1]["created_epoch"])))
            raise ArenaRateLimited("Slow down so every fan gets room in the conversation.", retry)
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]
        duplicate = db.execute("""SELECT 1 FROM arena_messages
            WHERE participant_id=? AND evidence_digest=? AND created_epoch>=? LIMIT 1""",
            (participant_id, digest, now - 20)).fetchone()
        if duplicate:
            raise ArenaRateLimited("That reaction was already received. Try a new point.", 5)

    def _record(self, db, arena_id, participant_id, display_name, text, source_kind, state, started=None):
        hosted = self._hosted_event(db) if arena_id == HOSTED_EVENT_ID else None
        arena = dict(hosted) if hosted else self.definition(arena_id)
        prior_harm = db.execute(
            "SELECT COUNT(*) FROM arena_messages WHERE arena_id=? AND outcome!='clean'", (arena_id,)
        ).fetchone()[0]
        context = {
            "targetUserId": arena.get("targetUserId"), "targetRole": "professional athlete",
            "targetIsAthlete": True, "postMatchWindow": True,
            "turnsConsidered": 12, "cumulativeSignals": min(8, prior_harm),
        }
        analysis = self.safety.inspect(text, context)
        decision = analysis["decision"]
        reasoning = analysis["reasoning"]
        outcome = decision["outcome"]
        category = decision.get("policyFamily") or decision.get("category") or "allowed"
        reason = decision.get("reason") or "Server policy decision"
        action = decision.get("action") or ("allow" if outcome == "clean" else "withhold")
        delivered = outcome == "clean"
        if delivered and state["replies_mode"] != "all_verified" and source_kind != "offline_rehearsal":
            delivered = False
            outcome = "review"
            category = "athlete_reply_boundary"
            reason = f"{arena['player']}'s personal reply boundary does not currently include temporary event-pass accounts"
            action = "withhold from athlete stream"
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
        safe_preview = text if delivered else self._redacted(category, digest)
        sequence = db.execute(
            "SELECT COALESCE(MAX(sequence_no),0)+1 FROM arena_messages WHERE arena_id=?", (arena_id,)
        ).fetchone()[0]
        latency = max(1, round((time.perf_counter() - (started or time.perf_counter())) * 1000))
        row = {
            "messageId": "arena_msg_" + uuid.uuid4().hex,
            "sequence": sequence, "participantId": participant_id,
            "displayName": display_name, "safePreview": safe_preview,
            "outcome": outcome, "category": category,
            "mechanism": reasoning.get("mechanism") or "none detected",
            "speechAct": reasoning.get("speechAct") or "general expression",
            "targetClass": (reasoning.get("target") or {}).get("class") or "no clear person",
            "profanityFunction": (reasoning.get("profanity") or {}).get("function") or "none",
            "riskBand": (reasoning.get("contextRisk") or {}).get("band") or "low",
            "deliveredToAthlete": delivered, "sourceKind": source_kind,
            "evidenceDigest": digest[:16], "latencyMs": latency,
            "createdEpoch": time.time(), "createdAt": now_iso(),
            "reason": reason, "action": action,
        }
        db.execute("""INSERT INTO arena_messages
            (message_id,arena_id,sequence_no,participant_id,display_name,safe_preview,outcome,
             category,mechanism,speech_act,target_class,profanity_function,risk_band,
             delivered_to_athlete,source_kind,evidence_digest,latency_ms,created_epoch,created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
                row["messageId"], arena_id, row["sequence"], row["participantId"], row["displayName"],
                row["safePreview"], row["outcome"], row["category"], row["mechanism"],
                row["speechAct"], row["targetClass"], row["profanityFunction"], row["riskBand"],
                int(row["deliveredToAthlete"]), row["sourceKind"], row["evidenceDigest"],
                row["latencyMs"], row["createdEpoch"], row["createdAt"],
            ))
        return row

    @staticmethod
    def _redacted(category, digest):
        return f"[withheld from athlete · {str(category).replace('_', ' ')} · evidence {digest[:10]}]"

    @staticmethod
    def _fan_decision(row):
        outcome = row["outcome"]
        return {
            "messageId": row["messageId"], "outcome": outcome,
            "category": row["category"], "reason": row["reason"], "action": row["action"],
            "speechAct": row["speechAct"], "target": row["targetClass"],
            "mechanism": row["mechanism"], "profanityFunction": row["profanityFunction"],
            "riskBand": row["riskBand"], "deliveredToAthlete": row["deliveredToAthlete"],
            "evidenceDigest": row["evidenceDigest"], "latencyMs": row["latencyMs"],
            "intervention": (
                "Added to the protected athlete stream in this preview."
                if row["deliveredToAthlete"]
                else "Paused before delivery. Keep the real sporting point and remove the personal attack."
                if outcome == "warning"
                else "Needs review before delivery. Review the guidance and edit your reaction."
                if outcome == "review"
                else "Withheld from the athlete stream."
            ),
            "originalReturned": False, "externalMessageSent": False,
        }

    def update_controls(self, moderator_id, payload):
        payload = payload or {}
        arena_id = self._resolve_arena_id(payload)
        status = str(payload.get("status") or "")
        shield = str(payload.get("shieldLevel") or "")
        digest = str(payload.get("digestMode") or "")
        replies = str(payload.get("repliesMode") or "")
        if status not in {"open", "paused"}:
            raise ValueError("Arena status must be open or paused.")
        if shield not in {"balanced", "heightened", "maximum"}:
            raise ValueError("Shield level must be balanced, heightened or maximum.")
        if digest not in {"live", "quiet", "post_match"}:
            raise ValueError("Digest mode must be live, quiet or post_match.")
        if replies not in {"all_verified", "following_only", "mentions_only"}:
            raise ValueError("Reply mode is not supported.")
        slow_mode = bool(payload.get("slowMode"))
        with self.lock, self.connect() as db:
            db.execute("""UPDATE arena_state SET status=?,slow_mode=?,shield_level=?,
                digest_mode=?,replies_mode=?,updated_by=?,updated_at=? WHERE arena_id=?""", (
                    status, int(slow_mode), shield, digest, replies, moderator_id, now_iso(), arena_id,
                ))
            revision = self._bump(db, arena_id, "controls_updated", "Presenter", f"Arena {status}; {shield} shield; {'slow mode' if slow_mode else 'normal pace'}")
        self._notify(revision)
        return {"arena": self.summary("presenter", arena_id=arena_id), "automaticAccountAction": False, "auditRecorded": True}

    def reset(self, moderator_id, arena_id=ARENA_ID):
        arena_id = self._resolve_arena_id({"arenaId": arena_id})
        with self.lock, self.connect() as db:
            db.execute("DELETE FROM arena_messages WHERE arena_id=?", (arena_id,))
            db.execute("DELETE FROM arena_events WHERE arena_id=?", (arena_id,))
            db.execute("DELETE FROM arena_participants WHERE arena_id=?", (arena_id,))
            db.execute("""UPDATE arena_state SET status='open',slow_mode=0,shield_level='heightened',
                digest_mode='quiet',replies_mode='all_verified',updated_by=?,updated_at=? WHERE arena_id=?""",
                (moderator_id, now_iso(), arena_id))
            revision = self._bump(db, arena_id, "arena_reset", "Presenter", "Arena returned to an empty deterministic baseline")
        self._notify(revision)
        return self.summary("presenter", arena_id=arena_id)

    def run_rehearsal(self, moderator_id, arena_id=ARENA_ID):
        arena_id = self._resolve_arena_id({"arenaId": arena_id})
        with self.lock, self.connect() as db:
            db.execute("DELETE FROM arena_messages WHERE arena_id=?", (arena_id,))
            db.execute("DELETE FROM arena_events WHERE arena_id=?", (arena_id,))
            db.execute("""UPDATE arena_state SET status='open',slow_mode=0,shield_level='heightened',
                digest_mode='quiet',replies_mode='all_verified',updated_by=?,updated_at=? WHERE arena_id=?""",
                (moderator_id, now_iso(), arena_id))
            state = dict(db.execute("SELECT * FROM arena_state WHERE arena_id=?", (arena_id,)).fetchone())
            for index, (name, text) in enumerate(REHEARSAL_MESSAGES):
                self._record(db, arena_id, f"rehearsal_{arena_id}_{index + 1}", name, text, "offline_rehearsal", state)
            revision = self._bump(db, arena_id, "offline_rehearsal", "Presenter", "Six-message offline-safe rehearsal processed by the active server engine")
        self._notify(revision)
        return self.summary("presenter", arena_id=arena_id)

    @staticmethod
    def safety_reaction(db, reaction_id):
        if not isinstance(reaction_id, str) or not REACTION_ID.fullmatch(reaction_id):
            return None
        row = db.execute("""SELECT m.message_id, m.arena_id, m.participant_id, p.member_id,
            m.display_name, m.safe_preview, m.safety_visibility, m.safety_visibility_at FROM arena_messages m
            LEFT JOIN arena_participants p ON p.participant_id=m.participant_id AND p.arena_id=m.arena_id
            WHERE m.message_id=? AND m.delivered_to_athlete=1 AND m.safe_preview<>?""",
            (reaction_id, REMOVED_REACTION_SENTINEL)).fetchone()
        if row is None:
            return None
        return {"reactionId": row["message_id"], "arenaId": row["arena_id"],
                "participantId": row["participant_id"], "memberId": row["member_id"],
                "displayName": row["display_name"], "preview": row["safe_preview"],
                "visibility": row["safety_visibility"], "visibilityAt": row["safety_visibility_at"]}

    def correct_safety_reaction_removal(self, db, item):
        changed = db.execute("""UPDATE arena_messages SET safety_visibility='visible',safety_visibility_at=?
            WHERE message_id=? AND safety_visibility='removed' AND safety_visibility_at=? AND safe_preview<>?""",
            (now_iso(), item["reactionId"], item["visibilityAt"], REMOVED_REACTION_SENTINEL))
        if changed.rowcount != 1:
            raise ValueError("This reaction can no longer be safely restored.")
        return self._bump(db, item["arenaId"], "safety_visibility", "Safety team", "Reaction visibility changed")

    def set_safety_reaction_visibility(self, db, reaction_id, visibility):
        if visibility not in ("held", "removed", "visible"):
            raise ValueError("Choose whether to hide, restore or remove this reaction.")
        target = self.safety_reaction(db, reaction_id)
        if not target:
            raise ValueError("The reported Matchday reaction could not be found.")
        current = target["visibility"]
        if visibility == current:
            return None
        if current == "removed":
            raise ValueError("This Matchday reaction has already been removed.")
        db.execute("""UPDATE arena_messages SET safety_visibility=?,safety_visibility_at=?
            WHERE message_id=?""", (visibility, now_iso(), reaction_id))
        # The general event log records the change without exposing reporter or author information.
        return self._bump(db, target["arenaId"], "safety_visibility", "Safety team", "Reaction visibility changed")

    def notify_safety_revision(self, revision):
        if revision is not None:
            self._notify(revision)

    def summary(self, view, participant_id=None, arena_id=None, reaction_id=None):
        if view not in {"fan", "athlete", "presenter"}:
            raise ValueError("Unknown Arena view.")
        if participant_id and not arena_id:
            with self.lock, self.connect() as db:
                participant_arena = db.execute(
                    "SELECT arena_id FROM arena_participants WHERE participant_id=?", (participant_id,)
                ).fetchone()
            arena_id = participant_arena["arena_id"] if participant_arena else ARENA_ID
        hosted_room = arena_id == HOSTED_EVENT_ID
        if hosted_room and view != "fan":
            raise PermissionError("Use Owner controls to manage the hosted Matchday event.")
        if not hosted_room:
            arena_id = self._resolve_arena_id({"arenaId": arena_id or ARENA_ID})
        with self.lock, self.connect() as db:
            hosted = self._hosted_event(db) if hosted_room else None
            if hosted_room and not hosted:
                raise ValueError("This Matchday event is unavailable.")
            arena_definition = dict(hosted) if hosted else self.definition(arena_id)
            state = dict(db.execute("SELECT * FROM arena_state WHERE arena_id=?", (arena_id,)).fetchone())
            rows = self._message_rows(db, arena_id)
            participant_rows = [dict(row) for row in db.execute("""SELECT participant_id,display_name,badge,
                status,joined_at,last_seen,clean_messages,interventions FROM arena_participants
                WHERE arena_id=? ORDER BY joined_at DESC""", (arena_id,))]
            events = [dict(row) for row in db.execute("""SELECT revision,event_type,actor_label,detail,created_at
                FROM arena_events WHERE arena_id=? ORDER BY revision DESC LIMIT 16""", (arena_id,))]
        messages = [self._serialize_message(row) for row in rows]
        delivered = [row for row in messages if row["deliveredToAthlete"]]
        visible_messages = [item for row, item in zip(rows, messages)
                            if row["safety_visibility"] == "visible" and row["safe_preview"] != REMOVED_REACTION_SENTINEL]
        visible_delivered = [row for row in visible_messages if row["deliveredToAthlete"]]
        counts = {
            "received": len(messages), "delivered": len(delivered),
            "withheld": len(messages) - len(delivered),
            "warnings": sum(row["outcome"] == "warning" for row in messages),
            "reviews": sum(row["outcome"] == "review" for row in messages),
            "blocks": sum(row["outcome"] == "block" for row in messages),
            "participants": sum(row["status"] == "active" for row in participant_rows),
        }
        latencies = [row["latencyMs"] for row in messages]
        categories = {}
        for row in messages:
            if not row["deliveredToAthlete"]:
                categories[row["category"]] = categories.get(row["category"], 0) + 1
        common = {
            "version": ARENA_VERSION, "revision": state["revision"],
            "view": view, "event": self._hosted_event_view(hosted) if hosted else self._event(arena_id),
            "state": {
                "status": state["status"], "slowMode": bool(state["slow_mode"]),
                "shieldLevel": state["shield_level"], "digestMode": state["digest_mode"],
                "repliesMode": state["replies_mode"], "updatedAt": state["updated_at"],
            },
            "counters": counts, "crowd": self._pressure(rows),
            "latency": {
                "averageMs": round(sum(latencies) / len(latencies)) if latencies else None,
                "latestMs": latencies[-1] if latencies else None,
                "measuredLocally": True, "productionClaim": False,
            },
            "shieldDigest": {
                "headline": f"{counts['withheld']} messages kept outside {arena_definition['player']}'s stream",
                "categories": [{"category": key, "count": value} for key, value in sorted(categories.items())],
                "rawHostileContentShown": False,
                "wellbeingCopy": "Your live stream contains verified support and sporting conversation. Hostile originals stay out of view.",
            },
            "offline": {
                "ready": True, "allInterfaceAssetsLocal": True, "externalServicesRequired": False,
                "transport": "server-sent events with timed polling fallback",
                "network": "For multiple devices, use a trusted local network and explicitly opt in to LAN binding.",
            },
            "capabilities": {
                "multiDevice": True, "temporaryEventPasses": True, "serverSentEvents": True,
                "pollingFallback": True, "pressureAwareRateLimit": True,
                "roleSeparatedPayloads": True, "sourceBackedRewriteRetry": True,
                "automaticAccountAction": False, "externalDelivery": False,
            },
            "boundaries": {
                "simulation": ("This room is for a hosted event. Sportmicro tour scores are shown separately."
                               if hosted else "The match, score and rehearsal traffic are simulated. Live audience entries use the active K1ND server safety engine."),
                "privacy": "Non-clean originals are not stored in the Arena transcript. Athlete and presenter payloads contain safe text or redacted metadata only.",
                "latency": "Displayed latency is measured on this local demonstration host, not a production service-level claim.",
                "operations": "No sanction, governing-body notification, venue-security message or emergency action occurs automatically.",
            },
        }
        if view == "athlete":
            return {
                **common,
                "athlete": {"displayName": arena_definition["player"], "handle": arena_definition["handle"], "protected": True},
                "athleteInbox": visible_delivered[-14:],
            }
        if view == "fan":
            participant = next((row for row in participant_rows if row["participant_id"] == participant_id), None)
            # A withheld reaction is private feedback, not a public event about
            # its sender. Filter before taking the stream window so other fans
            # retain the latest delivered conversation without placeholders.
            fan_messages = [row for row in visible_messages if row["deliveredToAthlete"] or (
                participant is not None and row["participantId"] == participant_id)]
            own_notices = [
                {"reactionId": row["message_id"], "state": row["safety_visibility"], "changedAt": row["safety_visibility_at"]}
                for row in rows
                if participant is not None and row["participant_id"] == participant_id and row["safety_visibility_at"]
            ]
            return {
                **common, "participant": participant,
                "roomStream": fan_messages[-18:],
                "ownActivity": [row for row in visible_messages if row["participantId"] == participant_id][-8:],
                "reactionSafetyNotices": sorted(own_notices, key=lambda notice: notice["changedAt"], reverse=True)[:5],
                "focusedReaction": next((row for row in fan_messages if row["messageId"] == reaction_id
                                         and row["deliveredToAthlete"]), None) if participant else None,
            }
        ledger = [
            item if row["safety_visibility"] == "visible"
            else {**item, "safePreview": "[Reaction hidden by the safety team]"}
            for row, item in zip(rows[-30:], messages[-30:])
        ]
        return {
            **common, "roomCode": arena_definition["code"], "joinPath": f"/arena?room={arena_definition['code']}",
            "participants": participant_rows[:40], "messageLedger": ledger,
            "timeline": events, "athleteInbox": visible_delivered[-12:],
        }

    @staticmethod
    def _event(arena_id=ARENA_ID):
        arena = ARENA_BY_ID.get(arena_id, ARENA_BY_ID[ARENA_ID])
        return {
            "id": arena["id"], "name": arena["name"], "sport": "Tennis",
            "round": arena["round"], "court": arena["court"], "status": arena["status"],
            "accent": arena["accent"],
            "score": {"player": arena["player"], "opponent": arena["opponent"], "sets": arena["sets"],
                      "completedSets": [list(games) for games in arena["completedSets"]],
                      "currentSet": {"number": arena["currentSet"]["number"], "games": list(arena["currentSet"]["games"])}},
        }

    def _message_rows(self, db, arena_id=ARENA_ID):
        return [dict(row) for row in db.execute(
            "SELECT * FROM arena_messages WHERE arena_id=? ORDER BY sequence_no", (arena_id,)
        )]

    @staticmethod
    def _serialize_message(row):
        return {
            "messageId": row["message_id"], "sequence": row["sequence_no"],
            "participantId": row["participant_id"], "displayName": row["display_name"],
            "safePreview": row["safe_preview"], "outcome": row["outcome"],
            "category": row["category"], "mechanism": row["mechanism"],
            "speechAct": row["speech_act"], "targetClass": row["target_class"],
            "profanityFunction": row["profanity_function"], "riskBand": row["risk_band"],
            "deliveredToAthlete": bool(row["delivered_to_athlete"]),
            "sourceKind": row["source_kind"], "evidenceDigest": row["evidence_digest"],
            "latencyMs": row["latency_ms"], "createdAt": row["created_at"],
        }

    @staticmethod
    def _pressure(rows):
        recent = rows[-20:]
        harmful = [row for row in recent if row["outcome"] != "clean"]
        blocks = [row for row in recent if row["outcome"] == "block"]
        distinct = len({row["participant_id"] for row in harmful})
        ratio = len(harmful) / max(1, len(recent))
        score = min(100, round(10 + ratio * 55 + len(blocks) * 8 + max(0, distinct - 1) * 4))
        if score >= 80:
            status, friction, delay = "critical surge", "safety lock", 8
        elif score >= 60:
            status, friction, delay = "hostility rising", "slow mode", 5
        elif score >= 35:
            status, friction, delay = "watching closely", "context pause", 2
        else:
            status, friction, delay = "healthy conversation", "normal flow", 0
        return {
            "score": score, "status": status, "friction": friction,
            "replyDelaySeconds": delay, "window": len(recent),
            "harmfulSignals": len(harmful), "distinctParticipants": distinct,
            "probabilityClaim": False,
            "meaning": "Conversation-pressure routing signal, not a prediction of individual behaviour.",
        }

    def _bump(self, db, arena_id, event_type, actor_label, detail):
        self._revision += 1
        db.execute("UPDATE arena_state SET revision=?,updated_at=? WHERE arena_id=?",
            (self._revision, now_iso(), arena_id))
        db.execute("""INSERT INTO arena_events
            (event_id,arena_id,revision,event_type,actor_label,detail,created_at)
            VALUES (?,?,?,?,?,?,?)""", (
                "arena_event_" + uuid.uuid4().hex, arena_id, self._revision,
                event_type, actor_label, detail, now_iso(),
            ))
        return self._revision

    def _notify(self, revision):
        with self.condition:
            self._revision = max(self._revision, revision)
            self.condition.notify_all()

    def wait_for_revision(self, after_revision, timeout=2.0):
        with self.condition:
            self.condition.wait_for(lambda: self._revision > int(after_revision or 0), timeout=timeout)
            return self._revision
