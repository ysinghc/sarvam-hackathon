"""Deterministic diagram explorer: validate a graph, then navigate it without a model."""

from __future__ import annotations

import hashlib
import json
import re
import time
import unicodedata
import uuid
from collections import deque
from copy import deepcopy
from dataclasses import dataclass, field
from pathlib import Path

SCHEMA_VERSION = 1
MAX_NODES = 50
MAX_EDGES = 100
MAX_TEXT = 400
MAX_ARTIFACT = 80_000
MAX_HISTORY = 40
KEEP_SECONDS = 24 * 60 * 60
MAX_KEPT = 500
VOICE_SECONDS = 200
DIRECTIONS = {"directed", "undirected"}
ACTIONS = {
    "overview",
    "list_components",
    "select_component",
    "next_component",
    "previous_component",
    "connections",
    "follow_edge",
    "follow_path",
    "back",
    "repeat",
    "explain_component",
    "find_component",
}
ID_OK = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,39}$")
FIXTURES = Path(__file__).parent / "explorer_fixtures"
PHRASES = json.loads((Path(__file__).parent / "explorer_phrases.json").read_text(encoding="utf-8"))
ENDINGS = (".", "?", "!", "।", "॥")


class GraphError(ValueError):
    """The artifact is not a usable diagram graph."""


def clip(text: object, limit: int = MAX_TEXT) -> str:
    return re.sub(r"\s+", " ", str(text or "")).strip()[:limit]


def fold(text: object) -> str:
    """Lower case, without punctuation, so that spoken and typed names compare."""
    normal = unicodedata.normalize("NFKC", clip(text)).lower()
    kept = "".join(c if unicodedata.category(c)[0] in "LMN" else " " for c in normal)
    return " ".join(kept.split())


def _bbox(value: object) -> list[float] | None:
    if value in (None, "", []):
        return None
    if not isinstance(value, (list, tuple)) or len(value) != 4:
        raise GraphError("A bounding box must have four numbers.")
    try:
        box = [float(edge) for edge in value]
    except (TypeError, ValueError):
        raise GraphError("A bounding box must have four numbers.") from None
    if any(not 0 <= edge <= 1 for edge in box) or box[0] >= box[2] or box[1] >= box[3]:
        raise GraphError("A bounding box is outside the picture.")
    return [round(edge, 4) for edge in box]


def _list(value: object) -> list:
    return value if isinstance(value, list) else []


