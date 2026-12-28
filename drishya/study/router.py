"""HTTP routes for Study Studio. Every workspace is scoped to a private session cookie."""

from __future__ import annotations

import hashlib
import json
import os
import secrets
from pathlib import Path

from fastapi import APIRouter, File, Form, HTTPException, Request, Response, UploadFile
from fastapi.responses import JSONResponse

from ..describe import LANGUAGES
from . import chat, jobs
from .ingest import BadSource, sniff
from .llm import has_model
from .schemas import ArtifactIn, ChatIn, PasteIn, WorkspaceIn
from .store import StudyStore, study_dir

COOKIE = "drishya_study"
MAX_BYTES = 8 * 1024 * 1024
SAMPLES = Path(__file__).resolve().parents[2] / "samples" / "study"
router = APIRouter(prefix="/api/study")
_store: StudyStore | None = None


def store() -> StudyStore:
    global _store
    if _store is None or _store.folder != study_dir():
        if _store is not None:
            _store.close()
        _store = StudyStore()
        jobs.bind(_store)
    return _store


def owner_of(request: Request, response: Response) -> str:
    token = request.cookies.get(COOKIE)
    if not token or len(token) < 16:
        token = secrets.token_urlsafe(24)
        response.set_cookie(COOKIE, token, httponly=True, samesite="lax", path="/")
    return token


def workspace_of(request: Request, response: Response, workspace_id: str | None = None) -> tuple[str, dict]:
    owner = owner_of(request, response)
    db = store()
    workspace = db.workspace(workspace_id, owner) if workspace_id else db.workspace_for(owner)
    if workspace_id and not workspace:
        raise HTTPException(404, "There is no such study workspace.")
    return owner, workspace if workspace_id else db.workspace_for(owner)


def public_source(source: dict) -> dict:
    return {
        "id": source["id"],
        "title": source["title"],
        "kind": source["kind"],
        "status": source["status"],
        "language": source["language"],
        "page_count": source["page_count"],
        "coverage": source["coverage"],
        "error": source["error"],
    }


def public_job(job: dict) -> dict:
    return {
        "id": job["id"],
        "kind": job["kind"],
        "status": job["status"],
        "stage": job["stage"],
        "progress": job["progress"],
        "result_id": job["result_id"],
        "error": job["error"],
    }


def public_artifact(artifact: dict, with_payload: bool = False) -> dict:
    shown = {
        "id": artifact["id"],
        "kind": artifact["kind"],
        "title": artifact["title"],
        "source_ids": json.loads(artifact["source_versions"] or "[]"),
        "created_at": artifact["created_at"],
    }
    if with_payload:
        shown["config"] = json.loads(artifact["config_json"] or "{}")
        shown["payload"] = json.loads(artifact["payload_json"] or "{}")
    return shown


@router.get("/session")
def session(request: Request, response: Response) -> dict:
    owner, workspace = workspace_of(request, response)
    db = store()
    return {
        "workspace": {"id": workspace["id"], "title": workspace["title"]},
        "sources": [public_source(source) for source in db.sources(workspace["id"])],
        "artifacts": [public_artifact(artifact) for artifact in db.artifacts(workspace["id"])],
        "languages": LANGUAGES,
        "samples": sample_list(),
        "live": bool(os.environ.get("SARVAM_API_KEY")),
        "owner": owner[:6],
    }


@router.post("/workspaces")
def create_workspace(body: WorkspaceIn, request: Request, response: Response) -> dict:
    owner = owner_of(request, response)
    workspace = store().workspace_for(owner, body.title.strip() or "My study notes")
    return {"id": workspace["id"], "title": workspace["title"]}


@router.get("/workspaces/{workspace_id}")
def get_workspace(workspace_id: str, request: Request, response: Response) -> dict:
    _, workspace = workspace_of(request, response, workspace_id)
    db = store()
    return {
        "id": workspace["id"],
        "title": workspace["title"],
        "sources": [public_source(source) for source in db.sources(workspace["id"])],
        "artifacts": [public_artifact(artifact) for artifact in db.artifacts(workspace["id"])],
    }


