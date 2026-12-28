/** Deterministic diagram explorer. Mirrors drishya/explorer.py; tests keep the two in step. */

import PHRASES from "./explorer_phrases.json" with { type: "json" };

export { PHRASES };
export const SCHEMA_VERSION = 1;
const MAX_NODES = 50;
const MAX_EDGES = 100;
const MAX_TEXT = 400;
const MAX_ARTIFACT = 80_000;
const MAX_HISTORY = 40;
const DIRECTIONS = new Set(["directed", "undirected"]);
const ID_OK = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const ENDINGS = [".", "?", "!", "।", "॥"];
export const ACTIONS = new Set([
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
]);

export class GraphError extends Error {}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value : []);

export function clip(text, limit = MAX_TEXT) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  return [...flat].slice(0, limit).join("");
}

export function fold(text) {
  return clip(text).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, " ").split(" ").filter(Boolean).join(" ");
}

export function bbox(value) {
  if (value == null || value === "" || (Array.isArray(value) && !value.length)) return null;
  if (!Array.isArray(value) || value.length !== 4) throw new GraphError("A bounding box must have four numbers.");
  const box = value.map(Number);
  if (box.some((edge) => !Number.isFinite(edge))) throw new GraphError("A bounding box must have four numbers.");
  if (box.some((edge) => edge < 0 || edge > 1) || box[0] >= box[2] || box[1] >= box[3]) throw new GraphError("A bounding box is outside the picture.");
  return box.map((edge) => Math.round(edge * 10000) / 10000);
}

export function validateGraph(raw, source = {}, language = null) {
  if (!isObject(raw)) throw new GraphError("The diagram graph must be a JSON object.");
  if (raw.schemaVersion !== SCHEMA_VERSION) throw new GraphError("This diagram graph uses an unknown schema version.");
  if (raw.kind !== "diagram") throw new GraphError("This explorer only accepts diagram graphs.");
  if (!Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) throw new GraphError("The graph needs a nodes list and an edges list.");
  if (raw.nodes.length > MAX_NODES || raw.edges.length > MAX_EDGES) throw new GraphError("This diagram has too many parts to explore safely.");

  const seen = new Set();
  const nodes = raw.nodes.map((item) => {
    if (!isObject(item)) throw new GraphError("Each component must be an object.");
    const id = clip(item.id, 40);
    const label = clip(item.label, 120);
    if (!ID_OK.test(id) || !label) throw new GraphError("Each component needs a short id and a visible label.");
    if (seen.has(id)) throw new GraphError("Component ids must be unique.");
    seen.add(id);
    const evidence = isObject(item.evidence) ? item.evidence : {};
    return {
      id,
      label,
      aliases: list(item.aliases).map((alias) => clip(alias, 120)).filter(Boolean).slice(0, 8),
      description: clip(item.description, 600),
      evidence: { visibleLabel: clip(evidence.visibleLabel || label, 120), bbox: bbox(evidence.bbox) },
      status: "verified",
    };
  });

  const edgeIds = new Set();
  const edges = raw.edges.map((item) => {
    if (!isObject(item)) throw new GraphError("Each connection must be an object.");
    const id = clip(item.id, 40);
    const from = clip(item.from, 40);
    const to = clip(item.to, 40);
    const direction = clip(item.direction || "directed", 20);
    if (!ID_OK.test(id) || edgeIds.has(id)) throw new GraphError("Each connection needs a unique short id.");
    if (!seen.has(from) || !seen.has(to)) throw new GraphError("A connection points at a missing component.");
    if (from === to) throw new GraphError("A connection cannot start and end on the same component.");
    if (!DIRECTIONS.has(direction)) throw new GraphError("A connection must be directed or undirected.");
    edgeIds.add(id);
    return {
      id,
      from,
      to,
      relation: clip(item.relation || "connects to", 80),
      sentence: clip(item.sentence, 300),
      direction,
      evidence: clip(item.evidence || "Shown in the diagram", 200),
      status: "verified",
    };
  });

  const given = isObject(raw.source) ? raw.source : {};
  const spokenIn = language || raw.language || "en-IN";
  const graph = {
    schemaVersion: SCHEMA_VERSION,
    kind: "diagram",
    title: clip(raw.title || source.caption || "Diagram", 120) || "Diagram",
    language: PHRASES[spokenIn] ? spokenIn : "en-IN",
    source: {
      page: Number(source.page || given.page || 1),
      partIndex: Number(source.partIndex ?? given.partIndex ?? 0),
      bbox: bbox(source.bbox || given.bbox) || [0, 0, 1, 1],
    },
    overview: clip(raw.overview || "A labelled diagram.", 600),
    nodes,
    edges,
    limitations: list(raw.limitations).map((item) => clip(item, 200)).filter(Boolean).slice(0, 12),
    provenance: isObject(raw.provenance) ? raw.provenance : {},
  };
  if (new TextEncoder().encode(JSON.stringify(graph)).length > MAX_ARTIFACT) throw new GraphError("The diagram graph is too large.");
  if (!nodes.length) throw new GraphError("No labelled components were found in this picture.");
  return graph;
}

