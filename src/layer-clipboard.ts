/**
 * 进程级全局图层剪贴板（支持同会话与跨会话粘贴，切换会话不清空）+ 图层元数据探测工具。
 */
import type { FeatureCollection } from 'geojson'
import { makeResultLayer, type DisplayMode, type GisLayer, type RasterLayerSpec } from './geo-processing.js'
import type { WebgisState } from './session-state.js'

export interface LayerClipboardEntry {
  name: string
  mode: DisplayMode
  source: string
  color: string
  fillColor?: string
  pointRadius?: number
  pointStrokeWidth?: number
  cluster: boolean
  modeParams?: Record<string, number>
  visualStyle?: GisLayer['visualStyle']
  thematic?: GisLayer['thematic']
  chartSymbol?: GisLayer['chartSymbol']
  raster?: RasterLayerSpec
  geojson: FeatureCollection
  copiedAt: number
}

export interface LayerClipboardSummary {
  hasItem: boolean
  name?: string
  mode?: DisplayMode
}

export interface LayerFieldMeta {
  name: string
  type: string
  sample: string
}

export interface LayerMetadataResponse {
  id: string
  name: string
  source: string
  mode: DisplayMode
  geometryTypes: string[]
  featureCount: number
  totalCount: number
  materialized: boolean
  crs: string
  bbox: [number, number, number, number] | null
  groupId?: string
  raster?: RasterLayerSpec
  tile3d?: GisLayer['tile3d']
  fields: LayerFieldMeta[]
}

let globalClipboard: LayerClipboardEntry | null = null
let copyLayerSeq = 0

function deepClone<T>(v: T): T {
  return structuredClone(v)
}

/** 将指定图层深拷贝到进程级全局剪贴板（不依赖原图层或原会话的 DuckDB 句柄，跨会话安全）。 */
export function copyLayerToClipboard(layer: GisLayer): LayerClipboardSummary {
  if (layer.mode === 'tile3d') {
    throw new Error('3D Tiles 图层暂不支持复制粘贴')
  }
  globalClipboard = {
    name: layer.name,
    mode: layer.mode,
    source: layer.source,
    color: layer.color,
    ...(layer.fillColor !== undefined ? { fillColor: layer.fillColor } : {}),
    ...(layer.pointRadius !== undefined ? { pointRadius: layer.pointRadius } : {}),
    ...(layer.pointStrokeWidth !== undefined ? { pointStrokeWidth: layer.pointStrokeWidth } : {}),
    cluster: layer.cluster,
    ...(layer.modeParams ? { modeParams: deepClone(layer.modeParams) } : {}),
    ...(layer.visualStyle ? { visualStyle: deepClone(layer.visualStyle) } : {}),
    ...(layer.thematic ? { thematic: deepClone(layer.thematic) } : {}),
    ...(layer.chartSymbol ? { chartSymbol: deepClone(layer.chartSymbol) } : {}),
    ...(layer.raster ? { raster: deepClone(layer.raster) } : {}),
    geojson: deepClone(layer.geojson),
    copiedAt: Date.now(),
  }
  return getLayerClipboardSummary()
}

export function getLayerClipboardSummary(): LayerClipboardSummary {
  if (!globalClipboard) return { hasItem: false }
  return { hasItem: true, name: globalClipboard.name, mode: globalClipboard.mode }
}

/** 清空全局剪贴板（主要供单测使用）。 */
export function clearLayerClipboard(): void {
  globalClipboard = null
}

