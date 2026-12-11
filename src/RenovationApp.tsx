import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  COLS,
  FLOOR_LABEL,
  PITCH_X,
  PITCH_Y,
  ROWS,
  SEAT_H,
  SEAT_W,
  SEAT_KIND_LABEL,
  buildNewVersion,
  deriveChanges,
  describeLanding,
  getLegacyVersion,
  landingOf,
  recordIntersectsView,
  sameLanding,
  type ChangeItem,
  type ChangeKind,
  type Floor,
  type Landing,
  type RenovationRecord,
} from './model/renovation';
import { renovationTelemetry } from './renovationTelemetry';
import { RenovationPane, type PaneHandle, type PaneVersion } from './components/RenovationPane';

/**
 * 看台改造复核台。
 *
 * - 旧版 / 新版并排，各自按“本版楼层 + 本版坐标”渲染与拖动；
 * - 点选任一资产（或变更列表）→ 两图各自按资产号解析落点并高亮；
 * - “确认当前视野变更”：把当前可见批次的变更连同新旧落点快照存入已确认记录；
 * - “修订资料”：只改变 A0001 的新版落点，仅把落点变化的那一把椅子确认退回。
 */

const STORAGE_PLAN = 'theatre-plan-rev';
const STORAGE_APPROVAL = 'theatre-plan-approval';

interface ApprovalEntry {
  id: string;
  kind: ChangeKind;
  old: Landing;
  new: Landing | null;
  snapshot: { updatedAt: number; at: string };
  seq: number;
}

interface Toast {
  text: string;
  tone: 'info' | 'success' | 'error';
}

type FilterKey = 'all' | ChangeKind | 'pending';

const loadApprovals = (): Record<string, ApprovalEntry> => {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_APPROVAL) || '{}');
    const out: Record<string, ApprovalEntry> = {};
    if (raw && typeof raw === 'object') {
      for (const [id, entry] of Object.entries(raw)) {
        const e = entry as ApprovalEntry;
        if (e && e.old && (e.new === null || e.new) && e.snapshot) out[id] = e;
      }
    }
    return out;
  } catch {
    return {};
  }
};

const loadRevised = (): boolean => {
  try {
    return localStorage.getItem(STORAGE_PLAN) === '1';
  } catch {
    return false;
  }
};

const saveState = (revised: boolean, approvals: Record<string, ApprovalEntry>) => {
  try {
    localStorage.setItem(STORAGE_PLAN, revised ? '1' : '0');
    localStorage.setItem(STORAGE_APPROVAL, JSON.stringify(approvals));
  } catch {
    // 存储不可用时仍保留内存状态。
  }
};

