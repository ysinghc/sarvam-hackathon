#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const TOKEN = process.env.CLOUDFLARE_API_TOKEN || "";
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || "";
const BUCKET = process.env.R2_BUCKET || "drishya";
const DRY = process.argv.includes("--dry-run");
const API = "https://api.cloudflare.com/client/v4";

const TYPES = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  mp4: "video/mp4",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  txt: "text/plain; charset=utf-8",
  b64: "text/plain; charset=utf-8",
  ico: "image/x-icon",
};

const ROOTS = [
  ["drishya/web", ""],
  ["demo", "demo/"],
  ["samples", "samples/"],
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const typeFor = (key) => TYPES[key.split(".").pop().toLowerCase()] || "application/octet-stream";
const encodeKey = (key) => key.split("/").map(encodeURIComponent).join("/");

function keyFor(file) {
  for (const [root, prefix] of ROOTS) {
    if (file.startsWith(root + "/")) return prefix + file.slice(root.length + 1);
  }
  return null;
}

function trackedFiles() {
  const raw = execFileSync("git", ["ls-files", "-z", "--", "drishya/web", "demo", "samples"]);
  return raw
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .filter((file) => !file.endsWith(".py"));
}

function deletedFiles() {
  const before = process.env.GITHUB_EVENT_BEFORE || "";
  const after = process.env.GITHUB_SHA || "HEAD";
  if (!before || /^0+$/.test(before)) return [];
  try {
    const raw = execFileSync("git", ["diff", "--name-only", "--diff-filter=D", before, after], { encoding: "utf8" });
    return raw.split(/\r?\n/).filter(Boolean);
  } catch (error) {
    console.warn(`Could not diff ${before.slice(0, 10)}..${after.slice(0, 10)}; skipping deletions (${error.message})`);
    return [];
  }
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

function localAssets() {
  const map = new Map();
  for (const file of trackedFiles()) {
    const key = keyFor(file);
    if (!key) continue;
    const data = readFileSync(file);
    map.set(key, {
      path: file,
      key,
      size: data.length,
      md5: createHash("md5").update(data).digest("hex"),
    });
  }
  return map;
}

async function request(pathname, options = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= 6; attempt++) {
    const response = await fetch(API + pathname, {
      ...options,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        ...(options.headers || {}),
      },
    });
    if (response.ok) return response;
    const text = await response.text().catch(() => "");
    lastError = new Error(`${options.method || "GET"} ${pathname} -> HTTP ${response.status} ${text.slice(0, 300)}`);
    if (response.status !== 429 && response.status < 500) throw lastError;
    await sleep(1000 * attempt * attempt);
  }
  throw lastError;
}

async function listR2() {
  const objects = new Map();
  let cursor = "";
  for (let page = 0; page < 50; page++) {
    const params = new URLSearchParams({ per_page: "1000" });
    if (cursor) params.set("cursor", cursor);
    const response = await request(`/accounts/${ACCOUNT}/r2/buckets/${BUCKET}/objects?${params}`);
    const data = await response.json();
    if (!data.success) throw new Error(`List R2 objects failed: ${JSON.stringify(data.errors)}`);
    for (const object of data.result || []) {
      objects.set(object.key, {
        etag: String(object.etag || "").replaceAll('"', "").toLowerCase(),
        size: Number(object.size),
      });
    }
    const info = data.result_info || {};
    if (!info.is_truncated || !info.cursor) break;
    cursor = info.cursor;
  }
  return objects;
}

async function main() {
  const local = localAssets();
  const bytes = [...local.values()].reduce((sum, file) => sum + file.size, 0);
  if (DRY) {
    const keys = [...local.keys()];
    console.log(`Dry run: ${local.size} tracked assets (${(bytes / 1048576).toFixed(1)} MB)`);
    console.log(`Root: ${keys.filter((key) => !key.includes("/")).sort().join(", ")}`);
    console.log(`Images: ${keys.filter((key) => key.startsWith("img/")).length}; demo: ${keys.filter((key) => key.startsWith("demo/")).length}; samples: ${keys.filter((key) => key.startsWith("samples/")).length}`);
    return;
  }
  if (!TOKEN || !ACCOUNT) {
    console.error("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required.");
    process.exit(1);
  }

  const remote = await listR2();
  const uploads = [...local.values()].filter((file) => {
    const current = remote.get(file.key);
    return !current || current.size !== file.size || current.etag !== file.md5;
  });
  const deletes = deletedFiles()
    .map(keyFor)
    .filter((key) => key && !local.has(key) && remote.has(key));

  console.log(`R2 bucket "${BUCKET}": ${remote.size} objects; tracked assets: ${local.size}`);
  console.log(`Uploading ${uploads.length} changed file(s); deleting ${deletes.length} removed file(s).`);

  const failures = [];
  await mapLimit(uploads, 8, async (file) => {
    try {
      const response = await request(`/accounts/${ACCOUNT}/r2/buckets/${BUCKET}/objects/${encodeKey(file.key)}`, {
        method: "PUT",
        headers: { "Content-Type": typeFor(file.key) },
        body: readFileSync(file.path),
      });
      const data = await response.json();
      if (!data.success) throw new Error(JSON.stringify(data.errors));
      console.log(`  put ${file.key} (${file.size} bytes)`);
    } catch (error) {
      failures.push(`${file.key}: ${error.message}`);
    }
  });

  await mapLimit(deletes, 8, async (key) => {
    try {
      const response = await request(`/accounts/${ACCOUNT}/r2/buckets/${BUCKET}/objects/${encodeKey(key)}`, { method: "DELETE" });
      const data = await response.json();
      if (!data.success) throw new Error(JSON.stringify(data.errors));
      console.log(`  delete ${key}`);
    } catch (error) {
      failures.push(`${key}: ${error.message}`);
    }
  });

  if (failures.length) {
    console.error(`\n${failures.length} R2 operation(s) failed:`);
    for (const failure of failures) console.error(`  ${failure}`);
    process.exit(1);
  }
  console.log("R2 sync complete.");
}

await main();
