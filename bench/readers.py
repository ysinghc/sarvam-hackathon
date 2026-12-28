"""Compare vision models as the one model that reads a graph and narrates it.

    uv run python bench/readers.py

Writes every description to bench/data/readers.json, to be checked by eye against
the frame: wrong facts, invented numbers, and how natural the language is.
"""

import json
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from dotenv import load_dotenv
from PIL import Image

from drishya.describe import describe
from drishya.sarvam import Sarvam

DATA = Path(__file__).parent / "data"
MODELS = ["gemma4", "glm5.3-flash", "deepseekv4.1-flash-1214"]
LANGUAGES = ["hi-IN", "ta-IN"]
FRAMES = ["micro1-00870", "s23-02480", "s23-02650", "s10-01460", "s23-04180", "s16-04180"]


def main() -> None:
    load_dotenv()
    sarvam = Sarvam()

    def ask(job: tuple[str, str, str]) -> dict:
        frame, language, model = job
        started = time.perf_counter()
        try:
            result = vars(describe(sarvam, Image.open(DATA / f"{frame}.png"), language, model=model))
        except (RuntimeError, ValueError, KeyError) as error:
            result = {"error": str(error)[:300]}
        seconds = round(time.perf_counter() - started, 1)
        return {"frame": frame, "language": language, "model": model, "seconds": seconds, **result}

    jobs = [(f, lang, m) for f in FRAMES for lang in LANGUAGES for m in MODELS]
    with ThreadPoolExecutor(6) as pool:
        rows = list(pool.map(ask, jobs))
    (DATA / "readers.json").write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
    for model in MODELS:
        mine = [r for r in rows if r["model"] == model]
        failed = sum("error" in r for r in mine)
        print(f"{model:26} {failed} failed, median {sorted(r['seconds'] for r in mine)[len(mine) // 2]} s")


if __name__ == "__main__":
    main()