def validate_graph(raw: object, source: dict | None = None, language: str | None = None) -> dict:
    """Return a cleaned graph. Model statuses are ignored; the backend assigns them later."""
    if not isinstance(raw, dict):
        raise GraphError("The diagram graph must be a JSON object.")
    if raw.get("schemaVersion") != SCHEMA_VERSION:
        raise GraphError("This diagram graph uses an unknown schema version.")
    if raw.get("kind") != "diagram":
        raise GraphError("This explorer only accepts diagram graphs.")
    nodes_in = raw.get("nodes")
    edges_in = raw.get("edges")
    if not isinstance(nodes_in, list) or not isinstance(edges_in, list):
        raise GraphError("The graph needs a nodes list and an edges list.")
    if len(nodes_in) > MAX_NODES or len(edges_in) > MAX_EDGES:
        raise GraphError("This diagram has too many parts to explore safely.")

    nodes = []
    seen = set()
    for item in nodes_in:
        if not isinstance(item, dict):
            raise GraphError("Each component must be an object.")
        node_id = clip(item.get("id"), 40)
        label = clip(item.get("label"), 120)
        if not ID_OK.fullmatch(node_id) or not label:
            raise GraphError("Each component needs a short id and a visible label.")
        if node_id in seen:
            raise GraphError("Component ids must be unique.")
        seen.add(node_id)
        aliases = [clip(alias, 120) for alias in _list(item.get("aliases")) if clip(alias)]
        evidence = item.get("evidence") if isinstance(item.get("evidence"), dict) else {}
        nodes.append(
            {
                "id": node_id,
                "label": label,
                "aliases": aliases[:8],
                "description": clip(item.get("description"), 600),
                "evidence": {
                    "visibleLabel": clip(evidence.get("visibleLabel") or label, 120),
                    "bbox": _bbox(evidence.get("bbox")),
                },
                "status": "verified",
            }
        )

    edges = []
    edge_ids = set()
    for item in edges_in:
        if not isinstance(item, dict):
            raise GraphError("Each connection must be an object.")
        edge_id = clip(item.get("id"), 40)
        start, end = clip(item.get("from"), 40), clip(item.get("to"), 40)
        direction = clip(item.get("direction") or "directed", 20)
        if not ID_OK.fullmatch(edge_id) or edge_id in edge_ids:
            raise GraphError("Each connection needs a unique short id.")
        if start not in seen or end not in seen:
            raise GraphError("A connection points at a missing component.")
        if start == end:
            raise GraphError("A connection cannot start and end on the same component.")
        if direction not in DIRECTIONS:
            raise GraphError("A connection must be directed or undirected.")
        edge_ids.add(edge_id)
        edges.append(
            {
                "id": edge_id,
                "from": start,
                "to": end,
                "relation": clip(item.get("relation") or "connects to", 80),
                "sentence": clip(item.get("sentence"), 300),
                "direction": direction,
                "evidence": clip(item.get("evidence") or "Shown in the diagram", 200),
                "status": "verified",
            }
        )

    source_in = raw.get("source") if isinstance(raw.get("source"), dict) else {}
    source = source or {}
    spoken_in = language or raw.get("language") or "en-IN"
    graph = {
        "schemaVersion": SCHEMA_VERSION,
        "kind": "diagram",
        "title": clip(raw.get("title") or source.get("caption") or "Diagram", 120) or "Diagram",
        "language": spoken_in if spoken_in in PHRASES else "en-IN",
        "source": {
            "page": int(source.get("page") or source_in.get("page") or 1),
            "partIndex": int(source.get("partIndex") if source.get("partIndex") is not None else source_in.get("partIndex") or 0),
            "bbox": _bbox(source.get("bbox") or source_in.get("bbox")) or [0, 0, 1, 1],
        },
        "overview": clip(raw.get("overview") or "A labelled diagram.", 600),
        "nodes": nodes,
        "edges": edges,
        "limitations": [clip(item, 200) for item in _list(raw.get("limitations")) if clip(item)][:12],
        "provenance": raw.get("provenance") if isinstance(raw.get("provenance"), dict) else {},
    }
    packed = json.dumps(graph, ensure_ascii=False)
    if len(packed.encode()) > MAX_ARTIFACT:
        raise GraphError("The diagram graph is too large.")
    if not nodes:
        raise GraphError("No labelled components were found in this picture.")
    return graph


def apply_checks(graph: dict, node_ok: dict[str, bool], edge_ok: dict[str, bool]) -> dict:
    """Mark disputed items uncertain so traversal cannot use them. Anything unchecked is uncertain."""
    checked = deepcopy(graph)
    omitted = []
    labels = {node["id"]: node["label"] for node in checked["nodes"]}
    for node in checked["nodes"]:
        node["status"] = "verified" if node_ok.get(node["id"], False) else "uncertain"
        if node["status"] != "verified":
            omitted.append(node["label"])
    verified = {node["id"] for node in checked["nodes"] if node["status"] == "verified"}
    for edge in checked["edges"]:
        good = edge_ok.get(edge["id"], False) and edge["from"] in verified and edge["to"] in verified
        edge["status"] = "verified" if good else "uncertain"
        if not good:
            omitted.append(f"{labels[edge['from']]} → {labels[edge['to']]}")
    if omitted:
        note = clip("Left out because they could not be verified: " + ", ".join(omitted[:8]), 200)
        checked["limitations"] = [note, *checked["limitations"]][:12]
    return checked


def load_fixture(sample: str, part_index: int) -> dict | None:
    name = str(sample).rstrip("/").split("/")[-1]
    if not re.fullmatch(r"[a-z0-9-]+", name):
        return None
    path = FIXTURES / f"{name}.json"
    if not path.is_file():
        return None
    raw = json.loads(path.read_text(encoding="utf-8"))
    if raw["source"]["partIndex"] != part_index:
        return None
    return validate_graph(raw)


