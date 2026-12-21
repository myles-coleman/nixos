{
  config,
  pkgs,
  lib,
  ...
}: {
  # SDL2 environment variable for Joy-Con button mapping (positional instead of label-based)
  environment.variables = {
    SDL_GAMECONTROLLER_USE_BUTTON_LABELS = "0";
  };

  environment.systemPackages = with pkgs; [
    brightnessctl #brightness control
    calibre
    ethtool
    tmux
    zsh-autosuggestions
    toybox #gives unix utilities like `killall`
    pcmanfm #file manager
    python313Packages.cmake
    mpv
    opencodeV2 # opencode v2 2.4.3 (prebuilt npm binary), replaces unstable.opencode
    ffmpeg
    redshift #blue light filter
    freecad
    blender #5.1.1; scripted via blender-headless / blender-preview for 3D-printable parts
    (callPackage ../../../pkgs/blender-tools {inherit blender;})
    unstable.orca-slicer #2.4.2, for the QIDI Q2 on 10.40.0.10: preferred over stable 2.3.2, which lags a release
    linuxConsoleTools #includes jstest for joystick testing
    evtest #for testing input events
    SDL2 #required for proper gamepad support in emulators
    wl-clipboard #clipboard sharing with Waydroid
    unstable.claude-code
    zathura
    unstable.prismlauncher
    remmina
    wvkbd
    python3
    typora
    bat

    # Spec 28: scripts/k3s-backup.sh runs from this workstation. `age` encrypts
    # the datastore snapshot (and age-keygen drives its --self-test), and
    # `sqlite3` verifies a restored artifact with PRAGMA integrity_check.
    age
    sqlite

    # Learning harness — local derivation repacking the upstream AppImage
    # payload onto nixpkgs Electron (x86_64 only). See pkgs/learnharness.
    (callPackage ../../../pkgs/learnharness {electron = unstable.electron_44;})
  ];
}
