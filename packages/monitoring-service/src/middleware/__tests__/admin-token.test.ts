import type { Request, Response } from 'express';
import { requireAdminToken } from '../admin-token';

const TOKEN = 'monitoring-test-token-aaaaaaaaaaaaaaaaaaa';

function call(configured: string | undefined, authorization?: string) {
  const next = jest.fn();
  let status = 0;
  const res = { status: (s: number) => ((status = s), res), json: () => res } as unknown as Response;
  requireAdminToken(configured)({ header: () => authorization } as unknown as Request, res, next);
  return { status, passed: next.mock.calls.length === 1 };
}

describe('requireAdminToken (resolving alerts)', () => {
  it('attack: silence an alert without the token', () => {
    for (const header of [undefined, '', 'Bearer ', 'Bearer wrong', `Basic ${TOKEN}`, `Bearer ${TOKEN}x`]) {
      expect(call(TOKEN, header)).toEqual({ status: 401, passed: false });
    }
  });
  it('passes with the token', () => {
    expect(call(TOKEN, `Bearer ${TOKEN}`).passed).toBe(true);
  });
  it.each([undefined, ''])('is closed when no token is configured (%p)', (configured) => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(call(configured, 'Bearer ')).toEqual({ status: 503, passed: false });
    expect(call(configured, 'Bearer undefined')).toEqual({ status: 503, passed: false });
  });
});
