/**
 * Agent search: GET and QUERY /.well-known/search, origin first.
 *
 * @description The customer's own 200 non-HTML reply wins; NORG answers only on
 * a miss. NORG's API records the one visit, so nothing is reported from here.
 * The request and reply shapes follow content-craft's
 * workers/lib/agent-search.mjs; the differences are that this router
 * authenticates with its site credentials and holds no crawler token.
 */

import { classifyAgent } from "../../../core/agent.js";
import { binding, controlHeaders } from "../../../core/config.js";
import { edgeFetch, timeoutSignal } from "../../../core/http.js";
import { encodeDocument } from "../../../core/visit.js";

import { fetchOrigin } from "./origin.js";
import { clientIp, visitView } from "./request.js";

export const SEARCH_PATH = "/.well-known/search";
export const SEARCH_UPSTREAM_TIMEOUT_MS = 10_000;

const SEARCH_METHODS = new Set(["GET", "QUERY"]);

/**
 * Is this an agent search request?
 *
 * @param {string} method Request method.
 * @param {string} pathname Request pathname.
 * @returns {boolean} True for GET or QUERY on the search path.
 */
export function isSearchRequest(method, pathname) {
  return pathname === SEARCH_PATH && SEARCH_METHODS.has(method);
}

/**
 * The API URL for one search. The site is always the host the request arrived
 * on: a caller's own `host` parameter is dropped.
 *
 * @param {Object} env Install config.
 * @param {URL} url Request URL.
 * @returns {string} Upstream URL.
 */
function upstreamUrl(env, url) {
  const upstream = new URL(`${binding(env, "NORG_API_URL")}/api/v1/public/agent-search`);
  for (const [name, value] of url.searchParams) {
    if (name.toLowerCase() !== "host") upstream.searchParams.append(name, value);
  }
  upstream.searchParams.set("host", url.hostname);
  return upstream.toString();
}

/**
 * The visitor, as the API's visit record reads it.
 *
 * @param {Request} request Incoming request.
 * @param {Object} feed Authenticated feed.
 * @param {Object} options Factory options (client-IP trust).
 * @returns {string} X-Norg-Visit value.
 */
function visitDocument(request, feed, options) {
  const userAgent = request.headers.get("user-agent") || "";
  const { is_ai_bot, bot_name, company, purpose } = classifyAgent(userAgent, feed.patterns);
  const view = visitView(request).headers;
  return encodeDocument({
    is_ai_bot,
    bot_name,
    company,
    purpose,
    client_ip: clientIp(request, options) || null,
    ip_country: view.get("cloudfront-viewer-country"),
    ip_city: view.get("cloudfront-viewer-city"),
  });
}

/**
 * Fresh upstream headers: site credentials, the visitor, and the caller's
 * User-Agent and Content-Type. Cookies and Authorization never leave.
 *
 * @param {Request} request Incoming request.
 * @param {Object} env Install config.
 * @param {string} visit X-Norg-Visit value.
 * @returns {Headers} Upstream request headers.
 */
function upstreamHeaders(request, env, visit) {
  const headers = new Headers(controlHeaders(env));
  headers.delete("Content-Type");
  headers.set("X-Norg-Visit", visit);
  const userAgent = request.headers.get("user-agent");
  if (userAgent) headers.set("User-Agent", userAgent);
  const contentType = request.headers.get("content-type");
  if (request.method === "QUERY" && contentType) headers.set("Content-Type", contentType);
  return headers;
}

/**
 * Reply headers for every answer NORG gives: tagged and never cached.
 *
 * @param {?Headers} upstream API reply headers, or null when unreachable.
 * @returns {Headers} Reply headers.
 */
function replyHeaders(upstream) {
  const headers = new Headers({
    "X-Norg-Edge": "search",
    "Cache-Control": "private, no-store",
    "CDN-Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  for (const name of ["Content-Type", "Retry-After"]) {
    const value = upstream?.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

/**
 * Ask NORG's public agent search, keeping its status.
 *
 * @param {Object} env Install config.
 * @param {URL} url Request URL.
 * @param {Object} init Fetch init (method, headers, body).
 * @returns {Promise<Response>} The API's answer, or a 503 when unreachable.
 */
async function askNorg(env, url, init) {
  try {
    const upstream = await edgeFetch(env, upstreamUrl(env, url), {
      ...init,
      signal: timeoutSignal(SEARCH_UPSTREAM_TIMEOUT_MS),
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: replyHeaders(upstream.headers),
    });
  } catch (e) {
    console.error("norg edge agent search failed", e);
    const headers = replyHeaders(null);
    headers.set("Content-Type", "text/plain; charset=utf-8");
    return new Response("Search is unavailable", { status: 503, headers });
  }
}

/**
 * Serve an agent search origin-first.
 *
 * The body is read from a clone, so the application still receives it whenever
 * the answer is "serve the site".
 *
 * @param {Request} request Incoming request.
 * @param {Object} env Install config.
 * @param {URL} url Request URL.
 * @param {Object} feed Authenticated, entitled feed.
 * @param {Object} options Factory options.
 * @returns {Promise<?Response>} NORG's answer, or null to serve the site.
 */
export async function serveAgentSearch(request, env, url, feed, options) {
  if (feed.agentSearchEnabled === false) return null;
  const { method } = request;
  const body = method === "QUERY" ? await request.clone().arrayBuffer() : undefined;
  const origin = await fetchOrigin(request, undefined, { method, body });
  // An HTML 200 is a SPA catch-all, not a search answer.
  const contentType = origin?.headers.get("content-type") || "";
  if (origin?.status === 200 && !/text\/html/i.test(contentType)) return null;
  const headers = upstreamHeaders(request, env, visitDocument(request, feed, options));
  return askNorg(env, url, { method, headers, body });
}
