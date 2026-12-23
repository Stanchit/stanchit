/**
 * JSON with comments and trailing commas, which VS Code reads its own configuration as (`jsonc`),
 * read without a dependency of its own.
 *
 * Each comment and each trailing comma becomes spaces, line breaks kept, and the rest is handed to
 * `JSON.parse`, so a position in an error message is still a position in the file. Text inside a
 * string is never touched: `//` in a URL is not a comment. Every pass is one walk over the text.
 */

/** Past the end of the string whose opening quote is at `open`; a string left open runs to the end. */
function pastString(text: string, open: number): number {
  for (let index = open + 1; index < text.length; index += 1) {
    if (text[index] === "\\") index += 1;
    else if (text[index] === '"') return index + 1;
  }
  return text.length;
}

const blank = (text: string): string => text.replace(/[^\r\n]/g, " ");

function withoutComments(text: string): string {
  const parts: string[] = [];
  let kept = 0;
  let index = 0;
  while (index < text.length) {
    if (text[index] === '"') {
      index = pastString(text, index);
      continue;
    }
    let end = -1;
    if (text.startsWith("//", index)) {
      end = index + 2;
      while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end += 1;
    } else if (text.startsWith("/*", index)) {
      const close = text.indexOf("*/", index + 2);
      // Never closed: left as it is, for JSON.parse to say where.
      if (close < 0) break;
      end = close + 2;
    }
    if (end < 0) {
      index += 1;
      continue;
    }
    parts.push(text.slice(kept, index), blank(text.slice(index, end)));
    kept = index = end;
  }
  parts.push(text.slice(kept));
  return parts.join("");
}

function withoutTrailingCommas(text: string): string {
  const parts: string[] = [];
  let kept = 0;
  let index = 0;
  while (index < text.length) {
    if (text[index] === '"') {
      index = pastString(text, index);
      continue;
    }
    if (text[index] === ",") {
      let next = index + 1;
      while (next < text.length && /\s/.test(text[next]!)) next += 1;
      if (text[next] === "]" || text[next] === "}") {
        parts.push(text.slice(kept, index), " ");
        kept = index + 1;
      }
    }
    index += 1;
  }
  parts.push(text.slice(kept));
  return parts.join("");
}

/** `JSON.parse` that also takes comments and trailing commas. Throws as `JSON.parse` does. */
export function parseJsonc(text: string): unknown {
  return JSON.parse(withoutTrailingCommas(withoutComments(text)));
}

/** `JSON.parse` that also takes comments, and nothing else: Gemini CLI strips comments and refuses a trailing comma. */
export function parseJsonWithComments(text: string): unknown {
  return JSON.parse(withoutComments(text));
}

/** A leading byte order mark, which is not JSON, taken off. */
export function withoutBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Where strict JSON first goes wrong in `text`, as an offset, or nothing when it does not or cannot
 * be told. One walk with a stack of its own, so a deeply nested file cannot exhaust the call stack.
 */
function jsonErrorOffset(text: string): number | undefined {
  const number = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  const stack: string[] = [];
  let at = 0;
  const space = () => {
    while (at < text.length && (text[at] === " " || text[at] === "\t" || text[at] === "\n" || text[at] === "\r")) at += 1;
  };
  /** Past a string whose opening quote is at `at`, or false where it goes wrong. */
  const string = (): boolean => {
    at += 1;
    while (at < text.length) {
      const code = text.charCodeAt(at);
      if (code === 0x22) {
        at += 1;
        return true;
      }
      if (code < 0x20) return false;
      if (code === 0x5c) {
        const escaped = text[at + 1];
        if (escaped === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(at + 2, at + 6))) return false;
          at += 6;
          continue;
        }
        if (escaped === undefined || !'"\\/bfnrt'.includes(escaped)) return false;
        at += 2;
        continue;
      }
      at += 1;
    }
    return false;
  };
  /** A key and its colon, at `at`, or false where it goes wrong. */
  const key = (): boolean => {
    space();
    if (text[at] !== '"' || !string()) return false;
    space();
    if (text[at] !== ":") return false;
    at += 1;
    return true;
  };
  let value = true;
  for (;;) {
    space();
    if (value) {
      const character = text[at];
      if (character === "{") {
        at += 1;
        space();
        if (text[at] === "}") {
          at += 1;
          value = false;
          continue;
        }
        stack.push("}");
        if (!key()) return at;
        continue;
      }
      if (character === "[") {
        at += 1;
        space();
        if (text[at] === "]") {
          at += 1;
          value = false;
          continue;
        }
        stack.push("]");
        continue;
      }
      if (character === '"') {
        if (!string()) return at;
        value = false;
        continue;
      }
      number.lastIndex = at;
      const matched = number.exec(text);
      if (matched !== null) {
        at += matched[0].length;
        value = false;
        continue;
      }
      const literal = ["true", "false", "null"].find((word) => text.startsWith(word, at));
      if (literal === undefined) return at;
      at += literal.length;
      value = false;
      continue;
    }
    const closing = stack[stack.length - 1];
    if (closing === undefined) return at < text.length ? at : undefined;
    if (text[at] === closing) {
      stack.pop();
      at += 1;
      continue;
    }
    if (text[at] !== ",") return at;
    at += 1;
    if (closing === "}" && !key()) return at;
    value = true;
  }
}

/**
 * Why a JSON file did not parse, by line and column, and never quoting it. `JSON.parse`'s own
 * message can carry the text around the fault, and a config file holds credentials, while the
 * reason is printed in CI logs, in `--json` and SARIF, and in a pull request comment. Only the
 * parser's wording that names no text is kept; the position is worked out here when it gives none.
 */
export function jsonReason(error: unknown, text: string): string {
  const message = error instanceof Error ? error.message : String(error);
  const positioned = /^([A-Za-z ,':{}[\]-]+?) (?:in|after) JSON at position (\d+)/.exec(message);
  const described = positioned !== null && !positioned[1]!.startsWith("Unexpected token") ? positioned[1]! : /^Unexpected end of JSON input/.test(message) ? "Unexpected end of input" : "Unexpected character";
  const offset = positioned !== null ? Number(positioned[2]) : /^Unexpected end of JSON input/.test(message) ? text.length : jsonErrorOffset(text);
  if (offset === undefined) return described;
  const before = text.slice(0, offset);
  const line = before.split("\n").length;
  return `${described} (line ${line}, column ${offset - before.lastIndexOf("\n")})`;
}
