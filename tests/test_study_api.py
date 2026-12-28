import json

import pytest
from fastapi.testclient import TestClient

from drishya.study import llm, router
from drishya.study.store import StudyStore


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("DRISHYA_STUDY_DIR", str(tmp_path / "study"))
    monkeypatch.setenv("DRISHYA_STUDY_SYNC", "1")
    llm.set_think(None)
    if router._store is not None:
        router._store.close()
        router._store = None
    from drishya import server

    monkeypatch.delenv("SARVAM_API_KEY", raising=False)
    with TestClient(server.app) as test_client:
        yield test_client
    llm.set_think(None)
    if router._store is not None:
        router._store.close()
        router._store = None


def open_workspace(client):
    session = client.get("/api/study/session")
    assert session.status_code == 200
    return session.json()["workspace"]["id"]


def add_notes(client, workspace_id, title, text):
    reply = client.post(f"/api/study/workspaces/{workspace_id}/paste", json={"title": title, "text": text})
    assert reply.status_code == 200, reply.text
    body = reply.json()
    job = client.get(f"/api/study/jobs/{body['job']['id']}").json()
    assert job["status"] == "ready", job
    return job["source"]


def test_sample_map_and_chat_without_a_key(client):
    workspace_id = open_workspace(client)
    added = client.post(f"/api/study/workspaces/{workspace_id}/samples/light")
    assert added.status_code == 200
    job = client.get(f"/api/study/jobs/{added.json()['job']['id']}").json()
    assert job["status"] == "ready"
    made = client.post(
        f"/api/study/workspaces/{workspace_id}/artifacts",
        json={"kind": "mindmap", "source_ids": [job["source"]["id"]], "language": "en-IN", "depth": 3},
    )
    assert made.status_code == 202
    done = client.get(f"/api/study/jobs/{made.json()['id']}").json()
    assert done["status"] == "ready"
    artifact = client.get(f"/api/study/artifacts/{done['result_id']}").json()
    labels = [node["label"] for node in artifact["payload"]["nodes"]]
    assert any("refraction" in label.lower() or "light" in label.lower() for label in labels)
    assert artifact["payload"]["used_model"] is False
    assert artifact["payload"]["generation"] == "outline"
    assert all(node["evidence_ids"] for node in artifact["payload"]["nodes"])
    asked = client.post(
        f"/api/study/workspaces/{workspace_id}/chat",
        json={"question": "What is a convex lens?", "source_ids": [job["source"]["id"]], "language": "en-IN"},
    )
    assert asked.status_code == 200
    body = asked.json()
    assert body["citations"]
    chunk = client.get(f"/api/study/chunks/{body['citations'][0]['chunk_id']}")
    assert chunk.status_code == 200
    assert "lens" in chunk.json()["text"].lower()
    assert "convex" in asked.json()["answer"].lower() or "lens" in asked.json()["answer"].lower()


def test_second_document_makes_a_different_tree(client):
    workspace_id = open_workspace(client)
    first = add_notes(client, workspace_id, "Light", "# Light\n\n## Lenses\n\nA convex lens focuses rays.\n")
    second = add_notes(client, workspace_id, "Cells", "# How a cell divides\n\n## Mitosis\n\nMitosis has four stages.\n")
    maps = []
    for source in (first, second):
        made = client.post(
            f"/api/study/workspaces/{workspace_id}/artifacts",
            json={"kind": "mindmap", "source_ids": [source["id"]], "depth": 3},
        )
        done = client.get(f"/api/study/jobs/{made.json()['id']}").json()
        maps.append(client.get(f"/api/study/artifacts/{done['result_id']}").json()["payload"]["title"])
    assert maps[0] != maps[1]


def test_chat_uses_only_selected_sources(client):
    workspace_id = open_workspace(client)
    light = add_notes(client, workspace_id, "Light", "# Light\n\n## Lenses\n\nA convex lens focuses parallel rays.\n")
    cells = add_notes(client, workspace_id, "Cells", "# Cells\n\n## Mitosis\n\nChromosomes line up in metaphase.\n")
    asked = client.post(
        f"/api/study/workspaces/{workspace_id}/chat",
        json={"question": "What happens in metaphase?", "source_ids": [light["id"]], "language": "en-IN"},
    )
    assert asked.status_code == 200
    titles = {citation["source_title"] for citation in asked.json()["citations"]}
    assert "Cells" not in titles
    asked_cells = client.post(
        f"/api/study/workspaces/{workspace_id}/chat",
        json={"question": "What happens in metaphase?", "source_ids": [cells["id"]], "language": "en-IN"},
    )
    assert any("metaphase" in citation["excerpt"].lower() or "mitosis" in citation["excerpt"].lower() for citation in asked_cells.json()["citations"])


