# google-ads-mcp

A **read-only Google Ads MCP server** that runs on **Cloudflare Workers**, or locally in Claude Desktop as a one-click bundle. Connect it to Claude, Cursor or any MCP client and ask questions like "which campaigns had the worst CPA last week?" against your own Google Ads accounts.

It's built on [`google-ads-edge`](https://github.com/ashray2002/google-ads-edge), a fetch-only Google Ads client, because the usual Node clients need gRPC and can't run on Workers.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ashray2002/google-ads-mcp)

## Tools

| Tool | What it does |
| --- | --- |
| `list_accounts` | Lists the customer IDs your credentials can access. |
| `account_summary` | Currency, spend this month, last 7 days of spend by day, and total daily budget of enabled campaigns. |
| `campaign_performance` | Cost, clicks, impressions, conversions and conversion value per campaign for a named range or custom dates, with CTR, CPC, CPA and ROAS worked out. |
| `run_gaql` | Any read-only GAQL `SELECT` query, streamed, capped at 1,000 rows. |

Everything is read-only. The server never calls `mutate`, and `run_gaql` refuses anything that isn't a `SELECT`.

## Install in Claude Desktop (one click, runs locally)

1. Download `google-ads-mcp-<version>.mcpb` from the [latest release](https://github.com/ashray2002/google-ads-mcp/releases/latest).
2. Open it with Claude Desktop (or drag it onto Settings → Extensions).
3. Fill in your OAuth client ID and secret and refresh token, plus your manager account ID if you use one. The developer token field is optional. Secrets are kept in your OS keychain.

The bundle runs the same server over stdio on your own machine, so there's no Worker to deploy and no `MCP_AUTH_TOKEN` to set. It's also listed in the [official MCP Registry](https://registry.modelcontextprotocol.io/) as `io.github.ashray2002/google-ads-mcp`.

To run it locally without the bundle: `npm install && npm run stdio`, with the `GOOGLE_ADS_*` variables below set in the environment.

## Deploy to Cloudflare (remote, shared by your team)

1. Click **Deploy to Cloudflare** above, or clone the repo and run `npx wrangler deploy`.
2. Set these secrets (`npx wrangler secret put NAME`, or in the Cloudflare dashboard under the Worker's Settings, then Variables and Secrets):

   | Secret | Value |
   | --- | --- |
   | `GOOGLE_ADS_CLIENT_ID` | OAuth client ID from your Google Cloud project |
   | `GOOGLE_ADS_CLIENT_SECRET` | OAuth client secret |
   | `GOOGLE_ADS_REFRESH_TOKEN` | Refresh token with the `https://www.googleapis.com/auth/adwords` scope |
   | `GOOGLE_ADS_DEVELOPER_TOKEN` | Optional. Google [retired developer tokens on 9 September 2026](https://developers.google.com/google-ads/api/docs/api-policy/access-levels); API access is now set per Google Cloud project. Set it only if your setup still uses one. |
   | `GOOGLE_ADS_LOGIN_CUSTOMER_ID` | Optional: manager (MCC) account ID to act through |
   | `MCP_AUTH_TOKEN` | A long random string you generate, e.g. `openssl rand -hex 32`. Clients must send it. |

3. Your server is at `https://google-ads-mcp.<your-subdomain>.workers.dev/mcp`.

The server refuses every request until `MCP_AUTH_TOKEN` is set.

## Connect a client

The server speaks MCP over Streamable HTTP and expects `Authorization: Bearer <MCP_AUTH_TOKEN>`.

**Claude Code**

```bash
claude mcp add --transport http google-ads https://google-ads-mcp.<your-subdomain>.workers.dev/mcp \
  --header "Authorization: Bearer <MCP_AUTH_TOKEN>"
```

**Clients that take a JSON config (via [`mcp-remote`](https://www.npmjs.com/package/mcp-remote))**

```json
{
  "mcpServers": {
    "google-ads": {
      "command": "npx",
      "args": ["mcp-remote", "https://google-ads-mcp.<your-subdomain>.workers.dev/mcp", "--header", "Authorization: Bearer ${MCP_AUTH_TOKEN}"],
      "env": { "MCP_AUTH_TOKEN": "<MCP_AUTH_TOKEN>" }
    }
  }
}
```

Clients that only support OAuth sign-in can't connect yet; OAuth support is on the roadmap.

## Security

- Anyone with `MCP_AUTH_TOKEN` can read every account your refresh token can see. Treat it like a password and rotate it with `wrangler secret put MCP_AUTH_TOKEN`.
- Use a refresh token from a Google user with read-only access to the accounts if you can.
- The token comparison is constant-time, and no credentials are logged.

## Develop

```bash
npm install
cp .dev.vars.example .dev.vars   # fill in your values
npm run dev                      # local server at http://localhost:8787/mcp
npm test                         # unit tests with mocked Google responses
node test/workerd-smoke.mjs      # runs the bundled Worker inside workerd
npm run bundle                   # builds the .mcpb bundle into build/
```

## Roadmap

- OAuth sign-in so web clients can connect without a static token
- Keyword, search term and ad group performance tools
- Optional, explicitly enabled write tools (pause a campaign, change a budget) behind a separate permission

## License

MIT
