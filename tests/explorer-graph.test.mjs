import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { act, allSegments, interpret, validateGraph } from "../cloudflare/explorer-graph.js";
import { extractLive, handleExplorerApi, managedText, salvage } from "../cloudflare/explorer.js";
import { tableEngine } from "../cloudflare/explorer-table.js";
import { looksLikeTable } from "../drishya/web/explorer-table.js";

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const raw = read("../drishya/explorer_fixtures/water-cycle.json");
const graph = validateGraph(raw);

test("matches the Python explorer", () => {
  for (const item of read("./explorer_parity.json")) {
    const g = validateGraph(read(`../cloudflare/explorer_fixtures/${item.name}.json`));
    let cursor = {};
    for (const [action, args, ok, code, segments, here] of item.rows) {
      const done = act(g, cursor, action, args);
      cursor = done.cursor;
      assert.deepEqual([done.response.ok, done.response.errorCode ?? null, done.response.segments, cursor.nodeId], [ok, code, segments, here]);
    }
    for (const [said, command] of item.said) assert.deepEqual(interpret(g, said), command);
    const recorded = new Set(read("../cloudflare/explorer_audio.json"));
    for (const line of allSegments(g)) {
      assert.ok(recorded.has(createHash("sha256").update(`${g.language}\n${line}`).digest("hex").slice(0, 16)), line);
    }
  }
});

test("invalid edge endpoint is rejected", () => {
  const broken = structuredClone(raw);
  broken.edges[0].to = "nope";
  assert.throws(() => validateGraph(broken), /missing/);
});

function fakes() {
  const rows = new Map();
  const voices = new Map();
  const spent = [];
  const auth = {
    findExplorerByHash: (owner, hash) => [...rows.values()].find((r) => r.user_id === owner && r.source_hash === hash) ?? null,
    saveExplorer: (row) => rows.set(row.id, { ...row }),
    finishExplorer: (id, owner, artifact) => {
      const row = rows.get(id);
      if (!row || row.user_id !== owner) return false;
      Object.assign(row, { artifact_json: artifact, status: "ready" });
      return true;
    },
    getExplorer: (id, owner) => (rows.get(id)?.user_id === owner ? { ...rows.get(id) } : null),
    deleteExplorer: (id) => rows.delete(id),
    moveExplorer: (id, owner, revision, cursor, requests) => {
      const row = rows.get(id);
      if (!row || row.user_id !== owner || row.revision !== revision) return false;
      Object.assign(row, { cursor_json: cursor, requests_json: requests, revision: revision + 1 });
      return true;
    },
    issueExplorerVoice: (hash, id, owner) => voices.set(hash, { explorer_id: id, user_id: owner }),
    explorerVoice: (hash) => voices.get(hash) ?? null,
    revokeExplorerVoice: (id) => [...voices].forEach(([k, v]) => v.explorer_id === id && voices.delete(k)),
  };
  const usage = { spend: ({ cost }) => (spent.push(cost), { ok: true }), refund: ({ cost }) => spent.push(-cost), gate: () => ({ ok: true }) };
  const api = {
    LANGUAGES: { "en-IN": "English", "hi-IN": "Hindi" },
    VOICES: { "en-IN": "a", "hi-IN": "b" },
    readJson: (text) => JSON.parse(/\{[\s\S]*\}/.exec(text)[0]),
    inOwnScript: () => true,
    base64FromBytes: (bytes) => Buffer.from(bytes).toString("base64"),
    think: async () => "{}",
    transcribe: async () => "next",
    sarvamPost: async (env, path, init) => {
      const body = JSON.parse(init.body);
      if (path === "/text-to-speech") return { audios: [btoa("mp3")] };
      if (path === "/v2/systemone") return { answers: Object.fromEntries(Object.keys(body.questions).map((k) => [k, { noul: 0.9 }])) };
      return {
        choices: [{ message: { content: JSON.stringify({
          title: "Flow", overview: "A flow.",
          nodes: [{ id: "n1", label: "A", description: "First.", evidence: { box_2d: [0, 0, 500, 500] } }, { id: "n2", label: "B", description: "Second." }],
          edges: [{ id: "e1", from: "n1", to: "n2", relation: "leads to", direction: "directed" }],
        }) } }],
      };
    },
  };
  const env = { SARVAM_API_KEY: "key", EXPLORER_VOICE_SECRET: "secret" };
  const call = (path, init = {}, user = null) => {
    const url = new URL(path, "https://x.test");
    return handleExplorerApi(new Request(url, init), env, url, user, auth, usage, api);
  };
  return { call, spent, api, env, rows };
}

