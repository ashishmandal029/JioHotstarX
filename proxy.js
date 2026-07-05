// api/proxy.js
// Vercel Serverless Function — proxies MPD manifests and media segments,
// injecting the required "cookie" header server-side (browsers block
// setting this header directly from client-side JS).
//
// Usage from the player:
//   /api/proxy?url=<encoded target URL>&cookie=<encoded cookie value>
//
// The function rewrites relative segment URLs inside .mpd XML responses
// so that subsequent segment requests also go through this proxy with
// the same cookie attached.

export default async function handler(req, res) {
    const { url, cookie } = req.query;

    if (!url) {
        res.status(400).json({ error: 'Missing "url" query parameter' });
        return;
    }

    let targetUrl;
    try {
        targetUrl = decodeURIComponent(url);
    } catch {
        res.status(400).json({ error: 'Invalid "url" parameter' });
        return;
    }

    try {
        const upstreamHeaders = {
            'User-Agent': 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36',
        };
        if (cookie) {
            upstreamHeaders['cookie'] = decodeURIComponent(cookie);
        }

        // Forward Range header for segment byte-range requests
        if (req.headers.range) {
            upstreamHeaders['Range'] = req.headers.range;
        }

        const upstream = await fetch(targetUrl, { headers: upstreamHeaders });

        if (!upstream.ok && upstream.status !== 206) {
            res.status(upstream.status).json({
                error: `Upstream returned ${upstream.status}`,
            });
            return;
        }

        const contentType = upstream.headers.get('content-type') || '';
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-store');

        // If it's the MPD manifest (XML), rewrite segment URLs to route
        // through this same proxy so cookies keep applying.
        if (contentType.includes('xml') || targetUrl.endsWith('.mpd')) {
            const text = await upstream.text();
            const base = targetUrl.substring(0, targetUrl.lastIndexOf('/') + 1);
            const cookieParam = cookie ? `&cookie=${encodeURIComponent(decodeURIComponent(cookie))}` : '';

            const rewritten = text.replace(
                /(BaseURL>)([^<]+)(<\/BaseURL)/g,
                (match, open, segUrl, close) => {
                    const absolute = segUrl.startsWith('http')
                        ? segUrl
                        : base + segUrl;
                    const proxied = `/api/proxy?url=${encodeURIComponent(absolute)}${cookieParam}`;
                    return open + proxied + close;
                }
            );

            res.setHeader('Content-Type', 'application/dash+xml');
            res.status(200).send(rewritten);
            return;
        }

        // Binary passthrough for media segments (video/audio chunks)
        res.setHeader('Content-Type', contentType || 'application/octet-stream');
        if (upstream.headers.get('content-length')) {
            res.setHeader('Content-Length', upstream.headers.get('content-length'));
        }
        if (upstream.headers.get('content-range')) {
            res.setHeader('Content-Range', upstream.headers.get('content-range'));
            res.status(206);
        } else {
            res.status(200);
        }

        const buffer = Buffer.from(await upstream.arrayBuffer());
        res.send(buffer);
    } catch (err) {
        res.status(502).json({ error: 'Proxy fetch failed', detail: String(err) });
    }
}
