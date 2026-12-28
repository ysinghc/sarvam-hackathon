import hashlib
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from drishya.explorer import GraphError, Store, act, all_segments, apply_checks, fresh_cursor, interpret, load_fixture, validate_graph
from drishya.explorer_api import STORE, clip_name, sample_clips
from drishya.explorer_extract import box_from_model, managed_text, tidy
from drishya.server import app

client = TestClient(app)
ROOT = Path(__file__).parent.parent
SAMPLES = [("water-cycle", 4), ("cell-cycle", 8), ("refraction", 2)]


def graph():
    return load_fixture("water-cycle", 4)


def node_id(g, label):
    return next(node["id"] for node in g["nodes"] if node["label"] == label)


def open_sample():
    STORE.explorers.clear()
    STORE.by_hash.clear()
    created = client.post(
        "/api/explorers",
        data={"kind": "diagram", "page": "1", "partIndex": "4", "bbox": "[0.66,0.14,0.98,0.30]", "language": "hi-IN", "sample": "samples/pages/water-cycle"},
    )
    assert created.status_code == 200, created.text
    return created.json()


@pytest.mark.parametrize("name,part", SAMPLES)
def test_samples_have_places_and_recorded_audio(name, part):
    g = load_fixture(name, part)
    assert all(node["evidence"]["bbox"] for node in g["nodes"])
    recorded = sample_clips()
    for line in all_segments(g):
        clip = clip_name(g["language"], line)
        assert clip in recorded, line
        assert (ROOT / "samples/pages/explorer-audio" / f"{clip}.mp3").stat().st_size > 1000
    assert (ROOT / f"cloudflare/explorer_fixtures/{name}.json").read_bytes() == (ROOT / f"drishya/explorer_fixtures/{name}.json").read_bytes()


def test_shared_files_match():
    assert (ROOT / "cloudflare/explorer_phrases.json").read_bytes() == (ROOT / "drishya/explorer_phrases.json").read_bytes()
    assert json.loads((ROOT / "cloudflare/explorer_audio.json").read_text()) == sorted(sample_clips())


def test_fixture_needs_the_right_part():
    assert load_fixture("water-cycle", 3) is None
    assert load_fixture("../server", 4) is None


def test_bad_edge_is_rejected():
    raw = graph()
    raw["edges"][0]["to"] = "missing"
    with pytest.raises(GraphError, match="missing"):
        validate_graph(raw)


def test_overview_select_path_and_back_in_hindi():
    g = graph()
    cursor, overview = act(g, fresh_cursor(), "overview")
    assert overview["ok"] and "भाग हैं" in overview["spokenText"]
    assert cursor["history"] == []
    start = node_id(g, "वाष्पीकरण")
    cursor, selected = act(g, cursor, "select_component", {"query": "वाष्पीकरण"})
    assert selected["ok"] and cursor["nodeId"] == start
    assert selected["spokenText"].count("वाष्पीकरण") == 1
    cursor, path = act(g, cursor, "follow_path", {"query": "वर्षा"})
    assert path["ok"] and path["result"]["labels"][0] == "वाष्पीकरण" and path["result"]["labels"][-1] == "वर्षा"
    cursor, back = act(g, cursor, "back")
    assert back["ok"] and cursor["nodeId"] == start


def test_explaining_does_not_fill_history():
    g = graph()
    cursor, _ = act(g, fresh_cursor(), "overview")
    cursor, _ = act(g, cursor, "next_component")
    before = list(cursor["history"])
    cursor, reply = act(g, cursor, "explain_component")
    assert reply["ok"] and len(reply["segments"]) > 1
    assert cursor["history"] == before


def test_directed_edge_runs_backwards_only_when_asked():
    g = graph()
    edge = g["edges"][0]
    cursor = {**fresh_cursor(), "nodeId": edge["to"], "lastAction": "select_component"}
    _, reply = act(g, cursor, "follow_edge", {"edgeId": edge["id"]})
    assert reply["errorCode"] == "invalid_args"
    moved, reply = act(g, cursor, "follow_edge", {"edgeId": edge["id"], "backward": True})
    assert reply["ok"] and moved["nodeId"] == edge["from"]


