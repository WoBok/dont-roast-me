#!/usr/bin/env node
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3050);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'leaderboard.json');
const META_FILE = path.join(DATA_DIR, 'meta.json');
const BANNED_FILE = path.join(DATA_DIR, 'banned.json');
const SECRET_FILE = path.join(DATA_DIR, 'token_secret.key');
const CONTOURS_FILE = path.join(__dirname, 'bird-contours.json');

const TOP_LIMIT = 10;
const MAX_STORED = 5000;
const MAX_BODY_BYTES = 131072; // 128 KB
const TOKEN_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_FLAPS = 25000;
const MAX_REPLAY_TICKS = 360000; // 100 minutes @ 60Hz
const MAX_ACTIVE_RUNS = 10000;

// Chunked pipe streaming parameters (sweet spot for 2C2G server + mobile UX)
const INITIAL_PIPES_COUNT = 12;
const CHUNK_MIN_PIPES = 8;
const CHUNK_MAX_PIPES = 12;
const CHUNK_MAX_REMAINING_BUFFER = 6; // client requests when <= 4 left; server allows up to 6
const MIN_MS_PER_PIPE = 1100; // ~1308ms/pipe @ 60Hz; 1100ms allows slight clock/network jitter
const MAX_CHUNK_IDLE_MS = 45000; // max idle overhead per active chunk (in addition to normal flight time)
const SKIP_DURATION_CHECK = process.env.SKIP_DURATION_CHECK === '1'; // automated tests only

// Default UTC+8 (Asia/Shanghai) so weekly reset triggers at Monday 00:00 Beijing Time
const RESET_TZ_OFFSET_HOURS = Number(
  process.env.RESET_TZ_OFFSET_HOURS !== undefined ? process.env.RESET_TZ_OFFSET_HOURS : 8
);
const TZ_OFFSET_MS = RESET_TZ_OFFSET_HOURS * 3600 * 1000;

fs.mkdirSync(DATA_DIR, { recursive: true });

function loadOrCreateSecret() {
  if (process.env.TOKEN_SECRET && process.env.TOKEN_SECRET.length >= 16) {
    return process.env.TOKEN_SECRET;
  }
  try {
    if (fs.existsSync(SECRET_FILE)) {
      const s = fs.readFileSync(SECRET_FILE, 'utf8').trim();
      if (s.length >= 32) return s;
    }
  } catch (err) {
    console.error('[leaderboard] failed to read secret file:', err.message);
  }
  const secret = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(SECRET_FILE, secret + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    console.error('[leaderboard] failed to persist secret:', err.message);
  }
  return secret;
}

const TOKEN_SECRET = loadOrCreateSecret();
const BIRD_CONTOURS = JSON.parse(fs.readFileSync(CONTOURS_FILE, 'utf8'));

// ============================================================
// Deterministic Physics Engine (100% identical to play.html)
// ============================================================
const LOGICAL_W = 288;
const LOGICAL_H = 512;
const GROUND_H = 112;
const PLAY_H = LOGICAL_H - GROUND_H; // 400
const BIRD_X = 80;
const BIRD_START_Y = 246;
const BIRD_HIT_W = 20;
const BIRD_HIT_H = 20;
const GRAVITY = 0.3;
const FLAP_VEL = -5.46;
const MAX_FALL_VEL = 8.0;
const FLAP_VROT = -10.0;
const ROT_ACCEL = 0.4;
const MIN_ROT_DEG = -20.0;
const MAX_ROT_DEG = 90.0;
const PIPE_W = 52;
const PIPE_GAP = 96;
const PIPE_SPEED = 2.0;
const PIPE_SPACING = 157;
const PIPE_BOT_MIN = 180;
const PIPE_BOT_MAX = 360;

function getBirdKey(flapTimer, vy) {
  if (flapTimer > 11) return 'up';
  if (flapTimer > 9) return 'mid';
  if (flapTimer > 4) return 'down';
  if (flapTimer > 1) return 'mid';
  return vy > 3.5 ? 'up' : 'mid';
}

