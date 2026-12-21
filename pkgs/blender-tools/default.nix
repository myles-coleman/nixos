{
  blender,
  symlinkJoin,
  writeShellScriptBin,
}:
symlinkJoin {
  name = "blender-tools";
  paths = [
    (writeShellScriptBin "blender-headless" ''
      usage() {
        echo "usage: blender-headless <script.py> [args...]" >&2
      }
      if [ "$#" -lt 1 ] || [ "$1" = "-h" ] || [ "$1" = "--help" ]; then
        usage
        exit 2
      fi
      script="$1"
      shift
      if [ "''${1:-}" = "--" ]; then shift; fi
      exec ${blender}/bin/blender \
        --background --factory-startup --disable-autoexec \
        --python-exit-code 1 --python "$script" -- "$@"
    '')
    (writeShellScriptBin "blender-preview" ''
      usage() {
        echo "usage: blender-preview <model.stl|obj|glb|gltf|ply> [-o out.png] [--res 512] [--samples 24]" >&2
      }
      if [ "$#" -lt 1 ] || [ "$1" = "-h" ] || [ "$1" = "--help" ]; then
        usage
        exit 2
      fi
      exec ${blender}/bin/blender \
        --background --factory-startup --disable-autoexec \
        --python-exit-code 1 --python ${./preview.py} -- "$@"
    '')
  ];
}
