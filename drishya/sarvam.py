"""Small client for the Sarvam APIs that Drishya uses."""

import base64
import io
import json
import os
import time
from collections.abc import Callable
from pathlib import Path

import httpx
from PIL import Image

BASE_URL = "https://api.sarvam.ai"
RETRY = {429, 502, 503}
DUB_VOICE = "ishita"
LONGEST_TRANSLATION = 2000  # characters Sarvam Translate takes at once

READ_WIDTH = 1600  # lecture videos are often 360p; models read small charts better when enlarged


def enlarge(image: Image.Image) -> Image.Image:
    if image.width >= READ_WIDTH:
        return image
    return image.resize((READ_WIDTH, round(image.height * READ_WIDTH / image.width)), Image.LANCZOS)


def data_uri(image: Image.Image) -> str:
    buffer = io.BytesIO()
    image.convert("RGB").save(buffer, "JPEG", quality=92)
    return "data:image/jpeg;base64," + base64.b64encode(buffer.getvalue()).decode()


class Sarvam:
    def __init__(self, api_key: str | None = None, transport: httpx.BaseTransport | None = None):
        key = api_key or os.environ.get("SARVAM_API_KEY")
        if not key:
            raise RuntimeError("Set SARVAM_API_KEY (see .env.example).")
        self.http = httpx.Client(
            base_url=BASE_URL,
            headers={"api-subscription-key": key},
            timeout=120,
            transport=transport,
        )

    def _post(self, path: str, **kwargs) -> dict:
        for attempt in range(4):
            response = self.http.post(path, **kwargs)
            if response.status_code not in RETRY or attempt == 3:
                break
            time.sleep(float(response.headers.get("retry-after", 2**attempt)))
        return self._read(path, response)

    def _get(self, path: str) -> dict:
        return self._read(path, self.http.get(path))

    @staticmethod
    def _read(path: str, response: httpx.Response) -> dict:
        if response.is_error:
            raise RuntimeError(f"Sarvam {path} returned {response.status_code}: {response.text[:500]}")
        return response.json()

    def _wait(self, path: str, status: Callable[[dict], str], seconds: float, every: float) -> dict:
        """Ask about a job until it is over. Returns its last report."""
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            report = self._get(path)
            if status(report) in ("completed", "partially_completed"):
                return report
            if status(report) in ("failed", "rejected", "partial_failure", "deleted"):
                raise RuntimeError(f"Sarvam {path} failed: {str(report)[:500]}")
            time.sleep(every)
        raise RuntimeError(f"Sarvam {path} was not ready after {seconds:.0f} seconds.")

    def transcribe(self, wav: bytes, language: str = "unknown") -> dict:
        """Saaras v4 on one clip of up to 30 seconds, with a time for every word."""
        return self._post(
            "/speech-to-text",
            files={"file": ("audio.wav", wav, "audio/wav")},
            data={
                "model": "saaras:v4",
                "mode": "transcribe",
                "language_code": language,
                "timestamp_granularity": "word",
            },
        )

    def see(self, model: str, system: str, prompt: str, image: Image.Image, **options) -> dict:
        """Ask a Token Factory vision model about one image. Returns the whole response."""
        content = [
            {"type": "text", "text": prompt},
            {"type": "image_url", "image_url": {"url": data_uri(enlarge(image))}},
        ]
        messages = [{"role": "system", "content": system}, {"role": "user", "content": content}]
        return self._post(
            "/v2/chat/completions",
            json={"model": model, "messages": messages, "max_tokens": 6000, **options},
        )

    def decide(self, model: str, state, questions: dict, images: list[Image.Image] = ()) -> dict:
        """Clef (images) or Sarvam Prism (text only) on the Decisions API."""
        body = {"model": model, "state": state, "questions": questions}
        if images:
            body["images"] = [data_uri(enlarge(image)) for image in images]
        return self._post("/v2/systemone", json=body)

    def speak(self, text: str, language: str, speaker: str, codec: str = "wav") -> bytes:
        """Bulbul v4 Flash. Returns WAV audio, or another format that is smaller to send."""
        result = self._post(
            "/text-to-speech",
            json={
                "text": text,
                "language_code": language,
                "model": "bulbul:v4-flash",
                "speaker": speaker,
                "speech_sample_rate": 48000 if codec == "wav" else 24000,
                "output_audio_codec": codec,
                "enable_preprocessing": True,
            },
        )
        return base64.b64decode(result["audios"][0])

    def think(self, prompt: str, quick: bool = False, structured: bool = False) -> str:
        """Sarvam 105B, for text that needs no picture. `quick` answers in under a second, without thinking first."""
        body = {
            "model": "sarvam-105b-conversations" if quick else "sarvam-105b",
            "messages": [{"role": "user", "content": prompt}],
            "temperature": 0.2,
            "max_tokens": 3000 if quick else 10_000,  # it can think for 3,000 before a short reply
        }
        if structured:
            body["reasoning_effort"] = "low"
            body["response_format"] = {"type": "json_object"}
        try:
            reply = self._post("/v2/chat/completions", json=body)
        except RuntimeError:
            if not structured:
                raise
            body.pop("response_format", None)
            reply = self._post("/v2/chat/completions", json=body)
        message = reply["choices"][0]["message"]
        text = (message.get("content") or message.get("reasoning_content") or "").strip()
        return text

    def translate(self, text: str, source: str, target: str) -> str:
        """Sarvam Translate."""
        body = {
            "model": "sarvam-translate:v1",
            "input": text[:LONGEST_TRANSLATION],
            "source_language_code": source,
            "target_language_code": target,
        }
        return self._post("/translate", json=body)["translated_text"].strip()

    def dictate(self, wav: bytes, about: str) -> str:
        """Dictate: a spoken note of up to 30 seconds as clean text. `about` holds words the note may use."""
        return self._post(
            "/v2/dictate",
            files={"file": ("note.wav", wav, "audio/wav")},
            data={"context": json.dumps({"reference": about[:50_000]}, ensure_ascii=False)},
        )["text"].strip()

    def parse_page(self, image: Image.Image, language: str = "en-IN", writing: str = "printed") -> list[dict]:
        """Document AI (Sarvam Vision): the blocks of a page, each with its kind, place and reading order."""
        buffer = io.BytesIO()
        enlarge(image).convert("RGB").save(buffer, "JPEG", quality=92)
        files = {"file": ("page.jpg", buffer.getvalue(), "image/jpeg")}
        options = {"language": language, "output_format": "md", "content_type": writing}
        job = self._post("/doc-ai/v1/job/parse", files=files, data=options)
        path = f"/doc-ai/v1/job/{job['job_id']}"
        self._wait(f"{path}/status", lambda report: report["status"], seconds=45, every=0.7)
        pages = [page for document in self._get(f"{path}/results")["documents"] for page in document["pages"]]
        return [block for page in pages for block in page["blocks"]]

    def read_page(self, image: Image.Image) -> str:
        """The printed words of a slide, and Document AI's own account of any chart."""
        return "\n".join(block["text"] for block in self.parse_page(image) if block.get("text"))

    def dub(self, video: Path, target: str, out: Path, source: str = "en-IN") -> Path:
        """Content Studio: the whole lecture spoken in another language, by a stock voice.

        It costs about 40 rupees a minute. The teacher's own voice is not cloned.
        """
        target = "or-IN" if target == "od-IN" else target  # dubbing has its own code for Odia
        body = {
            "src_lang": source, "target_langs": [target], "export_options": ["video"],
            "voice_cloning": False, "voice_id": DUB_VOICE, "num_speakers": 1, "job_name": video.stem,
        }  # fmt: skip
        job = self._post("/dubbing/jobs", json=body)["data"]
        headers = {"x-ms-blob-type": "BlockBlob", "Content-Type": "video/mp4"}
        # A plain request: the key must not go to the storage address.
        httpx.put(job["upload_url"], content=video.read_bytes(), headers=headers, timeout=600).raise_for_status()
        path = f"/dubbing/jobs/{job['job_id']}"
        self._post(f"{path}/start")
        self._wait(f"{path}/live-status", lambda report: report["data"]["status"], seconds=1800, every=5)
        export = lambda report: (report["data"]["exports"] or [{"status": "waiting"}])[0]
        done = self._wait(f"{path}/export-status", lambda report: export(report)["status"], seconds=900, every=5)
        out.write_bytes(httpx.get(export(done)["download_url"], timeout=600).raise_for_status().content)
        return out
