/**
 * 状态条编辑的纯函数：缩放取整并钳制到 1–22，经纬度钳制到合法范围。
 * 无 DOM 依赖，便于 node 单测。
 */

export interface ViewportInput {
  /** 已四舍五入并钳制到 1–22 的整数缩放级别。 */
  readonly zoom: number
  /** WGS-84 经度，钳制到 [-180, 180]。 */
  readonly lng: number
  /** WGS-84 纬度，钳制到 Web 墨卡托极限 [-85.05112878, 85.05112878]。 */
  readonly lat: number
}

const LAT_LIMIT = 85.05112878

export function clampZoom(value: number): number {
  return Math.min(22, Math.max(1, Math.round(value)))
}

export function clampLng(value: number): number {
  return Math.min(180, Math.max(-180, value))
}

export function clampLat(value: number): number {
  return Math.min(LAT_LIMIT, Math.max(-LAT_LIMIT, value))
}

/** 解析三个输入框；任一为空或非数字返回 null（由调用方提示，不静默取默认值）。 */
export function parseViewportInput(input: { zoom: string; lng: string; lat: string }): ViewportInput | null {
  const zoomText = input.zoom.trim()
  const lngText = input.lng.trim()
  const latText = input.lat.trim()
  if (zoomText === '' || lngText === '' || latText === '') return null
  const zoom = Number(zoomText)
  const lng = Number(lngText)
  const lat = Number(latText)
  if (!Number.isFinite(zoom) || !Number.isFinite(lng) || !Number.isFinite(lat)) return null
  return { zoom: clampZoom(zoom), lng: clampLng(lng), lat: clampLat(lat) }
}
