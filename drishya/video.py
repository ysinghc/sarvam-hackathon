"""Build the narrated video: the lecture freezes at each graph while the description plays."""

import functools
import io
import json
import re
import subprocess
import wave
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

from .audio import to_wav
from .decide import split_sentences
from .frames import duration

RATE = 16_000
LOUDNESS = -16  # LUFS, a common level for speech online
TAIL = 0.4  # seconds of quiet before the teacher carries on
SCRIPTS = {
    "Devanagari": (0x0900, 0x097F),
    "Bengali": (0x0980, 0x09FF),
    "Gurmukhi": (0x0A00, 0x0A7F),
    "Gujarati": (0x0A80, 0x0AFF),
    "Oriya": (0x0B00, 0x0B7F),
    "Tamil": (0x0B80, 0x0BFF),
    "Telugu": (0x0C00, 0x0C7F),
    "Kannada": (0x0C80, 0x0CFF),
    "Malayalam": (0x0D00, 0x0D7F),
}


def font_for(text: str) -> str:
    counts = {name: sum(low <= ord(c) <= high for c in text) for name, (low, high) in SCRIPTS.items()}
    best = max(counts, key=counts.get)
    return f"Noto Sans {best}" if counts[best] else "Noto Sans"


@functools.cache
def load_font(name: str, size: int) -> ImageFont.FreeTypeFont:
    found = subprocess.check_output(["fc-list", f"{name}:style=Regular", "file"], text=True).splitlines()
    if not found:
        raise RuntimeError(f"Install the font {name!r} to draw captions.")
    return ImageFont.truetype(found[0].split(":")[0], size)


