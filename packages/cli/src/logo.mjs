// The ATP agent shield for the welcome screen, in two forms:
//
// 1. The real logo image, on terminals that can draw pictures:
//    - iTerm2 and WezTerm: iTerm2 inline images (assets/atp-mark.png)
//    - Kitty and Ghostty: the Kitty graphics protocol (same PNG)
//    - terminals that report Sixel support when asked, such as Windows
//      Terminal 1.22+, foot and mlterm: Sixel (assets/atp-mark.six)
//    - VS Code's terminal with terminal.integrated.enableImages on: iTerm2
//      inline images
//    The assets are built by scripts/build-logo-assets.py.
// 2. Pixel art everywhere else (Apple Terminal, or whenever we're unsure): the
//    same agent (fedora, sunglasses, red ATP badge) redrawn at 22x24 so the
//    hat, face and badge still read. Two pixel rows share one text line using
//    half-block characters, so each pixel is square on a normal 1:2 terminal
//    cell; the badge's text band prints real letters. Solid cells are coloured
//    spaces and two-colour cells put the lower colour in the background, so
//    only the outer edge depends on how a font draws its block glyphs.
//
// ATP_LOGO=image forces the image (or ATP_LOGO=iterm, kitty, sixel for one
// format), ATP_LOGO=pixel always uses the pixel art and ATP_LOGO=text turns
// the logo off.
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
// The Sixel image is 184 px wide, which fits the 27-column offset at cells
// 7 px wide or more.
export const IMAGE_COLUMNS = 24;
export const IMAGE_ROWS = 12;

const multiplexed = (env) => Boolean(env.TMUX || env.STY || /^(screen|tmux)/.test(env.TERM ?? ''));
const kittyLike = (env) => env.TERM === 'xterm-kitty' || Boolean(env.KITTY_WINDOW_ID) || env.TERM_PROGRAM === 'ghostty' || env.TERM === 'xterm-ghostty';
const itermLike = (env) => env.TERM_PROGRAM === 'iTerm.app' || env.LC_TERMINAL === 'iTerm2' || env.TERM_PROGRAM === 'WezTerm';

/**
 * Which inline image format the terminal speaks, or null for the pixel art.
 * `probe` is what probeTerminal() learned by asking the terminal; without it
 * only terminals known from the environment get an image. Multiplexers (tmux,
 * screen) need passthrough, so they get the pixel art unless forced.
 */
export function imageProtocol(env = process.env, probe = null) {
  const choice = (env.ATP_LOGO ?? '').toLowerCase();
  if (choice === 'pixel' || choice === 'text') return null;
  if (choice === 'iterm' || choice === 'kitty' || choice === 'sixel') return choice;
  if (choice === 'image') return kittyLike(env) ? 'kitty' : env.WT_SESSION ? 'sixel' : 'iterm';
  if (multiplexed(env)) return null;
  if (kittyLike(env)) return 'kitty';
  if (itermLike(env)) return 'iterm';
  // VS Code's terminal answers a cell-size request only while its image
  // support (terminal.integrated.enableImages) is on; it then also draws iTerm2
  // inline images, which keep the PNG's transparency.
  if (env.TERM_PROGRAM === 'vscode') return probe?.cellSize ? 'iterm' : null;
  if (probe?.sixel) return 'sixel';
  return null;
}

/** Whether asking the terminal could change the answer: worth a short probe. */
export function shouldProbe(env = process.env) {
  const choice = (env.ATP_LOGO ?? '').toLowerCase();
  if (choice || multiplexed(env) || kittyLike(env) || itermLike(env)) return false;
  if (env.NO_COLOR || env.TERM_PROGRAM === 'Apple_Terminal' || env.TERM === 'dumb') return false;
  // Over SSH the terminal's reply can take longer than the probe waits, and a
  // late reply lands in the prompt ("62;4c/exit"). ATP_LOGO still forces an image.
  if (env.SSH_TTY || env.SSH_CONNECTION) return false;
  return true;
}

