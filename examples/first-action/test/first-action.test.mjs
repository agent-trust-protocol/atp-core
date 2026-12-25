import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const run = (env = {}) => spawnSync(process.execPath, ['first-action.mjs'], { cwd: root, encoding: 'utf8', env: { ...process.env, ...env } });

test('a first run passes every check, and a second run keeps the same identity', () => {
  for (const dir of ['.atp', '.atp-host']) rmSync(`${root}${dir}`, { recursive: true, force: true });
  const first = run();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(first.stdout.match(/^PASS/gm).length, 6);
  assert.match(first.stdout, /agent identity: created did:atp:localhost:first-agent:/);
  const second = run();
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /agent identity: loaded/);
  const did = (out) => out.match(/did:atp:\S+/)[0];
  assert.equal(did(first.stdout), did(second.stdout));
});
