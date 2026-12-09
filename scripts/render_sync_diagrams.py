#!/usr/bin/env python3
"""
High-craft 2x Retina concept diagram generator for AGY Lens v1.16.0 Multi-Device Sync docs.
Uses exact dark theme color tokens from sidecars/lens_panel/web/styles.css & scripts/render_previews.py.

Outputs 6 PNGs (English + Simplified Chinese):
  - assets/screenshots/sync-architecture.png
  - assets/screenshots/sync-providers.png
  - assets/screenshots/sync-workflows.png
  - assets/screenshots/zh-CN/sync-architecture.png
  - assets/screenshots/zh-CN/sync-providers.png
  - assets/screenshots/zh-CN/sync-workflows.png
"""

from __future__ import annotations

import html
import sys
from pathlib import Path
from typing import Any

import cairosvg

ROOT_DIR = Path(__file__).resolve().parent.parent
OUT_EN = ROOT_DIR / "assets" / "screenshots"
OUT_ZH = ROOT_DIR / "assets" / "screenshots" / "zh-CN"

FONT_EN = "DejaVu Sans, Noto Sans, sans-serif"
FONT_ZH = "WenQuanYi Zen Hei, Noto Sans Mono CJK SC, DejaVu Sans, sans-serif"
FONT_MONO = "DejaVu Sans Mono, Noto Sans Mono CJK SC, monospace"

C = {
    "bg_top": "#121622",
    "bg_bot": "#191d29",
    "card": "#1f222a",
    "card_alt": "#242833",
    "field": "#282c38",
    "border": "#333846",
    "line": "#2d3240",
    "fg": "#eef0f6",
    "fg2": "#c6cbd6",
    "muted": "#8e96a6",
    "faint": "#646d7e",
    "blue": "#5b9cf6",
    "blue_bg": "#1d2d44",
    "blue_bd": "#385a8a",
    "green": "#4eb88e",
    "green_bg": "#1b312a",
    "green_bd": "#2e614e",
    "purple": "#9d82e3",
    "purple_bg": "#29233d",
    "purple_bd": "#4e3f78",
    "amber": "#e2ad47",
    "amber_bg": "#362b1c",
    "amber_bd": "#6b5025",
    "cyan": "#58b8cc",
    "cyan_bg": "#1a2f36",
    "cyan_bd": "#2e6070",
    "red": "#e36868",
    "red_bg": "#382026",
    "red_bd": "#6e323d",
}


def esc(s: str) -> str:
    return html.escape(str(s), quote=True)


def font_for(lang: str) -> str:
    return FONT_ZH if lang == "zh" else FONT_EN


def svg_wrap(w: int, h: int, body: str, lang: str) -> str:
    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="{C['bg_top']}"/>
      <stop offset="55%" stop-color="#161b27"/>
      <stop offset="100%" stop-color="{C['bg_bot']}"/>
    </linearGradient>
    <radialGradient id="glowBlue" cx="18%" cy="15%" r="55%">
      <stop offset="0%" stop-color="#5b9cf6" stop-opacity="0.14"/>
      <stop offset="100%" stop-color="#5b9cf6" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="glowGreen" cx="85%" cy="82%" r="50%">
      <stop offset="0%" stop-color="#4eb88e" stop-opacity="0.11"/>
      <stop offset="100%" stop-color="#4eb88e" stop-opacity="0"/>
    </radialGradient>
    <filter id="shadow" x="-6%" y="-6%" width="112%" height="116%">
      <feDropShadow dx="0" dy="8" stdDeviation="12" flood-color="#05070d" flood-opacity="0.45"/>
    </filter>
    <marker id="arrBlue" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="{C['blue']}"/>
    </marker>
    <marker id="arrGreen" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="{C['green']}"/>
    </marker>
    <marker id="arrPurple" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="{C['purple']}"/>
    </marker>
  </defs>
  <rect width="{w}" height="{h}" fill="url(#bgGrad)"/>
  <rect width="{w}" height="{h}" fill="url(#glowBlue)"/>
  <rect width="{w}" height="{h}" fill="url(#glowGreen)"/>
  <g font-family="{font_for(lang)}">
    {body}
  </g>
