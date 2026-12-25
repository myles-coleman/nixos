{
  flake.modules.nixos.desktop = {pkgs, ...}: {
    services.greetd = {
      enable = true;
      settings = {
        default_session = {
          # Launch via start-hyprland, not the Hyprland binary directly: the wrapper
          # sets up XDG/portals and avoids Hyprland's "launched without
          # start-hyprland" error overlay (https://wiki.hypr.land/Getting-Started/Master-Tutorial/)
          command = "${pkgs.tuigreet}/bin/tuigreet --time --remember --cmd start-hyprland";
          user = "greeter";
        };
      };
    };

    programs.hyprland = {
      enable = true;
      xwayland.enable = true;
      package = pkgs.unstable.hyprland; #fix for screencopy black screenshot bug in 0.49.0
      portalPackage = pkgs.unstable.xdg-desktop-portal-hyprland;
    };

    environment.variables = {
      NIXOS_OZONE_WL = "1";
      WLR_NO_HARDWARE_CURSORS = "1";
      AWS_PROFILE = "homelab";
    };

    hardware = {
      graphics.enable = true;
    };

    environment.systemPackages = with pkgs; [
      dunst
      kitty
      rofi
      swww
      networkmanagerapplet
      pamixer
      pavucontrol
      zenity
      blueman
      nwg-look
      catppuccin-gtk
      kdePackages.dolphin
      wofi
      # Waybar 0.16 speaks Hyprland's Lua dispatch protocol. The stable pin
      # still ships 0.15, whose workspace clicks send the legacy
      # `dispatch workspace N` string that Hyprland 0.57 with hyprland.lua
      # rejects, so the workspace buttons do nothing.
      unstable.waybar
    ];

    xdg.portal.enable = true;
    xdg.portal.extraPortals = [pkgs.xdg-desktop-portal-gtk];

    # Enable sound with PipeWire
    services.pulseaudio.enable = false;
    security.rtkit.enable = true;
    services.pipewire = {
      enable = true;
      alsa.enable = true;
      alsa.support32Bit = true;
      pulse.enable = true;
      jack.enable = true;
    };

    # Enable Bluetooth support
    hardware.bluetooth = {
      enable = true;
      powerOnBoot = true;
      settings = {
        General = {
          Enable = "Source,Sink,Media,Socket";
        };
      };
    };
    services.blueman.enable = true;

    # Font configuration
    fonts = {
      enableDefaultPackages = true;
      fontDir.enable = true;
      packages = with pkgs; [
        noto-fonts
        noto-fonts-cjk-sans
        noto-fonts-color-emoji
        nerd-fonts.meslo-lg
        meslo-lgs-nf
        font-awesome
        material-icons
        material-design-icons
      ];
      fontconfig = {
        defaultFonts = {
          monospace = ["MesloLGS Nerd Font Mono"];
          sansSerif = ["Noto Sans"];
          serif = ["Noto Serif"];
        };
      };
    };
  };
}
