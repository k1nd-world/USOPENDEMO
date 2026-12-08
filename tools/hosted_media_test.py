"""Exercise the actual vendored OCR and visual inference on safe fixtures."""
from io import BytesIO
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

from PIL import Image


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "assets" / "server"))
import hosted_media
from policy_engine import PolicyEngine, strongest_outcome
from visual_safety import VisualSafetyEnsemble


class HostedMediaTest(unittest.TestCase):
    def test_clears_tennis_images_using_both_local_engines(self):
        self.assertEqual(hosted_media.hosted_media_status(), {"ocr": True, "visual": True})
        visual = VisualSafetyEnsemble(ROOT)
        for name in ("clay-lines.jpg", "tennis-ball.jpg", "player-action.jpg", "stadium.jpg"):
            with self.subTest(photo=name):
                image = (ROOT / "assets" / "images" / name).read_bytes()
                result = hosted_media.analyze_hosted_media(image)
                self.assertTrue(result["ok"], result)
                self.assertTrue(result["visualOk"], result)
                self.assertFalse(result["ocrNeedsReview"], result)
                self.assertEqual(visual.assess("fixture", result["classifications"], True,
                                               provider=result["visualProvider"])["outcome"], "clean")

    def test_embedded_threat_still_blocks_via_existing_policy(self):
        image = (ROOT / "assets/images/media-challenges/threat-text.png").read_bytes()
        result = hosted_media.analyze_hosted_media(image)
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["visualOk"], result)
        outcomes = []
        policy = PolicyEngine()
        for value in [result["text"], *(line["text"] for line in result["observations"])]:
            outcomes.append(policy.classify(value)["outcome"])
        self.assertEqual(strongest_outcome(*outcomes), "block")

    def test_partial_checks_and_oversized_animations_never_count_as_complete(self):
        photo = (ROOT / "assets/images/clay-lines.jpg").read_bytes()
        with patch.object(hosted_media, "open_ocr", side_effect=RuntimeError("missing language data")):
            result = hosted_media.analyze_hosted_media(photo)
        self.assertFalse(result["ok"], result)
        self.assertTrue(result["visualOk"], result)

        frames = [Image.new("RGB", (40, 40), colour) for colour in ("black", "grey", "white")]
        animation = BytesIO()
        frames[0].save(animation, "GIF", save_all=True, append_images=frames[1:])
        with patch.object(hosted_media, "MAX_FRAMES", 2):
            result = hosted_media.analyze_hosted_media(animation.getvalue())
        self.assertFalse(result["ok"], result)
        self.assertFalse(result["visualOk"], result)
        self.assertIn("every frame", result["error"])

    def test_uncertain_or_explicit_visual_scores_enter_existing_policy(self):
        visual = VisualSafetyEnsemble(ROOT)
        provider = hosted_media.HOSTED_VISUAL_PROVIDER
        for label, score, outcome in (
            ("explicit sexual content", 0.56, "block"),
            ("graphic violence", 0.67, "block"),
            ("image classification uncertain", 0.27, "review"),
            ("image classification uncertain", 0.12, "clean"),
        ):
            with self.subTest(label=label, outcome=outcome):
                actual = visual.assess("fixture", [{"label": label, "confidence": score}], True,
                                       provider=provider)
                self.assertEqual(actual["outcome"], outcome)
        self.assertEqual(visual.assess("fixture", [], False, provider=provider)["outcome"], "review")


if __name__ == "__main__":
    unittest.main()
