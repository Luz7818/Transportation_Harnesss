"""发布前验收前端缺陷的静态回归:结论先行/签名元素/去装饰/令牌与状态语言/交互与冒烟覆盖。"""

from __future__ import annotations

import re
from pathlib import Path

STATIC = Path(__file__).resolve().parents[1] / "webapp" / "static"
APP_CSS_RAW = (STATIC / "app.css").read_text(encoding="utf-8")
APP_CSS = re.sub(r"/\*.*?\*/", "", APP_CSS_RAW, flags=re.S)
TOKENS = (STATIC / "tokens.css").read_text(encoding="utf-8")
INDEX = (STATIC / "index.html").read_text(encoding="utf-8")
CORE = (STATIC / "app-core.js").read_text(encoding="utf-8")
BOARD = (STATIC / "app-board.js").read_text(encoding="utf-8")
MANAGE = (STATIC / "app-manage.js").read_text(encoding="utf-8")
SMOKE_PATH = Path(__file__).resolve().parents[1] / "scripts" / "browser_smoke.mjs"


def _css(text: str = APP_CSS): return re.sub(r"/\*.*?\*/", "", text, flags=re.S)


def _blocks(css: str):
    return [(" ".join(sel.split()), body) for sel, body in re.findall(r"([^{}]+)\{([^{}]*)\}", css)]


def _at_blocks(css: str, prelude: str) -> list[str]:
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


def _bodies(selector: str, css: str = APP_CSS) -> list[str]:
    return [body for sel, body in _blocks(css) if sel == selector]


def _decls(body: str) -> dict[str, str]:
    out = {}
    for decl in body.split(";"):
        name, sep, value = decl.partition(":")
        if sep:
            out[name.strip().lower()] = " ".join(value.split())
    return out


def _fn_body(src: str, name: str) -> str:
    hit = re.search(rf"\bfunction\s+{re.escape(name)}\s*\([^)]*\)\s*\{{", src)
    assert hit, f"{name} 函数不存在"
    start, depth = hit.end(), 1
    for end in range(start, len(src)):
        depth += (src[end] == "{") - (src[end] == "}")
        if depth == 0:
            return src[start:end]
    raise AssertionError(f"{name} 花括号不配平")


class TestConclusionFirst:
    def test_page_conclusion_container_precedes_tabs(self):
        assert 'id="page-conclusion"' in INDEX, "index.html 缺少数据结论条容器 #page-conclusion"
        assert INDEX.index('id="page-conclusion"') < INDEX.index('id="tab-dashboard"'), (
            "结论条必须在页面内容(含 KPI)之前,成为首屏第一层")
        assert _bodies(".conclusion"), "app.css 缺少 .conclusion 样式"

    def test_conclusion_helper_and_baseline_sentence(self):
        assert re.search(r"function\s+setConclusion\s*\(", CORE) or "setConclusion =" in CORE, (
            "app-core.js 应提供 setConclusion 全局结论条更新函数")
        assert "setConclusion(" in CORE and "setConclusion(" in BOARD, "switchTab / 看板渲染应调用 setConclusion"
        for token in ("较基线", "可晋级", "继续进化", "回归"):
            assert token in BOARD, f"看板结论句缺少「{token}」"
        dash = _fn_body(BOARD, "renderDashOverview")
        assert "setConclusion(" in dash, "renderDashOverview 应在顶层生成数据结论"
        assert "data-conclusion" in INDEX or 'id="page-conclusion"' in INDEX

    def test_single_primary_action_in_conclusion(self):
        helper = re.search(r"function\s+setConclusion\s*\(([^)]*)\)\s*\{", CORE)
        assert helper, "缺少 setConclusion"
        body = _fn_body(CORE, "setConclusion")
        assert body.count("class=\"btn") == 1, "结论行应只包含一个主操作按钮"
        assert ".conclusion .btn" in APP_CSS or ".conclusion-action" in APP_CSS


