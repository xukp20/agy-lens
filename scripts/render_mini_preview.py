#!/usr/bin/env python3
"""
High-craft 2x Retina Mini Mode preview renderer for AGY Lens v1.15.0 README & docs.
Reuses exact CSS theme tokens and stage compositing helpers from scripts/render_previews.py
with 100% synthetic anonymized telemetry data.

Outputs:
  - assets/screenshots/mini-mode.png
  - assets/screenshots/zh-CN/mini-mode.png
"""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any

from PIL import Image

from render_previews import (
    DARK,
    LIGHT,
    ROOT_DIR,
    composite_panels,
    esc,
    svg_pill,
    svg_switch,
    text_w,
)

OUT_EN = ROOT_DIR / "assets" / "screenshots" / "mini-mode.png"
OUT_ZH = ROOT_DIR / "assets" / "screenshots" / "zh-CN" / "mini-mode.png"

FONT_UI_EN = "DejaVu Sans, sans-serif"
FONT_UI_ZH = "Noto Sans CJK SC, DejaVu Sans, sans-serif"
FONT_MONO = "DejaVu Sans Mono, monospace"


def ui_font(lang: str) -> str:
    return FONT_UI_ZH if lang == "zh" else FONT_UI_EN


def approx_w(text: str, size: float, bold: bool = False) -> float:
    """Estimate text width accurately for mixed ASCII and CJK glyphs."""
    ascii_part = "".join(ch for ch in text if ord(ch) < 128)
    cjk_count = sum(1 for ch in text if ord(ch) >= 128)
    w = text_w(ascii_part, size, bold=bold) if ascii_part else 0.0
    return w + cjk_count * size * (1.04 if bold else 0.98)


def svg_icon_theme(cx: float, cy: float, color: str, mode: str = "auto") -> str:
    s = 13.0 / 24.0
    tx = cx - 6.5
    ty = cy - 6.5
    if mode == "light":
        inner = (
            '<circle cx="12" cy="12" r="4" fill="none" stroke="CURRENT" stroke-width="2"/>'
            '<path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" '
            'fill="none" stroke="CURRENT" stroke-width="2" stroke-linecap="round"/>'
        )
    elif mode == "dark":
        inner = (
            '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" fill="none" stroke="CURRENT" stroke-width="2" stroke-linejoin="round"/>'
        )
    else:
        inner = (
            '<circle cx="12" cy="12" r="9" fill="none" stroke="CURRENT" stroke-width="1.9"/>'
            '<path d="M12 3a9 9 0 0 1 0 18z" fill="CURRENT" stroke="none"/>'
        )
    inner = inner.replace("CURRENT", color)
    return f'<g transform="translate({tx:.1f},{ty:.1f}) scale({s:.4f})">{inner}</g>'


def svg_icon_expand(cx: float, cy: float, color: str) -> str:
    s = 13.0 / 16.0
    tx = cx - 6.5
    ty = cy - 6.5
    return (
        f'<g transform="translate({tx:.1f},{ty:.1f}) scale({s:.4f})">'
        f'<rect x="2.5" y="2.5" width="11" height="11" rx="2" fill="none" stroke="{color}" stroke-width="1.5"/>'
        f'<path d="M6 2.5v11" fill="none" stroke="{color}" stroke-width="1.5"/>'
        f"</g>"
    )


def svg_icon_popout(cx: float, cy: float, color: str) -> str:
    s = 13.0 / 16.0
    tx = cx - 6.5
    ty = cy - 6.5
    return (
        f'<g transform="translate({tx:.1f},{ty:.1f}) scale({s:.4f})">'
        f'<path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5M12 9v4a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h4" '
        f'fill="none" stroke="{color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>'
        f"</g>"
    )


def svg_icon_refresh_mini(cx: float, cy: float, color: str) -> str:
    s = 13.0 / 16.0
    tx = cx - 6.5
    ty = cy - 6.5
    return (
        f'<g transform="translate({tx:.1f},{ty:.1f}) scale({s:.4f})">'
        f'<path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.65M13.5 2.5v2.75h-2.75" '
        f'fill="none" stroke="{color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>'
        f"</g>"
    )


def svg_icon_sliders(cx: float, cy: float, color: str) -> str:
    s = 13.0 / 16.0
    tx = cx - 6.5
    ty = cy - 6.5
    return (
        f'<g transform="translate({tx:.1f},{ty:.1f}) scale({s:.4f})">'
        f'<path d="M2.5 4h11M2.5 8h11M2.5 12h11" fill="none" stroke="{color}" stroke-width="1.4" stroke-linecap="round"/>'
        f'<circle cx="5.5" cy="4" r="1.5" fill="{color}"/>'
        f'<circle cx="10.5" cy="8" r="1.5" fill="{color}"/>'
        f'<circle cx="6.5" cy="12" r="1.5" fill="{color}"/>'
        f"</g>"
    )


