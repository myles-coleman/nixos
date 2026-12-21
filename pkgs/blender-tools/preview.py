"""Render a 2x2 contact sheet of a 3D model and print printability stats.

Run through `blender-preview <model>`, which launches Blender in background mode.
Blender units are treated as millimetres for STL/3MF-style meshes; the stats are
the raw coordinate extents.

Views: isometric (top-left), front (top-right), right (bottom-left), top
(bottom-right).
"""

import os
import subprocess
import sys
import tempfile

import bmesh
import bpy
import numpy as np
from mathutils import Vector


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    opts = {"input": None, "output": None, "res": 512, "samples": 24}
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg in ("-o", "--output"):
            opts["output"] = argv[i + 1]
            i += 2
        elif arg == "--res":
            opts["res"] = int(argv[i + 1])
            i += 2
        elif arg == "--samples":
            opts["samples"] = int(argv[i + 1])
            i += 2
        elif arg in ("-h", "--help"):
            raise SystemExit(
                "usage: blender-preview <model.stl|obj|glb|gltf|ply> "
                "[-o out.png] [--res 512] [--samples 24]"
            )
        elif opts["input"] is None:
            opts["input"] = arg
            i += 1
        else:
            raise SystemExit(f"blender-preview: unknown argument: {arg}")
    if not opts["input"]:
        raise SystemExit(
            "usage: blender-preview <model.stl|obj|glb|gltf|ply> "
            "[-o out.png] [--res 512] [--samples 24]"
        )
    if opts["output"] is None:
        opts["output"] = os.path.splitext(opts["input"])[0] + "-preview.png"
    return opts


def import_model(path):
    ext = os.path.splitext(path)[1].lower()
    if ext == ".stl":
        bpy.ops.wm.stl_import(filepath=path)
    elif ext == ".obj":
        bpy.ops.wm.obj_import(filepath=path)
    elif ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=path)
    elif ext == ".ply":
        bpy.ops.wm.ply_import(filepath=path)
    else:
        raise SystemExit(f"blender-preview: unsupported input format: {ext}")


def mesh_objects():
    return [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]


def world_bbox(objects):
    bpy.context.view_layer.update()
    mins = Vector((float("inf"),) * 3)
    maxs = Vector((float("-inf"),) * 3)
    for obj in objects:
        for corner in obj.bound_box:
            p = obj.matrix_world @ Vector(corner)
            mins = Vector((min(mins[k], p[k]) for k in range(3)))
            maxs = Vector((max(maxs[k], p[k]) for k in range(3)))
    return mins, maxs


def report_stats(objects, mins, maxs):
    dims = maxs - mins
    max_dim = max(dims) or 1.0
    eps = max(max_dim * 1e-5, 1e-7)
    total_tris = 0
    boundary = 0
    nonmanifold = 0
    loose = 0
    volume = 0.0
    for obj in objects:
        bm = bmesh.new()
        bm.from_mesh(obj.data)
        bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=eps)
        bm.verts.ensure_lookup_table()
        bm.edges.ensure_lookup_table()
        bm.faces.ensure_lookup_table()
        total_tris += sum(max(len(face.verts) - 2, 0) for face in bm.faces)
        boundary += sum(1 for edge in bm.edges if len(edge.link_faces) == 1)
        nonmanifold += sum(1 for edge in bm.edges if len(edge.link_faces) > 2)
        loose += sum(1 for vert in bm.verts if not vert.link_edges)
        if boundary == 0 and nonmanifold == 0:
            volume += bm.calc_volume(signed=False)
        bm.free()
    watertight = boundary == 0 and nonmanifold == 0 and loose == 0
    print(
        f"bbox: {dims.x:.2f} x {dims.y:.2f} x {dims.z:.2f} "
        f"(model units; STL numbers are mm)"
    )
    print(f"mesh: {len(objects)} object(s), {total_tris} triangles")
    print(
        f"topology: boundary_edges={boundary} nonmanifold_edges={nonmanifold} "
        f"loose_verts={loose} watertight={'yes' if watertight else 'no'}"
    )
    print(f"volume: {volume:.1f} cubic units")
    return max_dim


def apply_clay_material(objects):
    clay = bpy.data.materials.new("PreviewClay")
    clay.use_nodes = True
    bsdf = clay.node_tree.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = (0.55, 0.57, 0.62, 1.0)
    bsdf.inputs["Roughness"].default_value = 0.55
    for obj in objects:
        obj.data.materials.clear()
        obj.data.materials.append(clay)