export function applyChecks(graph, nodeOk, edgeOk) {
  const checked = structuredClone(graph);
  const omitted = [];
  const labels = Object.fromEntries(checked.nodes.map((node) => [node.id, node.label]));
  for (const node of checked.nodes) {
    node.status = nodeOk[node.id] ? "verified" : "uncertain";
    if (node.status !== "verified") omitted.push(node.label);
  }
  const verified = new Set(checked.nodes.filter((node) => node.status === "verified").map((node) => node.id));
  for (const edge of checked.edges) {
    const good = edgeOk[edge.id] && verified.has(edge.from) && verified.has(edge.to);
    edge.status = good ? "verified" : "uncertain";
    if (!good) omitted.push(`${labels[edge.from]} → ${labels[edge.to]}`);
  }
  if (omitted.length) {
    checked.limitations = [clip(`Left out because they could not be verified: ${omitted.slice(0, 8).join(", ")}`, 200), ...checked.limitations].slice(0, 12);
  }
  return checked;
}

export const verifiedNodes = (graph) => graph.nodes.filter((node) => node.status === "verified");

export function verifiedEdges(graph) {
  const ids = new Set(verifiedNodes(graph).map((node) => node.id));
  return graph.edges.filter((edge) => edge.status === "verified" && ids.has(edge.from) && ids.has(edge.to));
}

const nodeById = (graph, id) => (id ? graph.nodes.find((node) => node.id === id) || null : null);

function namesOf(node) {
  return [node.label, ...(node.aliases || []), node.evidence?.visibleLabel || ""].map(fold).filter(Boolean);
}

function matchNodes(graph, query) {
  const wanted = fold(query);
  if (!wanted) return [];
  const nodes = verifiedNodes(graph);
  const exact = nodes.filter((node) => namesOf(node).includes(wanted));
  if (exact.length) return exact;
  if ([...wanted].length < 2) return [];
  return nodes.filter((node) => namesOf(node).some((name) => name.includes(wanted)));
}

function currentNode(graph, cursor) {
  const node = nodeById(graph, cursor.nodeId);
  return node && node.status === "verified" ? node : null;
}

export const phrases = (graph) => PHRASES[graph.language || "en-IN"] || PHRASES["en-IN"];

const fill = (template, values = {}) => template.replace(/\{(\w+)\}/g, (whole, key) => (key in values ? String(values[key]) : whole));

function sentence(graph, text) {
  const flat = text.trim();
  if (!flat || ENDINGS.some((end) => flat.endsWith(end))) return flat;
  return flat + phrases(graph).end;
}

function speakList(graph, labels) {
  if (labels.length <= 1) return labels.join("");
  return `${labels.slice(0, -1).join(", ")} ${phrases(graph).and} ${labels.at(-1)}`;
}

function describeNode(graph, node) {
  const { label, description: about } = node;
  if (!about) return `${sentence(graph, label)} ${phrases(graph).no_description}`;
  const said = fold(about);
  const name = fold(label);
  if (said.startsWith(`${name} `) || said === name) return sentence(graph, about);
  return `${sentence(graph, label)} ${sentence(graph, about)}`;
}

