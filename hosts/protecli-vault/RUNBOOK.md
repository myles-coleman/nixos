# protecli-vault — segmented edge router runbook

Operational runbook for the Vault as the sole home edge: five LAN segments, a
DHCP/DNS plane, the Tailscale exit node + subnet router, and the Mullvad tunnel
that carries tailnet exit-node clients (IPv4 and IPv6), the Vault's DNS
forwarder, and the Vault's own IPv6 egress.

Specs: `29-spec-protecli-vault-lan-segmentation` (segments, DNS, tailnet) and
`05-spec-mullvad-tailscale-exit-gateway` (exit node, table 100, kill switch).

## Architecture in one paragraph

The Vault is the only router. `enp1s0` is a DHCP WAN from the Hitron CODA56
modem-only bridge (Xfinity/Comcast). The LAN is split into five Linux bridges,
each with its own subnet, gateway and DHCP scope: `br-homelab` `10.0.0.0/24`
(estate switch: homelab, k3s, kube-vip, PiKVM, Traefik), `br-gaming`
`10.20.0.0/24`, `br-ai` `10.30.0.0/24`, `br-printer` `10.40.0.0/24` (one 3D
printer, inbound from `br-wifi`, the k3s proxy nodes and the tailnet only, and
with no WAN egress of its own), `br-wifi` `10.50.0.0/24`.
Every segment except `br-printer` egresses **direct to the WAN**; inter-segment
traffic is denied by default with a small allow matrix. The management port `enp6s0` is `192.168.200.1/24`, is
never advertised to the tailnet, and is the break-glass path. DNS is Pi-hole →
Unbound, which forwards to Mullvad's in-tunnel resolver (`10.64.0.1`) over `wg0`
with full recursion as its fallback. `wg0` (a single pinned Mullvad relay) also
carries the tailnet exit-node clients (`tag:media-egress`: qBittorrent,
Prowlarr, and other opted-in devices), which fail closed when the tunnel is
down. The exit path forwards both IPv4 and IPv6; LAN segments stay IPv4-only,
and the Vault's own IPv6 uses `wg0` because it has no IPv6 WAN path.

## Segment matrix

The matrix lives in `hosts/protecli-vault/modules/segments.nix` and is the only
place a subnet, gateway, pool or port is written. networkd netdevs/.network
files, DHCP scopes, policy-routing rules, nftables rules and the Tailscale
advertise list are generated from it.

| Segment | Bridge | Port (PCI path) | Subnet | Gateway | DHCP pool |
| --- | --- | --- | --- | --- | --- |
| homelab | `br-homelab` | `enp4s0` (`04:00.0`) | `10.0.0.0/24` | `10.0.0.1` | `.60-.89` |
| gaming | `br-gaming` | `enp5s0` (`05:00.0`) | `10.20.0.0/24` | `10.20.0.1` | `.20-.99` |
| ai | `br-ai` | `enp3s0` (`03:00.0`) | `10.30.0.0/24` | `10.30.0.1` | `.20-.99` |
| printer | `br-printer` | `enp2s0` (`02:00.0`) | `10.40.0.0/24` | `10.40.0.1` | `.20-.39` |
| wifi | `br-wifi` | `wlp7s0` (hostapd) | `10.50.0.0/24` | `10.50.0.1` | `.20-.199` |
| mgmt | — | `enp6s0` (`06:00.0`) | `192.168.200.0/24` | `192.168.200.1` | none (static) |

Fixed addresses: gaming PC `10.20.0.10` (reserved), `bee-gpu-server`
`10.30.0.10` (static on the host + reserved), QIDI Q2
`10.40.0.10` (reserved against MAC `02:34:aa:b0:09:6d`).

enp2s0 carried the printer before the segment existed and was inert at the time,
which is why the MAC above was captured from link-local ARP. If the vendor
firmware regenerates it, the printer still gets a pool address (`.20-.39`) — the
reservation only pins it.

## Allow matrix (forward chain)

