"""响应式布局回归:静态读 webapp/static/app.css,钉住两处只有真浏览器才看得出的破相。

CI 里没有浏览器(真实渲染由 node scripts/browser_smoke.mjs 在本地跑),这里钉的是样式规则本身:
- KPI 条(app-board.js 恒为四格):列数必须显式。auto-fit 按最小轨宽自动数列,四格落在 360~480px 的
  容器里就排成 3+1 —— 第 4 格掉到第二行、竖线接不上(1024 视口,以及 1440 视口手动展开 AI 面板时)。
- 智能助手导轨 #ai-rail:≤1200px 是贴右缘的 fixed 浮层;≤960px 外壳转纵向堆叠、主区只留 16px 内边距,
  浮层直接压在 Case 列表首行的复选框上(390 视口)。
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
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


def _js_function_body(src: str, name: str) -> str:
    """取 function <name>(...) { ... } 的函数体(花括号配平)。"""
    hit = re.search(rf"\bfunction\s+{re.escape(name)}\s*\([^)]*\)\s*\{{", src)
    assert hit, f"app-manage.js 缺少函数 {name}"
    start, depth = hit.end(), 1
    for end in range(start, len(src)):
        depth += (src[end] == "{") - (src[end] == "}")
        if depth == 0:
            return src[start:end]
    raise AssertionError(f"app-manage.js 函数 {name} 的花括号不配平")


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
    def test_loop_breakpoint_leaves_room_for_scrollbar_and_window_chrome(self):
        """真实 1440 视口(innerWidth=1440/窗口 1440)下滚动条 10px + 窗口 chrome 会把闭环卡内容盒压到
        ~733–755px;原来的 760px 阈值让真实 1440 退回单列纵向。阈值必须 ≤720px 才留出余量。"""
        hit = re.search(r"@container\s*\(max-width:\s*(\d+)px\)\s*\{\s*\.loop-ring", APP_CSS)
        assert hit, "app.css 找不到闭环四站的 @container (max-width: …) 容器查询"
        threshold = int(hit.group(1))
        assert threshold <= 720, (
            f"闭环纵向降级阈值 {threshold}px 过高:真实 1440 视口闭环卡内容盒仅约 733–755px,"
            "会退回单列纵向而非四列环路")

    def test_loop_ring_becomes_vertical_line_in_narrow_container(self):
        """窄容器闭环改纵向站线:保留站名与副标题,不隐藏回流回路,方向标记由 → 改 ↓。"""
        assert "nowrap" in _values(APP_CSS, ".station .s-title", "white-space"), (
            "宽容器内闭环站名不应折行")
        arrow_sels = ".station:not(:last-child)::after"
        arrows = _values(APP_CSS, arrow_sels, "content")
        assert '"→"' in arrows, "宽容器闭环站应带右向方向标记 content: \"→\""
        blocks = _at_blocks(APP_CSS, "@container (max-width: 720px)")
        assert len(blocks) == 1, f"app.css 应有且只有一段 @container (max-width: 720px),实际 {len(blocks)} 段"
        narrow = blocks[0]
        assert _values(narrow, ".loop-ring", "grid-template-columns") == ["1fr"], (
            "≤720 容器闭环未转纵向站线")
        assert _values(narrow, ".station .s-sub", "display") == [], (
            "≤720 容器不得隐藏站点副标题/站名")
        assert not _values(narrow, ".loopback", "display"), (
            "≤720 容器不得隐藏回流回路")
        assert _values(narrow, arrow_sels, "content") == ['"↓"'], (
            "≤720 容器闭环方向标记应改为向下 ↓")
        assert any("dashed" in v for v in _values(narrow, ".loop-ring::before", "border")), (
            "≤720 容器闭环仍应保留虚线车道环")
        assert _values(narrow, ".station", "display") == ["grid"], (
            "≤720 容器站点应转网格布局(灯头 + 站名/副标题两行)")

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


class TestTaskpanelNarrow:
    def test_taskpanel_width_capped_at_240_under_1200(self):
        """≤1200px 档(含 1024 平板)任务区宽度收窄到 ≤240,不与主区争宽。"""
        blocks = _at_blocks(APP_CSS, "@media (max-width: 1200px)")
        assert len(blocks) == 1, f"app.css 应有且只有一段 @media (max-width: 1200px),实际 {len(blocks)} 段"
        narrow = blocks[0]
        assert _values(narrow, ".taskpanel", "--task-w") == ["min(var(--pane-task, 272px), 240px)"], (
            "≤1200px .taskpanel 的 --task-w 应收窄为 min(var(--pane-task, 272px), 240px)")
        assert _values(narrow, ".taskpanel", "width") == ["var(--task-w)"], (
            "≤1200px .taskpanel 宽度应取 --task-w")


class TestTouchTargets:
    TOUCH = "var(--touch, 44px)"

    @staticmethod
    def _declared(body: str) -> dict[str, str]:
        out = {}
        for decl in body.split(";"):
            name, sep, value = decl.partition(":")
            if sep:
                out[name.strip()] = " ".join(value.split())
        return out

    def test_960_touch_rule_covers_key_controls(self):
        """>=44px 热区规则覆盖关键按钮/输入/触屏选择器;.btn-hero/.toast-act/.back-top 等缺一不可。"""
        blocks = _at_blocks(APP_CSS, "@media (max-width: 960px)")
        assert len(blocks) == 1, f"app.css 应有且只有一段 @media (max-width: 960px),实际 {len(blocks)} 段"
        narrow = blocks[0]
        rules = [(sel, self._declared(body)) for sel, body in _blocks(narrow)]
        min_h = " ".join(sel for sel, d in rules if d.get("min-height") == self.TOUCH)
        min_w = " ".join(sel for sel, d in rules if d.get("min-width") == self.TOUCH)
        for selector in (".btn", ".btn.sm", ".icon-btn", ".theme-btn", ".linklike", ".topbar-panetoggle",
                         ".topbar-cmdk", ".chip2.click", ".nav-item", ".mobile-menu-btn",
                         ".toast-act", ".diff-toggle", ".back-top", ".btn-hero:not(.lg)",
                         ".cmdk-item", "details summary", ".tp-item", ".station.click",
                         "input:not([type=checkbox])", "select", "textarea", ".login-card input"):
            assert selector in min_h, f"≤960px 缺少 {selector} 的 44px 最小高度规则"
        for selector in (".icon-btn", ".theme-btn", ".topbar-panetoggle", ".mobile-menu-btn",
                         ".toast-act", ".diff-toggle", ".cmdk-item", ".btn-hero:not(.lg)"):
            assert selector in min_w, f"≤960px 缺少 {selector} 的 44px 最小宽度规则"
        assert _values(narrow, ".back-top", "width") == [self.TOUCH]
        assert _values(narrow, ".back-top", "height") == [self.TOUCH]

    def test_case_row_checkbox_hit_area_is_44px(self):
        """Case 行复选框热区 .row-sel-hit 固定 44×44(不随行内按钮尺寸缩小)。"""
        bodies = [body for sel, body in _blocks(APP_CSS) if sel == ".tp-item .row-sel-hit"]
        assert bodies, "app.css 缺少 .tp-item .row-sel-hit 规则"
        decls = self._declared(bodies[-1])
        assert decls.get("width") == self.TOUCH and decls.get("height") == self.TOUCH, (
            f".tp-item .row-sel-hit 应为 44×44 热区,实际 {decls.get('width')}×{decls.get('height')}")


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


# ───────────────────────── 手机 390:导航 / 任务区 / 外壳 ─────────────────────────


class TestMobileNavigationAndShell:
    def test_960_nav_items_keep_text_and_44px_hit_area(self):
        """≤960px 导航横向滚动:flex: none 让 8 项按文字宽度排开(不再被 flex 压成纯图标),
        min-height: 44px 补足触屏热区;任务区收起规则扩到窄屏。"""
        blocks = _at_blocks(APP_CSS, "@media (max-width: 960px)")
        assert len(blocks) == 1, f"app.css 应有且只有一段 @media (max-width: 960px),实际 {len(blocks)} 段"
        narrow = blocks[0]
        assert "none" in _values(narrow, ".nav-item", "flex"), (
            "≤960px 的 .nav-item 未设 flex: none:8 项会被 flex 压缩,文字退化为 0 宽只剩图标")
        assert any("44px" in v for v in _values(narrow, ".nav-item", "min-height")), (
            "≤960px 的 .nav-item 未设 44px 触屏热区(min-height)")
        assert _values(narrow, "#app.has-task.task-collapsed .taskpanel", "display") == ["none"], (
            "≤960px 缺少 #app.has-task.task-collapsed .taskpanel { display: none }:"
            "手机端任务区无法默认收起")
        mask = _values(narrow, ".nav-scroll", "mask-image")
        assert mask and "linear-gradient" in mask[0], "≤960px 横向导航缺少两端渐隐遮罩"

    def test_640_shell_compression(self):
        """≤640px 品牌并入顶栏标题行,状态/主题/账号收进菜单按钮,首屏还给标题。"""
        blocks = _at_blocks(APP_CSS, "@media (max-width: 640px)")
        assert len(blocks) == 1, f"app.css 应有且只有一段 @media (max-width: 640px),实际 {len(blocks)} 段"
        narrow = blocks[0]
        assert _values(narrow, ".sidebar .brand", "display") == ["none"], (
            "≤640px 应隐藏独立品牌行,让品牌并入顶栏标题行")
        assert _values(narrow, ".mobile-brand", "display") == ["block"]
        assert _values(narrow, ".mobile-menu-btn", "display") == ["inline-flex"]
        assert _values(narrow, ".side-foot", "display") == ["none"], (
            "≤640px 侧栏脚部默认收进菜单按钮")
        assert _values(narrow, ".nav-scroll", "padding") == ["var(--sp-2) var(--sp-4)"], (
            f"≤640px .nav-scroll 应取间距令牌,实际 {_values(narrow, '.nav-scroll', 'padding')}")
        assert _values(narrow, ".side-foot", "padding") == ["var(--sp-3) var(--sp-5)"], (
            f"≤640px .side-foot 应取间距令牌,实际 {_values(narrow, '.side-foot', 'padding')}")
        assert _values(narrow, ".side-foot", "gap") == ["var(--sp-3) var(--sp-6)"], (
            f"≤640px .side-foot 的 gap 应取间距令牌,实际 {_values(narrow, '.side-foot', 'gap')}")


class TestMobileTaskDefault:
    def test_sync_mobile_task_default_reads_only_and_checks_media(self):
        """手机默认收起只读 localStorage 不写入(默认路径不能把用户偏好落盘)。"""
        src = (STATIC / "app-manage.js").read_text(encoding="utf-8")
        body = _js_function_body(src, "syncMobileTaskDefault")
        assert 'matchMedia("(max-width: 640px)")' in body, (
            'syncMobileTaskDefault 未检查 matchMedia("(max-width: 640px)")')
        assert "getItem" in body, 'syncMobileTaskDefault 未读取 localStorage.getItem("harness_task_collapsed")'
        assert "setItem" not in body, "syncMobileTaskDefault 的默认路径不得写 localStorage(setItem)"

    def test_change_listener_registered_once_at_init(self):
        """matchMedia change 监听注册在初始化处(不在 syncMobileTaskDefault 内,避免重复叠加)。"""
        src = (STATIC / "app-manage.js").read_text(encoding="utf-8")
        body = _js_function_body(src, "syncMobileTaskDefault")
        pattern = r'matchMedia\("\(max-width: 640px\)"\)\.addEventListener\("change"'
        assert not re.search(pattern, body), "change 监听不应写在 syncMobileTaskDefault 内"
        assert re.search(pattern, src), (
            'app-manage.js 缺少 matchMedia("(max-width: 640px)").addEventListener("change", …) 初始化注册')


class TestMobileTaskExpand:
    """≤960px 纵向堆叠时任务区回到文档流顶部:滚到半屏以下点吸顶顶栏切换钮展开,
    必须把任务区滚入视口,否则它展开在视口上方、可见高度为 0。"""

    def _run_harness(self) -> dict:
        node = shutil.which("node")
        assert node, "需要 Node.js 运行前端回归驱动器"
        harness = Path(__file__).resolve().parent / "fixtures" / "taskpanel_expand_harness.mjs"
        proc = subprocess.run(
            [node, str(harness), str(STATIC / "app-manage.js")],
            capture_output=True, text=True, encoding="utf-8", timeout=30,
        )
        assert proc.returncode == 0, f"前端回归驱动器失败:\n{proc.stderr or proc.stdout}"
        return json.loads(proc.stdout)

    def test_narrow_expand_scrolls_taskpanel_into_view(self):
        r = self._run_harness()["narrowExpand"]
        assert r["collapsed"] is False, "窄屏点击后任务区应展开"
        assert r["stored"] == "0", "展开后 localStorage 应记为未收起"
        assert r["hasScroll"], (
            "窄屏(≤960px)展开任务区时没有滚动到任务区:滚到半屏以下点顶栏切换钮,"
            "任务区会被插回文档顶部、展开在视口上方(可见高度 0)")

    def test_desktop_expand_does_not_scroll(self):
        r = self._run_harness()["desktopExpand"]
        assert r["collapsed"] is False
        assert r["hasScroll"] is False, "桌面宽屏任务区常驻侧栏,展开不应触发整页滚动"

    def test_narrow_collapse_does_not_scroll(self):
        r = self._run_harness()["narrowCollapse"]
        assert r["collapsed"] is True
        assert r["hasScroll"] is False, "窄屏收起任务区不应触发滚动"
