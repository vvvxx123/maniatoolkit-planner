// Cloudflare Worker with Static Assets + Cloudflare D1 Shared Database (Mode 1: Public Read + PIN Write)
// Endpoints:
//   GET  /api/maniafarmer          -> Cached proxy to https://maniafarmer.com/api/atlas
//   GET  /api/titles-sync          -> Cached proxy to https://catboy.best/api/v2/search (4K/7K Ranked+Loved)
//   POST /api/tower-lookup         -> Cached 4K beatmap metadata lookup (LN%, length, BPM, SR) via catboy.best
//   GET  /api/cloud/status         -> Check whether D1 binding `DB` is configured
//   GET  /api/players              -> Public roster of cloud player IDs (no PINs/secrets)
//   GET  /api/player/:id           -> Public read of player state + pending chronologically sorted ingest queue
//   POST /api/player/:id           -> Create or update player state (requires PIN; first save registers/claims PIN)
//   POST /api/player/:id/pin       -> Change PIN (requires oldPin + newPin)
//   POST /api/ingest               -> Single-player auto-ingest (requires ID + PIN)
//   POST /api/ingest-channel       -> Admin-only multi-player channel collector + historical backfill (requires ADMIN_INGEST_KEY)
//   GET  /api/shared-maps          -> Anonymous community-verified Ranked map metadata pool (no personal PBs/names)

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Pin, X-Admin-Key'
};

const AUTO_UNCLAIMED_SALT = 'AUTO_UNCLAIMED';
const BLOCKED_ALIASES = new Set(['maniatoolkit', 'bot', 'system', 'admin']);
const MTK_SIG_RE = /模擬成績|段位挑戰|瓶頸診斷|建議補強|內建4K解析|修練面板|修練狀態面板|外設裝備商店|精密調校模塊|回報率超頻|軸體精調|判定校準|桌面共鳴|成就圖鑑|SunnySR|九大實力指標|九大外設清單|天賦面板|天賦系統|天賦配置|已解鎖欄位|目前裝備天賦|第\s*1\s*格[：:]/;
const MTK_PANEL_RE = /修練面板|外設裝備商店|精密調校模塊|回報率超頻|軸體精調|判定校準|桌面共鳴|修練狀態面板|成就圖鑑|天賦面板|天賦系統|天賦配置|已解鎖欄位|目前裝備天賦/;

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

function extractPlayerFromText(text) {
  const raw = String(text || '');
  const patterns = [
    /^([^\n\[｜|]{1,40}?)\s*\[[^\]]+\]\s*[｜|]\s*Mods:/m,
    /(?:^|\n)[^\n]*?(?:🏋️?|🏋|:weight_lifter:|:person_lifting_weights:)?\s*([^\n\[「]{1,40}?)\s*(?:\[[^\]]+\]\s*)?的修練面板/,
    /(?:^|\n)[^\n]*?(?:📋|:clipboard:)?\s*([^\n\[「]{1,40}?)\s*(?:\[[^\]]+\]\s*)?的修練狀態面板/,
    /(?:^|\n)[^\n]*?(?:🛒|:shopping_cart:)?\s*([^\n「]{1,40}?)\s*的外設裝備商店/,
    /(?:^|\n)[^\n]*?(?:⚙️?|⚙|:gear:)?\s*([^\n\[「]{1,40}?)\s*(?:\[[^\]]+\]\s*)?的精密調校模塊/,
    /(?:^|\n)[^\n]*?(?:🏅|:medal:)?\s*([^\n\[「]{1,40}?)\s*(?:\[[^\]]+\]\s*)?的成就圖鑑/,
    /(?:^|\n)[^\n]*?(?:🧬|:dna:)?\s*([^\n\[「]{1,40}?)\s*(?:\[[^\]]+\]\s*)?的天賦/
  ];
  for (const re of patterns) {
    const m = raw.match(re);
    if (m && m[1]) {
      const cleaned = m[1]
        .replace(/:[a-z0-9_+-]+:/gi, ' ')
        .replace(/^[\s•·\-*⚙️⚙🏋️🏋📋🛒🏅🧬✨👉]+|[\s•·\-*]+$/g, '')
        .trim();
      if (cleaned && cleaned.length <= 32) return cleaned;
    }
  }
  return null;
}

