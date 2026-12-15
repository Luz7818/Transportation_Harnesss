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
  /* 登录页补齐全主题 × 三档宽度截图:dark / 1024 / 390 均纳入验收 */
  for (const vp of VIEWPORTS) {
    await setViewport(vp);
    for (const theme of THEMES) {
      await check(`1.9.${vp.width}.${theme}`, `${vp.width}px · ${THEME_CN[theme]} · 登录页截图`, async () => {
        await evaluate(`applyTheme(${q(theme)})`);
        await waitFor(`__smoke.theme() === ${q(theme)}`, `主题变为 ${theme}`);
        await waitFor(`${shown("#view-login")} && ${shown("#view-login .login-card")}`, "登录卡可见");
        await settle();
        return `已存 ${await screenshot("login")}`;
      });
    }
  }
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
      return `${spec.content} 可见,顶栏标题「${spec.title}」`;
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
    await gotoTab("settings");   // 复位:3.13/3.14 离开前页签仍是设置
    return "空态按钮 → 评测看板 KPI 可见;已复位到设置";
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
    const text = await evaluate("__smoke.text(\"#toast\")");
    if (!/^已沿用参考判定/.test(text ?? "")) throw new Error(`toast 文案与触发操作不符:${JSON.stringify(text)}`);
    return `#toast 带 show 且可见:「${text}」`;
  });
  await check("4.11", "toast 到时自动消失", async () => {
    await waitFor(hidden("#toast"), "toast 消失", 8000);
    return "toast 已淡出并摘掉 show";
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
    return `「${run.version}」卡片已显示得分;KPI 评测报告 = ${reportsBefore + 1}`;
  });
}

async function journey6() {
  let created = null, casesBefore = 0;
  await step("6.1", "沉淀表单:填写并提交新 case", async () => {
    await gotoTab("cases");
    await waitFor(`${shown("#c-title")} && __smoke.count("#c-segment option") >= 1`, "沉淀表单与路段选项就绪");
    casesBefore = await evaluate("__smoke.count(\"#tp-items .tp-item\")");
    await type("#c-title", CASE_TITLE, "「标题」输入框");
    await type("#c-label", CASE_LABEL, "「失败标签」输入框");
    await type("#c-notes", CASE_NOTES, "「备注」输入框");
    const actionState = await evaluate(`(() => {
      const tpBtn = document.querySelector("#tp-head-slot .btn");
      const hasSecondary = el => !!el && String(el.className || "").split(" ").includes("secondary");
      const primary = [...document.querySelectorAll("#tab-cases .btn:not(.secondary)")]
        .filter(el => __smoke.shownEl(el));
      return {
        tpClass: tpBtn ? String(tpBtn.className || "") : null, tpSecondary: hasSecondary(tpBtn),
        primary: primary.map(el => (el.textContent || "").trim()),
      };
    })()`);
    if (!actionState.tpSecondary) {
      throw new Error(`任务区「+ 沉淀」应为次按钮(#tp-head-slot .btn 的 className 含 secondary),实际 ${JSON.stringify(actionState.tpClass)}`);
    }
    if (actionState.primary.length !== 1 || !actionState.primary[0].includes("沉淀为 replaycase 并加入评测集")) {
      throw new Error(`#tab-cases 内可见的 .btn:not(.secondary) 应恰为提交按钮一个,实际 ${JSON.stringify(actionState.primary)}`);
    }
    const notBefore = Date.now() / 1000 - 0.05;
    await click("#tab-cases button[onclick^='createCase']", "「沉淀为 replaycase 并加入评测集」按钮");
    const r = await waitResponse("/api/cases", "POST", notBefore);
    const err = await evaluate("__smoke.text(\"#c-err\")");
    if (r.failure || r.status !== 200) throw new Error(`POST /api/cases → ${r.failure ?? r.status};表单错误提示:${err || "(无)"}`);
    const body = await responseBody(r);
    created = body.case;
    return `POST /api/cases → 200,新 case ${created.case_id}${body.added_to_evalset ? "(已加入评测集)" : ""}`;
  });
  await check("6.2", "列表中看到新建的 case", async () => {
    await waitFor(`[...document.querySelectorAll("#tp-items .tp-item")].some(el => (el.querySelector(".ti-id") || {}).textContent?.trim() === ${q(created.case_id)} && __smoke.shown(el))`,
      `Case 列表里出现 ${created.case_id}`);
    const row = await evaluate(`(() => {
      const el = [...document.querySelectorAll("#tp-items .tp-item")].find(x => (x.querySelector(".ti-id") || {}).textContent?.trim() === ${q(created.case_id)});
      return { n: __smoke.count("#tp-items .tp-item"), title: el.querySelector(".ti-title").textContent.trim() };
    })()`);
    expectEq(row.title, CASE_TITLE, "列表行的标题");
    expectEq(row.n, casesBefore + 1, "Case 列表条数");
    return `「${row.title}」(${created.case_id}) 出现在 Case 库,共 ${row.n} 条`;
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
  for (const vp of VIEWPORTS) {
    await setViewport(vp);
    await out(`  —— 视口 ${vp.width}×${vp.height} ——\n`);
    // 各宽度的默认形态:应用在 >= 1600px 时默认展开 AI 面板(app-manage.js 的 initAiPanel),更窄时默认收起
    await ensureAi(vp.width >= 1600);
    await check(`7.${vp.width}.nav`, `${vp.width}px:五个页签导航项全部可见`, async () => {
      await waitFor(`__smoke.count(".nav-item[data-tab]") === 5 && ${shownAll(".nav-item[data-tab]")}`, "五个导航项可见");
      return "导航项 5 个,均可见";
    });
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
          await settle();
          const o = await evaluate("__smoke.overflow()");
          if (o.scrollWidth > o.clientWidth + 1) {
            throw new Error(`出现横向溢出:document.documentElement.scrollWidth ${o.scrollWidth} > 视口 ${o.clientWidth} + 1;越界元素:${await evaluate("__smoke.overflowOffenders()")}`);
          }
          return `点侧栏切到「${spec.title}」成功;scrollWidth ${o.scrollWidth} ≤ 视口 ${o.clientWidth} + 1`;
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

  await check("10.toast-undo", "toast 撤销态截图(8s 撤销按钮)", async () => {
    await evaluate('toast("已沉淀 rc-0001 并加入评测集", false, { actionLabel: "撤销", duration: 8000 })');
    await waitFor(`document.querySelector("#toast").classList.contains("show") && ${shown("#toast")}`,
      "带撤销按钮的 toast 可见");
    await settle();
    const file = await screenshot("interaction-toast-undo");
    await evaluate('document.querySelector("#toast").classList.remove("show")');
    return `已存 ${file}`;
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
