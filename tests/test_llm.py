"""LLM 集成层:Runtime(Mock/缓存/审计)、LLMJudge、双工作流、API 全链路(全程离线 Mock)。"""

import http.client
import json
import re

import pytest
from llm import mocks as llm_mocks
from llm import runtime as llm_runtime
from llm import store as llm_store
from llm import workflows
from llm.judge import LLMJudge
from llm.runtime import LLMRuntime, MockLLMRuntime, get_runtime
from llm.workflows import diagnose_failures, draft_replaycase


@pytest.fixture(autouse=True)
def _isolated_llm(tmp_path, monkeypatch):
    """隔离 LLM 运行期产物,并强制 Mock 模式(清除可能存在的真实端点配置)。"""
    monkeypatch.setattr(llm_store, "DRAFTS_DIR", tmp_path / "drafts")
    monkeypatch.setattr(llm_store, "CACHE_DIR", tmp_path / "llm_cache")
    monkeypatch.setattr(llm_store, "JOURNAL_FILE", tmp_path / "llm_runs.jsonl")
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    monkeypatch.delenv("LLM_BASE_URL", raising=False)
    llm_runtime.reset_runtime()
    yield
    llm_runtime.reset_runtime()


class _FakeHTTPResp:
    """假 HTTP 响应:可正常返回字节串,或在 read() 时抛异常。"""

    def __init__(self, body: bytes | None = None, read_exc: Exception | None = None):
        self._body = body
        self._read_exc = read_exc

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self):
        if self._read_exc is not None:
            raise self._read_exc
        return self._body


def _resp_from_body(body) -> _FakeHTTPResp:
    return _FakeHTTPResp(json.dumps(body).encode("utf-8"))


def _enable_real_runtime(monkeypatch) -> None:
    """在 make_client 夹具就位后切到真实 LLMRuntime,并让重试等待即时返回。"""
    monkeypatch.setenv("LLM_BASE_URL", "https://api.example.com/v1")
    monkeypatch.setenv("LLM_API_KEY", "sk-test")
    monkeypatch.setenv("LLM_MODEL", "test-model")
    llm_runtime.reset_runtime()
    monkeypatch.setattr(llm_runtime.time, "sleep", lambda _seconds: None)


def _patch_workflow_runtime(monkeypatch, *, analyze=None, review=None):
    """替身 runtime:只替换指定 purpose 的返回,其余交给 MockLLMRuntime。"""
    calls = []

    class ScriptedRuntime(MockLLMRuntime):
        def complete_json(self, *, purpose, system, user,
                          max_chars=llm_runtime.MAX_PROMPT_CHARS):
            calls.append((purpose, user))
            if purpose == "diagnose-analyze" and analyze is not None:
                return analyze(user) if callable(analyze) else analyze
            if purpose == "diagnose-review" and review is not None:
                return review(user) if callable(review) else review
            return super().complete_json(purpose=purpose, system=system, user=user,
                                         max_chars=max_chars)

    monkeypatch.setattr(workflows, "get_runtime", lambda: ScriptedRuntime())
    return calls


MALFORMED_CHAT_BODIES = [
    {"choices": [], "usage": {}},
    {"choices": [{"message": {"content": None}}], "usage": {}},
    [],
    {},
    {"choices": [{"message": {}}], "usage": {}},
]


