"""The web app: play a lecture that stops at each visual, and answer spoken questions about it."""

import base64
import hashlib
import hmac
import json
import logging
import os
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.parse
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

import httpx
import imageio_ffmpeg
from dotenv import load_dotenv
from fastapi import FastAPI, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from PIL import Image, ImageOps, UnidentifiedImageError

from . import page as pages
from .catalog import lectures as ocw_lectures
from .decide import Clef, check_sentences, default_decider, has_any_visual, split_sentences
from .describe import LANGUAGES, answer, describe, stray_letters
from .explorer import _bbox
from .pipeline import THRESHOLD, VOICES, narrate
from .sarvam import Sarvam
from .symbols import sayable
from .tutor import mark, note
from .video import chime

load_dotenv()
log = logging.getLogger("drishya")

WEB = Path(__file__).parent / "web"
SAMPLES = Path(__file__).parent.parent / "samples"
WORK = Path(tempfile.mkdtemp(prefix="drishya-"))
MAX_BYTES = 200 * 1024 * 1024
MAX_SECONDS = 180
MAX_QUESTION_BYTES = 3 * 1024 * 1024
MAX_PAGE_BYTES = 4 * 1024 * 1024  # Vercel takes 4.5 MB
MAX_PAGE_PIXELS = 40_000_000
KEEP_SECONDS = 2 * 60 * 60
# Vercel has no ffmpeg of its own, so there we use the one that comes with imageio-ffmpeg.
FFMPEG = shutil.which("ffmpeg") or imageio_ffmpeg.get_ffmpeg_exe()
# Vercel takes small requests only and keeps no files between them, so new videos need another host.
UPLOADS = not os.environ.get("VERCEL")
# The public site spends one team's credits, so each day has a ceiling.
DAILY = {
    "lectures": int(os.environ.get("DRISHYA_LECTURES_PER_DAY", 40)),
    "questions": int(os.environ.get("DRISHYA_QUESTIONS_PER_DAY", 400)),
    "pages": int(os.environ.get("DRISHYA_PAGES_PER_DAY", 100)),
    "explanations": int(os.environ.get("DRISHYA_EXPLANATIONS_PER_DAY", 1000)),
    "frames": int(os.environ.get("DRISHYA_FRAMES_PER_DAY", 600)),
    "calls": int(os.environ.get("DRISHYA_CALLS_PER_DAY", 20)),
    "explorers": int(os.environ.get("DRISHYA_EXPLORERS_PER_DAY", 40)),
}
# The Voice Agent for calls about a page, as organisation/workspace/app. Without it there is no call button.
AGENT = tuple(filter(None, os.environ.get("DRISHYA_AGENT", "").split("/")))
AGENT_URL = "https://apps.sarvam.ai/api/app-runtime/orgs/{}/workspaces/{}/apps/{}/url"
UNHEARD = "I could not hear anything. Please try again."
SHARE = 5  # one visitor may use a fifth of each
CREDIT_LIMIT = int(os.environ.get("SARVAM_CREDIT_LIMIT", "100"))  # a day, for everyone together
CREDIT_COST = {
    "questions": 3,
    "practice": 3,
    "notes": 1,
    "pages": 4,
    "parts": 2,
    "page_questions": 3,
    "speech": 1,
    "frames": 1,
    "frame_descriptions": 4,
    "calls": 1,
    "explorers": 4,
}
# Where the big sound and video files of the lecture library are, for a host with a small upload limit.
LIBRARY = os.environ.get("DRISHYA_LIBRARY", "").rstrip("/")
LIMIT_MESSAGE = "API usage limit set for abuse protection has been reached. Please try again later."
credits = Counter()  # by day
credits_lock = threading.Lock()


def today() -> str:
    return time.strftime("%Y-%m-%d")


def credit_status() -> dict:
    with credits_lock:
        used = credits[today()]
    return {"limit": CREDIT_LIMIT, "used": used, "remaining": max(0, CREDIT_LIMIT - used)}


def reserve_credits(cost: int) -> None:
    with credits_lock:
        if credits[today()] + cost > CREDIT_LIMIT:
            raise HTTPException(402, LIMIT_MESSAGE)
        credits[today()] += cost


def refund_credits(cost: int) -> None:
    with credits_lock:
        credits[today()] = max(0, credits[today()] - cost)


