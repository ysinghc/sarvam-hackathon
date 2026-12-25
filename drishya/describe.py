"""One vision model reads the graph and writes the narration in the student's language."""

import json
import re
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

from PIL import Image

from .sarvam import Sarvam

DEFAULT_MODEL = "gemma4"
PANEL_WIDTH = 480  # a soft, small copy gave boxes within 2% of the picture; at 640 and 960 they were 10% off
MAX_PANELS = 9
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
{earlier}{panels}
Reply with one JSON object and nothing else:
{{"kind": "type of visual, in English",
 "facts": ["each thing you can read: title, axes, units, labels, printed values, trend. In English"],
 "narration": "3 to 5 short spoken sentences in {language}, in its own script. Say what kind of visual it is, then the axes, then what the data does: which lines or bars rise, fall, cross, or are highest and lowest, by name. Never say only that trends differ. Keep technical terms the teacher uses. No markdown."}}"""

FIND_PANELS = """Is this one figure made of several separate chart panels, each with its own axes?
Reply with one JSON object and nothing else: {"panels": [{"title": "...", "box_2d": [ymin, xmin, ymax, xmax]}]}
Coordinates go from 0 to 1000. Each box must hold the whole panel, with its axis numbers and labels.
If there is only one chart, or no chart, return an empty list."""

READ_PANEL = """This is one panel cut from a larger figure. An axis may be drawn as a thick line: it is not data.
For each line or set of bars, give its style, its approximate value at each labelled x position, and where it
rises, falls and turns. Reply in English with one JSON object and nothing else:
{"title": "...", "data": [{"style": "...", "values": {"x label": "value"}, "trend": "..."}]}"""

PANELS = """
This figure has {count} panels. Each was read on its own, close up. Trust these readings over your own view:
<readings>{readings}</readings>
In the narration, first say what kind of charts they are and that there are {count}. Give the axes once. Then give each panel one short sentence of its own that starts with its
name and follows its main line from start to end, with rounded values, saying that they are approximate, and every clear turn. The main line is the
solid one if the others are dotted or dashed. Never call an axis a flat line. End with the biggest difference
between the panels. Here the narration may be up to {limit} sentences,
in {language} and in its own script.
"""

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


def read_json(text: str) -> dict:
    """Read the JSON object from a reply, with or without a code fence around it."""
    match = re.search(r"\{.*\}", text, re.S)
    if not match:
        raise ValueError(f"The model did not return JSON: {text[:200]!r}")
    return json.loads(match.group())


def parse(text: str) -> Description:
    data = read_json(text)
    return Description(str(data["kind"]), [str(f) for f in data["facts"]], str(data["narration"]).strip())


def look(sarvam: Sarvam, frame: Image.Image, prompt: str, model: str) -> str:
    reply = sarvam.see(model, SYSTEM, prompt, frame, reasoning_effort="low", temperature=0.1)
    return (reply["choices"][0]["message"]["content"] or "").strip()


def look_for_json(sarvam: Sarvam, frame: Image.Image, prompt: str, model: str) -> dict:
    """Like `look`, with one more try, because now and then a reply is empty."""
    try:
        return read_json(look(sarvam, frame, prompt, model))
    except ValueError:
        return read_json(look(sarvam, frame, prompt, model))


def in_own_script(text: str, language: str) -> bool:
    """False when an Indian language was written mostly in English letters. A few English terms are fine."""
    letters = [c for c in text if c.isalpha()]
    return language == "en-IN" or sum(ord(c) > 0x08FF for c in letters) > 0.25 * len(letters)


def cut(frame: Image.Image, box: list[float], margin: float = 16) -> Image.Image:
    """Cut a box given in thousandths of the picture, with a little room around it."""
    top, left, bottom, right = box
    if not (0 <= top < bottom <= 1000 and 0 <= left < right <= 1000):
        raise ValueError(f"Not a box: {box}")
    x, y = frame.width / 1000, frame.height / 1000
    edges = (max(0, left - margin) * x, max(0, top - margin) * y)
    return frame.crop((*map(int, edges), int(min(1000, right + margin) * x), int(min(1000, bottom + margin) * y)))


def read_panels(sarvam: Sarvam, frame: Image.Image, model: str) -> list[dict]:
    """Read each small chart of a figure close up. Empty for a single chart.

    Read whole, a figure with four small charts was often misread. Read one by one, they were not.
    """
    whole = frame.resize((PANEL_WIDTH, round(frame.height * PANEL_WIDTH / frame.width)), Image.LANCZOS)
    try:
        boxes = [panel["box_2d"] for panel in look_for_json(sarvam, whole, FIND_PANELS, model)["panels"]]
        if not 2 <= len(boxes) <= MAX_PANELS:
            return []
        crops = [cut(frame, box) for box in boxes]
        with ThreadPoolExecutor(4) as pool:
            return list(pool.map(lambda crop: look_for_json(sarvam, crop, READ_PANEL, model), crops))
    except (ValueError, KeyError, TypeError):
        return []  # an unreadable reply: describe the figure as a whole instead


def describe(
    sarvam: Sarvam,
    frame: Image.Image,
    language: str,
    transcript: str = "",
    model: str = DEFAULT_MODEL,
    earlier: str = "",
) -> Description:
    panels = read_panels(sarvam, frame, model)
    readings = json.dumps(panels, ensure_ascii=False)
    prompt = PROMPT.format(
        transcript=transcript or "(nothing)",
        language=LANGUAGES[language],
        earlier=EARLIER.format(narration=earlier) if earlier else "",
        panels=PANELS.format(count=len(panels), readings=readings, limit=len(panels) + 3, language=LANGUAGES[language])
        if panels else "",
    )
    description = parse(look(sarvam, frame, prompt, model))
    if not in_own_script(description.narration, language):
        reminder = f"\n\nWrite the narration in the {LANGUAGES[language]} script, not in English letters."
        description = parse(look(sarvam, frame, prompt + reminder, model))
    return description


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
