// The Aulvero mark in the terminal: drawn from the real logo (scripts/make_logo.py), half-block
// characters, with the violet gradient of the brand.

export const LOGO = [
  "        ▄▄██▄▄",
  "       ▄██████▄",
  "      ▄████████▄",
  "     ████▀  █████",
  "    ████▀    ▀████",
  "   ████▀      ▀████▄",
  " ▄███▀▀ ▄▄▄▄▄▄ ▀▀███▄",
  " ▀  ▀▀▀▀▀▀▀▀▀▀▀▀▀▀  ▀",
];

const TOP = [0xc9, 0xb6, 0xff];
const BOTTOM = [0x68, 0x50, 0xb7];

/** Gradient colour of a logo row, as #rrggbb. */
export function logoColor(row: number, rows = LOGO.length): string {
  const t = rows > 1 ? row / (rows - 1) : 0;
  return "#" + TOP.map((c, i) => Math.round(c + (BOTTOM[i] - c) * t).toString(16).padStart(2, "0")).join("");
}

export const BRAND = "#9d86f0";
export const BRAND_DIM = "#6850b7";

/** The logo as plain text with 24-bit colour codes (for --version and non-interactive output). */
export function logoAnsi(color = true): string {
  return LOGO.map((line, i) => {
    if (!color) return line;
    const [r, g, b] = [1, 3, 5].map((k) => parseInt(logoColor(i).slice(k, k + 2), 16));
    return `\x1b[38;2;${r};${g};${b}m${line}\x1b[0m`;
  }).join("\n");
}