def verified_nodes(graph: dict) -> list[dict]:
    return [node for node in graph["nodes"] if node["status"] == "verified"]


def verified_edges(graph: dict) -> list[dict]:
    ids = {node["id"] for node in verified_nodes(graph)}
    return [edge for edge in graph["edges"] if edge["status"] == "verified" and edge["from"] in ids and edge["to"] in ids]


def node_by_id(graph: dict, node_id: str | None) -> dict | None:
    if not node_id:
        return None
    return next((node for node in graph["nodes"] if node["id"] == node_id), None)


def names_of(node: dict) -> list[str]:
    found = [node["label"], *node.get("aliases", []), node.get("evidence", {}).get("visibleLabel") or ""]
    return [name for name in (fold(item) for item in found) if name]


def match_nodes(graph: dict, query: str) -> list[dict]:
    wanted = fold(query)
    if not wanted:
        return []
    nodes = verified_nodes(graph)
    exact = [node for node in nodes if wanted in names_of(node)]
    if exact:
        return exact
    if len(wanted) < 2:
        return []
    return [node for node in nodes if any(wanted in name for name in names_of(node))]


def current_node(graph: dict, cursor: dict) -> dict | None:
    node = node_by_id(graph, cursor.get("nodeId"))
    return node if node and node["status"] == "verified" else None


def phrases(graph: dict) -> dict:
    return PHRASES.get(graph.get("language") or "en-IN", PHRASES["en-IN"])


def fill(template: str, **values: object) -> str:
    return re.sub(r"\{(\w+)\}", lambda m: str(values.get(m.group(1), m.group(0))), template)


def sentence(graph: dict, text: str) -> str:
    text = text.strip()
    if not text or text.endswith(ENDINGS):
        return text
    return text + phrases(graph)["end"]


def speak_list(graph: dict, labels: list[str]) -> str:
    if len(labels) <= 1:
        return "".join(labels)
    return ", ".join(labels[:-1]) + f" {phrases(graph)['and']} " + labels[-1]


def describe_node(graph: dict, node: dict) -> str:
    label, about = node["label"], node["description"]
    if not about:
        return f"{sentence(graph, label)} {phrases(graph)['no_description']}"
    if fold(about).startswith(fold(label) + " ") or fold(about) == fold(label):
        return sentence(graph, about)
    return f"{sentence(graph, label)} {sentence(graph, about)}"


def describe_edge(graph: dict, edge: dict) -> str:
    if edge.get("sentence"):
        return sentence(graph, edge["sentence"])
    words = phrases(graph)
    start, end = node_by_id(graph, edge["from"])["label"], node_by_id(graph, edge["to"])["label"]
    if edge["direction"] == "undirected":
        return fill(words["linked"], **{"from": start, "to": end})
    if graph.get("language", "en-IN") == "en-IN":
        return sentence(graph, f"{start} {edge['relation']} {end}")
    return fill(words["edge"], **{"from": start, "to": end})


def overview_lines(graph: dict) -> list[str]:
    words = phrases(graph)
    labels = [node["label"] for node in verified_nodes(graph)]
    title, about = graph["title"], graph["overview"]
    first = sentence(graph, about) if fold(about).startswith(fold(title)) else f"{sentence(graph, title)} {sentence(graph, about)}"
    lines = [first]
    if labels:
        key = "one_component" if len(labels) == 1 else "components"
        lines.append(fill(words[key], count=len(labels), list=speak_list(graph, labels)))
    else:
        lines.append(words["no_components"])
    if any(item["status"] != "verified" for item in [*graph["nodes"], *graph["edges"]]):
        lines.append(words["omitted"])
    return lines


