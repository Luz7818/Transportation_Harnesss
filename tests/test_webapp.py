"""Web API:鉴权(三种凭据)、评测集选择、case 生命周期、评测与自进化端点。"""

import json
import time

import pytest


class TestAuthFlow:
    def test_health_open_without_login(self, client):
        resp = client.get("/api/health")
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "ok"
        assert body["case_count"] > 0
        assert body["evalset_count"] >= 2

    def test_protected_api_requires_login(self, client):
        assert client.get("/api/cases").status_code == 401
        assert client.get("/api/versions").status_code == 401

    def test_login_success_sets_cookie(self, client, admin_credentials):
        username, password = admin_credentials
        resp = client.post("/api/auth/login", json={"username": username, "password": password})
        assert resp.status_code == 200
        assert "harness_session" in resp.cookies
        assert client.get("/api/auth/me").json()["username"] == username

    def test_login_returns_bearer_token_and_expiry(self, client, admin_credentials):
        """契约:登录响应体除 ok/username 外还带 token(与 Cookie 同值)与 expires_at(unix 秒)。"""
        username, password = admin_credentials
        resp = client.post("/api/auth/login", json={"username": username, "password": password})
        body = resp.json()
        assert body["ok"] is True and body["username"] == username
        assert isinstance(body["token"], str) and body["token"]
        cookie = resp.headers["set-cookie"]
        assert body["token"] in cookie                     # 同一枚令牌,Cookie 与 body 二选一即可
        assert isinstance(body["expires_at"], int)
        assert body["expires_at"] > int(time.time())       # 有效期在未来

    def test_login_failure_body_is_detail_only(self, client, admin_credentials):
        resp = client.post("/api/auth/login",
                           json={"username": admin_credentials[0], "password": "nope"})
        assert resp.status_code == 401
        assert set(resp.json()) == {"detail"}              # 401 响应体保持 {detail: "..."}

    def test_login_wrong_password(self, client):
        assert client.post("/api/auth/login",
                           json={"username": "admin", "password": "nope"}).status_code == 401

    def test_logout_invalidates_session(self, authed_client):
        assert authed_client.post("/api/auth/logout", json={}).status_code == 200
        assert authed_client.get("/api/auth/me").status_code == 401

    def test_api_token_grants_access(self, client, api_token):
        resp = client.get("/api/cases", headers={"X-API-Token": api_token})
        assert resp.status_code == 200

    def test_bearer_token_grants_access_without_cookie(self, bearer_client):
        """小程序通道:无 Cookie,只靠 Authorization: Bearer <会话令牌>。"""
        assert bearer_client.get("/api/cases").status_code == 200
        assert bearer_client.get("/api/auth/me").json()["username"] == "admin"

    def test_bearer_header_must_be_a_valid_session_token(self, client, admin_credentials):
        username, password = admin_credentials
        token = client.post("/api/auth/login",
                            json={"username": username, "password": password}).json()["token"]
        client.cookies.clear()
        # 方案名不是 Bearer / 空令牌 / 签名被改 —— 三种都不认
        assert client.get("/api/cases",
                          headers={"Authorization": f"Basic {token}"}).status_code == 401
        assert client.get("/api/cases", headers={"Authorization": "Bearer "}).status_code == 401
        assert client.get("/api/cases",
                          headers={"Authorization": f"Bearer {token[:-2]}xx"}).status_code == 401
        assert client.get("/api/cases", headers={"Authorization": f"bearer {token}"}).status_code == 200

    def test_logout_keeps_bearer_token_valid_until_expiry(self, bearer_client):
        """登出只清 Cookie;HMAC 会话令牌是无状态的,到期前依旧有效(小程序契约需知)。"""
        assert bearer_client.post("/api/auth/logout", json={}).status_code == 200
        assert bearer_client.get("/api/cases").status_code == 200

    def test_expired_bearer_token_rejected(self, bearer_client, monkeypatch):
        from webapp import app as app_mod
        from webapp import auth as auth_mod

        with monkeypatch.context() as m:
            m.setattr(auth_mod, "SESSION_TTL", -1)         # 签出一枚已过期令牌
            expired = auth_mod.make_token(app_mod._AUTH_STORE, "admin")
        resp = bearer_client.get("/api/cases", headers={"Authorization": f"Bearer {expired}"})
        assert resp.status_code == 401


