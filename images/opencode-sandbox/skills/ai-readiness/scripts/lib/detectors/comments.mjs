// Comments in source files, blanked so a pattern scan reads only code: an env
// read quoted in a comment (`// reads process.env.DATABASE_URL`) isn't a read.

// Files whose comments start with `#`; PHP takes both `#` and the C forms.
const HASH_EXT = new Set(["py", "rb", "ex", "exs", "sh", "bash", "zsh", "php"]);
const SLASH_FREE = new Set(["py", "rb", "ex", "exs", "sh", "bash", "zsh"]);
// JavaScript and TypeScript, whose regex literals can hold quotes.
const JS_EXT_RE = /^(?:m?[jt]sx?|c[jt]s)$/;
// A `/` after one of these (or at the start) opens a regex literal, not a division.
const BEFORE_REGEX = new Set([..."(,=:[!&|?{};+-*%<>~^"]);

// The text with every comment replaced by spaces, newlines kept, so offsets
// and line numbers still match the original. `//` and `/* */` count in
// C-family files, `#` in Python, Ruby, Elixir and shell, both in PHP. Quoted
// strings are skipped, so "http://x" stays code; ' and " strings end at a
// newline, so a stray quote (a Rust lifetime, an apostrophe) can't hide the
// rest of the file. In JavaScript and TypeScript a regex literal is skipped
// too, so the backtick in /["'`]/ doesn't open a string.
export function blankComments(text, path = "") {
  const ext = (path.match(/\.([^./\\]+)$/)?.[1] ?? "").toLowerCase();
  const hash = HASH_EXT.has(ext);
  const slash = !SLASH_FREE.has(ext);
  const js = JS_EXT_RE.test(ext);
  // The last character before i that isn't whitespace, or "" at the start.
  const prevSig = (i) => {
    let k = i - 1;
    while (k >= 0 && /\s/.test(text[k])) k--;
    return k < 0 ? "" : text[k];
  };
  // The index just past a regex literal opening at i, or -1 if the line ends first.
  const regexEnd = (i) => {
    let cls = false;
    for (let k = i + 1; k < text.length; k++) {
      const c = text[k];
      if (c === "\n") return -1;
      if (c === "\\") k++;
      else if (cls) cls = c !== "]";
      else if (c === "[") cls = true;
      else if (c === "/") return k + 1;
    }
    return -1;
  };
  const out = text.split("");
  const blank = (from, to) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  const lineEnd = (from) => {
    const j = text.indexOf("\n", from);
    return j === -1 ? text.length : j;
  };
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote || (ch === "\n" && quote !== "`")) quote = null;
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (js && ch === "/" && text[i + 1] !== "/" && text[i + 1] !== "*") {
      const p = prevSig(i);
      const r = p === "" || BEFORE_REGEX.has(p) || /\b(?:return|typeof|case|in|of)$/.test(text.slice(Math.max(0, i - 8), i).trimEnd()) ? regexEnd(i) : -1;
      if (r !== -1) {
        i = r - 1;
        continue;
      }
    }
    let end = -1;
    if (slash && ch === "/" && text[i + 1] === "/") end = lineEnd(i);
    else if (slash && ch === "/" && text[i + 1] === "*") {
      const j = text.indexOf("*/", i + 2);
      end = j === -1 ? text.length : j + 2;
    } else if (hash && ch === "#") end = lineEnd(i);
    if (end === -1) continue;
    blank(i, end);
    i = end - 1;
  }
  return out.join("");
}
