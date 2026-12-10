#!/usr/bin/env python3
"""
High-craft 2x Retina diagram & refreshed settings-drawer generator for AGY Lens v1.17.0.
Uses the exact dark theme palette and design language from scripts/render_sync_diagrams.py.

Outputs 4 PNGs (English + Simplified Chinese):
  - assets/screenshots/quota-watcher-safety.png
  - assets/screenshots/zh-CN/quota-watcher-safety.png
  - assets/screenshots/settings-drawer.png
  - assets/screenshots/zh-CN/settings-drawer.png
"""

from __future__ import annotations

import html
from pathlib import Path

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
    <marker id="arrCyan" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="{C['cyan']}"/>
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
    bw = max(210, int(len(badge) * (13 if lang == "zh" else 8.4)) + 30)
    return f"""
    <g>
      {pill(48, 34, bw, 24, badge, C['blue'], C['blue_bg'], C['blue_bd'], lang, 11, mono=(lang == 'en'))}
      <text x="48" y="92" fill="{C['fg']}" font-size="28" font-weight="700">{esc(title)}</text>
      <text x="48" y="120" fill="{C['muted']}" font-size="14.5">{esc(subtitle)}</text>
      <line x1="48" y1="138" x2="{w-48}" y2="138" stroke="{C['line']}" stroke-width="1"/>
    </g>
    """


def icon_vec(kind: str, cx: float, cy: float, s: float = 16) -> str:
    x0, y0 = cx - s / 2, cy - s / 2
    if kind == "desktop":
        return (
            f'<g fill="none" stroke="{C["blue"]}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">'
            f'<rect x="{x0+0.5}" y="{y0+1.5}" width="{s-1}" height="{s-5.5}" rx="2"/>'
            f'<line x1="{cx-3.5}" y1="{y0+s-1}" x2="{cx+3.5}" y2="{y0+s-1}"/>'
            f'<line x1="{cx}" y1="{y0+s-4}" x2="{cx}" y2="{y0+s-1}"/>'
            f'</g>'
        )
    if kind == "linux":
        return (
            f'<g fill="none" stroke="{C["green"]}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">'
            f'<rect x="{x0+0.5}" y="{y0+1.5}" width="{s-1}" height="{s-3}" rx="2.5"/>'
            f'<path d="M {x0+4} {cy-2} L {x0+7.5} {cy+0.5} L {x0+4} {cy+3}"/>'
            f'<line x1="{x0+9.5}" y1="{cy+3}" x2="{x0+13}" y2="{cy+3}"/>'
            f'</g>'
        )
    if kind == "bridge":
        return (
            f'<g fill="none" stroke="{C["cyan"]}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">'
            f'<path d="M {x0+2} {cy} L {x0+s-2} {cy}"/>'
            f'<path d="M {x0+s-5.5} {cy-3.5} L {x0+s-2} {cy} L {x0+s-5.5} {cy+3.5}"/>'
            f'<circle cx="{x0+3}" cy="{cy}" r="2" fill="{C["cyan"]}" stroke="none"/>'
            f'</g>'
        )
    if kind == "shield":
        return (
            f'<g transform="translate({cx},{cy})" fill="none" stroke="{C["green"]}" stroke-width="1.6" stroke-linejoin="round">'
            f'<path d="M 0 -7.5 L 6.5 -4.5 L 6.5 1 C 6.5 4.8 3.5 7 0 8 C -3.5 7 -6.5 4.8 -6.5 1 L -6.5 -4.5 Z"/>'
            f'<path d="M -2.8 0.2 L -0.6 2.5 L 3.4 -1.8" stroke-linecap="round"/>'
            f'</g>'
        )
    return f'<circle cx="{cx}" cy="{cy}" r="5" fill="{C["blue"]}"/>'


