"""Record the spoken lines of the sample diagram and table explorers, so that they play without spending credits.

    uv run python samples/make_explorer_audio.py
"""

import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from dotenv import load_dotenv

sys.path.insert(0, str(Path(__file__).parent.parent))

from drishya.explorer import FIXTURES, all_segments, validate_graph  # noqa: E402
from drishya.explorer_api import clip_name  # noqa: E402
from drishya.pipeline import VOICES  # noqa: E402
from drishya.sarvam import Sarvam  # noqa: E402
from drishya.symbols import sayable  # noqa: E402
from drishya.table_explorer import sample_table, table_segments  # noqa: E402

OUT = Path(__file__).parent / "pages" / "explorer-audio"


def main() -> None:
    wanted: dict[str, tuple[str, str]] = {}
    for path in sorted(FIXTURES.glob("*.json")):
        graph = validate_graph(json.loads(path.read_text(encoding="utf-8")))
        for line in all_segments(graph):
            wanted[clip_name(graph["language"], line)] = (graph["language"], line)
    _, table = sample_table("speed-of-light", 0)
    for line in table_segments(table):
        wanted[clip_name(table["language"], line)] = (table["language"], line)
    OUT.mkdir(exist_ok=True)
    for old in OUT.glob("*.mp3"):
        if old.stem not in wanted:
            old.unlink()
    sarvam = Sarvam()

    def record(name: str) -> None:
        language, line = wanted[name]
        (OUT / f"{name}.mp3").write_bytes(sarvam.speak(sayable(line), language, VOICES[language], "mp3"))

    missing = [name for name in wanted if not (OUT / f"{name}.mp3").exists()]
    with ThreadPoolExecutor(4) as pool:
        list(pool.map(record, missing))
    index = json.dumps(sorted(wanted), indent=0) + "\n"
    (OUT / "index.json").write_text(index, encoding="utf-8")
    (Path(__file__).parent.parent / "cloudflare" / "explorer_audio.json").write_text(index, encoding="utf-8")
    print(f"{len(wanted)} clips, {len(missing)} newly recorded")


if __name__ == "__main__":
    load_dotenv()
    main()
