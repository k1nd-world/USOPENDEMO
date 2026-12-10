"""Rebuild upload pixels before any media scanning or publication."""
from io import BytesIO
import warnings

try:
    from PIL import Image, ImageOps, UnidentifiedImageError
except ImportError:
    Image = None

from hosted_media import MAX_ANIMATION_PIXELS, MAX_FRAME_PIXELS, MAX_FRAMES
from post_attachment import MAX_IMAGE_BYTES, validate_image_bytes

FORMATS = {"image/jpeg": "JPEG", "image/png": "PNG", "image/webp": "WEBP", "image/gif": "GIF"}
MAX_EDGE = 12_000


def _clean_frame(source, mode):
    try:
        oriented = ImageOps.exif_transpose(source)
    except (TypeError, ValueError, SyntaxError):
        raise ValueError("We couldn’t read this photo’s orientation. Save a new copy and try again.") from None
    with oriented:
        pixels = oriented.convert(mode)
    # Encoders read inherited EXIF, XMP, comments and ICC from Image.info.
    # The converted image has pixels and no source parser state.
    pixels.info.clear()
    return pixels


def _encode_still(frame, container):
    tries = {
        "JPEG": ({"quality": 92, "optimize": True}, {"quality": 82, "optimize": True}),
        "WEBP": ({"lossless": True}, {"quality": 88}),
        "PNG": ({"optimize": True},),
    }[container]
    for _ in range(4):
        for options in tries:
            with BytesIO() as output:
                frame.save(output, container, **options)
                if output.tell() <= MAX_IMAGE_BYTES:
                    return output.getvalue()
        frame.thumbnail(tuple(max(1, size * 3 // 4) for size in frame.size), Image.Resampling.LANCZOS)
    raise ValueError("We couldn’t prepare this photo under 1.5 MB. Try a smaller image.")


def _encode_animation(source, container):
    if container == "PNG":
        raise ValueError("Animated PNG photos aren’t supported. Choose a still PNG, GIF or animated WebP.")
    frames, durations = [], []
    loop = source.info.get("loop")
    try:
        for index in range(MAX_FRAMES + 1):
            try:
                source.seek(index)
            except EOFError:
                break
            if index == MAX_FRAMES or (index + 1) * source.width * source.height > MAX_ANIMATION_PIXELS:
                raise ValueError("Choose a shorter or smaller animation for this post.")
            frame = _clean_frame(source, "RGBA")
            frames.append(frame)
            durations.append(min(655_350, max(0, int(source.info.get("duration", 0)))))
        options = {"save_all": True, "append_images": frames[1:], "duration": durations}
        if isinstance(loop, int):
            options["loop"] = max(0, min(loop, 65535))
        if container == "GIF":
            options.update(disposal=2, optimize=False)
        else:
            options.update(lossless=True)
        with BytesIO() as output:
            frames[0].save(output, container, **options)
            if output.tell() > MAX_IMAGE_BYTES:
                raise ValueError("Choose a shorter or smaller animation up to 1.5 MB.")
            return output.getvalue()
    finally:
        for frame in frames:
            frame.close()


def prepare_post_photo(data, declared_type):
    """Return the same-format, metadata-free bytes to inspect and publish."""
    content_type = validate_image_bytes(data, declared_type)
    if Image is None:
        raise ValueError("Photo preparation is temporarily unavailable. Your draft is still here.")
    container = FORMATS[content_type]
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(BytesIO(data), formats=[container]) as source:
                if max(source.size) > MAX_EDGE or source.width * source.height > MAX_FRAME_PIXELS:
                    raise ValueError("This photo’s resolution is too high. Try a smaller image.")
                if getattr(source, "is_animated", False) or container == "GIF":
                    prepared = _encode_animation(source, container)
                else:
                    mode = "RGB" if container == "JPEG" else "RGBA"
                    with _clean_frame(source, mode) as frame:
                        prepared = _encode_still(frame, container)
    except (Image.DecompressionBombError, Image.DecompressionBombWarning):
        raise ValueError("This photo’s resolution is too high. Try a smaller image.") from None
    except (UnidentifiedImageError, OSError, SyntaxError, IndexError, TypeError):
        raise ValueError("We couldn’t prepare this photo. Save a new copy or choose another image.") from None
    validate_image_bytes(prepared, content_type)
    return prepared, content_type
