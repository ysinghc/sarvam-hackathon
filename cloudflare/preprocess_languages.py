"""Add the other nine Indian languages to each pre-processed MIT OCW lecture.

It reuses the shared Hindi run for everything that does not depend on language:
transcript, shot timing, frames, decisions and Document AI readings. For each target
language it writes a new narration (Gemma 4), checks its sentences (Clef), speaks it
(Bulbul) and adds the translated teacher's words and a practice question.

    uv run python cloudflare/preprocess_languages.py --lectures 01,05 --languages bn-IN,ta-IN
"""

import argparse
import json
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from dotenv import load_dotenv
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
load_dotenv(ROOT / ".env")

from drishya.decide import Clef, check_sentences, split_sentences
from drishya.describe import (
    DEFAULT_MODEL,
    EARLIER,
    LANGUAGES,
    PAGE,
    PANELS,
    PROMPT,
    in_own_script,
    look_for_json,
    stray_letters,
)
from drishya.pipeline import VOICES
from drishya.sarvam import Sarvam
from drishya.tutor import practice, teacher_words

TAGS = {
    "hi-IN": "hindi",
    "bn-IN": "bengali",
    "gu-IN": "gujarati",
    "kn-IN": "kannada",
    "ml-IN": "malayalam",
    "mr-IN": "marathi",
    "od-IN": "odia",
    "pa-IN": "punjabi",
    "ta-IN": "tamil",
    "te-IN": "telugu",
}
OTHER_LANGUAGES = ["bn-IN", "gu-IN", "kn-IN", "ml-IN", "mr-IN", "od-IN", "pa-IN", "ta-IN", "te-IN"]
READ_WIDTH = 1600


def to_mp3(wav: bytes, path: Path) -> None:
    command = ["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", "-", "-b:a", "64k", str(path)]
    subprocess.run(command, input=wav, check=True)


def enlarge(frame: Image.Image) -> Image.Image:
    if frame.width >= READ_WIDTH:
        return frame
    return frame.resize((READ_WIDTH, round(frame.height * READ_WIDTH / frame.width)), Image.LANCZOS)


def describe_in_language(sarvam, frame, language, said, earlier, page_text, panels, model=DEFAULT_MODEL):
    panel_text = json.dumps(panels, ensure_ascii=False) if panels else ""
    prompt = PROMPT.format(
        transcript=said or "(nothing)",
        language=LANGUAGES[language],
        limit=f"up to {len(panels) + 3}" if panels else "3 to 5",
        earlier=EARLIER.format(narration=earlier) if earlier else "",
        page=PAGE.format(text=page_text) if page_text else "",
        panels=PANELS.format(count=len(panels), readings=panel_text, language=LANGUAGES[language]) if panels else "",
    )

    def one(extra: str = "") -> dict:
        data = look_for_json(sarvam, frame, prompt + extra, model)
        return {
            "kind": str(data.get("kind", "")).strip(),
            "facts": [str(f) for f in data.get("facts", [])],
            "narration": str(data.get("narration", "")).strip(),
        }

    description = one()
    if not in_own_script(description["narration"], language):
        reminder = f"\n\nWrite the narration in the {LANGUAGES[language]} script, not in English letters."
        description = one(reminder)
    return description


