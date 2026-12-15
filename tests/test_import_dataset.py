"""scripts/import_dataset.py:CSV/JSON 摄取往返、校验失败退出码、真实资产零写入。"""

import importlib.util
import json
from pathlib import Path

import pytest
from harness import storage

PROJECT_ROOT = Path(__file__).resolve().parents[1]

_SPEC = importlib.util.spec_from_file_location(
    "import_dataset_cli", PROJECT_ROOT / "scripts" / "import_dataset.py")
cli = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(cli)

CSV_HEADER = ("segment_id,name,length_km,lane_count,"
              "capacity_per_lane,volume,speed,free_flow_speed")


def _write_csv(path: Path, *rows: str) -> Path:
    path.write_text("\n".join((CSV_HEADER, *rows)) + "\n", encoding="utf-8")
    return path


def _snapshot(data_dir: Path) -> dict:
    """真实 pipeline/data 的逐文件字节快照,用于断言「测试前后内容不变」。"""
    return {p.name: p.read_bytes() for p in data_dir.glob("*.json")}


@pytest.fixture
def isolated_data_dir(tmp_path, monkeypatch):
    """硬性隔离:storage.DATA_DIR 指到临时目录。

    conftest 的 hermetic_storage 只隔离 cases/evalsets/reports(注释自述
    「DATA_DIR 保持真实」),本文件的被测 CLI 是写通道——不隔离就会写进真实
    pipeline/data/、改变 /api/datasets 资产计数。收尾断言真实目录逐文件
    字节不变,即「全程零写入真实评测资产」。
    """
    real_dir = storage.DATA_DIR
    before = _snapshot(real_dir)
    target = tmp_path / "data"
    monkeypatch.setattr(storage, "DATA_DIR", target)
    yield target
    assert _snapshot(real_dir) == before


def _run_expect_reject(argv: list[str], capsys) -> str:
    with pytest.raises(SystemExit) as ei:
        cli.main(argv)
    assert ei.value.code == 2
    return capsys.readouterr().err


def _seg(**overrides) -> dict:
    seg = {"segment_id": "S-01", "name": "段", "length_km": 1.0, "lane_count": 2,
           "capacity_per_lane": 1600, "volume": 100, "speed": 40, "free_flow_speed": 60}
    seg.update(overrides)
    return seg


def test_import_csv_roundtrip(isolated_data_dir, tmp_path):
    csv_path = _write_csv(
        tmp_path / "sample.csv",
        "S-01,城东大道,3.2,4,1800,3000,45,60",
        "S-02,学府路,1.8,2,1700,,18,50",
        "S-03,长江路,4.5,6,1800,9200,22,60",
    )
    cli.main([str(csv_path), "--name", "import_demo", "--source", "外业采集",
              "--captured-at", "2026-10-01 08:00", "--description", "三路段样例"])

    segments = storage.load_dataset("import_demo")
    assert [s["segment_id"] for s in segments] == ["S-01", "S-02", "S-03"]
    assert segments[1]["volume"] is None  # CSV 空单元格 → 缺测形态
    datasets = {d["name"]: d for d in storage.list_datasets()}
    assert datasets["import_demo"]["source"] == "外业采集"
    assert datasets["import_demo"]["captured_at"] == "2026-10-01 08:00"
    doc = json.loads((isolated_data_dir / "import_demo.json").read_text(encoding="utf-8"))
    assert doc["dataset_id"] == "import_demo"
    assert doc["description"] == "三路段样例"
    assert "scenario" not in doc  # 未提供情景 → 顶层不带 scenario 键


def test_import_empty_segments_without_scenario(isolated_data_dir, tmp_path):
    """空 segments + 缺 scenario 的样例经同一通道往返(同 empty.json 形态)。"""
    json_path = tmp_path / "empty_sample.json"
    json_path.write_text('{"segments": []}', encoding="utf-8")
    cli.main([str(json_path), "--name", "empty_demo", "--source", "合成快照",
              "--captured-at", "2026-10-01 08:00"])

    assert storage.load_dataset("empty_demo") == []
    entry = {d["name"]: d for d in storage.list_datasets()}["empty_demo"]
    assert entry["source"] == "合成快照"
    assert entry["captured_at"] == "2026-10-01 08:00"
    assert entry["scenario"] is None  # list_datasets 对缺 scenario 键回 None
    doc = json.loads((isolated_data_dir / "empty_demo.json").read_text(encoding="utf-8"))
    assert "scenario" not in doc