def test_alias_that_looks_like_an_id_finds_the_alias():
    g = load_fixture("refraction", 2)
    cursor, reply = act(g, fresh_cursor(), "find_component", {"query": "n1"})
    assert reply["ok"] and cursor["nodeId"] == node_id(g, "Sidewalk")


def test_ambiguous_alias_asks():
    g = load_fixture("refraction", 2)
    _, reply = act(g, fresh_cursor(), "find_component", {"query": "incident ray"})
    assert reply["errorCode"] == "ambiguous" and len(reply["result"]["choices"]) == 2


def test_unchecked_nodes_are_not_traversed():
    g = graph()
    checked = apply_checks(g, {"n1": True}, {})
    _, reply = act(checked, fresh_cursor(), "select_component", {"nodeId": "n2"})
    assert reply["errorCode"] == "unavailable"
    _, overview = act(checked, fresh_cursor(), "overview")
    assert "पुष्टि नहीं" in overview["spokenText"]


def test_next_does_not_wrap():
    g = graph()
    cursor = {**fresh_cursor(), "nodeId": g["nodes"][-1]["id"]}
    _, reply = act(g, cursor, "next_component")
    assert reply["errorCode"] == "out_of_bounds"


def test_spoken_commands():
    g = graph()
    assert interpret(g, "अगला") == ("next_component", {})
    assert interpret(g, "go back") == ("back", {})
    assert interpret(g, "वर्षा समझाओ") == ("explain_component", {"nodeId": node_id(g, "वर्षा")})
    assert interpret(g, "वाष्पीकरण") == ("select_component", {"nodeId": node_id(g, "वाष्पीकरण")})
    assert interpret(g, "hello there") is None


def test_parity_file_matches_python():
    for case in json.loads((ROOT / "tests/explorer_parity.json").read_text(encoding="utf-8")):
        g = validate_graph(json.loads((ROOT / f"drishya/explorer_fixtures/{case['name']}.json").read_text(encoding="utf-8")))
        cursor = {}
        for action, args, ok, code, segments, here in case["rows"]:
            cursor, reply = act(g, cursor, action, args)
            assert (reply["ok"], reply.get("errorCode"), reply["segments"], cursor["nodeId"]) == (ok, code, segments, here)


def test_sample_explorer_api_needs_no_key(monkeypatch):
    monkeypatch.delenv("SARVAM_API_KEY", raising=False)
    body = open_sample()
    explorer_id = body["explorerId"]
    assert body["status"] == "ready" and body["language"] == "hi-IN"
    overview = client.post(f"/api/explorers/{explorer_id}/actions", json={"action": "overview", "args": {}}).json()
    assert overview["ok"]
    assert all(piece["audio"].startswith("/samples/pages/explorer-audio/") for piece in overview["pieces"])
    assert client.get(overview["pieces"][0]["audio"]).status_code == 200
    chosen = client.post(
        f"/api/explorers/{explorer_id}/actions",
        json={"action": "select_component", "args": {"query": "वर्षा"}, "expectedRevision": overview["revision"], "requestId": "r1"},
    ).json()
    assert chosen["ok"]
    again = client.post(f"/api/explorers/{explorer_id}/actions", json={"action": "next_component", "requestId": "r1"}).json()
    assert again["revision"] == chosen["revision"]
    stale = client.post(f"/api/explorers/{explorer_id}/actions", json={"action": "repeat", "args": {}, "expectedRevision": 0})
    assert stale.status_code == 409
    assert client.get("/api/explorers/not-a-real-id").status_code == 404
    assert client.delete(f"/api/explorers/{explorer_id}").status_code == 200


def test_explorer_carries_on_in_another_server_instance():
    body = open_sample()
    path = f"/api/explorers/{body['explorerId']}/actions"
    chosen = client.post(path, json={"action": "select_component", "args": {"query": "वर्षा"}}).json()
    STORE.explorers.clear()
    STORE.by_hash.clear()
    forged = client.post(path, json={"action": "repeat", "keep": body["keep"][:-1] + ("0" if body["keep"][-1] != "0" else "1")})
    assert forged.status_code == 404
    again = client.post(
        path, json={"action": "repeat", "expectedRevision": chosen["revision"], "keep": body["keep"], "state": chosen["state"]}
    ).json()
    assert again["cursor"]["nodeId"] == chosen["cursor"]["nodeId"]
    assert again["spokenText"] == chosen["spokenText"]
    assert again["pieces"][0]["audio"].startswith("/samples/pages/explorer-audio/")


