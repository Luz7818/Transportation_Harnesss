"""响应式布局回归:静态读 webapp/static/app.css,钉住两处只有真浏览器才看得出的破相。

CI 里没有浏览器(真实渲染由 node scripts/browser_smoke.mjs 在本地跑),这里钉的是样式规则本身:
- KPI 条(app-board.js 恒为四格):列数必须显式。auto-fit 按最小轨宽自动数列,四格落在 360~480px 的
  容器里就排成 3+1 —— 第 4 格掉到第二行、竖线接不上(1024 视口,以及 1440 视口手动展开 AI 面板时)。
- 智能助手导轨 #ai-rail:≤1200px 是贴右缘的 fixed 浮层;≤960px 外壳转纵向堆叠、主区只留 16px 内边距,
  浮层直接压在 Case 列表首行的复选框上(390 视口)。
"""

from __future__ import annotations

import re
from pathlib import Path

STATIC = Path(__file__).resolve().parents[1] / "webapp" / "static"
APP_CSS = re.sub(r"/\*.*?\*/", "", (STATIC / "app.css").read_text(encoding="utf-8"), flags=re.S)
INDEX_HTML = (STATIC / "index.html").read_text(encoding="utf-8")


# ───────────────────────── 解析 ─────────────────────────


def _blocks(css: str) -> list[tuple[str, str]]:
    """最内层「选择器 { 声明块 }」,选择器空白归一;@media / @container 等外层不进选择器。"""
    return [(" ".join(sel.split()), body) for sel, body in re.findall(r"([^{}]+)\{([^{}]*)\}", css)]


def _at_blocks(css: str, prelude: str) -> list[str]:
    """条件为 prelude 的 at-rule 块体(花括号配平);没有则返回空列表。
    prelude 后面不是紧跟 `{` 的不算(那只是更长条件的前缀)。"""
    out, start = [], 0
    while (hit := css.find(prelude, start)) >= 0:
        brace = hit + len(prelude)
        while brace < len(css) and css[brace].isspace():
            brace += 1
        if brace >= len(css) or css[brace] != "{":
            start = hit + len(prelude)
            continue
        depth = 0
        for end in range(brace, len(css)):
            depth += (css[end] == "{") - (css[end] == "}")
            if depth == 0:
                out.append(css[brace + 1:end])
                start = end
                break
    return out


def _values(css: str, selector: str, prop: str) -> list[str]:
    """选择器为 selector 的各规则块里,属性 prop 的取值(按出现顺序)。"""
    out = []
    for sel, body in _blocks(css):
        if sel != selector:
            continue
        for decl in body.split(";"):
            name, _, value = decl.partition(":")
            if name.strip() == prop:
                out.append(" ".join(value.split()))
    return out


# ───────────────────────── KPI 条 ─────────────────────────


class TestKpiStrip:
    def test_wide_grid_is_four_explicit_columns(self):
        """宽时四列:列数写死,不许 auto-fit / auto-fill(它们按最小轨宽自动数列,四格会排成 3+1)。"""
        cols = _values(APP_CSS, ".kpis", "grid-template-columns")
        assert cols, "app.css 的 .kpis 没有声明 grid-template-columns"
        for value in cols:
            assert "auto-fit" not in value and "auto-fill" not in value, (
                f".kpis 的列数是自动数出来的({value}):四格在 360~480px 的容器里排成 3+1,第 4 格掉到第二行")
            assert re.fullmatch(r"repeat\(4,\s*minmax\(0,\s*1fr\)\)", value), (
                f".kpis 宽时应为四列 repeat(4, minmax(0, 1fr)),实际 {value}")

    def test_narrow_container_is_two_by_two_with_closed_dividers(self):
        """容器 ≤640px 两列:每格跨 2 轨(四轨网格恒为 2×2),行首格不留竖线 —— 竖线只出现在两列之间。"""
        blocks = _at_blocks(APP_CSS, "@container (max-width: 640px)")
        assert len(blocks) == 1, f"app.css 应有且只有一段 @container (max-width: 640px),实际 {len(blocks)} 段"
        narrow = blocks[0]
        assert _values(narrow, ".kpi", "grid-column") == ["span 2"], (
            "容器 ≤640px 时 .kpi 应跨 2 轨(grid-column: span 2)排成两列:"
            f"实际 {_values(narrow, '.kpi', 'grid-column')}")
        assert _values(narrow, ".kpi:nth-child(odd)", "border-left") == ["0"], (
            "两列档的行首格(第 1、3 格)应去掉左边竖线(.kpi:nth-child(odd) { border-left: 0 }):"
            f"实际 {_values(narrow, '.kpi:nth-child(odd)', 'border-left')}")


