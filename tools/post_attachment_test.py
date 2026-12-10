"""Receipt/byte binding checks; no application database or network required."""
import base64
import hashlib
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "assets" / "server"))
from post_attachment import MAX_IMAGE_BYTES, POST_JSON_LIMIT, validate_image_bytes, validate_post_attachment

PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z8iUAAAAASUVORK5CYII=")


class PostAttachmentTest(unittest.TestCase):
    def attachment(self, raw=PNG, mime="image/png", outcome="clean"):
        digest = hashlib.sha256(raw).hexdigest()
        metadata = {"imageUrl": "data:" + mime + ";base64," + base64.b64encode(raw).decode(), "imageAlt": "Fictional photo"}
        return metadata, {"media_sha256": digest}, lambda _: {"bytes": len(raw), "server_outcome": outcome, "metadata_prepared": True}

    def test_clean_exact_image_is_preserved_for_the_server_post(self):
        metadata, receipt, lookup = self.attachment()
        result = validate_post_attachment(metadata, receipt, lookup)
        self.assertEqual(result["imageUrl"], metadata["imageUrl"])
        self.assertIsNone(result["photoKey"])

    def test_changed_or_omitted_bytes_cannot_reuse_the_receipt(self):
        metadata, receipt, lookup = self.attachment()
        changed = self.attachment(PNG + b"changed")[0]
        with self.assertRaisesRegex(ValueError, "does not match"):
            validate_post_attachment(changed, receipt, lookup)
        with self.assertRaisesRegex(ValueError, "Keep the inspected"):
            validate_post_attachment({}, receipt, lookup)
        with self.assertRaises(ValueError):
            validate_post_attachment(metadata, {}, lookup)

    def test_only_clean_evidence_can_publish_and_review_path_stays_distinct(self):
        metadata, receipt, lookup = self.attachment(outcome="review")
        with self.assertRaisesRegex(ValueError, "not been cleared"):
            validate_post_attachment(metadata, receipt, lookup)
        self.assertEqual(validate_post_attachment(metadata, receipt, lookup, allow_review=True)["imageUrl"], metadata["imageUrl"])
        blocked = lambda _: {"bytes": len(PNG), "server_outcome": "block"}
        with self.assertRaises(ValueError):
            validate_post_attachment(metadata, receipt, blocked, allow_review=True)

    def test_preparation_proof_is_required_for_new_attachments(self):
        metadata, receipt, _ = self.attachment()
        legacy = lambda _: {"bytes": len(PNG), "server_outcome": "clean"}
        with self.assertRaisesRegex(ValueError, "private metadata"):
            validate_post_attachment(metadata, receipt, legacy)
        self.assertEqual(validate_post_attachment(metadata, receipt, legacy, allow_legacy_media=True)["imageUrl"],
                         metadata["imageUrl"])

    def test_sample_urls_are_canonical_and_mime_cannot_lie_about_bytes(self):
        self.assertEqual(validate_post_attachment({"photoKey":"ball", "imageUrl":"/assets/images/tennis-ball.jpg"}, {}, lambda _:None)["photoKey"], "ball")
        with self.assertRaises(ValueError):
            validate_post_attachment({"photoKey":"ball", "imageUrl":self.attachment()[0]["imageUrl"]}, {}, lambda _:None)
        metadata, receipt, lookup = self.attachment(mime="image/jpeg")
        with self.assertRaisesRegex(ValueError, "matching file type"):
            validate_post_attachment(metadata, receipt, lookup)
        with self.assertRaises(ValueError):
            validate_image_bytes(PNG, "image/svg+xml")

    def test_size_and_json_bounds_cover_the_same_limit(self):
        raw = PNG + b"\0" * (MAX_IMAGE_BYTES - len(PNG))
        metadata, receipt, lookup = self.attachment(raw)
        self.assertEqual(validate_post_attachment(metadata, receipt, lookup)["imageUrl"], metadata["imageUrl"])
        self.assertLess(len(metadata["imageUrl"]) + 60000, POST_JSON_LIMIT)
        with self.assertRaisesRegex(ValueError, "1.5 MB"):
            validate_image_bytes(raw + b"\0", "image/png")
        with self.assertRaises(ValueError):
            validate_post_attachment(metadata, receipt, lambda _: {"bytes": 1, "server_outcome": "clean"})


if __name__ == "__main__":
    unittest.main()
