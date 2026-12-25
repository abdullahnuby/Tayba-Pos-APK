// Floating assistant button geometry (Abdullah, 2026-12-25): visible in
// every section, draggable to wherever suits the hand, remembered per
// device, never covering the bottom bar / POS center button, and a drag
// must never open the assistant by accident. Pure functions, unit-tested.

export interface FabPos { x: number; y: number }
export interface FabViewport { width: number; height: number }

export const FAB_SIZE = 56
/** Header height the button must stay below. */
export const FAB_TOP_SAFE = 64
/** Mobile bottom nav height the button must stay above. */
export const FAB_BOTTOM_SAFE = 96
const MARGIN = 10
export const FAB_STORAGE_KEY = 'kayan-ops-fab-pos'

export function defaultFabPos(vp: FabViewport): FabPos {
  // Bottom inline-end corner (left in RTL), above the bottom bar.
  return clampFabPos(
    { x: MARGIN, y: vp.height - FAB_BOTTOM_SAFE - FAB_SIZE - 16 }, vp)
}

export function clampFabPos(pos: FabPos, vp: FabViewport): FabPos {
  const maxX = Math.max(MARGIN, vp.width - FAB_SIZE - MARGIN)
  const maxY = Math.max(FAB_TOP_SAFE, vp.height - FAB_BOTTOM_SAFE - FAB_SIZE)
  return {
    x: Math.min(Math.max(MARGIN, Math.round(pos.x)), maxX),
    y: Math.min(Math.max(FAB_TOP_SAFE, Math.round(pos.y)), maxY),
  }
}

/** A press that moved less than this is a tap (open); more is a drag. */
export const FAB_DRAG_THRESHOLD = 6
export function isFabDrag(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) >= FAB_DRAG_THRESHOLD
}

export function parseFabPos(raw: string | null, vp: FabViewport): FabPos {
  try {
    const j = raw ? JSON.parse(raw) : null
    if (j && Number.isFinite(j.x) && Number.isFinite(j.y))
      return clampFabPos({ x: j.x, y: j.y }, vp)
  } catch { /* corrupted storage falls back to default */ }
  return defaultFabPos(vp)
}

export function loadFabPos(vp: FabViewport): FabPos {
  try { return parseFabPos(localStorage.getItem(FAB_STORAGE_KEY), vp) }
  catch { return defaultFabPos(vp) }
}

export function saveFabPos(pos: FabPos): void {
  try { localStorage.setItem(FAB_STORAGE_KEY, JSON.stringify(pos)) } catch { /* private mode */ }
}

export function clearFabPos(): void {
  try { localStorage.removeItem(FAB_STORAGE_KEY) } catch { /* ignore */ }
}