function sniffSummaryStats(text) {
  const raw = String(text || '');
  let totalPP = null, rankedCount = null, achDone = null;
  const pp1 = raw.match(/(?:模擬總加權\s*PP|模擬總\s*PP)[：:]\s*([\d,]+\.\d+)\s*pp/i);
  const pp2 = raw.match(/總加權\s*([\d,]+\.\d+)\s*pp/i);
  if (pp1) totalPP = parseFloat(pp1[1].replace(/,/g, ''));
  else if (pp2) totalPP = parseFloat(pp2[1].replace(/,/g, ''));
  const rk = raw.match(/已打\s*(\d+)\s*張\s*Ranked/i);
  if (rk) rankedCount = parseInt(rk[1], 10);
  const ach = raw.match(/(?:成就進度|總進度)[：:]\s*(\d+)\s*\/\s*\d+/);
  if (ach) achDone = parseInt(ach[1], 10);
  return { totalPP, rankedCount, achDone };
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
      msg_time INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      UNIQUE(player_id, msg_hash)
    )`),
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
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS player_aliases (
      alias TEXT PRIMARY KEY,
      target_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS pending_identities (
      raw_id TEXT NOT NULL,
      msg_hash TEXT NOT NULL,
      raw_text TEXT NOT NULL,
      msg_time INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (raw_id, msg_hash)
    )`)
  ]);
  // Safe upgrade for existing ingest_queue tables created before msg_time existed
  try {
    await db.prepare('ALTER TABLE ingest_queue ADD COLUMN msg_time INTEGER NOT NULL DEFAULT 0').run();
  } catch (_) {}
  try {
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_ingest_player_time ON ingest_queue(player_id, msg_time, seq)').run();
  } catch (_) {}
  try {
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_pending_raw_time ON pending_identities(raw_id, msg_time)').run();
  } catch (_) {}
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
    return jsonResp({ ok: true, configured: false, adminConfigured: !!(env && env.ADMIN_INGEST_KEY), playersCount: 0, sharedMapsCount: 0 });
  }
  try {
    await ensureSchema(env.DB);
    const pRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM players').first();
    const mRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM shared_maps').first();
    return jsonResp({
      ok: true,
      configured: true,
      adminConfigured: !!(env && env.ADMIN_INGEST_KEY),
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
      'SELECT id, display_name, total_pp, ranked_count, ach_done, updated_at FROM players ORDER BY total_pp DESC, updated_at DESC LIMIT 200'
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

async function resolveAlias(db, rawId, aliasMap = null) {
  let cur = normalizePlayerId(rawId);
  if (!cur) return null;
  for (let hop = 0; hop < 4; hop++) {
    let next = null;
    if (aliasMap) {
      next = aliasMap.get(cur) || aliasMap.get(cur.toLowerCase()) || null;
    } else {
      const row = await db.prepare('SELECT target_id FROM player_aliases WHERE alias = ? OR lower(alias) = lower(?) LIMIT 1').bind(cur, cur).first();
      next = row?.target_id || null;
    }
    if (!next || next === cur) break;
    cur = next;
  }
  return cur;
}

const STAT_KEYS = ['ACC', 'SPD', 'STA', 'JACK', 'CRD', 'REL', 'TECH', 'CON', 'FOC'];
const STAT_PARSE_REGEXES = [
  ['ACC', /Accuracy[^\n]*?Lv\.(\d+)/i],
  ['SPD', /(?:^|[\n\s👉])Speed（高速）[^\n]*?Lv\.(\d+)/i],
  ['STA', /Stamina[^\n]*?Lv\.(\d+)/i],
  ['JACK', /Jack Speed[^\n]*?Lv\.(\d+)/i],
  ['CRD', /Coordination[^\n]*?Lv\.(\d+)/i],
  ['REL', /Release[^\n]*?Lv\.(\d+)/i],
  ['TECH', /Technical[^\n]*?Lv\.(\d+)/i],
  ['CON', /Consistency[^\n]*?Lv\.(\d+)/i],
  ['FOC', /Concentration[^\n]*?Lv\.(\d+)/i]
];

function extractIdentityFingerprint(rows) {
  // rows sorted chronologically ascending by msg_time
  const fp = {
    stats: {},
    statCount: 0,
    totalPP: null,
    rankedCount: null,
    achDone: null,
    danTitle: null,
    msgCount: rows.length,
    newestTime: 0,
    oldestTime: 0
  };
  for (const r of rows) {
    const txt = String(r.raw_text || r.text || '');
    const mt = Number(r.msg_time || r.msgTime || 0);
    if (mt > fp.newestTime) fp.newestTime = mt;
    if (mt > 0 && (!fp.oldestTime || mt < fp.oldestTime)) fp.oldestTime = mt;

    const s = sniffSummaryStats(txt);
    if (s.totalPP != null) fp.totalPP = s.totalPP;
    if (s.rankedCount != null) fp.rankedCount = s.rankedCount;
    if (s.achDone != null) fp.achDone = s.achDone;

    const dm = txt.match(/\[([^\]\/\n]{1,12}\/[^\]\/\n]{1,12})\]/);
    if (dm) fp.danTitle = dm[1].trim();

    let hits = 0;
    const tmp = {};
    for (const [k, rx] of STAT_PARSE_REGEXES) {
      const m = txt.match(rx);
      if (m) {
        tmp[k] = parseInt(m[1], 10);
        hits++;
      }
    }
    if (hits >= 5) {
      Object.assign(fp.stats, tmp);
      fp.statCount = Object.keys(fp.stats).length;
    }
  }
  return fp;
}

function parsePlayerStatsSummary(row) {
  let st = null;
  try { st = JSON.parse(row.state_json || '{}'); } catch (_) { st = null; }
  const stats = (st && st.stats && typeof st.stats === 'object') ? st.stats : null;
  const hasRealStats = !!(stats && STAT_KEYS.every(k => Number(stats[k]) > 0) && (st.statsAnchored === true || STAT_KEYS.some(k => Number(stats[k]) !== 30)));
  return {
    id: row.id,
    totalPP: Number(row.total_pp ?? st?.totalPP ?? 0) || 0,
    rankedCount: Number(row.ranked_count ?? st?.rankedCount ?? 0) || 0,
    achDone: Number(row.ach_done ?? st?.achDone ?? 0) || 0,
    updatedAt: Number(row.updated_at || 0),
    stats: hasRealStats ? stats : null,
    danTitle: st?.danTitle || null
  };
}

function matchExistingPlayer(fp, existingList) {
  // Returns { match: ep|null, ambiguous: boolean, reason: string }
  let best = null;
  let runnerUpScore = 0;
  let ambiguous = false;

  for (const ep of existingList) {
    let score = 0;
    let reason = '';
    let contradicted = false;

    // 1. 9-axis biometric stats comparison (strongest signal!)
    if (fp.statCount >= 7 && ep.stats) {
      let regressed = 0, close = 0, sumDiff = 0, compared = 0;
      for (const k of STAT_KEYS) {
        if (fp.stats[k] == null || ep.stats[k] == null) continue;
        compared++;
        const a = Number(fp.stats[k]), b = Number(ep.stats[k]);
        const hi = Math.max(a, b), lo = Math.min(a, b);
        const diff = hi - lo;
        sumDiff += diff;
        if (diff <= 12) close++;
        // Check monotonicity direction based on timestamp if available (older <= newer)
        if (fp.newestTime > 0 && ep.updatedAt > 0) {
          const fpIsNewer = fp.newestTime >= ep.updatedAt - 60000;
          if (fpIsNewer ? (a < b - 1) : (b < a - 1)) regressed++;
        }
      }
      if (compared >= 7) {
        if (regressed === 0 && close >= 6 && sumDiff <= 48) {
          score += 120 - sumDiff;
          reason = `stats(${close}/9,diff=${sumDiff})`;
        } else if (sumDiff > 70 || regressed >= 3) {
          contradicted = true;
        }
      }
    }

    // 2. Summary triple (totalPP + rankedCount + achDone)
    if (!contradicted && fp.totalPP != null && ep.totalPP >= 500) {
      const ppDiff = Math.abs(fp.totalPP - ep.totalPP);
      if (ppDiff <= 0.05) {
        score += 100;
        reason = reason ? `${reason}+exactPP` : 'exactPP';
      } else if (fp.rankedCount != null && ep.rankedCount >= 5 && fp.achDone != null && ep.achDone >= 3) {
        const rkDiff = Math.abs(fp.rankedCount - ep.rankedCount);
        const achDiff = Math.abs(fp.achDone - ep.achDone);
        if (rkDiff <= 25 && achDiff <= 5 && ppDiff <= 1500) {
          score += 95 - Math.min(30, rkDiff) - Math.min(20, achDiff * 3) - Math.min(25, ppDiff / 60);
          reason = reason ? `${reason}+summary` : `summary(ppΔ=${Math.round(ppDiff)},rkΔ=${rkDiff},achΔ=${achDiff})`;
        } else if (rkDiff > 50 || achDiff > 12 || ppDiff > 3000) {
          if (score < 70) contradicted = true;
        }
      } else if (ppDiff <= 1200 && fp.statCount < 7) {
        ambiguous = true;
      }
    }

    if (!contradicted && score >= 65) {
      if (!best || score > best.score) {
        if (best) runnerUpScore = Math.max(runnerUpScore, best.score);
        best = { ep, score, reason };
      } else {
        runnerUpScore = Math.max(runnerUpScore, score);
      }
    }
  }

  if (best && (best.score - runnerUpScore >= 12 || runnerUpScore < 65)) {
    return { match: best.ep, ambiguous: false, reason: best.reason };
  }
  if (best) return { match: null, ambiguous: true, reason: 'tie' };
  return { match: null, ambiguous, reason: 'none' };
}

function isConfirmedDistinctNewPlayer(fp, matchRes) {
  if (matchRes.match || matchRes.ambiguous) return false;
  // Require real biometric/profile evidence before creating a brand-new player row!
  if (fp.statCount >= 7) return true;
  if (fp.totalPP != null && fp.totalPP > 0 && (fp.rankedCount != null || fp.achDone != null)) return true;
  if (fp.msgCount >= 3 && fp.totalPP != null && fp.totalPP > 0) return true;
  return false;
}

function mergeStateObjects(olderState, newerState) {
  const a = (olderState && typeof olderState === 'object') ? olderState : {};
  const b = (newerState && typeof newerState === 'object') ? newerState : {};
  const aHasStats = !!(a.stats && Object.keys(a.stats).length >= 9);
  const bHasStats = !!(b.stats && Object.keys(b.stats).length >= 9);
  const base = bHasStats ? { ...a, ...b } : (aHasStats ? { ...b, ...a } : { ...a, ...b });

  base.totalPP = Math.max(Number(a.totalPP || 0), Number(b.totalPP || 0));
  base.rankedCount = Math.max(Number(a.rankedCount || 0), Number(b.rankedCount || 0));
  base.achDone = Math.max(Number(a.achDone || 0), Number(b.achDone || 0));
  base.localUpdatedAt = Math.max(Number(a.localUpdatedAt || 0), Number(b.localUpdatedAt || 0));

  // Union unlockedAchs
  const achSet = new Set([...(Array.isArray(a.unlockedAchs) ? a.unlockedAchs : []), ...(Array.isArray(b.unlockedAchs) ? b.unlockedAchs : [])]);
  if (achSet.size) base.unlockedAchs = [...achSet];

  // Merge history (dedupe by msgTime+bid+mod+pp or bid+mod+acc+pp)
  const histA = Array.isArray(a.history) ? a.history : [];
  const histB = Array.isArray(b.history) ? b.history : [];
  if (histA.length || histB.length) {
    const hMap = new Map();
    for (const h of [...histA, ...histB]) {
      const key = `${h.msgTime || 0}|${h.bid || ''}|${h.mod || ''}|${h.pp || 0}|${h.acc || 0}`;
      if (!hMap.has(key)) hMap.set(key, h);
    }
    base.history = [...hMap.values()].slice(-400);
  }

  // Merge panelSnapshots
  const snapA = Array.isArray(a.panelSnapshots) ? a.panelSnapshots : [];
  const snapB = Array.isArray(b.panelSnapshots) ? b.panelSnapshots : [];
  if (snapA.length || snapB.length) {
    const sMap = new Map();
    for (const s of [...snapA, ...snapB]) {
      const key = `${s.kind || ''}|${Math.round((Number(s.time) || 0) / 5000)}`;
      sMap.set(key, s);
    }
    base.panelSnapshots = [...sMap.values()].sort((x, y) => (x.time || 0) - (y.time || 0)).slice(-60);
  }

  // Merge maps (keep highest PB per bid|mod)
  const mapsA = Array.isArray(a.maps) ? a.maps : [];
  const mapsB = Array.isArray(b.maps) ? b.maps : [];
  if (mapsA.length || mapsB.length) {
    const mMap = new Map();
    for (const m of [...mapsA, ...mapsB]) {
      const key = `${m.bid || ''}|${String(m.mod || 'V2').toUpperCase()}`;
      const prev = mMap.get(key);
      if (!prev) {
        mMap.set(key, { ...m });
      } else {
        const bestPP = Math.max(Number(prev.pbPP || 0), Number(m.pbPP || 0));
        const bestAcc = Math.max(Number(prev.pbAcc || 0), Number(m.pbAcc || 0));
        mMap.set(key, { ...prev, ...m, pbPP: bestPP > 0 ? bestPP : (prev.pbPP ?? m.pbPP), pbAcc: bestAcc > 0 ? bestAcc : (prev.pbAcc ?? m.pbAcc) });
      }
    }
    base.maps = [...mMap.values()];
  }

  // Merge dans (keep passed=true, highest bestAcc, and latest bottleneck/UR metadata)
  const dansA = Array.isArray(a.dans) ? a.dans : [];
  const dansB = Array.isArray(b.dans) ? b.dans : [];
  if (dansA.length || dansB.length) {
    const dMap = new Map();
    for (const d of [...dansA, ...dansB]) {
      const prev = dMap.get(d.id);
      if (!prev) dMap.set(d.id, { ...d });
      else dMap.set(d.id, { ...prev, ...d, passed: !!(prev.passed || d.passed), bestAcc: Math.max(Number(prev.bestAcc || 0), Number(d.bestAcc || 0)) });
    }
    base.dans = [...dMap.values()];
  }

  // Merge danHistory (dedupe by msgTime|danId|acc)
  const dhA = Array.isArray(a.danHistory) ? a.danHistory : [];
  const dhB = Array.isArray(b.danHistory) ? b.danHistory : [];
  if (dhA.length || dhB.length) {
    const dhMap = new Map();
    for (const dh of [...dhA, ...dhB]) {
      const key = `${dh.msgTime || 0}|${dh.danId || ''}|${dh.acc || 0}|${dh.ur || 0}`;
      if (!dhMap.has(key)) dhMap.set(key, dh);
    }
    base.danHistory = [...dhMap.values()].slice(-150);
  }

  return base;
}

async function mergePlayerAlias(db, rawAlias, rawTarget, now) {
  const fromId = normalizePlayerId(rawAlias);
  const toId = normalizePlayerId(rawTarget);
  if (!fromId || !toId || fromId.toLowerCase() === toId.toLowerCase()) return false;
  // Record alias mapping, repoint chained aliases, and clear any reverse/self alias on toId
  await db.batch([
    db.prepare('INSERT INTO player_aliases (alias, target_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(alias) DO UPDATE SET target_id = excluded.target_id, updated_at = excluded.updated_at')
      .bind(fromId, toId, now),
    db.prepare('UPDATE player_aliases SET target_id = ?, updated_at = ? WHERE lower(target_id) = lower(?)')
      .bind(toId, now, fromId),
    db.prepare('DELETE FROM player_aliases WHERE lower(alias) = lower(?)').bind(toId)
  ]);

  // Find ALL case-variant stray player rows matching fromId (case-insensitive)
  const strays = await db.prepare(
    'SELECT id, state_json, total_pp, ranked_count, ach_done, updated_at FROM players WHERE lower(id) = lower(?) AND id != ?'
  ).bind(fromId, toId).all();
  const rows = strays?.results || [];
  if (!rows.length) return false;

  let targetRow = await db.prepare(
    'SELECT id, state_json, total_pp, ranked_count, ach_done, updated_at FROM players WHERE id = ?'
  ).bind(toId).first();

  for (const stray of rows) {
    let strayState = {}, targetState = {};
    try { strayState = JSON.parse(stray.state_json || '{}'); } catch (_) {}
    try { targetState = JSON.parse(targetRow?.state_json || '{}'); } catch (_) {}

    const strayUpd = Number(stray.updated_at || 0);
    const targetUpd = Number(targetRow?.updated_at || 0);
    const mergedState = targetRow
      ? (targetUpd >= strayUpd ? mergeStateObjects(strayState, targetState) : mergeStateObjects(targetState, strayState))
      : strayState;
    const mergedJson = JSON.stringify(mergedState);
    const finalPP = Math.max(Number(targetRow?.total_pp || 0), Number(stray.total_pp || 0), Number(mergedState.totalPP || 0));
    const finalRk = Math.max(Number(targetRow?.ranked_count || 0), Number(stray.ranked_count || 0), Number(mergedState.rankedCount || 0));
    const finalAch = Math.max(Number(targetRow?.ach_done || 0), Number(stray.ach_done || 0), Number(mergedState.achDone || 0));
    const finalUpd = Math.max(targetUpd, strayUpd, now);

    await db.batch([
      db.prepare(`
        INSERT INTO players (id, display_name, pin_hash, pin_salt, state_json, total_pp, ranked_count, ach_done, updated_at)
        VALUES (?, ?, 'OPEN', 'OPEN', ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          display_name = excluded.display_name,
          state_json = excluded.state_json,
          total_pp = excluded.total_pp,
          ranked_count = excluded.ranked_count,
          ach_done = excluded.ach_done,
          updated_at = excluded.updated_at
      `).bind(toId, toId, mergedJson, finalPP, finalRk, finalAch, finalUpd),
      db.prepare('UPDATE OR IGNORE ingest_queue SET player_id = ? WHERE player_id = ?').bind(toId, stray.id),
      db.prepare('DELETE FROM ingest_queue WHERE player_id = ?').bind(stray.id),
      db.prepare('DELETE FROM players WHERE id = ?').bind(stray.id)
    ]);
    targetRow = { id: toId, state_json: mergedJson, total_pp: finalPP, ranked_count: finalRk, ach_done: finalAch, updated_at: finalUpd };
  }
  return true;
}

async function handleGetPlayer(request, env, rawId) {
  const errResp = requireDB(env);
  if (errResp) return errResp;
  const reqId = normalizePlayerId(rawId);
  if (!reqId) return jsonResp({ ok: false, error: '無效的玩家 ID（限 1–32 字，不可含斜線或特殊控制字元）' }, 400);
  try {
    await ensureSchema(env.DB);
    const id = await resolveAlias(env.DB, reqId);
    const row = await env.DB.prepare(
      'SELECT id, display_name, state_json, total_pp, ranked_count, ach_done, updated_at FROM players WHERE id = ?'
    ).bind(id).first();
    if (!row) {
      return jsonResp({ ok: true, exists: false, id });
    }
    // Chronological order by original Discord message timestamp (supports scrolling up to backfill history!)
    const qRes = await env.DB.prepare(
      'SELECT seq, raw_text, msg_time, created_at FROM ingest_queue WHERE player_id = ? ORDER BY CASE WHEN msg_time > 0 THEN msg_time ELSE created_at END ASC, seq ASC LIMIT 500'
    ).bind(id).all();
    const pendingIngests = (qRes.results || []).map(q => ({
      seq: Number(q.seq),
      rawText: q.raw_text,
      msgTime: Number(q.msg_time || 0),
      createdAt: Number(q.created_at || 0)
    }));
    let parsedState = null;
    try { parsedState = JSON.parse(row.state_json); } catch (_) { parsedState = null; }
    return jsonResp({
      ok: true,
      exists: true,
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

function cleanSharedTitle(t) {
  let s = String(t || '').trim();
  const hadMdLink = /\]\(https?:\/\/osu\.ppy\.sh[^\s)]*\)/i.test(s);
  s = s
    .replace(/\]\(https?:\/\/osu\.ppy\.sh[^\s)]*\)/gi, '')
    .replace(/\\([\[\]])/g, '$1')
    .replace(/\[\[4K\]\s*([^\]]+)\](?:\])?/gi, '[$1]');
  if (hadMdLink && s.startsWith('[')) s = s.slice(1);
  return s.replace(/^🎹\s*/, '').replace(/^\[([^\[\]]+ - [^\n]+)\]$/, '$1').trim();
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
    if (m.pbPP == null && notes < 500) continue;
    const c1 = Array.isArray(m.core) && validAxes.has(m.core[0]) ? m.core[0] : 'CRD';
    const c2 = Array.isArray(m.core) && validAxes.has(m.core[1]) ? m.core[1] : 'REL';
    const title = cleanSharedTitle(m.title).slice(0, 140);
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
  const reqId = normalizePlayerId(rawId);
  if (!reqId) return jsonResp({ ok: false, error: '無效的玩家 ID（限 1–32 字）' }, 400);

  let body;
  try { body = await request.json(); } catch (_) { return jsonResp({ ok: false, error: 'JSON 格式錯誤' }, 400); }

  const st = body?.state;
  if (!st || typeof st !== 'object' || !st.stats) {
    return jsonResp({ ok: false, error: '缺少有效的玩家狀態資料' }, 400);
  }
  const stateJson = JSON.stringify(st);
  if (stateJson.length > 1500000) {
    return jsonResp({ ok: false, error: '資料量超過上限（1.5 MB）' }, 413);
  }

  const now = Date.now();
  const totalPP = Number(st.totalPP || 0) || 0;
  const rankedCount = Number(st.rankedCount || 0) || 0;
  const achDone = Number(st.achDone || (Array.isArray(st.unlockedAchs) ? st.unlockedAchs.length : 0)) || 0;

  try {
    await ensureSchema(env.DB);
    const id = await resolveAlias(env.DB, reqId);
    const displayName = (id !== reqId ? id : String(body?.displayName || id).trim().slice(0, 32)) || id;
    const existing = await env.DB.prepare('SELECT id FROM players WHERE id = ?').bind(id).first();
    const created = !existing;
    await env.DB.prepare(`
      INSERT INTO players (id, display_name, pin_hash, pin_salt, state_json, total_pp, ranked_count, ach_done, updated_at)
      VALUES (?, ?, 'OPEN', 'OPEN', ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        display_name = excluded.display_name,
        state_json = excluded.state_json,
        total_pp = excluded.total_pp,
        ranked_count = excluded.ranked_count,
        ach_done = excluded.ach_done,
        updated_at = excluded.updated_at
    `).bind(id, displayName, stateJson, totalPP, rankedCount, achDone, now).run();

    // Acknowledge specific processed ingest queue seqs (safe even when historical messages arrive later!)
    if (Array.isArray(body?.ackSeqs) && body.ackSeqs.length > 0) {
      const cleanSeqs = [...new Set(body.ackSeqs.map(n => parseInt(n, 10)).filter(n => n > 0))].slice(0, 500);
      if (cleanSeqs.length) {
        const chunkSize = 80;
        for (let i = 0; i < cleanSeqs.length; i += chunkSize) {
          const part = cleanSeqs.slice(i, i + chunkSize);
          const ph = part.map(() => '?').join(',');
          await env.DB.prepare(`DELETE FROM ingest_queue WHERE player_id = ? AND seq IN (${ph})`).bind(id, ...part).run();
        }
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
              title = CASE WHEN shared_maps.title LIKE '%osu.ppy.sh%' OR shared_maps.title LIKE '%[[4K]%' OR length(excluded.title) > length(shared_maps.title) THEN excluded.title ELSE shared_maps.title END,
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
  const msgTime = Math.max(0, parseInt(body?.msgTime, 10) || 0);
  if (!id) return jsonResp({ ok: false, error: '無效的玩家 ID' }, 400);
  if (!pin) return jsonResp({ ok: false, error: '缺少 PIN 碼' }, 400);
  if (text.length < 15 || text.length > 24000) {
    return jsonResp({ ok: false, error: '訊息長度不符（需 15–24000 字）' }, 400);
  }
  if (!MTK_SIG_RE.test(text)) {
    return jsonResp({ ok: false, error: '內容不像是 ManiaToolkit 結算或面板格式，已略過' }, 400);
  }

  try {
    await ensureSchema(env.DB);
    const existing = await env.DB.prepare('SELECT pin_hash, pin_salt FROM players WHERE id = ?').bind(id).first();
    if (!existing) {
      return jsonResp({ ok: false, error: `玩家 ID「${id}」尚未建立雲端存檔` }, 404);
    }
    const checkHash = await hashPin(existing.pin_salt, pin);
    if (!safeEqual(checkHash, existing.pin_hash)) {
      return jsonResp({ ok: false, error: 'PIN 碼錯誤' }, 403);
    }

    // Interactive panels (!修練 / !裝備 / !狀態 / !成就) are edited in-place on the same Discord message ID,
    // so deduplicate panels by content hash while plays deduplicate by msgId!
    const isPanelMsg = MTK_PANEL_RE.test(text);
    const dedupeKey = (!isPanelMsg && body?.msgId) ? `id:${String(body.msgId).slice(0, 64)}` : `txt:${text}`;
    const msgHash = await sha256Hex(dedupeKey);
    const now = Date.now();
    const res = await env.DB.prepare(
      'INSERT OR IGNORE INTO ingest_queue (player_id, msg_hash, raw_text, msg_time, created_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(id, msgHash, text, msgTime || now, now).run();

    await env.DB.prepare(`
      DELETE FROM ingest_queue
      WHERE player_id = ? AND seq NOT IN (
        SELECT seq FROM ingest_queue WHERE player_id = ? ORDER BY msg_time DESC, seq DESC LIMIT 800
      )
    `).bind(id, id).run();

    const inserted = (res?.meta?.changes || 0) > 0;
    return jsonResp({ ok: true, id, queued: inserted, duplicate: !inserted });
  } catch (err) {
    return jsonResp({ ok: false, error: err?.message || 'Ingest failed' }, 500);
  }
}

async function handleIngestChannel(request, env) {
  const errResp = requireDB(env);
  if (errResp) return errResp;

  const expectedKey = String(env.ADMIN_INGEST_KEY || '').trim();
  if (!expectedKey) {
    return jsonResp({
      ok: false,
      error: '尚未在 Cloudflare Worker Settings → Variables and Secrets 設定 ADMIN_INGEST_KEY'
    }, 503);
  }

  let body;
  try { body = await request.json(); } catch (_) { return jsonResp({ ok: false, error: 'JSON 格式錯誤' }, 400); }

  const givenKey = String(request.headers.get('X-Admin-Key') || body?.adminKey || '').trim();
  if (!givenKey || !safeEqual(givenKey, expectedKey)) {
    return jsonResp({ ok: false, error: 'ADMIN_INGEST_KEY 驗證失敗' }, 403);
  }

  const rawItems = Array.isArray(body?.items)
    ? body.items
    : (body?.text ? [{ playerId: body.playerId, msgId: body.msgId, msgTime: body.msgTime, text: body.text }] : []);
  const rawAliases = (body?.aliases && typeof body.aliases === 'object') ? body.aliases : null;
  if (!rawItems.length && !rawAliases) {
    return jsonResp({ ok: false, error: '缺少 items、text 或 aliases' }, 400);
  }

  const items = rawItems.slice(0, 50);
  const now = Date.now();
  let queued = 0, duplicates = 0, skipped = 0, mergedCount = 0, pendingHeld = 0, autoRenamed = 0;
  const playersTouched = new Set();

  try {
    await ensureSchema(env.DB);
    // 1. Register submitted aliases SAFELY: NEVER auto-merge two already-existing players with real data!
    // Also clean any blocked bot-name aliases (e.g. ManiaToolkit) left over from legacy collector versions.
    await env.DB.prepare("DELETE FROM player_aliases WHERE lower(alias) IN ('maniatoolkit','bot','system','admin')").run();
    if (rawAliases) {
      const entries = Object.entries(rawAliases).slice(0, 50);
      for (const [al, tgt] of entries) {
        const fromId = normalizePlayerId(al);
        const toId = normalizePlayerId(tgt);
        if (!fromId || !toId || fromId.toLowerCase() === toId.toLowerCase()) continue;
        if (BLOCKED_ALIASES.has(fromId.toLowerCase()) || BLOCKED_ALIASES.has(toId.toLowerCase())) continue;
        const [fromRow, toRow] = await Promise.all([
          env.DB.prepare('SELECT id, total_pp, state_json FROM players WHERE lower(id) = lower(?) LIMIT 1').bind(fromId).first(),
          env.DB.prepare('SELECT id, total_pp, state_json FROM players WHERE lower(id) = lower(?) LIMIT 1').bind(toId).first()
        ]);
        const fromHasRealData = !!(fromRow && (Number(fromRow.total_pp || 0) > 0 || String(fromRow.state_json || '').length > 500));
        const toHasRealData = !!(toRow && (Number(toRow.total_pp || 0) > 0 || String(toRow.state_json || '').length > 500));
        if (fromHasRealData && toHasRealData) {
          // Guardrail: two established distinct players cannot be auto-merged by collector aliases!
          continue;
        }
        const merged = await mergePlayerAlias(env.DB, fromId, toId, now);
        if (merged) {
          mergedCount++;
          playersTouched.add(toId);
        }
      }
    }

    // Load alias table AND existing players into memory for fast resolution + biometric rename detection
    const [alRows, pRows] = await Promise.all([
      env.DB.prepare('SELECT alias, target_id FROM player_aliases').all(),
      env.DB.prepare('SELECT id, state_json, total_pp, ranked_count, ach_done, updated_at FROM players').all()
    ]);
    const aliasMap = new Map();
    for (const r of (alRows.results || [])) {
      aliasMap.set(r.alias, r.target_id);
      aliasMap.set(String(r.alias).toLowerCase(), r.target_id);
    }
    const existingList = (pRows.results || []).map(parsePlayerStatsSummary);
    const existingByLower = new Map();
    for (const ep of existingList) existingByLower.set(ep.id.toLowerCase(), ep);

    // Pre-parse & split into known players vs unrecognized IDs (staged in pending_identities first!)
    const knownPrepared = [];
    const pendingPrepared = [];
    const pendingRawIds = new Set();
    for (const it of items) {
      const text = String(it?.text || '').trim();
      if (text.length < 15 || text.length > 24000 || !MTK_SIG_RE.test(text)) {
        skipped++;
        continue;
      }
      // ALWAYS trust the player name printed inside the bot message text FIRST!
      // Only fall back to collector-supplied playerId for Dan challenges (which have no player name in body).
      const textName = extractPlayerFromText(text);
      const detectedName = textName || String(it?.playerId || '').trim();
      const pid = await resolveAlias(env.DB, detectedName, aliasMap);
      if (!pid) {
        skipped++;
        continue;
      }
      const msgTime = Math.max(0, parseInt(it?.msgTime, 10) || now);
      const isPanelMsg = MTK_PANEL_RE.test(text);
      const dedupeKey = (!isPanelMsg && it?.msgId) ? `id:${String(it.msgId).slice(0, 64)}` : `txt:${text}`;
      const msgHash = await sha256Hex(dedupeKey);

      const knownEp = existingByLower.get(pid.toLowerCase());
      if (knownEp) {
        knownPrepared.push({ pid: knownEp.id, msgHash, text, msgTime });
      } else {
        pendingPrepared.push({ rawId: pid, msgHash, text, msgTime });
        pendingRawIds.add(pid);
      }
    }

    // 2. Stage unrecognized IDs in pending_identities FIRST (never blindly create new player rows!)
    if (pendingPrepared.length) {
      const pStmts = pendingPrepared.map(p =>
        env.DB.prepare(
          'INSERT OR IGNORE INTO pending_identities (raw_id, msg_hash, raw_text, msg_time, created_at) VALUES (?, ?, ?, ?, ?)'
        ).bind(p.rawId, p.msgHash, p.text, p.msgTime, now)
      );
      await env.DB.batch(pStmts);

      for (const rawId of pendingRawIds) {
        const bufRes = await env.DB.prepare(
          'SELECT raw_id, msg_hash, raw_text, msg_time, created_at FROM pending_identities WHERE lower(raw_id) = lower(?) ORDER BY CASE WHEN msg_time > 0 THEN msg_time ELSE created_at END ASC LIMIT 120'
        ).bind(rawId).all();
        const bufRows = bufRes.results || [];
        if (!bufRows.length) continue;

        const fp = extractIdentityFingerprint(bufRows);
        const mRes = matchExistingPlayer(fp, existingList);

        if (mRes.match) {
          // Confirmed SAME person! Overwrite / migrate so the LATEST ID always wins!
          const matchedEp = mRes.match;
          const rawIsNewer = fp.newestTime >= (matchedEp.updatedAt || 0) - 60000;
          const canonicalId = rawIsNewer ? rawId : matchedEp.id;

          if (rawIsNewer && rawId.toLowerCase() !== matchedEp.id.toLowerCase()) {
            await mergePlayerAlias(env.DB, matchedEp.id, rawId, now);
            autoRenamed++;
            mergedCount++;
            // Refresh in-memory roster entry so subsequent items in this batch see the renamed ID
            existingByLower.delete(matchedEp.id.toLowerCase());
            matchedEp.id = rawId;
            matchedEp.updatedAt = Math.max(matchedEp.updatedAt, fp.newestTime);
            existingByLower.set(rawId.toLowerCase(), matchedEp);
          } else if (!rawIsNewer && rawId.toLowerCase() !== matchedEp.id.toLowerCase()) {
            // Historical scroll-up encountered an older nickname -> alias it to the newer canonical ID
            await env.DB.batch([
              env.DB.prepare('INSERT INTO player_aliases (alias, target_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(alias) DO UPDATE SET target_id = excluded.target_id, updated_at = excluded.updated_at')
                .bind(rawId, matchedEp.id, now),
              env.DB.prepare('UPDATE player_aliases SET target_id = ?, updated_at = ? WHERE lower(target_id) = lower(?)')
                .bind(matchedEp.id, now, rawId)
            ]);
          }

          for (const br of bufRows) {
            knownPrepared.push({ pid: canonicalId, msgHash: br.msg_hash, text: br.raw_text, msgTime: Number(br.msg_time || now) });
          }
          await env.DB.prepare('DELETE FROM pending_identities WHERE lower(raw_id) = lower(?)').bind(rawId).run();
          playersTouched.add(canonicalId);
        } else if (isConfirmedDistinctNewPlayer(fp, mRes)) {
          // Confirmed DIFFERENT person with sufficient biometric/profile proof -> promote to players!
          await env.DB.prepare(
            'INSERT OR IGNORE INTO players (id, display_name, pin_hash, pin_salt, state_json, total_pp, ranked_count, ach_done, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
          ).bind(rawId, rawId, 'UNCLAIMED', AUTO_UNCLAIMED_SALT, '{}', fp.totalPP || 0, fp.rankedCount || 0, fp.achDone || 0, fp.newestTime || now).run();
          const newEp = {
            id: rawId,
            totalPP: fp.totalPP || 0,
            rankedCount: fp.rankedCount || 0,
            achDone: fp.achDone || 0,
            updatedAt: fp.newestTime || now,
            stats: fp.statCount >= 7 ? fp.stats : null,
            danTitle: fp.danTitle
          };
          existingList.push(newEp);
          existingByLower.set(rawId.toLowerCase(), newEp);
          for (const br of bufRows) {
            knownPrepared.push({ pid: rawId, msgHash: br.msg_hash, text: br.raw_text, msgTime: Number(br.msg_time || now) });
          }
          await env.DB.prepare('DELETE FROM pending_identities WHERE lower(raw_id) = lower(?)').bind(rawId).run();
          playersTouched.add(rawId);
        } else {
          // Insufficient or ambiguous evidence -> stay buffered in pending_identities without creating a player row!
          pendingHeld++;
        }
      }
    }

    // 3. Enqueue all resolved messages into ingest_queue & update summaries
    if (knownPrepared.length) {
      const queueStmts = knownPrepared.map(p =>
        env.DB.prepare(
          'INSERT OR IGNORE INTO ingest_queue (player_id, msg_hash, raw_text, msg_time, created_at) VALUES (?, ?, ?, ?, ?)'
        ).bind(p.pid, p.msgHash, p.text, p.msgTime, now)
      );
      const qResults = await env.DB.batch(queueStmts);

      // Collect newest summary stats per touched player
      const summaryByPlayer = new Map();
      for (let i = 0; i < knownPrepared.length; i++) {
        const chg = qResults[i]?.meta?.changes || 0;
        if (chg > 0) {
          queued++;
          const p = knownPrepared[i];
          playersTouched.add(p.pid);
          const sniff = sniffSummaryStats(p.text);
          if (sniff.totalPP != null || sniff.rankedCount != null || sniff.achDone != null) {
            const prev = summaryByPlayer.get(p.pid);
            if (!prev || p.msgTime >= prev.msgTime) {
              summaryByPlayer.set(p.pid, {
                msgTime: p.msgTime,
                totalPP: sniff.totalPP ?? prev?.totalPP ?? null,
                rankedCount: sniff.rankedCount ?? prev?.rankedCount ?? null,
                achDone: sniff.achDone ?? prev?.achDone ?? null
              });
            }
          }
        } else {
          duplicates++;
        }
      }

      // 1 single D1 batch: update roster summaries + prune queues
      const postStmts = [];
      for (const [pid, s] of summaryByPlayer.entries()) {
        postStmts.push(
          env.DB.prepare(`
            UPDATE players SET
              total_pp = CASE WHEN ? IS NOT NULL AND (? >= updated_at OR total_pp = 0) THEN ? ELSE total_pp END,
              ranked_count = CASE WHEN ? IS NOT NULL AND (? >= updated_at OR ranked_count = 0) THEN ? ELSE ranked_count END,
              ach_done = CASE WHEN ? IS NOT NULL AND (? >= updated_at OR ach_done = 0) THEN ? ELSE ach_done END,
              updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END
            WHERE id = ?
          `).bind(
            s.totalPP, s.msgTime, s.totalPP,
            s.rankedCount, s.msgTime, s.rankedCount,
            s.achDone, s.msgTime, s.achDone,
            s.msgTime, s.msgTime, pid
          )
        );
      }
      for (const pid of playersTouched) {
        postStmts.push(
          env.DB.prepare(`
            DELETE FROM ingest_queue
            WHERE player_id = ? AND seq NOT IN (
              SELECT seq FROM ingest_queue WHERE player_id = ? ORDER BY msg_time DESC, seq DESC LIMIT 800
            )
          `).bind(pid, pid)
        );
      }
      if (postStmts.length) await env.DB.batch(postStmts);
    }

    return jsonResp({
      ok: true,
      received: items.length,
      queued,
      duplicates,
      skipped,
      mergedCount,
      autoRenamed,
      pendingHeld,
      playersTouched: [...playersTouched]
    });
  } catch (err) {
    return jsonResp({ ok: false, error: err?.message || 'Channel ingest failed' }, 500);
  }
}

async function handleAdminMergePlayers(request, env) {
  const errResp = requireDB(env);
  if (errResp) return errResp;
  const expectedKey = String(env.ADMIN_INGEST_KEY || '').trim();
  if (!expectedKey) return jsonResp({ ok: false, error: '尚未設定 ADMIN_INGEST_KEY' }, 503);
  let body;
  try { body = await request.json(); } catch (_) { return jsonResp({ ok: false, error: 'JSON 格式錯誤' }, 400); }
  const givenKey = String(request.headers.get('X-Admin-Key') || body?.adminKey || '').trim();
  if (!givenKey || !safeEqual(givenKey, expectedKey)) {
    return jsonResp({ ok: false, error: 'ADMIN_INGEST_KEY 驗證失敗' }, 403);
  }
  const merges = Array.isArray(body?.merges) ? body.merges.slice(0, 50) : [];
  if (!merges.length) return jsonResp({ ok: false, error: '缺少 merges 清單' }, 400);
  const now = Date.now();
  let merged = 0;
  try {
    await ensureSchema(env.DB);
    for (const m of merges) {
      if (!m?.from || !m?.to) continue;
      if (await mergePlayerAlias(env.DB, m.from, m.to, now)) merged++;
    }
    return jsonResp({ ok: true, merged });
  } catch (err) {
    return jsonResp({ ok: false, error: err?.message || 'Merge failed' }, 500);
  }
}

async function handleExportAll(env) {
  const errResp = requireDB(env);
  if (errResp) return errResp;
  try {
    await ensureSchema(env.DB);
    const [pRes, qRes, aRes, mRes] = await Promise.all([
      env.DB.prepare('SELECT id, display_name, state_json, total_pp, ranked_count, ach_done, updated_at FROM players ORDER BY total_pp DESC, updated_at DESC').all(),
      env.DB.prepare('SELECT player_id, msg_hash, raw_text, msg_time, created_at FROM ingest_queue ORDER BY seq ASC LIMIT 5000').all(),
      env.DB.prepare('SELECT alias, target_id, updated_at FROM player_aliases ORDER BY alias ASC').all(),
      env.DB.prepare('SELECT map_key, bid, mod, title, off_sr, sun_sr, len_str, ln_pct, core1, core2, notes, samples, updated_at FROM shared_maps ORDER BY updated_at DESC LIMIT 1000').all()
    ]);
    const players = (pRes.results || []).map(r => {
      let st = {};
      try { st = JSON.parse(r.state_json || '{}'); } catch (_) { st = {}; }
      return {
        id: r.id,
        displayName: r.display_name,
        totalPP: Number(r.total_pp || 0),
        rankedCount: Number(r.ranked_count || 0),
        achDone: Number(r.ach_done || 0),
        updatedAt: Number(r.updated_at || 0),
        state: st
      };
    });
    const ingestQueue = (qRes.results || []).map(q => ({
      playerId: q.player_id,
      msgHash: q.msg_hash,
      rawText: q.raw_text,
      msgTime: Number(q.msg_time || 0),
      createdAt: Number(q.created_at || 0)
    }));
    const aliases = (aRes.results || []).map(a => ({
      alias: a.alias,
      targetId: a.target_id,
      updatedAt: Number(a.updated_at || 0)
    }));
    const sharedMaps = (mRes.results || []).map(m => ({
      mapKey: m.map_key,
      bid: m.bid,
      mod: m.mod,
      title: m.title,
      offSr: Number(m.off_sr || 0),
      sunSr: Number(m.sun_sr || 0),
      lenStr: m.len_str || '3:00',
      lnPct: Number(m.ln_pct ?? 50),
      core1: m.core1 || 'CRD',
      core2: m.core2 || 'REL',
      notes: Number(m.notes || 0),
      samples: Number(m.samples || 1),
      updatedAt: Number(m.updated_at || 0)
    }));
    return jsonResp({
      ok: true,
      type: 'mtk_d1_full_backup',
      version: 1,
      exportedAt: new Date().toISOString(),
      counts: {
        players: players.length,
        ingestQueue: ingestQueue.length,
        aliases: aliases.length,
        sharedMaps: sharedMaps.length
      },
      players,
      ingestQueue,
      aliases,
      sharedMaps
    });
  } catch (err) {
    return jsonResp({ ok: false, error: err?.message || 'Export failed' }, 500);
  }
}

async function handleImportAll(request, env) {
  const errResp = requireDB(env);
  if (errResp) return errResp;
  let body;
  try { body = await request.json(); } catch (_) { return jsonResp({ ok: false, error: 'JSON 格式錯誤' }, 400); }
  if (!body || body.type !== 'mtk_d1_full_backup') {
    return jsonResp({ ok: false, error: '非有效的 D1 全庫備份檔案格式' }, 400);
  }

  const now = Date.now();
  let pCount = 0, aCount = 0, mCount = 0, qCount = 0;

  try {
    await ensureSchema(env.DB);
    const runChunked = async (stmts) => {
      for (let i = 0; i < stmts.length; i += 40) {
        await env.DB.batch(stmts.slice(i, i + 40));
      }
    };

    if (Array.isArray(body.players) && body.players.length) {
      const stmts = [];
      const restoredIds = [];
      for (const p of body.players.slice(0, 300)) {
        const id = normalizePlayerId(p?.id);
        if (!id) continue;
        const stObj = (p.state && typeof p.state === 'object') ? p.state : {};
        const stJson = JSON.stringify(stObj);
        if (stJson.length > 1500000) continue;
        const dn = String(p.displayName || id).trim().slice(0, 32) || id;
        const tpp = Number(p.totalPP ?? stObj.totalPP ?? 0) || 0;
        const rk = Number(p.rankedCount ?? stObj.rankedCount ?? 0) || 0;
        const ach = Number(p.achDone ?? stObj.achDone ?? 0) || 0;
        const upd = Number(p.updatedAt || now) || now;
        restoredIds.push(id);
        stmts.push(
          env.DB.prepare(`
            INSERT INTO players (id, display_name, pin_hash, pin_salt, state_json, total_pp, ranked_count, ach_done, updated_at)
            VALUES (?, ?, 'OPEN', 'OPEN', ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              display_name = excluded.display_name,
              state_json = excluded.state_json,
              total_pp = excluded.total_pp,
              ranked_count = excluded.ranked_count,
              ach_done = excluded.ach_done,
              updated_at = excluded.updated_at
          `).bind(id, dn, stJson, tpp, rk, ach, upd)
        );
        // Purge any poisoned alias, pending identity, or cross-contaminated ingest_queue rows for restored players!
        stmts.push(env.DB.prepare('DELETE FROM player_aliases WHERE lower(alias) = lower(?)').bind(id));
        stmts.push(env.DB.prepare('DELETE FROM pending_identities WHERE lower(raw_id) = lower(?)').bind(id));
        stmts.push(env.DB.prepare('DELETE FROM ingest_queue WHERE lower(player_id) = lower(?)').bind(id));
        pCount++;
      }
      if (stmts.length) await runChunked(stmts);

      // Keep restored player IDs protected from being overwritten by alias list below
      await env.DB.prepare("DELETE FROM player_aliases WHERE lower(alias) IN ('maniatoolkit','bot','system','admin')").run();
      const restoredLower = new Set(restoredIds.map(x => x.toLowerCase()));
      if (Array.isArray(body.aliases) && body.aliases.length) {
        for (const a of body.aliases.slice(0, 500)) {
          const al = normalizePlayerId(a?.alias);
          const tgt = normalizePlayerId(a?.targetId);
          if (!al || !tgt || al.toLowerCase() === tgt.toLowerCase()) continue;
          if (BLOCKED_ALIASES.has(al.toLowerCase()) || BLOCKED_ALIASES.has(tgt.toLowerCase())) continue;
          if (restoredLower.has(al.toLowerCase()) && restoredLower.has(tgt.toLowerCase())) continue;
          await mergePlayerAlias(env.DB, al, tgt, Number(a.updatedAt || now) || now);
          aCount++;
        }
      }
    } else if (Array.isArray(body.aliases) && body.aliases.length) {
      for (const a of body.aliases.slice(0, 500)) {
        const al = normalizePlayerId(a?.alias);
        const tgt = normalizePlayerId(a?.targetId);
        if (!al || !tgt || al.toLowerCase() === tgt.toLowerCase()) continue;
        await mergePlayerAlias(env.DB, al, tgt, Number(a.updatedAt || now) || now);
        aCount++;
      }
    }

    if (Array.isArray(body.sharedMaps) && body.sharedMaps.length) {
      const stmts = [];
      for (const m of body.sharedMaps.slice(0, 1000)) {
        const bid = String(m?.bid || '').trim();
        const mod = String(m?.mod || 'V2').toUpperCase().replace(/[^A-Z0-9]/g, '') || 'V2';
        if (!/^\d{4,7}$/.test(bid)) continue;
        const key = String(m.mapKey || `${bid}|${mod}`);
        const title = cleanSharedTitle(m.title).slice(0, 140);
        if (!title) continue;
        stmts.push(
          env.DB.prepare(`
            INSERT INTO shared_maps (map_key, bid, mod, title, off_sr, sun_sr, len_str, ln_pct, core1, core2, notes, samples, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(map_key) DO UPDATE SET
              title = excluded.title, off_sr = excluded.off_sr, sun_sr = excluded.sun_sr,
              core1 = excluded.core1, core2 = excluded.core2, notes = excluded.notes,
              samples = MAX(shared_maps.samples, excluded.samples), updated_at = excluded.updated_at
          `).bind(
            key, bid, mod, title,
            Number(m.offSr || 0), Number(m.sunSr || 0), String(m.lenStr || '3:00').slice(0, 12),
            Number(m.lnPct ?? 50), String(m.core1 || 'CRD'), String(m.core2 || 'REL'),
            Number(m.notes || 0), Number(m.samples || 1), Number(m.updatedAt || now) || now
          )
        );
        mCount++;
      }
      if (stmts.length) await runChunked(stmts);
    }

    if (Array.isArray(body.ingestQueue) && body.ingestQueue.length) {
      const stmts = [];
      for (const q of body.ingestQueue.slice(0, 3000)) {
        const pid = normalizePlayerId(q?.playerId);
        const txt = String(q?.rawText || '').trim();
        if (!pid || txt.length < 15) continue;
        const hash = String(q.msgHash || await sha256Hex(`txt:${txt}`));
        stmts.push(
          env.DB.prepare('INSERT OR IGNORE INTO ingest_queue (player_id, msg_hash, raw_text, msg_time, created_at) VALUES (?, ?, ?, ?, ?)')
            .bind(pid, hash, txt, Number(q.msgTime || now) || now, Number(q.createdAt || now) || now)
        );
        qCount++;
      }
      if (stmts.length) await runChunked(stmts);
    }

    return jsonResp({ ok: true, restored: { players: pCount, aliases: aCount, sharedMaps: mCount, ingestQueue: qCount } });
  } catch (err) {
    return jsonResp({ ok: false, error: err?.message || 'Import failed' }, 500);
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
      title: cleanSharedTitle(r.title),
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
    { status: 1, amount: 1000, offset: 0 },
    { status: 4, amount: 500,  offset: 0 }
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
        let has4 = false, has7 = false, hasOther = false;
        if (Array.isArray(s.beatmaps)) {
          for (const bm of s.beatmaps) {
            if (Number(bm.mode_int) === 3) {
              const k = Math.round(Number(bm.cs));
              if (k === 4) has4 = true;
              else if (k === 7) has7 = true;
              else hasOther = true;
            }
          }
        }
        if (!has4 && !has7 && !hasOther) continue;
        seen.add(id);
        const km = (has4 ? 1 : 0) + (has7 ? 2 : 0) + (hasOther ? 4 : 0);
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

function normStr(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

async function fetchCatboySet(setId) {
  const sid = parseInt(setId, 10);
  if (!sid || sid <= 0) return null;
  try {
    const resp = await fetch(`https://catboy.best/api/v2/s/${sid}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 ManiaToolkitPlanner/1.0',
        'Accept': 'application/json'
      },
      cf: { cacheTtl: 86400, cacheEverything: true }
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    return (data && Array.isArray(data.beatmaps)) ? data : null;
  } catch {
    return null;
  }
}

async function searchCatboySets(query) {
  const q = String(query || '').trim().slice(0, 80);
  if (!q) return [];
  try {
    const url = `https://catboy.best/api/v2/search?q=${encodeURIComponent(q)}&mode=3&amount=8`;
    const resp = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 ManiaToolkitPlanner/1.0',
        'Accept': 'application/json'
      },
      cf: { cacheTtl: 3600, cacheEverything: true }
    });
    if (!resp.ok) return [];
    const arr = await resp.json();
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function pickBest4KBeatmap(sets, item) {
  const targetVer = normStr(item.version);
  const targetTitle = normStr(item.title);
  const targetArtist = normStr(item.artist);
  const targetNotes = Number(item.notes) || 0;
  const targetOd = Number(item.od) || 0;
  let best = null;
  let bestScore = -1e9;

  for (const s of sets) {
    if (!s || !Array.isArray(s.beatmaps)) continue;
    const sTitle = normStr(s.title);
    const sArtist = normStr(s.artist);
    for (const bm of s.beatmaps) {
      if (Number(bm.mode_int) !== 3) continue;
      if (Math.round(Number(bm.cs)) !== 4) continue;
      let sc = 0;
      const ver = normStr(bm.version);
      if (targetVer && ver === targetVer) sc += 120;
      else if (targetVer && (ver.includes(targetVer) || targetVer.includes(ver))) sc += 55;

      if (targetTitle && sTitle === targetTitle) sc += 25;
      else if (targetTitle && (sTitle.includes(targetTitle) || targetTitle.includes(sTitle))) sc += 12;

      if (targetArtist && (sArtist.includes(targetArtist) || targetArtist.includes(sArtist))) sc += 15;

      const circles = Number(bm.count_circles ?? bm.circles ?? 0);
      const sliders = Number(bm.count_sliders ?? bm.sliders ?? 0);
      const tot = circles + sliders;
      if (targetNotes > 0 && tot > 0) {
        const diff = Math.abs(tot - targetNotes);
        if (diff === 0) sc += 100;
        else if (diff <= 5) sc += 82;
        else if (diff <= 30) sc += 52;
        else if (diff <= 120) sc += 20;
        else sc -= Math.min(45, diff / 45);
      }

      const bmOd = Number(bm.accuracy ?? bm.od ?? 0);
      if (targetOd > 0 && bmOd > 0) {
        const odDiff = Math.abs(bmOd - targetOd);
        if (odDiff <= 0.11) sc += 30;
        else if (odDiff <= 0.5) sc += 10;
        else sc -= Math.min(20, odDiff * 8);
      }

      if (sc > bestScore) {
        bestScore = sc;
        const lenSec = Number(bm.hit_length || bm.total_length || 0);
        const totalLen = Number(bm.total_length || bm.hit_length || 0);
        const lnPct = tot > 0 ? Math.round((sliders * 100) / tot) : null;
        const nps = (tot > 0 && lenSec > 0) ? Math.round((tot / lenSec) * 10) / 10 : null;
        best = {
          found: true,
          score: Math.round(sc),
          bid: Number(bm.id) || 0,
          setId: Number(s.id || bm.beatmapset_id) || 0,
          artist: String(s.artist || ''),
          title: String(s.title || ''),
          version: String(bm.version || ''),
          circles,
          sliders,
          totalObjects: tot,
          lnPct,
          lenSec,
          totalLen,
          bpm: Number(bm.bpm || s.bpm || 0),
          od: bmOd,
          offSr: Number(bm.difficulty_rating || 0),
          nps
        };
      }
    }
  }
  return (best && bestScore >= 60) ? best : { found: false };
}

async function handleTowerLookup(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ ok: false, error: 'Invalid JSON' }, 400);
  }
  const items = Array.isArray(body?.items) ? body.items.slice(0, 15) : [];
  if (!items.length) return jsonResp({ ok: true, results: [] });

  const setCache = new Map();
  const getSet = async (sid) => {
    const k = String(sid);
    if (setCache.has(k)) return setCache.get(k);
    const p = fetchCatboySet(sid);
    setCache.set(k, p);
    return p;
  };

  const results = await Promise.all(items.map(async (item) => {
    const sids = Array.isArray(item?.setIds) ? item.setIds.slice(0, 4) : [];
    const fetchedSets = (await Promise.all(sids.map(getSet))).filter(Boolean);
    let picked = pickBest4KBeatmap(fetchedSets, item || {});
    if (!picked.found || picked.score < 140) {
      const q = item?.title || `${item?.artist || ''} ${item?.title || ''}`.trim();
      const searched = await searchCatboySets(q);
      const picked2 = pickBest4KBeatmap([...fetchedSets, ...searched], item || {});
      if (picked2.found && (!picked.found || picked2.score > picked.score)) {
        picked = picked2;
      }
    }
    return picked;
  }));

  return jsonResp({ ok: true, results }, 200, {
    'Cache-Control': 'no-store'
  });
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
      if (pathname === '/api/tower-lookup' && request.method === 'POST') return handleTowerLookup(request);
      if (pathname === '/api/cloud/status' && request.method === 'GET') return handleCloudStatus(env);
      if (pathname === '/api/players' && request.method === 'GET') return handleListPlayers(env);
      if (pathname === '/api/shared-maps' && request.method === 'GET') return handleSharedMaps(env);
      if (pathname === '/api/export-all' && request.method === 'GET') return handleExportAll(env);
      if (pathname === '/api/import-all' && request.method === 'POST') return handleImportAll(request, env);
      if (pathname === '/api/ingest' && request.method === 'POST') return handleIngest(request, env);
      if (pathname === '/api/ingest-channel' && request.method === 'POST') return handleIngestChannel(request, env);
      if (pathname === '/api/admin/merge-players' && request.method === 'POST') return handleAdminMergePlayers(request, env);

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
