#!/usr/bin/env python3
"""
Headless Blender 5.x Whitebox Previsualization Runner (render_blend_previs.py).

Cross-platform (Windows / macOS / Linux) Modes:
  0. Pre-flight environment check (run before SeedAudio or Blender rendering):
     render_blend_previs.py --check
  1. Build & render from a Python bpy scene script (+ optional lossless SeedAudio WAV mux):
     render_blend_previs.py --script build_scene.py --audio shot_01.wav --out-dir ./clay-previs/my-shot --name my_shot
  2. Re-render an existing user-edited .blend file:
     render_blend_previs.py --blend ./clay-previs/my-shot/my_shot.blend --out-mp4 ./clay-previs/my-shot/my_shot_v2.mp4

Outputs:
  - Editable .blend file (when --script is used)
  - H.264 yuv420p MP4 (+faststart, with optional 48kHz stereo AAC audio) encoded via ffmpeg
  - Timestamped multi-frame QA Contact Sheet PNG for visual review
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

try:
    from PIL import Image, ImageDraw
    HAS_PIL = True
except ImportError:
    HAS_PIL = False

SKILL_SCRIPTS_DIR = Path(__file__).resolve().parent


def detect_os_key() -> str:
    if os.name == "nt" or sys.platform.startswith("win"):
        return "windows"
    if sys.platform == "darwin":
        return "macos"
    return "linux"


def _version_sort_key(path_str: str) -> tuple:
    nums = [int(x) for x in re.findall(r"\d+", path_str)]
    return (nums, path_str)


def resolve_blender_bin() -> tuple[str | None, str | None]:
    """Return (blender_path, error_note). Respects explicit BLENDER_BIN override."""
    env_bin = os.environ.get("BLENDER_BIN", "").strip()
    if env_bin:
        p = Path(env_bin).expanduser()
        if p.is_file():
            return str(p), None
        return None, f"BLENDER_BIN is set to '{env_bin}', but the file does not exist."

    which_hit = shutil.which("blender") or shutil.which("Blender")
    if which_hit:
        return which_hit, None

    os_key = detect_os_key()
    candidates: list[str] = []
    if os_key == "macos":
        candidates.extend([
            "/Applications/Blender.app/Contents/MacOS/Blender",
            str(Path.home() / "Applications" / "Blender.app" / "Contents" / "MacOS" / "Blender"),
        ])
        globbed = sorted(glob.glob("/Applications/Blender*.app/Contents/MacOS/Blender"), key=_version_sort_key, reverse=True)
        candidates.extend(globbed)
    elif os_key == "windows":
        pf_dirs = [
            os.environ.get("ProgramFiles", r"C:\Program Files"),
            os.environ.get("ProgramW6432", r"C:\Program Files"),
            os.environ.get("LOCALAPPDATA", ""),
        ]
        found_win: list[str] = []
        for base in pf_dirs:
            if not base:
                continue
            found_win.extend(glob.glob(os.path.join(base, "Blender Foundation", "Blender*", "blender.exe")))
            found_win.extend(glob.glob(os.path.join(base, "Programs", "Blender Foundation", "Blender*", "blender.exe")))
        local_app = os.environ.get("LOCALAPPDATA", "")
        if local_app:
            found_win.extend(glob.glob(os.path.join(local_app, "Microsoft", "WinGet", "Packages", "*Blender*", "**", "blender.exe"), recursive=True))
        found_win.sort(key=_version_sort_key, reverse=True)
        candidates.extend(found_win)
        candidates.append(r"C:\Program Files (x86)\Steam\steamapps\common\Blender\blender.exe")
    else:
        candidates.extend(["/usr/bin/blender", "/usr/local/bin/blender", "/snap/bin/blender"])

    for c in candidates:
        if c and Path(c).is_file():
            return c, None
    return None, None


def resolve_ffmpeg_bin() -> str | None:
    env_bin = os.environ.get("FFMPEG_BIN", "").strip()
    if env_bin and Path(env_bin).is_file():
        return env_bin
    which_hit = shutil.which("ffmpeg")
    if which_hit:
        return which_hit
    os_key = detect_os_key()
    exe = "ffmpeg.exe" if os_key == "windows" else "ffmpeg"
    candidates: list[str] = []
    if os_key == "macos":
        candidates.extend(["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"])
    elif os_key == "windows":
        local_app = os.environ.get("LOCALAPPDATA", "")
        if local_app:
            candidates.append(
                os.path.join(
                    local_app, "Programs", "tuotu-drama-studio", "resources",
                    "app.asar.unpacked", "node_modules", "ffmpeg-static", "ffmpeg.exe",
                )
            )
    # Source repo fallback
    repo_root = SKILL_SCRIPTS_DIR.parents[3] if len(SKILL_SCRIPTS_DIR.parents) >= 4 else Path.cwd()
    candidates.append(str(repo_root / "backend" / "node_modules" / "ffmpeg-static" / exe))
    for c in candidates:
        if c and Path(c).is_file():
            return c
    return None


def probe_blender_version(blender_bin: str | None) -> str | None:
    if not blender_bin:
        return None
    try:
        proc = subprocess.run([blender_bin, "--version"], capture_output=True, text=True, timeout=15)
        if proc.returncode == 0 and proc.stdout:
            return proc.stdout.strip().splitlines()[0].strip()
    except Exception:
        pass
    return None


def format_blender_install_guide(os_key: str | None = None) -> str:
    key = os_key or detect_os_key()
    if key == "windows":
        return (
            "未检测到本机 Blender（Windows）：\n"
            "  方式 1（推荐 Win10/Win11 一键安装）：winget install -e --id BlenderFoundation.Blender\n"
            "  方式 2（官网安装包）：前往 https://www.blender.org/download/ 下载 Windows Installer (.msi)，"
            "保持默认安装到 C:\\Program Files\\Blender Foundation\\Blender 5.x\\（脚本会自动探测该路径）；\n"
            "  若使用便携版 (.zip)，请设置环境变量 BLENDER_BIN=D:\\path\\to\\blender.exe 后重试。"
        )
    if key == "macos":
        return (
            "未检测到本机 Blender（macOS）：\n"
            "  方式 1（推荐 Homebrew 一键安装）：brew install --cask blender\n"
            "  方式 2（官网安装包）：前往 https://www.blender.org/download/ 下载 macOS (.dmg) "
            "（Apple Silicon 或 Intel），将 Blender.app 拖入 /Applications 目录后重试。"
        )
    return (
        "未检测到本机 Blender（Linux）：\n"
        "  请前往 https://www.blender.org/download/ 安装 Blender 5.x（或运行 sudo snap install blender --classic），"
        "或设置环境变量 BLENDER_BIN=/path/to/blender 后重试。"
    )


def read_tuotu_runtime() -> dict | None:
    tuotu_home = Path(os.environ.get("TUOTU_HOME_DIR", "").strip() or (Path.home() / ".tuotu-drama"))
    manifest = tuotu_home / "runtime.json"
    if manifest.is_file():
        try:
            return json.loads(manifest.read_text(encoding="utf-8"))
        except Exception:
            return None
    return None


def build_contact_sheet(
    frame_paths: list[Path],
    fps: float,
    out_path: Path,
    ffmpeg_bin: str | None = None,
    max_cells: int = 12,
) -> None:
    if not frame_paths:
        return
    out_path.parent.mkdir(parents=True, exist_ok=True)
    total = len(frame_paths)
    count = min(max_cells, total)
    indices = [int(round(i * (total - 1) / max(1, count - 1))) for i in range(count)]
    picked = [(idx, frame_paths[idx]) for idx in indices]

    if HAS_PIL:
        sample_im = Image.open(picked[0][1])
        sw, sh = sample_im.size
        portrait = sh > sw
        cols = 4 if count >= 8 else max(1, count)
        rows = (count + cols - 1) // cols
        tw, th = (270, 480) if portrait else (480, 270)
        if abs((sw / max(1, sh)) - (tw / th)) > 0.2:
            th = int(round(tw * (sh / max(1, sw))))

        sheet = Image.new("RGB", (cols * tw, rows * th), (18, 22, 30))
        draw = ImageDraw.Draw(sheet)
        for cell_i, (frame_idx, fpath) in enumerate(picked):
            im = Image.open(fpath).convert("RGB").resize((tw, th), Image.Resampling.LANCZOS)
            r, c = divmod(cell_i, cols)
            x0, y0 = c * tw, r * th
            sheet.paste(im, (x0, y0))
            t_sec = frame_idx / max(1.0, fps)
            label = f"f{frame_idx + 1:03d} | {t_sec:5.2f}s"
            draw.rectangle([x0 + 6, y0 + 6, x0 + 126, y0 + 26], fill=(12, 16, 24))
            draw.text((x0 + 12, y0 + 10), label, fill=(242, 247, 255))

        sheet.save(out_path, "PNG")
        return

    # Zero-PIL fallback: generate tiled contact sheet via FFmpeg
    if not ffmpeg_bin:
        return
    cols = 4 if count >= 8 else max(1, count)
    rows = (count + cols - 1) // cols
    tmp_list = out_path.parent / f"._sheet_list_{os.getpid()}.txt"
    try:
        tmp_list.write_text(
            "\n".join(f"file '{p.resolve().as_posix()}'" for _, p in picked) + "\n",
            encoding="utf-8",
        )
        subprocess.run(
            [
                ffmpeg_bin, "-y",
                "-f", "concat", "-safe", "0", "-i", str(tmp_list),
                "-vf", f"scale=320:-2,tile={cols}x{rows}:padding=4:color=0x12161E",
                "-frames:v", "1",
                str(out_path),
            ],
            capture_output=True,
            text=True,
        )
    finally:
        tmp_list.unlink(missing_ok=True)


def run_blender_build_and_render(
    blender_bin: str,
    script_path: Path | None,
    blend_path: Path,
    frames_dir: Path,
    engine_override: str | None,
    still_mode: bool = False,
    still_frame: int = 1,
    still_out_png: Path | None = None,
) -> dict:
    frames_dir.mkdir(parents=True, exist_ok=True)
    meta_json = frames_dir / "_render_meta.json"
    still_out_str = str(still_out_png) if still_out_png else None

    driver_code = f"""
