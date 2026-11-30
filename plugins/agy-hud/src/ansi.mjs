export const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
};

const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

export function isColorDisabled(config) {
  if (config?.noColor === true) return true;
  if (Object.prototype.hasOwnProperty.call(process.env, 'NO_COLOR') && process.env.NO_COLOR !== '') {
    return true;
  }
  return false;
}

export function colorizeText(colorCode, text, disabled = false) {
  if (disabled || !colorCode || !text) return String(text ?? '');
  return `${colorCode}${text}${ANSI.reset}`;
}

export function stripAnsiCodes(text) {
  return String(text ?? '').replace(ANSI_PATTERN, '');
}

export function isWideCodePoint(codePoint) {
  if (codePoint < 0x1100) return false;
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    codePoint === 0x2329 ||
    codePoint === 0x232a ||
    (codePoint >= 0x2e80 && codePoint <= 0x303e) ||
    (codePoint >= 0x3040 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  );
}

export function isZeroWidthCodePoint(codePoint) {
  return (
    codePoint === 0x200d ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0x0300 && codePoint <= 0x036f)
  );
}

export function measureDisplayWidth(text) {
  const plain = stripAnsiCodes(text);
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || isZeroWidthCodePoint(cp)) continue;
    width += isWideCodePoint(cp) ? 2 : 1;
  }
  return width;
}

export function truncatePlainText(text, maxWidth) {
  if (!Number.isFinite(maxWidth) || maxWidth <= 1) return '';
  let width = 0;
  let output = '';
  for (const ch of String(text ?? '')) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    const charWidth = isZeroWidthCodePoint(cp) ? 0 : isWideCodePoint(cp) ? 2 : 1;
    if (width + charWidth > maxWidth - 1) {
      return `${output}…`;
    }
    output += ch;
    width += charWidth;
  }
  return output;
}

export function truncateAnsiLine(line, maxWidth, colorDisabled = false) {
  if (!Number.isFinite(maxWidth) || maxWidth < 2) return line;
  if (measureDisplayWidth(line) <= maxWidth) return line;

  let visibleLen = 0;
  let result = '';
  let lastIndex = 0;
  const suffix = colorDisabled ? '…' : `…${ANSI.reset}`;

  for (const match of line.matchAll(ANSI_PATTERN)) {
    const plainChunk = line.slice(lastIndex, match.index);
    for (const ch of plainChunk) {
      const cp = ch.codePointAt(0);
      const charWidth = cp === undefined || isZeroWidthCodePoint(cp) ? 0 : isWideCodePoint(cp) ? 2 : 1;
      if (visibleLen + charWidth > maxWidth - 1) {
        return `${result}${suffix}`;
      }
      result += ch;
      visibleLen += charWidth;
    }
    result += match[0];
    lastIndex = match.index + match[0].length;
  }

  const remaining = line.slice(lastIndex);
  for (const ch of remaining) {
    const cp = ch.codePointAt(0);
    const charWidth = cp === undefined || isZeroWidthCodePoint(cp) ? 0 : isWideCodePoint(cp) ? 2 : 1;
    if (visibleLen + charWidth > maxWidth - 1) {
      return `${result}${suffix}`;
    }
    result += ch;
    visibleLen += charWidth;
  }

  return result;
}