def build_mini_pane_svg(
    th: dict[str, Any],
    lang: str,
    *,
    acc_name: str,
    acc_color: str,
    tier_badge: str,
    theme_mode_icon: str,
    theme_btn_active: bool,
    cust_btn_active: bool,
    ctx_pct: int,
    ctx_tone: str,
    ctx_used_str: str,
    ctx_model: str,
    ctx_meta: str,
    cache_max: str,
    cache_avg: str,
    cache_bars: list[tuple[float, float, str]],
    quotas: list[dict[str, Any]],
    active_scope: str,
    stats: dict[str, Any],
    uid: str,
) -> str:
    W, H = 296, 534
    ff = ui_font(lang)
    parts: list[str] = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">',
        f'<rect width="{W}" height="{H}" fill="{th["bg"]}"/>',
    ]

    # 1. Flush Sticky Mini Header Bar (matches Standard header padding & 5 aligned buttons)
    parts.append(f'<rect x="0" y="0" width="{W}" height="38" fill="{th["header_bg"]}"/>')
    parts.append(f'<line x1="0" y1="38" x2="{W}" y2="38" stroke="{th["border"]}" stroke-width="1"/>')

    # Account identity on left
    parts.append(f'<circle cx="16" cy="19" r="3.6" fill="{acc_color}"/>')
    parts.append(
        f'<text x="25" y="23" font-family="{ff}" font-size="11.5" font-weight="700" fill="{th["fg"]}">{esc(acc_name)}</text>'
    )
    badge_x = 25 + approx_w(acc_name, 11.5, bold=True) + 6
    bw = approx_w(tier_badge, 8.8, bold=True) + 10
    parts.append(
        f'<rect x="{badge_x:.1f}" y="11" width="{bw:.1f}" height="15.5" rx="7.7" '
        f'fill="none" stroke="{th["border"]}" stroke-width="1"/>'
    )
    parts.append(
        f'<text x="{badge_x + bw/2:.1f}" y="21.8" text-anchor="middle" font-family="{FONT_MONO}" '
        f'font-size="8.6" font-weight="600" fill="{th["fg_muted"]}">{esc(tier_badge)}</text>'
    )

    # 5 aligned 24x24 icon buttons on right: [Theme] [Expand] [Pop-out] [Refresh] [Customize]
    btn_specs = [
        ("theme", theme_btn_active),
        ("expand", True),
        ("popout", False),
        ("refresh", False),
        ("cust", cust_btn_active),
    ]
    bx = W - 10 - (5 * 24 + 4 * 3)
    for kind, is_act in btn_specs:
        fill = th["accent_bg"] if is_act else "none"
        stroke = th["accent_border"] if is_act else "none"
        stroke_attr = f' stroke="{stroke}" stroke-width="1"' if is_act else ""
        fg = th["accent"] if is_act else th["fg_muted"]
        parts.append(f'<rect x="{bx}" y="7" width="24" height="24" rx="6" fill="{fill}"{stroke_attr}/>')
        cx, cy = bx + 12, 19
        if kind == "theme":
            parts.append(svg_icon_theme(cx, cy, fg, mode=theme_mode_icon))
        elif kind == "expand":
            parts.append(svg_icon_expand(cx, cy, fg))
        elif kind == "popout":
            parts.append(svg_icon_popout(cx, cy, fg))
        elif kind == "refresh":
            parts.append(svg_icon_refresh_mini(cx, cy, fg))
        else:
            parts.append(svg_icon_sliders(cx, cy, fg))
        bx += 27

    pad_x = 10
    card_w = W - pad_x * 2
    y = 46

    # 2. Live Context Ring Card
    ctx_h = 54
    parts.append(
        f'<rect x="{pad_x}" y="{y}" width="{card_w}" height="{ctx_h}" rx="9" '
        f'fill="{th["surface"]}" stroke="{th["card_border"]}" stroke-width="1"/>'
    )
    rcx, rcy, rr = pad_x + 26, y + 27, 14.5
    circ = 2 * math.pi * rr
    dash_off = circ * (1.0 - ctx_pct / 100.0)
    ring_col = th[ctx_tone]
    parts.append(f'<circle cx="{rcx}" cy="{rcy}" r="{rr}" fill="none" stroke="{th["fill"]}" stroke-width="3.2"/>')
    parts.append(
        f'<circle cx="{rcx}" cy="{rcy}" r="{rr}" fill="none" stroke="{ring_col}" stroke-width="3.2" '
        f'stroke-dasharray="{circ:.2f}" stroke-dashoffset="{dash_off:.2f}" stroke-linecap="round" '
        f'transform="rotate(-90 {rcx} {rcy})"/>'
    )
    parts.append(
        f'<text x="{rcx}" y="{rcy + 3.4:.1f}" text-anchor="middle" font-family="{FONT_MONO}" '
        f'font-size="9.2" font-weight="700" fill="{th["fg"]}">{ctx_pct}%</text>'
    )

    tx = pad_x + 52
    parts.append(
        f'<text x="{tx}" y="{y + 22}" font-family="{FONT_MONO}" font-size="11.2" font-weight="700" fill="{th["fg"]}">{esc(ctx_used_str)}</text>'
    )
    parts.append(
        f'<text x="{W - pad_x - 10}" y="{y + 22}" text-anchor="end" font-family="{ff}" font-size="9.6" fill="{th["fg_muted"]}">{esc(ctx_model)}</text>'
    )
    parts.append(
        f'<text x="{tx}" y="{y + 40}" font-family="{ff}" font-size="9.6" fill="{th["fg_muted"]}">{esc(ctx_meta)}</text>'
    )
    y += ctx_h + 8

    # 3. Stacked SVG Prompt Cache Diagnostics Card (68px chart matching Prompt Cache palette)
    cache_h = 104
    parts.append(
        f'<rect x="{pad_x}" y="{y}" width="{card_w}" height="{cache_h}" rx="9" '
        f'fill="{th["surface"]}" stroke="{th["card_border"]}" stroke-width="1"/>'
    )
    cache_title = "缓存诊断" if lang == "zh" else "Cache Diagnostics"
    parts.append(
        f'<text x="{pad_x + 10}" y="{y + 18}" font-family="{ff}" font-size="10.2" font-weight="600" fill="{th["fg_muted"]}">{esc(cache_title)}</text>'
    )
    parts.append(
        f'<text x="{W - pad_x - 10}" y="{y + 18}" text-anchor="end" font-family="{FONT_MONO}" font-size="10.2" font-weight="700" fill="{th["ok"]}">{esc(cache_avg)}</text>'
    )
    avg_w = text_w(cache_avg, 10.2, bold=True, mono=True)
    parts.append(
        f'<text x="{W - pad_x - 10 - avg_w - 7:.1f}" y="{y + 18}" text-anchor="end" font-family="{FONT_MONO}" font-size="9.6" fill="{th["fg_faint"]}">{esc(cache_max)}</text>'
    )

    # Chart area
    ch_x = pad_x + 10
    ch_y = y + 26
    ch_w = card_w - 20
    ch_h = 68
    base_y = ch_y + ch_h - 1
    plot_h = ch_h - 6
    parts.append(
        f'<line x1="{ch_x}" y1="{ch_y + ch_h * 0.5:.1f}" x2="{ch_x + ch_w}" y2="{ch_y + ch_h * 0.5:.1f}" '
        f'stroke="{th["fg_faint"]}" stroke-opacity="0.32" stroke-width="0.8" stroke-dasharray="2,2"/>'
    )
    parts.append(
        f'<line x1="{ch_x}" y1="{ch_y + ch_h * 0.34:.1f}" x2="{ch_x + ch_w}" y2="{ch_y + ch_h * 0.34:.1f}" '
        f'stroke="{th["fg_muted"]}" stroke-opacity="0.55" stroke-width="0.9" stroke-dasharray="4,3"/>'
    )

    n = len(cache_bars)
    slot_w = ch_w / max(n, 1)
    bar_w = max(2.4, min(6.2, slot_w * 0.66))
    clip_defs: list[str] = []
    bars_svg: list[str] = []
    for idx, (vol_frac, hit_frac, kind) in enumerate(cache_bars):
        tot_h = max(3.0, vol_frac * plot_h)
        cr_h = tot_h * hit_frac
        uc_h = max(0.0, tot_h - cr_h)
        bx_i = ch_x + idx * slot_w + (slot_w - bar_w) / 2.0
        y_top = base_y - tot_h
        y_cr = base_y - cr_h
        unc_col = th["bad"] if kind == "cold" else th["warn"] if kind == "drop" else th["ch_uncached"]
        cid = f"mc_{uid}_{idx}"
        clip_defs.append(
            f'<clipPath id="{cid}"><rect x="{bx_i:.2f}" y="{y_top:.2f}" width="{bar_w:.2f}" height="{tot_h:.2f}" rx="1.4"/></clipPath>'
        )
        inner = []
        if cr_h > 0.2:
            inner.append(
                f'<rect x="{bx_i:.2f}" y="{y_cr:.2f}" width="{bar_w:.2f}" height="{cr_h:.2f}" fill="{th["ch_cache"]}" fill-opacity="0.92"/>'
            )
        if uc_h > 0.2:
            inner.append(
                f'<rect x="{bx_i:.2f}" y="{y_top:.2f}" width="{bar_w:.2f}" height="{uc_h:.2f}" fill="{unc_col}" fill-opacity="0.92"/>'
            )
        bars_svg.append(f'<g clip-path="url(#{cid})">{"".join(inner)}</g>')

    parts.append(f'<defs>{"".join(clip_defs)}</defs>')
    parts.extend(bars_svg)
    y += cache_h + 8

    # 4. Quota Dual Bars Card (Gemini & 3P/第三方, equal-height 4px tracks distinguished by color)
    q_h = 98
    parts.append(
        f'<rect x="{pad_x}" y="{y}" width="{card_w}" height="{q_h}" rx="9" '
        f'fill="{th["surface"]}" stroke="{th["card_border"]}" stroke-width="1"/>'
    )
    qy = y + 10
    for q_idx, q in enumerate(quotas):
        if q_idx > 0:
            parts.append(f'<line x1="{pad_x + 10}" y1="{qy - 4}" x2="{W - pad_x - 10}" y2="{qy - 4}" stroke="{th["line"]}" stroke-width="1"/>')
        dot_col = th[q["dot_tone"]]
        parts.append(f'<circle cx="{pad_x + 14}" cy="{qy + 17}" r="3.2" fill="{dot_col}"/>')
        parts.append(
            f'<text x="{pad_x + 22}" y="{qy + 21}" font-family="{ff}" font-size="10.8" font-weight="600" fill="{th["fg"]}">{esc(q["label"])}</text>'
        )

        # Two equal-height 4px rows: 7d and 5h
        lx = pad_x + 76
        bar_x = lx + 20
        bar_w_q = 94
        pct_x = bar_x + bar_w_q + 30
        rst_x = W - pad_x - 10

        # 7d line
        c7 = th[q["tone7"]]
        w7 = bar_w_q * (q["pct7"] / 100.0)
        parts.append(f'<text x="{lx}" y="{qy + 12}" font-family="{FONT_MONO}" font-size="9" fill="{th["fg_muted"]}">7d</text>')
        parts.append(f'<rect x="{bar_x}" y="{qy + 7}" width="{bar_w_q}" height="4.5" rx="2.2" fill="{th["fill"]}"/>')
        parts.append(f'<rect x="{bar_x}" y="{qy + 7}" width="{w7:.1f}" height="4.5" rx="2.2" fill="{c7}"/>')
        parts.append(f'<text x="{pct_x}" y="{qy + 12.2}" text-anchor="end" font-family="{FONT_MONO}" font-size="9.6" font-weight="700" fill="{c7}">{q["pct7"]}%</text>')
        parts.append(f'<text x="{rst_x}" y="{qy + 12.2}" text-anchor="end" font-family="{FONT_MONO}" font-size="8.8" fill="{th["fg_faint"]}">{esc(q["rst7"])}</text>')

        # 5h line (color-distinguished blue/accent when ok, muted when idle)
        c5 = th["fg_faint"] if q["idle5"] else (th["accent"] if q["tone5"] == "ok" else th[q["tone5"]])
        w5 = bar_w_q * (q["pct5"] / 100.0)
        parts.append(f'<text x="{lx}" y="{qy + 29}" font-family="{FONT_MONO}" font-size="9" fill="{th["fg_muted"]}">5h</text>')
        parts.append(f'<rect x="{bar_x}" y="{qy + 24}" width="{bar_w_q}" height="4.5" rx="2.2" fill="{th["fill"]}"/>')
        parts.append(f'<rect x="{bar_x}" y="{qy + 24}" width="{w5:.1f}" height="4.5" rx="2.2" fill="{c5}" fill-opacity="0.88"/>')
        p5_col = th["fg_muted"] if q["idle5"] else c5
        parts.append(f'<text x="{pct_x}" y="{qy + 29.2}" text-anchor="end" font-family="{FONT_MONO}" font-size="9.6" font-weight="600" fill="{p5_col}">{q["pct5"]}%</text>')
        parts.append(f'<text x="{rst_x}" y="{qy + 29.2}" text-anchor="end" font-family="{ff}" font-size="8.6" fill="{th["fg_faint"]}">{esc(q["rst5"])}</text>')
        qy += 46

    y += q_h + 8

    # 5. Unified Usage Stats Card with [Session | 5h | Today] switcher
    st_h = H - y - 10
    parts.append(
        f'<rect x="{pad_x}" y="{y}" width="{card_w}" height="{st_h}" rx="9" '
        f'fill="{th["surface"]}" stroke="{th["card_border"]}" stroke-width="1"/>'
    )
    st_title = "用量统计" if lang == "zh" else "Usage Stats"
    parts.append(
        f'<text x="{pad_x + 10}" y="{y + 20}" font-family="{ff}" font-size="10.2" font-weight="600" fill="{th["fg_muted"]}">{esc(st_title)}</text>'
    )

    # Segmented scope switcher
    scopes = [("session", "会话" if lang == "zh" else "Sess"), ("5h", "5h"), ("today", "今日" if lang == "zh" else "Today")]
    seg_w = 114
    seg_x = W - pad_x - 10 - seg_w
    seg_y = y + 8
    parts.append(f'<rect x="{seg_x}" y="{seg_y}" width="{seg_w}" height="18" rx="5" fill="{th["fill"]}"/>')
    slot_s = (seg_w - 4) / 3.0
    for s_i, (s_key, s_lbl) in enumerate(scopes):
        sx = seg_x + 2 + s_i * slot_s
        if s_key == active_scope:
            parts.append(f'<rect x="{sx:.1f}" y="{seg_y + 2}" width="{slot_s:.1f}" height="14" rx="3.5" fill="{th["accent_bg"]}" stroke="{th["accent_border"]}" stroke-width="0.8"/>')
            s_col = th["accent"]
            s_wt = "700"
        else:
            s_col = th["fg_muted"]
            s_wt = "500"
        parts.append(
            f'<text x="{sx + slot_s/2:.1f}" y="{seg_y + 12.3}" text-anchor="middle" font-family="{ff}" font-size="8.8" font-weight="{s_wt}" fill="{s_col}">{esc(s_lbl)}</text>'
        )

    # Row 1: 4-col (Cache | Cuts | Reqs | Spend)
    r1_y = y + 36
    col_w = (card_w - 20) / 4.0
    r1_items = [
        ("缓存" if lang == "zh" else "Cache", stats["cache"], th["ok"], True),
        ("截断" if lang == "zh" else "Cuts", stats["cuts"], th["warn"] if stats["cuts"] != "0" else th["fg"], False),
        ("请求" if lang == "zh" else "Reqs", stats["reqs"], th["fg"], False),
        ("花费" if lang == "zh" else "Spend", stats["spend"], th["fg"], False),
    ]
    for ci, (k_s, v_s, v_col, has_dot) in enumerate(r1_items):
        cx0 = pad_x + 10 + ci * col_w
        parts.append(f'<rect x="{cx0:.1f}" y="{r1_y}" width="{col_w - 4:.1f}" height="34" rx="6" fill="{th["field"]}"/>')
        parts.append(f'<text x="{cx0 + (col_w - 4)/2:.1f}" y="{r1_y + 12}" text-anchor="middle" font-family="{ff}" font-size="8.6" fill="{th["fg_muted"]}">{esc(k_s)}</text>')
        vx = cx0 + (col_w - 4) / 2
        if has_dot:
            parts.append(f'<circle cx="{vx - 15:.1f}" cy="{r1_y + 24}" r="2.6" fill="{v_col}"/>')
            vx += 4
        parts.append(f'<text x="{vx:.1f}" y="{r1_y + 27.5}" text-anchor="middle" font-family="{FONT_MONO}" font-size="10.4" font-weight="700" fill="{v_col}">{esc(v_s)}</text>')

    # Row 2: 3-token trio bar (In | Cache | Out)
    r2_y = r1_y + 42
    parts.append(f'<rect x="{pad_x + 10}" y="{r2_y}" width="{card_w - 20}" height="24" rx="6" fill="{th["muted"]}"/>')
    trio = [
        (th["ch_uncached"], "输入" if lang == "zh" else "In", stats["tok_in"]),
        (th["ch_cache"], "缓存" if lang == "zh" else "Cache", stats["tok_cache"]),
        (th["ch_visible"], "输出" if lang == "zh" else "Out", stats["tok_out"]),
    ]
    tw3 = (card_w - 24) / 3.0
    for ti, (dc, tl, tv) in enumerate(trio):
        tx0 = pad_x + 14 + ti * tw3
        parts.append(f'<circle cx="{tx0 + 3:.1f}" cy="{r2_y + 12}" r="2.6" fill="{dc}"/>')
        parts.append(
            f'<text x="{tx0 + 9:.1f}" y="{r2_y + 15.2}" font-family="{ff}" font-size="8.8" fill="{th["fg_muted"]}">{esc(tl)} '
            f'<tspan font-family="{FONT_MONO}" font-weight="700" fill="{th["fg"]}">{esc(tv)}</tspan></text>'
        )

    # Divider + Row 3: 4-col (TTFT | TPS | Today/5h Spend | Today/5h Reqs)
    r3_y = r2_y + 32
    parts.append(f'<line x1="{pad_x + 10}" y1="{r3_y - 4}" x2="{W - pad_x - 10}" y2="{r3_y - 4}" stroke="{th["line"]}" stroke-width="1"/>')
    r3_items = [
        ("TTFT", stats["ttft"], th["fg"]),
        ("TPS", stats["tps"], th["fg"]),
        (stats["comp_k1"], stats["comp_v1"], th["accent"]),
        (stats["comp_k2"], stats["comp_v2"], th["fg2"]),
    ]
    for ci, (k_s, v_s, v_col) in enumerate(r3_items):
        cx0 = pad_x + 10 + ci * col_w
        parts.append(f'<rect x="{cx0:.1f}" y="{r3_y}" width="{col_w - 4:.1f}" height="34" rx="6" fill="{th["field"]}"/>')
        parts.append(f'<text x="{cx0 + (col_w - 4)/2:.1f}" y="{r3_y + 12}" text-anchor="middle" font-family="{ff}" font-size="8.6" fill="{th["fg_muted"]}">{esc(k_s)}</text>')
        parts.append(f'<text x="{cx0 + (col_w - 4)/2:.1f}" y="{r3_y + 27.5}" text-anchor="middle" font-family="{FONT_MONO}" font-size="10.2" font-weight="700" fill="{v_col}">{esc(v_s)}</text>')

    parts.append("</svg>")
    return "\n".join(parts)


