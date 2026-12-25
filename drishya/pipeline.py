"""Lecture in, spoken descriptions out: hear, find, decide, describe, speak."""

import json
from dataclasses import asdict
from pathlib import Path

from .audio import pause_after, said_between, transcribe
from .decide import Gate
from .describe import DEFAULT_MODEL, describe
from .frames import find_shots, grab, thumbnails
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


def narrate(
    sarvam: Sarvam, gate: Gate, video: Path, language: str, out: Path, model: str = DEFAULT_MODEL
) -> list[dict]:
    out.mkdir(parents=True, exist_ok=True)
    words = transcribe(sarvam, video)
    moments = []
    for shot in find_shots(thumbnails(video)):
        frame = grab(video, (shot.start + shot.end) / 2)
        probability = gate.probability(frame)
        if probability < THRESHOLD:
            continue
        said = said_between(words, shot.start - 5, shot.end)
        description = describe(sarvam, frame, language, said, model)
        name = f"{len(moments):02d}"
        frame.save(out / f"{name}.jpg")
        (out / f"{name}.wav").write_bytes(sarvam.speak(description.narration, language, VOICES[language]))
        moments.append(
            {
                "shot": asdict(shot),
                "pause_at": pause_after(words, shot.start + 1, shot.end),
                "gate": gate.name,
                "probability": probability,
                "audio": f"{name}.wav",
                "frame": f"{name}.jpg",
                **asdict(description),
            }
        )
    (out / "moments.json").write_text(json.dumps(moments, ensure_ascii=False, indent=2))
    return moments
