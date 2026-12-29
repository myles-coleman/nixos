{
  lib,
  stdenv,
  fetchurl,
}:
stdenv.mkDerivation (finalAttrs: {
  pname = "opencode";
  version = "2.4.3";

  # The v2 line is published as the npm package `@opencode/cli`, whose
  # per-platform executable arrives in `@opencode/cli-linux-x64`. This installs
  # that executable directly for the desktop; the sandbox image
  # (`images/opencode-sandbox/Dockerfile`) installs the same npm artifact at its
  # own pinned version (2.6.7) independently of this desktop pin.
  #
  # A source build is deliberately not used. Upstream's `node_modules`
  # fixed-output hash is calibrated against a single bun version and fails with a
  # hash mismatch on any other (anomalyco/opencode#49063); v2.4.3 and v2.4.0 both
  # failed that way. The published tarball has no such coupling.
  src = fetchurl {
    url = "https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-${finalAttrs.version}.tgz";
    hash = "sha256-4fvenAQbq1R4QhSdCSc/OHqkBi/aUfnBavfcM5q7Ab4=";
  };

  # The tarball's root directory; the executable lives at bin/opencode inside it.
  sourceRoot = "package";

  # Deliberately NOT autoPatchelfHook, and deliberately not wrapped through a
  # manually-invoked ld.so (an earlier version of this derivation did that).
  # Both rewrite or reroute the ELF's interpreter, and both break the same
  # thing twice over:
  #
  # 1. The executable is a Bun single-file build: the JavaScript payload is
  #    appended to the ELF, and rewriting the ELF in place (patchelf, strip -
  #    even strip alone shrinks it by ~750 bytes) makes Bun stop finding the
  #    payload, so the binary degrades to plain `bun` (observed: `--version`
  #    printed 1.4.4 instead of opencode's version).
  # 2. opencode's background service relaunches itself by re-executing
  #    `/proc/self/exe` with a bare `serve --service` argv. If the process was
  #    started through a `ld.so --library-path ... libexec/opencode` wrapper,
  #    `/proc/self/exe` resolves to ld.so itself, not to opencode - the
  #    relaunch then execs ld.so with no `--library-path` and no target, which
  #    tries (and fails) to dynamically link a nonexistent file named `serve`
  #    ("serve: error while loading shared libraries: serve: cannot open
  #    shared object file").
  #
  # So this installs the untouched executable byte-for-byte and leans on
  # programs.nix-ld (enabled host-wide in the dev-tools aspect) to give the
  # binary's hardcoded /lib64/ld-linux-x86-64.so.2 interpreter somewhere real
  # to point to, exactly as a generic non-NixOS distro would. That keeps
  # /proc/self/exe pointing at the real binary, so opencode's self-relaunch
  # works too.
  dontStrip = true;

  dontConfigure = true;
  dontBuild = true;

  installPhase = ''
    runHook preInstall
    install -Dm0755 bin/opencode $out/bin/opencode
    runHook postInstall
  '';

  meta = {
    description = "OpenCode agent CLI, prebuilt npm binary";
    homepage = "https://opencode.ai";
    license = lib.licenses.mit;
    mainProgram = "opencode";
    # The npm platform packages are per-architecture; this pin is the x64 Linux
    # one. Add hunks for the others only when a host needs them.
    platforms = ["x86_64-linux"];
  };
})
