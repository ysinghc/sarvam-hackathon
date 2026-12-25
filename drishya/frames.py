"""Find the moments when a new picture appears in a video and then holds still."""

import json
import subprocess
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image

SAMPLE_FPS = 2
SMALL = (160, 90)
PIXEL_STEP = 24  # a pixel has changed when its grey level moves by more than this (0-255)


@dataclass
class Shot:
    start: float
    end: float


def duration(video: Path) -> float:
    command = ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "json", str(video)]
    return float(json.loads(subprocess.check_output(command))["format"]["duration"])


def thumbnails(video: Path) -> np.ndarray:
    """Small grey frames, SAMPLE_FPS per second, shaped (n, height, width)."""
    width, height = SMALL
    command = [
        "ffmpeg", "-v", "error", "-i", str(video),
        "-vf", f"fps={SAMPLE_FPS},scale={width}:{height}", "-pix_fmt", "gray", "-f", "rawvideo", "-",
    ]  # fmt: skip
    raw = subprocess.check_output(command)
    return np.frombuffer(raw, np.uint8).reshape(-1, height, width)


def changed(a: np.ndarray, b: np.ndarray) -> float:
    """Share of pixels that differ between two thumbnails."""
    return float((np.abs(a.astype(np.int16) - b.astype(np.int16)) > PIXEL_STEP).mean())


def find_shots(frames: np.ndarray, threshold: float = 0.03, hold: float = 2.0) -> list[Shot]:
    """Split the thumbnails into still stretches that last at least `hold` seconds.

    Each frame is compared with the first frame of its stretch, not with the one
    before it, so a graph that is drawn slowly still counts as a change.
    """
    shots, first = [], 0
    for i in range(1, len(frames) + 1):
        if i < len(frames) and changed(frames[first], frames[i]) <= threshold:
            continue
        if (i - first) / SAMPLE_FPS >= hold:
            shots.append(Shot(first / SAMPLE_FPS, i / SAMPLE_FPS))
        first = i
    return shots


def grab(video: Path, at: float) -> Image.Image:
    """One full-size frame."""
    command = [
        "ffmpeg", "-v", "error", "-ss", f"{at:.3f}", "-i", str(video),
        "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-",
    ]  # fmt: skip
    import io

    return Image.open(io.BytesIO(subprocess.check_output(command))).convert("RGB")
