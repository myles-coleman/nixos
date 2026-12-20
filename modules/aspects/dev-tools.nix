{
  flake.modules.nixos.dev-tools = {pkgs, ...}: {
    # Prebuilt dynamically-linked binaries (opencode's Bun-compiled CLI,
    # VSCode server, JetBrains, etc.) hardcode /lib64/ld-linux-x86-64.so.2 and
    # expect a generic FHS-style loader there. NixOS only ships a diagnostic
    # stub at that path by default (nix.dev/permalink/stub-ld); nix-ld
    # replaces it with a real one so these binaries run unmodified.
    programs.nix-ld.enable = true;

    # nix-ld's default library path only carries the libraries systemd and
    # nix depend on. opencode's native clipboard dlopens libwayland-client and
    # libxcb at runtime; without them (and their direct dependencies) it reports
    # "Clipboard read is not supported on this system". buildEnv links only the
    # listed packages, so include the transitive libs explicitly.
    programs.nix-ld.libraries = with pkgs; [
      wayland
      libxcb
      libffi
      libXau
      libXdmcp
    ];

    environment.sessionVariables = {
      AWS_PROFILE = "homelab";
      PRISMA_QUERY_ENGINE_LIBRARY = "${pkgs.prisma-engines}/lib/libquery_engine.node";
      PRISMA_QUERY_ENGINE_BINARY = "${pkgs.prisma-engines}/bin/query-engine";
      PRISMA_SCHEMA_ENGINE_BINARY = "${pkgs.prisma-engines}/bin/schema-engine";
    };

    environment.systemPackages = with pkgs; [
      prisma-engines
      kubectl
      kustomize
      wl-clipboard
      jq
      nix-output-monitor
      kubernetes-helm
      helmfile
      k9s
      docker
      terraform
      unstable.opentofu
      terragrunt
      awscli2
      nixos-anywhere
      argocd
      go-task
      nodejs_24
      dig
      slack
      uv
      openssl
      ranger
    ];
  };
}
