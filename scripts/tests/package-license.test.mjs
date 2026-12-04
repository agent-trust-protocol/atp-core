// Every published package must ship its license text, not only license metadata.
// atp-profiles 3.0.1 and @atpdeveloper/did-atp 0.2.1 were published without a
// LICENSE file. npm always packs a LICENSE/LICENCE file found at the package
// root, whatever the `files` field says, so the check is that the file exists
// there with the Apache-2.0 text.
// (A `npm pack --dry-run` check would run each package's `prepare` build,
// which needs that package's own dev dependencies.)
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

const published = readdirSync(join(root, 'packages'), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => join(root, 'packages', d.name))
  .filter((dir) => {
    try {
      return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).private !== true;
    } catch {
      return false;
    }
  });

test('there are published packages to check', () => {
  assert.ok(published.length >= 6, published.join(', '));
});

for (const dir of published) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  test(`${pkg.name} ships a LICENSE file matching its license field`, () => {
    assert.equal(pkg.license, 'Apache-2.0');
    const file = join(dir, 'LICENSE');
    assert.ok(existsSync(file), `${pkg.name} has no LICENSE file at its package root`);
    assert.match(readFileSync(file, 'utf8'), /Apache License\s+Version 2\.0/);
  });
}
