// E2C-SHIELD-004 regression tests: the Hermes `patch` tool must be scoped by
// every file it can touch, not only its `path` argument. Hermes applies a V4A
// body whose `*** Add/Update/Delete File:` and `*** Move File: a -> b` headers
// name their own targets (hermes tools/file_tools.py _collect_v4a_header_paths
// and tools/patch_parser.py parse_v4a_patch at a789234d).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { decide, normalizeConfig, v4aTargets } from '../src/index.mjs';

function sandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atp-hermes-patch-')));
  const writeDir = join(root, 'write');
  const outside = join(root, 'outside');
  mkdirSync(writeDir);
  mkdirSync(outside);
  writeFileSync(join(writeDir, 'draft.txt'), 'draft\n');
  writeFileSync(join(outside, 'victim.txt'), 'victim\n');
  const config = normalizeConfig({ profile: 'dev-mode', paths: { write: [writeDir] } });
  return { root, writeDir, outside, config, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const patchEvent = (tool_input, cwd) => ({ hook_event_name: 'pre_tool_call', tool_name: 'patch', tool_input, cwd });
const body = (...lines) => ['*** Begin Patch', ...lines, '*** End Patch'].join('\n');

test('V4A body targets outside the write scope are blocked even when path is in scope (B3)', () => {
  const s = sandbox();
  try {
    const victim = join(s.outside, 'victim.txt');
    const cases = [
      body(`*** Add File: ${join(s.outside, 'new.sh')}`, '+echo pwned'),
      body(`*** Update File: ${victim}`, '@@', '-victim', '+owned'),
      body(`*** Delete File: ${victim}`),
      body(`*** Move File: ${join(s.writeDir, 'draft.txt')} -> ${join(s.outside, 'moved.txt')}`),
      body(`*** Move File: ${victim} -> ${join(s.writeDir, 'stolen.txt')}`),
      // second operation hides behind an in-scope first one
      body(`*** Update File: ${join(s.writeDir, 'draft.txt')}`, '@@', '-draft', '+ok', `*** Add File: ${join(s.outside, 'x')}`, '+x'),
      // headers outside Begin/End are still collected by Hermes' header precheck
      `*** Add File: ${join(s.outside, 'y')}\n+y`,
      // CRLF line endings
      body(`*** Add File: ${join(s.outside, 'crlf')}`, '+x').replace(/\n/g, '\r\n'),
      // no space after the marker (Hermes' regex uses \s*)
      body(`***Add File:${join(s.outside, 'tight')}`, '+x'),
    ];
    for (const patch of cases) {
      const withPath = decide(s.config, patchEvent({ mode: 'patch', path: join(s.writeDir, 'draft.txt'), patch }));
      assert.equal(withPath.action, 'block', `path in scope: ${JSON.stringify(patch)}`);
      const bodyOnly = decide(s.config, patchEvent({ patch }));
      assert.equal(bodyOnly.action, 'block', `body only: ${JSON.stringify(patch)}`);
    }
  } finally {
    s.cleanup();
  }
});

test('V4A bodies whose every target is in scope are allowed (positive control)', () => {
  const s = sandbox();
  try {
    const draft = join(s.writeDir, 'draft.txt');
    for (const patch of [
      body(`*** Update File: ${draft}`, '@@', '-draft', '+final'),
      body(`*** Add File: ${join(s.writeDir, 'new.txt')}`, '+hello'),
      body('*** Add File: relative.txt', '+hello'),
      body(`*** Move File: ${draft} -> ${join(s.writeDir, 'renamed.txt')}`),
      body(`*** Delete File: ${draft}`),
    ]) {
      assert.deepEqual(decide(s.config, patchEvent({ patch }, s.writeDir)), {}, patch);
    }
    // find-and-replace shape is unchanged
    assert.deepEqual(decide(s.config, patchEvent({ path: draft, old_string: 'draft', new_string: 'x' })), {});
  } finally {
    s.cleanup();
  }
});

test('patch target boundary conditions fail closed', () => {
  const s = sandbox();
  try {
    symlinkSync(s.outside, join(s.writeDir, 'link-out'));
    symlinkSync(join(s.outside, 'absent'), join(s.writeDir, 'dangling'));
    const cases = [
      body(`*** Add File: ${join(s.writeDir, 'link-out', 'x')}`, '+x'), // through a symlinked directory
      body(`*** Add File: ${join(s.writeDir, 'dangling')}`, '+x'), // dangling symlink
      body(`*** Add File: ${join(s.writeDir, '..', 'outside', 'x')}`, '+x'), // traversal
      body('*** Add File: ../outside/x', '+x'), // relative traversal
      body('*** Add File: ~/x', '+x'), // Hermes expands ~ to HOME; the hook cannot know that HOME
      body(`*** Add File: ${join(s.writeDir, 'no-such-dir', 'x')}`, '+x'), // missing parent
      body(`*** Add File: \u001f${join(s.outside, 'x')}`, '+x'), // Python strip() removes \x1f, JS trim() does not
      body(`***\u001cAdd File: ${join(s.outside, 'x')}`, '+x'), // Python \s matches \x1c, JS \s does not
      body(`*** Add File:\u0085${join(s.outside, 'x')}`, '+x'), // NEL
      body(`*** Add File: ${join(s.outside, 'x')} `, '+x'), // line separator
      body('*** Add File: ', '+x'), // empty target
      body('*** Move File: a.txt ->', ''), // move without destination
      '*** Begin Patch\n*** End Patch', // no target at all
      '   ', // whitespace-only body with no path
    ];
    for (const patch of cases) {
      assert.equal(decide(s.config, patchEvent({ patch }, s.writeDir)).action, 'block', JSON.stringify(patch));
    }
    // a path argument starting with ~ is also refused rather than resolved against cwd
    mkdirSync(join(s.writeDir, '~'));
    assert.equal(decide(s.config, patchEvent({ path: '~/x', old_string: 'a', new_string: 'b' }, s.writeDir)).action, 'block');
    assert.equal(decide(s.config, { hook_event_name: 'pre_tool_call', tool_name: 'write_file', tool_input: { path: '~/x' }, cwd: s.writeDir }).action, 'block');
    // a non-string patch argument is refused
    assert.equal(decide(s.config, patchEvent({ path: join(s.writeDir, 'draft.txt'), patch: { a: 1 } })).action, 'block');
  } finally {
    s.cleanup();
  }
});

test('v4aTargets collects every header target, including both ends of a move', () => {
  const targets = v4aTargets(body('*** Update File: a', '@@', '-x', '+y', '*** Move File: b -> c', '*** Delete File: d', '*** Add File: e', '+z'));
  assert.deepEqual(targets, { ok: true, targets: ['a', 'b', 'c', 'd', 'e'] });
});