def neighbors(graph: dict, node_id: str) -> dict:
    incoming, outgoing, undirected = [], [], []
    labels = {node["id"]: node["label"] for node in graph["nodes"]}
    for edge in verified_edges(graph):
        item = {
            "id": edge["id"],
            "from": edge["from"],
            "to": edge["to"],
            "fromLabel": labels[edge["from"]],
            "toLabel": labels[edge["to"]],
            "relation": edge["relation"],
            "sentence": describe_edge(graph, edge),
            "direction": edge["direction"],
        }
        if edge["direction"] == "undirected" and node_id in (edge["from"], edge["to"]):
            undirected.append(item)
        elif edge["from"] == node_id:
            outgoing.append(item)
        elif edge["to"] == node_id:
            incoming.append(item)
    return {"incoming": incoming, "outgoing": outgoing, "undirected": undirected}


def path_between(graph: dict, start: str, goal: str) -> list[tuple[str, dict]] | None:
    """The edges walked from start to goal, each with the node it arrives at."""
    walk: dict[str, tuple[str, dict] | None] = {start: None}
    queue = deque([start])
    edges = verified_edges(graph)
    while queue:
        here = queue.popleft()
        for edge in edges:
            nxt = None
            if edge["from"] == here:
                nxt = edge["to"]
            elif edge["direction"] == "undirected" and edge["to"] == here:
                nxt = edge["from"]
            if nxt and nxt not in walk:
                walk[nxt] = (here, edge)
                if nxt == goal:
                    steps = []
                    at = goal
                    while at != start:
                        before, used = walk[at]
                        steps.append((at, used))
                        at = before
                    return list(reversed(steps))
                queue.append(nxt)
    return None


def seg(text: str, node_id: str | None = None) -> dict:
    return {"text": text, "nodeId": node_id}


def node_seg(graph: dict, node: dict) -> dict:
    return seg(describe_node(graph, node), node["id"])


def link_segs(graph: dict, node: dict) -> list[dict]:
    links = neighbors(graph, node["id"])
    found = []
    for item in links["incoming"]:
        found.append(seg(item["sentence"], item["from"]))
    for item in links["outgoing"]:
        found.append(seg(item["sentence"], item["to"]))
    for item in links["undirected"]:
        found.append(seg(item["sentence"], item["to"] if item["from"] == node["id"] else item["from"]))
    return found or [seg(phrases(graph)["no_links"], node["id"])]


def all_segments(graph: dict) -> list[str]:
    """Every fixed line this graph can speak, for recording sample audio."""
    words = phrases(graph)
    fixed = [value for key, value in words.items() if key not in ("end", "and") and "{" not in value]
    lines = overview_lines(graph)
    lines += [describe_node(graph, node) for node in verified_nodes(graph)]
    lines += [describe_edge(graph, edge) for edge in verified_edges(graph)]
    return list(dict.fromkeys(lines + fixed))