const form = (fields) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.append(k, v);
  return { method: "POST", body: data };
};
const post = (body, headers = {}) => ({ method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });

test("worker serves sample explorers with recorded audio", async () => {
  const { call, spent } = fakes();
  const created = await (await call("/api/explorers", form({ sample: "samples/pages/water-cycle", partIndex: "4", language: "hi-IN" }))).json();
  const reply = await (await call(`/api/explorers/${created.explorerId}/actions`, post({ action: "next_component", expectedRevision: 0 }))).json();
  assert.ok(reply.ok);
  assert.match(reply.pieces[0].audio, /^\/samples\/pages\/explorer-audio\//);
  assert.equal((await call(`/api/explorers/${created.explorerId}/actions`, post({ action: "next_component", expectedRevision: 0 }))).status, 409);
  assert.equal((await call(`/api/explorers/${created.explorerId}`, {}, { id: "other" })).status, 404);
  assert.deepEqual(spent, []);
});

test("worker extracts, verifies, speaks and listens for a signed-in user", async () => {
  const { call, spent } = fakes();
  const user = { id: "u1" };
  const image = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0])], { type: "image/jpeg" });
  assert.equal((await call("/api/explorers", form({ image }))).status, 401);
  const created = await (await call("/api/explorers", form({ image, language: "en-IN" }), user)).json();
  assert.equal(created.status, "ready");
  assert.equal(created.artifact.provenance.verifier, "clef");
  const reply = await (await call(`/api/explorers/${created.explorerId}/actions`, post({ action: "overview" }), user)).json();
  const sound = await call(reply.pieces[0].audio, {}, user);
  assert.equal(sound.status, 200);
  assert.equal((await call(reply.pieces[0].audio.replace("seal=", "seal=0"), {}, user)).status, 403);
  const heard = await (await call(`/api/explorers/${created.explorerId}/listen`, form({ audio: new Blob(["wav"]) }), user)).json();
  assert.equal(heard.cursor.nodeId, "n1");
  const { capability } = await (await call(`/api/explorers/${created.explorerId}/voice-session`, { method: "POST" }, user)).json();
  const tool = await call("/api/explorers/voice-tool", post({ action: "connections", capability }, { "x-explorer-secret": "secret" }));
  assert.equal((await tool.json()).spokenText, "These are its connections. A leads to B.");
  assert.deepEqual(spent, [4, 1, 1]);
});

test("worker guards explorer routes", async () => {
  const { call, api, env, rows } = fakes();
  const sample = { sample: "water-cycle", partIndex: "4", language: "hi-IN" };
  const first = await (await call("/api/explorers", form(sample))).json();
  const again = await (await call("/api/explorers", form({ ...sample, caption: "other", page: "2" }))).json();
  assert.equal(again.explorerId, first.explorerId);
  assert.equal((await call(`/api/explorers/${first.explorerId}/listen`, form({ audio: new Blob(["wav"]) }))).status, 401);
  assert.equal((await call("/api/explorers/speech?language=en-IN&text=a&seal=b")).status, 401);
  assert.equal((await call("/api/explorers", form({ ...sample, language: "toString" }))).status, 422);
  assert.equal((await call(`/api/explorers/${first.explorerId}/actions`, post({ action: "overview", pad: "x".repeat(20000) }))).status, 400);
  assert.equal((await call("/api/explorers/voice-tool", post({ action: "overview" }))).status, 401);

  const answer = api.sarvamPost;
  api.sarvamPost = async (...args) => (rows.clear(), answer(...args));
  const image = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0])], { type: "image/jpeg" });
  assert.equal((await call("/api/explorers", form({ image, language: "en-IN" }), { id: "u1" })).status, 404);
  assert.equal(rows.size, 0);

  env.DRISHYA_EXPLORER = "0";
  assert.equal((await call("/api/explorers", form(sample))).status, 404);
});

