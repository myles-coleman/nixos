# AGENTS.md — nixos

This file provides guidance to AI coding agents working in this repository.

## Purpose

NixOS system configurations for a fleet of x86_64, aarch64, and Raspberry Pi
hosts, managed with flakes and home-manager.

## Domain Glossary

- **bee-pc** — Desktop PC (x86_64, AMD, no discrete GPU)
- **bee-gpd** — GPD handheld (x86_64, AMD + NVIDIA)
- **homelab** — Home server (x86_64, Docker, NFS, Samba, Intel Arc)
- **bee-gpu-server** — GPU server (x86_64, NVIDIA, Steam remote-play client)
- **protecli-vault** — Tailscale subnet-router / egress gateway (x86_64)
- **pikvm** — Raspberry Pi 4 KVM (aarch64, cross-compiled)
- **node0**–**node4** — five-node Raspberry Pi 5 k3s cluster (aarch64); `node0`
  is the control plane, `node1`–`node4` are NVMe agents (`node4` runs the
  default 4K page size; `node0`–`node3` use the 16K-page jemalloc overlay)
- **rpi3** — Raspberry Pi 3B Chromium kiosk (aarch64, `nixos-raspberrypi`, SD image)
- **home-manager** — User-level config management (dotfiles, shell, packages)

## Commands

- **Rebuild local machine**: `rebuild` (shell alias for `./rebuild.sh`). It builds the tree you are standing in — the git toplevel of the current directory, so any worktree, not necessarily `~/nixos` — formatting tracked `.nix` files with alejandra, building under `nom` (unwrapped on a first run, before `nom` is installed), then switching. It never commits. Local rebuilds are limited to `bee-pc` and `bee-gpd`.
- **Rebuild flags**: `--dry-run` builds without activating; `--boot` installs the new generation for the next boot instead of switching now; `--force` skips both change detection and the untracked-Nix-file guard; `--host <name>` builds for `<name>` instead of this machine's hostname (still limited to `bee-pc`/`bee-gpd`); `rebuild --help` prints the usage.
- **Rebuild logs**: `${XDG_STATE_HOME:-$HOME/.local/state}/nixos-rebuild/<tree>-<timestamp>.log`, with `last.log` beside it pointing at the newest run.
- **Rebuild tests**: `scripts/tests/test-rebuild.sh` is the suite for that contract (stubbed `PATH`, throwaway git fixtures, no Nix); it runs in CI's `pin-guard` job.
- **CI helper scripts**: logic that the workflows decide lives in `scripts/ci-*.sh` (host facts, deploy matrix, path candidates, affected-host planner, grouped build matrix, cache matrix/plan, image matrix and tag table, required-jobs gate, closure-diff comment, sticky PR comment), with offline suites in `scripts/tests/test-ci-*.sh` that also run in `pin-guard`. `test-arm-substituters.sh` pins the ARM cache settings. A `run:` block longer than a few lines belongs there rather than in the YAML.
- **CI cache warmer**: `.github/workflows/cache.yaml` runs on `push: main` and `workflow_dispatch` (input `hosts=all` or a host list) and pushes built closures to `nixos-monorepo` using the `production` environment's `CACHIX_AUTH_TOKEN` secret (its branch policy is main-only). Main pushes compare against the previous main commit and skip unchanged hosts; PR workflows stay secret-free.
- **Other hosts**: every other host is built and deployed by CI — merge to `main` for `homelab` and `bee-gpu-server`, `workflow_dispatch` for `protecli-vault`, `pikvm` and the RPi fleet — or by `nix run .#deploy -- .#<host> --skip-checks -- -L`, never by this script.
- **Update flake inputs**: `nix flake update`. Root `nixpkgs` follows
  `nixos-raspberrypi/nixpkgs`, so bump `nixos-raspberrypi` to move both; never give
  root `nixpkgs` its own URL or a separate update. Renovate runs weekly:
  pinned-rev inputs (deploy-rs, microvm) get per-input digest PRs, and
  branch-tracking inputs ride one lock-file-maintenance PR (`nix flake update`).
  Its workflow cron must stay inside the `schedule:weekly` window in
  `renovate.json`.