Default deny. Everything else is dropped and logged.

| From | To | Port |
| --- | --- | --- |
| homelab / gaming / ai / wifi | WAN | any |
| printer | WAN | **denied** (LAN/tailnet-only appliance) |
| any segment | tailnet | any (subnet-routing replies/requests) |
| tailnet | any segment | any (subnet routing) |
| tailnet | `wg0` | any IPv4 + IPv6 (exit-node clients) |
| gaming | AI `10.30.0.10` | tcp/8080 |
| wifi | printer `10.40.0.10` | tcp/22, 7125, 10088 |
| homelab k3s nodes `10.0.0.140`–`144` | printer `10.40.0.10` | tcp/10088 (cluster `external-proxy`) |
| mgmt | anywhere | any (break-glass) |
| any segment / tailnet | mgmt | **denied** |

The printer segment is a leaf: the only intra-LAN paths to it are `br-wifi` and
the five k3s node addresses `10.0.0.140`–`144` (the `external-proxy` pod's egress
is SNATed to its node) for Fluidd behind `https://printer.cowlab.org`. The
homelab host, PiKVM and the tainted `sandbox-node` (`.146`) are not allowed.
The only other inbound path is the generated tailnet subnet-routing allow
(`tailscale0 → br-printer`), which is gated by the Tailscale ACL in
`~/homelab-terraform/modules/tailscale/tailnet.hujson`, not by this ruleset.

Each segment port is anti-spoofed: a packet arriving on a bridge with a source
outside that bridge's subnet is logged and dropped.

## Required secrets (sops)

Two secrets must exist before deploying:

| Secret | Purpose | Owner:Group | Mode |
| --- | --- | --- | --- |
| `mullvad_wg_private_key` | WireGuard private key for `wg0` | `systemd-network:systemd-network` | `0640` |
| `tailscale_auth_key` | Tailscale auth key for node registration | `root:root` | `0400` |

The AP password is `ap_password` in `secrets/hosts/protecli-vault.yaml`
(`sops.secrets.ap_password`). Never print any of them; never put them in the
Nix store.

## Deploy

This host is not in the local `rebuild.sh` allowlist (`bee-pc`, `bee-gpd`).
Deploy from CI with a `workflow_dispatch` run of the Deploy workflow
(`hosts: protecli-vault`), or from a machine that can reach it:

```bash
nixos-rebuild switch --flake .#protecli-vault --target-host bee@10.50.0.1 --use-remote-sudo
# or, once the tailnet route is approved:
nix run .#deploy -- .#protecli-vault --skip-checks -- -L
```

**The Vault is headless: no console, no KVM.** Any change to bridging, the WiFi
AP, or the firewall must be deployed from a laptop plugged into the management
port `enp6s0` with `192.168.200.2/24` (no gateway, no DNS — keep the hotspot for
internet):

```bash
ssh bee@192.168.200.1
```

Never deploy a network-shape change (bridges, `br-wifi`/hostapd, segment
assignment) over the WiFi or LAN link it is reconfiguring. Keep the previous
generation.

Build-only check that never touches the Vault:

```bash
nix build .#packages.x86_64-linux.protecli-vault
```

## Verification

Run on the Vault unless noted. Expected results in brackets.

### 1. WAN, bridges, policy routing

