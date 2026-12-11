/**
 * 全局地图资源持久化 I/O（仅 host 侧）：
 * - `~/.dsh/webgis-map-services.json`（自定义在线地图服务，首次自动从 `~/.dsh/webgis-services.json` 幂等迁移并留 .bak 备份）
 * - `~/.dsh/webgis-basemap-schemes.json`（基础底图方案 + activeSchemeId）
 */
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  migrateOverlayToCustomServices,
  parseCustomMapServices,
  type CustomMapService,
} from './map-services-catalog.js'
import {
  DEFAULT_SCHEME_ID,
  emptyBasemapSchemesState,
  parseBasemapSchemes,
  type BasemapSchemesState,
} from './basemap-schemes.js'
import { parseServices } from './webgis-services.js'

/** 读取自定义在线地图服务；若新文件不存在但旧版 webgis-services.json 存在，幂等迁移并留备份。 */
export async function readCustomMapServices(
  mapServicesFile: string,
  legacyServicesFile?: string,
): Promise<CustomMapService[]> {
  if (existsSync(mapServicesFile)) {
    try {
      const raw = await readFile(mapServicesFile, 'utf8')
      return parseCustomMapServices(raw)
    } catch {
      return []
    }
  }
  if (legacyServicesFile && existsSync(legacyServicesFile)) {
    try {
      const legacyRaw = await readFile(legacyServicesFile, 'utf8')
      const overlays = parseServices(legacyRaw)
      const migrated = migrateOverlayToCustomServices(overlays)
      const bakFile = legacyServicesFile.replace(/\.json$/i, '.bak.json')
      if (!existsSync(bakFile)) {
        await copyFile(legacyServicesFile, bakFile).catch(() => {})
      }
      await writeCustomMapServices(migrated, mapServicesFile)
      return migrated
    } catch {
      return []
    }
  }
  return []
}

export async function writeCustomMapServices(
  customServices: CustomMapService[],
  mapServicesFile: string,
): Promise<void> {
  await mkdir(dirname(mapServicesFile), { recursive: true })
  await writeFile(
    mapServicesFile,
    JSON.stringify({ version: 1, customServices }, null, 2),
    'utf8',
  )
}

export async function readBasemapSchemes(schemesFile: string): Promise<BasemapSchemesState> {
  if (!existsSync(schemesFile)) return emptyBasemapSchemesState()
  try {
    const raw = await readFile(schemesFile, 'utf8')
    return parseBasemapSchemes(raw)
  } catch {
    return emptyBasemapSchemesState()
  }
}

export async function writeBasemapSchemes(
  state: BasemapSchemesState,
  schemesFile: string,
): Promise<void> {
  await mkdir(dirname(schemesFile), { recursive: true })
  const userSchemes = state.schemes
    .filter((s) => s.id !== DEFAULT_SCHEME_ID)
    .map(({ readonly: _r, ...rest }) => rest)
  await writeFile(
    schemesFile,
    JSON.stringify({ version: 1, activeSchemeId: state.activeSchemeId, schemes: userSchemes }, null, 2),
    'utf8',
  )
}
