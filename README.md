# nixos

NixOS and home-manager configurations for all my machines, built as a single
flake. The repo is public, so a host can be provisioned directly from GitHub
without cloning.

## Hosts

| Host | Platform | Role |
| --- | --- | --- |
| `bee-pc` | x86_64 | Desktop PC (AMD) |
| `bee-gpd` | x86_64 | GPD handheld (AMD + NVIDIA) |
| `homelab` | x86_64 | Server: Docker, storage, k3s sandbox + games microVMs |
| `bee-gpu-server` | x86_64 | GPU server: ROCm inference, Steam remote-play |
| `protecli-vault` | x86_64 | Tailscale subnet router / egress gateway |
| `pikvm` | aarch64 | Raspberry Pi 4 KVM |
| `node0`–`node4` | aarch64 | Raspberry Pi 5 k3s cluster (`node0` is the control plane) |
| `rpi3` | aarch64 | Raspberry Pi 3B Chromium kiosk |

## Layout

```
flake.nix            # inputs, host systems, deploy targets
hosts/<host>/        # one directory per host: hardware config, local modules, home/
modules/aspects/     # shared capabilities; a host lists the aspects it enables
modules/             # pikvm, sops, rpi disko layout, steam remote-play client
config/              # vendored dotfiles (waybar, rofi, mangohud, oh-my-posh)
pkgs/                # locally packaged tools (red-team broker/cli, juice-shop, …)
images/              # container images built in CI (agent sandbox, squid, strata-rocm)
scripts/             # provisioning, sops keys, k3s, red-team helpers, CI tests
secrets/             # sops-encrypted secrets (see secrets/README.md)
```

A host enables shared configuration by listing aspects, e.g.
`(with aspects; [ common desktop network home-desktop ])` in its `default.nix`.
See `modules/aspects/README.md` before adding or changing one.

## Provisioning a host

The flake is public, so an existing host installs straight from GitHub. Boot the
NixOS installer, partition the disk as that host's `hardware-configuration.nix`
expects, then:

```bash
nixos-install --flake github:myles-coleman/nixos#<host>
```

The machine's hostname must match the flake attribute. Afterwards, install the
host's sops age key so secrets decrypt at activation (`pi` on the k3s nodes,
`bee` everywhere else):

```bash
scripts/provision-host-key.sh <host> bee
```

## Adding a host

1. Create `hosts/<hostname>/` with a `nixos-generate-config` output
   (`hardware-configuration.nix`) and a `default.nix` defining
   `flake.modules.nixos.<hostname>` that lists the aspects it needs.
2. Wire it into `flake.nix`: the `imports` list and `nixosConfigurations`, plus
   `deploy.nodes` and `packages` if it should be deployable.
3. Add its age key: `scripts/generate-age-keys.sh <hostname>`, add the public
   key to `.sops.yaml`, re-wrap the ciphertexts, then provision it on the host.

## Local rebuild

`rebuild` (an alias for `./rebuild.sh`) builds and activates `bee-pc` and
`bee-gpd` only:

```bash
rebuild              # format with alejandra, build, switch
rebuild --dry-run    # build without activating
rebuild --boot       # activate on next boot
rebuild --host bee-pc
```

It builds the git toplevel of the current directory (worktrees included) and
never commits. Logs go to `${XDG_STATE_HOME:-$HOME/.local/state}/nixos-rebuild/`.

## Deploying other hosts

On pull requests, CI compares each host's evaluated toplevel derivation against the
base revision and builds only the hosts whose configuration actually changed (plus
the offline `pin-guard` checks). A trusted `Warm Nix Cache` workflow runs on pushes
to `main` and manual `workflow_dispatch` to populate `nixos-monorepo`; shared
`build-arm` jobs build affected k3s nodes in one Nix store, while `pikvm` and
`rpi3` keep separate kernel groups. ARM hosts read the monorepo, vendor, and
`cache.nixos.org` caches directly. Merges to `main` auto-deploy `homelab` and
`bee-gpu-server`; every other host — including `pikvm` and the Raspberry Pis — is
deployed with a manual `workflow_dispatch` run, or locally:

```bash
nix run .#deploy -- .#<host> --skip-checks -- -L
```

`--skip-checks` is required locally: without it deploy-rs builds every node,
including `pikvm`'s aarch64 kernel, which cannot build on x86_64.

## Other commands

```bash
nix flake update     # bump flake inputs
alejandra .          # format Nix (never nixfmt)
```

Root `nixpkgs` follows `nixos-raspberrypi/nixpkgs`, so the Raspberry Pi cache
pin and the root pin cannot drift: updating `nixos-raspberrypi` moves the matching
nixpkgs revision with it.

Renovate runs weekly. Pinned-revision inputs get one digest PR each, while
branch-tracking inputs (`nixpkgs-unstable`, root `nixpkgs`, `home-manager`, ...)
ride a single lock-file-maintenance PR powered by `nix flake update`.

## Docs

- `AGENTS.md` — conventions and guardrails for contributors and agents
- `modules/aspects/README.md` — the aspect registry
- `secrets/README.md` — sops/age key model and rotation
- `hosts/protecli-vault/RUNBOOK.md` — subnet-router build, cutover and rollback
- `images/opencode-sandbox/AGENTS.md` — the Kubernetes agent sandbox
