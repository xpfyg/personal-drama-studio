#!/usr/bin/env python3
"""
Submit a Blender-rendered whitebox clay MP4 + reference images directly to local
Tuotu Drama Studio HappyWan (happywan-prime) API and wait for completion.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

def _infer_fallback_data_dir() -> Path:
    env_data = os.environ.get("HUOBAO_DATA_DIR", "").strip()
    if env_data:
        return Path(env_data)
    for start in (Path.cwd().resolve(), Path(__file__).resolve().parent):
        for cand in (start, *start.parents):
            if (cand / "pds").is_file() and (cand / "backend").is_dir():
                return cand / "data"
    tuotu_home = Path(os.environ.get("TUOTU_HOME_DIR", "").strip() or (Path.home() / ".tuotu-drama"))
    return tuotu_home / "data"


def _resolve_tuotu_runtime() -> tuple[str, Path]:
    env_api = os.environ.get("PDS_API_URL", "").strip()
    env_data = os.environ.get("HUOBAO_DATA_DIR", "").strip()
    if env_api:
        return env_api.rstrip("/"), (Path(env_data) if env_data else _infer_fallback_data_dir())

    tuotu_home = Path(os.environ.get("TUOTU_HOME_DIR", "").strip() or (Path.home() / ".tuotu-drama"))
    manifest_path = tuotu_home / "runtime.json"
    if manifest_path.exists():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            api_url = str(manifest.get("apiUrl") or "").rstrip("/")
            if api_url:
                with urllib.request.urlopen(f"{api_url}/health", timeout=1.5) as resp:
                    if resp.status == 200:
                        data_dir_str = env_data or str(manifest.get("dataDir") or "").strip()
                        return api_url, (Path(data_dir_str) if data_dir_str else _infer_fallback_data_dir())
        except Exception:
            pass

    return "http://localhost:5679/api/v1", (Path(env_data) if env_data else _infer_fallback_data_dir())


BASE_URL, DATA_DIR = _resolve_tuotu_runtime()
DATA_STATIC_DIR = DATA_DIR / "static"


def stage_into_static(src: Path, subdir: str) -> str:
    src = src.resolve()
    if not src.exists():
        raise FileNotFoundError(f"Reference file not found: {src}")
    try:
        rel = src.relative_to(DATA_STATIC_DIR.resolve())
        return f"static/{rel.as_posix()}"
    except ValueError:
        pass
    digest = hashlib.sha1(src.read_bytes()).hexdigest()[:12]
    dest_dir = DATA_STATIC_DIR / subdir
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / f"clayref-{digest}{src.suffix.lower()}"
    if not dest.exists():
        shutil.copy2(src, dest)
    return f"static/{subdir}/{dest.name}"


def http_json(method: str, path: str, body=None):
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        f"{BASE_URL}{path}",
        data=data,
        method=method,
        headers={"Content-Type": "application/json"} if data is not None else {},
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {e.code} on {method} {path}: {err_body}") from e


def resolve_video_config_id(model_name: str, explicit_id: int | None) -> int | None:
    if explicit_id is not None:
        return explicit_id
    try:
        res = http_json("GET", "/ai-configs?service_type=video")
        rows = res.get("data") if isinstance(res, dict) else res
        if not isinstance(rows, list):
            return None
        active_rows = [r for r in rows if isinstance(r, dict) and (r.get("is_active") or r.get("isActive"))]
        candidates = active_rows or [r for r in rows if isinstance(r, dict)]
        target = model_name.strip().lower()
        for cfg in candidates:
            models = cfg.get("model")
            if isinstance(models, list):
                names = [str(m).strip().lower() for m in models]
            elif isinstance(models, str):
                names = [s.strip().lower() for s in models.split(",") if s.strip()]
            else:
                names = []
            if target and target in names and cfg.get("id") is not None:
                return int(cfg["id"])
        if active_rows and active_rows[0].get("id") is not None:
            return int(active_rows[0]["id"])
    except Exception:
        pass
    return None


def main() -> None:
    parser = argparse.ArgumentParser(description="Submit Blender whitebox MP4 or still blocking PNG to HappyWan (happywan-prime)")
    parser.add_argument("--clay-video", type=Path, default=None, help="Optional path to rendered whitebox MP4 (controls motion/camera/cuts/timing)")
    parser.add_argument("--clay-blocking", type=Path, default=None, help="Optional single-frame whitebox blocking PNG (placed as @图片1 when not using a clay video)")
    parser.add_argument("--ref-image", type=Path, action="append", default=[], help="Reference image(s) mapped to @图片1, @图片2... (or after --clay-blocking)")
    parser.add_argument("--prompt", type=str, default=None, help="HappyWan video prompt")
    parser.add_argument("--prompt-file", type=Path, default=None, help="UTF-8 text file containing HappyWan prompt")
    parser.add_argument("--duration", type=int, default=12, help="Video duration in seconds (2-30)")
    parser.add_argument("--aspect-ratio", type=str, default="9:16", choices=["9:16", "16:9", "1:1", "3:4", "4:3"])
    parser.add_argument("--resolution", type=str, default="720P", choices=["480P", "720P", "1080P"])
    parser.add_argument("--model", type=str, default="happywan-prime")
    parser.add_argument("--config-id", type=int, default=None, help="Optional AI service config ID (auto-discovered from active video configs when omitted)")
    parser.add_argument("--no-audio", action="store_true")
    parser.add_argument("--out", type=Path, default=None, help="Optional destination path to copy completed MP4")
    parser.add_argument("--timeout-min", type=float, default=18.0)
    args = parser.parse_args()

    prompt_text = args.prompt
    if args.prompt_file:
        prompt_text = args.prompt_file.read_text(encoding="utf-8").strip()
    if not prompt_text:
        parser.error("Provide --prompt or --prompt-file")
    if not args.clay_video and not args.clay_blocking and not args.ref_image:
        parser.error("Provide --clay-video, --clay-blocking, or --ref-image")

    staged_video = stage_into_static(args.clay_video, "videos") if args.clay_video else None
    staged_images: list[str] = []
    if args.clay_blocking:
        staged_images.append(stage_into_static(args.clay_blocking, "images"))
    staged_images.extend(stage_into_static(p, "images") for p in args.ref_image)

    resolved_config_id = resolve_video_config_id(args.model, args.config_id)
    payload = {
        "type": "video",
        "model": args.model,
        "duration": int(args.duration),
        "aspect_ratio": args.aspect_ratio,
        "resolution": args.resolution,
        "generate_audio": not args.no_audio,
        "watermark": False,
        "reference_image_urls": staged_images,
        "prompt": prompt_text,
    }
    if resolved_config_id is not None:
        payload["config_id"] = resolved_config_id
    if staged_video:
        payload["reference_video_urls"] = [staged_video]

    res = http_json("POST", "/tasks", payload)
    task = res.get("data") or res
    task_id = task.get("id")
    if not task_id:
        print("Task submission failed:", json.dumps(res, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)
    print(
        f"SUBMITTED task_id={task_id} model={args.model} "
        f"staged_video={staged_video or 'none'} ref_images={len(staged_images)}",
        flush=True,
    )

    deadline = time.time() + float(args.timeout_min) * 60.0
    last_stage = None
    while time.time() < deadline:
        time.sleep(8)
        rec = (http_json("GET", f"/tasks/{task_id}").get("data")) or {}
        status = rec.get("status")
        stage = rec.get("stage")
        if stage != last_stage:
            print(f"[{time.strftime('%H:%M:%S')}] task_id={task_id} status={status} stage={stage}", flush=True)
            last_stage = stage
        if status == "completed":
            local_rel = rec.get("localPath") or rec.get("local_path") or ""
            abs_video = DATA_DIR / local_rel if local_rel else None
            if args.out and abs_video and abs_video.exists():
                args.out.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(abs_video, args.out)
            print(json.dumps({
                "ok": True,
                "task_id": task_id,
                "upstream_id": rec.get("taskId") or rec.get("task_id"),
                "local_path": str(abs_video) if abs_video else None,
                "copied_out": str(args.out.resolve()) if args.out else None,
            }, ensure_ascii=False, indent=2), flush=True)
            return
        if status == "failed":
            print(json.dumps({
                "ok": False,
                "task_id": task_id,
                "error_code": rec.get("errorCode") or rec.get("error_code"),
                "error_msg": rec.get("errorMsg") or rec.get("error_msg"),
            }, ensure_ascii=False, indent=2), file=sys.stderr)
            sys.exit(2)

    print(f"TIMEOUT waiting for task_id={task_id}", file=sys.stderr)
    sys.exit(3)


if __name__ == "__main__":
    main()