function describeEdge(graph, edge) {
  if (edge.sentence) return sentence(graph, edge.sentence);
  const words = phrases(graph);
  const from = nodeById(graph, edge.from).label;
  const to = nodeById(graph, edge.to).label;
  if (edge.direction === "undirected") return fill(words.linked, { from, to });
  if ((graph.language || "en-IN") === "en-IN") return sentence(graph, `${from} ${edge.relation} ${to}`);
  return fill(words.edge, { from, to });
}

function overviewLines(graph) {
  const words = phrases(graph);
  const labels = verifiedNodes(graph).map((node) => node.label);
  const first = fold(graph.overview).startsWith(fold(graph.title)) ? sentence(graph, graph.overview) : `${sentence(graph, graph.title)} ${sentence(graph, graph.overview)}`;
  const lines = [first];
  if (labels.length) lines.push(fill(words[labels.length === 1 ? "one_component" : "components"], { count: labels.length, list: speakList(graph, labels) }));
  else lines.push(words.no_components);
  if ([...graph.nodes, ...graph.edges].some((item) => item.status !== "verified")) lines.push(words.omitted);
  return lines;
}

function neighbors(graph, nodeId) {
  const links = { incoming: [], outgoing: [], undirected: [] };
  for (const edge of verifiedEdges(graph)) {
    const item = {
      id: edge.id,
      from: edge.from,
      to: edge.to,
      fromLabel: nodeById(graph, edge.from).label,
      toLabel: nodeById(graph, edge.to).label,
      relation: edge.relation,
      sentence: describeEdge(graph, edge),
      direction: edge.direction,
    };
    if (edge.direction === "undirected" && (edge.from === nodeId || edge.to === nodeId)) links.undirected.push(item);
    else if (edge.from === nodeId) links.outgoing.push(item);
    else if (edge.to === nodeId) links.incoming.push(item);
  }
  return links;
}

function pathBetween(graph, start, goal) {
  const walk = new Map([[start, null]]);
  const queue = [start];
  const edges = verifiedEdges(graph);
  while (queue.length) {
    const here = queue.shift();
    for (const edge of edges) {
      let next = null;
      if (edge.from === here) next = edge.to;
      else if (edge.direction === "undirected" && edge.to === here) next = edge.from;
      if (next && !walk.has(next)) {
        walk.set(next, [here, edge]);
        if (next === goal) {
          const steps = [];
          for (let at = goal; at !== start; at = walk.get(at)[0]) steps.unshift([at, walk.get(at)[1]]);
          return steps;
        }
        queue.push(next);
      }
    }
  }
  return null;
}

const seg = (text, nodeId = null) => ({ text, nodeId });
const nodeSeg = (graph, node) => seg(describeNode(graph, node), node.id);

function linkSegs(graph, node) {
  const links = neighbors(graph, node.id);
  const found = [
    ...links.incoming.map((item) => seg(item.sentence, item.from)),
    ...links.outgoing.map((item) => seg(item.sentence, item.to)),
    ...links.undirected.map((item) => seg(item.sentence, item.from === node.id ? item.to : item.from)),
  ];
  return found.length ? found : [seg(phrases(graph).no_links, node.id)];
}

export function allSegments(graph) {
  const fixed = Object.entries(phrases(graph)).filter(([key, value]) => key !== "end" && key !== "and" && !value.includes("{")).map(([, value]) => value);
  return [...new Set([
    ...overviewLines(graph),
    ...verifiedNodes(graph).map((node) => describeNode(graph, node)),
    ...verifiedEdges(graph).map((edge) => describeEdge(graph, edge)),
    ...fixed,
  ])];
}

export const freshCursor = () => ({ nodeId: null, history: [], lastAction: null, lastSpoken: "", lastSegments: [] });

