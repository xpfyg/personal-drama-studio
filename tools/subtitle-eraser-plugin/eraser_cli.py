#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Tuotu Drama Studio — Route B Standalone Pure-ONNX Subtitle Eraser v1.2.0
(Zero PyTorch! Pure ONNXRuntime + OpenCV 1080p Optical-Flow Clean-Frame Warp + Static STTN ONNX)

硬件加速：
- macOS Apple Silicon: CoreMLExecutionProvider (GPU/ANE) -> CPUExecutionProvider
- Windows x64:         DmlExecutionProvider (DirectML NVIDIA/AMD/Intel GPU) -> CPUExecutionProvider
- NVIDIA CUDA:         CUDAExecutionProvider -> CPUExecutionProvider
"""
import argparse
import json
import math
import os
import subprocess
import sys

import cv2
import numpy as np
import onnxruntime as ort

PLUGIN_VERSION = '1.2.0'
PPOCR_FILENAME = 'ch_PP-OCRv4_det_infer.onnx'
STTN_ONNX_FILENAME = 'sttn_win12.onnx'


def resolve_models_dir(explicit_dir: str | None) -> str:
    candidates = []
    if explicit_dir:
        candidates.append(os.path.abspath(explicit_dir))
    exe_dir = os.path.dirname(os.path.abspath(sys.executable if getattr(sys, 'frozen', False) else __file__))
    candidates.append(os.path.join(exe_dir, 'models'))
    candidates.append(os.path.join(exe_dir, '_internal', 'models'))
    meipass = getattr(sys, '_MEIPASS', None)
    if meipass:
        candidates.append(os.path.join(meipass, 'models'))
    for c in candidates:
        if os.path.isfile(os.path.join(c, PPOCR_FILENAME)) and os.path.isfile(os.path.join(c, STTN_ONNX_FILENAME)):
            return c
    if explicit_dir:
        return os.path.abspath(explicit_dir)
    return candidates[0]


# ─────────────────────────────────────────────────────────────
# 1. PP-OCRv4_det DBNet-Unclipped + Glyph-Halo Mask Detector
# ─────────────────────────────────────────────────────────────

class PPOCRDetMasker:
    def __init__(self, onnx_path: str):
        # 轻量 4.5MB 检测模型在 CPU 上 14ms/帧，避免 CoreML 多次动态尺寸重编译开销
        providers = ['CPUExecutionProvider']
        avail = ort.get_available_providers()
        if 'CUDAExecutionProvider' in avail:
            providers = ['CUDAExecutionProvider', 'CPUExecutionProvider']
        sess_opts = ort.SessionOptions()
        sess_opts.log_severity_level = 3
        self.session = ort.InferenceSession(onnx_path, sess_options=sess_opts, providers=providers)
        self.input_name = self.session.get_inputs()[0].name
        self.mean = np.array([0.485, 0.456, 0.406], dtype=np.float32).reshape(1, 1, 3)
        self.std = np.array([0.229, 0.224, 0.225], dtype=np.float32).reshape(1, 1, 3)

    def detect_unclipped_roi(self, rgb_strip: np.ndarray):
        """
        PP-OCRv4_det 是 DBNet，原始概率图仅输出向内收缩约 60% 的文字中心骨架。
        必须按连通域高度执行 DBNet Vatti 外扩（上下各 ~1.05x 骨架高，左右 ~1.15x）还原完整字高与描边区。
        """
        h, w = rgb_strip.shape[:2]
        pad_h = max(32, int(math.ceil(h / 32.0) * 32))
        pad_w = max(32, int(math.ceil(w / 32.0) * 32))
        canvas = np.zeros((pad_h, pad_w, 3), dtype=np.uint8)
        canvas[:h, :w] = rgb_strip

        img = canvas.astype(np.float32) / 255.0
        img = (img - self.mean) / self.std
        inp = np.transpose(img, (2, 0, 1))[np.newaxis, :, :, :]

        out = self.session.run(None, {self.input_name: inp})[0]
        prob = out[0, 0, :h, :w]
        core = (prob > 0.18).astype(np.uint8)
        if int(core.sum()) < 10:
            return None, None

        num_l, _, stats, _ = cv2.connectedComponentsWithStats(core)
        roi = np.zeros((h, w), dtype=np.uint8)
        fallback_mask = np.zeros((h, w), dtype=np.uint8)
        has_box = False

        for lid in range(1, num_l):
            bx, by, bw_c, bh_c, area = stats[lid]
            if area < 10:
                continue
            has_box = True
            pad_y = max(12, int(round(bh_c * 1.05)))
            pad_x = max(14, int(round(bh_c * 1.15)))
            y0 = max(0, by - pad_y)
            y1 = min(h, by + bh_c + pad_y)
            x0 = max(0, bx - pad_x)
            x1 = min(w, bx + bw_c + pad_x)
            cv2.rectangle(roi, (x0, y0), (x1, y1), 1, -1)

            fb_py = max(8, int(round(bh_c * 0.72)))
            fb_px = max(10, int(round(bh_c * 0.75)))
            cv2.rectangle(
                fallback_mask,
                (max(0, bx - fb_px), max(0, by - fb_py)),
                (min(w, bx + bw_c + fb_px), min(h, by + bh_c + fb_py)),
                1,
                -1,
            )

        if not has_box:
            return None, None
        return roi, fallback_mask

    def refine_glyph_mask(self, rgb_strip: np.ndarray, roi: np.ndarray, fallback_mask: np.ndarray) -> np.ndarray:
        h, _ = rgb_strip.shape[:2]
        gray = cv2.cvtColor(rgb_strip, cv2.COLOR_RGB2GRAY)
        k9 = cv2.getStructuringElement(cv2.MORPH_RECT, (9, 9))
        lmax = cv2.dilate(gray, k9)
        lmin = cv2.erode(gray, k9)
        bg = cv2.GaussianBlur(gray, (31, 31), 0)
        diff_bg = gray.astype(np.int16) - bg.astype(np.int16)

        bright_glyph = (gray >= 152) & (((lmax - lmin) >= 56) | (diff_bg >= 30))
        dark_halo = (gray <= 86) & (lmax >= 175) & ((lmax - lmin) >= 78)
        reverse_dark = (gray <= 55) & (lmax >= 198) & ((lmax - lmin) >= 115)

        glyph = ((bright_glyph | dark_halo | reverse_dark) & (roi > 0)).astype(np.uint8)
        if int(glyph.sum()) < max(30, int(fallback_mask.sum() * 0.08)):
            glyph = fallback_mask.copy()

        k_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
        m = cv2.morphologyEx(glyph * 255, cv2.MORPH_CLOSE, k_close)
        r_dil = max(5, min(9, int(round(h * 0.068))))
        k_dil = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (r_dil * 2 + 1, r_dil * 2 + 1))
        m = cv2.dilate(m, k_dil, iterations=1)
        return (m > 0).astype(np.uint8)

    def detect_masks_for_sequence(self, frames, active_flags):
        n = len(frames)
        if n == 0:
            return []
        h, w = frames[0].shape[:2]
        rois = [None] * n
        fbs = [None] * n

        for i in range(0, n, 2):
            if not active_flags[i]:
                continue
            roi, fb = self.detect_unclipped_roi(frames[i])
            rois[i] = roi
            fbs[i] = fb

        for i in range(1, n, 2):
            if not active_flags[i]:
                continue
            prev_r = rois[i - 1]
            next_r = rois[i + 1] if i + 1 < n else None
            if prev_r is not None and next_r is not None:
                rois[i] = np.maximum(prev_r, next_r)
                fbs[i] = np.maximum(fbs[i - 1], fbs[i + 1])
            elif prev_r is not None or next_r is not None:
                rois[i], fbs[i] = self.detect_unclipped_roi(frames[i])

        raw_masks = []
        for i in range(n):
            if rois[i] is not None:
                raw_masks.append(self.refine_glyph_mask(frames[i], rois[i], fbs[i]))
            else:
                raw_masks.append(np.zeros((h, w), dtype=np.uint8))
        return raw_masks


# ─────────────────────────────────────────────────────────────
# 2. 静态 STTN ONNX 推理会话（CoreML / DirectML / CUDA / CPU）
# ─────────────────────────────────────────────────────────────

class SttnOnnxRunner:
    def __init__(self, sttn_onnx_path: str):
        avail = ort.get_available_providers()
        candidates = []
        if 'CUDAExecutionProvider' in avail:
            candidates.append(('cuda', ['CUDAExecutionProvider', 'CPUExecutionProvider']))
        if 'DmlExecutionProvider' in avail:
            candidates.append(('dml', ['DmlExecutionProvider', 'CPUExecutionProvider']))
        if 'CoreMLExecutionProvider' in avail:
            candidates.append(('coreml', ['CoreMLExecutionProvider', 'CPUExecutionProvider']))
        candidates.append(('cpu', ['CPUExecutionProvider']))

        dummy_imgs = np.zeros((12, 3, 240, 432), dtype=np.float32)
        dummy_masks = np.zeros((12, 1, 240, 432), dtype=np.float32)

        last_err = None
        for dev_name, providers in candidates:
            try:
                sess_opts = ort.SessionOptions()
                sess_opts.log_severity_level = 3
                sess = ort.InferenceSession(sttn_onnx_path, sess_options=sess_opts, providers=providers)
                out = sess.run(None, {'imgs': dummy_imgs, 'masks': dummy_masks})[0]
                if out.shape != (8, 3, 240, 432):
                    raise RuntimeError(f'unexpected output shape {out.shape}')
                self.session = sess
                self.device = dev_name
                self.providers = sess.get_providers()
                return
            except Exception as exc:
                last_err = exc
                continue
        raise RuntimeError(f'无法加载 STTN ONNX 模型: {last_err}')

    def run_window12(self, imgs_12: np.ndarray, masks_12: np.ndarray) -> np.ndarray:
        """
        imgs_12:  float32[12, 3, 240, 432] in [-1, 1]
        masks_12: float32[12, 1, 240, 432] in {0.0, 1.0}
        returns:  uint8[8, 240, 432, 3]
        """
        pred = self.session.run(None, {'imgs': imgs_12, 'masks': masks_12})[0]
        rgb = np.clip(pred, -1.0, 1.0)
        rgb = ((rgb + 1.0) * 127.5).transpose(0, 2, 3, 1)
        return rgb


# ─────────────────────────────────────────────────────────────
# 3. 阶段一：1080p 原分辨率光流对齐干净帧借用 + 阶段二：静态 STTN ONNX
# ─────────────────────────────────────────────────────────────

def make_outer_feather_alpha(core_mask: np.ndarray) -> np.ndarray:
    core = (core_mask > 0).astype(np.uint8)
    k3 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    expanded = cv2.dilate(core, k3, iterations=1).astype(np.float32)
    alpha = cv2.GaussianBlur(expanded, (7, 7), 0)
    alpha = np.where(core > 0, 1.0, alpha)
    return alpha[:, :, np.newaxis].astype(np.float32)


def prefill_gray_for_flow(gray: np.ndarray, mask: np.ndarray) -> np.ndarray:
    if int(mask.sum()) == 0:
        return gray
    return cv2.inpaint(gray, (mask > 0).astype(np.uint8) * 255, 5, cv2.INPAINT_TELEA)


def warp_clean_frame_to_target(target_rgb, target_gray_clean, target_mask, clean_rgb, clean_gray):
    h, w = target_rgb.shape[:2]
    flow = cv2.calcOpticalFlowFarneback(
        target_gray_clean, clean_gray, None,
        pyr_scale=0.5, levels=3, winsize=15, iterations=3, poly_n=5, poly_sigma=1.1, flags=0,
    )
    grid_x, grid_y = np.meshgrid(np.arange(w, dtype=np.float32), np.arange(h, dtype=np.float32))
    map_x = grid_x + flow[:, :, 0]
    map_y = grid_y + flow[:, :, 1]
    warped = cv2.remap(clean_rgb, map_x, map_y, interpolation=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)

    k_ring = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11))
    ring = (cv2.dilate(target_mask, k_ring, iterations=1) > 0) & (target_mask == 0)
    if int(ring.sum()) < 20:
        return warped, 99.0
    diff = np.abs(warped[ring].astype(np.float32) - target_rgb[ring].astype(np.float32)).mean()
    return warped, float(diff)


def run_sttn_onnx_on_unresolved(runner: SttnOnnxRunner, seg_frames, seg_masks, unresolved_indices):
    sttn_w, sttn_h = 432, 240
    t_len = len(seg_frames)
    orig_h, orig_w = seg_frames[0].shape[:2]
    unresolved_set = set(unresolved_indices)
    clean_indices = [i for i in range(t_len) if int(seg_masks[i].sum()) == 0]

    # 预先缩放并归一化到 NCHW float32 [-1, 1] 与 [0, 1]
    imgs_nchw = np.empty((t_len, 3, sttn_h, sttn_w), dtype=np.float32)
    masks_n1hw = np.empty((t_len, 1, sttn_h, sttn_w), dtype=np.float32)
    for i in range(t_len):
        rs_img = cv2.resize(seg_frames[i], (sttn_w, sttn_h), interpolation=cv2.INTER_AREA)
        imgs_nchw[i] = (rs_img.astype(np.float32).transpose(2, 0, 1) / 127.5) - 1.0
        rs_m = cv2.resize(seg_masks[i], (sttn_w, sttn_h), interpolation=cv2.INTER_NEAREST)
        masks_n1hw[i, 0] = (rs_m > 0).astype(np.float32)

    out_acc = {}
    out_cnt = {}

    # 固定 8 目标帧 + 4 参考帧 = 12 帧窗口
    for start in range(0, t_len, 8):
        nb = list(range(start, min(t_len, start + 8)))
        if not any(fi in unresolved_set for fi in nb):
            continue

        # 补齐到 8 帧（末段不足 8 帧用最后一帧填充）
        nb_padded = list(nb)
        while len(nb_padded) < 8:
            nb_padded.append(nb[-1])

        # 优先选 4 帧同镜头干净无字幕帧作为参考帧
        refs = []
        if clean_indices:
            step = max(1, len(clean_indices) // 4)
            for c_idx in clean_indices[::step]:
                if c_idx not in nb:
                    refs.append(c_idx)
                if len(refs) >= 4:
                    break
        if len(refs) < 4:
            for r in range(0, t_len, max(1, t_len // 6)):
                if r not in nb and r not in refs:
                    refs.append(r)
                if len(refs) >= 4:
                    break
        while len(refs) < 4:
            refs.append(clean_indices[0] if clean_indices else nb[0])

        idx12 = nb_padded + refs[:4]
        pred_8 = runner.run_window12(imgs_nchw[idx12], masks_n1hw[idx12])

        for k, fi in enumerate(nb):
            if fi not in unresolved_set:
                continue
            if fi not in out_acc:
                out_acc[fi] = pred_8[k].astype(np.float32)
                out_cnt[fi] = 1
            else:
                out_acc[fi] += pred_8[k].astype(np.float32)
                out_cnt[fi] += 1

    results = {}
    for fi in unresolved_indices:
        if fi not in out_acc:
            continue
        pred_small = (out_acc[fi] / max(1, out_cnt[fi])).clip(0, 255).astype(np.uint8)
        pred_full = cv2.resize(pred_small, (orig_w, orig_h), interpolation=cv2.INTER_CUBIC)
        alpha = make_outer_feather_alpha(seg_masks[fi])
        blended = pred_full.astype(np.float32) * alpha + seg_frames[fi].astype(np.float32) * (1.0 - alpha)
        results[fi] = blended.clip(0, 255).astype(np.uint8)
    return results


def process_shot_segment(runner: SttnOnnxRunner, seg_frames, seg_masks):
    t_len = len(seg_frames)
    out_frames = list(seg_frames)
    clean_indices = [i for i in range(t_len) if int(seg_masks[i].sum()) == 0]
    masked_indices = [i for i in range(t_len) if int(seg_masks[i].sum()) > 0]
    if not masked_indices:
        return out_frames

    unresolved = []
    if clean_indices:
        clean_grays = {ci: cv2.cvtColor(seg_frames[ci], cv2.COLOR_RGB2GRAY) for ci in clean_indices}
        for fi in masked_indices:
            prev_c = max((c for c in clean_indices if c < fi and (fi - c) <= 75), default=None)
            next_c = min((c for c in clean_indices if c > fi and (c - fi) <= 75), default=None)
            if prev_c is None and next_c is None:
                unresolved.append(fi)
                continue

            t_gray = prefill_gray_for_flow(cv2.cvtColor(seg_frames[fi], cv2.COLOR_RGB2GRAY), seg_masks[fi])
            candidates = []
            if prev_c is not None:
                w_p, err_p = warp_clean_frame_to_target(
                    seg_frames[fi], t_gray, seg_masks[fi], seg_frames[prev_c], clean_grays[prev_c],
                )
                if err_p < 22.0:
                    candidates.append((w_p, 1.0 / ((fi - prev_c) * (err_p + 2.0))))
            if next_c is not None:
                w_n, err_n = warp_clean_frame_to_target(
                    seg_frames[fi], t_gray, seg_masks[fi], seg_frames[next_c], clean_grays[next_c],
                )
                if err_n < 22.0:
                    candidates.append((w_n, 1.0 / ((next_c - fi) * (err_n + 2.0))))

            if candidates:
                w_sum = sum(w for _, w in candidates)
                recon = sum(img.astype(np.float32) * (w / w_sum) for img, w in candidates)
                alpha = make_outer_feather_alpha(seg_masks[fi])
                blended = recon * alpha + seg_frames[fi].astype(np.float32) * (1.0 - alpha)
                out_frames[fi] = blended.clip(0, 255).astype(np.uint8)
            else:
                unresolved.append(fi)
    else:
        unresolved = list(masked_indices)

    if unresolved:
        sttn_results = run_sttn_onnx_on_unresolved(runner, seg_frames, seg_masks, unresolved)
        for fi, img in sttn_results.items():
            out_frames[fi] = img

    return out_frames


def in_intervals(t_sec, intervals):
    if not intervals:
        return True
    for s, e in intervals:
        if s <= t_sec <= e:
            return True
    return False


def main():
    parser = argparse.ArgumentParser(description='Tuotu Drama Studio Route B Pure-ONNX Subtitle Eraser')
    parser.add_argument('--self-test', action='store_true')
    parser.add_argument('--models-dir', default=None)
    parser.add_argument('--input-strip')
    parser.add_argument('--output-strip')
    parser.add_argument('--ffmpeg-bin')
    parser.add_argument('--intervals-json')
    args = parser.parse_args()

    models_dir = resolve_models_dir(args.models_dir)
    det_path = os.path.join(models_dir, PPOCR_FILENAME)
    sttn_path = os.path.join(models_dir, STTN_ONNX_FILENAME)

    if not os.path.isfile(det_path):
        raise FileNotFoundError(f'缺少 PP-OCRv4_det 模型: {det_path}')
    if not os.path.isfile(sttn_path):
        raise FileNotFoundError(f'缺少 STTN ONNX 模型: {sttn_path}')

    det = PPOCRDetMasker(det_path)
    runner = SttnOnnxRunner(sttn_path)

    if args.self_test:
        dummy = np.zeros((64, 256, 3), dtype=np.uint8)
        _ = det.detect_unclipped_roi(dummy)
        print(json.dumps({
            'ok': True,
            'engine': 'standalone_onnx',
            'version': PLUGIN_VERSION,
            'device': runner.device,
            'providers': runner.providers,
            'onnxruntime_version': ort.__version__,
            'models_dir': models_dir,
        }))
        return

    if not args.input_strip or not args.output_strip:
        raise ValueError('需要 --input-strip 与 --output-strip')

    intervals = json.loads(args.intervals_json) if args.intervals_json else None

    cap = cv2.VideoCapture(args.input_strip)
    if not cap.isOpened():
        raise RuntimeError(f'无法打开字幕条带视频: {args.input_strip}')
    fps = cap.get(cv2.CAP_PROP_FPS) or 24.0
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))

    frames = []
    active_flags = []
    idx = 0
    while True:
        ok, bgr = cap.read()
        if not ok:
            break
        frames.append(cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB))
        active_flags.append(in_intervals(idx / fps, intervals))
        idx += 1
    cap.release()

    if not frames:
        raise RuntimeError('条带视频无有效帧')

    masks = det.detect_masks_for_sequence(frames, active_flags)

    out_frames = list(frames)
    seg_start = 0
    n_total = len(frames)
    while seg_start < n_total:
        seg_end = seg_start + 1
        while seg_end < n_total and (seg_end - seg_start) < 180:
            diff = float(np.mean(np.abs(frames[seg_end].astype(np.int16) - frames[seg_end - 1].astype(np.int16))))
            if diff > 28.0:
                break
            seg_end += 1
        seg_masks = masks[seg_start:seg_end]
        if any(int(m.sum()) > 0 for m in seg_masks):
            repaired = process_shot_segment(runner, frames[seg_start:seg_end], seg_masks)
            out_frames[seg_start:seg_end] = repaired
        seg_start = seg_end

    if args.ffmpeg_bin and os.path.isfile(args.ffmpeg_bin):
        cmd = [
            args.ffmpeg_bin, '-y', '-hide_banner', '-loglevel', 'error',
            '-f', 'rawvideo', '-pix_fmt', 'rgb24',
            '-s', f'{width}x{height}', '-r', f'{fps:.3f}',
            '-i', 'pipe:0',
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '15', '-pix_fmt', 'yuv420p',
            args.output_strip,
        ]
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
        for f in out_frames:
            proc.stdin.write(f.tobytes())
        proc.stdin.close()
        stderr_data = proc.stderr.read().decode('utf-8', errors='ignore')
        ret = proc.wait()
        if ret != 0:
            raise RuntimeError(f'FFmpeg 编码条带失败 ({ret}): {stderr_data[-300:]}')
    else:
        fourcc = cv2.VideoWriter_fourcc(*'mp4v')
        writer = cv2.VideoWriter(args.output_strip, fourcc, fps, (width, height))
        for f in out_frames:
            writer.write(cv2.cvtColor(f, cv2.COLOR_RGB2BGR))
        writer.release()

    print(json.dumps({
        'ok': True,
        'engine': 'standalone_onnx',
        'version': PLUGIN_VERSION,
        'device': runner.device,
        'frames': n_total,
    }))


if __name__ == '__main__':
    main()
