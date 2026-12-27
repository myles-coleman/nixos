# Guest-side configuration for the dedicated amd64 k3s node that runs game
# servers (games-node).
#
# Imported by `hosts/homelab/default.nix` under
# `microvm.vms.games-node.config.imports` alongside the shared aspects, so it is
# evaluated as part of homelab's closure (`nix flake check` type-checks it) and
# shares the host's /nix/store.
#
# Plain module (no flake refs): the aspect list and the `microvm.vms` wrapper
# live in the host's `default.nix`.
{
  config,
  pkgs,
  lib,
  ...
}: let
  # Fixed MAC: the guest renames `end0` to it and the host's nftables games-node
  # policy matches it alongside the deterministic `tap-games` interface.
  macAddress = "02:00:00:00:5a:05";

  # Persistent state that a tmpfs root would otherwise lose. `/etc/rancher/node`
  # is the only persisted path under `/etc/rancher`, so NixOS-managed
  # `/etc/rancher/k3s/registries.yaml` is regenerated each boot rather than
  # shadowed.
  volumeDir = "/var/lib/microvms/games-node/volumes";

  # The guest's own ciphertext. Contains its k3s agent token (the cluster-wide
  # agent token, not the server token) and its Tailscale auth key.
  sopsFile = ../../../secrets/hosts/games-node.yaml;

  # Cluster nodes that must reach this guest's kubelet and VXLAN endpoint.
  # Includes sandbox-node (10.0.0.146); this guest is 10.0.0.152.
  clusterNodes = ["10.0.0.140" "10.0.0.141" "10.0.0.142" "10.0.0.143" "10.0.0.144" "10.0.0.146"];

  # Build one iptables rule per node, because the firewall's extra commands take
  # iptables syntax and cannot express a source set without an ipset.
  perNodeRule = rule: lib.concatMapStringsSep "\n" (ip: "iptables -w -A nixos-fw -s ${ip} ${rule} -j nixos-fw-accept") clusterNodes;
