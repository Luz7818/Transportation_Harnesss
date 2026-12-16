// 前端回归驱动器:把真实 app-board.js 载入最小 DOM/浏览器桩,驱动四类回归场景:
// 1) 基线报告查找(最新报告即当前基线的自比/回退标签)
// 2) 快捷对比(跨评测集候选过滤)
// 3) 报告详情请求与切回总览/重绘看板的竞态
// 用法:node tests/fixtures/board_logic_harness.mjs <webapp/static/app-board.js>;stdout 输出 JSON。
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(process.argv[2], "utf8");

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cs) => cs.forEach(c => set.add(c)),
    remove: (...cs) => cs.forEach(c => set.delete(c)),
    toggle: (c, force) => {
      const on = force === undefined ? !set.has(c) : !!force;
      if (on) set.add(c); else set.delete(c);
      return on;
    },
    contains: c => set.has(c),
  };
}

function makeEl(id, classes = []) {
  const style = { display: "", width: "", height: "", opacity: "", transform: "", top: "" };
  return {
    id: String(id), innerHTML: "", textContent: "", hidden: false, value: "", disabled: false,
    style, dataset: {}, options: [], selectedOptions: [],
    classList: makeClassList(classes),
    addEventListener() {}, removeEventListener() {},
    setAttribute() {}, getAttribute() { return null; },
    querySelector() { return null; }, querySelectorAll() { return []; },
    focus() {}, click() {}, remove() {}, appendChild() {}, insertAdjacentHTML() {},
  };
}

function makeStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); },
    clear: () => map.clear(),
  };
}

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]));