@dataclass
class Lecture:
    id: str
    folder: Path
    language: str
    title: str
    status: str = "working"  # working, ready, failed
    step: str = "Preparing the video"
    moments: list[dict] = field(default_factory=list)
    credit: str = ""
    made: float = field(default_factory=time.time)
    shared_video: Path | None = None  # the samples play one file in many languages
    dubbed: bool = False

    @property
    def video(self) -> Path:
        return self.shared_video or self.folder / "lecture.mp4"

    def public(self) -> dict:
        shown = ("pause_at", "kind", "narration")
        return {
            "id": self.id,
            "title": self.title,
            "language": self.language,
            "status": self.status,
            "step": self.step,
            "credit": self.credit,
            "moments": [
                {
                    **{key: moment[key] for key in shown},
                    "teacher": moment.get("teacher", {}).get("text"),
                    "practice": moment.get("practice", {}).get("question"),
                }
                for moment in self.moments
            ],
        }


class BodyLimit:
    """Stop reading a request that is too large. FastAPI saves the whole body before an endpoint can check it."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        path = scope.get("path", "")
        recording = "/moments/" in path or path.endswith("/listen")
        of_page = "/pages" in path or path.startswith("/api/explorers")
        limit = (MAX_QUESTION_BYTES if recording else MAX_PAGE_BYTES if of_page else MAX_BYTES) + 10_000
        seen = 0

        async def counted():
            nonlocal seen
            message = await receive()
            seen += len(message.get("body", b""))
            if seen > limit:
                advice = "This video is over 200 MB. Please send a shorter clip."
                advice = "Please keep it under 25 seconds." if recording else advice
                raise HTTPException(413, "This picture is too large. Please send a smaller one." if of_page else advice)
            return message

        await self.app(scope, counted, send)


app = FastAPI(title="Drishya", docs_url=None, redoc_url=None)
app.add_middleware(BodyLimit)
lectures: dict[str, Lecture] = {}
workers = ThreadPoolExecutor(2)
used = Counter()
lock = threading.Lock()
(WORK / "chime.wav").write_bytes(chime())

about = json.loads((SAMPLES / "samples.json").read_text())
for sample in about["lectures"]:
    folder = SAMPLES / sample["id"]
    lectures[sample["id"]] = Lecture(
        sample["id"],
        folder,
        sample["language"],
        sample.get("title", about["title"]),
        "ready",
        "",
        json.loads((folder / "moments.json").read_text()),
        about["credit"],
        shared_video=SAMPLES / sample["video"],
        dubbed=sample.get("dubbed", False),
    )
samples = list(lectures)
page_list = SAMPLES / "pages" / "pages.json"
page_samples = json.loads(page_list.read_text()) if page_list.exists() else []


def visitor(request: Request) -> str:
    """The address the host's proxy saw. A visitor can invent the entries before the last one."""
    forwarded = request.headers.get("x-forwarded-for", "")
    return forwarded.split(",")[-1].strip() or (request.client.host if request.client else "")


