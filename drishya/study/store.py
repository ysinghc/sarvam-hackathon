"""Private SQLite and file storage for Study Studio. Files never go on the public sample path."""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCHEMA = """
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  status TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'en-IN',
  page_count INTEGER NOT NULL DEFAULT 0,
  coverage TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  file_key TEXT NOT NULL DEFAULT '',
  created_at REAL NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS blocks (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  locator TEXT NOT NULL,
  page INTEGER,
  level INTEGER NOT NULL DEFAULT 0,
  verified INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  section_path TEXT NOT NULL,
  block_ids TEXT NOT NULL,
  text TEXT NOT NULL,
  page_start INTEGER,
  page_end INTEGER,
  FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE
);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  chunk_id UNINDEXED, source_id UNINDEXED, workspace_id UNINDEXED, text, tokenize='unicode61'
);
CREATE TABLE IF NOT EXISTS topics (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  parent_id TEXT,
  label TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  evidence_ids TEXT NOT NULL DEFAULT '[]',
  depth INTEGER NOT NULL DEFAULT 0,
  ordinal INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT '',
  progress INTEGER NOT NULL DEFAULT 0,
  request_json TEXT NOT NULL DEFAULT '{}',
  result_id TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  created_at REAL NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  source_versions TEXT NOT NULL,
  config_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at REAL NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS sources_workspace ON sources(workspace_id);
CREATE INDEX IF NOT EXISTS jobs_workspace ON jobs(workspace_id);
CREATE INDEX IF NOT EXISTS artifacts_workspace ON artifacts(workspace_id);
"""


def study_dir() -> Path:
    chosen = os.environ.get("DRISHYA_STUDY_DIR")
    return Path(chosen) if chosen else ROOT / ".study"


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:16]}"


