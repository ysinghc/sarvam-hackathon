import argparse
from pathlib import Path

from dotenv import load_dotenv

from .decide import ClefGate, ThemisGate
from .describe import DEFAULT_MODEL, LANGUAGES
from .pipeline import narrate
from .sarvam import Sarvam


def main() -> None:
    load_dotenv()
    parser = argparse.ArgumentParser(prog="drishya", description="Describe the graphs in a lecture video aloud.")
    parser.add_argument("video", type=Path)
    parser.add_argument("--language", choices=LANGUAGES, default="hi-IN")
    parser.add_argument("--gate", choices=["clef", "themis"], default="clef")
    parser.add_argument("--model", default=DEFAULT_MODEL, help="Token Factory vision model")
    parser.add_argument("--out", type=Path, default=Path("out"))
    args = parser.parse_args()

    sarvam = Sarvam()
    gate = ClefGate(sarvam) if args.gate == "clef" else ThemisGate()
    for moment in narrate(sarvam, gate, args.video, args.language, args.out, args.model):
        print(f"{moment['pause_at']:7.1f}s  {moment['kind']}: {moment['narration']}")