def spend(kind: str, who: str) -> list[tuple]:
    """Count one use for today, for everyone and for this visitor. Returns the counts, so they can be given back."""
    day = today()
    everyone, one = (day, kind), (day, kind, who)
    with lock:
        if used[everyone] >= DAILY[kind]:
            raise HTTPException(429, f"Today's limit for new {kind} is used up. The samples still work.")
        if used[one] >= max(1, DAILY[kind] // SHARE):
            raise HTTPException(429, f"That is today's limit of {kind} for one person. The samples still work.")
        used.update([everyone, one])
    return [everyone, one]


def find(lecture_id: str) -> Lecture:
    if lecture_id not in lectures:
        raise HTTPException(404, "This lecture is not here any more. Uploads are deleted after two hours.")
    return lectures[lecture_id]


def forget_old() -> None:
    for lecture in list(lectures.values()):
        if lecture.id not in samples and time.time() - lecture.made > KEEP_SECONDS:
            lectures.pop(lecture.id, None)
            shutil.rmtree(lecture.folder, ignore_errors=True)


def keep_clean() -> None:
    while True:
        time.sleep(60)
        try:
            forget_old()
        except Exception:
            log.exception("Cleaning up failed")


threading.Thread(target=keep_clean, daemon=True).start()


def work(lecture: Lecture, upload: Path, spent: list[tuple]) -> None:
    def step(text: str) -> None:
        lecture.step = text

    video = lecture.video
    try:
        command = [
            "ffmpeg", "-nostdin", "-v", "error", "-i", str(upload), "-t", str(MAX_SECONDS),
            "-map", "0:v:0", "-map", "0:a:0", "-vf", "scale=-2:'min(720,ih)'", "-c:v", "libx264",
            "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", "-y", str(video),
        ]  # fmt: skip
        if subprocess.run(command, capture_output=True, timeout=300).returncode:
            lecture.status, lecture.step = "failed", "This file could not be read as a video with sound."
            shutil.rmtree(lecture.folder, ignore_errors=True)
            with lock:
                used.subtract(spent)  # it cost nothing
            return
        upload.unlink()
        sarvam = Sarvam()
        lecture.moments = narrate(
            sarvam, default_decider(sarvam), video, lecture.language, lecture.folder, progress=step
        )
        lecture.status, lecture.step = "ready", ""
    except Exception:
        log.exception("Lecture %s failed", lecture.id)
        lecture.status, lecture.step = "failed", "Something went wrong while describing this video. Please try again."


@app.get("/api/start")
def start() -> dict:
    return {
        "languages": LANGUAGES,
        "samples": [
            {"id": s, "title": lectures[s].title, "language": lectures[s].language, "dubbed": lectures[s].dubbed}
            for s in samples
        ],
        "lectures": ocw_lectures(),
        "max_seconds": MAX_SECONDS,
        "uploads": UPLOADS,
        "pages": page_samples,
        "agent": dict(zip(("org_id", "workspace_id", "app_id"), AGENT)) if len(AGENT) == 3 else None,
        "credits": credit_status(),
        "explorer": os.environ.get("DRISHYA_EXPLORER", "1") != "0",
        "tableExplorer": os.environ.get("DRISHYA_EXPLORER", "1") != "0",
    }


@app.get("/api/credits")
def get_credits() -> dict:
    return credit_status()


@app.post("/api/lectures")
def add_lecture(request: Request, video: UploadFile, language: str = Form()) -> dict:
    if not UPLOADS:
        raise HTTPException(403, "This site plays the samples only. Run Drishya yourself to use your own video.")
    if language not in LANGUAGES:
        raise HTTPException(422, "Choose one of the listed languages.")
    spent = spend("lectures", visitor(request))
    lecture = Lecture(uuid.uuid4().hex, WORK / uuid.uuid4().hex, language, Path(video.filename or "Your video").stem)
    lecture.folder.mkdir()
    upload = lecture.folder / "upload"
    with upload.open("wb") as out:
        shutil.copyfileobj(video.file, out)
    lectures[lecture.id] = lecture
    workers.submit(work, lecture, upload, spent)
    return lecture.public()


@app.get("/api/lectures/{lecture_id}")
def get_lecture(lecture_id: str) -> dict:
    return find(lecture_id).public()


def stored(file: Path, media_type: str | None = None) -> Response:
    """A file from here, or from the library's storage when this copy was deployed without it."""
    if LIBRARY and not file.exists() and file.is_relative_to(SAMPLES):
        return RedirectResponse(f"{LIBRARY}/samples/{file.relative_to(SAMPLES).as_posix()}")
    return FileResponse(file, media_type=media_type)


@app.get("/api/lectures/{lecture_id}/video")
def get_video(lecture_id: str) -> Response:
    return stored(find(lecture_id).video, "video/mp4")


def find_moment(lecture_id: str, index: int) -> tuple[Lecture, dict]:
    lecture = find(lecture_id)
    if not 0 <= index < len(lecture.moments):
        raise HTTPException(404, "There is no such visual.")
    return lecture, lecture.moments[index]


@app.get("/api/lectures/{lecture_id}/moments/{index}/audio")
def get_narration(lecture_id: str, index: int) -> Response:
    lecture, moment = find_moment(lecture_id, index)
    return stored(lecture.folder / moment["audio"])


@app.get("/api/lectures/{lecture_id}/moments/{index}/audio/{part}")
def get_extra(lecture_id: str, index: int, part: str) -> Response:
    lecture, moment = find_moment(lecture_id, index)
    if part not in ("teacher", "practice") or part not in moment:
        raise HTTPException(404, "There is no such sound.")
    return stored(lecture.folder / moment[part]["audio"])


@app.get("/api/chime")
def get_chime() -> FileResponse:
    return FileResponse(WORK / "chime.wav", media_type="audio/wav")


def recorded(request: Request, audio: UploadFile) -> bytes:
    """The student's recording as WAV, counted against the day's limit."""
    convert = [FFMPEG, "-nostdin", "-v", "error", "-i", "-", "-t", "28", "-ac", "1", "-ar", "16000", "-f", "wav", "-"]
    done = subprocess.run(convert, input=audio.file.read(), capture_output=True, timeout=30)
    if done.returncode or len(done.stdout) < 8000:
        raise HTTPException(422, UNHEARD)
    spend("questions", visitor(request))
    return done.stdout


def heard(sarvam: Sarvam, wav: bytes) -> str:
    text = sarvam.transcribe(wav)["transcript"].strip()
    if not text:
        raise HTTPException(422, UNHEARD)
    return text


def speak_answer(sarvam: Sarvam, text: str, language: str) -> str:
    """The spoken answer as a data address, so nothing has to be kept for a second request."""
    return "data:audio/wav;base64," + base64.b64encode(sarvam.speak(text, language, VOICES[language])).decode()


@app.post("/api/lectures/{lecture_id}/moments/{index}/questions")
def ask(request: Request, lecture_id: str, index: int, audio: UploadFile) -> dict:
    lecture, moment = find_moment(lecture_id, index)
    cost = CREDIT_COST["questions"]
    reserve_credits(cost)
    try:
        wav, sarvam = recorded(request, audio), Sarvam()
        question = heard(sarvam, wav)
        frame = Image.open(lecture.folder / moment["frame"])
        text = answer(
            sarvam,
            frame,
            lecture.language,
            question,
            moment["facts"],
            moment["said"],
            readings=moment.get("readings"),
        )
        return {"question": question, "answer": text, "audio": speak_answer(sarvam, text, lecture.language)}
    except Exception:
        refund_credits(cost)
        raise


@app.post("/api/lectures/{lecture_id}/moments/{index}/practice")
def mark_practice(request: Request, lecture_id: str, index: int, audio: UploadFile) -> dict:
    lecture, moment = find_moment(lecture_id, index)
    if "practice" not in moment:
        raise HTTPException(404, "There is no practice question for this visual.")
    cost = CREDIT_COST["practice"]
    reserve_credits(cost)
    try:
        wav, sarvam = recorded(request, audio), Sarvam()
        said = heard(sarvam, wav)
        asked = {key: moment["practice"][key] for key in ("question", "answer")}
        marked = mark(sarvam, moment["narration"], asked, said, lecture.language)
        return {"said": said, **marked, "audio": speak_answer(sarvam, marked["reply"], lecture.language)}
    except Exception:
        refund_credits(cost)
        raise


@app.post("/api/lectures/{lecture_id}/moments/{index}/notes")
def write_note(request: Request, lecture_id: str, index: int, audio: UploadFile) -> dict:
    """Clean up a spoken note. It goes back to the student's browser and is not kept here."""
    _, moment = find_moment(lecture_id, index)
    cost = CREDIT_COST["notes"]
    reserve_credits(cost)
    try:
        wav = recorded(request, audio)
        text = note(Sarvam(), wav, moment)
        if not text:
            raise HTTPException(422, UNHEARD)
        return {"note": text}
    except Exception:
        refund_credits(cost)
        raise


def seal(language: str, text: str) -> str:
    """Proof that a text came from this server, so that nobody can have other text spoken on the team's credits."""
    key = os.environ.get("SARVAM_API_KEY", "").encode()
    return hmac.new(key, f"{language}\n{text}".encode(), hashlib.sha256).hexdigest()[:24]


def spoken(text: str, language: str) -> list[dict]:
    """Each sentence as it is shown, with the address of its sound."""
    found = []
    for piece in pages.pieces(text):
        say = sayable(piece)
        address = urllib.parse.urlencode({"language": language, "text": say, "seal": seal(language, say)})
        found.append({"text": piece, "audio": f"/api/speech?{address}"})
    return found


def picture_of(upload: UploadFile) -> Image.Image:
    try:
        image = Image.open(upload.file)
        if image.width * image.height > MAX_PAGE_PIXELS:
            raise HTTPException(413, "This picture is too large. Please send a smaller one.")
        return ImageOps.exif_transpose(image).convert("RGB")
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError):
        raise HTTPException(422, "This file is not a picture that can be read.") from None


