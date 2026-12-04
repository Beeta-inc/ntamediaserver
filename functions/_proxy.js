/**
 * Cloudflare Pages Functions - Reverse Proxy
 * Discovers the live phone tunnel URL from endpoint.json on GitHub,
 * then forwards every request to it. No API keys needed by callers.
 */

const SYNC_FIRESTORE_URL = "https://firestore.googleapis.com/v1/projects/ntamedia-1f03d/databases/(default)/documents/serverSync/coordinator";
const GITHUB_ENDPOINT_URL = "https://raw.githubusercontent.com/Beeta-inc/ntamediaserver/main/endpoint.json";
const DEFAULT_FALLBACK_ORIGIN = "https://placeholder.trycloudflare.com";

let cachedOrigin = null;
let lastFetchTime = 0;
const CACHE_TTL_MS = 10000; // re-check every 10s

export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS, HEAD, PATCH",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Range, *",
  "Access-Control-Expose-Headers": "Accept-Ranges, Content-Range, Content-Length, Content-Type, *",
  "Access-Control-Max-Age": "86400"
};

export function setLiveOrigin(newOrigin) {
  if (newOrigin && newOrigin.startsWith("https://")) {
    cachedOrigin = newOrigin.replace(/\/+$/, "");
    lastFetchTime = Date.now();
  }
}

export async function getLiveOrigin(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedOrigin && (now - lastFetchTime < CACHE_TTL_MS)) {
    return cachedOrigin;
  }

  // 1. Check Secondary Firebase Firestore Coordinator (instant real-time phone registry, zero CDN delay)
  try {
    const fsRes = await fetch(SYNC_FIRESTORE_URL, {
      headers: { "Accept": "application/json", "Cache-Control": "no-cache" },
      cache: "no-store",
      signal: AbortSignal.timeout(4000)
    });
    if (fsRes.ok) {
      const fsData = await fsRes.json();
      const fields = fsData.fields || {};
      const masterId = fields.master_id && fields.master_id.stringValue ? fields.master_id.stringValue : "";
      if (masterId) {
        const peerField = `peer_url_${masterId}`;
        const peerUrl = fields[peerField] && fields[peerField].stringValue ? fields[peerField].stringValue : "";
        if (peerUrl && peerUrl.startsWith("https://")) {
          cachedOrigin = peerUrl.replace(/\/+$/, "");
          lastFetchTime = now;
          return cachedOrigin;
        }
      }
    }
  } catch (_) {}

  // 2. Check GitHub endpoint.json as reliable fallback
  try {
    const res = await fetch(`${GITHUB_ENDPOINT_URL}?_t=${now}`, {
      headers: { "Cache-Control": "no-cache, no-store" }
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.endpoint && data.endpoint.startsWith("https://")) {
        cachedOrigin = data.endpoint.replace(/\/+$/, "");
        lastFetchTime = now;
        return cachedOrigin;
      }
    }
  } catch (_) {}

  return cachedOrigin || DEFAULT_FALLBACK_ORIGIN;
}

