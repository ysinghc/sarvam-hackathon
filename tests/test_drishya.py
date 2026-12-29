import base64
import json

import httpx
import numpy as np
import pytest
from PIL import Image

from drishya import pipeline
from drishya.audio import LONGEST, RATE, Word, pause_after, quiet_cuts, said_between
from drishya.decide import Backup, Clef, has_visual, split_sentences
from drishya.describe import (
    read_json,
    LANGUAGES,
    SCRIPTS,
    Description,
    answer,
    describe,
    in_own_script,
    parse,
    stray_letters,
)
from drishya.frames import SAMPLE_FPS, find_shots
from drishya.pipeline import VOICES, same_picture
from drishya.sarvam import Sarvam
from drishya.video import captions, font_for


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

    assert has_visual(Clef(fake(handler)), Image.new("RGB", (8, 8))) == 0.9


def replies(*texts):
    """A fake Sarvam that gives these replies in turn, and the list of prompts it was sent."""
    left, prompts = list(texts), []

    def handler(request):
        if "doc-ai" in request.url.path:
            return httpx.Response(404)  # Document AI is down, and the description is written anyway
        prompts.append(json.loads(request.content)["messages"][1]["content"][0]["text"])
        return httpx.Response(200, json={"choices": [{"message": {"content": left.pop(0)}}]})

    return fake(handler), prompts


def narration(text):
    return json.dumps({"kind": "line graph", "facts": [], "narration": text})


def test_describe_asks_in_the_chosen_language():
    sarvam, prompts = replies('{"panels": []}', narration("இது ஒரு வரைபடம்"))
    assert describe(sarvam, Image.new("RGB", (80, 80)), "ta-IN").kind == "line graph"
    assert "in Tamil" in prompts[1]


def test_describe_asks_again_when_the_script_is_wrong():
    sarvam, prompts = replies('{"panels": []}', narration("Yeh ek chart hai"), narration("यह एक चार्ट है"))
    assert describe(sarvam, Image.new("RGB", (80, 80)), "hi-IN").narration == "यह एक चार्ट है"
    assert "not in English letters" in prompts[2]


def test_panels_are_read_one_by_one():
    boxes = [{"title": t, "box_2d": b} for t, b in (("A", [0, 0, 500, 1000]), ("B", [500, 0, 1000, 1000]))]
    found, reading = json.dumps({"panels": boxes}), '{"title": "one panel", "data": []}'
    sarvam, prompts = replies(found, reading, reading, narration("Two charts."))
    describe(sarvam, Image.new("RGB", (80, 80)), "en-IN")
    assert "has 2 panels" in prompts[3] and prompts[3].count("one panel") == 2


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


class Fake:
    """A decision model that gives every question the same probability, or fails."""

    def __init__(self, name, value=None):
        self.name, self.value, self.calls = name, value, 0

    def ask(self, frame, state, questions):
        self.calls += 1
        if self.value is None:
            raise TimeoutError
        return dict.fromkeys(questions, self.value)


def test_backup_switches_once_and_stays_there():
    themis, clef = Fake("themis"), Fake("clef", 0.8)
    decider = Backup(themis, clef)
    assert [has_visual(decider, None), has_visual(decider, None)] == [0.8, 0.8]
    assert (themis.calls, clef.calls, decider.name) == (1, 2, "clef")


def test_backup_reports_a_failure_of_both():
    themis, clef = Fake("themis"), Fake("clef")
    decider = Backup(themis, clef)
    for _ in range(2):
        with pytest.raises(TimeoutError):
            has_visual(decider, None)
    assert (themis.calls, clef.calls) == (1, 2)


def test_sentences_split_in_both_scripts_but_not_inside_numbers():
    assert split_sentences("यह graph है। मान 11.3 है। It rises. Done.") == [
        "यह graph है।",
        "मान 11.3 है।",
        "It rises.",
        "Done.",
    ]


