# Diagram explorer setup (Phase 1)

**Explore diagram** opens a picture from the page reader. Each component is explained aloud with Sarvam Bulbul and highlighted on the diagram itself.

## Local demo (no credits)

```
$env:PYTHONUTF8=1
uv run drishya-web
```

Open http://127.0.0.1:8000/read.html, open the **जल चक्र** sample, then **Explore diagram**. The overview is spoken at once.

Try: click **वाष्पीकरण** in the list or on the diagram, **Explain component**, **Connections**, a **Leads to** link, **Follow a path to**, **Go back**, **Explain all components**, then **Esc**. Reading position stays on the page, and the page's own Play button carries on reading the page.

Keys inside the explorer: `K` plays or stops the explorer audio, `N` and `B` move between components, `T` talks to the diagram, `Esc` goes back to the page. Turn off **Read each step aloud** to use a screen reader without a second voice.

The cell-cycle and refraction samples have prepared diagrams too. Speed of light is a table and is out of Phase 1.

## Audio and credits

- The sample diagrams use recordings in `samples/pages/explorer-audio/`. After changing a fixture, run `uv run python samples/make_explorer_audio.py`.
- A new picture is prepared once with Gemma 4 and checked with Clef (4 credits). Each new spoken line costs 1 credit; lines are cached.
- If the server's voice fails, the browser's own voice is used.
- `DRISHYA_EXPLORER=0` hides the explorer.

## Talk to diagram

By default **Talk to diagram** is push-to-talk: Saaras hears one command, the explorer carries it out, and Bulbul answers. This spends credits and needs no setup.

## Voice Agent (optional)

On a **draft/test** version of the existing page agent, or a dedicated explorer agent:

1. Add optional variables: `explorer`, `explorer_id`, `explorer_capability`. Keep `page`, `part`, `language`.
2. Add one HTTPS tool named `explorer_action`.
   - Method POST
   - URL `https://<your-host>/api/explorers/voice-tool`
   - Header `x-explorer-secret` = the same value as `EXPLORER_VOICE_SECRET`
   - Body fields: `action`, `capability` mapped from `explorer_capability` (do not ask the model to invent the secret), and optional `query`, `nodeId`, `edgeId`, `targetId` or a nested `args`
   - Allowlisted actions: overview, list_components, select_component, next_component, previous_component, connections, follow_edge, follow_path, back, repeat, explain_component, find_component
3. Instruction when `explorer` is set: use `explorer_action` for every navigation or source-fact request. Speak the tool's `spokenText`. Never invent nodes or arrows.
4. Set `EXPLORER_VOICE_SECRET` in `.env` locally, and as a Cloudflare secret in production.

With `DRISHYA_AGENT` and `EXPLORER_VOICE_SECRET` both set, **Talk to diagram** starts this call. The call's session lives in one FastAPI process, so on Vercel prefer the Cloudflare copy for Voice Agent calls.

## Managed Agent (optional)

Create a dedicated Gemma 4 Managed Agent with no connectors. Put its id in `EXPLORER_MANAGED_AGENT_ID`. Without it, extraction uses the Gemma 4 vision API.

## What this phase does not do

- Table explorer (Phase 2)
- Claiming live Voice Agent tool tests passed
- Claiming WCAG conformance without a screen-reader audit
