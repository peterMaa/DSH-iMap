/**
 * 图层面板与文件路由：layer-action（显隐/移除）/ import（导入文件为新图层）/ export（图层导出下载）。
 * 拆分自 src/index.ts 的 HTTP 路由大 handler；行为零变化。
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path'
import {
  download, exportName, json, jsonError, MAX_IMPORT_BODY, MAX_IMPORT_BYTES,
  MAX_LAYER_ACTION_BODY, notFound, readBody,
} from './http-utils.js'
import { toCsv, toGeoJSON, toShpZip } from './geo-export.js'
import { stripBom } from './text-utils.js'
import { loadCsvTextAsync, loadDataset, loadXlsxBuffer, parseShapefileBuffer } from './dataset-load.js'
import { makeResultLayer, normalizeFC } from './geo-processing.js'
import { moveLayerTo } from './layer-order.js'
import { ingestBigGeojson, type IngestBigResult } from './duckdb-tools.js'
import {
  applyRgisProjectToState,
  buildSessionReferencePrompt, isRgisFileName, parseRgisProject, serializeRgisProject,
  type RgisImportMode,
} from './rgis-project.js'
import { readServices } from './webgis-services-io.js'
import type { AutoGeometryMode } from './amap-geocode.js'
import type { FeatureCollection } from 'geojson'
import type { GeoJson } from './session-state.js'
import type { RouteApi, RouteHandler } from './route-shared.js'

export const handleLayerAction: RouteHandler = (req, res, _url, _pathname, _sessionId, state, api) => {
  // 图层面板操作（toggle/set-visible/remove）：语义与 webgis_* 工具一致，visible 原地改不 bump rev。
  return void (async () => {
    try {
      const raw = await readBody(req, MAX_LAYER_ACTION_BODY)
      const data = JSON.parse(raw) as { id?: unknown; action?: unknown; visible?: unknown; toIndex?: unknown }
      const id = typeof data.id === 'string' ? data.id : ''
      const action = typeof data.action === 'string' ? data.action : ''
      const layer = state.layers.find((l) => l.id === id)
      if (!layer) return void jsonError(res, 404, `图层 ${id} 不存在`)
      if (action === 'remove') {
        // 联动释放被移除图层引用的外部资源（DuckDB 内存表 DROP，否则右键删除会漏内存）。
        api.dropLayerResources(layer)
        if (id === 'dataset') {
          // 移除基础数据集层 = 清除当前数据集（含地图上的点/要素），result 层保留。
          state.dataset = null
          state.layers = state.layers.filter((l) => l.id !== 'dataset')
        } else {
          state.layers = state.layers.filter((l) => l.id !== id)
        }
        return void json(res, { ok: true, layerId: id, message: `已移除图层 ${id}` })
      }
      if (action === 'toggle' || action === 'set-visible') {
        const visible = action === 'toggle' ? !layer.visible : data.visible === true
        layer.visible = visible
        return void json(res, { ok: true, layerId: id, visible, message: `图层 ${id} ${visible ? '已显示' : '已隐藏'}` })
      }
      if (action === 'move') {
        // 调整叠放顺序：数组末尾 = 地图最上层。纯展示变更，不 bump rev、不重拉数据。
        const toIndex = typeof data.toIndex === 'number' ? data.toIndex : Number.NaN
        if (!Number.isFinite(toIndex)) return void jsonError(res, 400, 'move 需要 toIndex（数字）')
        state.layers = moveLayerTo(state.layers, id, toIndex)
        return void json(res, {
          ok: true,
          layerId: id,
          order: state.layers.map((l) => l.id),
          message: `图层 ${id} 已移动到从下往上第 ${state.layers.findIndex((l) => l.id === id) + 1} 层`,
        })
      }
      return void jsonError(res, 400, `未知操作 ${action}`)
    } catch (err) {
      return void jsonError(res, 400, err instanceof Error ? err.message : '请求体无效')
    }
  })()
}

export const handleImport: RouteHandler = (req, res, _url, _pathname, sessionId, state, api) => {
  // 导入文件为新图层（xlsx/xls/shp/zip/csv/geojson，base64 上报）：作为 import_<n> 加入，基础数据集保留。
  return void (async () => {
    try {
      const raw = await readBody(req, MAX_IMPORT_BODY)
      const data = JSON.parse(raw) as {
        name?: unknown; data?: unknown; sheet?: unknown; geometryMode?: unknown; mode?: unknown
      }
      const name = typeof data.name === 'string' && data.name ? data.name : 'import'
      const b64 = typeof data.data === 'string' ? data.data : ''
      if (!b64) return void jsonError(res, 400, '缺少文件内容 data')
      const buf = Buffer.from(b64, 'base64')
      if (buf.byteLength > MAX_IMPORT_BYTES) return void jsonError(res, 400, '文件超过 32MB 上限')
      const cleanName = name.replace(/[\\/:*?"<>|]/g, '_')
      const amapKey = api.effectiveAmap().key

      // RustGIS 工程文件（.rgis / .rgisx / .rgispkg）：还原多图层、专题样式、视野与叠加服务
      if (isRgisFileName(cleanName)) {
        const importMode: RgisImportMode = data.mode === 'merge' ? 'merge' : 'replace'
        const parsed = await parseRgisProject(buf, { amapKey })
        // 若工程来自其它会话，准备好「引用原会话」文本，由客户端填入输入框（不自动发送）。
        state.referencePrompt = buildSessionReferencePrompt(
          parsed.dsh,
          sessionId,
          api.seqs.referenceSeq + 1,
        )
        if (state.referencePrompt) api.seqs.referenceSeq += 1
        const applied = await applyRgisProjectToState(parsed, state, sessionId, importMode, {
          seqs: api.seqs,
          dropLayerResources: api.dropLayerResources,
          servicesFile: api.servicesFile,
          bumpActivateGis: api.bumpActivateGis,
          ingestBig: ingestBigGeojson,
        })
        return void json(res, { ok: true, kind: 'project', ...applied, referencePrompt: state.referencePrompt })
      }

      const ext = cleanName.toLowerCase().match(/\.(zip|shp|csv|xlsx|xls|geojson|json)$/)?.[1] ?? null
      const geometryMode: AutoGeometryMode =
        data.geometryMode === 'point' || data.geometryMode === 'polygon' ? data.geometryMode : 'auto'
      const sheetOpt = typeof data.sheet === 'string' || typeof data.sheet === 'number' ? data.sheet : undefined

      let geojson: GeoJson
      let note = ''
      let sheetSuffix = ''
      if (ext === 'zip' || ext === 'shp') {
        geojson = await parseShapefileBuffer(buf, ext)
      } else if (ext === 'xlsx' || ext === 'xls') {
        const xl = await loadXlsxBuffer(buf, { amapKey, sheet: sheetOpt, geometryMode })
        geojson = xl.geojson
        note = xl.note
        if (xl.sheets.length > 1) sheetSuffix = `-${xl.sheetName}`
      } else if (ext === 'csv') {
        const csvRes = await loadCsvTextAsync(buf.toString('utf8'), { amapKey, geometryMode })
        geojson = csvRes.geojson
        note = csvRes.note
      } else {
        geojson = normalizeFC(JSON.parse(stripBom(buf.toString('utf8'))) as never) as unknown as GeoJson
      }
      const baseName = (cleanName.replace(/\.(zip|shp|csv|xlsx|xls|geojson|json)$/i, '') || 'import') + sheetSuffix
      // >10 万（任何格式：xlsx/zip/shp/csv/geojson）统一灌 DuckDB → arrow + zoom 分级；失败回退纯 geojson。
      let big: IngestBigResult | null = null
      try { big = await ingestBigGeojson(geojson as unknown as FeatureCollection) } catch { big = null }
      const layer = makeResultLayer({
        id: `import_${++api.seqs.importSeq}`,
        name: baseName,
        geojson: big?.geojson ?? geojson,
        source: 'import',
        ...(big
          ? {
              duckTable: big.duckTable,
              duckGeom: big.duckGeom,
              totalCount: big.totalCount,
              families: big.families,
              fullBbox: big.fullBbox,
            }
          : {}),
      })
      state.layers = [...state.layers, layer]
      api.bumpActivateGis(sessionId)
      json(res, {
        ok: true,
        layerId: layer.id,
        name: layer.name,
        featureCount: layer.featureCount,
        bbox: layer.bbox,
        note,
        message: `导入 ${baseName} 完成：${layer.featureCount} 个要素${note ? `（${note}）` : ''}${big ? `（共 ${big.totalCount}，走 DuckDB arrow）` : ''}`,
      })
    } catch (err) {
      return void jsonError(res, 400, err instanceof Error ? err.message : '导入失败')
    }
  })()
}

/** 解析会话工作区下的相对/绝对文件路径（供对话内文件右键「用 GIS 窗口打开」或路径拖拽直读）。 */
async function resolveSessionFilePath(
  rawPath: string,
  sessionId: string | undefined,
  api: RouteApi,
): Promise<string> {
  const cleaned = decodeURIComponent(rawPath.trim().replace(/^file:\/\//i, '').replace(/^@/, ''))
  if (!cleaned) throw new Error('文件路径为空')
  if (isAbsolute(cleaned) || /^[a-zA-Z]:[\\/]/.test(cleaned)) {
    if (!existsSync(cleaned)) throw new Error(`文件不存在：${cleaned}`)
    return cleaned
  }
  // 尝试从 DSH 会话工作目录解析相对路径
  const hostCtx = api.ctx as unknown as {
    agents?: { get?: (id: string) => unknown }
    workingDirectory?: { ensure?: (agent: unknown, signal?: AbortSignal) => Promise<string> }
  }
  if (sessionId && hostCtx.agents?.get && hostCtx.workingDirectory?.ensure) {
    try {
      const live = hostCtx.agents.get(sessionId)
      if (live) {
        const cwd = await hostCtx.workingDirectory.ensure(live)
        const candidate = resolvePath(cwd, cleaned)
        if (existsSync(candidate)) return candidate
      }
    } catch {
      // 回退到进程 cwd
    }
  }
  const fromCwd = resolvePath(process.cwd(), cleaned)
  if (existsSync(fromCwd)) return fromCwd
  throw new Error(`找不到本地文件：${cleaned}`)
}

export const handleLoadLocal: RouteHandler = (req, res, _url, _pathname, sessionId, state, api) => {
  // 对话内文件直接按宿主机路径加载上图（免浏览器往返上传，支持 xlsx/csv/geojson/shp/zip/gpkg/kml/rgis/rgispkg）。
  return void (async () => {
    try {
      const raw = await readBody(req, 64 * 1024)
      const data = JSON.parse(raw) as { path?: unknown; sheet?: unknown; geometryMode?: unknown; mode?: unknown }
      const inputPath = typeof data.path === 'string' ? data.path.trim() : ''
      if (!inputPath) return void jsonError(res, 400, '缺少文件路径 path')
      const resolved = await resolveSessionFilePath(inputPath, sessionId, api)

      // RustGIS 工程文件（.rgis / .rgisx / .rgispkg）：支持宿主机目录内相对路径流式图层
      if (isRgisFileName(resolved)) {
        const importMode: RgisImportMode = data.mode === 'merge' ? 'merge' : 'replace'
        const buf = await readFile(resolved)
        const parsed = await parseRgisProject(buf, {
          baseDir: dirname(resolved),
          amapKey: api.effectiveAmap().key,
        })
        const applied = await applyRgisProjectToState(parsed, state, sessionId, importMode, {
          seqs: api.seqs,
          dropLayerResources: api.dropLayerResources,
          servicesFile: api.servicesFile,
          bumpActivateGis: api.bumpActivateGis,
          ingestBig: ingestBigGeojson,
        })
        return void json(res, { ok: true, kind: 'project', ...applied })
      }

      const geometryMode: AutoGeometryMode =
        data.geometryMode === 'point' || data.geometryMode === 'polygon' ? data.geometryMode : 'auto'
      const sheetOpt = typeof data.sheet === 'string' || typeof data.sheet === 'number' ? data.sheet : undefined
      const ds = await loadDataset(resolved, {
        amapKey: api.effectiveAmap().key,
        sheet: sheetOpt,
        geometryMode,
      })
      const fc = normalizeFC(ds.geojson as never)
      let big: IngestBigResult | null = null
      try { big = await ingestBigGeojson(fc) } catch { big = null }
      const baseName = ds.name.replace(/\.(zip|shp|csv|xlsx|xls|geojson|json)$/i, '') || 'dataset'
      const layer = makeResultLayer({
        id: `import_${++api.seqs.importSeq}`,
        name: baseName,
        geojson: (big?.geojson ?? fc) as unknown as GeoJson,
        source: 'import',
        ...(big
          ? {
              duckTable: big.duckTable,
              duckGeom: big.duckGeom,
              totalCount: big.totalCount,
              families: big.families,
              fullBbox: big.fullBbox,
            }
          : {}),
      })
      state.layers = [...state.layers, layer]
      api.bumpActivateGis(sessionId)
      json(res, {
        ok: true,
        layerId: layer.id,
        name: layer.name,
        featureCount: layer.featureCount,
        bbox: layer.bbox,
        note: ds.note ?? '',
        message: `已上图 ${baseName}：${layer.featureCount} 个要素${ds.note ? `（${ds.note}）` : ''}`,
      })
    } catch (err) {
      return void jsonError(res, 400, err instanceof Error ? err.message : '加载本地文件失败')
    }
  })()
}

export const handleExport: RouteHandler = (_req, res, url, _pathname, _sessionId, state) => {
  // 导出图层：format=geojson|csv|shp，附件下载；shp 为 zip 包。
  const id = url.searchParams.get('id') ?? ''
  const format = url.searchParams.get('format') ?? 'geojson'
  const layer = state.layers.find((l) => l.id === id)
  if (!layer) return void notFound(res, 'unknown gis layer')
  if (format === 'geojson') {
    const fn = exportName(layer.name, 'geojson')
    download(res, toGeoJSON(layer.geojson), fn.ascii, fn.utf8enc, 'application/geo+json; charset=utf-8')
  } else if (format === 'csv') {
    const fn = exportName(layer.name, 'csv')
    download(res, toCsv(layer.geojson), fn.ascii, fn.utf8enc, 'text/csv; charset=utf-8')
  } else if (format === 'shp') {
    const fn = exportName(layer.name, 'zip')
    download(res, toShpZip(layer.geojson, fn.asciiBase), fn.ascii, fn.utf8enc, 'application/zip')
  } else {
    return void jsonError(res, 400, `未知导出格式 ${format}（geojson/csv/shp）`)
  }
}

export const handleProjectExport: RouteHandler = (_req, res, url, _pathname, sessionId, state, api) => {
  // 一键导出工程：format=auto（默认，>10 万行未物化 DuckDB 大图层自动打包 .rgispkg，否则输出 .rgis）| rgis | rgispkg。
  return void (async () => {
    try {
      const rawFmt = url.searchParams.get('format') ?? 'auto'
      const format: 'auto' | 'rgis' | 'rgispkg' =
        rawFmt === 'rgis' || rawFmt === 'rgispkg' ? rawFmt : 'auto'
      const rawName = (url.searchParams.get('name') ?? '').trim() || 'DuckMap-Project'
      const lng = Number(url.searchParams.get('lng'))
      const lat = Number(url.searchParams.get('lat'))
      const zoom = Number(url.searchParams.get('zoom'))
      const viewport = Number.isFinite(lng) && Number.isFinite(lat)
        ? { lng, lat, ...(Number.isFinite(zoom) ? { zoom } : {}) }
        : null
      const services = await readServices(api.servicesFile).catch(() => [])
      // 会话标题（用于工程元数据/导入时的引用提示）；取不到就留空，回退 session id。
      let sessionName = ''
      if (sessionId) {
        try {
          const q = (api.ctx as unknown as {
            sessionQuery?: { readTitle?: (id: string) => Promise<{ title?: unknown } | undefined> }
          }).sessionQuery
          const snap = await q?.readTitle?.(sessionId)
          if (typeof snap?.title === 'string') sessionName = snap.title
        } catch { /* 标题不可用不影响导出 */ }
      }
      const out = await serializeRgisProject(state, {
        session: sessionId ? { id: sessionId, name: sessionName } : undefined,
        projectName: rawName,
        format,
        viewport,
        overlayServices: services,
      })
      if (out.format === 'rgispkg' && out.pkgBytes) {
        const fn = exportName(out.projectName, 'rgispkg')
        download(res, out.pkgBytes, fn.ascii, fn.utf8enc, 'application/zip')
      } else {
        const fn = exportName(out.projectName, 'rgis')
        download(res, out.rgisJson, fn.ascii, fn.utf8enc, 'application/json; charset=utf-8')
      }
    } catch (err) {
      jsonError(res, 500, err instanceof Error ? err.message : '导出工程失败')
    }
  })()
}
