// Cloudflare Worker with Static Assets
// Serves static dashboard from ./public and provides read-only cached API proxies:
//   GET /api/maniafarmer -> https://maniafarmer.com/api/atlas
//   GET /api/titles-sync -> https://catboy.best/api/v2/search (4K/7K Ranked+Loved)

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
      return new Response(JSON.stringify({ error: `Upstream HTTP ${upstream.status}` }), {
        status: 502,
        headers: { 'Content-Type': 'application/json; charset=utf-8' }
      });
    }
    const body = await upstream.text();
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=1800'
      }
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err?.message || 'Proxy fetch failed' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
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
    return new Response(JSON.stringify({ ok: true, count: rows.length, updatedAt: now, rows }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=1800'
      }
    });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: err?.message || 'Sync failed' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api/maniafarmer') return handleManiaFarmer(request);
    if (pathname === '/api/titles-sync') return handleTitlesSync();
    return env.ASSETS.fetch(request);
  }
};
