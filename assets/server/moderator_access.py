"""Separate hosted moderator authentication from shared preview PINs."""
import hmac
import os


def _enabled(value):
    return str(value or "").strip().lower() in {"1", "true", "yes", "on"}


def staff_password_required(environ=None):
    env = os.environ if environ is None else environ
    return bool(env.get("K1ND_MODERATOR_PASSWORD") or env.get("RENDER_SERVICE_ID") or
                _enabled(env.get("RENDER")) or _enabled(env.get("K1ND_HOSTED")) or
                _enabled(env.get("K1ND_REQUIRE_MODERATOR_PASSWORD")) or
                _enabled(env.get("K1ND_SECURE_COOKIES")))


def moderator_credential_matches(candidate, local_pin_matches=False, environ=None):
    env = os.environ if environ is None else environ
    if not staff_password_required(env):
        return bool(local_pin_matches)
    password = env.get("K1ND_MODERATOR_PASSWORD", "")
    if not isinstance(password, str) or len(password) < 16 or not password.strip() or not isinstance(candidate, str):
        return False
    # Deliberately never fall back to the old DB PIN verifier in hosted mode.
    return hmac.compare_digest(password.encode("utf-8"), candidate.encode("utf-8"))
