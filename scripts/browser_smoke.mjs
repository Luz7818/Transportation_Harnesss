#!/usr/bin/env node
/**
 * 真实浏览器回归冒烟:无头 Chrome 经 DevTools Protocol 把看板的关键旅程走一遍,
 * 给前端改造提供确定性的回归依据。
 *
 * 用法(仓库根目录):node scripts/browser_smoke.mjs --out <截图输出目录>
 * 零依赖:只用 Node 内置模块(Node >= 22,自带 fetch 与 WebSocket)。
 *
 * 隔离(照 packaging/exe_entry.py 的数据家目录做法):
 * - 系统临时目录下建数据家目录并设 HARNESS_HOME:harness/paths.py 的 PROJECT_ROOT 随之整体重定向。
 *   cases、evalsets、pipeline/data、webapp/static 复制副本进去,reports 留空 —— 仓库里的评测资产只在
 *   播种时被读一次,被测服务与浏览器全程只碰副本:评测报告、新沉淀的 case 都落在临时目录里。
 * - 家目录里没有 .env;webapp/auth.json 由服务在 <家目录>/webapp/ 下新建。仓库根的那两份既不读也不写。
 * - 服务子进程不继承调用方环境:只给系统启动必需项与测试凭据(AUTH_MODE / AUTH_TOKEN / ADMIN_USER /
 *   ADMIN_PASSWORD),不带任何 LLM_* 变量,LLM 层走离线确定性 Mock。
 * - 无论成败,退出前关闭服务与浏览器、删除临时目录。
 *
 * 输出:<视图>-<light|dark>-<宽度>.png 与 summary.json 写进 --out 目录;stdout 逐项打印结果,
 * 末行固定为 SMOKE_JSON {...};失败项为 0 才退出码 0(已知产品缺陷见 KNOWN_FAILURES)。
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ══════════════════ 常量 ══════════════════
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// 播种清单同 packaging/exe_entry.py 的 _SEED_DIRS:去掉 reports(留空,评测报告从零归档)与 llm_cache(Mock 用不到)
const SEED_DIRS = ["cases", "evalsets", "pipeline/data", "webapp/static"];
const VIEWPORTS = [
  { width: 1440, height: 900 },   // 桌面
  { width: 1024, height: 768 },   // 平板
  { width: 390, height: 844 },    // 手机
];
const THEMES = ["light", "dark"];
const THEME_CN = { light: "亮色", dark: "暗色" };
// 侧栏五个页签视图(index.html 的 .nav-item[data-tab]):title 取自 app-core.js 的 TITLES;
// content 是「主内容已渲染」的判据,选自各视图渲染函数落下的节点
const TABS = {
  dashboard: { title: "评测看板", content: "#tab-dashboard .kpis .kpi" },
  cases: { title: "Case 管理", content: "#tab-cases #c-title" },
  compare: { title: "版本对比", content: "#tab-compare .card h3" },
  analyze: { title: "分析提交", content: "#tab-analyze #an-dataset" },
  settings: { title: "设置", content: "#tab-settings .card h3" },
};
// 第 8 条旅程的抽样元素:常态下带过渡动画的常见控件(没有过渡的元素不计入有效样本)
const TRANSITION_SELECTORS = [".nav-item", ".btn", ".entry-card", "#theme-toggle", ".side-toggle",
  ".topbar-panetoggle", ".vcard", ".card"];
// 390 触控热区扫描的交互元素清单(关键按钮/输入/触屏选择器;.row-sel-hit 另量 44×44)
const TOUCH_SELECTORS = [".btn", ".btn-hero", ".icon-btn", ".theme-btn", ".linklike",
  ".topbar-panetoggle", ".topbar-cmdk", ".chip2.click", ".nav-item", ".mobile-menu-btn",
  ".toast-act", ".diff-toggle", ".back-top", ".cmdk-item", "details summary", ".tp-item",
  ".station.click", "input:not([type=checkbox])", "select", "textarea", ".login-card input",
  ".row-sel-hit"];
const DRAFT_COMPLAINT = "冒烟回归:学府路雨天早高峰被误判为缓行,应判为拥堵";
// Settings 正常态侧桩快照:字段齐全(hot_reloaded/requires_restart 项按 snapshot() 契约),只在页面内临时替换 fetch 返回
const SETTINGS_STUB = {
  env_file: ".env", env_file_exists: true, secrets_masked: true,
  hot_reloaded: [{
    key: "LLM_MODEL", set: true, value: "mock-model", secret: false, restart_required: false,
    source: "file", default: "mock", example: "mock-model", description: "模型名称(冒烟侧桩快照)",
  }],
  requires_restart: [{
    key: "HOST", set: false, value: "", secret: false, restart_required: true,
    source: "default", default: "127.0.0.1", example: "127.0.0.1", description: "监听地址(冒烟侧桩快照)",
  }],
  restart_pending_keys: [],
  note: "侧桩快照:仅由冒烟页面内临时 fetch 替换返回,不读写服务器 .env",
};
// 各页签结论文案断言:零报告(评测前)与单报告无基线(journey5 仅 1 份 reports / 全程无 /api/evolve)
const ZERO_REPORT_EXPECT = {
  dashboard: { must: [/尚未建立基线结论/] },
  cases: { must: [/Case 库共 \d+ 条可重放用例/] },
  compare: { must: [/报告不足两份/, /较基线/] },
  analyze: { must: [/尚未生成评测报告/, /基线/] },
  settings: { must: [/配置读取受限/] },
};
const ONE_REPORT_EXPECT = {
  dashboard: { must: [/仅有/, /一份报告/, /尚无可对比基线/] },
  cases: { must: [/Case 库共 \d+ 条可重放用例/] },
  compare: { must: [/报告不足两份/, /较基线/] },
  analyze: { must: [/同评测集暂无基线报告可对比/] },
  settings: { must: [/配置读取受限/] },
};
const CASE_TITLE = "浏览器冒烟回归用例";
const CASE_LABEL = "冒烟回归";
const CASE_NOTES = "node scripts/browser_smoke.mjs 自动回归生成";
const RUN_BUDGET_MS = 110_000;   // 整次运行的硬上限(需求是 120 秒内)

/**
 * 基线上就失败、且确认是产品既有缺陷(不是工具问题)的检查项:按检查项 id 登记,不计入退出码。
 * 修好后对应检查转为通过,输出里会提示可删除 —— 修好后它自动从失败里消失。
 * `only` 是防掩体:这几项都是汇总类检查,只有失败明细里「每一条」都吻合这个已知形态才算已知;
 * 夹带任何新的错误照样判失败。每条都要写清证据(文件:行),否则不许往这里加。
 */
const CAUSE_LOGIN_PAGE_401 = "未登录冷加载仍有 1 次 GET /api/llm/status → 401:来源是 app-core.js:418 的 boot() 里" +
  " app-core.js:421 调用的 loadHealth(),其 app-core.js:488 进入后于 app-core.js:491 请求了需要登录的 /api/llm/status;" +
  "结果被 .catch(() => null) 兜住,功能无碍,但真实浏览器控制台同样会留下一条 401 红字";
const KNOWN_FAILURES = [
  { id: "1.3", reason: CAUSE_LOGIN_PAGE_401, only: /\/api\/llm\/status$/ },
  { id: "1.5", reason: CAUSE_LOGIN_PAGE_401, only: /^GET \/api\/llm\/status → 401$/ },
  { id: "9.1", reason: CAUSE_LOGIN_PAGE_401, only: /\/api\/llm\/status$/ },
  { id: "9.3", reason: CAUSE_LOGIN_PAGE_401, only: /^GET \/api\/llm\/status → 401$/ },
];

const USAGE = `用法:node scripts/browser_smoke.mjs --out <截图输出目录>
  --out <目录>   截图(<视图>-<light|dark>-<宽度>.png)与 summary.json 的输出目录(必填)
退出码:0 = 失败项为 0;1 = 有失败项或环境不满足;2 = 参数错误
`;

// ══════════════════ 运行期状态 ══════════════════
const T0 = Date.now();
// 测试凭据每次运行随机生成,只进服务子进程的环境,不写进任何文件
const USER = "smoke";                              // ADMIN_USER:仅允许字母/数字/下划线/连字符(webapp/auth.py)
const TOKEN = randomBytes(18).toString("hex");     // AUTH_TOKEN:>= 16 字符
const PASSWORD = randomBytes(18).toString("hex");  // ADMIN_PASSWORD:8~64 位

const checks = [];
const shots = [];
const requests = new Map();   // requestId → { id, url, method, type, postData, status, failure, done, wallTime }
const problems = { console: [], exception: [], request: [], expected: [] };
let tmpRoot = null, home = null, server = null, browser = null, cdp = null, page = null;
let origin = "", loggedIn = false, bootMs = null, browserVersion = "未知", serverReadyMs = null;
let viewport = VIEWPORTS[0];
let stdoutChain = Promise.resolve();
let cleanupPromise = null, finishPromise = null;
let envBroken = false, timedOut = false, sealed = false, frameProbe = null, vtProbe = null;
class UsageError extends Error {}
class StepAborted extends Error {}   // 前置步骤失败:已记录,后续步骤不必再做
class EnvBroken extends Error {}    // 运行环境前提不成立(如浏览器跑不了动效):已记录,后面的旅程一律不跑

const VT_PROBE_LIMIT_MS = 4000;   // 一次空回调的 View Transition 多久没收场就认定环境跑不了动效
const fps = probe => (probe && probe.fps) || 0;

// ══════════════════ 输出与检查项 ══════════════════
function out(text, last = false) {   // 顺序写 stdout;返回的 Promise 在数据真正写出后完成(退出前要等它)
  if (sealed) return Promise.resolve();   // 末行 SMOKE_JSON 已经入队:之后迟到的行一律丢弃,保住「末行固定」
  if (last) sealed = true;   // 末行入队的同时封口(同一步完成,中间插不进别的行)
  stdoutChain = stdoutChain.then(() => new Promise(resolve => process.stdout.write(text, resolve)));
  return stdoutChain;
}

/** always = 看门狗中止之后也照样记录(只给工具自身的收尾检查用) */
async function check(id, title, fn, { always = false } = {}) {
  // 看门狗已中止整次运行:不再追加检查;中止那一刻还在途的检查也不算数 ——
  // 否则浏览器一关,后面会报出一串「DevTools 连接已关闭」的假失败,把真正的问题淹掉
  if (timedOut && !always) return false;
  const started = Date.now();
  let status = "pass", detail = "";
  try {
    detail = (await fn()) ?? "";
    if (typeof detail !== "string") detail = JSON.stringify(detail);
  } catch (e) {
    status = "fail";
    detail = e instanceof Error ? e.message : String(e);
  }
  if (timedOut && !always) return false;
  // 已知缺陷的认定:id 对得上,且失败明细的每一条都吻合登记的形态 —— 夹带新问题就不算,照样判失败
  const known = KNOWN_FAILURES.find(k => k.id === id && (status !== "fail" || consistsOf(detail, k.only)));
  if (status === "fail" && known) status = "known";
  const ms = Date.now() - started;
  checks.push({ id, title, status, ms, detail, ...(known ? { knownReason: known.reason } : {}) });
  const tag = { pass: "PASS", fail: "FAIL", known: "KNOWN" }[status];
  let line = `[${tag}] ${id} ${title}`;
  if (status === "pass") line += detail ? ` — ${detail}` : "";
  else line += `\n       原因:${detail}`;
  if (status === "pass" && known) line += "\n       (KNOWN_FAILURES 登记的缺陷本次未复现:间歇性缺陷属正常,确认已修复后请删掉该条)";
  if (status === "known") line += "\n       (已知产品缺陷,不计入退出码)";
  await out(line + "\n");
  return status !== "fail";
}

/** 失败明细里逐条列出的问题(第一行之后)是否全部吻合某个已知形态 */
function consistsOf(detail, pattern) {
  const lines = detail.split("\n").slice(1).map(s => s.trim()).filter(Boolean);
  return lines.length > 0 && lines.every(line => pattern.test(line));
}

async function step(id, title, fn, { fatal = false } = {}) {   // 前置步骤:失败即中止;fatal = 环境前提不成立,连后面的旅程都不跑
  if (!(await check(id, title, fn))) throw fatal ? new EnvBroken() : new StepAborted();
}

async function journey(no, name, fn) {
  if (envBroken || timedOut) return;   // 环境前提不成立 / 看门狗已中止:后面的旅程一律不跑
  await out(`\n== ${no} ${name} ==\n`);
  try {
    await fn();
  } catch (e) {
    if (timedOut) return;
    if (e instanceof StepAborted) await out("  (前置步骤失败,本旅程余下的检查无从执行,已跳过)\n");
    else if (e instanceof EnvBroken) { envBroken = true; await out("  (运行环境不满足前提,后面的旅程不再执行)\n"); }
    else await check(`${no}.x`, `${name}:流程意外中断`, async () => { throw e; });
  }
}

// ══════════════════ 小工具 ══════════════════
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const q = JSON.stringify;
const pathname = url => new URL(url).pathname;
const elapsed = () => ((Date.now() - T0) / 1000).toFixed(1);

function expectEq(actual, expected, what) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}:期望 ${JSON.stringify(expected)},实际 ${JSON.stringify(actual)}`);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

class Ring {   // 子进程日志的环形缓冲:只在失败时打印末尾
  constructor(n) { this.n = n; this.lines = []; }
  push(chunk) {
    this.lines.push(...String(chunk).split(/\r?\n/));
    if (this.lines.length > this.n) this.lines.splice(0, this.lines.length - this.n);
  }
  text() { return this.lines.filter(Boolean).slice(-14).join("\n"); }
}

// ══════════════════ 页面侧助手(随每个新文档注入) ══════════════════
const PAGE_HELPERS = `(() => {
  const shownEl = el => {
    if (!el) return false;
    const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity) > 0.01
      && r.width > 0 && r.height > 0;
  };
  const shown = target => shownEl(typeof target === "string" ? document.querySelector(target) : target);
  const tag = el => el.tagName.toLowerCase() + (el.id ? "#" + el.id : "")
    + (typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".") : "");
  // 祖先可见性:祖先 display/visibility/opacity/hidden 或裁切容器宽高归零都算不可见
  const deepShown = el => {
    if (!el || typeof el.getBoundingClientRect !== "function") return false;
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (n.hidden || cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse"
        || parseFloat(cs.opacity) <= 0.01) return false;
      const nr = n.getBoundingClientRect();
      if ((cs.overflow !== "visible" || cs.overflowX !== "visible" || cs.overflowY !== "visible")
        && (nr.width <= 1 || nr.height <= 1)) return false;
    }
    return shownEl(el);
  };
  const rectOverlap = (a, b) => {
    const ix = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
    const iy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    return ix * iy;
  };
  // View Transition 在途数:getAnimations() 未必带得上 ::view-transition 伪元素的动画,
  // 这里只包一层计数(不改变其行为),供「等动画走完」判断
  let vtInFlight = 0;
  const startViewTransition = document.startViewTransition;
  if (typeof startViewTransition === "function") {
    document.startViewTransition = function (callback) {
      const transition = startViewTransition.call(document, callback);
      vtInFlight += 1;
      const release = () => { vtInFlight -= 1; };
      transition.finished.then(release, release);
      return transition;
    };
  }
  window.__smoke = {
    shown, shownEl,
    shownAll: sel => { const els = [...document.querySelectorAll(sel)]; return els.length > 0 && els.every(shownEl); },
    hidden: sel => { const el = document.querySelector(sel); return !!el && !shownEl(el); },
    count: sel => document.querySelectorAll(sel).length,
    vtInFlight: () => vtInFlight,
    text: sel => { const el = document.querySelector(sel); return el ? el.textContent.replace(/\\s+/g, " ").trim() : null; },
    tag,
    theme: () => document.documentElement.dataset.theme,
    sidebarWidth: () => document.querySelector(".sidebar").getBoundingClientRect().width,
    overflow: () => { const de = document.documentElement; return { scrollWidth: de.scrollWidth, clientWidth: de.clientWidth }; },
    // 真正把文档撑宽的元素:右缘越过视口,且祖先里没有可横向滚动的容器把它裁住
    overflowOffenders: () => {
      const limit = document.documentElement.clientWidth + 1, found = [];
      const clipped = el => {
        for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
          const o = getComputedStyle(a).overflowX;
          if (a.scrollWidth > a.clientWidth + 1 && (o === "auto" || o === "scroll" || o === "hidden" || o === "clip")) return true;
        }
        return false;
      };
      for (const el of document.querySelectorAll("body *")) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.right > limit && !clipped(el)) found.push(tag(el) + "(right=" + Math.round(r.right) + ")");
        if (found.length >= 5) break;
      }
      return found.join(", ") || "(未定位到越界元素)";
    },
    transitions: sels => sels.map(sel => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const raw = getComputedStyle(el).transitionDuration;
      return { sel, raw, max: raw.split(",").reduce((m, s) => Math.max(m, parseFloat(s) || 0), 0) };
    }).filter(Boolean),
    width: sel => { const el = document.querySelector(sel); return el ? el.getBoundingClientRect().width : null; },
    deepShown,
    // 触控热区扫描:只量深可见元素;高度 <44 违约,.row-sel-hit 另量宽度 ≥44
    touchScan: sels => {
      const seen = new Set(), bySelector = {}, violations = [], samples = [];
      for (const sel of sels) {
        let els = [];
        try { els = [...document.querySelectorAll(sel)]; } catch { continue; }
        for (const el of els) {
          if (seen.has(el) || !deepShown(el)) continue;
          seen.add(el);
          const r = el.getBoundingClientRect();
          const w = Math.round(r.width * 10) / 10, h = Math.round(r.height * 10) / 10;
          bySelector[sel] = (bySelector[sel] || 0) + 1;
          const isHit = el.classList.contains("row-sel-hit");
          if (h < 43.5 || (isHit && w < 43.5)) {
            if (violations.length < 12) violations.push(sel + " " + tag(el) + " " + w + "×" + h);
          }
          if (samples.length < 8) samples.push(tag(el) + " " + Math.round(w) + "×" + Math.round(h));
        }
      }
      return { count: seen.size, bySelector, violations, samples };
    },
    // 结论条与主操作(先把滚动复位到顶部,再看首屏)
    conclusion: tab => {
      const scroller = document.querySelector("#scroll-area");
      if (scroller && scroller.scrollTop) scroller.scrollTop = 0;
      if (window.scrollTo) window.scrollTo(0, 0);
      const box = document.querySelector("#page-conclusion");
      const textEl = box && box.querySelector(".concl-text");
      const clone = textEl ? textEl.cloneNode(true) : null;
      let small = "";
      if (clone) {
        const sm = clone.querySelector("small");
        if (sm) { small = sm.textContent.replace(/\\s+/g, " ").trim(); sm.remove(); }
      }
      const main = clone ? clone.textContent.replace(/\\s+/g, " ").trim() : "";
      const full = textEl ? textEl.textContent.replace(/\\s+/g, " ").trim() : "";
      const action = box && box.querySelector(".concl-action");
      const ar = action ? action.getBoundingClientRect() : null;
      const actionShown = action ? shownEl(action) : false;
      const tabEl = document.querySelector("#tab-" + tab);
      const primaries = tabEl ? [...tabEl.querySelectorAll(".btn")].filter(el => shownEl(el)
        && !el.classList.contains("secondary") && !el.classList.contains("danger")) : [];
      return {
        hidden: !box || box.hidden, shown: shownEl(box), main, small, full,
        actionCount: box ? box.querySelectorAll(".concl-action").length : 0,
        actionShown,
        actionRect: ar ? { top: Math.round(ar.top), bottom: Math.round(ar.bottom),
          left: Math.round(ar.left), right: Math.round(ar.right) } : null,
        actionInView: !!ar && actionShown && ar.top >= -0.5 && ar.bottom <= innerHeight + 0.5
          && ar.left >= -0.5 && ar.right <= innerWidth + 0.5,
        tabPrimary: primaries.map(el => (el.textContent || "").trim().slice(0, 40)),
        subShown: shownEl(document.querySelector("#page-sub")),
        subText: ((document.querySelector("#page-sub") || {}).textContent || "").replace(/\\s+/g, " ").trim(),
      };
    },
    // toast 快照:读屏属性、毛玻璃、动作按钮与可见表单/#baseline-pick 的相交面积
    toastCheck: () => {
      const el = document.querySelector("#toast");
      if (!el) return null;
      const cs = getComputedStyle(el), tr = el.getBoundingClientRect();
      const overlaps = [];
      const targets = [...document.querySelectorAll("input, select, textarea")]
        .filter(n => !el.contains(n) && deepShown(n));
      const bp = document.querySelector("#baseline-pick");
      if (bp && deepShown(bp) && !targets.includes(bp)) targets.push(bp);
      for (const n of targets) {
        const area = rectOverlap(tr, n.getBoundingClientRect());
        if (area > 0) overlaps.push(tag(n) + "×" + Math.round(area));
      }
      const act = el.querySelector(".toast-act");
      return {
        shown: shownEl(el), hidden: !!el.hidden, inert: !!el.inert, show: el.classList.contains("show"),
        role: el.getAttribute("role"), ariaLive: el.getAttribute("aria-live"),
        backdropFilter: cs.backdropFilter || cs.webkitBackdropFilter || "",
        backgroundImage: cs.backgroundImage || "",
        actionCount: el.querySelectorAll(".toast-act").length,
        actionText: act ? (act.textContent || "").trim() : "",
        rect: { top: Math.round(tr.top), bottom: Math.round(tr.bottom),
          left: Math.round(tr.left), right: Math.round(tr.right) },
        overlaps,
      };
    },
    // 四站闭环几何/文字/灯色快照
    loopInfo: () => {
      const scope = document.querySelector("#tab-dashboard");
      const ring = scope && scope.querySelector(".loop-ring");
      if (!ring) return { error: "看板缺少 .loop-ring" };
      const stations = [...ring.querySelectorAll(".station")];
      const cols = getComputedStyle(ring).gridTemplateColumns || "";
      const tracks = cols.trim() ? cols.trim().split(/\\s+/).length : 0;
      const loopback = scope.querySelector(".loop .loopback");
      const lbLabel = scope.querySelector(".loop .loopback .lb-label");
      const ringBefore = getComputedStyle(ring, "::before");
      return {
        tracks, cols, count: stations.length,
        ringBeforeStyle: ringBefore.borderTopStyle, ringBeforeWidth: ringBefore.borderTopWidth,
        flowDots: ring.querySelectorAll(".flow-dot").length,
        loopback: {
          shown: shownEl(loopback), text: lbLabel ? (lbLabel.textContent || "").replace(/\\s+/g, " ").trim() : "",
          borderTop: loopback ? getComputedStyle(loopback).borderTopStyle : "",
        },
        stations: stations.map(el => {
          const r = el.getBoundingClientRect();
          const lamps = [...el.querySelectorAll(".sig-lights .lamp")];
          return {
            tag: el.tagName, role: el.getAttribute("role"), ariaLabel: el.getAttribute("aria-label"),
            ariaCurrent: el.getAttribute("aria-current"), isCurrent: el.classList.contains("is-current"),
            lightsCount: el.querySelectorAll(".sig-lights").length, lampCount: lamps.length,
            lampClass: lamps[0] ? String(lamps[0].className || "") : "",
            after: getComputedStyle(el, "::after").content,
            title: ((el.querySelector(".s-title") || {}).textContent || "").trim(),
            rect: { top: Math.round(r.top), left: Math.round(r.left),
              w: Math.round(r.width), h: Math.round(r.height) },
          };
        }),
      };
    },
    // 静态外观快照:毛玻璃 / 背景渐变 / 伪元素光斑
    flatProbe: sel => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const cs = getComputedStyle(el), bf = getComputedStyle(el, "::before");
      return {
        backdropFilter: cs.backdropFilter || cs.webkitBackdropFilter || "",
        backgroundImage: cs.backgroundImage || "",
        backgroundClip: cs.backgroundClip || "",
        webkitBackgroundClip: cs.webkitBackgroundClip || "",
        beforeContent: bf.content, beforeImage: bf.backgroundImage || "",
      };
    },
    // 元素自身的过渡 / 动画都已停稳(读宽度之类的几何值之前先等它)
    settled: sel => { const el = document.querySelector(sel); return !!el && el.getAnimations().every(a => a.playState !== "running"); },
    // 像用户那样把它滚进视口:首屏以下的内容有滚动驱动的入场动画(app.css 的 animation-timeline: view()),
    // 不滚到位就一直停在 opacity: 0
    reveal: sel => {
      const el = document.querySelector(sel);
      if (el) el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      return !!el;
    },
    // 环境自检用的两把尺子:
    // ① 空回调的 View Transition 能否在 limit 毫秒内收场 —— 快照层不撤走,整页就一直点不了;
    // ② 连续 n 帧 rAF 的平均帧率(从第 1 帧回调之后起算,排除加载后首帧的等待),只作环境信息
    vtProbe: limit => new Promise(resolve => {
      if (typeof document.startViewTransition !== "function") return resolve({ supported: false, ok: false, why: "浏览器不支持 View Transition" });
      const t0 = performance.now();
      let settled = false;
      const finish = (ok, why) => {
        if (settled) return;
        settled = true;
        resolve({ supported: true, ok, ms: Math.round(performance.now() - t0), ...(why ? { why } : {}) });
      };
      setTimeout(() => finish(false, "超时未收场"), limit);
      try {
        const transition = document.startViewTransition(() => {});
        transition.finished.then(() => finish(true), e => finish(false, String(e)));
      } catch (e) { finish(false, String(e)); }
    }),
    raf: n => new Promise(resolve => {
      let first = 0, count = 0;
      const done = timedOut => resolve({
        fps: count > 1 ? Math.round((count - 1) * 1000 / (performance.now() - first)) : 0,
        ...(timedOut ? { timedOut: true } : {}),
      });
      (function tick() {
        if (!first) first = performance.now();
        count += 1;
        if (count > n) return done(false);
        requestAnimationFrame(tick);
      })();
      setTimeout(() => done(true), 3000);
    }),
    // 出错时的现场快照:让「等不到」的失败自带可读上下文
    state: () => {
      // 三个顶层视图:index.html 里欢迎页 / 登录页的 id 带 view- 前缀,应用壳是 #app
      const view = ["view-welcome", "view-login", "app"].filter(id => shownEl(document.getElementById(id))).map(id => id.replace("view-", ""));
      const panel = document.querySelector("#aipanel"), sidebar = document.querySelector(".sidebar");
      return {
        visibleViews: view.join("+") || "无",
        activeTab: (document.querySelector("main section.page.active") || {}).id || null,
        aiOpen: panel ? panel.classList.contains("open") : null,
        aiPanelWidth: panel ? Math.round(panel.getBoundingClientRect().width) : null,
        sidebarWidth: sidebar ? Math.round(sidebar.getBoundingClientRect().width) : null,
        theme: document.documentElement.dataset.theme,
        viewTransitionsInFlight: vtInFlight,
        runningAnimations: document.getAnimations().filter(a => a.playState === "running").length,
        viewport: innerWidth + "x" + innerHeight,
      };
    },
  };
})();`;

// 首屏可交互 = 登录视图第一次可见的时刻;performance.now() 以导航起点为 0
const BOOT_PROBE = `(() => {
  window.__smokeBootMs = null;
  new MutationObserver(() => {
    if (window.__smokeBootMs !== null) return;
    const el = document.getElementById("view-login");
    if (el && !el.classList.contains("hidden")) window.__smokeBootMs = performance.now();
  }).observe(document, { attributes: true, attributeFilter: ["class"], childList: true, subtree: true });
})();`;

// ══════════════════ DevTools Protocol 客户端 ══════════════════
class Cdp {
  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.onerror = () => reject(new Error(`DevTools WebSocket 连接失败:${url}`));
      ws.onopen = () => resolve(new Cdp(ws));
    });
  }

  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = [];
    ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${msg.error.message}(code ${msg.error.code})`));
        else p.resolve(msg.result);
      } else if (msg.method) {
        for (const l of this.listeners) {
          if (l.method === msg.method && (!l.sessionId || l.sessionId === msg.sessionId)) l.fn(msg.params);
        }
      }
    };
    ws.onclose = () => {
      for (const p of this.pending.values()) p.reject(new Error("DevTools 连接已关闭"));
      this.pending.clear();
    };
  }

  send(method, params = {}, sessionId) {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(`DevTools 连接未打开,无法发送 ${method}`));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  on(method, fn, sessionId) { this.listeners.push({ method, fn, sessionId }); }
  close() { this.ws.close(); }
}

