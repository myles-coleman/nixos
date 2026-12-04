{config, ...}: {
  # NixOS half: owns the `home-manager.*` globals and the `bee` user's Home
  # Manager entry, and wires the Home Manager half in. `home-manager.*` are
  # NixOS options, so they must not appear in the homeManager half below.
  flake.modules.nixos.home-zsh = {...}: {
    home-manager.useGlobalPkgs = true;
    home-manager.useUserPackages = true;
    home-manager.backupFileExtension = "backup";

    home-manager.users.bee = {
      imports = [
        config.flake.modules.homeManager.home-zsh
      ];

      home.username = "bee";
      home.homeDirectory = "/home/bee";
      home.stateVersion = "25.05";
    };
  };

  # Home Manager half: the shared zsh + oh-my-posh setup.
  flake.modules.homeManager.home-zsh = {pkgs, ...}: {
    programs.zsh = {
      enable = true;
      autosuggestion.enable = true;
      syntaxHighlighting.enable = true;
      enableCompletion = true;
      shellAliases = {
        rebuild = "sh ~/nixos/rebuild.sh";
        sh = "bash";
      };
      oh-my-zsh = {
        enable = true;
        plugins = [
          "colored-man-pages"
          "colorize"
          "history-substring-search"
        ];
      };
      initContent = ''
        # Initialize Oh My Posh with custom theme
        eval "$(oh-my-posh init zsh --config $HOME/.config/oh-my-posh/config.json)"

        # Report an OpenCode session to SigNoz.
        #
        # OpenCode hardcodes service.name to `opencode` and ignores
        # OTEL_SERVICE_NAME, so deployment.environment is what separates a local
        # session from the sandbox one on the agent-traces dashboard. The
        # collector DaemonSet publishes OTLP/HTTP as a hostPort on every node, so
        # no tunnel or ingress is involved; 10.0.0.140 is the control plane (any
        # node answers, and if that one is down local telemetry simply stops).
        #
        # The endpoint gates both the trace and the log exporter, so logs follow.
        # Run plain `opencode` for a session that should stay local.
        #
        # To make this the default: alias opencode=opencode-otel
        opencode-otel() {
          OTEL_EXPORTER_OTLP_ENDPOINT=http://10.0.0.140:4318 \
            OTEL_RESOURCE_ATTRIBUTES=deployment.environment=local,service.namespace=workstation \
            command opencode "$@"
        }
      '';
    };

    home.packages = [pkgs.oh-my-posh];

    xdg.configFile = {
      "oh-my-posh/config.json".source = ../../config/oh-my-posh-theme.json;
    };
  };
}
