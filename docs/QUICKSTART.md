# ATP quick start

Use the [`atp-sdk` quick start](../packages/sdk/README.md#quickstart). It needs Node.js 20 or newer and no
hosted ATP service.

The earlier version loaded `atp-sdk` with `require()`, which the package does not support, and used
names it does not export, such as `ATPSecurityWrapper`, `atpMiddleware` and `AuditLogger`.

ATP has no LangChain adapter yet. See the [protocol support inventory](PROTOCOL-SUPPORT.md).
