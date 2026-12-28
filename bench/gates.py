"""Compare the two gates, Clef and Themis, on labelled lecture frames.

bench/labels.csv has two columns: file, visual. visual is 1 when the frame shows a
graph, chart, table, map or labelled diagram, 0 when it does not, and "unsure" for
frames such as a graph half hidden behind the teacher, which are not scored. The
labels were made by eye before either model was scored. Each answer is saved as it
arrives, so an interrupted run carries on where it stopped.

    bench/sample.sh
    uv run python bench/gates.py themis
    uv run python bench/gates.py clef
"""

import csv
import json
import statistics
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from dotenv import load_dotenv
from PIL import Image

from drishya.decide import Clef, Themis, has_visual
from drishya.sarvam import Sarvam

DATA = Path(__file__).parent / "data"


def auc(yes: list[float], no: list[float]) -> float:
    """Chance that a random visual frame scores above a random other frame."""
    return sum((y > n) + 0.5 * (y == n) for y in yes for n in no) / (len(yes) * len(no))


def summary(rows: list[dict], threshold: float = 0.5) -> dict:
    yes = [r["probability"] for r in rows if r["visual"]]
    no = [r["probability"] for r in rows if not r["visual"]]
    missed = sorted(r["file"] for r in rows if r["visual"] and r["probability"] < threshold)
    alarms = sorted(r["file"] for r in rows if not r["visual"] and r["probability"] >= threshold)
    return {
        "frames": len(rows),
        "visual_frames": len(yes),
        "accuracy": round(1 - (len(missed) + len(alarms)) / len(rows), 4),
        "recall": round(1 - len(missed) / len(yes), 4),
        "false_alarm_rate": round(len(alarms) / len(no), 4),
        "auc": round(auc(yes, no), 4),
        "median_seconds": round(statistics.median(r["seconds"] for r in rows), 2),
        "missed": missed,
        "false_alarms": alarms,
    }


def main(which: str) -> None:
    load_dotenv()
    gate = Themis() if which == "themis" else Clef(Sarvam())
    saved = DATA / f"answers-{which}.jsonl"
    done = {}
    if saved.exists():
        done = {row["file"]: row for row in map(json.loads, saved.read_text(encoding="utf-8").splitlines())}
    with (DATA.parent / "labels.csv").open() as table:
        labels = {r["file"]: int(r["visual"]) for r in csv.DictReader(table) if r["visual"] != "unsure"}

    def ask(name: str) -> dict:
        started = time.perf_counter()
        probability = has_visual(gate, Image.open(DATA / name))
        return {"file": name, "probability": probability, "seconds": time.perf_counter() - started}

    with ThreadPoolExecutor(4) as pool, saved.open("a") as log:
        for row in pool.map(ask, [name for name in labels if name not in done]):
            done[row["file"]] = row
            log.write(json.dumps(row) + "\n")
            log.flush()

    rows = [{**done[name], "visual": visual} for name, visual in labels.items()]
    result = {"gate": gate.name, **summary(rows)}
    (Path(__file__).parent / f"results-{which}.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main(sys.argv[1])