class TestProbes:
    """存活/就绪分离(/healthz /readyz):重启判定零依赖,就绪判定看存储目录;
    /api/health 仍是带资产计数的全量诊断,三件拨测端点免鉴权。"""

    def test_healthz_liveness_ignores_storage(self, client, tmp_path, monkeypatch):
        """liveness 契约:零依赖检查 —— 存储目录全部不可用时仍 200,重启判定永不误杀。"""
        from harness import storage

        for attr in ("CASES_DIR", "EVALSETS_DIR", "REPORTS_DIR", "DATA_DIR"):
            monkeypatch.setattr(storage, attr, tmp_path / "no_such_dir")
        resp = client.get("/healthz")
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "alive"
        assert body["app_version"]
        assert body["uptime_s"] >= 0

    def test_readyz_ready_when_storage_listable(self, client, hermetic_storage):
        resp = client.get("/readyz")
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "ready"
        assert body["app_version"]
        assert all(body["checks"].values())

    def test_readyz_503_names_missing_dir(self, client, hermetic_storage, tmp_path, monkeypatch):
        """就绪契约:目录缺失 → 503 + checks 逐项布尔 + detail 指名未就绪目录。"""
        from harness import storage

        monkeypatch.setattr(storage, "CASES_DIR", tmp_path / "missing_cases")
        resp = client.get("/readyz")
        assert resp.status_code == 503
        body = resp.json()
        assert body["status"] == "not_ready"
        assert body["checks"]["cases"] is False
        assert all(ok for name, ok in body["checks"].items() if name != "cases")
        assert "cases" in body["detail"]

    def test_readyz_503_when_dir_replaced_by_file(self, client, hermetic_storage,
                                                  tmp_path, monkeypatch):
        """目录被同名文件顶替(iterdir 抛 NotADirectoryError)同样判未就绪。"""
        from harness import storage

        impostor = tmp_path / "impostor"
        impostor.write_text("not a dir", encoding="utf-8")
        monkeypatch.setattr(storage, "REPORTS_DIR", impostor)
        resp = client.get("/readyz")
        assert resp.status_code == 503
        assert resp.json()["checks"]["reports"] is False

    def test_probes_stay_open_during_password_gate(self, make_client, monkeypatch):
        """初始口令门禁(default_credentials=true)只挡 /api/*:探针任何时刻可达。"""
        import webapp.app as app_mod
        import webapp.auth as auth_mod

        salt = "cd" * 16
        gated = {"secret": "s" * 64, "default_credentials": True,
                 "users": [{"username": "admin", "salt": salt,
                            "password_hash": auth_mod._hash(salt, "initial-pw-123")}]}
        monkeypatch.setattr(app_mod, "_AUTH_STORE", gated)
        with make_client() as tc:
            assert tc.get("/api/cases").status_code == 403     # 门禁确已在挡
            assert tc.get("/healthz").status_code == 200
            assert tc.get("/readyz").status_code == 200

    def test_probe_paths_public_in_openapi(self):
        """schema 如实标记免鉴权(Swagger 不撒谎,对齐 /api/health 的既有豁免口径)。"""
        from webapp.app import app

        schema = app.openapi()
        for path in ("/healthz", "/readyz"):
            assert schema["paths"][path]["get"]["security"] == []


class TestEvalsets:
    def test_list_evalsets(self, authed_client):
        body = authed_client.get("/api/evalsets").json()
        ids = {e["evalset_id"] for e in body}
        assert {"evalset_v1", "evalset_scenario_rain"} <= ids
        for e in body:
            assert e["case_count"] > 0

    def test_eval_run_on_scenario_evalset(self, authed_client, hermetic_storage):
        resp = authed_client.post("/api/eval/run",
                                  json={"version": "v2", "evalset": "evalset_scenario_rain"})
        assert resp.status_code == 200
        body = resp.json()
        assert body["total"] == 3 and body["accuracy"] == 1.0

    def test_eval_run_unknown_evalset_404(self, authed_client):
        resp = authed_client.post("/api/eval/run",
                                  json={"version": "v2", "evalset": "nope"})
        assert resp.status_code == 404

    def test_eval_run_unknown_version_404(self, authed_client):
        resp = authed_client.post("/api/eval/run", json={"version": "v9"})
        assert resp.status_code == 404

    def test_evolve_run_accepts_evalset_body(self, authed_client, hermetic_storage):
        resp = authed_client.post("/api/evolve/run", json={"evalset": "evalset_scenario_rain"})
        assert resp.status_code == 200
        body = resp.json()
        assert body["evalset_id"] == "evalset_scenario_rain"
        assert body["best"]["accuracy"] == 1.0

    def test_evolve_run_without_body_defaults(self, authed_client, hermetic_storage):
        """旧客户端不传 body 时兼容:默认 evalset_v1。"""
        resp = authed_client.post("/api/evolve/run")
        assert resp.status_code == 200
        assert resp.json()["evalset_id"] == "evalset_v1"

    @pytest.fixture
    def empty_evalset(self, hermetic_storage):
        """在隔离的 evalsets/ 下放一份不含任何 replaycase 的评测集清单。"""
        (hermetic_storage["evalsets"] / "evalset_empty.json").write_text(json.dumps({
            "evalset_id": "evalset_empty", "description": "没有任何 replaycase", "case_ids": []}),
            encoding="utf-8")

    def test_eval_run_rejects_empty_evalset(self, authed_client, hermetic_storage, empty_evalset):
        """空评测集挡在 HTTP 边界:400 且不归档 0/0 报告(harness 的 run_evalset 契约不变)。"""
        resp = authed_client.post("/api/eval/run",
                                  json={"version": "v2", "evalset": "evalset_empty"})
        assert resp.status_code == 400
        assert "evalset_empty" in resp.json()["detail"] and "为空" in resp.json()["detail"]
        assert list(hermetic_storage["reports"].iterdir()) == []

    def test_evolve_run_rejects_empty_evalset(self, authed_client, hermetic_storage, empty_evalset):
        """同一道闸覆盖自进化:空评测集 400,逐版本报告与进化记录都不落盘。"""
        resp = authed_client.post("/api/evolve/run", json={"evalset": "evalset_empty"})
        assert resp.status_code == 400
        assert "evalset_empty" in resp.json()["detail"] and "为空" in resp.json()["detail"]
        assert list(hermetic_storage["reports"].iterdir()) == []


