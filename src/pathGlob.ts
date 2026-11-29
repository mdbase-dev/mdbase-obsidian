type CompiledSegment = string | SegmentToken[];

// Type and exclusion rules reuse the same patterns across a vault scan.
const compiledPatterns = new Map<string, CompiledSegment[]>();
const maxCachedPatterns = 256;
const maxCachedPatternLength = 4096;

/**
 * Portable mdbase path globs (spec Chapter 02, "Path Globs").
 *
 * `*` and `?` match within one path component, `[...]` matches one character
 * from a set or range (`[!...]` negates), and `**` as a whole component
 * matches zero or more components. Matching is case-sensitive over Unicode
 * code points and always covers the complete collection-relative path.
 */
export function portableGlobMatch(pattern: string, path: string): boolean {
  let compiled = compiledPatterns.get(pattern);
  if (!compiled) {
    compiled = pattern.split("/").map((part) =>
      part === "**" || !/[?*[]/.test(part) ? part : segmentTokens([...part]));
    // Large patterns still match, but their tokens are released after the call.
    if (pattern.length <= maxCachedPatternLength) {
      if (compiledPatterns.size >= maxCachedPatterns) compiledPatterns.clear();
      compiledPatterns.set(pattern, compiled);
    }
  }
  return matchComponents(path.split("/"), compiled);
}

/** Retry only the most recent wildcard, not every possible suffix recursively. */
function matchComponents(path: string[], pattern: CompiledSegment[]): boolean {
  let text = 0;
  let token = 0;
  let star = -1;
  let retry = 0;
  while (text < path.length) {
    if (pattern[token] === "**") {
      star = token++;
      retry = text;
    } else if (token < pattern.length && matchSegment(path[text], pattern[token])) {
      text++;
      token++;
    } else if (star >= 0) {
      token = star + 1;
      text = ++retry;
    } else return false;
  }
  while (pattern[token] === "**") token++;
  return token === pattern.length;
}

interface CharacterClass {
  negated: boolean;
  ranges: Array<[number, number]>;
}
type SegmentToken = string | CharacterClass;

function matchSegment(value: string, tokens: CompiledSegment): boolean {
  if (typeof tokens === "string") return value === tokens;
  // Globstar retries can test several directory names against a filename rule.
  const first = tokens[0];
  if (typeof first === "string" && first !== "*" && first !== "?" && !value.startsWith(first)) return false;
  const text = [...value];
  let character = 0;
  let token = 0;
  let star = -1;
  let retry = 0;
  while (character < text.length) {
    if (tokens[token] === "*") {
      star = token++;
      retry = character;
    } else if (matchesCharacter(tokens[token], text[character])) {
      character++;
      token++;
    } else if (star >= 0) {
      token = star + 1;
      character = ++retry;
    } else return false;
  }
  while (tokens[token] === "*") token++;
  return token === tokens.length;
}

function matchesCharacter(token: SegmentToken | undefined, character: string): boolean {
  if (token === undefined) return false;
  if (typeof token === "string") return token === "?" || token === character;
  const point = codePoint(character);
  return token.ranges.some(([low, high]) => low <= point && point <= high) !== token.negated;
}

function segmentTokens(pattern: string[]): SegmentToken[] {
  const tokens: SegmentToken[] = [];
  for (let index = 0; index < pattern.length;) {
    const parsed = pattern[index] === "[" ? parseClass(pattern, index + 1) : undefined;
    if (parsed) {
      tokens.push(parsed.token);
      index = parsed.after;
    } else tokens.push(pattern[index++]);
  }
  return tokens;
}

/** Parse after `[`. An incomplete class remains literal, as the spec requires. */
function parseClass(pattern: string[], start: number): { token: CharacterClass; after: number } | undefined {
  const negated = pattern[start] === "!";
  const ranges: Array<[number, number]> = [];
  let index = start + (negated ? 1 : 0);
  let first = true;
  while (index < pattern.length) {
    const c = pattern[index];
    if (c === "]" && !first) return { token: { negated, ranges }, after: index + 1 };
    if (index + 2 < pattern.length && pattern[index + 1] === "-" && pattern[index + 2] !== "]") {
      ranges.push([codePoint(c), codePoint(pattern[index + 2])]);
      index += 3;
    } else {
      ranges.push([codePoint(c), codePoint(c)]);
      index++;
    }
    first = false;
  }
  return undefined;
}

/** The code point of a one-character string produced by spreading a string. */
function codePoint(character: string): number {
  return character.codePointAt(0) ?? 0;
}
