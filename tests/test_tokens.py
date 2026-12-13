"""设计令牌对比度回归(WCAG 2.x):读 tokens.css 派生「前景 × 实际底色」逐格算比值,防止退回不达标值。

F8 缘起:体检口径称对比度已闭环,仓库实态却是亮 --t4 对白卡 2.63、暗 --t4 对暗卡 3.34、
.nav-label 对侧栏 3.08——口头结论与文件对不上。口径从此钉在这里,改令牌值先过本文件:
- 解析:去注释后取每个最内层「选择器 { 声明块 }」。tokens.css 有两个 :root 块(第二个在 @supports 内)
  且一行多声明:按 ; 逐条拆,后出现的覆盖先出现的;暗色 = :root 再叠 html[data-theme="dark"]。
- rgba 令牌(暗色软底等)先按 alpha 合成到本主题的 --surface 再算:半透明色自身没有确定亮度。
- 阈值:文字 4.5:1(AA 正文),焦点环 / 图标等非文字 3:1。
- --side-* 家族:侧栏亮暗两主题同为深色,只在 :root 定义一次、暗表不覆盖,不算「未成对」。
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

STATIC = Path(__file__).resolve().parents[1] / "webapp" / "static"
TOKENS = STATIC / "tokens.css"
APP_CSS = STATIC / "app.css"
INDEX_HTML = STATIC / "index.html"
SW_JS = STATIC / "sw.js"

DARK = 'html[data-theme="dark"]'
THEMES = ("light", "dark")
TEXT, UI = 4.5, 3.0


# ───────────────────────── 解析与取色 ─────────────────────────


def _blocks(css: str) -> list[tuple[str, str]]:
    """去注释后取每个最内层「选择器 { 声明块 }」,选择器空白归一;@media / @supports 等外层不进选择器。"""
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    return [(" ".join(sel.split()), body) for sel, body in re.findall(r"([^{}]+)\{([^{}]*)\}", css)]


def _decls(body: str) -> dict[str, str]:
    """声明块 → {自定义属性: 值}:一行多声明按 ; 拆,普通属性丢弃。"""
    out = {}
    for decl in body.split(";"):
        name, _, value = decl.partition(":")
        if name.strip().startswith("--"):
            out[name.strip()] = " ".join(value.split())
    return out


TOKEN_BLOCKS = _blocks(TOKENS.read_text(encoding="utf-8"))  # tokens.css 的全部「选择器 { 声明块 }」


def _declared(selector: str) -> dict[str, str]:
    """选择器为 selector 的全部块合并(两个 :root 块:后出现的覆盖先出现的)。"""
    tokens: dict[str, str] = {}
    for sel, body in TOKEN_BLOCKS:
        if sel == selector:
            tokens.update(_decls(body))
    return tokens


@pytest.fixture(scope="module")
def themes() -> dict[str, dict[str, str]]:
    """亮色 = :root 合并;暗色 = 在其上再叠 html[data-theme="dark"]。"""
    light = _declared(":root")
    return {"light": light, "dark": {**light, **_declared(DARK)}}


def _rgba(color: str) -> tuple[float, float, float, float]:
    """#rgb / #rrggbb / rgb() / rgba() → (r, g, b, a):分量 0–255,alpha 0–1。"""
    color = color.strip().lower()
    if hit := re.fullmatch(r"#([0-9a-f]{3}|[0-9a-f]{6})", color):
        digits = hit.group(1)
        digits = "".join(ch * 2 for ch in digits) if len(digits) == 3 else digits
        r, g, b = (int(digits[i:i + 2], 16) for i in (0, 2, 4))
        return r, g, b, 1.0
    hit = re.fullmatch(r"rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)", color)
    if not hit:
        raise ValueError(f"不认识的色值: {color}")
    r, g, b, alpha = hit.groups()
    return float(r), float(g), float(b), float(alpha) if alpha else 1.0


def _color(theme: dict[str, str], token: str) -> tuple[float, float, float]:
    """令牌(或字面色)在该主题下的不透明 RGB;半透明值先按 alpha 合成到本主题的 --surface。"""
    r, g, b, alpha = _rgba(theme.get(token, token))
    if alpha < 1:
        sr, sg, sb, _ = _rgba(theme["--surface"])
        r, g, b = (alpha * c + (1 - alpha) * s for c, s in zip((r, g, b), (sr, sg, sb), strict=True))
    return r, g, b


