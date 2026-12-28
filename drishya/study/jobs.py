"""Run ingest and map jobs, in a thread locally and inline when tests ask for it."""

from __future__ import annotations

import json
import logging
import os
from concurrent.futures import ThreadPoolExecutor

from ..sarvam import Sarvam
from .generators.mindmap import generate as generate_map
from .ingest import INDEX_REV, extract
from .knowledge import index_source
from .store import StudyStore

WORKERS = ThreadPoolExecutor(2, thread_name_prefix="study")
_store: StudyStore | None = None
log = logging.getLogger("drishya.study")


def bind(store: StudyStore) -> None:
    global _store
    _store = store


def enqueue(job_id: str) -> None:
    if os.environ.get("DRISHYA_STUDY_SYNC") == "1":
        run(job_id)
        return
    WORKERS.submit(run, job_id)


def run(job_id: str) -> None:
    store = _store
    if store is None:
        return
    job = store.job(job_id)
    if not job:
        return
    store.update_job(job_id, status="processing", stage="Starting", progress=5)
    try:
        request = json.loads(job["request_json"] or "{}")
        if job["kind"] == "ingest":
            ingest_job(store, job, request)
        elif job["kind"] == "mindmap":
            map_job(store, job, request)
        else:
            raise ValueError("Unknown study job.")
    except Exception as problem:
        log.exception("Study job %s failed", job_id)
        store.update_job(job_id, status="failed", stage="Stopped", error=str(problem)[:400], progress=100)
        request = json.loads(job["request_json"] or "{}")
        refund(request.get("credit") or 0)
        source_id = request.get("source_id")
        if source_id:
            store.update_source(source_id, status="failed", error=str(problem)[:400])


def ingest_job(store: StudyStore, job: dict, request: dict) -> None:
    source = store.source(request["source_id"], job["workspace_id"])
    if not source:
        raise ValueError("That source is gone.")
    store.update_job(job["id"], stage="Reading the source", progress=20)
    store.update_source(source["id"], status="parsing")
    data = store.read_file(source["file_key"])
    sarvam = None
    if os.environ.get("SARVAM_API_KEY"):
        try:
            sarvam = Sarvam()
        except RuntimeError:
            sarvam = None
    extracted = extract(data, source["title"], request.get("content_type", ""), sarvam)
    store.update_job(job["id"], stage="Indexing topics", progress=70)
    store.update_source(source["id"], status="indexing", language=extracted.language, page_count=extracted.page_count, coverage=extracted.coverage)
    index_source(store, job["workspace_id"], source["id"], extracted.blocks)
    store.update_source(
        source["id"],
        status="ready",
        language=extracted.language,
        page_count=extracted.page_count,
        coverage=extracted.coverage,
        error="",
        ingest_rev=INDEX_REV,
    )
    store.update_job(job["id"], status="ready", stage="Ready", progress=100, result_id=source["id"])


def refresh_stale_pdfs(store: StudyStore, workspace_id: str, source_ids: list[str]) -> None:
    sarvam = None
    if os.environ.get("SARVAM_API_KEY"):
        try:
            sarvam = Sarvam()
        except RuntimeError:
            sarvam = None
    for source_id in source_ids:
        source = store.source(source_id, workspace_id)
        if not source or source.get("kind") != "pdf" or int(source.get("ingest_rev") or 0) >= INDEX_REV:
            continue
        if not source.get("file_key"):
            continue
        extracted = extract(store.read_file(source["file_key"]), source["title"], "application/pdf", sarvam)
        index_source(store, workspace_id, source["id"], extracted.blocks)
        store.update_source(
            source["id"],
            status="ready",
            language=extracted.language,
            page_count=extracted.page_count,
            coverage=extracted.coverage,
            error="",
            ingest_rev=INDEX_REV,
        )


def map_job(store: StudyStore, job: dict, request: dict) -> None:
    store.update_job(job["id"], stage="Summarizing sections", progress=25)
    store.update_job(job["id"], stage="Building the topic map", progress=45)
    source_ids = request.get("source_ids") or [source["id"] for source in store.sources(job["workspace_id"]) if source["status"] == "ready"]
    refresh_stale_pdfs(store, job["workspace_id"], source_ids)
    payload = generate_map(
        store,
        job["workspace_id"],
        source_ids,
        request.get("language") or "en-IN",
        request.get("focus") or "",
        int(request.get("depth") or 4),
    )
    artifact = store.add_artifact(
        job["workspace_id"],
        "mindmap",
        payload.get("title") or "Mind map",
        source_ids,
        request,
        payload,
    )
    stage = "Map ready from Sarvam" if payload.get("used_model") else "Outline map ready"
    store.update_job(job["id"], status="ready", stage=stage, progress=100, result_id=artifact["id"])
    if request.get("credit") and not payload.get("used_model"):
        refund(request["credit"])


def refund(cost: int) -> None:
    if not cost:
        return
    from .. import server

    server.refund_credits(cost)
