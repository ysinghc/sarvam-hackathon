"""Shared shapes for Study Studio sources, maps and chat."""

from pydantic import BaseModel, Field


class WorkspaceIn(BaseModel):
    title: str = Field(default="My study notes", max_length=120)


class PasteIn(BaseModel):
    title: str = Field(default="Pasted notes", max_length=120)
    text: str = Field(min_length=1, max_length=200_000)
    language: str = ""


class ArtifactIn(BaseModel):
    kind: str = "mindmap"
    source_ids: list[str] = Field(default_factory=list)
    language: str = "en-IN"
    focus: str = Field(default="", max_length=400)
    depth: int = Field(default=4, ge=2, le=4)


class ChatTurn(BaseModel):
    role: str
    text: str = Field(max_length=4000)


class ChatIn(BaseModel):
    question: str = Field(min_length=1, max_length=2000)
    source_ids: list[str] = Field(default_factory=list)
    focus_topic_id: str | None = None
    focus_label: str | None = Field(default=None, max_length=120)
    evidence_ids: list[str] = Field(default_factory=list, max_length=12)
    language: str = "en-IN"
    history: list[ChatTurn] = Field(default_factory=list, max_length=8)


class Citation(BaseModel):
    source_id: str
    source_title: str
    chunk_id: str
    locator: str
    excerpt: str


class MapNode(BaseModel):
    id: str
    parent_id: str | None
    label: str
    summary: str = ""
    topic_id: str
    evidence_ids: list[str] = Field(default_factory=list)
    children: list["MapNode"] = Field(default_factory=list)


MapNode.model_rebuild()
