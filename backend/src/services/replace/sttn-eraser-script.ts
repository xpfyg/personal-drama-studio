/**
 * 路线 B（高清 AI 小模型）内嵌 Python 推理脚本源码
 *
 * 运行于隔离虚拟环境 ~/.tuotu-drama/subtitle-eraser/venv，仅依赖 4 个纯 wheel 包：
 *   torch / onnxruntime / opencv-python-headless / numpy
 * 使用：
 *   1. PP-OCRv4_det (ch_PP-OCRv4_det_infer.onnx, 4.5MB) 提取神经网络文字像素概率热图；
 *   2. STTN Spatial-Temporal Transformer (sttn.pth, 63.2MB) 在字幕裁剪条带（Crop Strip）上执行跨帧注意力视频修复。
 */

export const STTN_ERASER_SCRIPT_VERSION = '1.0.0'

export const STTN_ERASER_PY_SOURCE = `#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Tuotu Drama Studio — Route B AI Subtitle Eraser (PP-OCRv4_det + STTN)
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
import torch
import torch.nn as nn
import torch.nn.functional as F


# ─────────────────────────────────────────────────────────────
# 1. STTN Spatial-Temporal Transformer Network (researchmm/STTN)
# ─────────────────────────────────────────────────────────────

class deconv(nn.Module):
    def __init__(self, input_channel, output_channel, kernel_size=3, padding=0):
        super().__init__()
        self.conv = nn.Conv2d(
            input_channel, output_channel,
            kernel_size=kernel_size, stride=1, padding=padding,
        )

    def forward(self, x):
        x = F.interpolate(x, scale_factor=2, mode='bilinear', align_corners=True)
        return self.conv(x)


class Attention(nn.Module):
    def forward(self, query, key, value, m):
        scores = torch.matmul(query, key.transpose(-2, -1)) / math.sqrt(query.size(-1))
        scores = scores.masked_fill(m, -1e9)
        p_attn = F.softmax(scores, dim=-1)
        p_val = torch.matmul(p_attn, value)
        return p_val, p_attn


class MultiHeadedAttention(nn.Module):
    def __init__(self, patchsize, d_model):
        super().__init__()
        self.patchsize = patchsize
        self.query_embedding = nn.Conv2d(d_model, d_model, kernel_size=1, padding=0)
        self.value_embedding = nn.Conv2d(d_model, d_model, kernel_size=1, padding=0)
        self.key_embedding = nn.Conv2d(d_model, d_model, kernel_size=1, padding=0)
        self.output_linear = nn.Sequential(
            nn.Conv2d(d_model, d_model, kernel_size=3, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
        )
        self.attention = Attention()

    def forward(self, x, m, b, c):
        bt, _, h, w = x.size()
        t = bt // b
        d_k = c // len(self.patchsize)
        output = []
        _query = self.query_embedding(x)
        _key = self.key_embedding(x)
        _value = self.value_embedding(x)
        for (width, height), query, key, value in zip(
            self.patchsize,
            torch.chunk(_query, len(self.patchsize), dim=1),
            torch.chunk(_key, len(self.patchsize), dim=1),
            torch.chunk(_value, len(self.patchsize), dim=1),
        ):
            out_w, out_h = w // width, h // height
            mm = m.view(b, t, 1, out_h, height, out_w, width)
            mm = mm.permute(0, 1, 3, 5, 2, 4, 6).contiguous().view(b, t * out_h * out_w, height * width)
            mm = (mm.mean(-1) > 0.5).unsqueeze(1).repeat(1, t * out_h * out_w, 1)

            query = query.view(b, t, d_k, out_h, height, out_w, width)
            query = query.permute(0, 1, 3, 5, 2, 4, 6).contiguous().view(b, t * out_h * out_w, d_k * height * width)
            key = key.view(b, t, d_k, out_h, height, out_w, width)
            key = key.permute(0, 1, 3, 5, 2, 4, 6).contiguous().view(b, t * out_h * out_w, d_k * height * width)
            value = value.view(b, t, d_k, out_h, height, out_w, width)
            value = value.permute(0, 1, 3, 5, 2, 4, 6).contiguous().view(b, t * out_h * out_w, d_k * height * width)

            y, _ = self.attention(query, key, value, mm)
            y = y.view(b, t, out_h, out_w, d_k, height, width)
            y = y.permute(0, 1, 4, 2, 5, 3, 6).contiguous().view(bt, d_k, h, w)
            output.append(y)
        output = torch.cat(output, 1)
        return self.output_linear(output)


class FeedForward(nn.Module):
    def __init__(self, d_model):
        super().__init__()
        self.conv = nn.Sequential(
            nn.Conv2d(d_model, d_model, kernel_size=3, padding=2, dilation=2),
            nn.LeakyReLU(0.2, inplace=True),
            nn.Conv2d(d_model, d_model, kernel_size=3, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
        )

    def forward(self, x):
        return self.conv(x)


class TransformerBlock(nn.Module):
    def __init__(self, patchsize, hidden=256):
        super().__init__()
        self.attention = MultiHeadedAttention(patchsize, d_model=hidden)
        self.feed_forward = FeedForward(hidden)

    def forward(self, x):
        feat, m, b, c = x['x'], x['m'], x['b'], x['c']
        feat = feat + self.attention(feat, m, b, c)
        feat = feat + self.feed_forward(feat)
        return {'x': feat, 'm': m, 'b': b, 'c': c}


class InpaintGenerator(nn.Module):
    def __init__(self):
        super().__init__()
        channel = 256
        stack_num = 8
        patchsize = [(108, 60), (36, 20), (18, 10), (9, 5)]
        self.transformer = nn.Sequential(*[TransformerBlock(patchsize, hidden=channel) for _ in range(stack_num)])
        self.encoder = nn.Sequential(
            nn.Conv2d(3, 64, kernel_size=3, stride=2, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
            nn.Conv2d(64, 64, kernel_size=3, stride=1, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
            nn.Conv2d(64, 128, kernel_size=3, stride=2, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
            nn.Conv2d(128, channel, kernel_size=3, stride=1, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
        )
        self.decoder = nn.Sequential(
            deconv(channel, 128, kernel_size=3, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
            nn.Conv2d(128, 64, kernel_size=3, stride=1, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
            deconv(64, 64, kernel_size=3, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
            nn.Conv2d(64, 3, kernel_size=3, stride=1, padding=1),
        )

    def infer(self, feat, masks):
        t, c, h, w = masks.size()
        masks = F.interpolate(masks.view(t, c, h, w), scale_factor=1.0 / 4.0)
        t, c_f, _, _ = feat.size()
        return self.transformer({'x': feat, 'm': masks, 'b': 1, 'c': c_f})['x']


# ─────────────────────────────────────────────────────────────
# 2. PP-OCRv4_det ONNX Neural Text Mask Detector
# ─────────────────────────────────────────────────────────────

class PPOCRDetMasker:
    def __init__(self, onnx_path: str):
        providers = ['CPUExecutionProvider']
        avail = ort.get_available_providers()
        if 'CUDAExecutionProvider' in avail:
            providers = ['CUDAExecutionProvider', 'CPUExecutionProvider']
        elif 'CoreMLExecutionProvider' in avail:
            providers = ['CoreMLExecutionProvider', 'CPUExecutionProvider']
        self.session = ort.InferenceSession(onnx_path, providers=providers)
        self.input_name = self.session.get_inputs()[0].name
        self.mean = np.array([0.485, 0.456, 0.406], dtype=np.float32).reshape(1, 1, 3)
        self.std = np.array([0.229, 0.224, 0.225], dtype=np.float32).reshape(1, 1, 3)

    def detect_mask(self, rgb_strip: np.ndarray) -> np.ndarray:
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
        mask = (prob > 0.22).astype(np.uint8) * 255
        if int(mask.sum()) == 0:
            return np.zeros((h, w), dtype=np.uint8)

        k_dilate = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 7))
        mask = cv2.dilate(mask, k_dilate, iterations=1)
        return (mask > 0).astype(np.uint8)


def select_device_and_load_sttn(sttn_path: str):
    candidates = []
    if torch.cuda.is_available():
        candidates.append(torch.device('cuda'))
    if hasattr(torch.backends, 'mps') and torch.backends.mps.is_available():
        candidates.append(torch.device('mps'))
    candidates.append(torch.device('cpu'))

    ckpt = torch.load(sttn_path, map_location='cpu', weights_only=False)
    state = ckpt['netG'] if isinstance(ckpt, dict) and 'netG' in ckpt else ckpt

    last_err = None
    for dev in candidates:
        try:
            model = InpaintGenerator().to(dev)
            model.load_state_dict(state, strict=True)
            model.eval()
            with torch.no_grad():
                dummy_f = torch.zeros((2, 3, 240, 432), dtype=torch.float32, device=dev)
                dummy_m = torch.zeros((2, 1, 240, 432), dtype=torch.float32, device=dev)
                ef = model.encoder(dummy_f)
                pf = model.infer(ef, dummy_m)
                _ = torch.tanh(model.decoder(pf))
            return model, dev
        except Exception as exc:
            last_err = exc
            continue
    raise RuntimeError(f'无法加载 STTN 模型: {last_err}')


def run_sttn_on_tile_sequence(model, device, rgb_frames, bin_masks):
    sttn_w, sttn_h = 432, 240
    t_len = len(rgb_frames)
    orig_h, orig_w = rgb_frames[0].shape[:2]

    resized_imgs = [cv2.resize(f, (sttn_w, sttn_h), interpolation=cv2.INTER_AREA) for f in rgb_frames]
    resized_masks = [cv2.resize(m, (sttn_w, sttn_h), interpolation=cv2.INTER_NEAREST) for m in bin_masks]

    # Tensor shapes: [T, 3, H, W] in [-1, 1], mask [T, 1, H, W] in {0, 1}
    imgs_np = np.stack(resized_imgs, axis=0).astype(np.float32) / 255.0 * 2.0 - 1.0
    masks_np = (np.stack(resized_masks, axis=0) > 0).astype(np.float32)[:, np.newaxis, :, :]

    feats_list = []
    batch_size = 24
    with torch.no_grad():
        for start in range(0, t_len, batch_size):
            end = min(t_len, start + batch_size)
            f_t = torch.from_numpy(imgs_np[start:end]).permute(0, 3, 1, 2).to(device)
            m_t = torch.from_numpy(masks_np[start:end]).to(device)
            enc = model.encoder(f_t * (1.0 - m_t))
            feats_list.append(enc.cpu())

    all_feats = torch.cat(feats_list, dim=0)  # [T, C, h/4, w/4]
    all_masks = torch.from_numpy(masks_np)    # [T, 1, H, W]

    comp_acc = [None] * t_len
    comp_cnt = [0] * t_len
    neighbor_stride = 5

    for center in range(0, t_len, neighbor_stride):
        nb_start = max(0, center - neighbor_stride)
        nb_end = min(t_len, center + neighbor_stride + 1)
        neighbor_ids = list(range(nb_start, nb_end))

        # 仅在当前局部 ±45 帧内采样最多 8 个参考帧，保持 O(1) 显存
        ref_ids = []
        ref_lo = max(0, center - 45)
        ref_hi = min(t_len, center + 46)
        for r in range(ref_lo, ref_hi, 10):
            if r not in neighbor_ids:
                ref_ids.append(r)
            if len(ref_ids) >= 8:
                break

        idx_all = neighbor_ids + ref_ids
        with torch.no_grad():
            f_sub = all_feats[idx_all].to(device)
            m_sub = all_masks[idx_all].to(device)
            pred_feat = model.infer(f_sub, m_sub)
            pred_img = torch.tanh(model.decoder(pred_feat[:len(neighbor_ids)]))
            pred_np = ((pred_img.clamp(-1, 1) + 1.0) * 127.5).cpu().permute(0, 2, 3, 1).numpy()

        for i, f_idx in enumerate(neighbor_ids):
            if comp_acc[f_idx] is None:
                comp_acc[f_idx] = pred_np[i].astype(np.float32)
                comp_cnt[f_idx] = 1
            else:
                comp_acc[f_idx] += pred_np[i].astype(np.float32)
                comp_cnt[f_idx] += 1

    out_frames = []
    for i in range(t_len):
        pred_small = (comp_acc[i] / max(1, comp_cnt[i])).clip(0, 255).astype(np.uint8)
        pred_full = cv2.resize(pred_small, (orig_w, orig_h), interpolation=cv2.INTER_CUBIC)
        alpha = cv2.GaussianBlur((bin_masks[i] > 0).astype(np.float32), (5, 5), 0)[:, :, np.newaxis]
        blended = pred_full.astype(np.float32) * alpha + rgb_frames[i].astype(np.float32) * (1.0 - alpha)
        out_frames.append(blended.clip(0, 255).astype(np.uint8))
    return out_frames


def process_shot_segment(model, device, seg_frames, seg_masks):
    h, w = seg_frames[0].shape[:2]
    # 宽条带拆分为左右 2 个重叠 432x240 瓦片以维持文字区域高清锐度
    if w / max(1.0, float(h)) > 3.0 and w >= 480:
        x_mid_end = int(w * 0.58)
        x_right_start = int(w * 0.42)
        left_out = run_sttn_on_tile_sequence(
            model, device,
            [f[:, :x_mid_end] for f in seg_frames],
            [m[:, :x_mid_end] for m in seg_masks],
        )
        right_out = run_sttn_on_tile_sequence(
            model, device,
            [f[:, x_right_start:] for f in seg_frames],
            [m[:, x_right_start:] for m in seg_masks],
        )
        ov_w = x_mid_end - x_right_start
        ramp = np.linspace(0.0, 1.0, ov_w, dtype=np.float32).reshape(1, ov_w, 1)
        merged = []
        for l_f, r_f in zip(left_out, right_out):
            out = np.empty_like(l_f[:, :w]) if l_f.shape[1] >= w else np.empty((h, w, 3), dtype=np.uint8)
            out[:, :x_right_start] = l_f[:, :x_right_start]
            out[:, x_mid_end:] = r_f[:, ov_w:]
            ov = l_f[:, x_right_start:x_mid_end].astype(np.float32) * (1.0 - ramp) + r_f[:, :ov_w].astype(np.float32) * ramp
            out[:, x_right_start:x_mid_end] = ov.clip(0, 255).astype(np.uint8)
            merged.append(out)
        return merged
    return run_sttn_on_tile_sequence(model, device, seg_frames, seg_masks)


def in_intervals(t_sec, intervals):
    if not intervals:
        return True
    for s, e in intervals:
        if s <= t_sec <= e:
            return True
    return False


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--self-test', action='store_true')
    parser.add_argument('--models-dir', required=True)
    parser.add_argument('--input-strip')
    parser.add_argument('--output-strip')
    parser.add_argument('--ffmpeg-bin')
    parser.add_argument('--intervals-json')
    args = parser.parse_args()

    det_path = os.path.join(args.models_dir, 'ch_PP-OCRv4_det_infer.onnx')
    sttn_path = os.path.join(args.models_dir, 'sttn.pth')

    if not os.path.isfile(det_path):
        raise FileNotFoundError(f'缺少 PP-OCRv4_det 模型: {det_path}')
    if not os.path.isfile(sttn_path):
        raise FileNotFoundError(f'缺少 STTN 模型: {sttn_path}')

    det = PPOCRDetMasker(det_path)
    model, device = select_device_and_load_sttn(sttn_path)

    if args.self_test:
        dummy = np.zeros((64, 256, 3), dtype=np.uint8)
        _ = det.detect_mask(dummy)
        print(json.dumps({
            'ok': True,
            'device': str(device),
            'torch_version': torch.__version__,
            'onnxruntime_version': ort.__version__,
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
    masks = []
    idx = 0
    while True:
        ok, bgr = cap.read()
        if not ok:
            break
        rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
        t_sec = idx / fps
        if in_intervals(t_sec, intervals):
            m = det.detect_mask(rgb)
        else:
            m = np.zeros((height, width), dtype=np.uint8)
        frames.append(rgb)
        masks.append(m)
        idx += 1
    cap.release()

    if not frames:
        raise RuntimeError('条带视频无有效帧')

    # 按切镜边界与最大段长 180 帧切分连续段，仅对包含文字掩码的段调用 STTN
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
            repaired = process_shot_segment(model, device, frames[seg_start:seg_end], seg_masks)
            out_frames[seg_start:seg_end] = repaired
        seg_start = seg_end

    # 优先通过工作台内置 ffmpeg-static 编码标准 H.264，避免 OpenCV 编码器缺失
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

    print(json.dumps({'ok': True, 'device': str(device), 'frames': n_total}))


if __name__ == '__main__':
    main()
`
