/**
 * The characters a control plane refuses in what it shows: C0 and C1 controls, and the two Unicode
 * line separators. A device reading with one in a name, a path or a reason is refused whole, so
 * `device push` keeps them out of what it sends.
 */
export function hasControl(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) as number;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}