// ══════════════════ 页面操作 ══════════════════
async function evaluate(expression) {
  const r = await page.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error(`页面内脚本出错:${(d.exception && d.exception.description) || d.text}`);
  }
  return r.result.value;
}

const shown = sel => `__smoke.shown(${q(sel)})`;
const shownAll = sel => `__smoke.shownAll(${q(sel)})`;
const hidden = sel => `__smoke.hidden(${q(sel)})`;
const activeTab = tab => `document.querySelector("#tab-${tab}").classList.contains("active")`;

/** 等条件成立(每 60ms 轮询一次页面表达式),不睡固定时长;超时给出最后取值与页面现场 */
async function waitFor(expression, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  let last;
  do {
    last = await evaluate(expression);
    if (last) return last;
    await sleep(60);
  } while (Date.now() < deadline);
  let scene = "";
  try { scene = `;页面现场 ${JSON.stringify(await evaluate("__smoke.state()"))}`; } catch { /* 页面都没了就只剩取值 */ }
  throw new Error(`${label}:${timeout}ms 内未出现(最后取值 ${JSON.stringify(last)}${scene})`);
}

/** 等有限时长的动画、View Transition 与数字滚动全部结束(无限循环与滚动驱动的动画不算),让截图与读数落在稳定态 */
async function settle(maxMs = 1200) {
  await evaluate(`new Promise(resolve => {
    const deadline = performance.now() + ${maxMs};
    const finiteRunning = () => document.getAnimations().some(a => a.playState === "running" && a.timeline === document.timeline
      && Number.isFinite(a.effect && a.effect.getComputedTiming().endTime));
    const countUpsDone = () => [...document.querySelectorAll("[data-countup]")]
      .every(el => el.textContent.trim() === String(Math.round(parseFloat(el.dataset.countup))));
    (function tick() {
      if ((!finiteRunning() && countUpsDone() && __smoke.vtInFlight() === 0) || performance.now() > deadline) return resolve(true);
      setTimeout(tick, 50);
    })();
  })`);
}

/**
 * 真实鼠标点击:先等上一处操作的过渡与 View Transition 走完(按钮不再移动,快照层也已撤走),
 * 再确认元素可点 —— 滚进视口、有尺寸、点击点命中它自己 —— 然后按下 / 抬起。
 */
async function locate(selector, label) {
  const ready = `(() => {
    const sel = ${q(selector)}, el = document.querySelector(sel);
    if (!el) { window.__smokeClickWhy = "页面上找不到该元素"; return false; }
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    window.__smokeClickWhy = r.width === 0 || r.height === 0 ? "元素尺寸为 0(不可见)"
      : !hit ? "点击点落在视口之外"
      : hit.closest(sel) ? "" : "点击点(" + Math.round(x) + "," + Math.round(y) + ")被「" + __smoke.tag(hit) + "」挡住";
    return window.__smokeClickWhy ? false : { x, y };
  })()`;
  try { return await waitFor(ready, "", 12000); }
  catch { throw new Error(`${label}:${await evaluate("window.__smokeClickWhy")}(等了 12s 仍不可点)`); }
}

async function press(pt, clickCount) {
  await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", buttons: 1, clickCount });
  await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", buttons: 0, clickCount });
}

async function click(selector, label = selector) {
  await settle();
  const pt = await locate(selector, label);
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
  await press(pt, 1);
}

/** 真实双击:第二次按下 / 抬起带 clickCount=2,浏览器据此派发 dblclick */
async function doubleClick(selector, label = selector) {
  await settle();
  const pt = await locate(selector, label);
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
  await press(pt, 1);
  await press(pt, 2);
}

async function type(selector, text, label = selector) {
  await click(selector, label);
  await page.send("Input.insertText", { text });
  const got = await evaluate(`document.querySelector(${q(selector)}).value`);
  if (got !== text) throw new Error(`${label}:输入后取值为 ${JSON.stringify(got)},期望 ${JSON.stringify(text)}`);
}

/** 真实键盘敲一次:Enter 带 text 触发默认动作;方向键/Tab 用 rawKeyDown */
async function keyTap(key, code, vk, text = "") {
  const base = { key, code, windowsVirtualKeyCode: vk };
  if (text) await page.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, text });
  else await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

/** 点侧栏导航切到某页签,等它的主内容渲染出来、顶栏标题换过来 */
async function gotoTab(tab) {
  const spec = TABS[tab];
  await click(`.nav-item[data-tab="${tab}"]`, `侧栏「${spec.title}」`);
  await waitFor(`${activeTab(tab)} && ${shown(spec.content)}`, `「${spec.title}」主内容渲染`);
  const title = await evaluate("__smoke.text(\"#page-title\")");
  expectEq(title, spec.title, "顶栏标题");
}

const AI_OPEN = `document.querySelector("#aipanel").classList.contains("open") === true`;
// 面板收起时 width: 0 但仍留着 1px 左边框(全局 box-sizing: border-box,方框宽恰为 1px):
// 「收起」= 没有 open 且可用宽度不足 2px —— 不能拿「矩形宽 > 0」当可见性,否则收起了也判成可见
const AI_CLOSED = `!(${AI_OPEN}) && __smoke.width("#aipanel") < 2`;
/** 把 AI 面板置为指定状态:收起用面板自身的关闭按钮,展开用右缘导轨 */
async function ensureAi(open) {
  if (await evaluate(open ? AI_OPEN : AI_CLOSED)) return;
  await click(open ? "#ai-rail" : '#aipanel .ai-head button[aria-label="收起智能助手"]',
    open ? "右缘「智能助手」导轨" : "AI 面板关闭按钮");
  await waitFor(open ? `${AI_OPEN} && ${shown("#aipanel .ai-head")}` : AI_CLOSED, `AI 面板${open ? "展开" : "收起"}`);
}

async function setViewport(vp) {
  viewport = vp;
  await page.send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: false });
  await waitFor(`innerWidth === ${vp.width} && innerHeight === ${vp.height}`, `视口切换为 ${vp.width}×${vp.height}`);
}

/** 截图落盘:<视图>-<light|dark>-<宽度>.png,并核对像素尺寸与视口一致 */
async function screenshot(view) {
  const theme = await evaluate("__smoke.theme()");
  if (!THEMES.includes(theme)) throw new Error(`无法截图:${view} 的主题取值异常(${JSON.stringify(theme)})`);
  const name = `${view}-${theme}-${viewport.width}.png`;
  const { data } = await page.send("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false });
  const png = Buffer.from(data, "base64");
  const [w, h] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  if (w !== viewport.width || h !== viewport.height) throw new Error(`截图 ${name} 尺寸 ${w}×${h} 与视口 ${viewport.width}×${viewport.height} 不符`);
  fs.writeFileSync(path.join(outDir, name), png);
  shots.push({ file: name, width: w, height: h, bytes: png.length });
  return name;
}

/** 结论条断言:可见、非空、非加载占位、含数字或 基线/较/pt;主操作首屏内;#tab-* 内无可见主按钮 */
async function tabConclusion(tab, label, { must = [], forbid = [] } = {}) {
  const c = await evaluate(`__smoke.conclusion(${q(tab)})`);
  const fail = msg => new Error(`${label}:${msg}`);
  if (c.hidden || !c.shown) throw fail("#page-conclusion 不可见或仍 hidden");
  if (!c.full) throw fail(".concl-text 为空");
  if (/正在/.test(c.full)) throw fail(`.concl-text 仍是加载占位:${JSON.stringify(c.full.slice(0, 60))}`);
  if (!/[0-9]|基线|较|pt/.test(c.full)) {
    throw fail(`.concl-text 缺数字或 基线/较/pt 依据:${JSON.stringify(c.full.slice(0, 100))}`);
  }
  for (const re of must) {
    if (!re.test(c.main)) throw fail(`主句未命中 ${re}:${JSON.stringify(c.main.slice(0, 120))}`);
  }
  for (const re of forbid) {
    if (re.test(c.full)) throw fail(`文本不应命中 ${re}:${JSON.stringify(c.full.slice(0, 120))}`);
  }
  if (c.actionCount !== 1) throw fail(`.concl-action 应恰有 1 个主操作,实际 ${c.actionCount}`);
  if (!c.actionShown || !c.actionInView) {
    throw fail(`主操作在 scrollTop=0 时不在首屏内:rect ${JSON.stringify(c.actionRect)},视口 ${viewport.width}×${viewport.height}`);
  }
  if (c.tabPrimary.length) throw fail(`#tab-${tab} 内仍有可见主按钮(应全部 secondary):${JSON.stringify(c.tabPrimary)}`);
  if (viewport.width === 1024 && !(c.subShown && c.subText)) {
    throw fail(`1024px 顶栏 #page-sub 不可见或为空(${JSON.stringify(c.subText)})`);
  }
  return c;
}

/** 静态外观断言:无 backdrop-filter / 背景渐变文字 / ::before 光斑 */
async function assertFlatStyle(selector, label) {
  const s = await evaluate(`__smoke.flatProbe(${q(selector)})`);
  if (!s) throw new Error(`${label}:找不到 ${selector}`);
  if (s.backdropFilter && s.backdropFilter !== "none") {
    throw new Error(`${label}:${selector} 仍有 backdrop-filter(${s.backdropFilter})`);
  }
  if (/gradient/i.test(s.backgroundImage)) {
    throw new Error(`${label}:${selector} 背景仍含渐变(${s.backgroundImage})`);
  }
  if (s.backgroundClip === "text" || s.webkitBackgroundClip === "text") {
    throw new Error(`${label}:${selector} 仍使用背景渐变文字`);
  }
  if (s.beforeContent && s.beforeContent !== "none" && s.beforeContent !== "normal"
      && /gradient/i.test(s.beforeImage)) {
    throw new Error(`${label}:${selector} ::before 仍有光斑/渐变(${s.beforeImage})`);
  }
}

/** 强制 :hover 伪类读 transform/box-shadow 前后值,断言 hover 无位移、无阴影变化 */
async function assertHoverStable(selector, label) {
  const { root } = await page.send("DOM.getDocument", { depth: 0 });
  const { nodeId } = await page.send("DOM.querySelector", { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`${label}:找不到 ${selector}`);
  await page.send("CSS.enable");
  const read = () => evaluate(`(() => {
    const el = document.querySelector(${q(selector)});
    const cs = getComputedStyle(el);
    return { transform: cs.transform, boxShadow: cs.boxShadow };
  })()`);
  const before = await read();
  await page.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["hover"] });
  await evaluate("new Promise(r => requestAnimationFrame(r))");
  const after = await read();
  await page.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] });
  if (before.transform !== after.transform) {
    throw new Error(`${label}:${selector} hover 仍位移(${before.transform} → ${after.transform})`);
  }
  if (before.boxShadow !== after.boxShadow) {
    throw new Error(`${label}:${selector} hover 仍改变阴影(${before.boxShadow} → ${after.boxShadow})`);
  }
}

const parseHealth = text => {
  const m = /服务在线 · (\d+) cases/.exec(text || "");
  return m ? Number(m[1]) : null;
};

/** 等 Case 表单的联动链路(路段下拉 → v2 参考判定)全部落定,避免切走/重绘时旧请求回写已卸载节点 */
async function waitCaseFormSettled() {
  await waitFor(`${shown("#c-ref .hint")}`, "Case 表单参考判定异步就绪", 6000);
}