function makeEnv() {
  const els = new Map();
  const el = sel => {
    const key = String(sel);
    if (!els.has(key)) {
      const id = key.replace(/^#/, "");
      els.set(key, makeEl(id, id === "tab-dashboard" ? ["active"] : []));
    }
    return els.get(key);
  };
  const calls = [];
  const conclusions = [];
  const toasts = [];
  let apiHandler = null;
  const api = (url, opts) => (apiHandler ? apiHandler(url, opts) : Promise.resolve([]));
  const sessionStorage = makeStorage();
  const localStorage = makeStorage();
  const windowObj = { __dashData: null, __lastReport: null, open() {} };
  const documentObj = {
    hidden: false,
    addEventListener() {}, removeEventListener() {},
    querySelector: sel => el(sel), querySelectorAll: () => [],
    getElementById: id => el("#" + id),
    createElement: tag => makeEl(tag),
    body: makeEl("body"),
  };
  const ctx = vm.createContext({
    console: { log() {}, warn() {}, error() {}, info() {} },
    window: windowObj, document: documentObj,
    sessionStorage, localStorage,
    $: sel => el(sel), $$: () => [],
    esc,
    icon: () => "",
    pct: a => `${(Number(a) * 100).toFixed(1)}%`,
    fmtTs: t => String(t || ""),
    stopTag: () => "", deltaTag: () => "",
    emptyBox: (ico, title, sub) => `<div class="empty">${title}${sub || ""}</div>`,
    pill: p => `<span>${p}</span>`,
    toast: (msg, isErr) => { toasts.push({ msg: String(msg), isErr: !!isErr }); },
    setConclusion: (html, actionLabel, _actionFn, subHtml = "") => {
      conclusions.push({ html: String(html ?? ""), actionLabel: actionLabel || "", sub: String(subHtml ?? "") });
    },
    switchTab: tab => { calls.push({ switchTab: tab }); },
    closeDrawer: () => { calls.push({ closeDrawer: true }); },
    animateHide: () => {},
    withBusy: async (_btn, fn) => fn(),
    api,
    cmdkReports: [],
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    setTimeout: () => 0, clearTimeout() {},
    Promise,
  });
  ctx.globalThis = ctx;
  vm.runInContext(`${source}
;globalThis.__board = {
  findBaselineReport, baselineDiffFor, renderCompare, reportDetailHtml,
  renderReportWorkspace, dashOverview, renderDashboard, quickCompare,
  quickCompareVersion, renderDashOverview,
  getReportSeq: () => reportSeq,
  setReportSeq: v => { reportSeq = v; },
  getState: () => ({ dashMode, selectedReportId, reportSeq, currentEvalset, currentBaseline }),
  setState: p => {
    if ("dashMode" in p) dashMode = p.dashMode;
    if ("selectedReportId" in p) selectedReportId = p.selectedReportId;
    if ("currentEvalset" in p) currentEvalset = p.currentEvalset;
    if ("currentBaseline" in p) currentBaseline = p.currentBaseline;
    if ("evalsetOptions" in p) evalsetOptions = p.evalsetOptions;
    if ("cmdkReports" in p) cmdkReports = p.cmdkReports;
  },
};`, ctx);
  return {
    ctx, board: ctx.__board, els, calls, conclusions, toasts, sessionStorage, windowObj,
    setApiHandler(fn) { apiHandler = fn; },
  };
}

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

const SAME_SET_REPORTS = [
  { report_id: "rep_v2_new", version: "v2", evalset_id: "evalset_v1", accuracy: 0.8667,
    passed_count: 13, total: 15, timestamp: "2026-09-29T18:54:27", duration_ms: 12,
    changes: [], label_stats: {}, results: [] },
  { report_id: "rep_v1_old", version: "v1", evalset_id: "evalset_v1", accuracy: 0.7333,
    passed_count: 11, total: 15, timestamp: "2026-09-29T18:00:00" },
];

async function baselineScenarios() {
  const env = makeEnv();
  env.setApiHandler(async url => (url === "/api/reports" ? SAME_SET_REPORTS : {}));
  env.board.setState({ currentEvalset: "evalset_v1", currentBaseline: "v2" });
  const latest = SAME_SET_REPORTS[0];
  const base = env.board.findBaselineReport(latest, SAME_SET_REPORTS, "v2");
  const diff = env.board.baselineDiffFor(latest, SAME_SET_REPORTS, "v2");
  env.conclusions.length = 0;
  await env.board.renderCompare();
  const compareMainLatestBaseline = env.conclusions[env.conclusions.length - 1].html;

  // 回退到非基线版本报告:所选基线 v3 无报告,只能拿更早的 v1 报告做「上一份报告」
  env.conclusions.length = 0;
  env.sessionStorage.clear();
  env.board.setState({ currentBaseline: "v3" });
  await env.board.renderCompare();
  const compareMainFallback = env.conclusions[env.conclusions.length - 1].html;
  const fallbackDiff = env.board.baselineDiffFor(latest, SAME_SET_REPORTS, "v3");
  const fallbackDetailHtml = env.board.reportDetailHtml(latest, fallbackDiff);
  return {
    baseIsNull: base === null,
    diffIsNull: diff === null,
    compareMainLatestBaseline,
    compareMainFallback,
    fallbackDetailHtml,
  };
}

async function quickCompareScenarios() {
  const reports = [
    { report_id: "a_v3", version: "v3", evalset_id: "evalset_A", accuracy: 0.9,
      timestamp: "2026-01-04T00:00:00" },
    { report_id: "a_v2", version: "v2", evalset_id: "evalset_A", accuracy: 0.8,
      timestamp: "2026-01-03T00:00:00" },
    { report_id: "b_v3", version: "v3", evalset_id: "evalset_B", accuracy: 0.7,
      timestamp: "2026-01-02T00:00:00" },
    { report_id: "b_v3_old", version: "v3", evalset_id: "evalset_B", accuracy: 0.65,
      timestamp: "2026-01-01T00:00:00" },
    { report_id: "b_v2", version: "v2", evalset_id: "evalset_B", accuracy: 0.6,
      timestamp: "2025-12-31T00:00:00" },
  ];
  const env = makeEnv();
  env.board.setState({ cmdkReports: reports, currentEvalset: "evalset_B" });
  await env.board.quickCompareVersion("v3");
  const versionPreset = env.sessionStorage.getItem("harness_cmp");
  const versionToasts = [...env.toasts];

  env.sessionStorage.clear();
  env.toasts.length = 0;
  await env.board.quickCompare("b_v3_old");
  const reportPreset = env.sessionStorage.getItem("harness_cmp");
  const reportToasts = [...env.toasts];

  // 显式传评测集:从其它评测集的报告详情点「对比」也应按报告所属评测集取候选
  env.board.setState({ currentEvalset: "evalset_A" });
  env.sessionStorage.clear();
  env.toasts.length = 0;
  await env.board.quickCompare("b_v3_old", "evalset_B");
  const explicitPreset = env.sessionStorage.getItem("harness_cmp");
  const explicitToasts = [...env.toasts];

  const repB = { ...reports.find(r => r.report_id === "b_v3_old"), changes: [], label_stats: {}, results: [] };
  const detailHtml = env.board.reportDetailHtml(repB, null);

  // 当前评测集没有任何报告:不得拿其它评测集候选写入 preset,应给明确 toast
  env.board.setState({ currentEvalset: "evalset_C", cmdkReports: reports });
  env.sessionStorage.clear();
  env.toasts.length = 0;
  await env.board.quickCompareVersion("v3");
  const missingSetVersionPreset = env.sessionStorage.getItem("harness_cmp");
  const missingSetVersionToasts = [...env.toasts];

  env.sessionStorage.clear();
  env.toasts.length = 0;
  await env.board.quickCompare("b_v3_old");
  const missingSetReportPreset = env.sessionStorage.getItem("harness_cmp");
  const missingSetReportToasts = [...env.toasts];
  return {
    versionPreset: versionPreset ? JSON.parse(versionPreset) : null,
    versionToasts,
    reportPreset: reportPreset ? JSON.parse(reportPreset) : null,
    reportToasts,
    explicitPreset: explicitPreset ? JSON.parse(explicitPreset) : null,
    explicitToasts,
    detailHtml,
    missingSetVersionPreset: missingSetVersionPreset ? JSON.parse(missingSetVersionPreset) : null,
    missingSetVersionToasts,
    missingSetReportPreset: missingSetReportPreset ? JSON.parse(missingSetReportPreset) : null,
    missingSetReportToasts,
  };
}

function setupDash(env) {
  const report = {
    report_id: "r1", version: "v0", evalset_id: "evalset_v1", accuracy: 0.5,
    passed_count: 1, total: 2, timestamp: "2026-01-01T00:00:00", duration_ms: 10,
    changes: [], label_stats: {}, results: [],
  };
  const versions = [{ version: "v0", name: "V0", changes: [] }];
  const evalsets = [{ evalset_id: "evalset_v1", case_count: 2 }];
  env.windowObj.__dashData = {
    versions, reports: [report], evolutions: [], health: { case_count: 2 },
    activity: [], evalsets,
  };
  env.board.setState({
    dashMode: "overview", selectedReportId: null, currentEvalset: "evalset_v1",
    currentBaseline: "v0", evalsetOptions: evalsets, cmdkReports: [],
  });
  return { report, versions, evalsets };
}

async function dashOverviewRaceScenarios() {
  const successEnv = makeEnv();
  const { report } = setupDash(successEnv);
  let resolveDetail;
  successEnv.setApiHandler(url => {
    if (url === "/api/reports/r1") {
      return new Promise(res => { resolveDetail = res; });
    }
    return Promise.resolve([]);
  });
  successEnv.board.setState({ dashMode: "report", selectedReportId: "r1" });
  const pendingDetail = successEnv.board.renderReportWorkspace("r1");
  successEnv.board.dashOverview();
  const overviewHtml = successEnv.els.get("#tab-dashboard").innerHTML;
  const overviewConclusion = successEnv.conclusions[successEnv.conclusions.length - 1];
  resolveDetail(report);
  await pendingDetail;
  await flush();
  const afterResolveHtml = successEnv.els.get("#tab-dashboard").innerHTML;
  const afterResolveConclusion = successEnv.conclusions[successEnv.conclusions.length - 1];

  const failEnv = makeEnv();
  setupDash(failEnv);
  let rejectDetail;
  failEnv.setApiHandler(url => {
    if (url === "/api/reports/r1") {
      return new Promise((_res, rej) => { rejectDetail = rej; });
    }
    return Promise.resolve([]);
  });
  failEnv.board.setState({ dashMode: "report", selectedReportId: "r1" });
  const pendingFail = failEnv.board.renderReportWorkspace("r1");
  failEnv.board.dashOverview();
  const failOverviewHtml = failEnv.els.get("#tab-dashboard").innerHTML;
  const failOverviewConclusion = failEnv.conclusions[failEnv.conclusions.length - 1];
  rejectDetail(new Error("boom"));
  await pendingFail;
  await flush();
  const failAfterHtml = failEnv.els.get("#tab-dashboard").innerHTML;
  const failAfterConclusion = failEnv.conclusions[failEnv.conclusions.length - 1];

  // renderDashboard 也应递增 reportSeq,使详情在途请求失效
  const dashEnv = makeEnv();
  const fixtures = setupDash(dashEnv);
  dashEnv.setApiHandler(async url => ({
    "/api/versions": fixtures.versions,
    "/api/reports": [fixtures.report],
    "/api/evolutions": [],
    "/api/health": { case_count: 2 },
    "/api/evalsets": fixtures.evalsets,
    "/api/activity?limit=10": [],
  }[url] ?? []));
  dashEnv.board.setReportSeq(41);
  await dashEnv.board.renderDashboard();
  await flush();
  const seqAfterRenderDashboard = dashEnv.board.getReportSeq();

  return {
    success: {
      overviewHtmlHasLoop: overviewHtml.includes("自进化运行闭环"),
      overviewIsDetail: overviewHtml.includes("与最新版本对比"),
      afterResolveStillOverview: afterResolveHtml === overviewHtml,
      afterResolveHasDetail: afterResolveHtml.includes("与最新版本对比")
        || afterResolveHtml.includes("返回总览"),
      conclusionChanged: JSON.stringify(afterResolveConclusion) !== JSON.stringify(overviewConclusion),
      overviewConclusion,
      afterResolveConclusion,
    },
    failure: {
      afterRejectStillOverview: failAfterHtml === failOverviewHtml,
      afterRejectHasErrorCard: failAfterHtml.includes("报告加载失败"),
      conclusionChanged: JSON.stringify(failAfterConclusion) !== JSON.stringify(failOverviewConclusion),
      overviewConclusion: failOverviewConclusion,
      afterRejectConclusion: failAfterConclusion,
    },
    renderDashboardSeqBefore: 41,
    seqAfterRenderDashboard,
  };
}

const results = {
  baseline: await baselineScenarios(),
  quickCompare: await quickCompareScenarios(),
  dashOverviewRace: await dashOverviewRaceScenarios(),
};
process.stdout.write(JSON.stringify(results));
