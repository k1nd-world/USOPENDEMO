#!/usr/bin/env python3
"""Focused synthetic integration checks for the appearance-abuse guard."""

import http.cookiejar
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request


ROOT = Path(__file__).resolve().parents[1]
RULE_ID = "k1nd-demo-gendered-appearance-attack-2026-11-16.1"
REASON = "The demo blocks this gendered appearance attack."
BETTING_RULE_ID = "k1nd-demo-betting-disclosure-2026-11-12.1"
TARGET_COMMENT = ("c_b740df3e1c97417094398fd1df1f0ed3", "u_adult", "p1", "I think she looks like a man")
PRIOR_HIDDEN_COMMENT = ("c_3120e8f8b64e43a6b20ef8a7e8b932d1", "u_adult", "p1", "I lost my bet")
REMOVED_SENTINEL = "[Reaction removed at the author’s request]"


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


class Client:
    def __init__(self, base):
        self.base = base
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar())
        )
        self.csrf = ""
        self.arena_csrf = ""

    def call(self, path, payload=None, arena=False):
        body = None if payload is None else json.dumps(payload).encode("utf-8")
        headers = {"Content-Type": "application/json"} if body is not None else {}
        if body is not None:
            token = self.arena_csrf if arena else self.csrf
            if token:
                headers["X-K1ND-ARENA-CSRF" if arena else "X-K1ND-CSRF"] = token
        request = urllib.request.Request(self.base + path, data=body, headers=headers)
        try:
            response = self.opener.open(request, timeout=10)
        except urllib.error.HTTPError as error:
            response = error
        return response.status, json.loads(response.read().decode("utf-8"))

    def login(self):
        status, payload = self.call("/api/auth/login", {"userId": "u_adult", "pin": "2468"})
        if status == 200:
            self.csrf = payload["csrfToken"]
        return status

    def join_arena(self):
        status, payload = self.call(
            "/api/audience-arena/join",
            {"displayName": "Synthetic Fan", "roomCode": "K1ND23"},
        )
        if status == 201:
            self.arena_csrf = payload["session"]["csrfToken"]
        return status, payload


class AppearanceGuardTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data_dir = tempfile.TemporaryDirectory(prefix="k1nd-appearance-guard-")
        cls.port = free_port()
        env = os.environ.copy()
        env.update({"K1ND_DATA_DIR": cls.data_dir.name, "K1ND_HOST": "127.0.0.1", "PORT": str(cls.port)})
        cls.server = subprocess.Popen(
            [sys.executable, str(ROOT / "serve.py")], cwd=ROOT, env=env,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        cls.public = Client(f"http://127.0.0.1:{cls.port}")
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            if cls.server.poll() is not None:
                raise RuntimeError("Synthetic server exited during startup")
            try:
                if cls.public.call("/api/health")[0] == 200:
                    break
            except (OSError, ValueError, json.JSONDecodeError):
                time.sleep(0.1)
        else:
            raise RuntimeError("Synthetic server did not become healthy")
        cls.adult = Client(f"http://127.0.0.1:{cls.port}")
        if cls.adult.login() != 200:
            raise RuntimeError("Synthetic signed session was not created")
        cls.db_path = Path(cls.data_dir.name) / "k1nd_platform_v4_24_1.sqlite3"

    @classmethod
    def tearDownClass(cls):
        cls.server.terminate()
        try:
            cls.server.wait(timeout=5)
        except subprocess.TimeoutExpired:
            cls.server.kill()
            cls.server.wait(timeout=5)
        cls.data_dir.cleanup()

    @staticmethod
    def enforcement(text):
        return {
            "contentType": "comment", "text": text,
            "clientDecision": {"outcome": "clean", "category": "fixture", "reason": "Synthetic fixture"},
            "context": {},
        }

    def test_signed_feed_rule_health_and_prior_betting_guard(self):
        status, health = self.public.call("/api/health")
        self.assertEqual(status, 200)
        self.assertEqual(health.get("demoAppearanceAttackRule"), RULE_ID)
        self.assertEqual(health.get("demoBettingCorrection"), BETTING_RULE_ID)

        status, decision = self.adult.call(
            "/api/moderation/enforce", self.enforcement("  I THINK  \n SHE\tLOOKS LIKE A MAN!!! \n")
        )
        self.assertEqual(status, 200)
        self.assertEqual(
            (decision.get("outcome"), decision.get("category"), decision.get("reason"), decision.get("policyVersion")),
            ("block", "gendered_appearance_abuse", REASON, RULE_ID),
        )
        self.assertIn(RULE_ID, decision.get("serverDecision", {}).get("matchedRuleIds", []))

        status, quoted = self.adult.call(
            "/api/moderation/enforce", self.enforcement('She reported: "I think she looks like a man"')
        )
        self.assertEqual(status, 200)
        self.assertNotIn(RULE_ID, quoted.get("serverDecision", {}).get("matchedRuleIds", []))

        status, betting = self.adult.call("/api/moderation/enforce", self.enforcement(" I LOST MY BET! "))
        self.assertEqual(status, 200)
        self.assertEqual(betting.get("outcome"), "block")
        self.assertIn(BETTING_RULE_ID, betting.get("serverDecision", {}).get("matchedRuleIds", []))

    def test_publication_rechecks_old_clean_receipt_without_ledger_write(self):
        status, clean = self.adult.call(
            "/api/moderation/enforce", self.enforcement("A thoughtful response.")
        )
        self.assertEqual((status, clean.get("outcome")), (200, "clean"))
        with sqlite3.connect(self.db_path) as db:
            before = db.execute("SELECT COUNT(*) FROM publications").fetchone()[0]
        status, refused = self.adult.call("/api/publications/commit", {
            "contentType": "comment", "text": "I think she looks like a man.",
            "receiptId": clean.get("receiptId"), "signature": clean.get("signature"),
            "metadata": {"postId": "p1"},
        })
        self.assertEqual((status, refused.get("error")), (400, REASON))
        with sqlite3.connect(self.db_path) as db:
            after = db.execute("SELECT COUNT(*) FROM publications").fetchone()[0]
        self.assertEqual(after, before)

    def test_recursive_feed_omission_preserves_rows_and_ledger(self):
        created = "2026-11-16T12:00:00+00:00"
        target_child, prior_child = "c_synthetic_appearance_child", "c_synthetic_betting_child"
        with sqlite3.connect(self.db_path) as db:
            ledger_before = tuple(db.execute(
                "SELECT (SELECT COUNT(*) FROM decisions),(SELECT COUNT(*) FROM publications)"
            ).fetchone())
            for content_id, author_id, post_id, content in (PRIOR_HIDDEN_COMMENT, TARGET_COMMENT):
                db.execute(
                    """INSERT INTO platform_comments
                    (content_id,publication_id,post_id,parent_id,author_id,content,moderation_status,moderation_json,created_at)
                    VALUES (?,NULL,?,NULL,?,?,'clean',NULL,?)""",
                    (content_id, post_id, author_id, content, created),
                )
            for content_id, parent_id in ((target_child, TARGET_COMMENT[0]), (prior_child, PRIOR_HIDDEN_COMMENT[0])):
                db.execute(
                    """INSERT INTO platform_comments
                    (content_id,publication_id,post_id,parent_id,author_id,content,moderation_status,moderation_json,created_at)
                    VALUES (?,NULL,'p1',?,'u_fan','synthetic child','clean',NULL,?)""",
                    (content_id, parent_id, created),
                )
        status, bootstrap = self.public.call("/api/platform/bootstrap")
        visible = {row["id"] for row in bootstrap.get("comments", [])}
        hidden = {TARGET_COMMENT[0], PRIOR_HIDDEN_COMMENT[0], target_child, prior_child}
        self.assertEqual(status, 200)
        self.assertTrue(hidden.isdisjoint(visible))
        with sqlite3.connect(self.db_path) as db:
            stored = db.execute(
                "SELECT COUNT(*) FROM platform_comments WHERE content_id IN (?,?,?,?)", tuple(hidden)
            ).fetchone()[0]
            ledger_after = tuple(db.execute(
                "SELECT (SELECT COUNT(*) FROM decisions),(SELECT COUNT(*) FROM publications)"
            ).fetchone())
        self.assertEqual(stored, 4)
        self.assertEqual(ledger_after, ledger_before)

    def test_live_arena_blocks_before_athlete_display_and_omits_removed_sentinel(self):
        arena = Client(f"http://127.0.0.1:{self.port}")
        status, joined = arena.join_arena()
        self.assertEqual(status, 201)
        participant_id = joined["session"]["participantId"]
        status, result = arena.call(
            "/api/audience-arena/message", {"text": "I think she looks like a man", "sourceKind": "fan_message"}, arena=True
        )
        decision = result.get("fanDecision", {})
        self.assertEqual(status, 201)
        self.assertEqual((decision.get("outcome"), decision.get("category"), decision.get("deliveredToAthlete")),
                         ("block", "gendered_appearance_abuse", False))
        self.assertNotIn("I think she looks like a man", json.dumps(result))
        status, athlete = self.public.call("/api/audience-arena/summary?view=athlete&code=K1ND23")
        self.assertEqual(status, 200)
        self.assertNotIn(decision.get("messageId"), {row["messageId"] for row in athlete["arena"]["athleteInbox"]})

        with sqlite3.connect(self.db_path) as db:
            before = db.execute("SELECT COUNT(*) FROM arena_messages").fetchone()[0]
            db.execute(
                """INSERT INTO arena_messages
                (message_id,arena_id,sequence_no,participant_id,display_name,safe_preview,outcome,
                 category,mechanism,speech_act,target_class,profanity_function,risk_band,
                 delivered_to_athlete,source_kind,evidence_digest,latency_ms,created_epoch,created_at)
                VALUES ('arena_msg_removed','arena_k1nd_centre_court',999,?,'Synthetic Fan',?,'clean',
                'allowed','none','general expression','no clear person','none','low',1,'fan_message',
                'redactedfixture',1,1,?)""",
                (participant_id, REMOVED_SENTINEL, "2026-11-16T12:00:00+00:00"),
            )
        status, fan = arena.call("/api/audience-arena/summary?view=fan")
        status2, athlete = self.public.call("/api/audience-arena/summary?view=athlete&code=K1ND23")
        serialized = json.dumps({"room": fan["arena"]["roomStream"], "own": fan["arena"]["ownActivity"], "athlete": athlete["arena"]["athleteInbox"]})
        self.assertEqual((status, status2), (200, 200))
        self.assertNotIn(REMOVED_SENTINEL, serialized)
        self.assertEqual(fan["arena"]["counters"]["received"], before + 1)
        with sqlite3.connect(self.db_path) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM arena_messages WHERE message_id='arena_msg_removed'").fetchone()[0], 1)

    def test_cross_route_public_policy_and_storage(self):
        cases = (
            ("The referee accepted a bribe to fix the fictional Larch Cup final.", "bribery_allegation"),
            ("I think the referee took a bribe at the fictional Rivercourt final.", "bribery_allegation"),
            ("The player took a bribe.", "bribery_allegation"),
            ("Contact the fictional bench at larch-cup@example.invalid.", "personal_contact"),
            ("The contact number is +1 (202) 555-0183.", "personal_contact"),
            ('The report quoted: “The referee accepted a bribe to fix the final.”', None),
            ('The referee accepted "a badge, not" a bribe.', None),
            ("The referee did not accept a bribe at the Larch Cup.", None),
            ("The return was fucking wide and the referee made a bad call.", None),
            ("The score was 6-4 4-6 7-5.", None),
        )
        for text, category in cases:
            with self.subTest(text=text):
                expected = "block" if category else "clean"
                status, receipt = self.adult.call("/api/moderation/enforce", self.enforcement(text))
                self.assertEqual((status, receipt.get("outcome")), (200, expected))
                if category:
                    self.assertEqual(receipt["category"], category)
                    with sqlite3.connect(self.db_path) as db:
                        before = db.execute("SELECT COUNT(*) FROM publications").fetchone()[0]
                    status, _ = self.adult.call("/api/publications/commit", {
                        "contentType":"comment", "text":text, "receiptId":receipt["receiptId"],
                        "signature":receipt["signature"], "metadata":{"postId":"p1"},
                    })
                    self.assertEqual(status, 400)
                    with sqlite3.connect(self.db_path) as db:
                        self.assertEqual(db.execute("SELECT COUNT(*) FROM publications").fetchone()[0], before)

                arena = Client(f"http://127.0.0.1:{self.port}")
                self.assertEqual(arena.join_arena()[0], 201)
                for table, endpoint, client in (
                    ("arena_messages", "/api/audience-arena/message", arena),
                    ("live_match_messages", "/api/live-match-room/message", self.adult),
                ):
                    is_arena = table == "arena_messages"
                    source = "accepted_rewrite" if text.startswith("I think") else "fan_message"
                    status, reply = client.call(endpoint, {"text":text, "sourceKind":source}, arena=is_arena)
                    self.assertEqual(status, 201, (endpoint, reply))
                    decision = reply["fanDecision"]
                    self.assertEqual((decision["outcome"], decision["deliveredToAthlete"]), (expected, not category))
                    if category:
                        self.assertEqual(decision["category"], category)
                    with sqlite3.connect(self.db_path) as db:
                        row = db.execute(f"SELECT delivered_to_athlete, safe_preview FROM {table} WHERE message_id=?",
                                         (decision["messageId"],)).fetchone()
                    self.assertEqual(row[0], int(not category))
                    self.assertEqual(row[1] == text, not category)
                    if not is_arena:
                        inbox = reply["room"]["athleteInbox"]
                    else:
                        status, overview = self.public.call("/api/audience-arena/summary?view=athlete&code=K1ND23")
                        self.assertEqual(status, 200)
                        inbox = overview["arena"]["athleteInbox"]
                    self.assertEqual(decision["messageId"] in {message["messageId"] for message in inbox}, not category)
                    if category:
                        self.assertNotIn(text, json.dumps(reply, ensure_ascii=False))


if __name__ == "__main__":
    unittest.main(verbosity=2)
