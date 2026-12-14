/**
 * Requirements coverage gate for fixture set v2.
 *
 * tools/pr15-fixture-generator/requirements.json is extracted mechanically from the draft: every
 * sentence in the Trust Credential section that carries an RFC 2119 keyword. This test fails when
 * any of those requirements has no REJECT case in the fixture set and no written reason for the
 * gap. It exists because fixture set v1 and this package once shared the same misreading (one
 * status entry instead of the required two), and nothing mechanical pointed at the missing rule.
 */
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..', '..', '..', '..');
const GENERATOR = join(ROOT, 'tools', 'pr15-fixture-generator');
const FIXTURES = join(__dirname, 'fixtures', 'pr15-hybrid-v2');
const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'));

type Requirement = { id: string; section: string; text: string; textSha256: string };
type Case = { id: string; expected: 'ACCEPT' | 'REJECT' | 'UNDEFINED'; requirements: string[] };

describe('PR #15 draft requirements are covered by fixture set v2', () => {
  const extracted: { draftCommit: string; sourceSha256: string; requirements: Requirement[] } = readJson(join(GENERATOR, 'requirements.json'));
  const notes: { notExercised: Record<string, string> } = readJson(join(GENERATOR, 'coverage-notes.json'));
  const manifest: { draft: { commit: string }; cases: Case[] } = readJson(join(FIXTURES, 'manifest.json'));
  const ids = new Set(extracted.requirements.map((r) => r.id));
  const rejectCasesFor = (id: string) => manifest.cases.filter((c) => c.expected === 'REJECT' && c.requirements.includes(id)).map((c) => c.id);

  it('the requirement list and the fixtures were made from the same draft commit', () => {
    expect(manifest.draft.commit).toBe(extracted.draftCommit);
    expect(extracted.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('no requirement text was edited by hand after extraction', () => {
    expect(extracted.requirements.length).toBeGreaterThan(0);
    for (const r of extracted.requirements) {
      expect([r.id, createHash('sha256').update(r.text, 'utf8').digest('hex')]).toEqual([r.id, r.textSha256]);
    }
    expect(ids.size).toBe(extracted.requirements.length);
  });

  it('every case cites only requirements that exist', () => {
    for (const c of manifest.cases) for (const id of c.requirements) expect([c.id, ids.has(id)]).toEqual([c.id, true]);
  });

  it('every requirement has at least one REJECT case, or a written reason why it has none', () => {
    const uncovered = extracted.requirements
      .filter((r) => rejectCasesFor(r.id).length === 0 && !(notes.notExercised[r.id] ?? '').trim())
      .map((r) => `${r.id}: ${r.text}`);
    expect(uncovered).toEqual([]);
  });

  it('a written reason is not left standing once a case covers the requirement', () => {
    for (const id of Object.keys(notes.notExercised)) {
      expect([id, ids.has(id)]).toEqual([id, true]);
      expect([id, rejectCasesFor(id)]).toEqual([id, []]);
    }
  });

  it('has a valid credential that satisfies all of them at once', () => {
    expect(manifest.cases.find((c) => c.id === 'P1')?.expected).toBe('ACCEPT');
  });
});
