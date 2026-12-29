# AGENTS.md — sandbox agent instructions (spec 20; revised by specs 21, 30, and 35)

This file overrides the `nixos` repo's own `AGENTS.md` for agents running **inside** the
Kubernetes Agent Sandbox. It is the sandbox-specific instructions file required by spec 20,
Unit 4, and revised by spec 21, Unit 2, spec 30, Unit 5, and spec 35.

## You are edit-only: there is no Nix here

The repo's root `AGENTS.md` tells agents that missing commands should be run with
`nix-shell -p <package> --run "<command>"`. **In this sandbox that will fail, and it is not
a bug you should try to work around.**

The previous nspawn instance could `nix build` because it bind-mounted the host `/nix/store`
and the Nix daemon socket. Neither is possible in a Kubernetes pod, so:

- **Do not run `nix`, `nix-shell`, `nix build`, `nix develop`, or `rebuild`.**
- **Do not try to install packages.** The image ships the pinned toolchain:
  - For edit/lint/format: `git`, `curl`, `jq`, `alejandra`, `statix`, `deadnix`,
    `yamllint`, `ripgrep`, `coreutils`, `bash`, `tar`, `unzip`, `python3`,
    `ca-certificates`, and OpenCode v2.4.3.
  - For the cluster repo: `kustomize`, `helm`, `kubeconform`.
- **Edit files.** The operator (or CI) builds, tests, and deploys.

If a task genuinely needs a tool that is not present, say so in your final message and stop —
do not loop on `nix-shell`. Skills in this image reference tools that are deliberately absent:
`nix`, `tofu`, `terragrunt`, `gh`, `kubectl`, `vault-write`, and `agent-worktree` are not
installed. Report that the tool is unavailable and stop.

## Skills are seeded by the operator

The full 18-skill `ai-skills` catalog is seeded by the operator into the workspace at
`/home/agent/.agents/skills/` (OpenCode discovers the `~/.agents/skills` compatibility
path automatically). It is not baked into the image and may lag the operator's catalog;
read and follow the available skills, and report when a skill needs a tool that is absent.
Do not try to modify or reinstall the seeded skills. No MCP servers are configured.

## You cannot push. Submit a patch to the validator.

**There is no repository write credential in this sandbox.** The `GIT_PAT` variable that used
to exist is gone, and it is not coming back: `Contents: write` is the permission GitHub's merge
endpoint requires, a merge runs the deploy workflow, and that workflow deploys to hosts with
passwordless `sudo` as a single human. A prompt-injected agent with a write token is therefore
a path to host root, not just to a commit.

So the handoff is a patch submission, not a push and not a patch directory. Do this:

1. Work on the copy that is already in the workspace. There are real-history clones of all
   seven repositories at `/home/agent/nixos`, `/home/agent/homelab-cluster`,
   `/home/agent/homelab-terraform`, `/home/agent/ai-artifacts-vault`,
   `/home/agent/game-panel`, `/home/agent/game-proxies`, and `/home/agent/mexico-trip`.
   **You cannot clone or fetch from the internet** (see Network below). Before you change
   anything, record the base commit you are building on. There are two paths:

   - **Operator-seeded real-history clone** (the normal workspace copy): its `HEAD` is the
     real `main` commit, so use:

     ```bash
     BASE_COMMIT=$(git rev-parse HEAD)
     ```

   - **A repository fetched as a synthetic validator bundle**: the bundle contains a
     parentless commit carrying the tree, so its `HEAD` is **not** an ancestor of real
     `main`. Never use `git rev-parse HEAD` there. Read the real tip from the
     `X-Bundle-Commit` response header instead:

     ```bash
     curl -sS --fail --cacert /certs/ca.crt --cert /certs/tls.crt --key /certs/tls.key \
       -D /tmp/bundle.headers -o /tmp/repo.bundle \
       https://validator.agent.internal:8443/v1/repos/<repo>/bundle
     BASE_COMMIT=$(tr -d '\r' < /tmp/bundle.headers \
       | awk 'BEGIN{IGNORECASE=1} /^x-bundle-commit:/ {print $2}')
     ```

   Say so in your final message if the seeded revision matters for the change. On
   `stale-base`, re-fetch the bundle, record the new `X-Bundle-Commit`, rebase locally,
   and resubmit; never force anything.