```bash
ip -br addr                                  # [enp1s0 DHCP + 192.168.100.2/24; one address per bridge]
ip -br link                                  # [br-homelab, br-gaming, br-ai, br-printer, br-wifi UP]
ip link show master br-homelab               # [enp4s0]
ip link show master br-gaming                # [enp5s0]
ip link show master br-ai                    # [enp3s0]
ip link show master br-printer               # [enp2s0]
ip link show master br-wifi                  # [wlp7s0]
ip -br addr show enp2s0                      # [no address: the port is never addressed]
ip rule                                      # [32749: to 10.64.0.1 uidrange unbound lookup 100,
                                             #  then to 10.0.0.0/24, 10.20.0.0/24, 10.30.0.0/24,
                                             #  10.40.0.0/24, 10.50.0.0/24 lookup main (32750-32754),
                                             #  then 192.168.200.0/24 lookup main (32764),
                                             #  then iif tailscale0 lookup 100 (32765)]
ip -6 rule                                   # [same priorities, including 32765 iif tailscale0 lookup 100]
ip route show table 100                      # [default dev wg0; unreachable default metric 1000;
                                             #  100.64.0.0/10 dev tailscale0]
ip -6 route show table 100                   # [default dev wg0 metric 1024; unreachable default metric 2048;
                                             #  fd7a:115c:a1e0::/48 dev tailscale0]
ip -6 route show default                     # [default dev wg0 metric 1024: Vault host IPv6]
ip route get 8.8.8.8 from 10.0.0.50 iif br-homelab   # [via enp1s0, NOT wg0]
```

### 2. DHCP authority and DNS

```bash
networkctl status br-gaming                  # [DHCPServer active, leases]
ss -lunp | grep ':67'                        # [nothing: Pi-hole DHCP is off]
dig +short example.com @10.0.0.1             # [an address]
dig +short example.com @127.0.0.1 -p 5335    # [an address: Unbound, via the wg0 forwarder]
dig +short AAAA example.com @127.0.0.1 -p 5335  # [AAAA records still resolve; transport is IPv4-only]
sudo journalctl -u unbound | tail            # [forwarder to 10.64.0.1, not raw recursion]
```

DNS must keep working with the tunnel down. The forwarder fails instantly because
table 100 carries an `unreachable` default at metric 1000, so `forward-first`
falls back to full recursion inside the same query:

```bash
sudo ip link set wg0 down
dig +short example.com @127.0.0.1 -p 5335    # [still resolves: recursive fallback]
dig +short example.com @10.0.0.1             # [still resolves]
sudo ip link set wg0 up
```

### 3. Firewall boundary and the media-egress path

```bash
sudo nft list ruleset | tee /tmp/nft-$(date +%F).ruleset
# [segment_prefixes set; per-bridge anti-spoof drops; mgmt deny;
#  tailscale0<->wg0 IPv6 exit accepts + IPv6 drop for everything else;
#  gaming->AI tcp/8080; wifi->printer tcp/22,7125,10088;
#  k3s nodes 140-144->printer tcp/10088; printer->WAN drop;
#  IPv4 tailscale0->wg0 + wg0->tailscale0; bogon egress;
#  `table ip6 nat` with `oifname "wg0" masquerade`;
#  WAN MSS clamp 1220 on wg0 and tailscale0;
#  exactly one `iifname "tailscale0" oifname "enp1s0" drop`]
```

Inter-segment probes (expected: homelab unreachable from gaming, AI port
reachable, printer reachable from wifi on the three allowed ports only):

```bash
# from the gaming PC
ping -c1 <homelab-host>                      # [fails: default deny]
# 10.30.0.10:8080                             # [connects: allow matrix]
```

The printer probes must bind the device. A tailnet laptop routes
`10.40.0.0/24` through `tailscale0` (table 52), where the generated
tailnet -> segment allow answers on *every* port — so a plain `curl` proves
nothing about the `br-wifi` rule:

```bash
# from wifi, on the LAN path
curl --interface wlp2s0 -sS http://10.40.0.10:7125/printer/info   # [connects: Moonraker]
curl --interface wlp2s0 -o /dev/null -w '%{http_code}\n' \
     http://10.40.0.10:10088/                    # [200: Fluidd]
curl --interface wlp2s0 -m3 http://10.40.0.10/   # [fails: tcp/80 is not allowed]
ping -c2 -I wlp2s0 10.40.0.10                    # [fails: no cross-segment ICMP]
# from gaming or ai
curl -m3 http://10.40.0.10:7125/printer/info     # [fails: leaf segment]
```

