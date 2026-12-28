"""Heading-aware chunks, a topic tree, and lexical search over stored sources."""

from __future__ import annotations

import json
import re

from .ingest import Block, heading_is_noise
from .store import StudyStore, new_id

CHUNK_CHARS = 1800
OVERLAP = 240
WORD = re.compile(r"[0-9A-Za-z\u0900-\u0D7F]+", re.UNICODE)


def index_source(store: StudyStore, workspace_id: str, source_id: str, blocks: list[Block]) -> None:
    stored_blocks = []
    for ordinal, block in enumerate(blocks, start=1):
        stored_blocks.append(
            {
                "id": new_id("blk"),
                "source_id": source_id,
                "ordinal": ordinal,
                "kind": block.kind,
                "text": block.text,
                "locator": block.locator or (f"page {block.page}" if block.page else "notes"),
                "page": block.page,
                "level": block.level,
                "verified": 1 if block.verified else 0,
            }
        )
    chunks = make_chunks(source_id, stored_blocks)
    topics = make_topics(workspace_id, source_id, stored_blocks, chunks)
    store.replace_index(source_id, workspace_id, stored_blocks, chunks, topics)


def make_chunks(source_id: str, blocks: list[dict]) -> list[dict]:
    chunks: list[dict] = []
    path: list[str] = []
    current: list[dict] = []
    size = 0

    def flush(keep_tail: bool) -> None:
        nonlocal current, size
        if not current:
            return
        text = "\n".join(block["text"] for block in current).strip()
        if text:
            pages = [block["page"] for block in current if block["page"]]
            chunks.append(
                {
                    "id": new_id("chk"),
                    "source_id": source_id,
                    "section_path": " / ".join(path) if path else "Notes",
                    "block_ids": json.dumps([block["id"] for block in current]),
                    "text": text,
                    "page_start": min(pages) if pages else None,
                    "page_end": max(pages) if pages else None,
                }
            )
        if keep_tail and current:
            tail, kept = [], 0
            for block in reversed(current):
                tail.append(block)
                kept += len(block["text"])
                if kept >= OVERLAP:
                    break
            current = list(reversed(tail))
            size = sum(len(block["text"]) for block in current)
        else:
            current, size = [], 0

    for block in blocks:
        if block["kind"] == "heading":
            flush(False)
            level = max(1, block["level"] or 1)
            path = path[: level - 1] + [block["text"]]
        current.append(block)
        size += len(block["text"])
        limit = 700 if not path else CHUNK_CHARS
        if size >= limit and block["kind"] != "heading":
            flush(True)
    flush(False)
    return chunks


