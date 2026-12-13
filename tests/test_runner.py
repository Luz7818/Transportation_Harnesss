"""harness.runner:重放引擎的崩溃捕获、判分容错与统计汇总。"""

import importlib.util
import json
import sys
from dataclasses import replace
from pathlib import Path

import pytest
from harness import storage
from harness.models import CheckSpec, ReplayCase
from harness.runner import ReplayRunner

PROJECT_ROOT = Path(__file__).resolve().parents[1]


def _load_default_evalset():
    return storage.load_evalset("evalset_v1"), storage.load_evalset_cases("evalset_v1")


def test_run_case_captures_crash_as_error(hermetic_storage):
    """管线抛异常不应中断评测,而是作为被观测行为进入 CaseResult。"""
    runner = ReplayRunner()
    cases = storage.load_evalset_cases("evalset_v1")
    crash_case = next(c for c in cases if c.dataset_name == "empty")

    def boom(_segments):
        raise ZeroDivisionError("division by zero")

    result = runner.run_case("vX", boom, crash_case)
    assert result.passed is False
    assert "ZeroDivisionError" in result.error


def test_run_evalset_aggregates(hermetic_storage):
    from pipeline.versions import PIPELINES

    evalset, cases = _load_default_evalset()
    er = ReplayRunner().run_evalset("v2", PIPELINES["v2"], evalset, cases)
    assert er.total == 13
    assert er.passed_count == 13
    assert er.accuracy == 1.0
    assert er.label_stats["阈值错误"] == {"passed": 4, "total": 4}
    assert sum(st["total"] for st in er.label_stats.values()) == 13
    assert all(r.duration_ms >= 0 for r in er.results)
    assert er.timestamp  # ISO 时间戳已生成


def test_run_evalset_empty_cases_yields_zero_accuracy(hermetic_storage):
    evalset, cases = _load_default_evalset()
    er = ReplayRunner().run_evalset("v2", lambda s: {}, evalset, [])
    assert er.total == 0 and er.accuracy == 0.0


def test_judge_exception_becomes_failed_check_and_run_continues(hermetic_storage, capsys):
    """判分器自身抛异常不许穿出 run_case 中断整轮评测:该检查判失败(明细可见、落服务端日志),
    同一轮里排在其后的 case 照常判分。"""
    from pipeline.versions import PIPELINES

    broken = ReplayCase(
        case_id="rc-judge-boom", title="判分器会在它上面抛异常的 case", label="测试",
        dataset_name="base",
        checks=[CheckSpec(type="no_crash"),
                CheckSpec(type="classify", segment="S-01", expected="畅通"),
                CheckSpec(type="metric", segment="S-01", field="saturation", expected=0.78, tol=0.01)],
    )
    calls = 0

    def analyze(segments):
        nonlocal calls
        calls += 1
        if calls == 1:  # 只有第一条 case 的管线输出把 segments 写成 None,RuleJudge 遍历即抛 TypeError
            return {"segments": None}
        return PIPELINES["v2"](segments)

    evalset = storage.load_evalset("evalset_v1")
    er = ReplayRunner().run_evalset(
        "v2", analyze, evalset, [broken, *storage.load_evalset_cases("evalset_v1")])

    first = er.results[0]
    assert first.case_id == broken.case_id
    assert first.error is None and first.passed is False and first.score == 0.333
    by_type = {c.type: c for c in first.checks}
    assert by_type["no_crash"].passed is True            # 管线确实正常返回了
    for check in (by_type["classify"], by_type["metric"]):
        assert check.passed is False and check.detail.startswith("判分器异常")
    for token in ("classify", "S-01", "畅通", "0.01"):           # 规则摘要:类型/路段/期望/容差
        assert token in by_type["classify"].detail
    for token in ("metric", "S-01", "saturation", "0.78", "0.01"):  # 类型/路段/字段/期望/容差
        assert token in by_type["metric"].detail
    assert er.total == 14 and er.passed_count == 13      # 其后 13 条照常判分
    assert all(r.passed for r in er.results[1:])
    assert "[harness] 判分器异常" in capsys.readouterr().out    # 降级必须可见:服务端日志


def test_handwritten_case_typo_fails_only_that_check(hermetic_storage, capsys):
    """手写 case 的 expected/tol 类型笔误:同样只让该检查判失败,不穿出 run_case。"""
    from pipeline.versions import PIPELINES

    typo = ReplayCase(
        case_id="rc-typo", title="期望值与容差的类型写错", label="测试", dataset_name="base",
        checks=[CheckSpec(type="no_crash"),
                CheckSpec(type="metric", segment="S-02", field="saturation", expected="九一"),
                CheckSpec(type="metric", segment="S-02", field="saturation", expected=0.91, tol="0.01")],
    )
    result = ReplayRunner().run_case("v2", PIPELINES["v2"], typo)
    assert result.passed is False and result.error is None
    ok, bad_expected, bad_tol = result.checks
    assert ok.passed is True
    for check in (bad_expected, bad_tol):
        assert check.passed is False and check.detail.startswith("判分器异常")
        assert "saturation" in check.detail
    assert "[harness] 判分器异常" in capsys.readouterr().out


