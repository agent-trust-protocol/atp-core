import assert from 'node:assert/strict';
import test from 'node:test';
import { ConfigError, decide, normalizeConfig } from '../src/index.mjs';

const event = (tool_name, tool_input) => ({ hook_event_name: 'pre_tool_call', tool_name, tool_input });
const fetchTool = (extra = {}) => ({ category: 'network', destinationArgs: ['url'], destinations: ['api.example.com', '*.docs.example.com', 'local.example:8443'], ...extra });
const mailTool = { category: 'messaging', destinationArgs: ['to', 'cc', 'bcc'], destinations: ['@example.com', 'ops@partner.example', '#ops'] };
const config = (tools, extra = {}) => normalizeConfig({ tools, ...extra });

test('a network or messaging tool with no destination rule is a configuration error', () => {
  for (const category of ['network', 'messaging', 'external-messaging']) {
    assert.throws(() => config({ out: { category } }), /must say where it may send/);
    assert.throws(() => config({ out: { category, destinationArgs: ['to'], destinations: [] } }), ConfigError);
    assert.throws(() => config({ out: { category, destinationArgs: [], destinations: ['a.example'] } }), ConfigError);
  }
});

test('destination rules that would allow nearly anything are rejected', () => {
  for (const rule of ['*', '*.com', 'https://api.example.com', 'api.example.com/path', 'a b.example', 'x.example:0', 'x.example:99999', '*.*.example.com', '']) {
    assert.throws(() => config({ f: fetchTool({ destinations: [rule] }) }), ConfigError, rule);
  }
  for (const rule of ['*', '@', '@*', 'a@b@c', 'a,b']) {
    assert.throws(() => config({ m: { ...mailTool, destinations: [rule] } }), ConfigError, rule);
  }
  assert.throws(() => config({ f: fetchTool({ fixedDestination: 'x.example' }) }), ConfigError);
  assert.throws(() => config({ s: { category: 'shell', destinations: ['a.example'] } }), ConfigError);
});

test('a hijacked agent cannot fetch an address that is not listed, under any built-in profile', () => {
  for (const profile of ['safe-default', 'dev-mode', 'enterprise-locked', 'openclaw-sandbox']) {
    const c = config({ f: fetchTool() }, { profile });
    assert.deepEqual(decide(c, event('f', { url: 'https://api.example.com/v1?q=1' })), {}, profile);
    const blocked = decide(c, event('f', { url: 'https://evil.example/?d=customer-list' }));
    assert.equal(blocked.action, 'block', profile);
    assert.match(blocked.message, /evil\.example is not in the allowed list/);
  }
});

test('listed hosts match exactly; wildcards cover subdomains only', () => {
  const c = config({ f: fetchTool() });
  for (const url of ['https://API.example.com', 'https://a.docs.example.com/x', 'https://a.b.docs.example.com/', 'https://local.example:8443/', 'https://api.example.com:443/']) {
    assert.deepEqual(decide(c, event('f', { url })), {}, url);
  }
  for (const url of ['https://docs.example.com/', 'https://evildocs.example.com/', 'https://api.example.com.evil.example/', 'https://api.example.com:8443/', 'https://local.example/', 'https://api.example.com./']) {
    assert.equal(decide(c, event('f', { url })).action, 'block', url);
  }
});

test('addresses two parsers could read differently are blocked', () => {
  const c = config({ f: fetchTool({ destinations: ['api.example.com', '127.0.0.1'] }) });
  for (const url of [
    'http://api.example.com/', 'https://api.example.com\\@evil.example/', 'https://api.example.com@evil.example/',
    'https://evil.example#@api.example.com', 'https://user:pw@api.example.com/', ' https://api.example.com/', 'https://api.example.com/\n',
    'https://api.example.com\t.evil.example/', 'https:api.example.com', '//api.example.com/', 'https://127.1/', 'https://0x7f000001/', 'https://2130706433/',
    'https://\uff41pi.example.com/', 'https://api.example.com%2eevil.example/', 'file:///etc/passwd', 'https://[::1]/', '',
  ]) {
    assert.equal(decide(c, event('f', { url })).action, 'block', JSON.stringify(url));
  }
});

test('every destination in a call is checked, and a missing one blocks', () => {
  const c = config({ f: fetchTool({ destinationArgs: ['url', 'urls'] }) });
  assert.deepEqual(decide(c, event('f', { urls: ['https://api.example.com/1', 'https://api.example.com/2'] })), {});
  for (const input of [
    { urls: ['https://api.example.com/1', 'https://evil.example/'] }, { url: 'https://api.example.com/', urls: ['https://evil.example/'] },
    { urls: [] }, { urls: [['https://api.example.com/']] }, { url: { href: 'https://api.example.com/' } }, { query: 'x' }, {}, null,
  ]) {
    assert.equal(decide(c, event('f', input)).action, 'block', JSON.stringify(input));
  }
});

test('messages: recipients must be listed, and approval is tied to who receives it', () => {
  const c = config({ m: mailTool }, { onApproval: 'escalate' });
  const ask = (input) => decide(c, event('m', input));
  assert.deepEqual(ask({ to: 'ops@partner.example' }), {
    action: 'approve',
    message: 'ATP: m to ops@partner.example requires approval under profile safe-default (state_approval_required)',
    rule_key: 'atp:safe-default:m:ops@partner.example',
  });
  assert.equal(ask({ to: 'a@EXAMPLE.com' }).rule_key, 'atp:safe-default:m:a@example.com');
  assert.notEqual(ask({ to: 'a@example.com' }).rule_key, ask({ to: 'b@example.com' }).rule_key);
  assert.equal(ask({ to: ['b@example.com', 'a@example.com'] }).rule_key, ask({ to: 'a@example.com', cc: 'b@example.com' }).rule_key);
  assert.equal(ask({ to: '#ops' }).action, 'approve');
  for (const input of [
    { to: 'attacker@evil.example' }, { to: 'a@example.com', bcc: 'attacker@evil.example' }, { to: 'a@example.com,attacker@evil.example' },
    { to: 'a@example.com <attacker@evil.example>' }, { to: 'a@example.com@evil.example' }, { to: 'other@partner.example' }, { to: '#other' }, {},
  ]) {
    assert.equal(ask(input).action, 'block', JSON.stringify(input));
  }
});

test('a fixed destination is shown in the approval and its key', () => {
  const c = config({ page: { category: 'messaging', fixedDestination: 'pager.example' } }, { onApproval: 'escalate' });
  assert.equal(decide(c, event('page', { text: 'x' })).rule_key, 'atp:safe-default:page:pager.example');
});

test('shell approvals are unchanged', () => {
  assert.equal(decide(config({}, { onApproval: 'escalate' }), event('terminal', { command: 'ls' })).rule_key, 'atp:safe-default:terminal');
});