def test_reload_keeps_the_map(client):
    workspace_id = open_workspace(client)
    source = add_notes(client, workspace_id, "Light", "# Light\n\n## Refraction\n\nLight bends in glass.\n")
    made = client.post(f"/api/study/workspaces/{workspace_id}/artifacts", json={"kind": "mindmap", "source_ids": [source["id"]]})
    done = client.get(f"/api/study/jobs/{made.json()['id']}").json()
    again = client.get(f"/api/study/workspaces/{workspace_id}").json()
    assert any(artifact["id"] == done["result_id"] for artifact in again["artifacts"])
    kept = client.get(f"/api/study/artifacts/{done['result_id']}").json()
    assert kept["payload"]["tree"]["label"]


def test_another_session_cannot_read_the_map(client):
    workspace_id = open_workspace(client)
    source = add_notes(client, workspace_id, "Light", "# Light\n\n## Refraction\n\nLight bends in glass.\n")
    made = client.post(f"/api/study/workspaces/{workspace_id}/artifacts", json={"kind": "mindmap", "source_ids": [source["id"]]})
    done = client.get(f"/api/study/jobs/{made.json()['id']}").json()
    stranger = TestClient(client.app)
    hidden = stranger.get(f"/api/study/artifacts/{done['result_id']}")
    assert hidden.status_code == 404


def test_mocked_model_map_and_chat(client):
    def think(prompt: str) -> str:
        if "mind map" in prompt:
            ids = re_ids(prompt)
            return json.dumps(
                {
                    "title": "Light",
                    "nodes": [
                        {"id": "t0", "parent_id": None, "label": "Light", "summary": "Optics", "evidence_ids": ids[:1]},
                        {"id": "t1", "parent_id": "t0", "label": "Lenses", "summary": "Convex lenses focus.", "evidence_ids": ids[:1]},
                        {"id": "t2", "parent_id": "t0", "label": "Focusing light", "summary": "A convex lens focuses rays.", "evidence_ids": ids[:1]},
                    ],
                }
            )
        return json.dumps({"answer": "A convex lens focuses parallel rays.", "evidence_ids": []})

    llm.set_think(think)
    workspace_id = open_workspace(client)
    source = add_notes(client, workspace_id, "Light", "# Light\n\n## Lenses\n\nA convex lens focuses parallel rays.\n")
    made = client.post(f"/api/study/workspaces/{workspace_id}/artifacts", json={"kind": "mindmap", "source_ids": [source["id"]]})
    done = client.get(f"/api/study/jobs/{made.json()['id']}").json()
    payload = client.get(f"/api/study/artifacts/{done['result_id']}").json()["payload"]
    assert payload["used_model"] is True
    assert payload["generation"] == "sarvam"
    assert all(node["evidence_ids"] for node in payload["nodes"])
    asked = client.post(
        f"/api/study/workspaces/{workspace_id}/chat",
        json={
            "question": "What does a convex lens do?",
            "source_ids": [source["id"]],
            "evidence_ids": payload["nodes"][1]["evidence_ids"],
            "focus_label": "Lenses",
        },
    )
    assert "convex lens" in asked.json()["answer"].lower()
    assert asked.json()["citations"]


def re_ids(prompt: str) -> list[str]:
    import re

    found = re.findall(r"chk_[0-9a-f]+", prompt)
    return found or ["chk_missing"]


def test_bad_model_reply_does_not_become_a_map(client):
    llm.set_think(lambda prompt: "sorry, no json here")
    workspace_id = open_workspace(client)
    source = add_notes(client, workspace_id, "Light", "# Light\n\n## Lenses\n\nA convex lens focuses parallel rays.\n")
    made = client.post(f"/api/study/workspaces/{workspace_id}/artifacts", json={"kind": "mindmap", "source_ids": [source["id"]]})
    done = client.get(f"/api/study/jobs/{made.json()['id']}").json()
    assert done["status"] == "failed"
    assert "usable reply" in (done["error"] or "").lower() or "mind map" in (done["error"] or "").lower()


