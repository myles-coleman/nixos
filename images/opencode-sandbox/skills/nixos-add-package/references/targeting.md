# Where a package belongs

The repo has one placement rule that matters: **a package goes where its concern
is shared**. Host files describe one machine; aspects describe a capability. When
you put a shared tool in a single host file you fork the config, and the next
machine that needs it gets copy-pasted drift instead of an aspect.

## The decision tree

1. **Does the machine need a running service rather than a binary?**
   Prefer the NixOS module. `nginx`, `postgresql`, `tailscale`, `openssh`,
   `docker` etc. have declarative options (`services.<name>.enable = true`) that
   wire systemd, users, and config correctly. Only add the raw package when no
   module exists.

2. **Is it a user-level tool, shell plugin, or dotfile-adjacent program?**
   Home Manager owns the user's environment. Add it to `home.packages`:
   - Shared desktop concern → `modules/aspects/home-desktop.nix`
   - Shared shell concern → `modules/aspects/home-zsh.nix`
   - Truly host-specific → the host's `home/default.nix` (where one exists)

   Note the split: the *NixOS* half of a cross-class aspect owns
   `home-manager.*` globals and the `home-manager.users.<user>` entry; the
   *homeManager* half only sets `home.*`. Do not put `home-manager.*` options in
   a Home Manager module.

3. **Is it a system package wanted on exactly one device?**
   Add it to the host-local file that already declares
   `environment.systemPackages`. Since spec 17 this is **not always
   `hosts/<host>/default.nix`** — a host may have moved its list into a
   host-local module such as `hosts/bee-gpd/modules/packages.nix`. Run
   `host_info.py` and edit the file it reports under `system`, not a different
   one. Adding a second `environment.systemPackages` list is legal Nix but
   splits the host's packages across files for no reason.

4. **Is it a system package likely wanted on several machines?**
   Add it to the matching shared aspect. Prefer an aspect the host already
   lists. See the taxonomy below.

If steps 3 and 4 are genuinely unclear, ask the user how widely the tool should
be available. Do not silently pick the host file because it is easier.

## Shared aspect taxonomy (`modules/aspects/`)

| Aspect | Concern |
| --- | --- |
| `common` | base system, user, locale, browser/chat, core GUI packages |
| `access` | `bee` user base + `programs.zsh.enable` + `services.openssh` (spec 17) |
| `sudo` | passwordless `security.sudo.extraRules` for `bee` (spec 17) |
| `desktop` | Hyprland, audio, bluetooth, fonts |
| `dev-tools` | Docker, k8s/terraform/AWS, Node, jq, IaC CLI |
| `gaming` | Steam, gamemode, proton |
| `network` | desktop network delta; **composes `networkmanager` + `tailscale`** |
| `networkmanager` | `networking.networkmanager.enable` (composed by `network`) |
| `tailscale` | `services.tailscale` invariants; **composes `unstable`** (composed by `network`) |
| `nvidia` | NVIDIA drivers |
| `home-desktop` | shared desktop Home Manager base |
| `home-zsh` | shared zsh/oh-my-posh (NixOS + Home Manager) |
| `cli-core` | vim, htop, tree, gh, alejandra |
| `cli-extras` | wget, fastfetch, make, ranger |
| `server-base` | git, curl, gcc, gnupg, monitoring |
| `k8s` | cluster tooling |
| `unstable` | registers the `unstable` overlay (no packages) |
| `rpi-base`, `k3s-common`, `k3s-server`, `k3s-agent`, `k3s-token-sops`, `node-health` | Raspberry Pi / k3s fleet (aarch64) |

`network` is the reference example of one aspect importing others. Because it
transitively applies `networkmanager` and `tailscale`, those two names are
deliberately **absent** from the `all-aspects` allowlist (applying a module twice
would make unique options conflict). They are still type-checked through
`network`.

## Target summary

| Target | Where | Attribute |
| --- | --- | --- |
| System packages, all users | host `default.nix`/`modules/*.nix` or aspect | `environment.systemPackages = with pkgs; [ ... ];` |
| System packages, one user | host or `common` | `users.users.<user>.packages = [ ... ];` |
| User packages (Home Manager) | host `home/` or `home-*` aspect | `home.packages = with pkgs; [ ... ];` |

## Host-local modules (`hosts/<host>/modules/`)

Spec 17 moved host-only concerns out of `hosts/<host>/default.nix` into
`hosts/<host>/modules/*.nix`, imported explicitly from `default.nix` (plain
imports; `import-tree` only scans `modules/aspects/**`). A host-local module:

- takes only `{config, pkgs, lib, ...}` — **never** `inputs` or the flake-level
  `config`; any `inputs.*` or `config.flake.modules` reference stays in
  `default.nix`;
- lives one directory deeper, so relative paths shift by one level
  (`../../modules/...` → `../../../modules/...`, `../../secrets/...` →
  `../../../secrets/...`).

`bee-gpd` keeps its system packages in `hosts/bee-gpd/modules/packages.nix`;
`homelab`, `bee-gpu-server`, `protecli-vault`, and `rpi3` have their own module
subdirectories too. Always let `host_info.py` tell you which file holds the
package list.

## The `unstable` overlay

`pkgs.unstable` exists on a host that lists the `unstable` aspect, directly or
transitively (the `tailscale` aspect composes `unstable`). If the resolver
recommends `unstable.<attr>`:

- If `host_info.py` reports `unstable overlay: yes`, write `unstable.<attr>`
  inside the host's existing `with pkgs;` list.
- If it reports `no`, add `unstable` to that host's aspect list. If the package
  lives in a shared aspect, the hosts that list that aspect still need the
  overlay — check each, or keep the package in a host that already has it.

Choose unstable when the stable package is missing, noticeably old, or the repo
already tracks that tool on unstable. Otherwise prefer stable.

## RPi and pikvm caveats

- The k3s nodes (`node0`–`node4`) and `rpi3` are flat aspect hosts: every leaf
  aspect is listed directly, and role aspects assert `k3sCommon.enabled`.
- `pikvm` is the one host still on plain modules, not aspects. Edit
  `hosts/pikvm/default.nix` directly.
- aarch64 hosts cannot be built on an x86_64 machine without a remote builder;
  evaluation-only verification still works.

## Creating a new shared aspect

Only when no existing aspect fits and the concern is genuinely shared:

1. `modules/aspects/<name>.nix` defining `flake.modules.nixos.<name>` (and a
   `flake.modules.homeManager.<name>` half if needed).
2. Add `<name>` to every host that should enable it via
   `imports = [ ... (with aspects; [ <name> ]) ];`.
3. Add the name to the explicit allowlist in
   `modules/aspects/all-aspects-check.nix` — unless another listed aspect already
   composes it (as `network` composes `networkmanager`/`tailscale`).
4. Document it in `modules/aspects/README.md`.
5. Verify with `scripts/verify.py --aspect <name>`.
