"""Transcribe a whole lecture through the 30-second speech-to-text endpoint."""

import io
import subprocess
import wave
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .sarvam import Sarvam

RATE = 16_000
LONGEST = 28  # seconds; the endpoint accepts up to 30
SHORTEST = 18


@dataclass
class Word:
    text: str
    start: float
    end: float
    language: str = "en-IN"  # what Saaras heard


def read_audio(video: Path) -> np.ndarray:
    command = ["ffmpeg", "-v", "error", "-i", str(video), "-vn", "-ac", "1", "-ar", str(RATE), "-f", "s16le", "-"]
    return np.frombuffer(subprocess.check_output(command), np.int16)


def quiet_cuts(samples: np.ndarray) -> list[int]:
    """Cut points that keep every clip under LONGEST, each at the quietest 0.2 s available."""
    cuts, step = [0], RATE // 5
    while len(samples) - cuts[-1] > LONGEST * RATE:
        low = cuts[-1] + SHORTEST * RATE
        window = samples[low : cuts[-1] + LONGEST * RATE].astype(np.float32)
        window = window[: len(window) // step * step].reshape(-1, step)
        cuts.append(low + int((window**2).mean(axis=1).argmin()) * step + step // 2)
    return [*cuts, len(samples)]


def to_wav(samples: np.ndarray) -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(RATE)
        out.writeframes(samples.tobytes())
    return buffer.getvalue()


def transcribe(sarvam: Sarvam, video: Path, language: str = "unknown") -> list[Word]:
    samples = read_audio(video)
    cuts = quiet_cuts(samples)
    spans = list(zip(cuts, cuts[1:]))
    with ThreadPoolExecutor(4) as pool:
        results = pool.map(lambda span: sarvam.transcribe(to_wav(samples[slice(*span)]), language), spans)
        return [
            Word(
                word["text"],
                word["start"] + start / RATE,
                word["end"] + start / RATE,
                result.get("language_code") or "en-IN",
            )
            for (start, _), result in zip(spans, results)
            for word in result.get("words") or []
            if word["start"] is not None and word["end"] is not None
        ]


def said_between(words: list[Word], start: float, end: float) -> str:
    return " ".join(word.text for word in words if word.end >= start and word.start <= end)


def spoken_language(words: list[Word]) -> str:
    return Counter(word.language for word in words).most_common(1)[0][0] if words else "en-IN"


def pause_after(words: list[Word], at: float, limit: float, gap: float = 0.35) -> float:
    """The first real pause in the teacher's speech at or after `at`, else `limit`."""
    for word, following in zip(words, words[1:]):
        if word.end >= at and following.start - word.end >= gap:
            return min(word.end + gap / 2, limit)
    return limit
