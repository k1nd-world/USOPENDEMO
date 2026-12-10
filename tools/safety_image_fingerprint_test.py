"""Exercise the private still matcher with fictional tennis illustrations."""

import base64
from io import BytesIO
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "assets" / "server"))
from safety_image_fingerprint import ALGORITHM, fingerprint, possibly_same


def _image_bytes(image, image_format, **options):
    with BytesIO() as output:
        image.save(output, image_format, **options)
        return output.getvalue()


def _data_url(raw, mime="image/png"):
    return f"data:{mime};base64," + base64.b64encode(raw).decode("ascii")


def _court(*, alternate=False):
    image = Image.new("RGB", (720, 480), "#28495e" if alternate else "#883c2b")
    draw = ImageDraw.Draw(image)
    if alternate:
        draw.polygon([(25, 105), (698, 92), (611, 452), (175, 442)], outline="#f9e9cc", width=10)
        draw.line([(151, 402), (689, 157)], fill="white", width=26)
        draw.rectangle((387, 79, 658, 192), fill="#29212f")
        draw.ellipse((24, 362, 122, 460), fill="#eedfab")
    else:
        draw.polygon([(112, 70), (643, 114), (695, 416), (35, 418)], outline="#f9e9cc", width=7)
        draw.line([(350, 91), (349, 418)], fill="#f9e9cc", width=6)
        draw.line([(85, 232), (677, 246)], fill="#f9e9cc", width=7)
        draw.rectangle((127, 286, 265, 354), fill="#683127")
        draw.ellipse((397, 132, 488, 216), fill="#e5ce47")
        draw.ellipse((499, 286, 536, 349), fill="#201a16")
    return image


class SafetyImageFingerprintTest(unittest.TestCase):
    def test_staff_candidate_signals_cover_resize_reencoding_and_center_crop(self):
        with _court() as court:
            original = fingerprint(_data_url(_image_bytes(court, "PNG")))
            with court.resize((396, 264), Image.Resampling.LANCZOS) as resized:
                resized_jpeg = fingerprint(_data_url(_image_bytes(resized, "JPEG", quality=62), "image/jpeg"))
            with court.crop((120, 0, 600, 480)) as square:
                center_avatar = fingerprint(_image_bytes(square, "JPEG", quality=76))
            with court.crop((21, 14, 695, 464)) as mild:
                mild_crop = fingerprint(_data_url(_image_bytes(mild, "PNG")))
        with _court(alternate=True) as other:
            distinct = fingerprint(_data_url(_image_bytes(other, "PNG")))

        self.assertEqual(original["algorithm"], ALGORITHM)
        for candidate in (resized_jpeg, center_avatar, mild_crop):
            self.assertNotEqual(original["sha256"], candidate["sha256"])
            self.assertTrue(possibly_same(original, candidate))
        self.assertFalse(possibly_same(original, distinct))

    def test_flat_images_have_byte_exact_matching_only(self):
        with Image.new("RGB", (120, 96), "#404040") as colour:
            original_data = _data_url(_image_bytes(colour, "PNG"))
            original = fingerprint(original_data)
            converted = fingerprint(_image_bytes(colour, "JPEG", quality=65))
        self.assertEqual(original["views"], [])
        self.assertEqual(converted["views"], [])
        self.assertTrue(possibly_same(original, fingerprint(original_data)))
        self.assertFalse(possibly_same(original, converted))

    def test_both_perceptual_signals_must_match_in_the_same_pair_of_views(self):
        original = {"algorithm": ALGORITHM, "sha256": "first", "views": [["0", "0"]]}
        candidate = {"algorithm": ALGORITHM, "sha256": "second", "views": [
            ["0", "ffffffffffffffff"], ["7fffffffffffffff", "0"],
        ]}
        self.assertFalse(possibly_same(original, candidate))
        self.assertFalse(possibly_same(original, None))
        self.assertFalse(possibly_same(original, {**original, "algorithm": "future"}))

    def test_skips_wrong_type_animation_and_out_of_bounds_images(self):
        with _court() as court, _court(alternate=True) as other:
            png = _image_bytes(court, "PNG")
            animated = _image_bytes(court, "GIF", save_all=True, append_images=[other], duration=100)
            self.assertIsNone(fingerprint(png))
            self.assertIsNone(fingerprint(_data_url(png, "image/jpeg")))
            self.assertIsNone(fingerprint(_data_url(animated, "image/gif")))
            self.assertIsNone(fingerprint(_data_url(png[:24])))
            self.assertIsNone(fingerprint("data:image/png;base64," + "A" * (2_097_152 + 1)))
            with patch("safety_image_fingerprint.MAX_PIXELS", 200_000):
                self.assertIsNone(fingerprint(_data_url(png)))
        self.assertIsNone(fingerprint("/assets/images/player-action.jpg"))
        self.assertIsNone(fingerprint("data:image/png;base64,AA$AAA=="))

    def test_exif_orientation_and_fully_transparent_pixels(self):
        with _court() as court, court.transpose(Image.Transpose.ROTATE_90) as sideways:
            exif = sideways.getexif()
            exif[274] = 6
            upright = fingerprint(_data_url(_image_bytes(court, "PNG")))
            oriented = fingerprint(_image_bytes(sideways, "JPEG", exif=exif))
        self.assertTrue(possibly_same(upright, oriented))
        with Image.new("RGBA", (60, 50), (244, 24, 93, 0)) as transparent:
            self.assertEqual(fingerprint(_data_url(_image_bytes(transparent, "PNG")))["views"], [])


if __name__ == "__main__":
    unittest.main()
