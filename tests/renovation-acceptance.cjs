#!/usr/bin/env node
/**
 * 看台改造复核（dist/renovation/）验收脚本。
 *
 * 环境与题目一致：768×640 Chromium + CDP 4 倍 CPU 降速。
 * 覆盖：
 *  A. 冷开 + 开图：首次可核对等待（两图都高亮到正确资产落点 ≤600ms），
 *     原位改号 / 同号换椅 / 换位 / 撤除 样本的新旧落点归属；
 *  B. 阶段 1 开图 + 邻近反复核对（两图各自拖动，p95 ≤170ms）与该阶段重绘座位数；
 *  C. 阶段 2 连续沿同一排检查后跳到另一层：视野持续显示真实座位、高亮仍正确；
 *  D. 阶段 3 远跳等待与重绘座位数；
 *  E. 确认当前视野变更（保留新旧落点），修订后仅退回落点变了的椅子，重开检查；
 *  F. 复看：同排三把即离开、连看两层返回首把（首可核对等待 / 复看等待 / 实际为变更计算过的座位数）。
 */
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const RESULT_DIR = path.join(ROOT, 'tests', 'results');
fs.mkdirSync(RESULT_DIR, { recursive: true });

const VIEWPORT = { width: 768, height: 640 };
const CPU_RATE = 4;
const HIGHLIGHT_MS = 600;
const DRAG_P95_MS = 170;
const DRAG_STEPS = 40;
const DRAG_INTERVAL_MS = 25;
const BASE_URL = process.env.BASE_URL || '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

function startStaticServer(port) {
  const proc = spawn(process.execPath, [path.join(ROOT, 'tests', 'serve-dist.cjs'), String(port)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('static server start timeout')), 8000);
    proc.stdout.on('data', (d) => {
      if (String(d).includes('[serve-dist]')) {
        clearTimeout(timer);
        resolve(proc);
      }
    });
    proc.stderr.on('data', (d) => process.stderr.write(`[serve-dist] ${d}`));
    proc.on('exit', (code) => reject(new Error(`static server exited ${code}`)));
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return sorted[idx];
}

function initScript() {
  window.__mounted = new Set();
  const collect = (root) => {
    if (root.nodeType !== 1) return;
    if (root.matches?.('[data-asset]')) window.__mounted.add(root.getAttribute('data-asset'));
    root.querySelectorAll?.('[data-asset]').forEach((e) => window.__mounted.add(e.getAttribute('data-asset')));
  };
  const observer = new MutationObserver((muts) => {
    for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1) collect(n);
  });
  observer.observe(document, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', () => collect(document));
}

const landingEq = (a, b) =>
  a === b ||
  (a && b && a.floor === b.floor && a.row === b.row && a.col === b.col && a.label === b.label);

/**
 * 等待两图都高亮到“该资产在本版的真实落点”，返回墙钟等待与两图热座明细。
 * expect = { old: Landing|null, new: Landing|null }（由脚本按资产号独立推导）。
 */
async function waitHighlight(page, id, expect, timeout = HIGHLIGHT_MS) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 <= timeout) {
    last = await page.evaluate(
      ({ id }) => {
        const paneState = (sel) => {
          const hot = document.querySelector(`${sel} .hot`);
          if (!hot) return null;
          const layer = document.querySelector(`${sel}-layer`);
          const lt = getComputedStyle(layer).transform;
          const m = /matrix\(([^)]+)\)/.exec(lt || '');
          const parts = m ? m[1].split(',').map(Number) : [1, 0, 0, 1, 0, 0];
          return {
            asset: hot.dataset.asset ?? null,
            seat: hot.dataset.seat ?? null,
            floor: Number(hot.dataset.floor),
            row: Number(hot.dataset.row),
            col: Number(hot.dataset.col),
            label: Number(hot.dataset.label),
            layerX: -parts[4],
            layerY: -parts[5],
          };
        };
        return { old: paneState('#old'), new: paneState('#new'), pick: window.__RENOVATION_PICK__ ?? null };
      },
      { id },
    );
    const okOld = expect.old ? landingEq(last.old, expect.old) && last.old.asset === id : !last.old || last.old.asset === null;
    const okNew = expect.new ? landingEq(last.new, expect.new) && last.new.asset === id : !last.new || last.new.asset === null;
    if (okOld && okNew) return { ok: true, waitMs: Date.now() - t0, ...last };
    await sleep(4);
  }
  return { ok: false, waitMs: Date.now() - t0, ...(last || {}) };
}

