# MCP (Model Context Protocol) Setup

> **Status: experimental, not for production.** This page describes what is in this repository today. The [protocol support inventory](PROTOCOL-SUPPORT.md) lists the status of every protocol.

## What exists

ATP's MCP server is source code in `packages/protocol-integrations/src/mcp`, part of the private `@atp/protocol-integrations` package. It is not published to npm and has not been independently reviewed. `docker-compose.yml` starts it as the `protocol-integrations` service, with the MCP WebSocket on port 3007.

## Before you run it

- It has not been independently security reviewed. Do not rely on it for access decisions.
- It refuses every client until `ATP_INTEGRATIONS_JWT_SECRET` has a value in `.env`. Each client then needs a token, as [Who may change records](SERVICE-WRITE-ACCESS.md) explains.
- It does not encrypt MCP traffic. Keep it on your own machine. `docker-compose.yml` publishes ports 3006 and 3007 on every network interface; to limit them to your machine, change them to `127.0.0.1:3006:3006` and `127.0.0.1:3007:3007`.
- There is no standalone `atp-mcp-server.js`. Earlier versions of this page configured that file and the `ATP_TRUST_LEVEL`, `ATP_MIN_TRUST_SCORE` and `ATP_REQUIRE_QUANTUM_SAFE` variables. The file does not exist and no code reads those variables.

## Running it locally

Create `.env` first, as in [Getting Started](getting-started.md#docker-compose).

```bash
docker compose up -d protocol-integrations
docker compose ps protocol-integrations
docker compose logs protocol-integrations
```

The service's health check is `http://localhost:3006/health`.

## Enforcing ATP decisions on tool calls today

To have ATP decide an agent's actions before they run, use a guard rather than this server:

- **Claude Code:** `atp guard install claude-code` ([ATP CLI](../packages/cli/README.md))
- **Your own agent:** `atp guard hook agent --identity <file>`, as the [create-atp-agent](../packages/create-atp-agent/README.md) starter does
- **Hermes Agent:** [`atp-hermes-hook`](../packages/hermes-hook/README.md)

Each guard decides only the actions routed through it.

## Third-party MCP servers

ATP does not wrap, sign or audit other MCP servers, such as Context7. Configure those as their own documentation says.

## Advanced Configuration

The server does not read the setting below yet. Per-tool rate limits are defined in `packages/protocol-integrations/src/mcp/example-tools.ts`.

### Rate Limiting
```json
{
  "rateLimit": {
    "maxRequestsPerMinute": 60,
    "maxRequestsPerHour": 1000
  }
}
```

## Other frameworks

ATP has no released LangChain or AutoGPT adapter. See the
[protocol support inventory](PROTOCOL-SUPPORT.md) for the status of each framework and protocol.

## Support

- **Documentation**: [ATP MCP Docs](https://github.com/agent-trust-protocol/atp-core/tree/main/docs/mcp)
- **Context7**: [Context7 MCP](https://mcp.context7.com/)
- **Issues**: [GitHub Issues](https://github.com/agent-trust-protocol/core/issues)