# =====================================================================
# Diagram 1: Metadata-Only Switch Watcher & Safety Architecture (v1.17.0)
# =====================================================================
def render_quota_watcher_safety(lang: str) -> str:
    W, H = 1440, 840
    zh = lang == "zh"

    t = {
        "badge": "ZERO-CREDENTIAL SAFETY ARCHITECTURE" if not zh else "零凭证安全架构与切号闭环",
        "title": "Metadata-Only Switch Watcher, Official CLI Flow & Safety Firewall"
        if not zh
        else "纯元数据切号监听、官方 CLI 采集与安全边界全景",
        "sub": "Detects account switches via file metadata only — invokes official agy CLI with zero credential reads, zero private RPCs, and 1-click undo."
        if not zh
        else "仅凭非敏感文件元数据感知登录与换号，防抖后仅调用官方 agy CLI；零凭证读取、零私有接口，切号全程支持一键无损撤销。",
        "col1": "1. Metadata-Only Event Watchers (Opt-In)" if not zh else "1. 三端纯元数据监听（默认关闭、按需开启）",
        "col2": "2. Official CLI Acquisition & Hard Firewall" if not zh else "2. 官方零凭证采集通道与严格红线",
        "col3": "3. Tiered Switch Engine & Cross-Device Parity" if not zh else "3. 三步智能切号与跨端额度闭环",
        "w1_t": "macOS & Windows Desktop" if not zh else "macOS / Windows 桌面端",
        "w1_s": "Watches user-scope mtime/size only" if not zh else "监听统一认证作用域元数据（仅 stat 时间戳）",
        "w1_tag": "Auto Sync CLI + App" if not zh else "默认联动切 CLI + 桌面",
        "w1_note": "Shared OS auth layer · zero Keychain/DPAPI reads" if not zh else "两端共享原生认证 · 零 Keychain / DPAPI 读取",
        "w2_t": "Headless Linux / SSH Server" if not zh else "无头 Linux / SSH 服务器",
        "w2_s": "Watches CLI metadata & passive bridge file" if not zh else "监听 CLI 变更时间戳与只读 cli_identity.json",
        "w2_tag": "Prompt Desktop Sync" if not zh else "切 CLI + 顶栏提醒桌面",
        "w2_note": "Independent CLI auth · 1-click Sync Desktop bar" if not zh else "CLI 独立认证 · 顶栏可一键同步切换桌面端",
        "w3_t": "Optional External Snapshot" if not zh else "可选外部伴随工具只读桥接",
        "w3_s": "Strictly read-only external_quota.json" if not zh else "严格只读 external_quota.json 外部快照",
        "w3_tag": "Allowlist · ≤32 KiB" if not zh else "字段白名单 · ≤32 KiB",
        "w3_note": "O_NOFOLLOW · rejects all token/cookie keys" if not zh else "拒绝软链接与全部凭据键 · 本体零耦合",
        "guard_t": "Anti-Storm & Noise Guards" if not zh else "防风暴与噪点自保护机制",
        "guard_s": "Self-trigger suppression · 3–5s debounce · Auto circuit-breaker"
        if not zh
        else "屏蔽面板自触发 · 3–5s 防抖 · 噪点源自动熔断",
        "cli_title": "Official CLI Runtime Only (Zero Token Cost)" if not zh else "仅调用未修改的官方 CLI 运行时（0 模型消耗）",
        "cli_pill": "agy usage --json  ·  0 Model Tokens  ·  AGY_CLI_DISABLE_AUTO_UPDATE=true",
        "cli_items": [
            ("Primary Polling: agy usage --json", "30m cooldown · Gemini $3 / 3P $0.50 · ≥10m post-reset early align")
            if not zh
            else ("常规主源：agy usage --json", "默认 30m 冷却 · Gemini $3 / 3P $0.50 · 跨重置 ≥10m 提前对齐"),
            ("Cross-OS PTY statusLine Identity Probe", "Win ConPTY (Atomic JobObject) / Linux / macOS · 0 settings mutation")
            if not zh
            else ("全平台临时 PTY statusLine 探针", "Win 无窗 ConPTY（原子 JobObject）/ Linux / macOS · 不改配置"),
            ("Built-in PKCE S256 CLI Login Wizard", "Win / Mac / Linux · strict accounts.google.com · ephemeral code only")
            if not zh
            else ("三端内置官方 PKCE S256 登录向导", "校验 accounts.google.com · 一次性授权码仅内存透传绝不落盘"),
            ("Zero-Flash Windows & Explicit CLI Update", "Background probes suppress --bg-updater; manual ↑ button runs agy update")
            if not zh
            else ("Windows 彻底零黑框 + 手动更新 CLI", "后台探针禁自动更新消闪窗；设置页 ↑ 图标按需执行 agy update"),
        ],
        "blk_title": "Strict Zero-Credential Boundary — Never Touched" if not zh else "严格零凭证安全红线 — 绝不触碰",
        "blk_tags": (
            ["OAuth Refresh Tokens", "Keychain / DPAPI", "Private Google APIs", "LS / Hub Internal RPC", "CDP / app.asar Patch", "state.vscdb Auth Keys"]
            if not zh
            else ["OAuth 刷新令牌", "系统 Keychain / DPAPI", "Google 私有查额 API", "LS / Hub 内部 RPC", "CDP / app.asar 注入", "state.vscdb 认证字段"]
        ),
        "blk_note": "Strictly aligned with Google Antigravity ToS §6 — unmodified official runtime only."
        if not zh
        else "严格对齐 Google Antigravity 服务条款第 6 条：仅通过官方受支持接口调用未修改运行时。",
        "out1_t": "3-Step Smart Switch & Lossless Undo" if not zh else "三步智能切号状态机与无损撤销",
        "out1_pills": (
            ["S1 Email Exact", "S2 Dual-7d Match", "B/C Pending Queue"]
            if not zh
            else ["S1 邮箱精确匹配", "S2 双 7d 指纹", "B/C 待确认队列"]
        ),
        "out1_pts": [
            "Opt-in auto-switch on exact email or unique dual-7d"
            if not zh
            else "按需开启邮箱匹配 / 双 7d 唯一命中自动切号",
            "IDLE_UNCERTAIN blocks false alarms on global resets"
            if not zh
            else "IDLE_UNCERTAIN 哨兵免疫官方全局重置误报",
            "Top-bar toast: 1-click Undo · Adjust Time · Sync App"
            if not zh
            else "顶栏轻量条带：一键无损撤销 · 改时间 · 同步桌面端",
            "3-state Desktop sync policy: Auto / Prompt / Off"
            if not zh
            else "桌面端三态联动：自动同步 / 弹窗提醒 / 仅切 CLI",
        ],
        "out2_t": "Cross-Device Parity & Wake Catch-Up" if not zh else "跨设备额度真对齐与休眠补同步",
        "out2_pts": [
            ("P1", "True Cross-Device Parity", "Merges remote rollups & anchors (<0.05% diff)")
            if not zh
            else ("P1", "三端额度与校准真对齐", "全端汇总桶与锚点统一合并（实测偏差 <0.05%）"),
            ("P2", "Wall-Clock Wake Catch-Up", "Auto-syncs in 5–15s after power-off or OS sleep")
            if not zh
            else ("P2", "开机 / 休眠墙钟补拉", "长期离线或休眠唤醒后 5–15 秒自动补同步"),
            ("P3", "Capped Smooth Backoff", "30s -> 1m -> 2m ... capped at normal interval")
            if not zh
            else ("P3", "平滑封顶重试退避", "失败从 30s 起翻倍重试，封顶不超过正常周期"),
        ],
    }

    parts = [header_block(W, t["badge"], t["title"], t["sub"], lang)]

    # Column Headers
    parts.append(f'<text x="48" y="170" fill="{C["blue"]}" font-size="13.5" font-weight="700">{esc(t["col1"])}</text>')
    parts.append(f'<text x="415" y="170" fill="{C["green"]}" font-size="13.5" font-weight="700">{esc(t["col2"])}</text>')
    parts.append(f'<text x="995" y="170" fill="{C["purple"]}" font-size="13.5" font-weight="700">{esc(t["col3"])}</text>')

    # Column 1: 3 watcher source cards + guard bar
    sources = [
        (190, "desktop", C["blue"], C["blue_bg"], C["blue_bd"], t["w1_t"], t["w1_s"], t["w1_tag"], t["w1_note"]),
        (366, "linux", C["green"], C["green_bg"], C["green_bd"], t["w2_t"], t["w2_s"], t["w2_tag"], t["w2_note"]),
        (542, "bridge", C["cyan"], C["cyan_bg"], C["cyan_bd"], t["w3_t"], t["w3_s"], t["w3_tag"], t["w3_note"]),
    ]
    for sy, ikind, acc, pbg, pbd, title, sub, ptag, note in sources:
        parts.append(card(48, sy, 316, 152, accent=acc))
        parts.append(f'<rect x="66" y="{sy+18}" width="34" height="34" rx="8" fill="{C["field"]}" stroke="{C["border"]}"/>')
        parts.append(icon_vec(ikind, 83, sy + 35, 18))
        parts.append(f'<text x="112" y="{sy+33}" fill="{C["fg"]}" font-size="14.5" font-weight="700">{esc(title)}</text>')
        parts.append(f'<text x="112" y="{sy+52}" fill="{C["muted"]}" font-size="11.2">{esc(sub)}</text>')
        parts.append(pill(66, sy + 72, 168, 26, ptag, acc, pbg, pbd, lang, 10.8))
        parts.append(pill(242, sy + 72, 104, 26, "stat() only" if ikind != "bridge" else "Read-Only", C["amber"], C["amber_bg"], C["amber_bd"], lang, 10.5, mono=True))
        parts.append(f'<text x="66" y="{sy+128}" fill="{C["faint"]}" font-size="10.8">{esc(note)}</text>')

    # Anti-storm guard box
    parts.append(f'<rect x="48" y="716" width="316" height="72" rx="10" fill="{C["card_alt"]}" stroke="{C["border"]}" stroke-dasharray="4,4"/>')
    parts.append(f'<text x="206" y="742" text-anchor="middle" fill="{C["fg2"]}" font-size="12" font-weight="700">{esc(t["guard_t"])}</text>')
    parts.append(f'<text x="206" y="766" text-anchor="middle" fill="{C["muted"]}" font-size="10.8">{esc(t["guard_s"])}</text>')

    # Connectors Col 1 -> Col 2
    parts.append(f'<path d="M 364 266 C 390 266, 390 280, 412 280" fill="none" stroke="{C["blue"]}" stroke-width="2" stroke-dasharray="5,4" marker-end="url(#arrBlue)"/>')
    parts.append(f'<path d="M 364 442 C 390 442, 390 410, 412 410" fill="none" stroke="{C["green"]}" stroke-width="2" stroke-dasharray="5,4" marker-end="url(#arrGreen)"/>')
    parts.append(f'<path d="M 364 618 C 392 618, 392 522, 412 522" fill="none" stroke="{C["cyan"]}" stroke-width="2" stroke-dasharray="5,4" marker-end="url(#arrCyan)"/>')

    # Column 2 Top: Official CLI Acquisition Card
    parts.append(card(415, 190, 530, 382, accent=C["green"]))
    parts.append(f'<text x="438" y="224" fill="{C["fg"]}" font-size="16" font-weight="700">{esc(t["cli_title"])}</text>')
    parts.append(pill(438, 238, 484, 28, t["cli_pill"], C["green"], C["green_bg"], C["green_bd"], lang, 10.8, mono=True))

    iy = 282
    for ititle, isub in t["cli_items"]:
        parts.append(f'<rect x="438" y="{iy}" width="484" height="60" rx="9" fill="{C["card_alt"]}" stroke="{C["line"]}"/>')
        parts.append(f'<circle cx="460" cy="{iy+30}" r="10" fill="{C["green_bg"]}" stroke="{C["green"]}" stroke-width="1.3"/>')
        parts.append(f'<path d="M 455 {iy+30} L 459 {iy+34} L 466 {iy+26}" fill="none" stroke="{C["green"]}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>')
        parts.append(f'<text x="480" y="{iy+25}" fill="{C["fg"]}" font-size="13" font-weight="700">{esc(ititle)}</text>')
        parts.append(f'<text x="480" y="{iy+45}" fill="{C["muted"]}" font-size="11.2">{esc(isub)}</text>')
        iy += 70

    # Column 2 Bottom: Strict Zero-Credential Red Firewall
    parts.append(card(415, 594, 530, 194, accent=C["red"], fill="#23191e", border=C["red_bd"]))
    parts.append(f'<circle cx="445" cy="624" r="10" fill="{C["red_bg"]}" stroke="{C["red"]}" stroke-width="1.4"/>')
    parts.append(f'<path d="M 441 620 L 449 628 M 449 620 L 441 628" stroke="{C["red"]}" stroke-width="1.8" stroke-linecap="round"/>')
    parts.append(f'<text x="464" y="629" fill="{C["red"]}" font-size="14.5" font-weight="700">{esc(t["blk_title"])}</text>')

    for idx, tag in enumerate(t["blk_tags"]):
        col = idx % 3
        row = idx // 3
        tx = 438 + col * 164
        ty = 650 + row * 44
        parts.append(pill(tx, ty, 154, 32, tag, "#f4b4b4", C["red_bg"], C["red_bd"], lang, 11))

    parts.append(f'<text x="438" y="766" fill="{C["muted"]}" font-size="11">{esc(t["blk_note"])}</text>')

    # Connectors Col 2 -> Col 3
    parts.append(f'<path d="M 945 316 C 970 316, 970 316, 992 316" fill="none" stroke="{C["green"]}" stroke-width="2" stroke-dasharray="5,4" marker-end="url(#arrGreen)"/>')
    parts.append(f'<path d="M 945 486 C 972 486, 972 612, 992 612" fill="none" stroke="{C["purple"]}" stroke-width="2" stroke-dasharray="5,4" marker-end="url(#arrPurple)"/>')

    # Column 3 Top: 3-Step Switch State Machine & Lossless Undo
    parts.append(card(995, 190, 397, 290, accent=C["blue"]))
    parts.append(f'<text x="1018" y="224" fill="{C["fg"]}" font-size="15.5" font-weight="700">{esc(t["out1_t"])}</text>')
    parts.append(pill(1018, 240, 112, 26, t["out1_pills"][0], C["green"], C["green_bg"], C["green_bd"], lang, 10.6))
    parts.append(pill(1138, 240, 114, 26, t["out1_pills"][1], C["blue"], C["blue_bg"], C["blue_bd"], lang, 10.6))
    parts.append(pill(1260, 240, 112, 26, t["out1_pills"][2], C["amber"], C["amber_bg"], C["amber_bd"], lang, 10.6))

    py = 294
    for pt in t["out1_pts"]:
        parts.append(f'<circle cx="1024" cy="{py-4}" r="3.5" fill="{C["blue"]}"/>')
        parts.append(f'<text x="1038" y="{py}" fill="{C["fg2"]}" font-size="{"11.8" if zh else "11.3"}">{esc(pt)}</text>')
        py += 40

    # Column 3 Bottom: Cross-Device Quota Parity & Offline Wake Catch-Up
    parts.append(card(995, 502, 397, 286, accent=C["purple"]))
    parts.append(f'<text x="1018" y="536" fill="{C["fg"]}" font-size="{"15.5" if zh else "14.8"}" font-weight="700">{esc(t["out2_t"])}</text>')

    ry = 556
    for badge, rtitle, rsub in t["out2_pts"]:
        parts.append(f'<rect x="1018" y="{ry}" width="352" height="64" rx="9" fill="{C["card_alt"]}" stroke="{C["line"]}"/>')
        parts.append(pill(1030, ry + 18, 34, 26, badge, C["purple"], C["purple_bg"], C["purple_bd"], lang, 11, mono=True))
        parts.append(f'<text x="1076" y="{ry+27}" fill="{C["fg"]}" font-size="12.8" font-weight="700">{esc(rtitle)}</text>')
        parts.append(f'<text x="1076" y="{ry+47}" fill="{C["muted"]}" font-size="11">{esc(rsub)}</text>')
        ry += 74

    return svg_wrap(W, H, "\n".join(parts), lang)


