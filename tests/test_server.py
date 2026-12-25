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
    assert client.get("/api/answers/chime.wav").status_code == 404
    files = {"video": ("a.mp4", b"x")}
    assert client.post("/api/lectures", files=files, data={"language": "xx"}).status_code == 422


def test_daily_limit(monkeypatch):
    monkeypatch.setitem(server.DAILY, "questions", 0)
    recording = (server.SAMPLES / "charts-hindi" / "00.wav").read_bytes()[:200_000]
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
