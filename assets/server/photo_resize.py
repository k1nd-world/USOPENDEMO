"""Prepare attachments from HEIC in a short-lived decoder process."""

import io
from math import ceil, floor
from pathlib import Path
import subprocess
import sys

# Isolated Python leaves out the script directory. Only the decoder entry point
# needs it restored for the checked-in attachment validator.
if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from post_attachment import MAX_IMAGE_BYTES, validate_image_bytes


HEIC_TYPES = {"image/heic", "image/heif"}
MAX_HEIC_BYTES = 32 * 1024 * 1024
MAX_SOURCE_PIXELS = 52_000_000
MAX_SOURCE_EDGE = 12_000
MAX_OUTPUT_EDGE = 1920
_INVALID_IMAGE = "We couldn’t open this HEIC photo. Try another photo or use a JPEG copy."
_UNAVAILABLE = "We couldn’t resize this HEIC photo right now. Try again or use a JPEG copy."


class PhotoResizeError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def prepare_heic_photo(data):
    # Do not pass application secrets to the short-lived decoder. Its output is
    # a JPEG preview, with no review decision or permission to publish.
    try:
        result = subprocess.run(
            [sys.executable, "-I", str(Path(__file__).resolve())],
            input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env={}, timeout=30, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise PhotoResizeError(503, _UNAVAILABLE) from None
    if result.returncode == 2:
        raise PhotoResizeError(400, _INVALID_IMAGE)
    if result.returncode == 3:
        raise PhotoResizeError(413, "This photo is too large to resize. Try a smaller photo or use a JPEG copy.")
    if result.returncode:
        raise PhotoResizeError(503, _UNAVAILABLE)
    try:
        validate_image_bytes(result.stdout, "image/jpeg")
    except ValueError:
        raise PhotoResizeError(503, _UNAVAILABLE) from None
    return result.stdout


def _bounded_dimensions(image):
    width, height = image.size
    if not width or not height or max(width, height) > MAX_SOURCE_EDGE or width * height > MAX_SOURCE_PIXELS:
        raise PhotoResizeError(413, "Photo exceeds source dimensions")
    return width, height


def _sample_primary(image):
    from PIL import Image

    _bounded_dimensions(image)
    # libheif applies the container's rotation and mirroring during this decode.
    # Copy just enough rows for each resampled band instead of a second 48 MP
    # image. Keep the surrounding Lanczos samples so bands have no seams.
    with memoryview(image.data) as pixels:
        width, height = _bounded_dimensions(image)
        ratio = min(1, MAX_OUTPUT_EDGE / max(width, height))
        out_width, out_height = max(1, round(width * ratio)), max(1, round(height * ratio))
        stride = image.stride
        mode = image.mode
        if (width, height) == (out_width, out_height):
            return Image.frombytes(mode, (width, height), pixels, "raw", mode, stride, 1)

        resized = Image.new(mode, (out_width, out_height))
        source_rows_per_row = height / out_height
        filter_padding = ceil(3 * source_rows_per_row)
        for top in range(0, out_height, 128):
            bottom = min(out_height, top + 128)
            source_top = top * height / out_height
            source_bottom = bottom * height / out_height
            first = max(0, floor(source_top) - filter_padding)
            last = min(height, ceil(source_bottom) + filter_padding)
            with Image.frombytes(mode, (width, last - first), pixels[first * stride:last * stride],
                                 "raw", mode, stride, 1) as strip:
                box = (0, source_top - first, width, source_bottom - first)
                with strip.resize((out_width, bottom - top), Image.Resampling.LANCZOS, box=box) as sampled:
                    resized.paste(sampled, (0, top))
        return resized


def _resize(data):
    from PIL import Image
    from pillow_heif import open_heif, options

    options.DECODE_THREADS = 1
    options.THUMBNAILS = options.DEPTH_IMAGES = options.AUX_IMAGES = False
    original = open_heif(io.BytesIO(data))
    if original.mimetype.removesuffix("-sequence") not in HEIC_TYPES:
        raise ValueError("Expected a HEIC still photo")
    with _sample_primary(original) as sampled:
        del original
        if "A" in sampled.getbands():
            resized = Image.new("RGB", sampled.size, "white")
            resized.paste(sampled, mask=sampled.getchannel("A"))
        else:
            resized = sampled.convert("RGB")

    with resized:
        for edge in (MAX_OUTPUT_EDGE, 1440, 1080):
            resized.thumbnail((edge, edge), Image.Resampling.LANCZOS)
            for quality in (86, 75, 62):
                with io.BytesIO() as output:
                    resized.save(output, format="JPEG", quality=quality, optimize=True)
                    if output.tell() <= MAX_IMAGE_BYTES:
                        return output.getvalue()
    raise PhotoResizeError(413, "Photo exceeds attachment limit after resizing")


def _run_decoder():
    if sys.platform == "linux":
        import resource

        # Leave space for the web server and the encoded request on the
        # 512 MB production service. Bound decompression even for a bad file.
        memory = 376 * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (memory, memory))

    try:
        data = sys.stdin.buffer.read(MAX_HEIC_BYTES + 1)
        if not data or len(data) > MAX_HEIC_BYTES:
            return 3
        jpeg = _resize(data)
    except PhotoResizeError:
        return 3
    except (ImportError, MemoryError):
        return 4
    except (EOFError, OSError, RuntimeError, SyntaxError, ValueError):
        return 2
    sys.stdout.buffer.write(jpeg)
    return 0


if __name__ == "__main__":
    sys.exit(_run_decoder())