in {
  config = lib.mkMerge [
    {
      # ── microvm shape ───────────────────────────────────────────────────────
      microvm = {
        machineId = "5a0d0000-0000-4000-8000-000000000004";

        # 6 GiB guest RAM, 6 vCPU. Budget on the ~15.5 GiB homelab host:
        # host reserve ~3 GiB + sandbox-node 5.5 GiB MemoryMax + games-node
        # 6.5 GiB MemoryMax = 15 GiB, leaving ~0.5 GiB of uncommitted headroom.
        mem = 6144;
        vcpu = 6;

        # Deterministic tap on homelab's br0. The host attaches `tap-games` to
        # br0 in `microvm@games-node`'s ExecStartPre, after microvm.nix's
        # `microvm-tap-interfaces@` creates it. Unlike the sandbox's
        # qemu-bridge-helper path this keeps the tap name stable for nftables.
        interfaces = [
          {
            type = "tap";
            id = "tap-games";
            mac = macAddress;
          }
        ];

        # Share the host's store instead of building a huge image.
        shares = [
          {
            source = "/nix/store";
            mountPoint = "/nix/.ro-store";
            tag = "ro-store";
            proto = "virtiofs";
          }
        ];

        volumes = [
          # containerd images + local-path PV data (game saves live here via
          # local-path PVCs). Current Minecraft + Palworld saves are ~11 GiB;
          # 100 GiB leaves room for saves, maps, and image pulls.
          {
            image = "${volumeDir}/var-lib-rancher.img";
            mountPoint = "/var/lib/rancher";
            size = 102400;
          }
          {
            image = "${volumeDir}/var-lib-kubelet.img";
            mountPoint = "/var/lib/kubelet";
            size = 5120;
          }
          # Keeps the node's tailnet identity instead of consuming a fresh auth
          # key each boot.
          {
            image = "${volumeDir}/var-lib-tailscale.img";
            mountPoint = "/var/lib/tailscale";
            size = 256;
          }
          # The SSH host key, stable across guest restarts.
          {
            image = "${volumeDir}/var-lib-ssh.img";
            mountPoint = "/var/lib/ssh";
            size = 64;
          }
          # The age key.
          {
            image = "${volumeDir}/var-lib-sops-nix.img";
            mountPoint = "/var/lib/sops-nix";
            size = 64;
          }
          # The agent node password — losing it means k3s rejects the node with
          # "Node password rejected".
          {
            image = "${volumeDir}/etc-rancher-node.img";
            mountPoint = "/etc/rancher/node";
            size = 64;
          }
        ];
      };

      # ── identity and networking ─────────────────────────────────────────────
      networking.hostName = "games-node";

      # Rename the guest NIC to `end0` on the fixed MAC so the shared flat
      # aspects work unchanged (they assume `end0`).
      systemd.network.links."10-end0" = {
        matchConfig.MACAddress = macAddress;
        linkConfig.Name = "end0";
      };

      networking.interfaces.end0.ipv4.addresses = [
        {
          address = "10.0.0.152";
          prefixLength = 24;
        }
      ];
      networking.defaultGateway = {
        address = "10.0.0.1";
        interface = "end0";
      };

      k3sAgent.interface = "end0";

      # ── node identity in the cluster ────────────────────────────────────────
      # A label + NoSchedule taint mirroring the cluster's `gpu=amd:NoSchedule`
      # and `sandbox=gvisor:NoSchedule` conventions. Game manifests pair a
      # nodeSelector with the toleration; the taint keeps system workloads off
      # the node.
      services.k3s.extraFlags = [
        "--node-label=games.node/role=game"
        "--node-taint=games=game:NoSchedule"
      ];

      # ── inbound firewall ────────────────────────────────────────────────────
      # `k3s-common` disables the firewall for every cluster node. The games
      # guest re-enables it because it is an internet-facing workload node, not
      # a general-purpose trusted cluster node.
      #
      # `networking.firewall.extraInputRules` is declared by the nftables backend
      # only, so these rules use `extraCommands` (inserted before the final
      # reject), matching the sandbox guest's pattern.
      networking.firewall = {
        enable = lib.mkForce true;
        extraCommands = ''
          # kubelet and flannel, from cluster nodes only
          ${perNodeRule "-p tcp --dport 10250"}
          ${perNodeRule "-p udp --dport 8472"}

          # operator SSH: the tailnet and homelab itself
          iptables -w -A nixos-fw -p tcp --dport 22 -s 100.64.0.0/10 -j nixos-fw-accept
          iptables -w -A nixos-fw -p tcp --dport 22 -s 10.0.0.150 -j nixos-fw-accept

          # pod and service traffic
          iptables -w -A nixos-fw -s 10.42.0.0/16 -j nixos-fw-accept
          iptables -w -A nixos-fw -s 10.43.0.0/16 -j nixos-fw-accept

          # Game NodePorts: the EC2 game proxy arrives over the tailnet; LAN
          # players arrive directly. Only the NodePort range is reachable, never
          # the game containers' pod IPs.
          iptables -w -A nixos-fw -p tcp --dport 30000:32767 -s 100.64.0.0/10 -j nixos-fw-accept
          iptables -w -A nixos-fw -p tcp --dport 30000:32767 -s 10.0.0.0/24 -j nixos-fw-accept
          iptables -w -A nixos-fw -p udp --dport 30000:32767 -s 100.64.0.0/10 -j nixos-fw-accept
          iptables -w -A nixos-fw -p udp --dport 30000:32767 -s 10.0.0.0/24 -j nixos-fw-accept
        '';
      };

      # `access` enables sshd; turn off its blanket port-22 rule in favor of the
      # scoped rules above.
      services.openssh.openFirewall = lib.mkForce false;
      services.openssh.settings.PasswordAuthentication = lib.mkForce false;
      services.openssh.hostKeys = [
        {
          type = "ed25519";
          path = "/var/lib/ssh/ssh_host_ed25519_key";
        }
      ];
      users.users.bee.openssh.authorizedKeys.keys = [
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFFwn9u4rjBjifRODlycmjtEJRKfV2bSnwvDa5sC5Hpp bee@bee-gpd"
      ];

      system.stateVersion = "25.05";
    }

    # ── secrets ───────────────────────────────────────────────────────────────
    # Dedicated ciphertext (never common.yaml): the guest gets only the scoped
    # k3s agent token and its Tailscale auth key, never the server token.
    #
    # The guard leaves the guest without secrets until the ciphertext is
    # committed, so the flake still evaluates while provisioning.
    (lib.mkIf (builtins.pathExists sopsFile) {
      sops.defaultSopsFile = sopsFile;

      # Install secrets from a SERVICE, not the stage-2 activation script: the
      # age key lives on a volume, and activation runs before volumes mount.
      sops.useSystemdActivation = true;
      sops.secrets.tailscale_auth_key = {
        owner = "root";
        mode = "0400";
        restartUnits = ["tailscaled.service"];
      };
      sops.secrets.k3s_agent_token = {
        owner = "root";
        mode = "0600";
        restartUnits = ["k3s.service"];
      };

      services.tailscale.authKeyFile = config.sops.secrets.tailscale_auth_key.path;
      services.k3s.tokenFile = config.sops.secrets.k3s_agent_token.path;

      systemd.services.k3s.after = ["sops-install-secrets.service"];
      systemd.services.k3s.wants = ["sops-install-secrets.service"];
    })
  ];
}