@app.get("/api/speech")
def speech(language: str, text: str, seal_: str = Query(alias="seal")) -> Response:
    """One sentence as sound. The address holds everything, so browsers and the CDN can keep it."""
    if language not in LANGUAGES or not hmac.compare_digest(seal_, seal(language, text)):
        raise HTTPException(403, "This sound was not made by Drishya.")
    cost = CREDIT_COST["speech"]
    reserve_credits(cost)
    try:
        sound = Sarvam().speak(text, language, VOICES[language], "mp3")
    except Exception:
        refund_credits(cost)
        raise
    keep = "public, max-age=86400, s-maxage=604800, immutable"
    return Response(sound, media_type="audio/mpeg", headers={"cache-control": keep})


@app.post("/api/pages")
def read_a_page(request: Request, image: UploadFile, language: str = Form("")) -> dict:
    """Read a page. Without a language, it is spoken in the one it is printed in."""
    if language and language not in LANGUAGES:
        raise HTTPException(422, "Choose one of the listed languages.")
    picture = picture_of(image)
    spend("pages", visitor(request))
    cost = CREDIT_COST["pages"]
    reserve_credits(cost)
    try:
        try:
            parts, printed = pages.read(Sarvam(), picture)
        except pages.BadPhoto as problem:
            raise HTTPException(422, str(problem)) from None
        language = language or printed
        text = pages.page_text(parts)
        if language != printed:
            text = pages.with_terms(Sarvam(), text, printed, language)
        ready = {"heading", "text", "formula"} if language == printed else {"formula"}
        return {
            "printed": printed,
            "language": language,
            "text": text,
            "parts": [
                {"kind": p.kind, "text": p.text, "box": p.box}
                | ({"pieces": spoken(p.spoken, language)} if p.kind in ready else {})
                for p in parts
            ],
        }
    except Exception:
        refund_credits(cost)
        raise


