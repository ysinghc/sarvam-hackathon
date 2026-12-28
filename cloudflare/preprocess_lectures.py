"""Pre-process MIT OCW 14.310x lecture clips locally, the same way `samples/make.py` made Lecture 23.

    uv run python cloudflare/preprocess_lectures.py --lectures 05 06 --language hi-IN

For each lecture it finds a graph-rich moment in the OCW 360p video, cuts a short clip,
runs the Drishya pipeline and writes the assets under `samples/` ready for R2.
"""

import argparse
import base64
import io
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from dotenv import load_dotenv
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
load_dotenv(ROOT / ".env")

from drishya.decide import Clef, has_visual
from drishya.pipeline import narrate
from drishya.sarvam import Sarvam
from drishya.video import RATE

BASE = "https://ocw.mit.edu/courses/14-310x-data-analysis-for-social-scientists-spring-2023"
LANG_TAG = {"hi-IN": "hindi", "ta-IN": "tamil", "bn-IN": "bengali", "te-IN": "telugu", "mr-IN": "marathi", "gu-IN": "gujarati", "kn-IN": "kannada", "ml-IN": "malayalam", "od-IN": "odia", "pa-IN": "punjabi", "en-IN": "english"}
KNOWN = {
    "03": [1630, 2480, 2820, 2990, 4010],
    "10": [1460, 3160],
    "16": [1460, 3160, 3330, 3840, 4180],
}
READ_WIDTH = 1600


def lecture_url(number: str) -> str:
    return f"{BASE}/14310x-lecture-{int(number)}_360p_16_9.mp4"


def candidate_times(number: str, start: int, step: int, end: int, forced: list[int] | None = None) -> list[int]:
    times = list(forced or [])
    times += KNOWN.get(number, [])
    times += [t for t in range(start, end, step) if t not in times]
    return times


def frame_at(url: str, at: int, path: Path) -> None:
    subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-y", "-ss", str(at), "-i", url, "-frames:v", "1", "-q:v", "3", str(path)],
        check=True, timeout=90, capture_output=True,
    )


def cut_clip(url: str, start: float, length: float, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            "ffmpeg", "-nostdin", "-v", "error", "-y", "-ss", f"{start:.2f}", "-t", str(length), "-i", url,
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", str(path),
        ],
        check=True, timeout=240, capture_output=True,
    )


def enlarge(frame: Image.Image) -> Image.Image:
    if frame.width >= READ_WIDTH:
        return frame
    return frame.resize((READ_WIDTH, round(frame.height * READ_WIDTH / frame.width)), Image.LANCZOS)


