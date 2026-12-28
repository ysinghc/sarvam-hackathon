"""Lecture in, spoken descriptions out: hear, find, decide, describe, speak."""

import json
import logging
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
from pathlib import Path

import httpx
import numpy as np
from PIL import Image

from .audio import pause_after, said_between, spoken_language, transcribe
from .decide import Decider, check_sentences, has_visual, split_sentences
from .describe import DEFAULT_MODEL, describe, stray_letters
from .frames import SMALL, changed, find_shots, grab, thumbnails
from .sarvam import Sarvam
from .tutor import practice, teacher_words

log = logging.getLogger("drishya")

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


def extras(sarvam: Sarvam, narration: str, said: str, spoken_in: str, language: str, out: Path, name: str) -> dict:
    """The teacher's words in the student's language and a practice question, each with its sound.

    The lecture works without them, so a failure leaves one out and does not stop the run.
    """

    def translated() -> dict:
        text = teacher_words(sarvam, said, spoken_in, language)
        return {"text": text} if text else {}

    def voiced(part: str, make: Callable[[], dict], spoken: str) -> dict:
        try:
            made = make()
            if not made:
                return {}
            (out / f"{name}-{part}.wav").write_bytes(sarvam.speak(made[spoken], language, VOICES[language]))
            return {part: {**made, "audio": f"{name}-{part}.wav"}}
        except (RuntimeError, ValueError, KeyError, httpx.HTTPError) as error:
            log.warning("No %s for graph %s: %s", part, name, str(error)[:200])
            return {}

    with ThreadPoolExecutor(2) as pool:
        teacher = pool.submit(voiced, "teacher", translated, "text")
        question = pool.submit(voiced, "practice", lambda: practice(sarvam, narration, language), "question")
        return teacher.result() | question.result()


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
        description.narration = " ".join(
            s for s, score in zip(sentences, scores) if score >= THRESHOLD and not stray_letters(s, language)
        )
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
                **extras(sarvam, description.narration, said, spoken_language(words), language, out, name),
            }
        )
    (out / "moments.json").write_text(json.dumps(moments, ensure_ascii=False, indent=2), encoding="utf-8")
    return moments
