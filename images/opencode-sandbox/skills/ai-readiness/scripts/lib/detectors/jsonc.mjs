// JSON.parse, retrying with `//` / `/* */` comments and trailing commas removed
// (VS Code, Gemini settings and tsconfig are JSONC). Returns null for null
// text or when both parses fail.
//
// This module imports nothing: inventory.mjs and mcp.mjs both use it, and
// importing one from the other reorders module loading and breaks it.
export function parseJsonc(text) {
  if (text == null) return null;
  try { return JSON.parse(text); } catch { /* fall through */ }
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i === -1) break;
      i++;
    } else {
      out += c;
    }
  }
  try { return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1")); } catch { return null; }
}