import json, os, sys, bpy
sys.path.insert(0, {str(SKILL_SCRIPTS_DIR)!r})
import clay_kit as ck

script_path = {str(script_path) if script_path else None!r}
blend_path = {str(blend_path)!r}
frames_dir = {str(frames_dir)!r}
engine_override = {engine_override!r}
meta_json = {str(meta_json)!r}
still_mode = {bool(still_mode)!r}
still_frame = {int(still_frame)!r}
still_out_png = {still_out_str!r}

if script_path:
    import runpy
    sys.path.insert(0, os.path.dirname(os.path.abspath(script_path)))
    runpy.run_path(script_path, run_name="__main__")
    os.makedirs(os.path.dirname(os.path.abspath(blend_path)), exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=blend_path)
else:
    bpy.ops.wm.open_mainfile(filepath=blend_path)

s = bpy.context.scene
if engine_override:
    s.render.engine = engine_override
s.render.image_settings.file_format = "PNG"
s.render.image_settings.color_mode = "RGB"

budget = ck.check_clay_budget(s)

if still_mode:
    os.makedirs(os.path.dirname(os.path.abspath(still_out_png)), exist_ok=True)
    s.frame_set(max(1, int(still_frame)))
    s.render.filepath = still_out_png
    bpy.ops.render.render(write_still=True)
