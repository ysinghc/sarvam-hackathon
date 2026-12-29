"""The decision model, used twice: to find the graphs and to check every sentence about them.

Themis (our own 2B model) answers first, and Clef on Sarvam's Token Factory is the backup.
Both take the same typed questions and return a probability.
"""

import json
import logging
import os
import re
import tempfile
import threading
from pathlib import Path
from typing import Protocol

from PIL import Image

from .sarvam import Sarvam

log = logging.getLogger(__name__)

THEMIS_SPACE = "lothnic/themis-playground"
# A call takes about 4 seconds, or 12 when the Space has been idle. Now and then a connection
# hangs, so there is one more try on a fresh connection. A student should not wait longer than that.
TRY_SECONDS = (14, 10)
SENTENCE_END = re.compile(r"(?<=[।?!])\s+|(?<=[^\s.][.])\s+")


class Decider(Protocol):
    name: str

    def ask(self, frame: Image.Image, state: str, questions: dict) -> dict[str, float]:
        """The probability of "yes" for each yes/no question."""


class Clef:
    name = "clef"

    def __init__(self, sarvam: Sarvam):
        self.sarvam = sarvam

    def ask(self, frame: Image.Image, state: str, questions: dict) -> dict[str, float]:
        answers = self.sarvam.decide("clef", state, questions, [frame])["answers"]
        return {name: float(answers[name]["noul"]) for name in questions}


class Themis:
    """themis-vl-2b, called through its public Hugging Face Space."""

    name = "themis-vl-2b"

    def __init__(self):
        self.local = threading.local()

    def client(self, fresh: bool = False):
        """One client per thread: a shared one cancels calls that overlap."""
        if fresh or not hasattr(self.local, "client"):
            from gradio_client import Client

            token = os.environ.get("HF_TOKEN") or None
            limits = {"timeout": max(TRY_SECONDS)}
            self.local.client = Client(THEMIS_SPACE, token=token, verbose=False, httpx_kwargs=limits)
        return self.local.client

    def ask(self, frame: Image.Image, state: str, questions: dict) -> dict[str, float]:
        from gradio_client import handle_file

        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "frame.png"
            frame.convert("RGB").save(path)
            for attempt, seconds in enumerate(TRY_SECONDS):
                job = self.client(fresh=attempt > 0).submit(
                    state=state,
                    questions=json.dumps(questions, ensure_ascii=False),
                    model="2b",
                    image_1=handle_file(str(path)),
                    image_2=None,
                    api_name="/predict",
                )
                try:
                    _, response = job.result(timeout=seconds)
                    break
                except TimeoutError:
                    if attempt == len(TRY_SECONDS) - 1:
                        raise
        return {name: float(response["answers"][name]["probabilities"]["true"]) for name in questions}


class Backup:
    """Ask the first model. After it fails once, use the second for the rest of the run."""

    def __init__(self, first: Decider, second: Decider):
        self.current, self.second = first, second

    @property
    def name(self) -> str:
        return self.current.name

    def ask(self, frame: Image.Image, state: str, questions: dict) -> dict[str, float]:
        try:
            return self.current.ask(frame, state, questions)
        except Exception as error:  # the Space can fail in many ways, and all mean the same here
            if self.current is self.second:
                raise
            reason = str(error)[:120] or type(error).__name__
            log.warning("%s failed (%s), using %s", self.name, reason, self.second.name)
            self.current = self.second
            return self.current.ask(frame, state, questions)


def default_decider(sarvam: Sarvam) -> Decider:
    return Backup(Themis(), Clef(sarvam))


def has_visual(decider: Decider, frame: Image.Image) -> float:
    """How likely it is that this frame shows something a blind student would miss."""
    question = {
        "type": "noul",
        "instructions": "Does this frame show a graph, chart, plot, table or labelled diagram?",
        "criteria": {
            "true": "A graph, chart, plot, data table or labelled diagram is visible and readable",
            "false": "Only a person, a room, plain text, a title, code or an empty slide is visible",
        },
    }
    return decider.ask(frame, "One frame from a lecture video.", {"visual": question})["visual"]


def has_any_visual(decider: Decider, frame: Image.Image) -> float:
    """Like `has_visual`, for every kind of picture and for written working, not only graphs and diagrams."""
    question = {
        "type": "noul",
        "instructions": "Does this frame show something that a blind student would need described to follow the lesson?",
        "criteria": {
            "true": "A graph, chart, table, diagram, map, drawing, animation, painting, a photo or model of the subject "
            "being taught, an experiment, or a formula, worked problem or code is visible and readable",
            "false": "Only a person talking, a room or an audience, a title, a logo, plain text without a picture, or "
            "an empty slide or board is visible",
        },
    }
    return decider.ask(frame, "One frame from a lesson video.", {"visual": question})["visual"]


def split_sentences(text: str) -> list[str]:
    return [sentence for sentence in SENTENCE_END.split(text.strip()) if sentence]


def check_sentences(decider: Decider, frame: Image.Image, sentences: list[str]) -> list[float]:
    """How likely each sentence is to be true of the picture."""
    questions = {
        f"s{i}": {
            "type": "noul",
            "instructions": f"Is this statement about the image true? Statement: {sentence}",
            "criteria": {
                "true": "The image clearly shows this",
                "false": "The image contradicts this or does not show it",
            },
        }
        for i, sentence in enumerate(sentences)
    }
    answers = decider.ask(frame, "A visual from a lecture.", questions)
    return [answers[name] for name in questions]
