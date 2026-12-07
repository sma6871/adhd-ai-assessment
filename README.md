# ADHD Structured Assessment Companion

A structured, non-diagnostic self-assessment for adult ADHD. It combines an ASRS-style screener
with a guided interview, then produces a deterministic evidence summary. It is **not** a medical
diagnosis and does not replace evaluation by a qualified clinician.

Clinical rules live in [`CLINICAL_ADHD_PROTOCOL.md`](CLINICAL_ADHD_PROTOCOL.md).

## Requirements

- Node.js 20 or newer
- A Groq API key (used for interview evidence extraction)

## Environment variables

| Variable | Purpose |
| --- | --- |
| `GROQ_API_KEY` | Groq API key (required for the interview stage) |
| `GROQ_MODEL` | Override the extraction model (default `openai/gpt-oss-120b`) |
| `PORT` | HTTP port (default `3000`) |

Copy `env.example` to `.env` and fill in the values.

## Run locally

```sh
npm start
```

Then open <http://localhost:3000>.

## Run with Docker Compose

```sh
docker compose up -d --build
```

The app listens on `127.0.0.1:3100` only, so a reverse proxy or tunnel on the host can reach it
without exposing the container on all interfaces.

## Run tests

```sh
npm test
```

Every `test/*.self-test.js` file runs with `NODE_ENV=test`; any failure exits non-zero.

## Data and retention

Sessions are snapshotted as JSON files under `data/` (one document per assessment). Snapshots
older than **30 days** are pruned automatically at startup and once per day.
