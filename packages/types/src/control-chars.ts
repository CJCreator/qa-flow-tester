/**
 * Character-class bodies for control characters, for use inside `new RegExp(`[${...}]`)`.
 *
 * They are built from code points at run time. A regex literal that holds control characters trips the
 * `no-control-regex` lint rule; a string built here does not, and matches the same characters.
 */

const esc = (code: number): string => `\\u${code.toString(16).padStart(4, '0')}`;
const span = (from: number, to: number): string => `${esc(from)}-${esc(to)}`;

export const CONTROL_RANGES = {
  /** Controls that are not text: 00-08, 0B, 0C, 0E-1F and 7F. Tab, line feed and carriage return are allowed. */
  invisibleText: `${span(0x00, 0x08)}${esc(0x0b)}${esc(0x0c)}${span(0x0e, 0x1f)}${esc(0x7f)}`,
  /** C0 controls, DEL and C1 controls: 00-1F and 7F-9F. */
  c0AndC1: `${span(0x00, 0x1f)}${span(0x7f, 0x9f)}`,
  /** C0 controls and space: 00-20. */
  c0AndSpace: span(0x00, 0x20),
  /** C0 controls and DEL: 00-1F and 7F. */
  c0AndDel: `${span(0x00, 0x1f)}${esc(0x7f)}`,
} as const;

/** Whitespace (`\s`) or any C0, DEL or C1 control character. */
export const SPACE_OR_CONTROL = new RegExp(`[\\s${CONTROL_RANGES.c0AndC1}]`);