class StudyStore:
    def __init__(self, folder: Path | None = None):
        self.folder = Path(folder or study_dir())
        self.files = self.folder / "files"
        self.folder.mkdir(parents=True, exist_ok=True)
        self.files.mkdir(parents=True, exist_ok=True)
        self.lock = threading.Lock()
        self.db = sqlite3.connect(self.folder / "study.sqlite", check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.executescript(SCHEMA)
        columns = {row[1] for row in self.db.execute("PRAGMA table_info(topics)")}
        if "ordinal" not in columns:
            self.db.execute("ALTER TABLE topics ADD COLUMN ordinal INTEGER NOT NULL DEFAULT 0")
        source_columns = {row[1] for row in self.db.execute("PRAGMA table_info(sources)")}
        if "ingest_rev" not in source_columns:
            self.db.execute("ALTER TABLE sources ADD COLUMN ingest_rev INTEGER NOT NULL DEFAULT 0")
        self.db.commit()

    def close(self) -> None:
        self.db.close()

    def _one(self, sql: str, args: tuple = ()) -> dict | None:
        row = self.db.execute(sql, args).fetchone()
        return dict(row) if row else None

    def _all(self, sql: str, args: tuple = ()) -> list[dict]:
        return [dict(row) for row in self.db.execute(sql, args).fetchall()]

    def workspace_for(self, owner_id: str, title: str = "My study notes") -> dict:
        with self.lock:
            found = self._one("SELECT * FROM workspaces WHERE owner_id = ? ORDER BY created_at LIMIT 1", (owner_id,))
            if found:
                return found
            workspace = {"id": new_id("ws"), "owner_id": owner_id, "title": title, "created_at": time.time()}
            self.db.execute(
                "INSERT INTO workspaces (id, owner_id, title, created_at) VALUES (:id, :owner_id, :title, :created_at)",
                workspace,
            )
            self.db.commit()
            return workspace

    def workspace(self, workspace_id: str, owner_id: str) -> dict | None:
        with self.lock:
            return self._one("SELECT * FROM workspaces WHERE id = ? AND owner_id = ?", (workspace_id, owner_id))

    def save_file(self, key: str, data: bytes) -> None:
        path = self.files / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def read_file(self, key: str) -> bytes:
        return (self.files / key).read_bytes()

    def add_source(self, workspace_id: str, title: str, kind: str, sha256: str, file_key: str) -> dict:
        source = {
            "id": new_id("src"),
            "workspace_id": workspace_id,
            "title": title,
            "kind": kind,
            "sha256": sha256,
            "status": "pending",
            "language": "en-IN",
            "page_count": 0,
            "coverage": "",
            "error": "",
            "file_key": file_key,
            "created_at": time.time(),
        }
        with self.lock:
            self.db.execute(
                """INSERT INTO sources
                   (id, workspace_id, title, kind, sha256, status, language, page_count, coverage, error, file_key, created_at)
                   VALUES (:id, :workspace_id, :title, :kind, :sha256, :status, :language, :page_count, :coverage, :error, :file_key, :created_at)""",
                source,
            )
            self.db.commit()
        return source

    def source(self, source_id: str, workspace_id: str | None = None) -> dict | None:
        with self.lock:
            if workspace_id:
                return self._one("SELECT * FROM sources WHERE id = ? AND workspace_id = ?", (source_id, workspace_id))
            return self._one("SELECT * FROM sources WHERE id = ?", (source_id,))

    def sources(self, workspace_id: str) -> list[dict]:
        with self.lock:
            return self._all("SELECT * FROM sources WHERE workspace_id = ? ORDER BY created_at", (workspace_id,))

    def update_source(self, source_id: str, **fields) -> None:
        if not fields:
            return
        sets = ", ".join(f"{key} = ?" for key in fields)
        with self.lock:
            self.db.execute(f"UPDATE sources SET {sets} WHERE id = ?", (*fields.values(), source_id))
            self.db.commit()

    def replace_index(self, source_id: str, workspace_id: str, blocks: list[dict], chunks: list[dict], topics: list[dict]) -> None:
        with self.lock:
            self.db.execute("DELETE FROM blocks WHERE source_id = ?", (source_id,))
            self.db.execute("DELETE FROM chunks WHERE source_id = ?", (source_id,))
            self.db.execute("DELETE FROM chunks_fts WHERE source_id = ?", (source_id,))
            self.db.execute("DELETE FROM topics WHERE source_id = ?", (source_id,))
            self.db.executemany(
                """INSERT INTO blocks (id, source_id, ordinal, kind, text, locator, page, level, verified)
                   VALUES (:id, :source_id, :ordinal, :kind, :text, :locator, :page, :level, :verified)""",
                blocks,
            )
            self.db.executemany(
                """INSERT INTO chunks (id, source_id, section_path, block_ids, text, page_start, page_end)
                   VALUES (:id, :source_id, :section_path, :block_ids, :text, :page_start, :page_end)""",
                chunks,
            )
            self.db.executemany(
                "INSERT INTO chunks_fts (chunk_id, source_id, workspace_id, text) VALUES (?, ?, ?, ?)",
                [(chunk["id"], source_id, workspace_id, chunk["text"]) for chunk in chunks],
            )
            self.db.executemany(
                """INSERT INTO topics (id, workspace_id, source_id, parent_id, label, summary, evidence_ids, depth, ordinal)
                   VALUES (:id, :workspace_id, :source_id, :parent_id, :label, :summary, :evidence_ids, :depth, :ordinal)""",
                [{**topic, "ordinal": topic.get("ordinal", 0)} for topic in topics],
            )
            self.db.commit()

    def chunks(self, source_ids: list[str]) -> list[dict]:
        if not source_ids:
            return []
        marks = ",".join("?" * len(source_ids))
        with self.lock:
            return self._all(
                f"SELECT * FROM chunks WHERE source_id IN ({marks}) ORDER BY page_start, rowid",
                tuple(source_ids),
            )

    def chunk(self, chunk_id: str) -> dict | None:
        with self.lock:
            return self._one("SELECT * FROM chunks WHERE id = ?", (chunk_id,))

    def topics(self, workspace_id: str, source_ids: list[str] | None = None) -> list[dict]:
        with self.lock:
            if source_ids:
                marks = ",".join("?" * len(source_ids))
                return self._all(
                    f"SELECT * FROM topics WHERE workspace_id = ? AND source_id IN ({marks}) ORDER BY ordinal, rowid",
                    (workspace_id, *source_ids),
                )
            return self._all("SELECT * FROM topics WHERE workspace_id = ? ORDER BY ordinal, rowid", (workspace_id,))

    def topic(self, topic_id: str, workspace_id: str) -> dict | None:
        with self.lock:
            return self._one("SELECT * FROM topics WHERE id = ? AND workspace_id = ?", (topic_id, workspace_id))

    def search(self, workspace_id: str, source_ids: list[str], query: str, limit: int = 8) -> list[dict]:
        if not source_ids or not query.strip():
            return []
        marks = ",".join("?" * len(source_ids))
        with self.lock:
            try:
                rows = self._all(
                    f"""SELECT c.* FROM chunks_fts
                        JOIN chunks c ON c.id = chunks_fts.chunk_id
                        WHERE chunks_fts.workspace_id = ? AND chunks_fts.source_id IN ({marks})
                          AND chunks_fts MATCH ?
                        ORDER BY rank
                        LIMIT ?""",
                    (workspace_id, *source_ids, query, limit),
                )
            except sqlite3.OperationalError:
                rows = []
        return rows

    def add_job(self, workspace_id: str, owner_id: str, kind: str, request: dict) -> dict:
        job = {
            "id": new_id("job"),
            "workspace_id": workspace_id,
            "owner_id": owner_id,
            "kind": kind,
            "status": "queued",
            "stage": "Waiting to start",
            "progress": 0,
            "request_json": json.dumps(request, ensure_ascii=False),
            "result_id": "",
            "error": "",
            "created_at": time.time(),
        }
        with self.lock:
            self.db.execute(
                """INSERT INTO jobs
                   (id, workspace_id, owner_id, kind, status, stage, progress, request_json, result_id, error, created_at)
                   VALUES (:id, :workspace_id, :owner_id, :kind, :status, :stage, :progress, :request_json, :result_id, :error, :created_at)""",
                job,
            )
            self.db.commit()
        return job

    def job(self, job_id: str, owner_id: str | None = None) -> dict | None:
        with self.lock:
            if owner_id:
                return self._one("SELECT * FROM jobs WHERE id = ? AND owner_id = ?", (job_id, owner_id))
            return self._one("SELECT * FROM jobs WHERE id = ?", (job_id,))

    def update_job(self, job_id: str, **fields) -> None:
        sets = ", ".join(f"{key} = ?" for key in fields)
        with self.lock:
            self.db.execute(f"UPDATE jobs SET {sets} WHERE id = ?", (*fields.values(), job_id))
            self.db.commit()

    def add_artifact(self, workspace_id: str, kind: str, title: str, sources: list[str], config: dict, payload: dict) -> dict:
        artifact = {
            "id": new_id("art"),
            "workspace_id": workspace_id,
            "kind": kind,
            "title": title,
            "source_versions": json.dumps(sources),
            "config_json": json.dumps(config, ensure_ascii=False),
            "payload_json": json.dumps(payload, ensure_ascii=False),
            "created_at": time.time(),
            "schema_version": 1,
        }
        with self.lock:
            self.db.execute(
                """INSERT INTO artifacts
                   (id, workspace_id, kind, title, source_versions, config_json, payload_json, created_at, schema_version)
                   VALUES (:id, :workspace_id, :kind, :title, :source_versions, :config_json, :payload_json, :created_at, :schema_version)""",
                artifact,
            )
            self.db.commit()
        return artifact

    def artifact(self, artifact_id: str, workspace_id: str | None = None) -> dict | None:
        with self.lock:
            if workspace_id:
                return self._one("SELECT * FROM artifacts WHERE id = ? AND workspace_id = ?", (artifact_id, workspace_id))
            return self._one("SELECT * FROM artifacts WHERE id = ?", (artifact_id,))

    def artifacts(self, workspace_id: str) -> list[dict]:
        with self.lock:
            return self._all(
                "SELECT id, workspace_id, kind, title, source_versions, config_json, created_at FROM artifacts WHERE workspace_id = ? ORDER BY created_at DESC",
                (workspace_id,),
            )

    def delete_source(self, source_id: str, workspace_id: str) -> None:
        source = self.source(source_id, workspace_id)
        if not source:
            return
        with self.lock:
            self.db.execute("DELETE FROM chunks_fts WHERE source_id = ?", (source_id,))
            self.db.execute("DELETE FROM sources WHERE id = ?", (source_id,))
            self.db.commit()
        if source["file_key"]:
            path = self.files / source["file_key"]
            if path.exists():
                path.unlink()