class TestRuntime:
    def test_unconfigured_env_uses_mock(self):
        assert get_runtime().kind == "mock"
        assert get_runtime().model == "mock-deterministic"

    def test_configured_env_builds_real_runtime(self, monkeypatch):
        monkeypatch.setenv("LLM_BASE_URL", "https://api.example.com/v1")
        monkeypatch.setenv("LLM_API_KEY", "sk-test")
        monkeypatch.setenv("LLM_MODEL", "test-model")
        llm_runtime.reset_runtime()
        rt = get_runtime()
        assert isinstance(rt, LLMRuntime)
        assert rt.model == "test-model"
        assert rt.config.base_url == "https://api.example.com/v1"

    def test_mock_output_is_deterministic(self):
        kwargs = {"purpose": "judge", "system": "s", "user": "[评分对象]\n结论:拥堵路段 3 个,建议分流" + "x" * 50}
        rt = MockLLMRuntime()
        assert rt.complete_json(**kwargs) == rt.complete_json(**kwargs)

    def test_cache_roundtrip(self):
        key = llm_store.cache_key("m", "p", "s", "u")
        assert llm_store.cache_get(key) is None
        llm_store.cache_put(key, {"score": 0.9})
        assert llm_store.cache_get(key) == {"score": 0.9}
        assert llm_store.cache_key("m", "p", "s", "u") == key          # 稳定
        assert llm_store.cache_key("m2", "p", "s", "u") != key         # 不同输入不同键

    def test_journal_records_calls(self):
        MockLLMRuntime().complete_json(purpose="judge", system="s", user="u")
        MockLLMRuntime().complete_json(purpose="draft", system="s", user="u")
        entries = llm_store.journal_tail(5)
        assert [e["purpose"] for e in entries] == ["judge", "draft"]
        assert all(e["model"] == "mock-deterministic" and not e["cache_hit"] for e in entries)

    def test_parse_json_content_tolerates_code_fence(self):
        assert llm_runtime._parse_json_content('```json\n{"a": 1}\n```') == {"a": 1}
        assert llm_runtime._parse_json_content('{"a": 2}') == {"a": 2}
        with pytest.raises(llm_runtime.LLMError):
            llm_runtime._parse_json_content("不是 JSON")

    def test_cached_non_dict_raises_llm_error(self, monkeypatch):
        cfg = llm_runtime.LLMConfig(base_url="https://x/v1", api_key="k", model="m")
        runtime = llm_runtime.LLMRuntime(cfg)
        monkeypatch.setattr(llm_store, "cache_get", lambda _key: [])
        with pytest.raises(llm_runtime.LLMError):
            runtime.complete_json(purpose="judge", system="s", user="u")

    def test_usage_missing_or_null_does_not_fail_valid_response(self, monkeypatch):
        """usage 是可选审计元数据:缺省 / null / 非对象时按 {} 处理,不重试也不报错。"""
        cfg = llm_runtime.LLMConfig(base_url="https://x/v1", api_key="k", model="m")
        runtime = llm_runtime.LLMRuntime(cfg)
        monkeypatch.setattr(llm_runtime.time, "sleep", lambda _s: None)

        def fake_for(body, calls):
            def fake_urlopen(_req, timeout=None):
                calls.append(1)
                return _FakeHTTPResp(json.dumps(body).encode("utf-8"))
            return fake_urlopen

        for i, usage in enumerate(("missing", None, "bad", [])):
            calls = []
            body = {"choices": [{"message": {"content": json.dumps({"ok": i})}}]}
            if usage != "missing":
                body["usage"] = usage
            monkeypatch.setattr(llm_runtime.urllib.request, "urlopen",
                                fake_for(body, calls))
            assert runtime.complete_json(purpose="judge", system="s", user=f"u-{i}") == {"ok": i}
            assert len(calls) == 1, (usage, len(calls))


class TestLLMJudge:
    OUTPUT = {
        "summary": "共分析 10 个路段:拥堵 3 个、严重拥堵 1 个,全局拥堵指数 0.82,建议对主干道分流。",
        "recommendations": [{"segment_id": "S-02", "text": "学府路:建议优化信号配时并引导绕行。"}],
    }

    def test_scores_good_conclusion_above_threshold(self):
        from harness.models import CheckSpec

        spec = CheckSpec(type="conclusion_quality", min_score=0.8)
        result = LLMJudge(MockLLMRuntime()).judge_one(spec, self.OUTPUT, None)
        assert result.actual >= 0.8 and result.passed
        assert "Mock" in result.detail or "评分" in result.detail

    def test_strict_threshold_can_fail(self):
        from harness.models import CheckSpec

        spec = CheckSpec(type="conclusion_quality", min_score=0.95)
        result = LLMJudge(MockLLMRuntime()).judge_one(spec, {"summary": "短"}, None)
        assert not result.passed

    def test_crash_output_fails_without_llm_call(self):
        from harness.models import CheckSpec

        result = LLMJudge(MockLLMRuntime()).judge_one(
            CheckSpec(type="conclusion_quality"), None, "ZeroDivisionError")
        assert not result.passed and "崩溃" in result.detail

    def test_llm_failure_degrades_to_failed_visible(self, monkeypatch):
        """LLM 异常不允许炸掉评测:降级为未通过且原因可见(治理要求)。"""
        from harness.models import CheckSpec

        class Boom:
            model = "boom"

            def complete_json(self, **kw):
                raise llm_runtime.LLMError("断网了")

        result = LLMJudge(Boom()).judge_one(CheckSpec(type="conclusion_quality"), self.OUTPUT, None)
        assert not result.passed and "断网了" in result.detail

    def test_composite_judge_routes_conclusion_quality(self):
        """默认 CompositeJudge 挂载 LLMJudge,新增检查类型可路由(未配置时为 Mock)。"""
        from harness.judge import CompositeJudge
        from harness.models import CheckSpec

        judge = CompositeJudge()
        result = judge.judge_one(CheckSpec(type="conclusion_quality", min_score=0.3), self.OUTPUT, None)
        assert result.passed  # mock 对高质量文本给高分


