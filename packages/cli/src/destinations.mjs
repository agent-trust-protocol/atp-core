// Where a network tool may send without a person being asked.
//
// The profiles say external traffic needs approval, but the shared evaluator
// only sees the category "network", never the address. This module adds the
// address: a listed destination proceeds as before, and any other one gets the
// answer the profile already promises. It can only make a decision stricter.
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Tools ATP knows: the argument that holds the address, or the one place the tool can reach. */
const KNOWN = Object.freeze({
  WebFetch: Object.freeze({ args: Object.freeze(['url']) }),
  // Claude Code sends every search to its own search provider; the query cannot choose another host.
  WebSearch: Object.freeze({ fixed: true }),
});

/** "host", "host:port" or "*.host" (subdomains only, and never a bare top-level name). */
function isHostRule(rule) {
  const match = /^(\*\.)?([^:]+)(?::(\d{1,5}))?$/.exec(rule);
  if (!match || !HOST.test(match[2]) || (match[1] && !match[2].includes('.'))) return false;
  return match[3] === undefined || (Number(match[3]) > 0 && Number(match[3]) < 65536 && match[3] !== '443');
}

/** Problem with a settings `destinations` value, or null. */
export function destinationsProblem(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'destinations must be an object';
  for (const [tool, entry] of Object.entries(value)) {
    const list = (items) => Array.isArray(items) && items.length > 0 && items.every((item) => typeof item === 'string' && item !== '');
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return `destinations.${tool} must be an object`;
    const unknown = Object.keys(entry).find((key) => key !== 'hosts' && key !== 'args');
    if (unknown) return `destinations.${tool}: unknown key ${unknown}`;
    if (!list(entry.hosts)) return `destinations.${tool}.hosts must list at least one host`;
    const bad = entry.hosts.find((rule) => !isHostRule(rule));
    if (bad !== undefined) return `destinations.${tool}.hosts: "${bad}" is not a host, host:port or *.host`;
    if (entry.args !== undefined && !list(entry.args)) return `destinations.${tool}.args must name the arguments that hold an address`;
    if (entry.args === undefined && !Object.hasOwn(KNOWN, tool)) return `destinations.${tool}.args must name the arguments that hold an address`;
  }
  return null;
}

/**
 * The host (and any port) a plain https address names, or null. The tool parses
 * the address again, so anything two parsers could read differently
 * (credentials, backslashes, control characters, unusual host spellings) is null.
 */
function hostOf(value) {
  const match = /^https:\/\/([A-Za-z0-9.-]+)(?::(\d{1,5}))?(?:[/?#][\x21-\x5b\x5d-\x7e]*)?$/i.exec(value);
  if (!match) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  const host = match[1].toLowerCase();
  if (!HOST.test(host) || url.hostname !== host || url.username || url.password) return null;
  return url.port ? `${host}:${url.port}` : host;
}

/**
 * Why this network call is not covered by the layer's list, or null when every
 * address in it is. `input` undefined means the question is about the tool in
 * general (`atp profile check`), where no address is known.
 */
export function destinationReason(tool, layer, input) {
  const known = Object.hasOwn(KNOWN, tool) ? KNOWN[tool] : undefined;
  if (known?.fixed) return null;
  const entry = Object.hasOwn(layer.destinations ?? {}, tool) ? layer.destinations[tool] : undefined;
  const args = entry?.args ?? known?.args;
  if (!args) return 'destination_unknown';
  if (input === undefined) return 'destination_not_listed';
  const found = [];
  for (const arg of args) {
    const value = input && typeof input === 'object' && Object.hasOwn(input, arg) ? input[arg] : undefined;
    if (value === undefined || value === null || value === '') continue;
    found.push(...(Array.isArray(value) ? value : [value]));
  }
  if (!found.length) return 'destination_missing';
  for (const value of found) {
    const host = typeof value === 'string' ? hostOf(value) : null;
    if (host === null) return 'destination_unclear';
    const listed = (entry?.hosts ?? []).some((rule) => (rule.startsWith('*.') ? host.endsWith(rule.slice(1)) : rule === host));
    if (!listed) return `destination_not_listed: ${host}`;
  }
  return null;
}
