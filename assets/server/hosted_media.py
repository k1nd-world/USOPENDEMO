"""Run bounded OCR and visual safety checks on the hosted service's CPU."""
from contextlib import ExitStack
from functools import lru_cache
import hashlib
from io import BytesIO
import logging
import os
from pathlib import Path
from threading import Lock
from time import monotonic


DEFAULT_MODEL_DIR = Path(__file__).with_name("media_models")
MODEL_FILENAME = "image-safety-classifier-xs.onnx"
OCR_FILENAME = "eng.traineddata"
MODEL_HASH = "8c28c49d9075f3ad15ebdc2961f02d5b3f99be944815b848b49c9f0e6f3fb689"
OCR_HASH = "7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2"
HOSTED_VISUAL_PROVIDER = "SwiftFormer hosted image classifier"
MAX_FRAME_PIXELS = 16_000_000
MAX_ANIMATION_PIXELS = 24_000_000
MAX_FRAMES = 12
MAX_OCR_EDGE = 1400
MAX_OCR_CHARACTERS = 12_000
MAX_SCAN_SECONDS = 8.0
LOGGER = logging.getLogger(__name__)
_MODEL_LOCK = Lock()
_STATUS_LOCK = Lock()


def check_asset(path, expected_hash):
    with path.open("rb") as file:
        if hashlib.file_digest(file, "sha256").hexdigest() != expected_hash:
            raise ValueError("The image moderation model could not be verified")


@lru_cache(maxsize=1)
def _load_visual_session(model_dir):
    import onnxruntime as ort

    model_path = model_dir / MODEL_FILENAME
    check_asset(model_path, MODEL_HASH)
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    options.inter_op_num_threads = 1
    options.enable_cpu_mem_arena = False
    return ort.InferenceSession(str(model_path), options, providers=["CPUExecutionProvider"])


def visual_session(model_dir):
    with _MODEL_LOCK:
        return _load_visual_session(model_dir)


def open_ocr(model_dir):
    from tesserocr import OEM, PSM, PyTessBaseAPI

    check_asset(model_dir / OCR_FILENAME, OCR_HASH)
    return PyTessBaseAPI(path=str(model_dir), lang="eng", oem=OEM.LSTM_ONLY, psm=PSM.AUTO)


def read_text(image, engine):
    from tesserocr import RIL, iterate_level

    grey = image.convert("L")
    engine.SetImage(grey)
    if not engine.Recognize(timeout=3000):
        raise TimeoutError("OCR processing did not finish")
    text = (engine.GetUTF8Text() or "").strip()
    if len(text) > MAX_OCR_CHARACTERS:
        raise ValueError("Embedded text exceeded the scan limit")
    confidence = max(0.0, min(1.0, engine.MeanTextConf() / 100.0)) if text else 0.0
    iterator = engine.GetIterator()
    observations = []
    if text and iterator is not None:
        for line in iterate_level(iterator, RIL.TEXTLINE):
            value = (line.GetUTF8Text(RIL.TEXTLINE) or "").strip()
            if value:
                observations.append({"text": value, "confidence": max(0.0, min(1.0, line.Confidence(RIL.TEXTLINE) / 100.0))})
    return text, confidence, observations


def visual_scores(image, session):
    import numpy as np
    from PIL import Image

    # The upstream ONNX graph includes channel normalization and softmax.
    pixels = np.asarray(image.resize((224, 224), Image.Resampling.BILINEAR), dtype=np.float32)
    scores = session.run(None, {"image": pixels.transpose(2, 0, 1)[np.newaxis]})[0]
    if (scores.shape != (1, 3) or not np.isfinite(scores).all()
            or not ((scores >= 0) & (scores <= 1)).all() or not np.isclose(scores.sum(), 1.0, atol=0.01)):
        raise ValueError("The visual scanner did not return valid probabilities")
    return tuple(map(float, scores[0]))


def backgrounds(image):
    from PIL import Image

    if "A" not in image.getbands() and "transparency" not in image.info:
        yield image.convert("RGB")
        return
    rgba = image.convert("RGBA")
    for colour in ("white", "#111412"):
        matte = Image.new("RGB", rgba.size, colour)
        matte.paste(rgba, mask=rgba.getchannel("A"))
        yield matte


def configured_model_dir():
    return Path(os.environ.get("K1ND_MEDIA_MODEL_DIR") or DEFAULT_MODEL_DIR)


