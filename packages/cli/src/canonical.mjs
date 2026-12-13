// Canonical JSON: the exact text that record hashes and key statement hashes
// are computed over. Keys are sorted, so the same object always gives the same
// text.
//
// Must agree with JSON.stringify about what is stored: a key whose value is
// undefined is not written to the file, so it must not be hashed either, and
// an undefined array element is stored as null. Otherwise a record could be
// written whose stored form no longer matches its own hash.
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonical(v))).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