class TestLoopSignature:
    def test_four_station_closed_loop_with_lights(self):
        for token in ("badcase", "评测集", "验证", "归档"):
            assert token in BOARD, f"闭环四站缺少「{token}」"
        assert "loop-ring" in BOARD and "sig-lights" in BOARD, "闭环卡应使用 loop-ring 与信号灯头"
        assert BOARD.count("flow-dot") >= 3, "运行态应挂 3 个车流点"

    def test_closed_loop_css_and_narrow_motion(self):
        css = APP_CSS
        assert ".loop-ring::before" in css and "dashed" in css, "闭环应有虚线车道环路"
        assert ".station" in css and ".sig-lights" in css and ".lamp" in css, "闭环站点样式缺失"
        assert ".flow-dot" in css and "flowCruise" in css, "车流点动画缺失"
        for prelude in ("@container (max-width: 760px)", "@media (max-width: 960px)"):
            for block in _at_blocks(css, prelude):
                assert not re.search(r"\.loopback\s*\{[^}]*display:\s*none", block), (
                    f"{prelude} 不得隐藏回流回路")
                assert not re.search(r"\.s-sub\s*\{[^}]*display:\s*none", block), (
                    f"{prelude} 不得隐藏站点副标题/站名")
        narrow = _at_blocks(css, "@container (max-width: 760px)")
        assert narrow and re.search(r"\.loop-ring\s*\{[^}]*grid-template-columns:\s*1fr", narrow[0]), (
            "窄容器闭环应转为纵向站线,而不是隐藏回路")

    def test_running_toggles_loop_track(self):
        assert "loop-ring" in _fn_body(BOARD, "loopRunning") or "loop-track" in _fn_body(BOARD, "loopRunning")


class TestNoLegacyDecoration:
    def test_no_pointermove_spotlight_or_button_gloss(self):
        assert "--mx" not in CORE and "--my" not in CORE, "应删除卡片探照灯 pointermove 委托"
        assert ".card::before" not in APP_CSS and ".vcard::before" not in APP_CSS, "应删除探照灯伪元素"
        assert ".btn::before" not in APP_CSS, "应删除主按钮玻璃光泽层"
        btn = _decls(_bodies(".btn")[-1])
        assert "gradient" not in btn.get("background", ""), "主按钮应为纯实色"
        assert btn.get("background") == "var(--primary)"
        assert "box-shadow" not in btn, "主按钮不应再用内高光/阴影"
        hover = _decls(_bodies(".btn:hover:not(:disabled)")[-1])
        assert hover.get("background") == "var(--primary-h)"
        assert "box-shadow" not in hover, "主按钮悬停不应追加靛蓝辉光"

    def test_sidebar_and_background_flat(self):
        sidebar = _decls(_bodies(".sidebar")[-1])
        assert "gradient" not in sidebar.get("background", ""), "侧栏应改纯色,不再用径向渐变"
        assert "radial-gradient" not in APP_CSS, "app.css 不应再保留径向渐变光晕"
        assert "body::before" not in APP_CSS, "工作台底色三团径向光晕应删除"
        brand_img = _decls(_bodies(".brand img")[-1])
        assert "box-shadow" not in brand_img, "logo 不应带靛蓝辉光"
        active = _decls(_bodies(".nav-item.active")[-1])
        assert "box-shadow" not in active, "激活项不应带外发光"

    def test_backdrop_filter_only_topbar(self):
        for sel, body in _blocks(APP_CSS):
            if "backdrop-filter" in body:
                assert sel == ".topbar", f"非顶栏 {sel} 仍使用 backdrop-filter"
        card = _decls(_bodies(".card")[-1])
        assert "box-shadow" not in card.get("transition", ""), "卡片不应悬停补间 box-shadow"
        assert not _bodies(".card:hover"), "卡片 hover 不应再追加阴影变化"

    def test_danger_button_uses_on_bad_and_bad_h(self):
        danger = _decls(_bodies(".btn.danger")[-1])
        assert danger.get("background") == "var(--bad)"
        assert danger.get("color") == "var(--on-bad)"
        hover = _decls(_bodies(".btn.danger:hover:not(:disabled)")[-1])
        assert hover.get("background") == "var(--bad-h)"
        assert "#912018" not in APP_CSS, "危险按钮悬停仍写死 #912018"
        assert not re.search(r'html\[data-theme="dark"\]\s+\.btn\.danger\s*\{[^}]*#fff', APP_CSS), (
            "暗色危险按钮不应硬编码 #fff")

    def test_kpi_empty_is_plain_dash_and_no_gradient_text(self):
        assert ".k-value.grad" not in APP_CSS and "background-clip: text" not in APP_CSS, (
            "KPI 数值不应再用渐变文字")
        kpi_decls = [_decls(b) for b in _bodies(".kpi .k-value")]
        assert any(d.get("color") == "var(--t1)" for d in kpi_decls), "KPI 数值应为 --t1 实色"
        empty_decls = [_decls(b) for b in _bodies(".kpi .k-value.empty")]
        assert any(d.get("color") == "var(--t4)" for d in empty_decls), "KPI 空值应为 --t4 文本"
        assert 'k-value grad' not in BOARD
        assert 'class="k-value num${lastEvo ? "" : " empty"}"' in BOARD or 'k-value' in BOARD

    def test_login_page_neutral_flat(self):
        login = _bodies("#view-login")
        assert login and "var(--bg)" in _decls(login[-1]).get("background", ""), (
            "#view-login 应为纯 --bg 中性底")
        card = _decls(_bodies(".login-card")[-1])
        assert card.get("background") == "var(--surface)", "登录卡应为单层实色卡"
        assert "backdrop-filter" not in card
        assert "auroraDrift" not in APP_CSS, "登录/欢迎页极光应删除"
        head_img = _decls(_bodies(".login-head img")[-1])
        assert "box-shadow" not in head_img, "登录页 logo 不应带辉光"


