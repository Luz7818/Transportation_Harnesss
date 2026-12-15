"""harness.storage:路径安全、case 沉淀/删除与评测集清单一致性、原子写。"""

import json
from pathlib import Path

import pytest
from harness import storage
from harness.models import ReplayCase


def test_safe_label_neutralizes_path_chars():
    cleaned = storage.safe_label('../../etc')
    assert "/" not in cleaned and "\\" not in cleaned  # 无法构造路径分隔
    assert storage.safe_label("  ") == "未分类"
    cleaned2 = storage.safe_label('阈值/错误:*?"<>|')
    assert set(cleaned2) & set('/\\:*?"<>|') == set()


def test_safe_name_rejects_traversal():
    for bad in ("../secret", "a/b", "", "a b", "x" * 200, ".."):
        with pytest.raises(ValueError):
            storage._safe_name(bad)
    assert storage._safe_name("evalset_v1") == "evalset_v1"
    assert storage._safe_name("evalset_scenario_rain") == "evalset_scenario_rain"


def test_load_dataset_rejects_traversal():
    with pytest.raises(ValueError):
        storage.load_dataset("../../webapp/auth")


def test_load_evalset_rejects_traversal():
    with pytest.raises(ValueError):
        storage.load_evalset("../../webapp/auth")


def test_save_load_delete_case_roundtrip(hermetic_storage):
    case = ReplayCase(case_id="rc-9001", title="t", label="新标签",
                      dataset_name="base")
    path = storage.save_case(case)
    assert path.exists()
    loaded = storage.load_case("rc-9001")
    assert loaded == case

    assert storage.delete_case("rc-9001") is True
    assert storage.load_case("rc-9001") is None
    assert storage.delete_case("rc-9001") is False  # 幂等


def test_delete_case_removes_from_all_evalsets(hermetic_storage):
    """删除 case 必须同步清理评测集清单,避免悬空引用导致后续评测崩溃。"""
    case = ReplayCase(case_id="rc-9002", title="t", label="阈值错误", dataset_name="base")
    storage.save_case(case)
    assert storage.add_case_to_evalset("rc-9002", "evalset_v1") is True   # 新加入
    assert storage.add_case_to_evalset("rc-9002", "evalset_v1") is False  # 重复加入被拒
    storage.add_case_to_evalset("rc-9002", "evalset_scenario_rain")

    storage.delete_case("rc-9002")
    for name in ("evalset_v1", "evalset_scenario_rain"):
        manifest = storage.load_evalset(name)
        assert "rc-9002" not in manifest["case_ids"]


def test_load_evalset_cases_raises_on_missing_reference(hermetic_storage):
    manifest_path = hermetic_storage["evalsets"] / "evalset_v1.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["case_ids"].append("rc-4040")
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
    with pytest.raises(KeyError):
        storage.load_evalset_cases("evalset_v1")


def test_list_evalsets_and_datasets(hermetic_storage):
    evalsets = {e["evalset_id"]: e for e in storage.list_evalsets()}
    assert evalsets["evalset_v1"]["case_count"] == 13
    assert evalsets["evalset_scenario_rain"]["case_count"] == 3

    datasets = {d["name"]: d for d in storage.list_datasets()}
    assert {"base", "rain_peak", "incident", "evening_peak",
            "missing_volume", "empty"} <= set(datasets)
    # 溯源字段贯通:只验结构存在性与非空,不把内容值钉进测试
    for name in ("base", "rain_peak", "incident", "evening_peak",
                 "missing_volume", "empty"):
        assert datasets[name]["source"], name
        assert datasets[name]["captured_at"], name


def test_atomic_write_leaves_no_tmp(hermetic_storage):
    case = ReplayCase(case_id="rc-9003", title="t", label="边界处理", dataset_name="base")
    path = storage.save_case(case)
    assert not path.with_suffix(".json.tmp").exists()
    json.loads(path.read_text(encoding="utf-8"))  # 写出的是完整合法 JSON


