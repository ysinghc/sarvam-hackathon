"""Make the samples that the web app plays without spending credits.

    uv run python samples/make.py lecture.mp4 hi-IN ta-IN
"""

import json
import subprocess
import sys
import tempfile
from pathlib import Path

from dotenv import load_dotenv

from drishya.decide import Clef
from drishya.describe import LANGUAGES
from drishya.pipeline import narrate
from drishya.sarvam import Sarvam

HERE = Path(__file__).parent


def make(video: Path, language: str, name: str) -> None:
    sarvam = Sarvam()
    out = HERE / name
    out.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory() as folder:
        moments = narrate(sarvam, Clef(sarvam), video, language, Path(folder))
        for moment in moments:
            for sound in (moment, moment.get("teacher"), moment.get("practice")):
                if not sound:
                    continue
                wav = Path(folder) / sound["audio"]
                sound["audio"] = wav.with_suffix(".mp3").name  # a tenth of the size
                mp3 = ["ffmpeg", "-nostdin", "-v", "error", "-i", str(wav), "-b:a", "64k", "-y", str(out / sound["audio"])]
                subprocess.run(mp3, check=True)
            (out / moment["frame"]).write_bytes((Path(folder) / moment["frame"]).read_bytes())
    (out / "moments.json").write_text(json.dumps(moments, ensure_ascii=False, indent=2), encoding="utf-8")
    whole = [m["pause_at"] for m in moments if "teacher" in m and "practice" in m]
    print(language, f"{len(moments)} graphs, {len(whole)} with every extra", flush=True)


if __name__ == "__main__":
    load_dotenv()
    for language in sys.argv[2:]:
        make(Path(sys.argv[1]), language, f"charts-{LANGUAGES[language].lower()}")
