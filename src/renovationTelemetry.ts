/**
 * 看台改造复核的轻量遥测：供验收脚本读取真实落点、渲染/计算座位数、
 * 首次可核对等待与拖动刷新间隔，不参与业务逻辑。
 */
import {
  COLS,
  PITCH_X,
  PITCH_Y,
  ROWS,
  SEAT_W,
  SEAT_H,
  type Floor,
  type Landing,
  type RenovationRecord,
} from './model/renovation';

export interface PaneStats {
  floor: Floor;
  x: number;
  y: number;
  w: number;
  h: number;
  rendered: number;
  /** 本轮落图实际参与虚拟窗口计算的座位数（不是挂载数）。 */
  computed: number;
  fullyVisible: number;
}

export interface RenderRecord {
  version: 'old' | 'new';
  at: number;
  floor: Floor;
  rendered: number;
  computed: number;
  fullyVisible: number;
  reason: string;
}

export interface PickRecord {
  at: number;
  id: string;
  old: Landing | null;
  new: Landing | null;
  /** 本次点选触发的逐资产比对次数（复用索引，不重扫全场）。 */
  comparisons: number;
}

export interface DragSession {
  pane: 'old' | 'new';
  startedAt: number;
  frames: number[];
}

class RenovationTelemetry {
  panes: Record<'old' | 'new', PaneStats> = {
    old: { floor: 0, x: 0, y: 0, w: 345, h: 315, rendered: 0, computed: 0, fullyVisible: 0 },
    new: { floor: 0, x: 0, y: 0, w: 345, h: 315, rendered: 0, computed: 0, fullyVisible: 0 },
  };

  comparisons = 0;
  renders: RenderRecord[] = [];
  picks: PickRecord[] = [];
  drag: DragSession | null = null;
  dragSessions: DragSession[] = [];
  revisions = 0;
  marks: { label: string; at: number; renderIndex: number; picksIndex: number; comparisons: number }[] = [];

  updatePane(pane: 'old' | 'new', patch: Partial<PaneStats>): void {
    this.panes[pane] = { ...this.panes[pane], ...patch };
  }

  recordRender(rec: Omit<RenderRecord, 'at'>): void {
    this.renders.push({ ...rec, at: performance.now() });
    if (this.renders.length > 400) this.renders.shift();
  }

  recordPick(rec: Omit<PickRecord, 'at'>): void {
    this.picks.push({ ...rec, at: performance.now() });
    if (this.picks.length > 200) this.picks.shift();
    this.comparisons += rec.comparisons;
  }

  /** 标记一个观测阶段，便于统计“本轮为变更计算/渲染过的座位数”。 */
  mark(label: string): void {
    this.marks.push({
      label,
      at: performance.now(),
      renderIndex: this.renders.length,
      picksIndex: this.picks.length,
      comparisons: this.comparisons,
    });
    if (this.marks.length > 80) this.marks.shift();
  }

  since(label: string) {
    const idx = [...this.marks].reverse().find((m) => m.label === label);
    if (!idx) return null;
    return {
      label,
      rendersSince: this.renders.length - idx.renderIndex,
      computedSeats: this.renders.slice(idx.renderIndex).reduce((s, r) => s + r.computed, 0),
      renderedSeats: this.renders.slice(idx.renderIndex).reduce((s, r) => s + r.rendered, 0),
      fullyVisibleSeats: this.renders.slice(idx.renderIndex).reduce((s, r) => s + r.fullyVisible, 0),
      comparisonsSince: this.comparisons - idx.comparisons,
      picksSince: this.picks.length - idx.picksIndex,
      wallMs: performance.now() - idx.at,
    };
  }

  beginDrag(pane: 'old' | 'new'): void {
    this.drag = { pane, startedAt: performance.now(), frames: [] };
  }

  markDragFrame(): void {
    if (this.drag) this.drag.frames.push(performance.now());
  }

  endDrag(): DragSession | null {
    const session = this.drag;
    this.drag = null;
    if (session) {
      session.frames.push(performance.now());
      this.dragSessions.push(session);
      if (this.dragSessions.length > 40) this.dragSessions.shift();
    }
    return session;
  }

  dragIntervals(): number[] {
    if (!this.drag) return [];
    return this.drag.frames.slice(1).map((t, i) => t - this.drag!.frames[i]);
  }

  snapshot() {
    return {
      panes: JSON.parse(JSON.stringify(this.panes)),
      comparisons: this.comparisons,
      renders: this.renders.slice(-80),
      picks: this.picks.slice(-40),
      dragFrames: this.drag ? [...this.drag.frames] : [],
      lastDrag: this.dragSessions[this.dragSessions.length - 1] ?? null,
      revisions: this.revisions,
    };
  }
}

export const renovationTelemetry = new RenovationTelemetry();

export interface RenovationApi {
  telemetry: RenovationTelemetry;
  geometry: {
    ROWS: number;
    COLS: number;
    PITCH_X: number;
    PITCH_Y: number;
    SEAT_W: number;
    SEAT_H: number;
  };
  getSelected: () => string | null;
  getApprovals: () => Record<string, unknown>;
  getChanges: () => ChangeSummary[];
  getRecord: (version: 'old' | 'new', id: string) => RenovationRecord | null;
  mark: (label: string) => void;
  since: (label: string) => ReturnType<RenovationTelemetry['since']>;
  getStats: () => ReturnType<RenovationTelemetry['snapshot']>;
}

export interface ChangeSummary {
  id: string;
  kind: string;
  old: Landing;
  new: Landing | null;
}

declare global {
  interface Window {
    __RENOVATION__?: RenovationApi;
    __RENOVATION_VERSIONS__?: {
      old: import('./model/renovation').RenovationVersion;
      new: import('./model/renovation').RenovationVersion;
    };
    /** 最近一次点选：记录提交时刻与两图按资产号解析出的落点（验收等待以 focusDoneAt 为准）。 */
    __RENOVATION_PICK__?: PickOutcome;
    __RENOVATION_LAST_CONFIRM__?: {
      ids: string[];
      old: Record<string, Landing | null>;
      new: Record<string, Landing | null>;
      elapsedMs: number;
    };
    __RENOVATION_REVISE__?: { affected: string[]; approvals: Record<string, unknown> };
  }
}

export interface PickOutcome {
  t0: number;
  old: Landing | null;
  new: Landing | null;
  review: boolean;
  focusDoneAt?: number;
  focusMs?: number;
}