class TestCaseLifecycle:
    def test_create_and_list_case(self, authed_client, hermetic_storage):
        resp = authed_client.post("/api/cases", json={
            "title": "单元测试沉淀的 case", "label": "测试标签", "dataset_name": "base",
            "segment": "S-01", "expected_level": "畅通",
        })
        assert resp.status_code == 200
        body = resp.json()
        assert body["added_to_evalset"] is True
        assert body["case"]["case_id"].startswith("rc-")

        cases = {c["case_id"]: c for c in authed_client.get("/api/cases").json()}
        assert body["case"]["case_id"] in cases

    def test_create_case_validations(self, authed_client, hermetic_storage):
        base = {"title": "t", "label": "l", "dataset_name": "base",
                "segment": "S-01", "expected_level": "畅通"}
        assert authed_client.post("/api/cases",
                                  json={**base, "title": ""}).status_code == 400
        assert authed_client.post("/api/cases",
                                  json={**base, "segment": "S-99"}).status_code == 400
        assert authed_client.post("/api/cases",
                                  json={**base, "expected_level": "飞行"}).status_code == 400
        assert authed_client.post("/api/cases",
                                  json={**base, "dataset_name": "../../etc"}).status_code in (400, 404)

    def test_delete_case_syncs_evalsets(self, authed_client, hermetic_storage):
        created = authed_client.post("/api/cases", json={
            "title": "待删除", "label": "测试标签", "dataset_name": "base",
            "segment": "S-01", "expected_level": "畅通",
        }).json()["case"]["case_id"]
        assert authed_client.delete(f"/api/cases/{created}").status_code == 200
        assert authed_client.delete(f"/api/cases/{created}").status_code == 404
        manifest = authed_client.get("/api/evalsets").json()
        v1 = next(e for e in manifest if e["evalset_id"] == "evalset_v1")
        assert v1["case_count"] == 13  # 删除后清单同步收缩,不悬空


class TestDocs:
    def test_help_center_served(self, client):
        """文档中心是产品的一部分:/help 无需登录即可访问,内容完整。"""
        resp = client.get("/help")
        assert resp.status_code == 200
        for fragment in ("快速开始", "核心概念", "鉴权方式", "API · 认证与会话",
                         "错误码约定", "端到端完整示例", "常见问题"):
            assert fragment in resp.text

    def test_index_served(self, client):
        resp = client.get("/")
        assert resp.status_code == 200
        assert "Transportation Harness" in resp.text


