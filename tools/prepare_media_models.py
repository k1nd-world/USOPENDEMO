"""Download immutable, checksum-verified model assets at build time."""
import hashlib
import os
from pathlib import Path
import sys
from tempfile import NamedTemporaryFile
from urllib.request import urlopen


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "assets" / "server"))
from hosted_media import DEFAULT_MODEL_DIR, MODEL_FILENAME, MODEL_HASH, OCR_FILENAME, OCR_HASH


# Author's MIT SwiftFormer ONNX export. The repository revision and weights
# are fixed so build-time downloads cannot silently change moderation behavior.
ASSETS = {
    MODEL_FILENAME: (
        "https://huggingface.co/OwenElliott/image-safety-classifier-xs/resolve/2b33625727f94d117e9896bec2521d8fa030caa2/onnx/image-safety-classifier-xs.onnx?download=true",
        13_137_569, MODEL_HASH,
    ),
    # Tesseract tessdata_fast English, licensed under Apache-2.0.
    OCR_FILENAME: (
        "https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/923915d4ced2a7235221788285785a29c4a42d4a/eng.traineddata",
        4_113_088, OCR_HASH,
    ),
}


def fetch_asset(destination, url, size, checksum):
    if destination.is_file() and destination.stat().st_size == size:
        with destination.open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest() == checksum:
                return
    temporary = None
    try:
        with NamedTemporaryFile(dir=destination.parent, delete=False) as output:
            temporary = Path(output.name)
            with urlopen(url, timeout=25) as download:
                content = download.read(size + 1)
                if len(content) != size or hashlib.sha256(content).hexdigest() != checksum:
                    raise ValueError(f"Model checksum or length mismatch for {destination.name}")
                output.write(content)
        temporary.replace(destination)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


if __name__ == "__main__":
    model_dir = Path(os.environ.get("K1ND_MEDIA_MODEL_DIR") or DEFAULT_MODEL_DIR)
    model_dir.mkdir(parents=True, exist_ok=True)
    for filename, asset in ASSETS.items():
        fetch_asset(model_dir / filename, *asset)
    print("Hosted image moderation assets verified.")