def make_topics(workspace_id: str, source_id: str, blocks: list[dict], chunks: list[dict]) -> list[dict]:
    topics: list[dict] = []
    stack: list[dict] = []
    source_chunks = chunks

    def evidence_for(label: str) -> list[str]:
        hits = [chunk["id"] for chunk in source_chunks if label.lower() in chunk["section_path"].lower() or label.lower() in chunk["text"].lower()]
        return hits[:6] or [chunk["id"] for chunk in source_chunks[:2]]

    headings = [block for block in blocks if block["kind"] == "heading"]
    if not headings:
        root_id = new_id("top")
        summary = " ".join(block["text"] for block in blocks[:6])[:280]
        topics.append(
            {
                "id": root_id,
                "workspace_id": workspace_id,
                "source_id": source_id,
                "parent_id": None,
                "label": "Notes",
                "summary": summary,
                "evidence_ids": json.dumps([chunk["id"] for chunk in source_chunks[:6]]),
                "depth": 0,
                "ordinal": 0,
            }
        )
        for index, chunk in enumerate(source_chunks, start=1):
            excerpt = " ".join(chunk["text"].split())
            label = excerpt[:72].rstrip(" ,;:") or chunk["section_path"][:80] or "Passage"
            topics.append(
                {
                    "id": new_id("top"),
                    "workspace_id": workspace_id,
                    "source_id": source_id,
                    "parent_id": root_id,
                    "label": label,
                    "summary": excerpt[:220],
                    "evidence_ids": json.dumps([chunk["id"]]),
                    "depth": 1,
                    "ordinal": index,
                }
            )
        return topics

    root = {
        "id": new_id("top"),
        "workspace_id": workspace_id,
        "source_id": source_id,
        "parent_id": None,
        "label": headings[0]["text"][:80],
        "summary": "",
        "evidence_ids": json.dumps(evidence_for(headings[0]["text"])),
        "depth": 0,
        "ordinal": 0,
    }
    topics.append(root)
    stack = [root]
    seen = {headings[0]["text"].strip().lower()}
    ordinal = 1
    for heading in headings[1:]:
        label = heading["text"][:80]
        key = label.strip().lower()
        if key in seen:
            continue
        seen.add(key)
        numbered = bool(re.match(r"^\d+(?:\.\d+){0,3}\s+\S", heading["text"]))
        level = max(1, heading["level"] or 1) if numbered else stack[-1]["depth"] + 1
        while len(stack) > level:
            stack.pop()
        parent = stack[-1]
        topic = {
            "id": new_id("top"),
            "workspace_id": workspace_id,
            "source_id": source_id,
            "parent_id": parent["id"],
            "label": label,
            "summary": "",
            "evidence_ids": json.dumps(evidence_for(heading["text"])),
            "depth": parent["depth"] + 1,
            "ordinal": ordinal,
        }
        ordinal += 1
        topics.append(topic)
        stack.append(topic)
    summaries = section_summaries(blocks)
    for topic in topics:
        topic["summary"] = summaries.get(topic["label"], topic["summary"] or topic["label"])[:280]
        topic.setdefault("ordinal", 0)
    return topics


SUMMARY_BUDGET = 36000
SECTION_CHARS = 700