class TestAnalyzeAndCompare:
    def test_analyze(self, authed_client):
        resp = authed_client.post("/api/analyze",
                                  json={"version": "v2", "dataset_name": "base"})
        assert resp.status_code == 200
        body = resp.json()
        assert len(body["segments"]) > 0
        assert body["summary"]

    def test_analyze_empty_dataset_degrades(self, authed_client):
        resp = authed_client.post("/api/analyze",
                                  json={"version": "v2", "dataset_name": "empty"})
        assert resp.status_code == 200
        assert resp.json()["segments"] == []

    def test_compare_reports(self, authed_client, hermetic_storage):
        authed_client.post("/api/eval/run", json={"version": "v0"})
        authed_client.post("/api/eval/run", json={"version": "v2"})
        reports = authed_client.get("/api/reports").json()
        by_version = {r["version"]: r["report_id"] for r in reports}
        resp = authed_client.get(
            f"/api/compare?a={by_version['v0']}&b={by_version['v2']}")
        assert resp.status_code == 200
        body = resp.json()
        assert len(body["newly_passed"]) >= 12
        assert body["regressed"] == []

    def test_compare_same_evalset_ok(self, authed_client, hermetic_storage):
        """守卫不误伤:同评测集两份报告正常对比。"""
        authed_client.post("/api/eval/run", json={"version": "v0",
                                                  "evalset": "evalset_scenario_rain"})
        authed_client.post("/api/eval/run", json={"version": "v2",
                                                  "evalset": "evalset_scenario_rain"})
        reports = authed_client.get("/api/reports").json()
        by_version = {r["version"]: r["report_id"] for r in reports}
        resp = authed_client.get(
            f"/api/compare?a={by_version['v0']}&b={by_version['v2']}")
        assert resp.status_code == 200
        body = resp.json()
        assert {row["case_id"] for row in body["rows"]} == {"rsc-001", "rsc-002", "rsc-003"}

    def test_compare_cross_evalset_rejected(self, authed_client, hermetic_storage):
        """跨评测集对比一律 400:单侧 case 混入并集会让 newly_passed/regressed 失真。"""
        # 两跑用不同版本:save_report 文件名只含版本+秒级时间戳,同版本同秒会互相覆盖
        authed_client.post("/api/eval/run", json={"version": "v2"})
        authed_client.post("/api/eval/run",
                           json={"version": "v0", "evalset": "evalset_scenario_rain"})
        reports = authed_client.get("/api/reports").json()
        by_evalset = {r["evalset_id"]: r["report_id"] for r in reports}
        assert {"evalset_v1", "evalset_scenario_rain"} <= set(by_evalset)
        resp = authed_client.get(
            f"/api/compare?a={by_evalset['evalset_v1']}"
            f"&b={by_evalset['evalset_scenario_rain']}")
        assert resp.status_code == 400
        assert "evalset" in resp.json()["detail"]

    def test_report_id_traversal_rejected(self, authed_client):
        resp = authed_client.get("/api/reports/..%2F..%2Fwebapp%2Fauth")
        assert resp.status_code in (400, 404)


class TestOpsApi:
    def test_case_detail_endpoint(self, authed_client, hermetic_storage):
        body = authed_client.get("/api/cases/rc-0001").json()
        assert body["case_id"] == "rc-0001"
        assert body["checks"]
        assert authed_client.get("/api/cases/rc-9999").status_code == 404

    def test_health_exposes_app_version(self, client):
        body = client.get("/api/health").json()
        assert body["app_version"]
        assert body["versions"] == ["v0", "v1", "v2", "v3"]

    def test_evolve_with_baseline_param(self, authed_client, hermetic_storage):
        """API 支持指定基线:以 v1 为基线增量验证 v2。"""
        resp = authed_client.post("/api/evolve/run",
                                  json={"evalset": "evalset_v1", "baseline": "v1"})
        assert resp.status_code == 200
        body = resp.json()
        assert body["baseline"]["version"] == "v1"
        assert [r["version"] for r in body["rounds"]] == ["v2"]

    def test_evolve_unknown_baseline_404(self, authed_client, hermetic_storage):
        resp = authed_client.post("/api/evolve/run", json={"baseline": "v9"})
        assert resp.status_code == 404

    def test_evolve_baseline_at_tail_400(self, authed_client, hermetic_storage):
        """基线传最末登记版本:明确 400,而不是 IndexError → 500。
        最末版本随登记前进(v2 → v3),从注册表取实际末位,别写死。"""
        from pipeline.versions import PIPELINES

        resp = authed_client.post("/api/evolve/run", json={"baseline": list(PIPELINES)[-1]})
        assert resp.status_code == 400
        assert "没有待验证" in resp.json()["detail"]


