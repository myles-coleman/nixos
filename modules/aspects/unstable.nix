{inputs, ...}: {
  flake.modules.nixos.unstable = {config, ...}: {
    nixpkgs.overlays = [
      (final: _prev: {
        unstable = import inputs.nixpkgs-unstable {
          system = final.system;
          config.allowUnfree = true;
        };
        # opencode v2 at 2.4.3, installed from its published npm binary.
        #
        # Previously `inputs.opencodeV2.packages.<system>.default`, a source
        # build pinned to v2.0.23. That build cannot move forward: upstream's
        # node_modules fixed-output hash is calibrated to one bun version and
        # fails on any other (anomalyco/opencode#49063), which is what broke the
        # v2.4.3 bump. 2.4.3 is also the first line whose Tool.execute span
        # carries `gen_ai.tool.name`, which is what the agent dashboard reads.
        opencodeV2 = final.callPackage ../../pkgs/opencode-npm {};
      })
    ];
  };
}
