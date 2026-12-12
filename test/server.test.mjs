import { test } from "node:test";
import assert from "node:assert/strict";
import { createWorker } from "../dist/index.js";

const ENV = {
  GOOGLE_ADS_CLIENT_ID: "cid",
  GOOGLE_ADS_CLIENT_SECRET: "secret",
  GOOGLE_ADS_REFRESH_TOKEN: "refresh",
  GOOGLE_ADS_DEVELOPER_TOKEN: "dev",
  MCP_AUTH_TOKEN: "s3cret-token",
};

/** Fake Google: OAuth, listAccessibleCustomers, search and searchStream keyed by query text. */
function fakeGoogle(answer) {
  const seen = [];
  const fetch = async (url, init = {}) => {
    if (url.includes("oauth2.googleapis.com")) return Response.json({ access_token: "tok", expires_in: 3600 });
    const body = init.body ? JSON.parse(init.body) : undefined;
    seen.push({ url, query: body?.query, headers: init.headers });
    if (url.endsWith("customers:listAccessibleCustomers")) {
      return Response.json({ resourceNames: ["customers/1234567890", "customers/9876543210"] });
    }
    const out = answer(body.query, url);
    if (out instanceof Response) return out;
    if (url.endsWith(":searchStream")) {
      const text = JSON.stringify([{ results: out }]);
      const enc = new TextEncoder();
      return new Response(new ReadableStream({ start(c) { for (let i = 0; i < text.length; i += 9) c.enqueue(enc.encode(text.slice(i, i + 9))); c.close(); } }));
    }
    return Response.json({ results: out });
  };
  return { fetch, seen };
}

function mcp(worker, message, { token = ENV.MCP_AUTH_TOKEN, env = ENV } = {}) {
  return worker.fetch(
    new Request("https://example.workers.dev/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: typeof message === "string" ? message : JSON.stringify(message),
    }),
    env,
  );
}

const call = (name, args) => ({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });

test("GET / describes the server; GET /mcp is 405", async () => {
  const w = createWorker();
  const home = await w.fetch(new Request("https://x.dev/"), ENV);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /read-only Google Ads MCP server/);
  const get = await w.fetch(new Request("https://x.dev/mcp"), ENV);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
});

test("rejects missing or wrong bearer tokens, and refuses to run without MCP_AUTH_TOKEN", async () => {
  const w = createWorker({ fetch: fakeGoogle(() => []).fetch });
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  assert.equal((await mcp(w, ping, { token: null })).status, 401);
  assert.equal((await mcp(w, ping, { token: "wrong" })).status, 401);
  assert.equal((await mcp(w, ping, { token: "s3cret-tokenX" })).status, 401);
  assert.equal((await mcp(w, ping, { env: { ...ENV, MCP_AUTH_TOKEN: "" } })).status, 500);
  assert.equal((await mcp(w, ping)).status, 200);
});

test("initialize negotiates the protocol version", async () => {
  const w = createWorker();
  const known = await (await mcp(w, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })).json();
  assert.equal(known.result.protocolVersion, "2025-06-18");
  assert.equal(known.result.serverInfo.name, "google-ads-mcp");
  assert.deepEqual(known.result.capabilities, { tools: { listChanged: false } });
  const unknown = await (await mcp(w, { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } })).json();
  assert.equal(unknown.result.protocolVersion, "2025-11-25");
});

