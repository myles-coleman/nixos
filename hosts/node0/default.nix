{
  config,
  inputs,
  ...
}: let
  # Flake-level aspect registry (closed over so the NixOS module's own `config`
  # does not shadow it).
  aspects = config.flake.modules.nixos;
in {
  # k3s control plane (NVMe + disko, 16K page size). Host aspect: listing an
  # aspect enables it. Vendor board/kernel modules and host-local files stay
  # plain imports (spec 16).
  flake.modules.nixos.node0 = {config, ...}: {
    imports =
      [
        inputs.nixos-raspberrypi.nixosModules.raspberry-pi-5.page-size-16k
        inputs.disko.nixosModules.disko
        ../../modules/rpi/disko-config.nix
        ../../modules/sops.nix
        inputs.sops-nix.nixosModules.sops
      ]
      ++ (with aspects; [
        k3s-common
        k3s-token-sops
        node-health
        tailscale
        k3s-server
      ])
      ++ (with aspects; [
        rpi-base
      ]);

    networking.hostName = "node0";
    networking.interfaces.end0.ipv4.addresses = [
      {
        address = "10.0.0.140";
        prefixLength = 24;
      }
    ];
    networking.defaultGateway = "10.0.0.1";
    # Resolver comes from the k3s-common aspect (Pi-hole on the Vault).

    # Tailscale (spec 20, Units 2-3): the fleet-wide model path needs a route on
    # every node. The shared auth key lives in secrets/common.yaml, which the k3s
    # nodes are already recipients of.
    sops.secrets.tailscale_auth_key = {
      sopsFile = ../../secrets/common.yaml;
      owner = "root";
      mode = "0400";
      restartUnits = ["tailscaled.service"];
    };
    services.tailscale.authKeyFile = config.sops.secrets.tailscale_auth_key.path;

    # Server-side (spec 20): agents — the four Pi workers and the microvm sandbox
    # node — join with the shared agent token, which cannot be used to join as a
    # server. Passed as a *file* so the token never lands in argv or the Nix store.
    services.k3s.agentTokenFile = config.sops.secrets.k3s_agent_token.path;
  };
}