def test_import_json_segments_and_scenario_passthrough(isolated_data_dir, tmp_path):
    """JSON 带 segments 与 scenario 时透传;--name 缺省取文件主干。"""
    json_path = tmp_path / "field_upload.json"
    payload = {
        "description": "外场设备直传",
        "scenario": {"tag": "现场标定", "insight": "外场设备直传的单段样例"},
        "segments": [{"segment_id": "R-1", "name": "测试段", "length_km": 1.0,
                      "lane_count": 2, "capacity_per_lane": 1600, "volume": 2000,
                      "speed": 40, "free_flow_speed": 60}],
    }
    json_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    cli.main([str(json_path), "--source", "外场设备", "--captured-at", "2026-10-02 09:30"])

    doc = json.loads((isolated_data_dir / "field_upload.json").read_text(encoding="utf-8"))
    assert doc["dataset_id"] == "field_upload"
    assert doc["description"] == "外场设备直传"
    assert doc["scenario"] == {"tag": "现场标定", "insight": "外场设备直传的单段样例"}
    assert storage.load_dataset("field_upload")[0]["segment_id"] == "R-1"


def test_reject_missing_field_reports_field(isolated_data_dir, tmp_path, capsys):
    json_path = tmp_path / "missing_field.json"
    seg = {"segment_id": "S-01", "name": "段", "length_km": 1.0, "lane_count": 2,
           "capacity_per_lane": 1600, "volume": 100, "speed": 40}
    json_path.write_text(json.dumps({"segments": [seg]}, ensure_ascii=False),
                         encoding="utf-8")

    err = _run_expect_reject(
        [str(json_path), "--name", "bad_missing", "--source", "x",
         "--captured-at", "2026-10-01 08:00"], capsys)
    assert "free_flow_speed" in err
    assert not (isolated_data_dir / "bad_missing.json").exists()  # 校验失败不落盘


def test_reject_negative_value_reports_field(isolated_data_dir, tmp_path, capsys):
    csv_path = _write_csv(tmp_path / "negative.csv",
                          "S-01,城东大道,3.2,4,1800,-5,45,60")

    err = _run_expect_reject(
        [str(csv_path), "--name", "bad_negative", "--source", "x",
         "--captured-at", "2026-10-01 08:00"], capsys)
    assert "volume" in err and "-5" in err
    assert not (isolated_data_dir / "bad_negative.json").exists()


def test_reject_duplicate_segment_id(isolated_data_dir, tmp_path, capsys):
    json_path = tmp_path / "dup.json"
    seg = {"segment_id": "S-01", "name": "段", "length_km": 1.0, "lane_count": 2,
           "capacity_per_lane": 1600, "volume": 100, "speed": 40, "free_flow_speed": 60}
    json_path.write_text(json.dumps({"segments": [seg, dict(seg)]}, ensure_ascii=False),
                         encoding="utf-8")

    err = _run_expect_reject(
        [str(json_path), "--name", "bad_dup", "--source", "x",
         "--captured-at", "2026-10-01 08:00"], capsys)
    assert "S-01" in err and "重复" in err
    assert not (isolated_data_dir / "bad_dup.json").exists()


def test_reject_unsafe_name(isolated_data_dir, tmp_path, capsys):
    csv_path = _write_csv(tmp_path / "ok.csv", "S-01,城东大道,3.2,4,1800,3000,45,60")

    err = _run_expect_reject([str(csv_path), "--name", "../evil", "--source", "x"], capsys)
    assert "非法数据集名" in err  # 复用 storage._safe_name 的白名单
    assert not (isolated_data_dir / "evil.json").exists()


