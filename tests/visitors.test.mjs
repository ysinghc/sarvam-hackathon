/** The whole Worker, run in Node: the real routes, limits and storage, for people without an account. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

// Durable Objects exist only on Cloudflare. Here a small class and an in-memory database stand in for them.
registerHooks({
  resolve: (name, context, next) =>
    name === "cloudflare:workers"
      ? { url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { Object.assign(this, { ctx, env }); } }", shortCircuit: true }
      : next(name, context),
});
const { default: worker, Auth, Usage } = await import("../cloudflare/worker.js");

function site(vars = {}) {
  const env = { SARVAM_API_KEY: "key", ...vars };
  const object = (Class) => {
    const db = new DatabaseSync(":memory:");
    const exec = (query, ...values) => {
      const rows = db.prepare(query).all(...values);
      return { toArray: () => rows };
    };
    const made = new Class({ storage: { sql: { exec } } }, env);
    return { idFromName: (name) => name, get: () => made };
  };
  const BUCKET = { get: async (key) => new Response(readFileSync(new URL(`../${key}`, import.meta.url))) };
  return Object.assign(env, { BUCKET, USAGE: object(Usage), AUTH: object(Auth) });
}

/** Stand-ins for Sarvam's answers, so the tests need no key. */
function sarvam(t, readable = true) {
  const flow = {
    title: "Flow", overview: "A flow.",
    nodes: [{ id: "n1", label: "A", description: "First." }, { id: "n2", label: "B", description: "Second." }],
    edges: [{ from: "n1", to: "n2", relation: "leads to", direction: "directed" }],
  };
  const answers = {
    "/v2/chat/completions": () => ({ choices: [{ message: { content: readable ? JSON.stringify(flow) : "no" } }] }),
    "/v2/systemone": ({ questions }) => ({ answers: Object.fromEntries(Object.keys(questions).map((name) => [name, { noul: 0.9 }])) }),
    "/text-to-speech": () => ({ audios: [btoa("mp3")] }),
    "/speech-to-text": () => ({ transcript: "next" }),
    "/v2/dictate": () => ({ text: "A clean note." }),
    "/api/pages": () => ({ text: "A page." }),
  };
  t.mock.method(globalThis, "fetch", async (url, init) => Response.json(answers[new URL(url).pathname](typeof init.body === "string" ? JSON.parse(init.body) : {})));
}

/** A browser that keeps its cookies. Through Vercel, each of its requests can come from another address. */
function browser(env) {
  const jar = new Map();
  return async (path, init = {}, address = "203.0.113.1") => {
    const cookie = [...jar].map((pair) => pair.join("=")).join("; ");
    const request = new Request(`https://drishya.test${path}`, { ...init, headers: { ...init.headers, cookie, "CF-Connecting-IP": address } });
    const response = await worker.fetch(request, env);
    for (const line of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line);
      jar.set(name, value);
    }
    return response;
  };
}

function form(fields) {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.append(key, value);
  return { method: "POST", body };
}
const sample = form({ sample: "samples/pages/water-cycle", partIndex: "4", language: "hi-IN" });
const jpeg = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0])], { type: "image/jpeg" });
const picture = (page) => form({ image: jpeg, language: "en-IN", page: String(page) }); // a new diagram, for 4 credits
const next = (revision) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "next_component", expectedRevision: revision }) });

test("a visitor's diagram stays open when their address changes", async () => {
  const visit = browser(site());
  assert.equal((await visit("/api/start")).status, 200);
  const opened = await (await visit("/api/explorers", sample)).json();
  const seen = [];
  for (let i = 0; i < 6; i++) {
    const reply = await visit(`/api/explorers/${opened.explorerId}/actions`, next(i), `198.51.100.${i}`);
    assert.equal(reply.status, 200, `step ${i + 1}`);
    seen.push((await reply.json()).cursor.nodeId);
  }
  assert.equal(new Set(seen).size, 6);
});

