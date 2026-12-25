// Cloudflare Pages Function: GET /api/maniafarmer
// Secure read-only proxy for maniafarmer.com/api/atlas (whitelisted params + edge cache)
export async function onRequestGet(context) {
  const inUrl = new URL(context.request.url);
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