def _luminance(rgb: tuple[float, float, float]) -> float:
    def linear(channel: float) -> float:  # sRGB → 线性
        s = channel / 255
        return s / 12.92 if s <= 0.04045 else ((s + 0.055) / 1.055) ** 2.4

    r, g, b = (linear(channel) for channel in rgb)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast(theme: dict[str, str], fg: str, bg: str) -> float:
    """WCAG 2.x 对比度:(L 亮 + .05) / (L 暗 + .05)。"""
    higher, lower = sorted((_luminance(_color(theme, fg)), _luminance(_color(theme, bg))), reverse=True)
    return (higher + 0.05) / (lower + 0.05)


def _is_color(value: str) -> bool:
    try:
        _rgba(value)
    except ValueError:
        return False
    return True


# ───────────────────────── 断言矩阵(写死) ─────────────────────────

# (前景, 底色, 阈值);每格两主题各算一次
MATRIX = [
    # 文字 4.5:1 —— 四级文字色 × 页面底 / 卡片底
    *[(fg, bg, TEXT) for fg in ("--t1", "--t2", "--t3", "--t4") for bg in ("--surface", "--bg")],
    # 辅助 / 占位两级 × 表头、chip、次级面
    *[(fg, bg, TEXT) for fg in ("--t3", "--t4") for bg in ("--thead-bg", "--chip-bg", "--surface-2")],
    # 判定色 × 各自软底
    *[(f"--{name}", f"--{name}-soft", TEXT) for name in ("ok", "warn", "bad", "info")],
    # 主色 × 软底 / 卡片
    ("--primary", "--primary-soft", TEXT),
    ("--primary", "--surface", TEXT),
    # 侧栏文字 / 分组标签 × 侧栏两端底色
    *[(fg, bg, TEXT) for fg in ("--side-text", "--side-label") for bg in ("--side-1", "--side-2")],
    ("#ffffff", "--side-active-bg", TEXT),  # 激活项白字 × 激活底
    ("--on-bad", "--bad", TEXT),  # 危险实色上的文字 × 常态底
    ("--on-bad", "--bad-h", TEXT),  # …… × 悬停底
    ("--on-primary", "--primary", TEXT),  # 主色实心按钮上的文字
    # 非文字 3:1 —— 焦点环 × 页面底 / 卡片底;侧栏内的焦点环与图标 × 侧栏底
    ("--focus", "--surface", UI),
    ("--focus", "--bg", UI),
    ("--focus-side", "--side-1", UI),
    ("--focus-side", "--side-2", UI),
    ("--side-ico", "--side-2", UI),
]
MATRIX_IDS = [f"{fg.lstrip('#').replace('--', '')}-on-{bg.lstrip('#').replace('--', '')}-{minimum}"
                 for fg, bg, minimum in MATRIX]


class TestParser:
    """解析口径三条:先在合成片段上钉住解析器,再靠它读真文件。"""

    def test_nested_root_block_and_multi_declaration_lines(self):
        """两个 :root 块(第二个在 @supports 内)合并、一行多声明按 ; 拆、暗表选择器不带外层 @media。"""
        css = (
            "/* 头注 */\n:root { --a: #000; --b: #111;\n  --c: #222; }\n"
            '@supports (x: linear(0,1)) { :root { --a: #333; } }\n'
            f'@media all {{ {DARK} {{ --b: #444; color-scheme: dark; }} }}\n'
        )
        blocks = _blocks(css)
        assert [sel for sel, _ in blocks] == [":root", ":root", DARK]
        root: dict[str, str] = {}
        for sel, body in blocks:
            if sel == ":root":
                root.update(_decls(body))
        assert root == {"--a": "#333", "--b": "#111", "--c": "#222"}  # 后一个 :root 覆盖,同行两条都读到
        dark = next(_decls(body) for sel, body in blocks if sel == DARK)
        assert dark == {"--b": "#444"}  # 普通属性 color-scheme 不进令牌表

    def test_rgba_token_is_composited_onto_theme_surface(self):
        """rgba 令牌先按 alpha 合成到本主题的 --surface 再算;不透明值原样返回。"""
        theme = {"--surface": "#000000", "--half": "rgba(255,255,255,.5)", "--solid": "#102030"}
        assert _color(theme, "--half") == (127.5, 127.5, 127.5)
        assert _color(theme, "--solid") == (16.0, 32.0, 48.0)
        assert _color(theme, "#ffffff") == (255.0, 255.0, 255.0)

    def test_dark_theme_pairs_every_color_token(self, themes):
        """亮暗逐键对仗:亮色每个颜色令牌暗表都要重新给值,暗表也不多出亮色没有的颜色令牌。
        --side-* 例外:侧栏两主题同为深色,只在 :root 定义一次、暗表不覆盖,不算未成对。"""
        light, dark_block = themes["light"], _declared(DARK)
        paired = {n for n, v in light.items() if _is_color(v) and not n.startswith("--side-")}
        assert paired == {n for n, v in dark_block.items() if _is_color(v)}