def add_lights():
    scene = bpy.context.scene
    world = bpy.data.worlds.new("PreviewWorld")
    scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    bg.inputs["Color"].default_value = (0.045, 0.05, 0.065, 1.0)
    bg.inputs["Strength"].default_value = 1.0

    for name, rot, energy in (
        ("Key", (0.9, 0.25, 0.6), 3.5),
        ("Fill", (1.1, -0.4, -2.2), 1.2),
        ("Rim", (-0.7, 0.4, 2.6), 1.5),
    ):
        data = bpy.data.lights.new(name, "SUN")
        data.energy = energy
        data.angle = 0.25
        light = bpy.data.objects.new(name, data)
        light.rotation_euler = rot
        scene.collection.objects.link(light)


def setup_render(res, samples):
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = samples
    scene.cycles.use_denoising = True
    scene.render.resolution_x = res
    scene.render.resolution_y = res
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.render.film_transparent = False
    try:
        scene.view_settings.view_transform = "AgX"
    except TypeError:
        pass


def make_camera():
    scene = bpy.context.scene
    data = bpy.data.cameras.new("PreviewCamera")
    data.type = "ORTHO"
    cam = bpy.data.objects.new("PreviewCamera", data)
    scene.collection.objects.link(cam)
    scene.camera = cam
    return cam


def aim_iso(cam, center, max_dim):
    direction = Vector((1.0, -1.3, 0.9)).normalized()
    cam.location = center + direction * max_dim * 4.0
    cam.rotation_euler = (-direction).to_track_quat("-Z", "Y").to_euler()
    cam.data.ortho_scale = max_dim * 1.25
    cam.data.clip_start = max_dim * 0.01
    cam.data.clip_end = max_dim * 100.0


def render_views(objects, mins, maxs, res, samples, tmpdir):
    center = (mins + maxs) / 2.0
    max_dim = max(maxs - mins) or 1.0
    cam = make_camera()
    views = [
        ("iso", None),
        ("front", (Vector((0, -1, 0)), (np.pi / 2, 0, 0))),
        ("right", (Vector((1, 0, 0)), (np.pi / 2, 0, np.pi / 2))),
        ("top", (Vector((0, 0, 1)), (0, 0, 0))),
    ]
    paths = []
    for name, spec in views:
        if spec is None:
            aim_iso(cam, center, max_dim)
        else:
            direction, rot = spec
            cam.location = center + direction * max_dim * 4.0
            cam.rotation_euler = rot
            cam.data.ortho_scale = max_dim * 1.25
            cam.data.clip_start = max_dim * 0.01
            cam.data.clip_end = max_dim * 100.0
        path = os.path.join(tmpdir, f"{name}.png")
        bpy.context.scene.render.filepath = path
        bpy.ops.render.render(write_still=True)
        paths.append(path)
    return paths


def tile(paths, output):
    iso, front, right, top = paths
    try:
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-loglevel",
                "error",
                "-i",
                iso,
                "-i",
                front,
                "-i",
                right,
                "-i",
                top,
                "-filter_complex",
                "[0][1]hstack[top];[2][3]hstack[bottom];[top][bottom]vstack",
                output,
            ],
            check=True,
        )
        return output
    except (OSError, subprocess.CalledProcessError) as exc:
        print(f"blender-preview: ffmpeg contact sheet failed ({exc}); keeping {iso}")
        return iso


def main():
    opts = parse_args()
    input_path = os.path.abspath(opts["input"])
    output_path = os.path.abspath(opts["output"])
    if not os.path.exists(input_path):
        raise SystemExit(f"blender-preview: no such file: {input_path}")

    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    import_model(input_path)
    objects = mesh_objects()
    if not objects:
        raise SystemExit("blender-preview: imported file has no mesh objects")

    mins, maxs = world_bbox(objects)
    max_dim = report_stats(objects, mins, maxs)
    apply_clay_material(objects)
    add_lights()
    setup_render(opts["res"], opts["samples"])

    with tempfile.TemporaryDirectory(prefix="blender-preview-") as tmpdir:
        paths = render_views(objects, mins, maxs, opts["res"], opts["samples"], tmpdir)
        result = tile(paths, output_path)
    print(f"preview: {result}")


if __name__ == "__main__":
    main()
