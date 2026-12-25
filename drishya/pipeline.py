"""Lecture in, spoken descriptions out: hear, find, decide, describe, speak."""

import json
from collections.abc import Callable
from dataclasses import asdict
from pathlib import Path

import numpy as np
from PIL import Image

from .audio import pause_after, said_between, transcribe
from .decide import Decider, check_sentences, has_visual, split_sentences
from .describe import DEFAULT_MODEL, describe
from .frames import SMALL, changed, find_shots, grab, thumbnails
from .sarvam import Sarvam

THRESHOLD = 0.5
VOICES = {
    "bn-IN": "roopa_bn_conversational",
    "en-IN": "aparna_en_edtech",
    "gu-IN": "pooja_gu_conversational",
    "hi-IN": "sanchita_hi_edtech",
    "kn-IN": "chaitra_kn_narration",
    "ml-IN": "anagha_ml_companion",
    "mr-IN": "neha_mr_narration",
    "od-IN": "jyotirmayee_or_edtech",
    "pa-IN": "harpreet_pa_narration",
    "ta-IN": "meenakshi_ta_narration",
    "te-IN": "kavitha_te_narration",
}


def same_picture(a: Image.Image, b: Image.Image) -> bool:
    small = [np.asarray(image.convert("L").resize(SMALL)) for image in (a, b)]
    return changed(*small) < 0.004


def narrate(
    sarvam: Sarvam,
    decider: Decider,
    video: Path,
    language: str,
    out: Path,
    model: str = DEFAULT_MODEL,
    progress: Callable[[str], None] = lambda step: None,
) -> list[dict]:
    out.mkdir(parents=True, exist_ok=True)
    progress("Listening to the teacher")
    words = transcribe(sarvam, video)
    progress("Looking for graphs")
    moments, described = [], []
    for shot in find_shots(thumbnails(video)):
        frame = grab(video, (shot.start + shot.end) / 2)
        if any(same_picture(frame, seen) for seen in described):
            continue  # the student has already heard this one
        probability = has_visual(decider, frame)
        if probability < THRESHOLD:
            continue
        progress(f"Describing graph {len(moments) + 1}")
        said = said_between(words, shot.start - 5, shot.end)
        earlier = moments[-1]["narration"] if moments else ""
        description = describe(sarvam, frame, language, said, model, earlier)
        sentences = split_sentences(description.narration)
        scores = check_sentences(decider, frame, sentences) if sentences else []
        described.append(frame)
        # Say only what the picture supports. If nothing passes, stay silent about this graph.
        description.narration = " ".join(s for s, score in zip(sentences, scores) if score >= THRESHOLD)
        if not description.narration:
            continue
        name = f"{len(moments):02d}"
        frame.save(out / f"{name}.jpg", quality=92)
        (out / f"{name}.wav").write_bytes(sarvam.speak(description.narration, language, VOICES[language]))
        moments.append(
            {
                "shot": asdict(shot),
                # Half a second early, because the next picture may already show at shot.end.
                "pause_at": pause_after(words, shot.start + 1, shot.end - 0.5),
                "decider": decider.name,
                "probability": probability,
                "audio": f"{name}.wav",
                "frame": f"{name}.jpg",
                "said": said,
                "checked": [{"text": s, "probability": round(p, 3)} for s, p in zip(sentences, scores)],
                **asdict(description),
            }
        )
    (out / "moments.json").write_text(json.dumps(moments, ensure_ascii=False, indent=2))
    return moments
