"""LatentSync 1.6 UNet for the FP16 NHWC MLX checkpoint.

Adapted from https://github.com/tyrchen/lipsync-rs/blob/v0.1.3/crates/latentsync/src/unet3d.rs
The following MIT license covers the reference implementation. Model weights
are distributed separately.

Copyright <2025> <Tyr Chen>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
"""

from __future__ import annotations

import math
from pathlib import Path

import mlx.core as mx
import mlx.nn as nn


_HEADS = 8
_GROUPS = 32
# Bound the GEGLU expansion and the dense fallback if Metal cannot fuse SDPA.
_MAX_FEATURES = 2_621_440
_MAX_SCORES = 32 * 1024 * 1024


def _upsample(x: mx.array) -> mx.array:
    f, h, w, c = x.shape
    return mx.broadcast_to(x[:, :, None, :, None, :], (f, h, 2, w, 2, c)).reshape(
        f, 2 * h, 2 * w, c
    )


class LatentSyncUNet:
    """Run each guidance branch separately, keeping the full time axis intact."""

    def __init__(self, path: Path):
        self.weights = mx.load(str(path))
        # Match the reference's float64 frequencies rounded once to float32.
        self.freqs = mx.array(
            [math.exp(-math.log(10000.0) * i / 160) for i in range(160)], dtype=mx.float32
        )

    def _linear(self, name, x):
        weight = self.weights[name + ".weight"]
        bias = self.weights.get(name + ".bias")
        # Some projections are stored as NHWC 1x1 convolutions.
        y = x @ weight.reshape(weight.shape[0], -1).T
        return y if bias is None else y + bias

    def _conv(self, name, x, stride=1):
        return mx.conv2d(
            x, self.weights[name + ".weight"], stride=stride, padding=1
        ) + self.weights[name + ".bias"]

    def _time_embedding(self, t):
        phase = self.freqs * t
        emb = mx.concatenate([mx.cos(phase), mx.sin(phase)])[None].astype(mx.float16)
        emb = nn.silu(self._linear("time_embedding.layers.0", emb))
        return nn.silu(self._linear("time_embedding.layers.2", emb))

    def _group_norm(self, name, x):
        # Match PyTorch's contiguous channel groups, independently per frame.
        f, h, w, c = x.shape
        grouped = x.reshape(f, h * w, _GROUPS, c // _GROUPS).transpose(0, 2, 1, 3)
        y = mx.fast.layer_norm(grouped.reshape(f, _GROUPS, -1), None, None, 1e-5)
        y = y.reshape(grouped.shape).transpose(0, 2, 1, 3).reshape(x.shape)
        return y * self.weights[name + ".weight"] + self.weights[name + ".bias"]

    def _layer_norm(self, name, x):
        return mx.fast.layer_norm(
            x, self.weights[name + ".weight"], self.weights[name + ".bias"], 1e-5
        )

    def _resnet(self, name, x, temb):
        h = self._conv(name + ".conv1", nn.silu(self._group_norm(name + ".norm1", x)))
        h = h + self._linear(name + ".time_emb_proj", temb)
        h = self._conv(name + ".conv2", nn.silu(self._group_norm(name + ".norm2", h)))
        if x.shape[-1] != h.shape[-1]:
            x = self._linear(name + ".conv_shortcut", x)
        h = x + h
        mx.eval(h)
        return h

    def _attention(self, name, x, context=None):
        batch, length, channels = x.shape
        dim = channels // _HEADS
        if context is None:
            context = x

        def project(suffix, tokens):
            projected = self._linear(name + suffix, tokens)
            heads = projected.reshape(batch, -1, _HEADS, dim).transpose(0, 2, 1, 3)
            # A 64-wide head enables fused Metal attention at the largest
            # spatial resolution. Scaling still uses the original 40 channels.
            if dim == 40 and length > 24:
                heads = mx.pad(heads, [(0, 0)] * 3 + [(0, 24)])
            return heads

        q = project(".to_q", x)
        k = project(".to_k", context)
        v = project(".to_v", context)
        # Only partition queries. Each softmax sees every key and value.
        step = max(1, _MAX_SCORES // (batch * _HEADS * k.shape[2]))
        parts = []
        for start in range(0, length, step):
            part = mx.fast.scaled_dot_product_attention(
                q[:, :, start : start + step], k, v, scale=dim**-0.5
            )
            if step < length:
                mx.eval(part)
            parts.append(part)
        y = parts[0] if len(parts) == 1 else mx.concatenate(parts, axis=2)
        y = y[..., :dim].transpose(0, 2, 1, 3).reshape(batch, length, channels)
        return self._linear(name + ".to_out", y)

    def _transformer_chunk(self, name, x, audio):
        block = name + ".transformer_blocks.0"
        y = self._linear(name + ".proj_in", x)
        if audio is None:
            for i in range(2):
                attn = block + f".attention_blocks.{i}"
                pe = self.weights[attn + ".pos_encoder.pe"][:, : y.shape[1]]
                norm = self._layer_norm(block + f".norms.{i}", y)
                y = y + self._attention(attn, norm + pe)
            norm = self._layer_norm(block + ".ff_norm", y)
        else:
            y = y + self._attention(block + ".attn1", self._layer_norm(block + ".norm1", y))
            y = y + self._attention(
                block + ".attn2", self._layer_norm(block + ".norm2", y), audio
            )
            norm = self._layer_norm(block + ".norm3", y)
        ff = block + ".ff"
        gate = nn.gelu(self._linear(ff + ".linear2", norm))
        y = y + self._linear(ff + ".linear3", self._linear(ff + ".linear1", norm) * gate)
        return self._linear(name + ".proj_out", y)

    def _transformer(self, name, x, audio=None):
        f, h, w, c = x.shape
        tokens = self._group_norm(name + ".norm", x).reshape(f, h * w, c)
        # Split frames for spatial blocks and pixels for motion blocks.
        # Materialize each chunk to release its attention and GEGLU buffers.
        if audio is None:
            tokens = tokens.transpose(1, 0, 2)
        rows, length, _ = tokens.shape
        step = max(1, _MAX_FEATURES // (length * c))
        parts = []
        for start in range(0, rows, step):
            span = slice(start, start + step)
            part = self._transformer_chunk(
                name, tokens[span], None if audio is None else audio[span]
            )
            mx.eval(part)
            parts.append(part)
        y = parts[0] if len(parts) == 1 else mx.concatenate(parts, axis=0)
        if audio is None:
            y = y.transpose(1, 0, 2)
        y = x + y.reshape(x.shape)
        mx.eval(y)
        return y

    def _layer(self, block, index, x, temb, audio):
        h = self._resnet(f"{block}.resnets.{index}", x, temb)
        if block not in ("down_blocks.3", "up_blocks.0"):
            h = self._transformer(f"{block}.attentions.{index}", h, audio)
        return self._transformer(f"{block}.motion_modules.{index}.temporal_transformer", h)

    def _trunk(self, h, temb, audio):
        skips = []
        for i in range(4):
            block = f"down_blocks.{i}"
            for j in range(1 if i == 0 else 0, 2):
                h = self._layer(block, j, h, temb, audio)
                skips.append(h)
            if i < 3:
                h = self._conv(block + ".downsample.conv", h, stride=2)
                skips.append(h)

        h = self._resnet("mid_block.resnet_0", h, temb)
        h = self._transformer("mid_block.attention", h, audio)
        h = self._resnet("mid_block.resnet_1", h, temb)

        for i in range(3):
            block = f"up_blocks.{i}"
            for j in range(3):
                h = self._layer(block, j, mx.concatenate([h, skips.pop()], axis=-1), temb, audio)
            h = self._conv(block + ".upsample.conv", _upsample(h))
        return self._layer(
            "up_blocks.3", 0, mx.concatenate([h, skips.pop()], axis=-1), temb, audio
        )

    def _one(self, x, temb, audio, branch):
        s0 = self._conv("conv_in", x)
        s1 = self._layer("down_blocks.0", 0, s0, temb, audio)
        if branch is None:
            branch = self._trunk(s1, temb, audio)
        h = self._layer("up_blocks.3", 1, mx.concatenate([branch, s1], axis=-1), temb, audio)
        h = self._layer("up_blocks.3", 2, mx.concatenate([h, s0], axis=-1), temb, audio)
        noise = self._conv("conv_out", nn.silu(self._group_norm("conv_norm_out", h)))
        mx.eval(noise, branch)
        return noise, branch

    def __call__(self, x: mx.array, t: int, audio: mx.array, cache=None, reuse=False):
        """Return noise and DeepCache branch 0. Reset cache for each video window."""
        if x.ndim != 5 or x.shape[-1] != 13:
            raise ValueError(f"Expected [B,F,H,W,13], got {x.shape}")
        b, f, h, w, _ = x.shape
        if not (b > 0 and 1 <= f <= 24 and h > 0 and w > 0 and h % 8 == w % 8 == 0):
            raise ValueError(f"Expected 1–24 frames and dimensions divisible by 8, got {x.shape}")
        if (
            audio.ndim != 4
            or audio.shape[:2] != (b, f)
            or audio.shape[2] == 0
            or audio.shape[-1] != 384
        ):
            raise ValueError(f"Expected [B,F,S,384] audio, got {audio.shape}")

        cached = None
        if reuse and cache is not None and cache.shape[1:] == (f, h, w, 320):
            if cache.shape[0] == b:
                cached = cache
            elif cache.shape[0] == 2 and b == 1:
                cached = cache[1:2]  # Dynamic CFG retains the conditional branch.

        temb = self._time_embedding(t)
        noises, branches = [], []
        for i in range(b):
            noise, branch = self._one(
                x[i].astype(mx.float16),
                temb,
                audio[i].astype(mx.float16),
                None if cached is None else cached[i].astype(mx.float16),
            )
            noises.append(noise)
            branches.append(branch)
        noise = noises[0][None] if b == 1 else mx.stack(noises)
        if cached is None:
            cache = branches[0][None] if b == 1 else mx.stack(branches)
        mx.eval(noise, cache)
        return noise, cache