def act(graph: dict, cursor: dict, action: str, args: dict | None = None) -> tuple[dict, dict]:
    """Run one explorer action. Returns (new_cursor, response)."""
    args = args or {}
    words = phrases(graph)
    cursor = {
        "nodeId": cursor.get("nodeId"),
        "history": list(cursor.get("history") or []),
        "lastAction": cursor.get("lastAction"),
        "lastSpoken": cursor.get("lastSpoken") or "",
        "lastSegments": list(cursor.get("lastSegments") or []),
    }
    action = clip(action, 40)
    nodes = verified_nodes(graph)
    here = current_node(graph, cursor)
    source_ref = {"page": graph["source"]["page"], "partIndex": graph["source"]["partIndex"], "title": graph["title"]}

    def reply(ok: bool, segments: list[dict], extra: dict | None = None, error: str | None = None) -> tuple[dict, dict]:
        payload = {
            "ok": ok,
            "spokenText": " ".join(item["text"] for item in segments),
            "segments": segments,
            "cursor": cursor,
            "result": extra or {},
            "sourceRefs": [source_ref],
        }
        if error:
            payload["errorCode"] = error
        return cursor, payload

    def refuse(key: str, error: str, extra: dict | None = None, **values: object) -> tuple[dict, dict]:
        return reply(False, [seg(fill(words[key], **values), cursor["nodeId"])], extra, error)

    def done(segments: list[dict], extra: dict, node_id: str | None) -> tuple[dict, dict]:
        if node_id != cursor["nodeId"] and cursor["lastAction"] is not None:
            cursor["history"] = [*cursor["history"], {"nodeId": cursor["nodeId"]}][-MAX_HISTORY:]
        cursor["nodeId"] = node_id
        cursor["lastAction"] = action
        cursor["lastSegments"] = segments
        cursor["lastSpoken"] = " ".join(item["text"] for item in segments)
        return reply(True, segments, extra)

    def resolve(node_id: object, query: object) -> tuple[dict | None, tuple[dict, dict] | None]:
        if node_id:
            found = node_by_id(graph, clip(node_id, 40))
            if not found:
                return None, refuse("not_found", "unknown_id")
            if found["status"] != "verified":
                return None, refuse("unverified", "unavailable")
            return found, None
        text = clip(query)
        if not text:
            return None, refuse("name_component", "invalid_args")
        matches = match_nodes(graph, text)
        if len(matches) == 1:
            return matches[0], None
        if matches:
            choices = [{"id": node["id"], "label": node["label"]} for node in matches[:6]]
            listed = speak_list(graph, [item["label"] for item in choices])
            return None, refuse("ambiguous", "ambiguous", {"choices": choices}, list=listed)
        wanted = fold(text)
        if wanted and any(node["status"] != "verified" and wanted in names_of(node) for node in graph["nodes"]):
            return None, refuse("unverified", "unavailable")
        return None, refuse("not_found", "unknown_id")

    def target_or_here() -> tuple[dict | None, tuple[dict, dict] | None]:
        if args.get("nodeId") or args.get("query") or args.get("label"):
            return resolve(args.get("nodeId"), args.get("query") or args.get("label"))
        if not here:
            return None, refuse("select_first", "invalid_args")
        return here, None

    if action not in ACTIONS:
        return refuse("unknown_action", "unknown_action")

    if action in {"overview", "list_components"}:
        labels = [node["label"] for node in nodes]
        extra = {"title": graph["title"], "count": len(nodes), "labels": labels, "limitations": graph["limitations"]}
        return done([seg(line) for line in overview_lines(graph)], extra, None)

    if action in {"select_component", "find_component"}:
        node, problem = resolve(args.get("nodeId"), args.get("query") or args.get("label"))
        if problem:
            return problem
        return done([node_seg(graph, node)], {"node": node}, node["id"])

    if action in {"next_component", "previous_component"}:
        if not nodes:
            return refuse("no_components", "unavailable")
        index = next((i for i, node in enumerate(nodes) if here and node["id"] == here["id"]), -1)
        step = 1 if action == "next_component" else -1
        nxt = (0 if step > 0 else len(nodes) - 1) if index < 0 else index + step
        if nxt < 0:
            return refuse("first", "out_of_bounds")
        if nxt >= len(nodes):
            return refuse("last", "out_of_bounds")
        chosen = nodes[nxt]
        return done([node_seg(graph, chosen)], {"node": chosen, "index": nxt + 1, "count": len(nodes)}, chosen["id"])

    if action == "connections":
        target, problem = target_or_here()
        if problem:
            return problem
        links = neighbors(graph, target["id"])
        lines = link_segs(graph, target)
        if any(links.values()):
            lines = [seg(words["links_intro"], target["id"]), *lines]
        return done(lines, {"node": target, **links}, target["id"])

    if action == "follow_edge":
        edge = next((item for item in verified_edges(graph) if item["id"] == clip(args.get("edgeId") or "", 40)), None)
        if not edge:
            return refuse("no_edge", "unknown_id")
        if not here:
            return refuse("select_first", "invalid_args")
        if here["id"] not in (edge["from"], edge["to"]):
            return refuse("no_edge", "invalid_args")
        backward = edge["direction"] == "directed" and here["id"] == edge["to"]
        if backward and args.get("backward") is not True:
            return refuse("reverse", "invalid_args")
        dest = node_by_id(graph, edge["to"] if here["id"] == edge["from"] else edge["from"])
        lines = [seg(describe_edge(graph, edge), dest["id"]), node_seg(graph, dest)]
        return done(lines, {"edge": edge, "node": dest}, dest["id"])

    if action == "follow_path":
        if not here:
            return refuse("select_first", "invalid_args")
        goal, problem = resolve(args.get("targetId"), args.get("query") or args.get("label"))
        if problem:
            return problem
        if goal["id"] == here["id"]:
            return refuse("same_place", "invalid_args")
        steps = path_between(graph, here["id"], goal["id"])
        if not steps:
            return refuse("no_path", "unavailable")
        path = [here["id"], *(at for at, _ in steps)]
        lines = [seg(words["path_intro"], here["id"])]
        lines += [seg(describe_edge(graph, edge), at) for at, edge in steps]
        lines.append(node_seg(graph, goal))
        names = [node_by_id(graph, node_id)["label"] for node_id in path]
        return done(lines, {"path": path, "labels": names, "node": goal}, goal["id"])

    if action == "explain_component":
        target, problem = target_or_here()
        if problem:
            return problem
        links = neighbors(graph, target["id"])
        lines = [node_seg(graph, target), *link_segs(graph, target)]
        return done(lines, {"node": target, "evidence": target["evidence"], **links}, target["id"])

    if action == "back":
        history = list(cursor["history"])
        if not history:
            return refuse("nothing_back", "out_of_bounds")
        previous = history.pop()
        cursor["history"] = history
        cursor["nodeId"] = previous.get("nodeId")
        cursor["lastAction"] = "back"
        node = current_node(graph, cursor)
        lines = [seg(words["back"], cursor["nodeId"])]
        lines += [node_seg(graph, node)] if node else [seg(overview_lines(graph)[0])]
        cursor["lastSegments"] = lines
        cursor["lastSpoken"] = " ".join(item["text"] for item in lines)
        return reply(True, lines, {"node": node})

    lines = cursor["lastSegments"] or [seg(overview_lines(graph)[0])]
    return reply(True, lines, {"node": here})