export function act(graph, before, action, args = {}) {
  args = args || {};
  const words = phrases(graph);
  const cursor = {
    nodeId: before.nodeId ?? null,
    history: [...(before.history || [])],
    lastAction: before.lastAction ?? null,
    lastSpoken: before.lastSpoken || "",
    lastSegments: [...(before.lastSegments || [])],
  };
  action = clip(action, 40);
  const nodes = verifiedNodes(graph);
  const here = currentNode(graph, cursor);
  const sourceRef = { page: graph.source.page, partIndex: graph.source.partIndex, title: graph.title };
  const join = (segments) => segments.map((item) => item.text).join(" ");

  const reply = (ok, segments, extra = {}, error = null) => {
    const response = { ok, spokenText: join(segments), segments, cursor, result: extra, sourceRefs: [sourceRef] };
    if (error) response.errorCode = error;
    return { cursor, response };
  };
  const refuse = (key, error, extra = {}, values = {}) => reply(false, [seg(fill(words[key], values), cursor.nodeId)], extra, error);
  const done = (segments, extra, nodeId) => {
    if (nodeId !== cursor.nodeId && cursor.lastAction !== null) cursor.history = [...cursor.history, { nodeId: cursor.nodeId }].slice(-MAX_HISTORY);
    cursor.nodeId = nodeId;
    cursor.lastAction = action;
    cursor.lastSegments = segments;
    cursor.lastSpoken = join(segments);
    return reply(true, segments, extra);
  };
  const resolve = (nodeId, query) => {
    if (nodeId) {
      const found = nodeById(graph, clip(nodeId, 40));
      if (!found) return [null, refuse("not_found", "unknown_id")];
      if (found.status !== "verified") return [null, refuse("unverified", "unavailable")];
      return [found, null];
    }
    const text = clip(query);
    if (!text) return [null, refuse("name_component", "invalid_args")];
    const matches = matchNodes(graph, text);
    if (matches.length === 1) return [matches[0], null];
    if (matches.length) {
      const choices = matches.slice(0, 6).map((node) => ({ id: node.id, label: node.label }));
      return [null, refuse("ambiguous", "ambiguous", { choices }, { list: speakList(graph, choices.map((item) => item.label)) })];
    }
    const wanted = fold(text);
    if (wanted && graph.nodes.some((node) => node.status !== "verified" && namesOf(node).includes(wanted))) return [null, refuse("unverified", "unavailable")];
    return [null, refuse("not_found", "unknown_id")];
  };
  const targetOrHere = () => {
    if (args.nodeId || args.query || args.label) return resolve(args.nodeId, args.query || args.label);
    if (!here) return [null, refuse("select_first", "invalid_args")];
    return [here, null];
  };

  if (!ACTIONS.has(action)) return refuse("unknown_action", "unknown_action");

  if (action === "overview" || action === "list_components") {
    const labels = nodes.map((node) => node.label);
    return done(overviewLines(graph).map((line) => seg(line)), { title: graph.title, count: nodes.length, labels, limitations: graph.limitations }, null);
  }

  if (action === "select_component" || action === "find_component") {
    const [node, problem] = resolve(args.nodeId, args.query || args.label);
    if (problem) return problem;
    return done([nodeSeg(graph, node)], { node }, node.id);
  }

  if (action === "next_component" || action === "previous_component") {
    if (!nodes.length) return refuse("no_components", "unavailable");
    const index = here ? nodes.findIndex((node) => node.id === here.id) : -1;
    const step = action === "next_component" ? 1 : -1;
    const next = index < 0 ? (step > 0 ? 0 : nodes.length - 1) : index + step;
    if (next < 0) return refuse("first", "out_of_bounds");
    if (next >= nodes.length) return refuse("last", "out_of_bounds");
    const chosen = nodes[next];
    return done([nodeSeg(graph, chosen)], { node: chosen, index: next + 1, count: nodes.length }, chosen.id);
  }

  if (action === "connections") {
    const [target, problem] = targetOrHere();
    if (problem) return problem;
    const links = neighbors(graph, target.id);
    let lines = linkSegs(graph, target);
    if (Object.values(links).some((items) => items.length)) lines = [seg(words.links_intro, target.id), ...lines];
    return done(lines, { node: target, ...links }, target.id);
  }

  if (action === "follow_edge") {
    const edge = verifiedEdges(graph).find((item) => item.id === clip(args.edgeId || "", 40));
    if (!edge) return refuse("no_edge", "unknown_id");
    if (!here) return refuse("select_first", "invalid_args");
    if (here.id !== edge.from && here.id !== edge.to) return refuse("no_edge", "invalid_args");
    if (edge.direction === "directed" && here.id === edge.to && args.backward !== true) return refuse("reverse", "invalid_args");
    const dest = nodeById(graph, here.id === edge.from ? edge.to : edge.from);
    return done([seg(describeEdge(graph, edge), dest.id), nodeSeg(graph, dest)], { edge, node: dest }, dest.id);
  }

  if (action === "follow_path") {
    if (!here) return refuse("select_first", "invalid_args");
    const [goal, problem] = resolve(args.targetId, args.query || args.label);
    if (problem) return problem;
    if (goal.id === here.id) return refuse("same_place", "invalid_args");
    const steps = pathBetween(graph, here.id, goal.id);
    if (!steps) return refuse("no_path", "unavailable");
    const path = [here.id, ...steps.map(([at]) => at)];
    const lines = [seg(words.path_intro, here.id), ...steps.map(([at, edge]) => seg(describeEdge(graph, edge), at)), nodeSeg(graph, goal)];
    return done(lines, { path, labels: path.map((id) => nodeById(graph, id).label), node: goal }, goal.id);
  }

  if (action === "explain_component") {
    const [target, problem] = targetOrHere();
    if (problem) return problem;
    return done([nodeSeg(graph, target), ...linkSegs(graph, target)], { node: target, evidence: target.evidence, ...neighbors(graph, target.id) }, target.id);
  }

  if (action === "back") {
    if (!cursor.history.length) return refuse("nothing_back", "out_of_bounds");
    const previous = cursor.history.pop();
    cursor.nodeId = previous.nodeId ?? null;
    cursor.lastAction = "back";
    const node = currentNode(graph, cursor);
    const lines = [seg(words.back, cursor.nodeId), node ? nodeSeg(graph, node) : seg(overviewLines(graph)[0])];
    cursor.lastSegments = lines;
    cursor.lastSpoken = join(lines);
    return reply(true, lines, { node });
  }

  return reply(true, cursor.lastSegments.length ? cursor.lastSegments : [seg(overviewLines(graph)[0])], { node: here });
}

