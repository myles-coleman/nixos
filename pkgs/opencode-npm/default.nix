{
  lib,
  stdenv,
  fetchurl,
  glibc,
  makeWrapper,
}:
stdenv.mkDerivation (finalAttrs: {
  pname = "opencode";
  version = "2.4.3";

  # The v2 line is published as the npm package `@opencode/cli`, whose
  # per-platform executable arrives in `@opencode/cli-linux-x64`. This installs
  # that executable directly: it is the same artifact the sandbox image
  # (`images/opencode-sandbox/Dockerfile`) installs, so the workstation and the
  # sandbox cannot drift.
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

  # Deliberately NOT autoPatchelfHook. The executable is a Bun single-file build:
  # the JavaScript payload is appended to the ELF, and rewriting the ELF in place
  # makes Bun stop finding it, so the binary falls back to being plain `bun`
  # (observed: `--version` printed 1.4.4 instead of opencode's version). The
  # unmodified binary runs correctly through the NixOS loader, so the wrapper
  # below does that instead of patching.
  nativeBuildInputs = [makeWrapper];

  # Not strip: `strip` shrinks the ELF by ~750 bytes and Bun then stops finding
  # its appended JavaScript payload, so the binary degrades to plain `bun`.
  # Together with the missing autoPatchelf, this keeps the file byte-identical to
  # the published tarball.
  dontStrip = true;

  dontConfigure = true;
  dontBuild = true;

  installPhase = ''
    runHook preInstall
    install -Dm0755 bin/opencode $out/libexec/opencode

    makeWrapper "${glibc}/lib64/ld-linux-x86-64.so.2" $out/bin/opencode \
      --add-flags "--library-path ${glibc}/lib $out/libexec/opencode"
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
