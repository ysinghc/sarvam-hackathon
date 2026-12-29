# Running and hosting Drishya

## Describe your own lecture

```
uv run drishya lecture.mp4 --language hi-IN --out out
```

`out/` gets `narrated.mp4` (the lecture with descriptions added), `moments.json`, and a picture and a WAV file for each description.

- `--decider clef` skips Themis.
- `--dub` first dubs the lecture with the Content Studio dubbing API, for about ₹40 a minute. It uses a stock voice and does not clone the teacher's.

The captions need the Noto fonts (`fonts-noto` on Ubuntu).

## Web app

`uv run drishya-web` serves the app at http://localhost:8000. The samples play without using credits. To make them again, run `samples/make.py` and `samples/make_page.py`.

| Key | On a page | In a lecture |
|---|---|---|
| K | Play or pause | Play or pause |
| N | Next part | Next visual |
| B | Part before | |
| H | Next heading | |
| J / L | Page before or after | |
| + / − | Text size | |
| R | | Repeat the description |
| Q | Ask a question | Ask a question |
| T | Start or end a call | Hear the teacher's words in your language |
| P | | Practice question |
| D | | Speak a note |

**Calls:** create a Voice Agent with the input variables `page`, `part` and `language`. Set `DRISHYA_AGENT` to `organisation/workspace/agent` and `SARVAM_AGENT_KEY` to a Voice Agents key, which is not the usual Sarvam key.

## The live site

| Address | Runs on |
|---|---|
| [drishya.lothnic.dev](https://drishya.lothnic.dev) | Vercel for reading pages, speech and calls. Everything else comes from the Worker. |
| [drishya.ysinghc.in](https://drishya.ysinghc.in) | Cloudflare Worker (`cloudflare/worker.js`), with files in R2 |

The 20 lectures are from MIT 14.310x and were prepared beforehand in ten Indian languages. `cloudflare/preprocess_lectures.py` cuts the clips and describes the visuals, and `cloudflare/preprocess_languages.py` adds the other nine languages. To host the app where uploads are small, leave out the library's sound and video and set `DRISHYA_LIBRARY` to a site that has them.

**Accounts** are for Co-work, saved files and connected apps, and there are at most 5 in this preview. Passwords are hashed with PBKDF2. Deleting an account also deletes its files, Co-work chats and app connections. Access that an app granted must also be removed in that app's own settings.

**Co-work** runs on Sarvam Managed Agents (`COWORK_AGENT_ID`). Its server code is in `cloudflare/cowork.js` and its page in `drishya/web/cowork*.js`.

### Limits on the Worker

Set in `cloudflare/wrangler.toml`. Days change at midnight UTC.

| Limit | Value |
|---|---|
| Credits a day, for everyone together | 2,000 |
| Credits a day, for a visitor without an account | 150, about three full pages |
| Live requests a day, for everyone together | 400 |
| Live requests per person | 15 every 10 minutes, 60 a day |

An admin can reset the day's credits with `POST /api/admin/credits/reset` and the `x-admin-token` header.

### Deploying

A push to `main` runs `.github/workflows/deploy.yml`. It copies changed files in `drishya/web/`, `demo/` and `samples/` to R2, then deploys the Worker. The Vercel app is deployed separately, when `drishya/*.py` changes.

- GitHub secrets: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. The token needs Workers Scripts Write, Workers R2 Storage Read and Write, Workers Routes Write, Account Settings Read and Zone Read.
- Worker secret: `wrangler secret put SARVAM_API_KEY`.

## Tests

```
uv run pytest tests
node --test "tests/*.test.mjs"    # Node 22.15 or newer
```

Neither needs a key.