function checkBirdPipeContourHit(bird, p) {
  const cx = bird.x + BIRD_HIT_W * 0.5;
  const cy = bird.y + BIRD_HIT_H * 0.5;
  if (p.x > cx + 28 || p.x + PIPE_W < cx - 28) return false;
  const pts = BIRD_CONTOURS[getBirdKey(bird.flapTimer, bird.vy)];
  const rad = (bird.rotDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const pRight = p.x + PIPE_W;
  const capH = 22;
  const shaftLeft = p.x + 4;
  const shaftRight = pRight - 4;
  const topCapY = p.topH - capH;
  const botCapY = p.botY + capH;
  for (let i = 0; i < pts.length; i++) {
    const dx = pts[i][0];
    const dy = pts[i][1];
    const wx = cx + dx * cos - dy * sin;
    const wy = cy + dx * sin + dy * cos;
    if (wx < p.x || wx > pRight) continue;
    if (wy <= p.topH) {
      if (wy >= topCapY || (wx >= shaftLeft && wx <= shaftRight)) return true;
    } else if (wy >= p.botY) {
      if (wy <= botCapY || (wx >= shaftLeft && wx <= shaftRight)) return true;
    }
  }
  return false;
}

// Generate count random botY values coupled with server secret + prior entropy
function generatePipeBatch(count, entropyInput) {
  const out = new Array(count);
  const salt = crypto.randomBytes(16).toString('hex');
  for (let i = 0; i < count; i++) {
    const h = crypto
      .createHmac('sha256', TOKEN_SECRET)
      .update(`${salt}:${entropyInput}:${i}`)
      .digest();
    const u32 = h.readUInt32BE(0);
    const rnd = u32 / 4294967296;
    out[i] = Math.round(PIPE_BOT_MIN + rnd * (PIPE_BOT_MAX - PIPE_BOT_MIN));
  }
  return out;
}

function randomChunkSize() {
  const span = CHUNK_MAX_PIPES - CHUNK_MIN_PIPES + 1;
  return CHUNK_MIN_PIPES + crypto.randomInt(0, span);
}

// Create initial simulation state (exact match to play.html startPlayingWithFlap)
function createSimState(initialPipes) {
  const state = {
    bird: {
      x: BIRD_X,
      y: BIRD_START_Y,
      vy: 0,
      rotDeg: 0,
      vRot: 0,
      flapTimer: 0
    },
    pipesOnScreen: [],
    nextPipeIdx: 0,
    score: 0,
    tick: 0,
    crashed: false,
    outOfPipes: false
  };

  const botY0 = initialPipes[0];
  state.pipesOnScreen.push({ x: LOGICAL_W + 96, topH: botY0 - PIPE_GAP, botY: botY0, passed: false });
  state.nextPipeIdx = 1;

  // Initial start flap
  state.bird.vy = FLAP_VEL;
  state.bird.vRot = FLAP_VROT;
  state.bird.flapTimer = 14;

  return state;
}

function cloneSimState(st) {
  return {
    bird: { ...st.bird },
    pipesOnScreen: st.pipesOnScreen.map((p) => ({ ...p })),
    nextPipeIdx: st.nextPipeIdx,
    score: st.score,
    tick: st.tick,
    crashed: st.crashed,
    outOfPipes: st.outOfPipes
  };
}

// Advance simState from st.tick up to targetEndTick (exclusive) using flapsDelta
function advanceSimState(st, allPipes, flapsDelta, targetEndTick, stopOnCrash = true) {
  let flapPtr = 0;
  const endTick = Math.min(MAX_REPLAY_TICKS, targetEndTick);

  while (st.tick < endTick) {
    if (st.crashed) break;
    const t = st.tick;

    if (flapPtr < flapsDelta.length && flapsDelta[flapPtr] === t) {
      if (st.bird.y >= 0) {
        st.bird.vy = FLAP_VEL;
        st.bird.vRot = FLAP_VROT;
        st.bird.flapTimer = 14;
      }
      flapPtr++;
    }

    if (st.bird.flapTimer > 0) st.bird.flapTimer--;
    st.bird.vy = Math.min(st.bird.vy + GRAVITY, MAX_FALL_VEL);
    st.bird.y += st.bird.vy;
    st.bird.rotDeg += st.bird.vRot;
    st.bird.vRot += ROT_ACCEL;
    if (st.bird.rotDeg < MIN_ROT_DEG) st.bird.rotDeg = MIN_ROT_DEG;
    if (st.bird.rotDeg > MAX_ROT_DEG) st.bird.rotDeg = MAX_ROT_DEG;

    const lastPipe = st.pipesOnScreen[st.pipesOnScreen.length - 1];
    let needSpawnX = null;
    if (!lastPipe) {
      needSpawnX = LOGICAL_W + 20;
    } else if ((LOGICAL_W + 20) - lastPipe.x >= PIPE_SPACING) {
      needSpawnX = lastPipe.x + PIPE_SPACING;
    }

    if (needSpawnX !== null) {
      if (st.nextPipeIdx >= allPipes.length) {
        st.outOfPipes = true;
        st.crashed = true;
        break;
      }
      const botY = allPipes[st.nextPipeIdx++];
      st.pipesOnScreen.push({ x: needSpawnX, topH: botY - PIPE_GAP, botY, passed: false });
    }

    for (let i = st.pipesOnScreen.length - 1; i >= 0; i--) {
      const p = st.pipesOnScreen[i];
      p.x -= PIPE_SPEED;
      if (!p.passed && p.x + PIPE_W * 0.5 <= st.bird.x + BIRD_HIT_W * 0.5) {
        p.passed = true;
        st.score++;
      }
      if (checkBirdPipeContourHit(st.bird, p)) {
        st.crashed = true;
        if (stopOnCrash) {
          st.tick++;
          return st;
        }
      }
      if (p.x + PIPE_W < -30) {
        st.pipesOnScreen.splice(i, 1);
      }
    }

    if (st.bird.y + BIRD_HIT_H >= PLAY_H) {
      st.crashed = true;
      st.tick++;
      return st;
    }

    st.tick++;
  }

  return st;
}

// ============================================================
// Active Run Sessions (Bounded Memory, Chain Token + Mutex)
// ============================================================
const activeRuns = new Map(); // runId -> session
const deviceActiveRuns = new Map(); // deviceId -> [runId, ...] (max 2: active + prefetched)

function signChunkToken(runId, seq) {
  const payload = `${runId}.${seq}`;
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyChunkToken(token) {
  if (typeof token !== 'string' || token.length < 24 || token.length > 256) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [runId, seqStr, sig] = parts;
  if (!runId || !/^\d+$/.test(seqStr) || !sig) return null;
  const payload = `${runId}.${seqStr}`;
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  return { runId, seq: Number(seqStr) };
}

function cleanupActiveRuns(now = Date.now()) {
  for (const [id, run] of activeRuns) {
    if (run.expiresAt <= now || run.closed) {
      activeRuns.delete(id);
      if (run.deviceId) {
        const arr = deviceActiveRuns.get(run.deviceId);
        if (arr) {
          const nextArr = arr.filter((x) => x !== id);
          if (nextArr.length) deviceActiveRuns.set(run.deviceId, nextArr);
          else deviceActiveRuns.delete(run.deviceId);
        }
      }
    }
  }
  if (activeRuns.size > MAX_ACTIVE_RUNS) {
    const excess = activeRuns.size - MAX_ACTIVE_RUNS;
    let i = 0;
    for (const [id, run] of activeRuns) {
      activeRuns.delete(id);
      if (run.deviceId) {
        const arr = deviceActiveRuns.get(run.deviceId);
        if (arr) {
          const nextArr = arr.filter((x) => x !== id);
          if (nextArr.length) deviceActiveRuns.set(run.deviceId, nextArr);
          else deviceActiveRuns.delete(run.deviceId);
        }
      }
      if (++i >= excess) break;
    }
  }
}

// ============================================================
// Lightweight In-Memory IP Rate Limiter (Bounded Memory)
// ============================================================
const rateBuckets = new Map();

function checkRateLimit(key, limit, windowMs, now = Date.now()) {
  let b = rateBuckets.get(key);
  if (!b || b.resetAt <= now) {
    b = { count: 1, resetAt: now + windowMs };
    rateBuckets.set(key, b);
    return true;
  }
  if (b.count >= limit) return false;
  b.count++;
  return true;
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim().slice(0, 64);
  }
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim().slice(0, 64);
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  cleanupActiveRuns(now);
  for (const [k, b] of rateBuckets) {
    if (b.resetAt <= now) rateBuckets.delete(k);
  }
}, 5 * 60 * 1000);
if (cleanupTimer.unref) cleanupTimer.unref();

