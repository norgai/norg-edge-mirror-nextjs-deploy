/**
 * Agent search (0.4.0): GET and QUERY /.well-known/search, origin first.
 */

import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";

import { __test_setFeed } from "../../core/feed.js";
import { createNorgEdge } from "../src/index.js";
import {
  API_URL,
  CHROME_UA,
  FEED,
  GPTBOT_UA,
  OPTIONS,
  PUBLIC_HOST,
  SITE_KEY,
  VERIFIED_IP,
  json,
  vercelRequest,
} from "./helpers.mjs";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  __test_setFeed(null);
});

const reply = (body, type, status = 200) =>
  new Response(body, { status, headers: { "content-type": type } });

/** Stub the feed, the origin probe and the search API; record every call. */
function network({ origin, api, feed = FEED } = {}) {
  const net = { searches: [], origins: [], others: [] };
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.includes("/api/v1/edge/bot-patterns")) return json(feed);
    if (url.startsWith(`${API_URL}/api/v1/public/agent-search`)) {
      net.searches.push({ url: new URL(url), init });
      return api ? api() : reply("# hits", "text/markdown");
    }
    if (url.startsWith(`https://${PUBLIC_HOST}/`)) {
      net.origins.push(init);
      return origin ? origin() : reply("nope", "text/plain", 404);
    }
    net.others.push(url);
    return json({});
  };
  return net;
}

const search = (request = {}, options = OPTIONS) =>
  createNorgEdge(options)(
    vercelRequest({ path: "/.well-known/search?q=shoes&host=evil.example", ...request }),
  );

test("the customer's own 200 non-HTML reply wins", async () => {
  const net = network({ origin: () => reply("# mine", "text/markdown") });
  assert.equal(await search(), undefined);
  assert.equal(net.searches.length, 0);
});

for (const [name, origin] of [
  ["404", () => reply("no", "text/plain", 404)],
  ["500", () => reply("no", "text/plain", 500)],
  ["HTML catch-all", () => reply("<html></html>", "text/html")],
  ["unreachable origin", () => Promise.reject(new Error("down"))],
]) {
  test(`a miss (${name}) is answered by NORG`, async () => {
    const net = network({ origin });
    const response = await search();
    assert.equal(await response.text(), "# hits");
    assert.equal(response.headers.get("x-norg-edge"), "search");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const { url } = net.searches[0];
    assert.equal(url.searchParams.get("q"), "shoes");
    assert.deepEqual(url.searchParams.getAll("host"), [PUBLIC_HOST]);
  });
}

test("the upstream call identifies site and visitor, and nothing else is logged", async () => {
  const net = network();
  await search({ userAgent: GPTBOT_UA, headers: { cookie: "s=1", authorization: "x" } });
  const { headers } = net.searches[0].init;
  assert.equal(headers.get("x-norg-site-key"), SITE_KEY);
  assert.equal(headers.get("user-agent"), GPTBOT_UA);
  assert.equal(headers.get("cookie"), null);
  assert.equal(headers.get("authorization"), null);
  const visit = JSON.parse(Buffer.from(headers.get("x-norg-visit"), "base64url"));
  assert.equal(visit.is_ai_bot, true);
  assert.equal(visit.client_ip, VERIFIED_IP);
  assert.deepEqual(net.others, []);
});

test("a person in a browser gets the search too, whatever the paths scope", async () => {
  network();
  const response = await search({ userAgent: CHROME_UA }, { ...OPTIONS, paths: ["/help"] });
  assert.equal(response.headers.get("x-norg-edge"), "search");
});

test("QUERY forwards its body to the origin probe and to NORG", async () => {
  const net = network();
  const request = vercelRequest({
    path: "/.well-known/search",
    method: "QUERY",
    headers: { "content-type": "application/json" },
    body: '{"q":"shoes"}',
  });
  const response = await createNorgEdge(OPTIONS)(request);
  assert.equal(response.headers.get("x-norg-edge"), "search");
  const [probe] = net.origins;
  const { init } = net.searches[0];
  for (const call of [probe, init]) {
    assert.equal(call.method, "QUERY");
    assert.equal(new TextDecoder().decode(call.body), '{"q":"shoes"}');
  }
  assert.equal(init.headers.get("content-type"), "application/json");
  assert.equal(request.bodyUsed, false);
});

test("QUERY to any other path passes through with no call", async () => {
  const net = network();
  assert.equal(await search({ path: "/widgets/", method: "QUERY", body: "x" }), undefined);
  assert.equal(net.searches.length + net.origins.length + net.others.length, 0);
});

test("agent_search.enabled=false and record-only installs pass through", async () => {
  const off = network({ feed: { ...FEED, agent_search: { enabled: false } } });
  assert.equal(await search(), undefined);
  __test_setFeed(null);
  const capture = network({ feed: { ...FEED, capture_only: true } });
  assert.equal(await search(), undefined);
  for (const net of [off, capture]) assert.equal(net.searches.length + net.origins.length, 0);
});

test("the API's status is kept, and an unreachable API is a 503", async () => {
  network({ api: () => reply("slow down", "text/plain", 429) });
  assert.equal((await search()).status, 429);
  network({ api: () => Promise.reject(new Error("down")) });
  const response = await search();
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("x-norg-edge"), "search");
});
