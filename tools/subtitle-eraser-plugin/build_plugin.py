#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
跨平台打包脚本：将 eraser_cli.py + 纯 ONNX 模型打包为免装 Python / 免装 PyTorch 的独立绿色归档包。
产出：
  - macOS / Linux: subtitle-eraser-<platformKey>.tar.gz + subtitle-eraser-<platformKey>.meta.json
  - Windows:       subtitle-eraser-win32-x64.zip        + subtitle-eraser-win32-x64.meta.json
"""
import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import zipfile

PLUGIN_VERSION = '1.2.0'


def detect_platform_key() -> str:
    sys_name = sys.platform
    machine = platform.machine().lower()
    if sys_name == 'darwin':
        arch = 'arm64' if machine in ('arm64', 'aarch64') else 'x64'
        return f'darwin-{arch}'
    if sys_name == 'win32':
        arch = 'arm64' if machine in ('arm64', 'aarch64') else 'x64'
        return f'win32-{arch}'
    arch = 'arm64' if machine in ('arm64', 'aarch64') else 'x64'
    return f'linux-{arch}'


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def main():
    parser = argparse.ArgumentParser(description='Build standalone portable subtitle-eraser plugin package')
    parser.add_argument('--models-dir', required=True, help='Directory containing ch_PP-OCRv4_det_infer.onnx & sttn_win12.onnx')
    parser.add_argument('--output-dir', required=True, help='Directory to write archive and meta.json')
    parser.add_argument('--platform-key', default=None, help='Override platform key (e.g. darwin-arm64, darwin-x64, win32-x64)')
    args = parser.parse_args()

    script_dir = os.path.dirname(os.path.abspath(__file__))
    cli_py = os.path.join(script_dir, 'eraser_cli.py')
    models_dir = os.path.abspath(args.models_dir)
    output_dir = os.path.abspath(args.output_dir)
    platform_key = args.platform_key or detect_platform_key()

    for req in ('ch_PP-OCRv4_det_infer.onnx', 'sttn_win12.onnx'):
        p = os.path.join(models_dir, req)
        if not os.path.isfile(p):
            raise FileNotFoundError(f'Missing required ONNX model: {p}')

    os.makedirs(output_dir, exist_ok=True)
    work_dir = os.path.join(output_dir, f'_build_{platform_key}')
    dist_dir = os.path.join(work_dir, 'dist')
    build_dir = os.path.join(work_dir, 'build')
    if os.path.exists(work_dir):
        shutil.rmtree(work_dir)
    os.makedirs(work_dir, exist_ok=True)

    add_data_sep = ';' if sys.platform == 'win32' else ':'
    cmd = [
        sys.executable, '-m', 'PyInstaller',
        '--onedir',
        '--noconfirm',
        '--clean',
        '--name', 'subtitle-eraser',
        '--distpath', dist_dir,
        '--workpath', build_dir,
        '--specpath', work_dir,
        '--add-data', f'{models_dir}{add_data_sep}models',
        '--exclude-module', 'torch',
        '--exclude-module', 'torchvision',
        '--exclude-module', 'torchaudio',
        '--exclude-module', 'scipy',
        '--exclude-module', 'matplotlib',
        '--exclude-module', 'PIL',
        '--exclude-module', 'tkinter',
        '--exclude-module', 'pytest',
        '--exclude-module', 'IPython',
        cli_py,
    ]
    print(f'[build] running PyInstaller for {platform_key} ...')
    subprocess.run(cmd, check=True)

    bundle_dir = os.path.join(dist_dir, 'subtitle-eraser')
    exe_name = 'subtitle-eraser.exe' if sys.platform == 'win32' else 'subtitle-eraser'
    exe_path = os.path.join(bundle_dir, exe_name)
    if not os.path.isfile(exe_path):
        raise RuntimeError(f'Built executable not found: {exe_path}')

    # macOS 临时签名（避免 ad-hoc 签名缺失触发系统拦截）
    if sys.platform == 'darwin':
        print('[build] ad-hoc codesigning macOS bundle ...')
        subprocess.run(['codesign', '--force', '--deep', '--sign', '-', bundle_dir], check=True)

    # 运行打包后的独立二进制自检（验证 100% 脱离 Python 环境可运行）
    print(f'[build] running self-test: {exe_path} --self-test')
    res = subprocess.run([exe_path, '--self-test'], check=True, capture_output=True, text=True)
    last_json = next((line.strip() for line in reversed(res.stdout.splitlines()) if line.strip().startswith('{')), '')
    if not last_json:
        raise RuntimeError(f'self-test did not output JSON. stdout={res.stdout}, stderr={res.stderr}')
    parsed = json.loads(last_json)
    if not parsed.get('ok'):
        raise RuntimeError(f'self-test failed: {parsed}')
    print(f'[build] self-test OK: {parsed}')

    # 打包归档
    if platform_key.startswith('win32-'):
        archive_name = f'subtitle-eraser-{platform_key}.zip'
        archive_path = os.path.join(output_dir, archive_name)
        print(f'[build] creating zip archive {archive_path} ...')
        with zipfile.ZipFile(archive_path, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
            for root, _, files in os.walk(bundle_dir):
                for fn in files:
                    full = os.path.join(root, fn)
                    rel = os.path.relpath(full, dist_dir)
                    zf.write(full, rel)
    else:
        archive_name = f'subtitle-eraser-{platform_key}.tar.gz'
        archive_path = os.path.join(output_dir, archive_name)
        print(f'[build] creating tar.gz archive {archive_path} ...')
        with tarfile.open(archive_path, 'w:gz', compresslevel=6) as tf:
            tf.add(bundle_dir, arcname='subtitle-eraser')

    size = os.path.getsize(archive_path)
    digest = sha256_file(archive_path)
    meta = {
        'platform': platform_key,
        'version': PLUGIN_VERSION,
        'engine': 'standalone_onnx',
        'filename': archive_name,
        'size': size,
        'sha256': digest,
        'device_tested': parsed.get('device', 'cpu'),
    }
    meta_path = os.path.join(output_dir, f'subtitle-eraser-{platform_key}.meta.json')
    with open(meta_path, 'w', encoding='utf-8') as f:
        json.dump(meta, f, indent=2, ensure_ascii=False)
        f.write('\n')

    print(f'[build] DONE: {archive_name} ({size / 1024 / 1024:.1f} MB, sha256={digest[:16]}...)')


if __name__ == '__main__':
    main()