def caption_image(text: str, width: int, height: int) -> Image.Image:
    """One caption on a clear, video-sized picture.

    Drawn with Pillow because ffmpeg's subtitle filter does not join Indic letters correctly.
    The font is chosen word by word because the Indic fonts have no English letters.
    """
    size = max(12, height // 22)
    space, step = size * 0.3, size * 1.6
    lines, used = [[]], 0.0
    for word in text.split():
        font = load_font(font_for(word), size)
        length = font.getlength(word)
        if lines[-1] and used + length > width * 0.88:
            lines.append([])
            used = 0.0
        lines[-1].append((word, font, length))
        used += length + space
    widths = [sum(length for *_, length in line) + space * (len(line) - 1) for line in lines]
    picture = Image.new("RGBA", (width, height))
    draw = ImageDraw.Draw(picture)
    top, half = height * 0.97 - step * len(lines), max(widths) / 2 + size * 0.7
    draw.rounded_rectangle((width / 2 - half, top, width / 2 + half, height * 0.97), 6, fill=(15, 15, 15, 230))
    for row, (line, total) in enumerate(zip(lines, widths)):
        x, y = (width - total) / 2, top + step * (row + 0.72)
        for word, font, length in line:
            draw.text((x, y), word, font=font, fill="white", anchor="ls")
            x += length + space
    return picture


def chime() -> bytes:
    """Two soft notes, so the listener knows that the narrator is speaking and not the teacher."""
    notes = []
    for pitch in (659.3, 880.0):
        t = np.arange(int(RATE * 0.32)) / RATE
        notes.append(np.sin(2 * np.pi * pitch * t) * np.exp(-t * 9) * 0.25)
    sound = np.concatenate([*notes, np.zeros(RATE // 8)])
    return to_wav((sound * 32767).astype(np.int16))


def seconds(wav: Path | bytes) -> float:
    with wave.open(io.BytesIO(wav) if isinstance(wav, bytes) else str(wav)) as audio:
        return audio.getnframes() / audio.getframerate()


def gain(path: Path) -> str:
    """The ffmpeg filter that brings a recording to LOUDNESS, so teacher and narrator sound equally loud."""
    command = ["ffmpeg", "-nostdin", "-hide_banner", "-i", str(path), "-vn", "-af", "ebur128", "-f", "null", "-"]
    report = subprocess.run(command, capture_output=True, text=True, check=True).stderr
    measured = re.findall(r"I:\s+(-?[\d.]+) LUFS", report)
    change = LOUDNESS - float(measured[-1]) if measured else 0
    return f"volume={max(-20, min(20, change)):.1f}dB"


def captions(moments: list[dict], lengths: list[float], lead: float) -> list[tuple[float, float, str]]:
    """Each sentence of the narration with its start and end on the narrated video's clock."""
    shown, added = [], 0.0
    for moment, length in zip(moments, lengths):
        at = moment["pause_at"] + added + lead
        sentences = split_sentences(moment["narration"])
        total = sum(map(len, sentences))
        for sentence in sentences:
            end = at + length * len(sentence) / total
            shown.append((round(at, 3), round(end, 3), sentence))
            at = end
        added += lead + length + TAIL
    return shown


def build(video: Path, folder: Path, out: Path, burn_captions: bool = True) -> Path:
    """Write the narrated MP4 from the files that `narrate` left in `folder`."""
    moments = json.loads((folder / "moments.json").read_text(encoding="utf-8"))
    (folder / "chime.wav").write_bytes(chime())
    lead = seconds(folder / "chime.wav")
    lengths = [seconds(folder / m["audio"]) for m in moments]

    inputs, chains, labels = [], [], []
    count = 0

    def add(*arguments: str) -> int:
        nonlocal count
        inputs.extend(arguments)
        count += 1
        return count - 1

    picture = "scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=25,setsar=1,format=yuv420p"
    sound = "aresample=48000,aformat=channel_layouts=stereo"
    teacher = gain(video)
    cuts = [0.0, *(m["pause_at"] for m in moments), duration(video)]
    for i, (start, end) in enumerate(zip(cuts, cuts[1:])):
        clip = add("-ss", f"{start:.3f}", "-t", f"{end - start:.3f}", "-i", str(video))
        chains += [f"[{clip}:v]{picture}[v{i}]", f"[{clip}:a]{teacher},{sound}[a{i}]"]
        labels.append(f"[v{i}][a{i}]")
        if i < len(moments):
            length = lead + lengths[i] + TAIL
            still = add("-loop", "1", "-t", f"{length:.3f}", "-i", str(folder / moments[i]["frame"]))
            bell, voice = add("-i", str(folder / "chime.wav")), add("-i", str(folder / moments[i]["audio"]))
            chains += [
                f"[{still}:v]{picture}[s{i}]",
                f"[{bell}:a]{sound}[b{i}]",
                f"[{voice}:a]{gain(folder / moments[i]['audio'])},{sound}[n{i}]",
                f"[b{i}][n{i}]concat=n=2:v=0:a=1,apad=whole_dur={length:.3f}[d{i}]",
            ]
            labels.append(f"[s{i}][d{i}]")
    chains.append(f"{''.join(labels)}concat=n={len(labels)}:v=1:a=1[v][mix]")
    chains.append("[mix]alimiter=limit=0.84:level=false[a]")
    shown = "[v]"
    if burn_captions:
        size = Image.open(folder / moments[0]["frame"]).size if moments else (0, 0)
        for i, (start, end, text) in enumerate(captions(moments, lengths, lead)):
            caption_image(text, *size).save(folder / f"caption-{i:02d}.png")
            layer = add("-i", str(folder / f"caption-{i:02d}.png"))
            chains.append(f"{shown}[{layer}:v]overlay=enable='between(t,{start},{end})'[c{i}]")
            shown = f"[c{i}]"
    command = [
        "ffmpeg", "-nostdin", "-v", "error", *inputs, "-filter_complex", ";".join(chains),
        "-map", shown, "-map", "[a]", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
        "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", "-y", str(out),
    ]  # fmt: skip
    subprocess.run(command, check=True)
    return out