else:
    s.render.filepath = os.path.join(frames_dir, "frame_")
    bpy.ops.render.render(animation=True)

meta = {{
    "width": s.render.resolution_x,
    "height": s.render.resolution_y,
    "fps": s.render.fps,
    "frame_start": s.frame_start,
    "frame_end": s.frame_end,
    "engine": s.render.engine,
    "still_mode": still_mode,
    "still_frame": int(still_frame) if still_mode else None,
    "budget": budget,
}}
with open(meta_json, "w", encoding="utf-8") as f:
    json.dump(meta, f, ensure_ascii=False)
"""
    driver_file = frames_dir / "_driver.py"
    driver_file.write_text(driver_code, encoding="utf-8")

    cmd = [blender_bin, "-b", "--factory-startup", "-P", str(driver_file)]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0 or not meta_json.exists():
        print("Blender render failed!", file=sys.stderr)
        print(proc.stdout[-2000:], file=sys.stderr)
        print(proc.stderr[-2000:], file=sys.stderr)
        sys.exit(proc.returncode or 1)
    return json.loads(meta_json.read_text(encoding="utf-8"))


def encode_mp4(
    ffmpeg_bin: str,
    frames_dir: Path,
    fps: int,
    out_mp4: Path,
    audio_path: Path | None = None,
    duration_sec: float | None = None,
) -> None:
    out_mp4.parent.mkdir(parents=True, exist_ok=True)
    if audio_path and audio_path.exists():
        dur = max(0.2, float(duration_sec or 1.0))
        fade_out_dur = min(0.12, dur * 0.1)
        fade_out_st = max(0.0, dur - fade_out_dur)
        cmd = [
            ffmpeg_bin, "-y",
            "-framerate", str(fps),
            "-start_number", "1",
            "-i", str(frames_dir / "frame_%04d.png"),
            "-i", str(audio_path),
            "-filter_complex",
            f"[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,"
            f"apad=whole_dur={dur:.3f},atrim=0:{dur:.3f},"
            f"afade=t=out:st={fade_out_st:.3f}:d={fade_out_dur:.3f}[aout]",
            "-map", "0:v:0",
            "-map", "[aout]",
            "-c:v", "libx264",
            "-preset", "medium",
            "-crf", "18",
            "-pix_fmt", "yuv420p",
            "-c:a", "aac",
            "-ar", "48000",
            "-ac", "2",
            "-b:a", "192k",
            "-movflags", "+faststart",
            str(out_mp4),
        ]
    else:
        cmd = [
            ffmpeg_bin, "-y",
            "-framerate", str(fps),
            "-start_number", "1",
            "-i", str(frames_dir / "frame_%04d.png"),
            "-c:v", "libx264",
            "-preset", "medium",
            "-crf", "18",
            "-pix_fmt", "yuv420p",
            "-movflags", "+faststart",
            str(out_mp4),
        ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        print("FFmpeg encode failed:\n" + proc.stderr[-1500:], file=sys.stderr)
        sys.exit(proc.returncode)


def run_preflight_check() -> int:
    os_key = detect_os_key()
    blender_bin, blender_err = resolve_blender_bin()
    blender_version = probe_blender_version(blender_bin)
    ffmpeg_bin = resolve_ffmpeg_bin()
    runtime = read_tuotu_runtime()

    tuotu_bin_dir = Path(os.environ.get("TUOTU_HOME_DIR", "").strip() or (Path.home() / ".tuotu-drama")) / "bin"
    pds_hint = (
        str(tuotu_bin_dir / "pds.cmd")
        if os_key == "windows"
        else str(tuotu_bin_dir / "pds")
    )
    ok = bool(blender_bin and ffmpeg_bin)
    payload = {
        "ok": ok,
        "os": os_key,
        "blender_installed": bool(blender_bin),
        "blender_bin": blender_bin,
        "blender_version": blender_version,
        "blender_error": blender_err,
        "ffmpeg_installed": bool(ffmpeg_bin),
        "ffmpeg_bin": ffmpeg_bin,
        "pillow_installed": HAS_PIL,
        "pds_global_cli": pds_hint,
        "pds_global_cli_installed": Path(pds_hint).is_file(),
        "runtime_manifest": runtime,
        "install_guide": None if blender_bin else format_blender_install_guide(os_key),
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if ok else 2


def main() -> None:
    parser = argparse.ArgumentParser(description="Build & render Blender 5.x whitebox previs (.blend + .mp4 + contact sheet)")
    parser.add_argument("--check", action="store_true", help="Pre-flight check for OS, Blender, FFmpeg, and Tuotu Studio runtime (JSON)")
    parser.add_argument("--script", type=Path, default=None, help="Path to bpy scene builder script")
    parser.add_argument("--blend", type=Path, default=None, help="Existing .blend file to re-render")
    parser.add_argument("--out-dir", type=Path, default=None, help="Output directory (used with --script)")
    parser.add_argument("--name", type=str, default="clay_previs", help="Base output filename (used with --script)")
    parser.add_argument("--out-mp4", type=Path, default=None, help="Explicit output MP4 path")
    parser.add_argument("--still", action="store_true", help="Render a single-frame whitebox blocking image (PNG) instead of an MP4 video")
    parser.add_argument("--still-frame", type=int, default=None, help="Frame number to render in --still mode (implies --still, default 1)")
    parser.add_argument("--out-png", type=Path, default=None, help="Explicit output blocking PNG path (used with --still)")
    parser.add_argument("--audio", type=Path, default=None, help="Optional SeedAudio master WAV/MP3 to mux losslessly (zero atempo) into output MP4")
    parser.add_argument("--contact-sheet", type=Path, default=None, help="Explicit output contact sheet PNG path")
    parser.add_argument("--engine", type=str, default=None, choices=["BLENDER_EEVEE", "BLENDER_WORKBENCH", "CYCLES"])
    parser.add_argument("--cells", type=int, default=12, help="Number of frames on review contact sheet (default 12)")
    parser.add_argument("--keep-frames", action="store_true", help="Keep intermediate PNG frame sequence")
    args = parser.parse_args()

    if args.check:
        sys.exit(run_preflight_check())

    if not args.script and not args.blend:
        parser.error("Must specify --check, --script, or --blend")

    still_mode = bool(args.still or args.still_frame is not None)
    still_frame = max(1, int(args.still_frame)) if args.still_frame is not None else 1

    blender_bin, blender_err = resolve_blender_bin()
    if not blender_bin:
        if blender_err:
            print(blender_err, file=sys.stderr)
        print(format_blender_install_guide(), file=sys.stderr)
        sys.exit(1)

    ffmpeg_bin = resolve_ffmpeg_bin()
    if not still_mode and not ffmpeg_bin:
        os_key = detect_os_key()
        hint = "winget install -e --id Gyan.FFmpeg" if os_key == "windows" else "brew install ffmpeg"
        print(f"FFmpeg binary not found in PATH. Install via: {hint}", file=sys.stderr)
        sys.exit(1)

    if args.script:
        out_dir = (args.out_dir or args.script.resolve().parent).resolve()
        out_dir.mkdir(parents=True, exist_ok=True)
        blend_path = args.blend.resolve() if args.blend else (out_dir / f"{args.name}.blend")
        out_mp4 = args.out_mp4.resolve() if args.out_mp4 else (out_dir / f"{args.name}.mp4")
        out_png = args.out_png.resolve() if args.out_png else (out_dir / f"{args.name}_blocking.png")
        sheet_path = args.contact_sheet.resolve() if args.contact_sheet else (out_dir / f"{args.name}_contact_sheet.png")
    else:
        blend_path = args.blend.resolve()
        out_mp4 = args.out_mp4.resolve() if args.out_mp4 else blend_path.with_suffix(".mp4")
        out_png = args.out_png.resolve() if args.out_png else blend_path.with_name(f"{blend_path.stem}_blocking.png")
        sheet_path = args.contact_sheet.resolve() if args.contact_sheet else blend_path.with_name(f"{blend_path.stem}_contact_sheet.png")

    tmp_frames = Path(tempfile.mkdtemp(prefix="blender_clay_frames_"))
    try:
        meta = run_blender_build_and_render(
            blender_bin,
            args.script.resolve() if args.script else None,
            blend_path,
            tmp_frames,
            args.engine,
            still_mode=still_mode,
            still_frame=still_frame,
            still_out_png=out_png if still_mode else None,
        )
        budget = meta.get("budget") or {}
        for w in budget.get("warnings") or []:
            print(f"[CLAY BUDGET WARNING] {w.get('code')}: {w.get('message')}", file=sys.stderr)

        if still_mode:
            if not out_png.is_file():
                print(f"Blocking PNG was not generated: {out_png}", file=sys.stderr)
                sys.exit(1)
            result = {
                "ok": True,
                "mode": "still",
                "os": detect_os_key(),
                "blender_bin": blender_bin,
                "blend_path": str(blend_path),
                "png_path": str(out_png),
                "frame": still_frame,
                "width": meta["width"],
                "height": meta["height"],
                "engine": meta["engine"],
                "budget": budget,
            }
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return

        frame_files = sorted(tmp_frames.glob("frame_*.png"))
        if not frame_files:
            print("No rendered PNG frames found!", file=sys.stderr)
            sys.exit(1)
        duration_sec = round(len(frame_files) / max(1, int(meta["fps"])), 3)
        audio_path = args.audio.resolve() if args.audio else None
        if audio_path and not audio_path.exists():
            print(f"Audio file not found: {audio_path}", file=sys.stderr)
            sys.exit(1)
        encode_mp4(ffmpeg_bin, tmp_frames, int(meta["fps"]), out_mp4, audio_path=audio_path, duration_sec=duration_sec)
        build_contact_sheet(frame_files, float(meta["fps"]), sheet_path, ffmpeg_bin=ffmpeg_bin, max_cells=int(args.cells))

        result = {
            "ok": True,
            "mode": "video",
            "os": detect_os_key(),
            "blender_bin": blender_bin,
            "blend_path": str(blend_path),
            "mp4_path": str(out_mp4),
            "contact_sheet_path": str(sheet_path),
            "width": meta["width"],
            "height": meta["height"],
            "fps": meta["fps"],
            "frames": len(frame_files),
            "duration_sec": duration_sec,
            "has_audio": bool(audio_path),
            "audio_path": str(audio_path) if audio_path else None,
            "engine": meta["engine"],
            "budget": budget,
        }
        print(json.dumps(result, ensure_ascii=False, indent=2))
    finally:
        if not args.keep_frames:
            shutil.rmtree(tmp_frames, ignore_errors=True)
        else:
            print(f"Frames kept at: {tmp_frames}", file=sys.stderr)


if __name__ == "__main__":
    main()