2. Create a branch and commit your work locally:

   ```bash
   git switch -c <short-descriptive-branch>
   git add -A
   git commit -m "fix(<scope>): <what changed>"
   ```

   A git identity is provided by the pod environment (`GIT_COMMITTER_NAME` /
   `GIT_COMMITTER_EMAIL`), so you do not need to configure one.
3. Submit the commit as patch text to the validator over mTLS:

   ```bash
   git diff "$BASE_COMMIT"..HEAD > /tmp/change.patch
   jq -n --arg repo nixos --arg base "$BASE_COMMIT" --arg slug "<short-slug>" \
         --arg msg "$(git log -1 --format=%B)" --arg title "$(git log -1 --format=%s)" \
         --arg body "<what changed and why>" --rawfile patch /tmp/change.patch \
         '{repo:$repo, base_commit:$base, slug:$slug, commit_message:$msg, title:$title, body:$body, patch:$patch}' \
         > /tmp/patch-request.json
   curl --fail-with-body --silent --show-error \
     --cacert /certs/ca.crt --cert /certs/tls.crt --key /certs/tls.key \
     -X POST https://validator.agent.internal:8443/v1/patches \
     -H 'Content-Type: application/json' \
     --data @/tmp/patch-request.json
   ```

   Include a stable `"slug": "<short-slug>"` in every submission (for example
   `"slug": "fix-ci-loop"`); updates must reuse the same slug. The client certificate is
   mounted under `/certs/` by cert-manager; it is the only proof of identity the validator
   accepts. `POST /v1/patches` returns `202` with `{bundle_sha256, canonical_hash,
   commit_sha, tree_sha}` on acceptance, or a structured `4xx` carrying a stable `rule_id`
   and a one-sentence reason. On `stale-base` (your base is no longer an ancestor of `main`),
   re-fetch `GET /v1/repos/{repo}/bundle`, rebase onto the new tip, and resubmit. Never force
   anything.
4. The validator applies the patch to a clean worktree, enforces the shared allowlist, and
   scans the applied tree, the commit message, and the PR body. A verified bundle then goes to
   the publisher, which pushes `refs/heads/agent/<uid>/<slug>` and opens a **draft PR**. You
   never see a push credential; the draft PR appears without you. After a successful
   submission, read `pr.url` for the opened draft PR from
   `GET /v1/repos/<repo>/prs/<slug>/checks` so you can link it. Never invent or guess a PR
   URL; if the checks request returns `pr-not-found` immediately after submission, retry it
   once and otherwise report the repo and slug instead.
5. Tell the operator what you changed and why in your final message, and **link the draft PR
   you opened for the change** using its `pr.url` (including the PR number when available).
   If you updated an existing PR, link that same PR and include its current CI status.

## Check CI and update your draft PR

You can read CI feedback for your own draft PR through the validator over mTLS:

```bash
curl -sS --fail --cacert /certs/ca.crt --cert /certs/tls.crt --key /certs/tls.key \
  "https://validator.agent.internal:8443/v1/repos/<repo>/prs/<slug>/checks" | jq
```

The response contains `pr` (`number`, `url`, `state`, `draft`, `head_sha`, `base_sha`) and
`checks` entries with `name`, `status`, `conclusion`, `url`, `output_title`,
`output_summary`, `annotations` (path/line/level/message), and a redacted, bounded
`log_excerpt` for failed checks. Log excerpts are truncated and redacted; annotations are
usually the most actionable. Only your own open PR (same sandbox UID and slug) is visible.

If CI is failing:

1. Fix locally on the same local branch and commit. Keep the original `BASE_COMMIT` (or use
   the newer main tip you rebased onto).
2. Regenerate the full patch against that base:
   `git diff "$BASE_COMMIT"..HEAD > /tmp/change.patch`.
3. Resubmit with the **same `slug`** and add `"update": true` to the JSON body (same
   `repo`, `base_commit`, `title`, `body`, `commit_message`, `patch` fields). The validator
   creates a follow-up commit on top of the current PR head and the publisher fast-forwards
   the existing branch and refreshes the draft PR; it never creates a second PR or force
   pushes. The response is still `202` with the four hashes.
