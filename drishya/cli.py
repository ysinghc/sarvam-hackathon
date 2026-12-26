import argparse
import logging
from pathlib import Path

from dotenv import load_dotenv

from .decide import Clef, Themis, default_decider
from .describe import DEFAULT_MODEL, LANGUAGES
from .pipeline import THRESHOLD, narrate
from .sarvam import Sarvam
from .video import build


def main() -> None:
    load_dotenv()
    logging.basicConfig(level=logging.WARNING, format="%(message)s")
    parser = argparse.ArgumentParser(prog="drishya", description="Describe the graphs in a lecture video aloud.")
    parser.add_argument("video", type=Path)
    parser.add_argument("--language", choices=LANGUAGES, default="hi-IN")
    parser.add_argument("--decider", choices=["themis", "clef"], help="default: Themis, with Clef as backup")
    parser.add_argument("--model", default=DEFAULT_MODEL, help="Token Factory vision model")
    parser.add_argument("--dub", action="store_true", help="first dub the whole lecture; about 40 rupees a minute")
    parser.add_argument("--out", type=Path, default=Path("out"))
    args = parser.parse_args()

    sarvam = Sarvam()
    decider = {"themis": Themis, "clef": lambda: Clef(sarvam), None: lambda: default_decider(sarvam)}[args.decider]()
    video = args.video
    if args.dub:
        args.out.mkdir(parents=True, exist_ok=True)
        print("Dubbing the lecture. This takes a few minutes.")
        video = sarvam.dub(video, args.language, args.out / "dubbed.mp4")
    moments = narrate(sarvam, decider, video, args.language, args.out, args.model, print)
    for moment in moments:
        print(f"{moment['pause_at']:7.1f}s  {moment['kind']} ({moment['decider']}): {moment['narration']}")
        for sentence in moment["checked"]:
            if sentence["probability"] < THRESHOLD:
                print(f"         dropped ({sentence['probability']:.2f}): {sentence['text']}")
    print(build(video, args.out, args.out / "narrated.mp4"))
