// Cloudflare Pages Function: GET /api/titles-sync
// Incrementally fetches the newest Ranked & Loved 4K/7K osu!mania beatmapsets from catboy.best
// and returns compact [id, title, artist, status(1=R,4=L), keyMask(1=4K,2=7K,3=both), play_count] rows.
export async function onRequestGet() {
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