// ============================================================
// Leaderboard Storage, Banned Devices & Live Reload (for admin.js)
// ============================================================
let recordsMtimeMs = 0;
let bannedMtimeMs = 0;
let bannedDevices = new Set();

function getFileMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

function loadBannedDevices() {
  try {
    if (!fs.existsSync(BANNED_FILE)) {
      bannedMtimeMs = 0;
      return new Set();
    }
    bannedMtimeMs = getFileMtimeMs(BANNED_FILE);
    const parsed = JSON.parse(fs.readFileSync(BANNED_FILE, 'utf8'));
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()));
    }
  } catch (err) {
    console.error('[leaderboard] failed to load banned list:', err.message);
  }
  return new Set();
}

function syncExternalEditsIfNeeded() {
  const curDataMtime = getFileMtimeMs(DATA_FILE);
  if (curDataMtime && curDataMtime !== recordsMtimeMs) {
    records = sortRecords(loadRecords());
  }
  const curBanMtime = getFileMtimeMs(BANNED_FILE);
  if (curBanMtime !== bannedMtimeMs) {
    bannedDevices = loadBannedDevices();
  }
}

function getWeekKey(nowMs = Date.now()) {
  const shifted = new Date(nowMs + TZ_OFFSET_MS);
  const day = shifted.getUTCDay();
  const diffToMonday = (day + 6) % 7;
  shifted.setUTCDate(shifted.getUTCDate() - diffToMonday);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function loadMeta() {
  try {
    if (!fs.existsSync(META_FILE)) return { weekKey: getWeekKey() };
    const parsed = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
    if (parsed && typeof parsed.weekKey === 'string' && parsed.weekKey) {
      return parsed;
    }
  } catch (err) {
    console.error('[leaderboard] failed to load meta:', err.message);
  }
  return { weekKey: getWeekKey() };
}

function saveMeta(metaObj) {
  const tmp = META_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(metaObj, null, 2), 'utf8');
  fs.renameSync(tmp, META_FILE);
}