# =====================================================================
# Diagram 2: Refreshed v1.17.0 Settings Drawer + Callout Annotations
# =====================================================================
def toggle_svg(x: int, y: int, on: bool) -> str:
    bg = C["blue"] if on else "#343947"
    kx = x + 23 if on else x + 9
    return (
        f'<rect x="{x}" y="{y}" width="32" height="18" rx="9" fill="{bg}"/>'
        f'<circle cx="{kx}" cy="{y+9}" r="6.5" fill="#ffffff"/>'
    )


def chevron_svg(x: float, y: float, expanded: bool, color: str) -> str:
    if expanded:
        return f'<path d="M {x-3.5} {y-2} L {x+3.5} {y-2} L {x} {y+2.5} Z" fill="{color}"/>'
    return f'<path d="M {x-2} {y-3.5} L {x+2.5} {y} L {x-2} {y+3.5} Z" fill="{color}"/>'


def render_settings_drawer(lang: str) -> str:
    W, H = 1440, 860
    zh = lang == "zh"

    t = {
        "badge": "SETTINGS & AUTO-QUOTA · v1.17.0" if not zh else "面板设置与自动对齐 · v1.17.0",
        "title": "Collapsible Settings, Switch Watcher & Built-In CLI Wizard"
        if not zh
        else "可折叠面板设置、切号监听与三端内置 CLI 登录向导",
        "sub": "Every section folds & remembers preference; incremental onboarding bar highlights opt-in enhancements 1:1 with settings."
        if not zh
        else "各分组支持手动折叠并持久化偏好；顶栏增量引导条与设置项 1:1 实时同步，开箱即懂所有默认关闭的进阶能力。",
        "drawer_t": "Panel Settings" if not zh else "面板设置",
        "onb_t": "Optional Enhancements" if not zh else "可选增强配置引导",
        "onb_btn": "Review" if not zh else "查看",
        "sec_acc": "Multi-Account & Switch Policy" if not zh else "多账号与自动切号策略",
        "acc_rows": (
            [
                ("Primary", "Pro", 0.64, "64%", "12-16 15:30", C["blue"]),
                ("Work", "Ultra 5×", 0.42, "42%", "12-15 09:20", C["green"]),
                ("Backup", "Pro", 1.00, "Reset", "—", C["purple"]),
            ]
            if not zh
            else [
                ("主力号", "Pro", 0.64, "64%", "12-16 15:30", C["blue"]),
                ("工作号", "Ultra 5×", 0.42, "42%", "12-15 09:20", C["green"]),
                ("备用号", "Pro", 1.00, "已重置", "—", C["purple"]),
            ]
        ),
        "ds_lbl": "Desktop Sync on CLI Switch" if not zh else "CLI 切号时桌面端联动",
        "ds_opts": ["Auto", "Prompt", "Off"] if not zh else ["自动同步", "弹窗提醒", "仅切 CLI"],
        "sw_watch": "Metadata Switch Watcher" if not zh else "登录 / 切号事件自动监听",
        "sw_email": "Auto-Switch on Exact Email" if not zh else "邮箱匹配自动切号",
        "sw_fp": "Auto-Switch on Dual-7d Match" if not zh else "按剩余额度自动匹配切号",
        "sec_aq": "Auto Quota Alignment" if not zh else "自动额度对齐",
        "aq_en": "Enable Auto Alignment" if not zh else "启用自动对齐",
        "aq_cli": "CLI Ready  v1.5.28 · agy usage --json" if not zh else "CLI 就绪  v1.5.28 · agy usage --json",
        "aq_now": "Align Now" if not zh else "立即对齐",
        "aq_last": "Last sync: 14:20 (Primary) · Gemini 7d 64.2% · 3P 7d 88.4%"
        if not zh
        else "上次对齐：14:20 (主力号) · Gemini 7d 64.2% · 第三方 7d 88.4%",
        "aq_params": "30m · ≥5 turns · Gemini $3 / 3P $0.50 · 5h"
        if not zh
        else "30m · ≥5轮 · Gemini $3 / 第三方 $0.50 · 5h",
        "wiz_t": "Official CLI Login / Switch Wizard" if not zh else "官方 CLI 登录 / 换号向导",
        "wiz_s": "PKCE S256 · Win / macOS / Linux · Zero credential storage"
        if not zh
        else "PKCE S256 · Win / macOS / Linux 全平台 · 零凭证留存",
        "wiz_btn": "Sign In / Switch CLI" if not zh else "登录 / 切换 CLI 账号",
        "sec_fold1": "Interface Language & Modules" if not zh else "界面语言与模块开关",
        "sec_fold2": "Multi-Device E2EE Sync (Connected · 3 devices)" if not zh else "多设备端到端同步（已连接 · 3 台设备）",
        "c1_tag": "COLLAPSIBLE GROUPS + INCREMENTAL ONBOARDING" if not zh else "可折叠分组 + 增量增强引导",
        "c1_t": "Clean Layout That Remembers Your View" if not zh else "折叠偏好持久化，进阶能力不漏看",
        "c1_pts": [
            "Every settings group folds smoothly and persists across restarts"
            if not zh
            else "语言、模块、多账号、自动额度与同步分组均支持手动折叠并记住状态",
            "Top-bar onboarding notice opens a 1:1 live-synced picker for opt-in features"
            if not zh
            else "首次使用或版本新增可选能力时顶栏轻提示，点开与设置页 1:1 实时同步",
            "Concise micro-copy: short rules inline, deeper explanations in ? tooltips"
            if not zh
            else "统一文案规范：简短说明直接展示，详细原理统一收进问号气泡",
        ],
        "c2_tag": "METADATA SWITCH WATCHER + 3-STATE SYNC" if not zh else "纯元数据切号监听 + 三态桌面联动",
        "c2_t": "Hands-Free Switching With 1-Click Undo" if not zh else "换号几秒内自动响应，误切一键无损撤回",
        "c2_pts": [
            "Watches non-sensitive metadata only (0 credential reads, anti-storm breaker)"
            if not zh
            else "仅监控非敏感文件时间戳与作用域变化，绝不触碰 OAuth 令牌或 Keychain",
            "3-state Desktop sync (Auto / Prompt / Off) fits Win/Mac & headless Linux"
            if not zh
            else "自动同步 / 弹窗提醒 / 仅切 CLI 三态可选，天然适配 Win/Mac 与无头 Linux",
            "Opt-in email & dual-7d auto-switch with instant lossless top-bar undo"
            if not zh
            else "支持按需开启邮箱与双 7d 唯一匹配自动切号，顶栏提供撤销与改时间",
        ],
        "c3_tag": "ZERO-FLASH CLI + BUILT-IN PKCE WIZARD" if not zh else "三端内置 CLI 向导 + Windows 零黑框",
        "c3_t": "Compact Icon Bar & Safe Official Login" if not zh else "无边框图标操作栏 + 官方零留存登录流",
        "c3_pts": [
            "Borderless Re-detect & Update CLI icons match top-right header style"
            if not zh
            else "重新检测与手动更新 CLI 采用右上角同款无边框图标与即时提示",
            "Background probes suppress --bg-updater to eliminate Windows console flashes"
            if not zh
            else "后台短命探针精准禁自动更新，彻底消除 Windows 偶发黑框闪窗",
            "Built-in PKCE S256 CLI login wizard works on Linux, macOS & Windows ConPTY"
            if not zh
            else "内置官方登录/换号向导覆盖 Linux / macOS / Windows ConPTY，授权码用完即焚",
        ],
    }

    parts = [header_block(W, t["badge"], t["title"], t["sub"], lang)]

    # Left: Mock Settings Drawer (x=48, y=162, w=478, h=660)
    dx, dy, dw, dh = 48, 162, 478, 660
    parts.append(card(dx, dy, dw, dh, fill="#1a1d24", border="#353b4a", r=14))

    # Drawer header
    parts.append(f'<text x="{dx+18}" y="{dy+29}" fill="{C["fg"]}" font-size="14.5" font-weight="700">{esc(t["drawer_t"])}</text>')
    parts.append(f'<text x="{dx+dw-22}" y="{dy+29}" text-anchor="middle" fill="{C["muted"]}" font-size="15">×</text>')
    parts.append(f'<line x1="{dx}" y1="{dy+42}" x2="{dx+dw}" y2="{dy+42}" stroke="{C["line"]}" stroke-width="1"/>')

    # Onboarding pill bar inside drawer top
    oy = dy + 52
    parts.append(f'<rect x="{dx+14}" y="{oy}" width="{dw-28}" height="32" rx="8" fill="{C["blue_bg"]}" stroke="{C["blue_bd"]}"/>')
    parts.append(f'<circle cx="{dx+28}" cy="{oy+16}" r="3.5" fill="{C["blue"]}"/>')
    parts.append(f'<text x="{dx+39}" y="{oy+20}" fill="{C["fg"]}" font-size="11.2" font-weight="600">{esc(t["onb_t"])}</text>')
    parts.append(pill(dx + dw - 78, oy + 5, 56, 22, t["onb_btn"], "#ffffff", C["blue"], C["blue"], lang, 10.5))

    # Collapsed section preview 1
    y = oy + 44
    parts.append(f'<rect x="{dx+14}" y="{y}" width="{dw-28}" height="30" rx="7" fill="{C["card"]}" stroke="{C["line"]}"/>')
    parts.append(chevron_svg(dx + 28, y + 15, False, C["muted"]))
    parts.append(f'<text x="{dx+40}" y="{y+19}" fill="{C["muted"]}" font-size="11" font-weight="600">{esc(t["sec_fold1"])}</text>')

    # Expanded Section: Multi-Account & Switch Policy
    y += 40
    parts.append(chevron_svg(dx + 21, y + 8, True, C["fg2"]))
    parts.append(f'<text x="{dx+32}" y="{y+12}" fill="{C["fg2"]}" font-size="11.5" font-weight="700">{esc(t["sec_acc"])}</text>')
    y += 20
    acc_h = 204
    parts.append(f'<rect x="{dx+14}" y="{y}" width="{dw-28}" height="{acc_h}" rx="9" fill="{C["card"]}" stroke="{C["border"]}"/>')

    # 3 compact account rows with mini 7d bars
    ry = y + 10
    for name, tier, pct, pct_s, rst, col in t["acc_rows"]:
        parts.append(f'<circle cx="{dx+28}" cy="{ry+10}" r="3.5" fill="{col}"/>')
        parts.append(f'<text x="{dx+38}" y="{ry+14}" fill="{C["fg"]}" font-size="11.5" font-weight="600">{esc(name)}</text>')
        parts.append(pill(dx + 104, ry + 1, 56, 17, tier, C["fg2"], C["field"], C["border"], lang, 9.5))
        # mini 7d progress bar
        bx, bw_bar = dx + 176, 86
        parts.append(f'<rect x="{bx}" y="{ry+7}" width="{bw_bar}" height="5" rx="2.5" fill="#2e3342"/>')
        parts.append(f'<rect x="{bx}" y="{ry+7}" width="{int(bw_bar*pct)}" height="5" rx="2.5" fill="{C["green"] if pct >= 0.4 else C["amber"]}"/>')
        pct_ff = font_for(lang) if any(ord(ch) > 127 for ch in pct_s) else FONT_MONO
        parts.append(f'<text x="{bx+bw_bar+10}" y="{ry+13.5}" fill="{C["fg2"]}" font-size="10.2" font-family="{pct_ff}">{esc(pct_s)}</text>')
        parts.append(f'<text x="{dx+dw-26}" y="{ry+13.5}" text-anchor="end" fill="{C["faint"]}" font-size="9.8" font-family="{FONT_MONO}">{esc(rst)}</text>')
        ry += 25

    parts.append(f'<line x1="{dx+24}" y1="{ry+3}" x2="{dx+dw-24}" y2="{ry+3}" stroke="{C["line"]}" stroke-width="1"/>')
    ry += 14

    # 3-state segmented control: Desktop Sync on CLI Switch
    parts.append(f'<text x="{dx+24}" y="{ry+13}" fill="{C["fg"]}" font-size="11.2" font-weight="600">{esc(t["ds_lbl"])}</text>')
    seg_x, seg_w = dx + dw - 208, 184
    parts.append(f'<rect x="{seg_x}" y="{ry-2}" width="{seg_w}" height="22" rx="6" fill="{C["field"]}" stroke="{C["line"]}"/>')
    opt_w = seg_w // 3
    parts.append(f'<rect x="{seg_x+2}" y="{ry}" width="{opt_w-2}" height="18" rx="4.5" fill="{C["blue_bg"]}" stroke="{C["blue_bd"]}"/>')
    for oi, olbl in enumerate(t["ds_opts"]):
        ox = seg_x + oi * opt_w + opt_w / 2
        parts.append(f'<text x="{ox}" y="{ry+12.5}" text-anchor="middle" fill="{C["blue"] if oi == 0 else C["muted"]}" font-size="9.8" font-weight="{"700" if oi == 0 else "500"}">{esc(olbl)}</text>')

    ry += 30
    for lbl, on in [(t["sw_watch"], True), (t["sw_email"], True), (t["sw_fp"], False)]:
        parts.append(f'<text x="{dx+24}" y="{ry+13}" fill="{C["fg2"]}" font-size="11.2">{esc(lbl)}</text>')
        parts.append(f'<circle cx="{dx+24 + (148 if zh else 184)}" cy="{ry+9}" r="6.5" fill="{C["field"]}" stroke="{C["border"]}"/>')
        parts.append(f'<text x="{dx+24 + (148 if zh else 184)}" y="{ry+12.5}" text-anchor="middle" fill="{C["muted"]}" font-size="9" font-weight="700">?</text>')
        parts.append(toggle_svg(dx + dw - 56, ry, on))
        ry += 25

    # Expanded Section: Auto Quota Alignment + Built-in CLI Login Wizard
    y += acc_h + 16
    parts.append(chevron_svg(dx + 21, y + 8, True, C["fg2"]))
    parts.append(f'<text x="{dx+32}" y="{y+12}" fill="{C["fg2"]}" font-size="11.5" font-weight="700">{esc(t["sec_aq"])}</text>')
    y += 20
    aq_h = 212
    parts.append(f'<rect x="{dx+14}" y="{y}" width="{dw-28}" height="{aq_h}" rx="9" fill="{C["card"]}" stroke="{C["blue_bd"]}"/>')

    # Enable row
    parts.append(f'<text x="{dx+26}" y="{y+23}" fill="{C["fg"]}" font-size="11.8" font-weight="600">{esc(t["aq_en"])}</text>')
    parts.append(toggle_svg(dx + dw - 56, y + 10, True))
    parts.append(f'<line x1="{dx+24}" y1="{y+36}" x2="{dx+dw-24}" y2="{y+36}" stroke="{C["line"]}" stroke-width="1"/>')

    # CLI Ready row with borderless refresh + update icon buttons and primary Align Now
    cy_cli = y + 48
    parts.append(f'<circle cx="{dx+30}" cy="{cy_cli+9}" r="3.5" fill="{C["green"]}"/>')
    cli_ff = font_for(lang) if zh else FONT_MONO
    parts.append(f'<text x="{dx+40}" y="{cy_cli+13}" fill="{C["fg"]}" font-size="10.6" font-weight="600" font-family="{cli_ff}">{esc(t["aq_cli"])}</text>')
    # Borderless refresh icon + update icon — matching top-right header style
    ix1 = dx + dw - 144
    ix2 = dx + dw - 118
    # refresh circular arrow
    parts.append(
        f'<g transform="translate({ix1},{cy_cli+9})" fill="none" stroke="{C["muted"]}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">'
        f'<path d="M 5.5 -2 A 5.8 5.8 0 1 0 5 3"/>'
        f'<path d="M 5.5 -5.5 L 5.5 -1.8 L 1.8 -1.8"/>'
        f'</g>'
    )
    # upload/upgrade arrow
    parts.append(
        f'<g transform="translate({ix2},{cy_cli+9})" fill="none" stroke="{C["blue"]}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">'
        f'<path d="M 0 5.5 L 0 -5"/>'
        f'<path d="M -4 -1.5 L 0 -5.5 L 4 -1.5"/>'
        f'<line x1="-5" y1="6.5" x2="5" y2="6.5"/>'
        f'</g>'
    )
    parts.append(pill(dx + dw - 100, cy_cli - 2, 76, 22, t["aq_now"], "#ffffff", C["blue"], C["blue"], lang, 10.2))

    parts.append(f'<text x="{dx+26}" y="{cy_cli+34}" fill="{C["muted"]}" font-size="10.2">{esc(t["aq_last"])}</text>')
    parts.append(f'<rect x="{dx+24}" y="{cy_cli+44}" width="{dw-48}" height="22" rx="5" fill="{C["field"]}"/>')
    parts.append(chevron_svg(dx + 34, cy_cli + 55, False, C["muted"]))
    parts.append(f'<text x="{dx+44}" y="{cy_cli+58.5}" fill="{C["fg2"]}" font-size="10" font-family="{cli_ff}">{esc(t["aq_params"])}</text>')

    # Built-in Official CLI Login Wizard card inside Auto Quota
    wy = cy_cli + 76
    parts.append(f'<rect x="{dx+24}" y="{wy}" width="{dw-48}" height="74" rx="8" fill="{C["card_alt"]}" stroke="{C["line"]}"/>')
    parts.append(f'<text x="{dx+36}" y="{wy+20}" fill="{C["fg"]}" font-size="11.5" font-weight="700">{esc(t["wiz_t"])}</text>')
    parts.append(f'<text x="{dx+36}" y="{wy+36}" fill="{C["muted"]}" font-size="10.1">{esc(t["wiz_s"])}</text>')
    parts.append(pill(dx + 36, wy + 44, 152 if zh else 160, 22, t["wiz_btn"], C["blue"], C["blue_bg"], C["blue_bd"], lang, 10.2))

    # Collapsed section preview 2 (Sync)
    y += aq_h + 12
    parts.append(f'<rect x="{dx+14}" y="{y}" width="{dw-28}" height="30" rx="7" fill="{C["card"]}" stroke="{C["line"]}"/>')
    parts.append(chevron_svg(dx + 28, y + 15, False, C["green"]))
    parts.append(f'<text x="{dx+40}" y="{y+19}" fill="{C["green"]}" font-size="11" font-weight="600">{esc(t["sec_fold2"])}</text>')

    # Right Side: 3 Annotated Callout Cards with curved dashed leaders
    callouts = [
        (168, C["purple"], C["purple_bg"], C["purple_bd"], t["c1_tag"], t["c1_t"], t["c1_pts"], (dx + dw, oy + 16), 216),
        (394, C["blue"], C["blue_bg"], C["blue_bd"], t["c2_tag"], t["c2_t"], t["c2_pts"], (dx + dw, dy + 256), 442),
        (620, C["green"], C["green_bg"], C["green_bd"], t["c3_tag"], t["c3_t"], t["c3_pts"], (dx + dw, cy_cli + 34), 668),
    ]
    cx, cw, ch = 602, 790, 202
    for cy_card, acc, bg, bd, tag, ctitle, pts, (lx, ly), anchor_y in callouts:
        parts.append(card(cx, cy_card, cw, ch, accent=acc))
        parts.append(
            f'<path d="M {lx} {ly} C {lx+38} {ly}, {cx-38} {anchor_y}, {cx-4} {anchor_y}" '
            f'fill="none" stroke="{acc}" stroke-width="1.8" stroke-dasharray="5,4"/>'
        )
        parts.append(f'<circle cx="{lx}" cy="{ly}" r="3.8" fill="{acc}"/>')
        parts.append(f'<circle cx="{cx-2}" cy="{anchor_y}" r="3.2" fill="{acc}"/>')

        parts.append(f'<text x="{cx+24}" y="{cy_card+32}" fill="{acc}" font-size="11.5" font-weight="700" font-family="{FONT_MONO if not zh else FONT_ZH}">{esc(tag)}</text>')
        parts.append(f'<text x="{cx+24}" y="{cy_card+60}" fill="{C["fg"]}" font-size="19" font-weight="700">{esc(ctitle)}</text>')

        py = cy_card + 94
        for pt in pts:
            parts.append(f'<circle cx="{cx+30}" cy="{py-4}" r="3.2" fill="{acc}"/>')
            parts.append(f'<text x="{cx+44}" y="{py}" fill="{C["fg2"]}" font-size="13.2">{esc(pt)}</text>')
            py += 34

    return svg_wrap(W, H, "\n".join(parts), lang)


def export_png(svg_text: str, out_path: Path, scale: float = 2.0) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cairosvg.svg2png(bytestring=svg_text.encode("utf-8"), write_to=str(out_path), scale=scale)
    kb = out_path.stat().st_size // 1024
    print(f"[rendered] {out_path.relative_to(ROOT_DIR)} ({kb} KB)")


def main() -> None:
    jobs = [
        (render_quota_watcher_safety("en"), OUT_EN / "quota-watcher-safety.png"),
        (render_quota_watcher_safety("zh"), OUT_ZH / "quota-watcher-safety.png"),
        (render_settings_drawer("en"), OUT_EN / "settings-drawer.png"),
        (render_settings_drawer("zh"), OUT_ZH / "settings-drawer.png"),
    ]
    for svg_str, out_path in jobs:
        export_png(svg_str, out_path, scale=2.0)


if __name__ == "__main__":
    main()
