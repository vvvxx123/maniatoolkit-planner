// Cloudflare Worker with Static Assets + Cloudflare D1 Shared Database (Mode 1: Public Read + PIN Write)
// Endpoints:
//   GET  /api/maniafarmer          -> Cached proxy to https://maniafarmer.com/api/atlas
//   GET  /api/titles-sync          -> Cached proxy to https://catboy.best/api/v2/search (4K/7K Ranked+Loved)
//   GET  /api/cloud/status         -> Check whether D1 binding `DB` is configured
//   GET  /api/players              -> Public roster of cloud player IDs (no PINs/secrets)
//   GET  /api/player/:id           -> Public read of player state + pending auto-ingest queue
//   POST /api/player/:id           -> Create or update player state (requires PIN; first save registers PIN)
//   POST /api/player/:id/pin       -> Change PIN (requires oldPin + newPin)
//   POST /api/ingest               -> Auto-ingest raw Discord ManiaToolkit text (from Tampermonkey userscript; requires ID + PIN)
//   GET  /api/shared-maps          -> Anonymous community-verified Ranked map metadata pool (no personal PBs/names)

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Pin'
};

function jsonResp(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...extraHeaders
    }
  });
}

function normalizePlayerId(raw) {
  const s = decodeURIComponent(String(raw || '')).trim();
  if (!s || s.length > 32) return null;
  if (/[\/\\?#\x00-\x1f\x7f]/.test(s)) return null;
  return s;
}

function toHex(buf) {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(str) {
  const data = new TextEncoder().encode(str);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return toHex(hash);
}

function randomSaltHex() {
  const arr = new Uint8Array(16);
  crypto.getRandomValues(arr);
  return toHex(arr);
}

async function hashPin(salt, pin) {
  return sha256Hex(`${salt}:${String(pin)}`);
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

let _schemaReady = false;
async function ensureSchema(db) {
  if (_schemaReady) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS players (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      pin_hash TEXT NOT NULL,
      pin_salt TEXT NOT NULL,
      state_json TEXT NOT NULL,
      total_pp REAL DEFAULT 0,
      ranked_count INTEGER DEFAULT 0,
      ach_done INTEGER DEFAULT 0,
      updated_at INTEGER NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS ingest_queue (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      player_id TEXT NOT NULL,
      msg_hash TEXT NOT NULL,
      raw_text TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(player_id, msg_hash)
    )`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_ingest_player_seq ON ingest_queue(player_id, seq)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS shared_maps (
      map_key TEXT PRIMARY KEY,
      bid TEXT NOT NULL,
      mod TEXT NOT NULL,
      title TEXT NOT NULL,
      off_sr REAL,
      sun_sr REAL,
      len_str TEXT,
      ln_pct INTEGER,
      core1 TEXT,
      core2 TEXT,
      notes INTEGER,
      samples INTEGER DEFAULT 1,
      updated_at INTEGER NOT NULL
    )`)
  ]);
  _schemaReady = true;
}

function requireDB(env) {
  if (!env || !env.DB) {
    return jsonResp({
      ok: false,
      configured: false,
      error: '尚未綁定 Cloudflare D1 資料庫（請在 Worker Settings → Bindings 新增名稱為 DB 的 D1 資料庫）'
    }, 503);
  }
  return null;
}

async function handleCloudStatus(env) {
  if (!env || !env.DB) {
    return jsonResp({ ok: true, configured: false, playersCount: 0, sharedMapsCount: 0 });
  }
  try {
    await ensureSchema(env.DB);
    const pRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM players').first();
    const mRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM shared_maps').first();
    return jsonResp({
      ok: true,
      configured: true,
      playersCount: Number(pRow?.c || 0),
      sharedMapsCount: Number(mRow?.c || 0)
    });
  } catch (err) {
    return jsonResp({ ok: false, configured: true, error: err?.message || 'DB error' }, 500);
  }
}

async function handleListPlayers(env) {
  const errResp = requireDB(env);
  if (errResp) return errResp;
  try {
    await ensureSchema(env.DB);
    const res = await env.DB.prepare(
      'SELECT id, display_name, total_pp, ranked_count, ach_done, updated_at FROM players ORDER BY updated_at DESC LIMIT 200'
    ).all();
    const players = (res.results || []).map(r => ({
      id: r.id,
      displayName: r.display_name,
      totalPP: Number(r.total_pp || 0),
      rankedCount: Number(r.ranked_count || 0),
      achDone: Number(r.ach_done || 0),
      updatedAt: Number(r.updated_at || 0)
    }));
    return jsonResp({ ok: true, players });
  } catch (err) {
    return jsonResp({ ok: false, error: err?.message || 'Query failed' }, 500);
  }
}

async function handleGetPlayer(request, env, rawId) {
  const errResp = requireDB(env);
  if (errResp) return errResp;
  const id = normalizePlayerId(rawId);
  if (!id) return jsonResp({ ok: false, error: '無效的玩家 ID（限 1–32 字，不可含斜線或特殊控制字元）' }, 400);
  try {
    await ensureSchema(env.DB);
    const row = await env.DB.prepare(
      'SELECT id, display_name, pin_hash, pin_salt, state_json, total_pp, ranked_count, ach_done, updated_at FROM players WHERE id = ?'
    ).bind(id).first();
    if (!row) {
      return jsonResp({ ok: true, exists: false, id });
    }
    let pinValid = false;
    const reqPin = String(request.headers.get('X-Pin') || '').trim();
    if (reqPin.length >= 4) {
      const checkHash = await hashPin(row.pin_salt, reqPin);
      pinValid = safeEqual(checkHash, row.pin_hash);
    }
    const qRes = await env.DB.prepare(
      'SELECT seq, raw_text, created_at FROM ingest_queue WHERE player_id = ? ORDER BY seq ASC LIMIT 100'
    ).bind(id).all();
    const pendingIngests = (qRes.results || []).map(q => ({
      seq: Number(q.seq),
      rawText: q.raw_text,
      createdAt: Number(q.created_at || 0)
    }));
    let parsedState = null;
    try { parsedState = JSON.parse(row.state_json); } catch (_) { parsedState = null; }
    return jsonResp({
      ok: true,
      exists: true,
      pinValid,
      id: row.id,
      displayName: row.display_name,
      totalPP: Number(row.total_pp || 0),
      rankedCount: Number(row.ranked_count || 0),
      achDone: Number(row.ach_done || 0),
      updatedAt: Number(row.updated_at || 0),
      state: parsedState,
      pendingIngests
    });
  } catch (err) {
    return jsonResp({ ok: false, error: err?.message || 'Read failed' }, 500);
  }
}

function sanitizeSharedMaps(maps) {
  if (!Array.isArray(maps)) return [];
  const validAxes = new Set(['ACC', 'SPD', 'STA', 'JACK', 'CRD', 'REL', 'TECH', 'CON', 'FOC']);
  const out = [];
  const seen = new Set();
  for (const m of maps) {
    if (!m || m.ranked === false) continue;
    const bid = String(m.bid || '').trim();
    if (!/^\d{4,7}$/.test(bid)) continue;
    const mod = String(m.mod || 'V2').toUpperCase().replace(/[^A-Z0-9]/g, '') || 'V2';
    const key = `${bid}|${mod}`;
    if (seen.has(key)) continue;
    const off = Number(m.off), sun = Number(m.sun), notes = Number(m.notes || 0);
    if (!(off > 0.5 && off < 25 && sun > 0.5 && sun < 25)) continue;
    // Only share maps that actually have verified play data (pbPP != null or notes >= 500 with core)
    if (m.pbPP == null && notes < 500) continue;
    const c1 = Array.isArray(m.core) && validAxes.has(m.core[0]) ? m.core[0] : 'CRD';
    const c2 = Array.isArray(m.core) && validAxes.has(m.core[1]) ? m.core[1] : 'REL';
    const title = String(m.title || '').trim().slice(0, 140);
    if (!title) continue;
    seen.add(key);
    out.push({
      key, bid, mod, title,
      off: Math.round(off * 100) / 100,
      sun: Math.round(sun * 100) / 100,
      len: String(m.len || '3:00').slice(0, 12),
      ln: Math.max(0, Math.min(100, Math.round(Number(m.ln ?? 50)))),
      c1, c2,
      notes: notes >= 100 && notes <= 100000 ? Math.round(notes) : 0
    });
    if (out.length >= 60) break;
  }
  return out;
}

async function handleSavePlayer(request, env, rawId) {
  const errResp = requireDB(env);
  if (errResp) return errResp;
  const id = normalizePlayerId(rawId);
  if (!id) return jsonResp({ ok: false, error: '無效的玩家 ID（限 1–32 字）' }, 400);

  let body;
  try { body = await request.json(); } catch (_) { return jsonResp({ ok: false, error: 'JSON 格式錯誤' }, 400); }

  const pin = String(body?.pin || request.headers.get('X-Pin') || '').trim();
  if (pin.length < 4 || pin.length > 32) {
    return jsonResp({ ok: false, error: '請輸入 4–32 字元的個人寫入 PIN 碼' }, 400);
  }
  const st = body?.state;
  if (!st || typeof st !== 'object' || !st.stats) {
    return jsonResp({ ok: false, error: '缺少有效的玩家狀態資料' }, 400);
  }
  const stateJson = JSON.stringify(st);
  if (stateJson.length > 1500000) {
    return jsonResp({ ok: false, error: '資料量超過上限（1.5 MB）' }, 413);
  }

  const displayName = String(body?.displayName || id).trim().slice(0, 32) || id;
  const now = Date.now();
  const totalPP = Number(st.totalPP || 0) || 0;
  const rankedCount = Number(st.rankedCount || 0) || 0;
  const achDone = Number(st.achDone || (Array.isArray(st.unlockedAchs) ? st.unlockedAchs.length : 0)) || 0;

  try {
    await ensureSchema(env.DB);
    const existing = await env.DB.prepare('SELECT pin_hash, pin_salt FROM players WHERE id = ?').bind(id).first();
    let created = false;
    if (!existing) {
      const salt = randomSaltHex();
      const hash = await hashPin(salt, pin);
      await env.DB.prepare(
        'INSERT INTO players (id, display_name, pin_hash, pin_salt, state_json, total_pp, ranked_count, ach_done, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(id, displayName, hash, salt, stateJson, totalPP, rankedCount, achDone, now).run();
      created = true;
    } else {
      const checkHash = await hashPin(existing.pin_salt, pin);
      if (!safeEqual(checkHash, existing.pin_hash)) {
        return jsonResp({ ok: false, error: 'PIN 碼錯誤，無法寫入此 ID（檢視仍是公開唯讀）' }, 403);
      }
      await env.DB.prepare(
        'UPDATE players SET display_name = ?, state_json = ?, total_pp = ?, ranked_count = ?, ach_done = ?, updated_at = ? WHERE id = ?'
      ).bind(displayName, stateJson, totalPP, rankedCount, achDone, now, id).run();
    }

    // Acknowledge processed ingest queue items if supplied
    if (Array.isArray(body?.ackSeqs) && body.ackSeqs.length > 0) {
      const maxSeq = Math.max(...body.ackSeqs.map(n => Number(n) || 0));
      if (maxSeq > 0) {
        await env.DB.prepare('DELETE FROM ingest_queue WHERE player_id = ? AND seq <= ?').bind(id, maxSeq).run();
      }
    }

    // Anonymously contribute verified Ranked map metadata (no player names / no PBs)
    let sharedUpserts = 0;
    if (body?.shareMaps !== false) {
      const cleanMaps = sanitizeSharedMaps(st.maps);
      if (cleanMaps.length) {
        const stmts = cleanMaps.map(m =>
          env.DB.prepare(`
            INSERT INTO shared_maps (map_key, bid, mod, title, off_sr, sun_sr, len_str, ln_pct, core1, core2, notes, samples, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
            ON CONFLICT(map_key) DO UPDATE SET
              title = CASE WHEN length(excluded.title) > length(shared_maps.title) THEN excluded.title ELSE shared_maps.title END,
              off_sr = excluded.off_sr,
              sun_sr = excluded.sun_sr,
              core1 = excluded.core1,
              core2 = excluded.core2,
              notes = CASE WHEN excluded.notes >= 300 AND excluded.notes != 3500 THEN excluded.notes ELSE shared_maps.notes END,
              samples = shared_maps.samples + 1,
              updated_at = excluded.updated_at
          `).bind(m.key, m.bid, m.mod, m.title, m.off, m.sun, m.len, m.ln, m.c1, m.c2, m.notes, now)
        );
        await env.DB.batch(stmts);
        sharedUpserts = cleanMaps.length;
      }
    }

    return jsonResp({ ok: true, created, id, updatedAt: now, sharedUpserts });
  } catch (err) {
    return jsonResp({ ok: false, error: err?.message || 'Save failed' }, 500);
  }
}

async function handleChangePin(request, env, rawId) {
  const errResp = requireDB(env);
  if (errResp) return errResp;
  const id = normalizePlayerId(rawId);
  if (!id) return jsonResp({ ok: false, error: '無效的玩家 ID' }, 400);
  let body;
  try { body = await request.json(); } catch (_) { return jsonResp({ ok: false, error: 'JSON 格式錯誤' }, 400); }
  const oldPin = String(body?.oldPin || '').trim();
  const newPin = String(body?.newPin || '').trim();
  if (newPin.length < 4 || newPin.length > 32) {
    return jsonResp({ ok: false, error: '新 PIN 碼需為 4–32 字元' }, 400);
  }
  try {
    await ensureSchema(env.DB);
    const existing = await env.DB.prepare('SELECT pin_hash, pin_salt FROM players WHERE id = ?').bind(id).first();
    if (!existing) return jsonResp({ ok: false, error: '找不到此玩家 ID' }, 404);
    const checkHash = await hashPin(existing.pin_salt, oldPin);
    if (!safeEqual(checkHash, existing.pin_hash)) {
      return jsonResp({ ok: false, error: '舊 PIN 碼不正確' }, 403);
    }
    const newSalt = randomSaltHex();
    const newHash = await hashPin(newSalt, newPin);
    await env.DB.prepare('UPDATE players SET pin_hash = ?, pin_salt = ? WHERE id = ?').bind(newHash, newSalt, id).run();
    return jsonResp({ ok: true, id });
  } catch (err) {
    return jsonResp({ ok: false, error: err?.message || 'Change PIN failed' }, 500);
  }
}

async function handleIngest(request, env) {
  const errResp = requireDB(env);
  if (errResp) return errResp;
  let body;
  try { body = await request.json(); } catch (_) { return jsonResp({ ok: false, error: 'JSON 格式錯誤' }, 400); }

  const id = normalizePlayerId(body?.id);
  const pin = String(body?.pin || request.headers.get('X-Pin') || '').trim();
  const text = String(body?.text || '').trim();
  if (!id) return jsonResp({ ok: false, error: '無效的玩家 ID' }, 400);
  if (!pin) return jsonResp({ ok: false, error: '缺少 PIN 碼' }, 400);
  if (text.length < 15 || text.length > 24000) {
    return jsonResp({ ok: false, error: '訊息長度不符（需 15–24000 字）' }, 400);
  }
  // Basic signature check so random non-ManiaToolkit chat text is never queued
  if (!/模擬成績|段位挑戰|修練面板|修練狀態面板|外設裝備商店|成就圖鑑|SunnySR|九大實力指標|九大外設清單/.test(text)) {
    return jsonResp({ ok: false, error: '內容不像是 ManiaToolkit 結算或面板格式，已略過' }, 400);
  }

  try {
    await ensureSchema(env.DB);
    const existing = await env.DB.prepare('SELECT pin_hash, pin_salt FROM players WHERE id = ?').bind(id).first();
    if (!existing) {
      return jsonResp({ ok: false, error: `玩家 ID「${id}」尚未在網站建立雲端存檔，請先在網站按一次「☁️ 儲存雲端」建立此 ID 與 PIN 碼` }, 404);
    }
    const checkHash = await hashPin(existing.pin_salt, pin);
    if (!safeEqual(checkHash, existing.pin_hash)) {
      return jsonResp({ ok: false, error: 'PIN 碼錯誤' }, 403);
    }

    const dedupeKey = body?.msgId ? `id:${String(body.msgId).slice(0, 64)}` : `txt:${text}`;
    const msgHash = await sha256Hex(dedupeKey);
    const now = Date.now();
    const res = await env.DB.prepare(
      'INSERT OR IGNORE INTO ingest_queue (player_id, msg_hash, raw_text, created_at) VALUES (?, ?, ?, ?)'
    ).bind(id, msgHash, text, now).run();

    // Keep queue bounded to latest 100 entries per player
    await env.DB.prepare(`
      DELETE FROM ingest_queue
      WHERE player_id = ? AND seq NOT IN (
        SELECT seq FROM ingest_queue WHERE player_id = ? ORDER BY seq DESC LIMIT 100
      )
    `).bind(id, id).run();

    const inserted = (res?.meta?.changes || 0) > 0;
    return jsonResp({ ok: true, id, queued: inserted, duplicate: !inserted });
  } catch (err) {
    return jsonResp({ ok: false, error: err?.message || 'Ingest failed' }, 500);
  }
}

async function handleSharedMaps(env) {
  const errResp = requireDB(env);
  if (errResp) return errResp;
  try {
    await ensureSchema(env.DB);
    const res = await env.DB.prepare(
      'SELECT bid, mod, title, off_sr, sun_sr, len_str, ln_pct, core1, core2, notes, samples FROM shared_maps ORDER BY updated_at DESC LIMIT 500'
    ).all();
    const maps = (res.results || []).map(r => ({
      bid: r.bid,
      mod: r.mod,
      title: r.title,
      off: Number(r.off_sr || 0),
      sun: Number(r.sun_sr || 0),
      len: r.len_str || '3:00',
      ln: Number(r.ln_pct ?? 50),
      core: [r.core1 || 'CRD', r.core2 || 'REL'],
      notes: Number(r.notes || 0),
      samples: Number(r.samples || 1)
    }));
    return jsonResp({ ok: true, count: maps.length, maps }, 200, { 'Cache-Control': 'public, max-age=120' });
  } catch (err) {
    return jsonResp({ ok: false, error: err?.message || 'Shared maps query failed' }, 500);
  }
}

async function handleManiaFarmer(request) {
  const inUrl = new URL(request.url);
  const allowed = ['mods', 'status', 'starBands', 'sort', 'dir', 'page', 'pageSize'];
  const outUrl = new URL('https://maniafarmer.com/api/atlas');
  for (const key of allowed) {
    const val = inUrl.searchParams.get(key);
    if (val !== null) outUrl.searchParams.set(key, val);
  }
  if (!outUrl.searchParams.has('status')) outUrl.searchParams.set('status', 'ranked');

  try {
    const upstream = await fetch(outUrl.toString(), {
      headers: {
        'User-Agent': 'Mozilla/5.0 ManiaToolkitPlanner/1.0',
        'Accept': 'application/json'
      },
      cf: { cacheTtl: 1800, cacheEverything: true }
    });
    if (!upstream.ok) {
      return jsonResp({ error: `Upstream HTTP ${upstream.status}` }, 502);
    }
    const body = await upstream.text();
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=1800',
        ...CORS_HEADERS
      }
    });
  } catch (err) {
    return jsonResp({ error: err?.message || 'Proxy fetch failed' }, 502);
  }
}

