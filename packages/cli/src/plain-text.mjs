// Text an agent chose, made safe to read. An agent names its own actions, so a
// recorded name can hold characters that move a terminal's cursor, reorder a
// line or show nothing at all. They are spelled out, such as [U+202E].
const UNSEEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
const spell = (char) => `[U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}]`;

/** The text with every control, invisible, direction-changing or broken character and line break spelled out. */
export const plainText = (value) => String(value).replace(UNSEEN, spell);
