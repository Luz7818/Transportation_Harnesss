"""看板前端逻辑回归(app-board.js):跑真实脚本于 Node vm 桩,钉住基线/快捷对比/详情竞态。"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

STATIC = Path(__file__).resolve().parents[1] / "webapp" / "static"
HARNESS = Path(__file__).resolve().parent / "fixtures" / "board_logic_harness.mjs"


def _run_harness() -> dict:
    node = shutil.which("node")
    assert node, "需要 Node.js 运行前端回归驱动器"
    proc = subprocess.run(
        [node, str(HARNESS), str(STATIC / "app-board.js")],
        capture_output=True, text=True, encoding="utf-8", timeout=30,
    )
    assert proc.returncode == 0, f"前端回归驱动器失败:\n{proc.stderr or proc.stdout}"
    return json.loads(proc.stdout)


class TestBaselineDiff:
    def test_latest_report_is_current_baseline_does_not_self_compare(self):
        """最新报告本身就是当前基线版本时不得回退拿旧版本报告冒充基线(对比页给出仅基线报告降级句)。"""
        r = _run_harness()["baseline"]
        assert r["baseIsNull"], "最新报告即当前基线时 findBaselineReport 应返回 null"
        assert r["diffIsNull"], "最新报告即当前基线时 baselineDiffFor 应返回 null"
        main = r["compareMainLatestBaseline"]
        assert "较基线 v1" not in main, f"最新 v2 即当前基线 v2 却写「较基线 v1」:{main}"
        assert "仅基线报告" in main and "不进行同版本自比" in main, (
            f"对比页应给出仅基线报告降级句:{main}")

    def test_fallback_report_not_called_baseline_when_baseline_version_missing(self):
        """所选基线 v3 无报告、回退到更早的 v1 报告时应称「较上一份报告」而非「较基线」。"""
        r = _run_harness()["baseline"]
        main = r["compareMainFallback"]
        assert "较上一份报告 v1" in main, f"回退报告未标为上一份报告:{main}"
        assert "较基线 v1" not in main, f"回退报告仍被称作基线:{main}"
        detail = r["fallbackDetailHtml"]
        assert "较上一份报告 v1" in detail and "较基线 v1" not in detail, (
            "报告详情基线胶囊在回退时仍标「较基线 v1」")


class TestQuickCompareEvalset:
    def test_quick_compare_filters_by_evalset(self):
        """快捷对比不得跨评测集取候选;报告详情按钮透传报告所属评测集。"""
        r = _run_harness()["quickCompare"]
        assert r["versionPreset"] == {"a": "b_v2", "b": "b_v3"}, (
            f"版本卡对比应只在当前评测集 B 内取候选:{r['versionPreset']}")
        assert r["reportPreset"] == {"a": "b_v3", "b": "b_v3_old"}, (
            f"报告对比应只在报告所属评测集 B 内取最新同版本报告:{r['reportPreset']}")
        assert r["explicitPreset"] == {"a": "b_v3", "b": "b_v3_old"}, (
            f"显式传入评测集时也应按该评测集过滤:{r['explicitPreset']}")
        assert "quickCompare('b_v3_old', 'evalset_B')" in r["detailHtml"], (
            "报告详情「与最新版本对比」按钮未透传报告所属评测集")

    def test_quick_compare_without_same_evalset_candidates_toasts_and_sets_no_preset(self):
        """当前评测集无候选时给明确 toast,绝不把跨评测集 preset 写入 sessionStorage。"""
        r = _run_harness()["quickCompare"]
        assert r["missingSetVersionPreset"] is None, (
            f"当前评测集无报告时仍写入跨集 preset:{r['missingSetVersionPreset']}")
        assert r["missingSetVersionToasts"] and r["missingSetVersionToasts"][-1]["isErr"], (
            f"当前评测集无报告时应给明确错误 toast:{r['missingSetVersionToasts']}")
        assert r["missingSetReportPreset"] is None, (
            f"报告不属于当前评测集时仍写入跨集 preset:{r['missingSetReportPreset']}")
        assert r["missingSetReportToasts"] and r["missingSetReportToasts"][-1]["isErr"], (
            f"报告不在当前评测集时应给明确错误 toast:{r['missingSetReportToasts']}")


class TestDashOverviewRace:
    def test_dash_overview_invalidates_inflight_report_detail(self):
        """切回总览后,在途报告详情请求(成功/失败)不得覆盖总览工作区与结论。"""
        r = _run_harness()["dashOverviewRace"]
        s = r["success"]
        assert s["overviewHtmlHasLoop"] and not s["overviewIsDetail"], "dashOverview 应渲染总览"
        assert s["afterResolveStillOverview"] and not s["afterResolveHasDetail"], (
            "迟到成功的报告详情覆盖了已切回的总览工作区")
        assert not s["conclusionChanged"], (
            f"迟到成功的报告详情改写了结论:{s['afterResolveConclusion']}")
        f = r["failure"]
        assert f["afterRejectStillOverview"] and not f["afterRejectHasErrorCard"], (
            "迟到失败的报告详情在总览工作区写入了加载失败卡片")
        assert not f["conclusionChanged"], (
            f"迟到失败的报告详情改写了结论:{f['afterRejectConclusion']}")

    def test_render_dashboard_bumps_report_seq(self):
        """renderDashboard 重绘看板也应递增 reportSeq,使旧详情请求失效。"""
        r = _run_harness()["dashOverviewRace"]
        assert r["seqAfterRenderDashboard"] > r["renderDashboardSeqBefore"], (
            f"renderDashboard 未递增 reportSeq:{r['renderDashboardSeqBefore']} → {r['seqAfterRenderDashboard']}")
