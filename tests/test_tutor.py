import httpx
import pytest
from PIL import Image

from drishya import pipeline, tutor
from drishya.sarvam import Sarvam

GOOD = '{"question": "कौन सी रेखा बढ़ी?", "answer": "AO"}'


class Thinks:
    def __init__(self, *replies):
        self.replies = list(replies)

    def think(self, prompt, quick=False):
        return self.replies.pop(0)


def test_practice_tries_again_after_a_bad_reply():
    assert tutor.practice(Thinks("Sorry", GOOD), "AO बढ़ी।", "hi-IN")["answer"] == "AO"
    assert tutor.practice(Thinks('{"question": "Which rose?", "answer": "AO"}', GOOD), "x", "hi-IN")["answer"] == "AO"
    with pytest.raises(ValueError):
        tutor.practice(Thinks("", ""), "x", "hi-IN")


def test_only_a_clear_yes_is_marked_right():
    asked = {"question": "?", "answer": "AO"}
    for value, right in (("true", True), ("false", False), ('"no"', False)):
        reply = tutor.mark(Thinks(f'{{"correct": {value}, "reply": "ठीक है।"}}'), "x", asked, "AO", "hi-IN")
        assert reply["correct"] is right


def test_teacher_words_end_with_a_whole_sentence():
    assert tutor.whole_sentences("One. Two is 2.5 long. Three", 24) == "One. Two is 2.5 long."
    assert tutor.whole_sentences("short", 24) == "short"
    assert tutor.teacher_words(None, "पहले से हिंदी", "hi-IN", "hi-IN") == ""


def test_a_failed_extra_does_not_stop_the_lecture(tmp_path):
    class Broken(Thinks):
        def translate(self, *_):
            raise RuntimeError("no credits")

        def speak(self, *_):
            return b"RIFF"

    made = pipeline.extras(Broken(GOOD), "AO बढ़ी।", "Look here.", "en-IN", "hi-IN", tmp_path, "00")
    assert made.keys() == {"practice"} and (tmp_path / "00-practice.wav").read_bytes() == b"RIFF"


def fake(replies: dict) -> Sarvam:
    def handler(request):
        for ending, reply in replies.items():
            if request.url.path.endswith(ending):
                return httpx.Response(200, json=reply)
        raise AssertionError(request.url.path)

    return Sarvam("test-key", transport=httpx.MockTransport(handler))


def test_document_ai_text_is_collected_from_every_block():
    blocks = [{"text": "Years"}, {"text": ""}, {"text": "0 to 14"}]
    sarvam = fake(
        {
            "/job/parse": {"job_id": "j"},
            "/j/status": {"status": "completed"},
            "/j/results": {"documents": [{"pages": [{"blocks": blocks}]}]},
        }
    )
    assert sarvam.read_page(Image.new("RGB", (8, 8))) == "Years\n0 to 14"


def test_a_failed_job_is_reported():
    sarvam = fake({"/job/parse": {"job_id": "j"}, "/j/status": {"status": "failed", "error": "bad page"}})
    with pytest.raises(RuntimeError, match="bad page"):
        sarvam.read_page(Image.new("RGB", (8, 8)))