test("two visitors at one address each keep their own place", async () => {
  const env = site();
  const [first, second] = [browser(env), browser(env)];
  const a = await (await first("/api/explorers", sample)).json();
  const moved = await (await first(`/api/explorers/${a.explorerId}/actions`, next(0))).json();
  const b = await (await second("/api/explorers", sample)).json();
  assert.notEqual(b.explorerId, a.explorerId);
  assert.equal((await second(`/api/explorers/${a.explorerId}`)).status, 404);
  const again = await (await first(`/api/explorers/${a.explorerId}`)).json();
  assert.equal(again.cursor.nodeId, moved.cursor.nodeId);
});

test("a visitor can explore a new diagram, hear it and talk to it", async (t) => {
  sarvam(t);
  const visit = browser(site());
  const { explorerId } = await (await visit("/api/explorers", picture(1))).json();
  const reply = await (await visit(`/api/explorers/${explorerId}/actions`, next(0))).json();
  assert.equal(reply.cursor.nodeId, "n1");
  assert.equal((await visit(reply.pieces[0].audio)).headers.get("content-type"), "audio/mpeg");
  const heard = await (await visit(`/api/explorers/${explorerId}/listen`, form({ audio: new Blob(["wav"]) }))).json();
  assert.equal(heard.cursor.nodeId, "n2");
});

test("each visitor has a share of the day's credits", async (t) => {
  sarvam(t);
  const env = site({ VISITOR_CREDITS_PER_DAY: "5" });
  const [first, second] = [browser(env), browser(env)];
  for (const visit of [first, second]) await visit("/api/start"); // as every page does
  assert.equal((await first("/api/explorers", picture(1))).status, 200);
  const refused = await first("/api/explorers", picture(2));
  assert.deepEqual([refused.status, (await refused.json()).code], [429, "visitor_limit"]);
  assert.equal((await second("/api/explorers", picture(1))).status, 200);
});

test("without cookies, visitors are counted by address", async (t) => {
  sarvam(t);
  const env = site({ VISITOR_CREDITS_PER_DAY: "5" });
  assert.equal((await browser(env)("/api/explorers", picture(1))).status, 200);
  assert.equal((await browser(env)("/api/explorers", picture(1))).status, 429);
  assert.equal((await browser(env)("/api/explorers", picture(1), "198.51.100.9")).status, 200);
});

test("a picture that cannot be read costs a visitor nothing", async (t) => {
  sarvam(t, false);
  const env = site({ VISITOR_CREDITS_PER_DAY: "5" });
  const visit = browser(env);
  await visit("/api/start");
  for (let i = 0; i < 3; i++) assert.equal((await visit("/api/explorers", picture(1))).status, 422);
  assert.equal(env.USAGE.get().creditInfo().used, 0);
});

test("visitors at one address do not use up each other's questions", async (t) => {
  sarvam(t);
  const env = site({ LIVE_PER_10_MIN: "2" });
  const [first, second] = [browser(env), browser(env)];
  for (const visit of [first, second]) await visit("/api/start");
  const note = (visit) => visit("/api/lectures/charts-hindi/moments/0/notes", form({ audio: new Blob(["wav"]) }));
  assert.deepEqual([(await note(first)).status, (await note(first)).status, (await note(first)).status], [200, 200, 429]);
  assert.equal((await note(second)).status, 200);
});

test("the judges' shared account has its own limits, and no other account does", () => {
  const usage = site({ LIVE_PER_10_MIN: "2", LIVE_PER_DAY: "60", SHARED_ACCOUNT_ID: "judges", SHARED_LIVE_PER_10_MIN: "4", SHARED_LIVE_PER_DAY: "3" }).USAGE.get();
  const allowed = (who) => [1, 2, 3, 4].map(() => usage.live({ who, cost: 2 }).ok);
  assert.deepEqual(allowed("teacher"), [true, true, false, false]);
  assert.deepEqual(allowed("judges"), [true, true, true, false]);
});

test("a page can be read without an account, but Co-work and saved files need one", async (t) => {
  sarvam(t);
  const visit = browser(site());
  assert.equal((await visit("/api/pages", form({ image: jpeg }))).status, 200);
  for (const path of ["/api/uploads", "/api/cowork/apps"]) assert.equal((await visit(path)).status, 401, path);
});