function loadRecords() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      recordsMtimeMs = 0;
      return [];
    }
    recordsMtimeMs = getFileMtimeMs(DATA_FILE);
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((r) => r && typeof r.name === 'string' && typeof r.score === 'number' && Number.isFinite(r.score))
      .map((r, i) => ({
        deviceId: typeof r.deviceId === 'string' && r.deviceId.trim() ? r.deviceId.trim() : `legacy-${i}-${r.name}`,
        name: r.name.trim().slice(0, 12),
        score: Math.max(0, Math.floor(r.score)),
        updatedAt: typeof r.updatedAt === 'number' ? r.updatedAt : Date.now()
      }));
  } catch (err) {
    console.error('[leaderboard] failed to load data:', err.message);
    return [];
  }
}

function saveRecords(list) {
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
  fs.renameSync(tmp, DATA_FILE);
  recordsMtimeMs = getFileMtimeMs(DATA_FILE);
}

let records = loadRecords();
let meta = loadMeta();
bannedDevices = loadBannedDevices();
if (!fs.existsSync(META_FILE)) saveMeta(meta);

function sortRecords(list) {
  list.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (a.updatedAt || 0) - (b.updatedAt || 0);
  });
  return list;
}

sortRecords(records);

function performWeeklyResetIfNeeded(nowMs = Date.now()) {
  const currentWeekKey = getWeekKey(nowMs);
  if (meta.weekKey === currentWeekKey) return false;

  syncExternalEditsIfNeeded();
  sortRecords(records);
  const champion = records.length > 0 && records[0].score > 0 ? records[0] : null;
  const championDeviceId = champion ? champion.deviceId : null;

  let clearedCount = 0;
  for (const r of records) {
    if (championDeviceId && r.deviceId === championDeviceId) continue;
    if (r.score > 0) {
      r.score = 0;
      clearedCount++;
    }
  }

  sortRecords(records);
  saveRecords(records);
  meta = {
    weekKey: currentWeekKey,
    lastResetAt: nowMs,
    preservedChampion: champion ? { name: champion.name, score: champion.score } : null
  };
  saveMeta(meta);
  console.log(
    `[flappy-leaderboard] weekly reset for week ${currentWeekKey}: cleared ${clearedCount} entries, preserved #1=${
      champion ? `${champion.name}(${champion.score})` : 'none'
    }`
  );
  return true;
}