COMMANDS = [
    ("repeat", ["repeat", "again", "say that again", "दोहरा", "फिर से", "दुबारा", "दोबारा"]),
    ("back", ["go back", "back", "वापस", "पीछे जाओ"]),
    ("previous_component", ["previous", "before", "पिछला", "पहले वाला", "पिछले"]),
    ("next_component", ["next", "अगला", "आगे", "अगले"]),
    ("overview", ["overview", "whole diagram", "summary", "list", "पूरा चित्र", "सारांश", "सूची", "सभी भाग"]),
    ("connections", ["connection", "connections", "connect", "connected", "follows", "after", "leads", "संबंध", "जुड़", "के बाद", "कहाँ जाता"]),
    ("explain_component", ["explain", "describe", "what is", "tell me about", "समझा", "बताओ", "बताइए", "क्या है", "के बारे"]),
]
PATH_WORDS = ["path", "route", "way to", "how do i get", "रास्ता", "मार्ग", "तक कैसे"]


def mentioned(graph: dict, said: str) -> list[dict]:
    """Components named inside a spoken sentence, longest names first."""
    text = f" {fold(said)} "
    hits = []
    for node in verified_nodes(graph):
        best = max((len(name) for name in names_of(node) if len(name) > 1 and f" {name} " in text), default=0)
        if best:
            hits.append((best, node))
    if not hits:
        return []
    top = max(size for size, _ in hits)
    return [node for size, node in hits if size == top]


def interpret(graph: dict, said: str) -> tuple[str, dict] | None:
    """Turn a spoken command into one explorer action, or None when it is unclear."""
    text = fold(said)
    if not text:
        return None
    named = mentioned(graph, said)
    padded = f" {text} "
    has = lambda options: any(
        (f" {fold(option)} " in padded) if option.isascii() else (fold(option) in text) for option in options
    )
    target = {"nodeId": named[0]["id"]} if len(named) == 1 else {}
    if has(PATH_WORDS) and named:
        return "follow_path", {"targetId": named[0]["id"]} if len(named) == 1 else {"query": named[0]["label"]}
    for action, options in COMMANDS:
        if not has(options):
            continue
        if action in ("connections", "explain_component"):
            return action, target
        if action in ("next_component", "previous_component") and target:
            return "select_component", target
        return action, {}
    if target:
        return "select_component", target
    if named:
        shared = [name for name in names_of(named[0]) if f" {name} " in padded]
        return "find_component", {"query": max(shared, key=len)}
    return None