def draw_pill(
    x_right: float,
    y: float,
    label: str,
    bg: str,
    fg: str,
    border: str,
    ff: str,
    font_size: float = 8.8,
    h: float = 18.0,
    pad_x: float = 8.0,
) -> str:
    w = approx_w(label, font_size, bold=True) + pad_x * 2
    x = x_right - w
    return (
        f'<g>'
        f'<rect x="{x:.1f}" y="{y:.1f}" width="{w:.1f}" height="{h:.1f}" rx="{h/2:.1f}" '
        f'fill="{bg}" stroke="{border}" stroke-width="1"/>'
        f'<text x="{x + w/2:.1f}" y="{y + h*0.68:.1f}" text-anchor="middle" '
        f'font-family="{ff}" font-size="{font_size}" font-weight="600" fill="{fg}">{esc(label)}</text>'
        f"</g>"
    )


def build_customize_companion_svg(th: dict[str, Any], lang: str) -> str:
    W, H = 352, 534
    ff = ui_font(lang)
    parts: list[str] = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">',
        f'<rect width="{W}" height="{H}" fill="{th["bg"]}"/>',
    ]

    pad = 14
    cw = W - pad * 2
    y = 14

    # Card 1: Customize Mini Mode Popover
    c1_h = 296
    parts.append(
        f'<rect x="{pad}" y="{y}" width="{cw}" height="{c1_h}" rx="10" '
        f'fill="{th["surface"]}" stroke="{th["accent_border"]}" stroke-width="1.2"/>'
    )
    title1 = "自定义极简模式" if lang == "zh" else "Customize Mini Mode"
    parts.append(
        f'<text x="{pad + 14}" y="{y + 23}" font-family="{ff}" font-size="12" font-weight="700" fill="{th["fg"]}">{esc(title1)}</text>'
    )
    parts.append(
        draw_pill(
            W - pad - 14,
            y + 10,
            "服务端持久化" if lang == "zh" else "ui_state.json",
            th["accent_bg"],
            th["accent"],
            th["accent_border"],
            ff if lang == "zh" else FONT_MONO,
        )
    )
    parts.append(f'<line x1="{pad + 14}" y1="{y + 34}" x2="{W - pad - 14}" y2="{y + 34}" stroke="{th["line"]}" stroke-width="1"/>')

    mods = (
        [
            ("顶栏与快捷按钮", True),
            ("实时上下文圆环", True),
            ("缓存诊断柱状图", True),
            ("7d / 5h 双轨额度条", True),
            ("缓存命中与截断", True),
            ("请求、花费与 Token", True),
            ("响应速度（TTFT / TPS）", True),
            ("互补时段摘要（今日 / 5h）", True),
        ]
        if lang == "zh"
        else [
            ("Account Header & Actions", True),
            ("Live Context Ring", True),
            ("Prompt Cache Bar Chart", True),
            ("7d / 5h Dual Quota Bars", True),
            ("Cache Hit & Truncations", True),
            ("Requests, Spend & Tokens", True),
            ("Speed (TTFT / TPS)", True),
            ("Complementary Today / 5h", True),
        ]
    )
    my = y + 43
    for lbl, on in mods:
        parts.append(f'<text x="{pad + 16}" y="{my + 11}" font-family="{ff}" font-size="10.4" fill="{th["fg2"]}">{esc(lbl)}</text>')
        parts.append(svg_switch(W - pad - 42, my, on, th))
        my += 22

    # Independent Auto-Collapse & Auto-Restore Thresholds
    parts.append(f'<line x1="{pad + 14}" y1="{my + 3}" x2="{W - pad - 14}" y2="{my + 3}" stroke="{th["line"]}" stroke-width="1"/>')
    ay = my + 13
    auto_rows = (
        [("窄栏自动切极简", "<", "300"), ("宽栏自动恢复完整", "≥", "320")]
        if lang == "zh"
        else [("Auto collapse below", "<", "300"), ("Auto restore above", "≥", "320")]
    )
    for albl, op, px_val in auto_rows:
        parts.append(f'<text x="{pad + 16}" y="{ay + 12}" font-family="{ff}" font-size="10.4" font-weight="600" fill="{th["fg"]}">{esc(albl)}</text>')
        parts.append(f'<text x="{W - pad - 118}" y="{ay + 12}" font-family="{FONT_MONO}" font-size="10" fill="{th["fg_muted"]}">{esc(op)}</text>')
        parts.append(f'<rect x="{W - pad - 106}" y="{ay - 1}" width="42" height="19" rx="4" fill="{th["field"]}" stroke="{th["border"]}" stroke-width="1"/>')
        parts.append(f'<text x="{W - pad - 85}" y="{ay + 12}" text-anchor="middle" font-family="{FONT_MONO}" font-size="10" font-weight="700" fill="{th["fg"]}">{px_val}</text>')
        parts.append(f'<text x="{W - pad - 60}" y="{ay + 12}" font-family="{FONT_MONO}" font-size="9.5" fill="{th["fg_muted"]}">px</text>')
        parts.append(svg_switch(W - pad - 42, ay + 1, True, th))
        ay += 26

    y += c1_h + 12

    # Card 2: 127.0.0.1 Companion Pop-out Server + SSH Tunnel Helper
    c2_h = H - y - 14
    parts.append(
        f'<rect x="{pad}" y="{y}" width="{cw}" height="{c2_h}" rx="10" '
        f'fill="{th["surface"]}" stroke="{th["card_border"]}" stroke-width="1"/>'
    )
    title2 = "独立伴随小窗（127.0.0.1）" if lang == "zh" else "Companion Pop-Out (127.0.0.1)"
    parts.append(
        f'<text x="{pad + 14}" y="{y + 24}" font-family="{ff}" font-size="11.8" font-weight="700" fill="{th["fg"]}">{esc(title2)}</text>'
    )
    parts.append(
        draw_pill(
            W - pad - 14,
            y + 10,
            "默认只读" if lang == "zh" else "Read-only",
            th["ok_bg"],
            th["ok"],
            th["ok_border"],
            ff,
        )
    )

    # URL box
    parts.append(f'<rect x="{pad + 14}" y="{y + 38}" width="{cw - 28}" height="28" rx="6" fill="{th["field"]}" stroke="{th["border"]}" stroke-width="1"/>')
    parts.append(f'<circle cx="{pad + 26}" cy="{y + 52}" r="3.2" fill="{th["ok"]}"/>')
    parts.append(
        f'<text x="{pad + 36}" y="{y + 55.5}" font-family="{FONT_MONO}" font-size="9.8" fill="{th["fg"]}">http://127.0.0.1:19415/?mode=mini</text>'
    )

    # Action buttons
    b1_lbl = "打开独立小窗" if lang == "zh" else "Open Pop-Out"
    b2_lbl = "复制地址" if lang == "zh" else "Copy URL"
    parts.append(f'<rect x="{pad + 14}" y="{y + 74}" width="144" height="26" rx="6" fill="{th["accent"]}"/>')
    parts.append(f'<text x="{pad + 86}" y="{y + 91}" text-anchor="middle" font-family="{ff}" font-size="10.2" font-weight="700" fill="#ffffff">{esc(b1_lbl)}</text>')
    parts.append(f'<rect x="{pad + 166}" y="{y + 74}" width="130" height="26" rx="6" fill="{th["field"]}" stroke="{th["border"]}" stroke-width="1"/>')
    parts.append(f'<text x="{pad + 231}" y="{y + 91}" text-anchor="middle" font-family="{ff}" font-size="10.2" font-weight="600" fill="{th["fg"]}">{esc(b2_lbl)}</text>')

    # SSH Tunnel Helper box
    ssh_lbl = "远程会话 · SSH 本地隧道" if lang == "zh" else "Remote Host · SSH Local Tunnel"
    parts.append(f'<text x="{pad + 14}" y="{y + 118}" font-family="{ff}" font-size="9.6" font-weight="600" fill="{th["fg_muted"]}">{esc(ssh_lbl)}</text>')
    parts.append(f'<rect x="{pad + 14}" y="{y + 126}" width="{cw - 28}" height="46" rx="6" fill="{th["muted"]}" stroke="{th["line"]}" stroke-width="1"/>')
    parts.append(
        f'<text x="{pad + 22}" y="{y + 144}" font-family="{FONT_MONO}" font-size="8.9" fill="{th["fg2"]}">ssh -N -L 19415:127.0.0.1:19415 \\</text>'
    )
    parts.append(
        f'<text x="{pad + 30}" y="{y + 161}" font-family="{FONT_MONO}" font-size="8.9" fill="{th["accent"]}">user@dev-server</text>'
    )
    note_s = "零数据复制 · 共享 Sidecar 只读 SQLite 实例" if lang == "zh" else "Zero copy · shares active Sidecar read-only SQLite"
    parts.append(f'<text x="{pad + 14}" y="{y + 188}" font-family="{ff}" font-size="9.0" fill="{th["fg_faint"]}">{esc(note_s)}</text>')

    parts.append("</svg>")
    return "\n".join(parts)