def test_other_visitors_cannot_reach_an_explorer(monkeypatch):
    body = open_sample()
    other = {"x-forwarded-for": "203.0.113.9"}
    path = f"/api/explorers/{body['explorerId']}"
    assert client.get(path, headers=other).status_code == 404
    assert client.post(f"{path}/actions", headers=other, json={"action": "overview", "keep": body["keep"]}).status_code == 404
    assert client.delete(path, headers=other).status_code == 404
    monkeypatch.setenv("DRISHYA_EXPLORER", "0")
    assert client.get(path).status_code == 404


def test_speech_needs_a_seal():
    assert client.get("/api/explorers/speech", params={"language": "en-IN", "text": "hi", "seal": "x"}).status_code == 403


def test_voice_tool(monkeypatch):
    monkeypatch.delenv("EXPLORER_VOICE_SECRET", raising=False)
    assert client.post("/api/explorers/voice-tool", json={"action": "overview", "capability": "x"}).status_code == 401
    explorer_id = open_sample()["explorerId"]
    assert client.post(f"/api/explorers/{explorer_id}/voice-session").json()["voiceTool"] is False
    monkeypatch.setenv("EXPLORER_VOICE_SECRET", "s3cret")
    token = client.post(f"/api/explorers/{explorer_id}/voice-session").json()["capability"]
    headers = {"x-explorer-secret": "s3cret"}
    reply = client.post("/api/explorers/voice-tool", headers=headers, json={"action": "select_component", "query": "वर्षा", "capability": token})
    assert reply.json()["ok"]
    client.delete(f"/api/explorers/{explorer_id}/voice-session")
    assert STORE.voice(hashlib.sha256(token.encode()).hexdigest()) is None


def test_empty_table_and_unknown_kind_are_refused():
    for kind in ("table", "chart"):
        reply = client.post("/api/explorers", data={"kind": kind, "language": "en-IN", "page": "1", "partIndex": "0"})
        assert reply.status_code == 422


def test_bad_box_is_refused():
    reply = client.post("/api/explorers", data={"kind": "diagram", "bbox": "[0.5,0,0.2,1]"})
    assert reply.status_code == 422


def test_store_isolates_owners():
    store = Store()
    first = store.create("a", "hash", {}, "en-IN")
    assert store.get(first.id, "b") is None
    assert store.get(first.id, "a").id == first.id


def test_cut_off_reply_keeps_complete_parts():
    from drishya.explorer_extract import CUT_SHORT, parse_reply

    whole = json.dumps({
        "title": "T", "overview": "A flow.",
        "nodes": [{"id": "1", "label": "A", "description": "First."}, {"id": "2", "label": "B", "description": "Second."}],
        "edges": [{"from": "1", "to": "2"}, {"from": "2", "to": "1"}],
    })
    graph = parse_reply(whole[:-8], {}, "en-IN")
    assert [node["id"] for node in graph["nodes"]] == ["n1", "n2"]
    assert [(edge["from"], edge["to"]) for edge in graph["edges"]] == [("n1", "n2")]
    assert graph["limitations"][0] == CUT_SHORT


def test_model_reply_is_tidied():
    assert box_from_model([100, 200, 300, 400]) == [0.17, 0.07, 0.43, 0.33]
    assert box_from_model([1, 1, 1, 1]) is None
    raw = tidy({"nodes": [{"id": "n1", "label": "A", "evidence": {"box_2d": [0, 0, 500, 500]}}], "edges": [{"id": "e1", "from": "n1", "to": "n9"}]})
    assert raw["edges"] == [] and raw["nodes"][0]["evidence"]["bbox"]
    stream = 'data: {"type":"text-delta","delta":"{\\"a\\""}\n\ndata: {"type":"text-delta","delta":":1}"}\n\n'
    assert managed_text(stream) == '{"a":1}'