@pytest.mark.parametrize(("raw", "type_name"), [
    ('{"segments": {"x": 1}}', "dict"),
    ('{"segments": "S-01"}', "str"),
    ('{"segments": null}', "NoneType"),
])
def test_reject_non_array_segments(isolated_data_dir, tmp_path, capsys, raw, type_name):
    """非数组 segments 不再被静默强转成 [],必须报错退出码 2 且不写空数据集。"""
    json_path = tmp_path / "bad_segments.json"
    json_path.write_text(raw, encoding="utf-8")

    err = _run_expect_reject(
        [str(json_path), "--name", "bad_segments", "--source", "x",
         "--captured-at", "2026-10-01 08:00"], capsys)
    assert "segments 必须是数组" in err
    assert f"实际 {type_name}" in err
    assert not list(isolated_data_dir.glob("*.json"))  # DATA_DIR 无新文件


def test_missing_segments_key_reports_only_missing_key(isolated_data_dir, tmp_path, capsys):
    json_path = tmp_path / "no_segments.json"
    json_path.write_text('{"description": "缺 segments"}', encoding="utf-8")

    err = _run_expect_reject(
        [str(json_path), "--name", "no_segments", "--source", "x",
         "--captured-at", "2026-10-01 08:00"], capsys)
    assert err.count("  - ") == 1
    assert "JSON 顶层缺 segments 键" in err
    assert "segments 必须是数组" not in err
    assert not list(isolated_data_dir.glob("*.json"))


@pytest.mark.parametrize("row", [
    "S-01,城东大道,3.2,4,1800,3,000,45,60",  # 千分位未加引号 → 错列
    "S-01,城东大道,3.2,4,1800,3000,45,60,",  # 行尾多一个逗号(空单元格也算一列)
])
def test_reject_csv_row_with_extra_columns(isolated_data_dir, tmp_path, capsys, row):
    csv_path = _write_csv(tmp_path / "extra_cols.csv", row)

    err = _run_expect_reject(
        [str(csv_path), "--name", "bad_cols", "--source", "x",
         "--captured-at", "2026-10-01 08:00"], capsys)
    assert "CSV 第 2 行: 比表头多 1 列" in err
    assert not (isolated_data_dir / "bad_cols.json").exists()


def test_csv_commas_only_blank_line_skipped(isolated_data_dir, tmp_path):
    empty_row = "," * (len(CSV_HEADER.split(",")) - 1)  # 与表头同列数的全空单元格
    csv_path = _write_csv(
        tmp_path / "commas.csv",
        "S-01,城东大道,3.2,4,1800,3000,45,60",
        empty_row,
        "S-02,学府路,1.8,2,1700,,18,50",
    )
    assert cli.main([str(csv_path), "--name", "commas_ok", "--source", "x",
                     "--captured-at", "2026-10-01 08:00"]) is None
    assert [s["segment_id"] for s in storage.load_dataset("commas_ok")] == ["S-01", "S-02"]


@pytest.mark.parametrize(("field", "value", "expected"), [
    ("lane_count", 0, "必须是不小于 1 的整数"),
    ("lane_count", 2.5, "必须是不小于 1 的整数"),
    ("lane_count", 2.0, "必须是不小于 1 的整数,实际 2.0"),
    ("capacity_per_lane", 0, "必须大于 0"),
    ("free_flow_speed", 0, "必须大于 0"),
])
def test_reject_invalid_numeric_bounds(
        isolated_data_dir, tmp_path, capsys, field, value, expected):
    json_path = tmp_path / "bad_num.json"
    json_path.write_text(json.dumps({"segments": [_seg(**{field: value})]},
                                    ensure_ascii=False), encoding="utf-8")

    err = _run_expect_reject(
        [str(json_path), "--name", "bad_num", "--source", "x",
         "--captured-at", "2026-10-01 08:00"], capsys)
    assert field in err
    assert expected in err
    assert not (isolated_data_dir / "bad_num.json").exists()


def test_volume_zero_is_valid(isolated_data_dir, tmp_path):
    json_path = tmp_path / "zero_volume.json"
    json_path.write_text(json.dumps({"segments": [_seg(volume=0)]}, ensure_ascii=False),
                         encoding="utf-8")
    assert cli.main([str(json_path), "--name", "zero_volume", "--source", "x",
                     "--captured-at", "2026-10-01 08:00"]) is None
    assert storage.load_dataset("zero_volume")[0]["volume"] == 0


