#!/usr/bin/env node
// Prints the input for the AI docs judge (Check docs-match-code) for one key
// doc; lib/docs-judge-input.mjs builds it. No model is called here; the
// skill's model reads it with references/docs-judge.md.
//
// Usage (run inside the audited repo, like audit.mjs):
//   node scripts/docs-judge-input.mjs <doc>            # e.g. README.md
//   node scripts/docs-judge-input.mjs <doc> --max-bytes 60000
//
// The key docs are listed in the facts at `wayfinding.docs_refs.docs`.
//
// Exit codes: 0 written; 1 bad arguments or the doc can't be read;
// 2 not inside a git repository; 3 git is not installed.

import { posix } from "node:path";
import { DEFAULT_MAX, judgeInput } from "./lib/docs-judge-input.mjs";
import { detectGit } from "./lib/detectors/utils.mjs";

function die(msg, code = 1) {
  console.error(`docs-judge-input: ${msg}`);
  process.exit(code);
}

const args = process.argv.slice(2);
let doc = null;
let maxBytes = DEFAULT_MAX;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--max-bytes") maxBytes = Number(args[++i]);
  else if (args[i].startsWith("--max-bytes="))
    maxBytes = Number(args[i].slice(12));
  else if (args[i].startsWith("-")) die(`unknown flag ${args[i]}`);
  else if (doc === null) doc = args[i];
  else die(`unexpected argument "${args[i]}"`);
}
if (!doc) die("usage: docs-judge-input.mjs <doc> [--max-bytes N]");
if (!Number.isInteger(maxBytes) || maxBytes < 1000)
  die("--max-bytes needs a whole number of at least 1000");
const repo = detectGit();
if (repo.status === "no-git") die("git is not installed or not on PATH", 3);
if (repo.status !== "ok") die("not inside a git repository", 2);
const fromRoot = posix.normalize(
  posix.relative(
    repo.root,
    posix.resolve(process.cwd().split("\\").join("/"), doc),
  ),
);
process.chdir(repo.root);
if (fromRoot.startsWith("..") || posix.isAbsolute(fromRoot))
  die(`${doc} is outside the repository`);
const out = judgeInput(fromRoot, maxBytes);
if (out == null) die(`can't read ${doc}`);
process.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