export async function handleOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function handleRequest(context) {
  const { request } = context;

  if (request.method === "OPTIONS") return handleOptions();

  const url = new URL(request.url);

  // Directly serve /docs and /docs.html at Edge
  if (url.pathname === "/docs" || url.pathname === "/docs.html" || url.pathname === "/docs/") {
    if (context.env && context.env.ASSETS) {
      try {
        const assetRes = await context.env.ASSETS.fetch(new URL("/docs.html", url.origin));
        if (assetRes.ok) {
          const headers = new Headers(assetRes.headers);
          Object.entries(CORS_HEADERS).forEach(([k, v]) => headers.set(k, v));
          headers.set("Content-Type", "text/html; charset=utf-8");
          return new Response(assetRes.body, { status: 200, headers });
        }
      } catch (_) {}
    }
    try {
      const ghRes = await fetch("https://raw.githubusercontent.com/Beeta-inc/ntamediaserver/main/docs.html");
      if (ghRes.ok) {
        const html = await ghRes.text();
        return new Response(html, {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "public, max-age=60"
          }
        });
      }
    } catch (_) {}
  }

  let origin = await getLiveOrigin(false);
  let targetUrl = `${origin}${url.pathname}${url.search}`;

  let reqBody = undefined;
  if (!["GET", "HEAD"].includes(request.method)) {
    try { reqBody = await request.arrayBuffer(); } catch (_) { reqBody = request.body; }
  }

  const isStorageReq = url.pathname.startsWith("/v1/storage/objects/") || url.pathname.startsWith("/media/") || url.pathname.startsWith("/s/");
  const isSseStream = url.pathname.startsWith("/v1/hyperdata/stream") || url.pathname.startsWith("/hyperdata/stream") || url.pathname.startsWith("/v1/db/stream") || request.headers.get("Accept") === "text/event-stream";
  const maxAttempts = (isStorageReq || isSseStream) ? 1 : 2;
  const timeoutMs = isStorageReq ? 6000 : (isSseStream ? 300000 : 20000);

  let response = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

      const proxyHeaders = new Headers(request.headers);
      proxyHeaders.delete("cf-connecting-ip");
      proxyHeaders.delete("cf-ray");
      proxyHeaders.delete("cf-ipcountry");
      proxyHeaders.delete("cf-visitor");
      try { proxyHeaders.set("Host", new URL(targetUrl).host); } catch (_) {}
      if (isSseStream) {
        proxyHeaders.set("Accept-Encoding", "identity");
        proxyHeaders.set("Cache-Control", "no-cache");
      }

      response = await fetch(new Request(targetUrl, {
        method: request.method,
        headers: proxyHeaders,
        body: reqBody instanceof ArrayBuffer ? reqBody.slice(0) : reqBody,
        redirect: "follow",
        signal: controller.signal
      }));
      clearTimeout(timeoutId);

      if ([502, 503, 504, 530].includes(response.status) && attempt < maxAttempts) {
        cachedOrigin = null;
        await new Promise(r => setTimeout(r, attempt * 200));
        origin = await getLiveOrigin(true);
        targetUrl = `${origin}${url.pathname}${url.search}`;
        continue;
      }
      break;
    } catch (_) {
      if (attempt < maxAttempts) {
        cachedOrigin = null;
        await new Promise(r => setTimeout(r, attempt * 200));
        origin = await getLiveOrigin(true);
        targetUrl = `${origin}${url.pathname}${url.search}`;
      }
    }
  }

  // ⚡ Try Peer Node (Sovereign Phone Datacenter) if local server returned 404 or is reconnecting
  const hasHop = request.headers.get("X-Edge-Hop") || request.headers.get("X-Mesh-Hop");
  if (isStorageReq && !hasHop && (!response || [404, 502, 503, 504, 530].includes(response.status))) {
    try {
      const peerReqHeaders = new Headers(request.headers);
      peerReqHeaders.set("X-Edge-Hop", "1");
      const peerUrl = `https://phone-whisper-server.pages.dev${url.pathname}${url.search}`;
      const controller = new AbortController();
      const peerTimeoutId = setTimeout(() => controller.abort(), 4000);
      const peerRes = await fetch(new Request(peerUrl, {
        method: request.method,
        headers: peerReqHeaders,
        body: reqBody instanceof ArrayBuffer ? reqBody.slice(0) : reqBody,
        signal: controller.signal
      }));
      clearTimeout(peerTimeoutId);
      if (peerRes && [200, 206].includes(peerRes.status)) {
        const peerRespHeaders = new Headers(peerRes.headers);
        Object.entries(CORS_HEADERS).forEach(([k, v]) => peerRespHeaders.set(k, v));
        peerRespHeaders.set("Cache-Control", "public, max-age=2592000, s-maxage=2592000, immutable");
        peerRespHeaders.set("Accept-Ranges", "bytes");
        return new Response(request.method === "HEAD" ? null : peerRes.body, {
          status: peerRes.status,
          statusText: peerRes.statusText,
          headers: peerRespHeaders
        });
      }
    } catch (_) {}
  }

  if (isStorageReq && (!response || [404, 502, 503, 504, 530].includes(response.status))) {
    const rawFileName = decodeURIComponent(url.pathname.split("/").pop() || "");
    const ext = (rawFileName.split('.').pop() || '').toLowerCase();
    const STORAGE_MIME = {
      wav:'audio/wav',webm:'video/webm',mp3:'audio/mpeg',ogg:'audio/ogg',
      m4a:'audio/mp4',aac:'audio/aac',mp4:'video/mp4',mov:'video/quicktime',
      png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',
      gif:'image/gif',svg:'image/svg+xml',pdf:'application/pdf'
    };
    return new Response("Not Found", {
      status: 404,
      statusText: "Not Found",
      headers: {
        ...CORS_HEADERS,
        "Cache-Control": "public, max-age=15, s-maxage=15",
        "Content-Type": STORAGE_MIME[ext] || "application/octet-stream"
      }
    });
  }

  if (!response || [502, 503, 504, 530].includes(response.status)) {
    return new Response(JSON.stringify({ status: "reconnecting", retry_after_sec: 3 }), {
      status: 503,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json", "Retry-After": "3" }
    });
  }

  const respHeaders = new Headers(response.headers);
  Object.entries(CORS_HEADERS).forEach(([k, v]) => respHeaders.set(k, v));
  if (isSseStream) {
    respHeaders.set("Content-Type", "text/event-stream; charset=utf-8");
    respHeaders.set("Cache-Control", "no-cache, no-transform");
    respHeaders.set("Connection", "keep-alive");
    respHeaders.set("X-Accel-Buffering", "no");
  }

  return new Response(request.method === "HEAD" ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: respHeaders
  });
}
