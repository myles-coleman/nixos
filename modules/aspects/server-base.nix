{
  flake.modules.nixos.server-base = {pkgs, ...}: {
    # Internal DNS only: never fall back to a public resolver.
    services.resolved.settings.Resolve.FallbackDNS = [];
    environment.systemPackages = with pkgs; [
      git
      curl
      tldr
      gcc
      gnupg
      lm_sensors
    ];
  };
}
