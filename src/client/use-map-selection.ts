/**
 * 地图交互模式与跨图层选中态管理 Hook（纯前端状态 + 集合运算，无宿主/Node 依赖）。
 *
 * 职责：
 * - 管理互斥交互模式：`pan`（默认平移）| `select-point` | `select-box` | `select-lasso`；
 * - 管理多图层选中集 `MapSelectionState`（普通物化层 `rowIndices` + DuckDB 大层 `rids`/`serverSelectionId` + 预览要素）；
 * - 提供标准 4 种集合运算（`new` / `add` / `remove` / `subset`）与跨图层高亮 FeatureCollection 汇总；
 * - 图层被移除时自动清理失效选中项；清空选择时默认将鼠标复位为 `pan`。
 */
import { useCallback, useMemo, useRef, useState, type MutableRefObject } from 'react'
import type { Feature, FeatureCollection } from 'geojson'

/** 地图左侧工具条控制的鼠标交互模式。 */
export type MapInteractionMode = 'pan' | 'select-point' | 'select-box' | 'select-lasso'

/** 空间选择子模式（默认单击点选）。 */
export type SpatialSelectMode = 'select-point' | 'select-box' | 'select-lasso'

/** RustGIS 4 种集合选择类型。 */
export type SelectionCombineMode = 'new' | 'add' | 'remove' | 'subset'

/** 单个图层的选中集记录。 */
export interface LayerSelection {
  layerId: string
  layerName: string
  /** 物化图层：layer.geojson.features 的 0-based 去重升序下标。 */
  rowIndices?: number[]
  /** DuckDB 未物化大图层：__rid 去重升序列表。 */
  rids?: number[]
  /** 超大选区时后端保存在 WebgisState 中的令牌 ID。 */
  serverSelectionId?: string
  /** 真实命中总数（可能大于 previewFeatures.length）。 */
  totalCount: number
  /** 选中要素预览（标准 WGS-84 完整几何，用于高亮与底部属性表，大图层通常截断到 2,000）。 */
  previewFeatures?: Feature[]
  /** 所属图层渲染器（用于把高亮精准路由到 MapLibre 或 Deck.gl）。 */
  renderer?: 'maplibre' | 'deck'
}

/** 全局跨图层选中集状态。 */
export interface MapSelectionState {
  byLayer: Record<string, LayerSelection>
  totalSelected: number
  rev: number
}

const EMPTY_SELECTION_STATE: MapSelectionState = {
  byLayer: {},
  totalSelected: 0,
  rev: 0,
}

/** 数值数组去重并升序排列。 */
export function sortUniqueNums(nums: readonly number[]): number[] {
  if (nums.length <= 1) return nums.filter((n) => Number.isInteger(n) && n >= 0)
  const set = new Set<number>()
  for (const n of nums) {
    if (Number.isInteger(n) && n >= 0) set.add(n)
  }
  return [...set].sort((a, b) => a - b)
}

/** 并集（升序去重）。 */
export function mergeSortedUnique(a: readonly number[], b: readonly number[]): number[] {
  return sortUniqueNums([...a, ...b])
}

/** 差集 a \ b（升序去重）。 */
export function diffSorted(a: readonly number[], b: readonly number[]): number[] {
  if (a.length === 0) return []
  if (b.length === 0) return sortUniqueNums(a)
  const removeSet = new Set(b)
  return sortUniqueNums(a.filter((n) => !removeSet.has(n)))
}

/** 交集 a ∩ b（升序去重）。 */
export function intersectSorted(a: readonly number[], b: readonly number[]): number[] {
  if (a.length === 0 || b.length === 0) return []
  const bSet = new Set(b)
  return sortUniqueNums(a.filter((n) => bSet.has(n)))
}

/** 按 4 种集合选择类型合并下标数组。 */
export function applyIndexSetOp(
  prev: readonly number[],
  incoming: readonly number[],
  op: SelectionCombineMode,
): number[] {
  switch (op) {
    case 'new':
      return sortUniqueNums(incoming)
    case 'add':
      return mergeSortedUnique(prev, incoming)
    case 'remove':
      return diffSorted(prev, incoming)
    case 'subset':
      return intersectSorted(prev, incoming)
  }
}