@app.post("/api/pages/parts")
def explain_part(
    request: Request,
    kind: str = Form(),
    text: str = Form("", max_length=20_000),
    page: str = Form("", max_length=20_000),
    language: str = Form(),
    image: UploadFile | None = None,
) -> dict:
    """Put one table, picture or paragraph into words. `image` is the picture, cut out of the page."""
    if language not in LANGUAGES:
        raise HTTPException(422, "Choose one of the listed languages.")
    spend("explanations", visitor(request))
    cost = CREDIT_COST["parts"]
    reserve_credits(cost)
    try:
        sarvam, part = Sarvam(), pages.Part(kind, text, [0, 0, 1, 1])
        try:
            pages.explain(sarvam, Clef(sarvam), part, page, language, picture_of(image) if image else None)
        except pages.Unsure:
            return {"pieces": [], "checked": []}
        return {"pieces": spoken(part.spoken, language), "checked": part.checked}
    except Exception:
        refund_credits(cost)
        raise


@app.post("/api/pages/questions")
def ask_page(
    request: Request,
    audio: UploadFile,
    image: UploadFile,
    language: str = Form(),
    page: str = Form("", max_length=20_000),
    part: str = Form("", max_length=20_000),
    before: str = Form("[]", max_length=8_000),
    boxes: str = Form("[]", max_length=1_000),
) -> dict:
    """Answer a spoken question about a page. `boxes` are the places of up to four pictures on it."""
    if language not in LANGUAGES:
        raise HTTPException(422, "Choose one of the listed languages.")
    picture = picture_of(image)
    try:
        earlier = [str(line) for line in json.loads(before)]
    except (ValueError, TypeError):
        raise HTTPException(422, "The earlier questions could not be read.") from None
    try:
        places = [place for box in json.loads(boxes) if (place := _bbox(box))][:4]
    except (ValueError, TypeError):
        raise HTTPException(422, "The places of the pictures could not be read.") from None
    cost = CREDIT_COST["page_questions"]
    reserve_credits(cost)
    try:
        wav, sarvam = recorded(request, audio), Sarvam()
        question = heard(sarvam, wav)
        text = pages.answer(sarvam, picture, places, page, part, earlier, question, language)
        return {"question": question, "answer": text, "pieces": spoken(text, language)}
    except Exception:
        refund_credits(cost)
        raise