class TestDraftWorkflow:
    def test_draft_creates_pending_record(self, hermetic_storage):
        draft = draft_replaycase("用户点踩:学府路 V/C 0.91 被误判为缓行,应为拥堵", "base", "S-02")
        assert draft["status"] == "pending"
        assert draft["draft_id"] == "draft-0001"
        assert draft["segment_id"] == "S-02"
        assert draft["expected_level"] == "拥堵"
        assert draft["llm"]["model"] == "mock-deterministic"
        assert llm_store.load_draft("draft-0001")["title"] == draft["title"]

    def test_draft_ids_increment(self, hermetic_storage):
        d1 = draft_replaycase("反馈一:城东大道判错了,应为畅通", "base", "S-01")
        d2 = draft_replaycase("反馈二:长江路建议缺失", "base", "S-03")
        assert (d1["draft_id"], d2["draft_id"]) == ("draft-0001", "draft-0002")

    def test_draft_validates_segment(self, hermetic_storage):
        with pytest.raises(ValueError):
            draft_replaycase("反馈内容足够长的一段文字", "base", "S-999")

    def test_draft_validates_complaint_length(self, hermetic_storage):
        with pytest.raises(ValueError):
            draft_replaycase("短", "base")

    def test_draft_rejects_unknown_dataset(self, hermetic_storage):
        with pytest.raises(FileNotFoundError):
            draft_replaycase("反馈内容足够长的一段文字", "no-such-dataset")


class TestDiagnoseWorkflow:
    def test_diagnose_groups_failures_by_label(self, hermetic_storage):
        out = diagnose_failures("v0", "evalset_v1")
        assert out["meta"]["failure_count"] == 12
        labels = {it["label"] for it in out["items"]}
        assert "阈值错误" in labels and "健壮性" in labels
        all_ids = {cid for it in out["items"] for cid in it["affected_cases"]}
        assert all_ids  # 每条建议都挂了真实 case
        assert out["reviewer_notes"]

    def test_diagnose_all_passed_yields_empty(self, hermetic_storage):
        out = diagnose_failures("v2", "evalset_v1")
        assert out["items"] == [] and "全部案例通过" in out["reviewer_notes"]

    def test_diagnose_rejects_unknown_version(self, hermetic_storage):
        with pytest.raises(ValueError):
            diagnose_failures("v9")

    def test_hallucinated_case_ids_filtered(self, monkeypatch, hermetic_storage):
        """治理:评审者引用不存在的 case_id 会被过滤,不落入结果。"""
        from llm import workflows

        class FakeRuntime(MockLLMRuntime):
            def complete_json(self, *, purpose, system, user,
                              max_chars=llm_runtime.MAX_PROMPT_CHARS):
                if purpose == "diagnose-review":
                    return {"items": [{"label": "阈值错误", "root_cause": "r",
                                       "suggestions": ["s"], "affected_cases": ["rc-9999"]}],
                            "reviewer_notes": "n"}
                return super().complete_json(purpose=purpose, system=system, user=user)

        monkeypatch.setattr(workflows, "get_runtime", lambda: FakeRuntime())
        out = workflows.diagnose_failures("v0", "evalset_v1")
        target = next(it for it in out["items"] if it["label"] == "阈值错误")
        assert "rc-9999" not in target["affected_cases"]  # 幻觉 id 被替换为真实失败集
        assert target["affected_cases"]


class TestLLMApi:
    def test_status(self, authed_client):
        body = authed_client.get("/api/llm/status").json()
        assert body["kind"] == "mock"
        assert body["configured"] is False
        assert "cache_count" in body

    def test_draft_confirm_flow(self, authed_client, hermetic_storage):
        draft = authed_client.post("/api/llm/drafts", json={
            "complaint": "用户点踩:学府路 V/C 0.91 被误判为缓行,应为拥堵",
            "dataset_name": "base", "segment_id": "S-02"}).json()
        assert draft["status"] == "pending"

        confirmed = authed_client.post(f"/api/llm/drafts/{draft['draft_id']}/confirm", json={
            "notes": "AI 起草,人工核对"}).json()
        assert confirmed["added_to_evalset"] is True
        case_id = confirmed["case"]["case_id"]
        assert confirmed["case"]["source"] == "LLM 草稿·人工确认"

        cases = {c["case_id"] for c in authed_client.get("/api/cases").json()}
        assert case_id in cases
        drafts = {d["draft_id"]: d for d in authed_client.get("/api/llm/drafts").json()}
        assert drafts[draft["draft_id"]]["status"] == "confirmed"
        assert drafts[draft["draft_id"]]["confirmed_case_id"] == case_id

    def test_confirm_twice_conflicts(self, authed_client, hermetic_storage):
        draft = authed_client.post("/api/llm/drafts", json={
            "complaint": "反馈:环北路结果与实际不符,应保持畅通级别", "dataset_name": "base"}).json()
        authed_client.post(f"/api/llm/drafts/{draft['draft_id']}/confirm", json={})
        resp = authed_client.post(f"/api/llm/drafts/{draft['draft_id']}/confirm", json={})
        assert resp.status_code == 409

    def test_confirm_with_invalid_level_rejected(self, authed_client, hermetic_storage):
        """治理:人工确认也不能绕过校验 —— 非法等级在统一校验路径被拒。"""
        draft = authed_client.post("/api/llm/drafts", json={
            "complaint": "反馈:解放西路分类有问题,应为缓行", "dataset_name": "base"}).json()
        resp = authed_client.post(f"/api/llm/drafts/{draft['draft_id']}/confirm",
                                  json={"expected_level": "飞行"})
        assert resp.status_code == 400

    def test_discard_draft(self, authed_client, hermetic_storage):
        draft = authed_client.post("/api/llm/drafts", json={
            "complaint": "反馈:文昌桥延误指数方向不对,应为正值", "dataset_name": "base"}).json()
        assert authed_client.delete(f"/api/llm/drafts/{draft['draft_id']}").status_code == 200
        assert authed_client.delete(f"/api/llm/drafts/{draft['draft_id']}").status_code == 404

    def test_diagnose_api(self, authed_client, hermetic_storage):
        body = authed_client.post("/api/llm/diagnose",
                                  json={"version": "v0", "evalset": "evalset_v1"}).json()
        assert body["items"] and body["meta"]["failure_count"] == 12
        assert authed_client.post("/api/llm/diagnose", json={"version": "v9"}).status_code == 400


