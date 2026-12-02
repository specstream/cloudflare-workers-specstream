/**
 * SpecStream at the edge: live web search, page extraction as Markdown, and drop-in Google Custom Search,
 * Bing Web Search v7, Tavily and Exa routes, from a Cloudflare Worker close to your users.
 *
 *   GET  /                    live check: the drop-in APIs SpecStream answers. No key, nothing charged.
 *   GET  /search?q=...        SpecStream Search API on the fast tier, $1 per 1,000 searches
 *   GET  /extract?url=...     main text of a page as Markdown, $0.80 per 1,000 pages
 *   POST /extract             {"urls": [...]} up to 20 pages
 *   GET  /customsearch/v1     Google Custom Search JSON API shape, unchanged
 *   GET  /v7.0/search         Bing Web Search API v7 shape, unchanged
 *   POST /tavily/search       Tavily shape, unchanged
 *   POST /exa/search          Exa shape, unchanged
 *
 * Keys. With no SPECSTREAM_API_KEY secret, the worker passes each caller's own key through exactly as that API
 * expects it (Authorization, key=, Ocp-Apim-Subscription-Key or x-api-key). With SPECSTREAM_API_KEY set, the worker
 * calls SpecStream with its own key, and only for callers that send the PROXY_TOKEN secret as x-proxy-token.
 */

export interface Env {
  SPECSTREAM_API_KEY?: string;
  PROXY_TOKEN?: string;
  SEARCH_CACHE_SECONDS?: string;
  /** SpecStream's API address; change it only to point at a test server. */
  SPECSTREAM_API_BASE?: string;
}

const DEFAULT_API = "https://api.specstream.ai";
const DROP_IN = new Set(["/customsearch/v1", "/v7.0/search", "/tavily/search", "/exa/search"]);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const API = (env.SPECSTREAM_API_BASE || DEFAULT_API).replace(/\/+$/, "");
    try {
      if (url.pathname === "/" && request.method === "GET") return await health(API);

      const owned = Boolean(env.SPECSTREAM_API_KEY);
      if (owned && !(env.PROXY_TOKEN && safeEqual(request.headers.get("x-proxy-token") ?? "", env.PROXY_TOKEN))) {
        return json({ error: "Send this worker's PROXY_TOKEN as the x-proxy-token header." }, 401);
      }

      if (url.pathname === "/search" && request.method === "GET") {
        const q = url.searchParams.get("q");
        if (!q) return json({ error: "Add ?q= with what to search for." }, 400);
        const target = new URL(`${API}/v1/web-search`);
        target.search = new URLSearchParams({ q, num: url.searchParams.get("num") ?? "10", speed: "fast" }).toString();
        const headers = keyHeaders(request, env);
        if (!headers) return noKey();
        return await cached(target, headers, owned ? Number(env.SEARCH_CACHE_SECONDS ?? "0") : 0, ctx);
      }

      if (url.pathname === "/extract") {
        let urls: string[] = [];
        if (request.method === "GET") urls = url.searchParams.getAll("url");
        else if (request.method === "POST") urls = ((await request.json().catch(() => ({}))) as { urls?: string[] }).urls ?? [];
        if (urls.length === 0) return json({ error: "Send ?url= or a JSON body {\"urls\": [...]}." }, 400);
        const headers = keyHeaders(request, env);
        if (!headers) return noKey();
        headers.set("content-type", "application/json");
        return relay(await fetch(`${API}/v1/extract`, {
          method: "POST",
          headers,
          body: JSON.stringify({ urls: urls.slice(0, 20), format: "markdown" }),
        }));
      }

      if (DROP_IN.has(url.pathname)) return await dropIn(request, url, env, API);

      return json({ error: "Not found. GET / lists the routes." }, 404);
    } catch (err) {
      return json({ error: `Upstream call failed: ${(err as Error).message}` }, 502);
    }
  },
} satisfies ExportedHandler<Env>;

async function health(API: string): Promise<Response> {
  const reply = await fetch(`${API}/v1/search-dialects`, { headers: { accept: "application/json" } });
  if (!reply.ok) return relay(reply);
  const body = (await reply.json()) as { data?: { dialects?: { id?: string; name?: string; replaces?: string }[] | null } };
  const dialects = body.data?.dialects ?? [];
  return json({
    ok: true,
    drop_in_apis: new Set(dialects.map((d) => d.name)).size,
    routes: dialects.length,
    on_this_worker: dialects.filter((d) => ["google", "bing", "tavily", "exa"].includes(d.id ?? "")).map((d) => ({ name: d.name, replaces: d.replaces })),
  });
}

/** Forwards a drop-in request unchanged, swapping in the worker's key when it holds one. */
async function dropIn(request: Request, url: URL, env: Env, API: string): Promise<Response> {
  const target = new URL(API + url.pathname + url.search);
  const headers = new Headers({ accept: "application/json" });
  const type = request.headers.get("content-type");
  if (type) headers.set("content-type", type);
  for (const name of ["authorization", "ocp-apim-subscription-key", "x-api-key"]) {
    const v = request.headers.get(name);
    if (v && !env.SPECSTREAM_API_KEY) headers.set(name, v);
  }
  if (env.SPECSTREAM_API_KEY) {
    const key = env.SPECSTREAM_API_KEY;
    if (url.pathname === "/customsearch/v1") target.searchParams.set("key", key);
    else if (url.pathname === "/v7.0/search") headers.set("ocp-apim-subscription-key", key);
    else if (url.pathname === "/exa/search") headers.set("x-api-key", key);
    else headers.set("authorization", `Bearer ${key}`);
  }
  const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
  return relay(await fetch(target.toString(), { method: request.method, headers, body }));
}

/** The key to send as Authorization: Bearer, from the worker's secret or the caller's own header. */
function keyHeaders(request: Request, env: Env): Headers | null {
  const auth = env.SPECSTREAM_API_KEY ? `Bearer ${env.SPECSTREAM_API_KEY}` : request.headers.get("authorization");
  if (!auth) return null;
  return new Headers({ accept: "application/json", authorization: auth });
}

async function cached(target: URL, headers: Headers, seconds: number, ctx: ExecutionContext): Promise<Response> {
  if (!(seconds > 0)) return relay(await fetch(target.toString(), { headers }));
  const cache = (caches as unknown as { default: Cache }).default;
  const cacheKey = new Request(target.toString(), { method: "GET" });
  const hit = await cache.match(cacheKey);
  if (hit) return new Response(hit.body, { status: hit.status, headers: withHeader(hit.headers, "x-edge-cache", "HIT") });
  const reply = relay(await fetch(target.toString(), { headers }));
  if (reply.ok) {
    const stored = new Response(reply.clone().body, { status: reply.status, headers: withHeader(reply.headers, "cache-control", `public, max-age=${seconds}`) });
    ctx.waitUntil(cache.put(cacheKey, stored));
  }
  return reply;
}

function relay(reply: Response): Response {
  const headers = new Headers({ "content-type": reply.headers.get("content-type") ?? "application/json" });
  return new Response(reply.body, { status: reply.status, headers });
}

function withHeader(h: Headers, name: string, value: string): Headers {
  const out = new Headers(h);
  out.set(name, value);
  return out;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function noKey(): Response {
  return json({ error: "Send your SpecStream key as Authorization: Bearer. Create one under Agents & API at https://specstream.ai/workspace" }, 401);
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
