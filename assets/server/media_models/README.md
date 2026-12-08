# Hosted image moderation model assets

These weights run on the application server. Uploaded photos stay on the server during inference. The vendored files avoid a download when a service instance starts.

| File | Source and license | SHA-256 |
| --- | --- | --- |
| `image-safety-classifier-xs.onnx` | [Owen Elliott's SwiftFormer ONNX export](https://huggingface.co/OwenElliott/image-safety-classifier-xs/tree/2b33625727f94d117e9896bec2521d8fa030caa2), MIT with Apache-2.0 SwiftFormer notice | `8c28c49d9075f3ad15ebdc2961f02d5b3f99be944815b848b49c9f0e6f3fb689` |
| `eng.traineddata` | [Tesseract tessdata_fast English](https://github.com/tesseract-ocr/tessdata_fast/tree/923915d4ced2a7235221788285785a29c4a42d4a), Apache-2.0 | `7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2` |

Both files are upstream originals. License texts are included in this directory. `python3 tools/prepare_media_models.py` verifies both files and recovers a missing or damaged copy from its pinned source.

The visual model scores graphic and explicit sexual imagery, and Tesseract reads English text. Recognised text and known-harm hashes pass through the existing policy. Unavailable, incomplete and uncertain checks prevent automatic publication. The model taxonomy does not include specialised symbol or weapon detection.