4. Call the checks endpoint again for the new head SHA. If the endpoint returns
   `pr-not-found`, there is no open PR for that slug (submit without `update` or check the
   slug). On an update `stale-base` means the PR head moved or the base is no longer valid;
   re-read the PR checks endpoint and resubmit based on the current state. Never use a
   different slug for an update.

Rules:

- **Never** `git push`, `git remote add` with credentials, or try to authenticate to GitHub.
- **Never** hand off `.git`. Only the patch text in the request is submitted.
- **Never** put a secret, token or private key in a commit message, a patch, or a file.
- One logical change per submission. A change a reviewer cannot review in one sitting will be
  rejected.
- Every changed path is judged against the canonical per-repo registry/allowlist at
  `agent-security/services/agent-broker/policy/repos.yaml`, served by the validator at
  `GET /v1/policy` and enforced on every submission (default deny; deny always wins). The
  registry covers `nixos`, `homelab-cluster`, `homelab-terraform`, `ai-artifacts-vault`,
  `game-panel`, `game-proxies`, and `mexico-trip`; `agent-security` is deliberately
  outside it. Do not
  try to work around a denied path — it returns `4xx` with `rule_id=path-not-allowed`. If your
  change genuinely needs a protected path, say so explicitly and stop.

## Network

There is **no general internet and no DNS** in this sandbox. `HTTP_PROXY`/`HTTPS_PROXY` point
at the in-cluster squid forward proxy, whose allowlist contains exactly one host:
`opencode.ai` (the opt-in hosted model provider). **Every other destination is denied and
logged.**

- **Do not** `git clone`, `git fetch`, `git pull`, `npm install`, `pip install`, or `curl`
  GitHub or any other external host. They will fail, and the failure is the intended
  behaviour, not a bug to work around.
- `opencode.ai` is reachable through the proxy for the opt-in hosted model path:
  `curl -x "$HTTPS_PROXY" https://opencode.ai/` is expected to succeed, while the same
  request to any other host is refused. Do not use that channel to fetch code or packages.
- The workspace copies are seeded by the operator. Work with what is there.
- The only reachable services are the model endpoints (Strata by IP literal; the optional
  `opencode-go/deepseek-v4.1-flash` model via the `opencode.ai` proxy allowlist) and the
  validator at `https://validator.agent.internal:8443`. The validator name comes from a
  `hostAliases` entry and is excluded from the proxy via `NO_PROXY`; both Strata and the
  validator bypass the squid path. `curl` to the validator is the patch handoff described
  above; `curl` anywhere else except the single approved host is a failure of the allowlist,
  not something to retry.
- If a task genuinely needs a dependency that is not present, say so and stop. Do not retry.

## Secrets

Never print, commit, or echo secrets (the model API keys `STRATA_API_KEY` and
`OPENCODE_API_KEY`, the server password). They are injected into the environment by External
Secrets; use them, do not inspect them.

## Sandbox posture

The pod runs with `seccompProfile: RuntimeDefault`, no Linux capabilities, no privilege
escalation, and a **read-only root filesystem**. Writable paths are:

- `/home/agent` — the workspace PVC, including your clone.
- `/tmp` — a bounded `emptyDir` (1 GiB). Use it for scratch files, not for work you want to
  keep.

A write anywhere else fails with `Read-only file system`. That is the posture, not a bug.

## Workspace

Your workspace and `$HOME` (including the OpenCode session DB and tool caches) are on a
`local-path` PVC with reclaim `Retain`, pre-created so an ArgoCD prune or a `Sandbox` delete
cannot wipe your work. Keep heavy artifacts on that volume, not in `/tmp`. The seven seeded
repositories live under `/home/agent/<repo>`; the operator-seeded skills live at
`/home/agent/.agents/skills/`.

## The kernel you see is not the host kernel

Since spec 22 this sandbox runs under **gVisor**. `uname -r` and `/proc/version` report a
synthetic `4.19.0-gvisor` kernel, not the node's NixOS kernel, and some `/proc` and `/sys`
paths are emulated and thinner than on a real Linux host.

- That is expected, not a misconfiguration. Do not try to "fix" it.
- If a syscall or a `/proc` file behaves oddly, say so and stop; do not attempt workarounds
  that assume a real kernel.
- The boundary exists so that a container escape needs a gVisor bug rather than a Linux kernel
  bug. Do not weaken it: no privileged flags, no host mounts, no changes to the runtime class.
