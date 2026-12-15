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
    # 状态胶囊文字 × 同级软底(暗色半透明底先按 alpha 合成到本主题 --surface)
    *[(f"--lv-{level}-fg", f"--lv-{level}-bg", TEXT) for level in "abcde"],
    # 筛选胶囊选中态文字 × 选中底
    ("--primary-h", "--primary-soft", TEXT),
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


# ───────────────────────── 焦点 / 状态 / 静态语义机检 ─────────────────────────


def _declarations(body: str) -> dict[str, str]:
    """声明块 → {属性: 值}(普通属性也收,空白归一;给焦点/胶囊规则做逐属性断言)。"""
    out: dict[str, str] = {}
    for decl in body.split(";"):
        name, sep, value = decl.partition(":")
        if sep:
            out[name.strip().lower()] = " ".join(value.split())
    return out


class TestFocusAndStateWiring:
    CSS = _blocks(APP_CSS.read_text(encoding="utf-8"))
    APP_TEXT = APP_CSS.read_text(encoding="utf-8")
    TOKENS_TEXT = TOKENS.read_text(encoding="utf-8")
    HTML = INDEX_HTML.read_text(encoding="utf-8")

    def _bodies(self, selector: str) -> list[str]:
        return [body for sel, body in self.CSS if sel == selector]

    def test_focus_visible_is_solid_outline_and_ring_tokens_removed(self):
        bodies = self._bodies(":focus-visible")
        assert bodies, "app.css 没有 :focus-visible 规则"
        decls = _declarations(bodies[-1])
        assert decls.get("outline") == "2px solid var(--focus)", (
            f":focus-visible 应为 2px 实色 outline,实际 {decls.get('outline')!r}")
        assert decls.get("outline-offset") == "2px"
        assert "box-shadow" not in decls, ":focus-visible 不应再用 box-shadow 画焦点环"
        assert "--ring" not in self.APP_TEXT and "--ring" not in self.TOKENS_TEXT, (
            "--ring 的消费点已清零,定义也应从 tokens.css 删除")
        assert "--hv-focus-ring" not in self.APP_TEXT, "--hv-focus-ring 定义与消费应一并删除"

    def test_input_focus_leaves_outline_and_login_ring_removed(self):
        bodies = self._bodies("input:focus, select:focus, textarea:focus")
        assert bodies, "app.css 缺少 input/select/textarea:focus 规则"
        for body in bodies:
            decls = _declarations(body)
            assert decls.get("border-color") == "var(--primary)", "输入框聚焦仍应只改 border-color"
            assert "outline" not in decls, "input/select/textarea:focus 不应再用 outline: none 抹掉 outline"
            assert "box-shadow" not in decls, "输入框聚焦不应再挂 box-shadow 焦点环"
        login = self._bodies(".login-card input:focus")
        assert login, "app.css 缺少 .login-card input:focus 规则"
        assert all("box-shadow" not in body for body in login), ".login-card input:focus 仍带 box-shadow"

    def test_sidebar_cmdk_focus_and_placeholder(self):
        sidebar = self._bodies(".sidebar :focus-visible")
        assert sidebar and all(_declarations(b).get("outline-color") == "var(--focus-side)" for b in sidebar), (
            ".sidebar :focus-visible 应改用 --focus-side(亮主题 --primary 对侧栏不足 3:1)")
        cmdk = self._bodies(".cmdk input:focus-visible")
        assert cmdk and all(_declarations(b).get("outline-offset") == "-4px" for b in cmdk), (
            ".cmdk input:focus-visible 应设 outline-offset: -4px(否则上/左/右被 overflow:hidden 裁掉)")
        placeholder = self._bodies("::placeholder")
        assert placeholder and any(_declarations(b).get("color") == "var(--t4)" for b in placeholder), (
            "::placeholder 应取 var(--t4)")

    def test_skip_link_rules(self):
        link = self._bodies(".skip-link")
        assert link, "app.css 缺少 .skip-link 规则"
        decls = _declarations(link[-1])
        assert decls.get("position") == "fixed"
        assert decls.get("transform") == "translateY(-200%)", "跳转链接默认应移出视口"
        assert decls.get("z-index") == "31", "跳转链接 z-index 需高于面板拖拽柄(30)"
        focus = self._bodies(".skip-link:focus-visible")
        assert focus and _declarations(focus[-1]).get("transform") == "translateY(0)", (
            ".skip-link:focus-visible 应回到可见位置")
        assert self._bodies("main:focus"), "缺少 main:focus { outline: none; }"

    def test_level_pills_use_theme_tokens_without_literals_or_filter(self):
        hex_color = re.compile(r"#[0-9a-fA-F]{3,8}\b")
        for level in "abcde":
            expectations = {
                f".lv-{level}": {"background": f"var(--lv-{level}-bg)", "color": f"var(--lv-{level}-fg)"},
                f".lv-{level} i": {"background": f"var(--lv-{level}-dot)"},
            }
            for selector, want in expectations.items():
                bodies = self._bodies(selector)
                assert bodies, f"app.css 缺少 {selector} 规则"
                for body in bodies:
                    decls = _declarations(body)
                    for prop, value in want.items():
                        assert decls.get(prop) == value, f"{selector} 的 {prop} 应为 {value},实际 {decls.get(prop)!r}"
                    assert not hex_color.search(body), f"{selector} 仍含字面 hex:{body.strip()}"
        filtered = [sel for sel, body in self.CSS if ".lv-" in sel and re.search(r"\bfilter\s*:", body)]
        assert not filtered, f"状态胶囊规则不应再用 filter 提亮:{filtered}"

    def test_selected_filter_chip_rule_exists(self):
        bodies = self._bodies(".chip2.click:not(.plain)")
        assert bodies, "app.css 缺少 .chip2.click:not(.plain) 选中态规则"
        decls = _declarations(bodies[-1])
        assert decls.get("background") == "var(--primary-soft)"
        assert decls.get("color") == "var(--primary-h)"
        assert "inset" in decls.get("box-shadow", "") and "var(--primary)" in decls.get("box-shadow", ""), (
            "筛选胶囊选中态需要内描边,不止靠颜色区分")

    def test_index_labels_skip_link_and_main_target(self):
        labels = re.findall(r"<label\b([^>]*)>", self.HTML)
        fors = []
        for attrs in labels:
            hit = re.search(r'\bfor="([^"]+)"', attrs)
            assert hit, f"index.html 存在不带 for 的 <label{attrs}>"
            fors.append(hit.group(1))
        assert fors == ["login-user", "login-pass", "pw-old", "pw-new", "pw-new2"], (
            f"登录与改密表单的 label for 未逐一指向输入框:{fors}")
        for target in fors:
            assert f'id="{target}"' in self.HTML, f"label for 指向的 #{target} 不存在"
        skip = re.search(r'<div id="app"[^>]*>\s*<a class="skip-link" href="#main-content">跳到主内容</a>', self.HTML)
        assert skip, "#app 内首个子元素应为跳转主内容链接"
        main = re.search(r"<main\b([^>]*)>", self.HTML)
        assert main, "index.html 缺少 <main>"
        attrs = main.group(1)
        assert re.search(r'\bid="main-content"', attrs), '<main> 缺少 id="main-content"'
        assert re.search(r'\btabindex="-1"', attrs), '<main> 缺少 tabindex="-1"'
        assert re.search(r'<meta name="viewport" content="[^"]*interactive-widget=resizes-content', self.HTML), (
            "viewport 应带 interactive-widget=resizes-content")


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


