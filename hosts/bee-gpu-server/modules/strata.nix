{
  config,
  pkgs,
  lib,
  ...
}: let
  # ── The single swappable model value (spec 20, Unit 1) ───────────────────────
  #
  # The quantization is a first-class, swappable config value — NOT a build-time
  # choice. The engine is compiled per *card* (gfx1100), not per quant, and the
  # model lives on the persistent /data volume, so a swap is: change `modelQuant`
  # here, restart the container. No image rebuild, no engine recompile.
  #
  # See the runbook's "Quant swap" procedure: set the value; check the new quant's
  # VRAM/RAM requirement against what is free with KDE running; restart with a
  # generous --stop-timeout; confirm /health and /v1/models before re-enabling
  # traffic. Expect to re-tune `contextLength` and the resident budget.
  modelQuant = "IQ2_XS";
  modelFamily = "qwen";

  # The served alias. STABLE across quant swaps so consumers (the sandbox,
  # open-webui, mastra, bee-gpd) never learn which quant is behind it. Strata has
  # no --alias flag; the alias lives in the config's `aliases` list, which the
  # entrypoint's setup writes. This name must not change when `modelQuant` changes.
  modelAlias = "qwen3.8-flash-next";

  # Two directories, deliberately split:
  #
  #   modelsDir — the GGUF weights only. It is the user's single model store,
  #   shared with every other engine on this host, owned by `bee` and world
  #   readable so the files can be inspected without sudo. Mounted read-only at
  #   /data/models; the entrypoint is told about it with `MODEL_PATH` because
  #   since v0.2 the engine's own copy lives in /data/Strata-data/models and it
  #   does not look in /data/models at all. Without MODEL_PATH the start REFUSES
  #   (by design: otherwise it would re-download 68 GB) and `ALLOW_DOWNLOAD=1`
  #   would be the wrong fix. Verified against the v0.2.22 entrypoint: the
  #   legacy-layout guard returns early when MODEL_PATH is set, and the
  #   /data/models → /data/Strata-data migration skips a bind mount, so the
  #   68 GB is never touched or moved.
  #
  #   MODEL_PATH must name the *folder that holds the shards*, not the store
  #   root: the entrypoint only accepts model files directly inside the named
  #   directory (`has no .gguf ... directly in it`, entrypoint.sh:207) and exits
  #   2 with "Set MODEL_PATH=/data/models/IQ2_XS" otherwise. This store keeps
  #   every model in its own subfolder (`IQ2_XS/`, `orca-iq3_xxs/`, ...), so the
  #   value is derived from `modelQuant` and stays correct across a quant swap
  #   as long as the folder is named after the quant — which is this store's
  #   convention. Observed on 2026-11-29: MODEL_PATH=/data/models failed the
  #   first start exactly this way, and nothing was downloaded.
  #
  #   dataDir — everything the engine generates for itself: `state/` (presets,
  #   tuning, and the served API key), `Strata-data/` (prepared pack, drafter,
  #   and any models it downloads), `install/` (run settings, logs) and `home/`.
  #   Root-only 0700, out of the user's home.
  #
  # Both are on the NVMe; a model swap is a directory rename inside modelsDir,
  # never a re-download.
  modelsDir = "/home/bee/models";
  dataDir = "/var/lib/strata";

  # ── Which model this container serves (spec 33) ─────────────────────────────
  #
  # "iq2_xs" drives the v0.2 entrypoint exactly as before: environment variables
  # → `strata launch`. "orca" bypasses that entrypoint and runs `strata serve`
  # with a run profile, because OrcaRouter's fine-tune is not in Strata's
  # catalog — docs/ORCA.md is explicit that there is no `--family orca` — and it
  # needs --pack/--native/--ple-gguf.
  #
  # This is the single switch: change it, rebuild, deploy. Nothing on the data
  # volume migrates in either direction, because both paths read absolute paths
  # under /data, and the launch path's model store is a bind mount.
  servedModel = "orca";
  isOrca = servedModel == "orca";

  # OrcaRouter Qwen3.8-Flash-Next-Uncensored IQ3_XXS, two shards, operator-managed
  # in the model store like every other model. Shard 1 holds the PLE table, which
  # is why --native and --ple-gguf name the SAME file (docs/ORCA.md).
  orcaDir = "orca-iq3_xxs";
  orcaShard1 = "Qwen3.8-Flash-Next-Uncensored-IQ3_XXS-00001-of-00002.gguf";
  # The fine-tune's own vision projector (mmproj, ~908 MB), from the same gated
  # OrcaRouter GGUF repo as the shards. Operator-managed in the model store like
  # the weights: it is read-only inside the container, so serving never downloads
  # it. The base model's mmproj is not used — the fine-tune ships its own.
  orcaMmproj = "mmproj-Qwen3.8-Flash-Next-Uncensored-F16.gguf";
  orcaPackHost = "${dataDir}/Strata-data/packs/${orcaDir}";
  orcaPackCtr = "/data/Strata-data/packs/${orcaDir}";
  orcaGgufCtr = "/data/models/${orcaDir}/${orcaShard1}";
  orcaMmprojCtr = "/data/models/${orcaDir}/${orcaMmproj}";

  # `exe` is deliberately empty here and filled at container start: the engine
  # path inside the image carries its version
  # (/opt/strata/components/engine/0.1.69-linux-x86_64-hip-rx7900/strata), so
  # hardcoding it would silently break on the next image bump even though the
  # image digest in this file is pinned.
  #
  # The pack must be built with `iq_pack.py --compat-bf16` first. Serving the raw
  # GGUF instead would be silently wrong, not merely slow: for an ordinary
  # Qwen4Exp GGUF the small non-native projections (hyperconnection, attention,
  # PLE) are compressed by ordinary quantization and Strata's kernels read them
  # as BF16 (docs/ORCA.md). `strata models import --plan` calls these files
  # "unsloth UD-IQ3_XXS, plausible" and would happily start them — the trap this
  # whole path exists to avoid.
  orcaProfile = pkgs.writeText "strata-orca-profile.json" (builtins.toJSON {
    exe = "";
    args = [
      "--pack"
      orcaPackCtr
      "--native"
      orcaGgufCtr
      "--ple-gguf"
      orcaGgufCtr
      "--expert-profile"
      "/opt/strata/terminal/data/expert-profile.bin"
      "--expert-cache"
      "auto"
      "--prefill"
      "auto"
      "--spec"
      "4"
      "--spec-min-p"
      "0.5"
      "--mtp"
      "/data/Strata-data/mtp/rt"
      "--max-context"
      "100000"
      "--kv"
      "int8"
      "--kv-resident"
      "32768"
      "--vram-reserve-mib"
      "2014"
      "--vision"
    ];
    cwd = "/opt/strata";
    tokenizer = "${orcaPackCtr}/tokenizer";
    model_name = "orcarouter-qwen3.8-flash-next-uncensored-iq3_xxs";
    # The entrypoint normally writes `aliases` from modelAlias during setup,
    # but the Orca path bypasses the entrypoint; without this, requests naming
    # `qwen3.8-flash-next` (OpenCode, the transcriber) get a 404 model_not_found.
    aliases = [modelAlias];
    log = "/data/Strata-data/orca.log";
    host = "0.0.0.0";
    port = 8080;
    backend = "hip";
    # Pictures are read by the CPU reader (`strata-vision`), not the card's
    # `strata-vision-hip`: Strata's AMD notes say the HIP reader has not run on
    # RDNA3 (gfx1100), and CPU avoids taking ~1.4 GiB of VRAM from the expert
    # cache and the transcriber reserve. 768 tokens keeps detail for geometry
    # previews (CPU default is 300); 6 threads is nproc/2 on this 12-core host.
    # `exe` is filled at container start from the versioned engine dir, like
    # the engine path above. `model` is the text GGUF the reader opens
    # vocab-only (setup uses the first shard for this).
    vision = {
      exe = "";
      mmproj = orcaMmprojCtr;
      model = orcaGgufCtr;
      gpu = false;
      max_tokens = 768;
      threads = 6;
    };
  });

  # Inline, not a Nix-store script: a store script's `#!/nix/store/...` shebang
  # does not exist inside this Ubuntu-based image. The copy goes to /tmp because
  # the container's /run is root-owned and the container runs as uid 1000.
  orcaCmd = ''
    set -eu
    tmpl=/run/strata/orca-profile.json
    out=/tmp/orca-profile.json
    exe=$(ls -1d /opt/strata/components/engine/*/strata 2>/dev/null | head -1 || true)
    if [ -z "$exe" ] || [ ! -x "$exe" ]; then
      echo "strata-orca: no engine under /opt/strata/components/engine" >&2
      exit 1
    fi
    [ -f "$tmpl" ] || { echo "strata-orca: $tmpl is not mounted" >&2; exit 1; }
    /opt/strata/terminal/python/bin/python3 - "$tmpl" "$exe" "$out" <<'PY'
    import json, os, sys
    tmpl, exe, out = sys.argv[1:4]
    profile = json.load(open(tmpl))
    profile["exe"] = exe
    vision = profile.get("vision")
    if isinstance(vision, dict):
        reader = os.path.join(os.path.dirname(exe), "strata-vision")
        if not os.access(reader, os.X_OK):
            sys.exit(f"strata-orca: picture reader not found: {reader}")
        vision["exe"] = reader
    json.dump(profile, open(out, "w"), indent=1)
    PY
    exec /opt/strata/terminal/bin/strata serve --profile "$out"
  '';

  # The uid the container runs as (spec 23, nixos#63). 1000 is `bee` on the host,
  # so the read-only model store stays readable, and it is the value `--user`
  # passes. The gid is the host's `render` group: /dev/kfd and
  # /dev/dri/renderD128 are root-owned with group `render`, so membership is what
  # grants GPU access. Kept as bindings so `--user` and tmpfiles cannot drift.
  runtimeUid = 1000;
  runtimeGid = config.users.groups.render.gid;

  # Digest-pinned FIRST-PARTY image, so no pull credential is needed on the host.
  #
  # Upstream now ships the ROCm build itself (`rocm-gfx110x`), so
  # ./images/strata-rocm/ is retired: it existed only because there was no
  # first-party ROCm image, and upstream deleted the `setup.py` build path it
  # copied at v0.2.16. Upstream PR #1486 (the recipe's source) was closed
  # unmerged, so the authored Dockerfile is dead weight, not a fallback.
  #
  # Pinned to v0.2.22 because it is the newest tag with a *published* ROCm image:
  # v0.2.23 exists as a tag (2026-11-27) but `0.2.23-rocm-gfx110x` is not in GHCR
  # (verified with `docker manifest inspect`). Move to 0.2.23 for the DFlash 2
  # drafter on RDNA3 + `--model-path`/`--turbo` once that image is published.
  #
  # gfx1100 is maintainer-tested in this image, and its `rx7900` engine package
  # bundles ROCm 7.10.0a20251120 — the same pair the authored image pinned, so
  # the hipBLASLt/wheel risk is unchanged. `ldconfig -p` inside the image has
  # libatomic.so.1 (required by the Linux AMD engines since v0.2.15).
  #
  # Rollback: the previous image (Strata v0.1.45, self-built) is
  #   ghcr.io/myles-coleman/strata-rocm@sha256:fe278ebdf547f53e15f7c55c49a9a245d840a779261ff4c08bec26fb49653a1d
  # It reads the OLD layout (/data/{models,packs,mtp}), so a rollback also moves
  # the prepared pack and drafter back out of /data/Strata-data. Nothing is lost
  # if you skip that: the weights are the user's bind mount and are never moved,
  # and the pack/drafter regenerate. Budget a slow first start, not a download.
  image = "ghcr.io/niko1221/strata:0.2.22-rocm-gfx110x@sha256:1ac7136d88761c1c0ff9dc1234649a9460a086d459bb6ad6ed768266ce967eec";

  apiKeySecret = "strata_api_key";
  # Key rotation uses the engine's SUPPORTED path: the entrypoint always passes
  # `--api-key-env STRATA_LAUNCH_KEY` together with `--save-preset`, so the key
  # in the environment file replaces the one saved in the preset on every start.
  #
  # The Orca path (spec 33) reaches the same place by a different door: `serve`
  # bypasses the entrypoint, and the engine's server reads `STRATA_API_KEY` from
  # the environment BEFORE any profile `api_key`, so a rotation still takes
  # effect on restart without the key ever entering the Nix store or argv.
  #
  # The v0.1.x approach — rewriting `api_key` inside `${dataDir}/config/*.json` —
  # is deliberately gone: v0.2 keeps presets under `${dataDir}/Strata-data` and
  # does not read that file, so the old rotator would have reported success while
  # the server kept serving the previous key. That is the same silent-rotation
  # failure observed on 2026-11-01, one layout ago.
in {
  # The host's containers run on Docker. This must be set explicitly: the
  # oci-containers default is `podman` for stateVersion >= 22.05, which names the
  # unit `podman-strata.service` and breaks the sops `restartUnits` wiring (and
  # would run a second container runtime alongside the host's Docker).
  virtualisation.oci-containers.backend = "docker";

  virtualisation.oci-containers.containers.strata =
    {
      inherit image;

      ports = ["8080:8080/tcp"];

      volumes =
        [
          "${dataDir}:/data"
          # Read-only (spec 21, Unit 4): the engine reads weights, it does not write
          # them. Verified on the live host — the newest file under the model store
          # predates the running container, so normal serving performs no writes.
          # A model pull therefore has to happen on the host, which is the intended
          # workflow anyway (the store is a directory the operator manages).
          "${modelsDir}:/data/models:ro"
        ]
        # Read-only: it carries no secret (the key arrives by environment file) and
        # `exe` is patched in a /tmp copy at start, so the mount can stay immutable.
        ++ lib.optional isOrca "${orcaProfile}:/run/strata/orca-profile.json:ro";

      # The GHCR package is PUBLIC, so no pull credential is needed. (A public
      # package removes a whole credential from the host; the image contains only
      # our build of an open-source project.)

      # Model settings. `MODEL` is the swappable quant value; `API_KEY` is NOT set
      # here (it would land in the Nix store and in `docker run --env` argv) — it is
      # injected via the environment file rendered in `strata-env` below.
      #
      # Renamed/dropped since v0.1.45 (all evidenced in the v0.2.22 entrypoint, not
      # assumed): `HOST` and `LOW_RAM` are old-image settings the entrypoint now
      # ignores with a warning, so they are gone rather than left to warn. The
      # port and bind address are the entrypoint's business (`--access lan`).
      # `MODEL_PATH` is load-bearing (see modelsDir above).
      # PORT is needed in both paths: the image's healthcheck.sh reads it (and
      # `API_KEY` from the environment file) to probe /v1/models. Everything else
      # below is the launch path's, so it is emitted only for "iq2_xs".
      environment =
        {
          PORT = "8080";
        }
        // lib.optionalAttrs (!isOrca) {
          FAMILY = modelFamily;
          MODEL = modelQuant;
          MODEL_PATH = "/data/models/${modelQuant}";
          CONTEXT = "100000";
          # The launch path keeps pictures off (the sandbox and transcriber do
          # not need them, and the CPU reader would cost ~1 GiB host RAM); the
          # Orca serve path enables them with the CPU reader in `orcaProfile`.
          VISION = "no";
          KV = "int8";
          GPU = "0";
          # Headroom the engine deducts before it sizes the expert cache. This was
          # 3072 to keep Plasma (which shares the 7900 XTX) from being OOM-killed;
          # the desktop is gone as of 2026-12-01, so the reserve only has to cover
          # the transcriber, whose Vulkan whisper build peaks at ~733 MiB
          # (large-v3-turbo, the default) and ~1.7 GiB (large-v3, translation). 2014
          # leaves room for both and hands the remaining ~4.7 GB of the card to the
          # expert cache. `VRAM_RESERVE_MIB` is a v0.1.x variable: the v0.2 entrypoint
          # neither reads it nor lists it as ignored, so it is passed through the
          # supported advanced-settings path instead. Verified accepted by
          # `strata launch --plan`, which echoed `--set vram-reserve-mib=...`.
          #
          # Under `serve` (spec 33) the same reserve is an engine flag in the run
          # profile, because the entrypoint is bypassed.
          STRATA_SET = "vram_reserve_mib=2014";
        };

      # The API key arrives as `API_KEY=<secret>` from a root-only file rendered at
      # container start, so it never appears in argv, the environment of the Nix
      # build, or a committed file.
      environmentFiles = ["/run/strata/strata.env"];

      extraOptions = [
        # Device passthrough for this card (gfx1100), the same pair the v0.1.x
        # container used on the same host.
        "--device=/dev/kfd"
        "--device=/dev/dri/renderD128"
        # Numeric GIDs, not names: Docker resolves `--group-add <name>` against the
        # *container's* /etc/group, and the Ubuntu-based Strata image has no
        # `render`/`video` entries, so the names fail with "no matching entries in
        # group file" (gid 26 even shows up as `tape` inside the image). These GIDs
        # come from NixOS's own group definitions and are load-bearing now that the
        # container is non-root (spec 23).
        "--group-add=${toString config.users.groups.video.gid}"
        "--group-add=${toString config.users.groups.render.gid}"
        # Non-root (spec 23, nixos#63). Unchanged from the v0.1.x image, but the
        # reason is now different: the first-party image runs as root by default
        # ("GPU device files, page-locked memory", docs/DOCKER.md), and everything
        # it writes lives under /data, which this uid owns. Verified with
        # `strata launch --plan` as 1000:303 against the real model store — the
        # plan completed and wrote its scratch state. The runtime start is the
        # remaining check; if it fails, dropping this line is the documented
        # fallback and the spec-23 regression is the cost.
        #
        # Expected noise, NOT a failure: the v0.2.22 entrypoint's `phase()` writes
        # a progress string to the root-owned /run/strata-phase, so as uid 1000 it
        # logs `cannot create /run/strata-phase: Permission denied` on every
        # start. That write is `2>/dev/null || true`, and nothing in the image
        # reads the file (entrypoint.sh:48/55, no readers), so the start proceeds.
        # Do not read this line as the uid-1000 regression; the real cause of a
        # failed start is the `[X]` line that follows it.
        "--user=${toString runtimeUid}:${toString runtimeGid}"
        # `--ipc=host` is deliberately NOT used. A private IPC namespace is the
        # default; 2 GiB of /dev/shm covers HIP's buffers and is far above the
        # 64 MiB default that would otherwise apply.
        "--shm-size=2g"
        # `seccomp=unconfined` is deliberately NOT used. The Docker default profile
        # allows the ioctls ROCm needs; if a specific syscall is refused, add a
        # narrow custom profile rather than reopening the whole filter.
        "--ulimit=memlock=-1"
        # SIGTERM releases tens of GB of page-locked RAM; give it time so the next
        # quant can allocate.
        "--stop-timeout=120"
      ];
    }
    # Bypass the image's entrypoint on the Orca path: it only maps environment
    # variables onto `strata launch` and cannot express a run profile (no
    # --pack/--native/--ple-gguf flags exist on `launch`).
    // lib.optionalAttrs isOrca {
      entrypoint = "/bin/sh";
      cmd = ["-c" orcaCmd];
    };

  # ── Secrets ──────────────────────────────────────────────────────────────────
  # The Strata API key lives in secrets/hosts/bee-gpu-server.yaml (see .sops.yaml).
  # A rotation restarts the container so the new credential is picked up. No GHCR
  # credential is needed: the image package is public.
  sops.secrets.${apiKeySecret} = {
    owner = "root";
    mode = "0400";
    # Only the container consumes this key. `container@nixos.service` (the retired
    # nspawn sandbox from spec 20) must NOT be listed: it no longer exists, and
    # `systemctl try-restart` on a missing unit exits 5, which fails
    # sops-install-secrets outright — every secret change then leaves the host
    # with a half-installed secret set and no restart.
    restartUnits = ["docker-strata.service"];
  };

  # Render the container environment file from the decrypted API key. `partOf`
  # ties it to the container's lifecycle so a secret rotation (which restarts
  # docker-strata) re-renders the file before the container starts again.
  systemd.services.strata-env = {
    description = "Render the Strata container environment file from sops";
    wantedBy = ["docker-strata.service"];
    before = ["docker-strata.service"];
    after = ["sops-install-secrets.service"];
    requires = ["sops-install-secrets.service"];
    partOf = ["docker-strata.service"];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      RuntimeDirectory = "strata";
      RuntimeDirectoryMode = "0700";
    };
    script = ''
      umask 077
      key="$(cat ${config.sops.secrets.${apiKeySecret}.path})"
      # API_KEY is what the image's healthcheck.sh reads; STRATA_API_KEY is what
      # the engine's server reads, and it takes precedence over a profile's
      # `api_key` (spec 33: the `serve` path bypasses --api-key-env).
      printf 'API_KEY=%s\nSTRATA_API_KEY=%s\n' "$key" "$key" > /run/strata/strata.env
    '';
  };

  # ── The Orca compat pack (spec 33) ───────────────────────────────────────────
  #
  # OrcaRouter's GGUF cannot be served as-is: ordinary quantization compresses the
  # hyperconnection, attention and PLE projections, which Strata's kernels read as
  # BF16, so `iq_pack.py --compat-bf16` has to expand them first (docs/ORCA.md).
  # The pack is ~1.4 GB and takes ~19 s, because experts and the 28.8 GB PLE table
  # are left in the GGUF (`--experts-bin` is off).
  #
  # This unit makes that reproducible instead of a manual step: a wiped or
  # restored data volume rebuilds the pack before the container starts, and a
  # missing model store or mmproj fails here with a readable message rather than
  # as a container crash loop or an image request that cannot be read. Packing is
  # a no-op once `index.txt` exists; the file checks always run.
  systemd.services.strata-orca-pack = lib.mkIf isOrca {
    description = "Build OrcaRouter's compat-BF16 pack when it is missing, after checking the shard and mmproj are present (spec 33)";
    wants = ["docker.service"];
    after = ["docker.service"];
    before = ["docker-strata.service"];
    requiredBy = ["docker-strata.service"];
    serviceConfig = {
      Type = "oneshot";
      # A first boot may have to pull the 4 GB image before packing.
      TimeoutStartSec = "30min";
    };
    script = ''
      gguf=${modelsDir}/${orcaDir}/${orcaShard1}
      if [ ! -f "$gguf" ]; then
        echo "strata-orca-pack: $gguf is missing. Put the OrcaRouter shards in ${modelsDir}/${orcaDir} first (both shards; shard 1 holds the PLE table)." >&2
        exit 1
      fi
      mmproj=${modelsDir}/${orcaDir}/${orcaMmproj}
      if [ ! -f "$mmproj" ]; then
        echo "strata-orca-pack: $mmproj is missing. Download the OrcaRouter mmproj (${orcaMmproj}) into ${modelsDir}/${orcaDir} first." >&2
        exit 1
      fi
      pack=${orcaPackHost}
      [ -f "$pack/index.txt" ] && exit 0
      # Absolute path: a systemd unit does not inherit the interactive PATH, so a
      # bare `docker` fails here with status 127 even though it works in a shell.
      exec ${config.virtualisation.docker.package}/bin/docker run --rm \
        --user=${toString runtimeUid}:${toString runtimeGid} \
        -v ${dataDir}:/data -v ${modelsDir}:/data/models:ro \
        --entrypoint /opt/strata/terminal/python/bin/python3 ${image} \
        /opt/strata/terminal/tools/iq_pack.py \
        --gguf /data/models/${orcaDir}/${orcaShard1} \
        --out /data/Strata-data/packs/${orcaDir} --compat-bf16
    '';
  };

  # The engine state lives under /var/lib/strata and belongs to the container's
  # runtime uid; the weights live in the user's model store and stay readable.
  # tmpfiles creates both so a fresh host converges without a manual mkdir, and so
  # `bee` can read modelsDir.
  systemd.tmpfiles.rules = [
    # `Z` is recursive and idempotent on purpose (spec 23): the tree was written
    # as root before the container went non-root, and a restored backup or a
    # hand-run container can reintroduce root ownership, so the runtime uid is
    # reasserted on every boot rather than migrated once.
    "d ${dataDir} 0700 ${toString runtimeUid} ${toString runtimeGid} -"
    "Z ${dataDir} 0700 ${toString runtimeUid} ${toString runtimeGid} -"
    "d ${modelsDir} 0755 bee users -"
  ];

  # ── restrict the published port (spec 21, Unit 4) ────────────────────────────
  #
  # Docker DNATs a published port before the host's firewall sees it, so
  # `networking.firewall` cannot restrict 8080. `DOCKER-USER` is the supported
  # hook and is evaluated before Docker's own forward rules.
  #
  # Only the tailnet may reach it, plus the gaming segment by explicit grant
  # in spec 29's allow matrix (gaming -> AI tcp/8080). The alternative —
  # binding the container to the tailnet IP — was rejected: Docker can start
  # before tailscaled, and the container would then fail to bind at boot.
  systemd.services.strata-port-guard = {
    description = "Allow Strata's port 8080 only from the tailnet and the gaming segment";
    wants = ["docker.service"];
    after = ["docker.service"];
    wantedBy = ["multi-user.target"];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    script = ''
      # iptables accepts only one --in-interface per rule. Loopback is not named:
      # traffic the host sends to itself goes through OUTPUT and never traverses
      # FORWARD, so it is unaffected either way.
      #
      # The accept is inserted first so it sits above the catch-all drop.
      # The gaming segment by explicit matrix grant, and this segment's own
      # gateway. Tailnet clients arrive SNATed to the gateway (the Vault
      # masquerades `iifname tailscale0 oifname br-*`), so without the gateway
      # source an owner using the tailnet subnet route would be refused even
      # though the ACL allows it.
      for src in 10.20.0.0/24 10.30.0.1; do
        ${pkgs.iptables}/bin/iptables -C DOCKER-USER \
          -s "$src" -p tcp --dport 8080 -j ACCEPT 2>/dev/null \
          || ${pkgs.iptables}/bin/iptables -I DOCKER-USER \
            -s "$src" -p tcp --dport 8080 -j ACCEPT
      done
      ${pkgs.iptables}/bin/iptables -C DOCKER-USER \
        -p tcp --dport 8080 ! -i tailscale0 -j DROP 2>/dev/null \
        || ${pkgs.iptables}/bin/iptables -I DOCKER-USER \
          -p tcp --dport 8080 ! -i tailscale0 -j DROP

      # The transcriber container summarizes transcripts through this API, so it
      # has to be exempt from the catch-all drop above: its traffic arrives on
      # the docker bridge, not on tailscale0. Verified the hard way — without
      # this, a request from inside the container to 100.127.170.8:8080 hangs
      # until it times out.
      #
      # Deleted and re-inserted at position 1 on every run, because the drop is
      # itself inserted at position 1: relying on -C alone can leave the accept
      # underneath the drop, where it never matches.
      ${pkgs.iptables}/bin/iptables -D DOCKER-USER \
        -s 172.17.0.0/16 -p tcp --dport 8080 -j ACCEPT 2>/dev/null || true
      ${pkgs.iptables}/bin/iptables -I DOCKER-USER 1 \
        -s 172.17.0.0/16 -p tcp --dport 8080 -j ACCEPT
    '';
  };
}
