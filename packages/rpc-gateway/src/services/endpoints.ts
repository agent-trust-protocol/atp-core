/** Where the gateway finds the other ATP services. Defaults suit one machine; containers set the variables. */
const url = (name: string, fallback: string): string => (process.env[name] ?? fallback).replace(/\/+$/, '');

export const IDENTITY_URL = url('ATP_IDENTITY_URL', 'http://localhost:3001');
export const CREDENTIALS_URL = url('ATP_CREDENTIALS_URL', 'http://localhost:3002');
export const PERMISSIONS_URL = url('ATP_PERMISSIONS_URL', 'http://localhost:3003');
export const AUDIT_URL = url('ATP_AUDIT_URL', 'http://localhost:3005');