def test_backup_script_packages_assets(tmp_path):
    """运维:备份脚本应把评测资产打成带时间戳的 zip。"""
    import sys
    from pathlib import Path

    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
    from backup import create_backup

    path = create_backup(tmp_path / "backups")
    assert path.exists() and path.name.startswith("harness_backup_")
    import zipfile

    names = zipfile.ZipFile(path).namelist()
    assert any(n.startswith("cases/") for n in names)
    assert any(n.startswith("evalsets/") for n in names)
    assert any(n.startswith("reports/") for n in names)


def test_parse_json_content_strips_think_block():
    """混合推理模型把 <think> 混进 content:闭合与未闭合两种都要能解析。"""
    closed = '<think>用户要 JSON,直接给。</think>\n{"score": 0.9, "rationale": "ok"}'
    assert llm_runtime._parse_json_content(closed) == {"score": 0.9, "rationale": "ok"}
    unclosed = '<think>思考被打断…\n{"score": 0.8}'
    assert llm_runtime._parse_json_content(unclosed) == {"score": 0.8}


def test_parse_json_content_extracts_object_with_noise():
    """JSON 前后有说明文字:提取首个平衡对象(花括号在字符串内不计数)。"""
    noisy = '评分结果如下:{"score": 0.6, "rationale": "含 \\"}\\" 转义"} 以上。'
    assert llm_runtime._parse_json_content(noisy) == {"score": 0.6, "rationale": '含 "}" 转义'}
    with pytest.raises(llm_runtime.LLMError):
        llm_runtime._parse_json_content('{"{"score": 0.7}')  # 结构性损坏:不静默修复


def test_extra_body_can_disable_response_format():
    """LLM_EXTRA_BODY 里 response_format 显式 null = 关闭 JSON 引导解码(SEU vLLM 实测)。"""
    cfg = llm_runtime.LLMConfig(base_url="https://x/v1", api_key="k", model="m",
                                extra_body={"response_format": None, "enable_thinking": False})
    runtime = llm_runtime.LLMRuntime(cfg)
    captured = {}

    class FakeResp:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def read(self):
            return json.dumps({"choices": [{"message": {"content": '{"a": 1}'}}],
                               "usage": {}}).encode()

    real_urlopen = llm_runtime.urllib.request.urlopen

    def fake_urlopen(req, timeout):
        captured["body"] = json.loads(req.data)
        return FakeResp()

    llm_runtime.urllib.request.urlopen = fake_urlopen
    try:
        assert runtime.complete_json(purpose="judge", system="s", user="u") == {"a": 1}
    finally:
        llm_runtime.urllib.request.urlopen = real_urlopen
    assert "response_format" not in captured["body"]          # null → 键整体移除
    assert captured["body"]["enable_thinking"] is False       # 其余参数照常透传


def test_max_prompt_chars_constant_is_single_source():
    import inspect

    assert llm_runtime.MAX_PROMPT_CHARS == 6000
    assert (inspect.signature(LLMRuntime.complete_json)
            .parameters["max_chars"].default == llm_runtime.MAX_PROMPT_CHARS)
    assert (inspect.signature(MockLLMRuntime.complete_json)
            .parameters["max_chars"].default == llm_runtime.MAX_PROMPT_CHARS)


