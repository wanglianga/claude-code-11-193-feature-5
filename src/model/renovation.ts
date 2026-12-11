/**
 * 看台改造复核的领域模型（纯函数，无 React 依赖）。
 *
 * 两个版本共用同一份 9120 件资产的资产号（A0001…A9120）：
 *  - 旧版：楼下/楼上各 38 排 × 120 座，资产 A0001–A4560 在楼下、A4561–A9120 在楼上；
 *  - 新版：逐资产按资产号套用改造补丁；补丁为 null 表示该椅子被撤除。
 *
 * 关键点：新版落点必须按“资产号”解析，不能按“楼座/排/座号”反查。
 * 例如旧 A0002 的座号会被另一把椅子 A0003 占用，两者是不同资产，
 * 复核 A0002 时新版高亮应落在 A0002 的新落点，而不是旧座号上的 A0003。
 *
 * 两个版本各自使用本版的楼层与坐标（含跨层迁移），渲染与定位互不共用。
 */

export const ROWS = 38;
export const COLS = 120;
export const FLOOR_SIZE = ROWS * COLS; // 4560
export const POPULATION = FLOOR_SIZE * 2; // 9120

/** 与复现附件 renovation 基线一致的格距与座位尺寸（px）。 */
export const PITCH_X = 25;
export const PITCH_Y = 23;
export const SEAT_W = 24;
export const SEAT_H = 21;
export const OVERSCAN = 2;

export type Floor = 0 | 1;

export interface RenovationRecord {
  id: string;
  floor: Floor;
  row: number;
  col: number; // 允许小数：迁移后的椅子可落在两列之间，表示偏离原格位
  label: number;
}

export interface RenovationVersion {
  records: RenovationRecord[];
  byId: Map<string, RenovationRecord>;
  /** rows[floor][row] = 该排全部资产（按 x 坐标升序，便于二分取视口窗口）。 */
  rows: RenovationRecord[][][];
  counts: [number, number];
}

export type ChangeKind = 'renumber' | 'moved' | 'removed';

export interface ChangeItem {
  id: string;
  kind: ChangeKind;
  old: RenovationRecord;
  new: RenovationRecord | null;
}

const assetId = (index0: number): string => `A${String(index0 + 1).padStart(4, '0')}`;

const BASE_PATCH: Record<string, Partial<RenovationRecord> | null> = {
  // 原位改号：位置完全不动，只换显示座号。
  A0001: { label: 201 },
  // 跨层迁移：楼下第 1 排第 2 号迁到楼上第 4 排（座号同时改为 206）。
  A0002: { floor: 1, row: 3, col: 5.4, label: 206 },
  // 迁移并改号：落到旧 A0002 的位置，接着占用“2 号”——同号换椅样本。
  A0003: { row: 0, col: 1, label: 2 },
  // 撤除：新版没有这把椅子。
  A0004: null,
  // 楼上原位改号。
  A4810: { label: 207 },
};

/** “修订资料”只改 A0001 的新版落点：从原位改号变成同层迁移。 */
const REVISED_PATCH: Record<string, Partial<RenovationRecord> | null> = {
  A0001: { label: 201, row: 1, col: 1.4 },
};

function patchFor(revised: boolean): Record<string, Partial<RenovationRecord> | null> {
  if (!revised) return BASE_PATCH;
  return { ...BASE_PATCH, A0001: REVISED_PATCH.A0001 };
}

export function buildLegacy(): RenovationRecord[] {
  const records: RenovationRecord[] = [];
  for (let i = 0; i < POPULATION; i += 1) {
    const floor = (i < FLOOR_SIZE ? 0 : 1) as Floor;
    const within = i % FLOOR_SIZE;
    const col = within % COLS;
    records.push({
      id: assetId(i),
      floor,
      row: Math.floor(within / COLS),
      col,
      label: col + 1,
    });
  }
  return records;
}

export const LEGACY_RECORDS = buildLegacy();

function indexVersion(records: RenovationRecord[]): RenovationVersion {
  const byId = new Map<string, RenovationRecord>();
  const rows: RenovationRecord[][][] = [
    Array.from({ length: ROWS }, () => []),
    Array.from({ length: ROWS }, () => []),
  ];
  const counts: [number, number] = [0, 0];
  for (const record of records) {
    byId.set(record.id, record);
    rows[record.floor][record.row].push(record);
    counts[record.floor] += 1;
  }
  for (const floorRows of rows) {
    for (const row of floorRows) row.sort((a, b) => a.col - b.col || a.id.localeCompare(b.id));
  }
  return { records, byId, rows, counts };
}

const LEGACY_VERSION = indexVersion(LEGACY_RECORDS);

export function getLegacyVersion(): RenovationVersion {
  return LEGACY_VERSION;
}