@router.post("/workspaces/{workspace_id}/sources")
async def add_source(
    workspace_id: str,
    request: Request,
    response: Response,
    file: UploadFile | None = File(None),
    title: str = Form(""),
    text: str = Form(""),
    language: str = Form(""),
) -> dict:
    owner, workspace = workspace_of(request, response, workspace_id)
    if text.strip():
        data = text.encode("utf-8")
        filename = (title or "Pasted notes").strip() or "Pasted notes"
        content_type = "text/plain"
    elif file is not None:
        data = await file.read()
        filename = file.filename or "Untitled source"
        content_type = file.content_type or ""
    else:
        raise HTTPException(422, "Send a file or paste some notes.")
    return enqueue_source(owner, workspace, data, title.strip() or filename, content_type, language)


@router.post("/workspaces/{workspace_id}/paste")
def paste_source(workspace_id: str, body: PasteIn, request: Request, response: Response) -> dict:
    owner, workspace = workspace_of(request, response, workspace_id)
    return enqueue_source(owner, workspace, body.text.encode("utf-8"), body.title, "text/plain", body.language)


@router.post("/workspaces/{workspace_id}/samples/{name}")
def add_sample(workspace_id: str, name: str, request: Request, response: Response) -> dict:
    owner, workspace = workspace_of(request, response, workspace_id)
    path = SAMPLES / f"{name}.md"
    if name not in {item["id"] for item in sample_list()} or not path.is_file():
        raise HTTPException(404, "There is no such sample.")
    title = next(item["title"] for item in sample_list() if item["id"] == name)
    return enqueue_source(owner, workspace, path.read_bytes(), title, "text/markdown", "en-IN")


@router.delete("/workspaces/{workspace_id}/sources/{source_id}")
def delete_source(workspace_id: str, source_id: str, request: Request, response: Response) -> dict:
    _, workspace = workspace_of(request, response, workspace_id)
    source = store().source(source_id, workspace["id"])
    if not source:
        raise HTTPException(404, "There is no such source.")
    store().delete_source(source_id, workspace["id"])
    return {"ok": True}


@router.get("/jobs/{job_id}")
def get_job(job_id: str, request: Request, response: Response) -> dict:
    owner = owner_of(request, response)
    job = store().job(job_id, owner)
    if not job:
        raise HTTPException(404, "There is no such job.")
    payload = public_job(job)
    if job["status"] == "ready" and job["kind"] == "mindmap" and job["result_id"]:
        artifact = store().artifact(job["result_id"])
        if artifact:
            payload["artifact"] = public_artifact(artifact, True)
    if job["status"] == "ready" and job["kind"] == "ingest" and job["result_id"]:
        source = store().source(job["result_id"])
        if source:
            payload["source"] = public_source(source)
    return payload


@router.post("/workspaces/{workspace_id}/artifacts")
def make_artifact(workspace_id: str, body: ArtifactIn, request: Request, response: Response) -> JSONResponse:
    owner, workspace = workspace_of(request, response, workspace_id)
    if body.kind != "mindmap":
        raise HTTPException(422, "This version can make a mind map. Other study tools come later.")
    if body.language and body.language not in LANGUAGES:
        raise HTTPException(422, "Choose one of the listed languages.")
    ready = [source["id"] for source in store().sources(workspace["id"]) if source["status"] == "ready"]
    chosen = [source_id for source_id in (body.source_ids or ready) if source_id in ready]
    if not chosen:
        raise HTTPException(422, "Add a source and wait until it is ready.")
    cost = 3 if has_model() else 0
    credits = None
    if cost:
        from .. import server

        credits = server
        credits.reserve_credits(cost)
    job = store().add_job(
        workspace["id"],
        owner,
        "mindmap",
        {"source_ids": chosen, "language": body.language or "en-IN", "focus": body.focus, "depth": body.depth, "credit": cost},
    )
    try:
        jobs.enqueue(job["id"])
        return JSONResponse(public_job(store().job(job["id"]) or job), status_code=202)
    except Exception:
        if credits:
            credits.refund_credits(cost)
        raise


