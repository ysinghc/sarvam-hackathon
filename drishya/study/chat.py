"""Answer a question from the selected sources, with citations the server builds."""

from __future__ import annotations

import json

from ..describe import LANGUAGES
from .knowledge import citations_for, fts_query
from .llm import has_model, think_json
from .prompts import CHAT, SYSTEM
from .store import StudyStore


def answer(
    store: StudyStore,
    workspace_id: str,
    question: str,
    source_ids: list[str],
    focus_topic_id: str | None,
    language: str,
    history: list[dict],
    evidence_ids: list[str] | None = None,
    focus_label_text: str | None = None,
) -> dict:
    ready = [source for source in store.sources(workspace_id) if source["id"] in source_ids and source["status"] == "ready"]
    if not ready:
        raise ValueError("Choose at least one source that is ready.")
    chosen = [source["id"] for source in ready]
    chunks = gather(store, workspace_id, chosen, question, focus_topic_id, evidence_ids)
    if not chunks:
        return {
            "answer": "I could not find this in the selected sources.",
            "citations": [],
            "used_model": False,
        }
    citations = citations_for(store, chunks)
    if has_model():
        prompt = CHAT.format(
            system=SYSTEM,
            language=LANGUAGES.get(language, "English"),
            focus=focus_label_text or focus_label(store, workspace_id, focus_topic_id),
            history=json.dumps(history[-6:], ensure_ascii=False),
            question=question,
            evidence=json.dumps(
                [{"id": chunk["id"], "section": chunk["section_path"], "text": chunk["text"][:1200]} for chunk in chunks],
                ensure_ascii=False,
            ),
        )
        for _ in range(2):
            try:
                reply = think_json(prompt)
                allowed = {chunk["id"] for chunk in chunks}
                used = [item for item in reply.get("evidence_ids") or [] if item in allowed]
                text = str(reply.get("answer") or "").strip()
                if text and text not in {".", "..", "...", "…"}:
                    picked = [chunk for chunk in chunks if chunk["id"] in used] or chunks[:3]
                    return {"answer": text, "citations": citations_for(store, picked), "used_model": True}
            except (ValueError, KeyError, RuntimeError):
                continue
    excerpt = chunks[0]["text"][:500]
    return {
        "answer": f"From the selected sources: {excerpt}",
        "citations": citations[:3],
        "used_model": False,
    }


def rank_chunks(chunks: list[dict], question: str) -> list[dict]:
    terms = {word.lower() for word in fts_query(question).replace(" OR ", " ").split() if word}
    if not terms:
        return chunks
    def score(chunk: dict) -> tuple[int, int]:
        text = chunk["text"].lower()
        return (sum(term in text for term in terms), -len(chunk["text"]))
    return sorted(chunks, key=score, reverse=True)


def gather(
    store: StudyStore,
    workspace_id: str,
    source_ids: list[str],
    question: str,
    focus_topic_id: str | None,
    evidence_ids: list[str] | None = None,
) -> list[dict]:
    found: list[dict] = []
    seen = set()
    for chunk_id in evidence_ids or []:
        chunk = store.chunk(chunk_id)
        if chunk and chunk["source_id"] in source_ids and chunk["id"] not in seen:
            found.append(chunk)
            seen.add(chunk["id"])
    if focus_topic_id:
        topic = store.topic(focus_topic_id, workspace_id)
        if topic:
            evidence = json.loads(topic["evidence_ids"] or "[]")
            for chunk_id in evidence:
                chunk = store.chunk(chunk_id)
                if chunk and chunk["source_id"] in source_ids and chunk["id"] not in seen:
                    found.append(chunk)
                    seen.add(chunk["id"])
    query = fts_query(question)
    if query:
        for chunk in store.search(workspace_id, source_ids, query, 8):
            if chunk["id"] not in seen:
                found.append(chunk)
                seen.add(chunk["id"])
    if not found:
        for chunk in store.chunks(source_ids)[:4]:
            found.append(chunk)
    return rank_chunks(found, question)[:8]


def focus_label(store: StudyStore, workspace_id: str, topic_id: str | None) -> str:
    if not topic_id:
        return "none"
    topic = store.topic(topic_id, workspace_id)
    return topic["label"] if topic else "none"
