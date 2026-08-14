/* ═══════════════════════════════════════════════════════════════════════════
   api-proxy-worker.js — a read-only relay for the Open-Meteo APIs.

   WHY THIS EXISTS
   Some kiosk browsers silently swallow requests to certain hosts. The symptom
   is a fetch that rejects with a bare "TypeError: Failed to fetch" in a few
   hundred milliseconds, with no HTTP status and no error page, while the very
   same URL loads fine in Chrome and in other browsers on the same tablet, over
   the same Wi-Fi and the same WebView build. Nothing in the page can work
   around that, because the request never reaches the network.

   Routing the calls through a Cloudflare Worker changes the hostname the
   tablet connects to, which is enough to sidestep it: requests to
   *.workers.dev succeed on hardware where the API's own hosts don't.

   This is deliberately a SEPARATE Worker from the calendar token proxy. That
   one holds your Google client secret; this one holds nothing and needs no
   variables, so there's no reason to give the two the same blast radius.

   DEPLOY (same steps as the token proxy, ~2 minutes, no CLI):
     1. dash.cloudflare.com → Workers & Pages → Create → Create Worker →
        name it something like "dash-api-proxy" → Deploy.
     2. Edit code → select all → paste this file → Save and deploy.
     3. Optional but recommended: Settings → Variables and Secrets → add
        ALLOWED_ORIGIN = https://<you>.github.io  (plain text is fine — it's
        not a secret). Without it the proxy answers any origin.
     4. Copy the Worker's URL and paste it into CONFIG.apiProxyUrl in
        dashboard.html — no trailing slash.

   SAFETY
   Only the three Open-Meteo hosts below are reachable through it, only over
   GET, and only the query string is forwarded — no headers, no cookies, no
   request body. It cannot be repurposed as an open proxy, which is the thing
   that gets a Worker suspended.
   ═══════════════════════════════════════════════════════════════════════════ */

const ALLOWED_HOSTS = new Set([
  "api.open-meteo.com",
  "air-quality-api.open-meteo.com",
  "geocoding-api.open-meteo.com",
]);

/* Open-Meteo updates on roughly a 15-minute cadence, and the dashboard already
   refreshes on its own timer. Letting Cloudflare's edge hold a copy briefly
   means several tablets asking at once cost the upstream API one request. */
const EDGE_CACHE_SECONDS = 300;

function corsHeaders(request, env) {
  const allowed = env.ALLOWED_ORIGIN || "*";
  const origin = request.headers.get("Origin");
  return {
    // Echo the caller's origin when it matches, so the header stays correct
    // for credentialed requests; fall back to the configured value otherwise.
    "Access-Control-Allow-Origin":
      allowed === "*" ? "*" : origin === allowed ? origin : allowed,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function fail(status, message, request, env) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(request, env),
    },
  });
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method !== "GET") {
      return fail(405, "only GET is supported", request, env);
    }

    const { pathname, searchParams } = new URL(request.url);

    // A plain hit on the root is the quickest way to check the Worker is live
    // from the tablet itself — it needs no parameters and returns something
    // human-readable in a browser tab.
    if (pathname === "/" || pathname === "") {
      return new Response(
        JSON.stringify({
          ok: true,
          proxies: [...ALLOWED_HOSTS],
          usage: "/proxy?url=<url-encoded absolute https URL>",
        }),
        {
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            ...cors,
          },
        },
      );
    }

    if (pathname !== "/proxy") {
      return fail(404, "unknown route", request, env);
    }

    const raw = searchParams.get("url");
    if (!raw) return fail(400, "missing ?url=", request, env);

    let target;
    try {
      target = new URL(raw);
    } catch {
      return fail(400, "?url= is not a valid URL", request, env);
    }

    if (target.protocol !== "https:") {
      return fail(400, "only https targets are allowed", request, env);
    }
    if (!ALLOWED_HOSTS.has(target.hostname)) {
      return fail(403, `host not allowed: ${target.hostname}`, request, env);
    }

    let upstream;
    try {
      upstream = await fetch(target.toString(), {
        method: "GET",
        // Strip everything the caller sent. Open-Meteo needs no auth, and
        // forwarding headers is how a relay accidentally leaks cookies.
        headers: { Accept: "application/json" },
        cf: { cacheEverything: true, cacheTtl: EDGE_CACHE_SECONDS },
      });
    } catch (err) {
      return fail(502, `upstream unreachable: ${err.message}`, request, env);
    }

    // Pass the upstream status through unchanged: a 400 from Open-Meteo about
    // a bad parameter is far more useful to the page than a generic proxy
    // error, and the dashboard already surfaces the body text on failure.
    const body = await upstream.text();
    return new Response(body, {
      status: upstream.status,
      headers: {
        "Content-Type":
          upstream.headers.get("Content-Type") ||
          "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${EDGE_CACHE_SECONDS}`,
        ...cors,
      },
    });
  },
};