/** 按资产号构建新版；revised=true 时只改变 A0001 的新版落点。 */
export function buildNewVersion(revised: boolean): RenovationVersion {
  const patch = patchFor(revised);
  const records: RenovationRecord[] = [];
  for (const legacy of LEGACY_RECORDS) {
    if (!(legacy.id in patch)) {
      records.push({ ...legacy });
      continue;
    }
    const next = patch[legacy.id];
    if (next === null) continue; // 撤除
    records.push({ ...legacy, ...next });
  }
  return indexVersion(records);
}

/**
 * 逐资产比对两个版本，得出变更名单。返回 comparisons 供遥测记录
 * “为变更计算实际扫描的座位数”（每轮复核复用索引，不再重扫全场）。
 */
export function deriveChanges(
  oldVersion: RenovationVersion,
  newVersion: RenovationVersion,
): { items: ChangeItem[]; comparisons: number } {
  const items: ChangeItem[] = [];
  let comparisons = 0;
  for (const old of oldVersion.records) {
    comparisons += 1;
    const next = newVersion.byId.get(old.id) ?? null;
    if (!next) {
      items.push({ id: old.id, kind: 'removed', old, new: null });
      continue;
    }
    const moved =
      next.floor !== old.floor || next.row !== old.row || next.col !== old.col;
    if (moved) {
      items.push({ id: old.id, kind: 'moved', old, new: next });
    } else if (next.label !== old.label) {
      items.push({ id: old.id, kind: 'renumber', old, new: next });
    }
  }
  return { items, comparisons };
}

export const SEAT_KIND_LABEL: Record<ChangeKind, string> = {
  renumber: '原位改号',
  moved: '换位',
  removed: '撤除',
};

export const FLOOR_LABEL: Record<Floor, string> = { 0: '楼下', 1: '楼上' };

export interface Landing {
  floor: Floor;
  row: number;
  col: number;
  label: number;
}

export function landingOf(record: RenovationRecord | null): Landing | null {
  if (!record) return null;
  return { floor: record.floor, row: record.row, col: record.col, label: record.label };
}

export function sameLanding(a: Landing | null, b: Landing | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.floor === b.floor && a.row === b.row && a.col === b.col && a.label === b.label
  );
}

export function describeLanding(landing: Landing | null): string {
  if (!landing) return '已撤除';
  return `${FLOOR_LABEL[landing.floor]} 第${landing.row + 1}排 ${landing.label}号`;
}

export interface Viewport {
  floor: Floor;
  x: number;
  y: number;
  w: number;
  h: number;
}

export const seatLeft = (record: RenovationRecord): number => record.col * PITCH_X;
export const seatTop = (record: RenovationRecord): number => record.row * PITCH_Y;

/** 椅子矩形是否与视口有正面积交集（用于“当前视野中的变更”）。 */
export function recordIntersectsView(record: RenovationRecord, view: Viewport): boolean {
  if (record.floor !== view.floor) return false;
  const left = seatLeft(record);
  const top = seatTop(record);
  return (
    left < view.x + view.w &&
    left + SEAT_W > view.x &&
    top < view.y + view.h &&
    top + SEAT_H > view.y
  );
}

export interface WindowSeats {
  records: RenovationRecord[];
  computed: number;
  r0: number;
  r1: number;
}

/**
 * 二分取视口窗口内的座位：只处理窗口中的座位，不扫描整层 4560 座。
 * computed = 实际参与渲染计算（进入虚拟窗口）的座位数。
 */
export function computeWindow(
  version: RenovationVersion,
  view: Viewport,
  overscan = OVERSCAN,
): WindowSeats {
  const padX = overscan * PITCH_X;
  const padY = overscan * PITCH_Y;
  const r0 = Math.max(0, Math.floor((view.y - padY) / PITCH_Y));
  const r1 = Math.min(ROWS - 1, Math.ceil((view.y + view.h + padY) / PITCH_Y) - 1);
  const x0 = view.x - padX;
  const x1 = view.x + view.w + padX;
  const records: RenovationRecord[] = [];
  let computed = 0;
  if (view.floor !== 0 && view.floor !== 1) return { records, computed, r0, r1 };
  const rows = version.rows[view.floor];
  for (let r = r0; r <= r1; r += 1) {
    const row = rows[r];
    // 行内按 x 升序，二分定位视口左右边界。
    let lo = 0;
    let hi = row.length;
    const startX = x0 - SEAT_W;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (seatLeft(row[mid]) < startX) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < row.length; i += 1) {
      const record = row[i];
      const left = seatLeft(record);
      if (left > x1) break;
      computed += 1;
      if (left + SEAT_W >= x0 && left <= x1) records.push(record);
    }
  }
  return { records, computed, r0, r1 };
}

export const contentWidth = COLS * PITCH_X;
export const contentHeight = ROWS * PITCH_Y;
