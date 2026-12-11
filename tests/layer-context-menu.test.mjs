// V-0.3.1 图层右键菜单重构单测：全局跨会话复制/粘贴剪贴板、图层元数据探测、以及 .rgis 分组持久化往返。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { makeResultLayer } from '../lib/geo-processing.js'
import { emptyWebgisState } from '../lib/session-state.js'
import {
  clearLayerClipboard,
  copyLayerToClipboard,
  getLayerClipboardSummary,
  inspectLayerMetadata,
  pasteLayerFromClipboard,
} from '../lib/layer-clipboard.js'
import {
  applyRgisProjectToState,
  parseRgisProject,
  serializeRgisProject,
} from '../lib/rgis-project.js'

function sampleLayer(id = 'l1', name = '城市点位') {
  return makeResultLayer({
    id,
    name,
    geojson: {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', properties: { city: '北京', pop: 2189, capital: true }, geometry: { type: 'Point', coordinates: [116.4, 39.9] } },
        { type: 'Feature', properties: { city: '上海', pop: 2487, capital: false }, geometry: { type: 'Point', coordinates: [121.47, 31.23] } },
      ],
    },
    source: 'import',
    color: '#3b82f6',
  })
}

test('全局图层剪贴板：深拷贝数据与样式，支持跨会话与多次粘贴且互不污染', () => {
  clearLayerClipboard()
  assert.equal(getLayerClipboardSummary().hasItem, false)

  const stA = emptyWebgisState()
  const orig = sampleLayer('r1', '测试图层')
  orig.visualStyle = {
    presetId: 'classic',
    showBorder: true,
    showLabels: true,
    labelField: 'city',
    labelSize: 'md',
    fillOpacity: 0.65,
    strokeWidth: 2,
    strokeColor: '#1d4ed8',
    fillColor: '#60a5fa',
    labelColor: '#0f172a',
  }
  stA.layers = [orig]

  const clip = copyLayerToClipboard(orig)
  assert.equal(clip.hasItem, true)
  assert.equal(clip.name, '测试图层')

  // 修改原图层后，再粘贴到另一个完全独立的会话 stB
  orig.name = '已改名'
  orig.geojson.features[0].properties.city = '已篡改'

  const stB = emptyWebgisState()
  const p1 = pasteLayerFromClipboard(stB)
  assert.ok(p1)
  assert.equal(p1.name, '测试图层 副本')
  assert.equal(p1.geojson.features[0].properties.city, '北京')
  assert.equal(p1.visualStyle?.fillColor, '#60a5fa')
  assert.equal(stB.layers.length, 1)

  // 同会话再次粘贴自动递增序号
  const p2 = pasteLayerFromClipboard(stB, p1.id)
  assert.ok(p2)
  assert.equal(p2.name, '测试图层 副本 2')
  assert.equal(stB.layers.length, 2)

  // 3D Tiles 拒绝复制
  const t3 = { ...sampleLayer('t3', '3D模型'), mode: 'tile3d' }
  assert.throws(() => copyLayerToClipboard(t3), /不支持复制/)

  clearLayerClipboard()
})

test('inspectLayerMetadata：返回字段类型推导、样例值、BBox 与坐标系', () => {
  const layer = sampleLayer('m1', '元数据层')
  const meta = inspectLayerMetadata(layer)
  assert.equal(meta.name, '元数据层')
  assert.equal(meta.featureCount, 2)
  assert.equal(meta.crs, 'EPSG:4326 (WGS-84)')
  assert.ok(meta.bbox && meta.bbox.length === 4)
  const byName = new Map(meta.fields.map((f) => [f.name, f]))
  assert.equal(byName.get('city')?.type, 'String')
  assert.equal(byName.get('city')?.sample, '北京')
  assert.equal(byName.get('pop')?.type, 'Number')
  assert.equal(byName.get('capital')?.type, 'Boolean')
})

test('.rgis 工程分组持久化：metadata.dsh.layerGroups 导出与导入往返无损', async () => {
  const st = emptyWebgisState()
  const l1 = sampleLayer('l1', '道路网')
  const l2 = sampleLayer('l2', '兴趣点')
  l1.groupId = 'grp_infra'
  l2.groupId = 'grp_infra'
  st.layerGroups = [{ id: 'grp_infra', name: '基础设施', collapsed: true }]
  st.layers = [l1, l2]

  const serialized = await serializeRgisProject(st, { projectName: '分组测试', format: 'rgis' })
  const parsed = await parseRgisProject(Buffer.from(serialized.rgisJson, 'utf8'))
  assert.equal(parsed.dsh?.layerGroups?.length, 1)
  assert.equal(parsed.dsh?.layerGroups?.[0]?.name, '基础设施')
  assert.equal(parsed.dsh?.layerGroups?.[0]?.collapsed, true)
  assert.deepEqual(parsed.dsh?.layerGroups?.[0]?.layerNames, ['道路网', '兴趣点'])

  const st2 = emptyWebgisState()
  await applyRgisProjectToState(parsed, st2, 'sess_test', 'replace', {
    seqs: { importSeq: 0, navigateSeq: 0, basemapSeq: 0 },
  })
  assert.equal(st2.layerGroups.length, 1)
  assert.equal(st2.layerGroups[0].name, '基础设施')
  assert.equal(st2.layerGroups[0].collapsed, true)
  assert.equal(st2.layers.length, 2)
  assert.equal(st2.layers[0].groupId, st2.layerGroups[0].id)
  assert.equal(st2.layers[1].groupId, st2.layerGroups[0].id)
})
