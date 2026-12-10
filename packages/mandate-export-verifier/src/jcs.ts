/**
 * JSON Canonicalization Scheme (JCS), RFC 8785.
 *
 * Object members are sorted by UTF-16 code units at every depth and no
 * insignificant whitespace is emitted. String and number serialization
 * delegate to JSON.stringify, whose ECMAScript algorithms are the ones
 * RFC 8785 requires. Same algorithm as packages/vc-service/src/utils/jcs.ts; duplicated so this package stands alone.
 *
 * `undefined` follows JSON semantics (an undefined member is absent, an
 * undefined array item is null), so the signing input equals what a verifier
 * computes after the credential has been through JSON serialization.
 * Non-finite numbers, functions, symbols and bigints are rejected: a signing
 * input must never silently lose or coerce data.
 */
export function jcsCanonicalize(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
    case 'string':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new Error('JCS: non-finite numbers are not serializable');
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value.map((item) => jcsCanonicalize(item === undefined ? null : item)).join(',')}]`;
      }
      const record = value as Record<string, unknown>;
      const members = Object.keys(record)
        .sort()
        .filter((key) => record[key] !== undefined)
        .map((key) => `${JSON.stringify(key)}:${jcsCanonicalize(record[key])}`);
      return `{${members.join(',')}}`;
    }
    default:
      throw new Error(`JCS: value of type ${typeof value} is not serializable`);
  }
}
