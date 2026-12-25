/**
 * Deliberate, bounded policy, not all Cf/Mn/default-ignorable characters.
 * Reject rather than erase: bidi and variation controls may carry meaning.
 * See docs/client-name-unicode-policy.md.
 * This module is browser-safe: do not import database/runtime dependencies.
 */
export const CLIENT_NAME_FORBIDDEN_RANGES = [
  [0x00ad, 0x00ad], // soft hyphen
  [0x034f, 0x034f], // combining grapheme joiner
  [0x061c, 0x061c], // Arabic letter mark
  [0x180e, 0x180e], // Mongolian vowel separator
  [0x200e, 0x200f], // direction marks
  [0x202a, 0x202e], // bidi embedding/override
  [0x2061, 0x2064], // invisible mathematical operators
  [0x2066, 0x206f], // bidi isolates and deprecated format controls
  [0xfe00, 0xfe0f], // variation selectors
  [0xe0100, 0xe01ef], // supplementary variation selectors
] as const;

const pattern = new RegExp(`[${CLIENT_NAME_FORBIDDEN_RANGES.map(
  ([start, end]) => `\\u{${start.toString(16)}}-\\u{${end.toString(16)}}`,
).join("")}]`, "u");

export function clientNamePolicyError(value: string): string | null {
  const character = value.match(pattern)?.[0];
  if (!character) return null;
  const code = character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
  return `Название клиента содержит недопустимый невидимый символ U+${code}. Удалите его или замените название явно, без скрытого форматирования.`;
}

const sqlEscape = (code: number) =>
  `\\${code > 0xffff ? "+" : ""}${code.toString(16).toUpperCase().padStart(code > 0xffff ? 6 : 4, "0")}`;

export const CLIENT_NAME_FORBIDDEN_SQL_PATTERN =
  `U&'[${CLIENT_NAME_FORBIDDEN_RANGES.map(([start, end]) =>
    start === end ? sqlEscape(start) : `${sqlEscape(start)}-${sqlEscape(end)}`,
  ).join("")}]'`;