/** 为 Feature 生成尽量稳定的键（用于合并 previewFeatures 去重）。 */
function previewFeatureKey(f: Feature, fallbackIdx: number): string {
  const props = f.properties as Record<string, unknown> | null | undefined
  if (props && typeof props.__i === 'number') return `i:${props.__i}`
  if (props && typeof props.__rid === 'number') return `r:${props.__rid}`
  if (f.id != null) return `id:${String(f.id)}`
  return `k:${fallbackIdx}`
}

/** 合并两份 previewFeatures（按 __i / __rid / id 去重，保持上限）。 */
function mergePreviewFeatures(
  prev: readonly Feature[] | undefined,
  incoming: readonly Feature[] | undefined,
  op: SelectionCombineMode,
  cap = 2000,
): Feature[] | undefined {
  if (!prev && !incoming) return undefined
  const prevArr = prev ?? []
  const incArr = incoming ?? []
  if (op === 'new') return incArr.slice(0, cap)
  if (op === 'add') {
    const seen = new Set<string>()
    const out: Feature[] = []
    for (let i = 0; i < prevArr.length && out.length < cap; i++) {
      const f = prevArr[i]!
      const k = previewFeatureKey(f, i)
      if (!seen.has(k)) { seen.add(k); out.push(f) }
    }
    for (let i = 0; i < incArr.length && out.length < cap; i++) {
      const f = incArr[i]!
      const k = previewFeatureKey(f, prevArr.length + i)
      if (!seen.has(k)) { seen.add(k); out.push(f) }
    }
    return out
  }
  if (op === 'remove') {
    const removeKeys = new Set(incArr.map((f, i) => previewFeatureKey(f, i)))
    return prevArr.filter((f, i) => !removeKeys.has(previewFeatureKey(f, i))).slice(0, cap)
  }
  // subset
  const keepKeys = new Set(incArr.map((f, i) => previewFeatureKey(f, i)))
  return prevArr.filter((f, i) => keepKeys.has(previewFeatureKey(f, i))).slice(0, cap)
}

/** 递归收集 FeatureCollection 中全部坐标，计算 [west, south, east, north] 外接框。 */
export function computeSelectionBbox(fc: FeatureCollection): [number, number, number, number] | null {
  let minLng = Infinity
  let minLat = Infinity
  let maxLng = -Infinity
  let maxLat = -Infinity

  const visitCoord = (c: unknown): void => {
    if (!Array.isArray(c) || c.length < 2) return
    const lng = Number(c[0])
    const lat = Number(c[1])
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return
    if (lng < minLng) minLng = lng
    if (lng > maxLng) maxLng = lng
    if (lat < minLat) minLat = lat
    if (lat > maxLat) maxLat = lat
  }

  const visitGeom = (g: unknown): void => {
    if (!g || typeof g !== 'object') return
    const obj = g as { type?: string; coordinates?: unknown; geometries?: unknown[] }
    switch (obj.type) {
      case 'Point':
        visitCoord(obj.coordinates)
        break
      case 'MultiPoint':
      case 'LineString':
        if (Array.isArray(obj.coordinates)) obj.coordinates.forEach(visitCoord)
        break
      case 'MultiLineString':
      case 'Polygon':
        if (Array.isArray(obj.coordinates)) {
          for (const ring of obj.coordinates) {
            if (Array.isArray(ring)) ring.forEach(visitCoord)
          }
        }
        break
      case 'MultiPolygon':
        if (Array.isArray(obj.coordinates)) {
          for (const poly of obj.coordinates) {
            if (Array.isArray(poly)) {
              for (const ring of poly) {
                if (Array.isArray(ring)) ring.forEach(visitCoord)
              }
            }
          }
        }
        break
      case 'GeometryCollection':
        if (Array.isArray(obj.geometries)) obj.geometries.forEach(visitGeom)
        break
    }
  }

  for (const f of fc.features) {
    if (f?.geometry) visitGeom(f.geometry)
  }
  return minLng === Infinity ? null : [minLng, minLat, maxLng, maxLat]
}

function recount(byLayer: Record<string, LayerSelection>, nextRev: number): MapSelectionState {
  let totalSelected = 0
  const cleaned: Record<string, LayerSelection> = {}
  for (const [id, sel] of Object.entries(byLayer)) {
    if (sel.totalCount <= 0) continue
    cleaned[id] = sel
    totalSelected += sel.totalCount
  }
  return { byLayer: cleaned, totalSelected, rev: nextRev }
}

