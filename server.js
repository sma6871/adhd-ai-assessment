'use strict';

// Minimal API + static server for the ADHD Structured Assessment Companion.
// Stage 1 (V1 ASRS screener) is served as the existing static index.html.
// Stage 2 (Adult ADHD Symptoms interview) is driven by this API + stage2.html.
// Sessions are held in memory and snapshotted to data/<id>.json (one JSON doc per assessment).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assessment = require('./model/assessment');
const { getProgress, STORAGE_DIR, isValidSessionId } = assessment;

const PKG = (function () {
  try { return require('./package.json'); } catch (e) { return {}; }
})();
const APP_VERSION = PKG.version || 'unknown';

const PORT = process.env.PORT || 3000;
if (!fs.existsSync(STORAGE_DIR)) fs.mkdirSync(STORAGE_DIR, { recursive: true });

// Retention (B3): prune snapshots older than 30 days at boot and every 24h.
assessment.pruneOldSnapshots();
setInterval(() => assessment.pruneOldSnapshots(), 24 * 60 * 60 * 1000).unref();

const sessions = new Map();

// Session eviction (A7): drop in-memory sessions idle for 2h. Safe — they
// rehydrate from disk via getOrLoadSession.
const SESSION_IDLE_MS = 2 * 60 * 60 * 1000;
const sessionSeen = new Map(); // id -> last-access timestamp (ms)
function touchSession(id) { sessionSeen.set(id, Date.now()); }
function untouchSession(id) { sessionSeen.delete(id); sessions.delete(id); }
function evictIdleSessions() {
  const now = Date.now();
  for (const [id, t] of sessionSeen) {
    if (now - t > SESSION_IDLE_MS) untouchSession(id);
  }
}
setInterval(evictIdleSessions, 15 * 60 * 1000).unref();

// Rate limit (A6): 30 requests/min per IP on all /api/* routes. In-memory only.
const RATE_LIMIT = 30;
const RATE_WINDOW_MS = 60 * 1000;
const rateBuckets = new Map(); // ip -> { count, resetAt }
function isRateLimited(ip) {
  const now = Date.now();
  let b = rateBuckets.get(ip);
  if (!b || now >= b.resetAt) {
    b = { count: 0, resetAt: now + RATE_WINDOW_MS };
    rateBuckets.set(ip, b);
  }
  b.count += 1;
  if (rateBuckets.size > 500) {
    for (const [k, v] of rateBuckets) { if (now >= v.resetAt) rateBuckets.delete(k); }
  }
  return b.count > RATE_LIMIT;
}

// Restore a session from the in-memory map, or rehydrate it from its disk snapshot.
// Makes /api/state, /api/answer, /api/report and resume survive a server restart.
function getOrLoadSession(id) {
  let state = sessions.get(id);
  if (!state) {
    state = assessment.loadSnapshot(id);
    if (state) sessions.set(id, state);
  }
  if (state) touchSession(id);
  return state || null;
}

// Single canonical persistence path (replaces the old server-local snapshot()).
function persist(state) { assessment.snapshot(state); }

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// Request-body cap (A5): reject bodies over 256KB with 413. Excess bytes are
// drained (not buffered) so memory stays bounded while the stream ends cleanly.
const MAX_BODY_BYTES = 256 * 1024;
function readBody(req) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { tooLarge = true; return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) {
        const err = new Error('body too large');
        err.code = 'BODY_TOO_LARGE';
        return reject(err);
      }
      const buf = Buffer.concat(chunks);
      if (!buf.length) return resolve({});
      const type = req.headers['content-type'] || '';
      if (type.includes('application/json')) {
        try { resolve(JSON.parse(buf.toString())); } catch (e) { reject(e); }
      } else {
        try { resolve(JSON.parse(buf.toString())); } catch (e) { resolve({}); }
      }
    });
    req.on('error', reject);
  });
}

// Read + parse an API request body. Sends 413 and returns null when the body
// exceeds the cap; returns {} on any other read/parse failure (as before).
async function readApiBody(req, res) {
  try {
    return await readBody(req);
  } catch (e) {
    if (e && e.code === 'BODY_TOO_LARGE') {
      sendJson(res, 413, { error: 'body too large' });
      return null;
    }
    return {};
  }
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(body);
}

