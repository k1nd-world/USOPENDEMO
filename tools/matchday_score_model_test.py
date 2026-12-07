"""Read-only checks for the declared sample score and reaction copy."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "assets" / "server"))
from live_audience_arena import ARENA_DEFINITIONS, LiveAudienceArena


class MatchdayScoreModelTest(unittest.TestCase):
    def test_structured_games_match_every_existing_fixture(self):
        for arena in ARENA_DEFINITIONS:
            with self.subTest(court=arena["court"]):
                score = LiveAudienceArena._event(arena["id"])["score"]
                pairs = [*score["completedSets"], score["currentSet"]["games"]]
                self.assertEqual(" ".join("–".join(map(str, pair)) for pair in pairs), arena["sets"])
                self.assertEqual(score["currentSet"]["number"], len(score["completedSets"]) + 1)
                self.assertEqual((score["player"], score["opponent"]), (arena["player"], arena["opponent"]))
                self.assertNotIn("points", score)
                self.assertNotIn("server", score)

    def test_review_copy_does_not_claim_a_human_queue(self):
        row = {"messageId":"fictional", "outcome":"review", "category":"context", "reason":"Needs context", "action":"withhold",
               "speechAct":"statement", "targetClass":"sport", "mechanism":"context", "profanityFunction":"none", "riskBand":"low",
               "deliveredToAthlete":False, "evidenceDigest":"fictional", "latencyMs":1}
        decision = LiveAudienceArena._fan_decision(row)
        self.assertFalse(decision["deliveredToAthlete"])
        self.assertNotIn("human", decision["intervention"].lower())
        self.assertNotIn("Mara", decision["intervention"])


if __name__ == "__main__":
    unittest.main()
