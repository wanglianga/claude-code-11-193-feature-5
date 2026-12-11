import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  COLS,
  PITCH_X,
  PITCH_Y,
  ROWS,
  SEAT_H,
  SEAT_W,
  computeWindow,
  contentHeight,
  contentWidth,
  seatLeft,
  seatTop,
  type ChangeItem,
  type Floor,
  type Landing,
  type RenovationRecord,
  type RenovationVersion,
  type WindowSeats,
} from '../model/renovation';
import { renovationTelemetry } from '../renovationTelemetry';

export type PaneVersion = 'old' | 'new';

export interface PaneHandle {
  /** 把某版本的真实落点移到视野中央并（可选）放置回看标记。 */
  focusLanding: (landing: Landing | null, opts?: { review?: boolean; id?: string }) => void;
  setFloor: (floor: Floor, reason?: string) => void;
  getView: () => { floor: Floor; x: number; y: number; w: number; h: number };
}

interface Marker {
  id: string;
  landing: Landing;
}

interface PaneProps {
  version: PaneVersion;
  data: RenovationVersion;
  changes: Map<string, ChangeItem>;
  hotId: string | null;
  ghosts: (ChangeItem & { old: RenovationRecord })[];
  onPick: (id: string) => void;
  initialFloor: Floor;
}

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  originX: number;
  originY: number;
  moved: boolean;
}

const TAP_SLOP = 5;
const COMMIT_MS = 80;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

const emptyWindow: WindowSeats = { records: [], computed: 0, r0: 0, r1: 0 };

