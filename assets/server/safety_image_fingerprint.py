"""Bounded still-image fingerprints for private staff review."""

import base64
import binascii
from hashlib import sha256
from io import BytesIO
from math import cos, pi, sqrt
from statistics import median
from struct import error as StructError

from post_attachment import MAX_IMAGE_BYTES, validate_image_bytes


ALGORITHM = "dct-dhash-v1"
MAX_PIXELS = 16_000_000
MAX_BASE64_CHARS = ((MAX_IMAGE_BYTES + 2) // 3) * 4
FORMATS = {
    "image/jpeg": "JPEG", "image/png": "PNG", "image/webp": "WEBP", "image/gif": "GIF",
}
DATA_HEADERS = {f"data:{mime};base64": mime for mime in FORMATS}
DCT_EDGE = 32
DCT_COEFFICIENTS = 8
DCT_LIMIT = 8
DIFFERENCE_LIMIT = 10
COSINES = tuple(
    tuple(cos((2 * index + 1) * frequency * pi / (2 * DCT_EDGE)) * (1 if frequency else 1 / sqrt(2))
          for index in range(DCT_EDGE))
    for frequency in range(DCT_COEFFICIENTS)
)


def _decode_attachment(media):
    if isinstance(media, bytes):
        return media, validate_image_bytes(media, "image/jpeg")
    if not isinstance(media, str) or len(media) > MAX_BASE64_CHARS + 32:
        raise ValueError("Unsupported image attachment")
    header, separator, payload = media.partition(",")
    mime = DATA_HEADERS.get(header)
    if not separator or not mime or len(payload) > MAX_BASE64_CHARS:
        raise ValueError("Unsupported image attachment")
    raw = base64.b64decode(payload, validate=True)
    return raw, validate_image_bytes(raw, mime)


def _pixels(image):
    if hasattr(image, "get_flattened_data"):
        return image.get_flattened_data()
    return tuple(image.getdata())


def _bit_hex(values):
    result = 0
    for bit in values:
        result = (result << 1) | bool(bit)
    return f"{result:016x}"


def _dct_hash(values):
    rows = [values[offset:offset + DCT_EDGE] for offset in range(0, len(values), DCT_EDGE)]
    horizontal = [tuple(sum(pixel * basis for pixel, basis in zip(row, cosine)) for cosine in COSINES)
                  for row in rows]
    columns = tuple(zip(*horizontal))
    # DC captures average brightness. Keeping only the other low frequencies
    # makes the comparison less sensitive to simple lighting changes.
    coefficients = [
        sum(pixel * basis for pixel, basis in zip(column, cosine))
        for y, cosine in enumerate(COSINES)
        for x, column in enumerate(columns)
        if x or y
    ]
    midpoint = median(coefficients)
    return _bit_hex(value > midpoint for value in coefficients)


def _view_signature(image, box, resample):
    with image.resize((DCT_EDGE, DCT_EDGE), resample=resample, box=box) as dct:
        values = _pixels(dct)
    mean = sum(values) / len(values)
    # Flat or nearly flat images offer little evidence of perceptual similarity.
    # These views contribute only to the byte-exact comparison.
    if sum((value - mean) ** 2 for value in values) / len(values) < 36:
        return None
    with image.resize((9, 8), resample=resample, box=box) as differences:
        samples = _pixels(differences)
    difference_hash = _bit_hex(samples[index] > samples[index + 1] for row in range(8)
                               for index in range(row * 9, row * 9 + 8))
    return [_dct_hash(values), difference_hash]


def _views(image, resample):
    width, height = image.size
    views = [_view_signature(image, None, resample)]
    if width != height:
        edge = min(width, height)
        left, top = (width - edge) / 2, (height - edge) / 2
        views.append(_view_signature(image, (left, top, left + edge, top + edge), resample))
    return [view for view in views if view is not None]


def fingerprint(media):
    """Return private signals for a supported still, or no result on failure."""
    try:
        from PIL import Image, ImageOps
    except ImportError:
        return None
    try:
        raw, mime = _decode_attachment(media)
        with Image.open(BytesIO(raw), formats=(FORMATS[mime],)) as still:
            width, height = still.size
            if not width or not height or width * height > MAX_PIXELS or getattr(still, "is_animated", False):
                return None
            ImageOps.exif_transpose(still, in_place=True)
            if still.has_transparency_data:
                with still.convert("RGBA") as transparent, Image.new("L", still.size, 255) as flattened:
                    with transparent.getchannel("A") as alpha, transparent.convert("L") as grey:
                        flattened.paste(grey, mask=alpha)
                    views = _views(flattened, Image.Resampling.LANCZOS)
            else:
                with still.convert("L") as grey:
                    views = _views(grey, Image.Resampling.LANCZOS)
        return {"algorithm": ALGORITHM, "sha256": sha256(raw).hexdigest(), "views": views}
    except (binascii.Error, OSError, SyntaxError, ValueError, TypeError, OverflowError, EOFError, StructError,
            Image.DecompressionBombError, Image.DecompressionBombWarning):
        return None


def _paired_views(first, second):
    dct_a, diff_a = first
    dct_b, diff_b = second
    return ((int(dct_a, 16) ^ int(dct_b, 16)).bit_count() <= DCT_LIMIT
            and (int(diff_a, 16) ^ int(diff_b, 16)).bit_count() <= DIFFERENCE_LIMIT)


def possibly_same(original, candidate):
    """Check a byte match or two perceptual signals from the same pair of views."""
    if not isinstance(original, dict) or not isinstance(candidate, dict):
        return False
    if original.get("algorithm") != ALGORITHM or candidate.get("algorithm") != ALGORITHM:
        return False
    exact = original.get("sha256")
    if exact and candidate.get("sha256") == exact:
        return True
    try:
        return any(_paired_views(first, second) for first in original["views"] for second in candidate["views"])
    except (KeyError, TypeError, ValueError):
        return False
