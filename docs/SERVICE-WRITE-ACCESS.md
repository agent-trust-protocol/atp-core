# Who may change records in the ATP services

Reading and verifying stay open. Every route below changes a record, or speaks
for the operator, and needs a token. **Each one is closed (503) until its
setting has a value**, so a service that was upgraded without the new settings
refuses writes rather than accepting them from anyone.

| Service | Routes | Setting | Audience (`aud`) | Scope |
|---|---|---|---|---|
| identity-service | `POST`/`PUT /identity/:did/trust-level` | `ATP_IDENTITY_SERVICE_JWT_SECRET` | `atp:identity-service` | `identity:trust-level` |
| identity-service | `POST /identity/:did/rotate-keys` | same | same | `identity:rotate-keys` |
| vc-service | `POST /vc/issue` | `ATP_VC_LEGACY_JWT_SECRET` | `atp:vc-service` | `vc:issue` |
| vc-service | `POST /vc/revoke/:credentialId` | same | same | `vc:revoke` |
| vc-service | `POST /vc/schemas` | same | same | `vc:schemas` |
| rpc-gateway | `POST /broadcast` | `ATP_GATEWAY_SERVICE_JWT_SECRET` | `atp:rpc-gateway` | `gateway:broadcast` |
| MCP server | connecting | `ATP_INTEGRATIONS_JWT_SECRET` | `atp:mcp-server` | `mcp:connect` |
| quantum-safe MCP server | `POST /tools/register` | same | same | `mcp:register-tool` |
| A2A bridge | every `/a2a/*` route except health | same | `atp:a2a-bridge` | `a2a:use` |
| monitoring-service | resolving an alert | `ATP_MONITORING_ADMIN_TOKEN` | none: send the value itself | none |

`/vc/trust` keeps its own setting, `ATP_VC_SERVICE_JWT_SECRET`. Setting that one
does not open the three `/vc` routes above.

The standard MCP server's `POST /tools/register` keeps its own key,
`MCP_TOOLS_API_KEY`.

## Set the secrets

Give each service its own value of at least 32 characters:

```bash
openssl rand -hex 32
```

Do not reuse `JWT_SECRET`. permission-service signs the capability tokens it
gives to agents with it, so an agent's token would pass here.

## Make a token

```bash
ATP_SERVICE_TOKEN_SECRET="$ATP_IDENTITY_SERVICE_JWT_SECRET" \
  node scripts/mint-service-token.mjs \
  --audience atp:identity-service --subject ops@example \
  --scopes identity:trust-level --ttl-minutes 15
```

Send it as `Authorization: Bearer <token>`. It must carry `aud`, `sub`, `exp`
and the route's scope. Give each caller only the scopes it needs, and keep the
lifetime short: a token cannot be revoked before it expires, except by changing
the secret.

An MCP client also needs `--trust-level <level>`. The server takes the client's
DID from `sub` and its level from `trustLevel`. It no longer reads the
`x-atp-did` or `x-atp-trust-level` headers.

The connection closes when the token expires.

RPC calls through the gateway carry no service token, so `vc.issue`,
`vc.revoke` and `vc.schemas` are refused there. Call vc-service directly. The
gateway must never attach an operator's token for whoever is connected to it.

## Registering an identity

`POST /identity/register` stays open. It can add a record, and only the holder
of a key can change one thing on an existing record: its service endpoints.

- `publicKey`, when sent, must be a 32-byte Ed25519 key in hex. Anything else
  gets 400.
- Registering the same key again returns the stored record unchanged.
- `services` must be a list of `{id, type, serviceEndpoint}`, 20 at most.
- `services` together with your own `publicKey` also needs `servicesProof` and
  `servicesIssuedAt`. Without them, anyone who knew a public key could publish
  an endpoint for its owner. The signature covers the DID, the exact endpoints
  and the time. It is good for 5 minutes, and an older one can't bring an old
  list back.

  ```js
  const servicesIssuedAt = new Date().toISOString();
  const list = services.map(({ id, type, serviceEndpoint }) => [id, type, serviceEndpoint]);
  const message = JSON.stringify(['atp:register-services:v1', did, servicesIssuedAt, list]);
  // servicesProof: the hex Ed25519 signature of `message` by publicKey's private key
  ```

- An identity can't change its own trust level, whatever token it holds. The
  record keeps who made the last change (`lastTrustLevelUpdateBy`).
- The service rotates only keys that it made itself. An agent that registered
  its own public key gets 409.
- A DID fetched from an external resolver is always stored as `untrusted`.

## After upgrading: check the records you already have

Before this release anyone who could reach the service could write these
records, and the upgrade does not change what is stored. List every raised
trust level with no recorded author, and every published endpoint:

```sql
SELECT did, document->'metadata'->>'trustLevel' AS level, updated_at
FROM atp_identity.did_documents
WHERE coalesce(document->'metadata'->>'trustLevel', 'untrusted') <> 'untrusted'
  AND document->'metadata'->'additionalInfo'->>'lastTrustLevelUpdateBy' IS NULL;

SELECT did, document->'service' AS endpoints, updated_at
FROM atp_identity.did_documents
WHERE document->'service' IS NOT NULL AND document->'service' <> '[]'::jsonb
  AND document->'metadata'->'additionalInfo'->>'servicesIssuedAt' IS NULL;
```

Set each level again with an operator token, or lower it to `untrusted`. Remove
endpoints you can't confirm with their owner. Also review credentials and
schemas stored in vc-service, and rotate again any key that was rotated before.

## What this does not do

- A stolen secret or token works until it expires or the secret is changed.
- The trust level is a value that the operator sets in a database. It is not a
  signed credential, and a relying party should not treat it as proof.
- It does nothing about an agent that is authorized and then misled, for
  example by prompt injection.
- MFA verification has no attempt limit, and `GET /identity` lists every DID.
  Keep the services on a private network, behind the gateway.
