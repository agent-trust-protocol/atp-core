#!/usr/bin/env node
// atp — Agent Trust Protocol in your terminal.
//   atp                         interactive shell (on a terminal)
//   atp <command> [args]        run one command, e.g. atp profile check Bash
//   atp -p "/<command> ..."     one-shot, like the shell's slash commands
//   --json                      print machine-readable output
import { runCommand } from '../src/commands.mjs';
import { applyHookEnv } from '../src/guard-claude.mjs';
import { runAgentHook, runClaudeHook, runHermesHook } from '../src/hook.mjs';
import { runShell } from '../src/shell.mjs';
import { tokenize } from '../src/tokenize.mjs';

async function main(argv) {
  // Hook mode first: this path runs on every guarded tool call and must stay minimal.
  if (argv[0] === 'guard' && argv[1] === 'hook') {
    // Trust only the ATP_HOME / CLAUDE_CONFIG_DIR baked into the installed
    // command, never values a repository set through Claude Code's env block.
    applyHookEnv(argv);
    if (argv[2] === 'claude-code') return runClaudeHook();
    if (argv[2] === 'hermes') return runHermesHook();
    if (argv[2] === 'agent') {
      const at = argv.indexOf('--identity');
      return runAgentHook({ identityFile: at === -1 ? undefined : argv[at + 1] });
    }
    process.stderr.write('ATP: unknown hook target; blocking\n');
    return 2;
  }

  // Service mode: a long-running process started by an administrator or the
  // system's service manager, under the service's own account and ATP_HOME.
  if (argv[0] === 'service' && argv[1] === 'run') {
    const at = argv.indexOf('--socket');
    const byHand = at !== -1 && argv[at + 1] && argv.length === 4;
    if (!byHand && argv.length !== 2) { process.stderr.write('Usage: atp service run [--socket <absolute path>]\n'); return 2; }
    const { startService } = await import('../src/service/server.mjs');
    try {
      let options;
      if (byHand) options = { socket: argv[at + 1] };
      else {
        const { readServiceDeclaration } = await import('../src/service/layout.mjs');
        const declaration = readServiceDeclaration();
        if (!declaration) throw new Error('no service is declared on this machine; run: sudo atp service install');
        // The directory, not the socket, decides who may connect.
        options = { sockets: declaration.users.map((user) => ({ path: user.socket, uid: user.uid })), socketMode: 0o666 };
      }
      const service = await startService(options);
      await new Promise((resolve) => { for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, resolve); });
      await service.close();
      return 0;
    } catch (error) {
      process.stderr.write(`atpd: ${error.message}\n`);
      return 1;
    }
  }

  const json = argv.includes('--json');
  let args = argv.filter((a) => a !== '--json');

  if (args[0] === '-p' || args[0] === '--print') {
    if (args.length < 2) { process.stderr.write('usage: atp -p "/command ..."\n'); return 2; }
    try {
      args = tokenize(args[1].replace(/^\//, ''));
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      return 2;
    }
  }
  if (args[0] === '--version' || args[0] === '-v') args = ['version'];
  if (args[0] === '--help' || args[0] === '-h') args = ['help'];

  if (args[0] === 'watch') {
    const flags = args.slice(1);
    // Experimental: a chat app starts this and speaks MCP over standard input and output.
    if (!json && flags.length === 1 && flags[0] === '--chat') {
      const [{ serveChat }, { VERSION }] = await Promise.all([import('../src/watch-chat.mjs'), import('../src/commands.mjs')]);
      await serveChat({ version: VERSION });
      return 0;
    }
    const known = flags.every((flag) => flag === '--demo' || flag === '--no-open') && new Set(flags).size === flags.length;
    if (!json && known) {
      const { watchDemo, watchLive } = await import('../src/watch.mjs');
      const open = !flags.includes('--no-open');
      await (flags.includes('--demo') ? watchDemo({ open }) : watchLive({ open }));
      return 0;
    }
    process.stderr.write('Usage: atp watch [--demo] [--no-open] | atp watch --chat\n');
    return 2;
  }

  if (args.length === 0) {
    if (process.stdin.isTTY && process.stdout.isTTY && !json) return runShell();
    args = ['help'];
  }

  const result = await runCommand(args);
  if (json) process.stdout.write(`${JSON.stringify({ ok: result.ok, ...result.data }, null, 2)}\n`);
  else process.stdout.write(`${result.text}\n`);
  return result.ok ? 0 : 1;
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (error) => { process.stderr.write(`atp: ${error.message}\n`); process.exitCode = 2; },
);
