/**
 * 底图目录 + 切换决策（纯函数，host 侧编译，客户端经 bundle 边界复用）。
 *
 * 默认底图为高德标准地图（国内秒开、中文街道/POI 详尽，GCJ-02 坐标系由客户端自动与全栈 WGS-84 双向对齐）；
 * 同时提供高德商务浅色（适合叠加专题设色与热力图）、高德卫星影像（含路网注记）、天地图矢量/影像、
 * OpenFreeMap Liberty（标准矢量瓦片，供底图要素提取使用）及 Esri 全球影像。
 */

/** 高德标准电子地图瓦片（style=8 标准道路与 POI，scale=2 高分屏清晰）。 */
export const AMAP_VEC_TILES = 'https://webrd01.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=2&style=8&x={x}&y={y}&z={z}'
/** 高德简版浅色街道瓦片（style=7 降噪浅底，适合承载热力图与分级专题图）。 */
export const AMAP_LIGHT_TILES = 'https://webrd01.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=2&style=7&x={x}&y={y}&z={z}'
/** 高德卫星影像底图瓦片（style=6 纯影像）与路网地名注记瓦片（style=8 透明注记层）。 */
export const AMAP_IMG_TILES = 'https://webst01.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}'
export const AMAP_IMG_LABEL_TILES = 'https://webst01.is.autonavi.com/appmaptile?style=8&x={x}&y={y}&z={z}'

export type BaseMapCrs = 'WGS84' | 'GCJ02'

export interface BaseMapDef {
  id: string
  name: string
  /** 切换器分组：矢量 = 街道/矢量样式；影像 = 卫星/光栅。 */
  category: '矢量' | '影像'
  /** raster = 光栅瓦片（换 base 源瓦片 URL，或重载光栅样式）；style = 矢量瓦片样式（setStyle URL）。 */
  kind: 'raster' | 'style'
  /** 瓦片模板 URL 或 style.json URL；`default` 条目留空，apply 时用 config.baseTileUrl 填入。 */
  url: string
  /**
   * 注记瓦片模板（如高德影像路网注记、天地图 cva_w/cia_w）：存在时光栅底图由 base + base-label 两个源叠成。
   * 仅 kind='raster' 有意义。
   */
  labelUrl?: string
  /** 底图瓦片坐标系：高德系列为 GCJ02，其余国际/天地图底图为 WGS84（默认）。 */
  crs?: BaseMapCrs
  tileSize?: number
  attribution?: string
}

/**
 * 天地图公共服务平台 XYZ 瓦片（球面墨卡托 w 系列），需账号密钥 tk（https://console.tianditu.gov.cn 申请）。
 * `{tk}` 占位在 apply 时用 config.tiandituKey 填充；二级域名 t0-t7 等价，固定 t0。
 */
export const TIANDITU_VEC_TILES = 'https://t0.tianditu.gov.cn/DataServer?T=vec_w&x={x}&y={y}&l={z}&tk={tk}'
export const TIANDITU_CVA_TILES = 'https://t0.tianditu.gov.cn/DataServer?T=cva_w&x={x}&y={y}&l={z}&tk={tk}'
export const TIANDITU_IMG_TILES = 'https://t0.tianditu.gov.cn/DataServer?T=img_w&x={x}&y={y}&l={z}&tk={tk}'
export const TIANDITU_CIA_TILES = 'https://t0.tianditu.gov.cn/DataServer?T=cia_w&x={x}&y={y}&l={z}&tk={tk}'

export const BASE_MAPS: BaseMapDef[] = [
  // ---- 矢量（街道 / 矢量瓦片样式） ----
  { id: 'default', name: '高德标准地图（默认）', category: '矢量', kind: 'raster', url: '', crs: 'GCJ02', tileSize: 256, attribution: '© 高德地图' },
  { id: 'amap-light', name: '高德商务浅色', category: '矢量', kind: 'raster', url: AMAP_LIGHT_TILES, crs: 'GCJ02', tileSize: 256, attribution: '© 高德地图' },
  { id: 'openfreemap-liberty', name: 'OpenFreeMap Liberty', category: '矢量', kind: 'style', url: 'https://tiles.openfreemap.org/styles/liberty', crs: 'WGS84' },
  { id: 'tianditu-vec', name: '天地图矢量', category: '矢量', kind: 'raster', url: TIANDITU_VEC_TILES, labelUrl: TIANDITU_CVA_TILES, crs: 'WGS84', tileSize: 256, attribution: '© 天地图' },
  // ---- 影像（光栅卫星） ----
  { id: 'amap-img', name: '高德卫星影像', category: '影像', kind: 'raster', url: AMAP_IMG_TILES, labelUrl: AMAP_IMG_LABEL_TILES, crs: 'GCJ02', tileSize: 256, attribution: '© 高德地图' },
  { id: 'tianditu-img', name: '天地图影像', category: '影像', kind: 'raster', url: TIANDITU_IMG_TILES, labelUrl: TIANDITU_CIA_TILES, crs: 'WGS84', tileSize: 256, attribution: '© 天地图' },
  { id: 'esri-imagery', name: 'Esri 全球影像', category: '影像', kind: 'raster', url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', crs: 'WGS84', tileSize: 256 },
]

/** 判断底图是否采用 GCJ-02 坐标系（含用户未自定义覆盖 baseTileUrl 时的 default 高德底图）。 */
export function isGcj02Basemap(def: BaseMapDef, effectiveBaseTileUrl?: string): boolean {
  if (def.id === 'default' && effectiveBaseTileUrl) {
    // 若用户在配置文件显式将 baseTileUrl 换成了非高德瓦片（如自建 OSM/天地图），按 URL 特征自适应。
    return /autonavi\.com|amap\.com/i.test(effectiveBaseTileUrl)
  }
  return def.crs === 'GCJ02'
}

/** 该底图的瓦片 URL 是否需要天地图密钥（含 `{tk}` 占位）。 */
export function needsTiandituKey(def: BaseMapDef): boolean {
  return def.url.includes('{tk}') || (def.labelUrl?.includes('{tk}') ?? false)
}

/** 填充 `{tk}` 占位；无占位时原样返回。 */
export function fillTiandituKey(url: string, tiandituKey: string): string {
  return url.replaceAll('{tk}', tiandituKey)
}

export type BaseMapAction =
  | { kind: 'setTiles'; url: string; labelUrl?: string }
  | { kind: 'setStyleRaster'; url: string; labelUrl?: string }
  | { kind: 'setStyleUrl'; url: string }

/**
 * 依据底图定义与当前样式里的源，决定切换动作。
 * 光栅底图带注记（labelUrl）时，当前样式必须也有 base-label 源才能只换瓦片（setTiles）；
 * 注记有无不匹配（esri/高德标准 ↔ 天地图/高德影像 互切）时整样式重建（setStyleRaster），靠 diff:false 全量增删源。
 */
export function baseMapAction(def: BaseMapDef, hasBaseSource: boolean, hasLabelSource = false): BaseMapAction {
  if (def.kind === 'style') return { kind: 'setStyleUrl', url: def.url }
  const extra = def.labelUrl ? { labelUrl: def.labelUrl } : {}
  const canSwap = hasBaseSource && hasLabelSource === (def.labelUrl != null)
  return canSwap
    ? { kind: 'setTiles', url: def.url, ...extra }
    : { kind: 'setStyleRaster', url: def.url, ...extra }
}
