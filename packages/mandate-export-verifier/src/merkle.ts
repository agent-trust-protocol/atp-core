/**
 * Merkle inclusion check for tree profile `atp-merkle-sha256-v1`:
 * leaf = SHA-256(0x00 || data), node = SHA-256(0x01 || left || right), an odd node promoted
 * unchanged (not duplicated). Each path step names the side its sibling sits on.
 */
import { sha256 } from '@noble/hashes/sha2.js';

export const AUDIT_MERKLE_PROFILE = 'atp-merkle-sha256-v1';

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function hashLeaf(data: Uint8Array): Uint8Array {
  return sha256(concat(Uint8Array.of(0x00), data));
}

export function hashNode(left: Uint8Array, right: Uint8Array): Uint8Array {
  return sha256(concat(Uint8Array.of(0x01), left, right));
}

export interface PathStep {
  readonly side: 'left' | 'right';
  readonly hash: Uint8Array;
}

export function verifyInclusion(leafData: Uint8Array, path: readonly PathStep[], root: Uint8Array): boolean {
  let current = hashLeaf(leafData);
  for (const step of path) {
    current = step.side === 'left' ? hashNode(step.hash, current) : hashNode(current, step.hash);
  }
  return current.length === root.length && current.every((byte, i) => byte === root[i]);
}

/** Builds a root and per-leaf paths. Used by tests and by tooling that produces fixtures. */
export function buildTree(leaves: readonly Uint8Array[]): { root: Uint8Array; paths: PathStep[][] } {
  if (leaves.length === 0) throw new Error('a Merkle tree over zero leaves has no root');
  let level = leaves.map((leaf) => hashLeaf(leaf));
  const index = leaves.map((_, i) => i);
  const paths: PathStep[][] = leaves.map(() => []);
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i] as Uint8Array;
      const right = level[i + 1];
      next.push(right === undefined ? left : hashNode(left, right));
    }
    index.forEach((pos, leaf) => {
      const sibling = pos % 2 === 0 ? pos + 1 : pos - 1;
      const hash = level[sibling];
      if (hash !== undefined) {
        (paths[leaf] as PathStep[]).push({ side: pos % 2 === 0 ? 'right' : 'left', hash });
      }
      index[leaf] = Math.floor(pos / 2);
    });
    level = next;
  }
  return { root: level[0] as Uint8Array, paths };
}
