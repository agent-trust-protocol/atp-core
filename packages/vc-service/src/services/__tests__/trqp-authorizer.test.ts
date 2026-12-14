/**
 * TRQP issuer authorization client: request shape per the ATP Trust
 * specification ("Authorization via TRQP"), and fail-closed handling of every
 * response other than an exact, authorized echo.
 */
import { createTrqpIssuerAuthorizer } from '../trqp-authorizer.js';

const ISSUER = 'did:atp:authority.example:trust:e1_x:pq1_y';
const AUTHORITY = 'did:example:ecosystem-governing-authority';
const echo = { entity_id: ISSUER, authority_id: AUTHORITY, action: 'issue', resource: 'AtpTrustCredential' };
const respond = (status: number, body: unknown) =>
  jest.fn(async () => ({ ok: status >= 200 && status < 300, status, json: async () => body })) as unknown as typeof fetch;
const make = (f: typeof fetch) => createTrqpIssuerAuthorizer({ endpoint: 'https://registry.example/trqp/', authorityId: AUTHORITY, fetch: f, headers: { Authorization: 'Bearer test' } });

describe('TRQP issuer authorizer', () => {
  it('sends the normative authorization query, evaluated as of the credential validFrom', async () => {
    const f = respond(200, { ...echo, authorized: true });
    expect(await make(f)(ISSUER, { validFrom: '2026-12-01T00:00:00Z' })).toBe(true);
    const [url, init] = (f as unknown as jest.Mock).mock.calls[0];
    expect(url).toBe('https://registry.example/trqp/authorization');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer test');
    expect(JSON.parse(init.body)).toEqual({ ...echo, context: { time: '2026-12-01T00:00:00Z' } });
  });

  it.each([
    ['authorized: false', 200, { ...echo, authorized: false }],
    ['authorized is the string "true"', 200, { ...echo, authorized: 'true' }],
    ['a different entity echoed', 200, { ...echo, entity_id: 'did:atp:someone-else', authorized: true }],
    ['a different authority echoed', 200, { ...echo, authority_id: 'did:example:other', authorized: true }],
    ['a different resource echoed', 200, { ...echo, resource: 'Other', authorized: true }],
    ['an RFC 7807 error', 422, { type: 'about:blank', title: 'Unsupported authority statement' }],
    ['a server error', 500, {}],
    ['a null body', 200, null],
  ])('fails closed on %s', async (_name, status, body) => {
    expect(await make(respond(status, body))(ISSUER, {})).toBe(false);
  });

  it('fails closed on a network failure or timeout', async () => {
    const f = jest.fn(async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    expect(await make(f)(ISSUER, {})).toBe(false);
  });

  it('requires an endpoint and an authority', () => {
    expect(() => createTrqpIssuerAuthorizer({ endpoint: '', authorityId: AUTHORITY })).toThrow();
    expect(() => createTrqpIssuerAuthorizer({ endpoint: 'https://r.example', authorityId: '' })).toThrow();
  });
});
