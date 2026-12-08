"""Normalize profile photos to safe, bounded, metadata-free JPEGs."""

import base64
import binascii
import io

from post_attachment import IMAGE_TYPES, MAX_IMAGE_BYTES, validate_image_bytes


DEFAULT_AVATAR_URL = "/assets/images/profile-avatar.svg"
AVATAR_INPUT_TYPES = IMAGE_TYPES
MAX_AVATAR_INPUT_BYTES = MAX_IMAGE_BYTES
MAX_AVATAR_INPUT_EDGE = 2048
MAX_AVATAR_EDGE = 512
MAX_AVATAR_STORED_BYTES = 192 * 1024


class AvatarReviewChanged(ValueError):
    pass


class AvatarDecoderUnavailable(Exception):
    pass


def avatar_url(version):
    return f"/api/profile/avatars/{version}.jpg"


def pending_avatar_url(version):
    return f"/api/profile/avatars/pending/{version}.jpg"


def normalize_signup_avatar(avatar):
    if not isinstance(avatar, dict) or set(avatar) != {"type", "data"}:
        raise ValueError("Choose a profile photo to create your profile.")
    image_type, encoded = avatar["type"], avatar["data"]
    if image_type not in ("image/jpeg", "image/png", "image/webp"):
        raise ValueError("Choose a JPEG, PNG, WebP or iPhone photo.")
    if not isinstance(encoded, str) or not encoded:
        raise ValueError("We couldn’t read this profile photo. Choose it again.")
    if len(encoded) > ((MAX_AVATAR_INPUT_BYTES + 2) // 3) * 4:
        raise ValueError("We couldn’t make this profile photo small enough. Choose another image.")
    try:
        data = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error):
        raise ValueError("We couldn’t read this profile photo. Choose it again.") from None
    return normalize_avatar(data, image_type)


def normalize_avatar(data, content_type):
    try:
        from PIL import Image, ImageOps
    except ImportError:
        raise AvatarDecoderUnavailable("Photo processing is temporarily unavailable. Try again in a moment.") from None

    image_type = validate_image_bytes(data, content_type)
    expected_format = image_type.split("/", 1)[1].upper()
    try:
        with Image.open(io.BytesIO(data), formats=(expected_format,)) as source:
            if max(source.size) > MAX_AVATAR_INPUT_EDGE or min(source.size) < 1:
                raise ValueError("Choose a profile photo up to 2048 pixels on each side.")
            # Pillow reads the initial frame. Flatten the crop before writing
            # new JPEG bytes, with no metadata or data from later frames.
            with ImageOps.exif_transpose(source) as oriented:
                edge = min(MAX_AVATAR_EDGE, *oriented.size)
                with ImageOps.fit(oriented, (edge, edge), Image.Resampling.LANCZOS) as crop:
                    with crop.convert("RGBA") as rgba, Image.new("RGB", crop.size, "white") as jpeg:
                        jpeg.paste(rgba, mask=rgba.getchannel("A"))
                        for quality in (86, 74, 60):
                            with io.BytesIO() as encoded:
                                jpeg.save(encoded, "JPEG", quality=quality, optimize=True)
                                if encoded.tell() <= MAX_AVATAR_STORED_BYTES:
                                    return encoded.getvalue()
    except Image.DecompressionBombError:
        raise ValueError("Choose a profile photo up to 2048 pixels on each side.") from None
    except (OSError, SyntaxError, TypeError):
        raise ValueError("We couldn’t read this profile photo. Choose another image.") from None
    raise ValueError("We couldn’t make this profile photo small enough. Choose another image.")