performWeeklyResetIfNeeded();
const resetTimer = setInterval(() => {
  try {
    performWeeklyResetIfNeeded();
  } catch (err) {
    console.error('[leaderboard] weekly reset check failed:', err.message);
  }
}, 60 * 1000);
if (resetTimer.unref) resetTimer.unref();

function getActiveRankedRecords() {
  return records.filter((r) => r.score > 0);
}

function getTopList(viewerDeviceId) {
  return getActiveRankedRecords()
    .slice(0, TOP_LIMIT)
    .map((r, idx) => ({
      rank: idx + 1,
      name: r.name,
      score: r.score,
      updatedAt: r.updatedAt,
      isMe: Boolean(viewerDeviceId && r.deviceId === viewerDeviceId)
    }));
}

function getPlayerInfo(deviceId) {
  if (!deviceId) return null;
  const rec = records.find((r) => r.deviceId === deviceId);
  if (!rec) return null;
  let rank = null;
  if (rec.score > 0) {
    const active = getActiveRankedRecords();
    const idx = active.findIndex((r) => r.deviceId === deviceId);
    if (idx >= 0) rank = idx + 1;
  }
  return { name: rec.name, score: rec.score, rank };
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  setCors(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

// Black-box silent shadow-accept: returns 200 ok without persisting cheated score or leaking reason
function sendShadowSuccess(res, deviceId, fallbackName) {
  const myPlayer = getPlayerInfo(deviceId);
  return sendJson(res, 200, {
    ok: true,
    weekKey: meta.weekKey,
    verifiedScore: 0,
    rank: myPlayer ? myPlayer.rank : null,
    bestScore: myPlayer ? myPlayer.score : 0,
    name: myPlayer ? myPlayer.name : fallbackName,
    myPlayer,
    items: getTopList(deviceId)
  });
}

function parseRequestUrl(urlStr) {
  const parsed = new URL(urlStr || '/', 'http://127.0.0.1');
  const route = parsed.pathname.replace(/^\/flappy-api(?=\/|$)/, '') || '/';
  return { route, searchParams: parsed.searchParams };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sanitizeName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 12);
}

function sanitizeDeviceId(raw) {
  if (typeof raw !== 'string') return '';
  const clean = raw.trim().replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 64);
  return clean.length >= 6 ? clean : '';
}

