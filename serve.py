#!/usr/bin/env python3
from contextlib import closing
from http.cookies import CookieError, SimpleCookie
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import base64
import hashlib
import hmac
import io
import json
import os
import platform
import re
import subprocess
import sys
import tempfile
from threading import Lock
from time import monotonic
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "assets" / "server"))
from contextual_adapter import ContextualAdapter
from evidence_store import EvidenceStore
from event_command import EventCommand
from event_safety_twin import EventSafetyTwin
from live_match_room import LiveMatchRoom
from live_audience_arena import LiveAudienceArena, ArenaRateLimited, ARENA_ID
from tournament_operations import TournamentOperations
from platform_store import InvalidProfileInvitation, PlatformStore, _hash_pin
from phone_authentication import PhoneAuthentication, PhoneCodeInvalid, PhoneCodeRequired
from member_notifications import MemberNotifications
from home_screen_push import DEVICE_AGE, HomeScreenPush
from scheduled_posts import ScheduledPosts
from direct_messages import DirectMessages, MessageConflict, MessageRateLimited, MessageUnavailable
from passkeys import CHALLENGE_SECONDS, PasskeyLimited, Passkeys, available as passkeys_available, relying_party
from member_safety import MemberSafetyStore
from safety_alerts import SafetyAlerts
from safety_drill import SafetyDrill
from safety_intake import DuplicateSafetyIntake, InvalidOriginalSafetyReference, SafetyIntake, SafetyIntakeLimited
from moderator_access import staff_password_required
from owner_access import OwnerAccess
from account_recovery import AccountRecovery, RecoveryInvalid, RecoveryPasswordInvalid, RecoveryRateLimited
from account_deletion import AccountDeletion, DeletionConflict, DeletionLimited, DeletionUnavailable
from owner_weekly_report import OwnerWeeklyReport
from pilot_participation import pilot_participation_config
from photo_resize import HEIC_TYPES, MAX_HEIC_BYTES, PhotoResizeError, prepare_heic_photo
from post_attachment import MAX_IMAGE_BYTES, POST_JSON_LIMIT, PhotoDescriptionError, validate_post_attachment
from post_photo_privacy import prepare_post_photo
from post_link_removal import PostLinkRemoval
from post_management import PostConflict, PostManagement
from profile_avatar import (AVATAR_INPUT_TYPES, MAX_AVATAR_INPUT_BYTES, AvatarDecoderUnavailable,
                            AvatarReviewChanged, normalize_avatar, normalize_signup_avatar)
from social_store import SocialStore
from submission_store import OwnerPostRevisionRequired, SubmissionStore
from pilot_operations import PilotOperations
from model_ensemble import ModelEnsemble
from policy_engine import PolicyEngine, RANK, strongest_outcome
from public_emoji import UnsupportedPublicEmoji, has_unsupported_public_emoji, validate_public_emoji
from universal_safety import (
    DEMO_APPEARANCE_ATTACK_REASON,
    DEMO_APPEARANCE_ATTACK_RULE,
    UniversalSafetyEngine,
    is_demo_appearance_attack,
    public_posting_block,
)
from adversarial_lab import AdversarialLab
from visual_safety import VisualSafetyEnsemble
from hosted_media import analyze_hosted_media, hosted_media_status
from trusted_client import resolve_client_address

os.chdir(ROOT)
POLICY = PolicyEngine()
EVIDENCE = EvidenceStore(ROOT)
PLATFORM = PlatformStore(ROOT, EVIDENCE)
OWNER_ACCESS = OwnerAccess(PLATFORM)
PHONE_AUTH = PhoneAuthentication(PLATFORM, _hash_pin, os.environ.get("K1ND_OWNER_PROFILE_ID"))
PASSKEYS = Passkeys(PLATFORM, PHONE_AUTH)
ACCOUNT_RECOVERY = AccountRecovery(PLATFORM, OWNER_ACCESS)
POST_LINK_REMOVAL = PostLinkRemoval(PLATFORM)
SOCIAL = SocialStore(PLATFORM)
POST_MANAGEMENT = PostManagement(PLATFORM)
NOTIFICATIONS = MemberNotifications(PLATFORM)
MEMBER_SAFETY = MemberSafetyStore(PLATFORM, EVIDENCE)
SUBMISSIONS = SubmissionStore(PLATFORM, EVIDENCE)
CONTEXT = ContextualAdapter()
SAFETY = UniversalSafetyEngine(POLICY, CONTEXT)
ADVERSARIAL = AdversarialLab(SAFETY)
STARTUP_GATE = ADVERSARIAL.run()
if not STARTUP_GATE["releaseGate"]["releaseAllowed"]:
    raise RuntimeError("V4.24.1 severe-evasion release gate failed")
VISUAL = VisualSafetyEnsemble(ROOT)
ENSEMBLE = ModelEnsemble()
PILOT = PilotOperations(EVIDENCE, POLICY)
EVENT = EventCommand(EVIDENCE, PILOT)
SAFETY_TWIN = EventSafetyTwin(EVIDENCE, SAFETY)
MATCH_ROOM = LiveMatchRoom(EVIDENCE, SAFETY)
AUDIENCE_ARENA = LiveAudienceArena(EVIDENCE, SAFETY)
SAFETY_ALERTS = SafetyAlerts(PLATFORM)
SAFETY_INTAKE = SafetyIntake(PLATFORM, EVIDENCE, arena=AUDIENCE_ARENA, alerts=SAFETY_ALERTS,
                            owner_id=os.environ.get("K1ND_OWNER_PROFILE_ID"))
MESSAGES = DirectMessages(PLATFORM, SAFETY, SAFETY_INTAKE)
HOME_SCREEN_PUSH = HomeScreenPush(PLATFORM, NOTIFICATIONS)
SAFETY_DRILL = SafetyDrill(PLATFORM, SAFETY_ALERTS)
ACCOUNT_DELETION = AccountDeletion(PLATFORM, OWNER_ACCESS, PHONE_AUTH,
                                   notify_arena=AUDIENCE_ARENA.notify_safety_revision)
