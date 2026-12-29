import base64

import httpx
import pytest
from fastapi.testclient import TestClient

from drishya import server

client = TestClient(server.app)


def test_samples_play_without_a_key(monkeypatch):
    monkeypatch.delenv("SARVAM_API_KEY", raising=False)
    samples = client.get("/api/start").json()["samples"]
    assert samples
    for sample in samples:
        lecture = client.get(f"/api/lectures/{sample['id']}").json()
        assert lecture["status"] == "ready" and lecture["moments"]
        assert client.get(f"/api/lectures/{sample['id']}/video").status_code == 200
        for i in range(len(lecture["moments"])):
            assert client.get(f"/api/lectures/{sample['id']}/moments/{i}/audio").status_code == 200


def test_unknown_things_are_refused():
    assert client.get("/api/lectures/nope").status_code == 404
    assert client.get("/api/lectures/charts-hindi/moments/99/audio").status_code == 404
    files = {"video": ("a.mp4", b"x")}
    assert client.post("/api/lectures", files=files, data={"language": "xx"}).status_code == 422


def test_uploads_can_be_off(monkeypatch):
    monkeypatch.setattr(server, "UPLOADS", False)
    assert client.get("/api/start").json()["uploads"] is False
    reply = client.post("/api/lectures", files={"video": ("a.mp4", b"x")}, data={"language": "hi-IN"})
    assert reply.status_code == 403


def test_daily_limit(monkeypatch):
    monkeypatch.setitem(server.DAILY, "questions", 0)
    recording = (server.SAMPLES / "charts-hindi" / "00.mp3").read_bytes()
    ask = lambda sound: client.post("/api/lectures/charts-hindi/moments/0/questions", files={"audio": ("q", sound)})
    assert ask(b"not a recording").status_code == 422
    assert ask(recording).status_code == 429


def test_large_uploads_are_cut_off(monkeypatch):
    monkeypatch.setattr(server, "MAX_BYTES", 1000)
    monkeypatch.setitem(server.DAILY, "lectures", 0)  # without the limit, the reply would be 429
    reply = client.post("/api/lectures", files={"video": ("a.mp4", b"x" * 50_000)}, data={"language": "hi-IN"})
    assert reply.status_code == 413


def test_one_visitor_cannot_use_everything(monkeypatch):
    monkeypatch.setattr(server, "used", server.Counter())
    monkeypatch.setitem(server.DAILY, "questions", 10)
    for _ in range(2):
        server.spend("questions", "a")
    with pytest.raises(server.HTTPException, match="one person"):
        server.spend("questions", "a")
    server.spend("questions", "b")


@pytest.fixture
def talk(monkeypatch):
    """Post a recording to a sample whose first graph has extras, with a fake Sarvam behind it."""
    moment = server.lectures["charts-hindi"].moments[0]
    monkeypatch.setitem(moment, "practice", {"question": "कौन बढ़ा?", "answer": "AO", "audio": "00.mp3"})
    monkeypatch.setattr(server, "used", server.Counter())

    class Fake:
        said = "AO बढ़ा"
        transcribe = lambda self, wav: {"transcript": self.said}
        think = lambda self, prompt, quick: '{"correct": true, "reply": "हाँ, सही जवाब।"}'
        dictate = lambda self, wav, about: "AO याद रखना है।"
        speak = lambda self, *_: b"RIFF"

    monkeypatch.setattr(server, "Sarvam", Fake)
    recording = (server.SAMPLES / "charts-hindi" / "00.mp3").read_bytes()
    return lambda path: client.post(f"/api/lectures/charts-hindi/moments/0/{path}", files={"audio": ("a", recording)})


def test_practice_answer_is_marked_and_spoken(talk):
    reply = talk("practice").json()
    assert reply["correct"] and reply["said"] == "AO बढ़ा"
    assert base64.b64decode(reply["audio"].removeprefix("data:audio/wav;base64,")) == b"RIFF"
    sample = client.get("/api/lectures/charts-hindi").json()
    assert sample["moments"][0]["practice"] == "कौन बढ़ा?"
    assert "AO" not in str(sample["moments"][0]["practice"])  # the page must not give the answer away
    assert client.get("/api/lectures/charts-hindi/moments/0/audio/practice").status_code == 200
    assert client.get("/api/lectures/charts-hindi/moments/0/audio/frame").status_code == 404