def test_same_picture_ignores_noise_but_not_a_new_curve():
    slide = np.full((360, 640, 3), 255, np.uint8)
    noisy = slide - np.random.default_rng(0).integers(0, 8, slide.shape, np.uint8)
    curve = slide.copy()
    curve[100:112, 100:500] = 0
    assert same_picture(Image.fromarray(slide), Image.fromarray(noisy))
    assert not same_picture(Image.fromarray(slide), Image.fromarray(curve))


def test_captions_follow_the_longer_clock():
    moments = [{"pause_at": 10, "narration": "एक। दो।"}, {"pause_at": 20, "narration": "Three."}]
    assert captions(moments, [4.0, 2.0], lead=1.0) == [
        (11, 13, "एक।"),
        (13, 15, "दो।"),
        (26.4, 28.4, "Three."),  # 20 + (1 + 4 + 0.4) + 1
    ]


def test_answer_sends_the_question_and_rejects_silence():
    replies = ['{"found": "bar", "answer": "600 roses"}', "", '{"answer": ""}']

    def handler(request):
        assert "How many?" in json.loads(request.content)["messages"][1]["content"][0]["text"]
        return httpx.Response(200, json={"choices": [{"message": {"content": replies.pop(0)}}]})

    ask = lambda: answer(fake(handler), Image.new("RGB", (8, 8)), "en-IN", "How many?", ["x"])
    assert ask() == "600 roses"
    with pytest.raises(ValueError):
        ask()


def test_caption_font_matches_the_script():
    assert font_for("यह एक scatter plot है") == "Noto Sans Devanagari"
    assert font_for("இது ஒரு graph") == "Noto Sans Tamil"
    assert font_for("A graph") == "Noto Sans"


def test_narrate_speaks_only_supported_sentences_and_pauses_before_the_picture_changes(monkeypatch, tmp_path):
    slides = np.zeros((12, 90, 160), np.uint8)  # 6 seconds, a new picture every 3
    slides[6:] = 255
    speech = [Word("and", i / 5, (i + 1) / 5) for i in range(30)]  # the teacher never pauses
    monkeypatch.setattr(pipeline, "transcribe", lambda *_: speech)
    monkeypatch.setattr(pipeline, "thumbnails", lambda _: slides)
    grey = lambda _, at: Image.new("RGB", (160, 90), "black" if at < 3 else "white")
    monkeypatch.setattr(pipeline, "grab", grey)
    told = iter(["Wrong. Also wrong.", "Right. Wrong."])
    monkeypatch.setattr(pipeline, "describe", lambda *_: Description("chart", [], next(told)))

    class Judge:
        name = "judge"

        def ask(self, frame, state, questions):
            return {n: 0.1 if "Wrong" in str(q) or "wrong" in str(q) else 0.9 for n, q in questions.items()}

    voice = fake(lambda request: httpx.Response(200, json={"audios": [""]}))
    moments = pipeline.narrate(voice, Judge(), "lecture.mp4", "en-IN", tmp_path)
    assert [m["narration"] for m in moments] == ["Right."]
    assert moments[0]["pause_at"] < 6


def test_letters_of_another_script_are_noticed():
    assert stray_letters("ಚೀನಾವನ್ನು 標記 ಮಾಡಲಾಗಿದೆ", "kn-IN") == "標記"
    assert not in_own_script("ಚೀನಾವನ್ನು 標記 ಮಾಡಲಾಗಿದೆ", "kn-IN")
    assert in_own_script("α बढ़ने पर GDP 3% बढ़ता है।", "hi-IN")
    assert SCRIPTS.keys() == LANGUAGES.keys() - {"en-IN"}


def test_reads_json_with_latex_in_it():
    reply = r'{"a": "\sqrt{b^2} \times \frac{1}{2} \alpha", "b": "one\ntwo \"three\" \u0915 C:\\\\x"}'
    assert read_json(reply) == {"a": r"\sqrt{b^2} \times \frac{1}{2} \alpha", "b": 'one\ntwo "three" \u0915 C:\\\\x'}
