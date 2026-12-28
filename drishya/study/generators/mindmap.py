"""Build a semantic topic tree for Markmap and the accessible outline."""

from __future__ import annotations

import json
import logging
import re
from concurrent.futures import ThreadPoolExecutor

from ...describe import LANGUAGES
from ...sarvam import Sarvam
from ..ingest import heading_is_noise
from ..knowledge import hierarchical_summaries
from ..llm import has_model, think_json, using_stub
from ..prompts import MINDMAP, SYSTEM
from ..store import StudyStore

MAX_NODES = 80
MAX_BRANCHES = 16
SKIP_SECTIONS = {"notes", "references", "attention visualizations"}
log = logging.getLogger("drishya.study")
GARBAGE = re.compile(r"^[\d\s.,·×x+\-−–—()[\]/]+$")


def generate(store: StudyStore, workspace_id: str, source_ids: list[str], language: str, focus: str, depth: int) -> dict:
    topics = store.topics(workspace_id, source_ids)
    chunks = store.chunks(source_ids)
    if not topics and not chunks:
        raise ValueError("Add a source and wait until it is ready before making a map.")
    if has_model():
        tree = generate_semantic(chunks, language, focus, depth)
        used_model = True
        generation = "sarvam"
    else:
        tree = tree_from_topics(topics, depth)
        used_model = False
        generation = "outline"
    payload = flatten(tree)
    payload["used_model"] = used_model
    payload["generation"] = generation
    payload["language"] = language if language in LANGUAGES else "en-IN"
    return payload


