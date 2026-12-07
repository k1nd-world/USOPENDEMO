"""Credential-boundary helpers using fictional configuration only."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "assets" / "server"))
from moderator_access import moderator_credential_matches, staff_password_required


class ModeratorAccessTest(unittest.TestCase):
    def test_local_default_retains_the_existing_verified_fixture_pin(self):
        self.assertFalse(staff_password_required({}))
        self.assertTrue(moderator_credential_matches("8642", True, {}))
        self.assertFalse(moderator_credential_matches("0000", False, {}))
        # A shared PIN is also used by disposable local test harnesses. It is
        # not by itself a hosting marker; actual hosted markers fail closed.
        self.assertTrue(moderator_credential_matches("6253", True, {"K1ND_DEMO_PIN":"6253"}))

    def test_every_hosted_marker_requires_separate_password_and_never_pin_fallback(self):
        for marker in ("RENDER", "RENDER_SERVICE_ID", "K1ND_HOSTED", "K1ND_REQUIRE_MODERATOR_PASSWORD", "K1ND_SECURE_COOKIES"):
            env = {marker: "service-fixture" if marker == "RENDER_SERVICE_ID" else "true", "K1ND_DEMO_PIN":"6253"}
            self.assertTrue(staff_password_required(env))
            self.assertFalse(moderator_credential_matches("6253", True, env))

    def test_missing_short_blank_and_wrong_password_fail_closed(self):
        for password in ("", "short", "6253", " " * 20):
            env = {"RENDER":"true", "K1ND_MODERATOR_PASSWORD":password}
            self.assertFalse(moderator_credential_matches(password, True, env))
        env = {"RENDER":"true", "K1ND_MODERATOR_PASSWORD":"fictional distinct staff password"}
        self.assertTrue(moderator_credential_matches(env["K1ND_MODERATOR_PASSWORD"], False, env))
        self.assertFalse(moderator_credential_matches("6253", True, env))
        self.assertFalse(moderator_credential_matches(None, True, env))

    def test_explicit_password_enables_required_mode_locally_and_preserves_unicode_exactly(self):
        env = {"K1ND_MODERATOR_PASSWORD":"fictional é staff passphrase "}
        self.assertTrue(staff_password_required(env))
        self.assertTrue(moderator_credential_matches(env["K1ND_MODERATOR_PASSWORD"], False, env))
        self.assertFalse(moderator_credential_matches(env["K1ND_MODERATOR_PASSWORD"].strip(), True, env))


if __name__ == "__main__": unittest.main()
