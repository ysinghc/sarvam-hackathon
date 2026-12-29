# Diagram and table explorer setup

**Explore diagram** opens a picture from the page reader. Each component is explained aloud with Sarvam Bulbul and highlighted on the diagram itself.

**Explore table** opens a table in the same panel. Each cell, row and column is read aloud and highlighted in the table.

## Local demo (no credits)

```
$env:PYTHONUTF8=1
uv run drishya-web
```

Open http://127.0.0.1:8000/read.html, open the **जल चक्र** sample, then **Explore diagram**. The overview is spoken at once.

Try: click **वाष्पीकरण** in the list or on the diagram, **Explain component**, **Connections**, a **Leads to** link, **Follow a path to**, **Go back**, **Explain all components**, then **Esc**. Reading position stays on the page, and the page's own Play button carries on reading the page.

Keys inside the explorer: `K` plays or stops the explorer audio, `N` and `B` move between components, `T` talks to the diagram, `Esc` goes back to the page. Turn off **Read each step aloud** to use a screen reader without a second voice.

The cell-cycle and refraction samples have prepared diagrams too.

## Table explorer

Open the **speed of light** sample, then **Explore table**. The overview is spoken at once.

Try: **Next row**, **Next column**, click a cell, **Explain cell**, **Read row**, **Read column**, **Summary**, **Go to a cell**, **Compare this row with**, **Calculate for a column**, **Read all rows**, then **Esc**.

Keys: `K` plays or stops the audio, `N` and `B` change rows, `L` and `J` change columns, `T` talks to the table, `Esc` goes back to the page.

- The table comes from the HTML the page reader already extracted. Opening it makes no extra OCR or model call.
- `drishya/table_explorer.py` is the only table engine. It calculates with exact decimals and reports ties, units, left-out values and rounding.
- Labels are spoken in the page's language when the table's narration is already translated. Numbers are never changed.
- Tables are capped at 200 rows and 30 columns, and a cut is announced.
- The Cloudflare Worker calls `/api/explorers/table-engine` on the FastAPI site, so deploy FastAPI with or before the Worker. This endpoint keeps no data and spends no credits.
- To lock that endpoint, set the same `EXPLORER_SERVICE_SECRET` on both the Worker and FastAPI. `EXPLORER_READER_URL` on the Worker can point to a preview FastAPI. Use its own `vercel.app` address, not `drishya.lothnic.dev`: Vercel sends explorer requests on that name back to the Worker, so the table cannot open.

## Audio and credits

- The sample diagrams and the sample table use recordings in `samples/pages/explorer-audio/`. After changing a fixture, run `uv run python samples/make_explorer_audio.py`. Comparisons in the sample table are spoken live.
- A new picture is prepared once with Gemma 4 and checked with Clef (4 credits). Each new spoken line costs 1 credit; lines are cached.
- No account is needed. Without one, the credits come from the visitor's share of the day (`VISITOR_CREDITS_PER_DAY` in `cloudflare/wrangler.toml`).
- If the server's voice fails, the browser's own voice is used.
- `DRISHYA_EXPLORER=0` hides the explorer.

## Talk to diagram

By default **Talk to diagram** is push-to-talk: Saaras hears one command, the explorer carries it out, and Bulbul answers. This spends credits and needs no setup. Visitors without an account always use push-to-talk.

## Voice Agent (optional)

On a **draft/test** version of the existing page agent, or a dedicated explorer agent:

1. Add optional variables: `explorer`, `explorer_id`, `explorer_capability`. Keep `page`, `part`, `language`.
2. Add one HTTPS tool named `explorer_action`.
   - Method POST
   - URL `https://<your-host>/api/explorers/voice-tool`
   - Header `x-explorer-secret` = the same value as `EXPLORER_VOICE_SECRET`
   - Body fields: `action`, `capability` mapped from `explorer_capability` (do not ask the model to invent the secret), and optional `query`, `nodeId`, `edgeId`, `targetId` or a nested `args`
   - Allowlisted actions: overview, list_components, select_component, next_component, previous_component, connections, follow_edge, follow_path, back, repeat, explain_component, find_component
   - Table actions: overview, list_columns, list_rows, select_cell, move_cell, read_row, read_column, explain_cell, compare_cells, compare_rows, aggregate, summary, back, repeat
   - Table fields: `row`, `column`, `otherRow`, `otherColumn` (names) or `rowId`, `columnId`, `otherRowId`, `otherColumnId`; `axis` (row or column) and `delta` (1 or -1); `operation` (max, min, sum, mean, count)
3. Instruction when `explorer` is set: use `explorer_action` for every navigation or source-fact request. Speak the tool's `spokenText`. Never invent nodes or arrows. When `explorer` is `table`, use the table actions and never calculate values yourself.
4. Set `EXPLORER_VOICE_SECRET` in `.env` locally, and as a Cloudflare secret in production.

With `DRISHYA_AGENT` and `EXPLORER_VOICE_SECRET` both set, **Talk to diagram** starts this call. The call's session lives in one FastAPI process, so on Vercel prefer the Cloudflare copy for Voice Agent calls.

## Managed Agent (optional)

Create a dedicated Gemma 4 Managed Agent with no connectors. Put its id in `EXPLORER_MANAGED_AGENT_ID`. Without it, extraction uses the Gemma 4 vision API.

## What this does not do

- Claiming live Voice Agent tool tests passed
- Claiming WCAG conformance without a screen-reader audit
