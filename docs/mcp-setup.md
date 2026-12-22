# MCP (Model Context Protocol) Setup

> **Status: experimental, not for production.** This page describes what is in this repository today. The [protocol support inventory](PROTOCOL-SUPPORT.md) lists the status of every protocol.

## What exists

ATP's MCP server is source code in `packages/protocol-integrations/src/mcp`, part of the private `@atp/protocol-integrations` package. It is not published to npm and has not been independently reviewed. `docker-compose.yml` starts it as the `protocol-integrations` service, with the MCP WebSocket on port 3007.

## What it does not do yet

- **It does not verify who a client is.** The server reads the client's DID and trust level from the `x-atp-did`, `x-atp-trust-level`, `x-atp-auth-method` and `x-atp-session-id` headers and trusts them as sent (`extractAuthContext` in `server.ts`). Any client can claim any DID and any trust level.
- **It does not check signatures.** The message and tool signature checks in `quantum-safe-server.ts` are placeholders that accept every signature, and `docker-compose.yml` does not start that server.
- **It does not encrypt MCP traffic.** Put TLS in front of it if it runs anywhere but your own machine.
- **There is no standalone `atp-mcp-server.js`.** Earlier versions of this page configured that file and the `ATP_TRUST_LEVEL`, `ATP_MIN_TRUST_SCORE` and `ATP_REQUIRE_QUANTUM_SAFE` variables. The file does not exist and no code reads those variables.

Until client authentication is built, keep port 3007 on localhost and do not base access decisions on the trust level a client sends.

## Running it locally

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

The server does not read the setting below yet. Per-tool rate limits are defined in `packages/protocol-integrations/src/mcp/tools.ts`.

### Rate Limiting
```json
{
  "rateLimit": {
    "maxRequestsPerMinute": 60,
    "maxRequestsPerHour": 1000
  }
}
```

## Integration Examples

### With LangChain
```typescript
import { ATPSecurityWrapper } from 'atp-sdk/langchain';
import { ChatOpenAI } from 'langchain/chat_models/openai';

const model = new ChatOpenAI();
const secureModel = new ATPSecurityWrapper(model, {
  mcpEnabled: true,
  context7Enabled: true
});
```

### With AutoGPT
```python
from atp_sdk import ATPSecurityWrapper
from autogpt import AutoGPT

agent = AutoGPT()
secure_agent = ATPSecurityWrapper(agent, {
    "mcp_servers": ["context7"],
    "trust_level": "verified"
})
```

## Support

- **Documentation**: [ATP MCP Docs](https://github.com/agent-trust-protocol/atp-core/tree/main/docs/mcp)
- **Context7**: [Context7 MCP](https://mcp.context7.com/)
- **Issues**: [GitHub Issues](https://github.com/agent-trust-protocol/core/issues)