def test_list_endpoints_skip_corrupt_files(hermetic_storage, tmp_path, monkeypatch, capsys):
    """单个损坏资产文件不得毒化列表读路径;坏文件被跳过并收集,落 warn 日志。"""
    bad_case = hermetic_storage["cases"] / "坏" / "broken.json"
    bad_case.parent.mkdir(parents=True, exist_ok=True)
    bad_case.write_text("{half", encoding="utf-8")
    (hermetic_storage["evalsets"] / "broken.json").write_text("{half", encoding="utf-8")
    (hermetic_storage["reports"] / "report_broken.json").write_text("{half", encoding="utf-8")
    (hermetic_storage["reports"] / "evolution_broken.json").write_text(
        "{half", encoding="utf-8")
    data_dir = tmp_path / "datasets"
    data_dir.mkdir()
    (data_dir / "good.json").write_text(json.dumps({
        "description": "ok", "segments": [], "captured_at": "2026-01-01", "source": "test"}),
        encoding="utf-8")
    (data_dir / "bad.json").write_text("{half", encoding="utf-8")
    monkeypatch.setattr(storage, "DATA_DIR", data_dir)

    cases = storage.load_cases()
    valid_files = [p for p in hermetic_storage["cases"].glob("*/*.json") if p != bad_case]
    assert len(cases) == len(valid_files) == 17
    assert all(c.case_id != "broken" for c in cases)
    evalsets = storage.list_evalsets()
    assert {e["evalset_id"] for e in evalsets} >= {"evalset_v1", "evalset_scenario_rain"}
    assert all(e["evalset_id"] != "broken" for e in evalsets)
    datasets = storage.list_datasets()
    assert [d["name"] for d in datasets] == ["good"]
    assert storage.list_reports() == []
    assert storage.list_evolutions() == []

    corrupt = {Path(p).name for p in storage.corrupt_files()}
    assert corrupt >= {"broken.json", "report_broken.json", "evolution_broken.json", "bad.json"}
    out = capsys.readouterr().out
    assert "[warn]" in out and "broken.json" in out


def test_save_report_same_second_does_not_overwrite(hermetic_storage):
    """同评测集/同版本/同秒的两份报告各有唯一 ID,互不覆盖。"""
    payload = {"timestamp": "2026-12-16T00:00:00", "version": "v2",
               "evalset_id": "evalset_v1", "accuracy": 1.0,
               "passed_count": 13, "total": 13, "results": []}
    p1 = storage.save_report("v2", dict(payload, evalset_id="evalset_A"))
    p2 = storage.save_report("v2", dict(payload, evalset_id="evalset_B"))
    assert p1 != p2 and p1.exists() and p2.exists()
    assert len(list(hermetic_storage["reports"].glob("report_*.json"))) == 2
    assert json.loads(p1.read_text(encoding="utf-8"))["evalset_id"] == "evalset_A"
    assert json.loads(p2.read_text(encoding="utf-8"))["evalset_id"] == "evalset_B"
    assert {r["report_id"] for r in storage.list_reports()} == {p1.stem, p2.stem}


def test_save_evolution_summary_same_second_does_not_overwrite(hermetic_storage):
    payload = {"timestamp": "20261216_000000", "evolution_id": "evolution_20261216_000000",
               "evalset_id": "evalset_v1", "rounds": []}
    p1 = storage.save_evolution_summary(dict(payload, evalset_id="a"))
    p2 = storage.save_evolution_summary(dict(payload, evalset_id="b"))
    assert p1 != p2 and p1.exists() and p2.exists()
    assert len(storage.list_evolutions()) == 2
    doc1 = json.loads(p1.read_text(encoding="utf-8"))
    doc2 = json.loads(p2.read_text(encoding="utf-8"))
    assert doc1["evolution_id"] == p1.stem and doc2["evolution_id"] == p2.stem
    assert {doc1["evalset_id"], doc2["evalset_id"]} == {"a", "b"}


def test_concurrent_save_report_unique_and_safe(hermetic_storage):
    import threading

    errors, paths = [], []
    payload = {"timestamp": "2026-12-16T00:00:00", "version": "v2",
               "evalset_id": "evalset_v1", "accuracy": 1.0,
               "passed_count": 1, "total": 1, "results": [], "blob": "x" * 50000}
    barrier = threading.Barrier(4)

    def worker(i):
        barrier.wait()
        try:
            for j in range(2):
                paths.append(storage.save_report("v2", dict(payload, seq=i * 10 + j)))
        except Exception as exc:  # noqa: BLE001 — 收集并发写异常用于断言
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors, errors
    assert len(paths) == 8 and len({p.stem for p in paths}) == 8
    assert len(list(hermetic_storage["reports"].glob("report_*.json"))) == 8
    assert not list(hermetic_storage["reports"].glob("*.tmp"))


def test_delete_case_keeps_case_when_manifest_write_fails(hermetic_storage, monkeypatch):
    """先更新清单再删文件:清单写失败时不得留下已删 case 的悬空引用。"""
    case = ReplayCase(case_id="rc-9004", title="t", label="阈值错误", dataset_name="base")
    path = storage.save_case(case)
    storage.add_case_to_evalset("rc-9004", "evalset_v1")

    real_write = storage._write_json
    attempted = []

    def failing_write(target, payload):
        attempted.append(target)
        raise OSError("simulated disk error")

    monkeypatch.setattr(storage, "_write_json", failing_write)
    with pytest.raises(OSError):
        storage.delete_case("rc-9004")
    monkeypatch.setattr(storage, "_write_json", real_write)
    assert attempted, "应尝试写评测集清单"
    assert path.exists(), "清单更新失败时 case 文件必须保留"
    assert "rc-9004" in storage.load_evalset("evalset_v1")["case_ids"]