class TestMockRenderRobustness:
    def test_rejects_malformed_sections(self):
        with pytest.raises(llm_runtime.LLMError):
            llm_mocks.render("diagnose-analyze", "[失败清单]\n不是 JSON")
        with pytest.raises(llm_runtime.LLMError):
            llm_mocks.render("diagnose-analyze", '[失败清单]\n{"a": 1}')
        with pytest.raises(llm_runtime.LLMError):
            llm_mocks.render("diagnose-review", "[分析结果]\n不是 JSON")
        with pytest.raises(llm_runtime.LLMError):
            llm_mocks.render("diagnose-review", "[分析结果]\n[]")

    def test_empty_sections_render_empty_values(self):
        assert llm_mocks.render("diagnose-analyze", "[失败清单]\n") == {"items": []}
        review = llm_mocks.render("diagnose-review", "[分析结果]\n")
        assert review["items"] == [] and review["reviewer_notes"]

    def test_parses_closed_truncated_and_plain_sections(self):
        rows = [{"case_id": f"rc-{i:04d}", "label": f"标签{i}", "title": "t", "detail": "d"}
                for i in range(3)]
        raw_rows = json.dumps(rows, ensure_ascii=False)
        closed = "[失败清单]\n" + raw_rows + "\n[-失败清单]\n[截断] 仅列出前 3/9 条"
        assert len(llm_mocks.render("diagnose-analyze", closed)["items"]) == 3
        plain = "[失败清单]\n" + raw_rows
        assert len(llm_mocks.render("diagnose-analyze", plain)["items"]) == 3

        items = [{"label": f"标签{i}", "root_cause": "r", "suggestions": ["s"],
                  "affected_cases": []} for i in range(3)]
        raw_obj = json.dumps({"items": items}, ensure_ascii=False)
        for user in ("[分析结果]\n" + raw_obj + "\n[-分析结果]\n[截断] 仅列出前 3/9 条",
                     "[分析结果]\n" + raw_obj):
            out = llm_mocks.render("diagnose-review", user)
            assert out["items"] == items and out["reviewer_notes"]