export const RenovationPane = forwardRef<PaneHandle, PaneProps>(function RenovationPane(
  { version, data, changes, hotId, ghosts, onPick, initialFloor },
  ref,
) {
  const paneRef = useRef<HTMLDivElement | null>(null);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef({ x: 0, y: 0 });
  const sizeRef = useRef({ w: 343, h: 313 });
  const floorRef = useRef<Floor>(initialFloor);
  const dragRef = useRef<DragState | null>(null);
  const commitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressClickUntilRef = useRef(0);
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;

  const [floor, setFloorState] = useState<Floor>(initialFloor);
  const [win, setWin] = useState<WindowSeats>(emptyWindow);
  const [marker, setMarker] = useState<Marker | null>(null);

  const applyTransform = useCallback(() => {
    const layer = layerRef.current;
    if (layer) {
      layer.style.transform = `translate3d(${-scrollRef.current.x}px, ${-scrollRef.current.y}px, 0)`;
    }
  }, []);

  const commit = useCallback(
    (reason: string) => {
      const { x, y } = scrollRef.current;
      const { w, h } = sizeRef.current;
      const view = { floor: floorRef.current, x, y, w, h };
      const next = computeWindow(data, view);
      let fullyVisible = 0;
      for (const record of next.records) {
        const left = seatLeft(record);
        const top = seatTop(record);
        if (left >= x - 0.5 && left + SEAT_W <= x + w + 0.5 && top >= y - 0.5 && top + SEAT_H <= y + h + 0.5) {
          fullyVisible += 1;
        }
      }
      setWin(next);
      renovationTelemetry.updatePane(version, {
        floor: floorRef.current,
        x,
        y,
        w,
        h,
        rendered: next.records.length,
        computed: next.computed,
        fullyVisible,
      });
      renovationTelemetry.recordRender({
        version,
        floor: floorRef.current,
        rendered: next.records.length,
        computed: next.computed,
        fullyVisible,
        reason,
      });
    },
    [data, version],
  );

  const scheduleCommit = useCallback(() => {
    if (commitTimer.current !== null) return;
    commitTimer.current = setTimeout(() => {
      commitTimer.current = null;
      commit('drag');
    }, COMMIT_MS);
  }, [commit]);

  const focusLanding = useCallback(
    (landing: Landing | null, opts?: { review?: boolean; id?: string }) => {
      if (!landing) {
        setMarker(null);
        return;
      }
      const { w, h } = sizeRef.current;
      const maxX = Math.max(0, contentWidth - w);
      const maxY = Math.max(0, contentHeight - h);
      const left = landing.col * PITCH_X;
      const top = landing.row * PITCH_Y;
      scrollRef.current = {
        x: clamp(left - (w - SEAT_W) / 2, 0, maxX),
        y: clamp(top - (h - SEAT_H) / 2, 0, maxY),
      };
      floorRef.current = landing.floor;
      setFloorState(landing.floor);
      applyTransform();
      commit(opts?.review ? 'review' : 'pick');
      setMarker(opts?.id ? { id: opts.id, landing } : null);
    },
    [applyTransform, commit],
  );

  const setFloor = useCallback(
    (next: Floor, reason = 'floor') => {
      if (floorRef.current === next) return;
      floorRef.current = next;
      setFloorState(next);
      scrollRef.current = { x: 0, y: 0 };
      setMarker(null);
      applyTransform();
      commit(reason);
    },
    [applyTransform, commit],
  );

  useImperativeHandle(ref, () => ({
    focusLanding,
    setFloor,
    getView: () => ({
      floor: floorRef.current,
      x: scrollRef.current.x,
      y: scrollRef.current.y,
      ...sizeRef.current,
    }),
  }));

  useLayoutEffect(() => {
    applyTransform();
    commit('open');
    // 仅首次挂载执行；后续由 focusLanding/setFloor/拖动提交。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 版本数据变化（如“修订资料”）时按新坐标重算窗口，避免沿用旧记录对象。
  useEffect(() => {
    commit('data');
  }, [data, commit]);

  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const ro = new ResizeObserver(() => {
      sizeRef.current = { w: pane.clientWidth, h: pane.clientHeight };
      commit('resize');
    });
    ro.observe(pane);
    sizeRef.current = { w: pane.clientWidth, h: pane.clientHeight };
    commit('resize');

    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.pointerId) return;
      const dx = e.clientX - d.startX;
      const dy = e.clientY - d.startY;
      if (!d.moved && Math.hypot(dx, dy) < TAP_SLOP) return;
      d.moved = true;
      const { w, h } = sizeRef.current;
      const maxX = Math.max(0, contentWidth - w);
      const maxY = Math.max(0, contentHeight - h);
      scrollRef.current = { x: clamp(d.originX - dx, 0, maxX), y: clamp(d.originY - dy, 0, maxY) };
      applyTransform();
      renovationTelemetry.markDragFrame();
      scheduleCommit();
    };
    const onUp = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.pointerId) return;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      dragRef.current = null;
      renovationTelemetry.endDrag();
      if (commitTimer.current !== null) {
        clearTimeout(commitTimer.current);
        commitTimer.current = null;
      }
      commit('drag-end');
      if (d.moved) suppressClickUntilRef.current = performance.now() + 350;
    };
    const onDown = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      dragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        originX: scrollRef.current.x,
        originY: scrollRef.current.y,
        moved: false,
      };
      renovationTelemetry.beginDrag(version);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    };
    const onClickCapture = (e: MouseEvent) => {
      if (performance.now() < suppressClickUntilRef.current) {
        e.stopPropagation();
        e.preventDefault();
        suppressClickUntilRef.current = 0;
      }
    };
    pane.addEventListener('pointerdown', onDown);
    pane.addEventListener('click', onClickCapture, true);
    return () => {
      pane.removeEventListener('pointerdown', onDown);
      pane.removeEventListener('click', onClickCapture, true);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      ro.disconnect();
      if (commitTimer.current !== null) clearTimeout(commitTimer.current);
    };
  }, [applyTransform, commit, scheduleCommit, version]);

  const view = { x: scrollRef.current.x, y: scrollRef.current.y, ...sizeRef.current };
  const seats: React.ReactNode[] = [];
  for (const record of win.records) {
    const change = changes.get(record.id);
    const classes = ['seat'];
    if (change) classes.push(`changed`, `change-${change.kind}`);
    if (record.id === hotId) classes.push('hot');
    seats.push(
      <button
        key={record.id}
        type="button"
        className={classes.join(' ')}
        data-asset={record.id}
        data-seat={`${record.floor}/${record.row}/${record.col}`}
        data-floor={record.floor}
        data-row={record.row}
        data-col={record.col}
        data-kind={version}
        data-change={change ? change.kind : undefined}
        data-label={record.label}
        style={{ left: seatLeft(record), top: seatTop(record), zIndex: record.id === hotId ? 3 : undefined }}
        title={`${record.id} · ${record.label}号`}
        onClick={() => onPickRef.current(record.id)}
      >
        {record.label}
      </button>,
    );
  }

  // 新版里撤除椅子的“原位”提示：仅是虚线标记，不是版本座位，绝不复用座位样式。
  const ghostNodes: React.ReactNode[] = [];
  if (version === 'new') {
    for (const g of ghosts) {
      const record = g.old;
      if (record.floor !== floor) continue;
      const left = seatLeft(record);
      const top = seatTop(record);
      if (left > view.x + view.w + PITCH_X || left + SEAT_W < view.x - PITCH_X) continue;
      if (top > view.y + view.h + PITCH_Y || top + SEAT_H < view.y - PITCH_Y) continue;
      ghostNodes.push(
        <span
          key={`ghost-${record.id}`}
          className="ghost-removed"
          data-ghost={record.id}
          style={{ left, top }}
          title={`${record.id} 已撤除（原位）`}
        >
          撤
        </span>,
      );
    }
  }

  let markerNode: React.ReactNode = null;
  if (marker && marker.landing.floor === floor) {
    const left = marker.landing.col * PITCH_X;
    const top = marker.landing.row * PITCH_Y;
    markerNode = (
      <span
        className="review-marker"
        data-review-marker={marker.id}
        style={{ left, top }}
        title={`回看 ${marker.id}：${marker.landing.label}号`}
      >
        {marker.landing.label}
      </span>
    );
  }

  return (
    <div
      id={version}
      ref={paneRef}
      className={`pane pane-${version}`}
      data-floor={floor}
      aria-label={version === 'old' ? '旧版座席图' : '新版座席图'}
    >
      <div
        id={`${version}-layer`}
        ref={layerRef}
        className="layer"
        style={{ width: contentWidth, height: contentHeight }}
      >
        {seats}
        {ghostNodes}
        {markerNode}
      </div>
    </div>
  );
});
