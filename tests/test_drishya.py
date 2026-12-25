import base64
import json

import httpx
import numpy as np
import pytest
from PIL import Image

from drishya.audio import LONGEST, RATE, Word, pause_after, quiet_cuts, said_between
from drishya.decide import ClefGate
from drishya.describe import LANGUAGES, describe, parse
from drishya.frames import SAMPLE_FPS, find_shots
from drishya.pipeline import VOICES
from drishya.sarvam import Sarvam


def fake(handler) -> Sarvam:
    return Sarvam("test-key", transport=httpx.MockTransport(handler))


def still(level: int, seconds: float) -> np.ndarray:
    return np.full((int(seconds * SAMPLE_FPS), 90, 160), level, np.uint8)


def test_shots_split_when_the_picture_changes_and_skip_short_ones():
    frames = np.concatenate([still(20, 5), still(120, 1), still(220, 4)])
    assert [(s.start, s.end) for s in find_shots(frames)] == [(0, 5), (6, 10)]


def test_a_slowly_drawn_graph_counts_as_a_change():
    frames = still(255, 20).copy()
    for i in range(len(frames)):
        frames[i, :, : i * 3] = 0  # under 2% new pixels per frame
    assert len(find_shots(frames, hold=0)) > 5


def test_long_audio_is_cut_in_the_quiet_part():
    samples = np.full(60 * RATE, 5000, np.int16)
    samples[22 * RATE : 23 * RATE] = 0
    cuts = quiet_cuts(samples)
    assert 22 * RATE <= cuts[1] <= 23 * RATE
    assert cuts[0] == 0 and cuts[-1] == len(samples)
    assert all(b - a <= LONGEST * RATE for a, b in zip(cuts, cuts[1:]))


def test_pause_waits_for_the_teacher():
    words = [Word("look", 0, 0.5), Word("here", 0.6, 1.0), Word("now", 2.0, 2.4)]
    assert 1.0 < pause_after(words, 0.2, limit=9) < 2.0
    assert pause_after(words, 2.1, limit=9) == 9
    assert said_between(words, 0.55, 1.5) == "here"


def test_parse_reads_fenced_json_and_rejects_prose():
    reply = '```json\n{"kind": "bar chart", "facts": ["x"], "narration": " नमस्ते "}\n```'
    assert parse(reply).narration == "नमस्ते"
    with pytest.raises(ValueError):
        parse("Sorry, I cannot see the image.")


def test_clef_gets_the_image_and_a_yes_no_question():
    def handler(request):
        body = json.loads(request.content)
        assert request.url.path == "/v2/systemone" and body["model"] == "clef"
        assert body["images"][0].startswith("data:image/jpeg;base64,")
        assert body["questions"]["visual"]["type"] == "noul"
        return httpx.Response(200, json={"answers": {"visual": {"type": "noul", "noul": 0.9}}})

    assert ClefGate(fake(handler)).probability(Image.new("RGB", (8, 8))) == 0.9


def test_describe_asks_in_the_chosen_language():
    def handler(request):
        body = json.loads(request.content)
        assert "in Tamil" in body["messages"][1]["content"][0]["text"]
        content = json.dumps({"kind": "line graph", "facts": [], "narration": "ok"})
        return httpx.Response(200, json={"choices": [{"message": {"content": content}}]})

    assert describe(fake(handler), Image.new("RGB", (8, 8)), "ta-IN").kind == "line graph"


def test_speech_is_decoded_and_busy_replies_are_retried():
    replies = [
        httpx.Response(429, headers={"retry-after": "0"}),
        httpx.Response(200, json={"audios": [base64.b64encode(b"RIFF").decode()]}),
    ]
    assert fake(lambda request: replies.pop(0)).speak("hi", "en-IN", "x") == b"RIFF"


def test_errors_show_what_sarvam_said():
    with pytest.raises(RuntimeError, match="no credits"):
        fake(lambda request: httpx.Response(402, text="no credits")).speak("hi", "en-IN", "x")


def test_every_language_has_a_voice():
    assert VOICES.keys() == LANGUAGES.keys()
