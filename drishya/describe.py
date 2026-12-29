"""One vision model reads the visual and writes the narration in the student's language."""

import json
import logging
import re
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field

import httpx
from PIL import Image

from .sarvam import Sarvam

log = logging.getLogger("drishya")

DEFAULT_MODEL = "gemma4"
PANEL_WIDTH = 480  # a soft, small copy gave boxes within 2% of the picture; at 640 and 960 they were 10% off
MAX_PANELS = 9
LONGEST_PAGE = 4000  # characters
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
SCRIPTS = {
    "bn-IN": (0x0980, 0x09FF),
    "gu-IN": (0x0A80, 0x0AFF),
    "hi-IN": (0x0900, 0x097F),
    "kn-IN": (0x0C80, 0x0CFF),
    "ml-IN": (0x0D00, 0x0D7F),
    "mr-IN": (0x0900, 0x097F),
    "od-IN": (0x0B00, 0x0B7F),
    "pa-IN": (0x0A00, 0x0A7F),
    "ta-IN": (0x0B80, 0x0BFF),
    "te-IN": (0x0C00, 0x0C7F),
}

SYSTEM = """You describe visuals in lecture videos for blind students. The video is paused while you speak.
Only say what is visible in the image. Never guess a value: if a number is not printed or cannot be read
from the axis, describe the shape or trend instead. Before you say "all" or "the others", check every value.
Do not repeat what the teacher already explained."""

PROMPT = """What the teacher said around this moment:
<transcript>{transcript}</transcript>
{earlier}{page}{panels}
Reply with one JSON object and nothing else:
{{"kind": "type of visual, in English",
 "facts": ["each thing you can read: title, axes, units, labels, printed values, trend. In English"],
 "narration": "{limit} short spoken sentences in {language}, in its own script. Say what kind of visual it is. For a graph or chart, give the axes and where each starts and ends if that is printed, then what the data does: which lines or bars rise, fall, cross, or are highest and lowest, by name. Never say only that trends differ. For anything else, such as a diagram, map, photo, drawing or painting, say what its main parts are, where each one is, and how they connect or what is happening. For a formula, worked problem or code, read it out in order, in words, never as LaTeX. Keep technical terms the teacher uses. No markdown."}}"""

FIND_PANELS = """Is this one figure made of several separate chart panels, each with its own axes?
Reply with one JSON object and nothing else: {"panels": [{"title": "...", "box_2d": [ymin, xmin, ymax, xmax]}]}
Coordinates go from 0 to 1000. Each box must hold the whole panel, with its axis numbers and labels.
If there is only one chart, or no chart, return an empty list."""

READ_PANEL = """This is one panel cut from a larger figure. An axis may be drawn as a thick line: it is not data.
For each line or set of bars, give its style, its approximate value at each labelled x position, and where it
rises, falls and turns. Reply in English with one JSON object and nothing else:
{"title": "...", "data": [{"style": "...", "values": {"x label": "value"}, "trend": "..."}]}"""

PAGE = """
A document reader also looked at this picture:
<reader>{text}</reader>
Use it for the exact printed words and for where each axis starts and ends. It can be wrong about shapes and
trends: judge those from the image yourself.
"""

PANELS = """
This figure has {count} panels. Each was read on its own, close up. Trust these readings over your own view:
<readings>{readings}</readings>
In the narration, first say what kind of charts they are and that there are {count}. Give the axes once. Then give each panel one short sentence of its own that starts with its
name and follows its main line from start to end, with rounded values, saying that they are approximate, and every clear turn. The main line is the
solid one if the others are dotted or dashed. Never call an axis a flat line. End with the biggest difference
between the panels. Write it in {language}, in its own script.
"""

EARLIER = """
You already described the visual just before this one:
<earlier>{narration}</earlier>
If this is the same visual with something added or moved, narrate only what changed.
If it is a different visual, describe it in full.
"""

