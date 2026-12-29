{
  config,
  pkgs,
  lib,
  ...
}: let
  wan = "enp1s0";
  mgmt = "enp6s0";

  # Must outrank every generated segment rule and the tailnet's
  # `iif tailscale0 lookup 100` rule (32765), or tailnet-to-management traffic
  # falls into table 100 (wg0); see the reservation note in segments.nix.
  mgmtRulePriority = 32764;
in {
  # ── Use systemd-networkd (not NetworkManager) ──────────────────────
  networking.useNetworkd = true;
  networking.useDHCP = lib.mkForce false;
  networking.networkmanager.enable = false;

  # ── Disable default NixOS firewall and NAT modules ─────────────────
  # All firewall/NAT rules are managed via nftables in firewall.nix
  networking.firewall.enable = lib.mkForce false;
  networking.nat.enable = false;

  # ── Disable systemd-resolved entirely ──────────────────────────────
  # The Vault resolves through its own Pi-hole (127.0.0.1:53), which fronts
  # the recursive Unbound on 127.0.0.1:5335.
  services.resolved.enable = false;

  # Internal only: the Vault resolves through its own Pi-hole. The Docker
  # daemon keeps a bootstrap resolver for the first image pull before Pi-hole
  # exists (see default.nix).
  networking.nameservers = ["127.0.0.1"];

  # ── IPv4 + IPv6 forwarding (required for routing) ──────────────────
  boot.kernel.sysctl = {
    "net.ipv4.conf.all.forwarding" = true;
    # IPv6 is forwarded only on the tailnet exit path (firewall.nix); LAN
    # segments and the Vault's own resolver stay IPv4-only.
    "net.ipv6.conf.all.forwarding" = true;
    # Tailscale subnet-router traffic arrives on tailscale0 with a 100.64/10
    # source while its reverse path is the WAN default; strict rp_filter drops
    # it. Keep the policy loose (each segment bridge also sets
    # IPv4ReversePathFilter=loose in the generated .network file).
    "net.ipv4.conf.all.rp_filter" = 2;
    "net.ipv4.conf.default.rp_filter" = 2;
    # Every bridge is one flat L2 domain: its ports must reach each other
    # without the routed-traffic forward chain dropping the bridged frames.
    # Docker loads br_netfilter, which otherwise feeds those frames to
    # `inet filter forward` (policy drop). Keep the bridge out of the IP hook;
    # the L3 rules still cover everything that is routed between segments.
    "net.bridge.bridge-nf-call-iptables" = 0;
    "net.bridge.bridge-nf-call-ip6tables" = 0;
  };

  # Docker sets the bridge sysctls when it starts, after systemd-sysctl.
  # Re-assert them after Docker (and whenever Docker restarts).
  systemd.services.bridge-netfilter-off = {
    description = "Keep the segment bridges out of the IP forward chain";
    wantedBy = ["multi-user.target"];
    after = ["docker.service" "systemd-modules-load.service"];
    partOf = ["docker.service"];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    script = ''
      ${pkgs.procps}/bin/sysctl -w net.bridge.bridge-nf-call-iptables=0
      ${pkgs.procps}/bin/sysctl -w net.bridge.bridge-nf-call-ip6tables=0
    '';
  };

  # ── Allow interfaces to be plugged/unplugged dynamically ───────────
  systemd.network = {
    enable = true;
    wait-online.anyInterface = true;

    # The segment bridges, their member ports, addresses, DHCP scopes and
    # per-segment policy rules are generated from the matrix in segments.nix.
    networks = {
      # WAN: DHCP from the Hitron CODA56 modem-only bridge. The 192.168.100.2/24
      # alias is for the modem's source-restricted status GUI at 192.168.100.1.
      # (The `iif tailscale0 lookup 100` policy rule is attached to this network
      # in segments.nix, because it must exist whenever the tailnet is usable.)
      "10-wan" = {
        matchConfig.Name = wan;
        address = ["192.168.100.2/24"];
        networkConfig = {
          DHCP = "ipv4";
          IPv4Forwarding = true;
          IPv6AcceptRA = false;
        };
        dhcpV4Config = {
          UseDNS = true;
          UseRoutes = true;
        };
        routes = [
          # Fail-closed defaults for routing table 100, for both families. They
          # must live on a link that stays up: networkd drops a network's routes
          # when its link goes down, and wg0 is exactly the link that fails.
          # `unreachable` (rather than a silent blackhole) makes Unbound's
          # in-tunnel forwarder fail instantly, so `forward-first` falls back to
          # recursion without a multi-second stall - and the query never leaks
          # out the WAN. The IPv6 default keeps exit-node IPv6 fail-closed too.
          # Linux clamps IPv6 route metrics to a floor of 1024, so the IPv6
          # unreachable default must sit above the wg0 route at 2048; metric
          # 1000 would win over wg0 and blackhole all exit IPv6.
          {
            Destination = "0.0.0.0/0";
            Table = 100;
            Metric = 1000;
            Type = "unreachable";
          }
          {
            Destination = "::/0";
            Table = 100;
            Metric = 2048;
            Type = "unreachable";
          }
        ];
        linkConfig.RequiredForOnline = "routable";
      };

      # Management port: separate subnet for SSH safety. No bridge, no DHCP:
      # the break-glass laptop is configured by hand at 192.168.200.2/24.
      "10-mgmt" = {
        matchConfig.Name = mgmt;
        address = [config.vault.mgmtAddress];
        networkConfig = {
          ConfigureWithoutCarrier = true;
          LinkLocalAddressing = "no";
          IPv6AcceptRA = false;
        };
        # Tailnet-to-management traffic must never fall into table 100 (wg0).
        # The firewall drops it as well; this is the routing half.
        routingPolicyRules = [
          {
            To = config.vault.mgmtSubnet;
            Table = 254;
            Priority = mgmtRulePriority;
          }
        ];
        linkConfig.RequiredForOnline = "no";
      };
    };

    # enp2s0 was the inert spare port; it is now the printer segment's port and
    # is matched by the generated `30-enp2s0.network` from segments.nix. Do not
    # add a catch-all match here: two .network files on one Path/Name collide,
    # and networkd binds the lowest-numbered one, silently shadowing the segment.
  };
}
