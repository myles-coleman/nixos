{
  config,
  inputs,
  ...
}: let
  aspects = config.flake.modules.nixos;
in {
  flake.modules.nixos.bee-gpu-server = {
    config,
    pkgs,
    lib,
    ...
  }: let
    mainUser = "bee";
  in {
    imports =
      [
        ./hardware-configuration.nix
        # Desktop removed on purpose (2026-12-01). Plasma/KWin/kscreenlocker held
        # ~3.4 GB of VRAM on the card that also serves Strata, and its lock screen
        # alone was 1.1 GB. The file is kept, so restoring the desktop is one
        # uncommented line plus a rebuild. This also drops what desktop.nix
        # carried besides Plasma: PipeWire audio, Bluetooth, and system fonts.
        # ./modules/desktop.nix
        ./modules/gpu.nix
        ./modules/containers.nix
        ./modules/strata.nix
        ./modules/transcriber.nix
        ./modules/mullvad.nix
        ../../modules/sops.nix
        ../../modules/steam-remote-play-client.nix
        inputs.sops-nix.nixosModules.sops
        inputs.home-manager.nixosModules.default
      ]
      ++ (with aspects; [
        access
        sudo
        tailscale
        networkmanager
        home-zsh
        cli-core
        cli-extras
        server-base
        unstable
      ]);

    # UEFI boot with systemd-boot
    boot.loader.systemd-boot.enable = true;
    boot.loader.efi.canTouchEfiVariables = true;

    networking.hostName = "bee-gpu-server";

    # GPU server must stay reachable — block suspend/hibernate from any source
    systemd.sleep.settings.Sleep = {
      AllowSuspend = "no";
      AllowHibernation = "no";
      AllowHybridSleep = "no";
      AllowSuspendThenHibernate = "no";
    };

    users.users.${mainUser} = {
      extraGroups = ["networkmanager" "wheel" "docker" "video" "render"];
      openssh.authorizedKeys.keys = [
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFFwn9u4rjBjifRODlycmjtEJRKfV2bSnwvDa5sC5Hpp bee@bee-gpd"
        # CI deploy key (public half of the `SSH_PRIVATE_KEY` Environment secret)
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGzbHiGJguieUhUnv5ktHoLjOhN9TqEUJS/zwDFZqrsC github-actions"
      ];
    };

    # Tailscale: host-local scalar; enable/package/openFirewall come from the
    # `tailscale` aspect.
    services.tailscale.useRoutingFeatures = "both";

    # LAN address on the protecli-vault's AI segment (spec 29).
    #
    # The Vault's br-ai is 10.30.0.0/24 and reserves 10.30.0.10 for this host's
    # MAC. This profile replaces the hand-made NetworkManager profile
    # `vault-temp` (static 192.168.1.10, DNS 192.168.1.1), which was the last
    # piece of the retired 192.168.1.0/24 LAN. The address is static rather than
    # a DHCP lease so the host is reachable the moment the cable's segment
    # becomes br-ai; delete `vault-temp` after the first switch.
    networking.networkmanager.ensureProfiles.profiles.lan-ai = {
      connection = {
        id = "lan-ai";
        type = "ethernet";
        interface-name = "enp42s0";
        autoconnect = "true";
        # Win over any leftover imperative profile on the same interface.
        autoconnect-priority = "100";
      };
      ipv4 = {
        method = "manual";
        address1 = "10.30.0.10/24,10.30.0.1";
        dns = "10.30.0.1;";
      };
      ipv6.method = "ignore";
    };

    # Per-instance OpenCode sandbox secrets (server password + scoped git PAT).
    sops.defaultSopsFile = ../../secrets/hosts/bee-gpu-server.yaml;
    # Install secrets via the systemd unit rather than the activation script so
    # container@nixos can be ordered after sops-install-secrets.service.
    sops.useSystemdActivation = true;

    # System packages (shared CLI/server tools come from aspects)
    environment.systemPackages = with pkgs; [
      tmux
      bat
      python3

      # KDE/Plasma applications — commented out with the desktop (2026-12-01);
      # they pull the KDE closure in without a session to run them.
      # kdePackages.plasma-browser-integration
      # kdePackages.kdeconnect-kde
      # kdePackages.kate
      # kdePackages.dolphin
      # kdePackages.konsole
      # kdePackages.gwenview
      # kdePackages.ark
      # kdePackages.spectacle
      # kdePackages.okular
      # kdePackages.filelight
      # kdePackages.kcalc
      # kdePackages.partitionmanager

      # Misc
      remmina
    ];

    # Swap
    swapDevices = [
      {
        device = "/swapfile";
        size = 16384;
      }
    ];

    # Firewall
    networking.firewall.enable = true;
    networking.firewall.allowedTCPPorts = [3389];

    nixpkgs.config.allowUnfree = true;
    nix.settings.experimental-features = ["nix-command" "flakes"];
    nix.settings.trusted-users = ["root" "bee"];

    time.timeZone = "America/Los_Angeles";
    i18n.defaultLocale = "en_US.UTF-8";

    system.stateVersion = "25.05";
  };
}