Anti-spoof: from a segment, add a foreign source address and try to reach the
WAN; the packet is dropped with `anti-spoof <bridge>:` in the journal.

Cluster printer route (end-to-end through Traefik and the `external-proxy`
pod; from a tailnet device or the LAN):

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://printer.cowlab.org/            # [200: Fluidd]
curl -sS -o /dev/null -w '%{http_code} %{content_type}\n' \
     'https://printer.cowlab.org/webcam/?action=snapshot'                       # [200 image/jpeg]
```

Printer WAN isolation (from the printer over SSH; LAN/tailnet only):

```bash
timeout 3 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' 2>/dev/null && echo open || echo blocked  # [blocked]
# and the Vault rule shows: `iifname "br-printer" oifname "enp1s0" ... drop`
# with the `dropped printer WAN:` journal prefix if anything tries.
```

### 3b. Pi-hole web UI access

The admin UI is **not** exposed directly to every segment:

| From | URL | Reachable |
| --- | --- | --- |
| Tailnet (any owner device) | `https://pihole.cowlab.org` (via the homelab nginx-proxy-manager, `*.cowlab.org` wildcard) or `http://protecli-vault.tail6d2e9b.ts.net/admin` | yes |
| Homelab segment | `http://10.0.0.1/admin` | yes (backend for the proxy) |
| WiFi / gaming / ai | `https://pihole.cowlab.org` | no: the forward chain denies segment -> homelab, and `80/443` to the gateway is allowed from `br-homelab` only |
| Management port | `http://192.168.200.1/admin` | yes (break-glass) |

The UI has its own password (Pi-hole `pwhash`). The reverse proxy forwards
`pihole.cowlab.org` to `http://10.0.0.1:80`; it lives in nginx-proxy-manager's
database on homelab, not in this repository.

### 4. WiFi

```bash
iw dev wlp7s0 info                           # [type AP, ssid beans-test, channel 149 (40MHz, center 151), master br-wifi]
systemctl is-active hostapd                  # [active]
networkctl status br-wifi                    # [DHCPServer active; a 10.50.0.x lease]
```

### 5. Tailscale exit node / subnet router

```bash
tailscale debug prefs                        # [NetfilterMode 0; AdvertiseRoutes = 0.0.0.0/0,
                                             #  10.0.0.0/24, 10.20.0.0/24, 10.30.0.0/24,
                                             #  10.40.0.0/24, 10.50.0.0/24]
tailscale status                             # [offers exit node; five subnet routes]
sudo wg show wg0 allowed-ips                 # [peer 0.0.0.0/0, ::/0]
ip -6 addr show dev wg0                      # [fc00:bbbb:bbbb:bb01::5:a94d/128]
sudo nft list ruleset | grep ts-             # [nothing, including after a cold reboot]
```

On a remote tailnet client:

```bash
tailscale set --exit-node=<vault>
curl -4 https://ifconfig.me                  # [a Mullvad IPv4 exit IP]
curl -6 https://ifconfig.me                  # [a Mullvad IPv6 exit IP, not the LAN's native IPv6]
ping 10.50.0.1                               # [subnet routing works, once approved]
tailscale set --exit-node=                   # (stop using the exit node)
```

Media egress must fail closed:

```bash
# with wg0 down, from qBittorrent/Prowlarr: downloads stop, not fall back to the WAN
```

### 6. Watchdog

```bash
sudo journalctl -u wg0-watchdog              # [emerg alert if the handshake is stale,
                                             #  or if ping -I wg0 1.1.1.1 / ping -6 -I wg0
                                             #  2606:4700:4700::1111 fails through wg0]
```

### 7. Secret hygiene

```bash
git grep -n "tskey-\|REPLACE_WITH\|BEGIN PRIVATE"   # [no real secrets committed]
```

## Manual Tailscale admin steps (one-time, per prefix)

