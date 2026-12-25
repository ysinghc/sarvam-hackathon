"""Small client for the Sarvam APIs that Drishya uses."""

import base64
import io
import os
import time

import httpx
from PIL import Image

BASE_URL = "https://api.sarvam.ai"
RETRY = {429, 502, 503}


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
        if response.is_error:
            raise RuntimeError(f"Sarvam {path} returned {response.status_code}: {response.text[:500]}")
        return response.json()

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

    def speak(self, text: str, language: str, speaker: str) -> bytes:
        """Bulbul v4 Flash. Returns WAV audio."""
        result = self._post(
            "/text-to-speech",
            json={
                "text": text,
                "language_code": language,
                "model": "bulbul:v4-flash",
                "speaker": speaker,
                "speech_sample_rate": 48000,
                "enable_preprocessing": True,
            },
        )
        return base64.b64decode(result["audios"][0])