@lru_cache(maxsize=1)
def _smoke(model_dir):
    from PIL import Image

    image = Image.new("RGB", (224, 224), "white")
    status = {"ocr": False, "visual": False}
    try:
        with open_ocr(model_dir) as ocr:
            read_text(image, ocr)
        status["ocr"] = True
    except Exception as error:
        LOGGER.warning("Hosted OCR startup check failed (%s)", type(error).__name__)
    try:
        visual_scores(image, visual_session(model_dir))
        status["visual"] = True
    except Exception as error:
        LOGGER.warning("Hosted visual startup check failed (%s)", type(error).__name__)
    return status


def hosted_media_status():
    with _STATUS_LOCK:
        return dict(_smoke(configured_model_dir()))


def analyze_hosted_media(data):
    model_dir = configured_model_dir()
    result = {"ok": False, "engine": "Tesseract (English)", "text": "", "confidence": 0,
              "observations": [], "classifications": [], "visualOk": False,
              "visualProvider": HOSTED_VISUAL_PROVIDER, "ocrNeedsReview": False}
    try:
        from PIL import Image, ImageOps

        with Image.open(BytesIO(data)) as source, ExitStack() as stack:
            width, height = source.size
            result.update(width=width, height=height)
            if width * height > MAX_FRAME_PIXELS:
                return {**result, "error": "This image is too large for automated checking."}
            frames = getattr(source, "n_frames", 1)
            if frames > MAX_FRAMES or width * height * frames > MAX_ANIMATION_PIXELS:
                return {**result, "error": "This animation is too large to check every frame."}
            if source.format == "JPEG":
                source.draft("RGB", (MAX_OCR_EDGE, MAX_OCR_EDGE))

            try:
                session = visual_session(model_dir)
            except Exception as error:
                LOGGER.warning("Hosted visual scanner unavailable (%s)", type(error).__name__)
                session = None
            try:
                ocr = stack.enter_context(open_ocr(model_dir))
            except Exception as error:
                LOGGER.warning("Hosted OCR unavailable (%s)", type(error).__name__)
                ocr = None

            transcripts = {}
            observations = {}
            graphic, sexual, safe = 0.0, 0.0, 1.0
            deadline = monotonic() + MAX_SCAN_SECONDS
            for index in range(frames):
                if session is None and ocr is None:
                    break
                source.seek(index)
                frame = ImageOps.exif_transpose(source)
                frame.thumbnail((MAX_OCR_EDGE, MAX_OCR_EDGE), Image.Resampling.LANCZOS)
                for rgb in backgrounds(frame):
                    if monotonic() >= deadline:
                        session = ocr = None
                        break
                    if session is not None:
                        try:
                            g, s, clear = visual_scores(rgb, session)
                            graphic, sexual, safe = max(graphic, g), max(sexual, s), min(safe, clear)
                        except Exception as error:
                            LOGGER.warning("Hosted visual check failed (%s)", type(error).__name__)
                            session = None
                    if ocr is not None:
                        try:
                            text, confidence, lines = read_text(rgb, ocr)
                            if text:
                                transcripts[text] = max(confidence, transcripts.get(text, 0.0))
                            for line in lines:
                                observations[line["text"]] = max(line["confidence"], observations.get(line["text"], 0.0))
                        except Exception as error:
                            LOGGER.warning("Hosted OCR check failed (%s)", type(error).__name__)
                            ocr = None

            if graphic or sexual or session is not None:
                result["classifications"] = [{"label": "graphic violence", "confidence": graphic},
                                             {"label": "explicit sexual content", "confidence": sexual},
                                             {"label": "image classification uncertain", "confidence": 1.0 - safe}]
            transcript = "\n".join(transcripts)
            if len(transcript) > MAX_OCR_CHARACTERS:
                ocr = None
            result.update(ok=ocr is not None, visualOk=session is not None,
                          text=transcript[:MAX_OCR_CHARACTERS], confidence=min(transcripts.values(), default=0.0),
                          observations=[{"text": text, "confidence": score} for text, score in observations.items()],
                          ocrNeedsReview=bool(transcripts) and min(transcripts.values()) < 0.35)
            if ocr is None or session is None:
                result["error"] = "An automatic image check could not be completed."
            return result
    except Exception as error:
        LOGGER.warning("Hosted media decode failed (%s)", type(error).__name__)
        return {**result, "error": "The image could not be read for automated checking."}