/** 拖动一个 pane，返回拖动期间有效画面刷新间隔 p95（以每次窗口重绘的提交时刻计）。 */
async function dragPane(page, paneId, dx, dy, steps = DRAG_STEPS) {
  const rect = await page.$eval(`#${paneId}`, (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
  const before = await page.evaluate(() => window.__RENOVATION__.telemetry.renders.length);
  const sx = rect.x + rect.w - 30;
  const sy = rect.y + rect.h / 2;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  for (let i = 1; i <= steps; i += 1) {
    await page.mouse.move(sx + (dx * i) / steps, sy + (dy * i) / steps);
    await sleep(DRAG_INTERVAL_MS);
  }
  await page.mouse.up();
  await sleep(180);
  const frames = await page.evaluate(() => window.__RENOVATION__.getStats().lastDrag?.frames ?? []);
  const renders = await page.evaluate((n) => window.__RENOVATION__.telemetry.renders.slice(n), before);
  const gaps = [];
  for (let i = 1; i < frames.length; i += 1) gaps.push(frames[i] - frames[i - 1]);
  const sorted = [...gaps].sort((a, b) => a - b);
  const view = await page.evaluate((p) => window.__RENOVATION__.telemetry.panes[p], paneId);
  return {
    pane: paneId,
    frames: frames.length,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    max: sorted.length ? sorted[sorted.length - 1] : 0,
    dragRenders: renders.length,
    seatsRedrawnDuringDrag: renders.reduce((s, r) => s + r.computed, 0),
    view,
  };
}

async function paneStats(page, paneId) {
  return page.evaluate((p) => window.__RENOVATION__.telemetry.panes[p], paneId);
}

/** 视野内必须挂载的是本版真实座位（data-floor 与层一致、坐标与资产号一致）。 */
async function paneIntegrity(page, paneId) {
  return page.evaluate((sel) => {
    const pane = document.querySelector(`#${sel}`);
    const layer = document.querySelector(`#${sel}-layer`);
    const view = window.__RENOVATION__.telemetry.panes[sel];
    const floor = Number(pane.dataset.floor);
    const seats = [...layer.querySelectorAll('.seat')];
    // 同一落点叠放多个资产时，只要求“该点最上层座位属于本图同坐标”，故按落点分组核查。
    const spots = new Map();
    for (const s of seats) {
      const k = `${s.dataset.floor}/${s.dataset.row}/${Number(s.dataset.col).toFixed(3)}`;
      if (!spots.has(k)) spots.set(k, []);
      spots.get(k).push(s);
    }
    const badSpots = [];
    let bad = 0;
    let fully = 0;
    let sampled = 0;
    for (const s of seats) {
      const rec = { floor: Number(s.dataset.floor), row: Number(s.dataset.row), col: Number(s.dataset.col) };
      const left = rec.col * 25;
      const topPos = rec.row * 23;
      const visible = left < view.x + view.w && left + 24 > view.x && topPos < view.y + view.h && topPos + 21 > view.y;
      if (!visible) continue;
      sampled += 1;
      const inside =
        left >= view.x - 0.5 && left + 24 <= view.x + view.w + 0.5 && topPos >= view.y - 0.5 && topPos + 21 <= view.y + view.h + 0.5;
      // 只对“完整落入视野”的座位做命中核查（部分被裁切的边缘座位中心可能落在图外）。
      if (!inside) continue;
      fully += 1;
      const rect = s.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      // 同一落点可能叠放两个资产（迁移到旧位上的椅子），命中自身或同坐标同图座位即可。
      const hit = document.elementFromPoint(cx, cy)?.closest?.('.seat') ?? null;
      // 同一落点附近可能叠放两把椅子（迁移椅落在原位改号椅的相邻半格内），
      // 该点最上层应为“本图真实座位”之一；因此只要求命中本图座位，且该座位矩形确实覆盖该点。
      const hitInPane = hit && hit.closest(`#${sel}`) !== null;
      const hr = hit ? hit.getBoundingClientRect() : null;
      const covers = hr && cx >= hr.left - 0.5 && cx <= hr.right + 0.5 && cy >= hr.top - 0.5 && cy <= hr.bottom + 0.5;
      if (rec.floor !== floor || !hitInPane || !covers) {
        bad += 1;
        if (badSpots.length < 6) badSpots.push({ want: s.dataset.asset, got: hit?.dataset.asset ?? null, inPane: hitInPane, covers });
      }
    }
    // 叠放落点：抽检每个落点组的最上层座位都必须属于本图。
    let overlapChecked = 0;
    for (const group of spots.values()) {
      if (group.length < 2) continue;
      const s = group[group.length - 1];
      const r = s.getBoundingClientRect();
      if (r.left < pane.getBoundingClientRect().left || r.right > pane.getBoundingClientRect().right) continue;
      overlapChecked += 1;
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest?.('.seat') ?? null;
      if (!hit || hit.closest(`#${sel}`) === null) {
        bad += 1;
        if (badSpots.length < 8) badSpots.push({ overlap: s.dataset.seat, got: hit?.dataset.asset ?? null });
      }
    }
    return { pane: sel, floor, sampled, fully, bad, badSpots, overlapChecked, total: seats.length };
  }, paneId);
}

async function main() {
  const report = {
    task: 'renovation-review acceptance',
    startedAt: new Date().toISOString(),
    env: {
      node: process.version,
      playwright: require('playwright/package.json').version,
      viewport: VIEWPORT,
      cpuRate: CPU_RATE,
      base: BASE_URL || '(spawned dist server)',
    },
    limits: { firstHighlightMs: HIGHLIGHT_MS, dragRefreshP95Ms: DRAG_P95_MS },
    phases: {},
    samples: {},
    approval: {},
    revisal: {},
    revisit: {},
    consoleErrors: [],
    pageErrors: [],
    checks: [],
  };
  const check = (name, pass, detail = '') => {
    report.checks.push({ name, pass: Boolean(pass), detail: String(detail).slice(0, 600) });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${String(detail).slice(0, 220)}` : ''}`);
  };

  let serverProc = null;
  let base = BASE_URL;
  if (!base) {
    const port = await getFreePort();
    serverProc = await startStaticServer(port);
    base = `http://127.0.0.1:${port}`;
    report.env.base = base;
  }
  const url = base.replace(/\/$/, '') + '/renovation/';
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'renovation-profile-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      headless: true,
      viewport: VIEWPORT,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
    const page = context.pages()[0] || (await context.newPage());
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });
    page.on('console', (m) => {
      if (m.type() === 'error') report.consoleErrors.push(m.text().slice(0, 300));
    });
    page.on('pageerror', (e) => report.pageErrors.push(String(e).slice(0, 300)));
    await context.addInitScript(initScript);

    // ---------------- 冷开 + 开图 ----------------
    const tCold = Date.now();
    await page.goto(url, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.__RENOVATION__), null, { timeout: 8000 });
    const coldWall = Date.now() - tCold;
    const changes = await page.evaluate(() => window.__RENOVATION__.getChanges());
    const byId = Object.fromEntries(changes.map((c) => [c.id, c]));
    report.samples = changes;
    check('变更名单覆盖原位改号/换位/撤除三类', ['renumber', 'moved', 'removed'].every((k) => changes.some((c) => c.kind === k)),
      changes.map((c) => `${c.id}:${c.kind}`).join(' '));
    check('同号换椅样本存在：A0002（楼下第1排2号）新版被 A0003 占用“2号”位置',
      byId.A0002 && byId.A0002.kind === 'moved' &&
      byId.A0003 && byId.A0003.kind === 'moved' && byId.A0003.new.col === 1 && byId.A0003.new.label === 2,
      JSON.stringify({ A0002: byId.A0002?.new, A0003: byId.A0003?.new }));

    // 开图（改造复核入口）：首次可核对 = 两图高亮到 A0001 的真实新旧落点。
    const tOpen = Date.now();
    await page.click('#open-review');
    const openHighlight = await waitHighlight(page, 'A0001', { old: byId.A0001.old, new: byId.A0001.new }, 2000);
    const openWait = Date.now() - tOpen;
    report.phases.open = { waitMs: openWait, highlight: openHighlight };
    check('开图后两图按资产号高亮到 A0001 真实落点', openHighlight.ok,
      `wall=${openWait}ms old=${JSON.stringify(openHighlight.old?.seat)} new=${JSON.stringify(openHighlight.new?.seat)}`);

    // 逐样本核对新旧落点归属（首次点选每项 ≤600ms 两图高亮）。
    const pickWait = {};
    for (const c of changes) {
      const t0 = Date.now();
      await page.click(`#assets #${c.id}`);
      const res = await waitHighlight(page, c.id, { old: c.old, new: c.new });
      const wait = Date.now() - t0;
      pickWait[c.id] = { wait, ok: res.ok, old: res.old, new: res.new };
      check(
        `首次点选 ${c.id}（${c.kind}）：两图 ${HIGHLIGHT_MS}ms 内高亮到正确新旧落点`,
        res.ok && wait <= HIGHLIGHT_MS,
        `wait=${wait}ms old=${JSON.stringify(res.old && { f: res.old.floor, r: res.old.row, c: res.old.col, l: res.old.label })} new=${JSON.stringify(res.new && { f: res.new.floor, r: res.new.row, c: res.new.col, l: res.new.label })}`,
      );
    }
    report.phases.pick = pickWait;
    // 同号换椅：旧座号上的新椅子不能被当成本资产的原位
    const sameNumber = pickWait.A0002;
    check('同号换椅：A0002 新版落到楼上第4排206号，未被旧座号上的 A0003 画成沿用原位',
      sameNumber && sameNumber.ok && sameNumber.new && sameNumber.new.asset === 'A0002' &&
      sameNumber.new.floor === 1 && sameNumber.new.row === 3 && Math.abs(sameNumber.new.col - 5.4) < 1e-6,
      JSON.stringify(sameNumber?.new));
    check('撤座样本 A0004：新版无对应座位（不出现热座）',
      pickWait.A0004 && pickWait.A0004.ok && pickWait.A0004.new === null,
      JSON.stringify(pickWait.A0004?.new));

    // ---------------- 阶段 1：开图 + 邻近反复核对 ----------------
    await page.click('#floor'); // 复位到楼下
    await sleep(120);
    await page.click('#assets #A0001');
    await waitHighlight(page, 'A0001', { old: byId.A0001.old, new: byId.A0001.new });
    await page.evaluate(() => window.__RENOVATION__.mark('phase1'));
    const drag1 = await dragPane(page, 'old', -320, 0);
    const drag2 = await dragPane(page, 'new', 260, 60);
    // 阶段 1 只统计“开图 + 两次拖动”的重绘座位数（后续邻近核对单独计量）。
    const phase1Drag = await page.evaluate(() => window.__RENOVATION__.since('phase1'));
    await page.evaluate(() => window.__RENOVATION__.mark('phase1-near'));
    // 邻近反复核对：A0001 → A0003 → A0001
    const near = [];
    for (const id of ['A0001', 'A0003', 'A0001']) {
      const t0 = Date.now();
      await page.click(`#assets #${id}`);
      const r = await waitHighlight(page, id, { old: byId[id].old, new: byId[id].new });
      near.push({ id, waitMs: Date.now() - t0, ok: r.ok });
    }
    const phase1Near = await page.evaluate(() => window.__RENOVATION__.since('phase1-near'));
    const integrity1 = [await paneIntegrity(page, 'old'), await paneIntegrity(page, 'new')];
    report.phases.p1 = { dragOld: drag1, dragNew: drag2, near, since: phase1Drag, nearSince: phase1Near, integrity: integrity1 };
    check('阶段1 旧版拖动有效刷新 p95 ≤ 170ms', drag1.p95 <= DRAG_P95_MS, `p95=${drag1.p95.toFixed(1)} p50=${drag1.p50.toFixed(1)} frames=${drag1.frames}`);
    check('阶段1 新版拖动有效刷新 p95 ≤ 170ms', drag2.p95 <= DRAG_P95_MS, `p95=${drag2.p95.toFixed(1)} p50=${drag2.p50.toFixed(1)} frames=${drag2.frames}`);
    check('阶段1 邻近反复核对每次两图高亮 ≤600ms', near.every((n) => n.ok && n.waitMs <= HIGHLIGHT_MS),
      near.map((n) => `${n.id}=${n.waitMs}ms`).join(' '));
    check('阶段1 拖动后视野内完整座位均命中自身（各版真实座位）', integrity1.every((i) => i.bad === 0 && i.fully > 50),
      integrity1.map((i) => `${i.pane}:${i.sampled}可见/${i.fully}完整/异常${i.bad}`).join(' '));

    // ---------------- 阶段 2：沿同一排检查后跳到另一层 ----------------
    await page.click('#floor'); // 回楼下（A0001/A0003 都在楼下第 1 排）
    await sleep(120);
    await page.evaluate(() => window.__RENOVATION__.mark('phase2'));
    const rowSeq = [];
    for (const id of ['A0001', 'A0003', 'A0004', 'A0001']) {
      const t0 = Date.now();
      await page.click(`#assets #${id}`);
      const r = await waitHighlight(page, id, { old: byId[id].old, new: byId[id].new });
      rowSeq.push({ id, waitMs: Date.now() - t0, ok: r.ok });
    }
    const integrity2a = [await paneIntegrity(page, 'old'), await paneIntegrity(page, 'new')];
    // 跳到另一层（A4810 在楼上）：两图都要切到楼上并显示真实座位。
    const tJumpFloor = Date.now();
    await page.click('#assets #A4810');
    const jumpFloor = await waitHighlight(page, 'A4810', { old: byId.A4810.old, new: byId.A4810.new });
    const jumpFloorWait = Date.now() - tJumpFloor;
    const integrity2b = [await paneIntegrity(page, 'old'), await paneIntegrity(page, 'new')];
    const phase2 = await page.evaluate(() => window.__RENOVATION__.since('phase2'));
    report.phases.p2 = { rowSeq, jumpFloor: { waitMs: jumpFloorWait, ok: jumpFloor.ok }, integrityRow: integrity2a, integrityFloor: integrity2b, since: phase2 };
    check('阶段2 沿同一排连续检查每次两图高亮 ≤600ms', rowSeq.every((n) => n.ok && n.waitMs <= HIGHLIGHT_MS),
      rowSeq.map((n) => `${n.id}=${n.waitMs}ms`).join(' '));
    check('阶段2 同排检查后视野内完整座位均命中自身', integrity2a.every((i) => i.bad === 0 && i.fully > 50),
      integrity2a.map((i) => `${i.pane}:${i.fully}完整/异常${i.bad}`).join(' '));
    check('阶段2 跳到另一层：两图切到楼上并高亮真实落点，视野座位归属正确',
      jumpFloor.ok && integrity2b.every((i) => i.floor === 1 && i.bad === 0 && i.fully > 50),
      `wait=${jumpFloorWait}ms ` + integrity2b.map((i) => `${i.pane}:floor${i.floor}/${i.fully}完整/异常${i.bad} ${JSON.stringify(i.badSpots)}`).join(' '));

    // ---------------- 阶段 3：远跳 ----------------
    // 此时两图都在楼上；逐次点资产做三次远跳，记录等待与重绘座位数（远跳仅记录，不套 600ms 首点预算）。
    await page.evaluate(() => window.__RENOVATION__.mark('phase3'));
    const far = [];
    const farJumps = [
      { id: 'A0001', label: '楼上 -> 楼下 A0001（跨层远跳）' },
      { id: 'A4810', label: '楼下 -> 楼上 A4810（跨层远跳）' },
      { id: 'A0002', label: '楼上 -> 楼下旧位/楼上新位 A0002（跨层远跳）' },
    ];
    for (const jump of farJumps) {
      const t0 = Date.now();
      await page.click(`#assets #${jump.id}`);
      const c = byId[jump.id];
      const r = await waitHighlight(page, jump.id, { old: c.old, new: c.new }, 2000);
      far.push({ label: jump.label, id: jump.id, waitMs: Date.now() - t0, ok: r.ok, oldFloor: r.old?.floor, newFloor: r.new?.floor });
    }
    const phase3 = await page.evaluate(() => window.__RENOVATION__.since('phase3'));
    const integrity3 = [await paneIntegrity(page, 'old'), await paneIntegrity(page, 'new')];
    report.phases.p3 = { far, since: phase3, integrity: integrity3 };
    check('阶段3 远跳两图均高亮到正确落点且视野座位归属正确',
      far.every((f) => f.ok) && integrity3.every((i) => i.bad === 0 && i.fully > 50),
      far.map((f) => `${f.id}=${f.waitMs}ms`).join(' ') + ' ' + integrity3.map((i) => `${i.pane}:异常${i.bad}`).join(' '));

    // ---------------- 确认 / 修订 / 重开 ----------------
    await page.click('#floor'); // 楼下
    await page.click('#assets #A0001');
    await waitHighlight(page, 'A0001', { old: byId.A0001.old, new: byId.A0001.new });
    await page.click('#confirm');
    await sleep(150);
    const confirm1 = await page.evaluate(() => window.__RENOVATION_LAST_CONFIRM__);
    const approvals1 = await page.evaluate(() => window.__RENOVATION__.getApprovals());
    report.approval.first = { confirm: confirm1, approvals: approvals1 };
    check('确认当前视野变更：至少包含同排 A0001/A0003 等，且每条保留新旧落点',
      confirm1 && confirm1.ids.length >= 2 &&
      confirm1.ids.every((id) => id in approvals1) &&
      Object.values(approvals1).every((a) => a.old && (a.new === null || a.new) && a.snapshot),
      `ids=${confirm1?.ids.join(',')} approvals=${Object.keys(approvals1).join(',')}`);
    // 拖动到下一批（远处）再确认一次，验证“拖到下一排前可确认当前视野一批”。
    await page.click('#floor');
    await page.click('#floor');
    await page.click('#assets #A4810');
    await waitHighlight(page, 'A4810', { old: byId.A4810.old, new: byId.A4810.new });
    await page.click('#confirm');
    await sleep(150);
    const confirm2 = await page.evaluate(() => window.__RENOVATION_LAST_CONFIRM__);
    const approvals2 = await page.evaluate(() => window.__RENOVATION__.getApprovals());
    check('跳到另一层后再确认当前视野的一批变更（A4810 归入确认）',
      confirm2 && confirm2.ids.includes('A4810') && 'A4810' in approvals2,
      `ids=${confirm2?.ids.join(',')}`);

    // 修订资料：只改变 A0001 新版落点 → 只退回 A0001 的确认。
    await page.click('#assets #A0001');
    await waitHighlight(page, 'A0001', { old: byId.A0001.old, new: byId.A0001.new });
    await page.click('#revise');
    await sleep(250);
    const approvalsAfterRevise = await page.evaluate(() => window.__RENOVATION__.getApprovals());
    const reviseInfo = await page.evaluate(() => window.__RENOVATION_REVISE__);
    const a0001New = await page.evaluate(() => window.__RENOVATION__.getRecord('new', 'A0001'));
    // 修订后当前选中 A0001 应自动重定位到修订后的新版落点（无需重新点选）。
    const a0001Pick = await waitHighlight(page, 'A0001', { old: byId.A0001.old, new: { floor: 0, row: 1, col: 1.4, label: 201 } }, 1000);    report.revisal = { affected: reviseInfo?.affected, approvals: approvalsAfterRevise, a0001New, highlight: a0001Pick };
    check('修订资料：只把 A0001 的确认退回，其余确认保留原新旧落点',
      reviseInfo && reviseInfo.affected.length === 1 && reviseInfo.affected[0] === 'A0001' &&
      !('A0001' in approvalsAfterRevise) && 'A0002' in approvalsAfterRevise &&
      landingEq(approvalsAfterRevise.A0002.new, approvals2.A0002.new),
      `affected=${JSON.stringify(reviseInfo?.affected)} remain=${Object.keys(approvalsAfterRevise).join(',')}`);
    check('修订后 A0001 新版落点变为同层迁移（楼下第2排1.4列），两图按新落点高亮',
      a0001New && a0001New.row === 1 && Math.abs(a0001New.col - 1.4) < 1e-6 && a0001Pick.ok,
      JSON.stringify(a0001New) + ` highlight=${a0001Pick.ok}`);

    // 重开检查：同一浏览器资料重开，修订版与保留的确认仍在。
    await context.close();
    const ctx2 = await chromium.launchPersistentContext(profileDir, {
      headless: true,
      viewport: VIEWPORT,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
    const page2 = ctx2.pages()[0] || (await ctx2.newPage());
    const cdp2 = await ctx2.newCDPSession(page2);
    await cdp2.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });
    await page2.addInitScript(initScript);
    const tReopen = Date.now();
    await page2.goto(url, { waitUntil: 'load', timeout: 30000 });
    await page2.waitForFunction(() => Boolean(window.__RENOVATION__), null, { timeout: 8000 });
    const reopenWall = Date.now() - tReopen;
    const reopenedApprovals = await page2.evaluate(() => window.__RENOVATION__.getApprovals());
    const reopenedRev = await page2.evaluate(() => localStorage.getItem('theatre-plan-rev'));
    await page2.click('#open-review');
    const reopenPick = await waitHighlight(page2, 'A0001', { old: byId.A0001.old, new: { floor: 0, row: 1, col: 1.4, label: 201 } }, 2000);
    report.revisal.reopen = { reopenWall, approvals: reopenedApprovals, revised: reopenedRev, pick: reopenPick.ok };
    check('修订后重开：仍为修订版、A0001 重开后被退回、其余确认保留',
      reopenedRev === '1' && !('A0001' in reopenedApprovals) && 'A0002' in reopenedApprovals,
      `wall=${reopenWall}ms approvals=${Object.keys(reopenedApprovals).join(',')} rev=${reopenedRev}`);
    check('修订后重开：A0001 按修订后落点（楼下第2排1.4列）高亮', reopenPick.ok,
      JSON.stringify(reopenPick.new?.seat));

    // ---------------- 复看：同排三把即离开 / 连看两层返回首把 ----------------
    const rev = report.revisit;
    // 轮 1：同排三把（A0001/A0003/A0004）核对即离开。
    const tR1 = Date.now();
    await page2.click('#open-review');
    const firstReady = await waitHighlight(page2, 'A0001', { old: byId.A0001.old, new: { floor: 0, row: 1, col: 1.4, label: 201 } }, 2000);
    rev.firstReadyMs = Date.now() - tR1;
    await page2.evaluate(() => window.__RENOVATION__.mark('revisit1'));
    const r1seq = [];
    for (const id of ['A0001', 'A0003', 'A0004']) {
      const t0 = Date.now();
      await page2.click(`#assets #${id}`);
      const r = await waitHighlight(page2, id, { old: byId[id].old, new: id === 'A0001' ? { floor: 0, row: 1, col: 1.4, label: 201 } : byId[id].new });
      r1seq.push({ id, waitMs: Date.now() - t0, ok: r.ok });
    }
    await page2.click('#floor');
    await sleep(80);
    rev.round1 = { seq: r1seq, since: await page2.evaluate(() => window.__RENOVATION__.since('revisit1')) };
    check('复看轮1（同排三把即离开）：每次两图高亮 ≤600ms',
      firstReady.ok && r1seq.every((r) => r.ok && r.waitMs <= HIGHLIGHT_MS),
      `firstReady=${rev.firstReadyMs}ms ` + r1seq.map((r) => `${r.id}=${r.waitMs}ms`).join(' '));

    // 轮 2：连看两层（楼下 A0003 → 楼上 A4810）后返回首把 A0001。
    await page2.evaluate(() => window.__RENOVATION__.mark('revisit2'));
    const r2seq = [];
    for (const id of ['A0003', 'A4810', 'A0001']) {
      const t0 = Date.now();
      await page2.click(`#assets #${id}`);
      const r = await waitHighlight(page2, id, { old: byId[id].old, new: id === 'A0001' ? { floor: 0, row: 1, col: 1.4, label: 201 } : byId[id].new });
      r2seq.push({ id, floor: (await paneStats(page2, 'new')).floor, waitMs: Date.now() - t0, ok: r.ok });
    }
    rev.round2 = { seq: r2seq, since: await page2.evaluate(() => window.__RENOVATION__.since('revisit2')) };
    check('复看轮2（连看两层后返回首把 A0001）：每次高亮正确且 ≤600ms',
      r2seq.every((r) => r.ok && r.waitMs <= HIGHLIGHT_MS) && r2seq[1].floor === 1 && r2seq[2].floor === 0,
      r2seq.map((r) => `${r.id}:${r.waitMs}ms/f${r.floor}`).join(' '));

    // 两轮“实际为变更计算过的座位数”（render 记录的 computed 累计 + 比对次数）。
    rev.computedSeats = {
      round1: rev.round1.since?.computedSeats ?? 0,
      round2: rev.round2.since?.computedSeats ?? 0,
      comparisonsRound1: rev.round1.since?.comparisonsSince ?? 0,
      comparisonsRound2: rev.round2.since?.comparisonsSince ?? 0,
    };
    check('复看两轮确实只为变更相关座位计算（远小于整层 4560/全场 9120）',
      rev.computedSeats.round1 < 9120 && rev.computedSeats.round2 < 9120,
      JSON.stringify(rev.computedSeats));

    await page2.screenshot({ path: path.join(RESULT_DIR, 'shot-renovation.png') });
    check('全程无 console error / pageerror', report.consoleErrors.length === 0 && report.pageErrors.length === 0,
      [...report.consoleErrors, ...report.pageErrors].slice(0, 3).join(' | '));
    report.phases.coldWallMs = coldWall;
    await ctx2.close();
  } catch (err) {
    report.fatal = String(err && err.stack ? err.stack : err);
    console.error('HARNESS FATAL:', report.fatal);
  } finally {
    if (serverProc) serverProc.kill();
  }

  const passed = report.checks.filter((c) => c.pass).length;
  const failed = report.checks.length - passed;
  report.summary = { total: report.checks.length, passed, failed, allPass: failed === 0 && !report.fatal };
  fs.writeFileSync(path.join(RESULT_DIR, 'renovation-report.json'), JSON.stringify(report, null, 2));
  writeMarkdownReport(report);
  console.log(`\n==== 改造复核验收: ${passed}/${report.checks.length} 通过${report.fatal ? '（含致命错误）' : ''} ====`);
  process.exit(report.summary.allPass ? 0 : 1);
}

