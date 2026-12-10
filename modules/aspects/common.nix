{
  flake.modules.nixos.common = {pkgs, ...}: let
    mainUser = "bee";
    krisp-patcher =
      pkgs.writers.writePython3Bin "krisp-patcher"
      {
        libraries = with pkgs.python3Packages; [
          capstone
          pyelftools
        ];
        flakeIgnore = [
          "E501" # line too long (82 > 79 characters)
          "F403" # 'from module import *' used; unable to detect undefined names
          "F405" # name may be undefined, or defined from star imports: module
        ];
      }
      (builtins.readFile ../../config/krisp-patcher.py);
  in {
    # Internal DNS only: never fall back to a public resolver.
    services.resolved.settings.Resolve.FallbackDNS = [];

    users.users.${mainUser} = {
      isNormalUser = true;
      description = mainUser;
      extraGroups = ["networkmanager" "wheel" "input" "docker"];
      shell = pkgs.zsh;
      packages = with pkgs; [
        kdePackages.kate
      ];
    };

    programs.zsh.enable = true;

    environment.systemPackages = with pkgs; [
      vim
      wget
      obsidian
      discord
      # Browsers for the desktop hosts live in the `brave` aspect
      # (modules/aspects/brave.nix), which overlays Brave from its own nixpkgs
      # pin. Add chromium or firefox here if one is wanted on every host.
      ntfs3g #for mounting ntfs drives
      alejandra #for formatting in rebuild script
      libnotify #for system notifications
      fastfetch
      htop
      gnumake
      krisp-patcher
      hyprshot
      grim #screenshot tool for wayland (hyprshot dependency)
      slurp #region selection tool (hyprshot dependency)
      direnv
      tree
      gh
    ];

    swapDevices = [
      {
        device = "/swapfile";
        size = 16384;
      }
    ];

    boot.binfmt.emulatedSystems = ["aarch64-linux"];

    nixpkgs.config.allowUnfree = true;
    nix.settings.experimental-features = ["nix-command" "flakes"];
    nix.settings.trusted-users = ["root" "bee"];

    # Read the CI-built cache. pr.yaml and deploy.yaml push every host build
    # here through cachix-action, so a local rebuild substitutes instead of
    # rebuilding the closure from source. The cache is public — no token.
    # substituters/trusted-public-keys REPLACE the defaults, hence the
    # explicit cache.nixos.org entries.
    nix.settings.substituters = [
      "https://nixos-monorepo.cachix.org"
      "https://cache.nixos.org/"
    ];
    nix.settings.trusted-public-keys = [
      "nixos-monorepo.cachix.org-1:MNAHi+V4EsMMYxVqib+wZUmMgR86yx0lPCkAFPaHqwI="
      "cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY="
    ];

    time.timeZone = "America/Los_Angeles";
    i18n.defaultLocale = "en_US.UTF-8";
    i18n.extraLocaleSettings = {
      LC_ADDRESS = "en_US.UTF-8";
      LC_IDENTIFICATION = "en_US.UTF-8";
      LC_MEASUREMENT = "en_US.UTF-8";
      LC_MONETARY = "en_US.UTF-8";
      LC_NAME = "en_US.UTF-8";
      LC_NUMERIC = "en_US.UTF-8";
      LC_PAPER = "en_US.UTF-8";
      LC_TELEPHONE = "en_US.UTF-8";
      LC_TIME = "en_US.UTF-8";
    };

    virtualisation.docker.enable = true;
  };
}
