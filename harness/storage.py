"""本地存储:replaycase 库(cases/)、评测集清单(evalsets/)、数据集(pipeline/data/)、报告(reports/)。

cases 按失败标签分目录存放,一个 case 一个 JSON 文件,便于人工浏览与 git 管理。
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import secrets
import threading
from pathlib import Path

from harness.models import ReplayCase
from harness.paths import PROJECT_ROOT

CASES_DIR = PROJECT_ROOT / "cases"
EVALSETS_DIR = PROJECT_ROOT / "evalsets"
DATA_DIR = PROJECT_ROOT / "pipeline" / "data"
REPORTS_DIR = PROJECT_ROOT / "reports"

# 写文件互斥锁(可重入):FastAPI 的同步端点跑在线程池里,并发写必须串行化;
# 外层接口持锁时内部 _write_json 仍可重入同一把锁
_LOCK = threading.RLock()

# 资产读取容错(B5):损坏文件被跳过并登记,首次发现时落 [warn] 日志
_CORRUPT: set[str] = set()
_LOGGED: set[str] = set()
_CORRUPT_LOCK = threading.Lock()

# 标签会用作目录名,过滤文件系统/路径注入风险字符
_UNSAFE_CHARS = re.compile(r'[\\/:*?"<>|\r\n\t]')

# 数据集/评测集/报告等名称直接拼进文件路径(HTTP 入参可达),只放行安全字符,
# 从源头杜绝 ../ 路径穿越读取任意 JSON
_SAFE_NAME = re.compile(r"^[A-Za-z0-9_\-\u4e00-\u9fff]+$")


def _safe_name(name: str, kind: str = "名称") -> str:
    """校验用作文件名的标识符(数据集/评测集/报告 ID),非法即抛 ValueError。"""
    name = str(name).strip()
    if not name or len(name) > 128 or not _SAFE_NAME.fullmatch(name):
        raise ValueError(f"非法{kind}: {name!r}")
    return name


def _read_json(path: Path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def _record_corrupt(path: Path, exc: Exception) -> None:
    """登记损坏资产文件;同一路径只落一次 [warn],避免拨测刷屏。"""
    key = str(path)
    with _CORRUPT_LOCK:
        _CORRUPT.add(key)
        first = key not in _LOGGED
        if first:
            _LOGGED.add(key)
    if first:
        print(f"[warn] 跳过损坏资产文件 {path}: {type(exc).__name__}: {exc}")


def corrupt_files() -> list[str]:
    """已发现的损坏资产文件路径(排序)。"""
    with _CORRUPT_LOCK:
        return sorted(_CORRUPT)


def corrupt_case_count() -> int:
    """已发现的损坏 case 文件数(/api/health 的 case_corrupt)。"""
    with _CORRUPT_LOCK:
        items = list(_CORRUPT)
    count = 0
    for item in items:
        try:
            if Path(item).is_relative_to(CASES_DIR):
                count += 1
        except (OSError, ValueError):
            pass
    return count


def _write_json(path: Path, payload) -> None:
    """原子写入:每线程独立临时文件 + 可重入锁,避免并发/中断导致半截或竞争。"""
    with _LOCK:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(
            f"{path.name}.{os.getpid()}.{threading.get_ident()}.{secrets.token_hex(4)}.tmp")
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False, indent=2)
            os.replace(tmp, path)
        finally:
            with contextlib.suppress(OSError):
                tmp.unlink(missing_ok=True)


def safe_label(label: str) -> str:
    """把失败标签净化成可安全用作目录名的字符串。"""
    cleaned = _UNSAFE_CHARS.sub("_", str(label).strip()).strip(". ")
    return cleaned or "未分类"


def load_cases() -> list[ReplayCase]:
    """扫描 cases/ 下全部 replaycase,按 case_id 排序返回;损坏文件跳过并登记。"""
    cases = []
    for p in sorted(CASES_DIR.glob("*/*.json")):
        try:
            cases.append(ReplayCase.from_dict(_read_json(p)))
        except (json.JSONDecodeError, OSError, ValueError, TypeError, KeyError,
                AttributeError) as exc:
            _record_corrupt(p, exc)
    return sorted(cases, key=lambda c: c.case_id)


def load_case(case_id: str) -> ReplayCase | None:
    for case in load_cases():
        if case.case_id == case_id:
            return case
    return None


def delete_case(case_id: str) -> bool:
    """删除一条 replaycase,并同步从所有评测集清单中移除;case 不存在返回 False。

    先更新评测集清单再删文件:清单写失败时 case 文件保留,不会留下悬空引用。
    """
    with _LOCK:
        target = None
        for path in CASES_DIR.glob("*/*.json"):
            if path.stem == case_id:
                target = path
                break
        if target is None:
            return False
        updates = []
        for manifest_path in sorted(EVALSETS_DIR.glob("*.json")):
            try:
                payload = _read_json(manifest_path)
            except (json.JSONDecodeError, OSError, AttributeError, TypeError, ValueError) as exc:
                _record_corrupt(manifest_path, exc)
                continue
            if (isinstance(payload, dict) and isinstance(payload.get("case_ids"), list)
                    and case_id in payload["case_ids"]):
                payload["case_ids"] = [c for c in payload["case_ids"] if c != case_id]
                updates.append((manifest_path, payload))
        for manifest_path, payload in updates:
            _write_json(manifest_path, payload)
        target.unlink()
    return True


def save_case(case: ReplayCase) -> Path:
    """沉淀一条 replaycase 到 cases/<标签>/<case_id>.json(幂等覆盖,原子写入)。"""
    path = CASES_DIR / safe_label(case.label) / f"{case.case_id}.json"
    with _LOCK:
        _write_json(path, case.to_dict())
    return path


def load_evalset(name: str = "evalset_v1") -> dict:
    """加载评测集清单:{"evalset_id", "description", "case_ids"}。"""
    path = EVALSETS_DIR / f"{_safe_name(name, '评测集名')}.json"
    payload = _read_json(path)
    payload.setdefault("evalset_id", name)
    return payload


def list_evalsets() -> list[dict]:
    """列出全部评测集清单(含规模),供看板/客户端下拉选择;损坏文件跳过。"""
    out = []
    for p in sorted(EVALSETS_DIR.glob("*.json")):
        try:
            payload = _read_json(p)
            out.append({
                "evalset_id": payload.get("evalset_id", p.stem),
                "description": payload.get("description", ""),
                "created_at": payload.get("created_at", ""),
                "case_count": len(payload.get("case_ids", [])),
            })
        except (json.JSONDecodeError, OSError, AttributeError, TypeError, ValueError) as exc:
            _record_corrupt(p, exc)
    return out


def load_evalset_cases(name: str = "evalset_v1") -> list[ReplayCase]:
    """按清单中 case_ids 的顺序取出 replaycase(评测集的构成是版本化的)。"""
    manifest = load_evalset(name)
    by_id = {c.case_id: c for c in load_cases()}
    missing = [cid for cid in manifest["case_ids"] if cid not in by_id]
    if missing:
        raise KeyError(f"评测集 {name} 引用了不存在的 case: {missing}")
    return [by_id[cid] for cid in manifest["case_ids"]]


def add_case_to_evalset(case_id: str, name: str = "evalset_v1") -> bool:
    """把已存在的 case 加入评测集清单;已存在则返回 False。"""
    with _LOCK:
        path = EVALSETS_DIR / f"{_safe_name(name, '评测集名')}.json"
        payload = _read_json(path)
        if case_id in payload["case_ids"]:
            return False
        payload["case_ids"].append(case_id)
        _write_json(path, payload)
        return True


def load_dataset(name: str) -> list[dict]:
    """加载交通数据集,返回路段列表。"""
    path = DATA_DIR / f"{_safe_name(name, '数据集名')}.json"
    return _read_json(path)["segments"]


def list_datasets() -> list[dict]:
    """列出全部数据集(含溯源字段 captured_at/source),供看板/客户端选择;损坏文件跳过。"""
    out = []
    for p in sorted(DATA_DIR.glob("*.json")):
        try:
            payload = _read_json(p)
            out.append({"name": p.stem, "description": payload.get("description", ""),
                        "scenario": payload.get("scenario"),
                        "captured_at": payload.get("captured_at", ""),
                        "source": payload.get("source", "")})
        except (json.JSONDecodeError, OSError, AttributeError, TypeError, ValueError) as exc:
            _record_corrupt(p, exc)
    return out


def save_report(version: str, payload: dict) -> Path:
    """保存一次评测的 JSON 报告:文件名含版本/时间戳/唯一后缀,同秒不覆盖。"""
    ts = payload.get("timestamp", "").replace(":", "").replace("-", "")
    with _LOCK:
        path = REPORTS_DIR / f"report_{version}_{ts}_{secrets.token_hex(3)}.json"
        while path.exists():
            path = REPORTS_DIR / f"report_{version}_{ts}_{secrets.token_hex(3)}.json"
        _write_json(path, payload)
    return path


def save_evolution_summary(payload: dict) -> Path:
    """持久化一次自进化运行的完整摘要(逐轮轨迹/停止原因),供看板时间线回放。

    文件名含唯一后缀,同秒两次运行不互相覆盖;payload["evolution_id"] 同步为真实文件 ID。
    """
    ts = payload["timestamp"]
    with _LOCK:
        path = REPORTS_DIR / f"evolution_{ts}_{secrets.token_hex(3)}.json"
        while path.exists():
            path = REPORTS_DIR / f"evolution_{ts}_{secrets.token_hex(3)}.json"
        payload["evolution_id"] = path.stem
        _write_json(path, payload)
    return path


def list_evolutions() -> list[dict]:
    """列出全部自进化运行记录(按时间倒序);损坏文件跳过。"""
    out = []
    for p in sorted(REPORTS_DIR.glob("evolution_*.json"), reverse=True):
        try:
            payload = _read_json(p)
            if not isinstance(payload, dict):
                raise TypeError("顶层不是 JSON 对象")
            out.append({
                "evolution_id": p.stem,
                "timestamp": payload.get("timestamp"),
                "evalset_id": payload.get("evalset_id"),
                "total_cases": payload.get("total_cases"),
                "baseline": payload.get("baseline"),
                "rounds": payload.get("rounds"),
                "best": payload.get("best"),
                "stop_reason": payload.get("stop_reason"),
                "iterations_used": payload.get("iterations_used"),
                "md_report": payload.get("md_report"),
            })
        except (json.JSONDecodeError, OSError, AttributeError, TypeError, ValueError) as exc:
            _record_corrupt(p, exc)
    return out


def load_evolution(evolution_id: str) -> dict:
    path = REPORTS_DIR / f"{_safe_name(evolution_id, '进化记录 ID')}.json"
    return _read_json(path)


def list_reports() -> list[dict]:
    """列出全部评测报告(按时间倒序),供看板与版本对比使用;损坏文件跳过。"""
    out = []
    for p in sorted(REPORTS_DIR.glob("report_*.json"), reverse=True):
        try:
            payload = _read_json(p)
            if not isinstance(payload, dict):
                raise TypeError("顶层不是 JSON 对象")
            out.append({
                "report_id": p.stem,
                "version": payload.get("version"),
                "evalset_id": payload.get("evalset_id"),
                "accuracy": payload.get("accuracy"),
                "passed_count": payload.get("passed_count"),
                "total": payload.get("total"),
                "timestamp": payload.get("timestamp"),
            })
        except (json.JSONDecodeError, OSError, AttributeError, TypeError, ValueError) as exc:
            _record_corrupt(p, exc)
    return out


def load_report(report_id: str) -> dict:
    path = REPORTS_DIR / f"{_safe_name(report_id, '报告 ID')}.json"
    return _read_json(path)