class TestContrast:
    @pytest.mark.parametrize("theme", THEMES)
    @pytest.mark.parametrize(("fg", "bg", "minimum"), MATRIX, ids=MATRIX_IDS)
    def test_token_pair_meets_threshold(self, themes, theme, fg, bg, minimum):
        ratio = contrast(themes[theme], fg, bg)
        assert ratio >= minimum, f"{theme} 主题 {fg} × {bg} = {ratio:.2f},要求 ≥ {minimum}"

    def test_known_values_anchor_the_formula(self, themes):
        """拿两个算得出笔算的格子校准公式:纯黑白 21:1;亮主题旧 --t4 对白卡 2.63(F8 的起点读数)。"""
        assert contrast({"--surface": "#000000"}, "#ffffff", "--surface") == pytest.approx(21.0)
        old = {**themes["light"], "--t4": "#95a0b8"}
        assert contrast(old, "--t4", "--surface") == pytest.approx(2.63, abs=0.01)


# ───────────────────────── app.css 消费点机检 ─────────────────────────


def _rule_bodies(selector: str) -> list[str]:
    return [body for sel, body in _blocks(APP_CSS.read_text(encoding="utf-8")) if sel == selector]


class TestSidebarWiring:
    @pytest.mark.parametrize(("selector", "literal", "token"), [
        (".nav-label", "#5d688c", "--side-label"),
        (".nav-item", "#a7b1cf", "--side-text"),
        (".nav-item .nv-ico", "#6f7a9e", "--side-ico"),
    ])
    def test_literal_color_replaced_by_token(self, selector, literal, token):
        """三条规则里各自的字面色 0 命中,且已接对应令牌。"""
        bodies = _rule_bodies(selector)
        assert bodies, f"app.css 没有 {selector} 规则"
        assert all(literal not in body.lower() for body in bodies), f"{selector} 仍有字面色 {literal}"
        assert any(f"var({token})" in body for body in bodies), f"{selector} 未接 {token}"

    def test_active_item_background_is_flat(self):
        """激活项不再用渐变底,改接实色 --side-active-bg。"""
        bodies = _rule_bodies(".nav-item.active")
        assert bodies, "app.css 没有 .nav-item.active 规则"
        assert all("gradient(" not in body for body in bodies)
        assert any("var(--side-active-bg)" in body for body in bodies)


# ───────────────────────── 缓存穿透 ─────────────────────────


class TestCacheBusting:
    def test_stylesheet_urls_match_sw_precache(self):
        """index.html 引用的 tokens.css / app.css URL 必须与 sw.js 预缓存清单逐字一致。"""
        pattern = r'"(/static/(?:tokens|app)\.css\?v=[^"]+)"'
        referenced = set(re.findall(pattern, INDEX_HTML.read_text(encoding="utf-8")))
        shell = re.search(r"const SHELL_ASSETS = \[(.*?)];", SW_JS.read_text(encoding="utf-8"), flags=re.S)
        assert shell, "sw.js 缺少 SHELL_ASSETS 清单"
        precached = set(re.findall(pattern, shell.group(1)))
        assert len(referenced) == 2, f"index.html 应引用两个样式表,实得 {sorted(referenced)}"
        assert referenced == precached