test("notifications get 202, unknown methods -32601, bad JSON a parse error, batches a list", async () => {
  const w = createWorker();
  assert.equal((await mcp(w, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  const unknown = await (await mcp(w, { jsonrpc: "2.0", id: 3, method: "resources/list" })).json();
  assert.equal(unknown.error.code, -32601);
  const bad = await mcp(w, "{not json");
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, -32700);
  const batch = await (await mcp(w, [{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/x" }, { jsonrpc: "2.0", id: 2, method: "ping" }])).json();
  assert.deepEqual(batch.map((r) => r.id), [1, 2]);
});

test("tools/list returns four read-only tools with input schemas", async () => {
  const w = createWorker();
  const res = await (await mcp(w, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json();
  const names = res.result.tools.map((t) => t.name);
  assert.deepEqual(names, ["list_accounts", "account_summary", "campaign_performance", "run_gaql"]);
  for (const t of res.result.tools) {
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(t.inputSchema.type, "object");
  }
});

test("list_accounts returns customer IDs", async () => {
  const w = createWorker({ fetch: fakeGoogle(() => []).fetch });
  const res = await (await mcp(w, call("list_accounts", {}))).json();
  assert.deepEqual(res.result.structuredContent, { customerIds: ["1234567890", "9876543210"], count: 2 });
});

test("account_summary adds up spend, orders the daily series and counts shared budgets once", async () => {
  const { fetch, seen } = fakeGoogle((q) => {
    if (q.includes("THIS_MONTH")) return [{ customer: { descriptiveName: "Acme", currencyCode: "INR" }, metrics: { costMicros: "1234560000" } }];
    if (q.includes("LAST_7_DAYS")) return [
      { segments: { date: "2026-12-11" }, metrics: { costMicros: "200000000" } },
      { segments: { date: "2026-12-10" }, metrics: { costMicros: "100500000" } },
    ];
    return [
      { campaignBudget: { id: "1", amountMicros: "50000000" } },
      { campaignBudget: { id: "1", amountMicros: "50000000" } },
      { campaignBudget: { id: "2", amountMicros: "25000000" } },
    ];
  });
  const w = createWorker({ fetch });
  const res = await (await mcp(w, call("account_summary", { customer_id: "123-456-7890" }))).json();
  assert.deepEqual(res.result.structuredContent, {
    customerId: "1234567890",
    name: "Acme",
    currency: "INR",
    spendThisMonth: 1234.56,
    spendLast7Days: 300.5,
    dailySpendLast7Days: [{ date: "2026-12-10", cost: 100.5 }, { date: "2026-12-11", cost: 200 }],
    dailyBudgetOfEnabledCampaigns: 75,
  });
  assert.ok(seen.every((s) => s.url.includes("/customers/1234567890/")));
  assert.equal(seen[0].headers["developer-token"], "dev");
});

test("campaign_performance aggregates per campaign and computes ratios", async () => {
  const { fetch, seen } = fakeGoogle(() => [
    { customer: { currencyCode: "USD" }, campaign: { id: "1", name: "Brand", status: "ENABLED", advertisingChannelType: "SEARCH" }, metrics: { costMicros: "50000000", clicks: "100", impressions: "1000", conversions: 5, conversionsValue: 250 } },
    { customer: { currencyCode: "USD" }, campaign: { id: "2", name: "Generic", status: "ENABLED", advertisingChannelType: "SEARCH" }, metrics: { costMicros: "200000000", clicks: "80", impressions: "4000", conversions: 0, conversionsValue: 0 } },
    { customer: { currencyCode: "USD" }, campaign: { id: "1", name: "Brand", status: "ENABLED", advertisingChannelType: "SEARCH" }, metrics: { costMicros: "50000000", clicks: "100", impressions: "1000", conversions: 5, conversionsValue: 250 } },
  ]);
  const w = createWorker({ fetch });
  const res = await (await mcp(w, call("campaign_performance", { customer_id: "1234567890", start_date: "2026-12-01", end_date: "2026-12-11" }))).json();
  const out = res.result.structuredContent;
  assert.equal(out.currency, "USD");
  assert.equal(out.dateFilter, "segments.date BETWEEN '2026-12-01' AND '2026-12-11'");
  assert.deepEqual(out.campaigns.map((c) => c.name), ["Generic", "Brand"]); // by cost
  const brand = out.campaigns[1];
  assert.deepEqual(
    { cost: brand.cost, clicks: brand.clicks, impressions: brand.impressions, conversions: brand.conversions, ctr: brand.ctr, cpc: brand.cpc, cpa: brand.cpa, roas: brand.roas },
    { cost: 100, clicks: 200, impressions: 2000, conversions: 10, ctr: 0.1, cpc: 0.5, cpa: 10, roas: 5 },
  );
  assert.equal(out.campaigns[0].cpa, null); // no conversions: no CPA, not Infinity
  assert.match(seen[0].query, /campaign\.status = 'ENABLED'/);
});

test("campaign_performance rejects bad dates and ranges without calling Google", async () => {
  const { fetch, seen } = fakeGoogle(() => []);
  const w = createWorker({ fetch });
  for (const args of [
    { customer_id: "1234567890", date_range: "ALL_TIME; DROP" },
    { customer_id: "1234567890", start_date: "2026-12-01" },
    { customer_id: "1234567890", start_date: "2026-12-11", end_date: "2026-12-01" },
    { customer_id: "12345" },
  ]) {
    const res = await (await mcp(w, call("campaign_performance", args))).json();
    assert.equal(res.result.isError, true, JSON.stringify(args));
  }
  assert.equal(seen.length, 0);
});

test("run_gaql streams rows, caps them at max_rows and only allows SELECT", async () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ adGroup: { id: String(i) } }));
  const { fetch } = fakeGoogle(() => rows);
  const w = createWorker({ fetch });
  const res = await (await mcp(w, call("run_gaql", { customer_id: "1234567890", query: "SELECT ad_group.id FROM ad_group", max_rows: 10 }))).json();
  assert.equal(res.result.structuredContent.rowCount, 10);
  assert.equal(res.result.structuredContent.truncated, true);
  const bad = await (await mcp(w, call("run_gaql", { customer_id: "1234567890", query: "  mutate something" }))).json();
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /Only GAQL SELECT/);
});

test("Google Ads API errors come back as readable tool errors", async () => {
  const failure = {
    error: {
      code: 400,
      message: "Request contains an invalid argument.",
      status: "INVALID_ARGUMENT",
      details: [{ "@type": "type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure", errors: [{ errorCode: { queryError: "UNRECOGNIZED_FIELD" }, message: "Unrecognized field in the query: 'campaign.bogus'." }], requestId: "r-1" }],
    },
  };
  const { fetch } = fakeGoogle(() => Response.json([failure], { status: 400 }));
  const w = createWorker({ fetch });
  const res = await (await mcp(w, call("run_gaql", { customer_id: "1234567890", query: "SELECT campaign.bogus FROM campaign" }))).json();
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /400 INVALID_ARGUMENT \[UNRECOGNIZED_FIELD\].*campaign\.bogus.*request r-1/);
});

test("unknown tool is an invalid-params error", async () => {
  const w = createWorker();
  const res = await (await mcp(w, call("delete_everything", {}))).json();
  assert.equal(res.error.code, -32602);
});

test("stdio transport answers line by line, skips notifications, and uses the same tools", async () => {
  const { Readable } = await import("node:stream");
  const { runStdio } = await import("../dist/stdio.js");
  const out = [];
  const { fetch } = fakeGoogle(() => [{ campaign: { id: "1" } }, { campaign: { id: "2" } }]);
  const lines = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    call("run_gaql", { customer_id: "1234567890", query: "SELECT campaign.id FROM campaign" }),
  ].map((m) => JSON.stringify(m) + "\n");
  await runStdio({ env: ENV, fetch, input: Readable.from(lines), write: (l) => out.push(JSON.parse(l)) });
  out.sort((a, b) => a.id - b.id);
  assert.deepEqual(out.map((r) => r.id), [1, 2, 7]);
  assert.equal(out[0].result.serverInfo.name, "google-ads-mcp");
  assert.equal(out[1].result.tools.length, 4);
  assert.equal(out[2].result.structuredContent.rowCount, 2);
});

test("the stdio entry point runs as a process", async () => {
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["dist/stdio.js"], { env: { ...ENV, PATH: process.env.PATH } });
  let buf = "";
  const first = new Promise((resolve) => child.stdout.on("data", (d) => { buf += d; if (buf.includes("\n")) resolve(JSON.parse(buf.split("\n")[0])); }));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
  const res = await first;
  child.stdin.end();
  child.kill();
  assert.equal(res.result.tools.length, 4);
});

test("works without a developer token (Google retired them in Sep 2026) and omits the header", async () => {
  const { GOOGLE_ADS_DEVELOPER_TOKEN, ...envNoToken } = ENV;
  const { fetch, seen } = fakeGoogle(() => []);
  const w = createWorker({ fetch });
  const res = await (await mcp(w, call("list_accounts", {}), { env: envNoToken })).json();
  assert.equal(res.result.structuredContent.count, 2);
  assert.ok(seen.every((s) => !s.headers || !("developer-token" in s.headers)));
});
