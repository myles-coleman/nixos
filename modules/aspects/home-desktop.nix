{config, ...}: {
  # NixOS half: owns the `home-manager.*` globals and wires the shared desktop
  # Home Manager half into the `bee` user. `home-zsh` also contributes to the
  # same `home-manager.users.bee` entry; the two halves merge.
  flake.modules.nixos.home-desktop = {...}: {
    home-manager.useGlobalPkgs = true;
    home-manager.useUserPackages = true;
    home-manager.backupFileExtension = "backup";

    home-manager.users.bee = {
      imports = [
        config.flake.modules.homeManager.home-desktop
      ];
    };
  };

  # Home Manager half: the shared desktop home configuration from the legacy
  # `modules/home.nix`, minus the zsh/oh-my-posh base now owned by `home-zsh`.
  # The desktop-only zsh deltas (direnv hook, ssh TERM alias) are kept here.
  flake.modules.homeManager.home-desktop = {pkgs, ...}: {
    home.pointerCursor = {
      package = pkgs.bibata-cursors;
      name = "Bibata-Modern-Classic";
      size = 16;
      gtk.enable = true;
      x11.enable = true;
    };

    programs.direnv = {
      enable = true;
      nix-direnv.enable = true;
    };

    programs.kitty = {
      enable = true;
      themeFile = "Catppuccin-Mocha";
      settings = {
        font_family = "CaskaydiaCove Nerd Font Mono";
        bold_font = "auto";
        italic_font = "auto";
        bold_italic_font = "auto";
        font_size = 16;
        background_opacity = "0.9";
        window_padding_width = 10;
      };
    };

    # Desktop-only zsh additions. `home-zsh` provides the shared base; these
    # lines concatenate onto it via `types.lines`.
    programs.zsh.initContent = ''
      # Re-initialize direnv hook after oh-my-posh to prevent precmd clobbering
      eval "$(direnv hook zsh)"

      # Fix kitty TERM issue on remote machines that lack xterm-kitty terminfo
      alias ssh="TERM=xterm-256color ssh"
    '';

    home.packages = [pkgs.hyprpaper];

    # Waybar is supervised rather than started with a bare `waybar &` in
    # start.sh so a crash restarts it. Waybar 0.15 aborted when PipeWire
    # restarted — which any rebuild that bumps it does — because libpulse's
    # reconnect re-entered waybar's AudioBackend::connectContext; 0.16 fixes
    # that, but systemd is still the right owner. Not enabled with WantedBy:
    # greetd does not put the session in graphical-session.target, so
    # start.sh imports the compositor environment and starts the unit.
    systemd.user.services.waybar = {
      Unit.Description = "Waybar status bar";
      Service = {
        ExecStart = "${pkgs.unstable.waybar}/bin/waybar";
        Restart = "always";
        RestartSec = 2;
      };
    };

    programs.git = {
      enable = true;
      settings = {
        user = {
          name = "Myles Coleman";
          email = "mylescoleman05@gmail.com";
        };
        init.defaultBranch = "main";
        pull.rebase = true;
      };
    };

    home.file = {
      # OpenCode status-bar TUI plugin (branch / model / session cost)
      ".config/opencode/plugins/status/tui.tsx".source = ../../config/opencode/plugins/status/tui.tsx;
    };

    xdg.configFile = {
      "wallpaper1.jpg".source = ../../config/wallpaper1.jpg;

      # OpenCode CLI settings. `plugins` passes options to the status-bar plugin;
      # the key is the plugin's path under the config dir, not its `id`.
      "opencode/cli.json".text = builtins.toJSON {
        "$schema" = "https://opencode.ai/v2/cli.json";
        animations = true;
        diffs.wrap = "word";
        session = {
          sidebar = "auto";
          scrollbar = false;
          thinking = "show";
        };
        plugins = [
          {
            package = "./plugins/status";
            options = {
              branch = true;
              model = true;
              cost = true;
              version = false;
              separator = "  ·  ";
            };
          }
        ];
      };

      "rofi/config.rasi".source = ../../config/rofi/config.rasi;
      "rofi/catppuccin-mocha.rasi".source = ../../config/rofi/catppuccin-mocha.rasi;

      "waybar/config".source = ../../config/waybar/config;
      "waybar/style.css".source = ../../config/waybar/style.css;
      "waybar/wvkbd-toggle.sh" = {
        source = ../../config/waybar/wvkbd-toggle.sh;
        executable = true;
      };

      "MangoHud/MangoHud.conf".source = ../../config/mangohud/MangoHud.conf;
      "MangoHud/custom.conf".source = ../../config/mangohud/custom.conf;
    };
  };
}
