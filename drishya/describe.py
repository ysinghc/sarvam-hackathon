"""One vision model reads the graph and writes the narration in the student's language."""

import json
import re
from dataclasses import dataclass

from PIL import Image

from .sarvam import Sarvam

DEFAULT_MODEL = "gemma4"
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
from the axis, describe the shape or trend instead. Before you say "all" or "the others", check every value.
Do not repeat what the teacher already explained."""

PROMPT = """What the teacher said around this moment:
<transcript>{transcript}</transcript>
{earlier}
Reply with one JSON object and nothing else:
{{"kind": "type of visual, in English",
 "facts": ["each thing you can read: title, axes, units, labels, printed values, trend. In English"],
 "narration": "3 to 5 short spoken sentences in {language}, in its own script. Say what kind of visual it is, then the axes, then what the data does: which lines or bars rise, fall, cross, or are highest and lowest, by name. Never say only that trends differ. Keep technical terms the teacher uses. No markdown."}}"""

EARLIER = """
You already described the graph just before this one:
<earlier>{narration}</earlier>
If this is the same graph with something added or moved, narrate only what changed.
If it is a different graph, describe it in full.
"""

QUESTION = """A blind student paused the lecture at this visual and asked a question aloud.

What was already read from the visual: {facts}
What the teacher said around this moment: <transcript>{transcript}</transcript>
The student's question: <question>{question}</question>

Look at the image again and answer in {language}, in its own script, in 1 to 3 short spoken sentences.
If the visual does not show the answer, say so plainly. No markdown."""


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


def look(sarvam: Sarvam, frame: Image.Image, prompt: str, model: str) -> str:
    reply = sarvam.see(model, SYSTEM, prompt, frame, reasoning_effort="low", temperature=0.1)
    return (reply["choices"][0]["message"]["content"] or "").strip()


def describe(
    sarvam: Sarvam,
    frame: Image.Image,
    language: str,
    transcript: str = "",
    model: str = DEFAULT_MODEL,
    earlier: str = "",
) -> Description:
    prompt = PROMPT.format(
        transcript=transcript or "(nothing)",
        language=LANGUAGES[language],
        earlier=EARLIER.format(narration=earlier) if earlier else "",
    )
    return parse(look(sarvam, frame, prompt, model))


def answer(
    sarvam: Sarvam,
    frame: Image.Image,
    language: str,
    question: str,
    facts: list[str],
    transcript: str = "",
    model: str = DEFAULT_MODEL,
) -> str:
    prompt = QUESTION.format(
        facts="; ".join(facts), transcript=transcript, question=question, language=LANGUAGES[language]
    )
    text = look(sarvam, frame, prompt, model)
    if not text:
        raise ValueError("The model returned an empty answer")
    return text
