---
name: workflow-scripting
description: Move logic out of GitHub Actions `run:` blocks into tested scripts, and prove them offline. Use when a workflow contains inline bash longer than a couple of lines, when the same `run:` block appears in more than one job or workflow, when a shell step parses or decides something (paths, names, versions, conditions), when a download or credential step has no tests, or when the user asks to make CI scripts testable, extract workflow bash, de-duplicate workflow steps, or stop pushing to test a workflow. Covers script contracts, fixtures, fake binaries on PATH, checksum verification, and safe re-wiring of jobs. Complements github-actions-pinning, which covers `uses:` refs only.
---

# Workflow scripting

A `run:` block cannot be tested except by pushing a branch. Treat the YAML as
declaration and the shell as code: if a step *decides* something, it belongs in
a file with a fixture.

## What to extract, and what to leave

Extract when the block:

- repeats — even twice inside one file is already two copies to keep in sync;
- parses or derives a value (paths, service names, versions, matrix entries);
- branches on a condition the caller relies on;
- verifies something security-relevant (checksums, signatures, permissions);
- mutates remote state (comments, issues, releases) and must be idempotent;
- is longer than about three lines.

Leave inline:

- a single command with no decision (`kustomize build`, `task check`);
- pure Git plumbing (`git config user.name ...`);
- one-line `echo "k=v" >> "$GITHUB_OUTPUT"`;
- `uses:` references. Those are pinned separately — see `github-actions-pinning`.

## Where the files go

Follow the repository. If it has no convention, use:

```
scripts/ci/<verb>-<thing>.sh       # the logic, one concern per file
scripts/verify/test-<thing>.sh     # fixtures for that file
```

Then add the entry point the repo already documents (`task ci`, `make ci`,
`just ci`) so a contributor runs the same command CI runs. One script per
concern: a `--list`-style dispatch table, not a do-everything blob.

## Script contract

```bash
#!/usr/bin/env bash
# tool.sh — one sentence on what it decides.
#
# Usage:
#   tool.sh [--dry-run] <arg>
#   tool.sh --help
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

usage() { awk 'NR==1{next} /^#/{sub(/^# ?/,""); print; next} {exit}' "${BASH_SOURCE[0]}"; }
die()   { printf 'tool: %s\n' "$*" >&2; exit 1; }
usage_bad() { printf 'tool: %s\n' "$*" >&2; usage >&2; exit 2; }
```

- Resolve the repository root from `$BASH_SOURCE`; never assume the working
  directory the runner happens to use.
- `--help` prints the header comment, so usage lives with the code and cannot
  rot in a wiki.
- Exit `2` for a usage error and `1` for a failed operation. A typo must not
  look like a red build.
- `--dry-run` for anything that downloads or writes: it prints the resolved
  URL, version, or target so the fixture can assert it without a network.
- Expose one environment override as the test seam (a base URL, an output
  directory, a `PATH`). Prefer that over a mocking framework.
- Fail closed. No `|| true` around a verification, no `2>/dev/null` that hides
  why a check failed.
- `mktemp -d` plus `trap 'rm -rf "$work"' EXIT` for scratch space.

## Test contract

The suite must run with no network, no credentials, and no live service.

- **Fixtures over mocks.** Pipe a string into a stdin filter, compare stdout and
  exit code exactly.
- **Fake binaries on `PATH`** for CLI dependencies (`gh`, `kubectl`, `docker`).
  The fake records its arguments and answers from an env var, so both branches
  are reachable:

```bash
cat > "${TMP}/bin/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${GH_LOG:?}"
case " $* " in
  *" --jq "*) [ -n "${GH_EXISTING:-}" ] && printf '%s\n' "${GH_EXISTING}"; exit 0 ;;
esac
exit 0
EOF
chmod +x "${TMP}/bin/gh"
```

- **Prove the refusals, not just the happy path.** For a downloader: build a
  real archive in a temp directory, point the base URL at `file://…`, then
  assert that a tampered archive and an absent checksum entry both fail *and*
  install nothing.
- **Name each case after the behaviour** (`"a sibling directory with the same
  prefix"`), not after the function.
- Count the checks and exit non-zero if any failed; a fixture that silently
  skips looks green.

## Verification of downloads

`grep "$archive" checksums.txt | sha256sum -c -` verifies **nothing** when the
grep matches nothing: an empty pipeline is a success. Check for the entry first
and keep the two failures distinct, because "not verified" and "verified and
wrong" mean different things:

```bash
line="$(awk -v a="$archive" '{n=$2; sub(/^\*/, "", n); if (n==a) {print; f=1}} END{exit(f?0:1)}' "$sums")" \
  || die "no checksum entry for ${archive}; refusing to install"
( cd "$dir" && printf '%s\n' "$line" | sha256sum -c - ) >/dev/null \
  || die "checksum mismatch for ${archive}; refusing to install"
```

Keep every version in one pin file (a `tools.env` sourced by the script) and
read it there. A version duplicated in YAML drifts the first time someone bumps
one copy.

## Re-wiring the workflow

- Replace the block with one line and keep the step name, so logs stay
  recognisable.
- Do **not** rename a job that branch protection requires as a check.
- A new job needs its own toolchain. If it runs `task`, install `task` in that
  job; runners do not have it.
- New jobs should reuse `uses:` refs already pinned in the file. A lockfile of
  action SHAs only changes when the set of refs changes; if you add one, re-run
  the generator rather than hand-editing the lock.
- Put the fixtures on the pull-request path — a step in an existing PR workflow
  or a new job. Tests that only run on `workflow_dispatch` never gate anything.

## Traps

- `gh api --jq` takes a jq *program*, not arguments. To filter on a runtime
  value, escape it into the expression (or use `env.X`); you cannot pass
  `--arg`.
- `gh api --paginate` concatenates pages, so the result is not one JSON
  document. Keep filtering inside `--jq`; do not pipe it into a parser.
- Quote `${{ … }}` when interpolating into a shell command, even when the value
  looks path-like.
- Posting a comment is not idempotent. Upsert by a stable hidden marker and pick
  the first match.
- A workflow step's default shell is `bash -e` **without** `pipefail`. Set
  `pipefail` inside the script; do not rely on the block that called it.
- YAML folds a plain `run:` scalar's continuation lines into spaces. `run: ./x \`
  followed by `--flag` on the next line reaches the shell as one argument with a
  leading space. A multi-line command needs `run: |`. On a `continue-on-error`
  step this failure is invisible, so assert it: reject any plain `run:` that ends
  in a backslash or continues on a deeper-indented line.

## Checklist

- [ ] Every repeated or deciding block is a script; YAML is one line per step.
- [ ] The script has `set -euo pipefail`, `--help`, distinct exit codes, and a
      `--dry-run` if it reaches the network.
- [ ] A fixture file exists, runs offline, and covers at least one refusal.
- [ ] One documented command runs the fixtures, and a pull request runs it.
- [ ] No job, step, or required-check name changed by accident.
- [ ] Versions still come from one pin file, and every download is verified.