test("worker sends table work to the shared table engine", async (t) => {
  const { call, spent, env } = fakes();
  const user = { id: "u1" };
  const fields = { kind: "table", table: "<table></table>", language: "en-IN" };
  assert.equal((await call("/api/explorers", form(fields))).status, 401);
  env.EXPLORER_SERVICE_SECRET = "svc";
  env.EXPLORER_READER_URL = "https://reader.test";
  const calls = [];
  const artifact = { kind: "table", language: "en-IN", title: "Marks", rows: [], columns: [] };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://reader.test/api/explorers/table-engine");
    assert.equal(init.headers["x-explorer-service"], "svc");
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.op === "build") return body.table === "bad" ? Response.json({ detail: "No rows." }, { status: 422 }) : Response.json({ sample: body.sample, artifact, cursor: { rowId: null } });
    if (body.op === "interpret") return Response.json({ command: ["move_cell", { axis: "row", delta: 1 }], unclear: "?" });
    const cursor = { rowId: "r1", columnId: "c2" };
    return Response.json({ cursor, response: { ok: true, spokenText: "Aman: 86.", segments: [{ text: "Aman: 86.", nodeId: "r1:c2" }], cursor, result: {} } });
  });
  assert.equal((await call("/api/explorers", form({ ...fields, table: "bad" }), user)).status, 422);
  const created = await (await call("/api/explorers", form(fields), user)).json();
  assert.equal(created.kind, "table");
  const reply = await (await call(`/api/explorers/${created.explorerId}/actions`, post({ action: "overview", expectedRevision: 0 }), user)).json();
  assert.equal(reply.cursor.rowId, "r1");
  assert.equal(reply.pieces[0].nodeId, "r1:c2");
  assert.deepEqual(spent, []);
  const heard = await (await call(`/api/explorers/${created.explorerId}/listen`, form({ audio: new Blob(["wav"]) }), user)).json();
  assert.equal(heard.heard, "next");
  assert.equal(calls.at(-1).action, "move_cell");
  const { capability } = await (await call(`/api/explorers/${created.explorerId}/voice-session`, { method: "POST" }, user)).json();
  const headers = { "x-explorer-secret": "secret" };
  assert.equal((await call("/api/explorers/voice-tool", post({ action: "connections", capability }, headers))).status, 422);
  assert.equal((await call("/api/explorers/voice-tool", post({ action: "aggregate", operation: "max", columnId: "c2", capability }, headers))).status, 200);
  assert.deepEqual(calls.at(-1).args, { columnId: "c2", operation: "max" });
  const sample = await (await call("/api/explorers", form({ kind: "table", sample: "samples/pages/speed-of-light", partIndex: "0", language: "en-IN" }))).json();
  assert.equal(sample.source.sample, "speed-of-light");
});

test("the table engine is not called at an address that leads back to the worker", async (t) => {
  const proxied = read("../vercel.json").rewrites.flatMap((rule) => rule.has.map((host) => host.value));
  assert.ok(proxied.length);
  let host;
  t.mock.method(globalThis, "fetch", async (url) => ((host = new URL(url).host), Response.json({})));
  await tableEngine({}, { op: "build" });
  assert.ok(!proxied.includes(host), host);
});

test("only real tables get an Explore table button", () => {
  const page = read("../samples/pages/speed-of-light/page.json");
  assert.ok(looksLikeTable(page.parts[0].text));
  assert.ok(!looksLikeTable("<table><tr><td>1.</td><td>Why?</td></tr><tr><td>2.</td><td>How?</td></tr></table>"));
  assert.ok(!looksLikeTable("<table><tr><td>Only</td></tr></table>"));
});

test("cut-off reply keeps complete parts", () => {
  const whole = JSON.stringify({ title: "T", nodes: [{ id: "1", label: "A" }, { id: "2", label: "B" }], edges: [{ from: "1", to: "2" }, { from: "2", to: "1" }] });
  const found = salvage(whole.slice(0, -8));
  assert.equal(found.nodes.length, 2);
  assert.equal(found.edges.length, 1);
});

test("managed agent stream and failed extraction", async () => {
  assert.equal(managedText('data: {"type":"text-delta","delta":"hi"}\n'), "hi");
  const { api, env } = fakes();
  api.sarvamPost = async () => ({ choices: [{ message: { content: "nope" } }] });
  await assert.rejects(extractLive(api, env, "u", new ArrayBuffer(4), "", "", {}, "en-IN"), /could not be read/);
});