def test_dataset_unreadable_error_hides_absolute_path(hermetic_storage, tmp_path, monkeypatch):
    """数据集文件不存在/不可读:error 统一改写成「数据集不存在或不可读: 名称」,不把异常消息里的
    服务器绝对路径带进报告;其余异常(加载器抛的非 OSError 异常、管线自己抛的任何异常)仍保持
    「类型: 消息」,且只判失败这一条 case,不穿出 run_evalset 打断整轮评测。"""
    case = ReplayCase(case_id="rc-data", title="t", label="l", dataset_name="base",
                      checks=[CheckSpec(type="no_crash")])
    runner = ReplayRunner()

    monkeypatch.setattr(storage, "DATA_DIR", tmp_path / "no_such_dir")  # 文件不存在:真的 FileNotFoundError
    missing = runner.run_case("vX", lambda segments: {}, case)
    assert missing.error == "数据集不存在或不可读: base"
    assert missing.passed is False and missing.checks[0].detail == "管线崩溃"

    # 加载器自己抛的非 OSError 异常(非法数据集名 / JSON 半截 / 非 UTF-8 / 缺 segments 键 / 顶层非对象):
    # 消息里没有服务器绝对路径,保持「类型: 消息」,同样只判失败这一条 case —— 不穿出 run_evalset 打断整轮
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    (data_dir / "good.json").write_text('{"segments": []}', encoding="utf-8")
    (data_dir / "half.json").write_text('{"segments": [{"segment_id": "S-01", "speed": ', encoding="utf-8")
    (data_dir / "gbk.json").write_bytes('{"description": "路段描述"}'.encode("gbk"))
    (data_dir / "noseg.json").write_text('{"description": "缺 segments 键"}', encoding="utf-8")
    (data_dir / "toplist.json").write_text("[]", encoding="utf-8")
    monkeypatch.setattr(storage, "DATA_DIR", data_dir)
    good = replace(case, case_id="rc-good", dataset_name="good")

    for name, exc_type in (("base.json", ValueError), ("half", json.JSONDecodeError),
                           ("gbk", UnicodeDecodeError), ("noseg", KeyError), ("toplist", TypeError)):
        with pytest.raises(exc_type) as raised:  # 真的加载器 + 真的坏文件:这个资产抛的确实是这种异常
            storage.load_dataset(name)
        er = runner.run_evalset("vX", lambda segments: {}, {"evalset_id": "e"},
                                [replace(case, case_id="rc-bad", dataset_name=name), good])
        failed = er.results[0]
        assert failed.error == f"{exc_type.__name__}: {raised.value}"
        assert failed.passed is False and failed.checks[0].detail == "管线崩溃"
        assert str(data_dir) not in failed.error
        assert er.total == 2 and er.passed_count == 1 and er.results[1].passed is True  # 其后的 case 照常判分

    def deny(name):  # 不可读:PermissionError 的消息同样带绝对路径
        raise PermissionError(13, "Permission denied", str(tmp_path / "pipeline" / "data" / f"{name}.json"))

    monkeypatch.setattr(storage, "load_dataset", deny)
    unreadable = runner.run_case("vX", lambda segments: {}, case)
    assert unreadable.error == "数据集不存在或不可读: base"

    monkeypatch.setattr(storage, "load_dataset", lambda name: [])

    def timed_out(_segments):  # TimeoutError 也是 OSError 子类,但它出自管线:不是数据集的问题
        raise TimeoutError("upstream timed out")

    assert runner.run_case("vX", timed_out, case).error == "TimeoutError: upstream timed out"


def test_run_eval_cli_exits_on_empty_evalset(hermetic_storage, monkeypatch):
    """评测 CLI(scripts/run_eval.py)对空评测集非零退出、不归档 0/0 报告,与 API 边界同一口径。
    进程内断言 sys.exit(消息)(真实进程里即退出码 1);按 tests/test_import_dataset.py 的口径加载脚本。"""
    (hermetic_storage["evalsets"] / "evalset_empty.json").write_text(json.dumps({
        "evalset_id": "evalset_empty", "description": "没有任何 replaycase", "case_ids": []}),
        encoding="utf-8")
    spec = importlib.util.spec_from_file_location(
        "run_eval_cli", PROJECT_ROOT / "scripts" / "run_eval.py")
    cli = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(cli)
    monkeypatch.setattr(sys, "argv", ["run_eval.py", "--version", "v2", "--evalset", "evalset_empty"])

    with pytest.raises(SystemExit) as exc_info:
        cli.main()
    assert "evalset_empty" in str(exc_info.value.code) and "为空" in str(exc_info.value.code)
    assert list(hermetic_storage["reports"].iterdir()) == []   # 没有归档任何报告
