"""One vision model reads the graph and writes the narration in the student's language."""

import json
import re
from dataclasses import dataclass

from PIL import Image

from .sarvam import Sarvam

DEFAULT_MODEL = "gemma4"
# These models think at "high" by default, which is slow and not needed to read a graph.
EFFORT = {"glm5.3-flash": "low", "deepseekv4.1-flash-1214": "low"}
LANGUAGES = {
    "bn-IN": "Bengali",
    "en-IN": "English",
    "gu-IN": "Gujarati",
    "hi-IN": "Hindi",
    "kn-IN": "Kannada",
    "ml-IN": "Malayalam",
    "mr-IN": "Marathi",
    "od-IN": "Odia",
    "pa-IN": "Punjabi",
    "ta-IN": "Tamil",
    "te-IN": "Telugu",
}

SYSTEM = """You describe visuals in lecture videos for blind students. The video is paused while you speak.
Only say what is visible in the image. Never guess a value: if a number is not printed or cannot be read
from the axis, describe the shape or trend instead. Do not repeat what the teacher already explained."""

PROMPT = """What the teacher said around this moment:
<transcript>{transcript}</transcript>

Reply with one JSON object and nothing else:
{{"kind": "type of visual, in English",
 "facts": ["each thing you can read: title, axes, units, labels, printed values, trend. In English"],
 "narration": "3 to 5 short spoken sentences in {language}, in its own script. Say what kind of visual it is, then the axes, then the main point. Keep technical terms the teacher uses. No markdown."}}"""


@dataclass
class Description:
    kind: str
    facts: list[str]
    narration: str


def parse(text: str) -> Description:
    """Read the JSON object from a reply, with or without a code fence around it."""
    match = re.search(r"\{.*\}", text, re.S)
    if not match:
        raise ValueError(f"The model did not return JSON: {text[:200]!r}")
    data = json.loads(match.group())
    return Description(str(data["kind"]), [str(f) for f in data["facts"]], str(data["narration"]).strip())


def describe(
    sarvam: Sarvam, frame: Image.Image, language: str, transcript: str = "", model: str = DEFAULT_MODEL
) -> Description:
    prompt = PROMPT.format(transcript=transcript or "(nothing)", language=LANGUAGES[language])
    options = {"reasoning_effort": EFFORT[model]} if model in EFFORT else {}
    reply = sarvam.see(model, SYSTEM, prompt, frame, **options)
    return parse(reply["choices"][0]["message"]["content"] or "")