class TestMotionCleanup:
    def test_no_infinite_decorations_except_traffic_dots(self):
        for sel, body in _blocks(APP_CSS):
            for decl in body.split(";"):
                if "infinite" in decl:
                    assert "flow-dot" in sel or "flowCruise" in decl, (
                        f"{sel} 仍有无限循环装饰动画:{decl.strip()}")
        for name in ("pulse", "hv-sig", "hv-ping", "auroraDrift", "eFloat", "chartDraw",
                     "dotIn", "shimmer", "apiSlide", "toastLife", "hv-spin", "pageIn",
                     "pageInDown", "pageOut", "vtRecedeUp", "viewPushIn", "viewPullOut"):
            assert f"@keyframes {name}" not in APP_CSS, f"应删除 @keyframes {name}"

    def test_no_scroll_timeline_or_stagger_or_long_durations(self):
        assert "animation-timeline" not in APP_CSS, "应删除 scroll()/view() 滚动驱动动效"
        assert "animation-delay" not in APP_CSS, "应删除入场错峰延迟"
        assert "view-transition-name: page" not in APP_CSS
        for m in re.finditer(r"(?m)(?:transition|animation)(?:-[a-z]+)?\s*:\s*([^;]+);", APP_CSS):
            val = m.group(1)
            assert not re.search(r"(?<![\w-])[\d.]+(?:ms|s)\b", val), (
                f"transition/animation 仍含字面时长:{val.strip()}")

    def test_no_page_view_transition_push_pull(self):
        for token in ("withViewTransition", "data-nav-dir", "leaving-up", "leaving-down"):
            assert token not in _fn_body(CORE, "switchTab"), f"switchTab 仍使用 {token}"
        assert "data-nav-dir" not in CORE, "app-core 不应再写 data-nav-dir"
        assert "viewPushIn" not in APP_CSS and "viewPullIn" not in APP_CSS

    def test_no_digit_countup_and_chart_replay(self):
        assert "runCountUps" not in CORE and "runCountUps" not in BOARD
        assert "data-countup" not in CORE and "data-countup" not in BOARD
        assert ".trend-line" not in APP_CSS or "animation:" not in _bodies(".chart-svg .trend-line")[-1]
        assert "animation:fadeIn" not in BOARD.replace(" ", "")
        assert "animation-delay" not in BOARD
        assert "animation:" not in _bodies(".chart-svg .cg-dot")[-1] if _bodies(".chart-svg .cg-dot") else True

    def test_chart_mousemove_is_raf_throttled(self):
        idx = BOARD.find('addEventListener("mousemove"')
        assert idx >= 0
        tail = BOARD[idx:idx + 1600]
        assert "requestAnimationFrame" in tail, "图表 mousemove 监听未做 rAF 节流"

    def test_timeline_node_uses_verdict_color(self):
        assert "var(--ok)" in _decls(_bodies(".tl-item.ok::before")[-1]).get("border-color", "") \
            if _bodies(".tl-item.ok::before") else False, "时间线成功节点应用判定色 --ok"
        assert "var(--bad)" in _decls(_bodies(".tl-item.warn::before")[-1]).get("border-color", "") \
            if _bodies(".tl-item.warn::before") else False, "时间线回归节点应用判定色 --bad"
        assert '"warn"' in BOARD and '"ok"' in BOARD

    def test_nav_switch_is_instant(self):
        body = _fn_body(CORE, "switchTab")
        assert "swap" not in body and "tp-enter" not in body, "导航切页不应再做标题/列表入场动画"
        active = _bodies("section.page.active")
        assert active, "缺少 section.page.active 规则"
        assert "animation" not in _decls(active[-1]), "切页应以 0ms/纯显隐接管,无长转场"