@router.get("/artifacts/{artifact_id}")
def get_artifact(artifact_id: str, request: Request, response: Response) -> dict:
    owner = owner_of(request, response)
    artifact = store().artifact(artifact_id)
    if not artifact or not store().workspace(artifact["workspace_id"], owner):
        raise HTTPException(404, "There is no such study artifact.")
    return public_artifact(artifact, True)


@router.get("/chunks/{chunk_id}")
def get_chunk(chunk_id: str, request: Request, response: Response) -> dict:
    owner = owner_of(request, response)
    chunk = store().chunk(chunk_id)
    if not chunk:
        raise HTTPException(404, "There is no such passage.")
    source = store().source(chunk["source_id"])
    if not source or not store().workspace(source["workspace_id"], owner):
        raise HTTPException(404, "There is no such passage.")
    return {
        "id": chunk["id"],
        "source_id": source["id"],
        "source_title": source["title"],
        "section_path": chunk["section_path"],
        "page_start": chunk["page_start"],
        "page_end": chunk["page_end"],
        "text": chunk["text"],
    }


@router.post("/workspaces/{workspace_id}/chat")
def ask(workspace_id: str, body: ChatIn, request: Request, response: Response) -> dict:
    _, workspace = workspace_of(request, response, workspace_id)
    if body.language not in LANGUAGES:
        raise HTTPException(422, "Choose one of the listed languages.")
    ready = [source["id"] for source in store().sources(workspace["id"]) if source["status"] == "ready"]
    chosen = [source_id for source_id in (body.source_ids or ready) if source_id in ready]
    if not chosen:
        raise HTTPException(422, "Choose at least one source that is ready.")
    cost = 3 if os.environ.get("SARVAM_API_KEY") else 0
    credits = None
    if cost:
        from .. import server

        credits = server
        credits.reserve_credits(cost)
    try:
        history = [{"role": turn.role, "text": turn.text} for turn in body.history]
        result = chat.answer(
            store(),
            workspace["id"],
            body.question.strip(),
            chosen,
            body.focus_topic_id,
            body.language,
            history,
            body.evidence_ids,
            body.focus_label,
        )
        if credits and not result.get("used_model"):
            credits.refund_credits(cost)
        return result
    except ValueError as problem:
        if credits:
            credits.refund_credits(cost)
        raise HTTPException(422, str(problem)) from None
    except Exception:
        if credits:
            credits.refund_credits(cost)
        raise


def enqueue_source(owner: str, workspace: dict, data: bytes, title: str, content_type: str, language: str) -> dict:
    if not data:
        raise HTTPException(422, "That file is empty.")
    if len(data) > MAX_BYTES:
        raise HTTPException(413, "Please keep a study file under 8 MB.")
    try:
        kind = sniff(data, title, content_type)
    except BadSource as problem:
        raise HTTPException(422, str(problem)) from None
    digest = hashlib.sha256(data).hexdigest()
    db = store()
    source = db.add_source(workspace["id"], title[:120], kind, digest, "")
    key = f"{workspace['id']}/{source['id']}"
    db.save_file(key, data)
    db.update_source(source["id"], file_key=key, language=language if language in LANGUAGES else "en-IN")
    job = db.add_job(workspace["id"], owner, "ingest", {"source_id": source["id"], "content_type": content_type})
    jobs.enqueue(job["id"])
    fresh = db.job(job["id"]) or job
    return {"source": public_source(db.source(source["id"]) or source), "job": public_job(fresh)}


def sample_list() -> list[dict]:
    catalog = SAMPLES / "samples.json"
    if not catalog.is_file():
        return []
    return json.loads(catalog.read_text(encoding="utf-8"))
