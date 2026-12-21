// The ATP agent shield for the welcome screen, in two forms:
//
// 1. The real logo image (assets/atp-mark.png), on terminals that can show
//    pictures: iTerm2 and WezTerm (iTerm2 inline images), Kitty and Ghostty
//    (Kitty graphics protocol).
// 2. Pixel art everywhere else: the same agent (fedora, sunglasses, red ATP
//    badge) redrawn at 22x24 so the hat, face and badge still read. Two pixel
//    rows share one text line using half-block characters, so each pixel is
//    square on a normal 1:2 terminal cell; the badge's text band prints real
//    letters.
//
// ATP_LOGO=image (or iterm, kitty) forces the image, ATP_LOGO=pixel skips it
// and ATP_LOGO=text skips the logo entirely.
//
// Legend: . transparent  N navy  C cream  R red  K lens black  T badge text band
import { readFileSync } from 'node:fs';

export const LOGO = Object.freeze([
  '..........NN..........',
  '.......NNNNNNNN.......',
  '....NNNNCCCCCCNNNN....',
  '..NNNCCCCCCCCCCCCNNN..',
  '.NNCCCCCCCCCCCCCCCCNN.',
  '.NCCCCCCNNNNNNCCCCCCN.',
  '.NCCCCCNNNNNNNNCCCCCN.',
  '.NCCCCCNNNNNNNNCCCCCN.',
  '.NCCNNNNNNNNNNNNNNCCN.',
  '.NCCCNCCCCCCCCCCNCCCN.',
  '.NCCCNKKKKKKKKKKNCCCN.',
  '.NCCCNKKKKCCKKKKNCCCN.',
  '.NCCCNCCCCCCCCCCNCCCN.',
  '.NCCCCNNCCCCCCNNCCCCN.',
  '.NCNNNNNNCCCCNNNNNNCN.',
  '.NNNNNNNNNCCNNNNNNNNN.',
  '.NNNNNNNTTTTTTNNNNNNN.',
  '.NNNNNNNTTTTTTNNNNNNN.',
  '..NNNNNNNRRRRNNNNNNN..',
  '...NNNNNNNRRNNNNNNN...',
  '....NNNNNNNNNNNNNN....',
  '......NNNNNNNNNN......',
  '........NNNNNN........',
  '..........NN..........',
]);

export const LOGO_WIDTH = LOGO[0].length;
const BADGE_TEXT = 'ATP';

// Brand colours from the ATP shield mark; navy is lifted a little so the
// outline stays visible on dark terminals. In 256 colours, 17 is the cube's
// dark navy (24, used before, prints as teal).
const TRUE = { N: [20, 58, 104], C: [248, 240, 224], R: [216, 40, 8], K: [10, 16, 28] };
const C256 = { N: 17, C: 230, R: 160, K: 233 };

export function colorMode(env = process.env, stream = process.stdout) {
  if (env.NO_COLOR || !(env.FORCE_COLOR || stream.isTTY)) return null;
  if (/truecolor|24bit/i.test(env.COLORTERM ?? '')) return 'truecolor';
  return '256';
}

const fg = (mode, key) => (mode === 'truecolor' ? `38;2;${TRUE[key].join(';')}` : `38;5;${C256[key]}`);
const bg = (mode, key) => (mode === 'truecolor' ? `48;2;${TRUE[key].join(';')}` : `48;5;${C256[key]}`);
const sgr = (codes, text) => `\u001b[${codes.join(';')}m${text}\u001b[0m`;

/** Render the logo as LOGO.length / 2 lines of LOGO_WIDTH visible columns, or null without colour. */
export function renderLogo(mode = colorMode()) {
  if (!mode) return null;
  const lines = [];
  for (let y = 0; y < LOGO.length; y += 2) {
    const top = LOGO[y];
    const bottom = LOGO[y + 1];
    const band = [...top].filter((ch, i) => ch === 'T' || bottom[i] === 'T').length;
    const text = BADGE_TEXT.padStart(Math.floor((band + BADGE_TEXT.length) / 2)).padEnd(band);
    let line = '';
    let textIndex = 0;
    for (let x = 0; x < LOGO_WIDTH; x += 1) {
      const t = top[x];
      const b = bottom[x];
      if (t === 'T' || b === 'T') {
        line += sgr(['1', fg(mode, 'C'), bg(mode, 'R')], text[textIndex] ?? ' ');
        textIndex += 1;
      } else if (t === '.' && b === '.') {
        line += ' ';
      } else if (t === '.') {
        line += sgr([fg(mode, b)], '▄');
      } else if (b === '.') {
        line += sgr([fg(mode, t)], '▀');
      } else if (t === b) {
        // A coloured space, not a full-block glyph: the cell background fills the
        // whole line height, so fonts whose block glyphs stop short and line
        // spacing above 1.0 (Apple Terminal) leave no stripes.
        line += sgr([bg(mode, t)], ' ');
      } else {
        line += sgr([fg(mode, t), bg(mode, b)], '▀');
      }
    }
    lines.push(line);
  }
  return lines;
}