def make_synthetic_bars(seed_shift: int = 0) -> list[tuple[float, float, str]]:
    """Deterministic realistic 32-turn Prompt Cache progression with 1 cold start and 1 drop."""
    bars: list[tuple[float, float, str]] = []
    for i in range(32):
        if i == 0:
            bars.append((0.26, 0.08, "cold"))
            continue
        if i == 17 and seed_shift == 0:
            bars.append((0.68, 0.24, "drop"))
            continue
        if i == 11 and seed_shift == 1:
            bars.append((0.54, 0.30, "drop"))
            continue
        base = 0.28 + (i / 31.0) * 0.68
        wiggle = 0.05 * math.sin((i + seed_shift * 3) * 0.9)
        vol = max(0.22, min(0.98, base + wiggle))
        hit = max(0.84, min(0.98, 0.93 + 0.04 * math.cos(i * 0.7 + seed_shift)))
        bars.append((vol, hit, "normal"))
    return bars


def render_mini_showcase(lang: str, out_path: Path) -> Path:
    stage_w, stage_h = 1076, 616
    x1, x2, x3 = 34, 362, 690
    py = 50

    ff = ui_font(lang)
    cap1 = "暗色极简模式 · 窄栏 <300px 自动折叠" if lang == "zh" else "DARK MINI MODE · <300PX AUTO-COLLAPSE"
    cap2 = "亮色极简模式 · 会话 / 5h / 今日 切换" if lang == "zh" else "LIGHT MINI MODE · SESSION / 5H / TODAY"
    cap3 = "组件自定义与 127.0.0.1 独立伴随小窗" if lang == "zh" else "CUSTOMIZE & 127.0.0.1 COMPANION POP-OUT"

    header_svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{stage_w}" height="46" viewBox="0 0 {stage_w} 46">'
        f'<text x="{x1}" y="32" font-family="{ff}" font-size="11.5" font-weight="700" letter-spacing="0.4" fill="#8cb8ff">{esc(cap1)}</text>'
        f'<text x="{x2}" y="32" font-family="{ff}" font-size="11.5" font-weight="700" letter-spacing="0.4" fill="#d8dde8">{esc(cap2)}</text>'
        f'<text x="{x3}" y="32" font-family="{ff}" font-size="11.5" font-weight="700" letter-spacing="0.4" fill="#7dd3b0">{esc(cap3)}</text>'
        f"</svg>"
    )

    dark_svg = build_mini_pane_svg(
        DARK,
        lang,
        acc_name="主力号" if lang == "zh" else "Primary",
        acc_color="#5b9cf6",
        tier_badge="Pro",
        theme_mode_icon="auto",
        theme_btn_active=False,
        cust_btn_active=False,
        ctx_pct=72,
        ctx_tone="warn",
        ctx_used_str="370k / 512k",
        ctx_model="Gemini 4 Neon",
        ctx_meta="1.8s · 命中 99% · 截断 0" if lang == "zh" else "1.8s · Hit 99% · Cuts 0",
        cache_max="max 413k",
        cache_avg="97%",
        cache_bars=make_synthetic_bars(0),
        quotas=[
            {"label": "Gemini", "dot_tone": "ok", "pct7": 64, "tone7": "ok", "rst7": "5d14h", "pct5": 82, "tone5": "ok", "rst5": "3h20m", "idle5": False},
            {"label": "第三方" if lang == "zh" else "3P", "dot_tone": "ok", "pct7": 78, "tone7": "ok", "rst7": "5d18h", "pct5": 91, "tone5": "ok", "rst5": "4h10m", "idle5": False},
        ],
        active_scope="5h",
        stats={
            "cache": "97%",
            "cuts": "0",
            "reqs": "48",
            "spend": "$14.20",
            "tok_in": "1.24M",
            "tok_cache": "46.8M",
            "tok_out": "318k",
            "ttft": "1.4s",
            "tps": "92.4",
            "comp_k1": "今日" if lang == "zh" else "Today",
            "comp_v1": "$46.52",
            "comp_k2": "今日请求" if lang == "zh" else "Today #",
            "comp_v2": "162",
        },
        uid=f"d_{lang}",
    )

    light_svg = build_mini_pane_svg(
        LIGHT,
        lang,
        acc_name="备选号" if lang == "zh" else "Alt-Pro",
        acc_color="#2e8540",
        tier_badge="5×",
        theme_mode_icon="light",
        theme_btn_active=True,
        cust_btn_active=True,
        ctx_pct=44,
        ctx_tone="ok",
        ctx_used_str="224k / 512k",
        ctx_model="Claude Sonnet 4.6",
        ctx_meta="1.2s · 命中 96% · 截断 1" if lang == "zh" else "1.2s · Hit 96% · Cuts 1",
        cache_max="max 248k",
        cache_avg="94%",
        cache_bars=make_synthetic_bars(1),
        quotas=[
            {"label": "Gemini", "dot_tone": "warn", "pct7": 28, "tone7": "warn", "rst7": "2d6h", "pct5": 62, "tone5": "ok", "rst5": "2h45m", "idle5": False},
            {"label": "第三方" if lang == "zh" else "3P", "dot_tone": "ok", "pct7": 71, "tone7": "ok", "rst7": "4d11h", "pct5": 100, "tone5": "ok", "rst5": "空闲" if lang == "zh" else "Idle", "idle5": True},
        ],
        active_scope="session",
        stats={
            "cache": "96%",
            "cuts": "1",
            "reqs": "26",
            "spend": "$6.85",
            "tok_in": "680k",
            "tok_cache": "18.4M",
            "tok_out": "142k",
            "ttft": "1.1s",
            "tps": "78.6",
            "comp_k1": "今日" if lang == "zh" else "Today",
            "comp_v1": "$22.40",
            "comp_k2": "今日请求" if lang == "zh" else "Today #",
            "comp_v2": "84",
        },
        uid=f"l_{lang}",
    )

    cust_svg = build_customize_companion_svg(DARK, lang)

    img = composite_panels(
        stage_w,
        stage_h,
        [
            (dark_svg, x1, py, 14),
            (light_svg, x2, py, 14),
            (cust_svg, x3, py, 14),
        ],
        scale=2,
        top_rgb=(17, 20, 28),
        bot_rgb=(11, 13, 19),
        header_svg=header_svg,
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)
    img.save(out_path, optimize=True)
    return out_path


def main() -> None:
    for lang, path in [("en", OUT_EN), ("zh", OUT_ZH)]:
        p = render_mini_showcase(lang, path)
        with Image.open(p) as im:
            print(f"[rendered] {p.relative_to(ROOT_DIR)} ({im.width}x{im.height}, {p.stat().st_size // 1024} KB)")


if __name__ == "__main__":
    main()
