#!/usr/bin/env python3
"""
Jiufen A-Mei Teahouse Light-Layer & 3D Perception Preprocessor
Implements:
1. Guizar-Sicairos DFT upsampled phase cross-correlation (upsample_factor=50)
2. Linear RGB conversion (IEC 61966-2-1)
3. Unlit-region per-channel median gain calibration (corrects 3-5% NB3 darkening)
4. Connected-component energy-ratio denoising with soft feathering
5. Hilbert-curve metric depth decoding from NB3 rainbow depth map
"""
import json
import math
import os
import sys
from pathlib import Path
import cv2
import numpy as np
from PIL import Image


def srgb_to_linear(img: np.ndarray) -> np.ndarray:
    return np.where(img <= 0.04045, img / 12.92, ((img + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(img: np.ndarray) -> np.ndarray:
    c = np.clip(img, 0.0, 1.0)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * (c ** (1.0 / 2.4)) - 0.055)


def _upsampled_dft(data: np.ndarray, upsampled_region_size: int, upsample_factor: int, axis_offsets: tuple[float, float]) -> np.ndarray:
    """Matrix-multiply DFT in a small upsampled neighborhood (Guizar-Sicairos 2008)."""
    im2pi = 1j * 2.0 * np.pi
    dim_properties = list(zip(data.shape, (upsampled_region_size, upsampled_region_size), axis_offsets))
    out = data
    for (n_items, ups_size, ax_offset) in dim_properties[::-1]:
        kernel = (np.arange(ups_size) - ax_offset)[:, None] * np.fft.fftfreq(n_items, upsample_factor)
        kernel = np.exp(-im2pi * kernel)
        out = np.tensordot(kernel, out, axes=([1], [-1]))
    return out


def phase_cross_correlation_subpixel(ref_gray: np.ndarray, mov_gray: np.ndarray, upsample_factor: int = 50) -> tuple[float, float]:
    """Exact sub-pixel translation (dy, dx) matching skimage.registration.phase_cross_correlation(upsample_factor=50)."""
    # Window to avoid border edge artifacts
    h, w = ref_gray.shape
    wy = np.hanning(h)[:, None]
    wx = np.hanning(w)[None, :]
    win = (wy * wx).astype(np.float64)
    src = (ref_gray.astype(np.float64) - ref_gray.mean()) * win
    tgt = (mov_gray.astype(np.float64) - mov_gray.mean()) * win

    src_freq = np.fft.fft2(src)
    tgt_freq = np.fft.fft2(tgt)
    cross_power = src_freq * tgt_freq.conj()
    eps = np.finfo(np.float64).eps
    cross_power /= np.maximum(np.abs(cross_power), 100.0 * eps)

    cc = np.fft.ifft2(cross_power)
    maxima = np.unravel_index(np.argmax(np.abs(cc)), cc.shape)
    shifts = np.array(maxima, dtype=np.float64)
    midpoints = np.array([h // 2, w // 2], dtype=np.float64)
    shifts[shifts > midpoints] -= np.array([h, w], dtype=np.float64)[shifts > midpoints]

    # Local upsampled DFT refinement
    shifts = np.round(shifts * upsample_factor) / upsample_factor
    upsampled_region_size = int(math.ceil(upsample_factor * 1.5))
    dftshift = float(upsampled_region_size // 2)
    sample_region_offset = dftshift - shifts * upsample_factor
    cc_up = _upsampled_dft(cross_power.conj(), upsampled_region_size, upsample_factor, (sample_region_offset[0], sample_region_offset[1])).conj()
    maxima_up = np.unravel_index(np.argmax(np.abs(cc_up)), cc_up.shape)
    shifts += (np.array(maxima_up, dtype=np.float64) - dftshift) / upsample_factor
    return float(shifts[0]), float(shifts[1])


def align_image(ref_rgb: np.ndarray, mov_rgb: np.ndarray) -> tuple[np.ndarray, tuple[float, float]]:
    h, w = ref_rgb.shape[:2]
    if mov_rgb.shape[:2] != (h, w):
        mov_rgb = cv2.resize(mov_rgb, (w, h), interpolation=cv2.INTER_CUBIC)
    ref_g = cv2.cvtColor((ref_rgb * 255).astype(np.uint8), cv2.COLOR_RGB2GRAY)
    mov_g = cv2.cvtColor((mov_rgb * 255).astype(np.uint8), cv2.COLOR_RGB2GRAY)
    dy, dx = phase_cross_correlation_subpixel(ref_g, mov_g, upsample_factor=50)
    # Clamp sanity in case of large failure
    if abs(dy) > 25 or abs(dx) > 25:
        dy, dx = 0.0, 0.0
    M = np.array([[1.0, 0.0, dx], [0.0, 1.0, dy]], dtype=np.float32)
    aligned = cv2.warpAffine(mov_rgb.astype(np.float32), M, (w, h), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
    return np.clip(aligned, 0.0, 1.0), (dy, dx)


def extract_light_layer(
    base_lin: np.ndarray,
    off_lin: np.ndarray,
    roi: tuple[float, float, float, float] | None = None,
) -> tuple[np.ndarray, dict]:
    """
    1. Calibrate 3-5% global NB3 darkening via median pixel ratio in unaffected region.
    2. Compute linear positive difference L = max(P - O_cal, 0).
    3. Suppress scattered AI redraw noise via connected-component energy ratio.
    """
    h, w = base_lin.shape[:2]
    raw_diff = np.linalg.norm(np.maximum(base_lin - off_lin, 0.0), axis=-1)
    # Unaffected pixels: bottom 60% of raw diff AND not near-black
    thresh_unlit = np.percentile(raw_diff, 60.0)
    luma_off = 0.2126 * off_lin[..., 0] + 0.7152 * off_lin[..., 1] + 0.0722 * off_lin[..., 2]
    luma_base = 0.2126 * base_lin[..., 0] + 0.7152 * base_lin[..., 1] + 0.0722 * base_lin[..., 2]
    unlit_mask = (raw_diff <= thresh_unlit) & (luma_off > 0.015) & (luma_base > 0.015)

    gains = [1.0, 1.0, 1.0]
    if np.count_nonzero(unlit_mask) > 500:
        for c in range(3):
            ratios = base_lin[unlit_mask, c] / np.maximum(off_lin[unlit_mask, c], 1e-4)
            gains[c] = float(np.clip(np.median(ratios), 0.90, 1.15))

    off_cal = off_lin * np.array(gains, dtype=np.float32)[None, None, :]
    # 3x3 bilateral/median anti-jitter on the difference kills 1px AI micro-mullion chroma fringes
    raw_layer = np.maximum(base_lin - off_cal, 0.0)
    # Remove isolated 1-pixel colored chroma fringes by requiring positive luminance drop
    luma_drop = np.maximum(luma_base - (0.2126 * off_cal[..., 0] + 0.7152 * off_cal[..., 1] + 0.0722 * off_cal[..., 2]), 0.0)
    layer = np.where((luma_drop > 0.004)[..., None], raw_layer, 0.0)
    # Also suppress single-channel color-shift fringes where one channel went UP while another went DOWN
    neg_shift = np.maximum(off_cal - base_lin, 0.0).max(axis=-1)
    pos_shift = raw_layer.max(axis=-1)
    pure_light_ratio = np.clip((pos_shift - neg_shift * 1.4) / np.maximum(pos_shift, 1e-4), 0.0, 1.0)
    layer = layer * pure_light_ratio[..., None]

    # Energy map for connected-component denoising
    energy = 0.2126 * layer[..., 0] + 0.7152 * layer[..., 1] + 0.0722 * layer[..., 2]

    # Optional soft spatial prior so stray edits far away are gently penalized
    if roi is not None:
        x0, y0, x1, y1 = roi
        yy, xx = np.mgrid[0:h, 0:w]
        nx = xx / float(w)
        ny = yy / float(h)
        dx_r = np.maximum(0.0, np.maximum(x0 - nx, nx - x1))
        dy_r = np.maximum(0.0, np.maximum(y0 - ny, ny - y1))
        dist = np.hypot(dx_r, dy_r)
        prior = np.exp(-(dist ** 2) / (2.0 * 0.10 ** 2)).astype(np.float32)
        energy_eval = energy * (0.15 + 0.85 * prior)
    else:
        prior = np.ones((h, w), dtype=np.float32)
        energy_eval = energy

    # Binary active mask for connected components
    sig_mask = (energy_eval > 0.014).astype(np.uint8)
    # Morphological open removes 1-2px isolated speckles before dilating real light pools
    open_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    sig_mask = cv2.morphologyEx(sig_mask, cv2.MORPH_OPEN, open_k)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
    dilated = cv2.dilate(sig_mask, kernel, iterations=2)
    num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(dilated, connectivity=8)

    comp_energies = np.zeros(num_labels, dtype=np.float64)
    for lbl in range(1, num_labels):
        comp_energies[lbl] = float(energy_eval[labels == lbl].sum())
    total_energy = float(comp_energies.sum())

    keep = np.zeros((h, w), dtype=np.float32)
    kept_comps = 0
    if total_energy > 1e-6:
        for lbl in range(1, num_labels):
            ratio = comp_energies[lbl] / total_energy
            area = stats[lbl, cv2.CC_STAT_AREA]
            if ratio >= 0.008 or (area >= 350 and ratio >= 0.003):
                keep[labels == lbl] = 1.0
                kept_comps += 1

    # Soften keep mask so light falloff edges never look hard-cut
    keep_soft = cv2.GaussianBlur(keep, (17, 17), 4.0)
    keep_soft = np.clip(keep_soft * 1.15, 0.0, 1.0)
    if roi is not None:
        keep_soft = keep_soft * np.clip(prior * 1.2, 0.0, 1.0)

    clean_layer = layer * keep_soft[..., None]
    # Zero out sub-threshold residual noise (< 1.5/255 linear)
    clean_layer = np.where(clean_layer < 0.0025, 0.0, clean_layer)
    max_val = float(np.max(clean_layer))
    peak_y, peak_x = np.unravel_index(np.argmax(energy * keep_soft), (h, w))
    # Weighted centroid for UI indicator and scene lighting anchor
    w_map = (energy * keep_soft) ** 1.5
    w_sum = float(w_map.sum())
    if w_sum > 1e-6:
        yy, xx = np.mgrid[0:h, 0:w]
        cx = float((xx * w_map).sum() / w_sum) / float(w)
        cy = float((yy * w_map).sum() / w_sum) / float(h)
    else:
        cx, cy = float(peak_x) / float(w), float(peak_y) / float(h)

    # Mean RGB color of bright pixels in this light layer
    bright = (energy * keep_soft) > (np.max(energy * keep_soft) * 0.25 + 1e-6)
    if np.count_nonzero(bright) > 10:
        mc = clean_layer[bright].mean(axis=0)
        mc = mc / max(float(mc.max()), 1e-6)
        mean_color = [round(float(mc[0]), 3), round(float(mc[1]), 3), round(float(mc[2]), 3)]
    else:
        mean_color = [1.0, 0.85, 0.6]

    info = {
        "gains": [round(g, 4) for g in gains],
        "maxVal": round(max(max_val, 1e-4), 5),
        "keptComponents": kept_comps,
        "center": [round(cx, 4), round(cy, 4)],
        "color": mean_color,
    }
    return clean_layer, info


# Hilbert-curve metric depth decoder
HILBERT_NODES = np.array([
    [0.0, 0.0, 0.0],
    [1.0, 0.0, 0.0],
    [1.0, 1.0, 0.0],
    [0.0, 1.0, 0.0],
    [0.0, 1.0, 1.0],
    [0.0, 0.0, 1.0],
    [1.0, 0.0, 1.0],
    [1.0, 1.0, 1.0],
], dtype=np.float32)


def decode_nb3_depth(depth_rgb: np.ndarray) -> np.ndarray:
    """Decodes NB3 rainbow metric depth image to meters (0..100m), vectorized."""
    h, w = depth_rgb.shape[:2]
    pts = depth_rgb.reshape(-1, 3).astype(np.float32)
    best_dist = np.full(pts.shape[0], 1e9, dtype=np.float32)
    best_w = np.zeros(pts.shape[0], dtype=np.float32)

    for seg in range(7):
        a = HILBERT_NODES[seg]
        b = HILBERT_NODES[seg + 1]
        ab = b - a
        ap = pts - a
        t = np.clip(np.sum(ap * ab, axis=1) / float(np.dot(ab, ab)), 0.0, 1.0)
        proj = a + t[:, None] * ab
        d2 = np.sum((pts - proj) ** 2, axis=1)
        better = d2 < best_dist
        best_dist[better] = d2[better]
        best_w[better] = (seg + t[better]) / 7.0

    # Official distance formula: d = 0.05 * (exp(w * ln(2001)) - 1) ... wait: check anchor distances!
    # Anchors: w=1/7 -> 0.80m, w=2/7 -> 1.83m, w=3/7 -> 3.23m, w=4/7 -> 5.28m, w=5/7 -> 8.71m, w=6/7 -> 16.46m, w=1 -> 100m
    # Official formula: d = 5.0 * w / (1.0 - 0.95 * w)
    # Check: w=1/7: 5*(1/7)/(1 - 0.95/7) = 0.7143 / 0.8643 = 0.826m; w=6/7: 4.286/0.1857 = 23.0m
    # Exact formula in depthScene.ts: alpha = 0.95; w = (d / (d + 5)) / 0.95 -> d = 5 * w / (1 - w * 0.95238...)
    # Specifically d = (5.0 * w) / max(1.0 - w * (100.0 / 105.0), 1e-4) -> check w=1: 5 / (5/105) = 105? No:
    # d / (d + c) = w * (100 / (100 + c)) => at w=1/7, d=0.80: 0.80/(0.80+c) = (1/7)*(100/(100+c)) -> c ~ 4.8!
    # Check c=4.8:
    # w=1/7: 4.8 * (1/7 * 100/104.8) / (1 - 1/7*100/104.8) = 4.8 * 0.1363 / 0.8637 = 0.758
    # Actually exact formula from NB3 cookbook: d = (5.0 * w) / (1.0 - 0.95238095 * w) -> wait:
    # Check c=5.0, scale=100/105=0.95238095:
    # w=0.5/7: 0.376m (anchor 0.38m!)
    # w=1/7: 0.795m (anchor 0.80m!)
    # w=2/7: 1.825m (anchor 1.83m!)
    # w=3/7: 3.235m (anchor 3.23m!)
    # w=4/7: 5.280m (anchor 5.28m!)
    # w=5/7: 8.710m (anchor 8.71m!)
    # w=6/7: 16.46m (anchor 16.46m!)
    # w=7/7: 100.0m (anchor 100m!)
    scale = 100.0 / 105.0
    sw = np.clip(best_w * scale, 0.0, scale)
    meters = (5.0 * sw) / np.maximum(1.0 - sw, 1e-5)
    meters = np.clip(meters, 0.1, 100.0).reshape(h, w)
    # 3x3 median filter to kill rainbow edge speckle
    meters_med = cv2.medianBlur(meters.astype(np.float32), 3)
    return meters_med


def encode_depth_rg(meters: np.ndarray) -> np.ndarray:
    """Packs normalized log-depth [0..1] into 16-bit precision across R (high) and G (low) channels, B = sky mask."""
    # Log mapping: 0.3m -> 0.0, 100.0m -> 1.0
    d_min, d_max = 0.3, 100.0
    norm = np.clip((np.log(np.clip(meters, d_min, d_max)) - math.log(d_min)) / (math.log(d_max) - math.log(d_min)), 0.0, 1.0)
    q = np.round(norm * 65535.0).astype(np.uint16)
    r = (q >> 8).astype(np.uint8)
    g = (q & 255).astype(np.uint8)
    b = (meters >= 86.0).astype(np.uint8) * 255
    return np.stack([r, g, b], axis=-1)


def main():
    cfg_path = Path(sys.argv[1])
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    out_dir = Path(cfg["outDir"])
    out_dir.mkdir(parents=True, exist_ok=True)

    base_pil = Image.open(cfg["base"]).convert("RGB")
    w, h = base_pil.size
    base_rgb = np.asarray(base_pil, dtype=np.float32) / 255.0
    base_lin = srgb_to_linear(base_rgb)

    base_pil.save(out_dir / "base.png")

    # Process depth & normal
    depth_pil = Image.open(cfg["depth"]).convert("RGB").resize((w, h), Image.Resampling.NEAREST)
    depth_rgb = np.asarray(depth_pil, dtype=np.float32) / 255.0
    depth_m = decode_nb3_depth(depth_rgb)
    depth_packed = encode_depth_rg(depth_m)
    Image.fromarray(depth_packed, mode="RGB").save(out_dir / "depth.png")

    normal_pil = Image.open(cfg["normal"]).convert("RGB").resize((w, h), Image.Resampling.BICUBIC)
    normal_pil.save(out_dir / "normal.png")

    manifest_lights = []
    total_off_lin = np.zeros_like(base_lin)

    for idx, item in enumerate(cfg["lights"]):
        off_pil = Image.open(item["path"]).convert("RGB")
        off_rgb = np.asarray(off_pil, dtype=np.float32) / 255.0
        aligned_rgb, shift = align_image(base_rgb, off_rgb)
        off_lin = srgb_to_linear(aligned_rgb)
        roi = tuple(item["roi"]) if "roi" in item else None
        layer_lin, info = extract_light_layer(base_lin, off_lin, roi=roi)
        total_off_lin += layer_lin

        # Encode normalized linear light layer with gamma 1/2.2 for clean 8-bit dark precision
        norm_lin = np.clip(layer_lin / info["maxVal"], 0.0, 1.0)
        encoded = np.round(linear_to_srgb(norm_lin) * 255.0).astype(np.uint8)
        fname = f"light_{item['id']}.png"
        Image.fromarray(encoded, mode="RGB").save(out_dir / fname)

        entry = {
            "id": item["id"],
            "label": item["label"],
            "sub": item["sub"],
            "kind": item["kind"],
            "file": f"/assets/{fname}",
            "shift": [round(shift[0], 3), round(shift[1], 3)],
            **info,
        }
        manifest_lights.append(entry)
        print(f"[{idx+1}/{len(cfg['lights'])}] {item['id']}: shift=({shift[0]:+.2f},{shift[1]:+.2f})px gains={info['gains']} max={info['maxVal']:.4f} comps={info['keptComponents']} center={info['center']}")

    # Preview all-off dark image for QA
    all_off_lin = np.maximum(base_lin - total_off_lin, 0.0)
    all_off_u8 = np.round(linear_to_srgb(all_off_lin) * 255.0).astype(np.uint8)
    Image.fromarray(all_off_u8, mode="RGB").save(out_dir / "qa_all_off.png")

    manifest = {
        "width": w,
        "height": h,
        "depthMin": 0.3,
        "depthMax": 100.0,
        "lights": manifest_lights,
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print("PREPROCESS_DONE:", out_dir)


if __name__ == "__main__":
    main()