const COMMANDS = [
  ["repeat", ["repeat", "again", "say that again", "दोहरा", "फिर से", "दुबारा", "दोबारा"]],
  ["back", ["go back", "back", "वापस", "पीछे जाओ"]],
  ["previous_component", ["previous", "before", "पिछला", "पहले वाला", "पिछले"]],
  ["next_component", ["next", "अगला", "आगे", "अगले"]],
  ["overview", ["overview", "whole diagram", "summary", "list", "पूरा चित्र", "सारांश", "सूची", "सभी भाग"]],
  ["connections", ["connection", "connections", "connect", "connected", "follows", "after", "leads", "संबंध", "जुड़", "के बाद", "कहाँ जाता"]],
  ["explain_component", ["explain", "describe", "what is", "tell me about", "समझा", "बताओ", "बताइए", "क्या है", "के बारे"]],
];
const PATH_WORDS = ["path", "route", "way to", "how do i get", "रास्ता", "मार्ग", "तक कैसे"];
const size = (text) => [...text].length;

export function interpret(graph, said) {
  const text = fold(said);
  if (!text) return null;
  const padded = ` ${text} `;
  const hits = [];
  for (const node of verifiedNodes(graph)) {
    const best = Math.max(0, ...namesOf(node).filter((name) => size(name) > 1 && padded.includes(` ${name} `)).map(size));
    if (best) hits.push([best, node]);
  }
  const top = Math.max(0, ...hits.map(([length]) => length));
  const named = hits.filter(([length]) => length === top).map(([, node]) => node);
  const has = (options) => options.some((option) => (/^[\x00-\x7f]*$/.test(option) ? padded.includes(` ${fold(option)} `) : text.includes(fold(option))));
  const target = named.length === 1 ? { nodeId: named[0].id } : {};
  if (has(PATH_WORDS) && named.length) return ["follow_path", named.length === 1 ? { targetId: named[0].id } : { query: named[0].label }];
  for (const [action, options] of COMMANDS) {
    if (!has(options)) continue;
    if (action === "connections" || action === "explain_component") return [action, target];
    if ((action === "next_component" || action === "previous_component") && target.nodeId) return ["select_component", target];
    return [action, {}];
  }
  if (target.nodeId) return ["select_component", target];
  if (named.length) {
    const shared = namesOf(named[0]).filter((name) => padded.includes(` ${name} `));
    return ["find_component", { query: shared.reduce((a, b) => (size(b) > size(a) ? b : a)) }];
  }
  return null;
}