/** 从全局剪贴板深拷贝一份新独立图层粘贴到目标会话（支持同会话/跨会话多次粘贴）。 */
export function pasteLayerFromClipboard(
  state: WebgisState,
  afterLayerId?: string,
): GisLayer | null {
  if (!globalClipboard) return null
  const clip = globalClipboard
  const id = `copy_${Date.now().toString(36)}_${++copyLayerSeq}`
  const baseName = clip.name.replace(/\s*副本(\s*\d+)?$/, '').trim() || clip.name
  let candidateName = `${baseName} 副本`
  const existingNames = new Set(state.layers.map((l) => l.name))
  let idx = 2
  while (existingNames.has(candidateName)) {
    candidateName = `${baseName} 副本 ${idx++}`
  }

  const targetIdx = afterLayerId ? state.layers.findIndex((l) => l.id === afterLayerId) : -1
  const inheritedGroupId = targetIdx >= 0 ? state.layers[targetIdx]?.groupId : undefined

  let newLayer: GisLayer
  if (clip.mode === 'raster' && clip.raster) {
    newLayer = {
      id,
      name: candidateName,
      geojson: { type: 'FeatureCollection', features: [] },
      featureCount: 0,
      bbox: null,
      visible: true,
      color: clip.color,
      rev: 1,
      source: clip.source,
      geometryTypes: ['Raster'],
      cluster: false,
      mode: 'raster',
      materialized: true,
      renderer: 'maplibre',
      dataFormat: 'geojson',
      raster: deepClone(clip.raster),
      ...(inheritedGroupId ? { groupId: inheritedGroupId } : {}),
    }
  } else {
    newLayer = makeResultLayer({
      id,
      name: candidateName,
      geojson: deepClone(clip.geojson),
      source: clip.source,
      color: clip.color,
      cluster: clip.cluster,
      mode: clip.mode,
      ...(clip.modeParams ? { modeParams: deepClone(clip.modeParams) } : {}),
    })
    if (clip.fillColor !== undefined) newLayer.fillColor = clip.fillColor
    if (clip.pointRadius !== undefined) newLayer.pointRadius = clip.pointRadius
    if (clip.pointStrokeWidth !== undefined) newLayer.pointStrokeWidth = clip.pointStrokeWidth
    if (clip.visualStyle) newLayer.visualStyle = deepClone(clip.visualStyle)
    if (clip.thematic) newLayer.thematic = deepClone(clip.thematic)
    if (clip.chartSymbol) newLayer.chartSymbol = deepClone(clip.chartSymbol)
    if (inheritedGroupId) newLayer.groupId = inheritedGroupId
  }

  const next = state.layers.slice()
  if (targetIdx >= 0) {
    // state.layers 末尾在地图最上层：插入到目标图层上方（targetIdx + 1）
    next.splice(targetIdx + 1, 0, newLayer)
  } else {
    next.push(newLayer)
  }
  state.layers = next
  return newLayer
}

function inferFieldType(values: unknown[]): string {
  let hasNum = false
  let hasStr = false
  let hasBool = false
  let hasObj = false
  for (const v of values) {
    if (v == null || v === '') continue
    if (typeof v === 'number' && Number.isFinite(v)) hasNum = true
    else if (typeof v === 'boolean') hasBool = true
    else if (typeof v === 'object') hasObj = true
    else hasStr = true
  }
  if (hasObj) return 'JSON'
  if (hasStr) return 'String'
  if (hasNum) return 'Number'
  if (hasBool) return 'Boolean'
  return 'Null'
}

function formatSample(v: unknown): string {
  if (v == null) return ''
  if (typeof v === 'string') return v.length > 60 ? `${v.slice(0, 60)}…` : v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  try {
    const s = JSON.stringify(v)
    return s.length > 60 ? `${s.slice(0, 60)}…` : s
  } catch {
    return String(v)
  }
}

/** 构造右键「属性...」弹窗所需的完整图层元数据与字段结构。 */
export function inspectLayerMetadata(layer: GisLayer): LayerMetadataResponse {
  const feats = (layer.geojson?.features ?? []).slice(0, 120)
  const colValues = new Map<string, unknown[]>()
  for (const f of feats) {
    const props = f?.properties as Record<string, unknown> | null | undefined
    if (!props) continue
    for (const [k, v] of Object.entries(props)) {
      if (k.startsWith('__')) continue
      let arr = colValues.get(k)
      if (!arr) {
        arr = []
        colValues.set(k, arr)
      }
      arr.push(v)
    }
  }
  const fields: LayerFieldMeta[] = []
  for (const [name, vals] of colValues.entries()) {
    const firstNonNull = vals.find((v) => v != null && v !== '')
    fields.push({
      name,
      type: inferFieldType(vals),
      sample: formatSample(firstNonNull),
    })
  }
  const bbox = layer.bbox && layer.bbox.length >= 4
    ? [layer.bbox[0], layer.bbox[1], layer.bbox[2], layer.bbox[3]] as [number, number, number, number]
    : null
  return {
    id: layer.id,
    name: layer.name,
    source: layer.source,
    mode: layer.mode,
    geometryTypes: layer.geometryTypes,
    featureCount: layer.featureCount,
    totalCount: layer.totalCount ?? layer.featureCount,
    materialized: layer.materialized,
    crs: 'EPSG:4326 (WGS-84)',
    bbox,
    ...(layer.groupId ? { groupId: layer.groupId } : {}),
    ...(layer.raster ? { raster: layer.raster } : {}),
    ...(layer.tile3d ? { tile3d: layer.tile3d } : {}),
    fields,
  }
}