function validateFlapsDelta(raw, minTick) {
  if (!Array.isArray(raw) || raw.length > MAX_FLAPS) return null;
  const out = new Array(raw.length);
  let prev = minTick - 1;
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < minTick || v > MAX_REPLAY_TICKS || v <= prev) {
      return null;
    }
    out[i] = v;
    prev = v;
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  const method = (req.method || 'GET').toUpperCase();
  const { route, searchParams } = parseRequestUrl(req.url);
  const ip = getClientIp(req);

  if (method === 'OPTIONS') {
    setCors(res);
    res.writeHead(204);
    res.end();
    return;
  }

  syncExternalEditsIfNeeded();
  performWeeklyResetIfNeeded();

  if (method === 'GET' && (route === '/' || route === '/health')) {
    return sendJson(res, 200, {
      ok: true,
      service: 'flappy-leaderboard',
      version: 'v6-chunked-verified',
      weekKey: meta.weekKey,
      activePlayers: getActiveRankedRecords().length,
      totalPlayers: records.length
    });
  }

  if (method === 'GET' && route === '/leaderboard') {
    const deviceId = sanitizeDeviceId(searchParams.get('deviceId') || '');
    return sendJson(res, 200, {
      ok: true,
      weekKey: meta.weekKey,
      items: getTopList(deviceId),
      myPlayer: getPlayerInfo(deviceId)
    });
  }

  // POST /start — issues initial 12 pipes (NO seed exposed!) + chain token
  if (method === 'POST' && route === '/start') {
    if (!checkRateLimit(`start:${ip}`, 45, 60 * 1000)) {
      return sendJson(res, 429, { ok: false, error: 'RATE_LIMITED' });
    }
    try {
      const body = await readJsonBody(req);
      const deviceId = body.deviceId ? sanitizeDeviceId(body.deviceId) : '';
      const now = Date.now();
      const runId = crypto.randomBytes(12).toString('base64url');
      const initialPipes = generatePipeBatch(INITIAL_PIPES_COUNT, `${runId}:0:${now}`);
      const expiresAt = now + TOKEN_TTL_MS;

      // Allow at most 2 concurrent unclosed runs per device (1 playing + 1 prefetched)
      if (deviceId) {
        const list = (deviceActiveRuns.get(deviceId) || []).filter((id) => activeRuns.has(id));
        while (list.length >= 2) {
          const evicted = list.shift();
          activeRuns.delete(evicted);
        }
        list.push(runId);
        deviceActiveRuns.set(deviceId, list);
      }

      const run = {
        id: runId,
        deviceId,
        ip,
        startedAt: now,
        lastChunkAt: now,
        lastChunkScore: 0,
        lastChunkIdx: 0,
        chunkCount: 0,
        seq: 0,
        expiresAt,
        pipes: initialPipes.slice(),
        simState: createSimState(initialPipes),
        closed: false,
        flagged: Boolean(deviceId && bannedDevices.has(deviceId))
      };

      activeRuns.set(runId, run);
      if (activeRuns.size > MAX_ACTIVE_RUNS) cleanupActiveRuns(now);

      const runToken = signChunkToken(runId, 0);
      return sendJson(res, 200, {
        ok: true,
        runToken,
        pipes: initialPipes,
        issuedAt: now,
        expiresAt
      });
    } catch (err) {
      const code = err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
      return sendJson(res, code, { ok: false, error: 'BAD_REQUEST' });
    }
  }

  // POST /chunk — verifies current segment flaps + wall-clock timing, then issues next 8..12 pipes
  if (method === 'POST' && route === '/chunk') {
    if (!checkRateLimit(`chunk:${ip}`, 120, 60 * 1000)) {
      return sendJson(res, 429, { ok: false, error: 'RATE_LIMITED' });
    }
    try {
      const body = await readJsonBody(req);
      const now = Date.now();
      const parsedToken = verifyChunkToken(body.runToken);
      if (!parsedToken) {
        return sendJson(res, 400, { ok: false, error: 'SYNC_FAILED' });
      }
      const run = activeRuns.get(parsedToken.runId);
      if (!run || run.closed || run.expiresAt < now || run.seq !== parsedToken.seq) {
        return sendJson(res, 400, { ok: false, error: 'SYNC_FAILED' });
      }
      if (body.deviceId && run.deviceId && sanitizeDeviceId(body.deviceId) !== run.deviceId) {
        run.flagged = true;
        return sendJson(res, 400, { ok: false, error: 'SYNC_FAILED' });
      }

      const uptoTick = body.uptoTick;
      if (
        typeof uptoTick !== 'number' ||
        !Number.isInteger(uptoTick) ||
        uptoTick <= run.simState.tick ||
        uptoTick > MAX_REPLAY_TICKS
      ) {
        run.flagged = true;
        return sendJson(res, 400, { ok: false, error: 'SYNC_FAILED' });
      }

      const flapsDelta = validateFlapsDelta(body.flaps, run.simState.tick);
      if (!flapsDelta) {
        run.flagged = true;
        return sendJson(res, 400, { ok: false, error: 'SYNC_FAILED' });
      }
      if (flapsDelta.length > 0 && flapsDelta[flapsDelta.length - 1] >= uptoTick) {
        run.flagged = true;
        return sendJson(res, 400, { ok: false, error: 'SYNC_FAILED' });
      }

      // Test-advance a clone first so invalid requests cannot corrupt run state
      const nextSim = cloneSimState(run.simState);
      advanceSimState(nextSim, run.pipes, flapsDelta, uptoTick, true);

      // Must still be alive and must have consumed enough pipes (prevents pre-harvesting pipes)
      const remainingBuffer = run.pipes.length - nextSim.nextPipeIdx;
      if (nextSim.crashed || remainingBuffer > CHUNK_MAX_REMAINING_BUFFER) {
        run.flagged = true;
        return sendJson(res, 400, { ok: false, error: 'SYNC_FAILED' });
      }

      // Wall-clock timing checks (silent flag instead of leaking diagnostic error codes)
      if (!SKIP_DURATION_CHECK) {
        const pipesSpawnedDelta = nextSim.nextPipeIdx - run.lastChunkIdx;
        const elapsedMs = now - run.lastChunkAt;
        // Minimum elapsed time: on first chunk, compare against pipes passed/spawned since /start
        const minPipesForTiming = Math.max(0, pipesSpawnedDelta - 2);
        const minRequiredMs = minPipesForTiming * MIN_MS_PER_PIPE;
        if (elapsedMs < minRequiredMs) {
          run.flagged = true;
        }
        // On active chunks (chunkCount >= 1), also enforce upper time bound (no long pause-and-solve)
        if (run.chunkCount >= 1) {
          const maxAllowedMs = Math.max(MAX_CHUNK_IDLE_MS, pipesSpawnedDelta * 2500 + 25000);
          if (elapsedMs > maxAllowedMs) {
            run.flagged = true;
          }
        }
      }

      // Trajectory-coupled next batch: mix flapsDelta hash into HMAC pipe generator
      const flapsHash = crypto
        .createHash('sha256')
        .update(flapsDelta.join(',') + `:${uptoTick}:${nextSim.score}`)
        .digest('hex');
      const batchSize = randomChunkSize();
      const newPipes = generatePipeBatch(batchSize, `${run.id}:${run.seq + 1}:${flapsHash}`);

      // Commit state & rotate chain token
      run.simState = nextSim;
      run.pipes.push(...newPipes);
      run.seq += 1;
      run.chunkCount += 1;
      run.lastChunkAt = now;
      run.lastChunkScore = nextSim.score;
      run.lastChunkIdx = nextSim.nextPipeIdx;

      const nextToken = signChunkToken(run.id, run.seq);
      return sendJson(res, 200, {
        ok: true,
        runToken: nextToken,
        pipes: newPipes
      });
    } catch {
      return sendJson(res, 400, { ok: false, error: 'SYNC_FAILED' });
    }
  }

  // POST /score — verifies final segment flaps & commits verified score (black-box silent on anomalies)
  if (method === 'POST' && route === '/score') {
    if (!checkRateLimit(`score:${ip}`, 20, 60 * 1000)) {
      return sendJson(res, 429, { ok: false, error: 'RATE_LIMITED' });
    }
    try {
      const body = await readJsonBody(req);
      const deviceId = sanitizeDeviceId(body.deviceId);
      const inputName = sanitizeName(body.name);
      const now = Date.now();

      if (!deviceId) {
        return sendJson(res, 400, { ok: false, error: 'REQUEST_REJECTED' });
      }

      // Banned device: silently shadow-accept without ever writing to leaderboard
      if (bannedDevices.has(deviceId)) {
        return sendShadowSuccess(res, deviceId, inputName);
      }

      let verifiedScore = 0;
      const hasRunToken = typeof body.runToken === 'string' && body.runToken.length > 0;
      const isZeroRegister = !hasRunToken && Number(body.score) === 0;

      if (isZeroRegister) {
        verifiedScore = 0;
      } else {
        if (!hasRunToken) {
          return sendJson(res, 400, { ok: false, error: 'REQUEST_REJECTED' });
        }
        const parsedToken = verifyChunkToken(body.runToken);
        if (!parsedToken) {
          return sendJson(res, 400, { ok: false, error: 'REQUEST_REJECTED' });
        }
        const run = activeRuns.get(parsedToken.runId);
        if (!run || run.closed || run.expiresAt < now || run.seq !== parsedToken.seq) {
          return sendJson(res, 400, { ok: false, error: 'REQUEST_REJECTED' });
        }
        if (run.deviceId && run.deviceId !== deviceId) {
          run.closed = true;
          activeRuns.delete(run.id);
          return sendJson(res, 400, { ok: false, error: 'REQUEST_REJECTED' });
        }

        const flapsDelta = validateFlapsDelta(body.flaps, run.simState.tick);
        if (!flapsDelta) {
          run.closed = true;
          activeRuns.delete(run.id);
          return sendJson(res, 400, { ok: false, error: 'REQUEST_REJECTED' });
        }

        // Consume run immediately (one-time use)
        run.closed = true;
        activeRuns.delete(run.id);
        if (run.deviceId) {
          const arr = deviceActiveRuns.get(run.deviceId);
          if (arr) {
            const nextArr = arr.filter((x) => x !== run.id);
            if (nextArr.length) deviceActiveRuns.set(run.deviceId, nextArr);
            else deviceActiveRuns.delete(run.deviceId);
          }
        }

        const lastFlapTick = flapsDelta.length > 0 ? flapsDelta[flapsDelta.length - 1] : run.simState.tick;
        const targetEndTick = Math.min(MAX_REPLAY_TICKS, lastFlapTick + 240);
        const finalSim = cloneSimState(run.simState);
        advanceSimState(finalSim, run.pipes, flapsDelta, targetEndTick, true);
        verifiedScore = finalSim.score;

        // Final wall-clock timing checks (silent shadow-drop on violation, no diagnostic leak!)
        if (!SKIP_DURATION_CHECK && verifiedScore >= 2) {
          const totalElapsedMs = now - run.startedAt;
          if (totalElapsedMs < verifiedScore * MIN_MS_PER_PIPE) {
            run.flagged = true;
          }
          if (run.chunkCount >= 1) {
            const deltaScore = Math.max(0, verifiedScore - run.lastChunkScore);
            const segElapsedMs = now - run.lastChunkAt;
            if (deltaScore >= 2 && segElapsedMs < (deltaScore - 1) * MIN_MS_PER_PIPE) {
              run.flagged = true;
            }
          }
        }

        if (run.flagged) {
          return sendShadowSuccess(res, deviceId, inputName);
        }
      }

      const existing = records.find((r) => r.deviceId === deviceId);
      if (existing) {
        if (verifiedScore > existing.score) {
          existing.score = verifiedScore;
          existing.updatedAt = now;
        }
      } else {
        if (!checkRateLimit(`reg:${ip}`, 8, 60 * 60 * 1000)) {
          return sendJson(res, 429, { ok: false, error: 'RATE_LIMITED' });
        }
        if (!inputName) {
          return sendJson(res, 400, { ok: false, error: 'NAME_REQUIRED' });
        }
        const nameTaken = records.some(
          (r) => r.name.toLowerCase() === inputName.toLowerCase()
        );
        if (nameTaken) {
          return sendJson(res, 409, { ok: false, error: 'NAME_TAKEN' });
        }
        records.push({ deviceId, name: inputName, score: verifiedScore, updatedAt: now });
      }

      sortRecords(records);
      if (records.length > MAX_STORED) {
        records = records.slice(0, MAX_STORED);
      }
      saveRecords(records);

      const myPlayer = getPlayerInfo(deviceId);
      return sendJson(res, 200, {
        ok: true,
        weekKey: meta.weekKey,
        verifiedScore,
        rank: myPlayer ? myPlayer.rank : null,
        bestScore: myPlayer ? myPlayer.score : verifiedScore,
        name: myPlayer ? myPlayer.name : inputName,
        myPlayer,
        items: getTopList(deviceId)
      });
    } catch (err) {
      const code = err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
      return sendJson(res, code, { ok: false, error: 'REQUEST_REJECTED' });
    }
  }

  return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(
      `[flappy-leaderboard] v6-chunked-verified listening on http://${HOST}:${PORT} (week=${meta.weekKey}, tz=UTC+${RESET_TZ_OFFSET_HOURS})`
    );
  });
}

module.exports = {
  getWeekKey,
  performWeeklyResetIfNeeded,
  createSimState,
  advanceSimState,
  generatePipeBatch
};
