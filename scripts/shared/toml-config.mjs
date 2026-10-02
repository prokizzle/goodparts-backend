/**
 * A minimal TOML section reader for `supabase/config.toml`: enough of the grammar to answer
 * "which assignments and table headers are ACTIVE in this file", and nothing more.
 *
 * Shared by `check-supabase-config.test.mjs` (Storage limits, bucket ownership) and
 * `check-auth-config.mjs` (SMS confirmations, GOO-828). It was extracted from the first when
 * the second needed it, so both guards read the file the same way.
 *
 * Two hand-rolled line regexes used to do this — one for `file_size_limit`, one for
 * `[storage.buckets.<name>]` — and both only recognised the bare-key spelling. TOML also
 * allows quoted key segments and a trailing inline comment, so
 * `[storage.buckets."entry-audio"]` or `[storage.buckets.entry-audio] # live bucket`
 * redeclares the bucket while a guard keyed on the bare spelling still passes. A guard that
 * a valid rewrite of the same config walks straight past is worse than no guard: it reports
 * green for a file it never actually read.
 *
 * Parsing the whole of TOML would mean a dependency; these scripts deliberately run on bare
 * `node:test` with none. This covers the shape config.toml is actually written in: line
 * comments, table headers, and key/value assignments; the lines inside a multi-line string or
 * array are skipped as value text. Callers that need a value
 * to be present must fail closed when it is not found, since an inline table or a multi-line
 * value is a spelling this reader does not see.
 */

/**
 * Drops an inline `#` comment, ignoring a `#` that sits inside a quoted string.
 *
 * `allowed_mime_types = ["audio/wav"]` has no `#`, but a value legitimately can, and cutting
 * at the first one regardless would silently truncate the line rather than fail loudly.
 */
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

const SIMPLE_ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };

/**
 * Decodes the basic-string escape whose letter is at `key[start]`, returning the text and how
 * many characters after the backslash it used. `\u0072emotes` is the key `remotes` to the CLI,
 * so a guard that kept `u0072emotes` would walk past it (Copilot on #785).
 */
function decodeEscape(key, start) {
  const letter = key[start];
  const width = { u: 4, U: 8 }[letter];
  if (width) {
    const hex = key.slice(start + 1, start + 1 + width);
    if (/^[0-9a-fA-F]+$/.test(hex) && hex.length === width) {
      return { text: String.fromCodePoint(Number.parseInt(hex, 16)), length: width + 1 };
    }
  }
  return { text: SIMPLE_ESCAPES[letter] ?? letter, length: 1 };
}

/**
 * Splits a dotted TOML key into its segments, unquoting each one.
 *
 * `storage.buckets."entry-audio"` and `storage . buckets . entry-audio` are the same key as
 * `storage.buckets.entry-audio`, so all three must normalise to the same segments.
 */
function splitDottedKey(key) {
  const segments = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < key.length; i += 1) {
    const ch = key[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < key.length) {
        const { text, length } = decodeEscape(key, i + 1);
        current += text;
        i += length;
      } else if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '.') {
      segments.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  segments.push(current.trim());
  return segments;
}

/**
 * Active table headers and assignments, in file order.
 *
 * Returns `{ tables, assignments }`: `tables` is one entry per `[header]` with its normalised
 * key segments, `assignments` one per `key = value` with the segments of its full path, the
 * inner text of a quoted value (`value`, `''` when the value is not a quoted string) and the
 * value as written, comment stripped and trimmed (`raw`: `true`, `"5s"`, `30`).
 */
export function parseToml(text) {
  const tables = [];
  const assignments = [];
  let currentTable = [];
  // While inside a multi-line value, the text that ends it: a `"""`/`'''` delimiter, or `]` for
  // an array whose brackets are still open (with the open count).
  let continuation = null;

  text.split('\n').forEach((raw, index) => {
    if (continuation) {
      continuation = continueMultiline(continuation, raw);
      return;
    }

    const line = stripComment(raw).trim();
    if (line === '') return;

    const header = /^\[\[?([^\]]+)\]\]?$/.exec(line);
    if (header) {
      currentTable = splitDottedKey(header[1]);
      tables.push({ line: index + 1, segments: currentTable });
      return;
    }

    const assignment = /^(.+?)\s*=\s*(.*)$/.exec(line);
    if (!assignment) return;
    assignments.push({
      line: index + 1,
      segments: [...currentTable, ...splitDottedKey(assignment[1])],
      value: assignment[2].match(/^"([^"]*)"/)?.[1] ?? '',
      raw: assignment[2].trim(),
    });
    continuation = openMultiline(raw.slice(raw.indexOf('=') + 1));
  });

  return { tables, assignments };
}

const TRIPLE_QUOTES = ['"""', "'''"];

/**
 * The multi-line value an assignment's value text opens, or null when it ends on its line.
 *
 * Lines inside a multi-line string or array are value text, not assignments: a template whose
 * body reads `enable_confirmations = true` must not count as setting the key (Copilot on #783).
 */
function openMultiline(valueText) {
  const value = valueText.trimStart();
  const delimiter = TRIPLE_QUOTES.find((quote) => value.startsWith(quote));
  if (delimiter) {
    return value.indexOf(delimiter, delimiter.length) === -1 ? { delimiter } : null;
  }
  if (value.startsWith('[')) {
    const depth = bracketDepth(stripComment(value), 0);
    return depth > 0 ? { depth } : null;
  }
  return null;
}

/** The state after one more line of a multi-line value; null once the value has closed. */
function continueMultiline(state, line) {
  if (state.delimiter) return line.includes(state.delimiter) ? null : state;
  const depth = bracketDepth(stripComment(line), state.depth);
  return depth > 0 ? { depth } : null;
}

/**
 * Open-bracket count after `text`, ignoring brackets inside quoted strings.
 *
 * Like `stripComment` and `splitDottedKey`, a backslash inside a basic (`"`) string escapes the
 * next character, so `"a\"]"` does not close the string early; literal (`'`) strings have no
 * escapes.
 */
function bracketDepth(text, start) {
  let depth = start;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
    }
  }
  return depth;
}