export default function RenovationApp() {
  const [revised, setRevised] = useState<boolean>(loadRevised);
  const [approvals, setApprovals] = useState<Record<string, ApprovalEntry>>(loadApprovals);
  const oldVersion = useMemo(() => getLegacyVersion(), []);
  const newVersion = useMemo(() => buildNewVersion(revised), [revised]);
  const changeData = useMemo(() => deriveChanges(oldVersion, newVersion), [oldVersion, newVersion]);
  const changeMap = useMemo(() => new Map(changeData.items.map((c) => [c.id, c])), [changeData]);
  const removedItems = useMemo(
    () =>
      changeData.items.filter(
        (c): c is ChangeItem => c.kind === 'removed',
      ),
    [changeData],
  );

  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterKey>('all');
  const [reviewMode, setReviewMode] = useState(false);
  const [viewer, setViewer] = useState(false);
  const [toast, setToast] = useState<Toast>({ text: '打开改造复核：点变更名或图上的高亮座位开始核对。', tone: 'info' });

  const oldRef = useRef<PaneHandle | null>(null);
  const newRef = useRef<PaneHandle | null>(null);
  const approvalSeq = useRef(
    Math.max(0, ...Object.values(loadApprovals()).map((a) => a.seq || 0)) + 1,
  );
  const approvalsRef = useRef(approvals);
  approvalsRef.current = approvals;
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selected;
  const revisedRef = useRef(revised);
  revisedRef.current = revised;
  // 同步的评审标记（避免 setState 异步落地前点选读到旧值）。
  const reviewModeRef = useRef(false);

  useEffect(() => {
    saveState(revised, approvals);
  }, [revised, approvals]);

  const oldRecord = selected ? oldVersion.byId.get(selected) ?? null : null;
  const newRecord = selected ? newVersion.byId.get(selected) ?? null : null;
  const selectedChange = selected ? changeMap.get(selected) ?? null : null;

  const selectAsset = useCallback(
    (id: string, opts?: { review?: boolean }) => {
      const t0 = performance.now();
      const oldRec = oldVersion.byId.get(id) ?? null;
      const newRec = newVersion.byId.get(id) ?? null;
      setSelected(id);
      setToast({ text: buildStatus(id, oldRec, newRec), tone: 'info' });
      const review = opts?.review ?? reviewModeRef.current;
      const outcome = {
        t0,
        old: oldRec ? landingOf(oldRec) : null,
        new: newRec ? landingOf(newRec) : null,
        review,
      };
      window.__RENOVATION_PICK__ = outcome;
      // 两图各自按资产号解析真实落点（新版绝不按旧座号反查）。
      const t1 = performance.now();
      oldRef.current?.focusLanding(oldRec ? landingOf(oldRec) : null);
      const t2 = performance.now();
      newRef.current?.focusLanding(newRec ? landingOf(newRec) : null, { review, id });
      const t3 = performance.now();
      renovationTelemetry.recordPick({
        id,
        old: oldRec ? landingOf(oldRec) : null,
        new: newRec ? landingOf(newRec) : null,
        comparisons: 2, // 两条索引各 O(1)：旧版按 id、新版按资产号
      });
      window.__RENOVATION_PICK__ = { ...outcome, focusDoneAt: t3, focusMs: t3 - t1 };
      reviewModeRef.current = false;
      void t2;
    },
    [oldVersion, newVersion],
  );

  const openReview = useCallback(() => {
    setViewer(true);
    reviewModeRef.current = true;
    renovationTelemetry.mark('open-review');
    const list = changeData.items;
    if (list.length > 0) {
      const first = list[0];
      setSelected((cur) => cur ?? first.id);
      const oldRec = oldVersion.byId.get(first.id)!;
      const newRec = newVersion.byId.get(first.id) ?? null;
      oldRef.current?.focusLanding(landingOf(oldRec));
      newRef.current?.focusLanding(newRec ? landingOf(newRec) : null, { review: true, id: first.id });
    }
    setToast({ text: `已打开改造复核：共 ${list.length} 项变更（改号/换位/撤除）。`, tone: 'success' });
  }, [changeData, newVersion, oldVersion]);

  useEffect(() => {
    if (!viewer) return;
    openReview();
    // 打开复核只做一次初始化（选中/定位第一个变更）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewer]);

  // 版本变化（如修订资料）后，把已选中资产的两图落点刷新到新版本（只重定位该资产）。
  useEffect(() => {
    const id = selectedRef.current;
    if (!id || !viewer) return;
    const oldRec = oldVersion.byId.get(id) ?? null;
    const newRec = newVersion.byId.get(id) ?? null;
    oldRef.current?.focusLanding(oldRec ? landingOf(oldRec) : null, { review: true, id });
    newRef.current?.focusLanding(newRec ? landingOf(newRec) : null, { review: true, id });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newVersion]);

  /** 当前两个视野中任一可见的变更（用于“确认当前视野变更”）。 */
  const visibleChanges = useCallback((): ChangeItem[] => {
    const views = [oldRef.current?.getView(), newRef.current?.getView()].filter(
      (v): v is { floor: Floor; x: number; y: number; w: number; h: number } => Boolean(v),
    );
    if (views.length === 0) return [];
    const out: ChangeItem[] = [];
    for (const item of changeData.items) {
      const rects = [item.old, item.new];
      const hit = rects.some((rec) => rec !== null && views.some((v) => recordIntersectsView(rec!, v)));
      if (hit) out.push(item);
    }
    return out;
  }, [changeData]);

  const confirmVisible = useCallback(() => {
    const t0 = performance.now();
    const batch = visibleChanges();
    if (batch.length === 0) {
      setToast({ text: '当前两侧视野内没有可确认的变更：请拖动或点变更名后再确认。', tone: 'error' });
      return;
    }
    const next = { ...approvalsRef.current };
    const now = new Date();
    const confirmed: string[] = [];
    for (const item of batch) {
      next[item.id] = {
        id: item.id,
        kind: item.kind,
        old: landingOf(item.old)!,
        new: landingOf(item.new),
        snapshot: { updatedAt: now.getTime(), at: now.toISOString() },
        seq: approvalSeq.current++,
      };
      confirmed.push(item.id);
    }
    setApprovals(next);
    renovationTelemetry.mark(`confirm:${batch.length}`);
    setToast({
      text: `已确认视野内 ${batch.length} 项变更：${confirmed.join('、')}。确认项保留新旧落点，可点“已确认”回看。`,
      tone: 'success',
    });
    window.__RENOVATION_LAST_CONFIRM__ = {
      ids: confirmed,
      old: Object.fromEntries(batch.map((b) => [b.id, landingOf(b.old)])),
      new: Object.fromEntries(batch.map((b) => [b.id, landingOf(b.new)])),
      elapsedMs: performance.now() - t0,
    };
  }, [visibleChanges]);

  const revise = useCallback(() => {
    if (revisedRef.current) {
      setToast({ text: '资料已是修订版：A0001 的新版落点未再变化。', tone: 'info' });
      return;
    }
    const nextApprovals = { ...approvalsRef.current };
    const affected: string[] = [];
    const previousVersion = newVersion;
    const nextVersion = buildNewVersion(true);
    // 只做变更名单内的比对（本次 5 项），找出新版落点会变化的资产。
    for (const item of changeData.items) {
      if (!(item.id in nextApprovals)) continue;
      const prevNew = previousVersion.byId.get(item.id) ?? null;
      const nextNew = nextVersion.byId.get(item.id) ?? null;
      if (!sameLanding(landingOf(nextNew), landingOf(prevNew))) affected.push(item.id);
    }
    for (const id of affected) delete nextApprovals[id];
    renovationTelemetry.revisions += 1;
    renovationTelemetry.mark(`revise:${affected.length}`);
    setApprovals(nextApprovals);
    setRevised(true);
    // 版本变化后由 [newVersion] 效应把当前选中资产重定位到修订后的真实落点。
    setToast({
      text: affected.length
        ? `已修订资料：A0001 新版落点变化，仅退回其确认（${affected.join('、')}）；其余确认保留。`
        : '已修订资料：无已确认项受影响。',
      tone: 'success',
    });
    window.__RENOVATION_REVISE__ = { affected, approvals: nextApprovals };
  }, [changeData, selectAsset]);

  const bookmarks = useMemo(() => {
    if (filter === 'pending') return Object.values(approvals).sort((a, b) => a.seq - b.seq);
    return changeData.items.filter((i) => (filter === 'all' ? true : i.kind === filter));
  }, [approvals, changeData, filter]);

  const pendingCount = changeData.items.filter((i) => !approvals[i.id]).length;

  // 验收遥测入口。
  useEffect(() => {
    window.__RENOVATION__ = {
      telemetry: renovationTelemetry,
      geometry: { ROWS, COLS, PITCH_X, PITCH_Y, SEAT_W, SEAT_H },
      getSelected: () => selectedRef.current,
      getApprovals: () => JSON.parse(JSON.stringify(approvalsRef.current)),
      getChanges: () => changeData.items.map((i) => ({ id: i.id, kind: i.kind, old: landingOf(i.old)!, new: landingOf(i.new) })),
      getRecord: (version, id) => {
        const rec = version === 'old' ? window.__RENOVATION_VERSIONS__?.old.byId.get(id) : window.__RENOVATION_VERSIONS__?.new.byId.get(id);
        return rec ? { ...rec } : null;
      },
      mark: (label) => renovationTelemetry.mark(label),
      since: (label) => renovationTelemetry.since(label),
      getStats: () => renovationTelemetry.snapshot(),
    };
  }, [changeData]);

  // 把版本索引暴露给控制台（只读，便于验收脚本按资产号核对）。
  useEffect(() => {
    window.__RENOVATION_VERSIONS__ = { old: oldVersion, new: newVersion };
  }, [oldVersion, newVersion]);

  const confirmedList = Object.values(approvals).sort((a, b) => a.seq - b.seq);

  return (
    <div className="review-shell">
      <header className="review-top">
        <h1>看台改造复核</h1>
        <div className="review-tools" role="group" aria-label="复核操作">
          <button id="open-review" type="button" className="primary" onClick={openReview}>
            改造复核
          </button>
          <button
            id="floor"
            type="button"
            onClick={() => {
              // 两图一起落到“另一层”：哪一图还停在 0 层就整体切到 1 层，否则回 0 层。
              const oldFloor = oldRef.current?.getView().floor ?? 0;
              const newFloor = newRef.current?.getView().floor ?? 0;
              const target: Floor = oldFloor === 0 || newFloor === 0 ? 1 : 0;
              oldRef.current?.setFloor(target, 'floor');
              newRef.current?.setFloor(target, 'floor');
            }}
          >
            换楼层
          </button>
          <button id="revise" type="button" onClick={revise}>
            修订资料
          </button>
          <button id="confirm" type="button" className="primary" onClick={confirmVisible}>
            确认当前视野变更<span className="badge">{pendingCount}</span>
          </button>
          <button id="history" type="button" onClick={() => setViewer((v) => !v)} aria-pressed={viewer}>
            已确认{confirmedList.length ? `（${confirmedList.length}）` : ''}
          </button>
        </div>
      </header>

      <div className="review-filters" role="group" aria-label="变更筛选">
        {(['all', 'renumber', 'moved', 'removed', 'pending'] as FilterKey[]).map((key) => (
          <button
            key={key}
            type="button"
            className={filter === key ? 'chip active' : 'chip'}
            onClick={() => setFilter(key)}
          >
            {key === 'all' ? '全部' : key === 'pending' ? '未确认' : SEAT_KIND_LABEL[key]}
          </button>
        ))}
        <span className="review-hint">点变更名或图上高亮的座位：两图各自按资产号解析新旧落点。</span>
      </div>

      <div id="assets" className="asset-list" aria-label="变更资产列表">
        {bookmarks.length === 0 ? (
          <span className="empty-hint">该筛选下暂无变更。</span>
        ) : (
          bookmarks.map((item) => {
            const entry = 'snapshot' in item ? (item as ApprovalEntry) : null;
            const change = entry ? changeMap.get(entry.id) ?? null : (item as ChangeItem);
            if (!change) return null;
            const approved = Boolean(approvals[change.id]);
            return (
              <button
                key={change.id}
                id={change.id}
                type="button"
                className={`asset ${change.kind} ${selected === change.id ? 'active' : ''} ${approved ? 'approved' : ''}`}
                data-kind={change.kind}
                data-approved={approved}
                onClick={() => {
                  setViewer(true);
                  selectAsset(change.id, { review: true });
                }}
              >
                <span className="asset-id">{change.id}</span>
                <span className={`kind kind-${change.kind}`}>{SEAT_KIND_LABEL[change.kind]}</span>
                <span className="route">
                  {describeLanding(landingOf(change.old))} → {describeLanding(landingOf(change.new))}
                </span>
                {approved ? <span className="tick" title="已确认">✓</span> : null}
              </button>
            );
          })
        )}
      </div>

      <div className="panes">
        <div className="pane-col">
          <div className="pane-head">旧版 · 本版楼层/坐标</div>
          <RenovationPane
            ref={oldRef}
            version={'old' as PaneVersion}
            data={oldVersion}
            changes={changeMap}
            hotId={selected}
            ghosts={[]}
            onPick={(id) => selectAsset(id)}
            initialFloor={0}
          />
        </div>
        <div className="pane-col">
          <div className="pane-head">新版 · 本版楼层/坐标</div>
          <RenovationPane
            ref={newRef}
            version={'new' as PaneVersion}
            data={newVersion}
            changes={changeMap}
            hotId={selected}
            ghosts={removedItems}
            onPick={(id) => selectAsset(id)}
            initialFloor={0}
          />
        </div>
      </div>

      <p id="status" className={`status tone-${toast.tone}`} role="status" aria-live="polite">
        {toast.text}
      </p>
      <p className="selected-readout">
        <span id="selected-id">{selected ?? '—'}</span>
        {selectedChange ? (
          <>
            <span className="dot" /> {SEAT_KIND_LABEL[selectedChange.kind]}
            <span className="dot" /> 旧：{describeLanding(landingOf(selectedChange.old))}
            <span className="dot" /> 新：{describeLanding(landingOf(selectedChange.new))}
            {approvals[selectedChange.id] ? <span className="tick">已确认</span> : null}
          </>
        ) : selected ? (
          <span className="muted">（无变更：两版落点相同）</span>
        ) : null}
      </p>

      <section id="approvals-panel" className="approvals" aria-label="已确认记录">
        <h2>已确认（保留新旧落点，可回看）</h2>
        <div id="approvals-list" className="approval-list">
          {confirmedList.length === 0 ? (
            <span className="empty-hint">尚无确认记录：拖到下一批变更后点“确认当前视野变更”。</span>
          ) : (
            confirmedList.map((entry) => {
              const current = changeMap.get(entry.id);
              const stale = !current || !sameLanding(landingOf(current.new), entry.new) || !sameLanding(landingOf(current.old), entry.old);
              return (
                <button
                  key={entry.id}
                  type="button"
                  className={`approval ${stale ? 'stale' : ''}`}
                  data-approval={entry.id}
                  onClick={() => {
                    setViewer(true);
                    selectAsset(entry.id, { review: true });
                  }}
                >
                  <span className="approval-id">{entry.id}</span>
                  <span className="kind">{SEAT_KIND_LABEL[entry.kind]}</span>
                  <span className="approval-route">
                    旧 {describeLanding(entry.old)} → 新 {describeLanding(entry.new)}
                  </span>
                  {stale ? <span className="stale-tag">落点已变</span> : <span className="tick">✓</span>}
                </button>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}

function buildStatus(id: string, oldRec: { floor: Floor; row: number; col: number; label: number } | null, newRec: { floor: Floor; row: number; col: number; label: number } | null): string {
  if (!newRec) return `${id} · 新版已撤除（旧落点 ${FLOOR_LABEL[oldRec!.floor]} 第${oldRec!.row + 1}排 ${oldRec!.label}号）`;
  if (!oldRec) return `${id} · 新版新增（新落点 ${FLOOR_LABEL[newRec.floor]} 第${newRec.row + 1}排 ${newRec.label}号）`;
  const same = sameLanding(
    { floor: oldRec.floor, row: oldRec.row, col: oldRec.col, label: oldRec.label },
    { floor: newRec.floor, row: newRec.row, col: newRec.col, label: newRec.label },
  );
  if (same) return `${id} · 两版落点相同（${FLOOR_LABEL[oldRec.floor]} 第${oldRec.row + 1}排 ${oldRec.label}号）`;
  return `${id} · ${FLOOR_LABEL[oldRec.floor]} 第${oldRec.row + 1}排 ${oldRec.label}号 → ${FLOOR_LABEL[newRec.floor]} 第${newRec.row + 1}排 ${newRec.label}号`;
}
