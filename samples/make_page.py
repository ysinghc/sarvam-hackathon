"""Make a sample page that the web app reads aloud without spending credits.

    uv run python samples/make_page.py page.jpg refraction [ta-IN]

Without a language, the page is read in the one it is printed in. List the page in samples/pages/pages.json.
"""

import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from dotenv import load_dotenv
from PIL import Image

from drishya import page as pages
from drishya.decide import Clef
from drishya.pipeline import VOICES
from drishya.sarvam import Sarvam
from drishya.symbols import sayable

HERE = Path(__file__).parent / "pages"
LONGEST_SIDE = 2000


def make(photo: Path, name: str, language: str | None) -> None:
    sarvam, out = Sarvam(), HERE / name
    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob("*.mp3"):
        old.unlink()
    image = Image.open(photo).convert("RGB")
    image.thumbnail((LONGEST_SIDE, LONGEST_SIDE))
    image.save(out / "page.jpg", quality=85)
    parts, printed = pages.read(sarvam, image)
    language, text = language or printed, pages.page_text(parts)
    if language != printed:
        text = pages.with_terms(sarvam, text, printed, language)

    def explain(part: pages.Part) -> pages.Part:
        picture = pages.cut_out(image, part.box) if part.kind == "picture" else None
        return pages.explain(sarvam, Clef(sarvam), part, text, language, picture)

    with ThreadPoolExecutor(4) as pool:
        parts = list(pool.map(explain, parts))
        found = [part.public() | {"pieces": [{"text": piece} for piece in pages.pieces(part.spoken)]} for part in parts]
        every = [piece for part in found for piece in part["pieces"]]

        def speak(numbered: tuple[int, dict]) -> None:
            number, piece = numbered
            sound = sarvam.speak(sayable(piece["text"]), language, VOICES[language], "mp3")
            (out / f"{number:02}.mp3").write_bytes(sound)
            piece["audio"] = f"/samples/pages/{name}/{number:02}.mp3"

        list(pool.map(speak, enumerate(every, 1)))
    page = {"printed": printed, "language": language, "text": text, "parts": found}
    (out / "page.json").write_text(json.dumps(page, ensure_ascii=False, indent=1), encoding="utf-8")
    print(name, language, f"{len(parts)} parts, {len(every)} sentences", flush=True)


if __name__ == "__main__":
    load_dotenv()
    make(Path(sys.argv[1]), sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else None)