def source_hash(parts: list[bytes | str]) -> str:
    digest = hashlib.sha256()
    for part in parts:
        digest.update(part if isinstance(part, bytes) else str(part).encode())
        digest.update(b"\0")
    return digest.hexdigest()


def fresh_cursor() -> dict:
    return {"nodeId": None, "history": [], "lastAction": None, "lastSpoken": "", "lastSegments": []}


@dataclass
class Explorer:
    id: str
    owner: str
    kind: str
    source_hash: str
    source_meta: dict
    artifact: dict | None
    status: str
    cursor: dict
    revision: int = 0
    error_code: str | None = None
    created_at: float = field(default_factory=time.time)
    expires_at: float = field(default_factory=lambda: time.time() + KEEP_SECONDS)
    requests: dict = field(default_factory=dict)
    language: str = "en-IN"

    def public(self) -> dict:
        return {
            "schemaVersion": SCHEMA_VERSION,
            "explorerId": self.id,
            "kind": self.kind,
            "status": self.status,
            "artifact": self.artifact,
            "cursor": self.cursor,
            "revision": self.revision,
            "errorCode": self.error_code,
            "language": self.language,
            "source": self.source_meta,
        }


class Store:
    def __init__(self):
        self.explorers: dict[str, Explorer] = {}
        self.by_hash: dict[tuple[str, str], str] = {}
        self.voices: dict[str, dict] = {}

    def cleanup(self) -> None:
        now = time.time()
        dead = [key for key, item in list(self.explorers.items()) if item.expires_at <= now]
        for key in dead:
            self.drop(key)
        self.voices = {key: value for key, value in self.voices.items() if value["expires_at"] > now}

    def create(self, owner: str, digest: str, meta: dict, language: str) -> Explorer:
        self.cleanup()
        existing = self.by_hash.get((owner, digest))
        if existing and existing in self.explorers:
            return self.explorers[existing]
        item = Explorer(
            id=uuid.uuid4().hex,
            owner=owner,
            kind="diagram",
            source_hash=digest,
            source_meta=meta,
            artifact=None,
            status="pending",
            cursor=fresh_cursor(),
            language=language,
        )
        self.keep(item)
        return item

    def keep(self, item: Explorer) -> None:
        while len(self.explorers) >= MAX_KEPT:
            self.drop(next(iter(self.explorers)))
        self.explorers[item.id] = item
        self.by_hash.setdefault((item.owner, item.source_hash), item.id)

    def drop(self, explorer_id: str) -> None:
        item = self.explorers.pop(explorer_id, None)
        if item and self.by_hash.get((item.owner, item.source_hash)) == explorer_id:
            del self.by_hash[(item.owner, item.source_hash)]

    def get(self, explorer_id: str, owner: str | None = None) -> Explorer | None:
        self.cleanup()
        item = self.explorers.get(explorer_id)
        if not item:
            return None
        if owner is not None and item.owner != owner:
            return None
        return item

    def issue_voice(self, explorer: Explorer, token_hash: str) -> None:
        self.revoke(explorer.id)
        self.voices[token_hash] = {
            "explorer_id": explorer.id,
            "owner": explorer.owner,
            "expires_at": time.time() + VOICE_SECONDS,
        }

    def voice(self, token_hash: str) -> dict | None:
        self.cleanup()
        return self.voices.get(token_hash)

    def revoke(self, explorer_id: str) -> None:
        self.voices = {key: value for key, value in self.voices.items() if value["explorer_id"] != explorer_id}

    def delete(self, explorer_id: str, owner: str) -> bool:
        item = self.get(explorer_id, owner)
        if not item:
            return False
        self.drop(explorer_id)
        self.revoke(explorer_id)
        return True