/** 遮挡救援场景:先在 rAF 前把探针滚进 toast 区域制造真实相交,再等 rescue 滚回视口中部且不再相交 */
async function rescueScenario(selector, { focus, focusId = "", label }) {
  const pre = await evaluate(`(() => {
    hideToast();
    const sc = document.querySelector("#scroll-area");
    const usesWindow = !sc || getComputedStyle(sc).overflowY === "visible";
    if (usesWindow) window.scrollTo(0, 0);
    else sc.scrollTop = 0;
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    toast("已沿用参考判定", false, { duration: 60000 });
    const t = document.querySelector("#toast");
    const tr = t.getBoundingClientRect();
    const el = document.querySelector(${q(selector)});
    if (!el) return { error: "找不到探针元素" };
    const r0 = el.getBoundingClientRect();
    const delta = r0.top - (tr.top - 22);
    if (usesWindow) window.scrollTo(0, window.scrollY + delta);
    else sc.scrollTop += delta;
    const r1 = el.getBoundingClientRect();
    ${focus ? "el.focus();" : ""}
    const ix = Math.max(0, Math.min(r1.right, tr.right) - Math.max(r1.left, tr.left));
    const iy = Math.max(0, Math.min(r1.bottom, tr.bottom) - Math.max(r1.top, tr.top));
    return { overlap: Math.round(ix * iy), top: Math.round(r1.top), bottom: Math.round(r1.bottom),
      toastTop: Math.round(tr.top), toastBottom: Math.round(tr.bottom), usesWindow,
      active: document.activeElement && document.activeElement.id };
  })()`);
  if (pre.error) throw new Error(`${label}:${pre.error}`);
  if (pre.overlap <= 0) throw new Error(`${label}:未能制造与 toast 的真实相交:${JSON.stringify(pre)}`);
  const post = await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
    const el = document.querySelector(${q(selector)});
    const r = el.getBoundingClientRect();
    const t = document.querySelector("#toast");
    const tc = t.getBoundingClientRect();
    const ix = Math.max(0, Math.min(r.right, tc.right) - Math.max(r.left, tc.left));
    const iy = Math.max(0, Math.min(r.bottom, tc.bottom) - Math.max(r.top, tc.top));
    resolve({ show: t.classList.contains("show"), hidden: !!t.hidden,
      active: document.activeElement && document.activeElement.id,
      overlap: Math.round(ix * iy), centerY: Math.round((r.top + r.bottom) / 2), mid: Math.round(innerHeight / 2) });
  })))`);
  if (!post.show || post.hidden) throw new Error(`${label}:toast 未进入 show 态`);
  if (post.overlap > 0) throw new Error(`${label}:rescue 后仍与 toast 相交(面积 ${post.overlap})`);
  if (Math.abs(post.centerY - post.mid) > 140) {
    throw new Error(`${label}:rescue 后未回到视口中部(centerY=${post.centerY}, 视口中线=${post.mid})`);
  }
  if (focus && post.active !== focusId) throw new Error(`${label}:rescue 不应抢焦点(active=${post.active})`);
  return `${label} 相交 ${pre.overlap}px² → rescue 后 0px² 且居中(y=${post.centerY}/${post.mid})`;
}

// ══════════════════ 网络与控制台采集 ══════════════════
/**
 * 设计内可预期的非 2xx(不是缺陷,不计失败);此外任何加载失败或 >= 400 的同源请求都算失败:
 *  - GET /api/auth/me → 401:未登录时首页探测会话(app-core.js 的 who();webapp/app.py 的 api_me 未登录即 401),
 *    登录之后它必须是 200;
 *  - GET /api/settings → 403:运行时配置接口默认关闭(webapp/app.py 顶部注释),设置页按设计渲染「设置暂不可用」。
 * 浏览器会把这类响应同时记成控制台 network 错误,所以同一规则也用来过滤控制台条目。
 */
function isExpected(method, path, status) {
  if (method === "GET" && path === "/api/auth/me" && status === 401 && !loggedIn) return true;
  return method === "GET" && path === "/api/settings" && status === 403;
}

/** 记一条问题并立刻打印:时序竞态类的问题要能对上「发生在哪一步」 */
function note(kind, text) {
  problems[kind].push(text);
  out(`  ! ${NO_PROBLEM[kind]} @+${elapsed()}s:${text.replace(/\s+/g, " ").slice(0, 220)}\n`);
}

function watchPage() {
  page.on("Network.requestWillBeSent", p => {
    requests.set(p.requestId, {
      id: p.requestId, url: p.request.url, method: p.request.method, type: p.type,
      postData: p.request.postData ?? null, status: null, failure: null, canceled: false,
      done: false, wallTime: p.wallTime,
    });
  });
  page.on("Network.responseReceived", p => {
    const r = requests.get(p.requestId);
    if (r) r.status = p.response.status;
  });
  const finish = (p, failure) => {
    const r = requests.get(p.requestId);
    if (!r) return;
    r.done = true;
    if (failure) { r.failure = p.errorText; r.canceled = !!p.canceled; }
    if (!r.url.startsWith(origin)) return;
    const failed = (r.failure && !r.canceled) || r.status >= 400;
    if (!failed) return;
    const line = `${r.method} ${pathname(r.url)} → ${r.failure ?? r.status}`;
    if (isExpected(r.method, pathname(r.url), r.status)) problems.expected.push(line);
    else note("request", line);
  };
  page.on("Network.loadingFinished", p => finish(p, false));
  page.on("Network.loadingFailed", p => finish(p, true));
  page.on("Runtime.consoleAPICalled", p => {
    if (p.type !== "error" && p.type !== "assert") return;
    const text = p.args.map(a => a.value ?? a.description ?? "").join(" ");
    note("console", `${text} @ ${p.stackTrace?.callFrames?.[0]?.url?.replace(origin, "") ?? "console"}`);
  });
  page.on("Runtime.exceptionThrown", p => {
    const d = p.exceptionDetails;
    const firstLine = String((d.exception && d.exception.description) || d.text).split("\n").find(Boolean);
    note("exception", `${firstLine} @ ${(d.url || "").replace(origin, "")}:${d.lineNumber}`);
  });
  page.on("Log.entryAdded", ({ entry }) => {
    if (entry.level !== "error") return;
    if (entry.source === "network" && entry.url) {
      const status = Number((/\b(\d{3})\b/.exec(entry.text) || [])[1]);
      if (status && isExpected("GET", pathname(entry.url), status)) return;   // 已记入 problems.expected
    }
    note("console", `${entry.text}${entry.url ? ` @ ${entry.url.replace(origin, "")}` : ""}`);
  });
}

const snap = () => ({ console: problems.console.length, exception: problems.exception.length, request: problems.request.length });

/** 按内容计数;tally 把计数渲染成「GET /api/health → 200 ×2」—— 同一次加载里的重复请求一眼可见 */
function countBy(lines) {
  const counts = new Map();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
}
const tally = lines => [...countBy(lines)].map(([line, n]) => (n > 1 ? `${line} ×${n}` : line));
const expectedNote = () => (problems.expected.length ? `(设计内可预期:${tally(problems.expected).join(",")})` : "");
const since = s => ({ console: problems.console.slice(s.console), exception: problems.exception.slice(s.exception), request: problems.request.slice(s.request) });
const NO_PROBLEM = { console: "控制台错误", exception: "未捕获异常", request: "失败的同源请求" };

/** 某类问题自快照之后没有新增;有则逐条列出 */
function expectNoProblems(kind, s, what) {
  const list = since(s)[kind];
  if (!list.length) return;
  throw new Error(`${what}期间出现 ${list.length} 条${NO_PROBLEM[kind]}:\n       ${list.slice(0, 6).join("\n       ")}`);
}

/** 同一 URL 的最终响应状态:200 即 200;否则给出失败原因或状态码 */
function statusOf(url) {
  const hits = [...requests.values()].filter(r => r.url === url && r.done);
  if (!hits.length) return null;
  if (hits.some(r => r.status === 200 && !r.failure)) return 200;
  const last = hits[hits.length - 1];
  return last.failure ?? last.status;
}

/** 等某接口在 notBefore 之后的响应收尾,返回请求记录 */
async function waitResponse(path, method, notBefore, timeout = 20000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const hit = [...requests.values()].filter(r => r.method === method && pathname(r.url) === path && r.wallTime >= notBefore && r.done);
    if (hit.length) return hit[hit.length - 1];
    if (Date.now() > deadline) throw new Error(`${method} ${path}:${timeout}ms 内没有收到响应`);
    await sleep(40);
  }
}

async function responseBody(r) {
  const { body, base64Encoded } = await page.send("Network.getResponseBody", { requestId: r.id });
  const text = base64Encoded ? Buffer.from(body, "base64").toString("utf8") : body;
  try { return JSON.parse(text); } catch { return { raw: String(text).slice(0, 300) }; }
}

// ══════════════════ 环境搭建 ══════════════════
function findBrowser() {
  // 显式指定就只认它:指向不存在的文件时报错,而不是悄悄换一个浏览器
  if (process.env.CHROME_PATH) {
    if (!isFile(process.env.CHROME_PATH)) throw new Error(`环境变量 CHROME_PATH 指向的文件不存在:${process.env.CHROME_PATH}`);
    return process.env.CHROME_PATH;
  }
  const roots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"]].filter(Boolean);
  const candidates = [
    ...roots.map(root => path.join(root, "Google", "Chrome", "Application", "chrome.exe")),    // 先找 Chrome
    ...roots.map(root => path.join(root, "Microsoft", "Edge", "Application", "msedge.exe")),  // 找不到再找 Edge
  ];
  const found = candidates.find(isFile);
  if (!found) throw new Error(`找不到 Chrome 或 Edge(依次找过:${candidates.join("; ")});可用环境变量 CHROME_PATH 指定浏览器可执行文件`);
  return found;
}
const isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };

/** 服务子进程的环境:不继承调用方环境(不带入任何 LLM_* / HOST / PORT 等),只给系统启动必需项与测试凭据 */
function serverEnv() {
  const env = {};
  for (const key of ["SystemRoot", "PATH", "TEMP", "TMP"]) if (process.env[key] !== undefined) env[key] = process.env[key];
  return {
    ...env,
    HARNESS_HOME: home,
    AUTH_MODE: "login",
    AUTH_TOKEN: TOKEN,
    ADMIN_USER: USER,
    ADMIN_PASSWORD: PASSWORD,
    PYTHONDONTWRITEBYTECODE: "1",   // 让服务进程不往仓库里写 .pyc:被测代码目录保持零写入
  };
}

async function startServer() {
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  const log = new Ring(80);
  server = spawn("python", ["-X", "utf8", "-m", "uvicorn", "webapp.app:app", "--host", "127.0.0.1", "--port", String(port)],
    { cwd: REPO_ROOT, env: serverEnv(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  server.on("error", e => { server.spawnError = e; });
  server.stdout.on("data", d => log.push(d));
  server.stderr.on("data", d => log.push(d));
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (server.spawnError) throw new Error(`无法启动 python:${server.spawnError.message}(需要 python 在 PATH 上,且已装 fastapi 与 uvicorn)`);
    if (server.exitCode !== null) throw new Error(`服务进程启动失败(退出码 ${server.exitCode}),日志末尾:\n${log.text()}`);
    const ok = await fetch(`${origin}/readyz`, { signal: AbortSignal.timeout(2000) }).then(r => r.status === 200, () => false);
    if (ok) return { port, log };
    await sleep(120);
  }
  throw new Error(`服务 45s 内未就绪(/readyz 一直没有返回 200),日志末尾:\n${log.text()}`);
}

async function startBrowser(exe) {
  const profile = path.join(tmpRoot, "chrome");
  const log = new Ring(40);
  browser = spawn(exe, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync",
    "--disable-background-networking", "--disable-component-update", "--disable-default-apps",
    // 防后台节流(同 Puppeteer 的默认参数):无头窗口会被判成「被遮挡 / 后台」,一旦不出帧,
    // 过渡动画与 View Transition 就永远走不完 —— 那是环境问题,却会表现成满屏产品缺陷
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling",
    "--no-proxy-server", "--hide-scrollbars", "--mute-audio", "--window-size=1440,900", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  browser.on("error", e => { browser.spawnError = e; });
  browser.stderr.on("data", d => log.push(d));
  // 读 <user-data-dir>/DevToolsActivePort:第一行调试端口,第二行浏览器级 WebSocket 路径
  const portFile = path.join(profile, "DevToolsActivePort");
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    if (browser.spawnError) throw new Error(`无法启动浏览器 ${exe}:${browser.spawnError.message}`);
    if (browser.exitCode !== null) throw new Error(`浏览器进程启动失败(退出码 ${browser.exitCode}),日志末尾:\n${log.text()}`);
    try {
      const [port, wsPath] = fs.readFileSync(portFile, "utf8").split(/\r?\n/);
      if (/^\d+$/.test(port) && wsPath) return `ws://127.0.0.1:${port}${wsPath}`;
    } catch { /* 文件还没写出来:继续等 */ }
    await sleep(100);
  }
  throw new Error(`浏览器 25s 内没有写出 DevToolsActivePort(${portFile}),日志末尾:\n${log.text()}`);
}

let ready = false;   // 环境搭建完成:没完成就不跑后面的旅程

