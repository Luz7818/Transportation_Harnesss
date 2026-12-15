"""scripts/README.md:测试引用清单须与实际测试对脚本的引用一致。"""

from __future__ import annotations

from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
README = REPO_ROOT / "scripts" / "README.md"


def _change_section() -> str:
    text = README.read_text(encoding="utf-8")
    marker = "- **改这里之后要跑**"
    assert marker in text, "scripts/README.md 缺少「改这里之后要跑」段"
    section = text.split(marker, 1)[1]
    return section.split("\n## ", 1)[0]


def test_test_reference_list_covers_backup_script():
    """tests/test_llm.py 会 sys.path 插入 scripts/ 并 from backup import create_backup;
    README 的测试引用清单必须如实列出它。"""
    section = _change_section()
    assert "backup.py" in section and "test_llm.py" in section, (
        "scripts/README.md 的测试引用清单漏了 backup.py(由 tests/test_llm.py 加载并调用 create_backup)")
    llm_test = (REPO_ROOT / "tests" / "test_llm.py").read_text(encoding="utf-8")
    assert "from backup import create_backup" in llm_test


def test_browser_smoke_read_by_layout_and_pwa_tests_is_described_truthfully():
    """tests/test_layout_css.py 与 tests/test_pwa.py 读取 browser_smoke.mjs 正文并断言其内容,
    README 不得说成「仅在说明/断言文案里提到」。"""
    section = _change_section()
    assert "browser_smoke.mjs" in section
    assert "仅在说明/断言文案里提到" not in section, (
        "scripts/README.md 仍称 test_layout_css.py / test_pwa.py 只在文案里提到 browser_smoke.mjs")
    assert "test_layout_css.py" in section and "test_pwa.py" in section
    assert "读取" in section and "正文" in section, (
        "scripts/README.md 未说明两个测试会读取 browser_smoke.mjs 正文做断言")
    for name in ("test_layout_css.py", "test_pwa.py"):
        src = (REPO_ROOT / "tests" / name).read_text(encoding="utf-8")
        assert "browser_smoke.mjs" in src and "read_text" in src