@app.post("/api/pages/frames")
def explain_frame(
    request: Request,
    image: UploadFile,
    language: str = Form(),
    said: str = Form("", max_length=4_000),
    earlier: str = Form("", max_length=4_000),
) -> dict:
    """Describe what a linked lecture shows at this moment, if there is a visual to explain.

    The student's own browser plays the lecture and sends a picture when a new one holds still. Nothing is downloaded
    or kept here. The address starts with /api/pages because the site sends those to this server.
    """
    if language not in LANGUAGES:
        raise HTTPException(422, "Choose one of the listed languages.")
    frame = picture_of(image)
    spend("frames", visitor(request))
    look, tell = CREDIT_COST["frames"], CREDIT_COST["frame_descriptions"]
    reserve_credits(look + tell)
    try:
        sarvam = Sarvam()
        decider = Clef(sarvam)
        if has_any_visual(decider, frame) < THRESHOLD:
            refund_credits(tell)
            return {"visual": False}
    except Exception:
        refund_credits(look + tell)
        raise
    try:
        found = describe(sarvam, frame, language, said, earlier=earlier)
        sentences = split_sentences(found.narration)
        scores = check_sentences(decider, frame, sentences) if sentences else []
        kept = [s for s, score in zip(sentences, scores) if score >= THRESHOLD and not stray_letters(s, language)]
        return {
            "visual": True,
            "kind": found.kind,
            "facts": found.facts,
            "readings": found.readings,
            "pieces": spoken(" ".join(kept), language) if kept else [],
        }
    except Exception:
        refund_credits(tell)
        raise


@app.post("/api/pages/frames/questions")
def ask_frame(
    request: Request,
    audio: UploadFile,
    image: UploadFile,
    language: str = Form(),
    facts: str = Form("[]", max_length=20_000),
    readings: str = Form("[]", max_length=20_000),
    said: str = Form("", max_length=4_000),
) -> dict:
    """Answer a spoken question about a visual from a linked lecture."""
    if language not in LANGUAGES:
        raise HTTPException(422, "Choose one of the listed languages.")
    frame = picture_of(image)
    try:
        known, close = [str(one) for one in json.loads(facts)], list(json.loads(readings))
    except (ValueError, TypeError):
        raise HTTPException(422, "What was read from the picture could not be used.") from None
    cost = CREDIT_COST["questions"]
    reserve_credits(cost)
    try:
        wav, sarvam = recorded(request, audio), Sarvam()
        question = heard(sarvam, wav)
        text = answer(sarvam, frame, language, question, known, said, readings=close)
        return {"question": question, "answer": text, "pieces": spoken(text, language)}
    except Exception:
        refund_credits(cost)
        raise


@app.get("/api/talk/orgs/{org}/workspaces/{workspace}/apps/{agent}/url")
def start_a_call(request: Request, org: str, workspace: str, agent: str) -> dict:
    """A single-use address for one call with our Voice Agent, so that its key stays on the server."""
    if len(AGENT) != 3 or (org, workspace, agent) != AGENT:
        raise HTTPException(404, "There is no such agent here.")
    cost = CREDIT_COST["calls"]
    reserve_credits(cost)
    spent = None
    try:
        spent = spend("calls", visitor(request))
        reply = httpx.get(
            AGENT_URL.format(*AGENT),
            params={"interaction_type": "call"},
            headers={"X-API-Key": os.environ.get("SARVAM_AGENT_KEY", "")},
            timeout=20,
        )
        reply.raise_for_status()
        return reply.json()
    except HTTPException:
        if spent:
            with lock:
                used.subtract(spent)
        refund_credits(cost)
        raise
    except (httpx.HTTPError, ValueError) as problem:
        refund_credits(cost)
        if spent:
            with lock:
                used.subtract(spent)
        log.exception("A call could not start")
        if isinstance(problem, httpx.HTTPStatusError) and problem.response.status_code == 429:
            raise HTTPException(429, "All the lines are busy.") from None
        raise HTTPException(502, "The call could not start. Please try again.") from None


from .explorer_api import register as register_explorer

register_explorer(app, picture_of, spend, reserve_credits, refund_credits, CREDIT_COST, recorded, heard)

app.mount("/samples/pages", StaticFiles(directory=SAMPLES / "pages", check_dir=False), name="pages")
app.mount("/demo", StaticFiles(directory=SAMPLES.parent / "demo", check_dir=False), name="demo")
app.mount("/", StaticFiles(directory=WEB, html=True, check_dir=False), name="web")


def main() -> None:
    import uvicorn

    uvicorn.run(app, host=os.environ.get("HOST", "127.0.0.1"), port=int(os.environ.get("PORT", 8000)))


if __name__ == "__main__":
    main()