# ───────────────────────── 主操作收敛与空态行动入口(U10) ─────────────────────────


class TestPrimaryActionConvergence:
    """U10(视觉复核第 3、7 条):主操作收敛 + 对比页空态行动入口。"""

    MANAGE = (STATIC / "app-manage.js").read_text(encoding="utf-8")
    BOARD = (STATIC / "app-board.js").read_text(encoding="utf-8")

    def test_case_task_panel_new_button_is_always_secondary(self):
        """任务区「+ 沉淀」固定为次按钮;不再随 caseWsMode 在表单模式下变成主按钮。"""
        hit = re.search(r'<button class="btn sm secondary" onclick="caseWsNew\(\)">', self.MANAGE)
        assert hit, 'app-manage.js 缺少固定的次按钮 <button class="btn sm secondary" onclick="caseWsNew()">'
        assert "沉淀" in self.MANAGE[hit.end():hit.end() + 120], "「+ 沉淀」按钮标签后应紧跟「沉淀」文案"
        assert "btn sm ${caseWsMode" not in self.MANAGE, "任务区「+ 沉淀」按钮仍按 caseWsMode 切换主/次样式"

    @pytest.mark.parametrize("fn", ["llmDraft", "llmDiagnose"])
    def test_ai_panel_form_submit_buttons_are_secondary(self, fn):
        """AI 面板两个表单提交按钮都为次按钮(辅助面不挂全宽主按钮),旧主按钮标签不得残留。"""
        tags = re.findall(rf'<button\b[^>]*\bonclick="{fn}\(this\)"[^>]*>', self.MANAGE)
        assert tags, f'app-manage.js 缺少 onclick="{fn}(this)" 的按钮'
        for tag in tags:
            cls = re.search(r'\bclass="([^"]*)"', tag)
            assert cls and cls.group(1) == "btn secondary", f"按钮 class 应为 btn secondary:{tag}"
        legacy = f'class="btn" style="width:100%" onclick="{fn}(this)">'
        assert legacy not in self.MANAGE, f"仍残留旧主按钮标签:{legacy}"

    def test_compare_empty_state_action_button_switches_to_dashboard(self):
        """对比页空态传第四参 action 按钮(id=cmp-empty-go),在 renderCompare 内绑定点击切到评测看板。"""
        start = self.BOARD.index("async function renderCompare()")
        end = self.BOARD.index("const DIFF_BADGE", start)
        body = self.BOARD[start:end]
        box = re.search(
            r'emptyBox\(\s*"scale"\s*,\s*"至少需要两份报告才能对比"\s*,\s*"先在评测看板运行评测生成报告"\s*,\s*\'([^\']*)\'\s*\)',
            body,
        )
        assert box, "renderCompare 空态应调用 emptyBox 并传第四参 action"
        action = box.group(1)
        assert 'id="cmp-empty-go"' in action, f'空态 action 缺少 id="cmp-empty-go":{action}'
        assert "去评测看板发起评测" in action, f"空态按钮缺少行动文案「去评测看板发起评测」:{action}"
        assert "onclick" not in action, "空态按钮不应使用内联 onclick"
        assert re.search(
            r'cmpEmptyGo\s*=\s*\$\("#cmp-empty-go"\)[^;]*;\s*'
            r'if\s*\(cmpEmptyGo\)\s*cmpEmptyGo\.addEventListener\("click",\s*\(\)\s*=>\s*switchTab\("dashboard"\)\)',
            body,
        ), 'renderCompare 未给 #cmp-empty-go 绑定 click → switchTab("dashboard")'