def generate_semantic(chunks: list[dict], language: str, focus: str, depth: int) -> dict:
    if not chunks:
        raise ValueError("The selected sources have no passages to map.")
    sections = mapping_sections(chunks)
    language = language if language in LANGUAGES else "en-IN"
    known = {chunk["id"] for chunk in chunks}
    paper_title = paper_title_of(chunks)
    # Build the structure in the source's own language, then translate the finished tree.
    build_language = "en-IN" if language != "en-IN" and latin_label(" ".join(s.get("path") or "" for s in sections)) else language
    aliases = title_aliases(sections, build_language)
    prompt = MINDMAP.format(
        system=SYSTEM,
        branches=MAX_BRANCHES,
        depth=depth,
        limit=MAX_NODES,
        language=LANGUAGES.get(build_language, "English"),
        focus=focus or "the main ideas",
        outline=json.dumps(sections, ensure_ascii=False),
    )
    tree = None
    best_missing = None
    last_reply = {}
    long_enough = sum(len(chunk.get("text") or "") for chunk in chunks) > 240
    for attempt in range(3):
        asked = prompt
        if attempt:
            asked = prompt + "\nReturn one JSON object with a nodes array. Include one root, valid parent_id values, nested children for nested summaries, every major section, at least 3 concept nodes, and evidence_ids copied exactly from the summaries. Use parent_id, not parent_summary."
        try:
            last_reply = think_json(asked)
        except ValueError:
            if tree is not None:
                break
            raise
        candidate = tree_from_model(last_reply, known, chunks, depth)
        if candidate is not None:
            candidate = repair_tree(candidate, sections, chunks, aliases, paper_title)
        if candidate is None or (long_enough and count_nodes(candidate) < 3):
            log.warning(
                "Sarvam mind map JSON failed schema checks on attempt %s: %s",
                attempt + 1,
                json.dumps(last_reply, ensure_ascii=False)[:2000],
            )
            continue
        missing = missing_sections(candidate, sections, depth, aliases, paper_title)
        if best_missing is None or missing < best_missing:
            tree, best_missing = candidate, missing
        total = len(sections)
        if missing == 0 or (total >= 6 and missing <= max(1, total // 6)):
            break
        log.warning(
            "Sarvam mind map missed %s required sections on attempt %s: %s",
            missing,
            attempt + 1,
            json.dumps(last_reply, ensure_ascii=False)[:2000],
        )
    if tree is None:
        raise ValueError("Sarvam returned a mind map that could not be validated.")
    before = count_nodes(tree)
    tree = cover_sections(tree, sections, depth, aliases, paper_title)
    tree = repair_tree(tree, sections, chunks, aliases, paper_title)
    tree = dedupe_sections(tree, sections, aliases)
    tree = order_sections(tree, sections)
    tree = trim_depth(tree, 0, depth)
    if count_nodes(tree) > before:
        log.warning("Mind map coverage repair added %s missing section nodes", count_nodes(tree) - before)
    tree = ensure_evidence(tree, chunks)
    tree = cap(tree)
    if language != "en-IN":
        appendix = {section_title(s.get("path") or "").lower() for s in sections if re.match(r"^[A-H] [A-Z]{3}", section_title(s.get("path") or ""))}
        for node in walk_nodes(tree):
            if node["label"].lower() in appendix:
                node["label"] = node["label"][2:]
    return apply_language(tree, language)


def tree_from_topics(topics: list[dict], depth: int) -> dict:
    by_parent: dict[str | None, list[dict]] = {}
    for topic in topics:
        by_parent.setdefault(topic["parent_id"], []).append(topic)
    roots = by_parent.get(None, [])
    if len(roots) == 1:
        root = node_of(roots[0])
    else:
        root = {
            "id": "t0",
            "parent_id": None,
            "label": "Study map",
            "summary": "Topics from the selected sources.",
            "topic_id": "t0",
            "evidence_ids": [],
            "children": [],
        }
        roots = topics if not roots else roots
    if len(roots) == 1:
        root["children"] = grow(roots[0]["id"], by_parent, 1, depth)
    else:
        root["children"] = [attach(topic, by_parent, 1, depth) for topic in roots[:MAX_BRANCHES]]
    return ensure_tree_evidence(cap(root), topics)


def node_of(topic: dict) -> dict:
    evidence = topic["evidence_ids"]
    if isinstance(evidence, str):
        evidence = json.loads(evidence or "[]")
    return {
        "id": topic["id"],
        "parent_id": topic["parent_id"],
        "label": topic["label"],
        "summary": topic["summary"],
        "topic_id": topic["id"],
        "evidence_ids": evidence,
        "children": [],
    }


def grow(parent_id: str, by_parent: dict, level: int, depth: int) -> list[dict]:
    if level >= depth:
        return []
    return [attach(topic, by_parent, level, depth) for topic in by_parent.get(parent_id, [])[:MAX_BRANCHES]]


def attach(topic: dict, by_parent: dict, level: int, depth: int) -> dict:
    node = node_of(topic)
    node["children"] = grow(topic["id"], by_parent, level + 1, depth)
    return node


def cap(node: dict, seen: list[int] | None = None) -> dict:
    seen = seen or [0]
    seen[0] += 1
    kept = []
    for child in node.get("children", []):
        if seen[0] >= MAX_NODES:
            break
        kept.append(cap(child, seen))
    node["children"] = kept
    return node


def tree_from_model(reply: dict, known: set[str], chunks: list[dict], depth: int) -> dict | None:
    nodes = reply.get("nodes")
    if not isinstance(nodes, list) or not nodes:
        return None
    cleaned = []
    seen = set()
    for raw in nodes:
        if not isinstance(raw, dict):
            continue
        node_id = str(raw.get("id") or "").strip()
        label = clean_label(str(raw.get("label") or ""))
        if not node_id or not label or node_id in seen or is_garbage_label(label):
            continue
        parent_id = parent_ref(raw, node_id)
        raw_evidence = raw.get("evidence_ids")
        evidence = [known_evidence(item, known) for item in (raw_evidence if isinstance(raw_evidence, list) else [])]
        evidence = [item for item in evidence if item]
        cleaned.append(
            {
                "id": node_id,
                "parent_id": parent_id,
                "label": label[:80],
                "summary": clean_summary(str(raw.get("summary") or "")),
                "topic_id": node_id,
                "evidence_ids": evidence,
                "children": [],
            }
        )
        seen.add(node_id)
    if not cleaned:
        return None
    by_id = {node["id"]: node for node in cleaned}
    roots = [node for node in cleaned if node["parent_id"] is None]
    if not roots:
        cleaned[0]["parent_id"] = None
        roots = [cleaned[0]]
    root = roots[0]
    for extra in roots[1:]:
        extra["parent_id"] = root["id"]
    for node in cleaned:
        if node["id"] == root["id"]:
            node["parent_id"] = None
            continue
        parent_id = node["parent_id"]
        if parent_id not in by_id or parent_id == node["id"]:
            node["parent_id"] = root["id"]
    for node in cleaned:
        node["children"] = []
    for node in cleaned:
        if node["id"] != root["id"]:
            by_id[node["parent_id"]]["children"].append(node)
    if cycle(root, set()):
        for node in cleaned:
            node["children"] = []
            if node["id"] != root["id"]:
                node["parent_id"] = root["id"]
                root["children"].append(node)
    return cap(trim_depth(reparent_numbered(root), 0, depth))


def count_nodes(node: dict) -> int:
    return 1 + sum(count_nodes(child) for child in node.get("children") or [])


def clean_label(label: str) -> str:
    return " ".join(label.split())


def clean_summary(summary: str) -> str:
    text = " ".join(summary.split())
    cut = text.lower().find("evidence_ids")
    if cut >= 0:
        text = text[:cut].rstrip(" :,;[")
    return text[:280]


def parent_ref(raw: dict, node_id: str) -> str | None:
    parent = raw.get("parent_id")
    if parent not in (None, "", "null"):
        return str(parent)
    for key in ("parentId", "parent", "parent_summary"):
        alt = raw.get(key)
        if isinstance(alt, str) and re.fullmatch(r"[A-Za-z][\w-]{0,40}", alt.strip()) and alt.strip() != node_id:
            return alt.strip()
    return None


def known_evidence(item: object, known: set[str]) -> str | None:
    if not isinstance(item, str) or not item:
        return None
    if item in known:
        return item
    close = [candidate for candidate in known if len(candidate) == len(item) and sum(left != right for left, right in zip(candidate, item)) == 1]
    return close[0] if len(close) == 1 else None


def label_matches(label: str, title: str, aliases: dict[str, str] | None = None) -> bool:
    if similar_label(label, title):
        return True
    alias = (aliases or {}).get(section_title(title).lower()) or (aliases or {}).get(title.strip().lower())
    return bool(alias) and similar_label(label, alias)


def parent_evidence(sections: list[dict], section: dict) -> set[str]:
    parts = path_titles(section.get("path") or "")
    if len(parts) < 2:
        return set()
    parent_title = parts[-2]
    found: set[str] = set()
    for item in sections:
        item_parts = path_titles(item.get("path") or "")
        if item_parts and item_parts[-1] == parent_title and len(item_parts) == len(parts) - 1:
            found.update(item.get("evidence_ids") or [])
    return found


def node_covers(node: dict, section: dict, title: str, aliases: dict[str, str], parent_ids: set[str]) -> bool:
    if label_matches(node.get("label") or "", title, aliases):
        return True
    evidence = {item for item in section.get("evidence_ids") or [] if item}
    shared = evidence.intersection(node.get("evidence_ids") or [])
    if not shared:
        return False
    node_ids = set(node.get("evidence_ids") or [])
    if parent_ids and node_ids and node_ids <= parent_ids and not label_matches(node.get("label") or "", title, aliases):
        return False
    return True


def find_by_evidence(tree: dict, section: dict, parent: dict | None) -> dict | None:
    evidence = {item for item in section.get("evidence_ids") or [] if item}
    best = None
    best_score = 0
    for node in walk_nodes(tree):
        if node is tree or node is parent:
            continue
        node_ids = set(node.get("evidence_ids") or [])
        score = len(evidence.intersection(node_ids))
        if score and score * 2 >= len(node_ids) and score > best_score:
            best = node
            best_score = score
    return best


def title_aliases(sections: list[dict], language: str) -> dict[str, str]:
    if language == "en-IN":
        return {}
    titles = []
    seen = set()
    for section in sections:
        for title in path_titles(section.get("path") or ""):
            key = title.lower()
            if key and key not in seen and not skip_section(title, ""):
                seen.add(key)
                titles.append(title)
    if not titles:
        return {}
    lines = [f"t{index}\t{title}\t" for index, title in enumerate(titles)]
    translated = translate_lines(lines, language)
    aliases = {}
    by_id = {}
    for line in translated:
        parts = line.split("\t")
        if len(parts) >= 2:
            by_id[parts[0]] = parts[1].strip()
    for index, title in enumerate(titles):
        label = by_id.get(f"t{index}") or ""
        if label and not latin_label(label):
            aliases[title.lower()] = label
    return aliases


def paper_title_of(chunks: list[dict]) -> str:
    paths = [" ".join((chunk.get("section_path") or "").split()) for chunk in chunks]
    paths = [path for path in paths if path and path.lower() != "notes"]
    if not paths:
        return ""
    first = paths[0].split(" / ")[0]
    if first.lower() == "abstract" or re.match(r"^\d", first):
        return ""
    others = [path for path in paths if path != first]
    if not others:
        return ""
    wraps_all = all(path.startswith(first + " / ") for path in others)
    precedes_numbered = any(re.match(r"^\d", path) for path in others) and any(path.lower() == "abstract" for path in others)
    return section_title(first) if wraps_all or precedes_numbered else ""


def bind_section_evidence(tree: dict, sections: list[dict], aliases: dict[str, str]) -> dict:
    for node in walk_nodes(tree):
        if node is tree:
            continue
        current = {item for item in node.get("evidence_ids") or [] if item}
        for section in sections:
            parts = path_titles(section.get("path") or "")
            if not parts or skip_section(parts[-1], tree["label"]):
                continue
            if label_matches(node.get("label") or "", parts[-1], aliases):
                evidence = [item for item in section.get("evidence_ids") or [] if item]
                if evidence and (not current or current.intersection(evidence)):
                    node["evidence_ids"] = evidence[:6]
                break
    return tree


def align_labels(tree: dict, sections: list[dict], aliases: dict[str, str]) -> dict:
    for node in walk_nodes(tree):
        if node is tree:
            continue
        evidence = {item for item in node.get("evidence_ids") or [] if item}
        best = None
        best_score = 0
        for section in sections:
            score = len(evidence.intersection(section.get("evidence_ids") or []))
            if score > best_score:
                best = section
                best_score = score
        if not best or best_score == 0:
            continue
        parts = path_titles(best.get("path") or "")
        if len(parts) < 2:
            continue
        title = parts[-1]
        if label_matches(node.get("label") or "", title, aliases):
            continue
        if label_matches(node.get("label") or "", parts[-2], aliases):
            parent_ids = parent_evidence(sections, best)
            twin = any(other is not node and label_matches(other.get("label") or "", parts[-2], aliases) for other in walk_nodes(tree))
            if parent_ids and not twin:
                node["evidence_ids"] = sorted(parent_ids)[:6]
            else:
                node["label"] = (aliases.get(title.lower()) or title)[:80]
    return tree


def repair_tree(tree: dict, sections: list[dict], chunks: list[dict], aliases: dict[str, str], paper_title: str = "") -> dict:
    if unstructured_sections(sections):
        return drop_noise(ensure_evidence(tree, chunks))
    tree = bind_section_evidence(tree, sections, aliases)
    tree = ensure_evidence(tree, chunks)
    tree = align_labels(tree, sections, aliases)
    tree = reparent_numbered(tree)
    tree = reparent_sections(tree, sections, aliases)
    tree = drop_skipped(tree, sections, paper_title)
    tree = drop_noise(tree)
    if paper_title:
        tree["children"] = [child for child in tree.get("children") or [] if not similar_label(child.get("label") or "", paper_title)]
    return tree


def drop_skipped(tree: dict, sections: list[dict], paper_title: str = "") -> dict:
    skipped = set()
    for section in sections:
        parts = path_titles(section.get("path") or "")
        title = parts[-1] if parts else ""
        key = title.strip().lower().rstrip("-")
        if key in SKIP_SECTIONS or heading_is_noise(title) or is_garbage_label(title):
            skipped.update(section.get("evidence_ids") or [])

    def prune(node: dict) -> None:
        kept = []
        for child in node.get("children") or []:
            prune(child)
            label = child.get("label") or ""
            evidence = {item for item in child.get("evidence_ids") or [] if item}
            if skip_section(label, tree["label"]) or (paper_title and similar_label(label, paper_title)) or (evidence and evidence <= skipped):
                for grandchild in child.get("children") or []:
                    grandchild["parent_id"] = node["id"]
                    kept.append(grandchild)
                continue
            kept.append(child)
        node["children"] = kept

    prune(tree)
    return tree


def order_sections(tree: dict, sections: list[dict]) -> dict:
    if unstructured_sections(sections):
        return tree
    rank: dict[str, int] = {}
    for index, section in enumerate(sections):
        for item in section.get("evidence_ids") or []:
            rank.setdefault(item, index)

    def position(node: dict) -> int:
        hits = [rank[item] for item in node.get("evidence_ids") or [] if item in rank]
        return min(hits) if hits else len(sections)

    for node in walk_nodes(tree):
        children = node.get("children") or []
        if len(children) > 1 and all(position(child) < len(sections) for child in children):
            node["children"] = sorted(children, key=position)
    return tree


def dedupe_sections(tree: dict, sections: list[dict], aliases: dict[str, str]) -> dict:
    if unstructured_sections(sections):
        return tree
    keep: set[str] = set()
    drop: set[str] = set()
    for section in sections:
        parts = path_titles(section.get("path") or "")
        if not parts or skip_section(parts[-1], tree["label"]) or heading_is_noise(parts[-1]):
            continue
        title = parts[-1]
        parent_ids = parent_evidence(sections, section)
        matches = [
            node
            for node in walk_nodes(tree)
            if node is not tree and node_covers(node, section, title, aliases, parent_ids)
        ]
        if not matches:
            continue
        labeled = [node for node in matches if label_matches(node.get("label") or "", title, aliases)]
        chosen = labeled[0] if labeled else matches[0]
        keep.add(chosen["id"])
        chosen_ids = {node["id"] for node in walk_nodes(chosen)}
        for extra in matches:
            if extra["id"] == chosen["id"] or extra["id"] in chosen_ids or chosen["id"] in {node["id"] for node in walk_nodes(extra)}:
                continue
            same = extra in labeled or (
                chosen["id"].startswith("cover_") or extra["id"].startswith("cover_")
            ) or (latin_label(extra.get("label") or "") != latin_label(chosen.get("label") or "") and extra.get("parent_id") == chosen.get("parent_id"))
            if not same:
                continue
            drop.add(extra["id"])
            for grandchild in extra.get("children") or []:
                grandchild["parent_id"] = chosen["id"]
                chosen.setdefault("children", []).append(grandchild)
            extra["children"] = []
    drop -= keep
    if not drop:
        return tree

    def prune(node: dict) -> None:
        kept = []
        for child in node.get("children") or []:
            if child["id"] in drop:
                continue
            prune(child)
            kept.append(child)
        node["children"] = kept

    prune(tree)
    return tree


def numbered_prefix(label: str) -> str:
    match = re.match(r"^(\d+(?:\.\d+)*)\b", label.strip())
    return match.group(1) if match else ""


def reparent_numbered(tree: dict) -> dict:
    nodes: list[dict] = []

    def walk(node: dict) -> None:
        nodes.append(node)
        for child in node.get("children") or []:
            walk(child)

    walk(tree)
    by_prefix = {numbered_prefix(node["label"]): node for node in nodes if numbered_prefix(node["label"])}
    for node in nodes:
        prefix = numbered_prefix(node["label"])
        if "." not in prefix:
            continue
        parent = by_prefix.get(prefix.rsplit(".", 1)[0])
        if not parent or parent is node or node.get("parent_id") == parent["id"]:
            continue
        current = next((item for item in nodes if item["id"] == node.get("parent_id")), None)
        if current:
            current["children"] = [child for child in current.get("children") or [] if child["id"] != node["id"]]
        node["parent_id"] = parent["id"]
        parent.setdefault("children", []).append(node)
    return tree


def is_garbage_label(label: str) -> bool:
    if label.strip().lower() in {".", "..", "...", "…", "source title", "first main idea", "<document title>", "<topic>"}:
        return True
    if GARBAGE.match(label) or heading_is_noise(label):
        return True
    digits = sum(ch.isdigit() for ch in label)
    letters = sum(ch.isalpha() for ch in label)
    return digits >= 4 and digits > letters


def mapping_sections(chunks: list[dict]) -> list[dict]:
    sections = hierarchical_summaries(chunks)
    titled = [section for section in sections if (section.get("path") or "").strip().lower() != "notes"]
    if titled:
        title = paper_title_of(chunks)
        if title:
            for section in titled:
                head, _, rest = section["path"].partition(" / ")
                if rest and similar_label(head, title):
                    section["path"] = rest
        return titled
    if len(chunks) == 1:
        return split_unstructured(chunks[0], sections[0] if sections else None)
    return sections


def split_unstructured(chunk: dict, section: dict | None) -> list[dict]:
    text = " ".join((chunk.get("text") or "").split())
    evidence = [chunk["id"]]
    sentences = [part.strip() for part in re.split(r"(?<=[.!?])\s+", text) if part.strip()]
    groups: list[str] = []
    current: list[str] = []
    size = 0
    for sentence in sentences:
        current.append(sentence)
        size += len(sentence)
        if size >= 140:
            groups.append(" ".join(current))
            current, size = [], 0
    if current:
        if groups and size < 70:
            groups[-1] = (groups[-1] + " " + " ".join(current)).strip()
        else:
            groups.append(" ".join(current))
    if len(groups) < 2:
        return [section] if section else [{"path": "Notes", "summary": text[:900], "evidence_ids": evidence, "page": chunk.get("page_start"), "supporting": ""}]
    return [
        {
            "path": f"Notes / part {index}",
            "summary": part[:900],
            "evidence_ids": evidence,
            "page": chunk.get("page_start"),
            "supporting": "",
        }
        for index, part in enumerate(groups, start=1)
    ]


def unstructured_sections(sections: list[dict]) -> bool:
    return bool(sections) and all((section.get("path") or "").strip().lower().startswith("notes") for section in sections)


def missing_sections(tree: dict, sections: list[dict], depth: int, aliases: dict[str, str] | None = None, paper_title: str = "") -> int:
    if unstructured_sections(sections):
        return 0
    aliases = aliases or {}
    missing = 0
    for section in sections:
        parts = path_titles(section.get("path") or "")
        if not parts or len(parts) >= depth:
            continue
        title = parts[-1]
        if skip_section(title, tree["label"]) or heading_is_noise(title) or (paper_title and similar_label(title, paper_title)):
            continue
        hits = covering_levels(tree, section, title, aliases, sections)
        if not hits or (len(parts) >= 2 and max(hits) < 2):
            missing += 1
    return missing


def incomplete(tree: dict, sections: list[dict], depth: int, aliases: dict[str, str] | None = None, paper_title: str = "") -> bool:
    return missing_sections(tree, sections, depth, aliases, paper_title) > 0


def covering_levels(tree: dict, section: dict, title: str, aliases: dict[str, str] | None = None, sections: list[dict] | None = None) -> list[int]:
    aliases = aliases or {}
    parent_ids = parent_evidence(sections or [], section)
    hits: list[int] = []

    def walk(node: dict, level: int) -> None:
        if level > 0 and node_covers(node, section, title, aliases, parent_ids):
            hits.append(level)
        for child in node.get("children") or []:
            walk(child, level + 1)

    walk(tree, 0)
    return hits


def walk_nodes(tree: dict) -> list[dict]:
    found = [tree]
    for child in tree.get("children") or []:
        found.extend(walk_nodes(child))
    return found


def cover_sections(tree: dict, sections: list[dict], depth: int, aliases: dict[str, str] | None = None, paper_title: str = "") -> dict:
    if depth < 2 or unstructured_sections(sections):
        return tree
    aliases = aliases or {}
    ordered = sorted(sections, key=lambda section: len(path_titles(section.get("path") or "")))
    added = 0
    for section in ordered:
        parts = path_titles(section.get("path") or "")
        if not parts:
            continue
        title = parts[-1]
        if skip_section(title, tree["label"]) or heading_is_noise(title) or (paper_title and similar_label(title, paper_title)):
            continue
        if covering_levels(tree, section, title, aliases, sections):
            continue
        evidence = [item for item in section.get("evidence_ids") or [] if item]
        if not evidence:
            continue
        parent = tree if len(parts) == 1 else locate(tree, parts[:-1], aliases) or locate_by_evidence(tree, sections, parts[:-1], aliases)
        if parent is None and len(parts) < depth:
            parent = tree
            for title_part in parts[:-1]:
                found = find_label(tree, title_part, aliases)
                if found is None:
                    added += 1
                    found = {
                        "id": f"cover_{added}",
                        "parent_id": parent["id"],
                        "label": (aliases.get(title_part.lower()) or title_part)[:80],
                        "summary": (section.get("summary") or "")[:280],
                        "topic_id": f"cover_{added}",
                        "evidence_ids": evidence[:6],
                        "children": [],
                    }
                    parent.setdefault("children", []).append(found)
                parent = found
        if node_level(tree, parent["id"]) + 1 >= depth:
            continue
        if len(parent.get("children") or []) >= MAX_BRANCHES:
            continue
        added += 1
        node_id = f"cover_{added}"
        parent.setdefault("children", []).append(
            {
                "id": node_id,
                "parent_id": parent["id"],
                "label": (aliases.get(title.lower()) or title)[:80],
                "summary": (section.get("summary") or "")[:280],
                "topic_id": node_id,
                "evidence_ids": evidence[:6],
                "children": [],
            }
        )
    return tree


def path_titles(path: str) -> list[str]:
    return [section_title(part) for part in path.split(" / ") if part.strip()]


def skip_section(title: str, root_label: str) -> bool:
    key = title.strip().lower().rstrip("-")
    root = root_label.strip().lower()
    duplicate = key == root or (len(key) >= 12 and len(root) >= 12 and (root.startswith(key) or key.startswith(root[:-2])))
    return (not title) or key in SKIP_SECTIONS or duplicate or is_garbage_label(title)


def locate_by_evidence(tree: dict, sections: list[dict], titles: list[str], aliases: dict[str, str] | None = None) -> dict | None:
    if not titles:
        return tree
    aliases = aliases or {}
    wanted = titles[-1].strip().lower()
    parent_section = next((section for section in sections if path_titles(section.get("path") or "")[-1:] == [titles[-1]] or section_title(section.get("path") or "").lower() == wanted), None)
    evidence = set((parent_section or {}).get("evidence_ids") or [])
    best = None
    best_score = 0
    for node in walk_nodes(tree):
        if node is tree:
            continue
        node_ids = {item for item in node.get("evidence_ids") or [] if item}
        score = len(evidence.intersection(node_ids))
        if label_matches(node.get("label") or "", titles[-1], aliases):
            score += 3
        elif not node_ids or not node_ids <= evidence:
            score = 0
        if score > best_score:
            best = node
            best_score = score
    return best


def reparent_sections(tree: dict, sections: list[dict], aliases: dict[str, str] | None = None) -> dict:
    aliases = aliases or {}
    for section in sections:
        parts = path_titles(section.get("path") or "")
        if len(parts) < 2 or skip_section(parts[-1], tree["label"]):
            continue
        parent = locate(tree, parts[:-1], aliases) or locate_by_evidence(tree, sections, parts[:-1], aliases)
        child = find_label(tree, parts[-1], aliases) or find_by_evidence(tree, section, parent)
        if not child or not parent or child is parent or child.get("parent_id") == parent["id"]:
            continue
        if parent["id"] in {node["id"] for node in walk_nodes(child)}:
            continue
        current = next((node for node in walk_nodes(tree) if node["id"] == child.get("parent_id")), None)
        if current:
            current["children"] = [item for item in current.get("children") or [] if item["id"] != child["id"]]
        child["parent_id"] = parent["id"]
        parent.setdefault("children", []).append(child)
    return tree


def drop_noise(tree: dict) -> dict:
    kept = []
    seen = {tree["label"].strip().lower()}
    for child in tree.get("children") or []:
        label = (child.get("label") or "").strip()
        key = label.lower()
        if not label or heading_is_noise(label) or key in seen or skip_section(label, tree["label"] if tree.get("parent_id") is None else ""):
            continue
        seen.add(key)
        child["children"] = drop_noise(child).get("children") or []
        kept.append(child)
    tree["children"] = kept
    return tree


def latin_label(label: str) -> bool:
    letters = [ch for ch in label or "" if ch.isalpha()]
    if not letters:
        return False
    latin = sum(ch.isascii() for ch in letters)
    return latin / len(letters) >= 0.7


def apply_language(tree: dict, language: str) -> dict:
    if language == "en-IN":
        return tree
    nodes = [node for node in walk_nodes(tree) if latin_label(node.get("label") or "") or latin_label(node.get("summary") or "")]
    if not nodes:
        return tree
    lines = []
    for node in nodes:
        lines.append(f"{node['id']}\t{node.get('label') or ''}\t{node.get('summary') or ''}")
    for _attempt in range(2):
        translated = translate_lines(lines, language)
        if not translated:
            continue
        by_id = {}
        for line in translated:
            parts = line.split("\t")
            if len(parts) >= 2:
                by_id[parts[0]] = parts
        for node in nodes:
            parts = by_id.get(node["id"])
            if not parts:
                continue
            if parts[1].strip() and not latin_label(parts[1]):
                node["label"] = re.sub(r"(\d)\.\s+", r"\1.", parts[1].strip())[:80]
            if len(parts) > 2 and parts[2].strip() and not latin_label(parts[2]):
                node["summary"] = parts[2].strip()[:280]
        nodes = [node for node in walk_nodes(tree) if latin_label(node.get("label") or "")]
        if not nodes:
            break
        lines = [f"{node['id']}\t{node.get('label') or ''}\t{node.get('summary') or ''}" for node in nodes]
    leftover = [node.get("label") or "" for node in walk_nodes(tree) if latin_label(node.get("label") or "")]
    if leftover:
        log.warning("Mind map still has %s labels outside %s: %s", len(leftover), language, ", ".join(leftover[:8]))
    return tree


def script_matches(tree: dict, language: str) -> bool:
    ranges = {
        "hi-IN": ("\u0900", "\u097f"),
        "mr-IN": ("\u0900", "\u097f"),
        "bn-IN": ("\u0980", "\u09ff"),
        "pa-IN": ("\u0a00", "\u0a7f"),
        "gu-IN": ("\u0a80", "\u0aff"),
        "od-IN": ("\u0b00", "\u0b7f"),
        "ta-IN": ("\u0b80", "\u0bff"),
        "te-IN": ("\u0c00", "\u0c7f"),
        "kn-IN": ("\u0c80", "\u0cff"),
        "ml-IN": ("\u0d00", "\u0d7f"),
    }
    bounds = ranges.get(language)
    if not bounds:
        return True
    letters = [ch for node in walk_nodes(tree) for ch in (node.get("label") or "") if ch.isalpha()]
    if not letters:
        return False
    hits = sum(bounds[0] <= ch <= bounds[1] for ch in letters)
    return hits / len(letters) >= 0.35


def translate_lines(lines: list[str], language: str) -> list[str]:
    items = []
    for line in lines:
        parts = line.split("\t")
        if len(parts) >= 2:
            items.append({"id": parts[0], "label": parts[1], "summary": parts[2] if len(parts) > 2 else ""})
    if items and not using_stub():
        try:
            client = Sarvam()
            def say(text: str, limit: int, heading: bool = False) -> str:
                if not text or not latin_label(text):
                    return text
                prefix = numbered_prefix(text) if heading else ""
                body = text[len(prefix):].strip() if prefix else text
                if body.isupper():
                    body = body.title()
                try:
                    if heading:
                        framed = client.translate(f"Topic: {body}", "en-IN", language)
                        _, colon, rest = framed.partition(":")
                        out = rest if colon and rest.strip() else client.translate(body, "en-IN", language)
                        out = " ".join(out.split()).rstrip("।.")
                    else:
                        out = " ".join(client.translate(body, "en-IN", language).split())
                except Exception as problem:
                    log.warning("Mind map translate API failed: %s", problem)
                    return text
                return f"{prefix} {out}".strip()[:limit]

            def one(item: dict) -> str:
                return f"{item['id']}\t{say(item['label'], 80, True)}\t{say(item['summary'], 280)}"

            with ThreadPoolExecutor(6) as pool:
                rows = list(pool.map(one, items))
            if any(not latin_label(row.split("\t")[1]) for row in rows):
                return rows
        except Exception as problem:
            log.warning("Mind map translate API failed: %s", problem)
    try:
        reply = think_json(
            "Translate every label and summary into "
            + LANGUAGES.get(language, language)
            + ". Write every label in that language's script. English labels are invalid. "
            + "Keep a technical name only when that language has no common translation. Keep each id unchanged. "
            + "Keep labels short. Return JSON "
            + '{"items":[{"id":"n0","label":"...","summary":"..."}]} only.\n'
            + json.dumps(items, ensure_ascii=False)
        )
        translated = reply.get("items")
        if isinstance(translated, list):
            rows = []
            changed = 0
            for item in translated:
                if not isinstance(item, dict) or not item.get("id"):
                    continue
                label = " ".join(str(item.get("label") or "").split())[:80]
                summary = " ".join(str(item.get("summary") or "").split())[:280]
                if label:
                    rows.append(f"{item['id']}\t{label}\t{summary}")
                    if not latin_label(label):
                        changed += 1
            if rows and changed:
                return rows
    except Exception as problem:
        log.warning("Mind map translation reply failed: %s", problem)
    return []


def tree_labels(tree: dict) -> set[str]:
    labels: set[str] = set()

    def collect(node: dict) -> None:
        labels.add(node["label"].strip().lower())
        labels.add(section_title(node["label"]).lower())
        for child in node.get("children") or []:
            collect(child)

    collect(tree)
    return labels


def locate(tree: dict, titles: list[str], aliases: dict[str, str] | None = None) -> dict | None:
    aliases = aliases or {}
    node = tree
    for title in titles:
        match = next((child for child in node.get("children") or [] if label_matches(child["label"], title, aliases)), None)
        if match is None:
            match = find_label(tree, title, aliases)
        if match is None:
            return None
        node = match
    return node


def find_label(node: dict, title: str, aliases: dict[str, str] | None = None) -> dict | None:
    aliases = aliases or {}
    if label_matches(node.get("label") or "", title, aliases) and node.get("parent_id") is not None:
        return node
    for child in node.get("children") or []:
        found = find_label(child, title, aliases)
        if found:
            return found
    return None


def similar_label(left: str, right: str) -> bool:
    return section_title(left).lower() == section_title(right).lower() or left.strip().lower() == right.strip().lower()


def node_level(tree: dict, node_id: str, level: int = 0) -> int:
    if tree["id"] == node_id:
        return level
    for child in tree.get("children") or []:
        found = node_level(child, node_id, level + 1)
        if found >= 0:
            return found
    return -1


def section_title(path: str) -> str:
    part = path.split(" / ")[-1].strip()
    part = re.sub(r"^\d+(?:\.\d+)*\s+", "", part)
    return part or path


def ensure_evidence(tree: dict, chunks: list[dict]) -> dict:
    known = {chunk["id"]: chunk for chunk in chunks}

    def walk(node: dict, inherited: list[str]) -> None:
        evidence = [item for item in node.get("evidence_ids") or [] if item in known]
        if not evidence:
            evidence = match_chunks(node.get("label") or "", chunks, node.get("summary") or "") or inherited or [chunks[0]["id"]]
        node["evidence_ids"] = evidence[:6]
        for child in node.get("children") or []:
            walk(child, node["evidence_ids"])

    walk(tree, [chunks[0]["id"]])
    return tree


def ensure_tree_evidence(tree: dict, topics: list[dict]) -> dict:
    fallback = []
    for topic in topics:
        evidence = topic["evidence_ids"]
        if isinstance(evidence, str):
            evidence = json.loads(evidence or "[]")
        fallback.extend(evidence)
    fallback = fallback[:6] or []

    def walk(node: dict, inherited: list[str]) -> None:
        if not node.get("evidence_ids"):
            node["evidence_ids"] = inherited or fallback
        for child in node.get("children") or []:
            walk(child, node["evidence_ids"])

    walk(tree, fallback)
    return tree


def match_chunks(label: str, chunks: list[dict], summary: str = "") -> list[str]:
    needle = label.lower()
    hits = [chunk["id"] for chunk in chunks if needle and needle in (chunk.get("text") or "").lower()]
    if hits:
        return hits[:6]
    words = [word for word in re.findall(r"[A-Za-z]{4,}", f"{label} {summary}".lower())]
    scored = []
    for chunk in chunks:
        text = (chunk.get("text") or "").lower()
        score = sum(word in text for word in words)
        if score:
            scored.append((score, chunk["id"]))
    scored.sort(reverse=True)
    return [chunk_id for _, chunk_id in scored[:6]]


def cycle(node: dict, path: set[str]) -> bool:
    if node["id"] in path:
        return True
    path.add(node["id"])
    for child in node["children"]:
        if cycle(child, path):
            return True
    path.remove(node["id"])
    return False


def trim_depth(node: dict, level: int, depth: int) -> dict:
    node["children"] = [] if level + 1 >= depth else [trim_depth(child, level + 1, depth) for child in node["children"]]
    return node


def flatten(tree: dict) -> dict:
    nodes = []

    def walk(node: dict, parent_id: str | None) -> dict:
        copy = {key: node[key] for key in ("id", "label", "summary", "topic_id", "evidence_ids")}
        copy["parent_id"] = parent_id
        copy["children"] = [walk(child, node["id"]) for child in node.get("children", [])]
        nodes.append({key: copy[key] for key in ("id", "parent_id", "label", "summary", "topic_id", "evidence_ids")})
        return copy

    nested = walk(tree, None)
    return {"root_id": nested["id"], "title": nested["label"], "tree": nested, "nodes": nodes}