async function handleTitlesSync() {
  const queries = [
    { status: 1, amount: 1000, offset: 0 }, // Newest 1,000 Ranked
    { status: 4, amount: 500,  offset: 0 }  // Newest 500 Loved
  ];
  const seen = new Set();
  const rows = [];

  try {
    for (const q of queries) {
      const url = `https://catboy.best/api/v2/search?mode=3&status=${q.status}&amount=${q.amount}&offset=${q.offset}`;
      const resp = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 ManiaToolkitPlanner/1.0',
          'Accept': 'application/json'
        },
        cf: { cacheTtl: 1800, cacheEverything: true }
      });
      if (!resp.ok) continue;
      const arr = await resp.json();
      if (!Array.isArray(arr)) continue;

      for (const s of arr) {
        const id = Number(s.id);
        if (!id || seen.has(id)) continue;
        let has4 = false, has7 = false;
        if (Array.isArray(s.beatmaps)) {
          for (const bm of s.beatmaps) {
            if (Number(bm.mode_int) === 3) {
              const k = Math.round(Number(bm.cs));
              if (k === 4) has4 = true;
              else if (k === 7) has7 = true;
            }
          }
        }
        if (!has4 && !has7) continue;
        seen.add(id);
        const km = (has4 ? 1 : 0) + (has7 ? 2 : 0);
        rows.push([id, String(s.title || ''), String(s.artist || ''), q.status, km, Number(s.play_count) || 0]);
      }
    }

    const now = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    return jsonResp({ ok: true, count: rows.length, updatedAt: now, rows }, 200, {
      'Cache-Control': 'public, max-age=1800'
    });
  } catch (err) {
    return jsonResp({ ok: false, error: err?.message || 'Sync failed' }, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname.startsWith('/api/')) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      if (pathname === '/api/maniafarmer' && request.method === 'GET') return handleManiaFarmer(request);
      if (pathname === '/api/titles-sync' && request.method === 'GET') return handleTitlesSync();
      if (pathname === '/api/cloud/status' && request.method === 'GET') return handleCloudStatus(env);
      if (pathname === '/api/players' && request.method === 'GET') return handleListPlayers(env);
      if (pathname === '/api/shared-maps' && request.method === 'GET') return handleSharedMaps(env);
      if (pathname === '/api/ingest' && request.method === 'POST') return handleIngest(request, env);

      const pinMatch = pathname.match(/^\/api\/player\/([^/]+)\/pin$/);
      if (pinMatch && request.method === 'POST') return handleChangePin(request, env, pinMatch[1]);

      const playerMatch = pathname.match(/^\/api\/player\/([^/]+)$/);
      if (playerMatch) {
        if (request.method === 'GET') return handleGetPlayer(request, env, playerMatch[1]);
        if (request.method === 'POST') return handleSavePlayer(request, env, playerMatch[1]);
      }
      return jsonResp({ ok: false, error: 'Not Found' }, 404);
    }

    return env.ASSETS.fetch(request);
  }
};
