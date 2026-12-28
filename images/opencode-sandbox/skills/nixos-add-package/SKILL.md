---
name: nixos-add-package
description: "Add a package, tool, or app to a device in the myles-coleman/nixos flake. Use whenever the user asks to install or add software to one of their NixOS machines (bee-pc, bee-gpd, homelab, bee-gpu-server, protecli-vault, pikvm, node0–node4, rpi3) — for example \"add ripgrep to my PC\", \"I want X on the server\", \"put X on the handheld\", or \"is X better in a shared aspect?\" — even when they do not name a host file. Decides between a shared aspect (modules/aspects/) and a host config, targets environment.systemPackages, users.users.*.packages, or Home Manager home.packages, resolves stable vs unstable references, and verifies the result with deterministic scripts."
license: MIT
---

# Adding a package to a NixOS device

This repo composes each machine from **aspects**: a host is an aspect at
`hosts/<host>/default.nix` that lists the shared capabilities it wants
(`modules/aspects/*.nix`), and *listed = enabled*. Packages can live in the host
aspect itself, in a shared aspect, or in a Home Manager half. Getting that
placement right is the whole job — a misplaced package silently forks the config
or bloats a machine that did not ask for it.

Use the bundled scripts for the deterministic parts. Do not hand-run `nix search`
or guess attribute paths; the resolver reads the pins this flake actually builds
with (stable `nixpkgs` 26.05 and `nixpkgs-unstable`).

## Preflight

Confirm the target repo is the nixos flake. Scripts default to `$NIXOS_REPO` or
`~/nixos`, and accept `--repo <path>`.

## Workflow

### 1. Resolve the device

```bash
python3 scripts/host_info.py <device>
```

This maps a friendly name or host (`desktop`, `gpd`, `server`, `vault`, `kiosk`,
`node1`, …) to the host aspect, its build system, the shared aspects it already
lists, whether the `unstable` overlay is active, whether it has a Home Manager
half / host-local home directory, and — importantly — **which file already
declares each package list** (`system`, `user`, `home`). Since spec 17 a host's
packages may live in `hosts/<host>/default.nix` or in a host-local module such as
`hosts/<host>/modules/packages.nix`; edit the file the report names, not a
different one. If the name is ambiguous the script prints the candidates instead
of guessing.

### 2. Choose where the package belongs

Read `references/targeting.md` for the full decision tree. In short:

- **One device only** → the host-local file that already declares
  `environment.systemPackages` (from step 1 — `default.nix` or a
  `hosts/<host>/modules/*.nix` such as `modules/packages.nix`).
- **A shared capability** → the aspect whose concern matches, under
  `modules/aspects/`. Prefer an aspect the host *already lists* so you are not
  changing composition. Create a new aspect only when nothing fits and it is
  genuinely shared.
- **A user tool / dotfile-adjacent CLI** → Home Manager `home.packages`, either
  the shared `home-desktop` / `home-zsh` aspect or the host's `home/default.nix`.
- **A service or daemon** → prefer the NixOS module (`services.<name>.enable`)
  over installing the package by hand when one exists.

State your choice and the reason before editing. If placement is genuinely
ambiguous (e.g. the user did not say whether other machines need it), ask.

### 3. Resolve the package reference

```bash
python3 scripts/resolve_package.py --system <host system> <attr> [<attr> ...]
```

It probes each attribute path against both pinned channels and prints the
version in each plus the reference to write. Rules of thumb:

- If the resolver says `use: <attr>`, write the bare attribute — the host's
  `with pkgs;` brings it into scope.
- If it says `use: unstable.<attr>`, confirm the host shows
  `unstable overlay: yes` from step 1. If not, add `unstable` to that host's
  aspect list. Prefer unstable when the stable version is old/missing or the
  repo already tracks that tool on unstable.
- If it reports `NOT FOUND`, the attribute path is wrong. Try the correct path
  (e.g. `python3Packages.requests`, `nodePackages.foo`) before editing.

### 4. Edit

Insert into the existing list, keeping the surrounding style (the repo is
formatted by `alejandra`; `with pkgs;` is already in scope, so add the bare
attribute). Minimal examples:

Host-local file (`hosts/<host>/default.nix` or `hosts/<host>/modules/*.nix`):

```nix
environment.systemPackages = with pkgs; [
  ripgrep
];
```

Shared aspect (`modules/aspects/<name>.nix`):

```nix
environment.systemPackages = with pkgs; [
  ripgrep
];
```

Home Manager half:

```nix
home.packages = with pkgs; [
  ripgrep
];
```

### 5. Verify

```bash
python3 scripts/verify.py --host <host>          # host config evaluates
python3 scripts/verify.py --aspect <aspect>      # shared aspect: finds every host that lists it
```

Add `--format` to run `alejandra` first, `--flake-check` for the deploy schema,
and `--build` to actually build the toplevel. Builds use the substituters already
configured in `nix.conf` (cache.nixos.org plus any Cachix cache), so they are
usually cheap for x86_64; aarch64 hosts may cross-build or use a remote builder.
`verify.py` exits non-zero if anything fails — fix and rerun until green.

### 6. Report

Summarize: which device, which file, which reference, and the verify result.
This repo ships changes through a branch and pull request (CI builds every host
and deploys the auto-deploy set on merge); do not commit unless the user asks.
For the local machine the user can run `rebuild --dry-run`, which also formats.

## Guardrails

- Never edit `hardware-configuration.nix`; it is generated by
  `nixos-generate-config`.
- Never hardcode secrets or keys in `.nix` files.
- Do not add a package to a shared aspect just because it is convenient for one
  host — that changes every host that lists the aspect.
- When adding a new shared aspect, also add its `nixos` name to the explicit
  allowlist in `modules/aspects/all-aspects-check.nix` and document it in
  `modules/aspects/README.md`.
- Keep changes minimal: do not reorder or reformat unrelated lines.

## Bundled resources

- `scripts/host_info.py` — device → host, system, aspects, Home Manager targets.
- `scripts/resolve_package.py` — stable vs unstable resolution against `flake.lock`.
- `scripts/verify.py` — format + evaluate (+ optional build) verification.
- `references/targeting.md` — host vs aspect vs Home Manager decision tree,
  unstable handling, and service-vs-package guidance.