async function setup() {
  await step("0.1", "建临时数据家目录并播种(HARNESS_HOME 将指向它)", async () => {
    home = path.join(tmpRoot, "home");
    fs.mkdirSync(home);
    for (const rel of SEED_DIRS) fs.cpSync(path.join(REPO_ROOT, rel), path.join(home, rel), { recursive: true });
    fs.mkdirSync(path.join(home, "reports"));   // 留空:/readyz 要求四个存储目录都在,评测报告从零归档
    for (const rel of [...SEED_DIRS, "reports"]) {
      if (!fs.existsSync(path.join(home, rel))) throw new Error(`播种后家目录里没有 ${rel}`);
    }
    const leak = [".env", path.join("webapp", "auth.json")].filter(rel => fs.existsSync(path.join(home, rel)));
    if (leak.length) throw new Error(`家目录里不该出现 ${leak.join("、")}`);
    return `${SEED_DIRS.join("、")} 已复制,reports 为空目录 → ${home}`;
  });
  await step("0.2", "启动服务并等 /readyz 就绪", async () => {
    const t = Date.now();
    const { port } = await startServer();
    serverReadyMs = Date.now() - t;
    return `${origin}(就绪耗时 ${serverReadyMs}ms)`;
  });
  await step("0.3", "启动无头浏览器并连上 DevTools", async () => {
    const wsUrl = await startBrowser(findBrowser());
    cdp = await Cdp.connect(wsUrl);
    browserVersion = (await cdp.send("Browser.getVersion")).product;
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    page = { send: (m, p) => cdp.send(m, p, sessionId), on: (m, fn) => cdp.on(m, fn, sessionId) };
    for (const domain of ["Page", "Runtime", "Network", "Log"]) await page.send(`${domain}.enable`);
    await page.send("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_HELPERS + "\n" + BOOT_PROBE });
    watchPage();
    await setViewport(VIEWPORTS[0]);
    ready = true;
    return browserVersion;
  });
}

// ══════════════════ 旅程 ══════════════════
async function journey1() {
  const s = snap();
  await step("1.0", "打开首页", async () => {
    await page.send("Page.navigate", { url: `${origin}/` });
    await waitFor(`location.href === ${q(`${origin}/`)} && document.readyState === "complete"`, "首页 load 完成", 20000);
    // 环境自检:后面的「等动画走完再读 DOM / 再点击」全靠浏览器能把 View Transition 跑到收场 ——
    // 快照层不撤走,整页就一直点不了。跑不了动效是环境问题而不是产品缺陷:在这里用一句话说清并中止
    // 整次运行,免得后面报出几十条误导性的失败。先等页面自己的过渡走完,免得自检把它打断。
    await settle();
    vtProbe = await evaluate(`__smoke.vtProbe(${VT_PROBE_LIMIT_MS})`);
    frameProbe = await evaluate("__smoke.raf(12)");
    if (!vtProbe.ok) {
      throw new Error(`无头浏览器里 View Transition 无法收场(${vtProbe.ms}ms,${vtProbe.why}):` +
        "过渡进行期间页面点不了,后面的检查全部不可信。这是运行环境问题(浏览器窗口被判定为后台 / 被遮挡),不是产品缺陷");
    }
    return `GET / → ${statusOf(`${origin}/`)};View Transition 自检 ${vtProbe.ms}ms 收场;帧率约 ${fps(frameProbe)}fps`;
  }, { fatal: true });
  await check("1.1", "未登录打开首页:登录页渲染", async () => {
    await waitFor(`${shown("#view-login")} && ${shownAll("#login-user, #login-pass, #view-login .login-card .btn")}`,
      "登录视图及其输入框、登录按钮可见");
    const st = await evaluate(`({ welcomeHidden: ${hidden("#view-welcome")}, appHidden: ${hidden("#app")}, err: __smoke.text("#login-err") })`);
    if (!st.welcomeHidden || !st.appHidden) throw new Error(`此刻应只显示登录视图,实际 欢迎页隐藏=${st.welcomeHidden},应用壳隐藏=${st.appHidden}`);
    if (st.err) throw new Error(`登录页带着错误提示:「${st.err}」`);
    bootMs = await evaluate("window.__smokeBootMs");
    if (typeof bootMs !== "number") throw new Error("没有记录到登录视图首次可见的时刻(首屏可交互时间)");
    return `登录视图可见、输入框与按钮可见,欢迎页与应用壳隐藏;首屏可交互 ${Math.round(bootMs)}ms`;
  });
  await check("1.2", "静态资源全部 200", async () => {
    const urls = await evaluate(`[location.href, ...performance.getEntriesByType("resource").map(e => e.name)]`);
    const unique = [...new Set(urls)];
    const staticUrls = unique.filter(u => u.startsWith(origin) && !pathname(u).startsWith("/api/"));
    const bad = staticUrls.filter(u => statusOf(u) !== 200).map(u => `${u.replace(origin, "")} → ${statusOf(u) ?? "无响应"}`);
    if (bad.length) throw new Error(`${bad.length}/${staticUrls.length} 个同源静态资源不是 200:${bad.join(";")}`);
    return `${staticUrls.length} 个同源静态资源(含文档)全部 200`;
  });
  await check("1.3", "无控制台错误", async () => {
    expectNoProblems("console", s, "打开首页");
    return "控制台错误 0 条";
  });
  await check("1.4", "无未捕获异常", async () => {
    expectNoProblems("exception", s, "打开首页");
    return "未捕获异常 0 条";
  });
  await check("1.5", "无失败的同源请求", async () => {
    expectNoProblems("request", s, "打开首页");
    return `失败的同源请求 0 条${expectedNote()}`;
  });
  await settle();
  await check("1.6", "截图:登录页", async () => `已存 ${await screenshot("login")}`);
  await check("1.6b", "登录页视觉基线:登录卡/按钮/主题钮无毛玻璃、渐变文字与光斑,hover 无位移或阴影变化", async () => {
    for (const sel of ["#view-login .login-card", "#view-login .login-card .btn", "#view-login .theme-btn"]) {
      await assertFlatStyle(sel, "登录页");
    }
    await assertHoverStable("#view-login .login-card", "登录页");
    await assertHoverStable("#view-login .login-card .btn", "登录页");
    return "登录卡/登录按钮/主题钮平实(backdrop-filter=none、无渐变/光斑),hover transform 与 box-shadow 不变";
  });
  await check("1.7", "冷加载登录页:视图过渡收场后焦点落在用户名输入框", async () => {
    await waitFor(`__smoke.vtInFlight() === 0`, "登录页视图过渡收场");
    const active = await evaluate("document.activeElement && document.activeElement.id");
    expectEq(active, "login-user", "自动聚焦的输入框");
    return "#login-user 获得焦点";
  });
  await check("1.8", "登录页键盘 Tab:焦点移到密码框并显示 2px 实色 outline", async () => {
    await evaluate('document.querySelector("#login-user").focus()');
    expectEq(await evaluate("document.activeElement && document.activeElement.id"), "login-user", "主动聚焦后的 activeElement");
    const key = { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 };
    await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
    const st = await evaluate(`(() => {
      const el = document.activeElement;
      if (!el) return { id: null };
      const cs = getComputedStyle(el);
      return { id: el.id, outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, outlineColor: cs.outlineColor };
    })()`);
    expectEq(st.id, "login-pass", "Tab 后的 activeElement");
    expectEq(st.outlineStyle, "solid", "#login-pass 的 outline-style");
    expectEq(st.outlineWidth, "2px", "#login-pass 的 outline-width");
    return `#login-user → Tab → #login-pass;outline ${st.outlineWidth} ${st.outlineStyle} ${st.outlineColor}`;
  });
  /* 登录页补齐全主题 × 三档宽度截图:dark / 1024 / 390 均纳入验收(1.6 已拍 login-light-1440,这里跳过防重名) */
  for (const vp of VIEWPORTS) {
    await setViewport(vp);
    for (const theme of THEMES) {
      if (vp.width === 1440 && theme === "light") continue;   // login-light-1440 由 1.6 产出(未受 1.8 聚焦态影响)
      await check(`1.9.${vp.width}.${theme}`, `${vp.width}px · ${THEME_CN[theme]} · 登录页截图`, async () => {
        await evaluate(`applyTheme(${q(theme)})`);
        await waitFor(`__smoke.theme() === ${q(theme)}`, `主题变为 ${theme}`);
        await waitFor(`${shown("#view-login")} && ${shown("#view-login .login-card")}`, "登录卡可见");
        await settle();
        return `已存 ${await screenshot("login")}`;
      });
    }
  }
  await check("1.10", "登录页六张截图齐全:亮暗 × 1440/1024/390 且文件存在", async () => {
    const expected = [];
    for (const vp of VIEWPORTS) for (const theme of THEMES) expected.push(`login-${theme}-${vp.width}.png`);
    const missing = expected.filter(name => !fs.existsSync(path.join(outDir, name)));
    if (missing.length) throw new Error(`缺少登录页截图文件:${missing.join(", ")}`);
    const loginShots = shots.filter(s => expected.includes(s.file)).map(s => s.file);
    const unique = [...new Set(loginShots)];
    if (unique.length !== 6 || loginShots.length !== 6) {
      throw new Error(`登录截图应为 6 条且互不重名,实际 ${loginShots.length} 条/${unique.length} 个文件:${loginShots.join(", ")}`);
    }
    return `6 张登录页截图齐全且存在:${expected.join(", ")}`;
  });
  await setViewport(VIEWPORTS[0]);
  await evaluate('applyTheme("light")');
  await waitFor(`__smoke.theme() === "light"`, "登录页截图后还原亮色与 1440 视口");
}

async function journey2() {
  await step("2.1", "登录:凭据被接受,进入欢迎页", async () => {
    await type("#login-user", USER, "用户名输入框");
    await type("#login-pass", PASSWORD, "密码输入框");
    const notBefore = Date.now() / 1000 - 0.05;
    await click("#view-login .login-card .btn", "「登 录」按钮");
    const r = await waitResponse("/api/auth/login", "POST", notBefore);
    const err = await evaluate("__smoke.text(\"#login-err\")");
    if (r.failure || r.status !== 200) throw new Error(`POST /api/auth/login → ${r.failure ?? r.status};页面错误提示:${err || "(无)"}`);
    loggedIn = true;
    const body = await responseBody(r);
    expectEq(body.username, USER, "登录响应里的 username");
    await waitFor(`${shown("#view-welcome")} && ${hidden("#view-login")}`, "登录后欢迎页可见");
    return "POST /api/auth/login → 200,欢迎页可见";
  });
  await check("2.1b", "390px 欢迎页 .btn-hero 热区 ≥ 44px(登录后临时切 390 测完还原)", async () => {
    try {
      await setViewport(VIEWPORTS[2]);
      await waitFor(`${shown("#view-welcome")} && ${shown("#view-welcome .btn-hero")}`, "390 欢迎页按钮可见");
      await settle();
      const r = await evaluate(`__smoke.touchScan([".btn-hero", ".hero-nav .theme-btn"])`);
      if (!r.count) throw new Error("390 欢迎页没有扫描到可见 .btn-hero");
      if (r.violations.length) throw new Error(`390 欢迎页触控热区不足 44px:${JSON.stringify(r.violations)}`);
      return `扫描 ${r.count} 个元素(${r.samples.join(", ")}),均 ≥ 44px`;
    } finally {
      await setViewport(VIEWPORTS[0]);
      await waitFor(`innerWidth === 1440 && ${shown("#view-welcome")}`, "欢迎页视口还原 1440");
    }
  });
  await step("2.2", "进入看板:应用壳可见,会话有效", async () => {
    const notBefore = Date.now() / 1000 - 0.05;
    await click(".hero-cta .btn-hero.primary", "「进入工作台」按钮");
    const me = await waitResponse("/api/auth/me", "GET", notBefore);
    expectEq(me.failure ?? me.status, 200, "登录后 GET /api/auth/me 的响应");
    await waitFor(`${shown("#app")} && ${hidden("#view-welcome")}`, "应用壳可见、欢迎页隐藏");
    await waitFor(`${activeTab("dashboard")} && ${shown(TABS.dashboard.content)}`, "评测看板主内容渲染");
    expectEq(await evaluate("__smoke.text(\"#user-name\")"), USER, "侧栏显示的当前用户");
    return "GET /api/auth/me → 200;#app 可见,默认落在「评测看板」";
  });
  const containers = [
    ["2.3", "KPI 容器可见", "#tab-dashboard .kpis", "#tab-dashboard .kpis .kpi", 4],
    ["2.4", "图表容器可见(自进化闭环图)", "#tab-dashboard .loop", "#tab-dashboard .loop .station", 4],
    ["2.5", "图表容器可见(版本卡片与得分条)", "#tab-dashboard .dash-grid", "#tab-dashboard .vcard", 1],
    ["2.6", "任务区可见(评测报告列表)", "#app .taskpanel", "#tp-head-slot .tp-head", 1],
    ["2.7", "侧栏可见", "#app .sidebar", ".nav-item[data-tab]", 5],
    ["2.8", "顶栏可见", "#app .topbar", "#page-title", 1],
  ];
  for (const [id, title, box, item, min] of containers) {
    await check(id, title, async () => {
      await evaluate(`__smoke.reveal(${q(item)})`);   // 先像用户一样滚到它,再判可见
      await waitFor(`${shown(box)} && ${shown(item)} && __smoke.count(${q(item)}) >= ${min}`, `${box} 与其内容可见`);
      return `${box} 可见,${item} × ${await evaluate(`__smoke.count(${q(item)})`)}`;
    });
  }
  await check("2.9", "顶栏标题与服务状态正确", async () => {
    expectEq(await evaluate("__smoke.text(\"#page-title\")"), TABS.dashboard.title, "顶栏标题");
    const health = await evaluate("__smoke.text(\"#health-text\")");
    if (!/^服务在线 · \d+ cases$/.test(health ?? "")) throw new Error(`侧栏服务状态文案异常:${JSON.stringify(health)}`);
    return `标题「${TABS.dashboard.title}」,${health}`;
  });
  await check("2.10", "隔离生效:LLM 运行在离线 Mock", async () => {
    await waitFor(`__smoke.text("#side-llm") === "LLM:Mock"`, "侧栏 LLM 模式显示为 Mock", 6000);
    return "#side-llm = LLM:Mock(服务子进程没有拿到任何 LLM 变量)";
  });
}

async function journey3() {
  const s = snap();
  let n = 0;
  for (const [tab, spec] of Object.entries(TABS)) {
    n += 1;
    await check(`3.${2 * n - 1}`, `切到「${spec.title}」:主内容渲染`, async () => {
      await gotoTab(tab);
      await waitFor(`__smoke.count("#tab-${tab} .skeleton") === 0`, `「${spec.title}」离开骨架屏`);
      if (tab === "cases") await waitCaseFormSettled();
      const c = await tabConclusion(tab, `3.${2 * n - 1} 「${spec.title}」(零报告降级)`, ZERO_REPORT_EXPECT[tab]);
      return `${spec.content} 可见,顶栏标题「${spec.title}」;结论「${c.main.slice(0, 44)}…」+ 主操作首屏可见`;
    });
    await check(`3.${2 * n}`, `切到「${spec.title}」:当前导航项高亮`, async () => {
      const active = await evaluate(`[...document.querySelectorAll(".nav-item[data-tab].active")].map(b => b.dataset.tab)`);
      expectEq(active, [tab], "带 active 的导航项(data-tab)");
      return "有且只有当前视图的导航项带 active";
    });
  }
  await check("3.10b", "对比页空态行动入口:点「去评测看板发起评测」切到评测看板并渲染 KPI", async () => {
    await gotoTab("compare");   // journey5 尚未跑评测、reports/ 为空的隔离环境:必为空态
    await waitFor(`${shown("#cmp-empty-go")}`, "对比页空态按钮「去评测看板发起评测」可见");
    await click("#cmp-empty-go", "「去评测看板发起评测」按钮");
    await waitFor(`${activeTab("dashboard")} && ${shown("#tab-dashboard .kpis .kpi")}`, "切到评测看板并渲染 KPI");
    await tabConclusion("dashboard", "3.10b 空态按钮切回看板(零报告)", ZERO_REPORT_EXPECT.dashboard);
    await gotoTab("settings");   // 复位:3.13/3.14 离开前页签仍是设置
    return "空态按钮 → 评测看板 KPI 可见;已复位到设置";
  });
  await check("3.10c", "设置页正常态(页面内 fetch 侧桩)与还原真实 403:文案/唯一主操作/无第二主按钮", async () => {
    await waitFor(`${shown("#tab-settings .card h3")} && __smoke.text("#page-conclusion .concl-text")`, "设置页(真实 403)就绪");
    const stub = JSON.stringify(SETTINGS_STUB);
    await evaluate(`(() => {
      window.__origFetch = window.fetch;
      window.fetch = (...args) => {
        if (String(args[0]) === "/api/settings") {
          return Promise.resolve(new Response(${q(stub)}, { status: 200, headers: { "Content-Type": "application/json" } }));
        }
        return window.__origFetch.apply(window, args);
      };
    })()`);
    let normalSummary = "";
    try {
      await evaluate("renderSettings()");
      await waitFor(`__smoke.count("#tab-settings .st-item") === 2 && /配置就绪态/.test(__smoke.text("#page-conclusion .concl-text") || "")`,
        "侧桩快照渲染出设置正常态");
      const c = await tabConclusion("settings", "3.10c 设置页正常态(侧桩)", { must: [/配置就绪态/, /1\/2 项显式配置/] });
      const normal = await evaluate(`({
        summary: __smoke.text("#st-summary"),
        items: __smoke.count("#tab-settings .st-item"),
        saveSecondary: [...document.querySelectorAll("#tab-settings .st-edit .btn")].every(b => b.classList.contains("secondary")),
        envText: __smoke.text("#st-summary"),
        small: __smoke.text("#page-conclusion .concl-text small"),
      })`);
      if (normal.items !== 2) throw new Error(`侧桩快照应渲染 2 个配置项,实际 ${normal.items}`);
      if (!normal.saveSecondary) throw new Error("设置项「保存」按钮应全部降级为 secondary");
      if (!/已显式配置/.test(normal.summary || "")) throw new Error(`设置摘要缺少配置就绪态文案:${JSON.stringify(normal.summary)}`);
      if (!/基线/.test(normal.small || "")) throw new Error(`设置结论附注缺基线上下文:${JSON.stringify(normal.small)}`);
      normalSummary = `正常态:${c.main.slice(0, 36)}…(2 项、保存钮 secondary)`;
    } finally {
      await evaluate(`(() => {
        if (window.__origFetch) { window.fetch = window.__origFetch; delete window.__origFetch; }
      })()`);
      await evaluate("renderSettings()");
    }
    await waitFor(`__smoke.count("#tab-settings .st-guide") >= 1 && /配置读取受限/.test(__smoke.text("#page-conclusion .concl-text") || "")`,
      "还原真实 fetch 后设置页回到 403 降级态");
    await tabConclusion("settings", "3.10c 设置页真实 403 还原", { must: [/配置读取受限/] });
    const denied = await evaluate(`({ items: __smoke.count("#tab-settings .st-item"), guide: __smoke.text("#tab-settings .st-guide") })`);
    if (denied.items !== 0) throw new Error(`真实 403 态不应渲染配置项表单,实际 ${denied.items} 项`);
    if (!/SETTINGS_ENABLED=1/.test(denied.guide || "")) throw new Error("真实 403 态缺少放开指引");
    return `${normalSummary};还原真实 fetch 后 403 降级态与指引可见(未设 SETTINGS_ENABLED)`;
  });
  await check("3.11", "切换全部视图:全程无控制台错误与未捕获异常", async () => {
    expectNoProblems("console", s, "切换视图");
    expectNoProblems("exception", s, "切换视图");
    return "控制台错误 0 条,未捕获异常 0 条";
  });
  await check("3.12", "切换全部视图:全程无失败的同源请求", async () => {
    expectNoProblems("request", s, "切换视图");
    return `失败的同源请求 0 条${expectedNote()}`;
  });
  await step("3.13", "侧栏「欢迎页」:回到欢迎视图", async () => {
    await click('.nav-item[title="欢迎页"]', "侧栏「欢迎页」");
    await waitFor(`${shown("#view-welcome")} && ${hidden("#app")}`, "欢迎视图可见、应用壳隐藏");
    return "欢迎视图可见,应用壳已隐藏";
  });
  await check("3.14", "从欢迎页重新进入工作台:恢复离开前的页签", async () => {
    await click(".hero-cta .btn-hero.primary", "「进入工作台」按钮");
    await waitFor(`${shown("#app")} && ${hidden("#view-welcome")}`, "应用壳可见");
    await waitFor(`${activeTab("settings")} && ${shown(TABS.settings.content)}`, "「设置」页签及其内容恢复");
    return "应用壳可见,「设置」页签与主内容已恢复";
  });
  await check("3.15", "同步连点两个页签:View Transition 被抢先跳过也无未捕获 AbortError", async () => {
    await waitFor(`__smoke.vtInFlight() === 0`, "3.14 进入工作台的视图过渡收场");
    const s15 = snap();
    await evaluate(`(() => {
      document.querySelector('.nav-item[data-tab="dashboard"]').click();
      document.querySelector('.nav-item[data-tab="cases"]').click();
    })()`);
    await waitFor(activeTab("cases"), "连点后落在「Case 管理」页签");
    await settle();
    if (!(await evaluate(activeTab("cases")))) {
      throw new Error(`连点页签收场后没有停在「Case 管理」页签:${JSON.stringify(await evaluate("__smoke.state()"))}`);
    }
    const aborts = since(s15).exception.filter(x => /AbortError/.test(x));
    if (aborts.length) throw new Error(`连点页签期间出现未捕获 AbortError:\n       ${aborts.join("\n       ")}`);
    expectNoProblems("exception", s15, "连点页签");
    await gotoTab("settings");   // 复位:4.x 起初的当前页签是设置
    return "同步连点 dashboard → cases 后落在 Case 管理,无未捕获 AbortError;已复位到设置";
  });
}

async function journey4() {
  const theme = () => evaluate("__smoke.theme()");
  await check("4.1", "AI 抽屉面板收起(点侧栏「智能助手」)", async () => {
    await ensureAi(true);
    await click("#nav-assistant", "侧栏「智能助手」");
    await waitFor(AI_CLOSED, "AI 面板收起");
    const st = await evaluate(`({ railOn: document.querySelector("#ai-rail").classList.contains("on"), shellAiOpen: document.querySelector("#app").classList.contains("ai-open"), navActive: document.querySelector("#nav-assistant").classList.contains("active") })`);
    if (st.railOn || st.shellAiOpen || st.navActive) throw new Error(`面板收起后仍残留展开态标记:${JSON.stringify(st)}`);
    return "aipanel 无 open、宽度归零;导轨/应用壳/导航项的展开态标记同步摘除";
  });
  await check("4.2", "AI 抽屉面板展开(点右缘导轨),内容渲染且为离线 Mock", async () => {
    await click("#ai-rail", "右缘「智能助手」导轨");
    await waitFor(`${AI_OPEN} && ${shownAll("#aipanel .ai-sec")} && __smoke.count("#aipanel .ai-sec") >= 2`, "AI 面板展开且内容渲染");
    const chip = await evaluate("__smoke.text(\"#ai-mode-chip\")");
    if (chip !== "离线 Mock") throw new Error(`LLM 没有走离线 Mock(#ai-mode-chip = ${JSON.stringify(chip)}):检查服务子进程是否被带入了 LLM 变量`);
    return `面板展开,${await evaluate("__smoke.count(\"#aipanel .ai-sec\")")} 个分区已渲染,模式「${chip}」`;
  });
  await check("4.2c", "AI 面板主操作收敛:「生成草稿」「生成诊断」为次按钮且面板内无主按钮", async () => {
    await ensureAi(true);   // 不假设上一步留下的面板状态,先确保展开
    expectEq(await evaluate("document.querySelectorAll(\"#asst-editor .btn\").length"), 0,
      "#asst-editor .btn 数量(应为 0,无草稿编辑卡)");
    await waitFor(`(() => {
      const btns = [...document.querySelectorAll("#aipanel .btn")];
      return ["生成草稿", "生成诊断"].every(label => btns.some(b => (b.textContent || "").includes(label) && __smoke.shownEl(b)));
    })()`, "AI 面板「生成草稿」「生成诊断」按钮可见");
    const st = await evaluate(`(() => {
      const btns = [...document.querySelectorAll("#aipanel .btn")];
      const byLabel = label => btns.find(b => (b.textContent || "").includes(label));
      const hasSecondary = el => !!el && String(el.className || "").split(" ").includes("secondary");
      const draft = byLabel("生成草稿"), diag = byLabel("生成诊断");
      return {
        draft: draft ? String(draft.className || "") : null, draftSecondary: hasSecondary(draft),
        diag: diag ? String(diag.className || "") : null, diagSecondary: hasSecondary(diag),
        nonSecondary: document.querySelectorAll("#aipanel .btn:not(.secondary)").length,
      };
    })()`);
    if (!st.draft || !st.diag) throw new Error(`AI 面板缺少「生成草稿」或「生成诊断」按钮:${JSON.stringify(st)}`);
    if (!st.draftSecondary) throw new Error(`「生成草稿」按钮应为次按钮(className 含 secondary):${JSON.stringify(st.draft)}`);
    if (!st.diagSecondary) throw new Error(`「生成诊断」按钮应为次按钮(className 含 secondary):${JSON.stringify(st.diag)}`);
    expectEq(st.nonSecondary, 0, "#aipanel .btn:not(.secondary) 数量(面板内不应有主按钮)");
    return `#asst-editor 无草稿卡;「生成草稿」「生成诊断」均为次按钮;面板内主按钮数为 0`;
  });
  await check("4.3", "AI 抽屉面板收起(点面板内关闭按钮)", async () => {
    await ensureAi(true);   // 先确保是展开态,这一步点的才是「面板内的关闭按钮」本身
    await click('#aipanel .ai-head button[aria-label="收起智能助手"]', "AI 面板关闭按钮");
    await waitFor(AI_CLOSED, "AI 面板收起");
    return "aipanel 无 open、宽度归零";
  });

  // 侧栏能展开到多宽受同屏其它面板钳制(面板越多侧栏越窄,见 app-core.js 的 setPaneWidth):
  // 先固定前提 —— AI 面板收起、只留任务区 —— 再比较收起前后的宽度,读完宽度要等过渡停稳
  await ensureAi(false);
  await waitFor(`__smoke.settled(".sidebar")`, "侧栏过渡停稳");
  const w0 = await evaluate(`__smoke.width(".sidebar")`);
  await check("4.4", "侧栏收起", async () => {
    await click(".side-toggle", "侧栏「收起 / 展开侧栏」按钮");
    await waitFor(`__smoke.settled(".sidebar") && __smoke.width(".sidebar") < ${w0 / 2}`, "侧栏收窄到图标轨并停稳");
    const w = await evaluate(`__smoke.width(".sidebar")`);
    return `宽度 ${Math.round(w0)}px → ${Math.round(w)}px`;
  });
  await check("4.5", "侧栏展开", async () => {
    await click(".side-toggle", "侧栏「收起 / 展开侧栏」按钮");
    try {
      await waitFor(`__smoke.settled(".sidebar") && Math.abs(__smoke.width(".sidebar") - ${w0}) <= 1.5`, "侧栏回到收起前的宽度并停稳");
    } catch (e) {
      const w = await evaluate(`__smoke.width(".sidebar")`);
      throw new Error(`再展开后宽度停在 ${Math.round(w)}px,没有回到收起前的 ${Math.round(w0)}px(${e.message})`);
    }
    return `宽度恢复为 ${Math.round(w0)}px`;
  });

  for (const [id, title, target] of [["4.6", "主题切换", "dark"], ["4.7", "主题切回", "light"]]) {
    await check(id, `${title}为${THEME_CN[target]}`, async () => {
      const before = await theme();
      if (before === target) return `当前已是${THEME_CN[target]}主题`;
      await click("#theme-toggle", "侧栏主题按钮");
      await waitFor(`__smoke.theme() === "${target}"`, `主题变为 ${target}`);
      const meta = await evaluate(`document.querySelector('meta[name="theme-color"]').content`);
      if (!meta) throw new Error("切换后 meta[name=theme-color] 没有取值");
      return `data-theme:${before} → ${target},theme-color=${meta}`;
    });
  }

  await step("4.8", "弹窗打开(「改密」)", async () => {
    await click('#user-row .linklike[title="修改密码"]', "侧栏「改密」");
    await waitFor(`${shown("#modal-mask")} && ${shownAll("#pw-old, #pw-new, #modal-mask .modal-actions .btn")}`, "修改密码弹窗及其输入框、按钮可见");
    return "#modal-mask 可见,表单与「取消」「保存」按钮可见";
  });
  await check("4.9", "弹窗关闭(点「取消」)", async () => {
    await click("#modal-mask .modal-actions .btn.secondary", "弹窗「取消」按钮");
    await waitFor(hidden("#modal-mask"), "弹窗已隐藏", 6000);
    return "#modal-mask 已隐藏";
  });

  await step("4.10", "触发一次 toast:可见且文案正确", async () => {
    await gotoTab("cases");
    await waitFor(`${shown("#c-ref button[onclick^='adoptRef']")}`, "沉淀表单的参考判定区出现");
    await click("#c-ref button[onclick^='adoptRef']", "「沿用该判定」按钮");
    await waitFor(`document.querySelector("#toast").classList.contains("show") && ${shown("#toast")}`, "toast 可见");
    await evaluate("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const t = await evaluate("__smoke.toastCheck()");
    if (t.role !== "status" || t.ariaLive !== "polite") {
      throw new Error(`toast 缺读屏播报属性:role=${JSON.stringify(t.role)},aria-live=${JSON.stringify(t.ariaLive)}`);
    }
    if (t.backdropFilter && t.backdropFilter !== "none") throw new Error(`toast 仍有 backdrop-filter:${t.backdropFilter}`);
    if (/gradient/i.test(t.backgroundImage)) throw new Error(`toast 背景仍含渐变:${t.backgroundImage}`);
    if (t.overlaps.length) throw new Error(`toast 遮挡可见表单控件:${t.overlaps.join(", ")}`);
    const text = await evaluate("__smoke.text(\"#toast\")");
    if (!/^已沿用参考判定/.test(text ?? "")) throw new Error(`toast 文案与触发操作不符:${JSON.stringify(text)}`);
    return `#toast 带 show 且可见:「${text}」;role=status/aria-live=polite、无 backdrop-filter、不遮挡可见表单`;
  });
  await check("4.11", "toast 到时自动消失", async () => {
    await waitFor(hidden("#toast"), "toast 消失", 8000);
    return "toast 已淡出并摘掉 show";
  });
  await check("4.12", "toast 遮挡救援:先制造与输入框/#baseline-pick 真实相交,显示后滚到视口中部不再遮挡", async () => {
    // 1440/1024 的 Case 表单较短,靠下输入框也在 toast 区上方;临时切 390(表单纵向够长、窗口滚动)做两次真实相交
    try {
      await setViewport(VIEWPORTS[2]);
      await waitFor(`innerWidth === 390 && ${shown("#c-notes")}`, "390 下 Case 表单备注输入框可见");
      await waitCaseFormSettled();
      await settle();
      const first = await rescueScenario("#c-notes", { focus: true, focusId: "c-notes", label: "Case 表单 #c-notes(聚焦探针)" });
      await gotoTab("dashboard");
      await waitFor(`${shown("#baseline-pick")} && __smoke.count("#tab-dashboard .kpis .kpi") >= 4`, "看板 #baseline-pick 就绪");
      await settle();
      const second = await rescueScenario("#baseline-pick", { focus: false, label: "#baseline-pick(无聚焦回落)" });
      return `${first};${second}`;
    } finally {
      await evaluate(`(() => {
        hideToast();
        const sc = document.querySelector("#scroll-area");
        if (sc) sc.scrollTop = 0;
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        if (window.scrollTo) window.scrollTo(0, 0);
      })()`);
      await waitFor(hidden("#toast"), "救援测试 toast 已隐藏");
      await setViewport(VIEWPORTS[0]);
      await waitFor("innerWidth === 1440", "救援测试后还原 1440 视口");
    }
  });
}

async function journey5() {
  let fastest = null, run = null, reportsBefore = 0;
  await step("5.1", "选择规模最小的评测集(最快)", async () => {
    await gotoTab("dashboard");
    await waitFor(`${shown("#evalset-pick")} && __smoke.count("#evalset-pick option") >= 1`, "评测集下拉可见");
    reportsBefore = await evaluate("__smoke.count(\"#tp-items .tp-item\")");
    fastest = await evaluate(`(async () => {
      const sets = await (await fetch("/api/evalsets")).json();
      const fastest = [...sets].sort((a, b) => a.case_count - b.case_count)[0];
      const sel = document.querySelector("#evalset-pick");
      if (![...sel.options].some(o => o.value === fastest.evalset_id)) return { error: "下拉里没有该评测集" };
      sel.value = fastest.evalset_id;
      sel.dispatchEvent(new Event("change", { bubbles: true }));   // 同 Puppeteer selectOption:改值 + 派发 change
      return { fastest, selected: sel.value };
    })()`);
    if (fastest.error) throw new Error(fastest.error);
    expectEq(fastest.selected, fastest.fastest.evalset_id, "#evalset-pick 的选中值");
    return `选中 ${fastest.fastest.evalset_id}(${fastest.fastest.case_count} 条);运行前报告 ${reportsBefore} 份`;
  });
  await step("5.2", "运行评测:请求在途时出现加载/进度状态", async () => {
    run = {};
    // 变更观察器:在途态可能只有几十毫秒,轮询会漏; MutationObserver 在 DOM 变更的微任务里就能记到
    run.version = await evaluate(`(() => {
      const btn = document.querySelector("#tab-dashboard .vcard button[onclick^='runEval']");
      if (!btn) return null;
      const state = window.__smokeEval = { busy: false };
      const probe = () => {
        if (btn.disabled || btn.textContent.includes("运行中") || document.querySelector("#api-progress.on")
          || document.querySelector("#tab-dashboard .skeleton")) state.busy = true;
      };
      const mo = new MutationObserver(probe);
      mo.observe(btn, { attributes: true, attributeFilter: ["disabled"], childList: true, subtree: true, characterData: true });
      for (const el of [document.querySelector("#api-progress"), document.querySelector("#tab-dashboard")]) {
        if (el) mo.observe(el, { attributes: true, attributeFilter: ["class"], childList: true });
      }
      probe();
      const card = btn.closest(".vcard");
      return (card && card.querySelector(".ver-badge") || { textContent: "" }).textContent.trim() || null;
    })()`);
    if (!run.version) throw new Error("评测看板上找不到带版本号的「运行评测」按钮");
    const notBefore = Date.now() / 1000 - 0.05;
    await click("#tab-dashboard .vcard button[onclick^='runEval']", `「${run.version}」卡片的「运行评测」按钮`);
    run.req = await waitResponse("/api/eval/run", "POST", notBefore);
    run.busy = await evaluate("!!(window.__smokeEval && window.__smokeEval.busy)");
    if (!run.busy) throw new Error("评测请求在途期间没有观察到任何加载/进度状态(按钮禁用、「运行中」文案、顶部进度条、重渲染骨架屏)");
    return "在途期间观察到加载态(按钮禁用 / 「运行中」/ 顶部进度条 / 骨架屏至少其一)";
  });
  await step("5.3", "评测请求成功:发出的版本与评测集与所选一致", async () => {
    const r = run.req;
    if (r.failure || r.status !== 200) throw new Error(`POST /api/eval/run → ${r.failure ?? r.status}:${JSON.stringify(await responseBody(r)).slice(0, 300)}`);
    const sent = JSON.parse(r.postData ?? "{}");
    expectEq({ version: sent.version, evalset: sent.evalset }, { version: run.version, evalset: fastest.fastest.evalset_id }, "请求体");
    const body = await responseBody(r);
    if (!body.report_id) throw new Error(`评测响应里没有 report_id:${JSON.stringify(body).slice(0, 200)}`);
    expectEq(body.total, fastest.fastest.case_count, "响应里的 total");
    run.report = body;
    return `${run.version} 在 ${sent.evalset} 上评测完成:${body.passed_count}/${body.total},报告 ${body.report_id}`;
  });
  await check("5.4", "评测完成:报告区域渲染出新报告", async () => {
    const id = run.report.report_id;
    await waitFor(`[...document.querySelectorAll("#tp-items .tp-item")].some(el => el.textContent.includes(${q(id)}) && __smoke.shown(el))`,
      "评测报告列表里出现新报告");
    await waitFor(`!document.querySelector("#api-progress.on") && __smoke.count("#tab-dashboard .skeleton") === 0`, "看板重渲染结束");
    const list = await evaluate(`({ n: __smoke.count("#tp-items .tp-item"), head: __smoke.text("#tp-head-slot .tp-head b") })`);
    expectEq(list.n, reportsBefore + 1, "评测报告列表条数");
    return `「${list.head}」列表 ${list.n} 条,含 ${id}`;
  });
  await check("5.5", "评测完成:版本卡片显示得分,KPI 报告计数 +1", async () => {
    await waitFor(`(() => {
      const card = [...document.querySelectorAll("#tab-dashboard .vcard")]
        .find(v => (v.querySelector(".ver-badge") || {}).textContent?.trim() === ${q(run.version)});
      const score = card && card.querySelector(".score");
      return !!score && score.textContent.trim().endsWith("%") && !card.querySelector(".score.dim");
    })()`, `「${run.version}」版本卡片显示得分`);
    const kpi = `(() => { const k = [...document.querySelectorAll("#tab-dashboard .kpis .kpi")].find(x => x.querySelector(".k-label").textContent.trim() === "评测报告"); return k ? k.querySelector(".k-value").textContent.trim() : null; })()`;
    await waitFor(`${kpi} === ${q(String(reportsBefore + 1))}`, "KPI「评测报告」计数到位");
    const c = await tabConclusion("dashboard", "5.5 评测完成后看板(仅 1 份报告/无 evolution)", ONE_REPORT_EXPECT.dashboard);
    return `「${run.version}」卡片已显示得分;KPI 评测报告 = ${reportsBefore + 1};结论「${c.main.slice(0, 40)}…」`;
  });
}

async function journey6() {
  let created = null, casesBefore = 0, healthBefore = null;
  await step("6.1", "沉淀表单:填写并提交新 case", async () => {
    await gotoTab("cases");
    await waitFor(`${shown("#c-title")} && __smoke.count("#c-segment option") >= 1`, "沉淀表单与路段选项就绪");
    await waitCaseFormSettled();
    casesBefore = await evaluate("__smoke.count(\"#tp-items .tp-item\")");
    healthBefore = parseHealth(await evaluate("__smoke.text(\"#health-text\")"));
    await type("#c-title", CASE_TITLE, "「标题」输入框");
    await type("#c-label", CASE_LABEL, "「失败标签」输入框");
    await type("#c-notes", CASE_NOTES, "「备注」输入框");
    const actionState = await evaluate(`(() => {
      const tpBtn = document.querySelector("#tp-head-slot .btn");
      const submit = document.querySelector("#tab-cases #case-submit");
      const hasSecondary = el => !!el && String(el.className || "").split(" ").includes("secondary");
      const primary = [...document.querySelectorAll("#tab-cases .btn:not(.secondary):not(.danger)")]
        .filter(el => __smoke.shownEl(el));
      const concl = document.querySelector("#page-conclusion .concl-action");
      return {
        tpClass: tpBtn ? String(tpBtn.className || "") : null, tpSecondary: hasSecondary(tpBtn),
        submitClass: submit ? String(submit.className || "") : null, submitSecondary: hasSecondary(submit),
        primary: primary.map(el => (el.textContent || "").trim()),
        conclShown: !!concl && __smoke.shownEl(concl),
        conclText: concl ? concl.textContent.trim() : null,
      };
    })()`);
    if (!actionState.tpSecondary) {
      throw new Error(`任务区「+ 沉淀」应为次按钮(#tp-head-slot .btn 的 className 含 secondary),实际 ${JSON.stringify(actionState.tpClass)}`);
    }
    if (!actionState.submitSecondary) {
      throw new Error(`「沉淀为 replaycase 并加入评测集」提交按钮应为次按钮,实际 ${JSON.stringify(actionState.submitClass)}`);
    }
    if (actionState.primary.length !== 0) {
      throw new Error(`#tab-cases 内不应再出现可见主按钮(全部降级 secondary),实际 ${JSON.stringify(actionState.primary)}`);
    }
    if (!actionState.conclShown) throw new Error("Case 页结论条主操作 .concl-action 不可见");
    const notBefore = Date.now() / 1000 - 0.05;
    await click("#tab-cases button[onclick^='createCase']", "「沉淀为 replaycase 并加入评测集」按钮");
    const r = await waitResponse("/api/cases", "POST", notBefore);
    const err = await evaluate("__smoke.text(\"#c-err\")");
    if (r.failure || r.status !== 200) throw new Error(`POST /api/cases → ${r.failure ?? r.status};表单错误提示:${err || "(无)"}`);
    const body = await responseBody(r);
    created = body.case;
    return `POST /api/cases → 200,新 case ${created.case_id}${body.added_to_evalset ? "(已加入评测集)" : ""};任务区/提交钮均 secondary,结论主操作「${actionState.conclText}」唯一`;
  });
  await check("6.2", "列表中看到新建的 case", async () => {
    await waitFor(`[...document.querySelectorAll("#tp-items .tp-item")].some(el => (el.querySelector(".ti-id") || {}).textContent?.trim() === ${q(created.case_id)} && __smoke.shown(el))`,
      `Case 列表里出现 ${created.case_id}`);
    if (healthBefore !== null) {
      await waitFor(`__smoke.text("#health-text") === ${q(`服务在线 · ${healthBefore + 1} cases`)}`, "创建后健康计数 +1");
    }
    const row = await evaluate(`(() => {
      const el = [...document.querySelectorAll("#tp-items .tp-item")].find(x => (x.querySelector(".ti-id") || {}).textContent?.trim() === ${q(created.case_id)});
      return { n: __smoke.count("#tp-items .tp-item"), title: el.querySelector(".ti-title").textContent.trim() };
    })()`);
    expectEq(row.title, CASE_TITLE, "列表行的标题");
    expectEq(row.n, casesBefore + 1, "Case 列表条数");
    return `「${row.title}」(${created.case_id}) 出现在 Case 库,共 ${row.n} 条`;
  });
  await check("6.2b", "Case 列表期望判定:rc-0001/rc-0003/rc-0004 展示期望且不展示容差 tol", async () => {
    const rows = await evaluate(`(() => {
      const list = [...document.querySelectorAll("#tp-items .tp-item")];
      const get = id => list.find(r => ((r.querySelector(".ti-id") || {}).textContent || "").trim() === id);
      const out = {};
      for (const id of ["rc-0001", "rc-0003", "rc-0004"]) {
        const row = get(id);
        if (!row) { out[id] = { error: "未找到行" }; continue; }
        const judge = row.querySelector(".ti-judge");
        const metric = row.querySelector(".ti-metric");
        const lv = row.querySelector(".ti-judge .lv");
        out[id] = {
          judgeShown: !!judge && __smoke.shownEl(judge),
          judgeText: judge ? judge.textContent.replace(/\\s+/g, " ").trim() : null,
          metric: metric ? metric.textContent.trim() : null,
          lv: lv ? lv.textContent.trim() : null,
          rowText: row.textContent.replace(/\\s+/g, " ").trim(),
        };
      }
      return out;
    })()`);
    for (const [id, row] of Object.entries(rows)) {
      if (row.error) throw new Error(`Case 列表缺少种子用例 ${id}:${row.error}`);
      if (!row.judgeShown) throw new Error(`${id} 行缺少可见 .ti-judge 期望判定`);
      if (!/期望判定/.test(row.judgeText || "")) throw new Error(`${id} 的 .ti-judge 缺标签:${JSON.stringify(row.judgeText)}`);
      if (/(±|容差|\btol\b|0\.01)/i.test(row.rowText)) {
        throw new Error(`${id} 行仍展示容差/tol:${JSON.stringify(row.rowText.slice(0, 140))}`);
      }
    }
    if (rows["rc-0001"].lv !== "拥堵" || rows["rc-0001"].metric !== "0.91") {
      throw new Error(`rc-0001 应同时展示等级「拥堵」与指标 0.91:${JSON.stringify(rows["rc-0001"])}`);
    }
    if (rows["rc-0003"].lv !== "严重拥堵" || rows["rc-0003"].metric !== null) {
      throw new Error(`rc-0003 只应有等级「严重拥堵」无 metric 期望:${JSON.stringify(rows["rc-0003"])}`);
    }
    if (rows["rc-0004"].metric !== "0.85" || rows["rc-0004"].lv !== null) {
      throw new Error(`rc-0004 只应有指标期望 0.85 无等级标签:${JSON.stringify(rows["rc-0004"])}`);
    }
    return "rc-0001(拥堵+0.91)/rc-0003(严重拥堵)/rc-0004(0.85)判定可见且均未展示 tol";
  });
  await check("6.2c", "撤销链路①:沉淀 case 的 toast「撤销」→ DELETE 200,列表与健康计数恢复", async () => {
    await waitFor(`document.querySelector("#toast").classList.contains("show") && ${shown("#toast .toast-act")}`, "新建 case 的撤销 toast 可见", 5000);
    await evaluate("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const t = await evaluate("__smoke.toastCheck()");
    if (!t.shown || !/撤销/.test(t.actionText)) throw new Error(`新建 case toast 缺撤销按钮:${JSON.stringify(t.actionText)}`);
    if (t.role !== "status" || t.ariaLive !== "polite") throw new Error("做撤销的 toast 缺 role=status/aria-live=polite");
    if (t.backdropFilter && t.backdropFilter !== "none") throw new Error(`撤销 toast 仍有 backdrop-filter:${t.backdropFilter}`);
    if (t.overlaps.length) throw new Error(`撤销 toast 遮挡可见表单控件:${t.overlaps.join(", ")}`);
    const notBefore = Date.now() / 1000 - 0.05;
    await click("#toast .toast-act", "toast「撤销」按钮");
    const del = await waitResponse("/api/cases/" + encodeURIComponent(created.case_id), "DELETE", notBefore, 12000);
    if (del.failure || del.status !== 200) throw new Error(`DELETE /api/cases/${created.case_id} → ${del.failure ?? del.status}`);
    await waitFor(`__smoke.count("#tp-items .tp-item") === ${casesBefore} && ![...document.querySelectorAll("#tp-items .ti-id")].some(el => el.textContent.trim() === ${q(created.case_id)})`,
      "撤销后 Case 列表恢复原条数", 10000);
    if (healthBefore !== null) {
      await waitFor(`__smoke.text("#health-text") === ${q(`服务在线 · ${healthBefore} cases`)}`, "撤销后健康计数恢复", 10000);
    }
    const after = await evaluate(`({ act: __smoke.count("#toast .toast-act") })`);
    if (after.act !== 0) throw new Error(`撤销动作执行后 .toast-act 应已移除,实际 ${after.act} 个`);
    await waitCaseFormSettled();
    await evaluate("hideToast()");
    return `DELETE /api/cases/${created.case_id} → 200;列表 ${casesBefore} 条、健康计数恢复`;
  });
  await check("6.3", "Case 页标签筛选:选中胶囊(无 plain)与未选胶囊(带 plain)底色不同", async () => {
    const st = await evaluate(`(() => {
      const chips = [...document.querySelectorAll("#taskpanel .tp-tools .chip2.click")];
      const on = chips.find(c => !c.classList.contains("plain"));
      const off = chips.find(c => c.classList.contains("plain"));
      if (!on || !off) return { error: "选中与未选标签未并存:共 " + chips.length + " 枚(选中 " + !!on + ",未选 " + !!off + ")" };
      return { onText: on.textContent.trim(), offText: off.textContent.trim(),
        on: getComputedStyle(on).backgroundColor, off: getComputedStyle(off).backgroundColor };
    })()`);
    if (st.error) throw new Error(st.error);
    if (st.on === st.off) throw new Error(`选中「${st.onText}」与未选「${st.offText}」底色相同:${st.on}`);
    return `选中「${st.onText}」${st.on} ≠ 未选「${st.offText}」${st.off}`;
  });
  await check("6.4", "撤销链路②:草稿确认入库的 toast「撤销」→ DELETE case 200,列表/健康计数恢复(草稿仍 confirmed)", async () => {
    await ensureAi(true);
    await waitFor(`${shown("#asst-complaint")} && ${shown("#aipanel button[onclick^='llmDraft']")}`, "AI 面板沉淀助手表单可见");
    await evaluate("hideToast()");
    const cases0 = await evaluate("__smoke.count(\"#tp-items .tp-item\")");
    const h0 = parseHealth(await evaluate("__smoke.text(\"#health-text\")"));
    await type("#asst-complaint", DRAFT_COMPLAINT, "反馈原文");
    const nbDraft = Date.now() / 1000 - 0.05;
    await click("#aipanel button[onclick^='llmDraft']", "「生成草稿」按钮");
    const draftResp = await waitResponse("/api/llm/drafts", "POST", nbDraft, 20000);
    if (draftResp.failure || draftResp.status !== 200) {
      throw new Error(`POST /api/llm/drafts → ${draftResp.failure ?? draftResp.status}:${JSON.stringify(await responseBody(draftResp)).slice(0, 200)}`);
    }
    const draftId = (await responseBody(draftResp)).draft_id;
    if (!draftId) throw new Error("POST /api/llm/drafts 响应缺 draft_id");
    await waitFor(`${shown("#asst-editor .ai-draft")} && ${shown("#asst-editor button[onclick^='llmConfirmDraft']")}`, "草稿编辑器与确认按钮可见");
    const nbConfirm = Date.now() / 1000 - 0.05;
    await click("#asst-editor button[onclick^='llmConfirmDraft']", "「确认沉淀为 replaycase」按钮");
    const confResp = await waitResponse(`/api/llm/drafts/${encodeURIComponent(draftId)}/confirm`, "POST", nbConfirm, 20000);
    if (confResp.failure || confResp.status !== 200) throw new Error(`POST /api/llm/drafts/${draftId}/confirm → ${confResp.failure ?? confResp.status}`);
    const cid = ((await responseBody(confResp)).case || {}).case_id;
    if (!cid) throw new Error("确认草稿响应缺 case.case_id");
    await waitFor(`document.querySelector("#toast").classList.contains("show") && ${shown("#toast .toast-act")}`, "确认入库的撤销 toast 可见", 5000);
    await waitFor(`__smoke.count("#tp-items .tp-item") === ${cases0 + 1}`, "确认入库后 Case 列表 +1", 10000);
    if (h0 !== null) await waitFor(`__smoke.text("#health-text") === ${q(`服务在线 · ${h0 + 1} cases`)}`, "确认入库后健康计数 +1", 10000);
    const notBefore = Date.now() / 1000 - 0.05;
    await click("#toast .toast-act", "toast「撤销」按钮");
    const del = await waitResponse("/api/cases/" + encodeURIComponent(cid), "DELETE", notBefore, 12000);
    if (del.failure || del.status !== 200) throw new Error(`DELETE /api/cases/${cid} → ${del.failure ?? del.status}`);
    await waitFor(`__smoke.count("#tp-items .tp-item") === ${cases0}`, "撤销后 Case 列表恢复", 10000);
    if (h0 !== null) await waitFor(`__smoke.text("#health-text") === ${q(`服务在线 · ${h0} cases`)}`, "撤销后健康计数恢复", 10000);
    const after = await evaluate(`({ act: __smoke.count("#toast .toast-act"), confirmed: [...document.querySelectorAll("#asst-drafts .ai-run")].some(el => el.textContent.includes("confirmed") && el.textContent.includes(${q(cid)})) })`);
    if (after.act !== 0) throw new Error(`撤销动作执行后 .toast-act 应已移除,实际 ${after.act} 个`);
    if (!after.confirmed) throw new Error("确认撤销只删 case,草稿状态应仍为 confirmed(不回滚 draft)");
    await waitCaseFormSettled();
    await evaluate("hideToast()");
    return `确认草稿创建 ${cid} 后撤销:DELETE /api/cases/${cid} → 200,列表 ${cases0} 条、健康计数恢复;草稿保持 confirmed`;
  });
  await check("6.5", "撤销链路③:生成草稿的 toast「撤销」→ DELETE draft 200,草稿列表恢复", async () => {
    await ensureAi(true);
    await evaluate("hideToast()");
    const draftRowsBefore = await evaluate("__smoke.count('#asst-drafts .ai-run')");
    await waitFor(`${shown("#asst-complaint")} && ${shown("#aipanel button[onclick^='llmDraft']")}`, "AI 面板沉淀助手表单可见");
    await evaluate('document.querySelector("#asst-complaint").value = "";');
    await type("#asst-complaint", DRAFT_COMPLAINT + "(第二次)", "反馈原文");
    const nb = Date.now() / 1000 - 0.05;
    await click("#aipanel button[onclick^='llmDraft']", "「生成草稿」按钮");
    const draftResp = await waitResponse("/api/llm/drafts", "POST", nb, 20000);
    if (draftResp.failure || draftResp.status !== 200) throw new Error(`POST /api/llm/drafts → ${draftResp.failure ?? draftResp.status}`);
    const draftId = (await responseBody(draftResp)).draft_id;
    if (!draftId) throw new Error("POST /api/llm/drafts 响应缺 draft_id");
    await waitFor(`document.querySelector("#toast").classList.contains("show") && ${shown("#toast .toast-act")}`, "生成草稿的撤销 toast 可见", 5000);
    await waitFor(`__smoke.count('#asst-drafts .ai-run') === ${draftRowsBefore + 1}`, "草稿列表 +1", 10000);
    const t = await evaluate("__smoke.toastCheck()");
    if (t.overlaps.length) throw new Error(`草稿撤销 toast 遮挡可见表单控件:${t.overlaps.join(", ")}`);
    const notBefore = Date.now() / 1000 - 0.05;
    await click("#toast .toast-act", "toast「撤销」按钮");
    const del = await waitResponse(`/api/llm/drafts/${encodeURIComponent(draftId)}`, "DELETE", notBefore, 12000);
    if (del.failure || del.status !== 200) throw new Error(`DELETE /api/llm/drafts/${draftId} → ${del.failure ?? del.status}`);
    await waitFor(`__smoke.count('#asst-drafts .ai-run') === ${draftRowsBefore}`, "撤销后草稿列表恢复", 10000);
    const after = await evaluate(`({ act: __smoke.count("#toast .toast-act"), editor: __smoke.count("#asst-editor .ai-draft") })`);
    if (after.act !== 0) throw new Error(`撤销动作执行后 .toast-act 应已移除,实际 ${after.act} 个`);
    if (after.editor !== 0) throw new Error("撤销草稿后编辑器应清空");
    await waitCaseFormSettled();
    await evaluate("hideToast()");
    await ensureAi(false);
    return `DELETE /api/llm/drafts/${draftId} → 200;草稿列表恢复 ${draftRowsBefore} 条,编辑器清空`;
  });
}

async function journey7() {
  // 起点先回到「面板默认宽度」。第 4 条旅程里展开 / 收起过侧栏,应用会把那次宽度记下来,并在之后每次窗口变化时
  // 重新钳制(app-core.js 的 initPaneResize)—— 同样宽度下量到的就不是新用户看到的默认布局,工作区反而更宽、
  // 溢出检查更松。用应用自带的「双击拖拽柄恢复默认宽度」还原,再逐档量。
  await step("7.0", "响应式之前:双击侧栏拖拽柄,面板宽度恢复默认", async () => {
    await setViewport(VIEWPORTS[0]);
    await doubleClick('.pane-resizer[data-resize="side"]', "侧栏拖拽柄");
    await waitFor(`document.documentElement.style.getPropertyValue("--pane-side") === ""`, "侧栏不再有记住的宽度(回到默认)", 6000);
    return "侧栏宽度回到默认值";
  });
  await check("7.loop.model", "四站闭环状态机(合成数据,不调 /api/evolve):按评测集过滤、四态灯、回归红、未开始灰、全 done 无 aria-current", async () => {
    const r = await evaluate(`(() => {
      const reportA = { report_id: "ra", evalset_id: "setA", version: "v1", accuracy: 0.8, timestamp: "20261216100000" };
      const reportB = { report_id: "rb", evalset_id: "setB", version: "v1", accuracy: 0.5, timestamp: "20261215100000" };
      const evoGood = { evolution_id: "e1", evalset_id: "setA", timestamp: "20261216100000",
        baseline: { version: "v0", accuracy: 0.5 }, best: { version: "v1", accuracy: 0.8 },
        rounds: [{ round: 1, version: "v1", accuracy: 0.8, regressed: [], newly_passed: ["x"] }], total_cases: 5, stop_reason: "全部通过" };
      const evoReg = { ...evoGood, evolution_id: "e2", best: { version: "v1", accuracy: 0.9 },
        rounds: [{ round: 1, version: "v1", accuracy: 0.9, regressed: ["rc-0001"], newly_passed: [] }] };
      const evoFlat = { ...evoGood, evolution_id: "e3", baseline: { version: "v0", accuracy: 0.5 }, best: { version: "v1", accuracy: 0.5 },
        rounds: [{ round: 1, version: "v1", accuracy: 0.5, regressed: [], newly_passed: [] }] };
      const evoBroken = { evolution_id: "e4", evalset_id: "setA", baseline: { version: "v0", accuracy: 0.5 }, best: { version: "v1" }, rounds: null };
      const mk = (reports, evolutions, caseCount = 10, evalset = { evalset_id: "setA", case_count: 5 }) =>
        loopStationsModel({ caseCount, evalset, evolutions, reports });
      const shape = s => ({ states: s.map(x => x.state), lamps: s.map(x => x.lamp),
        current: s.map(x => !!x.current), labels: s.map(x => x.ariaLabel), subs: s.map(x => x.sub) });
      const filtered = {
        reports: sameEvalsetReports([reportB, reportA], "setA").map(r => r.report_id),
        evolutions: sameEvalsetEvolutions([{ ...evoGood, evolution_id: "b", evalset_id: "setB" }, evoGood], "setA").map(e => e.evolution_id),
      };
      return {
        filtered,
        allDone: shape(mk([reportA], [evoGood])),
        regressed: shape(mk([], [evoReg])),
        flat: shape(mk([], [evoFlat])),
        empty: shape(mk([], [], 0, null)),
        started: shape(mk([], [], 10, { evalset_id: "setA", case_count: 5 })),
        broken: shape(mk([reportA], [evoBroken])),
      };
    })()`);
    expectEq(r.filtered.reports, ["ra"], "同评测集报告过滤");
    expectEq(r.filtered.evolutions, ["e1"], "同评测集 evolution 过滤");
    expectEq(r.allDone.states, ["done", "done", "done", "done"], "全 done 状态");
    expectEq(r.allDone.lamps, ["g", "g", "g", "g"], "全 done 灯色");
    if (r.allDone.current.some(Boolean)) throw new Error(`全 done 不应有 current/aria-current:${JSON.stringify(r.allDone.current)}`);
    expectEq(r.regressed.lamps.slice(0, 3), ["g", "g", "r"], "有回归:验证站红");
    if (r.regressed.states[2] !== "blocked" || !/回归/.test(r.regressed.subs[2] || "")) {
      throw new Error(`有回归时应为 blocked 且副标题注明回归:${JSON.stringify(r.regressed)}`);
    }
    if (r.regressed.current.some(Boolean)) throw new Error("blocked 后不应提升 current");
    expectEq(r.flat.lamps.slice(0, 3), ["g", "g", "r"], "无提升(Δ≤0):验证站红");
    expectEq(r.empty.lamps, ["a", "off", "off", "off"], "空库:首站进行中,其余未开始灰");
    expectEq(r.started.states, ["done", "done", "current", "todo"], "有 case+评测集:验证进行中,归档未开始");
    expectEq(r.started.lamps, ["g", "g", "a", "off"], "有 case+评测集灯色");
    if (r.broken.states[2] !== "current") throw new Error(`缺字段 evolution 应降级(不抛错):${JSON.stringify(r.broken)}`);
    for (const key of ["allDone", "empty", "started", "regressed"]) {
      for (const label of r[key].labels) {
        if (!/^.+ · (已完成|需复核|进行中|未开始)$/.test(label || "")) throw new Error(`aria-label 格式异常:${label}`);
      }
    }
    return `过滤 reports=${r.filtered.reports.join("/")} evolutions=${r.filtered.evolutions.join("/")};全 done 无 current;回归红/空灰;缺字段降级`;
  });
  await check("7.motion.instant", "动效纪律:导航/筛选 0ms 即时、切页无动画、回放直出终值(合成数据不调 /api/evolve)", async () => {
    await gotoTab("dashboard");
    await waitFor(`${shown("#tab-dashboard .kpis .kpi")}`, "看板渲染完成");
    await settle();
    const navDur = await evaluate(`__smoke.transitions([".nav-item"])`);
    if (!navDur.length || navDur.some(s => s.max > 0.0001)) throw new Error(`导航项仍有过渡时长:${JSON.stringify(navDur)}`);
    const immediate = await evaluate(`(() => {
      const btn = document.querySelector('.nav-item[data-tab="cases"]');
      btn.click();
      const sec = document.querySelector("#tab-cases");
      return { active: sec.classList.contains("active"),
        oldActive: document.querySelector("#tab-dashboard").classList.contains("active"),
        nav: document.querySelector(".nav-item[data-tab].active")?.dataset.tab || null,
        title: document.querySelector("#page-title").textContent,
        anim: getComputedStyle(sec).animationName };
    })()`);
    if (!immediate.active || immediate.oldActive || immediate.nav !== "cases" || immediate.title !== TABS.cases.title) {
      throw new Error(`导航点击后未同步生效:${JSON.stringify(immediate)}`);
    }
    if (immediate.anim !== "none") throw new Error(`切页仍带动画:${immediate.anim}`);
    await waitFor(`${activeTab("cases")} && ${shown(TABS.cases.content)} && __smoke.count("#tab-cases .skeleton") === 0`, "Case 页渲染完成");
    await waitCaseFormSettled();
    const filter = await evaluate(`(() => {
      const dur = __smoke.transitions([".chip2.click"]);
      const chips = [...document.querySelectorAll("#taskpanel .tp-tools .chip2.click")];
      const target = chips.find(c => c.textContent.trim() !== "全部") || chips[0];
      if (!target) return { error: "没有筛选胶囊" };
      const before = target.textContent.trim();
      target.click();
      const chips2 = [...document.querySelectorAll("#taskpanel .tp-tools .chip2.click")];
      const sel = chips2.find(c => !c.classList.contains("plain"));
      const labels = [...document.querySelectorAll("#tp-items .ti-label")].map(e => e.textContent.trim());
      const back = chips2.find(c => c.textContent.trim() === "全部");
      if (back) back.click();
      return { dur, before, selected: sel ? sel.textContent.trim() : null,
        labelsOk: labels.every(l => l === before), n: labels.length };
    })()`);
    if (filter.error) throw new Error(filter.error);
    if (!filter.dur.length || filter.dur.some(s => s.max > 0.0001)) throw new Error(`筛选胶囊仍有过渡时长:${JSON.stringify(filter.dur)}`);
    if (filter.before === "全部") throw new Error("缺少非「全部」标签胶囊可验证筛选即时性");
    if (filter.selected !== filter.before || !filter.labelsOk) throw new Error(`筛选点击后未同步更新:${JSON.stringify(filter)}`);
    const replay = await evaluate(`(() => {
      const prevSteps = replaySteps, prevEvo = replayEvo;
      const dom = { score: document.querySelector("#rp-score"), bar: document.querySelector("#rp-bar"),
        step: document.querySelector("#rp-step"), chips: document.querySelector("#rp-chips"), meta: document.querySelector("#rp-meta") };
      try {
        replaySteps = [
          { version: "v0", accuracy: 0.5, passed: 5, total: 10, label: "基线" },
          { version: "v1", accuracy: 0.7, passed: 7, total: 10, label: "第 1 轮 · 优化", changes: ["只改阈值"], newly: 2, regressed: 0 },
          { version: "v2", accuracy: 0.6, passed: 6, total: 10, label: "第 2 轮 · 回退", changes: ["误改"], newly: 1, regressed: 2 },
        ];
        replayEvo = { baseline: { version: "v0", accuracy: 0.5 }, best: { version: "v1", accuracy: 0.7 },
          total_cases: 10, stop_reason: "测试" };
        replayShowStep(0);
        const step0 = { score: dom.score.textContent, meta: dom.meta.textContent, bar: dom.bar.style.width };
        replayShowStep(1);
        const step1 = { score: dom.score.textContent, bar: dom.bar.style.width };
        replayShowStep(2);
        replayFinish();
        return { countFn: typeof replayCountTo, step0, step1,
          final: { score: dom.score.textContent, bar: dom.bar.style.width,
            step: dom.step.textContent.replace(/\\s+/g, " ").trim() } };
      } finally {
        replaySteps = prevSteps; replayEvo = prevEvo;
        dom.score.textContent = "0%"; dom.bar.style.width = "0%";
        dom.step.innerHTML = ""; dom.chips.innerHTML = ""; dom.meta.textContent = "";
      }
    })()`);
    if (replay.countFn !== "undefined") throw new Error(`数字滚动 replayCountTo 仍存在:${replay.countFn}`);
    if (replay.step0.score !== "50.0%" || replay.step1.score !== "70.0%") {
      throw new Error(`回放单步未直接写终值:${JSON.stringify(replay.step0)} / ${JSON.stringify(replay.step1)}`);
    }
    if (replay.final.score !== "60.0%" || Math.abs(parseFloat(replay.final.bar) - 60) > 0.01) {
      throw new Error(`回放终态应取最后一步 v2 60.0%(不是 best 70.0%):${JSON.stringify(replay.final)}`);
    }
    if (!/回放结束/.test(replay.final.step) || !/v2/.test(replay.final.step)) {
      throw new Error(`回放终态旁白未指向最后一步:${JSON.stringify(replay.final.step)}`);
    }
    return `导航 ${navDur[0].raw}/筛选 ${filter.dur[0].raw};切页 animation=${immediate.anim};回放直出 60.0%(末步非 best)`;
  });
  await check("7.visual.flat", "视觉基线:看板卡/按钮/顶栏/结论无毛玻璃、渐变文字与 ::before 光斑,hover 无位移或阴影变化", async () => {
    await gotoTab("dashboard");
    await waitFor(`${shown("#tab-dashboard .kpis .kpi")} && ${shown("#page-conclusion .concl-action")}`, "看板渲染完成");
    await settle();
    for (const sel of ["#tab-dashboard .card", "#page-conclusion .concl-action", ".topbar", "#page-conclusion .concl-text"]) {
      await assertFlatStyle(sel, "看板");
    }
    await assertHoverStable("#tab-dashboard .card", "看板");
    await assertHoverStable("#tab-dashboard .btn", "看板");
    await assertHoverStable(".topbar", "看板");
    return "看板卡/按钮/顶栏/结论:backdrop-filter=none、无渐变文字/伪元素光斑,hover transform/box-shadow 不变";
  });
  await check("7.keyboard", "键盘可达:闭环站/Case 行/筛选胶囊可用 Tab 聚焦 + Enter 触发", async () => {
    await waitFor(`${shown("#tab-dashboard .loop .station.click")}`, "闭环可点站可见");
    const preStation = await evaluate(`(() => {
      const cards = [...document.querySelectorAll("#tab-dashboard .entry-card")];
      const c = cards[cards.length - 1];
      if (!c) return { error: "没有入口磁贴作为 Tab 起点" };
      c.focus();
      return { active: document.activeElement === c };
    })()`);
    if (preStation.error) throw new Error(preStation.error);
    await keyTap("Tab", "Tab", 9);
    await waitFor(`document.activeElement && document.activeElement.classList.contains("station") && document.activeElement.classList.contains("click")`,
      "Tab 后焦点落在第一站闭环站", 3000);
    const station = await evaluate(`(() => {
      const el = document.activeElement;
      return { tag: el.tagName, tabIndex: el.tabIndex, active: true, label: el.getAttribute("aria-label") };
    })()`);
    if (station.tag !== "BUTTON" || station.tabIndex < 0) {
      throw new Error(`闭环站不可键盘聚焦:${JSON.stringify(station)}`);
    }
    await keyTap("Enter", "Enter", 13, "\r");
    await waitFor(`${activeTab("cases")} && ${shown(TABS.cases.content)} && __smoke.count("#tab-cases .skeleton") === 0`, "闭环站 Enter 切到 Case 管理");
    await waitCaseFormSettled();
    await evaluate('document.querySelector("#case-search").focus()');
    await keyTap("Tab", "Tab", 9);
    await waitFor(`document.activeElement && document.activeElement.classList.contains("ti-row")`, "Tab 后焦点落在 Case 行按钮", 3000);
    const rowInfo = await evaluate(`(() => {
      const el = document.activeElement;
      return { tag: el.tagName, tabIndex: el.tabIndex, active: true,
        id: (el.querySelector(".ti-id") || {}).textContent.trim(),
        title: (el.querySelector(".ti-title") || {}).textContent.trim() };
    })()`);
    if (rowInfo.tag !== "BUTTON" || rowInfo.tabIndex < 0) {
      throw new Error(`Case 行不可键盘聚焦:${JSON.stringify(rowInfo)}`);
    }
    await keyTap("Enter", "Enter", 13, "\r");
    await waitFor(`[...document.querySelectorAll("#tab-cases .card.is-archived h3")].some(h => h.textContent.includes(${q(rowInfo.title)}))`,
      "Case 行 Enter 打开详情");
    await evaluate("caseWsNew()");
    await waitFor(`${shown("#c-title")}`, "Case 表单恢复");
    await evaluate('document.querySelector("#tp-head-slot .icon-btn").focus()');
    await keyTap("Tab", "Tab", 9);
    await keyTap("Tab", "Tab", 9);
    await waitFor(`document.activeElement && document.activeElement.classList.contains("chip2") && document.activeElement.classList.contains("click")
      && document.activeElement.textContent.trim() !== "全部"`, "Tab 后焦点落在非「全部」筛选胶囊", 3000);
    const chipInfo = await evaluate(`(() => {
      const el = document.activeElement;
      return { tag: el.tagName, tabIndex: el.tabIndex, active: true, text: el.textContent.trim() };
    })()`);
    if (chipInfo.tag !== "BUTTON" || chipInfo.tabIndex < 0) {
      throw new Error(`筛选胶囊不可键盘聚焦:${JSON.stringify(chipInfo)}`);
    }
    await keyTap("Enter", "Enter", 13, "\r");
    await waitFor(`(() => {
      const sel = [...document.querySelectorAll("#taskpanel .tp-tools .chip2.click")].find(c => !c.classList.contains("plain"));
      const labels = [...document.querySelectorAll("#tp-items .ti-label")].map(e => e.textContent.trim());
      return !!sel && sel.textContent.trim() === ${q(chipInfo.text)} && labels.every(l => l === ${q(chipInfo.text)});
    })()`, "筛选胶囊 Enter 触发即时过滤");
    await evaluate(`(() => { const b = [...document.querySelectorAll("#taskpanel .tp-tools .chip2.click")].find(c => c.textContent.trim() === "全部"); if (b) b.click(); })()`);
    await waitCaseFormSettled();
    await gotoTab("dashboard");
    return `闭环站「${station.label}」Enter → Case;Case 行 ${rowInfo.id} Enter → 详情;筛选胶囊「${chipInfo.text}」Enter → 即时过滤`;
  });
  for (const vp of VIEWPORTS) {
    await setViewport(vp);
    await out(`  —— 视口 ${vp.width}×${vp.height} ——\n`);
    // 各宽度的默认形态:应用在 >= 1600px 时默认展开 AI 面板(app-manage.js 的 initAiPanel),更窄时默认收起
    await ensureAi(vp.width >= 1600);
    await check(`7.${vp.width}.nav`, `${vp.width}px:五个页签导航项全部可见`, async () => {
      await waitFor(`__smoke.count(".nav-item[data-tab]") === 5 && ${shownAll(".nav-item[data-tab]")}`, "五个导航项可见");
      return "导航项 5 个,均可见";
    });
    if (vp.width === 1024) {
      await check("7.1024.taskwidth", "1024px:先切 Case 并确保任务区展开,量得列表宽度收窄到 ≤240(不再固定 272)", async () => {
        await gotoTab("cases");
        if (await evaluate(`document.querySelector("#app").classList.contains("task-collapsed")`)) {
          await click(".topbar-panetoggle", "顶栏任务区切换钮");
        }
        await waitFor(`!document.querySelector("#app").classList.contains("task-collapsed") && ${shown("#taskpanel")} && __smoke.count("#tp-items .tp-item") >= 1`,
          "1024 下任务区展开且 Case 列表可见");
        await waitCaseFormSettled();
        await settle();
        const w = await evaluate(`__smoke.width(".taskpanel")`);
        if (!(w > 0)) throw new Error("1024px 任务区宽度为 0 或不可测量");
        if (w > 240.5) throw new Error(`1024px 任务区宽度 ${Math.round(w)}px > 240px(Case 列表仍按固定 272 挤占主区)`);
        return `#taskpanel 宽 ${Math.round(w)}px ≤ 240px`;
      });
    }
    if (vp.width === 390) {
      await check("7.390.mobile", "390px:任务区默认收起、外壳压缩,导航文字完整且热区 ≥ 44px", async () => {
        await gotoTab("dashboard");
        await waitFor(`document.querySelector("#app").classList.contains("task-collapsed") && !${shown("#taskpanel")}`,
          "390px 任务区默认收起(setViewport 触发的 matchMedia change 生效)");
        const st = await evaluate(`(() => {
          const title = document.querySelector("#page-title");
          const top = title ? title.getBoundingClientRect().top : null;
          const items = [...document.querySelectorAll(".nav-scroll .nav-item")];
          const txtWidths = items.map(it => {
            const t = it.querySelector(".nv-txt");
            return t ? t.offsetWidth : -1;
          });
          const heights = items.map(it => it.getBoundingClientRect().height);
          return { top, n: items.length, txtWidths, heights,
            zeroTxt: txtWidths.filter(w => w <= 0).length,
            short: heights.filter(h => h < 44).length, minH: Math.min(...heights) };
        })()`);
        if (st.top === null) throw new Error("找不到 #page-title");
        if (st.top > 340) throw new Error(`#page-title 顶部 ${Math.round(st.top)}px > 340px,首屏标题未上移`);
        if (!st.n) throw new Error(".nav-scroll .nav-item 数量为 0");
        if (st.zeroTxt) {
          throw new Error(`有 ${st.zeroTxt}/${st.n} 项 .nv-txt offsetWidth 为 0(文字被压没):${JSON.stringify(st.txtWidths)}`);
        }
        if (st.short) {
          throw new Error(`有 ${st.short}/${st.n} 项 .nav-item 高度 < 44px(最低 ${st.minH}):${JSON.stringify(st.heights)}`);
        }
        await click(".topbar-panetoggle", "顶栏任务区切换钮");
        await waitFor(shown("#taskpanel"), "点顶栏钮后任务区展开可见");
        await click(".topbar-panetoggle", "顶栏任务区切换钮");
        await waitFor(`!${shown("#taskpanel")}`, "再点一次任务区恢复隐藏");
        await gotoTab("settings");   // 复位:后续 390 截图落在收起 + 压缩后的新形态
        return `标题顶 y=${Math.round(st.top)}px ≤ 340;导航 ${st.n} 项文字完整,最低高 ${st.minH}px ≥ 44;任务区展开 → 收起往返成功`;
      });
      await check("7.390.touch", "390px:任务区展开后逐页签 goto+settle 扫描触控热区 ≥44px(含 .toast-act/.back-top/.row-sel-hit/输入),测完复位", async () => {
        await gotoTab("cases");
        if (await evaluate(`document.querySelector("#app").classList.contains("task-collapsed")`)) {
          await click(".topbar-panetoggle", "顶栏任务区切换钮");
        }
        await waitFor(`!document.querySelector("#app").classList.contains("task-collapsed") && ${shown("#taskpanel")}`, "390 任务区展开");
        await evaluate(`hideToast(); toast("触控扫描", false, { actionLabel: "撤销", duration: 8000 });`);
        await waitFor(`document.querySelector("#toast").classList.contains("show") && ${shown("#toast .toast-act")}`, "带动作按钮的 toast 可见");
        // ≤960 外壳纵向滚动在 window:.back-top 默认 opacity:0;window.scrollTo(0,600) 触发 .show 后量,再点它复顶
        await evaluate("window.scrollTo(0, 600);");
        await waitFor(`window.scrollY > 420 && document.querySelector("#back-top").classList.contains("show") && ${shown("#back-top")}`,
          "390 下 window 滚动 >420 后 .back-top.show 可见", 3000);
        const btScan = await evaluate(`(() => {
          const el = document.querySelector("#back-top"), r = el.getBoundingClientRect();
          const scan = __smoke.touchScan([".back-top"]);
          return { count: scan.count, violations: scan.violations, w: Math.round(r.width), h: Math.round(r.height), y: Math.round(window.scrollY) };
        })()`);
        if (btScan.count !== 1 || btScan.violations.length) throw new Error(`390 .back-top 触控热区异常:${JSON.stringify(btScan)}`);
        if (btScan.w < 43.5 || btScan.h < 43.5) throw new Error(`390 .back-top 尺寸 ${btScan.w}×${btScan.h} < 44×44`);
        await click("#back-top", "回到顶部按钮");
        await waitFor(`window.scrollY === 0 && !document.querySelector("#back-top").classList.contains("show")`,
          "点 #back-top 后 window 实际滚动量复位到 0", 3000);
        const seen = { ".back-top": btScan.count };
        const violations = [];
        const perTab = [];
        for (const tab of Object.keys(TABS)) {
          await gotoTab(tab);
          if (tab === "cases") await waitCaseFormSettled();
          await settle();
          const r = await evaluate(`__smoke.touchScan(${q(TOUCH_SELECTORS)})`);
          perTab.push({ tab, count: r.count });
          for (const [sel, n] of Object.entries(r.bySelector)) seen[sel] = (seen[sel] || 0) + n;
          violations.push(...r.violations);
        }
        if (violations.length) throw new Error(`390 触控热区不足 44px(${violations.length}):${JSON.stringify(violations.slice(0, 8))}`);
        for (const sel of [".btn", ".toast-act", ".back-top", ".row-sel-hit", "input:not([type=checkbox])", "select", ".chip2.click", ".nav-item"]) {
          if (!seen[sel]) throw new Error(`390 扫描未覆盖到可见 ${sel}:${JSON.stringify(seen)}`);
        }
        await evaluate(`(() => {
          hideToast();
          const sc = document.querySelector("#scroll-area"); if (sc) sc.scrollTop = 0;
          if (window.scrollTo) window.scrollTo(0, 0);
        })()`);
        await waitFor(hidden("#toast"), "触控扫描 toast 已隐藏");
        await gotoTab("cases");
        await click(".topbar-panetoggle", "顶栏任务区切换钮");
        await waitFor(`document.querySelector("#app").classList.contains("task-collapsed") && !${shown("#taskpanel")}`, "390 任务区复位收起");
        await gotoTab("settings");
        return `逐页签扫描 ${perTab.reduce((s, x) => s + x.count, 0)} 个可见交互元素(${perTab.map(x => `${x.tab}:${x.count}`).join(", ")})均 ≥44px(.row-sel-hit 44×44);window 滚动 ${btScan.y}px 显示 .back-top(${btScan.w}×${btScan.h})且点击复顶;覆盖 .toast-act/输入等`;
      });
    }
    for (const theme of THEMES) {
      if ((await evaluate("__smoke.theme()")) !== theme) {
        if (vp.width <= 640) {
          await click("#mobile-menu-btn", "顶栏手机菜单按钮");
          await waitFor(`document.querySelector("#app").classList.contains("mobile-menu-open")`, "手机菜单展开");
        }
        await click("#theme-toggle", "侧栏主题按钮");
        await waitFor(`__smoke.theme() === "${theme}"`, `主题变为 ${theme}`);
        if (vp.width <= 640) {
          await evaluate("toggleMobileMenu(false)");
          await waitFor(`!document.querySelector("#app").classList.contains("mobile-menu-open")`, "手机菜单收起");
        }
      }
      await check(`7.${vp.width}.${theme}.theme`, `${vp.width}px:${THEME_CN[theme]}主题生效`, async () => {
        // applyHeroTheme()(app-core.js)按 data-theme 给欢迎页/登录页同步 hero-light:用它确认主题真的应用了
        const st = await evaluate(`({ theme: __smoke.theme(), heroLight: document.querySelector("#view-login").classList.contains("hero-light") })`);
        expectEq(st.theme, theme, "data-theme");
        expectEq(st.heroLight, theme === "light", "登录页的 hero-light 标记");
        return `data-theme=${theme}`;
      });
      for (const [tab, spec] of Object.entries(TABS)) {
        await check(`7.${vp.width}.${theme}.${tab}`, `${vp.width}px · ${THEME_CN[theme]} · ${spec.title}:导航可用且无横向溢出`, async () => {
          await gotoTab(tab);
          if (tab === "cases") await waitCaseFormSettled();
          await settle();
          const o = await evaluate("__smoke.overflow()");
          if (o.scrollWidth > o.clientWidth + 1) {
            throw new Error(`出现横向溢出:document.documentElement.scrollWidth ${o.scrollWidth} > 视口 ${o.clientWidth} + 1;越界元素:${await evaluate("__smoke.overflowOffenders()")}`);
          }
          const c = await tabConclusion(tab, `7.${vp.width}.${theme}.${tab} ${spec.title}`, ONE_REPORT_EXPECT[tab]);
          return `点侧栏切到「${spec.title}」成功;scrollWidth ${o.scrollWidth} ≤ 视口 ${o.clientWidth} + 1;结论「${c.main.slice(0, 34)}…」+ 唯一主操作首屏内`;
        });
        await check(`7.${vp.width}.${theme}.${tab}.shot`, `${vp.width}px · ${THEME_CN[theme]} · ${spec.title}:截图`, async () => {
          await settle();
          return `已存 ${await screenshot(tab)}`;
        });
        if (vp.width === 1440 && theme === "dark" && tab === "cases") {
          await check("7.1440.dark.cases.sem", "1440px · 暗色 · Case 页:状态胶囊不再近白,占位取 --t4", async () => {
            const st = await evaluate(`(() => {
              const parse = s => {
                const ns = (s.match(/[0-9.]+/g) || []).map(Number);
                return ns.length >= 3 ? [ns[0], ns[1], ns[2], ns.length > 3 ? ns[3] : 1] : null;
              };
              const panel = document.querySelector("#taskpanel");
              const panelBg = panel ? getComputedStyle(panel).backgroundColor : null;
              const base = panelBg ? parse(panelBg) : null;
              if (!base) return { error: ".taskpanel 计算背景色无法解析:" + panelBg };
              const pills = [...document.querySelectorAll(".lv")].filter(el => __smoke.shown(el));
              if (!pills.length) return { error: "Case 页没有可见的 .lv 状态胶囊" };
              const bright = [], sample = [];
              for (const el of pills) {
                const raw = getComputedStyle(el).backgroundColor;
                const rgba = parse(raw);
                if (!rgba) return { error: ".lv 背景色无法解析:" + raw };
                const [r, g, b, a] = rgba;
                const rgb = [r * a + base[0] * (1 - a), g * a + base[1] * (1 - a), b * a + base[2] * (1 - a)];
                const item = { text: el.textContent.trim(), raw, rgb: rgb.map(Math.round) };
                if (sample.length < 3) sample.push(item);
                if (rgb.some(c => c >= 90)) bright.push(item);
              }
              const probe = document.createElement("span");
              probe.style.color = "var(--t4)";
              document.body.appendChild(probe);
              const t4Raw = getComputedStyle(probe).color;
              probe.remove();
              const title = document.querySelector("#c-title");
              if (!title) return { error: "Case 页缺少 #c-title" };
              const phRaw = getComputedStyle(title, "::placeholder").color;
              const t4 = parse(t4Raw), ph = parse(phRaw);
              return { n: pills.length, base: panelBg, bright, sample, t4Raw, phRaw,
                t4: t4 && t4.slice(0, 3), ph: ph && ph.slice(0, 3) };
            })()`);
            if (st.error) throw new Error(st.error);
            if (st.n < 1) throw new Error("Case 页 .lv 状态胶囊数量为 0");
            if (st.bright.length) {
              throw new Error(`${st.bright.length}/${st.n} 枚 .lv 合成到 .taskpanel 底色 ${st.base} 后仍偏亮(通道 ≥ 90):`
                + JSON.stringify(st.bright.slice(0, 3)));
            }
            if (!st.t4 || !st.ph) throw new Error(`无法解析颜色:--t4=${st.t4Raw},::placeholder=${st.phRaw}`);
            if (JSON.stringify(st.ph) !== JSON.stringify(st.t4)) {
              throw new Error(`#c-title 的 ::placeholder 颜色 ${st.phRaw} ≠ --t4 解析后的 rgb(${st.t4.join(", ")})`);
            }
            return `${st.n} 枚 .lv 合成到 ${st.base} 后各通道 < 90(如 ${st.sample.map(x => `${x.text}=${x.raw}`).join(", ")});`
              + `::placeholder ${st.phRaw} = --t4`;
          });
        }
      }
    }
    await check(`7.${vp.width}.loop`, `${vp.width}px:四站闭环单灯四态、aria-label、宽四列/窄纵向闭环几何与方向标记`, async () => {
      await gotoTab("dashboard");
      await waitFor(`${shown("#tab-dashboard .loop .station")} && __smoke.count("#tab-dashboard .loop .station") === 4`, "闭环四站可见");
      await settle();
      const info = await evaluate("__smoke.loopInfo()");
      if (info.error) throw new Error(info.error);
      if (info.count !== 4) throw new Error(`闭环应有 4 站,实际 ${info.count}`);
      if (info.flowDots !== 3) throw new Error(`运行态应有 3 个车流点,实际 ${info.flowDots}`);
      if (info.ringBeforeStyle !== "dashed") throw new Error(`闭环外圈应为虚线车道,实际 border-style=${info.ringBeforeStyle}`);
      if (!info.loopback.shown || !info.loopback.text) throw new Error(`回流回路不可见或缺文案:${JSON.stringify(info.loopback)}`);
      for (const [i, st] of info.stations.entries()) {
        if (st.lightsCount !== 1 || st.lampCount !== 1) {
          throw new Error(`第 ${i + 1} 站应有且仅有一盏灯,实际灯头 ${st.lightsCount} / 灯 ${st.lampCount}`);
        }
        const tone = st.lampClass.split(/\s+/).find(c => ["g", "a", "r", "off"].includes(c));
        if (!tone) throw new Error(`第 ${i + 1} 站灯色不在四态 g/a/r/off:${JSON.stringify(st.lampClass)}`);
        if (!st.ariaLabel || !/^.+ · (已完成|需复核|进行中|未开始)$/.test(st.ariaLabel) || !st.ariaLabel.startsWith(st.title)) {
          throw new Error(`第 ${i + 1} 站 aria-label 异常:${JSON.stringify(st.ariaLabel)}(站名 ${JSON.stringify(st.title)})`);
        }
        if (st.isCurrent !== (st.ariaCurrent === "step")) {
          throw new Error(`第 ${i + 1} 站 is-current(${st.isCurrent}) 与 aria-current(${st.ariaCurrent}) 不一致`);
        }
        if (st.rect.w <= 0 || st.rect.h <= 0) throw new Error(`第 ${i + 1} 站几何尺寸为 0:${JSON.stringify(st.rect)}`);
      }
      const currents = info.stations.filter(s => s.ariaCurrent === "step");
      if (currents.length > 1) throw new Error(`aria-current 只应在当前站(至多 1 个),实际 ${currents.length}`);
      if (info.stations[0].tag !== "BUTTON" || info.stations[1].tag !== "BUTTON") {
        throw new Error("前两站应为原生 button(可 Tab/Enter)");
      }
      if (info.stations[2].role !== "group" || info.stations[3].role !== "group") {
        throw new Error("后两站应为 role=group");
      }
      const wide = vp.width === 1440;
      if (wide) {
        if (info.tracks !== 4) throw new Error(`1440 闭环应四列,实际 tracks=${info.tracks} cols=${JSON.stringify(info.cols)}`);
        const tops = info.stations.map(s => s.rect.top);
        if (Math.max(...tops) - Math.min(...tops) > 2) throw new Error(`1440 四站未在同一行:${JSON.stringify(tops)}`);
        const lefts = info.stations.map(s => s.rect.left);
        for (let i = 1; i < 4; i++) if (!(lefts[i] > lefts[i - 1])) throw new Error(`1440 四站未自左向右排列:${JSON.stringify(lefts)}`);
        for (let i = 0; i < 3; i++) {
          if (!String(info.stations[i].after).includes("→")) {
            throw new Error(`宽闭环第 ${i + 1} 站缺 → 方向标记:${info.stations[i].after}`);
          }
        }
      } else {
        if (info.tracks !== 1) throw new Error(`${vp.width} 闭环应纵向单列,实际 tracks=${info.tracks} cols=${JSON.stringify(info.cols)}`);
        const tops = info.stations.map(s => s.rect.top);
        for (let i = 1; i < 4; i++) if (!(tops[i] > tops[i - 1])) throw new Error(`${vp.width} 四站未纵向排列:${JSON.stringify(tops)}`);
        for (let i = 0; i < 3; i++) {
          if (!String(info.stations[i].after).includes("↓")) {
            throw new Error(`${vp.width} 窄闭环第 ${i + 1} 站缺 ↓ 方向标记:${info.stations[i].after}`);
          }
        }
      }
      return `四站单灯(${info.stations.map(s => s.lampClass.replace(/^lamp\s*/, "")).join("/")}),aria-label "${info.stations[0].ariaLabel}" 等一致;${wide ? "四列 + →" : "纵向单列 + ↓"} 闭合环路与回流可见`;
    });
    if (vp.width === 1440) {
      await check("7.1440.backtop", "1440px:#scroll-area 滚动 >420 显示 .back-top,点击后内部滚动量复位到 0", async () => {
        await gotoTab("dashboard");
        await waitFor(`__smoke.count("#tab-dashboard .kpis .kpi") >= 4`, "看板渲染完成");
        await settle();
        const st = await evaluate(`(() => {
          const sc = document.querySelector("#scroll-area");
          sc.scrollTop = 600;
          return { scrollTop: Math.round(sc.scrollTop) };
        })()`);
        if (st.scrollTop <= 420) throw new Error(`1440 看板可滚动量不足 420px:${JSON.stringify(st)}`);
        await waitFor(`document.querySelector("#back-top").classList.contains("show") && ${shown("#back-top")}`, "1440 .back-top 可见", 2000);
        await click("#back-top", "回到顶部按钮");
        await waitFor(`(() => {
          const sc = document.querySelector("#scroll-area"), bt = document.querySelector("#back-top");
          return sc.scrollTop === 0 && !bt.classList.contains("show");
        })()`, "1440 点 #back-top 后 #scroll-area 复位到 0 并隐藏按钮", 3000);
        return `#scroll-area 滚动 ${st.scrollTop}px → .back-top.show;点击后 scrollTop=0 且按钮隐藏`;
      });
    }
  }
}

async function journeyInteractions() {
  /* 交互态截图表:AI 面板展开、改密弹窗、命令面板、hover/active/focus-visible、
     任务区折叠/展开、toast 撤销、骨架屏 300ms 延迟与空/错/离线态 */
  await setViewport(VIEWPORTS[0]);
  await evaluate('applyTheme("light")');
  await waitFor(`__smoke.theme() === "light"`, "交互态截图前回到亮色主题");
  await gotoTab("dashboard");
  await waitFor(`${shown("#tab-dashboard .kpis .kpi")}`, "看板渲染完成");

  const aiShots = [[1440, "light"], [1440, "dark"], [1024, "light"], [390, "light"]];
  for (const [width, theme] of aiShots) {
    await check(`10.ai-open.${width}.${theme}`, `${width}px · ${THEME_CN[theme]} · AI 面板展开截图`, async () => {
      const vp = VIEWPORTS.find(v => v.width === width);
      await setViewport(vp);
      await evaluate(`applyTheme(${q(theme)})`);
      await gotoTab("dashboard");
      await evaluate("setAiOpen(true)");
      await waitFor(AI_OPEN, "AI 面板展开");
      await settle();
      const file = await screenshot("interaction-ai-open");
      await evaluate("setAiOpen(false)");
      await waitFor(AI_CLOSED, "AI 面板收起");
      return `已存 ${file}`;
    });
  }
  await setViewport(VIEWPORTS[0]);
  await evaluate('applyTheme("light")');
  await waitFor(`__smoke.theme() === "light"`, "交互态截图还原 1440 亮色");
  await gotoTab("dashboard");

  await check("10.password-modal", "改密弹窗截图", async () => {
    await evaluate("openPasswordModal()");
    await waitFor(`${shown("#modal-mask")}`, "改密弹窗可见");
    await settle();
    const file = await screenshot("interaction-password-modal");
    await evaluate("closeModal()");
    await waitFor(`${hidden("#modal-mask")}`, "改密弹窗关闭", 4000);
    return `已存 ${file}`;
  });

  await check("10.cmdk", "命令面板截图", async () => {
    await evaluate("openCmdk()");
    await waitFor(`${shown("#cmdk-mask")} && ${shown("#cmdk-input")}`, "命令面板可见");
    await settle();
    const file = await screenshot("interaction-cmdk");
    await evaluate("closeCmdk()");
    await waitFor(`${hidden("#cmdk-mask")}`, "命令面板关闭", 4000);
    return `已存 ${file}`;
  });

  await check("10.cmdk.keys", "命令面板键盘可达:ARIA 属性随输入/方向键更新,Enter 执行选中项", async () => {
    await waitFor(`document.querySelector("#cmdk-mask").classList.contains("hidden") && !document.querySelector("#cmdk-mask").classList.contains("closing")`,
      "上一轮命令面板退场动画完全结束", 2000);
    await click(".topbar-cmdk", "顶栏「搜索 / 命令」按钮");
    await waitFor(`${shown("#cmdk-mask")} && ${shown("#cmdk-input")} && document.activeElement && document.activeElement.id === "cmdk-input"`,
      "命令面板打开且输入框聚焦", 8000);
    const init = await evaluate(`(() => {
      const input = document.querySelector("#cmdk-input"), list = document.querySelector("#cmdk-list");
      const first = document.querySelector("#cmdk-list .cmdk-item");
      return { role: input.getAttribute("role"), controls: input.getAttribute("aria-controls"),
        expanded: input.getAttribute("aria-expanded"), active: input.getAttribute("aria-activedescendant"),
        listRole: list.getAttribute("role"), n: document.querySelectorAll("#cmdk-list .cmdk-item").length,
        firstId: first && first.id, firstRole: first && first.getAttribute("role"),
        firstSel: first && first.getAttribute("aria-selected") };
    })()`);
    expectEq(init.role, "combobox", "cmdk 输入框 role");
    expectEq(init.controls, "cmdk-list", "cmdk aria-controls");
    expectEq(init.expanded, "true", "cmdk aria-expanded");
    expectEq(init.listRole, "listbox", "cmdk 列表 role");
    if (!(init.n > 0)) throw new Error("命令面板选项为空");
    expectEq(init.active, "cmdk-opt-0", "初始 aria-activedescendant");
    expectEq(init.firstId, "cmdk-opt-0", "首项 id");
    expectEq(init.firstRole, "option", "首项 role");
    expectEq(init.firstSel, "true", "首项 aria-selected");
    await keyTap("ArrowDown", "ArrowDown", 40);
    await waitFor(`document.querySelector("#cmdk-input").getAttribute("aria-activedescendant") === "cmdk-opt-1"`,
      "方向键后 aria-activedescendant 更新到第二项", 4000);
    const moved = await evaluate(`(() => {
      const items = [...document.querySelectorAll("#cmdk-list .cmdk-item")];
      return { sel: items.slice(0, 2).map(el => el.getAttribute("aria-selected")), secondId: items[1] && items[1].id };
    })()`);
    expectEq(moved.secondId, "cmdk-opt-1", "第二项 id");
    expectEq(moved.sel, ["false", "true"], "方向键后前两项 aria-selected");
    await page.send("Input.insertText", { text: "设置" });
    await waitFor(`document.querySelector("#cmdk-input").value === "设置" && __smoke.count("#cmdk-list .cmdk-item") >= 1`,
      "输入过滤后命令项更新", 4000);
    const filtered = await evaluate(`(() => {
      const input = document.querySelector("#cmdk-input");
      const items = [...document.querySelectorAll("#cmdk-list .cmdk-item")];
      return { active: input.getAttribute("aria-activedescendant"), expanded: input.getAttribute("aria-expanded"),
        firstId: items[0] && items[0].id, firstSel: items[0] && items[0].getAttribute("aria-selected"),
        text: items[0] ? items[0].textContent.trim() : "" };
    })()`);
    if (!/设置/.test(filtered.text)) throw new Error(`过滤后首项不是设置页:${JSON.stringify(filtered.text)}`);
    expectEq(filtered.active, "cmdk-opt-0", "过滤后 aria-activedescendant 重置");
    expectEq(filtered.expanded, "true", "过滤后 aria-expanded");
    expectEq(filtered.firstId, "cmdk-opt-0", "过滤后首项 id");
    expectEq(filtered.firstSel, "true", "过滤后首项 aria-selected");
    await keyTap("Enter", "Enter", 13, "\r");
    await waitFor(`${activeTab("settings")} && document.querySelector("#cmdk-mask").classList.contains("hidden") && document.querySelector("#cmdk-input").getAttribute("aria-expanded") === "false"`,
      "Enter 执行设置页并关闭命令面板", 6000);
    const closed = await evaluate(`({ active: document.querySelector("#cmdk-input").getAttribute("aria-activedescendant") })`);
    if (closed.active) throw new Error(`命令面板关闭后 aria-activedescendant 未清除:${closed.active}`);
    return `combobox/listbox/option ARIA 初始与 ↑↓/过滤更新正确;Enter 执行「设置」并关闭(aria-expanded=false)`;
  });

  await check("10.btn-states", "按钮 hover / active / focus-visible 截图", async () => {
    await gotoTab("analyze");
    await waitFor(`${shown("#tab-analyze .btn")}`, "分析按钮可见");
    const rect = await evaluate(`(() => {
      const el = document.querySelector("#tab-analyze .btn");
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
    await settle();
    const hoverFile = await screenshot("interaction-btn-hover");
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
    await settle();
    const activeFile = await screenshot("interaction-btn-active");
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
    let focusFile = "focus-visible:未捕获";
    try {
      const { root } = await page.send("DOM.getDocument", { depth: 0 });
      const { nodeId } = await page.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#tab-analyze .btn" });
      await page.send("CSS.enable");
      await page.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["focus-visible"] });
      await settle();
      focusFile = await screenshot("interaction-focus-visible");
      await page.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] });
    } catch (e) {
      await evaluate('document.querySelector("#tab-analyze .btn").focus()');
      await settle();
      focusFile = await screenshot("interaction-focus-visible");
    }
    return `已存 ${hoverFile} / ${activeFile} / ${focusFile}`;
  });

  await check("10.taskpanel", "任务区折叠 / 展开截图", async () => {
    await gotoTab("dashboard");
    await waitFor(`${shown("#tab-dashboard .kpis .kpi")}`, "看板渲染完成");
    await evaluate("setTaskCollapsed(true)");
    await waitFor(`document.querySelector("#app").classList.contains("task-collapsed") && !${shown("#taskpanel")}`,
      "任务区折叠");
    await settle();
    const collapsedFile = await screenshot("interaction-task-collapsed");
    await evaluate("setTaskCollapsed(false)");
    await waitFor(`!document.querySelector("#app").classList.contains("task-collapsed")`, "任务区展开");
    await settle();
    const expandedFile = await screenshot("interaction-task-expanded");
    return `已存 ${collapsedFile} / ${expandedFile}`;
  });

  await check("10.toast-undo", "toast 撤销态截图(8s 撤销按钮)及隐藏后 .toast-act 不可聚焦", async () => {
    await evaluate(`hideToast(); toast("已沉淀 rc-0001 并加入评测集", false, { actionLabel: "撤销", duration: 8000 })`);
    await waitFor(`document.querySelector("#toast").classList.contains("show") && ${shown("#toast")} && ${shown("#toast .toast-act")}`,
      "带撤销按钮的 toast 可见");
    await evaluate("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const t = await evaluate("__smoke.toastCheck()");
    if (t.role !== "status" || t.ariaLive !== "polite") {
      throw new Error(`toast 缺读屏播报属性:role=${JSON.stringify(t.role)},aria-live=${JSON.stringify(t.ariaLive)}`);
    }
    if (t.backdropFilter && t.backdropFilter !== "none") throw new Error(`toast 仍有 backdrop-filter:${t.backdropFilter}`);
    if (t.actionCount !== 1 || t.actionText !== "撤销") throw new Error(`toast 动作按钮异常:${JSON.stringify(t.actionText)}`);
    if (t.overlaps.length) throw new Error(`toast 遮挡可见表单控件:${t.overlaps.join(", ")}`);
    await settle();
    const file = await screenshot("interaction-toast-undo");
    await evaluate("hideToast()");
    await waitFor(`${hidden("#toast")} && document.querySelector("#toast").hidden === true`, "hideToast 后 toast 隐藏");
    const after = await evaluate(`(() => {
      const box = document.querySelector("#toast");
      const act = box.querySelector(".toast-act");
      let focusable = 0;
      if (act) { act.focus(); if (document.activeElement === act) focusable = 1; }
      return { act: !!act, focusable, inert: !!box.inert, hidden: !!box.hidden,
        activeInToast: !!document.activeElement && box.contains(document.activeElement) };
    })()`);
    if (!after.hidden || !after.inert) throw new Error(`toast 隐藏后应为 hidden+inert:${JSON.stringify(after)}`);
    if (after.focusable || after.activeInToast) throw new Error(`toast 隐藏后 .toast-act 仍可聚焦:${JSON.stringify(after)}`);
    return `已存 ${file};隐藏后 .toast-act 不在 DOM/不可聚焦(#toast hidden+inert)`;
  });

  await check("10.skeleton", "骨架屏 300ms 延迟态截图", async () => {
    await gotoTab("dashboard");
    await waitFor(`${shown("#tab-dashboard .kpis .kpi")}`, "看板渲染完成");
    await evaluate(`(() => {
      window.__origFetch = window.fetch;
      window.fetch = (...args) => new Promise(res => setTimeout(() => res(window.__origFetch(...args)), 900));
      void renderDashboard();
    })()`);
    await waitFor(`__smoke.count("#tab-dashboard .skeleton") >= 1 && ${shown("#tab-dashboard .skeleton")}`,
      "骨架屏在请求延迟期间可见");
    const file = await screenshot("interaction-skeleton");
    await waitFor(`__smoke.count("#tab-dashboard .kpis .kpi") >= 4`, "延迟请求完成后看板渲染", 8000);
    await evaluate("window.fetch = window.__origFetch; delete window.__origFetch;");
    return `已存 ${file}`;
  });

  await check("10.empty-error-offline", "空 / 错 / 离线态截图", async () => {
    await gotoTab("settings");
    await waitFor(`${shown("#tab-settings .card h3")}`, "设置页渲染完成");
    const saved = await evaluate(`document.querySelector("#tab-settings").innerHTML`);
    const files = [];
    await evaluate(`document.querySelector("#tab-settings").innerHTML =
      '<div class="card">' + emptyBox("activity", "暂无评测报告", "先运行一次评测生成基线报告") + '</div>'`);
    await settle(); files.push(await screenshot("interaction-empty-state"));
    await evaluate(`document.querySelector("#tab-settings").innerHTML =
      '<div class="card"><div class="hint warn">' + icon("alert", 15) + '<span>加载失败:无法连接服务器,请确认服务已启动</span></div></div>'`);
    await settle(); files.push(await screenshot("interaction-error-state"));
    await evaluate(`document.querySelector("#tab-settings").innerHTML =
      '<div class="card"><div class="hint warn">' + icon("alert", 15) + '<span>服务离线:展示的是离线缓存数据,恢复连接后自动刷新</span></div></div>'`);
    await settle(); files.push(await screenshot("interaction-offline-state"));
    await evaluate(`document.querySelector("#tab-settings").innerHTML = ${q(saved)}`);
    return `已存 ${files.join(" / ")}`;
  });
}

async function journey8() {
  await setViewport(VIEWPORTS[0]);
  await gotoTab("dashboard");
  let normal = [];
  await check("8.1", "常态下抽样元素带过渡动画(样本有效)", async () => {
    normal = await evaluate(`__smoke.transitions(${q(TRANSITION_SELECTORS)})`);
    const valid = normal.filter(s => s.max > 0);
    if (valid.length < 3) throw new Error(`只有 ${valid.length} 个抽样元素在常态下有过渡,样本不足:${JSON.stringify(normal)}`);
    return `${valid.length} 个抽样元素有过渡:${valid.map(s => `${s.sel}=${s.raw}`).join(",")}`;
  });
  await check("8.2", "模拟 prefers-reduced-motion: reduce 后媒体查询生效", async () => {
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await waitFor(`matchMedia("(prefers-reduced-motion: reduce)").matches`, "matchMedia 命中 reduce");
    return "matchMedia('(prefers-reduced-motion: reduce)').matches === true";
  });
  await check("8.3", "reduce 后抽样元素的 transition-duration 降到 0s 量级", async () => {
    const reduced = await evaluate(`__smoke.transitions(${q(TRANSITION_SELECTORS)})`);
    const before = Object.fromEntries(normal.map(s => [s.sel, s.raw]));
    const bad = reduced.filter(s => s.max > 0.0005);
    if (bad.length) throw new Error(`${bad.length} 个抽样元素的过渡时长没有归零:${JSON.stringify(bad)}`);
    return `${reduced.length} 个抽样元素全部为 ${[...new Set(reduced.map(s => s.raw))].join("/")}(常态下如 ${Object.entries(before).filter(([, v]) => v !== "0s").slice(0, 3).map(([k, v]) => `${k}=${v}`).join(", ")})`;
  });
  await check("8.4", "reduce 下退出登录:登录页可见且同步聚焦用户名输入框", async () => {
    await click('#user-row .linklike[title="退出登录"]', "侧栏「退出登录」");
    await waitFor(`${shown("#view-login")} && ${hidden("#app")}`, "登录页可见、应用壳隐藏");
    loggedIn = false;
    const active = await evaluate("document.activeElement && document.activeElement.id");
    expectEq(active, "login-user", "退出后自动聚焦的输入框");
    return "登录页可见,#login-user 同步获得焦点";
  });
  await page.send("Emulation.setEmulatedMedia", { features: [] });   // 还原模拟
}

async function finalChecks() {
  await check("9.1", "全程无控制台错误", async () => {
    expectNoProblems("console", { console: 0, exception: 0, request: 0 }, "整次运行");
    return "控制台错误 0 条";
  });
  await check("9.2", "全程无未捕获异常", async () => {
    expectNoProblems("exception", { console: 0, exception: 0, request: 0 }, "整次运行");
    return "未捕获异常 0 条";
  });
  await check("9.3", "全程无失败的同源请求", async () => {
    expectNoProblems("request", { console: 0, exception: 0, request: 0 }, "整次运行");
    return `失败的同源请求 0 条;请求总数 ${requests.size}`;
  });
}

// ══════════════════ 清理与收尾 ══════════════════
function exited(proc, ms) {
  if (!proc || proc.spawnError || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => { proc.off("exit", onExit); resolve(false); }, ms);
    const onExit = () => { clearTimeout(timer); resolve(true); };
    proc.once("exit", onExit);
  });
}

function killTree(proc) {   // 兜底:浏览器正常关闭超时才用;taskkill /T 连子进程一起结束
  if (!proc?.pid || proc.exitCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  else proc.kill("SIGKILL");
}

async function removeTempDir() {
  for (let i = 0; i < 20 && tmpRoot && fs.existsSync(tmpRoot); i++) {   // 浏览器退出后可能还握着文件片刻:带重试
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }); } catch { /* 下一轮再试 */ }
    if (fs.existsSync(tmpRoot)) await sleep(250);
  }
  return !tmpRoot || !fs.existsSync(tmpRoot);
}

async function cleanup() {
  if (!cleanupPromise) cleanupPromise = (async () => {
    const info = { serverExited: true, browserExited: true, tempRemoved: true, tempDir: tmpRoot };
    if (cdp) await Promise.race([cdp.send("Browser.close").catch(() => {}), sleep(3000)]);
    if (!(await exited(browser, 5000))) { info.browserExited = false; killTree(browser); info.browserExited = await exited(browser, 5000); }
    if (server && !(await exited(server, 1500))) server.kill();
    if (!(await exited(server, 5000))) { info.serverExited = false; killTree(server); info.serverExited = await exited(server, 5000); }
    cdp?.close();
    info.tempRemoved = await removeTempDir();
    return info;
  })();
  return cleanupPromise;
}

/** 同步版:进程被 Ctrl+C / 未捕获异常打断时用,保证退出前一样关进程、删目录 */
function cleanupSync() {
  for (const proc of [browser, server]) { try { proc?.kill(); } catch { /* 已退出 */ } }
  try { if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* 留给用户手删 */ }
}

function summaryPayload(cleanupInfo) {
  return {
    tool: "scripts/browser_smoke.mjs",
    startedAt: new Date(T0).toISOString(),
    durationSeconds: Number(elapsed()),
    environment: {
      node: process.version,
      browser: browserVersion,
      server: "python -X utf8 -m uvicorn webapp.app:app --host 127.0.0.1 --port <空闲端口>",
      note: "视口用 Emulation.setDeviceMetricsOverride 模拟(mobile=false,缩放 1,隐藏滚动条),截图均为视口内画面",
      framesPerSecond: frameProbe ? fps(frameProbe) : null,
      viewTransitionSelfCheckMs: vtProbe ? vtProbe.ms : null,
    },
    bootMs: bootMs === null ? null : Math.round(bootMs),
    totals: {
      checks: checks.length,
      failed: checks.filter(c => c.status === "fail").length,
      knownFailures: checks.filter(c => c.status === "known").length,
      consoleErrors: problems.console.length,
      screenshots: shots.length,
    },
    expectedResponses: tally(problems.expected),
    requestTally: Object.fromEntries(countBy([...requests.values()].filter(r => r.done && r.url.startsWith(origin))
      .map(r => `${r.method} ${pathname(r.url)} → ${r.failure ?? r.status}`))),
    consoleErrors: problems.console,
    uncaughtExceptions: problems.exception,
    failedRequests: problems.request,
    screenshots: shots,
    checks,
    cleanup: cleanupInfo ?? { note: "清理未完成" },
  };
}

// 只执行一次:看门狗与主流程可能先后走到这里,双方等同一个结果,谁都不会在输出刷完之前退出
function finish() {
  return finishPromise ??= (async () => {
    clearTimeout(watchdog);   // 已进入收尾:看门狗不必再触发
    // 清理检查记在这里而不是记在 main() 的 finally 里:正常收尾与看门狗中止走同一份代码,只记一次
    await check("9.4", "清理:服务与浏览器已退出,临时目录已删除", async () => {
      const c = lastCleanup;
      if (!c.serverExited || !c.browserExited) throw new Error(`进程未退出:${JSON.stringify(c)}`);
      if (!c.tempRemoved) throw new Error(`临时目录没能删除,请手动清理:${c.tempDir}`);
      return c.tempDir ? `${c.tempDir} 已删除` : "本次运行没走到建临时目录那一步,没有进程要关、没有目录要删";
    }, { always: true });
    const summaryPath = path.join(outDir, "summary.json");
    try { fs.writeFileSync(summaryPath, JSON.stringify(summaryPayload(lastCleanup), null, 2)); }
    catch (e) {   // 写不出不抛:如实记一条失败,末行约定照旧
      checks.push({ id: "9.5", title: "summary.json 已写出", status: "fail", ms: 0, detail: e instanceof Error ? e.message : String(e) });
    }
    const failed = checks.filter(c => c.status === "fail");
    const known = checks.filter(c => c.status === "known");
    await out(`\n== 汇总 ==\n检查 ${checks.length} 项:通过 ${checks.filter(c => c.status === "pass").length},失败 ${failed.length}`
      + (known.length ? `,已知产品缺陷 ${known.length}` : "") + `;截图 ${shots.length} 张;耗时 ${elapsed()}s\n`);
    if (failed.length) await out(`失败项:\n${failed.map(c => `  - ${c.id} ${c.title}:${c.detail.split("\n")[0]}`).join("\n")}\n`);
    if (known.length) await out(`已知产品缺陷(不计入退出码):\n${known.map(c => `  - ${c.id} ${c.title}\n      ${c.knownReason}`).join("\n")}\n`);
    await out(failed.some(c => c.id === "9.5") ? `summary.json 没能写出:${summaryPath}\n` : `summary.json → ${summaryPath}\n`);
    await out(`SMOKE_JSON ${JSON.stringify({
      checks: checks.length, failed: failed.length,
      bootMs: bootMs === null ? null : Math.round(bootMs),
      consoleErrors: problems.console.length, screenshots: shots.length,
    })}\n`, true);
    return failed.length === 0 ? 0 : 1;
  })();
}

// ══════════════════ 主流程 ══════════════════
let outDir = "", lastCleanup = null, watchdog = null;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out" && argv[i + 1]) args.out = argv[++i];
    else if (argv[i].startsWith("--out=")) args.out = argv[i].slice("--out=".length);
    else if (argv[i] === "--help" || argv[i] === "-h") args.help = true;
    else throw new UsageError(`无法识别的参数:${argv[i]}`);
  }
  if (!args.help && !args.out) throw new UsageError("缺少 --out <截图输出目录>");
  return args;
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); }
  catch (e) { process.stderr.write(`${e.message}\n\n${USAGE}`); return 2; }
  if (args.help) { process.stdout.write(USAGE); return 0; }
  if (typeof WebSocket !== "function") throw new Error(`本机 ${process.version} 没有全局 WebSocket:本工具零依赖,需要 Node 22 或更新版本`);
  outDir = path.resolve(args.out);
  fs.mkdirSync(outDir, { recursive: true });

  watchdog = setTimeout(async () => {   // 硬上限:到点强制收尾,保证整次运行不越过时间预算
    await check("9.9", `整次运行在 ${RUN_BUDGET_MS / 1000} 秒内结束`, async () => {
      throw new Error(`已运行 ${elapsed()}s 仍未结束,强制中止;后面的旅程没有跑到 —— 多半是前面有失败、后面的每一步都等满了超时,修掉已报出的失败后重跑`);
    }, { always: true });
    timedOut = true;   // 此刻主流程多半还在途:在途的检查从此不再记录也不再打印,然后统一清理
    lastCleanup = await cleanup();
    process.exit(await finish());
  }, RUN_BUDGET_MS);

  try {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "harness-smoke-"));
    await out(`浏览器回归冒烟 · Transportation Harness\nNode ${process.version};临时目录 ${tmpRoot}(退出前删除)\n`);
    await journey("0", "环境", setup);
    if (ready && !envBroken) {
      await journey("1", "未登录打开首页", journey1);
      await journey("2", "登录并进入看板", journey2);
      await journey("3", "逐个切换侧栏视图", journey3);
      await journey("4", "侧栏 / 主题 / AI 面板 / 弹窗 / toast", journey4);
      await journey("5", "发起一次评测运行", journey5);
      await journey("6", "沉淀一条 case", journey6);
      await journey("7", "响应式:三档宽度 × 亮暗主题", journey7);
      await journey("10", "交互态截图:AI/弹窗/命令面板/按钮态/任务区/toast/骨架/空错离线", journeyInteractions);
      await journey("8", "reduced-motion", journey8);
      await journey("9", "全程汇总", finalChecks);
    }
  } finally {   // 无论成败,退出前都关进程、删目录;是否清干净由 finish() 里的 9.4 如实记录
    lastCleanup = await cleanup();
  }
  return finish();
}

process.on("SIGINT", () => { cleanupSync(); process.exit(130); });
process.on("SIGTERM", () => { cleanupSync(); process.exit(143); });
process.on("uncaughtException", e => { cleanupSync(); process.stderr.write(`工具自身异常:${e.stack ?? e}\n`); process.exit(1); });

main().then(code => process.exit(code), async e => {
  // 工具自身出了错(不是被检查的产品出了错):如实记成一条失败再收尾,保证退出码不为 0
  process.stderr.write(`冒烟工具出错:${e?.stack ?? e}\n`);
  lastCleanup = await cleanup().catch(() => null);
  await check("9.8", "工具自身运行无异常", async () => { throw e; }, { always: true });
  process.exit(await finish());
});
