// EXPERIMENTAL. Agent Watch in chat (`atp watch --chat`): a local MCP server
// that a chat app starts, with a small card drawn by the MCP Apps standard.
//   agent_watch         for the chat's agent: today's totals, no names
//   agent_watch_card    for the card only: the decisions themselves
// An agent chooses its own action names, so a name read by the chat's agent
// could carry instructions. The card's tool is therefore neither listed nor
// answered unless the chat app says it draws cards; such an app has to keep
// that tool from its agent. ATP can't check that it does.
// This server only reads. It has no way to approve, run or change anything.
import { readFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { readHead } from './audit.mjs';
import { claudeStatus } from './guard-claude.mjs';
import { liveFeed } from './watch.mjs';

const UI = 'io.modelcontextprotocol/ui';
const CARD_TYPE = 'text/html;profile=mcp-app';
export const CARD_URI = 'ui://atp/agent-watch.html';
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_LINE = 1024 * 1024;

/** What the card is given of a decision. The rest, such as identities and file paths, stays here. */
const SHOWN = ['id', 'time', 'source', 'agentName', 'action', 'category', 'decision', 'enforcement', 'reason', 'profile', 'outcome'];
const shown = (event) => Object.fromEntries(SHOWN.map((key) => [key, event[key] ?? null]));

const mark = () => `data:image/png;base64,${readFileSync(new URL('./watch/atp-mark.png', import.meta.url)).toString('base64')}`;
/** ATP's own logo, for an app that shows one beside a connection or tool. Only ATP's: other companies' logos need their permission. */
const icons = () => [{ src: mark(), mimeType: 'image/png', sizes: ['192x178'] }];

/** The card as one page: the host's sandbox loads nothing else. */
export function cardPage() {
  const read = (name) => readFileSync(new URL(`./watch/${name}`, import.meta.url));
  const parts = {
    '/*CSS*/': read('chat.css').toString('utf8'),
    '/*WORDS*/': read('words.js').toString('utf8'),
    '/*BOUNDARY*/': read('boundary.js').toString('utf8'),
    '/*CARD*/': read('chat.js').toString('utf8'),
    MARK_SRC: mark(),
  };
  return read('chat.html').toString('utf8').replace(/\/\*(?:CSS|WORDS|BOUNDARY|CARD)\*\/|MARK_SRC/g, (slot) => parts[slot]);
}

function recordHead() {
  const head = readHead();
  return head && Number.isSafeInteger(head.count) && /^[0-9a-f]{16,128}$/i.test(head.head ?? '') ? { count: head.count, hash: head.head } : null;
}

/**
 * What the Claude Code settings this server can see say about ATP's check:
 *   'all'   a hook that every tool call reaches
 *   'some'  a hook that only some tools reach, such as one whose matcher is Bash
 *   'none'  no hook, or hooks turned off
 *   null    the settings can't be read
 * It sees this account's own settings and the machine's managed ones. It can't see a project's settings,
 * because the chat app starts this server outside any project, so 'none' is not a claim about every project.
 */
export function claudeChecked() {
  try {
    const user = claudeStatus('user', process.cwd());
    // Managed settings this account can't read are ones Claude Code can't read under it either.
    let managed = null;
    try { managed = claudeStatus('managed', process.cwd()); } catch { /* left out */ }
    if (managed?.disableAllHooks) return 'none';
    // disableAllHooks in the user's settings turns off every hook but the managed ones.
    const hooks = [...(managed ? [managed] : []), ...(user.disableAllHooks ? [] : [user])].flatMap((status) => status.events.PreToolUse);
    return hooks.some((entry) => entry.matchesAll) ? 'all' : hooks.length ? 'some' : 'none';
  } catch { return null; }
}

/** What the chat's agent is told about Claude Code. Fixed words: nothing from the settings crosses. */
const CLAUDE_GAP = {
  none: "ATP's check is not in the user's own Claude Code settings. Unless a project's settings add it, Claude Code's actions are missing here.",
  some: "ATP's check in the user's Claude Code settings covers only some tools, so Claude Code's other actions are missing here.",
};

const totals = (body) => ({
  allowed: body.today?.allow ?? 0, needsApproval: body.today?.require_approval ?? 0, denied: body.today?.deny ?? 0,
  partial: body.today?.partial === true,
});

/** Answers one JSON-RPC message; undefined when none is due. The options are for tests. */
export function chatServer({ version = '0', feed = liveFeed(), head = recordHead, checked = claudeChecked } = {}) {
  let cards = false;
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const inputSchema = { type: 'object', properties: {}, additionalProperties: false };
  const tools = () => [
    {
      name: 'agent_watch', title: 'Agent Watch', icons: icons(),
      description: "Shows the user ATP's Agent Watch: how many actions ATP allowed, denied or held for approval today on this computer. Returns totals only. It can't approve, run or change anything.",
      inputSchema, annotations: readOnly,
      ...(cards ? { _meta: { ui: { resourceUri: CARD_URI, visibility: ['model', 'app'] } } } : {}),
    },
    ...(cards ? [{
      name: 'agent_watch_card', title: 'Agent Watch card data', description: 'For the Agent Watch card only.',
      inputSchema, annotations: readOnly, _meta: { ui: { resourceUri: CARD_URI, visibility: ['app'] } },
    }] : []),
  ];

  async function callTool(name) {
    if (name === 'agent_watch') {
      const body = await feed.events();
      // The exact error can name a folder, so the chat's agent gets a plain one.
      if (body.error) return { isError: true, content: [{ type: 'text', text: "Agent Watch couldn't read the ATP record. The user can run `atp doctor` in Terminal." }] };
      const today = totals(body);
      const lines = [
        `ATP today${today.partial ? ' (at least)' : ''}: ${today.allowed} allowed, ${today.needsApproval} needed approval, ${today.denied} denied.`,
        ...(Object.hasOwn(CLAUDE_GAP, checked() ?? '') ? [CLAUDE_GAP[checked()]] : []),
        "This covers only actions that asked ATP. This chat's own agent is not checked by ATP.",
        'Details are for the user, not for you: they can see them on the card if this app shows one, or by running `atp watch` in Terminal.',
      ];
      return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: { today } };
    }
    if (name === 'agent_watch_card' && cards) {
      const body = await feed.events();
      const content = [{ type: 'text', text: 'For the Agent Watch card.' }];
      if (body.error) return { content, structuredContent: { error: true } };
      return {
        content,
        structuredContent: { events: body.events.map(shown), today: totals(body), more: body.more === true, custody: body.custody, trail: { total: body.trail?.total ?? null, expected: body.trail?.expected ?? null, unsigned: body.trail?.unsigned ?? null }, head: body.custody === 'service' ? null : head(), claudeChecked: checked() },
      };
    }
    return null;
  }

  async function answer(method, params) {
    switch (method) {
      case 'initialize': {
        cards = params?.capabilities?.extensions?.[UI]?.mimeTypes?.includes?.(CARD_TYPE) === true;
        return {
          protocolVersion: PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
          capabilities: { tools: {}, ...(cards ? { resources: {} } : {}) },
          serverInfo: { name: 'atp-agent-watch', title: 'ATP Agent Watch', version, icons: icons() },
        };
      }
      case 'ping': return {};
      case 'tools/list': return { tools: tools() };
      case 'tools/call': {
        const result = await callTool(params?.name);
        if (!result) throw Object.assign(new Error('Unknown tool'), { code: -32602 });
        return result;
      }
      case 'resources/list': return { resources: cards ? [{ uri: CARD_URI, name: 'agent-watch', title: 'Agent Watch', mimeType: CARD_TYPE }] : [] };
      case 'resources/templates/list': return { resourceTemplates: [] };
      case 'resources/read': {
        if (!cards || params?.uri !== CARD_URI) throw Object.assign(new Error('Resource not found'), { code: -32002 });
        // No outside addresses are declared, so the host blocks every network request from the card.
        return { contents: [{ uri: CARD_URI, mimeType: CARD_TYPE, text: cardPage(), _meta: { ui: { prefersBorder: true, csp: {}, permissions: { clipboardWrite: {} } } } }] };
      }
      default: throw Object.assign(new Error('Method not found'), { code: -32601 });
    }
  }

  return async function handle(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
    if (typeof message.method !== 'string' || message.id === undefined) return undefined; // a notification or a reply
    const { id } = message;
    if (typeof id !== 'string' && typeof id !== 'number') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
    try {
      return { jsonrpc: '2.0', id, result: await answer(message.method, message.params) };
    } catch (error) {
      const known = Number.isInteger(error.code);
      return { jsonrpc: '2.0', id, error: { code: known ? error.code : -32603, message: known ? error.message : 'Agent Watch had a problem' } };
    }
  };
}

/** Serve one chat app over standard input and output until it closes them. */
export async function serveChat({ input = process.stdin, output = process.stdout, ...options } = {}) {
  const handle = chatServer(options);
  // Waits when the app is not reading, so unread answers don't pile up here.
  const send = async (reply) => { if (reply && output.write(`${JSON.stringify(reply)}\n`) === false) await new Promise((resolve) => { output.once('drain', resolve); output.once('close', resolve); }); };
  const take = async (line) => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch { await send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    await send(await handle(message));
  };
  const decoder = new StringDecoder('utf8');
  let rest = '';
  for await (const chunk of input) {
    const lines = (rest + decoder.write(chunk)).split('\n');
    rest = lines.pop();
    for (const line of lines) await take(line);
    if (rest.length > MAX_LINE) throw new Error('a message was too long');
  }
}