QUESTION = """A blind student paused the lecture at this visual and asked a question aloud.

What was already read from the visual: {facts}
Close-up readings of each panel, if it has several. Trust these for values: {readings}
What the teacher said around this moment: <transcript>{transcript}</transcript>
The student's question: <question>{question}</question>

The question was written down by speech recognition, so a name can be spelled by sound or in another script.
First find the exact label, part, point, line or bar that the student means. Then judge it from the image, not from memory.
Answer in {language}, in its own script, in 1 to 3 short spoken sentences. Give a value if you have one, not a range.
If the visual does not show the answer, say so plainly. No markdown.
Reply with one JSON object and nothing else:
{{"found": "the label as printed, and where it is", "compare": "what it is compared with, if anything, and where that is at the same place on the x-axis", "answer": "..."}}"""


@dataclass
class Description:
    kind: str
    facts: list[str]
    narration: str
    readings: list[dict] = field(default_factory=list)  # one for each panel, if there are several


def read_json(text: str) -> dict:
    """Read the JSON object from a reply, with or without a code fence around it."""
    match = re.search(r"\{.*\}", text, re.S)
    if not match:
        raise ValueError(f"The model did not return JSON: {text[:200]!r}")
    # A formula can bring LaTeX such as \sqrt or \frac. Its backslash is not a JSON escape, so double it.
    fixed = re.sub(
        r'\\(?:(["\\/n]|[bfrt](?![A-Za-z])|u[0-9a-fA-F]{4})|)', lambda m: m[0] if m[1] else r"\\", match.group()
    )
    return json.loads(fixed)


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


def stray_letters(text: str, language: str) -> str:
    """Letters from a script that is neither English, Greek (for formulas) nor the language's own."""
    first, last = SCRIPTS.get(language, (0, 0))
    return "".join(c for c in text if c.isalpha() and ord(c) > 0x03FF and not first <= ord(c) <= last)


def in_own_script(text: str, language: str) -> bool:
    """False when an Indian language was written mostly in English letters, or has letters of another script.

    A few English terms are fine.
    """
    if stray_letters(text, language):
        return False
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


def read_page(sarvam: Sarvam, frame: Image.Image) -> str:
    """The printed words, from Document AI. Empty if it fails: the description can be written without them."""
    try:
        return sarvam.read_page(frame)[:LONGEST_PAGE]
    except (RuntimeError, httpx.HTTPError, KeyError) as error:
        log.warning("Document AI could not read a frame: %s", str(error)[:200])
        return ""


def describe(
    sarvam: Sarvam,
    frame: Image.Image,
    language: str,
    transcript: str = "",
    model: str = DEFAULT_MODEL,
    earlier: str = "",
) -> Description:
    frame.load()  # Pillow reads files late, and two threads must not do that at once
    with ThreadPoolExecutor(1) as pool:
        reading = pool.submit(read_page, sarvam, frame)
        panels = read_panels(sarvam, frame, model)
        page = reading.result()
    readings = json.dumps(panels, ensure_ascii=False)
    prompt = PROMPT.format(
        transcript=transcript or "(nothing)",
        language=LANGUAGES[language],
        limit=f"up to {len(panels) + 3}" if panels else "3 to 5",
        earlier=EARLIER.format(narration=earlier) if earlier else "",
        page=PAGE.format(text=page) if page else "",
        panels=PANELS.format(count=len(panels), readings=readings, language=LANGUAGES[language])
        if panels else "",
    )
    description = parse(look(sarvam, frame, prompt, model))
    if not in_own_script(description.narration, language):
        reminder = f"\n\nWrite the narration in the {LANGUAGES[language]} script, not in English letters."
        description = parse(look(sarvam, frame, prompt + reminder, model))
    description.readings = panels
    return description


def answer(
    sarvam: Sarvam,
    frame: Image.Image,
    language: str,
    question: str,
    facts: list[str],
    transcript: str = "",
    model: str = DEFAULT_MODEL,
    readings: list[dict] | None = None,
) -> str:
    prompt = QUESTION.format(
        facts="; ".join(facts),
        readings=json.dumps(readings, ensure_ascii=False) if readings else "(none)",
        transcript=transcript,
        question=question,
        language=LANGUAGES[language],
    )
    text = str(look_for_json(sarvam, frame, prompt, model).get("answer") or "").strip()
    if not text:
        raise ValueError("The model returned an empty answer")
    return text
