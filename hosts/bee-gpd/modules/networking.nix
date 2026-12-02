{
  config,
  pkgs,
  lib,
  ...
}: {
  # Break-glass link to the protecli-vault's management port (enp6s0).
  # The Vault is headless: a cable from this laptop to enp6s0 plus a
  # 192.168.200.0/24 address is the only way back in after a bad network
  # generation. The profile is management-only: no default route, no DNS, so
  # WiFi/hotspot stays the internet path.
  systemd.network.enable = true;
  systemd.network.wait-online.enable = false; # Don't wait for networkd interfaces (NetworkManager handles connectivity)
  systemd.network.networks."10-eno1-vault-mgmt" = {
    matchConfig.Name = "eno1";
    address = ["192.168.200.2/24"];
    networkConfig = {
      ConfigureWithoutCarrier = true; # Works even when cable unplugged
      LinkLocalAddressing = "no";
      IPv6AcceptRA = false;
      # No gateway and no DNS on purpose: this link is management only.
      DNS = [];
    };
    linkConfig.RequiredForOnline = "no"; # Don't block boot
  };

  # Tailscale publishes the Vault's 192.168.200.0/24 into table 52 while this
  # laptop uses the Vault as its exit node, and its `from all lookup 52` rule
  # (priority 5270) outranks `main`. The break-glass cable then loses: ARP and
  # `curl --interface eno1 http://192.168.200.1/` still work, but
  # `ssh bee@192.168.200.1` never leaves eno1 (SYN absent on the Vault's
  # enp6s0; observed during the spec 29 task 2.23 rehearsal, 2026-12-01).
  # Put the management subnet in `main` ahead of Tailscale's rule so the port
  # is used whenever the cable is in.
  systemd.services.vault-mgmt-rule = {
    description = "Resolve 192.168.200.0/24 from main ahead of Tailscale's table 52";
    wantedBy = ["multi-user.target"];
    after = ["network.target"];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      # Idempotent: a stale rule from an earlier activation must not turn this
      # into a failed unit on the next boot.
      ExecStart = "${pkgs.writeShellScript "vault-mgmt-rule-add" ''
        ${pkgs.iproute2}/bin/ip rule del to 192.168.200.0/24 lookup main priority 5260 2>/dev/null || true
        ${pkgs.iproute2}/bin/ip rule add to 192.168.200.0/24 lookup main priority 5260
      ''}";
      ExecStop = "${pkgs.iproute2}/bin/ip rule del to 192.168.200.0/24 lookup main priority 5260";
    };
  };
}