def test_notes_come_back_as_text(talk):
    assert talk("notes").json() == {"note": "AO याद रखना है।"}
    assert server.used.total() == 2  # counted for the day and for the visitor


def test_credit_limit_is_hard(monkeypatch):
    monkeypatch.setattr(server, "CREDIT_LIMIT", 5)
    monkeypatch.setattr(server, "credits", server.Counter())
    server.reserve_credits(3)
    with pytest.raises(server.HTTPException) as error:
        server.reserve_credits(3)
    assert error.value.status_code == 402
    assert "API usage limit set for abuse protection" in error.value.detail
    assert server.credit_status()["remaining"] == 2
    server.refund_credits(3)
    assert server.credit_status() == {"limit": 5, "used": 0, "remaining": 5}
    server.reserve_credits(5)
    monkeypatch.setattr(server, "today", lambda: "tomorrow")
    assert server.credit_status()["remaining"] == 5  # a new day starts afresh


def test_missing_library_files_come_from_the_storage(monkeypatch):
    here = "/api/lectures/lec01-tamil/moments/0/audio"
    assert client.get(here).headers["content-type"] == "audio/mpeg"
    monkeypatch.setattr(server, "LIBRARY", "https://library.example")
    assert client.get(here, follow_redirects=False).status_code == 200  # the file is here, so no detour
    monkeypatch.setattr(server.Path, "exists", lambda self: False)
    reply = client.get(here, follow_redirects=False)
    assert reply.status_code == 307
    assert reply.headers["location"] == "https://library.example/samples/lec01-tamil/00.mp3"


def test_a_call_needs_our_own_agent(monkeypatch):
    monkeypatch.setattr(server, "used", server.Counter())
    assert client.get("/api/talk/orgs/a/workspaces/b/apps/c/url").status_code == 404
    monkeypatch.setattr(server, "AGENT", ("a", "b", "c"))
    assert client.get("/api/talk/orgs/a/workspaces/b/apps/other/url").status_code == 404
    assert client.get("/api/start").json()["agent"] == {"org_id": "a", "workspace_id": "b", "app_id": "c"}


def test_a_call_gets_its_address_and_has_a_daily_limit(monkeypatch):
    asked = []

    def get(url, params, headers, timeout):
        asked.append((url, headers))
        return httpx.Response(200, json={"signed_url": "wss://x"}, request=httpx.Request("GET", url))

    monkeypatch.setattr(server.httpx, "get", get)
    monkeypatch.setenv("SARVAM_AGENT_KEY", "secret")
    monkeypatch.setattr(server, "used", server.Counter())
    monkeypatch.setattr(server, "AGENT", ("a", "b", "c"))
    monkeypatch.setitem(server.DAILY, "calls", 5)
    reply = client.get("/api/talk/orgs/a/workspaces/b/apps/c/url?interaction_type=call")
    assert reply.json() == {"signed_url": "wss://x"} and "secret" not in reply.text
    assert asked == [("https://apps.sarvam.ai/api/app-runtime/orgs/a/workspaces/b/apps/c/url", {"X-API-Key": "secret"})]
    assert client.get("/api/talk/orgs/a/workspaces/b/apps/c/url").status_code == 429


def test_a_call_that_fails_is_not_counted(monkeypatch):
    def get(*args, **kwargs):
        raise httpx.ConnectError("no")

    monkeypatch.setattr(server.httpx, "get", get)
    monkeypatch.setattr(server, "used", server.Counter())
    monkeypatch.setattr(server, "AGENT", ("a", "b", "c"))
    assert client.get("/api/talk/orgs/a/workspaces/b/apps/c/url").status_code == 502
    assert not +server.used


