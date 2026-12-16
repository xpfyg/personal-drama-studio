/**
 * 路线 B（高清 AI 小模型）内嵌 Python 推理脚本源码 v1.1.0
 *
 * 运行于隔离虚拟环境 ~/.tuotu-drama/subtitle-eraser/venv，仅依赖 4 个纯 wheel 包：
 *   torch / onnxruntime / opencv-python-headless / numpy
 * 核心管线：
 *   1. PP-OCRv4_det (ch_PP-OCRv4_det_infer.onnx, 4.5MB) + DBNet Vatti 外扩还原完整字高 + 笔画/描边全覆盖掩码；
 *   2. 阶段一：同镜头 1080p 原分辨率光流对齐干净帧借用（Optical-Flow Clean-Frame Warp，还原真实条纹/布料/背景纹理）；
 *   3. 阶段二：仅对无干净帧或大幅非刚性运动帧执行驻留 GPU/MPS 的高速单通道 STTN 时空 Transformer 神经修复；
 *   4. 零白边外羽化合成（核内 alpha=1.0 彻底抹除文字，仅在外圈干净背景做 3px 柔化过渡）。
 */

export const STTN_ERASER_SCRIPT_VERSION = '1.1.0'

export const STTN_ERASER_PY_SOURCE = `#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Tuotu Drama Studio — Route B AI Subtitle Eraser v1.1.0
(PP-OCRv4_det DBNet-Unclipped + Optical-Flow Clean-Frame Warp + Fast STTN)
"""
import argparse
import json
import math
import os
import subprocess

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
# 2. PP-OCRv4_det DBNet-Unclipped + Glyph-Halo Mask Detector
# ─────────────────────────────────────────────────────────────

class PPOCRDetMasker:
    def __init__(self, onnx_path: str):
        # 轻量 4.5MB 检测模型在 CPU 上 14ms/帧，避免 CoreML 多次重编译开销
        providers = ['CPUExecutionProvider']
        avail = ort.get_available_providers()
        if 'CUDAExecutionProvider' in avail:
            providers = ['CUDAExecutionProvider', 'CPUExecutionProvider']
        self.session = ort.InferenceSession(onnx_path, providers=providers)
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

            # 对低对比/半透明字幕保留略窄一圈的兜底矩形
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
        h, w = rgb_strip.shape[:2]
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
            # 低对比彩色或半透明字幕：回退使用 DBNet 外扩文字盒
            glyph = fallback_mask.copy()

        # 闭合笔画内部孔洞并外扩 5~7px 完整包覆抗锯齿边缘与压缩振铃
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

        # 每 2 帧跑一次 PP-OCRv4_det，提速 2x 且精确捕获 33ms 级字幕出现/消失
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
            elif prev_r is not None:
                # 边界帧补测一次防止多擦一帧或漏擦一帧
                rois[i], fbs[i] = self.detect_unclipped_roi(frames[i])
            elif next_r is not None:
                rois[i], fbs[i] = self.detect_unclipped_roi(frames[i])

        raw_masks = []
        for i in range(n):
            if rois[i] is not None:
                raw_masks.append(self.refine_glyph_mask(frames[i], rois[i], fbs[i]))
            else:
                raw_masks.append(np.zeros((h, w), dtype=np.uint8))
        return raw_masks


# ─────────────────────────────────────────────────────────────
# 3. 阶段一：1080p 原分辨率光流对齐干净帧借用 + 阶段二：高速 STTN
# ─────────────────────────────────────────────────────────────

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


def make_outer_feather_alpha(core_mask: np.ndarray) -> np.ndarray:
    """
    核心文字+描边区域严格 alpha=1.0（绝不残留半透明白边），仅在外圈 3px 干净背景做柔化过渡。
    """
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

    # 在掩码外围 5px 未遮挡环带上校验光流对齐误差
    k_ring = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11))
    ring = (cv2.dilate(target_mask, k_ring, iterations=1) > 0) & (target_mask == 0)
    if int(ring.sum()) < 20:
        return warped, 99.0
    diff = np.abs(warped[ring].astype(np.float32) - target_rgb[ring].astype(np.float32)).mean()
    return warped, float(diff)


def run_fast_sttn_on_unresolved(model, device, seg_frames, seg_masks, unresolved_indices):
    sttn_w, sttn_h = 432, 240
    t_len = len(seg_frames)
    orig_h, orig_w = seg_frames[0].shape[:2]
    unresolved_set = set(unresolved_indices)
    clean_indices = [i for i in range(t_len) if int(seg_masks[i].sum()) == 0]

    resized_imgs = np.stack([cv2.resize(f, (sttn_w, sttn_h), interpolation=cv2.INTER_AREA) for f in seg_frames], axis=0)
    resized_masks = np.stack([cv2.resize(m, (sttn_w, sttn_h), interpolation=cv2.INTER_NEAREST) for m in seg_masks], axis=0)

    with torch.no_grad():
        imgs_t = (torch.from_numpy(resized_imgs).to(device, dtype=torch.float32).permute(0, 3, 1, 2) / 127.5) - 1.0
        masks_t = (torch.from_numpy(resized_masks).to(device, dtype=torch.float32) > 0).float().unsqueeze(1)

        feats_chunks = []
        for s in range(0, t_len, 32):
            e = min(t_len, s + 32)
            feats_chunks.append(model.encoder(imgs_t[s:e] * (1.0 - masks_t[s:e])))
        all_feats = torch.cat(feats_chunks, dim=0)

        out_acc = {}
        out_cnt = {}
        stride = 8
        for center in range(0, t_len, stride):
            nb = list(range(max(0, center - 4), min(t_len, center + 5)))
            if not any(fi in unresolved_set for fi in nb):
                continue

            # 优先挑最多 4 帧同镜头干净无字幕帧作为参考帧
            refs = []
            if clean_indices:
                step = max(1, len(clean_indices) // 4)
                for c_idx in clean_indices[::step]:
                    if c_idx not in nb:
                        refs.append(c_idx)
                    if len(refs) >= 4:
                        break
            if len(refs) < 3:
                for r in range(0, t_len, max(12, t_len // 4)):
                    if r not in nb and r not in refs:
                        refs.append(r)
                    if len(refs) >= 4:
                        break

            idx_all = nb + refs
            pf = model.infer(all_feats[idx_all], masks_t[idx_all])
            pred = ((torch.tanh(model.decoder(pf[:len(nb)])).clamp(-1, 1) + 1.0) * 127.5).permute(0, 2, 3, 1).cpu().numpy()
            for k, fi in enumerate(nb):
                if fi not in unresolved_set:
                    continue
                if fi not in out_acc:
                    out_acc[fi] = pred[k].astype(np.float32)
                    out_cnt[fi] = 1
                else:
                    out_acc[fi] += pred[k].astype(np.float32)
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


def process_shot_segment(model, device, seg_frames, seg_masks):
    t_len = len(seg_frames)
    out_frames = list(seg_frames)
    clean_indices = [i for i in range(t_len) if int(seg_masks[i].sum()) == 0]
    masked_indices = [i for i in range(t_len) if int(seg_masks[i].sum()) > 0]
    if not masked_indices:
        return out_frames

    # 阶段一：若同镜头存在干净无字幕帧，优先用 1080p 稠密光流对齐真实背景像素（条纹/纹理 100% 锐利）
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

    # 阶段二：对无干净帧或大幅非刚性运动帧运行高速单通道 STTN
    if unresolved:
        sttn_results = run_fast_sttn_on_unresolved(model, device, seg_frames, seg_masks, unresolved)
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
        _ = det.detect_unclipped_roi(dummy)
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

    # 按切镜边界与最大段长 180 帧切分连续镜头段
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
