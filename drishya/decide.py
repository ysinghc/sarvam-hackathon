"""The gate: does this frame show something a blind student would miss?

Clef and Themis answer the same typed question, so either can be the gate.
"""

import json
import os
import tempfile
import threading
from pathlib import Path
from typing import Protocol

from PIL import Image

from .sarvam import Sarvam

STATE = "One frame from a lecture video."
QUESTIONS = {
    "visual": {
        "type": "noul",
        "instructions": "Does this frame show a graph, chart, plot, table or labelled diagram?",
        "criteria": {
            "true": "A graph, chart, plot, data table or labelled diagram is visible and readable",
            "false": "Only a person, a room, plain text, a title, code or an empty slide is visible",
        },
    }
}
THEMIS_SPACE = "lothnic/themis-playground"


class Gate(Protocol):
    name: str

    def probability(self, frame: Image.Image) -> float: ...


class ClefGate:
    name = "clef"

    def __init__(self, sarvam: Sarvam):
        self.sarvam = sarvam

    def probability(self, frame: Image.Image) -> float:
        result = self.sarvam.decide("clef", STATE, QUESTIONS, [frame])
        return float(result["answers"]["visual"]["noul"])


class ThemisGate:
    """themis-vl-2b, called through its public Hugging Face Space."""

    name = "themis-vl-2b"

    def __init__(self):
        self.local = threading.local()

    def client(self):
        """One client per thread: a shared one cancels calls that overlap."""
        if not hasattr(self.local, "client"):
            from gradio_client import Client

            token = os.environ.get("HF_TOKEN") or None
            self.local.client = Client(THEMIS_SPACE, token=token, verbose=False)
        return self.local.client

    def probability(self, frame: Image.Image) -> float:
        from gradio_client import handle_file

        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "frame.png"
            frame.convert("RGB").save(path)
            _, response = self.client().predict(
                state=STATE,
                questions=json.dumps(QUESTIONS),
                model="2b",
                image_1=handle_file(str(path)),
                image_2=None,
                api_name="/predict",
            )
        return float(response["answers"]["visual"]["probabilities"]["true"])