- **Format code**: `alejandra .` (never use nixfmt)
- **Deploy a host**: `nix run .#deploy -- .#<host> --skip-checks -- -L` (deploy-rs; server hosts only; `--skip-checks` avoids building `pikvm`'s aarch64 kernel on x86_64 — validate schema with `nix flake check --no-build`). The k3s nodes and `rpi3` are manual (`workflow_dispatch`) only, reached over the LAN as `pi@10.0.0.140`–`144` and `bee@10.0.0.145`.

## Architecture

All x86_64 hosts share a common module set. PiKVM and the Raspberry Pi fleet use
their own minimal configs; the RPi hosts build with the `nixos-raspberrypi`
vendor modules.

- `flake.nix` — Host definitions and flake inputs (nixpkgs follows `nixos-raspberrypi/nixpkgs`, nixpkgs-unstable, home-manager, sops-nix, nixos-raspberrypi, deploy-rs, disko, flake-parts, import-tree)
- `hosts/<hostname>/` — Per-machine host aspect (lists the aspects it enables) or plain config; hardware config and host-specific settings
- `modules/` — Shared modules imported by hosts:
  - `modules/aspects/` — flake-parts aspect registry (see `aspects/README.md`); x86 shared aspects `access`, `sudo`, `tailscale`, `networkmanager`, `common`, `desktop`, `network`, `dev-tools`, `gaming`, `nvidia`, `home-desktop`, `home-zsh`, `cli-core`, `cli-extras`, `server-base`, `k8s`, `unstable`, plus the RPi aspects `rpi-base`, `k3s-common`, `k3s-server`, `k3s-agent`, `k3s-token-sops`, `node-health`. `network` composes `networkmanager` + `tailscale`; `tailscale` composes `unstable`. Composition references `config.flake.modules.nixos.<name>`, never `inputs.self`.
  - `hosts/<hostname>/modules/` — optional host-local plain modules (e.g. `bee-gpu-server/modules/{desktop,gpu,containers,mullvad,opencode-agents,opencode-egress}.nix`, `homelab/modules/{containers,storage,networking}.nix`, `bee-gpd/modules/{egpu,input,automation,networking,packages}.nix`, `rpi3/modules/{kiosk,firmware,users}.nix`), imported explicitly from `hosts/<hostname>/default.nix`. They take only `{config, pkgs, lib, ...}`; `inputs.*`/flake-`config` stay in `default.nix`, and relative imports re-base one level (`../../` → `../../../`).

### Kubernetes Agent Sandbox (spec 20)

Agents run in a Kubernetes Agent Sandbox on a dedicated amd64 k3s node — a `microvm.nix` guest
on `homelab` named `sandbox-node`
(`hosts/homelab/modules/sandbox-node.nix`, declared under `microvm.vms.sandbox-node` in
`hosts/homelab/default.nix`). The guest lists `k3s-common` + `k3s-agent` + `tailscale` (and
**not** `rpi-base` or `k3s-token-sops`), attaches to `homelab`'s `br0` bridge, renames its NIC
to `end0`, and carries the `sandbox.node/runtime=gvisor` label with a matching `NoSchedule`
taint. Agents run as plain `Sandbox` objects in the cluster repo's
`manifests/cluster/agent-sandbox/`, with egress through the in-cluster allowlisting squid
(`manifests/cluster/squid/`) and the model reached by Strata's tailnet IP literal
(`100.127.170.8:8080` — not a Kubernetes Service; the cluster's ArgoCD config excludes
`EndpointSlice`, so a selectorless Service would have no endpoints). The sandbox is
**edit-only — no Nix**; see `images/opencode-sandbox/AGENTS.md` and the Spec 20 runbook in the
vault.

The sandbox runs under **gVisor** (spec 22, 2026-11-03), pinned to gVisor
`20261102.0` by `hosts/homelab/modules/gvisor.nix` — a release that contains the
CVE-2026-96812 fix, which the nixpkgs pin (`20260406.0`, in both inputs) does not. The
override is a **host** module on purpose: `microvm.nix` evaluates the guest with the host's
`pkgs`, so an overlay inside `sandbox-node.nix` would be silently ignored.

Spec 21's `exit 130` did not reproduce. Spec 22 re-ran the differential with all four mount
topologies side by side on the new version — `emptyDir` and `local-path` PVC, each with and
without the config ConfigMap, with `opencode` as PID 1 — and every row ran 35 minutes with
zero restarts, including the production-equivalent row. The live pod then soaked on the real
workspace. Evidence and the decision record: vault,
`nixos/docs/specs/22-spec-gvisor-sandbox-runtime/`.

The likely reason is the runtime version, not the mounts: the old pin predates the CVE fix and
several systrap fixes. That is stated as the likely cause because it is what changed — the
diagnosis that would name a signal sender was never needed, since nothing failed.

The node can explain a future failure. The gVisor containerd handler carries
`pod_annotations = ["dev.gvisor.*"]` and an `options`/`ConfigPath` pointing at
`/etc/containerd/runsc-gvisor.toml`, so `runsc` writes a real debug log to
`/var/lib/runsc-logs/<container-id>/` on a persistent guest volume. That volume
is bounded: `events --stats` is excluded from runsc debug logging, shim logging
is at warning level, `logrotate` copytruncates each log above 32 MiB hourly, and
`k3s.preStart` clears stale container directories on boot (the volume filled
and blocked pod startup on 2026-12-30 before these safeguards). Before spec 22 the
handler had no `options` block at all, so `debug` went to `io.Discard` — which is why the
earlier attempts produced no log. Two traps are recorded in `sandbox-node.nix`: the containerd
template must be installed by `k3s.preStart` (tmpfiles `C`/`C+` will not replace it on the
persistent volume), and gVisor 2026 releases need their `gvisor-bin/` sidecars — nixpkgs builds
none of them, so the package comes from the upstream release tarball.

The sandbox still holds **no repository write credential** (spec 21, Unit 1): the PAT was
revoked, `GIT_PAT` is gone from the pod spec and the `ExternalSecret`, and the pod runs under
Pod Security Admission `restricted` with seccomp, no capabilities and a read-only root
filesystem. Since spec 30 the agent hands work back through the validator instead of a patch
directory: it commits locally, submits the change as patch text over mTLS
(`POST /v1/patches` at `https://validator.agent.internal:8443`, client certificate under
`/certs/`), the validator applies and verifies it, and the publisher pushes
`refs/heads/agent/<uid>/<slug>` and opens a **draft PR**. The agent never pushes. The
canonical protected-path registry is
`agent-security/services/agent-broker/policy/repos.yaml` (served at `GET /v1/policy`), and the
validator enforces it; do not maintain a local copy. The registry declares seven served
repositories and per-repo allow/deny globs plus PR blast-radius text. Sandbox-specific
instructions, including the patch-submission commands, live in
`images/opencode-sandbox/AGENTS.md`.

A second amd64 microVM guest, `games-node` (`hosts/homelab/modules/games-node.nix`),
runs internet-facing game server workloads on `homelab`'s `br0` through the deterministic
`tap-games` tap. It carries the `games.node/role=game` label and
`games=game:NoSchedule` taint, has its own sops ciphertext
(`secrets/hosts/games-node.yaml`), and is filtered on the hypervisor by
`games-node-egress-filter` (public internet allowed, LAN/host denied). Game pods must
tolerate the taint and use NodePort Services.

The legacy **systemd-nspawn** path on `bee-gpu-server` (`opencode-agents.nix` +
`opencode-egress.nix`, unit `container@nixos`, tailnet DNAT) was **retired in the spec 20
cutover**. Do not reintroduce it; add agent capacity by scaling the Kubernetes Sandbox. Guest
restarts are an explicit runbook step (`restartIfChanged = false`), and the `br0` migration
plus the k3s agent-token rollout are operator, console-access steps.
  - `modules/rpi/` — the remaining plain RPi host import `disko-config.nix` (the former `base.nix`/`k3s-*.nix`/`node-health.nix` are now aspects)
  - `sops.nix`, `pikvm.nix`, `steam-remote-play-client.nix` — plain modules (not aspects)
- `config/` — Vendored dotfiles (MangoHUD, Rofi, Waybar, PiKVM YAML)
- `rebuild.sh` — Build script that formats and builds/switches; it does not commit

## Conventions

- Formatter is `alejandra` (rebuild.sh runs it automatically before build)
- Each host's hardware-configuration.nix is generated by nixos-generate-config — do not hand-edit
- Modules should stay composable; hosts import only what they need
- The `nixpkgs-unstable` overlay provides bleeding-edge packages when the stable channel lags
- Shared concerns are **aspects** under `modules/aspects/` (flake-parts + `import-tree`); a host enables a capability by listing the aspect ("listed = enabled"). All five x86_64 hosts (`homelab`, `bee-pc`, `bee-gpd`, `bee-gpu-server`, `protecli-vault`) and the RPi hosts (`node0`–`node4`, `rpi3`) are aspect-composed. The RPi aspects are flat (no aspect imports another) and the k3s role aspects assert `k3sCommon.enabled` so listing a role without `k3s-common` fails at evaluation. Vendor board/kernel modules stay plain host imports. `pikvm` is the only remaining host on plain modules (not on the vendor library). See `modules/aspects/README.md` before adding or changing one.

## Change workflow

- **Branches**: `<type>/<short-slug>` (for example `fix/k3s-iscsid-socket`), one topic per branch.
  Work in a worktree so two sessions never share a checkout.
- **Commits**: conventional commits scoped to the host or module (`feat(pikvm): ...`,
  `fix(protecli-vault): ...`). 94 of the last 100 subjects already follow this; keep it there.
- **Before a PR**: `alejandra .`, `nix flake check --no-build`, and
  `cd pkgs/redteam-broker && CGO_ENABLED=0 go test ./...` (the broker's eight test files;
  CI runs the same suite). Write or update a test for a behaviour change before the fix.
- **Review checklist**: does the change touch a generated file or `actions.lock`? Does a
  host-local module reach for `inputs.*` (it must not)? Does the PR update the docs it
  changes? Is the host still in the right deploy set (auto vs manual)?
- **Docs stay current**: update `README.md`, `modules/aspects/README.md` and the affected
  `RUNBOOK.md` in the same change. A stale doc is a bug, and CI does not catch it.
- **Tooling**: use `gh run list` / `gh run view --log-failed` to read CI and
  `nix run .#deploy -- .#<host> --skip-checks -- -L` for a manual deploy.

## CI Workflow Dependencies

`.github/workflows/` pins its actions through `.github/workflows/actions.lock`, not by
writing a 40-character SHA into each `uses:`. The workflows keep readable tags
(`actions/checkout@v6.0.2`); the lockfile records the commit each reference resolves to,
including the actions a composite action calls itself, plus the source repository's numeric
identity.

- After adding or changing any `uses:`, or adding a workflow, run `gh actions-lock` from the
  repository root and commit the regenerated lockfile in the same change.
  `.github/workflows/verify-lockfile.yml` runs `gh actions-lock --verify` on every pull
  request, so an un-locked reference fails CI.
- Never edit `actions.lock` by hand; it is machine-generated and the next run overwrites it.
- Keep tags in workflows. A SHA in a `uses:` is locked as a SHA, adds nothing over the
  lockfile entry, and makes the workflow harder to read. (The extension narrows a partial ref
  like `@v4` to the full tag it resolved to on first lock.)
- Renovate regenerates the lockfile in the same pull request as an action bump. Its lockfile
  support is marked experimental, so review an actions PR as two files: the workflow and
  `actions.lock`.
- The extension itself is pinned in `verify-lockfile.yml`; Renovate bumps that tag too.
- `pin-guard` asserts the model for `pr.yaml`, `pr-comment.yaml`, and `cache.yaml` in
  `scripts/tests/test-pr-workflow.sh` and `scripts/tests/test-ci-cache-workflow.sh`:
  every `uses:` must be a tag with a matching `actions.lock` entry carrying a commit,
  `owner_id` and `repo_id`.

## Guardrails

- Never modify `hardware-configuration.nix` files (auto-generated)
- Never hand-edit `.github/workflows/actions.lock`, and never merge a `uses:` change without
  the lockfile update `gh actions-lock` produces; CI fails on a stale lockfile
- `rpi3` intentionally enables SSH password authentication (preserved from its
  source config); this is a known hardening follow-up, not a bug
- Never hardcode passwords or keys in .nix files
- Test with `--dry-run` before applying changes to remote hosts (homelab, pikvm, the k3s nodes, `rpi3`)
- PiKVM and Raspberry Pi changes require cross-compilation (slow) — verify changes locally first if possible
- The k3s nodes and `rpi3` are manual-deploy only; never add them to the merge-triggered auto-deploy set (currently `homelab`, `bee-gpu-server`)
- `pr.yaml` stays secret-free; `CACHIX_AUTH_TOKEN` belongs only to trusted `push: main` / `workflow_dispatch` workflows (`cache.yaml`, `deploy.yaml`). Never add `pull_request_target`
- The RPi `build-arm` job frees runner disk first and groups affected k3s nodes in one shared job/store; `node0`–`node3` carry the 16K-page jemalloc overlay, which changes the Rust toolchain closure and misses every binary cache, so cache misses build the kernel + full closure from source. The main cache warmer pushes those closures when it can
- `zram-generator`'s build-time check is disabled on the k3s nodes: its test harness needs user namespaces that the ARM CI runner does not provide