class TestInitialPasswordGate:
    """初始口令未修改(default_credentials=true)时的门禁:
    仅放行 /api/health 与 /api/auth/*,其余业务接口对三种凭据一律 403。"""

    @pytest.fixture
    def gate_client(self, make_client, monkeypatch):
        """强制 default_credentials=true 的客户端(store 口令已知,便于登录改密)。"""
        import webapp.app as app_mod
        import webapp.auth as auth_mod

        salt = "ab" * 16
        gated = {"secret": "s" * 64, "default_credentials": True,
                 "users": [{"username": "admin", "salt": salt,
                            "password_hash": auth_mod._hash(salt, "initial-pw-123")}]}
        monkeypatch.setattr(app_mod, "_AUTH_STORE", gated)
        with make_client() as tc:
            yield tc

    def test_gate_blocks_protected_endpoints_for_anonymous(self, gate_client):
        assert gate_client.get("/api/cases").status_code == 403
        assert "初始口令" in gate_client.get("/api/cases").json()["detail"]
        assert gate_client.get("/api/health").status_code == 200

    def test_gate_blocks_even_with_valid_token_and_session(self, gate_client, api_token):
        """门禁先于凭据裁决:令牌与已登录会话在改密前同样只拿到 403。"""
        assert gate_client.get("/api/cases",
                               headers={"X-API-Token": api_token}).status_code == 403
        resp = gate_client.post("/api/auth/login",
                                json={"username": "admin", "password": "initial-pw-123"})
        assert resp.status_code == 200
        assert gate_client.get("/api/cases").status_code == 403  # 已登录,但门禁仍开着

    def test_changing_password_opens_the_gate(self, gate_client):
        assert gate_client.post("/api/auth/login",
                                json={"username": "admin",
                                      "password": "initial-pw-123"}).status_code == 200
        resp = gate_client.post("/api/auth/password",
                                json={"old_password": "initial-pw-123",
                                      "new_password": "brand-new-pw"})
        assert resp.status_code == 200
        assert gate_client.get("/api/cases").status_code == 200  # 门禁随改密解除

    def test_open_mode_bypasses_gate(self, make_client, monkeypatch):
        import webapp.app as app_mod

        monkeypatch.setattr(app_mod, "AUTH_MODE", "open")
        monkeypatch.setattr(app_mod, "_AUTH_STORE",
                            {"secret": "s" * 64, "default_credentials": True, "users": []})
        with make_client() as tc:
            assert tc.get("/api/cases").status_code == 200  # 演示模式不做门禁


class TestBatchOpsAndDiff:
    def test_compare_includes_check_diffs(self, authed_client, hermetic_storage):
        """v0 → v2 对比应给出 checks 级差分:rc-0001 的判分明细从失败变通过。"""
        authed_client.post("/api/eval/run", json={"version": "v0"})
        authed_client.post("/api/eval/run", json={"version": "v2"})
        reports = authed_client.get("/api/reports").json()
        by_version = {r["version"]: r["report_id"] for r in reports}
        body = authed_client.get(
            f"/api/compare?a={by_version['v0']}&b={by_version['v2']}").json()
        row = next(r for r in body["rows"] if r["case_id"] == "rc-0001")
        assert row["check_diffs"], "变化的 case 应携带 checks 级差分"
        assert any(d["status"] == "fixed" for d in row["check_diffs"])
        fixed = next(d for d in row["check_diffs"] if d["status"] == "fixed")
        assert fixed["type"] in ("classify", "metric")
        assert fixed["b_detail"]  # 修复后的判分明细可展示

    def test_compare_same_pass_has_empty_diffs(self, authed_client, hermetic_storage):
        authed_client.post("/api/eval/run", json={"version": "v1"})
        authed_client.post("/api/eval/run", json={"version": "v2"})
        reports = authed_client.get("/api/reports").json()
        by_version = {r["version"]: r["report_id"] for r in reports}
        body = authed_client.get(
            f"/api/compare?a={by_version['v1']}&b={by_version['v2']}").json()
        passed_rows = [r for r in body["rows"]
                       if r["a_passed"] and r["b_passed"] and r["case_id"] in
                       {c["case_id"] for c in authed_client.get("/api/cases").json()
                        if c["case_id"] <= "rc-0008"}]
        assert all(not r["check_diffs"] for r in passed_rows[:3])

    def test_batch_delete(self, authed_client, hermetic_storage):
        """批量删除:存在的删除、不存在的进 missing;评测集清单同步收缩。"""
        ids = []
        for i in range(2):
            ids.append(authed_client.post("/api/cases", json={
                "title": f"批量{i}", "label": "批量测试", "dataset_name": "base",
                "segment": "S-01", "expected_level": "畅通",
            }).json()["case"]["case_id"])
        body = authed_client.post("/api/cases/batch-delete",
                                  json={"ids": ids + ["rc-9999"]}).json()
        assert sorted(body["deleted"]) == sorted(ids)
        assert body["missing"] == ["rc-9999"]
        remaining = {c["case_id"] for c in authed_client.get("/api/cases").json()}
        assert not set(ids) & remaining