export interface HighlightSplit {
  maplibreFC: FeatureCollection
  deckFC: FeatureCollection
  allFC: FeatureCollection
}

export interface UseMapSelectionReturn {
  mode: MapInteractionMode
  modeRef: MutableRefObject<MapInteractionMode>
  lastSpatialMode: SpatialSelectMode
  selection: MapSelectionState
  selectionRef: MutableRefObject<MapSelectionState>
  setMode: (next: MapInteractionMode) => void
  activateSpatial: (subMode?: SpatialSelectMode) => void
  /**
   * 写入单个图层的选择结果。
   * - `alreadyCombined = true`：后端已完成集合运算（如 POST /webgis/select-attr），直接覆盖该图层条目；
   * - `alreadyCombined = false`（默认）：前端按 `combineMode` 与该图层既有选中集做并/差/交运算；
   * - `replaceAll = true`：当 `combineMode === 'new'` 时先清空其他图层。
   */
  applyLayerSelection: (
    incoming: LayerSelection,
    options?: { combineMode?: SelectionCombineMode; alreadyCombined?: boolean; replaceAll?: boolean },
  ) => void
  /** 批量应用多图层空间选择结果（点选/拉框/套索命中多个可见图层）。 */
  applyBatchSelection: (
    updates: readonly LayerSelection[],
    combineMode: 'new' | 'add' | 'remove',
  ) => void
  /** 清空所有图层的选中要素，并默认把鼠标模式重置回默认平移（pan）。 */
  clearSelection: (options?: { resetMode?: boolean; onClearTokens?: (tokenIds: string[]) => void }) => void
  /** 移除已删除图层的选中项（在图层列表变更时调用）。 */
  pruneRemovedLayers: (validLayerIds: ReadonlySet<string>) => void
  /** 返回所有有选中要素的图层列表（按 layers 顺序优先）。 */
  getSelectedLayers: (layerOrder?: readonly string[]) => LayerSelection[]
  /** 汇总用于渲染高亮的 GeoJSON（按 MapLibre / Deck 分流，支持从客户端缓存按 rowIndex 取完整几何）。 */
  buildHighlightCollections: (
    resolveFeature?: (layerId: string, rowIndex: number) => Feature | null,
    maxPerRenderer?: number,
  ) => HighlightSplit
}