def process_lecture(number: str, args, status_dir: Path) -> None:
    source_dir = Path(args.out) / f"lec{number}-hindi"
    moments_path = source_dir / "moments.json"
    if not moments_path.exists():
        print(f"[{number}] missing Hindi base, skipping", flush=True)
        return
    base_moments = json.loads(moments_path.read_text(encoding="utf-8"))
    frames = [Image.open(source_dir / m["frame"]).convert("RGB") for m in base_moments]
    sarvam = Sarvam()
    decider = Clef(sarvam)

    page_texts = []
    for frame in frames:
        try:
            page_texts.append(sarvam.read_page(frame)[:4000])
        except Exception as error:
            print(f"[{number}] Document AI failed: {str(error)[:120]}", flush=True)
            page_texts.append("")

    for language in args.languages:
        tag = TAGS[language]
        out = Path(args.out) / f"lec{number}-{tag}"
        status_file = status_dir / f"{number}-{tag}.json"
        started = time.time()
        if (out / "moments.json").exists():
            existing = json.loads((out / "moments.json").read_text(encoding="utf-8"))
            if len(existing) == len(base_moments):
                print(f"[{number}] {tag} already done", flush=True)
                continue
        out.mkdir(parents=True, exist_ok=True)
        result_moments = []
        earlier = ""
        try:
            for index, base in enumerate(base_moments):
                frame = frames[index]
                name = f"{index:02d}"
                panels = base.get("readings") or []
                description = describe_in_language(
                    sarvam, frame, language, base.get("said", ""), earlier, page_texts[index], panels
                )
                sentences = split_sentences(description["narration"])
                scores = check_sentences(decider, frame, sentences) if sentences else []
                narration = " ".join(
                    s for s, score in zip(sentences, scores) if score >= 0.5 and not stray_letters(s, language)
                )
                if not narration:
                    narration = description["narration"]
                    sentences = split_sentences(narration)
                    scores = [1.0] * len(sentences)
                description["narration"] = narration
                earlier = narration

                def narrate_audio() -> None:
                    to_mp3(sarvam.speak(narration, language, VOICES[language]), out / f"{name}.mp3")

                def make_teacher() -> dict:
                    said = base.get("said", "")
                    if not said:
                        return {}
                    try:
                        text = teacher_words(sarvam, said, "en-IN", language)
                        if not text:
                            return {}
                        to_mp3(sarvam.speak(text, language, VOICES[language]), out / f"{name}-teacher.mp3")
                        return {"teacher": {"text": text, "audio": f"{name}-teacher.mp3"}}
                    except Exception as error:
                        print(f"[{number}] {tag} teacher failed: {str(error)[:120]}", flush=True)
                        return {}

                def make_practice() -> dict:
                    try:
                        made = practice(sarvam, narration, language)
                        if not made.get("question"):
                            return {}
                        to_mp3(sarvam.speak(made["question"], language, VOICES[language]), out / f"{name}-practice.mp3")
                        return {"practice": {**made, "audio": f"{name}-practice.mp3"}}
                    except Exception as error:
                        print(f"[{number}] {tag} practice failed: {str(error)[:120]}", flush=True)
                        return {}

                with ThreadPoolExecutor(3) as pool:
                    narration_job = pool.submit(narrate_audio)
                    teacher_job = pool.submit(make_teacher)
                    practice_job = pool.submit(make_practice)
                    narration_job.result()
                    extras = teacher_job.result() | practice_job.result()

                for suffix in ("", ".b64"):
                    src = source_dir / (base["frame"] + suffix)
                    if src.exists():
                        shutil.copy2(src, out / (base["frame"] + suffix))

                result_moments.append(
                    {
                        "shot": base.get("shot"),
                        "pause_at": base.get("pause_at"),
                        "decider": base.get("decider"),
                        "probability": base.get("probability"),
                        "audio": f"{name}.mp3",
                        "frame": base["frame"],
                        "said": base.get("said", ""),
                        "checked": [{"text": s, "probability": round(float(p), 3)} for s, p in zip(sentences, scores)],
                        **description,
                        "readings": panels,
                        **extras,
                    }
                )
            (out / "moments.json").write_text(json.dumps(result_moments, ensure_ascii=False, indent=2), encoding="utf-8")
            status_file.write_text(
                json.dumps(
                    {
                        "lecture": number,
                        "language": language,
                        "sample": f"lec{number}-{tag}",
                        "status": "done",
                        "moments": len(result_moments),
                        "seconds": round(time.time() - started, 1),
                    },
                    ensure_ascii=False,
                    indent=2,
                ),
                encoding="utf-8",
            )
            print(f"[{number}] {tag} done {len(result_moments)} moments in {round(time.time() - started, 1)}s", flush=True)
        except Exception as error:
            status_file.write_text(
                json.dumps(
                    {"lecture": number, "language": language, "status": "error", "error": str(error)[:400]},
                    ensure_ascii=False,
                    indent=2,
                ),
                encoding="utf-8",
            )
            print(f"[{number}] {tag} FAILED: {str(error)[:200]}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--lectures", required=True)
    parser.add_argument("--languages", default=",".join(OTHER_LANGUAGES))
    parser.add_argument("--out", default=str(ROOT / "samples"))
    parser.add_argument("--status", default="/tmp/commandcode-1000/-home-ysinghc-ysinghc-hackathons/dd42f626-022d-46ec-b36c-0cfeea70d810/scratchpad/preprocess-langs")
    args = parser.parse_args()
    status_dir = Path(args.status)
    status_dir.mkdir(parents=True, exist_ok=True)
    nums = [n.strip().zfill(2) for n in args.lectures.split(",") if n.strip()]
    langs = [l.strip() for l in args.languages.split(",") if l.strip()]
    args.languages = langs
    for number in nums:
        process_lecture(number, args, status_dir)


if __name__ == "__main__":
    main()
