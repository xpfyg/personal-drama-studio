#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
构建期脚本：下载 PP-OCRv4_det & STTN 权重，并将 STTN (sttn.pth) 导出为
100% 静态尺寸的 sttn_win12.onnx，以便运行期零 PyTorch 依赖跨平台推理
（支持 macOS CoreML / Windows DirectML / CPU）。
"""
import argparse
import math
import os
import shutil
import sys
import urllib.request

import numpy as np
import onnxruntime as ort
import torch
import torch.nn as nn
import torch.nn.functional as F


PPOCR_FILENAME = 'ch_PP-OCRv4_det_infer.onnx'
PPOCR_MIN_BYTES = 4_000_000
PPOCR_URLS = [
    'https://hf-mirror.com/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx',
    'https://huggingface.co/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx',
]

STTN_PTH_FILENAME = 'sttn.pth'
STTN_PTH_MIN_BYTES = 60_000_000
STTN_PTH_URLS = [
    'https://hf-mirror.com/joesun16/subtitle-eraser-models/resolve/main/sttn.pth',
    'https://huggingface.co/joesun16/subtitle-eraser-models/resolve/main/sttn.pth',
]

STTN_ONNX_FILENAME = 'sttn_win12.onnx'


# ─────────────────────────────────────────────────────────────
# 1. 原始 STTN 模型结构（用于加载 sttn.pth 权重与数值对照校验）
# ─────────────────────────────────────────────────────────────

class deconv(nn.Module):
    def __init__(self, input_channel, output_channel, kernel_size=3, padding=0, out_size=None):
        super().__init__()
        self.out_size = out_size
        self.conv = nn.Conv2d(
            input_channel, output_channel,
            kernel_size=kernel_size, stride=1, padding=padding,
        )

    def forward(self, x):
        if self.out_size is not None:
            x = F.interpolate(x, size=self.out_size, mode='bilinear', align_corners=True)
        else:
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
            deconv(channel, 128, kernel_size=3, padding=1, out_size=(120, 216)),
            nn.LeakyReLU(0.2, inplace=True),
            nn.Conv2d(128, 64, kernel_size=3, stride=1, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
            deconv(64, 64, kernel_size=3, padding=1, out_size=(240, 432)),
            nn.LeakyReLU(0.2, inplace=True),
            nn.Conv2d(64, 3, kernel_size=3, stride=1, padding=1),
        )

    def infer(self, feat, masks):
        t, c, h, w = masks.size()
        masks = F.interpolate(masks.view(t, c, h, w), scale_factor=1.0 / 4.0)
        t, c_f, _, _ = feat.size()
        return self.transformer({'x': feat, 'm': masks, 'b': 1, 'c': c_f})['x']


# ─────────────────────────────────────────────────────────────
# 2. 100% 静态尺寸 ONNX 包装器（T=12: 8 目标帧 + 4 参考帧，纯浮点掩码偏置）
# ─────────────────────────────────────────────────────────────

class SttnWin12Static(nn.Module):
    """
    输入:
      imgs:  float32[12, 3, 240, 432]，范围 [-1, 1]
      masks: float32[12, 1, 240, 432]，1.0=遮罩，0.0=背景
    输出:
      pred_rgb: float32[8, 3, 240, 432]，范围 [-1, 1]
    """
    def __init__(self, net: InpaintGenerator):
        super().__init__()
        self.net = net
        self.patchsize = [(108, 60), (36, 20), (18, 10), (9, 5)]

    def _run_mha_static(self, mha: MultiHeadedAttention, x: torch.Tensor, masks_small: torch.Tensor) -> torch.Tensor:
        t = 12
        h = 60
        w = 108
        d_k = 64
        _query = mha.query_embedding(x)
        _key = mha.key_embedding(x)
        _value = mha.value_embedding(x)

        q_chunks = torch.chunk(_query, 4, dim=1)
        k_chunks = torch.chunk(_key, 4, dim=1)
        v_chunks = torch.chunk(_value, 4, dim=1)
        output = []

        for (pw, ph), query, key, value in zip(self.patchsize, q_chunks, k_chunks, v_chunks):
            out_w = w // pw
            out_h = h // ph
            n_tokens = t * out_h * out_w
            patch_dim = d_k * ph * pw
            scale = 1.0 / math.sqrt(float(patch_dim))

            # 纯浮点掩码偏置 [1, 1, n_tokens]，避免布尔 Tile/Where 在 CoreML/DirectML 上回退
            mm = masks_small.reshape(1, t, 1, out_h, ph, out_w, pw)
            mm = mm.permute(0, 1, 3, 5, 2, 4, 6).reshape(1, n_tokens, ph * pw)
            m_flag = (mm.mean(dim=-1) > 0.5).to(query.dtype).unsqueeze(1)  # [1, 1, n_tokens]

            q = query.reshape(1, t, d_k, out_h, ph, out_w, pw).permute(0, 1, 3, 5, 2, 4, 6).reshape(1, n_tokens, patch_dim)
            k = key.reshape(1, t, d_k, out_h, ph, out_w, pw).permute(0, 1, 3, 5, 2, 4, 6).reshape(1, n_tokens, patch_dim)
            v = value.reshape(1, t, d_k, out_h, ph, out_w, pw).permute(0, 1, 3, 5, 2, 4, 6).reshape(1, n_tokens, patch_dim)

            scores = torch.matmul(q, k.transpose(-2, -1)) * scale
            scores = scores * (1.0 - m_flag) + m_flag * (-1e9)
            p_attn = F.softmax(scores, dim=-1)
            y = torch.matmul(p_attn, v)

            y = y.reshape(1, t, out_h, out_w, d_k, ph, pw).permute(0, 1, 4, 2, 5, 3, 6).reshape(t, d_k, h, w)
            output.append(y)

        return mha.output_linear(torch.cat(output, dim=1))

    def forward(self, imgs: torch.Tensor, masks: torch.Tensor) -> torch.Tensor:
        feat = self.net.encoder(imgs * (1.0 - masks))
        masks_small = F.interpolate(masks, size=(60, 108), mode='nearest')
        for block in self.net.transformer:
            feat = feat + self._run_mha_static(block.attention, feat, masks_small)
            feat = feat + block.feed_forward(feat)
        pred = torch.tanh(self.net.decoder(feat[:8]))
        return pred


def ensure_file(dest_path: str, min_bytes: int, urls: list[str], cache_dir: str | None = None) -> str:
    os.makedirs(os.path.dirname(dest_path), exist_ok=True)
    if os.path.isfile(dest_path) and os.path.getsize(dest_path) >= min_bytes:
        print(f'[export] reuse existing {dest_path}')
        return dest_path
    if cache_dir:
        cached = os.path.join(cache_dir, os.path.basename(dest_path))
        if os.path.isfile(cached) and os.path.getsize(cached) >= min_bytes:
            shutil.copy2(cached, dest_path)
            print(f'[export] copied from cache {cached} -> {dest_path}')
            return dest_path

    part_path = dest_path + '.part'
    last_err = None
    for url in urls:
        try:
            print(f'[export] downloading {url} ...')
            req = urllib.request.Request(url, headers={'User-Agent': 'TuotuDramaStudio-Builder/1.2'})
            with urllib.request.urlopen(req, timeout=180) as resp, open(part_path, 'wb') as out:
                shutil.copyfileobj(resp, out, length=1024 * 1024)
            size = os.path.getsize(part_path)
            if size < min_bytes:
                raise RuntimeError(f'file too small: {size} < {min_bytes}')
            os.replace(part_path, dest_path)
            print(f'[export] downloaded {dest_path} ({size / 1024 / 1024:.1f} MB)')
            return dest_path
        except Exception as exc:
            last_err = exc
            if os.path.exists(part_path):
                os.remove(part_path)
            print(f'[export] mirror failed ({url}): {exc}', file=sys.stderr)
    raise RuntimeError(f'failed to download {os.path.basename(dest_path)}: {last_err}')


def main():
    parser = argparse.ArgumentParser(description='Export STTN sttn.pth to static sttn_win12.onnx')
    parser.add_argument('--models-dir', required=True, help='Output directory for ONNX models')
    parser.add_argument('--cache-dir', default=None, help='Optional directory containing cached sttn.pth / ch_PP-OCRv4_det_infer.onnx')
    parser.add_argument('--keep-pth', action='store_true', help='Keep sttn.pth in models-dir after export')
    args = parser.parse_args()

    models_dir = os.path.abspath(args.models_dir)
    os.makedirs(models_dir, exist_ok=True)

    # 1. 准备 PP-OCRv4_det
    ppocr_path = os.path.join(models_dir, PPOCR_FILENAME)
    ensure_file(ppocr_path, PPOCR_MIN_BYTES, PPOCR_URLS, args.cache_dir)

    # 2. 准备 sttn.pth（若 cache-dir 已有则直接读取，不污染 models_dir）
    sttn_pth_path = None
    if args.cache_dir:
        cand = os.path.join(args.cache_dir, STTN_PTH_FILENAME)
        if os.path.isfile(cand) and os.path.getsize(cand) >= STTN_PTH_MIN_BYTES:
            sttn_pth_path = cand
            print(f'[export] using cached sttn.pth directly: {sttn_pth_path}')
    if sttn_pth_path is None:
        sttn_pth_path = ensure_file(os.path.join(models_dir, STTN_PTH_FILENAME), STTN_PTH_MIN_BYTES, STTN_PTH_URLS, args.cache_dir)

    # 3. 加载 PyTorch 模型并验证静态包装器与原模型严格一致
    print('[export] loading STTN weights ...')
    ckpt = torch.load(sttn_pth_path, map_location='cpu', weights_only=False)
    state = ckpt['netG'] if isinstance(ckpt, dict) and 'netG' in ckpt else ckpt
    net = InpaintGenerator()
    net.load_state_dict(state, strict=True)
    net.eval()

    wrapper = SttnWin12Static(net)
    wrapper.eval()

    torch.manual_seed(42)
    test_imgs = torch.rand((12, 3, 240, 432), dtype=torch.float32) * 2.0 - 1.0
    test_masks = torch.zeros((12, 1, 240, 432), dtype=torch.float32)
    test_masks[:8, :, 170:220, 80:350] = 1.0

    with torch.no_grad():
        ref_feat = net.encoder(test_imgs * (1.0 - test_masks))
        ref_pf = net.infer(ref_feat, test_masks)
        ref_out = torch.tanh(net.decoder(ref_pf[:8]))
        static_out = wrapper(test_imgs, test_masks)
        diff_pt = float(torch.max(torch.abs(ref_out - static_out)).item())
        print(f'[export] PyTorch original vs SttnWin12Static max_abs_diff = {diff_pt:.6e}')
        if diff_pt >= 1e-4:
            raise RuntimeError(f'SttnWin12Static numerical mismatch: {diff_pt}')

    # 4. 导出静态 ONNX（opset 17，单文件内联权重）
    onnx_out_path = os.path.join(models_dir, STTN_ONNX_FILENAME)
    print(f'[export] exporting {onnx_out_path} ...')
    export_kwargs = dict(
        opset_version=17,
        input_names=['imgs', 'masks'],
        output_names=['pred_rgb'],
        do_constant_folding=True,
    )
    try:
        torch.onnx.export(wrapper, (test_imgs, test_masks), onnx_out_path, dynamo=False, **export_kwargs)
    except TypeError:
        torch.onnx.export(wrapper, (test_imgs, test_masks), onnx_out_path, **export_kwargs)

    # 若导出产生了外部 .data 文件，合并回单文件 sttn_win12.onnx
    external_data_path = onnx_out_path + '.data'
    if os.path.exists(external_data_path):
        import onnx
        print('[export] consolidating external ONNX weights into single file ...')
        model_proto = onnx.load(onnx_out_path, load_external_data=True)
        onnx.save_model(model_proto, onnx_out_path, save_as_external_data=False)
        os.remove(external_data_path)

    onnx_size_mb = os.path.getsize(onnx_out_path) / (1024 * 1024)
    print(f'[export] exported {onnx_out_path} ({onnx_size_mb:.1f} MB)')

    # 5. 使用 ONNXRuntime 校验推理数值
    sess = ort.InferenceSession(onnx_out_path, providers=['CPUExecutionProvider'])
    ort_out = sess.run(None, {
        'imgs': test_imgs.numpy(),
        'masks': test_masks.numpy(),
    })[0]
    diff_ort = float(np.max(np.abs(ort_out - ref_out.numpy())))
    print(f'[export] ONNXRuntime vs PyTorch max_abs_diff = {diff_ort:.6e}, shape = {ort_out.shape}')
    if ort_out.shape != (8, 3, 240, 432) or diff_ort >= 1e-2:
        raise RuntimeError(f'ONNX verification failed: shape={ort_out.shape}, max_diff={diff_ort}')

    # 6. 清理 models_dir 内的 sttn.pth（避免打进独立绿色包）
    local_pth = os.path.join(models_dir, STTN_PTH_FILENAME)
    if not args.keep_pth and os.path.isfile(local_pth):
        os.remove(local_pth)
        print(f'[export] removed intermediate {local_pth}')

    print('[export] SUCCESS! Pure ONNX models ready:', os.listdir(models_dir))


if __name__ == '__main__':
    main()