def save_assets(moments: list[dict], tmp: Path, out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    for moment in moments:
        for sound in (moment, moment.get("teacher"), moment.get("practice")):
            if not sound:
                continue
            wav = tmp / sound["audio"]
            sound["audio"] = wav.with_suffix(".mp3").name
            subprocess.run(
                ["ffmpeg", "-nostdin", "-v", "error", "-i", str(wav), "-b:a", "64k", "-y", str(out / sound["audio"])],
                check=True,
            )
        image = Image.open(tmp / moment["frame"]).convert("RGB")
        image.save(out / moment["frame"], quality=92)
        buffer = io.BytesIO()
        enlarge(image).save(buffer, "JPEG", quality=92)
        (out / (moment["frame"] + ".b64")).write_text(base64.b64encode(buffer.getvalue()).decode())
    (out / "moments.json").write_text(json.dumps(moments, ensure_ascii=False, indent=2), encoding="utf-8")


def process(number: str, args, status_dir: Path) -> dict:
    started = time.time()
    tag = LANG_TAG[args.language]
    sample_id = f"lec{number}-{tag}"
    out = Path(args.out) / sample_id
    video_path = Path(args.out) / f"lecture-{number}.mp4"
    status = {"lecture": number, "sample": sample_id, "video": video_path.name, "language": args.language}

    def report(update: dict | None = None) -> None:
        if update:
            status.update(update)
        status["seconds"] = round(time.time() - started, 1)
        status_dir.mkdir(parents=True, exist_ok=True)
        (status_dir / f"{number}.json").write_text(json.dumps(status, ensure_ascii=False, indent=2), encoding="utf-8")

    if (out / "moments.json").exists() and video_path.exists():
        moments = json.loads((out / "moments.json").read_text(encoding="utf-8"))
        if moments:
            report({"status": "done", "moments": len(moments), "reused": True})
            return status

    report({"status": "scanning"})
    sarvam = Sarvam()
    decider = Clef(sarvam)
    url = lecture_url(number)
    scratch = Path(tempfile.mkdtemp(prefix=f"drishya-lec{number}-"))
    frame_path = scratch / "probe.jpg"

    forced = [int(t) for t in args.force_times.split(",") if t.strip()] if args.force_times else None
    for at in candidate_times(number, args.scan_start, args.scan_step, args.scan_end, forced):
        report({"status": "scanning", "probe_at": at})
        try:
            frame_at(url, at, frame_path)
            image = Image.open(frame_path).convert("RGB")
            probability = has_visual(decider, image)
        except Exception as error:
            report({"status": "scanning", "probe_at": at, "probe_error": str(error)[:160]})
            continue
        print(f"[{number}] probe {at}s visual={probability:.3f}", flush=True)
        if probability < 0.5:
            continue
        start = max(0, at - args.lead)
        clip = scratch / f"clip-{number}.mp4"
        report({"status": "clipping", "at": at, "probability": probability, "clip_start": start})
        cut_clip(url, start, args.length, clip)
        report({"status": "describing", "at": at, "probability": probability, "clip_start": start})

        def step(text: str) -> None:
            report({"status": "describing", "at": at, "probability": probability, "clip_start": start, "step": text})
            print(f"[{number}] {text}", flush=True)

        with tempfile.TemporaryDirectory() as tmp:
            try:
                moments = narrate(sarvam, decider, clip, args.language, Path(tmp), progress=step)
            except Exception as error:
                report({"status": "error", "at": at, "error": str(error)[:300]})
                print(f"[{number}] narrate failed at {at}s: {str(error)[:200]}", flush=True)
                continue
            if not moments:
                report({"status": "scanning", "probe_at": at, "note": "visual found but no graph described, trying next"})
                continue
            save_assets(moments, Path(tmp), out)
            video_path.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", str(clip), "-c", "copy", "-movflags", "+faststart", str(video_path)], check=True)
            report({
                "status": "done",
                "at": at,
                "probability": probability,
                "clip_start": start,
                "moments": len(moments),
                "details": [
                    {"pause_at": m["pause_at"], "kind": m["kind"], "teacher": "teacher" in m, "practice": "practice" in m, "readings": bool(m.get("readings"))}
                    for m in moments
                ],
            })
            return status

    report({"status": "failed", "error": "no visual moment found"})
    return status


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--lectures", required=True, help="comma separated lecture numbers, e.g. 01,03,16")
    parser.add_argument("--language", default="hi-IN")
    parser.add_argument("--length", type=float, default=72)
    parser.add_argument("--lead", type=float, default=18)
    parser.add_argument("--scan-start", type=int, default=120)
    parser.add_argument("--scan-step", type=int, default=170)
    parser.add_argument("--scan-end", type=int, default=4400)
    parser.add_argument("--force-times", default="", help="comma separated timestamps to try first")
    parser.add_argument("--out", default=str(ROOT / "samples"))
    parser.add_argument("--status", default="/tmp/commandcode-1000/-home-ysinghc-ysinghc-hackathons/dd42f626-022d-46ec-b36c-0cfeea70d810/scratchpad/preprocess")
    args = parser.parse_args()
    numbers = [n.strip().zfill(2) for n in args.lectures.split(",") if n.strip()]
    status_dir = Path(args.status)
    for number in numbers:
        result = process(number, args, status_dir)
        print(json.dumps(result, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