1. Approve the Vault as an exit node.
2. Approve each advertised subnet route: `10.0.0.0/24`, `10.20.0.0/24`,
   `10.30.0.0/24`, `10.40.0.0/24`, `10.50.0.0/24`. `192.168.200.0/24` is never
   advertised.
3. Tag the node and disable key expiry.
4. Set the tailnet global nameserver to Pi-hole's tailnet IP, with
   **Override DNS servers** and **Use with exit node** both enabled.
5. The policy itself is `~/homelab-terraform/modules/tailscale/tailnet.hujson`
   (OpenTofu `tailscale_acl`), not a file in this repo.
6. Per-device opt-in: `tailscale set --exit-node=<vault>` (and
   `tailscale set --exit-node=` to opt out).

## Rollback

1. Reach the Vault over `enp6s0` (`192.168.200.1`) — the management port is
   unconditionally accepted. The tailnet control plane also stays reachable
   unless the box is down. From `bee-gpd`, if `ssh bee@192.168.200.1` hangs,
   tailscaled is hijacking `192.168.200.0/24` into table 52 (it does while the
   laptop uses the Vault as its exit node); `hosts/bee-gpd/modules/networking.nix`
   installs a rule at priority 5260 that keeps the subnet on the cable.
2. `sudo nixos-rebuild list-generations`; pick the last good generation `N` and
   activate it with its own script:
   `sudo /nix/var/nix/profiles/system-N-link/bin/switch-to-configuration switch`