class TestLLMOutputRobustness:
    DRAFT_BODY = {"complaint": "用户点踩:学府路 V/C 0.91 被误判为缓行,应为拥堵",
                  "dataset_name": "base", "segment_id": "S-02"}
    DIAG_BODY = {"version": "v0", "evalset": "evalset_v1"}

    def _seed_bulk_evalset(self, hermetic_storage, count: int) -> str:
        template = {
            "case_id": "bulk-0000",
            "title": "学府路(V/C 0.91)被按车速误判为「严重拥堵」的批量复现用例",
            "label": "阈值错误",
            "dataset_name": "base",
            "checks": [
                {"type": "classify", "segment": "S-02", "field": None,
                 "expected": "拥堵", "tol": 0.01, "keywords": []},
                {"type": "metric", "segment": "S-02", "field": "saturation",
                 "expected": 0.91, "tol": 0.01, "keywords": []},
            ],
            "source": "线上点踩",
            "created_at": "2026-08-31T00:39:00",
            "notes": "批量失败用例",
        }
        case_dir = hermetic_storage["cases"] / "阈值错误"
        case_dir.mkdir(parents=True, exist_ok=True)
        case_ids = []
        for i in range(count):
            cid = f"bulk-{i:04d}"
            case_ids.append(cid)
            payload = dict(template, case_id=cid,
                           title=f"{template['title']} #{i:04d}")
            (case_dir / f"{cid}.json").write_text(
                json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        name = f"evalset_bulk_{count}"
        manifest = {"evalset_id": name, "description": "批量失败", "created_at": "2026-08-31",
                    "case_ids": case_ids}
        (hermetic_storage["evalsets"] / f"{name}.json").write_text(
            json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
        return name

    def test_malformed_http_outputs_return_502(self, authed_client, hermetic_storage,
                                               monkeypatch):
        _enable_real_runtime(monkeypatch)
        for body in MALFORMED_CHAT_BODIES:
            def fake_urlopen(_req, timeout=None, _body=body):
                return _resp_from_body(_body)

            monkeypatch.setattr(llm_runtime.urllib.request, "urlopen", fake_urlopen)
            resp = authed_client.post("/api/llm/drafts", json=self.DRAFT_BODY)
            assert resp.status_code == 502, (body, resp.text)
            resp = authed_client.post("/api/llm/diagnose", json=self.DIAG_BODY)
            assert resp.status_code == 502, (body, resp.text)

    def test_http_exceptions_return_502(self, authed_client, hermetic_storage, monkeypatch):
        _enable_real_runtime(monkeypatch)

        def bad_status(_req, timeout=None):
            raise http.client.BadStatusLine("bad status")

        def incomplete_read(_req, timeout=None):
            return _FakeHTTPResp(read_exc=http.client.IncompleteRead(b"partial"))

        for fake_urlopen in (bad_status, incomplete_read):
            monkeypatch.setattr(llm_runtime.urllib.request, "urlopen", fake_urlopen)
            resp = authed_client.post("/api/llm/drafts", json=self.DRAFT_BODY)
            assert resp.status_code == 502, resp.text

    def test_retry_once_after_invalid_json(self, authed_client, hermetic_storage, monkeypatch):
        _enable_real_runtime(monkeypatch)
        valid_content = json.dumps({"title": "重试成功", "label": "阈值错误",
                                    "expected_level": "拥堵", "expected_saturation": 0.91,
                                    "rationale": "r"}, ensure_ascii=False)
        responses = [
            {"choices": [{"message": {"content": "不是 JSON"}}], "usage": {}},
            {"choices": [{"message": {"content": valid_content}}], "usage": {}},
        ]
        calls = []

        def fake_urlopen(_req, timeout=None):
            calls.append(1)
            return _resp_from_body(responses[len(calls) - 1])

        monkeypatch.setattr(llm_runtime.urllib.request, "urlopen", fake_urlopen)
        resp = authed_client.post("/api/llm/drafts", json=self.DRAFT_BODY)
        assert resp.status_code == 200, resp.text
        assert len(calls) == 2
        assert resp.json()["expected_saturation"] == 0.91

    def test_diagnose_null_items_return_502(self, authed_client, hermetic_storage, monkeypatch):
        _patch_workflow_runtime(monkeypatch, analyze={"items": None})
        resp = authed_client.post("/api/llm/diagnose", json=self.DIAG_BODY)
        assert resp.status_code == 502, resp.text

        _patch_workflow_runtime(monkeypatch, review={"items": None})
        resp = authed_client.post("/api/llm/diagnose", json=self.DIAG_BODY)
        assert resp.status_code == 502, resp.text

    def test_diagnose_review_missing_items_falls_back(self, authed_client, hermetic_storage,
                                                      monkeypatch):
        valid = {"label": "阈值错误", "root_cause": "r", "suggestions": ["s"],
                 "affected_cases": ["rc-0001"]}
        _patch_workflow_runtime(monkeypatch, analyze={"items": [valid]},
                                review={"reviewer_notes": "n"})
        resp = authed_client.post("/api/llm/diagnose", json=self.DIAG_BODY)
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert [it["label"] for it in body["items"]] == ["阈值错误"]
        assert body["reviewer_notes"] == "n"

    def test_diagnose_items_list_skips_bad_elements(self, authed_client, hermetic_storage,
                                                    monkeypatch):
        valid = {"label": "阈值错误", "root_cause": "r", "suggestions": ["s"],
                 "affected_cases": ["rc-0001"]}
        _patch_workflow_runtime(monkeypatch,
                                review={"items": [valid, "oops", None],
                                        "reviewer_notes": None})
        resp = authed_client.post("/api/llm/diagnose", json=self.DIAG_BODY)
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert [it["label"] for it in body["items"]] == ["阈值错误"]
        assert body["reviewer_notes"] == ""

    def test_diagnose_normalizes_malformed_fields(self, authed_client, hermetic_storage,
                                                  monkeypatch):
        review_items = [
            {"label": "阈值错误", "root_cause": None, "suggestions": None,
             "affected_cases": [{"bad": 1}]},
            {"label": "健壮性", "root_cause": 123, "suggestions": "不是列表",
             "affected_cases": "rc-0006"},
            {"root_cause": "缺标签"},
        ]
        _patch_workflow_runtime(monkeypatch,
                                review={"items": review_items, "reviewer_notes": None})
        resp = authed_client.post("/api/llm/diagnose", json=self.DIAG_BODY)
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert {it["label"] for it in body["items"]} == {"阈值错误", "健壮性"}
        assert all(it["root_cause"] == "" for it in body["items"])
        assert all(it["suggestions"] == [] for it in body["items"])
        assert all(it["affected_cases"] for it in body["items"])
        assert body["reviewer_notes"] == ""

    def test_diagnose_unreviewed_tail_is_governed(self, authed_client, hermetic_storage,
                                                  monkeypatch):
        first = {"label": "阈值错误", "root_cause": "a" * 4500,
                 "suggestions": ["s"], "affected_cases": ["rc-0001"]}
        tail = {"label": "健壮性", "root_cause": "b" * 2000,
                "suggestions": ["s"], "affected_cases": ["rc-9999"]}
        _patch_workflow_runtime(monkeypatch, analyze={"items": [first, tail, "oops"]},
                                review={"items": [], "reviewer_notes": "n"})
        resp = authed_client.post("/api/llm/diagnose", json=self.DIAG_BODY)
        assert resp.status_code == 200, resp.text
        items = resp.json()["items"]
        assert [it["label"] for it in items] == ["健壮性"]
        assert "rc-9999" not in items[0]["affected_cases"]
        assert items[0]["affected_cases"]

    def test_non_dict_runtime_output_returns_502(self, authed_client, hermetic_storage,
                                                 monkeypatch):
        class ListRuntime(MockLLMRuntime):
            def complete_json(self, **kwargs):
                return []

        monkeypatch.setattr(workflows, "get_runtime", lambda: ListRuntime())
        assert authed_client.post("/api/llm/drafts",
                                  json=self.DRAFT_BODY).status_code == 502
        assert authed_client.post("/api/llm/diagnose",
                                  json=self.DIAG_BODY).status_code == 502
        _patch_workflow_runtime(monkeypatch, analyze={"items": []}, review=[])
        assert authed_client.post("/api/llm/diagnose",
                                  json=self.DIAG_BODY).status_code == 502

    def test_draft_saturation_and_text_fields_governance(self, authed_client, hermetic_storage,
                                                         monkeypatch):
        holder = {}

        class DraftRuntime(MockLLMRuntime):
            def complete_json(self, *, purpose, system, user,
                              max_chars=llm_runtime.MAX_PROMPT_CHARS):
                return dict(holder["payload"])

        monkeypatch.setattr(workflows, "get_runtime", lambda: DraftRuntime())
        base = {"title": "标题", "label": "阈值错误", "expected_level": "拥堵",
                "expected_saturation": 0.9, "rationale": "r"}
        for bad in ("[1]", [1], "高", "", {"v": 1}, 10**400, True, float("nan"), 4, -1):
            holder["payload"] = dict(base, expected_saturation=bad)
            resp = authed_client.post("/api/llm/drafts", json=self.DRAFT_BODY)
            assert resp.status_code == 200, (bad, resp.text)
            body = resp.json()
            assert body["expected_saturation"] is None, bad
            assert llm_store.load_draft(body["draft_id"])["expected_saturation"] is None

        holder["payload"] = dict(base, expected_saturation="0.91")
        resp = authed_client.post("/api/llm/drafts", json=self.DRAFT_BODY)
        assert resp.json()["expected_saturation"] == 0.91
        holder["payload"] = dict(base, expected_saturation=1)
        resp = authed_client.post("/api/llm/drafts", json=self.DRAFT_BODY)
        assert resp.json()["expected_saturation"] == 1.0

        holder["payload"] = dict(base, title=None)
        resp = authed_client.post("/api/llm/drafts", json=self.DRAFT_BODY)
        assert resp.status_code == 400, resp.text
        assert "标题" in resp.json().get("detail", "")

        holder["payload"] = dict(base, title="标题", label=None, rationale=None)
        resp = authed_client.post("/api/llm/drafts", json=self.DRAFT_BODY)
        assert resp.status_code == 200, resp.text
        assert resp.json()["label"] == "未分类"
        assert resp.json()["rationale"] == ""

    def test_mock_draft_tolerates_bad_vc_numbers(self, authed_client, hermetic_storage):
        for complaint in ("用户点踩:V/C . 判错了", "用户点踩:V/C 0.9.1 判错了"):
            resp = authed_client.post("/api/llm/drafts", json={
                "complaint": complaint, "dataset_name": "base", "segment_id": "S-02"})
            assert resp.status_code == 200, (complaint, resp.text)
            assert resp.json()["expected_saturation"] is None

    def test_diagnose_budgets_failure_list_by_record(self, authed_client, hermetic_storage,
                                                     monkeypatch, capsys):
        evalset = self._seed_bulk_evalset(hermetic_storage, 80)
        captured = {}

        class SpyRuntime(MockLLMRuntime):
            def complete_json(self, *, purpose, system, user,
                              max_chars=llm_runtime.MAX_PROMPT_CHARS):
                if purpose == "diagnose-analyze":
                    captured["prompt"] = user
                return super().complete_json(purpose=purpose, system=system, user=user,
                                             max_chars=max_chars)

        monkeypatch.setattr(workflows, "get_runtime", lambda: SpyRuntime())
        resp = authed_client.post("/api/llm/diagnose",
                                  json={"version": "v0", "evalset": evalset})
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["meta"]["failure_count"] == 80
        assert body["items"]
        prompt = captured["prompt"]
        assert len(prompt) <= llm_runtime.MAX_PROMPT_CHARS
        assert "\n[-失败清单]\n" in prompt
        marker = re.search(r"仅列出前 (\d+)/80 条", prompt)
        assert marker and 0 < int(marker.group(1)) < 80
        out = capsys.readouterr().out
        assert len([line for line in out.splitlines() if "仅列出前" in line]) == 1

    def test_diagnose_budgets_review_prompt_as_items_object(self, authed_client,
                                                            hermetic_storage, monkeypatch):
        captured = {}
        items = [{"label": "阈值错误", "root_cause": "根因" * 30,
                  "suggestions": ["建议"], "affected_cases": ["rc-0001"]}
                 for _ in range(60)]

        class SpyRuntime(MockLLMRuntime):
            def complete_json(self, *, purpose, system, user,
                              max_chars=llm_runtime.MAX_PROMPT_CHARS):
                if purpose == "diagnose-analyze":
                    return {"items": items}
                if purpose == "diagnose-review":
                    captured["prompt"] = user
                return super().complete_json(purpose=purpose, system=system, user=user,
                                             max_chars=max_chars)

        monkeypatch.setattr(workflows, "get_runtime", lambda: SpyRuntime())
        resp = authed_client.post("/api/llm/diagnose", json=self.DIAG_BODY)
        assert resp.status_code == 200, resp.text
        assert resp.json()["items"]
        prompt = captured["prompt"]
        assert len(prompt) <= llm_runtime.MAX_PROMPT_CHARS
        assert "\n[-分析结果]\n" in prompt
        assert re.search(r"仅列出前 \d+/60 条", prompt)
        section = llm_mocks._section(prompt, "分析结果")
        payload = json.loads(section)
        assert isinstance(payload, dict) and set(payload) == {"items"}
        assert 0 < len(payload["items"]) < 60

    def test_diagnose_raises_on_unfittable_analysis_item(self, authed_client, hermetic_storage,
                                                         monkeypatch):
        huge = {"label": "阈值错误", "root_cause": "x" * 7000,
                "suggestions": [], "affected_cases": ["rc-0001"]}
        calls = []

        class SpyRuntime(MockLLMRuntime):
            def complete_json(self, *, purpose, system, user,
                              max_chars=llm_runtime.MAX_PROMPT_CHARS):
                calls.append(purpose)
                if purpose == "diagnose-analyze":
                    return {"items": [huge]}
                return super().complete_json(purpose=purpose, system=system, user=user,
                                             max_chars=max_chars)

        monkeypatch.setattr(workflows, "get_runtime", lambda: SpyRuntime())
        resp = authed_client.post("/api/llm/diagnose", json=self.DIAG_BODY)
        assert resp.status_code == 502, resp.text
        assert "diagnose-review" not in calls


class TestReleaseLLMFixes:
    """发布前验收:B1 usage 容错、诊断预算复杂度、B6 草稿取号/确认竞态、空评测集诊断。"""

    def test_budgeted_section_large_failure_list_is_fast(self):
        import time as _time

        records = [{"case_id": f"rc-{i:04d}", "label": "阈值错误",
                    "title": "学府路(V/C 0.91)被按车速误判为「严重拥堵」的批量复现用例",
                    "detail": "x" * 200} for i in range(1600)]
        t0 = _time.perf_counter()
        prompt, k = workflows._budgeted_section("", "失败清单", records, wrap_items=False)
        elapsed = _time.perf_counter() - t0
        assert 0 < k < len(records)
        assert len(prompt) <= llm_runtime.MAX_PROMPT_CHARS
        assert f"仅列出前 {k}/1600 条" in prompt
        assert elapsed < 0.6, f"预算截断复杂度应为线性,1600 条耗时 {elapsed:.2f}s"

    def test_diagnose_empty_evalset_raises_value_error(self, hermetic_storage):
        (hermetic_storage["evalsets"] / "evalset_empty.json").write_text(
            json.dumps({"evalset_id": "evalset_empty", "description": "empty",
                        "case_ids": []}), encoding="utf-8")
        with pytest.raises(ValueError, match="为空"):
            diagnose_failures("v2", "evalset_empty")

    def test_draft_replaycase_tolerates_zero_volume_dataset(self, hermetic_storage,
                                                            tmp_path, monkeypatch):
        from harness import storage

        data_dir = tmp_path / "zero_data"
        data_dir.mkdir()
        (data_dir / "zero.json").write_text(json.dumps({"segments": [{
            "segment_id": "Z-1", "name": "零流量段", "length_km": 1.0,
            "lane_count": 2, "capacity_per_lane": 1600, "volume": 0,
            "speed": 40, "free_flow_speed": 60}]}), encoding="utf-8")
        monkeypatch.setattr(storage, "DATA_DIR", data_dir)
        draft = draft_replaycase("用户点踩:零流量路段判定不合理,应为畅通", "zero")
        assert draft["status"] == "pending" and draft["segment_id"] == "Z-1"

    def test_create_draft_generates_unique_ids_concurrently(self):
        import threading

        barrier = threading.Barrier(2)
        ids, errors = [], []

        def worker(i):
            barrier.wait()
            try:
                draft = llm_store.create_draft({"status": "pending", "title": f"t{i}"})
                ids.append(draft["draft_id"])
            except Exception as exc:  # noqa: BLE001 — 收集并发异常
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        assert not errors, errors
        assert len(set(ids)) == 2, ids
        assert len(list(llm_store.DRAFTS_DIR.glob("draft-*.json"))) == 2

    def test_confirm_draft_concurrently_only_one_succeeds(self, hermetic_storage,
                                                         make_client, monkeypatch):
        import threading
        import time

        import webapp.app as app_mod
        from fastapi import HTTPException

        draft = draft_replaycase("用户点踩:学府路 V/C 0.91 被误判为缓行,应为拥堵",
                                 "base", "S-02")
        assert draft["status"] == "pending"
        before = set(hermetic_storage["cases"].glob("*/*.json"))
        results, errors = [], []
        orig = app_mod._create_case_from_body

        def slow_create(body):
            time.sleep(0.15)   # 放大竞态窗口:无锁时两个线程都会通过 pending 检查
            return orig(body)

        monkeypatch.setattr(app_mod, "_create_case_from_body", slow_create)
        barrier = threading.Barrier(2)

        def worker():
            barrier.wait()
            try:
                results.append(app_mod.api_llm_confirm(
                    draft["draft_id"], app_mod.DraftConfirmBody()))
            except Exception as exc:  # noqa: BLE001 — 收集并发结果
                errors.append(exc)

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        assert len(results) == 1, results
        assert len(errors) == 1 and isinstance(errors[0], HTTPException)
        assert errors[0].status_code == 409
        cases = set(hermetic_storage["cases"].glob("*/*.json"))
        assert len(cases - before) == 1  # 并发确认只有一次落盘
        saved = llm_store.load_draft(draft["draft_id"])
        assert saved["status"] == "confirmed"
        assert saved["confirmed_case_id"] == results[0]["case"]["case_id"]