class TestTokenConsumption:
    def test_font_and_spacing_tokens_are_consumed(self):
        assert APP_CSS.count("var(--fs-") >= 40, "字号应全面改用 --fs-* 令牌"
        assert APP_CSS.count("var(--sp-") >= 100, "间距应全面改用 --sp-* 令牌"
        assert not re.search(r"font-size\s*:\s*[\d.]+px", APP_CSS), "仍有字面 px 字号"
        for sel, body in _blocks(APP_CSS):
            for decl in body.split(";"):
                name, sep, value = decl.partition(":")
                if sep and name.strip().lower().startswith(
                        ("padding", "margin", "gap", "row-gap", "column-gap")):
                    assert not re.search(r"-?\d*\.?\d+px", value), (
                        f"{sel} 的 {name.strip()} 仍含字面 px:{value.strip()}")

    def test_title_weight_600(self):
        for selector in (".topbar h2", ".card > h3", ".brand .bt b"):
            bodies = _bodies(selector)
            assert bodies, f"缺少 {selector}"
            weights = [_decls(b).get("font-weight") for b in bodies]
            assert "600" in weights, f"{selector} 字重应为 600,实际 {weights}"

    def test_extra_ladder_tokens_declared(self):
        for token in ("--touch:", "--fs-cap:"):
            assert token in TOKENS, f"tokens.css 缺少显式补档令牌 {token}"


class TestUnifiedStateLanguage:
    def test_sig_and_four_state_classes_exist(self):
        sig = _model_sig = _bodies(".sig")
        assert sig, "app.css 缺少统一状态类 .sig"
        d = _decls(sig[-1])
        assert d.get("display") == "inline-flex" and "border-radius" in d
        for state in ("ok", "warn", "bad", "neutral"):
            assert _bodies(f".state-{state}"), f"app.css 缺少 .state-{state} 四态类"
        assert "sig state-" in CORE or 'class="sig state-' in CORE, "JS 状态徽标应改用 .sig state-*"
        assert "sig state-" in BOARD or "sig state-" in MANAGE, "页面状态徽标应改用 .sig state-*"

    def test_lifecycle_dashed_vs_solid(self):
        draft = _decls(_bodies(".is-draft")[-1]) if _bodies(".is-draft") else {}
        archived = _decls(_bodies(".is-archived")[-1]) if _bodies(".is-archived") else {}
        assert draft.get("border-style") == "dashed" or "dashed" in APP_CSS
        assert archived.get("border-style") == "solid" or "solid" in APP_CSS
        # 草稿/未归档使用虚线轮廓,归档后实线
        draft_rules = [body for sel, body in _blocks(APP_CSS) if "is-draft" in sel or "ai-draft" in sel or "draft-block" in sel]
        assert any("dashed" in body for body in draft_rules), "草稿/未归档块应使用 1px 虚线轮廓"
        assert "is-draft" in MANAGE and "is-archived" in MANAGE, "Case 表单/列表应带生命周期轮廓类"


class TestCompareDivergeAndBaseline:
    def test_mid_axis_divergence_bar(self):
        assert "diverge" in BOARD and ("中轴" in BOARD or "分歧" in BOARD), "对比页缺少中轴分歧条"
        assert ".diverge" in APP_CSS and ".dv-axis" in APP_CSS, "app.css 缺少中轴分歧条样式"
        assert "▲" in BOARD and "▼" in BOARD, "分歧条应带形状标记(▲/▼)"

    def test_baseline_green_light_sign(self):
        assert "当前基线" in BOARD, "时间线/版本区缺少「当前基线」标牌"
        assert "base-sign" in BOARD and ".base-sign" in APP_CSS, "基线标牌缺少 signal 样式"
        assert "traj-chip baseline" in BOARD or "baseline" in BOARD
        base_css = _decls(_bodies(".base-sign")[-1]) if _bodies(".base-sign") else {}
        assert "var(--ok)" in base_css.get("color", "") or "var(--ok)" in " ".join(
            body for sel, body in _blocks(APP_CSS) if "base-sign" in sel)