export function useMapSelection(): UseMapSelectionReturn {
  const [mode, setModeState] = useState<MapInteractionMode>('pan')
  const modeRef = useRef<MapInteractionMode>('pan')
  const [lastSpatialMode, setLastSpatialMode] = useState<SpatialSelectMode>('select-point')
  const lastSpatialRef = useRef<SpatialSelectMode>('select-point')

  const [selection, setSelection] = useState<MapSelectionState>(EMPTY_SELECTION_STATE)
  const selectionRef = useRef<MapSelectionState>(EMPTY_SELECTION_STATE)

  const setMode = useCallback((next: MapInteractionMode): void => {
    modeRef.current = next
    setModeState(next)
    if (next !== 'pan') {
      lastSpatialRef.current = next
      setLastSpatialMode(next)
    }
  }, [])

  const activateSpatial = useCallback((subMode?: SpatialSelectMode): void => {
    const target = subMode ?? lastSpatialRef.current
    setMode(target)
  }, [setMode])

  const updateSelection = useCallback((updater: (prev: MapSelectionState) => MapSelectionState): void => {
    setSelection((prev) => {
      const next = updater(prev)
      selectionRef.current = next
      return next
    })
  }, [])

  const applyLayerSelection = useCallback((
    incoming: LayerSelection,
    options?: { combineMode?: SelectionCombineMode; alreadyCombined?: boolean; replaceAll?: boolean },
  ): void => {
    const combineMode = options?.combineMode ?? 'new'
    const alreadyCombined = options?.alreadyCombined ?? false
    const replaceAll = options?.replaceAll ?? false

    updateSelection((prev) => {
      const nextByLayer: Record<string, LayerSelection> = (replaceAll && combineMode === 'new')
        ? {}
        : { ...prev.byLayer }

      if (alreadyCombined) {
        if (incoming.totalCount > 0) {
          nextByLayer[incoming.layerId] = {
            ...incoming,
            ...(incoming.rowIndices ? { rowIndices: sortUniqueNums(incoming.rowIndices) } : {}),
            ...(incoming.rids ? { rids: sortUniqueNums(incoming.rids) } : {}),
          }
        } else {
          delete nextByLayer[incoming.layerId]
        }
        return recount(nextByLayer, prev.rev + 1)
      }

      const existing = nextByLayer[incoming.layerId]
      // 有 rowIndices 走普通物化层集合运算
      if (incoming.rowIndices !== undefined || existing?.rowIndices !== undefined) {
        const mergedRows = applyIndexSetOp(existing?.rowIndices ?? [], incoming.rowIndices ?? [], combineMode)
        if (mergedRows.length === 0) {
          delete nextByLayer[incoming.layerId]
        } else {
          nextByLayer[incoming.layerId] = {
            layerId: incoming.layerId,
            layerName: incoming.layerName || existing?.layerName || incoming.layerId,
            rowIndices: mergedRows,
            totalCount: mergedRows.length,
            previewFeatures: mergePreviewFeatures(existing?.previewFeatures, incoming.previewFeatures, combineMode),
            renderer: incoming.renderer ?? existing?.renderer,
          }
        }
        return recount(nextByLayer, prev.rev + 1)
      }

      // DuckDB 大图层（rids 或 serverSelectionId）
      if (incoming.serverSelectionId) {
        if (incoming.totalCount > 0) nextByLayer[incoming.layerId] = incoming
        else delete nextByLayer[incoming.layerId]
        return recount(nextByLayer, prev.rev + 1)
      }

      const mergedRids = applyIndexSetOp(existing?.rids ?? [], incoming.rids ?? [], combineMode)
      if (mergedRids.length === 0) {
        delete nextByLayer[incoming.layerId]
      } else {
        nextByLayer[incoming.layerId] = {
          layerId: incoming.layerId,
          layerName: incoming.layerName || existing?.layerName || incoming.layerId,
          rids: mergedRids,
          totalCount: mergedRids.length,
          previewFeatures: mergePreviewFeatures(existing?.previewFeatures, incoming.previewFeatures, combineMode),
          renderer: incoming.renderer ?? existing?.renderer ?? 'deck',
        }
      }
      return recount(nextByLayer, prev.rev + 1)
    })
  }, [updateSelection])

  const applyBatchSelection = useCallback((
    updates: readonly LayerSelection[],
    combineMode: 'new' | 'add' | 'remove',
  ): void => {
    updateSelection((prev) => {
      const nextByLayer: Record<string, LayerSelection> = combineMode === 'new' ? {} : { ...prev.byLayer }
      for (const incoming of updates) {
        const existing = nextByLayer[incoming.layerId]
        if (incoming.serverSelectionId) {
          if (incoming.totalCount > 0) nextByLayer[incoming.layerId] = incoming
          else delete nextByLayer[incoming.layerId]
          continue
        }
        if (incoming.rowIndices !== undefined || existing?.rowIndices !== undefined) {
          const mergedRows = applyIndexSetOp(existing?.rowIndices ?? [], incoming.rowIndices ?? [], combineMode)
          if (mergedRows.length === 0) {
            delete nextByLayer[incoming.layerId]
          } else {
            nextByLayer[incoming.layerId] = {
              layerId: incoming.layerId,
              layerName: incoming.layerName || existing?.layerName || incoming.layerId,
              rowIndices: mergedRows,
              totalCount: mergedRows.length,
              previewFeatures: mergePreviewFeatures(existing?.previewFeatures, incoming.previewFeatures, combineMode),
              renderer: incoming.renderer ?? existing?.renderer,
            }
          }
          continue
        }
        const mergedRids = applyIndexSetOp(existing?.rids ?? [], incoming.rids ?? [], combineMode)
        if (mergedRids.length === 0) {
          delete nextByLayer[incoming.layerId]
        } else {
          nextByLayer[incoming.layerId] = {
            layerId: incoming.layerId,
            layerName: incoming.layerName || existing?.layerName || incoming.layerId,
            rids: mergedRids,
            totalCount: mergedRids.length,
            previewFeatures: mergePreviewFeatures(existing?.previewFeatures, incoming.previewFeatures, combineMode),
            renderer: incoming.renderer ?? existing?.renderer ?? 'deck',
          }
        }
      }
      return recount(nextByLayer, prev.rev + 1)
    })
  }, [updateSelection])

  const clearSelection = useCallback((
    options?: { resetMode?: boolean; onClearTokens?: (tokenIds: string[]) => void },
  ): void => {
    const resetMode = options?.resetMode ?? true
    const prevTokens: string[] = []
    for (const sel of Object.values(selectionRef.current.byLayer)) {
      if (sel.serverSelectionId) prevTokens.push(sel.serverSelectionId)
    }
    updateSelection((prev) => ({
      byLayer: {},
      totalSelected: 0,
      rev: prev.rev + 1,
    }))
    if (resetMode) setMode('pan')
    if (prevTokens.length > 0) options?.onClearTokens?.(prevTokens)
  }, [setMode, updateSelection])

  const pruneRemovedLayers = useCallback((validLayerIds: ReadonlySet<string>): void => {
    updateSelection((prev) => {
      const keys = Object.keys(prev.byLayer)
      if (keys.every((id) => validLayerIds.has(id))) return prev
      const nextByLayer: Record<string, LayerSelection> = {}
      for (const id of keys) {
        if (validLayerIds.has(id)) nextByLayer[id] = prev.byLayer[id]!
      }
      return recount(nextByLayer, prev.rev + 1)
    })
  }, [updateSelection])

  const getSelectedLayers = useCallback((layerOrder?: readonly string[]): LayerSelection[] => {
    const byLayer = selectionRef.current.byLayer
    const out: LayerSelection[] = []
    const seen = new Set<string>()
    if (layerOrder) {
      for (const id of layerOrder) {
        const sel = byLayer[id]
        if (sel && sel.totalCount > 0) {
          out.push(sel)
          seen.add(id)
        }
      }
    }
    for (const sel of Object.values(byLayer)) {
      if (!seen.has(sel.layerId) && sel.totalCount > 0) out.push(sel)
    }
    return out
  }, [])

  const buildHighlightCollections = useCallback((
    resolveFeature?: (layerId: string, rowIndex: number) => Feature | null,
    maxPerRenderer = 5000,
  ): HighlightSplit => {
    const maplibreFeats: Feature[] = []
    const deckFeats: Feature[] = []
    const allFeats: Feature[] = []

    for (const sel of Object.values(selectionRef.current.byLayer)) {
      if (sel.totalCount <= 0) continue
      const target = sel.renderer === 'deck' ? deckFeats : maplibreFeats
      const remaining = Math.max(0, maxPerRenderer - target.length)
      if (remaining === 0) continue

      let added = 0
      if (sel.rowIndices && sel.rowIndices.length > 0 && resolveFeature) {
        for (const idx of sel.rowIndices) {
          if (added >= remaining) break
          const feat = resolveFeature(sel.layerId, idx)
          if (feat?.geometry) {
            target.push(feat)
            allFeats.push(feat)
            added++
          }
        }
      }
      if (added === 0 && sel.previewFeatures && sel.previewFeatures.length > 0) {
        for (const feat of sel.previewFeatures) {
          if (added >= remaining) break
          if (feat?.geometry) {
            target.push(feat)
            allFeats.push(feat)
            added++
          }
        }
      }
    }

    return {
      maplibreFC: { type: 'FeatureCollection', features: maplibreFeats },
      deckFC: { type: 'FeatureCollection', features: deckFeats },
      allFC: { type: 'FeatureCollection', features: allFeats },
    }
  }, [])

  return useMemo(() => ({
    mode,
    modeRef,
    lastSpatialMode,
    selection,
    selectionRef,
    setMode,
    activateSpatial,
    applyLayerSelection,
    applyBatchSelection,
    clearSelection,
    pruneRemovedLayers,
    getSelectedLayers,
    buildHighlightCollections,
  }), [
    mode,
    lastSpatialMode,
    selection,
    setMode,
    activateSpatial,
    applyLayerSelection,
    applyBatchSelection,
    clearSelection,
    pruneRemovedLayers,
    getSelectedLayers,
    buildHighlightCollections,
  ])
}