function serveStatic(res, filePath) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const p = url.pathname;

  // --- API routes ---
  // Rate limit (A6): 30 requests/min per IP on all /api/* routes.
  // Skipped when NODE_ENV=test so self-tests can drive full pipelines.
  if (p.startsWith('/api/') && process.env.NODE_ENV !== 'test') {
    const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
    if (isRateLimited(ip)) return sendJson(res, 429, { error: 'rate limited' });
  }

  // Stage 1 (ASRS screener) hands off to Stage 2 here with the LOCKED language.
  if (p === '/api/session' && (req.method === 'POST' || req.method === 'GET')) {
    const body = await readApiBody(req, res);
    if (body === null) return; // 413 already sent
    const id = crypto.randomUUID();
    // Language is set ONCE, at creation. createStage2Assessment locks it to en|fa; anything
    // else defaults to 'en'. There is no later path to change it server-side (locked after Stage 1).
    const state = assessment.createStage2Assessment(id, body.lang);
    // Stage 1 screening result, validated as 'positive' | 'negative' | null (C1).
    if (body.screening === 'positive' || body.screening === 'negative') state.screening = body.screening;
    sessions.set(id, state);
    touchSession(id);
    const init = assessment.begin(state);   // mutates state.pending (first criterion)
    persist(state);                          // snapshot AFTER begin() so resume sees the in-flight question
    return sendJson(res, 200, { id, ...init });
  }

  // Reset: destructive. Deletes the in-memory session + on-disk snapshot.
  const mReset = p.match(/^\/api\/session\/reset$/);
  if (mReset && req.method === 'POST') {
    const body = await readApiBody(req, res);
    if (body === null) return; // 413 already sent
    const id = body.id || url.searchParams.get('id');
    if (!id) return sendJson(res, 400, { error: 'missing id' });
    if (!isValidSessionId(id)) return sendJson(res, 400, { error: 'invalid_id' });
    untouchSession(id);
    assessment.clearSnapshot(id);
    return sendJson(res, 200, { reset: true, id });
  }

  const mAnswer = p.match(/^\/api\/answer\/([A-Za-z0-9_-]+)$/);
  if (mAnswer && req.method === 'POST') {
    const id = mAnswer[1];
    const state = getOrLoadSession(id);
    if (!state) return sendJson(res, 404, { error: 'session not found' });
    const body = await readApiBody(req, res);
    if (body === null) return; // 413 already sent
    const answer = body.answer || '';
    // NOTE: state.lang is LOCKED at creation (Stage 1 onboarding). Any lang
    // field sent here is intentionally ignored — no competing language sources.
    const result = await assessment.processTurn(state, answer);
    persist(state);
    return sendJson(res, 200, result);
  }

  // Resume state for an existing session id. Language comes ONLY from the server
  // (state.lang), never from the client. Returns the reconstructed in-flight
  // question so the UI can restore exactly where it left off.
  const mState = p.match(/^\/api\/state\/([A-Za-z0-9_-]+)$/);
  if (mState && req.method === 'GET') {
    const id = mState[1];
    const state = getOrLoadSession(id);
    if (!state) return sendJson(res, 404, { id, error: 'session not found' });
    const question = (state.stage !== 'REPORT' && state.stage !== 'SCREENING')
      ? assessment.currentQuestion(state, state.lang)
      : null;
    return sendJson(res, 200, {
      id,
      lang: state.lang,
      screening: state.screening,
      stage: state.stage,
      pending: state.pending,
      completed: state.stage === 'REPORT',
      progress: getProgress(state),
      question: question || null,
      pendingKind: (state.pending && state.pending.kind) || null,
      pendingCid: (state.pending && state.pending.cid) || null,
    });
  }

  const mReport = p.match(/^\/api\/report\/([A-Za-z0-9_-]+)$/);
  if (mReport && req.method === 'GET') {
    const id = mReport[1];
    const state = getOrLoadSession(id);
    if (!state) return sendJson(res, 404, { id, error: 'session not found' });
    return sendJson(res, 200, { id, report: assessment.getReport(state) });
  }

  // Export session as a portable, versioned JSON blob (Save & continue later).
  const mExport = p.match(/^\/api\/export\/([A-Za-z0-9_-]+)$/);
  if (mExport && req.method === 'GET') {
    const id = mExport[1];
    const state = getOrLoadSession(id);
    if (!state) return sendJson(res, 404, { id, error: 'session not found' });
    const blob = assessment.exportSession(state);
    return sendJson(res, 200, blob);
  }

    // Import a previously exported session blob.
  // If a session with the same id already exists, the caller must explicitly confirm
  // overwrite via ?force=1 (the UI prompts before sending this).
  const mImport = p.match(/^\/api\/import$/);
  if (mImport && req.method === 'POST') {
    const body = await readApiBody(req, res);
    if (body === null) return; // 413 already sent
    const force = url.searchParams.get('force') === '1';
    const result = assessment.importSession(body);
    if (result.error) {
      return sendJson(res, 400, { error: result.error });
    }
    const state = result.state;
    const existing = sessions.get(state.id);
    if (existing && !force) {
      return sendJson(res, 409, { error: 'session_exists', id: state.id });
    }
    sessions.set(state.id, state);
    touchSession(state.id);
    persist(state);
    return sendJson(res, 200, { id: state.id, lang: state.lang, stage: state.stage, imported: true });
  }

  // Human-readable assessment export (plain text, suitable for printing/sharing).
  // Produces a Markdown-like text document from the full session state + report.
  // Does NOT expose: session IDs, localhost URLs, API keys, internal prompts, debug info.
  const mHumanExport = p.match(/^\/api\/export-human\/([A-Za-z0-9_-]+)$/);
  if (mHumanExport && req.method === 'GET') {
    const id = mHumanExport[1];
    const state = getOrLoadSession(id);
    if (!state) return sendJson(res, 404, { id, error: 'session not found' });
    const report = assessment.getReport(state);
    const text = assessment.exportHumanReadable(state, report);
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment; filename="adhd-assessment-export.txt"',
    });
    res.end(text);
    return;
  }

  // --- Health check (for Docker HEALTHCHECK / load balancer probes) ---
  if (p === '/health') {
    return sendJson(res, 200, { status: 'ok', uptime: process.uptime(), version: APP_VERSION });
  }

  // --- App version (shown in the UI so the running release is identifiable) ---
  if (p === '/api/version') {
    return sendJson(res, 200, { name: PKG.name || 'adhd-assessment', version: APP_VERSION });
  }

  // --- Static routes ---
  if (p === '/' || p === '/index.html') {
    return serveStatic(res, path.join(__dirname, 'index.html'));
  }
  if (p === '/stage2' || p === '/stage2.html') {
    return serveStatic(res, path.join(__dirname, 'stage2.html'));
  }
  if (p === '/design-tokens.css') {
    return serveStatic(res, path.join(__dirname, 'design-tokens.css'));
  }
  if (p === '/stage2-language.js') {
    return serveStatic(res, path.join(__dirname, 'stage2-language.js'));
  }
  if (p === '/favicon.ico') {
    const ico = '<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="%23006a61"/><path d="M8 8h16v2H8zM8 12h16v2H8zM8 16h10v2H8zM8 20h16v2H8zM8 24h10v2H8z" fill="%23ffffff"/></svg>';
    res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
    res.end(ico);
    return;
  }

  // Deny sensitive paths
  if (p.includes('/.git/') || p === '/.git' || p.endsWith('.zip')) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

process.on('SIGINT', () => { console.log('\nShutting down (SIGINT).'); server.close(() => process.exit(0)); });
process.on('SIGTERM', () => { console.log('\nShutting down (SIGTERM).'); server.close(() => process.exit(0)); });

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`ADHD Assessment server listening on http://localhost:${PORT}`);
    console.log('  Stage 1 (V1 ASRS): http://localhost:' + PORT + '/');
    console.log('  Stage 2 (interview): http://localhost:' + PORT + '/stage2');
    if (!process.env.GROQ_API_KEY) {
      console.warn('  WARN: GROQ_API_KEY not set — Stage 2 extraction will fail until set.');
    }
  });
} else {
  module.exports = server;
}
module.exports._assessment = assessment;
module.exports._MIME = MIME;
module.exports._serveStatic = serveStatic;
module.exports._sendJson = sendJson;