def hierarchical_summaries(chunks: list[dict], budget: int = SUMMARY_BUDGET) -> list[dict]:
    """Cover every chunk by grouping, then merging, section summaries."""
    groups: list[dict] = []
    index: dict[str, dict] = {}
    for chunk in chunks:
        path = " ".join((chunk.get("section_path") or "Notes").split())
        group = index.get(path)
        if group is None:
            group = {"path": path, "texts": [], "evidence_ids": [], "pages": []}
            index[path] = group
            groups.append(group)
        group["texts"].append(chunk["text"])
        group["evidence_ids"].append(chunk["id"])
        if chunk.get("page_start"):
            group["pages"].append(chunk["page_start"])
    sections = []
    for group in groups:
        if not usable_section_path(group["path"]):
            continue
        text = " ".join(" ".join(part.split()) for part in group["texts"])
        tables = [part for part in group["texts"] if looks_numeric_support(part)]
        sections.append(
            {
                "path": group["path"],
                "summary": text[:SECTION_CHARS],
                "evidence_ids": group["evidence_ids"],
                "page": min(group["pages"]) if group["pages"] else None,
                "supporting": " ".join(tables)[:280],
            }
        )
    if not sections:
        sections = [
            {
                "path": group["path"],
                "summary": " ".join(" ".join(part.split()) for part in group["texts"])[:SECTION_CHARS],
                "evidence_ids": group["evidence_ids"],
                "page": min(group["pages"]) if group["pages"] else None,
                "supporting": "",
            }
            for group in groups
        ]
    packed = json.dumps(sections, ensure_ascii=False)
    chars = SECTION_CHARS
    while len(packed) > budget and chars > 240:
        chars = max(240, chars // 2)
        for section in sections:
            section["summary"] = section["summary"][:chars]
        packed = json.dumps(sections, ensure_ascii=False)
    while len(packed) > budget and len(sections) > 1:
        merged = merge_sections(sections)
        if len(merged) >= len(sections):
            merged = merge_pairs(sections)
        if len(merged) >= len(sections):
            break
        sections = merged
        packed = json.dumps(sections, ensure_ascii=False)
    return collapse_paths(sections)


def usable_section_path(path: str) -> bool:
    parts = [part.strip() for part in (path or "").split(" / ") if part.strip()]
    if not parts or parts == ["Notes"]:
        return True
    return not any(heading_is_noise(part) for part in parts)


def collapse_paths(sections: list[dict]) -> list[dict]:
    collapsed: list[dict] = []
    index: dict[str, dict] = {}
    for section in sections:
        current = index.get(section["path"])
        if current is None:
            copy = dict(section)
            index[section["path"]] = copy
            collapsed.append(copy)
            continue
        current["summary"] = (current["summary"] + " " + section["summary"])[:SECTION_CHARS]
        current["evidence_ids"] = list(dict.fromkeys(current["evidence_ids"] + section["evidence_ids"]))
        current["supporting"] = ((current.get("supporting") or "") + " " + (section.get("supporting") or ""))[:280]
    return collapsed


def merge_sections(sections: list[dict]) -> list[dict]:
    merged: list[dict] = []
    for section in sections:
        parent = section["path"].rsplit(" / ", 1)[0] if " / " in section["path"] else section["path"]
        if merged and (merged[-1]["path"] == parent or merged[-1]["path"].startswith(parent)):
            current = merged[-1]
            current["summary"] = (current["summary"] + " " + section["summary"])[:SECTION_CHARS]
            current["evidence_ids"] = list(dict.fromkeys(current["evidence_ids"] + section["evidence_ids"]))
            if section.get("supporting"):
                current["supporting"] = ((current.get("supporting") or "") + " " + section["supporting"])[:280]
            if current["path"] != parent and " / " in current["path"]:
                current["path"] = parent
        else:
            merged.append(dict(section))
    if len(merged) == len(sections) and len(sections) > 1:
        half = max(1, len(sections) // 2)
        return merge_pairs(sections[:half]) + merge_pairs(sections[half:])
    return merged


def merge_pairs(sections: list[dict]) -> list[dict]:
    if len(sections) <= 1:
        return sections
    out = []
    for index in range(0, len(sections), 2):
        left = dict(sections[index])
        if index + 1 < len(sections):
            right = sections[index + 1]
            left["path"] = left["path"] if left["path"] == right["path"] else f"{left['path']} · {right['path']}"
            left["summary"] = (left["summary"] + " " + right["summary"])[:SECTION_CHARS]
            left["evidence_ids"] = list(dict.fromkeys(left["evidence_ids"] + right["evidence_ids"]))
            left["supporting"] = ((left.get("supporting") or "") + " " + (right.get("supporting") or ""))[:280]
        out.append(left)
    return out


def looks_numeric_support(text: str) -> bool:
    sample = " ".join(text.split())[:160]
    digits = sum(ch.isdigit() for ch in sample)
    letters = sum(ch.isalpha() for ch in sample)
    return digits >= 4 and digits >= letters


def section_summaries(blocks: list[dict]) -> dict[str, str]:
    found: dict[str, list[str]] = {}
    current = ""
    for block in blocks:
        if block["kind"] == "heading":
            current = block["text"]
            found.setdefault(current, [])
        elif current and block["kind"] in {"text", "table", "equation"}:
            found[current].append(block["text"])
    return {label: " ".join(parts)[:280] for label, parts in found.items()}


STOP = {
    "a", "an", "the", "is", "are", "was", "were", "what", "which", "who", "whom", "why", "how",
    "of", "in", "on", "to", "for", "and", "or", "with", "from", "by", "about", "does", "do",
    "did", "can", "could", "please", "tell", "me", "this", "that", "these", "those",
}


def fts_query(question: str) -> str:
    words = WORD.findall(question)
    cleaned = [word for word in words if len(word) > 1 and word.lower() not in STOP][:12]
    return " OR ".join(cleaned)


def citations_for(store: StudyStore, chunks: list[dict]) -> list[dict]:
    citations = []
    for chunk in chunks:
        source = store.source(chunk["source_id"])
        if not source:
            continue
        locator = chunk["section_path"]
        if chunk["page_start"]:
            locator = f"page {chunk['page_start']}" + (f"–{chunk['page_end']}" if chunk["page_end"] and chunk["page_end"] != chunk["page_start"] else "")
            if chunk["section_path"]:
                locator += f" · {chunk['section_path']}"
        citations.append(
            {
                "source_id": source["id"],
                "source_title": source["title"],
                "chunk_id": chunk["id"],
                "locator": locator,
                "excerpt": chunk["text"][:280],
            }
        )
    return citations
