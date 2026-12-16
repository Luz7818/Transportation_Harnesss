"""PWA 资产与接入点测试:manifest / Service Worker / 图标 / 页面接线。"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from pathlib import Path

STATIC = Path(__file__).resolve().parents[1] / "webapp" / "static"
ASSETS = STATIC / "assets"


class TestServiceWorker:
    def test_sw_served_at_root(self, client):
        """/sw.js 必须从根路径提供(SW 作用域 = 脚本目录),否则无法控制页面。"""
        resp = client.get("/sw.js")
        assert resp.status_code == 200
        assert "javascript" in resp.headers["content-type"]
        import re
        assert re.search(r'harness-shell-v\d+', resp.text), "缺少版本化缓存标识 harness-shell-vN"

    def test_sw_registered_by_pages(self, client):
        """/ 的注册调用在 app-core.js(TH-04 拆分后 PWA 分节随基础设施入该文件,由 index.html
        三个 script 之一加载);/help 保持内联注册。两页最终都必须注册同一 SW。"""
        assert 'serviceWorker.register("/sw.js")' in client.get("/help").text, "/help"
        index_html = client.get("/").text
        assert 'src="/static/app-core.js' in index_html, "/ 必须加载 app-core.js"
        core_js = client.get("/static/app-core.js").text
        assert 'serviceWorker.register("/sw.js")' in core_js, "app-core.js 缺少 SW 注册"


class TestManifest:
    def test_manifest_served(self, client):
        resp = client.get("/static/manifest.webmanifest")
        assert resp.status_code == 200
        json.loads(resp.text)  # 可解析即通过;字段校验见下一条

    def test_manifest_installability_fields(self, client):
        manifest = json.loads(client.get("/static/manifest.webmanifest").text)
        assert manifest["start_url"] == "/"
        assert manifest["scope"] == "/"
        assert manifest["display"] == "standalone"
        assert manifest["lang"] == "zh-CN"
        png_icons = [i for i in manifest["icons"] if i["type"] == "image/png"]
        sizes = {i["sizes"] for i in png_icons}
        assert {"192x192", "512x512"} <= sizes                      # Chromium 可安装性要求
        assert any(i.get("purpose") == "maskable" for i in manifest["icons"])
        assert {s["url"] for s in manifest.get("shortcuts", [])} == {"/", "/help"}

    def test_manifest_linked_from_pages(self, client):
        for path in ("/", "/help"):
            assert 'rel="manifest"' in client.get(path).text, path


class TestIconAssets:
    def test_png_icons_exist_with_correct_sizes(self):
        from PIL import Image

        expected = {"icon-192.png": (192, 192), "icon-512.png": (512, 512),
                    "icon-maskable-512.png": (512, 512), "apple-touch-icon-180.png": (180, 180)}
        for name, size in expected.items():
            image = Image.open(ASSETS / name)
            assert image.size == size, name

    def test_maskable_is_opaque(self):
        """自适应图标必须全出血不透明,否则 Android 蒙版下会露白。"""
        from PIL import Image

        corner = Image.open(ASSETS / "icon-maskable-512.png").convert("RGBA").getpixel((0, 0))
        assert corner[3] == 255


def _shell_assets() -> list[str]:
    """从 sw.js 读 SHELL_ASSETS 原文条目(逐字,保留 ?v= 查询串)。"""
    sw_js = (STATIC / "sw.js").read_text(encoding="utf-8")
    block = re.search(r"const SHELL_ASSETS\s*=\s*\[(.*?)\];", sw_js, re.S)
    assert block, "sw.js 缺少 SHELL_ASSETS 数组"
    return re.findall(r'"([^"]+)"', block.group(1))


def _html_static_refs(html: str) -> set[str]:
    """HTML 里出现的全部 /static 引用(含查询串)。"""
    return set(re.findall(r"/static/[^\s\"'<>)]+", html))


def _css_static_urls(css: str) -> set[str]:
    """CSS 里 url("/static/…") 形式的背景引用。"""
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    urls = re.findall(r"url\(\s*[\"']?(/static/[^\"')\s]+)[\"']?\s*\)", css)
    return set(urls)


def _boot_call_sites() -> list[str]:
    """webapp/static/*.js 中 boot() 的调用点(排除函数声明与注释;范围写死 webapp/static)。"""
    sites: list[str] = []
    for path in sorted(STATIC.glob("*.js")):
        text = path.read_text(encoding="utf-8")
        text = re.sub(r"/\*.*?\*/", lambda m: re.sub(r"[^\n]", " ", m.group(0)), text, flags=re.S)
        text = re.sub(r"//[^\n]*", "", text)
        for lineno, line in enumerate(text.splitlines(), 1):
            code = re.sub(r"\b(?:async\s+)?function\s+boot\s*\([^)]*\)", "", line)
            if re.search(r"\bboot\s*\(\s*\)", code):
                sites.append(f"{path.name}:{lineno}")
    return sites