def test_a_busy_line_is_said_plainly(monkeypatch):
    busy = lambda url, **kwargs: httpx.Response(429, json={}, request=httpx.Request("GET", url))
    monkeypatch.setattr(server.httpx, "get", busy)
    monkeypatch.setattr(server, "used", server.Counter())
    monkeypatch.setattr(server, "AGENT", ("a", "b", "c"))
    reply = client.get("/api/talk/orgs/a/workspaces/b/apps/c/url")
    assert reply.status_code == 429 and "busy" in reply.json()["detail"]


def test_a_page_question_brings_the_places_of_the_pictures(monkeypatch):
    seen = []
    monkeypatch.setattr(server, "credits", server.Counter())
    monkeypatch.setattr(server, "Sarvam", lambda: None)
    monkeypatch.setattr(server, "recorded", lambda *_: b"")
    monkeypatch.setattr(server, "heard", lambda *_: "Where is the sun?")
    monkeypatch.setattr(server.pages, "answer", lambda _, image, places, *rest: seen.append(places) or "On the right.")
    page = (server.SAMPLES / "pages" / "water-cycle" / "page.jpg").read_bytes()

    def ask(**fields):
        files = {"audio": ("a", b"x"), "image": ("page.jpg", page)}
        return client.post("/api/pages/questions", files=files, data={"language": "en-IN"} | fields)

    assert ask(boxes="[[0.5, 0.1, 0.9, 0.3]]").json()["answer"] == "On the right."
    assert ask().status_code == 200  # a page that was open before the update does not send them
    assert seen == [[[0.5, 0.1, 0.9, 0.3]], []]
    for broken in ("[[0.9, 0.1, 0.5, 0.3]]", "[[1, 2]]", "7", "x"):
        assert ask(boxes=broken).status_code == 422


def test_a_linked_lecture_pays_for_a_description_only_when_there_is_a_visual(monkeypatch):
    monkeypatch.setattr(server, "credits", server.Counter())
    monkeypatch.setattr(server, "used", server.Counter())
    monkeypatch.setattr(server, "Sarvam", lambda: None)
    found = server.describe.__globals__["Description"]("bar chart", ["Two bars"], "A is higher. B is red.")
    monkeypatch.setattr(server, "describe", lambda *_, **__: found)
    monkeypatch.setattr(server, "check_sentences", lambda *_: [0.9, 0.1])
    picture = (server.SAMPLES / "charts-hindi" / "00.jpg").read_bytes()
    send = lambda **more: client.post(
        "/api/pages/frames", files={"image": ("frame.jpg", picture)}, data={"language": "en-IN"} | more
    )

    monkeypatch.setattr(server, "has_any_visual", lambda *_: 0.2)
    assert send().json() == {"visual": False}
    assert server.credit_status()["used"] == 1
    monkeypatch.setattr(server, "has_any_visual", lambda *_: 0.9)
    reply = send().json()
    assert [piece["text"] for piece in reply["pieces"]] == ["A is higher."]  # the unsupported sentence is dropped
    assert server.credit_status()["used"] == 6
    assert send(language="xx").status_code == 422
    monkeypatch.setitem(server.DAILY, "frames", 2)
    assert send().status_code == 429
    assert server.credit_status()["used"] == 6


def test_a_question_about_a_linked_visual_uses_what_was_read_from_it(monkeypatch):
    seen = []
    monkeypatch.setattr(server, "credits", server.Counter())
    monkeypatch.setattr(server, "Sarvam", lambda: None)
    monkeypatch.setattr(server, "recorded", lambda *_: b"")
    monkeypatch.setattr(server, "heard", lambda *_: "Which is higher?")
    monkeypatch.setattr(server, "answer", lambda *given, **more: seen.append((given[4], more["readings"])) or "A.")
    picture = (server.SAMPLES / "charts-hindi" / "00.jpg").read_bytes()

    def ask(**fields):
        files = {"audio": ("a", b"x"), "image": ("frame.jpg", picture)}
        return client.post("/api/pages/frames/questions", files=files, data={"language": "en-IN"} | fields)

    assert ask(facts='["Two bars"]', readings='[{"title": "A"}]').json()["answer"] == "A."
    assert seen == [(["Two bars"], [{"title": "A"}])]
    assert ask(facts="7").status_code == 422 and ask(readings="x").status_code == 422