# ───────────────────────── 智能助手导轨 ─────────────────────────


class TestAiRail:
    def test_rail_hidden_where_shell_stacks_vertically(self):
        """≤960px(外壳转纵向堆叠、主区只剩 16px 内边距)时导轨整个不显示;
        前提是同一档位下「智能助手」入口仍在顶部导航条里(侧栏横条),不是把入口一起藏掉。"""
        blocks = _at_blocks(APP_CSS, "@media (max-width: 960px)")
        assert len(blocks) == 1, f"app.css 应有且只有一段 @media (max-width: 960px),实际 {len(blocks)} 段"
        narrow = blocks[0]
        assert _values(narrow, "#ai-rail", "display") == ["none"], (
            "≤960px 时 #ai-rail 仍是贴右缘的 fixed 浮层,会压住 Case 列表行的复选框:"
            f"display 实际 {_values(narrow, '#ai-rail', 'display') or '(未声明)'}")
        sidebar = re.search(r'<aside class="sidebar">(.*?)</aside>', INDEX_HTML, flags=re.S)
        assert sidebar and 'id="nav-assistant"' in sidebar.group(0), "index.html 的侧栏里应有「智能助手」入口 #nav-assistant"
        hidden = {sel for sel, body in _blocks(narrow)
                  if sel in {"#nav-assistant", ".nav-item"} and "none" in " ".join(_values(narrow, sel, "display"))}
        assert not hidden, f"≤960px 档把 AI 入口也藏掉了:{sorted(hidden)}"


# ───────────────────────── 窄工作区:闭环步骤与 Case 表单 ─────────────────────────


class TestNarrowWorkbench:
    def test_loop_steps_use_three_column_grid_and_nowrap_titles(self):
        """窄容器(1024 默认 / 1440 手动展开 AI 栏)闭环改 3 列 × 2 行,4 字标题不许折成 3+1,箭头让位。"""
        assert _values(APP_CSS, ".step .s-title", "white-space") == ["nowrap"], (
            ".step .s-title 未禁止折行:窄容器里「收集反馈」会被折成 3+1")
        blocks = _at_blocks(APP_CSS, "@container (max-width: 760px)")
        assert len(blocks) == 1, f"app.css 应有且只有一段 @container (max-width: 760px),实际 {len(blocks)} 段"
        narrow = blocks[0]
        assert _values(narrow, ".loop", "grid-template-columns") == ["repeat(3, minmax(0, 1fr))"], (
            "≤760 容器闭环未改 3 列网格:6 步挤在单行里标题仍会折行")
        assert _values(narrow, ".s-arrow", "display") == ["none"], "≤760 容器闭环箭头没有隐藏,会占掉网格列位"

    def test_case_form_row3_switches_to_two_columns_in_narrow_container(self):
        """容器 ≤520px 时三列表单改两列,输入框不再被压到 ~110px。"""
        blocks = [b for b in _at_blocks(APP_CSS, "@container (max-width: 520px)")
                  if _values(b, ".row3", "grid-template-columns")]
        assert blocks, "app.css 缺少针对 ≤520 容器的 .row3 规则"
        assert _values(blocks[-1], ".row3", "grid-template-columns") == ["1fr 1fr"], (
            "≤520 容器 .row3 未改两列:三列表单输入框过窄、占位被硬裁")

    def test_input_placeholder_truncates_with_ellipsis(self):
        assert _values(APP_CSS, "input::placeholder, textarea::placeholder", "text-overflow") == ["ellipsis"], (
            "输入框占位文字被裁时缺少省略号")


class TestAiPanelDefault:
    def test_ai_panel_closed_by_default_at_1440(self):
        """1440 默认不展开 AI 面板:侧栏+任务区+AI+导轨同开时工作区仅 ~492px。"""
        src = (STATIC / "app-manage.js").read_text(encoding="utf-8")
        m = re.search(r"setAiOpen\(pref === null \? window\.innerWidth >= (\d+) : pref === \"1\"\)", src)
        assert m, "app-manage.js 的 initAiPanel 默认展开阈值找不到"
        assert int(m.group(1)) > 1440, f"1440 仍默认展开 AI 面板(阈值 {m.group(1)}),工作区会被挤到 ~492px"

    def test_smoke_1440_default_expectation_matches(self):
        smoke = (STATIC.parents[1] / "scripts" / "browser_smoke.mjs").read_text(encoding="utf-8")
        m = re.search(r"ensureAi\(vp\.width >= (\d+)\)", smoke)
        assert m, "browser_smoke.mjs 第 7 旅程的 AI 默认形态断言找不到"
        assert int(m.group(1)) > 1440, "冒烟第 7 旅程不能在 1440 主动展开 AI 面板"
