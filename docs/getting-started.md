# Getting Started with Agent Trust Protocol

**Start here:** the quickest way to try ATP is the starter, which creates an agent project on the SDK. From starter 1.8.0, the agent saves its own `did:atp` and asks ATP before each action:

```bash
npm install -g @atpdeveloper/atp-cli &&
npx create-atp-agent my-agent --no-dashboard &&
cd my-agent && npm install && npm start
```

The first line installs the ATP CLI (0.5.0 or newer), which makes the decisions. Without it the agent prints `ATP unguarded` and runs nothing. Without `--no-dashboard`, the starter opens a local configuration page and waits, so the next line never runs.

See the [create-atp-agent README](../packages/create-atp-agent/README.md) and the [SDK quickstart](../packages/sdk/README.md#quickstart).

The rest of this page covers the older service stack: identity, credential and permission services behind an RPC gateway.

## Prerequisites

- Node.js 20+
- Docker with Compose v2
- Git

## Installation

### Docker Compose

Docker Compose is the documented way to run the service stack:

```bash
# Clone the repository
git clone https://github.com/agent-trust-protocol/atp-core.git
cd atp-core

# Create .env, then fill in the five values marked REQUIRED.
# `openssl rand -hex 32` makes a suitable value for each of them.
cp .env.docker.example .env

# Start the ATP services (Postgres starts with them)
docker compose up -d identity-service vc-service permission-service \
  audit-logger monitoring-service protocol-integrations rpc-gateway

# Check that services are healthy
docker compose ps
```

You should see these services running:
- `identity-service` on port 3001
- `vc-service` on port 3002
- `permission-service` on port 3003
- `audit-logger` on port 3005
- `protocol-integrations` on ports 3006 (HTTP) and 3007 (MCP WebSocket)
- `monitoring-service` on port 3010
- `rpc-gateway` on ports 3000 (HTTP) and 8081 (WebSocket)

Compose publishes these ports, and Postgres on 5432, on every network interface of your machine. Use a machine or network you trust, or put `127.0.0.1:` in front of each published port in `docker-compose.yml`. The file is for local development (`NODE_ENV=development`), not for production.

## Verify Installation

Test that ATP is working correctly:

```bash
# Health check
curl http://localhost:3000/health

# Should return:
# {"status":"healthy","service":"rpc-gateway","services":{...}}

# Register a test DID
curl -X POST http://localhost:3001/identity/register

# Should return a new DID and private key
```

> **Key custody:** with no `publicKey` in the request body, the identity service generates the key pair itself, stores an encrypted copy of the private key, and returns it. Anyone who can read that response, or the stored copy together with the service's encryption key, has the private key. Use this only for local testing. To keep the private key off the service, generate the key pair yourself and send only the public key, as `{"publicKey": "..."}`. The service then stores no private key.

## Your First Agent

This sample registers an agent with the service stack and connects to the gateway. It has not been tested against the current services; to start from code that is, use the starter at the top of this page.

### 1. Create Agent Project

```bash
mkdir my-first-agent
cd my-first-agent
npm init -y
npm install ws @noble/ed25519
```

### 2. Create Agent Code

Create `agent.js`:

```javascript
const WebSocket = require('ws');
const ed25519 = require('@noble/ed25519');

class MyAgent {
  constructor() {
    this.did = null;
    this.privateKey = null;
    this.ws = null;
  }

  async start() {
    // 1. Register identity
    await this.registerIdentity();
    
    // 2. Connect to ATP Gateway
    await this.connect();
    
    // 3. Authenticate
    await this.authenticate();
    
    console.log('🎉 Agent is ready!');
  }

  async registerIdentity() {
    const response = await fetch('http://localhost:3001/identity/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    
    const result = await response.json();
    this.did = result.data.did;
    this.privateKey = result.data.privateKey;
    
    console.log(`🆔 Registered DID: ${this.did}`);
  }

  async connect() {
    return new Promise((resolve) => {
      this.ws = new WebSocket('ws://localhost:8081/rpc');
      
      this.ws.on('open', () => {
        console.log('🔌 Connected to ATP Gateway');
        resolve();
      });
      
      this.ws.on('message', (data) => {
        const message = JSON.parse(data.toString());
        console.log('📨 Received:', message);
      });
    });
  }

  async authenticate() {
    const timestamp = Date.now();
    const challenge = `${this.did}:${timestamp}`;
    
    // Sign the challenge
    const messageBytes = Buffer.from(challenge, 'utf8');
    const privateKeyBytes = Buffer.from(this.privateKey, 'hex');
    const signature = await ed25519.sign(messageBytes, privateKeyBytes);
    const proof = Buffer.from(signature).toString('hex');

    // Send auth message
    this.ws.send(JSON.stringify({
      type: 'auth',
      payload: { did: this.did, proof, timestamp }
    }));
  }

  async invoke(method, params) {
    const request = {
      type: 'rpc',
      payload: {
        jsonrpc: '2.0',
        method,
        params,
        id: Math.random().toString(36)
      }
    };
    
    this.ws.send(JSON.stringify(request));
  }
}

// Start the agent
new MyAgent().start().catch(console.error);
```

### 3. Run Your Agent

```bash
node agent.js

# Output:
# 🆔 Registered DID: did:atp:…
# 🔌 Connected to ATP Gateway  
# 📨 Received: {"type":"notification","payload":{"event":"connected"}}
# 📨 Received: {"type":"notification","payload":{"event":"authenticated","success":true}}
# 🎉 Agent is ready!
```

Congratulations! You've created your first ATP agent.

## Example Use Cases

### 1. Weather Data Provider

Create an agent that provides weather data with verifiable credentials. In this older service API, `vc.issue` takes the issuer's private key in the request, so the credential service sees it. Run it only against services you control, for local testing.

> **The gateway refuses these two calls.** `vc.schemas` and `vc.issue` now need a service token, and calls through the gateway carry none. Call vc-service directly with a token, as [Who may change records](SERVICE-WRITE-ACCESS.md) explains. The code below shows only the data that each call takes.

```javascript
// Register a weather data schema
await agent.invoke('vc.schemas', {
  id: 'weather-v1',
  name: 'WeatherData',
  properties: {
    city: { type: 'string', required: true },
    temperature: { type: 'number' },
    timestamp: { type: 'string' }
  }
});

// Issue weather credential
await agent.invoke('vc.issue', {
  schemaId: 'weather-v1', 
  subject: 'did:key:consumer-did',
  claims: {
    city: 'London',
    temperature: 18,
    timestamp: new Date().toISOString()
  },
  issuerDid: agent.did,
  issuerPrivateKey: agent.privateKey
});
```

### 2. Permission-Based Data Sharing

Grant temporary access to resources:

```javascript
// Grant read permission for 1 hour
await agent.invoke('permission.grant', {
  grantor: agent.did,
  grantee: 'did:key:consumer-did',
  scopes: ['read'],
  resource: 'weather:london',
  expiresAt: Date.now() + (60 * 60 * 1000) // 1 hour
});

// Check permission before sharing data
const permCheck = await agent.invoke('permission.check', {
  subject: 'did:key:consumer-did',
  action: 'read', 
  resource: 'weather:london'
});

if (permCheck.result.data.allowed) {
  // Share the data
}
```

## Enforcing decisions at a tool boundary

The OpenClaw adapter (`@atpdevelopment/openclaw-atp`) is deprecated. To enforce ATP profile decisions around real agent tool calls, start from [`examples/hermes-hook`](../examples/hermes-hook) (a fail-closed Hermes pre-tool hook) or [`examples/action-boundary`](../examples/action-boundary).

## Running Examples

Two maintained examples run locally without a model API key:

```bash
# Allow, approval-required and deny decisions at a tool boundary
cd examples/action-boundary && npm ci && npm start

# The same profile evaluator behind Hermes Agent's pre_tool_call hook
cd ../hermes-hook && npm ci && npm run demo
```

For your own Hermes profile, install the configurable [`atp-hermes-hook`](../packages/hermes-hook/README.md) package. Older service-client examples are archived in [`archive/examples-legacy`](../archive/examples-legacy/README.md).

## Next Steps

- **Explore the API**: Read the [API Reference](api/README.md)
- **Enforce at a tool boundary**: See [`examples/hermes-hook`](../examples/hermes-hook)
- **Build Multi-Agent Workflows**: See [Integration Guide](integration.md)
- **Understand Security**: Review [Security Model](security.md)
- **Deploy to Production**: Check [Deployment Guide](deployment.md)
- **Join the Community**: [Discord](https://discord.gg/atp-dev) | [GitHub](https://github.com/agent-trust-protocol/atp-core)

## Troubleshooting

### Services won't start

```bash
# Check if ports are in use
lsof -i :3000-3010,5432,8081

# View service logs
docker compose logs identity-service
```

### Connection refused

```bash
# Verify services are running
curl http://localhost:3000/health

# Check network connectivity
docker network ls
docker network inspect atp-network
```

### Authentication fails

- Ensure your DID is properly registered
- Check that the timestamp is within 5 minutes
- Verify signature generation code

### Need Help?

- 📖 [Documentation](https://github.com/agent-trust-protocol/atp-core/tree/main/docs)
- 💬 [Discord Community](https://discord.gg/atp-dev)  
- 🐛 [Report Issues](https://github.com/agent-trust-protocol/atp/issues)
- 📧 [Email Support](mailto:support@atp.dev)