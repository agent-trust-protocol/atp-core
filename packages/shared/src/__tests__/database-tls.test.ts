/**
 * Database TLS: the server certificate is verified unless an operator opts
 * out explicitly, and a mistyped setting never changes that silently.
 */
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveDatabaseTls, resetDatabaseTlsWarningForTests } from '../database/tls.js';

const PEM = '-----BEGIN CERTIFICATE-----\nMIIBsynthetic\n-----END CERTIFICATE-----\n';

describe('resolveDatabaseTls', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    resetDatabaseTlsWarningForTests();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it('returns false when TLS is off, whatever the environment says', () => {
    expect(resolveDatabaseTls(false, { ATP_DB_TLS_VERIFY: 'false' })).toBe(false);
    expect(resolveDatabaseTls(undefined, {})).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('verifies the server certificate by default', () => {
    expect(resolveDatabaseTls(true, {})).toEqual({ rejectUnauthorized: true });
    expect(resolveDatabaseTls(true, { ATP_DB_TLS_VERIFY: 'true' })).toEqual({ rejectUnauthorized: true });
    expect(warn).not.toHaveBeenCalled();
  });

  it('skips verification only on an explicit "false", and warns once', () => {
    expect(resolveDatabaseTls(true, { ATP_DB_TLS_VERIFY: 'false' })).toEqual({ rejectUnauthorized: false });
    resolveDatabaseTls(true, { ATP_DB_TLS_VERIFY: 'false' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('NOT verified');
  });

  it.each(['0', 'no', 'False', 'FALSE', 'off', '', ' false'])('refuses the ambiguous value %p instead of guessing', (value) => {
    expect(() => resolveDatabaseTls(true, { ATP_DB_TLS_VERIFY: value })).toThrow(/must be "true" or "false"/);
  });

  it('loads a CA file and still verifies', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'atp-tls-')), 'ca.crt');
    writeFileSync(file, PEM);
    expect(resolveDatabaseTls(true, { ATP_DB_TLS_CA_FILE: file })).toEqual({ rejectUnauthorized: true, ca: PEM });
  });

  it('throws when the CA file is missing or is not a certificate', () => {
    expect(() => resolveDatabaseTls(true, { ATP_DB_TLS_CA_FILE: '/nonexistent/ca.crt' })).toThrow(/could not be read/);
    const file = join(mkdtempSync(join(tmpdir(), 'atp-tls-')), 'not-a-cert.txt');
    writeFileSync(file, 'hello');
    expect(() => resolveDatabaseTls(true, { ATP_DB_TLS_CA_FILE: file })).toThrow(/PEM certificate/);
  });

  it('treats an empty CA setting as unset', () => {
    expect(resolveDatabaseTls(true, { ATP_DB_TLS_CA_FILE: '' })).toEqual({ rejectUnauthorized: true });
  });
});
