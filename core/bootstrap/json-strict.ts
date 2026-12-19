/**
 * Strict JSON parser: rejects duplicate object keys and trailing content.
 *
 * `JSON.parse` silently keeps the last duplicate key. A configuration file
 * with two `managed-vaults` keys is ambiguous, so it must be refused instead of
 * being replaced by an empty configuration or a guess.
 */
export class JsonSyntaxError extends Error {}

const escapeRe = /["\\/bfnrt]/;

export function parseJsonStrict(text: string): unknown {
  let index = 0;
  const source = text;

  function fail(message: string): never {
    throw new JsonSyntaxError(`${message} at offset ${index}`);
  }

  function skipWhitespace(): void {
    while (index < source.length) {
      const ch = source[index];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") index += 1;
      else break;
    }
  }

  function parseString(): string {
    if (source[index] !== '"') fail("expected string");
    index += 1;
    let result = "";
    while (index < source.length) {
      const ch = source[index]!;
      if (ch === '"') {
        index += 1;
        return result;
      }
      if (ch === "\\") {
        index += 1;
        const esc = source[index];
        if (esc === undefined) fail("unterminated escape");
        if (esc === "u") {
          const hex = source.slice(index + 1, index + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("invalid unicode escape");
          result += String.fromCharCode(Number.parseInt(hex, 16));
          index += 5;
          continue;
        }
        if (!escapeRe.test(esc)) fail(`invalid escape \\${esc}`);
        const map: Record<string, string> = {
          '"': '"',
          "\\": "\\",
          "/": "/",
          b: "\b",
          f: "\f",
          n: "\n",
          r: "\r",
          t: "\t",
        };
        result += map[esc] ?? esc;
        index += 1;
        continue;
      }
      if (ch < " ") fail("control character in string");
      result += ch;
      index += 1;
    }
    fail("unterminated string");
  }

  function parseNumber(): number {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(source.slice(index));
    if (!match) fail("invalid number");
    index += match[0].length;
    return Number(match[0]);
  }

  function parseObject(): Record<string, unknown> {
    index += 1;
    const result: Record<string, unknown> = {};
    const seen = new Set<string>();
    skipWhitespace();
    if (source[index] === "}") {
      index += 1;
      return result;
    }
    while (true) {
      skipWhitespace();
      const key = parseString();
      if (seen.has(key)) fail(`duplicate key ${JSON.stringify(key)}`);
      seen.add(key);
      skipWhitespace();
      if (source[index] !== ":") fail("expected ':'");
      index += 1;
      result[key] = parseValue();
      skipWhitespace();
      const next = source[index];
      if (next === ",") {
        index += 1;
        continue;
      }
      if (next === "}") {
        index += 1;
        return result;
      }
      fail("expected ',' or '}'");
    }
  }

  function parseArray(): unknown[] {
    index += 1;
    const result: unknown[] = [];
    skipWhitespace();
    if (source[index] === "]") {
      index += 1;
      return result;
    }
    while (true) {
      result.push(parseValue());
      skipWhitespace();
      const next = source[index];
      if (next === ",") {
        index += 1;
        continue;
      }
      if (next === "]") {
        index += 1;
        return result;
      }
      fail("expected ',' or ']'");
    }
  }

  function parseValue(): unknown {
    skipWhitespace();
    const ch = source[index];
    if (ch === "{") return parseObject();
    if (ch === "[") return parseArray();
    if (ch === '"') return parseString();
    if (source.startsWith("true", index)) {
      index += 4;
      return true;
    }
    if (source.startsWith("false", index)) {
      index += 5;
      return false;
    }
    if (source.startsWith("null", index)) {
      index += 4;
      return null;
    }
    return parseNumber();
  }

  const value = parseValue();
  skipWhitespace();
  if (index !== source.length) fail("trailing content");
  return value;
}
