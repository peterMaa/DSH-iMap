/**
 * GIS小助手（GIS-Assistant）DSH 工具薄包装层（将纯函数封装为 defineTool 注册项）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { text } from './wait-utils.js'
import type { WebgisState } from './session-state.js'
import {
  geocodeItemsToLayer,
  inspectFileForGis,
  registerGisAssistantSkill,
} from './gis-assistant.js'

export {
  GIS_ASSISTANT_DESCRIPTION,
  GIS_ASSISTANT_DISPLAY_NAME,
  GIS_ASSISTANT_NAME,
  GIS_ASSISTANT_SKILL_CONTENT,
  GIS_ASSISTANT_WHEN_TO_USE,
  geocodeItemsToLayer,
  inspectFileForGis,
  registerGisAssistantSkill,
} from './gis-assistant.js'

export function registerGisAssistantTools(
  ctx: Context,
  deps: {
    stateFor: (sessionId?: string) => WebgisState
    getAmapKey: () => string
    bumpActivateGis: (sessionId?: string) => void
  },
): void {
  ctx.tools.register(defineTool({
    name: 'webgis_inspect_file',
    description:
      '【只读预检空间/表格文件结构】在不修改地图状态的前提下，毫秒级探查本地 Excel(.xlsx)、CSV 或 GeoJSON 文件的工作表清单、真实表头列名、总行数、是否含经纬度列或省市区/详细地址列、可用数值指标列及前 3 行样本。'
      + '供 GIS小助手（GIS-Assistant）在给用户推荐行动方案前静默核实数据结构，防止盲猜列名。',
    parameters: {
      url: { type: 'string', required: true, description: '本地文件绝对路径或相对会话工作目录路径（支持 .xlsx/.csv/.geojson/.json）' },
      sheet: { type: 'string', description: '可选：指定查看的 Excel 工作表名称' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          format: { type: 'string' },
          sheets: { type: 'json' },
          selectedSheet: { type: 'string' },
          rowCount: { type: 'integer' },
          headers: { type: 'json' },
          coordColumns: { type: 'json' },
          addressColumn: { type: 'string' },
          regionColumns: { type: 'json' },
          numericColumns: { type: 'json' },
          sampleRows: { type: 'json' },
          message: { type: 'string' },
        },
      },
      render: (_a, v) => text(JSON.stringify(v)),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const res = await inspectFileForGis(
        { url: args.url, sheet: typeof args.sheet === 'string' ? args.sheet : undefined },
        exec.agent?.id,
        ctx,
      )
      return {
        ok: res.ok,
        ...(res.format !== undefined ? { format: res.format } : {}),
        ...(res.sheets !== undefined ? { sheets: res.sheets as JsonValue } : {}),
        ...(res.selectedSheet !== undefined ? { selectedSheet: res.selectedSheet } : {}),
        ...(res.rowCount !== undefined ? { rowCount: res.rowCount } : {}),
        ...(res.headers !== undefined ? { headers: res.headers as JsonValue } : {}),
        ...(res.coordColumns !== undefined ? { coordColumns: res.coordColumns as JsonValue } : {}),
        ...(res.addressColumn !== undefined ? { addressColumn: res.addressColumn } : {}),
        ...(res.regionColumns !== undefined ? { regionColumns: res.regionColumns as JsonValue } : {}),
        ...(res.numericColumns !== undefined ? { numericColumns: res.numericColumns as JsonValue } : {}),
        ...(res.sampleRows !== undefined ? { sampleRows: res.sampleRows as JsonValue } : {}),
        ...(res.message !== undefined ? { message: res.message } : {}),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'webgis_geocode',
    description:
      '【地址/省市区名批量空间化上图】将从对话、Word/Markdown 方案或表格中提取出的地理位置条目（省/市/区县名称、园区/项目选址、详细门牌地址及业务指标属性）直接转换为地图上的点图层（Point）或行政区面图层（Polygon），并自动展开左侧 GIS 窗口。'
      + '已内置中国省市区县三级离线空间库，并在配置高德开放平台 Key 后自动启用街道/POI 级精准地理编码与精确政区边界。',
    parameters: {
      layerName: { type: 'string', required: true, description: '新图层名称（如「宁夏算力枢纽布局」「各市投资规模分布」）' },
      items: {
        type: 'json',
        required: true,
        description: '对象数组，每项至少含 address（详细地址）或 region（省/市/区县名），可附带任意业务属性（如 {"name":"中卫数据中心","region":"宁夏中卫市沙坡头区","address":"工业园区","investment":45}）',
      },
      geometryMode: {
        type: 'string',
        description: "'auto'（默认：纯省市区汇总自动转面，具体地址/项目点自动转点）| 'point'（强制转点）| 'polygon'（强制转行政区面）",
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          layerId: { type: 'string' },
          name: { type: 'string' },
          geometryMode: { type: 'string' },
          featureCount: { type: 'integer' },
          bbox: { type: 'json' },
          message: { type: 'string' },
        },
      },
      render: (_a, v) => text(JSON.stringify(v)),
    },
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const res = await geocodeItemsToLayer(
        {
          layerName: args.layerName,
          items: args.items,
          geometryMode: typeof args.geometryMode === 'string' ? args.geometryMode : undefined,
        },
        exec.agent?.id,
        deps,
      )
      return {
        ok: res.ok,
        ...(res.layerId !== undefined ? { layerId: res.layerId } : {}),
        ...(res.name !== undefined ? { name: res.name } : {}),
        ...(res.geometryMode !== undefined ? { geometryMode: res.geometryMode } : {}),
        ...(res.featureCount !== undefined ? { featureCount: res.featureCount } : {}),
        ...(res.bbox !== undefined ? { bbox: res.bbox as JsonValue } : {}),
        ...(res.message !== undefined ? { message: res.message } : {}),
      }
    },
  }))
}