</svg>"""


def card(x: int, y: int, w: int, h: int, accent: str | None = None, fill: str | None = None, border: str | None = None, r: int = 12) -> str:
    f = fill or C["card"]
    b = border or C["border"]
    out = [f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{r}" fill="{f}" stroke="{b}" stroke-width="1.2" filter="url(#shadow)"/>']
    if accent:
        out.append(f'<path d="M {x+r} {y+0.6} L {x+w-r} {y+0.6}" stroke="{accent}" stroke-width="3" stroke-linecap="round"/>')
    return "\n".join(out)


def pill(x: int, y: int, w: int, h: int, text: str, fg: str, bg: str, bd: str, lang: str, font_size: int = 11, mono: bool = False) -> str:
    ff = FONT_MONO if mono else font_for(lang)
    return (
        f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{h//2}" fill="{bg}" stroke="{bd}" stroke-width="1"/>'
        f'<text x="{x + w/2}" y="{y + h/2 + font_size*0.36}" text-anchor="middle" fill="{fg}" font-size="{font_size}" font-weight="600" font-family="{ff}">{esc(text)}</text>'
    )


def header_block(w: int, badge: str, title: str, subtitle: str, lang: str) -> str:
    bw = max(180, int(len(badge) * (13 if lang == "zh" else 8.2)) + 28)
    return f"""
    <g>
      {pill(48, 34, bw, 24, badge, C['blue'], C['blue_bg'], C['blue_bd'], lang, 11, mono=(lang == 'en'))}
      <text x="48" y="92" fill="{C['fg']}" font-size="28" font-weight="700">{esc(title)}</text>
      <text x="48" y="120" fill="{C['muted']}" font-size="14.5">{esc(subtitle)}</text>
      <line x1="48" y1="138" x2="{w-48}" y2="138" stroke="{C['line']}" stroke-width="1"/>
    </g>
    """


def brand_icon(kind: str, cx: float, cy: float, s: float = 16) -> str:
    """Clean, recognizable geometric SVG brand icons sized around (cx, cy)."""
    x0, y0 = cx - s / 2, cy - s / 2
    if kind == "win":
        g = s * 0.08
        b = (s - g) / 2
        return (
            f'<g fill="#5b9cf6">'
            f'<rect x="{x0}" y="{y0}" width="{b}" height="{b}" rx="1.2"/>'
            f'<rect x="{x0+b+g}" y="{y0}" width="{b}" height="{b}" rx="1.2"/>'
            f'<rect x="{x0}" y="{y0+b+g}" width="{b}" height="{b}" rx="1.2"/>'
            f'<rect x="{x0+b+g}" y="{y0+b+g}" width="{b}" height="{b}" rx="1.2"/>'
            f'</g>'
        )
    if kind == "mac":
        return (
            f'<g fill="none" stroke="#c6cbd6" stroke-width="1.6">'
            f'<rect x="{x0+1}" y="{y0+2}" width="{s-2}" height="{s-5}" rx="2"/>'
            f'<path d="M {x0-1} {y0+s-1.5} L {x0+s+1} {y0+s-1.5}" stroke-linecap="round"/>'
            f'</g>'
        )
    if kind == "linux":
        return (
            f'<g fill="none" stroke="#4eb88e" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">'
            f'<rect x="{x0+0.5}" y="{y0+1.5}" width="{s-1}" height="{s-3}" rx="2.5"/>'
            f'<path d="M {x0+4} {cy-2} L {x0+7.5} {cy+0.5} L {x0+4} {cy+3}"/>'
            f'<line x1="{x0+9.5}" y1="{cy+3}" x2="{x0+13}" y2="{cy+3}"/>'
            f'</g>'
        )
    if kind == "r2":
        return (
            f'<g transform="translate({cx},{cy})">'
            f'<path d="M-7,3.5 C-9,3.5 -9.5,0.5 -7.5,-0.5 C-7,-4.5 -1.5,-6 1.5,-3.2 C3.5,-4.2 6.5,-2.5 6.3,0.2 C8.8,0.5 8.8,3.5 6.5,3.5 Z" fill="#f48120"/>'
            f'<circle cx="1.5" cy="1.2" r="2.2" fill="#faad3f"/>'
            f'</g>'
        )
    if kind == "aws":
        return (
            f'<g transform="translate({cx},{cy})">'
            f'<path d="M-6.5,-3 L0,-6.5 L6.5,-3 L6.5,3.5 L0,7 L-6.5,3.5 Z" fill="none" stroke="#ff9900" stroke-width="1.7"/>'
            f'<path d="M-6.5,-3 L0,0.5 L6.5,-3 M0,0.5 L0,7" fill="none" stroke="#ff9900" stroke-width="1.3"/>'
            f'</g>'
        )
    if kind == "b2":
        return (
            f'<g transform="translate({cx},{cy})">'
            f'<path d="M0,-7 C4.5,-2.5 5.5,1 3.5,4.8 C2,7.2 -2,7.2 -3.5,4.8 C-5.5,1 -4.5,-2.5 0,-7 Z" fill="#e21e29"/>'
            f'<path d="M0,-2 C2,0.5 2.2,2.5 1,4 C-0.5,4.8 -1.8,3.8 -1.5,2 C-1.2,0.5 -0.8,-0.5 0,-2 Z" fill="#ffb84d"/>'
            f'</g>'
        )
    if kind == "minio":
        return (
            f'<g transform="translate({cx},{cy})">'
            f'<rect x="-7" y="-5.5" width="14" height="11" rx="2.5" fill="none" stroke="#c72c48" stroke-width="1.6"/>'
            f'<path d="M-4,2.5 L-4,-2.5 L0,1.5 L4,-2.5 L4,2.5" fill="none" stroke="#f0607a" stroke-width="1.5" stroke-linejoin="round"/>'
            f'</g>'
        )
    if kind == "jianguoyun":
        return (
            f'<g transform="translate({cx},{cy})">'
            f'<path d="M-5.5,-1.5 C-5.5,-5.5 5.5,-5.5 5.5,-1.5 Z" fill="#4eb88e"/>'
            f'<path d="M-4.5,-1.5 L4.5,-1.5 C4.5,3.5 2.5,6.2 0,6.8 C-2.5,6.2 -4.5,3.5 -4.5,-1.5 Z" fill="#7dd3b0"/>'
            f'<line x1="0" y1="-5.8" x2="0" y2="-7.5" stroke="#4eb88e" stroke-width="1.6" stroke-linecap="round"/>'
            f'</g>'
        )
    if kind == "infinicloud":
        return (
            f'<g transform="translate({cx},{cy})">'
            f'<path d="M-3.5,-3 C-6,-3 -7.5,-1.5 -7.5,0 C-7.5,1.5 -6,3 -3.5,3 C-1,3 1,-3 3.5,-3 C6,-3 7.5,-1.5 7.5,0 C7.5,1.5 6,3 3.5,3 C1,3 -1,-3 -3.5,-3 Z" fill="none" stroke="#58b8cc" stroke-width="1.8"/>'
            f'</g>'
        )
    if kind == "nextcloud":
        return (
            f'<g transform="translate({cx},{cy})" fill="none" stroke="#3aa0ff" stroke-width="1.7">'
            f'<circle cx="-5.2" cy="0" r="2.4"/>'
            f'<circle cx="0" cy="0" r="3.6"/>'
            f'<circle cx="5.2" cy="0" r="2.4"/>'
            f'</g>'
        )
    if kind == "gdrive":
        return (
            f'<g transform="translate({cx},{cy})">'
            f'<polygon points="-2.5,-6 2.5,-6 7.5,3 2.5,3" fill="#fbbc04"/>'
            f'<polygon points="-7.5,3 -2.5,-6 0,-1.5 -5,7" fill="#34a853"/>'
            f'<polygon points="-5,7 5,7 7.5,3 -2.5,3" fill="#4285f4"/>'
            f'</g>'
        )
    if kind == "onedrive":
        return (
            f'<g transform="translate({cx},{cy})">'
            f'<path d="M-6,4 C-8.5,4 -9,0.5 -6.5,-0.5 C-6,-4.2 -1.2,-5.5 1.8,-3 C4.5,-3.5 7,-1 6.5,1.5 C8.5,1.8 8.2,4 6,4 Z" fill="#28a8ea"/>'
            f'<path d="M-2,4 C-4,4 -4.5,1 -2,0.5 C-1.5,-1.8 2,-2.2 3.5,-0.2 C6,0 6.5,4 4,4 Z" fill="#50d9ff" opacity="0.85"/>'
            f'</g>'
        )
    if kind == "icloud":
        return (
            f'<g transform="translate({cx},{cy})">'
            f'<path d="M-6,4 C-8.5,4 -9,0.5 -6.5,-0.5 C-6,-4.2 -1.2,-5.5 1.8,-3 C4.5,-3.5 7,-1 6.5,1.5 C8.5,1.8 8.2,4 6,4 Z" fill="none" stroke="#9cc9ff" stroke-width="1.7"/>'
            f'</g>'
        )
    if kind == "dropbox":
        return (
            f'<g transform="translate({cx},{cy})" fill="#3b82f6">'
            f'<polygon points="0,-6.5 -6.5,-2.5 0,1.2 6.5,-2.5"/>'
            f'<polygon points="-6.5,2.5 0,6.5 6.5,2.5 0,-1.2" opacity="0.72"/>'
            f'</g>'
        )
    if kind == "github":
        return (
            f'<g transform="translate({cx},{cy})" fill="none" stroke="#c6cbd6" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">'
            f'<circle cx="-4" cy="-4.5" r="2"/>'
            f'<circle cx="-4" cy="4.5" r="2"/>'
            f'<circle cx="4.5" cy="-1.5" r="2"/>'
            f'<path d="M-4,-2.5 L-4,2.5 M-4,2.5 C-4,0.5 4.5,2 4.5,0.5"/>'
            f'</g>'
        )
    if kind == "hub":
        return (
            f'<g transform="translate({cx},{cy})" fill="none" stroke="#58b8cc" stroke-width="1.6">'
            f'<rect x="-6.5" y="-6" width="13" height="4.5" rx="1.4"/>'
            f'<rect x="-6.5" y="1.5" width="13" height="4.5" rx="1.4"/>'
            f'<circle cx="-3.5" cy="-3.7" r="0.9" fill="#4eb88e" stroke="none"/>'
            f'<circle cx="-3.5" cy="3.7" r="0.9" fill="#5b9cf6" stroke="none"/>'
            f'</g>'
        )
    if kind == "ssh":
        return (
            f'<g transform="translate({cx},{cy})" fill="none" stroke="#9d82e3" stroke-width="1.6" stroke-linecap="round">'
            f'<path d="M-5.5,-3.5 L-1.5,0 L-5.5,3.5"/>'
            f'<line x1="0.5" y1="3.5" x2="6" y2="3.5"/>'
            f'</g>'
        )
    return f'<circle cx="{cx}" cy="{cy}" r="5" fill="{C["blue"]}"/>'


# =====================================================================
# Diagram 1: Zero-Knowledge Multi-Device Sync Architecture
# =====================================================================
def render_architecture(lang: str) -> str:
    W, H = 1440, 820
    zh = lang == "zh"

    t = {
        "badge": "ZERO-KNOWLEDGE E2EE" if not zh else "零知识端到端加密架构",
        "title": "Multi-Device Sync Architecture & Privacy Boundary" if not zh else "多设备零知识同步全景架构与隐私边界",
        "sub": "Each machine writes only to its own immutable machines/<id>/ shards; read-only merge aggregates quota & usage across all devices."
        if not zh
        else "每台设备仅向专属 machines/<id>/ 目录写入不可变加密分片；拉取时原子合并全端账号、额度锚点与匿名用量汇总。",
        "col1": "1. Multi-OS Devices (Local Read-Only SQLite)" if not zh else "1. 多端设备（严格只读本地 SQLite）",
        "col2": "2. E2EE Encryption & Strict Privacy Firewall" if not zh else "2. 端到端加密通道与严格隐私红线",
        "col3": "3. Merged Telemetry & 3-Layer Recovery" if not zh else "3. 全端聚合能力与 3 层密钥容错",
        "dev1_t": "Windows Desktop" if not zh else "Windows 桌面端",
        "dev1_s": "Desktop IDE + CLI · ConPTY Probe" if not zh else "桌面端 IDE + CLI · 支持 ConPTY 探针",
        "dev2_t": "macOS Laptop" if not zh else "macOS 笔记本",
        "dev2_s": "Desktop IDE + CLI · iCloud / Cloud" if not zh else "桌面端 IDE + CLI · 本地盘 / 云端",
        "dev3_t": "Headless Linux / GPU" if not zh else "无头 Linux / GPU 服务器",
        "dev3_s": "CLI + Standalone Web · Auto-Follow" if not zh else "CLI + 独立网页 · 支持自动跟随迁移",
        "shard_note": "machines/<machine_id>/blobs/*.enc",
        "enc_title": "End-to-End Encrypted Payloads (Cloud Sees Ciphertext Only)" if not zh else "端到端加密上传内容（云端仅见密文）",
        "enc_algo": "scrypt KDF  ·  Per-Blob HKDF-SHA256  ·  AES-256-GCM + AAD",
        "enc_items": [
            ("Account Catalog & Merge Tombstones", "Shared names, tiers, emails & canonical IDs")
            if not zh
            else ("共享账号目录与合并墓碑", "统一名称、等级、绑定邮箱与跨机确定性收敛"),
            ("7d / 5h Quota Anchors & Global Resets", "Merged across devices for accurate pool estimation")
            if not zh
            else ("7d / 5h 额度锚点与官方全局重置", "跨设备实时对齐，避免单机局部估算失真"),
            ("Anonymized Usage Rollups (1m / 1h)", "Aggregated token counts by model & quota pool only")
            if not zh
            else ("匿名化用量汇总（近期 1 分钟 / 历史 1 小时）", "仅含按模型与额度池聚合的 Token 计数"),
            ("Shared Cloud Remote Profiles (Optional Creds)", "Syncs remote list; E2EE creds opt-in (off by default)")
            if not zh
            else ("同步组共享云端清单（凭据默认关闭）", "备用云端多机同步，凭据仅按需 E2EE 传输"),
        ],
        "blk_title": "Strict Local Boundary — Never Leaves Device" if not zh else "严格本地边界 — 永不离开本机",
        "blk_tags": (
            ["Prompts & Replies", "Session Titles / IDs", "Workspace Paths", "Filenames / Code", "OAuth Credentials", "Local fs Paths & gh Auth"]
            if not zh
            else ["对话提示词与回复", "会话标题与 ID", "工作区路径", "文件名与代码", "OAuth 凭据文件", "本地网盘路径与 gh 授权"]
        ),
        "out1_t": "Cross-Device Quota & Flexible Scope" if not zh else "跨设备合并额度 + 自由视角切换",
        "out1_pts": [
            "Quota card always merges all active devices for 7d/5h calibration" if not zh else "额度预算卡始终聚合全端用量与锚点推算",
            "Analytics charts switch cleanly: Local / All / Single Device" if not zh else "分析图表支持「仅本机 / 全部设备 / 单设备」切换",
            "Stale (>2h) or forked peer auto-pauses calibration safely" if not zh else "对端滞后（>2h）或分叉时自动暂停校准防误算",
            "Atomic VACUUM INTO pre-import backup + anti-rollback guard" if not zh else "拉取前自动备份 SQLite，内置防回滚与分叉恢复",
        ],
        "out2_t": "3-Layer Key-Loss Fault Tolerance" if not zh else "零知识 3 层防呆密钥恢复",
        "out2_pts": [
            ("L1", "AGYRK-1 Recovery Key", "Crockford Base32 + 4B HMAC card")
            if not zh
            else ("L1", "紧急恢复密钥（AGYRK-1）", "Crockford Base32 + 4 字节校验"),
            ("L2", "Rotate Without Old Pass", "Any unlocked device rotates keyEpoch")
            if not zh
            else ("L2", "免旧口令轮换", "任意一台已解锁设备即可升级 keyEpoch"),
            ("L3", "Reset Cloud Group", "Rebuilds group & keeps 100% local DB")
            if not zh
            else ("L3", "保历史重置云端组", "重建同步组并保留 100% 本机历史"),
        ],
    }

    parts = [header_block(W, t["badge"], t["title"], t["sub"], lang)]

    # Column labels
    parts.append(f'<text x="48" y="172" fill="{C["blue"]}" font-size="13.5" font-weight="700">{esc(t["col1"])}</text>')
    parts.append(f'<text x="414" y="172" fill="{C["green"]}" font-size="13.5" font-weight="700">{esc(t["col2"])}</text>')
    parts.append(f'<text x="996" y="172" fill="{C["purple"]}" font-size="13.5" font-weight="700">{esc(t["col3"])}</text>')

    # Column 1: 3 Devices
    devs = [
        ("win", C["blue"], t["dev1_t"], t["dev1_s"], "m_62d6e7b9..."),
        ("mac", C["purple"], t["dev2_t"], t["dev2_s"], "m_5e5f9674..."),
        ("linux", C["green"], t["dev3_t"], t["dev3_s"], "m_51e6c837..."),
    ]
    for idx, (ico, col, title, sub, mid) in enumerate(devs):
        dy = 192 + idx * 172
        parts.append(card(48, dy, 316, 148, accent=col))
        parts.append(f'<rect x="68" y="{dy+22}" width="38" height="38" rx="10" fill="{C["field"]}" stroke="{C["border"]}"/>')
        parts.append(brand_icon(ico, 87, dy + 41, 20))
        parts.append(f'<text x="118" y="{dy+38}" fill="{C["fg"]}" font-size="16" font-weight="700">{esc(title)}</text>')
        parts.append(f'<text x="118" y="{dy+58}" fill="{C["muted"]}" font-size="11.8">{esc(sub)}</text>')
        parts.append(pill(68, dy + 80, 128, 24, mid, C["fg2"], C["field"], C["border"], lang, 10.5, mono=True))
        parts.append(pill(204, dy + 80, 140, 24, "SQLite Read-Only" if not zh else "只读本地 SQLite", C["amber"], C["amber_bg"], C["amber_bd"], lang, 10.5))
        parts.append(f'<text x="68" y="{dy+128}" fill="{C["faint"]}" font-size="11" font-family="{FONT_MONO}">push/pull ≤512 KiB chunks</text>')

        # Dashed connector to Center Encryption card
        cy = dy + 74
        parts.append(f'<path d="M 364 {cy} C 390 {cy}, 388 {min(410, max(260, cy))}, 412 {min(410, max(260, cy))}" fill="none" stroke="{col}" stroke-width="1.8" stroke-dasharray="5,4" marker-end="url(#arrBlue)"/>')
        parts.append(f'<circle cx="364" cy="{cy}" r="3.5" fill="{col}"/>')

    # Bottom shard note under Col 1
    parts.append(f'<rect x="48" y="714" width="316" height="58" rx="10" fill="{C["card_alt"]}" stroke="{C["border"]}" stroke-dasharray="4,3"/>')
    parts.append(f'<text x="206" y="739" text-anchor="middle" fill="{C["fg2"]}" font-size="11.5" font-weight="600">{"Zero-Conflict Writer Isolation" if not zh else "无冲突单写者隔离"}</text>')
    parts.append(f'<text x="206" y="759" text-anchor="middle" fill="{C["muted"]}" font-size="10.5" font-family="{FONT_MONO}">{esc(t["shard_note"])}</text>')

    # Column 2 Top: E2EE Allowed Card
    parts.append(card(414, 192, 532, 376, accent=C["green"]))
    parts.append(f'<text x="436" y="224" fill="{C["fg"]}" font-size="16.5" font-weight="700">{esc(t["enc_title"])}</text>')
    parts.append(pill(436, 238, 488, 28, t["enc_algo"], C["green"], C["green_bg"], C["green_bd"], lang, 11.5, mono=True))

    for i, (it_t, it_s) in enumerate(t["enc_items"]):
        iy = 282 + i * 68
        parts.append(f'<rect x="436" y="{iy}" width="488" height="56" rx="9" fill="{C["card_alt"]}" stroke="{C["line"]}"/>')
        parts.append(f'<circle cx="456" cy="{iy+28}" r="9" fill="{C["green_bg"]}" stroke="{C["green"]}" stroke-width="1.4"/>')
        parts.append(f'<path d="M 452 {iy+28} L 455 {iy+31} L 460.5 {iy+24.5}" fill="none" stroke="{C["green"]}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>')
        parts.append(f'<text x="476" y="{iy+24}" fill="{C["fg"]}" font-size="13.5" font-weight="600">{esc(it_t)}</text>')
        parts.append(f'<text x="476" y="{iy+44}" fill="{C["muted"]}" font-size="11.5">{esc(it_s)}</text>')

    # Column 2 Bottom: Strict Local Boundary (Blocked)
    parts.append(card(414, 588, 532, 184, accent=C["red"], fill="#231c21", border=C["red_bd"]))
    parts.append(f'<circle cx="446" cy="614" r="9" fill="{C["red_bg"]}" stroke="{C["red"]}" stroke-width="1.4"/>')
    parts.append(f'<path d="M 442.5 610.5 L 449.5 617.5 M 449.5 610.5 L 442.5 617.5" stroke="{C["red"]}" stroke-width="1.7" stroke-linecap="round"/>')
    parts.append(f'<text x="464" y="620" fill="{C["red"]}" font-size="15.5" font-weight="700">{esc(t["blk_title"])}</text>')
    for i, tag in enumerate(t["blk_tags"]):
        col_i = i % 3
        row_i = i // 3
        tx = 436 + col_i * 165
        ty = 640 + row_i * 44
        parts.append(pill(tx, ty, 154, 32, tag, "#f3b0b0", C["red_bg"], C["red_bd"], lang, 11.5))
    parts.append(f'<text x="436" y="752" fill="{C["muted"]}" font-size="11">{"Offline .agylens bundles &amp; SSH bootstrap also strictly strip cloud configs &amp; secrets." if not zh else "离线 .agylens 备份与 SSH 引导同样在结构上彻底剥离云端配置与凭据。"}</text>')

    # Connectors Col 2 -> Col 3
    parts.append(f'<path d="M 946 310 C 972 310, 970 310, 994 310" fill="none" stroke="{C["green"]}" stroke-width="2" stroke-dasharray="5,4" marker-end="url(#arrGreen)"/>')
    parts.append(f'<circle cx="946" cy="310" r="3.5" fill="{C["green"]}"/>')
    parts.append(f'<path d="M 946 490 C 972 490, 970 600, 994 600" fill="none" stroke="{C["purple"]}" stroke-width="2" stroke-dasharray="5,4" marker-end="url(#arrPurple)"/>')
    parts.append(f'<circle cx="946" cy="490" r="3.5" fill="{C["purple"]}"/>')

    # Column 3 Top: Cross-Device Quota & Scope
    parts.append(card(996, 192, 396, 276, accent=C["blue"]))
    parts.append(f'<text x="1018" y="224" fill="{C["fg"]}" font-size="16" font-weight="700">{esc(t["out1_t"])}</text>')
    # Mini scope pills bar
    parts.append(pill(1018, 240, 108, 26, "Local Only" if not zh else "仅本机", C["fg2"], C["field"], C["border"], lang, 11))
    parts.append(pill(1134, 240, 126, 26, "All Devices (3)" if not zh else "全部设备 (3)", C["blue"], C["blue_bg"], C["blue_bd"], lang, 11))
    parts.append(pill(1268, 240, 102, 26, "Single Peer" if not zh else "单台设备", C["fg2"], C["field"], C["border"], lang, 11))
    for i, pt in enumerate(t["out1_pts"]):
        py = 294 + i * 42
        parts.append(f'<circle cx="1024" cy="{py-4}" r="3.2" fill="{C["blue"]}"/>')
        parts.append(f'<text x="1038" y="{py}" fill="{C["fg2"]}" font-size="12.2">{esc(pt)}</text>')

    # Column 3 Bottom: 3-Layer Key Recovery
    parts.append(card(996, 488, 396, 284, accent=C["purple"]))
    parts.append(f'<text x="1018" y="520" fill="{C["fg"]}" font-size="16" font-weight="700">{esc(t["out2_t"])}</text>')
    for i, (lv, lt, ls) in enumerate(t["out2_pts"]):
        ly = 538 + i * 74
        parts.append(f'<rect x="1018" y="{ly}" width="352" height="60" rx="9" fill="{C["card_alt"]}" stroke="{C["line"]}"/>')
        parts.append(pill(1030, ly + 17, 36, 26, lv, C["purple"], C["purple_bg"], C["purple_bd"], lang, 11, mono=True))
        parts.append(f'<text x="1078" y="{ly+26}" fill="{C["fg"]}" font-size="13" font-weight="600">{esc(lt)}</text>')
        parts.append(f'<text x="1078" y="{ly+46}" fill="{C["muted"]}" font-size="11.2">{esc(ls)}</text>')

    return svg_wrap(W, H, "\n".join(parts), lang)


# =====================================================================
# Diagram 2: BYOS Full Cloud & Local Backend Ecosystem
# =====================================================================
def render_providers(lang: str) -> str:
    W, H = 1440, 840
    zh = lang == "zh"

    badge = "BRING YOUR OWN STORAGE (BYOS)" if not zh else "自带存储 · 零中心服务器（BYOS）"
    title = "Supported Cloud, Drive & Self-Hosted Sync Backends" if not zh else "全栈云端、本地网盘与自建同步后端生态"
    sub = (
        "No vendor lock-in or hosted fees — connect your own storage with built-in presets, step-by-step guides & 1-click Copy for Agent."
        if not zh
        else "不建中心服务器、不收订阅费 —— 使用你自带的任意存储，内置快速预设、分步图文教程与一键复制给 Agent 辅助配置。"
    )

    parts = [header_block(W, badge, title, sub, lang)]

    def provider_chip(x: int, y: int, w: int, h: int, ico: str, name: str, tag: str, highlight: str | None = None) -> str:
        bd = highlight or C["border"]
        bg = C["card_alt"]
        out = [
            f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="9" fill="{bg}" stroke="{bd}" stroke-width="{1.4 if highlight else 1}"/>',
            f'<rect x="{x+10}" y="{y+11}" width="32" height="32" rx="8" fill="{C["field"]}" stroke="{C["line"]}"/>',
            brand_icon(ico, x + 26, y + 27, 18),
            f'<text x="{x+52}" y="{y+24}" fill="{C["fg"]}" font-size="13.5" font-weight="700">{esc(name)}</text>',
            f'<text x="{x+52}" y="{y+43}" fill="{highlight or C["muted"]}" font-size="11">{esc(tag)}</text>',
        ]
        return "\n".join(out)

    # Row 1: 2 Wide Primary Cloud Categories (S3 + WebDAV)
    # Card 1: Object Storage (S3)
    parts.append(card(48, 162, 656, 266, accent=C["blue"]))
    parts.append(pill(70, 182, 54, 22, "S3", C["blue"], C["blue_bg"], C["blue_bd"], lang, 11, mono=True))
    parts.append(f'<text x="134" y="198" fill="{C["fg"]}" font-size="17" font-weight="700">{"Object Storage (S3-Compatible)" if not zh else "对象存储（S3 兼容协议）"}</text>')
    parts.append(f'<text x="70" y="223" fill="{C["muted"]}" font-size="12">{"Native conditional locks · 6x parallel transfers · Zero commit history bloat" if not zh else "原生 If-Match 条件锁 · 6 路并发传输 · 零脏 commit · 跨三端最稳主力"}</text>')
    parts.append(provider_chip(70, 242, 300, 56, "r2", "Cloudflare R2", "Top Pick · 10 GB Free · 1.7–4.6s" if not zh else "主力推荐 · 10GB 免费 · 三端最快", C["blue"]))
    parts.append(provider_chip(384, 242, 298, 56, "aws", "AWS S3", "Standard SigV4 · Any Region" if not zh else "标准 SigV4 · 全区域兼容"))
    parts.append(provider_chip(70, 312, 300, 56, "b2", "Backblaze B2", "S3-Compatible · 10 GB Free" if not zh else "S3 兼容接口 · 10GB 免费"))
    parts.append(provider_chip(384, 312, 298, 56, "minio", "MinIO / Generic S3" if not zh else "MinIO / 通用 S3", "Self-Hosted S3 · Path-Style" if not zh else "自建对象存储 · 兼容路径风格"))
    parts.append(f'<text x="70" y="405" fill="{C["blue"]}" font-size="11.5">{esc("Shareable across sync group (E2EE creds opt-in)  ·  Guide: docs/sync/cloudflare-r2.md" if not zh else "支持组内共享配置（凭据按需加密同步） · 独立教程：docs/sync/cloudflare-r2.md")}</text>')

    # Card 2: WebDAV
    parts.append(card(736, 162, 656, 266, accent=C["green"]))
    parts.append(pill(758, 182, 76, 22, "WEBDAV", C["green"], C["green_bg"], C["green_bd"], lang, 11, mono=True))
    parts.append(f'<text x="844" y="198" fill="{C["fg"]}" font-size="17" font-weight="700">{"WebDAV Cloud Drives" if not zh else "WebDAV 网盘（免装客户端）"}</text>')
    parts.append(f'<text x="758" y="223" fill="{C["muted"]}" font-size="12">{esc("App-password auth · Directory cache & rate-limit backoff · Headless-friendly" if not zh else "仅需应用专用密码 · 无需桌面客户端 · 目录缓存防限流 · 无头 Linux 友好")}</text>')
    parts.append(provider_chip(758, 242, 300, 56, "jianguoyun", "Jianguoyun (Nutstore)" if not zh else "坚果云 WebDAV", "Fast Direct CN (0.19s) · Best Backup" if not zh else "国内免代理 0.19s · 极速备用", C["green"]))
    parts.append(provider_chip(1072, 242, 298, 56, "infinicloud", "InfiniCLOUD", "20 GB+ Free · Japan Region" if not zh else "20GB+ 免费空间 · 日本节点"))
    parts.append(provider_chip(758, 312, 612, 56, "nextcloud", "Nextcloud / Alist / Generic WebDAV" if not zh else "Nextcloud / Alist / 通用 WebDAV", "Personal NAS or any standard RFC 4918 HTTPS WebDAV endpoint" if not zh else "兼容个人 NAS 及任意标准 HTTPS WebDAV 服务"))
    parts.append(f'<text x="758" y="405" fill="{C["green"]}" font-size="11.5">{esc("Shareable across sync group  ·  Guide: docs/sync/webdav.md" if not zh else "支持组内共享配置 · 独立教程：docs/sync/webdav.md")}</text>')

    # Row 2: 3 Equal Cards (FS + GitHub + Self-Hosted/Cloudless)
    # Card 3: Local Sync Folders (FS)
    parts.append(card(48, 456, 428, 276, accent=C["amber"]))
    parts.append(pill(70, 476, 44, 22, "FS", C["amber"], C["amber_bg"], C["amber_bd"], lang, 11, mono=True))
    parts.append(f'<text x="124" y="492" fill="{C["fg"]}" font-size="16" font-weight="700">{"Local Sync Folders" if not zh else "本地同步盘目录"}</text>')
    parts.append(f'<text x="70" y="516" fill="{C["muted"]}" font-size="11.5">{"Auto-detected paths · Zero cloud API keys" if not zh else "自动探测本机路径 · 零云端密钥 · 仅桌面端"}</text>')
    parts.append(provider_chip(70, 534, 186, 56, "gdrive", "Google Drive", "Win / macOS"))
    parts.append(provider_chip(268, 534, 186, 56, "onedrive", "OneDrive", "Win / macOS"))
    parts.append(provider_chip(70, 602, 186, 56, "icloud", "iCloud Drive", "macOS / Apple"))
    parts.append(provider_chip(268, 602, 186, 56, "dropbox", "Dropbox", "Custom Folder" if not zh else "及自定义目录"))
    parts.append(f'<text x="70" y="706" fill="{C["amber"]}" font-size="11">{"Immutable gen files prevent conflict copies · Path stays local" if not zh else "不可变分片防网盘冲突副本 · 路径仅本机不跨机分发"}</text>')

    # Card 4: GitHub Private Repo
    parts.append(card(506, 456, 428, 276, accent=C["purple"]))
    parts.append(pill(528, 476, 74, 22, "GITHUB", C["purple"], C["purple_bg"], C["purple_bd"], lang, 11, mono=True))
    parts.append(f'<text x="612" y="492" fill="{C["fg"]}" font-size="16" font-weight="700">{"GitHub Private Repo" if not zh else "GitHub 私有仓库"}</text>')
    parts.append(f'<text x="528" y="516" fill="{C["muted"]}" font-size="11.5">{"Git Data API atomic putBatch · Ref locking" if not zh else "Git Data API 单次原子提交 · 分支乐观锁"}</text>')
    parts.append(provider_chip(528, 534, 384, 56, "github", "gh CLI Mode (Zero-PAT)" if not zh else "本机 gh CLI 模式（免填 PAT）", "Reuses local gh login · 1-click private repo creation" if not zh else "复用本机 gh 登录态 · 支持一键新建私有仓库", C["purple"]))
    parts.append(provider_chip(528, 602, 384, 56, "github", "Fine-Grained PAT Mode" if not zh else "细粒度 PAT 令牌模式", "Repo-scoped token · Works on headless servers" if not zh else "单仓库最小权限令牌 · 跨平台通用"))
    parts.append(f'<text x="528" y="706" fill="{C["purple"]}" font-size="11">{"Repo template shared · Best for low-frequency / Git audit" if not zh else "仓库模板组内共享 · 适合低频归档与 Git 审计"}</text>')

    # Card 5: Self-Hosted HTTP & Cloudless
    parts.append(card(964, 456, 428, 276, accent=C["cyan"]))
    parts.append(pill(986, 476, 86, 22, "HTTP / SSH", C["cyan"], C["cyan_bg"], C["cyan_bd"], lang, 11, mono=True))
    parts.append(f'<text x="1082" y="492" fill="{C["fg"]}" font-size="16" font-weight="700">{esc("Self-Hosted & Cloudless" if not zh else "自建 HTTP 与无云端")}</text>')
    parts.append(f'<text x="986" y="516" fill="{C["muted"]}" font-size="11.5">{"100% data sovereignty · LAN / Tailscale / Offline" if not zh else "完全数据主权 · 内网 / Tailscale / 纯离线可用"}</text>')
    parts.append(provider_chip(986, 534, 384, 56, "hub", "Built-in agy-lens sync-hub & CF Worker" if not zh else "内置 agy-lens sync-hub / CF Worker", "Zero-dep HTTP server · Conditional locks · <50ms LAN" if not zh else "零依赖内置服务 · 完整条件锁 · 局域网 <50ms", C["cyan"]))
    parts.append(provider_chip(986, 602, 384, 56, "ssh", "SSH Direct Pull & .agylens Bundles" if not zh else "SSH 零云端直拉 & .agylens 离线包", "No storage account needed · Anti-rollback verified" if not zh else "无需任何云端账号 · 防回滚与幂等导入校验"))
    parts.append(f'<text x="986" y="706" fill="{C["cyan"]}" font-size="11">{esc("Guide: docs/sync/self-hosted.md  ·  Strict HTTPS & SSRF guard" if not zh else "教程：docs/sync/self-hosted.md · 严格 HTTPS 防 SSRF")}</text>')

    # Bottom footer callout strip
    parts.append(f'<rect x="48" y="756" width="1344" height="52" rx="10" fill="{C["card_alt"]}" stroke="{C["blue_bd"]}"/>')
    foot = (
        "Every backend includes:  Built-in Provider Presets  ·  In-Panel Step-by-Step Guide  ·  1-Click Copy for Agent  ·  Full agy-lens sync CLI"
        if not zh
        else "所有后端均提供：  内置服务商快速预设  ·  面板内分步配置教程  ·  一键复制给 Agent 辅助配置  ·  全功能 agy-lens sync CLI"
    )
    parts.append(f'<text x="720" y="787" text-anchor="middle" fill="{C["fg"]}" font-size="13.5" font-weight="600">{esc(foot)}</text>')

    return svg_wrap(W, H, "\n".join(parts), lang)


# =====================================================================
# Diagram 3: Multi-Device Onboarding, Migration & Transfer Workflows
# =====================================================================
def render_workflows(lang: str) -> str:
    W, H = 1440, 840
    zh = lang == "zh"

    badge = "SYNC & ONBOARDING WORKFLOWS" if not zh else "多端接入与流转工作流"
    title = "Four Ways to Connect, Migrate & Transfer Across Machines" if not zh else "四种跨设备同步、迁移与冷启动方式对比"
    sub = (
        "Combine live cloud sync with 10-second pairing, headless SSH bootstrap, or offline encrypted backups — all sharing the same CRDT merge core."
        if not zh
        else "覆盖日常云端双向同步、10 秒新机配对、无云端 SSH 直拉与离线加密备份，底层共享同一套防回滚 CRDT 合并引擎。"
    )

    parts = [header_block(W, badge, title, sub, lang)]

    cards_data = [
        (
            48, 166, C["blue"], "01",
            "Live Cloud Sync & Multi-Remote Migration" if not zh else "云端常态同步与多远端迁移",
            "Daily multi-device sync · R2 / WebDAV / FS / GitHub / Hub" if not zh else "日常多机自动同步 · 预存多云端随时切换搬家",
            [
                ("Pre-save multiple remotes", "Store R2 + Jianguoyun + GDrive; switch anytime")
                if not zh
                else ("预存多个远端配置", "可同时保存 R2 + 坚果云 + 本地盘，仅激活其一"),
                ("Migrate Here (Default)", "Pulls old peers → preserves group/key → pushes new → signs migration notice")
                if not zh
                else ("迁移至此（默认主操作）", "先拉旧端 → 保留组与密钥推至新端 → 发签名迁移通知"),
                ("Dual Banner or Auto-Follow", "Peers show Main + Settings banner for 1-click HMAC follow (or opt-in Auto-Follow)")
                if not zh
                else ("双位置横幅 / 可选自动跟随", "对端在主页面与设置同步弹窗一键校验跟随，或开自动跟随"),
                ("Standalone Split", "Switch only this machine into an independent group without moving peers")
                if not zh
                else ("独立启用（按需拆组）", "仅切本机并初始化独立同步组，其余机器留在旧远端"),
            ],
            "Best for: Daily 24/7 Win + Mac + Linux sync" if not zh else "适用：Win + Mac + Linux 日常全天候同步",
        ),
        (
            736, 166, C["green"], "02",
            "10-Second New Device Pairing" if not zh else "新设备 10 秒加密配对接入",
            "Zero manual URL / key typing · 15-min expiry" if not zh else "免手填远端地址与长口令 · 15 分钟自动过期",
            [
                ("Export on Existing Device", "Generates encrypted .agylens-profile + 6-word pairing code")
                if not zh
                else ("老设备生成配对文件", "导出限时加密 .agylens-profile 与 6 词配对码"),
                ("Transfer Out-of-Band", "Send file & share 6-word code separately; auto-expires in 15 min")
                if not zh
                else ("分渠道发给新设备", "配对文件与 6 词码分开发送，15 分钟后自动作废"),
                ("Dual File / Path Picker", "Choose file via OS dialog OR paste local path directly + Enter")
                if not zh
                else ("选择文件或直贴路径", "支持系统文件弹窗，也支持直接粘贴本机路径回车读取"),
                ("Preview & Approve", "Inspect target destination before joining; syncs accounts & shared remotes")
                if not zh
                else ("预览核对后一键入组", "确认目标地址后自动同步全部账号目录与云端配置"),
            ],
            "Best for: Bringing a new laptop or GPU server online fast" if not zh else "适用：新电脑或新 GPU 节点快速冷启动接入",
        ),
        (
            48, 504, C["purple"], "03",
            "SSH Direct Cold Pull (Zero Cloud)" if not zh else "SSH 零云端一键拉取",
            "Pull directly from remote Linux / macOS over SSH" if not zh else "无需任何云端存储 · 直接通过 SSH 拉取远端快照",
            [
                ("Enter ~/.ssh/config Alias", "Works with existing SSH keys & host aliases (e.g. k8s-gpu, mac-local)")
                if not zh
                else ("填写 ~/.ssh/config 主机别名", "直接复用本机 SSH 密钥（如 k8s-gpu、mac-local）"),
                ("Dry-Run Preview First", "Inspect remote accounts, turns & date range before touching local DB")
                if not zh
                else ("先预览合并差异", "写入本机前先预览远端账号与用量差异"),
                ("One-Click Merge", "Streams sanitized snapshot; strictly never touches cloud creds or prompts")
                if not zh
                else ("一键流式拉取合并", "仅传输脱敏汇总，绝不触碰提示词或云端凭据"),
            ],
            "Best for: Pulling GPU server history without any cloud setup" if not zh else "适用：无云盘环境下直接汇总远程 GPU 服务器数据",
        ),
        (
            736, 504, C["amber"], "04",
            "Offline Encrypted Backup & Import" if not zh else "离线加密包导出与导入",
            ".agylens (AES-256-GCM) or .json · Air-gapped & idempotent" if not zh else ".agylens 加密包 / .json 明文 · 离线迁移与归档",
            [
                ("1-Click Passphrase Generator", "Auto-generates 16-char one-time encryption key with copy button")
                if not zh
                else ("一键生成 16 位单次加密口令", "支持自动生成与复制，仅对本次导出文件生效"),
                ("Cross-OS Save As & Reveal", "Native dialogs on Win/Mac · Inline path save & Copy Content on headless Linux")
                if not zh
                else ("全平台保存体验", "Win/Mac 原生弹窗与定位目录；无头 Linux 支持路径另存与复制内容"),
                ("Safe Idempotent Import", "Dual file/path picker · Anti-rollback guard · Self-import cleanly skipped")
                if not zh
                else ("安全幂等导入", "防旧包回滚、不覆盖权威云端记录、本机自导自动跳过"),
            ],
            "Best for: Manual archive, air-gapped handoff & pre-reset backup" if not zh else "适用：长期归档、断网迁移与操作前手动备份",
        ),
    ]

    for x, y, col, num, title_c, sub_c, steps, foot_c in cards_data:
        h_card = 314 if y == 166 else 292
        parts.append(card(x, y, 656, h_card, accent=col))
        bg_k = {C["blue"]: C["blue_bg"], C["green"]: C["green_bg"], C["purple"]: C["purple_bg"], C["amber"]: C["amber_bg"]}[col]
        bd_k = {C["blue"]: C["blue_bd"], C["green"]: C["green_bd"], C["purple"]: C["purple_bd"], C["amber"]: C["amber_bd"]}[col]
        parts.append(pill(x + 22, y + 20, 38, 24, num, col, bg_k, bd_k, lang, 11.5, mono=True))
        parts.append(f'<text x="{x+70}" y="{y+38}" fill="{C["fg"]}" font-size="16.5" font-weight="700">{esc(title_c)}</text>')
        parts.append(f'<text x="{x+22}" y="{y+62}" fill="{C["muted"]}" font-size="11.8">{esc(sub_c)}</text>')

        step_h = 46 if len(steps) == 4 else 54
        for idx, (st_t, st_s) in enumerate(steps):
            sy = y + 78 + idx * (step_h + 6)
            parts.append(f'<rect x="{x+22}" y="{sy}" width="612" height="{step_h}" rx="8" fill="{C["card_alt"]}" stroke="{C["line"]}"/>')
            parts.append(f'<circle cx="{x+40}" cy="{sy + step_h/2}" r="4" fill="{col}"/>')
            parts.append(f'<text x="{x+54}" y="{sy + (20 if step_h==46 else 22)}" fill="{C["fg"]}" font-size="12.8" font-weight="600">{esc(st_t)}</text>')
            parts.append(f'<text x="{x+54}" y="{sy + (37 if step_h==46 else 41)}" fill="{C["muted"]}" font-size="11.2">{esc(st_s)}</text>')

        parts.append(f'<text x="{x+22}" y="{y + h_card - 12}" fill="{col}" font-size="11.2" font-weight="600">{esc(foot_c)}</text>')

    return svg_wrap(W, H, "\n".join(parts), lang)


def main() -> None:
    OUT_EN.mkdir(parents=True, exist_ok=True)
    OUT_ZH.mkdir(parents=True, exist_ok=True)
    jobs = [
        ("sync-architecture.png", render_architecture),
        ("sync-providers.png", render_providers),
        ("sync-workflows.png", render_workflows),
    ]
    for fname, fn in jobs:
        for lang, out_dir in [("en", OUT_EN), ("zh", OUT_ZH)]:
            svg_str = fn(lang)
            out_path = out_dir / fname
            cairosvg.svg2png(bytestring=svg_str.encode("utf-8"), write_to=str(out_path), scale=2.0)
            print(f"rendered {out_path} ({out_path.stat().st_size // 1024} KiB)")


if __name__ == "__main__":
    main()