def test_incomplete_model_map_retries_then_covers_nested_sections(client):
    calls = {"n": 0}

    def think(prompt: str) -> str:
        ids = re_ids(prompt)
        if "mind map" in prompt:
            calls["n"] += 1
            if calls["n"] == 1:
                return json.dumps(
                    {
                        "title": "Optics notes",
                        "nodes": [
                            {"id": "n0", "parent_id": None, "label": "Optics notes", "summary": "Light", "evidence_ids": ids[:1]},
                            {"id": "n1", "parent_id": "n0", "label": "Lenses", "summary": "Convex lenses.", "evidence_ids": ids[:1]},
                            {"id": "n2", "parent_id": "n0", "label": "Mirrors", "summary": "Curved mirrors.", "evidence_ids": ids[1:2] or ids[:1]},
                        ],
                    }
                )
            return json.dumps(
                {
                    "title": "Optics notes",
                    "nodes": [
                        {"id": "n0", "parent_id": None, "label": "Optics notes", "summary": "Light", "evidence_ids": ids[:1]},
                        {"id": "n1", "parent_id": "n0", "label": "Lenses", "summary": "Convex lenses focus rays.", "evidence_ids": ids[:1]},
                        {"id": "n2", "parent_id": "n1", "label": "Convex lenses", "summary": "Thicker in the middle.", "evidence_ids": ids[:1]},
                        {"id": "n3", "parent_id": "n0", "label": "Mirrors", "summary": "Mirrors reflect light.", "evidence_ids": ids[1:2] or ids[:1]},
                    ],
                }
            )
        return json.dumps({"answer": "A convex lens focuses rays.", "evidence_ids": ids[:1]})

    llm.set_think(think)
    workspace_id = open_workspace(client)
    source = add_notes(
        client,
        workspace_id,
        "Optics notes",
        "# Optics notes\n\n## Lenses\n\nA convex lens focuses rays.\n\n### Convex lenses\n\nA convex lens is thicker in the middle.\n\n## Mirrors\n\nA concave mirror can focus light.\n",
    )
    made = client.post(
        f"/api/study/workspaces/{workspace_id}/artifacts",
        json={"kind": "mindmap", "source_ids": [source["id"]], "depth": 4},
    )
    done = client.get(f"/api/study/jobs/{made.json()['id']}").json()
    assert done["status"] == "ready", done
    payload = client.get(f"/api/study/artifacts/{done['result_id']}").json()["payload"]
    labels = [node["label"] for node in payload["nodes"]]
    assert calls["n"] >= 2
    assert payload["used_model"] is True
    assert payload["generation"] == "sarvam"
    assert "Convex lenses" in labels
    assert all(node["evidence_ids"] for node in payload["nodes"])


def test_unstructured_notes_can_make_a_map(client):
    workspace_id = open_workspace(client)
    source = add_notes(
        client,
        workspace_id,
        "Lab notes",
        "Today we heated copper sulphate crystals and watched the blue colour fade as water left the lattice. After cooling, a drop of water restored the blue colour.",
    )
    made = client.post(f"/api/study/workspaces/{workspace_id}/artifacts", json={"kind": "mindmap", "source_ids": [source["id"]], "depth": 3})
    done = client.get(f"/api/study/jobs/{made.json()['id']}").json()
    assert done["status"] == "ready", done
    payload = client.get(f"/api/study/artifacts/{done['result_id']}").json()["payload"]
    assert payload["nodes"]
    assert all(node["evidence_ids"] for node in payload["nodes"])


def test_store_isolates_files(tmp_path):
    store = StudyStore(tmp_path / "one")
    workspace = store.workspace_for("owner-a")
    store.save_file("secret.txt", b"private notes")
    assert store.read_file("secret.txt") == b"private notes"
    store.close()
    other = StudyStore(tmp_path / "two")
    assert other.workspace_for("owner-b")["id"] != workspace["id"]
    other.close()