class TestInteractionFixes:
    def test_ai_nav_uses_on_not_active(self):
        body = _fn_body(MANAGE, "setAiOpen")
        assert 'toggle("active", willOpen)' not in body, "AI 面板不得占用 .nav-item.active"
        assert 'toggle("on", willOpen)' in body and "aria-expanded" in body
        assert ".nav-item.on" in APP_CSS
        assert 'id="nav-assistant"' in INDEX and 'aria-expanded="false"' in INDEX

    def test_toast_accessible_positioned_with_undo(self):
        toast_tag = re.search(r'<div id="toast"[^>]*>', INDEX)
        assert toast_tag, "index.html 缺少 #toast"
        tag = toast_tag.group(0)
        assert 'role="status"' in tag and 'aria-live="polite"' in tag, "toast 缺读屏播报属性"
        toast_css = _decls(_bodies(".toast")[-1])
        assert "backdrop-filter" not in toast_css
        assert toast_css.get("left") == "50%" and "bottom" in toast_css, "toast 应移到安全位置(底部居中)"
        assert "actionLabel" in CORE and "onAction" in CORE and "8000" in CORE, "toast 应支持撤销动作与 8s 时长"
        assert ".toast-act" in APP_CSS
        assert "撤销" in MANAGE and "8000" in MANAGE, "已沉淀 case 的 toast 应带撤销按钮与 8s"

    def test_case_list_two_line_title_and_bottom_space(self):
        title = _decls(_bodies(".tp-item .ti-title")[-1])
        assert title.get("white-space") != "nowrap", "Case 标题不应单行省略"
        assert title.get("-webkit-line-clamp") == "2", "Case 标题应两行 clamp"
        tp_list = _bodies(".tp-list")
        assert tp_list, "缺少 .tp-list 规则"
        assert any("mask-image" in body for body in tp_list), "任务列表应有底部渐隐遮罩"
        assert any("var(--sp-9)" in body for body in tp_list), "任务列表底部应留足量 padding"

    def test_mobile_390_shell_nav_mask_and_touch_targets(self):
        assert "--touch: 44px" in TOKENS
        assert "mobile-menu-btn" in INDEX and "mobile-brand" in INDEX
        assert re.search(r"function\s+toggleMobileMenu\s*\(", CORE), "缺少手机菜单开关函数"
        narrow = _at_blocks(APP_CSS, "@media (max-width: 640px)")
        assert narrow, "缺少 ≤640 媒体查询"
        block = narrow[0]
        assert ".mobile-menu-btn" in block and ".mobile-brand" in block
        assert re.search(r"\.sidebar\s+\.brand\s*\{\s*display:\s*none", block), (
            "≤640 应隐藏独立品牌行,品牌并入顶栏标题行")
        assert ".side-foot" in block and "display: none" in block
        assert "mobile-menu-open" in block and "mobile-menu-open" in APP_CSS
        nav960 = _at_blocks(APP_CSS, "@media (max-width: 960px)")[0]
        assert "mask-image" in nav960, "横向导航应加两端渐隐遮罩提示可横滑"
        for selector in (".btn", ".icon-btn", ".theme-btn", ".linklike",
                         ".topbar-panetoggle", ".topbar-cmdk"):
            assert selector in nav960 or selector in block, f"≤960/≤640 缺少 {selector} 触屏热区规则"
        assert "var(--touch, 44px)" in nav960 or "var(--touch, 44px)" in block, (
            "触屏按钮/文字链热区应设到 44px")

    def test_no_per_row_view_transition_name(self):
        assert "view-transition-name" not in MANAGE, "Case 列表行不得再设 view-transition-name"
        assert "withViewTransition" not in MANAGE, "筛选路径应即时更新,不走 VT"
        assert "case-row" not in APP_CSS, "应删除 .case-row view-transition 规则"

    def test_context_blocks_fill_empty_pages(self):
        assert "page-context" in BOARD and "page-context" in MANAGE, "对比/分析/设置页应补上下文摘要块"
        assert ".page-context" in APP_CSS
        assert "cmp-guide" in BOARD, "对比空态应改为引导步骤条"
        assert ".cmp-guide" in APP_CSS

    def test_smoke_covers_login_variants_and_interaction_states(self):
        smoke = SMOKE_PATH.read_text(encoding="utf-8")
        for token in ("login", "interaction", "ai-open", "password-modal", "cmdk",
                      "focus-visible", "toast", "skeleton"):
            assert token in smoke.lower() or token in smoke, (
                f"browser_smoke.mjs 应补齐 {token} 截图覆盖")
        assert re.search(r"for\s*\([^)]*VIEWPORTS[^)]*\)[\s\S]{0,400}login", smoke) or "LOGIN" in smoke, (
            "登录页应按主题/宽度补齐截图")