3. Repoint the profile, or a reboot returns to the failed generation:
   `sudo nix-env -p /nix/var/nix/profiles/system --set /nix/var/nix/profiles/system-N-link`
   (this creates a new generation that reuses generation `N`'s closure — call it `M`).
4. Regenerate the bootloader from `M`:
   `sudo /nix/var/nix/profiles/system-M-link/bin/switch-to-configuration boot`
   The failed switch already rewrote `grub.cfg` with the failed generation first, so
   without this step the menu's default entry is the one that just failed.
5. `systemctl reset-failed` for the unit(s) that aborted the switch.
6. Re-run the verification set before considering the rollback complete.
7. Deep fallback: GRUB generation 50 (NixOS 25.05, kernel 6.12).

`sudo nixos-rebuild switch --rollback` does **not** work on this host: it needs
`<nixos-config>` in `NIX_PATH`, and the Vault is flake-only, so it dies with
`error: file 'nixos-config' was not found in the Nix search path`. Use steps 2-3.

### What a failed activation actually looks like

Rehearsed 2026-12-01 over the management cable (spec 29, task 2.23) with one
unit hard-wired to fail. Measured:

- `switch-to-configuration` exits 4 and prints `warning: the following units
  failed: <unit>`; `nixos-rebuild` stops there and reports the non-zero status.
- **`/run/current-system` moves to the failed generation anyway.** Recovery is
  not optional — the box is running the new system's units, some old ones, and
  the new one has a failed unit in it.
- The management link and the tailnet were untouched: `enp6s0` is not a bridge
  port, and the failure never reached the network units. Ping and `ssh` over
  the cable kept working for the whole drill, which is the property the port
  exists for.
- The failed generation is still *bootable* (the bad unit just fails), so after
  a reboot the same steps 2-4 still recover it — but the failed switch already
  rewrote `grub.cfg` with the failed generation first, so step 4 (regenerate
  the bootloader from the recovered generation) is what stops the next reboot
  coming straight back to it.

Automatic rollback is intentionally not implemented: a rollback to a generation
that predates the kill switch could restore plain-WAN egress for exit-node
clients.

## Operational notes

- **WAN**: DHCP from the CODA56 (Xfinity). The old static `10.0.0.227/24` is
  history. `192.168.100.2/24` is an alias on `enp1s0` for the modem GUI at
  `https://192.168.100.1` (source-restricted, HTTPS only).
- **DNS**: Unbound forwards to Mullvad's in-tunnel resolver (`10.64.0.1`) over
  `wg0`, with `forward-first: yes` so a tunnel outage falls back to full
  recursion out the WAN instead of losing DNS for the house. The forwarder is
  pinned to `10.64.0.1` by a `uidrange` rule (priority 32759) into table 100; a
  bare user rule also captured the recursive fallback and sent it into the
  blackhole (PR #146). Table 100's fail-closed defaults are `unreachable` on
  the WAN network (IPv4 metric 1000, IPv6 metric 2048 because Linux floors
  IPv6 route metrics at 1024), not a blackhole on `wg0`: networkd drops a
  network's routes with its link, and `unreachable` makes the forwarder fail
  instantly rather than stalling. Pi-hole's only upstream is `127.0.0.1#5335`.
  DNSSEC validation stays on, so a hijacked answer is SERVFAIL. Accepted
  trade-off: the fallback path exposes query names to the ISP.
- **DHCP**: systemd-networkd is the only DHCP server, one scope per bridge.
  Pi-hole `dhcp.active=false` is explicit because Pi-hole v6 persists
  `FTLCONF_*` values into `pihole.toml`; removing the env var does not revert
  them. Same reason `FTLCONF_dns_interface=""` is explicit.
- **Policy routing**: each bridge installs `to <subnet> lookup main`; the WAN
  network installs `iif tailscale0 lookup 100` with `Family=both` (IPv4 and
  IPv6). Order matters: tailnet-to-LAN must resolve through `main`, while
  internet-bound tailnet traffic falls into table 100 (`wg0` + `unreachable`
  defaults, IPv4 metric 1000 and IPv6 metric 2048). Table 100 also carries
  `100.64.0.0/10` and `fd7a:115c:a1e0::/48` back out `tailscale0`.
  `ManageForeignRoutingPolicyRules=no` keeps networkd from deleting
  Tailscale's own 5210-5270 fwmark rules and table 52.
- **Bridge netfilter**: `br_netfilter` is forced off
  (`bridge-netfilter-off.service`) because Docker loads it and it would feed
  each bridge's L2 frames to the routed `forward` chain (policy drop). Each
  bridge is one flat L2 domain; the L3 rules cover everything routed.
- **WiFi**: QCA6174A-5, 5 GHz only, `beans-test`, WPA3-SAE, channel 149, 40 MHz
  (center 151; `ap_isolate=1`). 6.18 needs `cfg80211.ieee80211_regdom=US` plus
  `ath10k-regdomain.service` before hostapd starts (the phy registers under the
  world domain otherwise and 5 GHz becomes NO-IR). 2.4 GHz-only clients (rpi3)
  need wire.
- **Tailscale flags**: `extraUpFlags` only apply on a fresh login; the same
  flags are re-applied on every boot via `extraSetFlags`. The advertise list is
  generated from the segment matrix, so changing a subnet changes the routes.
- **Mullvad**: one pinned relay, one device. `mullvadEndpoint` is the
  authoritative relay; it is currently `us-sea-wg-001` (`138.199.43.91`).
  The tunnel uses the account's IPv4 (`10.68.169.78/32`) and IPv6
  (`fc00:bbbb:bbbb:bb01::5:a94d/128`) addresses with `0.0.0.0/0, ::/0`
  allowed; exit-node IPv6 is NAT66ed onto the tunnel address, while the
  Vault's own IPv6 uses a main-table default via `wg0`. Changing location is a
  one-line edit; rotate the key when changing locations for privacy. A relay
  can stay *up* and still stop forwarding — `ca-van-wg-201` did exactly that
  with a healthy handshake — so `wg0-watchdog` probes both
  `ping -I wg0 1.1.1.1` and `ping -6 -I wg0 2606:4700:4700::1111` rather than
  the handshake age alone. Treat a watchdog alert as "pick another relay", not
  "wait it out". `tailscaled` runs `--netfilter-mode=off`: the Vault owns all
  forwarding.
- **App-only features**: DAITA, multihop, quantum-resistant tunnels and
  obfuscation are userspace-client features and are not available here.