def test_reject_non_utf8_csv(isolated_data_dir, tmp_path, capsys):
    csv_path = tmp_path / "gbk.csv"
    csv_path.write_bytes((CSV_HEADER + "\nS-01,城东大道,3.2,4,1800,3000,45,60\n").encode("gbk"))

    err = _run_expect_reject(
        [str(csv_path), "--name", "gbk_csv", "--source", "x",
         "--captured-at", "2026-10-01 08:00"], capsys)
    assert "编码" in err
    assert not (isolated_data_dir / "gbk_csv.json").exists()


def test_reject_non_utf8_json(isolated_data_dir, tmp_path, capsys):
    json_path = tmp_path / "gbk.json"
    payload = {"segments": [_seg(name="城东大道")]}
    json_path.write_bytes(json.dumps(payload, ensure_ascii=False).encode("gbk"))

    err = _run_expect_reject(
        [str(json_path), "--name", "gbk_json", "--source", "x",
         "--captured-at", "2026-10-01 08:00"], capsys)
    assert "编码" in err
    assert not (isolated_data_dir / "gbk_json.json").exists()


def test_accept_json_with_utf8_bom(isolated_data_dir, tmp_path):
    json_path = tmp_path / "bom.json"
    payload = {"segments": [_seg()]}
    json_path.write_bytes(b"\xef\xbb\xbf" + json.dumps(payload, ensure_ascii=False).encode("utf-8"))
    assert cli.main([str(json_path), "--name", "bom_ok", "--source", "x",
                     "--captured-at", "2026-10-01 08:00"]) is None
    assert storage.load_dataset("bom_ok")[0]["segment_id"] == "S-01"


@pytest.mark.parametrize("value", [123, ["2026-10-01 08:00"]])
def test_reject_json_captured_at_non_string(
        isolated_data_dir, tmp_path, capsys, value):
    json_path = tmp_path / "bad_captured.json"
    payload = {"segments": [_seg()], "captured_at": value}
    json_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    err = _run_expect_reject(
        [str(json_path), "--name", "bad_captured", "--source", "x"], capsys)
    assert "captured_at 必须是字符串" in err
    assert not (isolated_data_dir / "bad_captured.json").exists()


@pytest.mark.parametrize("value", [
    "昨天早上", "2026-13-45 99:99", "2026-10-01T08:00",
    "2026-10-01 08:00:00", "2026-1-1 8:00", "",
])
def test_reject_invalid_captured_at_flag(isolated_data_dir, tmp_path, capsys, value):
    csv_path = _write_csv(tmp_path / "ok.csv", "S-01,城东大道,3.2,4,1800,3000,45,60")

    err = _run_expect_reject(
        [str(csv_path), "--name", "bad_time", "--source", "x",
         "--captured-at", value], capsys)
    assert "--captured-at" in err
    assert (repr(value) in err) or (value and value in err)
    assert not (isolated_data_dir / "bad_time.json").exists()


def test_captured_at_flag_empty_does_not_fall_back_to_json(
        isolated_data_dir, tmp_path, capsys):
    json_path = tmp_path / "flag_empty.json"
    payload = {"segments": [_seg()], "captured_at": "2026-10-01 08:00"}
    json_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    err = _run_expect_reject(
        [str(json_path), "--name", "flag_empty", "--source", "x",
         "--captured-at", ""], capsys)
    assert "--captured-at" in err
    assert not (isolated_data_dir / "flag_empty.json").exists()


@pytest.mark.parametrize("value", ["不是时间", ""])
def test_reject_invalid_json_captured_at(isolated_data_dir, tmp_path, capsys, value):
    json_path = tmp_path / "bad_json_time.json"
    payload = {"segments": [_seg()], "captured_at": value}
    json_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    err = _run_expect_reject(
        [str(json_path), "--name", "bad_json_time", "--source", "x"], capsys)
    assert "JSON 内" in err
    assert (repr(value) in err) or (value and value in err)
    assert not (isolated_data_dir / "bad_json_time.json").exists()


def test_valid_json_captured_at_written_verbatim(isolated_data_dir, tmp_path):
    json_path = tmp_path / "good_json_time.json"
    payload = {"segments": [_seg()], "captured_at": "2026-10-01 08:00"}
    json_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    assert cli.main([str(json_path), "--name", "good_json_time", "--source", "x"]) is None
    doc = json.loads((isolated_data_dir / "good_json_time.json").read_text(encoding="utf-8"))
    assert doc["captured_at"] == "2026-10-01 08:00"
