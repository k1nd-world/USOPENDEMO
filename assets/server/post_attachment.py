"""Validate the exact inspected bytes before persisting a post attachment."""
import base64
import binascii
import hashlib
import hmac
import re

MAX_IMAGE_BYTES = 1536 * 1024
POST_JSON_LIMIT = ((MAX_IMAGE_BYTES + 2) // 3) * 4 + 64 * 1024
IMAGE_TYPES = {"image/png", "image/jpeg", "image/webp", "image/gif"}
SAMPLE_PHOTOS = {
    "action": "/assets/images/player-action.jpg", "stadium": "/assets/images/stadium.jpg",
    "clay": "/assets/images/clay-lines.jpg", "ball": "/assets/images/tennis-ball.jpg",
}

class PhotoDescriptionError(ValueError):
    pass


def _get(row, name, default=None):
    try:
        return row[name]
    except (KeyError, IndexError, TypeError):
        return default


def validate_image_bytes(data, declared_type):
    """Return a canonical type, enforcing the same supported types and limit."""
    declared = str(declared_type or "").split(";", 1)[0].strip().lower()
    if not isinstance(data, bytes) or not 0 < len(data) <= MAX_IMAGE_BYTES:
        raise ValueError("Choose an image up to 1.5 MB.")
    detected = None
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        detected = "image/png"
    elif data.startswith(b"\xff\xd8\xff"):
        detected = "image/jpeg"
    elif data.startswith((b"GIF87a", b"GIF89a")):
        detected = "image/gif"
    elif len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        detected = "image/webp"
    if declared not in IMAGE_TYPES or detected != declared:
        raise ValueError("Choose a PNG, JPEG, WebP or GIF image with a matching file type.")
    return detected


def validate_post_attachment(metadata, receipt, media_lookup, *, allow_review=False, allow_legacy_media=False):
    """Return normalized attachment fields; reject substitutions and omissions.

    `media_lookup(sha256)` returns its recorded evidence row (dict/sqlite Row).
    The caller still verifies receipt owner/signature/text and author permission.
    Invoke before creating a publication ledger entry, then persist these fields.
    """
    if not isinstance(metadata, dict):
        raise ValueError("Provide valid post attachment details.")
    photo = metadata.get("photoKey") or None
    image = metadata.get("imageUrl") or None
    digest = _get(receipt, "media_sha256")
    if (photo is not None and not isinstance(photo, str)) or (image is not None and not isinstance(image, str)):
        raise ValueError("The photo attachment must be a supported image address.")
    alt = metadata.get("imageAlt") or ""
    if not isinstance(alt, str) or len(alt) > 300:
        raise PhotoDescriptionError("Use a photo description of up to 300 characters.")
    if photo:
        if photo not in SAMPLE_PHOTOS or digest or image != SAMPLE_PHOTOS[photo]:
            raise ValueError("The sample photo does not match the approved attachment.")
    elif image:
        match = re.fullmatch(r"data:(image/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)", image)
        if not match or not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest):
            raise ValueError("This photo needs its own server safety check before publication.")
        # Bound decoding as well as the enclosing request body.
        if len(match.group(2)) > ((MAX_IMAGE_BYTES + 2) // 3) * 4:
            raise ValueError("Choose an image up to 1.5 MB.")
        try:
            raw = base64.b64decode(match.group(2), validate=True)
        except (ValueError, binascii.Error):
            raise ValueError("The uploaded photo could not be read.") from None
        validate_image_bytes(raw, match.group(1))
        if not hmac.compare_digest(hashlib.sha256(raw).hexdigest(), digest):
            raise ValueError("The photo does not match the image that passed its safety check. Choose it again.")
        media = media_lookup(digest)
        allowed = {"clean", "warning", "review"} if allow_review else {"clean"}
        if not media or _get(media, "server_outcome") not in allowed:
            raise ValueError("This photo has not been cleared for publication." if not allow_review else "This photo cannot be sent for review.")
        if _get(media, "bytes") != len(raw):
            raise ValueError("The photo does not match its recorded safety evidence.")
        if not allow_legacy_media and not _get(media, "metadata_prepared"):
            raise ValueError("Check this photo again so we can remove its private metadata before publishing.")
    elif digest:
        raise ValueError("Keep the inspected photo attached to this post, or check the post again without it.")
    return {"photoKey": photo, "imageUrl": image, "imageAlt": alt or ("Uploaded image" if image else None)}
