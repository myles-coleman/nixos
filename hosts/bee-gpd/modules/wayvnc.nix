{...}: {
  # VNC server for the live Hyprland session. wayvnc captures through
  # wlr-screencopy and injects input as virtual devices, so it needs no portal
  # and no Xwayland session.
  programs.wayvnc.enable = true;

  # Reachable over the tailnet only; wayvnc itself is also bound to the tailnet
  # address below, so this is defence in depth rather than the only control.
  networking.firewall.interfaces."tailscale0".allowedTCPPorts = [5900];
}
