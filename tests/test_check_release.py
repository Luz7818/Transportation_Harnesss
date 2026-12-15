"""scripts/check_release.py:版本五处一致、OpenAPI 无漂移与 docker-compose 标签读取。"""

from __future__ import annotations

import importlib.util
import json
import re
import shutil
import tomllib
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]

_SPEC = importlib.util.spec_from_file_location(
    "check_release_cli", REPO_ROOT / "scripts" / "check_release.py")
check_release = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(check_release)


@pytest.fixture(autouse=True)
def _isolate_auth_store(tmp_path, monkeypatch):
    """check_versions() 在函数内 import webapp.app,该模块导入期会执行 load_store();

    本文件按字母序排在 test_llm.py 之前,是进程内第一次导入 webapp.app 的用例;
    不隔离就会读到本机真实 webapp/auth.json,让后续登录夹具 401(照 tests/conftest.py:91)。
    """
    import webapp.auth as auth_mod

    monkeypatch.setattr(auth_mod, "AUTH_FILE", tmp_path / "auth.json")


def _project_version() -> str:
    return tomllib.loads(
        (REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]["version"]


def _compose_text() -> str:
    return (REPO_ROOT / "docker-compose.yml").read_text(encoding="utf-8")


def _replica_root(tmp_path: Path, compose_text: str, *,
                  sdk_version: str | None = None) -> Path:
    """在 tmp_path 复刻仓库相对结构:pyproject/sdk 原样拷贝,compose 按给定文本写入。"""
    root = tmp_path / "repo"
    root.mkdir()
    for rel in ("pyproject.toml", "sdk/pyproject.toml", "sdk/harness_client/__init__.py"):
        dest = root / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(REPO_ROOT / rel, dest)
    if sdk_version is not None:
        sdk_pyproject = root / "sdk" / "pyproject.toml"
        text = sdk_pyproject.read_text(encoding="utf-8")
        original = tomllib.loads(text)["project"]["version"]
        sdk_pyproject.write_text(
            text.replace(f'version = "{original}"', f'version = "{sdk_version}"', 1),
            encoding="utf-8")
    (root / "docker-compose.yml").write_bytes(compose_text.encode("utf-8"))
    return root


def test_check_versions_reports_five_sources():
    assert check_release.check_versions() == (
        True, [f"版本号一致:{_project_version()} <- 5 处"])


def test_version_mismatch_names_source(tmp_path, monkeypatch):
    root = _replica_root(tmp_path, _compose_text(), sdk_version="0.0.0-mismatch")
    monkeypatch.setattr(check_release, "ROOT", root)
    ok, messages = check_release.check_versions()
    assert ok is False
    assert len(messages) == 1
    assert "版本号不一致" in messages[0]
    assert "sdk/pyproject.toml" in messages[0]


def test_compose_tag_lag_names_docker_compose(tmp_path, monkeypatch):
    compose, replaced = re.subn(
        r"(?m)^(\s*image:\s*transportation-harness:)\S+",
        r"\g<1>0.0.1", _compose_text(), count=1)
    assert replaced == 1
    root = _replica_root(tmp_path, compose)
    monkeypatch.setattr(check_release, "ROOT", root)
    ok, messages = check_release.check_versions()
    assert ok is False
    assert len(messages) == 1
    assert "docker-compose.yml" in messages[0]


def test_docs_openapi_matches_live_schema():
    """仓库 docs/openapi.json 必须与 app 当前生成 schema 逐键一致(改端点/模型后须重导)。"""
    ok, messages = check_release.check_openapi_drift()
    assert ok is True, messages


def test_openapi_drift_names_docs_schema(tmp_path, monkeypatch):
    root = tmp_path / "repo"
    (root / "docs").mkdir(parents=True)
    schema = json.loads(
        (REPO_ROOT / "docs" / "openapi.json").read_text(encoding="utf-8"))
    schema["info"]["title"] = "drifted-title"
    (root / "docs" / "openapi.json").write_text(
        json.dumps(schema, ensure_ascii=False), encoding="utf-8")
    monkeypatch.setattr(check_release, "ROOT", root)
    ok, messages = check_release.check_openapi_drift()
    assert ok is False
    assert len(messages) == 1
    assert "OpenAPI 漂移" in messages[0]
    assert "docs/openapi.json" in messages[0]


def test_compose_crlf_line_endings_read_consistently(tmp_path, monkeypatch):
    """仓库索引行尾是 LF、CI/Linux checkout 也是 LF,靠仓库文件钉不住通用换行读取。"""
    compose = _compose_text().replace("\r\n", "\n").replace("\n", "\r\n")
    assert "\r\n" in compose
    root = _replica_root(tmp_path, compose)
    monkeypatch.setattr(check_release, "ROOT", root)
    ok, messages = check_release.check_versions()
    assert ok is True
    assert messages == [f"版本号一致:{_project_version()} <- 5 处"]