/**
 * Read the terminal's answers to three queries, sent together: Sixel graphics
 * geometry (XTSMGRAPHICS), cell size in pixels (CSI 16 t) and primary device
 * attributes (DA1). Every terminal answers DA1, and answers in order, so the
 * DA1 reply marks the end and nothing arrives late into the prompt.
 */
export function parseProbe(text) {
  const da1 = /\u001b\[\?([0-9;]*)c/.exec(text);
  if (!da1) return null;
  const graphics = /\u001b\[\?2;0;\d+;\d+S/.test(text);
  const cell = /\u001b\[6;(\d+);(\d+)t/.exec(text);
  return {
    sixel: graphics || da1[1].split(';').includes('4'),
    cellSize: cell ? { height: Number(cell[1]), width: Number(cell[2]) } : null,
  };
}

/** Ask the terminal what it can draw. Resolves null when it can't be asked or doesn't answer in time. */
export function probeTerminal({ input = process.stdin, output = process.stdout, timeout = 250 } = {}) {
  if (!input?.isTTY || !output?.isTTY || typeof input.setRawMode !== 'function') return Promise.resolve(null);
  return new Promise((resolve) => {
    let text = '';
    const wasRaw = Boolean(input.isRaw);
    const finish = (result) => {
      clearTimeout(timer);
      input.off('data', onData);
      try { input.setRawMode(wasRaw); } catch { /* stream closed */ }
      input.pause();
      resolve(result);
    };
    const onData = (chunk) => {
      text += chunk.toString('latin1');
      const result = parseProbe(text);
      if (result) finish(result);
    };
    const timer = setTimeout(() => finish(null), timeout);
    try {
      input.setRawMode(true);
      input.on('data', onData);
      input.resume();
      output.write('\u001b[?2;1;0S\u001b[16t\u001b[c');
    } catch {
      finish(null);
    }
  });
}

const assets = new Map();
function asset(name, encoding) {
  if (!assets.has(name)) assets.set(name, readFileSync(new URL(`./assets/${name}`, import.meta.url), encoding));
  return assets.get(name);
}

/**
 * The escape sequence that draws the logo image at the cursor, or null if the
 * format is unknown or the image is missing. Kitty is told not to move the
 * cursor; the others move it, so callers save and restore the cursor around
 * this.
 */
export function logoImage(protocol, data = undefined) {
  try {
    if (protocol === 'iterm') {
      const b64 = data ?? asset('atp-mark.png', 'base64');
      const size = Buffer.from(b64, 'base64').length;
      return `\u001b]1337;File=inline=1;size=${size};width=${IMAGE_COLUMNS};height=${IMAGE_ROWS};preserveAspectRatio=1:${b64}\u0007`;
    }
    if (protocol === 'kitty') {
      // PNG (f=100), transmit and display (a=T), quiet replies (q=2), no cursor
      // move (C=1), width in cells with height from the aspect ratio. Payloads
      // go in 4096-byte chunks; m=1 marks more to come.
      const b64 = data ?? asset('atp-mark.png', 'base64');
      const chunks = b64.match(/.{1,4096}/g) ?? [];
      return chunks.map((chunk, i) => {
        const more = i < chunks.length - 1 ? 1 : 0;
        const keys = i === 0 ? `a=T,f=100,q=2,C=1,c=${IMAGE_COLUMNS},m=${more}` : `m=${more}`;
        return `\u001b_G${keys};${chunk}\u001b\\`;
      }).join('');
    }
    if (protocol === 'sixel') return data ?? asset('atp-mark.six', 'latin1');
  } catch {
    return null;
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
export function logoBeside(details, { columns = 80, env = process.env, stream = process.stdout, probe = null } = {}) {
  const mode = colorMode(env, stream);
  if (!mode || (env.ATP_LOGO ?? '').toLowerCase() === 'text') return null;
  const widest = Math.max(0, ...details.map(visible));
  const protocol = imageProtocol(env, probe);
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