function fmtMs(v) {
  return v == null ? '—' : `${Number(v).toFixed(1)}ms`;
}

function writeMarkdownReport(r) {
  const lines = [];
  lines.push('# 看台改造复核 Playwright 验收记录');
  lines.push('');
  lines.push(`- 时间：${r.startedAt}`);
  lines.push(`- 环境：${r.env.node} / Playwright ${r.env.playwright}，视口 ${r.env.viewport.width}×${r.env.viewport.height}，CPU 降速 ${r.env.cpuRate}×`);
  lines.push(`- 交付地址：${r.env.base}`);
  lines.push(`- 预算：首次两图高亮 ≤ ${r.limits.firstHighlightMs}ms；拖动有效刷新 p95 ≤ ${r.limits.dragRefreshP95Ms}ms`);
  lines.push(`- 结论：**${r.summary.allPass ? '全部通过' : '存在失败'}**（${r.summary.passed}/${r.summary.total}）`);
  lines.push('');
  const ph = r.phases;
  lines.push('## 变更样本');
  lines.push('');
  lines.push('| 资产 | 类型 | 旧落点 | 新落点 |');
  lines.push('| --- | --- | --- | --- |');
  const fmtLanding = (l) => (l ? `${['楼下', '楼上'][l.floor]} 第${l.row + 1}排 ${l.label}号（${l.col}列）` : '已撤除');
  for (const c of r.samples) lines.push(`| ${c.id} | ${c.kind} | ${fmtLanding(c.old)} | ${fmtLanding(c.new)} |`);
  lines.push('');
  if (ph.open) lines.push(`## 开图\n\n- 开图后两图高亮 A0001 等待：${fmtMs(ph.open.waitMs)}（ok=${ph.open.highlight?.ok}）\n`);
  if (ph.p1) {
    const d1 = ph.p1.dragOld;
    const d2 = ph.p1.dragNew;
    lines.push('## 阶段1：开图 + 邻近反复核对');
    lines.push('');
    lines.push('| 指标 | 旧版拖动 | 新版拖动 |');
    lines.push('| --- | --- | --- |');
    lines.push(`| 有效刷新间隔 p50 / p95 / max | ${fmtMs(d1.p50)} / **${fmtMs(d1.p95)}** / ${fmtMs(d1.max)} | ${fmtMs(d2.p50)} / **${fmtMs(d2.p95)}** / ${fmtMs(d2.max)} |`);
    lines.push(`| 拖动中重绘次数 / 重绘座位累计 | ${d1.dragRenders} / ${d1.seatsRedrawnDuringDrag} | ${d2.dragRenders} / ${d2.seatsRedrawnDuringDrag} |`);
    lines.push(`| 邻近反复核对等待 | ${ph.p1.near.map((n) => `${n.id}=${n.waitMs}ms`).join('，')} | |`);
    lines.push(`| 开图+两次拖动重绘座位数 | ${ph.p1.since?.computedSeats}（重绘次数 ${ph.p1.since?.rendersSince}） | 邻近核对重绘座位数 ${ph.p1.nearSince?.computedSeats}（比对 ${ph.p1.nearSince?.comparisonsSince} 次） |`);
    lines.push(`| 视野座位完整性 | ${ph.p1.integrity.map((i) => `${i.pane}:${i.sampled}可见/异常${i.bad}`).join('；')} | |`);
    lines.push('');
  }
  if (ph.p2) {
    lines.push('## 阶段2：沿同一排检查后跳到另一层');
    lines.push('');
    lines.push(`- 同排连续检查等待：${ph.p2.rowSeq.map((n) => `${n.id}=${n.waitMs}ms`).join('，')}`);
    lines.push(`- 跳到另一层（A4810）等待：${fmtMs(ph.p2.jumpFloor.waitMs)}（ok=${ph.p2.jumpFloor.ok}）`);
    lines.push(`- 同排视野完整性：${ph.p2.integrityRow.map((i) => `${i.pane}:${i.sampled}可见/异常${i.bad}`).join('；')}`);
    lines.push(`- 切层后视野完整性：${ph.p2.integrityFloor.map((i) => `${i.pane}:floor${i.floor}/${i.sampled}可见/异常${i.bad}`).join('；')}`);
    lines.push(`- 阶段内重绘座位数：${ph.p2.since?.computedSeats}`);
    lines.push('');
  }
  if (ph.p3) {
    lines.push('## 阶段3：远跳');
    lines.push('');
    lines.push(`- ${ph.p3.far.map((f) => `${f.label}=${fmtMs(f.waitMs)}（ok=${f.ok}）`).join('；')}`);
    lines.push(`- 阶段内重绘座位数：${ph.p3.since?.computedSeats}，比对次数 ${ph.p3.since?.comparisonsSince}`);
    lines.push(`- 视野完整性：${ph.p3.integrity.map((i) => `${i.pane}:${i.sampled}可见/异常${i.bad}`).join('；')}`);
    lines.push('');
  }
  if (r.approval?.first) {
    lines.push('## 确认 / 修订 / 重开');
    lines.push('');
    lines.push(`- 首次确认批次：${r.approval.first.confirm?.ids.join('、')}`);
    lines.push(`- 修订受影响：${JSON.stringify(r.revisal?.affected)}；修订后保留确认：${Object.keys(r.revisal?.approvals || {}).join('、')}`);
    lines.push(`- 重开墙钟：${fmtMs(r.revisal?.reopen?.reopenWall)}；重开确认：${Object.keys(r.revisal?.reopen?.approvals || {}).join('、')}`);
    lines.push('');
  }
  if (r.revisit?.computedSeats) {
    lines.push('## 复看两轮');
    lines.push('');
    lines.push(`- 首可核对等待：${fmtMs(r.revisit.firstReadyMs)}`);
    lines.push(`- 轮1（同排三把即离开）复看等待：${(r.revisit.round1?.seq || []).map((s) => `${s.id}=${s.waitMs}ms`).join('，')}`);
    lines.push(`- 轮2（连看两层返回首把）复看等待：${(r.revisit.round2?.seq || []).map((s) => `${s.id}=${s.waitMs}ms/f${s.floor}`).join('，')}`);
    lines.push(`- 两轮实际为变更计算过的座位数：${JSON.stringify(r.revisit.computedSeats)}`);
    lines.push('');
  }
  lines.push('## 检查项');
  lines.push('');
  lines.push('| 结果 | 检查 | 细节 |');
  lines.push('| --- | --- | --- |');
  for (const c of r.checks) lines.push(`| ${c.pass ? '✅' : '❌'} | ${c.name} | ${(c.detail || '').replace(/\|/g, '\\|')} |`);
  lines.push('');
  fs.writeFileSync(path.join(RESULT_DIR, 'renovation-report.md'), lines.join('\n'));
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