// Cell box the image is drawn into. The mark is about 1.08:1 and terminal
// cells about 1:2, so 24 columns come out near 11 rows; 12 leaves headroom.
export const IMAGE_COLUMNS = 24;
export const IMAGE_ROWS = 12;

/**
 * Which inline image protocol the terminal speaks, or null. Only terminals
 * known to draw images by default are listed; multiplexers (tmux, screen)
 * need passthrough, so they get the pixel art.
 */
export function imageProtocol(env = process.env) {
  const choice = (env.ATP_LOGO ?? '').toLowerCase();
  if (choice === 'pixel' || choice === 'text') return null;
  // Forced on, for terminals this list misses (or a tmux set up for passthrough).
  if (choice === 'iterm' || choice === 'kitty') return choice;
  if (choice === 'image') return env.TERM === 'xterm-kitty' || env.KITTY_WINDOW_ID || env.TERM_PROGRAM === 'ghostty' || env.TERM === 'xterm-ghostty' ? 'kitty' : 'iterm';
  if (env.TMUX || env.STY || /^(screen|tmux)/.test(env.TERM ?? '')) return null;
  if (env.TERM === 'xterm-kitty' || env.KITTY_WINDOW_ID) return 'kitty';
  if (env.TERM_PROGRAM === 'ghostty' || env.TERM === 'xterm-ghostty') return 'kitty';
  if (env.TERM_PROGRAM === 'iTerm.app' || env.LC_TERMINAL === 'iTerm2') return 'iterm';
  if (env.TERM_PROGRAM === 'WezTerm') return 'iterm';
  return null;
}

let markBase64 = null;
function mark() {
  markBase64 ??= readFileSync(new URL('./assets/atp-mark.png', import.meta.url)).toString('base64');
  return markBase64;
}

/**
 * The escape sequence that draws the logo image into an IMAGE_COLUMNS-wide box
 * at the cursor, or null if the protocol is unknown or the image is missing.
 * Kitty is told not to move the cursor; iTerm2 moves it, so callers save and
 * restore the cursor around this.
 */
export function logoImage(protocol, data = undefined) {
  let b64;
  try { b64 = data ?? mark(); } catch { return null; }
  if (protocol === 'iterm') {
    const size = Buffer.from(b64, 'base64').length;
    return `\u001b]1337;File=inline=1;size=${size};width=${IMAGE_COLUMNS};height=${IMAGE_ROWS};preserveAspectRatio=1:${b64}\u0007`;
  }
  if (protocol === 'kitty') {
    // PNG (f=100), transmit and display (a=T), quiet replies (q=2), no cursor
    // move (C=1), width in cells with height from the aspect ratio. Payloads go
    // in 4096-byte chunks; m=1 marks more to come.
    const chunks = b64.match(/.{1,4096}/g) ?? [];
    return chunks.map((chunk, i) => {
      const more = i < chunks.length - 1 ? 1 : 0;
      const keys = i === 0 ? `a=T,f=100,q=2,C=1,c=${IMAGE_COLUMNS},m=${more}` : `m=${more}`;
      return `\u001b_G${keys};${chunk}\u001b\\`;
    }).join('');
  }
  return null;
}

const visible = (line) => String(line).replace(/\u001b\[[0-9;]*m/g, '').length;

/**
 * Lay out the welcome logo beside `details` (lines that may hold colour codes).
 * Returns the text to print, or null when the terminal is colourless, too
 * narrow for the logo and the longest line side by side, or ATP_LOGO=text, so
 * the caller shows its plain panel instead.
 */
export function logoBeside(details, { columns = 80, env = process.env, stream = process.stdout } = {}) {
  const mode = colorMode(env, stream);
  if (!mode || (env.ATP_LOGO ?? '').toLowerCase() === 'text') return null;
  const widest = Math.max(0, ...details.map(visible));
  const protocol = imageProtocol(env);
  const image = protocol && columns >= IMAGE_COLUMNS + 3 + widest ? logoImage(protocol) : null;
  if (image) {
    const rows = Math.max(IMAGE_ROWS, details.length);
    // Make room first so drawing the image never scrolls, then draw it from the
    // top-left corner and write the details to its right.
    const reserve = `${'\n'.repeat(rows - 1)}\u001b[${rows - 1}A\r`;
    const text = Array.from({ length: rows }, (_, i) => (details[i] ? `\u001b[${IMAGE_COLUMNS + 3}C${details[i]}` : '')).join('\n');
    return `${reserve}\u001b7${image}\u001b8${text}`;
  }
  if (columns < LOGO_WIDTH + 3 + widest) return null;
  const logo = renderLogo(mode);
  const rows = Math.max(logo.length, details.length);
  return Array.from({ length: rows }, (_, i) => `${logo[i] ?? ' '.repeat(LOGO_WIDTH)}   ${details[i] ?? ''}`.trimEnd()).join('\n');
}