OWNER_WEEKLY_REPORT = OwnerWeeklyReport(PLATFORM, OWNER_ACCESS)
MEMBER_SAFETY.safety_intake = SAFETY_INTAKE
TOURNAMENT = TournamentOperations(EVIDENCE, AUDIENCE_ARENA, STARTUP_GATE, ROOT)
JSON_LIMIT = 512 * 1024
SIGNUP_JSON_LIMIT = ((MAX_AVATAR_INPUT_BYTES + 2) // 3) * 4 + 8 * 1024
PHOTO_PREPARATION_SLOT = Lock()
HOSTED_MEDIA_ENABLED = platform.system() == "Linux" or bool(os.environ.get("K1ND_MEDIA_MODEL_DIR"))
COOKIE_NAME = "k1nd_session"
ARENA_COOKIE_NAME = "k1nd_arena_session"
PASSKEY_COOKIE_NAME = "k1nd_passkey_request"
PUSH_DEVICE_COOKIE = "k1nd_push_device"
APP_MODULE_PREFIX = "/assets/december-2026-r48/js/"
PREVIOUS_APP_MODULE_PREFIXES = (
    "/assets/december-2026-r47/js/",
    "/assets/december-2026-r46/js/",
    "/assets/december-2026-r45/js/",
    "/assets/december-2026-r44/js/",
    "/assets/december-2026-r43/js/",
    "/assets/december-2026-r42/js/",
    "/assets/december-2026-r41/js/",
    "/assets/december-2026-r40/js/",
    "/assets/december-2026-r39/js/",
    "/assets/december-2026-r38/js/",
    "/assets/december-2026-r37/js/",
    "/assets/december-2026-r36/js/",
    "/assets/december-2026-r35/js/",
    "/assets/december-2026-r34/js/",
    "/assets/december-2026-r33/js/",
    "/assets/december-2026-r32/js/",
    "/assets/december-2026-r31/js/",
    "/assets/december-2026-r30/js/",
    "/assets/december-2026-r29/js/",
    "/assets/december-2026-r28/js/",
    "/assets/december-2026-r27/js/",
    "/assets/december-2026-r26/js/",
    "/assets/december-2026-r25/js/",
    "/assets/december-2026-r24/js/",
    "/assets/december-2026-r23/js/",
    "/assets/december-2026-r22/js/",
    "/assets/december-2026-r21/js/",
    "/assets/december-2026-r20/js/",
    "/assets/december-2026-r19/js/",
    "/assets/december-2026-r18/js/",
    "/assets/december-2026-r17/js/",
    "/assets/december-2026-r16/js/",
    "/assets/december-2026-r15/js/",
    "/assets/december-2026-r14/js/",
    "/assets/december-2026-r13/js/",
    "/assets/december-2026-r12/js/",
    "/assets/december-2026-r11/js/",
    "/assets/december-2026-r10/js/",
    "/assets/december-2026-r9/js/",
    "/assets/december-2026-r8/js/",
    "/assets/december-2026-r7/js/",
    "/assets/december-2026-r6/js/", "/assets/december-2026-r5/js/", "/assets/december-2026-r4/js/",
    "/assets/december-2026-r3/js/", "/assets/december-2026-r2/js/",
)
SECURE_COOKIES = os.environ.get("K1ND_SECURE_COOKIES", "").strip().lower() in {"1", "true", "yes", "on"}
TRUST_PROXY_HEADERS = os.environ.get("K1ND_TRUST_PROXY_HEADERS", "").strip().lower() in {"1", "true", "yes", "on"}
# Public Render ingress validates CF-Connecting-IP. Direct and private-network
# callers may provide it themselves, so only enable this on a public-only path.
TRUST_RENDER_EDGE_ONLY = (bool(os.environ.get("RENDER_SERVICE_ID")) or os.environ.get("RENDER", "").lower() == "true") and (
    os.environ.get("K1ND_TRUST_RENDER_EDGE_ONLY", "").strip().lower() in {"1", "true", "yes", "on"}
)
DEMO_BETTING_CORRECTION = "k1nd-demo-betting-disclosure-2026-11-12.1"
DEMO_BETTING_REASON = "The demo blocks this standalone betting-loss disclosure."


def _normalized_full_message(text):
    return re.sub(r"\s+", " ", str(text)).strip().rstrip(".!?…").rstrip().casefold()


def is_demo_betting_disclosure(text):
    return _normalized_full_message(text) == "i lost my bet"


class AuthRequired(Exception):
    pass


class Forbidden(Exception):
    pass


def matches_request_token(expected, supplied):
    return isinstance(supplied, str) and supplied.isascii() and hmac.compare_digest(str(expected), supplied)


def preview_for(text, outcome):
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()[:12]
    if outcome != "clean":
        return f"[restricted content withheld · evidence {digest}]"
    compact = re.sub(r"\s+", " ", text).strip()
    return compact[:180] + ("…" if len(compact) > 180 else "")


def scheduled_post_rules(text, photo_description):
    if is_demo_betting_disclosure(text) or is_demo_appearance_attack(text) or public_posting_block(text):
        raise ValueError("Review the post against the current Community Standards.")
    for value in (text, photo_description):
        if value:
            validate_public_emoji(value)
            if SAFETY.classify(value)["outcome"] != "clean":
                raise ValueError("This post needs a fresh safety check.")


SCHEDULED_POSTS = ScheduledPosts(PLATFORM, EVIDENCE, scheduled_post_rules)


REQUEST_METHODS = {"GET", "HEAD", "POST", "OPTIONS"}
REQUEST_API_AREAS = {
    "account", "account-recovery", "audience-arena", "auth", "feed", "health",
    "media", "messages", "moderation", "notifications", "owner", "posts",
    "profile", "publications", "safety", "safety-drill", "submissions",
}


def request_log_area(path):
    if path.startswith("/api/"):
        area = path[5:].partition("/")[0].partition("?")[0]
        return area if area in REQUEST_API_AREAS else "api"
    if path.startswith("/assets/"):
        return "asset"
    return "page" if path.startswith("/") else "unparsed"


class K1NDHTTPServer(ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        kind = sys.exc_info()[0]
        if kind and not issubclass(kind, ConnectionError):
            print(f"http_worker_error type={kind.__name__}", file=sys.stderr)


class SPAHandler(SimpleHTTPRequestHandler):
    server_version = "K1ND/4.24.1"
    sys_version = ""
    protocol_version = "HTTP/1.1"

    def log_request(self, code="-", size="-"):
        method = self.command if self.command in REQUEST_METHODS else "OTHER"
        area = request_log_area(getattr(self, "path", ""))
        status = int(code) if isinstance(code, int) else "-"
        self.log_message("http_request method=%s area=%s status=%s", method, area, status)

    def log_message(self, format, *args):
        # The basic HTTP logger prefixes messages with the peer address.
        print(f"[{self.log_date_time_string()}] {format % args}", file=sys.stderr)

    def log_error(self, _format, *_args):
        # The response status is logged separately. Parser error text may
        # contain raw request lines, targets, or headers.
        pass

    def send_head(self):
        # Relative imports inherit this release path, keeping the browser's
        # entire module graph together even when older assets are cached.
        for prefix in (APP_MODULE_PREFIX, *PREVIOUS_APP_MODULE_PREFIXES):
            if self.path.startswith(prefix):
                self.path = "/assets/js/" + self.path[len(prefix):]
                break
        # Resolve using the static handler's own decoding and normalization.
        # GET and HEAD both pass here before a file can be opened.
        target = Path(self.translate_path(self.path)).resolve()
        pages = {"index.html", "demo-rehearsal.html", "moderation-test.html", "site.webmanifest", "push-sw.js"}
        public_dirs = [ROOT / "assets" / name for name in ("css", "fonts", "images", "js")]
        if target == ROOT:
            self.path = "/index.html"
        elif not (target.parent == ROOT and target.name in pages) and not any(folder in target.parents for folder in public_dirs):
            self.send_error(404)
            return None
        elif not target.is_file():
            self.send_error(404)
            return None
        return super().send_head()

    def request_is_secure(self):
        schemes = self.headers.get_all("X-Forwarded-Proto") or []
        return SECURE_COOKIES or (
            TRUST_PROXY_HEADERS and len(schemes) == 1 and schemes[0].rsplit(",", 1)[-1].strip().lower() == "https"
        )

    def session_cookie(self, name, value, max_age):
        secure = "; Secure" if self.request_is_secure() else ""
        return f"{name}={value}; Path=/; HttpOnly; SameSite=Strict; Max-Age={max_age}{secure}"

    def request_client_address(self):
        return resolve_client_address(self.client_address[0], self.headers,
                                      trust_proxy=TRUST_PROXY_HEADERS, render_edge=TRUST_RENDER_EDGE_ONLY)

    def end_headers(self):
        if self.path.partition("?")[0] in {"/index.html", "/push-sw.js", "/site.webmanifest"}:
            self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), publickey-credentials-create=(self), publickey-credentials-get=(self)")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        if self.request_is_secure():
            self.send_header("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
        self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self' 'sha256-+FnytL2r4TlnINXWHTWsdSj/0XlBam2HTytdRue4KG4=' 'sha256-x3rBvXO01U9y5q6RHpKbuPHMwdbIAbcGn5qcuzRrfag=' 'sha256-zGzSSahtfsR0mf/5YDXN2WsdeifyZ3C0z4MZv1Ko7N4='; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-src https://sportmicro.com; base-uri 'none'; frame-ancestors 'none'")
        super().end_headers()

    def send_json(self, status, payload, headers=None):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def send_binary(self, status, body, content_type, headers=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def read_json(self, limit=JSON_LIMIT):
        content_type = self.headers.get("Content-Type", "").partition(";")[0].strip().lower()
        if content_type != "application/json":
            self.close_connection = True
            raise ValueError("Content-Type must be application/json")
        lengths = self.headers.get_all("Content-Length") or []
        if len(lengths) != 1 or self.headers.get("Transfer-Encoding") is not None or not re.fullmatch(r"[0-9]{1,10}", lengths[0]):
            self.close_connection = True
            raise ValueError("A valid JSON request size is required")
        length = int(lengths[0])
        if not 0 < length <= limit:
            self.close_connection = True
            raise ValueError("JSON body is empty or too large")
        try:
            body = self.read_photo_bytes(length)
        except TimeoutError:
            self.close_connection = True
            raise ValueError("The request took too long. Try again.") from None
        except ValueError:
            self.close_connection = True
            raise ValueError("The JSON request was incomplete.") from None
        return json.loads(body.decode("utf-8"))

    def raw_session_token(self):
        cookie = SimpleCookie()
        try:
            cookie.load(self.headers.get("Cookie", ""))
        except Exception:
            return None
        morsel = cookie.get(COOKIE_NAME)
        return morsel.value if morsel else None

    def raw_arena_token(self):
        cookie = SimpleCookie()
        try:
            cookie.load(self.headers.get("Cookie", ""))
        except Exception:
            return None
        morsel = cookie.get(ARENA_COOKIE_NAME)
        return morsel.value if morsel else None

    def current_session(self):
        return PLATFORM.session(self.raw_session_token())

    def require_session(self, csrf=True):
        session = self.current_session()
        if not session:
            self.close_connection = True
            raise AuthRequired("Sign in is required for this operation.")
        if csrf and not matches_request_token(session["csrfToken"], self.headers.get("X-K1ND-CSRF", "")):
            self.close_connection = True
            raise Forbidden("The session safety token is missing or invalid. Refresh and try again.")
        return session

    def require_admin(self, csrf=False):
        session = self.require_session(csrf=csrf)
        if session["user"].get("role") == "admin":
            return session
        path = self.path.split("?", 1)[0]
        if path in {"/api/profile/invitations", "/api/profile/avatars/review", "/api/submissions/review", "/api/submissions/resolve",
                    "/api/appeals/review", "/api/appeals/adjudicate", "/api/reports/review", "/api/reports/resolve",
                    "/api/safety/inbox", "/api/safety/resolve", "/api/safety/ack", "/api/safety/correct-removal",
                    "/api/safety/copy-review/scan", "/api/safety/copy-review/decide"}:
            if OWNER_ACCESS.status(session)["unlocked"]:
                # Legacy queue stores check a moderator role, but actions are
                # attributed to the real owner and the profile stays personal.
                return {**session, "user": {**session["user"], "role": "admin"}}
        self.close_connection = True
        raise Forbidden("Moderator permission is required.")

    def current_arena_session(self):
        return AUDIENCE_ARENA.session(self.raw_arena_token())

    def safety_drill_role(self, session):
        user = session["user"]
        if user["id"] == os.environ.get("K1ND_OWNER_PROFILE_ID") and user.get("personalProfile"):
            return "primary"
        email = PLATFORM.private_profile_email(user["id"])
        backup = os.environ.get("K1ND_SAFETY_ALERT_BACKUP_EMAIL", "").strip()
        if email and backup and email.casefold() == backup.casefold():
            return "backup"
        raise Forbidden("This safety drill is available to its two responders.")

    def require_arena_session(self, csrf=True):
        session = self.current_arena_session()
        if not session:
            self.close_connection = True
            raise AuthRequired("Join the Live Audience Arena first.")
        if csrf and not matches_request_token(session["csrfToken"], self.headers.get("X-K1ND-ARENA-CSRF", "")):
            self.close_connection = True
            raise Forbidden("The temporary event-pass safety token is missing or invalid.")
        return session

    def do_POST(self):
        clean = self.path.split("?", 1)[0]
        try:
            if clean == "/api/auth/login": return self.handle_login()
            if clean in {"/api/auth/passkeys/start", "/api/auth/passkeys/finish",
                         "/api/profile/passkeys/start", "/api/profile/passkeys/finish",
                         "/api/profile/passkeys/remove", "/api/profile/sessions/revoke-others"}:
                return self.handle_passkey_access(clean)
            if clean in {"/api/profile/phone-auth/start", "/api/profile/phone-auth/confirm", "/api/profile/phone-auth/disable"}:
                session = self.require_session()
                self.close_connection = True
                payload = self.read_json(limit=8 * 1024)
                if not isinstance(payload, dict):
                    raise ValueError("Complete the phone verification form.")
                if clean.endswith("/start"):
                    result = PHONE_AUTH.begin(session, payload.get("password"))
                elif clean.endswith("/confirm"):
                    result = PHONE_AUTH.confirm(session, payload.get("code"))
                else:
                    result = PHONE_AUTH.disable(session, payload.get("password"), payload.get("code"))
                return self.send_json(200, {"ok": True, **result})
            if clean == "/api/auth/logout": return self.handle_logout()
            if clean in {"/api/notifications/push/subscribe", "/api/notifications/push/unsubscribe"}:
                return self.handle_push_settings(clean.endswith("/subscribe"))
            if clean == "/api/messages":
                self.close_connection = True
                user = self.require_session()["user"]
                return self.send_json(200, {"ok": True, **MESSAGES.act(user, self.read_json(limit=8192))})
            if clean == "/api/notifications/read":
                self.close_connection = True
                recipient = self.require_session(csrf=True)["user"]["id"]
                return self.send_json(200, {"ok": True, **NOTIFICATIONS.mark_read(recipient, self.read_json(limit=1024))})
            if clean == "/api/profile/create": return self.handle_profile_create()
            if clean == "/api/profile/save": return self.handle_profile_save()
            if clean == "/api/profile/password": return self.handle_profile_password()
            if clean == "/api/account-recovery/issue":
                self.close_connection = True
                session = self.require_session(csrf=True)
                result = ACCOUNT_RECOVERY.issue(session, self.read_json(limit=1024), self.request_client_address())
                return self.send_json(201, {"ok": True, **result})
            if clean == "/api/account-recovery/reset":
                self.close_connection = True
                if self.headers.get("X-K1ND-Recovery-Form") != "account-recovery":
                    raise Forbidden("Open the account recovery form on this site to reset your password.")
                result = ACCOUNT_RECOVERY.reset(self.read_json(limit=2048), self.request_client_address())
                return self.send_json(200, {"ok": True, **result})
            if clean == "/api/profile/avatar": return self.handle_avatar_upload()
            if clean == "/api/profile/avatar/prepare-heic": return self.handle_prepare_heic(avatar=True)
            if clean == "/api/profile/avatars/review": return self.handle_avatar_review()
            if clean in {"/api/owner/unlock", "/api/owner/lock"}:
                session = self.require_session(csrf=True)
                payload = self.read_json(limit=2048)
                if clean == "/api/owner/unlock":
                    if not isinstance(payload, dict) or set(payload) != {"password"}:
                        raise ValueError("Enter the separate Owner password.")
                    status = OWNER_ACCESS.unlock(session, payload["password"], self.request_client_address())
                else:
                    if not isinstance(payload, dict) or payload:
                        raise ValueError("An empty request is required to lock owner controls.")
                    status = OWNER_ACCESS.lock(session)
                return self.send_json(200, {"ok": True, "ownerAccess": status})
            if clean == "/api/posts/remove-links": return self.handle_remove_post_links()
            if clean in {"/api/posts/edit", "/api/posts/remove"}:
                return self.handle_post_management(remove=clean.endswith("/remove"))
            if clean == "/api/profile/invitations":
                session = self.require_admin(csrf=True)
                result = PLATFORM.issue_profile_invitation(session["user"], self.read_json(),
                    owner_authorized=lambda db: OWNER_ACCESS.status_in_transaction(db, session)["unlocked"])
                return self.send_json(201, {"ok": True, **result})
            if clean == "/api/profile/invitations/revoke":
                session = self.require_session()
                rows = PLATFORM.revoke_profile_invitations(session["user"], self.read_json(),
                    owner_authorized=lambda db: OWNER_ACCESS.status_in_transaction(db, session)["unlocked"])
                return self.send_json(200, {"ok": True, "invitations": rows})
            if clean in {"/api/social/preferences", "/api/social/import"}:
                actor = self.require_session()["user"]["id"]
                update = SOCIAL.import_preferences if clean.endswith("/import") else SOCIAL.set_preference
                return self.send_json(200, {"ok": True, "social": update(actor, self.read_json())})
            if clean == "/api/media/prepare-heic": return self.handle_prepare_heic()
            if clean == "/api/media/analyze": return self.handle_media()
            if clean == "/api/profile/publishing-access":
                self.close_connection = True
                session = self.require_session(csrf=True)
                result = PLATFORM.manage_publishing_access(session["user"], self.read_json(limit=1024),
                    owner_authorized=lambda db: OWNER_ACCESS.status_in_transaction(db, session)["unlocked"])
                return self.send_json(200, {"ok": True, **result})
            if clean == "/api/posts/scheduled":
                self.close_connection = True
                session = self.require_session(csrf=True)
                result = SCHEDULED_POSTS.update(session["user"], self.read_json(limit=1024))
                return self.send_json(200, {"ok": True, "scheduled": result})
            if clean == "/api/moderation/enforce": return self.handle_enforce()
            if clean == "/api/publications/commit": return self.handle_publication()
            if clean == "/api/submissions": return self.handle_submission()
            if clean == "/api/submissions/resolve": return self.handle_submission_resolution()
            if clean == "/api/appeals": return self.handle_appeal()
            if clean == "/api/appeals/adjudicate": return self.handle_adjudication()
            if clean in {"/api/account/deletion/request", "/api/account/deletion/reference"}:
                session = self.require_session()
                request, reference, created = ACCOUNT_DELETION.request(
                    session, self.read_json(limit=2048), reference_only=clean.endswith("/reference"))
                return self.send_json(201 if created else 200, {"ok": True, "request": request, "reference": reference})
            if clean == "/api/account/deletion/cancel":
                request = ACCOUNT_DELETION.cancel(self.require_session(), self.read_json(limit=256))
                return self.send_json(200, {"ok": True, "request": request})
            if clean == "/api/account/deletion/status":
                self.close_connection = True
                if (self.headers.get("X-K1ND-Deletion-Form") != "public"
                        or self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin"):
                    raise Forbidden("Open the account deletion page on this site.")
                request = ACCOUNT_DELETION.public_status(self.read_json(limit=512))
                return self.send_json(200, {"ok": True, "request": request})
            if clean == "/api/owner/account-deletions/checkpoint":
                checkpoint = ACCOUNT_DELETION.checkpoint(self.require_session(), self.read_json(limit=512))
                return self.send_json(200, {"ok": True, **checkpoint})
            if clean == "/api/owner/account-deletions/fulfil":
                request = ACCOUNT_DELETION.fulfil(self.require_session(), self.read_json(limit=4096))
                return self.send_json(200, {"ok": True, "request": request})
            if clean in {"/api/safety/submit", "/api/safety/status"}:
                self.close_connection = True
                if (self.headers.get("X-K1ND-Safety-Form") != "public"
                        or self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin"):
                    raise Forbidden("Open Safety and support on this site.")
                payload = self.read_json(limit=16 * 1024)
                if clean.endswith("/submit"):
                    requester = self.request_client_address()
                    session = self.current_session()
                    reporter = session["user"]["id"] if session and matches_request_token(
                        session["csrfToken"], self.headers.get("X-K1ND-CSRF", "")) else None
                    result, created = SAFETY_INTAKE.submit(payload, requester, reporter)
                    return self.send_json(201 if created else 200, {"ok": True, "request": result})
                if not isinstance(payload, dict):
                    raise ValueError("Enter your full private reference.")
                result = SAFETY_INTAKE.status(payload.get("reference"))
                return self.send_json(200, {"ok": True, "request": result})
            if clean == "/api/safety/resolve":
                admin = self.require_admin(csrf=True)["user"]
                result = SAFETY_INTAKE.resolve(admin, self.read_json(limit=4096), SAFETY.classify)
                return self.send_json(200, {"ok": True, "request": result})
            if clean == "/api/safety/correct-removal":
                admin = self.require_admin(csrf=True)["user"]
                payload = self.read_json(limit=4096)
                if not isinstance(payload, dict) or set(payload) != {"caseId", "reason"}:
                    raise ValueError("Choose the removed content and explain the correction.")
                result = SAFETY_INTAKE.correct_removal(admin, payload["caseId"], payload["reason"])
                return self.send_json(200, {"ok": True, "correction": result})
            if clean == "/api/safety/copy-review/scan":
                admin = self.require_admin(csrf=True)["user"]
                payload = self.read_json(limit=1024)
                if not isinstance(payload, dict) or set(payload) != {"caseId"}:
                    raise ValueError("Choose one report to check for possible copies.")
                result = SAFETY_INTAKE.scan_copies(admin, payload["caseId"])
                return self.send_json(200, {"ok": True, **result})
            if clean == "/api/safety/copy-review/decide":
                admin = self.require_admin(csrf=True)["user"]
                payload = self.read_json(limit=4096)
                if not isinstance(payload, dict) or set(payload) != {"caseId", "candidate", "decision", "reason"}:
                    raise ValueError("Choose a copy review decision and add a private reason.")
                result = SAFETY_INTAKE.decide_copy(admin, payload)
                return self.send_json(200, {"ok": True, "decision": result})
            if clean == "/api/safety/ack":
                admin = self.require_admin(csrf=True)["user"]
                acknowledged = SAFETY_INTAKE.acknowledge(admin, self.read_json(limit=1024))
                return self.send_json(200, {"ok": True, "acknowledgedAt": acknowledged})
            if clean in {"/api/safety/drill/start", "/api/safety/drill/ack"}:
                session = self.require_session()
                actor = self.safety_drill_role(session)
                payload = self.read_json(limit=1024)
                if clean.endswith("/start"):
                    if actor != "primary":
                        raise Forbidden("Only the owner can start a safety drill.")
                    if not isinstance(payload, dict) or payload.keys() - {"mode"}:
                        raise ValueError("Choose a safety drill.")
                    drill = SAFETY_DRILL.start(session["user"]["id"],
                        lambda db: OWNER_ACCESS.status_in_transaction(db, session)["unlocked"],
                        mode=payload.get("mode", "handoff"))
                else:
                    case_id = payload.get("id") if isinstance(payload, dict) else None
                    drill = SAFETY_DRILL.acknowledge(case_id, actor, session["user"]["id"])
                return self.send_json(200, {"ok": True, "drill": drill})
            if clean == "/api/reports":
                user = self.require_session()["user"]
                result = MEMBER_SAFETY.submit_report(user, self.read_json())
                return self.send_json(200 if result["alreadyReported"] else 201, {"ok": True, "durable": True, **result})
            if clean == "/api/reports/resolve":
                admin = self.require_admin(csrf=True)["user"]
                result = MEMBER_SAFETY.resolve_report(admin, self.read_json(), SAFETY.classify)
                return self.send_json(200, {"ok": True, "durable": True, **result})
            if clean == "/api/cases/update": return self.handle_case_update()
            if clean == "/api/incidents/update": return self.handle_incident_update()
            if clean == "/api/partner-notifications/authorize": return self.handle_partner_authorization()
            if clean == "/api/pilot-evaluations/run": return self.handle_pilot_evaluation()
            if clean == "/api/learning/candidates": return self.handle_learning_candidate()
            if clean == "/api/learning/advance": return self.handle_learning_advance()
            if clean == "/api/event-command/controls": return self.handle_event_controls()
            if clean == "/api/event-command/protection": return self.handle_protection_update()
            if clean == "/api/event-command/delivery-drill": return self.handle_delivery_drill()
            if clean == "/api/event-command/evidence-access": return self.handle_evidence_access()
            if clean == "/api/event-command/evidence-approve": return self.handle_evidence_approval()
            if clean == "/api/event-command/readiness-run": return self.handle_event_readiness()
            if clean == "/api/safety-intelligence/inspect": return self.handle_safety_inspect()
            if clean == "/api/safety-intelligence/adversarial-run": return self.handle_adversarial_run()
            if clean == "/api/event-safety-twin/run": return self.handle_safety_twin_run()
            if clean == "/api/event-safety-twin/reset": return self.handle_safety_twin_reset()
            if clean == "/api/event-safety-twin/controls": return self.handle_safety_twin_controls()
            if clean == "/api/event-safety-twin/escalation-authorize": return self.handle_safety_twin_authorize()
            if clean == "/api/live-match-room/message": return self.handle_match_room_message()
            if clean == "/api/live-match-room/preferences": return self.handle_match_room_preferences()
            if clean == "/api/live-match-room/reset": return self.handle_match_room_reset()
            if clean == "/api/audience-arena/hosted-event": return self.handle_hosted_event(save=True)
            if clean == "/api/audience-arena/join": return self.handle_arena_join()
            if clean == "/api/audience-arena/leave": return self.handle_arena_leave()
            if clean == "/api/audience-arena/message": return self.handle_arena_message()
            if clean == "/api/audience-arena/controls": return self.handle_arena_controls()
            if clean == "/api/audience-arena/reset": return self.handle_arena_reset()
            if clean == "/api/audience-arena/rehearsal": return self.handle_arena_rehearsal()
            if clean == "/api/tournament-operations/launch": return self.handle_tournament_launch()
            if clean == "/api/tournament-operations/reset": return self.handle_tournament_reset()
            if clean == "/api/tournament-operations/preflight": return self.handle_tournament_preflight()
            if clean == "/api/tournament-operations/incident": return self.handle_tournament_incident()
            if clean == "/api/tournament-operations/escalation-authorize": return self.handle_tournament_escalation()
            if clean == "/api/tournament-operations/athlete-phase": return self.handle_tournament_athlete_phase()
            return self.send_json(404, {"ok": False, "error": "Unknown API route"})
        except AuthRequired as error:
            return self.send_json(401, {"ok": False, "error": str(error)})
        except PasskeyLimited as error:
            return self.send_json(429, {"ok": False, "error": str(error)})
        except PhoneCodeRequired as error:
            return self.send_json(401, {"ok": False, "code": "phone_code_required", "error": str(error)})
        except PhoneCodeInvalid as error:
            return self.send_json(403, {"ok": False, "code": "phone_code_invalid", "error": str(error)})
        except InvalidProfileInvitation as error:
            return self.send_json(403, {"ok": False, "code": "signup_invitation", "error": str(error)})
        except (Forbidden, PermissionError) as error:
            return self.send_json(403, {"ok": False, "error": str(error)})
        except ArenaRateLimited as error:
            return self.send_json(429, {"ok": False, "error": str(error), "retryAfter": error.retry_after}, {"Retry-After": str(error.retry_after)})
        except MessageUnavailable as error:
            return self.send_json(404, {"ok": False, "error": str(error)})
        except MessageConflict as error:
            return self.send_json(409, {"ok": False, "error": str(error)})
        except DeletionConflict as error:
            return self.send_json(409, {"ok": False, "error": str(error)})
        except DeletionLimited as error:
            return self.send_json(429, {"ok": False, "error": str(error), "retryAfter": 600}, {"Retry-After": "600"})
        except DeletionUnavailable as error:
            return self.send_json(503, {"ok": False, "error": str(error)})
        except (SafetyIntakeLimited, MessageRateLimited) as error:
            return self.send_json(429, {"ok": False, "error": str(error)})
        except DuplicateSafetyIntake as error:
            return self.send_json(409, {"ok": False, "error": str(error)})
        except InvalidOriginalSafetyReference as error:
            return self.send_json(400, {"ok": False, "error": str(error), "code": "safety_original_reference"})
        except RecoveryRateLimited as error:
            return self.send_json(429, {"ok": False, "error": str(error), "code": "recovery_rate_limited", "retryAfter": error.retry_after}, {"Retry-After": str(error.retry_after)})
        except RecoveryInvalid as error:
            return self.send_json(400, {"ok": False, "error": str(error), "code": "recovery_invalid"})
        except RecoveryPasswordInvalid as error:
            return self.send_json(400, {"ok": False, "error": str(error), "code": "recovery_password_invalid"})
        except UnsupportedPublicEmoji as error:
            return self.send_json(400, {"ok": False, "error": str(error), "code": "unsupported_emoji"})
        except (ValueError, json.JSONDecodeError) as error:
            return self.send_json(400, {"ok": False, "error": str(error)})
        except Exception as error:
            return self.send_json(500, {"ok": False, "error": f"Server operation failed: {type(error).__name__}"})

    def cookie_value(self, name):
        try:
            morsel = SimpleCookie(self.headers.get("Cookie", "")).get(name)
            return morsel.value if morsel else None
        except (CookieError, ValueError, TypeError):
            return None

    def push_personal_session(self, *, csrf=True):
        session = self.require_session(csrf=csrf)
        if session["user"].get("personalProfile") is not True:
            raise Forbidden("Use a personal profile for Home Screen notifications.")
        return session

    def handle_push_settings(self, subscribe):
        self.close_connection = True
        session = self.push_personal_session()
        payload = self.read_json(limit=4096)
        if not isinstance(payload, dict):
            raise ValueError("Complete the Home Screen notifications form.")
        device = self.cookie_value(PUSH_DEVICE_COOKIE)
        if subscribe:
            device = HOME_SCREEN_PUSH.subscribe(session, payload, device)
            cookie = self.session_cookie(PUSH_DEVICE_COOKIE, device, int(DEVICE_AGE.total_seconds()))
        else:
            HOME_SCREEN_PUSH.unsubscribe(session, payload, device)
            cookie = self.session_cookie(PUSH_DEVICE_COOKIE, "", 0)
        return self.send_json(200, {"ok": True, "subscribed": subscribe}, {"Set-Cookie": cookie})

    def handle_passkey_access(self, clean):
        self.close_connection = True
        origin = self.headers.get("Origin", "")
        rp_id = relying_party(origin, self.server.server_port, hosted=SECURE_COOKIES)
        if not passkeys_available() and clean != "/api/profile/sessions/revoke-others":
            raise ValueError("Passkeys are unavailable here. Use your password to sign in.")
        payload = self.read_json(limit=48 * 1024)
        if not isinstance(payload, dict):
            raise ValueError("Complete the account security form.")
        if clean == "/api/auth/passkeys/start":
            if self.current_session():
                raise Forbidden("Sign out before signing in with a passkey.")
            reference, result = PASSKEYS.start_login(origin, rp_id, self.request_client_address())
            return self.send_json(200, {"ok": True, **result},
                                  {"Set-Cookie": self.session_cookie(PASSKEY_COOKIE_NAME, reference, CHALLENGE_SECONDS)})
        if clean == "/api/auth/passkeys/finish":
            if self.current_session():
                raise Forbidden("Sign out before signing in with a passkey.")
            session = PASSKEYS.finish_login(self.cookie_value(PASSKEY_COOKIE_NAME), payload.get("credential"), origin)
            return self.send_session(session)
        session = self.require_session()
        if clean == "/api/profile/passkeys/start":
            result = PASSKEYS.start_registration(session, payload, origin, rp_id)
        elif clean == "/api/profile/passkeys/finish":
            result = PASSKEYS.finish_registration(session, payload, origin)
        elif clean == "/api/profile/passkeys/remove":
            result = PASSKEYS.remove(session, payload)
        else:
            result = PASSKEYS.revoke_other_sessions(session, payload)
        return self.send_json(200, {"ok": True, **result})

    def handle_login(self):
        payload = self.read_json()
        if not isinstance(payload, dict):
            raise ValueError("Enter your account and password.")
        session = PLATFORM.authenticate(payload.get("userId"), payload.get("pin"), self.request_client_address(),
            second_factor=lambda db, user_id: PHONE_AUTH.check_login(db, user_id, payload.get("phoneCode")))
        return self.send_session(session)

    def send_session(self, session, status=200):
        cookie = self.session_cookie(COOKIE_NAME, session["token"], 28800)
        user = session["user"]
        HOME_SCREEN_PUSH.rebind(self.cookie_value(PUSH_DEVICE_COOKIE), session)
        payload = {"ok": True, "authenticated": True, "user": user, "csrfToken": session["csrfToken"],
                   "expiresAt": session["expiresAt"], "social": SOCIAL.snapshot(user["id"]),
                   "myReports": MEMBER_SAFETY.reports_for(user), "ownerAccess": OWNER_ACCESS.status(session),
                   "mySafetyHidden": SAFETY_INTAKE.hidden_links(user["id"])}
        if "avatarReview" in session:
            payload["avatarReview"] = session["avatarReview"]
        return self.send_json(status, payload, {"Set-Cookie": cookie})

    def profile_form_session(self):
        if self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin":
            raise Forbidden("Open the invitation form on this site to create your profile.")
        previous = self.current_session()
        if previous:
            return self.require_session()
        if self.headers.get("X-K1ND-Profile-Form") != "invitation":
            raise Forbidden("Open the invitation form on this site to create your profile.")
        return None

    def handle_profile_create(self):
        self.close_connection = True
        previous = self.profile_form_session()
        content_type = self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
        length = int(self.headers.get("Content-Length", "0") or 0)
        if content_type != "application/json" or length <= 0:
            raise ValueError("Provide your invitation, handle, password and public profile details.")
        if length > SIGNUP_JSON_LIMIT:
            return self.send_json(413, {"ok": False, "code": "signup_photo",
                                       "error": "We couldn’t make this profile photo small enough. Choose another image."})
        try:
            data = json.loads(self.read_photo_bytes(length).decode("utf-8"))
        except TimeoutError:
            return self.send_json(408, {"ok": False, "code": "signup_photo",
                                       "error": "The upload took too long. Try creating your profile again."})
        if not isinstance(data, dict) or (data.keys() - {"avatar"}) != {"invitation", "handle", "password", "profile"}:
            raise ValueError("Provide your invitation, handle, password and public profile details.")
        if data.get("avatar") is None:
            return self.send_json(400, {"ok": False, "code": "signup_photo",
                                       "error": "Choose a profile photo to create your profile."})
        # Reject invalid invitations before using the shared photo decoder.
        PLATFORM.check_profile_invitation(data["invitation"])
        if not PHOTO_PREPARATION_SLOT.acquire(blocking=False):
            return self.send_json(503, {"ok": False, "code": "signup_photo",
                                       "error": "Photo processing is busy. Try again in a moment."}, {"Retry-After": "2"})
        try:
            jpeg = normalize_signup_avatar(data["avatar"])
        except ValueError as error:
            return self.send_json(400, {"ok": False, "code": "signup_photo", "error": str(error)})
        except AvatarDecoderUnavailable as error:
            return self.send_json(503, {"ok": False, "code": "signup_photo", "error": str(error)})
        finally:
            PHOTO_PREPARATION_SLOT.release()
        session = PLATFORM.create_personal_profile(data["invitation"], data["handle"], data["password"], data["profile"],
                                                  SAFETY.classify, avatar_jpeg=jpeg, previous_session=previous)
        return self.send_session(session, 201)

    def handle_profile_save(self):
        session = self.require_session()
        user = PLATFORM.save_personal_profile(session["user"], self.read_json(), SAFETY.classify)
        return self.send_json(200, {"ok": True, "user": user})

    def handle_profile_password(self):
        session = self.require_session(csrf=True)
        payload = self.read_json()
        if not isinstance(payload, dict) or set(payload) != {"currentPassword", "newPassword"}:
            raise ValueError("Provide the current and new passwords.")
        result = PLATFORM.change_personal_password(session, payload["currentPassword"], payload["newPassword"],
                                                  self.request_client_address())
        return self.send_json(200, {"ok": True, **result})

    def handle_avatar_upload(self):
        self.close_connection = True
        session = self.require_session(csrf=True)
        if session["user"].get("personalProfile") is not True:
            raise Forbidden("Create your own profile to manage its photo.")
        content_type = self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
        if content_type == "application/json":
            data = self.read_json(limit=1024)
            if not isinstance(data, dict) or set(data) != {"remove"} or data["remove"] is not True:
                raise ValueError("Choose a photo or remove your current profile photo.")
            return self.send_json(200, {"ok": True, **PLATFORM.save_personal_avatar(session, None)})
        if content_type not in AVATAR_INPUT_TYPES:
            return self.send_json(415, {"ok": False, "error": "Choose a JPEG, PNG, WebP or GIF photo."})
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length <= 0:
            raise ValueError("This photo is empty or could not be read.")
        if length > MAX_AVATAR_INPUT_BYTES:
            return self.send_json(413, {"ok": False, "error": "Choose a prepared profile photo up to 1.5 MB."})
        if not PHOTO_PREPARATION_SLOT.acquire(blocking=False):
            return self.send_json(503, {"ok": False, "error": "Photo processing is busy. Try again in a moment."},
                                  {"Retry-After": "2"})
        try:
            data = self.read_photo_bytes(length)
            jpeg = normalize_avatar(bytes(data), content_type)
        except TimeoutError:
            return self.send_json(408, {"ok": False, "error": "The upload took too long. Try saving the photo again."})
        except AvatarDecoderUnavailable as error:
            return self.send_json(503, {"ok": False, "error": str(error)})
        finally:
            PHOTO_PREPARATION_SLOT.release()
        return self.send_json(200, {"ok": True, **PLATFORM.save_personal_avatar(session, jpeg)})

    def handle_avatar_review(self):
        self.close_connection = True
        reviewer = self.require_admin(csrf=True)["user"]
        data = self.read_json(limit=1024)
        if not isinstance(data, dict) or set(data) != {"id", "decision"}:
            raise ValueError("Choose a pending profile photo and a decision.")
        try:
            decision = PLATFORM.resolve_avatar_review(reviewer, data["id"], data["decision"])
        except AvatarReviewChanged as error:
            return self.send_json(409, {"ok": False, "error": str(error)})
        return self.send_json(200, {"ok": True, "decision": decision})

    def handle_remove_post_links(self):
        user = self.require_session(csrf=True)["user"]
        payload = self.read_json()
        if not isinstance(payload, dict) or set(payload) != {"postId", "domain"}:
            raise ValueError("Provide the post and the domain whose links should be removed.")

        def accept_caption(text):
            validate_public_emoji(text)
            return not (is_demo_betting_disclosure(text) or is_demo_appearance_attack(text)
                        or public_posting_block(text) or SAFETY.classify(text)["outcome"] != "clean")

        result = POST_LINK_REMOVAL.remove_for_author(user, payload["postId"], payload["domain"], accept_caption)
        return self.send_json(200, {"ok": True, **result})

    def handle_post_management(self, *, remove):
        self.close_connection = True
        actor = self.require_session(csrf=True)["user"]["id"]
        data = self.read_json(limit=1024 if remove else 64 * 1024)

        def classify(text):
            result = SAFETY.classify(text)
            if is_demo_betting_disclosure(text):
                return {**result, "outcome": "block", "category": "gambling_disclosure", "reason": DEMO_BETTING_REASON,
                        "matchedRuleIds": [*result["matchedRuleIds"], DEMO_BETTING_CORRECTION],
                        "policyVersion": DEMO_BETTING_CORRECTION}
            return result

        try:
            if remove:
                result = POST_MANAGEMENT.remove(actor, data)
                return self.send_json(200, {"ok": True, **result, "social": SOCIAL.snapshot(actor)})
            result, rejected = POST_MANAGEMENT.edit(actor, data, classify, preview_for)
        except PostConflict as error:
            return self.send_json(409, {"ok": False, "code": "post_conflict", "error": str(error)})
        if rejected:
            return self.send_json(422, {"ok": False, "code": "post_revision_requires_edit", **rejected})
        return self.send_json(200, {"ok": True, **result})

    def handle_logout(self):
        if int(self.headers.get("Content-Length", "0") or 0):
            self.read_json()
        self.require_session(csrf=True)
        PLATFORM.revoke_session(self.raw_session_token())
        return self.send_json(200, {"ok": True, "authenticated": False, "social": SOCIAL.snapshot()}, {"Set-Cookie": self.session_cookie(COOKIE_NAME, "", 0)})

    @staticmethod
    def owner_post_requires_revision(session, content_type):
        return (content_type == "post" and session["user"].get("personalProfile") is True
                and OWNER_ACCESS.status(session)["eligible"])

    def handle_enforce(self):
        session = self.require_session(csrf=True)
        payload = self.read_json()
        user = session["user"]
        content_type = str(payload.get("contentType") or "")
        if content_type not in {"post", "comment"}:
            raise ValueError("Content type must be post or comment.")
        context = payload.get("context") if isinstance(payload.get("context"), dict) else {}
        PLATFORM.validate_member_participation(user, content_type, context)
        if content_type == "post" and not user.get("canPost"):
            raise Forbidden("This account does not have trusted-poster permission.")
        if content_type == "comment" and user.get("role") == "observer" and not user.get("personalProfile"):
            raise Forbidden("Only verified participants can comment.")
        text = str(payload.get("text", "")).strip()
        if not text or len(text) > 5000:
            raise ValueError("Text must contain between 1 and 5000 characters")
        validate_public_emoji(text)
        client = payload.get("clientDecision") or {}
        client_outcome = client.get("outcome")
        invalid_client = client_outcome not in RANK
        if invalid_client:
            client_outcome = "review"
        server = SAFETY.classify(text)
        if is_demo_betting_disclosure(text) and server["outcome"] != "block":
            server = {
                **server,
                "outcome": "block",
                "category": "gambling_disclosure",
                "reason": DEMO_BETTING_REASON,
                "matchedRuleIds": [*server["matchedRuleIds"], DEMO_BETTING_CORRECTION],
                "policyVersion": DEMO_BETTING_CORRECTION,
            }
        media_sha = payload.get("mediaSha256")
        known_asset = payload.get("photoKey") if payload.get("photoKey") in {"action", "stadium", "clay", "ball"} else None
        media = EVIDENCE.get_media(media_sha) if media_sha else None
        if media_sha and not media:
            media_outcome, media_reason = "review", "Media evidence hash was not issued by this server"
        elif media:
            media_outcome, media_reason = media["server_outcome"], media["server_reason"]
        elif known_asset:
            media_outcome, media_reason = "clean", f"Known local asset manifest verified: {known_asset}"
        else:
            media_outcome, media_reason = "clean", "No uploaded media attached"
        target_id = context.get("targetUserId")
        prior = EVIDENCE.prior_targeted_interventions(user["id"], target_id)
        base_final = strongest_outcome(client_outcome, server["outcome"], media_outcome)
        context_decision = CONTEXT.assess(base_final, context, prior)
        final = strongest_outcome(base_final, context_decision["outcome"])
        source_rows = [
            (client_outcome, client.get("category") or "client_policy", client.get("reason") or "Browser policy decision"),
            (server["outcome"], server["category"], server["reason"]),
            (media_outcome, "server_media_evidence", media_reason),
            (context_decision["outcome"], "contextual_targeting", context_decision["reason"]),
        ]
        source = next((row for row in source_rows[1:] if row[0] == final), source_rows[0])
        row = {
            "userId": user["id"], "contentType": content_type,
            "contentHash": hashlib.sha256(text.encode("utf-8")).hexdigest(), "textPreview": preview_for(text, final),
            "clientOutcome": client_outcome, "serverOutcome": server["outcome"], "finalOutcome": final,
            "category": source[1], "reason": source[2], "policyVersion": server.get("policyVersion", SAFETY.version),
            "matchedRuleIds": server["matchedRuleIds"], "mediaSha256": media_sha, "targetUserId": target_id,
        }
        with PLATFORM.lock:
            # A moderation check can finish while staff fulfil an erasure.
            self.require_session()
            receipt = EVIDENCE.record_decision(row)
            if (content_type == "comment" and isinstance(context.get("postId"), str) and context["postId"]
                    and (context.get("parentId") is None or isinstance(context["parentId"], str))):
                PLATFORM.bind_personal_comment_receipt(receipt["receiptId"], context)
            case_id = PLATFORM.create_case(receipt, context)
            operations = PILOT.after_decision(receipt, context, case_id)
            event_command = EVENT.after_decision(receipt, context, operations, text)
        ensemble = ENSEMBLE.explain(client_outcome, server, context_decision, media_outcome, final)
        safety_intelligence = SAFETY.explain(text, server, context_decision, context, client_outcome, media_outcome, final)
        response = {
            "ok": True, "outcome": final, "category": source[1], "reason": source[2],
            "receiptId": receipt["receiptId"], "signature": receipt["signature"], "createdAt": receipt["createdAt"],
            "policyVersion": server.get("policyVersion", SAFETY.version), "serverDecision": server, "contextDecision": context_decision,
            "mediaDecision": {"outcome": media_outcome, "reason": media_reason, "verified": bool(media),
                              "scanAvailable": (media["ocr_status"] == "active" and media["visual_status"] == "active")
                              if media else None},
            "caseId": case_id, "authenticatedUserId": user["id"],
            "ensembleDecision": ensemble, "operationalIntelligence": operations,
            "eventCommand": event_command,
            "safetyIntelligence": safety_intelligence,
            "tamperDetected": invalid_client or str(payload.get("userId") or user["id"]) != user["id"] or RANK[server["outcome"]] > RANK[client_outcome],
            "durable": True,
        }
        if self.owner_post_requires_revision(session, content_type):
            response["authorReviewMode"] = "revise"
        return self.send_json(200, response)

    def handle_safety_inspect(self):
        self.require_admin(csrf=True)
        payload = self.read_json()
        text = str(payload.get("text") or "").strip()
        if not text or len(text) > 5000:
            raise ValueError("Text must contain between 1 and 5000 characters")
        context = payload.get("context") if isinstance(payload.get("context"), dict) else {}
        return self.send_json(200, {"ok": True, "analysis": SAFETY.inspect(text, context), "rawTextReturned": False})

    def handle_adversarial_run(self):
        self.require_admin(csrf=True)
        self.read_json()
        return self.send_json(200, {"ok": True, "adversarialGate": ADVERSARIAL.run()})

    def read_photo_bytes(self, length):
        data = bytearray(length)
        received = 0
        deadline = monotonic() + 20
        with memoryview(data) as body:
            while received < length:
                remaining = deadline - monotonic()
                if remaining <= 0:
                    raise TimeoutError
                self.connection.settimeout(remaining)
                chunk_size = self.rfile.readinto1(body[received:])
                if not chunk_size:
                    raise ValueError("This photo was not received completely. Choose it again.")
                received += chunk_size
        self.connection.settimeout(10)
        return data

    def handle_prepare_heic(self, *, avatar=False):
        # Close the connection if authentication or headers are rejected with
        # part of the request body unread.
        self.close_connection = True
        invitation = self.headers.get("X-K1ND-Profile-Invitation") if avatar else None
        if invitation is not None:
            if self.headers.get("X-K1ND-Profile-Form") != "invitation":
                raise Forbidden("Open the invitation form on this site to prepare your profile photo.")
            self.profile_form_session()
            PLATFORM.check_profile_invitation(invitation)
        else:
            session = self.require_session(csrf=True)
            if avatar and session["user"].get("personalProfile") is not True:
                raise Forbidden("Create your own profile to manage its photo.")
            if not avatar and not session["user"].get("canPost"):
                raise Forbidden("This profile needs publishing access to attach photos.")
        content_type = self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
        if content_type not in HEIC_TYPES:
            return self.send_json(415, {"ok": False, "error": "Choose a HEIC or HEIF photo."})
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length <= 0:
            raise ValueError("This photo is empty or could not be read.")
        if length > MAX_HEIC_BYTES:
            return self.send_json(413, {"ok": False, "error": "Choose a photo up to 32 MB."})
        if not PHOTO_PREPARATION_SLOT.acquire(blocking=False):
            return self.send_json(503, {"ok": False, "error": "Photo resizing is busy. Try again in a moment."},
                                  {"Retry-After": "2"})

        try:
            jpeg = prepare_heic_photo(self.read_photo_bytes(length))
        except TimeoutError:
            return self.send_json(408, {"ok": False, "error": "The upload took too long. Try choosing the photo again."})
        except PhotoResizeError as error:
            return self.send_json(error.status, {"ok": False, "error": str(error)})
        finally:
            PHOTO_PREPARATION_SLOT.release()
        return self.send_binary(200, jpeg, "image/jpeg")

    def handle_media(self):
        self.close_connection = True
        session = self.require_session(csrf=True)
        if session["user"].get("role") == "observer" and not session["user"].get("canPost"):
            raise Forbidden("Only verified participants can submit media.")
        content_type = self.headers.get("Content-Type", "")
        length = int(self.headers.get("Content-Length", "0") or 0)
        if not content_type.startswith("image/"):
            self.close_connection = True
            return self.send_json(415, {"ok": False, "error": "Only image uploads are accepted"})
        if length <= 0 or length > MAX_IMAGE_BYTES:
            self.close_connection = True
            return self.send_json(413, {"ok": False, "error": "Choose an image up to 1.5 MB."})
        if not PHOTO_PREPARATION_SLOT.acquire(blocking=False):
            return self.send_json(503, {"ok": False, "error": "Photo checking is busy. Try again in a moment."},
                                  {"Retry-After": "2"})
        try:
            data = bytes(self.read_photo_bytes(length))
            source_sha = hashlib.sha256(data).hexdigest()
            data, content_type = prepare_post_photo(data, content_type)
            return self.scan_media(data, content_type, session, source_sha)
        except TimeoutError:
            return self.send_json(408, {"ok": False, "error": "The upload took too long. Try Publish again."})
        finally:
            PHOTO_PREPARATION_SLOT.release()

    def scan_media(self, data, content_type, session, source_sha):
        suffixes = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif"}
        suffix = suffixes.get(content_type.split(";", 1)[0], ".img")
        temp_path = None
        try:
            analysis = {"ok": False, "engine": "unavailable", "text": "", "confidence": 0, "observations": [], "classifications": [], "visualOk": False}
            script = ROOT / "assets" / "server" / "media_ocr.swift"
            binary = ROOT / "assets" / "server" / "media_ocr"
            if HOSTED_MEDIA_ENABLED:
                analysis = analyze_hosted_media(data)
            elif platform.system() == "Darwin" and Path("/usr/bin/swift").exists() and script.exists():
                with tempfile.NamedTemporaryFile(prefix="k1nd-media-", suffix=suffix, delete=False) as handle:
                    handle.write(data)
                    temp_path = handle.name
                use_binary = binary.exists() and platform.machine().lower() in {"arm64", "aarch64"}
                command = [str(binary), temp_path] if use_binary else ["/usr/bin/swift", str(script), temp_path]
                try:
                    run = subprocess.run(command, capture_output=True, text=True, timeout=20 if use_binary else 150, check=False)
                    if run.stdout.strip(): analysis = json.loads(run.stdout)
                    elif run.stderr.strip(): analysis = {**analysis, "error": run.stderr.strip()[-240:]}
                except (subprocess.TimeoutExpired, json.JSONDecodeError) as error:
                    analysis = {**analysis, "error": f"Vision analysis unavailable: {type(error).__name__}"}
            sha256 = hashlib.sha256(data).hexdigest()
            classifications = analysis.get("classifications", [])
            provider = analysis.get("visualProvider", "Apple Vision general classifier")
            visual = VISUAL.assess(sha256, classifications, bool(analysis.get("visualOk")), provider=provider)
            text_decisions = [SAFETY.classify(analysis.get("text", ""))]
            text_decisions.extend(SAFETY.classify(item.get("text", "")) for item in analysis.get("observations", []))
            text_outcome = strongest_outcome(*(item["outcome"] for item in text_decisions))
            ocr_outcome = strongest_outcome(text_outcome, "review") if not analysis.get("ok") or analysis.get("ocrNeedsReview") else text_outcome
            server_outcome = strongest_outcome(ocr_outcome, visual["outcome"])
            if server_outcome == "block": server_reason = "Server media evidence contains a hard-block safety signal"
            elif server_outcome in {"warning", "review"}: server_reason = "Automated checks flagged the image or embedded text"
            else: server_reason = "OCR and the configured visual ensemble found no enforceable signal"
            visual_status = "active" if analysis.get("visualOk") else "unavailable"
            EVIDENCE.record_media({
                "sha256": sha256, "bytes": len(data), "width": analysis.get("width"), "height": analysis.get("height"),
                "ocrTextHash": hashlib.sha256(str(analysis.get("text", "")).encode("utf-8")).hexdigest(),
                "ocrConfidence": analysis.get("confidence", 0), "ocrStatus": "active" if analysis.get("ok") else "unavailable",
                "visualProvider": provider, "visualStatus": visual_status,
                "classifications": classifications, "safetySignals": visual["signals"], "serverOutcome": server_outcome, "serverReason": server_reason,
            }, metadata_prepared=True)
            return self.send_json(200, {
                "ok": True, "privacy": "processed on the K1ND.WORLD server", "sha256": sha256,
                "sourceSha256": source_sha,
                "preparedImage": f"data:{content_type};base64,{base64.b64encode(data).decode('ascii')}",
                "authenticatedUserId": session["user"]["id"],
                "media": {"contentType": content_type.split(";", 1)[0], "bytes": len(data), "width": analysis.get("width"), "height": analysis.get("height")},
                "ocr": {key: analysis.get(key) for key in ["ok", "engine", "text", "confidence", "observations", "width", "height", "error"] if analysis.get(key) is not None},
                "visualClassifier": {"status": visual_status, "provider": provider, "modelType": "provider ensemble with explicit capability states", "classifications": classifications, "safetySignals": visual["signals"], "providers": visual["providers"]},
                "serverMediaDecision": {"outcome": server_outcome, "reason": server_reason, "policyVersion": POLICY.version, "durable": True},
                "manipulationSignals": [], "manipulationDetector": {"status": "not_configured", "reason": "No production forensic manipulation model is bundled"},
            })
        finally:
            if temp_path:
                try: Path(temp_path).unlink(missing_ok=True)
                except OSError: pass

    def handle_publication(self):
        session = self.require_session(csrf=True)
        payload = self.read_json(limit=POST_JSON_LIMIT)
        if not isinstance(payload, dict):
            raise ValueError("Provide a publication and its moderation receipt.")
        user = session["user"]
        text = str(payload.get("text", ""))
        content_type = str(payload.get("contentType") or "")
        if not text or len(text) > 5000:
            raise ValueError("Publication text must contain between 1 and 5000 characters")
        PLATFORM.validate_member_participation(user, content_type, payload.get("metadata"), payload.get("receiptId") or "")
        if content_type == "post" and not user.get("canPost"):
            raise Forbidden("This account does not have trusted-poster permission.")
        if content_type == "comment" and user.get("role") == "observer" and not user.get("personalProfile"):
            raise Forbidden("Only verified participants can comment.")
        # A clean receipt may predate the current publication rule.
        if content_type in {"post", "comment"} and is_demo_betting_disclosure(text):
            raise ValueError(DEMO_BETTING_REASON)
        if content_type in {"post", "comment"} and is_demo_appearance_attack(text):
            raise ValueError(DEMO_APPEARANCE_ATTACK_REASON)
        if content_type in {"post", "comment"}:
            validate_public_emoji(text)
            posting_block = public_posting_block(text)
            if posting_block:
                raise ValueError(posting_block[1])
        if content_type == "post":
            metadata = payload.get("metadata", {})
            receipt = EVIDENCE.get_decision(payload.get("receiptId")) if payload.get("receiptId") else None
            try:
                attachment = validate_post_attachment(metadata, receipt, EVIDENCE.get_media)
            except PhotoDescriptionError as error:
                return self.send_json(400, {"ok": False, "code": "photo_description_invalid", "error": str(error)})
            except ValueError as error:
                return self.send_json(400, {"ok": False, "code": "photo_attachment_invalid", "error": str(error)})
            if attachment["imageAlt"]:
                validate_public_emoji(attachment["imageAlt"])
                if SAFETY.classify(attachment["imageAlt"])["outcome"] != "clean":
                    return self.send_json(400, {"ok": False, "code": "photo_description_invalid",
                                                "error": "Review the wording in the photo description and try again."})
            payload["metadata"] = {**metadata, **attachment}
        publication = {**payload, "userId": user["id"], "contentType": content_type, "text": text}
        if "schedule" in payload:
            if content_type != "post":
                raise ValueError("Only posts can be scheduled.")
            try:
                queued = SCHEDULED_POSTS.schedule(user, publication)
            except ValueError as error:
                return self.send_json(400, {"ok": False, "code": "schedule_invalid", "error": str(error)})
            return self.send_json(201, {"ok": True, "durable": True, "scheduled": queued})
        if content_type == "post":
            ledger, content = SCHEDULED_POSTS.commit_now(user, publication)
        else:
            with PLATFORM.lock:
                self.require_session()
                ledger = EVIDENCE.record_publication(publication)
                content = PLATFORM.create_publication(ledger["publicationId"], payload.get("receiptId"), user, content_type, text, payload.get("metadata"))
        return self.send_json(201, {"ok": True, "authorized": True, "durable": True, **ledger, "content": content, "authenticatedUserId": user["id"]})

    def handle_submission(self):
        session = self.require_session(csrf=True)
        payload = self.read_json(limit=POST_JSON_LIMIT)
        if not isinstance(payload, dict):
            raise ValueError("Provide the submission and its moderation receipt.")
        allow_post_review = not self.owner_post_requires_revision(session, payload.get("contentType", "post"))
        try:
            with PLATFORM.lock:
                session = self.require_session()
                submission, created = SUBMISSIONS.submit(session["user"], payload, SAFETY.classify,
                                                         allow_post_review=allow_post_review)
        except OwnerPostRevisionRequired as error:
            return self.send_json(403, {"ok": False, "code": "owner_post_revision_required", "error": str(error)})
        except PhotoDescriptionError as error:
            return self.send_json(400, {"ok": False, "code": "photo_description_invalid", "error": str(error)})
        return self.send_json(201 if created else 200, {"ok": True, "durable": True, "submission": submission})

    def handle_submission_resolution(self):
        session = self.require_admin(csrf=True)
        payload = self.read_json()
        if not isinstance(payload, dict):
            raise ValueError("Provide a submission and moderator decision.")

        def publication_guard(text):
            # Human review does not bypass the existing hard-block safeguards.
            return (has_unsupported_public_emoji(text) or is_demo_betting_disclosure(text) or is_demo_appearance_attack(text)
                    or public_posting_block(text) or SAFETY.classify(text)["outcome"] == "block")

        submission, changed = SUBMISSIONS.resolve(session["user"], payload, SAFETY.classify, publication_guard)
        return self.send_json(200, {"ok": True, "durable": True, "changed": changed, "submission": submission})

    def handle_appeal(self):
        self.require_session()
        payload = self.read_json()
        with PLATFORM.lock:
            session = self.require_session()
            result = MEMBER_SAFETY.submit_appeal(session["user"], payload)
        return self.send_json(200 if result["idempotent"] else 201, {"ok": True, "durable": True, **result})

    def handle_adjudication(self):
        session = self.require_admin(csrf=True)
        result = MEMBER_SAFETY.adjudicate(session["user"], self.read_json(), SAFETY.classify)
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_case_update(self):
        session = self.require_admin(csrf=True)
        payload = self.read_json()
        result = PLATFORM.update_case(payload.get("caseId"), session["user"]["id"], payload.get("status"), payload.get("notes"))
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_incident_update(self):
        session = self.require_admin(csrf=True)
        payload = self.read_json()
        result = PILOT.update_incident(payload.get("incidentId"), session["user"]["id"], payload.get("status"), payload.get("notes"))
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_partner_authorization(self):
        session = self.require_admin(csrf=True)
        payload = self.read_json()
        result = PILOT.authorize_partner_notification(payload.get("notificationId"), session["user"]["id"], payload.get("notes"))
        event_delivery = EVENT.on_partner_authorized(payload.get("notificationId"), session["user"]["id"])
        return self.send_json(200, {"ok": True, "durable": True, **result, "eventDelivery": event_delivery})

    def handle_pilot_evaluation(self):
        session = self.require_admin(csrf=True)
        result = PILOT.run_evaluation(session["user"]["id"])
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_learning_candidate(self):
        session = self.require_admin(csrf=True)
        result = PILOT.create_learning_candidate(session["user"]["id"], self.read_json())
        return self.send_json(201, {"ok": True, "durable": True, **result})

    def handle_learning_advance(self):
        session = self.require_admin(csrf=True)
        payload = self.read_json()
        result = PILOT.advance_learning_candidate(session["user"]["id"], payload.get("candidateId"), payload.get("nextStatus"))
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_event_controls(self):
        session = self.require_admin(csrf=True)
        result = EVENT.update_controls(session["user"]["id"], self.read_json())
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_protection_update(self):
        session = self.require_admin(csrf=True)
        payload = self.read_json()
        result = EVENT.update_protection(session["user"]["id"], payload.get("userId"), payload.get("level"), payload.get("notes"))
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_delivery_drill(self):
        session = self.require_admin(csrf=True)
        result = EVENT.run_delivery_drill(session["user"]["id"], self.read_json().get("scenario"))
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_evidence_access(self):
        session = self.require_admin(csrf=True)
        payload = self.read_json()
        result = EVENT.request_evidence_access(session["user"]["id"], payload.get("incidentId"), payload.get("scope"), payload.get("reason"))
        return self.send_json(201, {"ok": True, "durable": True, **result})

    def handle_evidence_approval(self):
        session = self.require_admin(csrf=True)
        result = EVENT.approve_evidence_access(session["user"]["id"], self.read_json().get("accessId"))
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_event_readiness(self):
        session = self.require_admin(csrf=True)
        result = EVENT.run_readiness_drill(session["user"]["id"])
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_safety_twin_run(self):
        session = self.require_admin(csrf=True)
        result = SAFETY_TWIN.run(session["user"]["id"], self.read_json())
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_safety_twin_reset(self):
        session = self.require_admin(csrf=True)
        self.read_json()
        result = SAFETY_TWIN.reset(session["user"]["id"])
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_safety_twin_controls(self):
        session = self.require_admin(csrf=True)
        result = SAFETY_TWIN.update_controls(session["user"]["id"], self.read_json())
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_safety_twin_authorize(self):
        session = self.require_admin(csrf=True)
        payload = self.read_json()
        result = SAFETY_TWIN.authorize_packet(session["user"]["id"], payload.get("packetId"))
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_match_room_message(self):
        session = self.require_session(csrf=True)
        result = MATCH_ROOM.submit(session["user"], self.read_json())
        return self.send_json(201, {"ok": True, "durable": True, **result})

    def handle_match_room_preferences(self):
        session = self.require_session(csrf=True)
        result = MATCH_ROOM.update_preferences(session["user"], self.read_json())
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_match_room_reset(self):
        session = self.require_admin(csrf=True)
        self.read_json()
        return self.send_json(200, {"ok": True, "durable": True, "room": MATCH_ROOM.reset(session["user"]["id"])})

    def handle_hosted_event(self, save=False):
        session = self.require_session(csrf=save)
        if not OWNER_ACCESS.status(session)["unlocked"]:
            raise Forbidden("Unlock Owner controls to manage the hosted match.")
        def authorize(db):
            return OWNER_ACCESS.status_in_transaction(db, session)["unlocked"]
        event = (AUDIENCE_ARENA.save_hosted_event(self.read_json(limit=4096), session["user"]["id"], authorize)
                 if save else AUDIENCE_ARENA.hosted_event_for_owner(authorize))
        return self.send_json(200, {"ok": True, "event": event})

    def handle_arena_join(self):
        member = self.current_session()
        result = AUDIENCE_ARENA.join(self.read_json(), member_id=member["user"]["id"] if member else None,
                                     previous_token=self.raw_arena_token())
        token = result.pop("token")
        cookie = self.session_cookie(ARENA_COOKIE_NAME, token, 28800)
        return self.send_json(201, {"ok": True, "durable": True, **result}, {"Set-Cookie": cookie})

    def handle_arena_leave(self):
        session = self.require_arena_session(csrf=True)
        self.read_json()
        result = AUDIENCE_ARENA.leave(session["participantId"])
        return self.send_json(200, {"ok": True, **result}, {
            "Set-Cookie": self.session_cookie(ARENA_COOKIE_NAME, "", 0)
        })

    def handle_arena_message(self):
        session = self.require_arena_session(csrf=True)
        result = AUDIENCE_ARENA.submit(session, self.read_json())
        return self.send_json(201, {"ok": True, "durable": True, **result})

    def handle_arena_controls(self):
        session = self.require_admin(csrf=True)
        result = AUDIENCE_ARENA.update_controls(session["user"]["id"], self.read_json())
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_arena_reset(self):
        session = self.require_admin(csrf=True)
        payload = self.read_json()
        arena_id = AUDIENCE_ARENA._resolve_arena_id(payload)
        return self.send_json(200, {"ok": True, "durable": True, "arena": AUDIENCE_ARENA.reset(session["user"]["id"], arena_id)})

    def handle_arena_rehearsal(self):
        session = self.require_admin(csrf=True)
        payload = self.read_json()
        arena_id = AUDIENCE_ARENA._resolve_arena_id(payload)
        return self.send_json(200, {"ok": True, "durable": True, "arena": AUDIENCE_ARENA.run_rehearsal(session["user"]["id"], arena_id)})

    def handle_tournament_launch(self):
        session = self.require_admin(csrf=True)
        self.read_json()
        return self.send_json(200, {"ok": True, "durable": True, "operations": TOURNAMENT.launch(session["user"]["id"])})

    def handle_tournament_reset(self):
        session = self.require_admin(csrf=True)
        self.read_json()
        return self.send_json(200, {"ok": True, "durable": True, "operations": TOURNAMENT.reset(session["user"]["id"])})

    def handle_tournament_preflight(self):
        session = self.require_admin(csrf=True)
        self.read_json()
        return self.send_json(200, {"ok": True, "durable": True, "preflight": TOURNAMENT.preflight(session["user"]["id"])})

    def handle_tournament_incident(self):
        session = self.require_admin(csrf=True)
        payload = self.read_json()
        result = TOURNAMENT.update_incident(
            session["user"]["id"], payload.get("incidentId"), payload.get("action"), payload.get("note")
        )
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_tournament_escalation(self):
        session = self.require_admin(csrf=True)
        payload = self.read_json()
        result = TOURNAMENT.authorize_escalation(
            session["user"]["id"], payload.get("incidentId"), payload.get("note")
        )
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def handle_tournament_athlete_phase(self):
        session = self.require_admin(csrf=True)
        payload = self.read_json()
        result = TOURNAMENT.update_athlete_phase(
            session["user"]["id"], payload.get("arenaId"), payload.get("phase")
        )
        return self.send_json(200, {"ok": True, "durable": True, **result})

    def _arena_view_context(self, query):
        view = str((query.get("view") or ["fan"])[0])
        if view == "fan":
            session = self.require_arena_session(csrf=False)
            return view, session["participantId"], session["arenaId"]
        if view == "athlete":
            code = str((query.get("code") or [""])[0]).upper()
            arena_id = AUDIENCE_ARENA.arena_id_for_code(code)
            if not arena_id:
                raise Forbidden("The protected athlete screen requires the active room code.")
            return view, None, arena_id
        if view == "presenter":
            self.require_admin(csrf=False)
            code = str((query.get("code") or [""])[0]).upper()
            arena_id = AUDIENCE_ARENA.arena_id_for_code(code) or ARENA_ID
            return view, None, arena_id
        raise ValueError("Arena view must be fan, athlete or presenter.")

    def handle_arena_summary(self, query):
        view, participant_id, arena_id = self._arena_view_context(query)
        reaction = query.get("reaction", [None])[0] if view == "fan" else None
        return self.send_json(200, {"ok": True, "arena": AUDIENCE_ARENA.summary(view, participant_id, arena_id, reaction_id=reaction)})

    def handle_arena_events(self, query):
        view, participant_id, arena_id = self._arena_view_context(query)
        reaction = query.get("reaction", [None])[0] if view == "fan" else None
        try:
            last_revision = int((query.get("since") or [self.headers.get("Last-Event-ID", "0")])[0] or 0)
        except (TypeError, ValueError):
            last_revision = 0
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()
        try:
            for index in range(30):
                revision = AUDIENCE_ARENA.wait_for_revision(last_revision, timeout=2.0)
                if index == 0 or revision > last_revision:
                    payload = json.dumps({
                        "ok": True, "arena": AUDIENCE_ARENA.summary(view, participant_id, arena_id, reaction_id=reaction)
                    }, ensure_ascii=False, separators=(",", ":"))
                    self.wfile.write(f"id: {revision}\nretry: 1200\nevent: arena\ndata: {payload}\n\n".encode("utf-8"))
                    last_revision = revision
                else:
                    self.wfile.write(b": k1nd-local-heartbeat\n\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            return
        finally:
            self.close_connection = True

    def handle_arena_qr(self, query):
        target = str((query.get("url") or [""])[0]).strip()
        parsed = urlparse(target)
        if len(target) > 500 or parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError("A valid local Arena join URL is required for the QR code.")
        helper = ROOT / "assets" / "server" / "qr_code.swift"
        png = b""
        if platform.system() == "Darwin" and helper.exists():
            result = subprocess.run(
                ["swift", str(helper), target], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                timeout=12, check=False,
            )
            if not result.returncode and result.stdout.startswith(b"\x89PNG"):
                png = result.stdout
        if not png:
            try:
                import qrcode
                image = qrcode.make(target)
                buffer = io.BytesIO()
                image.save(buffer, format="PNG")
                png = buffer.getvalue()
            except (ImportError, OSError, ValueError):
                return self.send_json(503, {"ok": False, "error": "QR rendering is unavailable. Use the displayed join link and room code."})
        return self.send_binary(200, png, "image/png", {"Content-Disposition": "inline; filename=k1nd-arena-join.png"})

    def do_GET(self):
        parsed = urlparse(self.path)
        clean = parsed.path
        try:
            if clean == "/api/owner/weekly-report":
                report = OWNER_WEEKLY_REPORT.view(self.require_session(csrf=False), parsed.query)
                return self.send_json(200, {"ok": True, "report": report})
            query = parse_qs(parsed.query)
            if clean == "/api/media/status":
                active = hosted_media_status() if HOSTED_MEDIA_ENABLED else None
                return self.send_json(200, {"ok": True, "mode": "hosted" if HOSTED_MEDIA_ENABLED else "local",
                                            "ocr": active["ocr"] if active else None,
                                            "visual": active["visual"] if active else None})
            if clean == "/api/health":
                return self.send_json(200, {"ok": True, "version": "4.24.1", "policyVersion": SAFETY.version, "baselinePolicyVersion": POLICY.version, "rules": POLICY.source_rule_count, "executablePatterns": POLICY.executable_patterns, "database": EVIDENCE.db_path.name, "auth": "signed-cookie-session", "feedAuthority": "server", "moderationAuthority": "server", "demoBettingCorrection": DEMO_BETTING_CORRECTION, "demoAppearanceAttackRule": DEMO_APPEARANCE_ATTACK_RULE, "safetyIntelligence": "active", "pilotOperations": "active", "eventCommand": "active_demo", "eventSafetyTwin": "active_simulation", "publicExperience": "session_scoped", "liveMatchRoom": "active_simulation", "liveAudienceArena": "active_local_demo", "tournamentOperations": "active_local_demo", "arenaTransport": "server_sent_events_with_polling_fallback"})
            if clean == "/api/auth/session":
                session = self.current_session()
                return self.send_json(200, {"ok": True, "authenticated": bool(session), "user": session["user"] if session else None, "csrfToken": session["csrfToken"] if session else None, "expiresAt": session["expiresAt"] if session else None})
            if clean == "/api/owner/status":
                session = self.require_session(csrf=False)
                return self.send_json(200, {"ok": True, "ownerAccess": OWNER_ACCESS.status(session)})
            if clean == "/api/account/deletion":
                session = self.require_session(csrf=False)
                return self.send_json(200, {"ok": True, **ACCOUNT_DELETION.member_status(session)})
            if clean == "/api/owner/account-deletions":
                session = self.require_session(csrf=False)
                return self.send_json(200, {"ok": True, **ACCOUNT_DELETION.owner_queue(session)})
            if clean == "/api/posts/scheduled":
                session = self.require_session(csrf=False)
                return self.send_json(200, {"ok": True, "posts": SCHEDULED_POSTS.mine(session["user"])})
            if clean == "/api/profile/passkeys":
                return self.send_json(200, {"ok": True, **PASSKEYS.settings(self.require_session(csrf=False))})
            if clean == "/api/profile/phone-auth":
                session = self.require_session(csrf=False)
                return self.send_json(200, {"ok": True, **PHONE_AUTH.status(session)})
            if clean == "/api/safety/inbox":
                admin = self.require_admin()["user"]
                return self.send_json(200, {"ok": True, "rows": SAFETY_INTAKE.inbox(admin),
                    "alerts": SAFETY_ALERTS.status(), "corrections": SAFETY_INTAKE.corrections(admin),
                    "copyReviews": SAFETY_INTAKE.copy_reviews(admin)})
            if clean == "/api/safety/drill":
                session = self.require_session(csrf=False)
                actor = self.safety_drill_role(session)
                return self.send_json(200, {"ok": True, **SAFETY_DRILL.view(actor),
                    "canStart": actor == "primary" and OWNER_ACCESS.status(session)["unlocked"]})
            if clean == "/api/notifications/push/badge":
                return self.send_json(200, {"ok": True, **HOME_SCREEN_PUSH.badge_status(self.cookie_value(PUSH_DEVICE_COOKIE))})
            if clean == "/api/notifications/push":
                session = self.push_personal_session(csrf=False)
                return self.send_json(200, {"ok": True, **HOME_SCREEN_PUSH.status(session["user"]["id"],
                    self.cookie_value(PUSH_DEVICE_COOKIE))})
            if clean == "/api/messages":
                user = self.require_session(csrf=False)["user"]
                selection = parse_qs(parsed.query, keep_blank_values=True)
                if set(selection) - {"chat", "to", "before"} or any(len(values) != 1 for values in selection.values()):
                    raise ValueError("Choose one conversation or profile.")
                chat, handle, before = (selection.get(key, [None])[0] for key in ("chat", "to", "before"))
                return self.send_json(200, {"ok": True, **MESSAGES.view(user, chat=chat, handle=handle, before=before)})
            if clean == "/api/messages/unread":
                user = self.require_session(csrf=False)["user"]
                return self.send_json(200, {"ok": True, "unread": MESSAGES.unread(user)})
            if clean in {"/api/notifications", "/api/notifications/unread"}:
                recipient = self.require_session(csrf=False)["user"]["id"]
                if clean.endswith("/unread"):
                    return self.send_json(200, {"ok": True, "unread": NOTIFICATIONS.unread(recipient)})
                cursor = query.get("before", [None])[0]
                if cursor is not None and not re.fullmatch(r"[0-9]{1,19}", cursor):
                    raise ValueError("Choose a valid notifications page.")
                return self.send_json(200, {"ok": True, **NOTIFICATIONS.list_for_member(
                    recipient, int(cursor) if cursor is not None else None)})
            if clean == "/api/platform/bootstrap":
                session = self.current_session()
                user = session["user"] if session else None
                viewer = user["id"] if user else None
                with PLATFORM.lock:
                    feed, social = PLATFORM.feed(viewer), SOCIAL.snapshot(viewer)
                    profiles = PLATFORM.list_profiles(viewer)
                return self.send_json(200, {"ok": True, "profiles": profiles, **feed,
                    "participation": pilot_participation_config(), "social": social,
                    "staffPasswordRequired": staff_password_required(),
                    "ownerAccess": OWNER_ACCESS.status(session),
                    "myReports": MEMBER_SAFETY.reports_for(user) if user else [],
                    "mySafetyHidden": SAFETY_INTAKE.hidden_links(user["id"]) if user else [],
                    "session": {"authenticated": bool(session), "user": user, "csrfToken": session["csrfToken"] if session else None, "expiresAt": session["expiresAt"] if session else None}})
            if clean == "/api/feed/updates":
                after = query.get("after", [None])[0]
                view = query.get("view", ["community"])[0]
                if view not in ("community", "following") or (after and not re.fullmatch(r"[A-Za-z0-9_.-]{1,160}", after)):
                    raise ValueError("Choose a valid feed update position.")
                session = self.require_session(csrf=False) if view == "following" else self.current_session()
                viewer = session["user"]["id"] if session else None
                following_user = viewer if view == "following" else None
                return self.send_json(200, {"ok": True, **PLATFORM.feed_updates(after, following_user, viewer)})
            if clean == "/api/feed/removals":
                posts, comments = query.get("post", []), query.get("comment", [])
                if len(parsed.query) > 5000 or len(posts) + len(comments) > 64 or any(
                    not re.fullmatch(r"[A-Za-z0-9_.-]{1,160}", value) for value in (*posts, *comments)
                ):
                    raise ValueError("Choose up to 64 post or comment identifiers.")
                result = {"ok": True, "postIds": [], "commentIds": [], "erasedPostIds": [], "erasedCommentIds": []}
                with closing(PLATFORM.connect()) as db, db:
                    db.execute("BEGIN")
                    for table, ids, removed, erased in (
                        ("platform_posts", posts, "postIds", "erasedPostIds"),
                        ("platform_comments", comments, "commentIds", "erasedCommentIds"),
                    ):
                        if ids:
                            placeholders = ",".join("?" for _ in ids)
                            for content_id, status in db.execute(
                                f"SELECT content_id,moderation_status FROM {table} "
                                f"WHERE moderation_status IN ('removed','account_erased') "
                                f"AND content_id IN ({placeholders})", ids,
                            ):
                                result[removed if status == "removed" else erased].append(content_id)
                return self.send_json(200, result)
            if clean == "/api/profile/invitations":
                session = self.require_admin()
                owner = OWNER_ACCESS.status(session)["unlocked"]
                rows = PLATFORM.recent_profile_invitations(session["user"], include_contact=owner)
                return self.send_json(200, {"ok": True, "invitations": rows, "canManagePrivate": owner})
            if clean == "/api/profile/blocks":
                user = self.require_session(csrf=False)["user"]
                return self.send_json(200, {"ok": True, "accounts": SOCIAL.blocked_accounts(user["id"])})
            if clean == "/api/profile/private":
                user = self.require_session(csrf=False)["user"]
                if not user.get("personalProfile"):
                    raise Forbidden("Create your own profile to see its private account details.")
                return self.send_json(200, {"ok": True, "email": PLATFORM.private_profile_email(user["id"])})
            if clean == "/api/profile/avatar":
                session = self.require_session(csrf=False)
                return self.send_json(200, {"ok": True, **PLATFORM.personal_avatar(session)})
            if clean == "/api/profile/avatars/review":
                reviewer = self.require_admin()["user"]
                return self.send_json(200, {"ok": True, "avatars": PLATFORM.avatar_review_queue(reviewer, preferred=(query.get("avatar") or [None])[0])})
            match = re.fullmatch(r"/api/profile/avatars/(pending/)?([a-f0-9]{32})\.jpg", clean)
            if match:
                pending, version = match.groups()
                if pending:
                    session = self.require_session(csrf=False)
                    user = session["user"]
                    reviewer = user.get("role") == "admin" or OWNER_ACCESS.status(session)["unlocked"]
                    jpeg = PLATFORM.pending_avatar(version, user["id"], reviewer=reviewer)
                else:
                    session = self.current_session()
                    jpeg = PLATFORM.public_avatar(version, session["user"]["id"] if session else None)
                if not jpeg:
                    return self.send_json(404, {"ok": False, "error": "Profile photo unavailable."})
                return self.send_binary(200, jpeg, "image/jpeg")
            if clean == "/api/appeals/history":
                user = self.require_session(csrf=False)["user"]
                return self.send_json(200, {"ok": True, **MEMBER_SAFETY.appeal_history(user)})
            if clean == "/api/appeals/review":
                admin = self.require_admin()["user"]
                return self.send_json(200, {"ok": True, "appeals": MEMBER_SAFETY.appeal_queue(admin)})
            if clean == "/api/reports":
                user = self.require_session(csrf=False)["user"]
                return self.send_json(200, {"ok": True, "reports": MEMBER_SAFETY.reports_for(user)})
            if clean == "/api/reports/review":
                admin = self.require_admin()["user"]
                return self.send_json(200, {"ok": True, "reports": MEMBER_SAFETY.report_queue(admin)})
            if clean == "/api/submissions":
                session = self.require_session(csrf=False)
                return self.send_json(200, {"ok": True, "submissions": SUBMISSIONS.mine(session["user"])})
            if clean == "/api/submissions/review":
                session = self.require_admin(csrf=False)
                return self.send_json(200, {"ok": True, "submissions": SUBMISSIONS.review_queue(session["user"])})
            if clean == "/api/evidence/summary":
                self.require_admin(csrf=False)
                return self.send_json(200, {"ok": True, **EVIDENCE.summary()})
            if clean == "/api/cases":
                self.require_admin(csrf=False)
                return self.send_json(200, {"ok": True, "cases": PLATFORM.cases()})
            if clean == "/api/evaluations/summary":
                self.require_admin(csrf=False)
                return self.send_json(200, {"ok": True, **PLATFORM.evaluation_summary()})
            if clean == "/api/intelligence/summary":
                self.require_admin(csrf=False)
                return self.send_json(200, {"ok": True, **PILOT.intelligence_summary()})
            if clean == "/api/safeguarding/summary":
                self.require_admin(csrf=False)
                return self.send_json(200, {"ok": True, **PILOT.safeguarding_summary()})
            if clean == "/api/pilot-evaluations/summary":
                self.require_admin(csrf=False)
                return self.send_json(200, {"ok": True, **PILOT.evaluation_summary()})
            if clean == "/api/learning/summary":
                self.require_admin(csrf=False)
                return self.send_json(200, {"ok": True, **PILOT.learning_summary()})
            if clean == "/api/models/status":
                self.require_admin(csrf=False)
                return self.send_json(200, {"ok": True, **ENSEMBLE.status()})
            if clean == "/api/event-command/summary":
                self.require_admin(csrf=False)
                return self.send_json(200, {"ok": True, **EVENT.summary()})
            if clean == "/api/safety-intelligence/summary":
                self.require_admin(csrf=False)
                return self.send_json(200, {"ok": True, **SAFETY.summary(), "adversarialGate": ADVERSARIAL.summary()})
            if clean == "/api/event-safety-twin/summary":
                self.require_admin(csrf=False)
                return self.send_json(200, {"ok": True, **SAFETY_TWIN.summary()})
            if clean == "/api/live-match-room/summary":
                self.require_session(csrf=False)
                return self.send_json(200, {"ok": True, "room": MATCH_ROOM.summary()})
            if clean == "/api/audience-arena/public":
                code = str((query.get("code") or [""])[0]).upper()
                arena = AUDIENCE_ARENA.public_preview(code, (query.get("event") or [None])[0])
                if arena is None:
                    return self.send_json(404, {"ok": False, "code": "matchday_event_missing", "error": "This Matchday event is unavailable."})
                return self.send_json(200, {"ok": True, "arena": arena})
            if clean == "/api/audience-arena/hosted-event":
                return self.handle_hosted_event()
            if clean == "/api/audience-arena/session":
                session = self.current_arena_session()
                return self.send_json(200, {"ok": True, "authenticated": bool(session), "session": session})
            if clean == "/api/audience-arena/summary":
                return self.handle_arena_summary(query)
            if clean == "/api/audience-arena/events":
                return self.handle_arena_events(query)
            if clean == "/api/audience-arena/qr.png":
                return self.handle_arena_qr(query)
            if clean == "/api/tournament-operations/summary":
                self.require_admin(csrf=False)
                return self.send_json(200, {"ok": True, "operations": TOURNAMENT.summary()})
            if clean == "/api/tournament-operations/report":
                self.require_admin(csrf=False)
                arena_id = str((query.get("arenaId") or [""])[0])
                return self.send_json(200, {"ok": True, "report": TOURNAMENT.report(arena_id)})
            if clean.startswith(("/data", "/assets/server", "/tools")):
                return self.send_json(404, {"ok": False, "error": "Not found"})
            target = ROOT / clean.lstrip("/")
            if clean != "/" and not target.exists() and "." not in Path(clean).name:
                self.path = "/index.html"
            return super().do_GET()
        except AuthRequired as error:
            return self.send_json(401, {"ok": False, "error": str(error)})
        except (Forbidden, PermissionError) as error:
            return self.send_json(403, {"ok": False, "error": str(error)})
        except MessageUnavailable as error:
            return self.send_json(404, {"ok": False, "error": str(error)})
        except ValueError as error:
            return self.send_json(400, {"ok": False, "error": str(error)})


if __name__ == "__main__":
    if HOSTED_MEDIA_ENABLED and SECURE_COOKIES and not all(hosted_media_status().values()):
        raise RuntimeError("Hosted image moderation failed its startup check")
    port = int(os.environ.get("PORT", "8000"))
    host = os.environ.get("K1ND_HOST", "127.0.0.1")
    display_host = "localhost" if host == "127.0.0.1" else host
    print(f"K1ND v4.24.1 Tournament Operations running at http://{display_host}:{port}")
    if host != "127.0.0.1":
        print("Public/LAN binding enabled explicitly. Use HTTPS outside a trusted local network.")
    with K1NDHTTPServer((host, port), SPAHandler) as server:
        SAFETY_ALERTS.start()
        SAFETY_INTAKE.copy_review.start()
        HOME_SCREEN_PUSH.start()
        SCHEDULED_POSTS.start()
        try:
            server.serve_forever()
        finally:
            SCHEDULED_POSTS.stop()
            HOME_SCREEN_PUSH.stop()
            SAFETY_INTAKE.copy_review.stop()
            SAFETY_ALERTS.stop()