class TestShellConsistency:
    """F4/F5:页面、样式与清单引用的 /static 资源须逐字登记在 sw.js 的 SHELL_ASSETS(含 ?v=),
    导航壳 / 与 /help 也在清单里;脚本按 core→board→manage 加载;webapp/static/*.js 中 boot()
    只留 1 处调用(防止双启动)。"""

    def test_html_static_refs_are_precached(self):
        assets = set(_shell_assets())
        for name in ("index.html", "help.html"):
            refs = _html_static_refs((STATIC / name).read_text(encoding="utf-8"))
            assert refs, f"{name} 没有解析到任何 /static 引用"
            missing = sorted(refs - assets)
            assert not missing, f"{name} 引用了未预缓存的资源(须与 SHELL_ASSETS 逐字一致): {missing}"

    def test_app_css_background_urls_are_precached(self):
        """app.css 的背景图为实色改造后可为 0 引用;若仍有 url("/static/…"),必须在 SHELL_ASSETS 中。"""
        assets = set(_shell_assets())
        urls = _css_static_urls((STATIC / "app.css").read_text(encoding="utf-8"))
        missing = sorted(urls - assets)
        assert not missing, f"app.css 引用了未预缓存的背景资源: {missing}"

    def test_unreferenced_hero_bg_is_not_precached(self):
        """已无 CSS 引用的 hero-bg* 不再进预缓存清单(资产文件保留,靠 SHELL_CACHE 失效旧壳)。"""
        shell = " ".join(_shell_assets())
        assert "hero-bg" not in shell, f"SHELL_ASSETS 仍含已无人引用的 hero-bg 条目: {shell}"

    def test_manifest_icons_and_shortcuts_are_precached(self):
        assets = set(_shell_assets())
        manifest = json.loads((STATIC / "manifest.webmanifest").read_text(encoding="utf-8"))
        refs = {icon["src"] for icon in manifest["icons"]}
        for shortcut in manifest.get("shortcuts", []):
            refs.add(shortcut["url"])
            refs.update(icon["src"] for icon in shortcut.get("icons", []))
        assert refs, "manifest 没有解析到图标或快捷方式引用"
        missing = sorted(refs - assets)
        assert not missing, f"manifest 引用了未预缓存的资源: {missing}"

    def test_navigation_shells_are_precached(self):
        assets = set(_shell_assets())
        missing = sorted({"/", "/help"} - assets)
        assert not missing, f"离线导航回退依赖的壳页面 / 与 /help 不在 SHELL_ASSETS: {missing}"

    def test_script_load_order_is_core_board_manage(self):
        html = (STATIC / "index.html").read_text(encoding="utf-8")
        srcs = re.findall(r'<script[^>]+src="(/static/app-(?:core|board|manage)\.js[^"]*)"', html)
        order = [re.search(r"app-(core|board|manage)", src).group(1) for src in srcs]
        assert order == ["core", "board", "manage"], (
            f"index.html 的三个应用脚本须按 core→board→manage 顺序加载,实际 {srcs}")

    def test_boot_has_single_call_site(self):
        sites = _boot_call_sites()
        assert len(sites) == 1, (
            f"webapp/static/*.js 中 boot() 调用点应恰有 1 处,实际 {len(sites)} 处: {sites}")


class TestShowAppTabResume:
    """showApp 从欢迎页进工作台时即时恢复页签(视图切换已去纵深转场,不再走 View Transition);
    进入后立刻切去其它页签,旧页签不得被任何延迟回调抢回。"""

    def _run_harness(self) -> dict:
        node = shutil.which("node")
        assert node, "需要 Node.js 运行前端回归驱动器(与 scripts/browser_smoke.mjs 同一运行时)"
        harness = Path(__file__).resolve().parent / "fixtures" / "showapp_vt_harness.mjs"
        proc = subprocess.run(
            [node, str(harness), str(STATIC / "app-core.js")],
            capture_output=True, text=True, encoding="utf-8", timeout=30,
        )
        assert proc.returncode == 0, f"前端回归驱动器失败:\n{proc.stderr or proc.stdout}"
        return json.loads(proc.stdout)

    def test_instant_view_switch_does_not_steal_tab(self):
        r = self._run_harness()["skip"]
        assert r["viewTransitions"] == [], f"视图切换不应再创建 View Transition: {r}"
        assert r["immediate"][-1] == "cases", (
            f"立刻切到 Case 管理后应停在 cases:switchTab 调用序列 {r['immediate']}")
        assert r["later"] == r["immediate"], (
            f"旧页签恢复不得在延迟后抢回:switchTab 调用序列 {r['later']}")
        assert r["storedTab"] == "cases", f"最终 sessionStorage.harness_tab={r['storedTab']},应为 cases"

    def test_normal_completion_still_restores_tab(self):
        r = self._run_harness()["finish"]
        assert r["viewTransitions"] == [], f"视图切换不应再创建 View Transition: {r}"
        assert r["immediate"] == ["settings"], f"应即时恢复设置页签: {r}"
        assert r["later"] == ["settings"], f"恢复后不应重复切页签: {r}"
        assert r["storedTab"] == "settings"

    def test_browser_smoke_3_15_waits_for_transition_and_reasserts_tab(self):
        """真实旅程 3.15:点击前先等 3.14 的过渡收场,settle 后再次断言最终停在 Case 管理。"""
        smoke = (STATIC.parents[1] / "scripts" / "browser_smoke.mjs").read_text(encoding="utf-8")
        block = smoke[smoke.index('await check("3.15"'):]
        block = block[:block.index('await gotoTab("settings")')]
        assert "waitFor(`__smoke.vtInFlight() === 0`" in block, "3.15 缺少等待 3.14 视图过渡收场的 waitFor"
        click_at = block.index("document.querySelector('.nav-item[data-tab=\"dashboard\"]').click()")
        wait_at = block.index("waitFor(`__smoke.vtInFlight() === 0`")
        assert wait_at < click_at, "必须先等过渡收场再同步连点页签"
        settle_at = block.index("await settle();")
        assert block.index('activeTab("cases")', settle_at) > settle_at, "settle 后必须再次断言停在 Case 管理页签"
