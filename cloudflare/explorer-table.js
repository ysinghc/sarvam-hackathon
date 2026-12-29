/** Table explorer calls to the one table engine in drishya/table_explorer.py. No table logic lives here. */

export const TABLE_ACTIONS = new Set([
  "overview", "list_columns", "list_rows", "select_cell", "move_cell", "read_row", "read_column",
  "explain_cell", "compare_cells", "compare_rows", "aggregate", "summary", "back", "repeat",
]);
export const MAX_TABLE_HTML = 60_000;
export const SAMPLE_TABLES = { "speed-of-light": 0 };
// The FastAPI site by its own address. On drishya.lothnic.dev, Vercel sends explorer requests back to this Worker.
const READER = "https://drishya-mauve.vercel.app";

export class TableError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function sampleTable(sample, partIndex) {
  const name = String(sample || "").replace(/\/+$/, "").split("/").pop();
  return Object.hasOwn(SAMPLE_TABLES, name) && SAMPLE_TABLES[name] === partIndex ? name : "";
}

export async function tableEngine(env, body) {
  const base = String(env.EXPLORER_READER_URL || READER).replace(/\/+$/, "");
  const headers = { "Content-Type": "application/json" };
  if (env.EXPLORER_SERVICE_SECRET) headers["x-explorer-service"] = env.EXPLORER_SERVICE_SECRET;
  let response;
  try {
    response = await fetch(`${base}/api/explorers/table-engine`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new TableError(502, "The table explorer could not be reached. Please try again.");
  }
  const data = await response.json().catch(() => ({}));
  if (response.status === 422 || response.status === 413) {
    throw new TableError(response.status, typeof data.detail === "string" ? data.detail : "This table request is not valid.");
  }
  if (response.status === 429) throw new TableError(429, "Too many table requests. Please try again in a minute.");
  if (!response.ok) {
    console.error("table engine failed", response.status);
    throw new TableError(502, "The table explorer could not answer right now. Please try again.");
  }
  return data;
}

export async function interpretTable(api, env, artifact, said) {
  let found = await tableEngine(env, { op: "interpret", artifact, said });
  if (!found.command && found.prompt) {
    let suggested = null;
    try {
      suggested = api.readJson(await api.think(env, found.prompt, true));
    } catch {
      suggested = null;
    }
    if (suggested && typeof suggested === "object") found = await tableEngine(env, { op: "interpret", artifact, said, suggested });
  }
  return { command: found.command || null, unclear: found.unclear };
}
