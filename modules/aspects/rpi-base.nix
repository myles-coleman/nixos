{
  flake.modules.nixos.rpi-base = {
    pkgs,
    lib,
    nixos-raspberrypi,
    ...
  }: {
    # Internal DNS only: never fall back to a public resolver.
    services.resolved.settings.Resolve.FallbackDNS = [];
    # Shared Raspberry Pi 5 base for every k3s cluster node (node0-node4).
    # Ported from the rpi5-nixos repository's `sharedConfig` (spec 16).
    imports = [
      nixos-raspberrypi.nixosModules.raspberry-pi-5.base
      nixos-raspberrypi.nixosModules.raspberry-pi-5.display-vc4
    ];

    # The 16K-page-size jemalloc overlay (node0-node3) changes the Rust toolchain
    # closure, so `zram-generator` is rebuilt from source rather than substituted.
    # Its test harness requires working user namespaces (`unshare` + `/proc/self`
    # writes), which the ARM build runner does not provide; the check is a
    # build-time-only concern and does not affect the runtime system.
    nixpkgs.overlays = [
      (final: prev: {
        zram-generator = prev.zram-generator.overrideAttrs (_: {doCheck = false;});
      })
    ];

    users.users.pi = {
      isNormalUser = true;
      description = "pi";
      extraGroups = ["wheel"];
      openssh.authorizedKeys.keys = [
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFFwn9u4rjBjifRODlycmjtEJRKfV2bSnwvDa5sC5Hpp bee@bee-gpd"
        # CI deploy key (public half of the `SSH_PRIVATE_KEY` Environment secret)
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGzbHiGJguieUhUnv5ktHoLjOhN9TqEUJS/zwDFZqrsC github-actions"
      ];
    };

    security.sudo.wheelNeedsPassword = false;

    # deploy-rs copies the CI-built closure as `pi` over `ssh-ng://`; the target
    # must trust that user or `require-sigs = true` rejects the unsigned paths.
    nix.settings.trusted-users = ["root" "pi"];

    # Read the CI-built and vendor caches on the ARM hosts too. substituters and
    # trusted-public-keys replace the defaults, so cache.nixos.org stays explicit.
    nix.settings.substituters = lib.mkForce [
      "https://nixos-monorepo.cachix.org"
      "https://nixos-raspberrypi.cachix.org"
      "https://cache.nixos.org/"
    ];
    nix.settings.trusted-public-keys = lib.mkForce [
      "nixos-monorepo.cachix.org-1:MNAHi+V4EsMMYxVqib+wZUmMgR86yx0lPCkAFPaHqwI="
      "nixos-raspberrypi.cachix.org-1:4iMO9LXa8BqhU+Rpg6LQKiGa2lsNh/j2oiYLNOQ5sPI="
      "cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY="
    ];

    services.openssh = {
      enable = true;
      settings.PasswordAuthentication = false;
      settings.PermitRootLogin = "no";
    };

    # mDNS for .local resolution on the LAN.
    services.avahi = {
      enable = true;
      nssmdns4 = true;
      publish = {
        enable = true;
        addresses = true;
        domain = true;
        hinfo = true;
        userServices = true;
        workstation = true;
      };
    };

    # Every k3s node uses a static address on `end0`. The vendor board module
    # defaults `networking.useDHCP = true`, which makes dhcpcd manage the k8s
    # `veth*`/`flannel.1`/`cni0` interfaces; during an online switch (k8s already
    # running) dhcpcd churns on them and never signals ready, hanging activation.
    networking.useDHCP = false;
    networking.dhcpcd.enable = false;

    time.timeZone = "America/Los_Angeles";
    i18n.defaultLocale = "en_US.UTF-8";

    hardware.enableRedistributableFirmware = true;

    # Preserved from the source nodes; do not bump without a migration.
    system.stateVersion = "25.05";
  };
}
