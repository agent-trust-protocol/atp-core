import { execFileSync } from 'child_process';
import fs from 'fs';
import https from 'https';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { MTLSService, type ClientCertificate, type MTLSConfig } from '../services/mtls.js';

// Real TLS handshakes against certificates made with openssl for this run.
// Nothing here is mocked: the gateway's own server and its own certificate
// extraction decide every outcome.

let dir: string;
const file = (name: string) => path.join(dir, name);
const pem = (name: string) => fs.readFileSync(file(name), 'utf8');

function openssl(args: string[]) {
  execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atp-mtls-'));
  // Trusted CA and a server certificate it signs.
  openssl(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '1', '-subj', '/CN=atp-test-ca']);
  for (const name of ['server', 'client']) {
    openssl(['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
      '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name === 'server' ? 'localhost' : 'atp-client'}`]);
    fs.writeFileSync(file(`${name}.ext`), name === 'server'
      ? 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n'
      : 'extendedKeyUsage=clientAuth\n');
    openssl(['x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key',
      '-CAcreateserial', '-out', `${name}.crt`, '-days', '1', '-extfile', `${name}.ext`]);
  }
  // A client certificate that chains to nothing the gateway trusts.
  openssl(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-keyout', 'rogue.key', '-out', 'rogue.crt', '-days', '1', '-subj', '/CN=rogue-client']);
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function config(rejectUnauthorized: boolean): MTLSConfig {
  return { ca: [pem('ca.crt')], cert: pem('server.crt'), key: pem('server.key'), requestCert: true, rejectUnauthorized };
}

interface Outcome {
  extracted: ClientCertificate | null | 'no-request';
  error?: string;
}

async function connect(
  service: MTLSService,
  client: { cert: string; key: string },
  maxVersion?: 'TLSv1.2' | 'TLSv1.3',
): Promise<Outcome> {
  let extracted: ClientCertificate | null | 'no-request' = 'no-request';
  const server = service.createHTTPSServer((req: import('http').IncomingMessage, res: import('http').ServerResponse) => {
    extracted = service.extractClientCertificate(req);
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await new Promise<void>((resolve, reject) => {
      const req = https.request({
        host: '127.0.0.1', port, path: '/', method: 'GET', agent: false,
        ca: pem('ca.crt'), servername: 'localhost', cert: client.cert, key: client.key, maxVersion,
      }, (res) => { res.resume(); res.on('end', resolve); });
      req.on('error', reject);
      req.end();
    });
    return { extracted };
  } catch (error) {
    return { extracted, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('rpc-gateway mTLS fails closed', () => {
  it('MTLS-01: a config file that omits rejectUnauthorized verifies client certificates', () => {
    fs.writeFileSync(file('tls.json'), JSON.stringify({
      ca: [file('ca.crt')], cert: file('server.crt'), key: file('server.key'),
    }));
    const loaded = MTLSService.loadTLSConfig(file('tls.json'));
    expect(loaded.rejectUnauthorized).toBe(true);
    expect(loaded.requestCert).toBe(true);
  });

  it('MTLS-02: a CA-signed client certificate is extracted (positive control)', async () => {
    const outcome = await connect(new MTLSService(config(false)), { cert: pem('client.crt'), key: pem('client.key') });
    expect(outcome.error).toBeUndefined();
    expect(outcome.extracted).not.toBeNull();
    expect(outcome.extracted).not.toBe('no-request');
    expect((outcome.extracted as ClientCertificate).subject.CN).toBe('atp-client');
  });

  it('MTLS-03: with rejectUnauthorized false, an untrusted certificate yields no identity', async () => {
    const outcome = await connect(new MTLSService(config(false)), { cert: pem('rogue.crt'), key: pem('rogue.key') });
    expect(outcome.error).toBeUndefined();
    expect(outcome.extracted).toBeNull();
  });

  it('MTLS-04: with rejectUnauthorized true, an untrusted certificate is refused at the handshake', async () => {
    const outcome = await connect(new MTLSService(config(true)), { cert: pem('rogue.crt'), key: pem('rogue.key') });
    expect(outcome.error).toBeDefined();
    expect(outcome.extracted).toBe('no-request');
  });

  it('MTLS-05: a TLS 1.2-only client cannot connect, so renegotiation is unavailable', async () => {
    const outcome = await connect(new MTLSService(config(true)), { cert: pem('client.crt'), key: pem('client.key') }, 'TLSv1.2');
    expect(outcome.error).toBeDefined();
    expect(outcome.extracted).toBe('no-request');
  });
});
