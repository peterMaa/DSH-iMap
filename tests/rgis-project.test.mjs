import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { strToU8, unzipSync, zipSync } from 'fflate'
import {
  applyRgisProjectToState,
  buildSessionReferencePrompt,
  cameraToNavigate,
  isRgisFileName,
  parseRgisProject,
  resolveSafeExternalPath,
  sanitizeTileUrl,
  serializeRgisProject,
  shouldExportAsRgisPkg,
} from '../lib/rgis-project.js'
import { makeResultLayer } from '../lib/geo-processing.js'
import { emptyWebgisState } from '../lib/session-state.js'

test('isRgisFileName：识别 .rgis / .rgisx / .rgispkg', () => {
  assert.equal(isRgisFileName('demo.rgis'), true)
  assert.equal(isRgisFileName('/tmp/old.RGISX'), true)
  assert.equal(isRgisFileName('https://example.com/pkg/a.rgispkg?dl=1'), true)
  assert.equal(isRgisFileName('data.geojson'), false)
})

test('parseRgisProject：解析 RustGIS Format 2（含 Graduated 断点 k→k-1、图层顺序反转、瓦片叠加与相机换算）', async () => {
  const sample = {
    format: 2,
    requires: ['classified-point-size', 'tile-resampling'],
    name: 'Earthquakes & Roads',
    active_map: 0,
    maps: [
      {
        name: 'Main Map',
        projection: 'WebMercator',
        camera: { center: { x: 12956470, y: 4852031 }, res: 300, bearing: 0, pitch: 0 },
        tiles: [
          { name: 'Custom XYZ', kind: 'raster', url: 'https://tiles.example.com/{z}/{x}/{y}.png', visible: true },
        ],
        // RustGIS index 0 在最顶层：TopPoints 在上，BottomPoly 在下
        layers: [
          {
            id: 1,
            name: 'TopPoints',
            visible: true,
            dataset: {
              name: 'TopPoints',
              geometry_type: 'Point',
              fields: [
                { name: 'depth_km', ty: 'Integer', alias: null },
                { name: 'mag', ty: 'Double', alias: null },
              ],
              features: [
                { id: 1, geometry: { Point: { x: 116.4, y: 39.9 } }, attrs: [{ Int: 24 }, { Float: 7.1 }] },
                { id: 2, geometry: { Point: { x: 121.5, y: 31.2 } }, attrs: [{ Int: 180 }, { Float: 4.6 }] },
              ],
            },
            renderer: {
              Graduated: {
                field: 'depth_km',
                breaks: [24.0, 180.0],
                symbols: [
                  { fill: [255, 243, 214, 255], stroke: [255, 255, 255, 255], stroke_width: 1.0, size: 8.0, marker: 'Circle' },
                  { fill: [142, 27, 58, 255], stroke: [255, 255, 255, 255], stroke_width: 1.0, size: 8.0, marker: 'Circle' },
                ],
                ramp: 'Blues',
                method: 'NaturalBreaks',
                min: 24.0,
                classes: 2,
              },
            },
          },
          {
            id: 2,
            name: 'BottomPoly',
            visible: false,
            dataset: {
              name: 'BottomPoly',
              geometry_type: 'Polygon',
              fields: [{ name: 'cat', ty: 'Text', alias: null }],
              features: [
                {
                  id: 10,
                  geometry: {
                    Polygon: [[[{ x: 116, y: 39 }, { x: 117, y: 39 }, { x: 117, y: 40 }, { x: 116, y: 40 }]]],
                  },
                  attrs: [{ Text: 'Urban' }],
                },
              ],
            },
            renderer: {
              Unique: {
                field: 'cat',
                classes: [
                  ['Urban', { fill: [34, 197, 94, 180], stroke: [20, 83, 45, 255], stroke_width: 1.2, size: 0, marker: 'Circle' }],
                ],
                other: { fill: [156, 163, 175, 180], stroke: [100, 100, 100, 255], stroke_width: 1, size: 0, marker: 'Circle' },
                ramp: 'Set2',
              },
            },
          },
        ],
      },
    ],
  }

  const parsed = await parseRgisProject(JSON.stringify(sample))
  assert.equal(parsed.projectName, 'Earthquakes & Roads')
  assert.equal(parsed.layers.length, 2)
  // DSH-DuckMap 数组末尾在最顶层 → BottomPoly 在前，TopPoints 在后
  assert.equal(parsed.layers[0].name, 'BottomPoly')
  assert.equal(parsed.layers[0].visible, false)
  assert.equal(parsed.layers[0].thematic?.method, 'category')
  assert.deepEqual(parsed.layers[0].thematic?.categories, ['Urban'])
  assert.equal(parsed.layers[0].thematic?.colors[0], '#22c55e')
  // 多边形首尾自动闭合
  const ring = parsed.layers[0].geojson.features[0].geometry.coordinates[0]
  assert.deepEqual(ring[0], ring[ring.length - 1])

  assert.equal(parsed.layers[1].name, 'TopPoints')
  assert.equal(parsed.layers[1].visible, true)
  assert.equal(parsed.layers[1].pointRadius, 4)
  assert.equal(parsed.layers[1].thematic?.method, 'jenks')
  // RustGIS k=2 上界 → DSH-DuckMap k-1=1 分界点
  assert.deepEqual(parsed.layers[1].thematic?.breaks, [24])
  assert.deepEqual(parsed.layers[1].thematic?.colors, ['#fff3d6', '#8e1b3a'])
  assert.equal(parsed.layers[1].geojson.features[0].properties.depth_km, 24)
  assert.equal(parsed.layers[1].geojson.features[0].properties.mag, 7.1)

  assert.equal(parsed.overlayServices.length, 1)
  assert.equal(parsed.overlayServices[0].url, 'https://tiles.example.com/{z}/{x}/{y}.png')

  assert.ok(parsed.navigate)
  assert.ok(Math.abs(parsed.navigate.lng - 116.39) < 0.05)
  assert.ok(Math.abs(parsed.navigate.lat - 39.9) < 0.05)
})

test('serializeRgisProject → parseRgisProject：多图层、混合几何拆分、分级设色与顺序往返无损', async () => {
  const st = emptyWebgisState()
  const baseLayer = makeResultLayer({
    id: 'res_1',
    name: 'MixedLayer',
    source: 'import',
    color: '#ef4444',
    geojson: {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: { type: 'Point', coordinates: [116.3, 39.9] }, properties: { score: 10, label: 'A' } },
        {
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: [[116.3, 39.9], [116.5, 39.95]] },
          properties: { score: 80, label: 'B' },
        },
      ],
    },
  })
  // 模拟含无几何属性行的图层（makeResultLayer 默认清洗空几何，这里直接追加以覆盖 tables 导出分支）
  baseLayer.geojson.features.push({ type: 'Feature', geometry: null, properties: { score: 0, label: 'NoGeom' } })
  const topLayer = makeResultLayer({
    id: 'res_2',
    name: 'ChoroplethPoints',
    source: 'import',
    color: '#3b82f6',
    geojson: {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: { type: 'Point', coordinates: [120.1, 30.2] }, properties: { gdp: 100 } },
        { type: 'Feature', geometry: { type: 'Point', coordinates: [120.2, 30.3] }, properties: { gdp: 500 } },
        { type: 'Feature', geometry: { type: 'Point', coordinates: [120.3, 30.4] }, properties: { gdp: 900 } },
      ],
    },
  })
  topLayer.thematic = {
    field: 'gdp',
    method: 'quantile',
    breaks: [200, 600],
    colors: ['#eff3ff', '#6baed6', '#08519c'],
    missing: 0,
    ramp: 'blues',
  }
  st.layers = [baseLayer, topLayer]

  const exported = await serializeRgisProject(st, {
    projectName: 'RoundTrip Demo',
    format: 'auto',
    overlayServices: [
      { id: 'svc-1', name: 'Secret Tile', kind: 'xyz', url: 'https://user:pass@tiles.example.com/{z}/{x}/{y}.png?tk=SECRET123&layer=vec', visible: true },
    ],
  })
  assert.equal(exported.format, 'rgis')
  assert.equal(exported.layerCount, 3) // ChoroplethPoints + MixedLayer(点) + MixedLayer(线)
  assert.equal(exported.tableCount, 1) // 无几何行写入 tables
  // 密钥已脱敏
  assert.ok(!exported.rgisJson.includes('SECRET123'))
  assert.ok(!exported.rgisJson.includes('user:pass'))
  assert.ok(exported.rgisJson.includes('layer=vec'))

  const reimported = await parseRgisProject(exported.rgisJson)
  assert.equal(reimported.layers.length, 3)
  assert.equal(reimported.layers[reimported.layers.length - 1].name, 'ChoroplethPoints')
  assert.deepEqual(reimported.layers[reimported.layers.length - 1].thematic?.breaks, [200, 600])
  assert.deepEqual(reimported.layers[reimported.layers.length - 1].thematic?.colors, ['#eff3ff', '#6baed6', '#08519c'])
  assert.equal(reimported.tableCount, 1)
})

test('自动打包决策（shouldExportAsRgisPkg）与 .rgispkg ZIP 往返', async () => {
  const normal = makeResultLayer({
    id: 'l1',
    name: 'Small',
    source: 'import',
    geojson: { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [116, 39] }, properties: {} }] },
  })
  assert.equal(shouldExportAsRgisPkg([normal]), false)

  const bigUnmaterialized = {
    ...normal,
    id: 'big_1',
    name: 'BigLayer',
    materialized: false,
    totalCount: 150_000,
  }
  assert.equal(shouldExportAsRgisPkg([normal, bigUnmaterialized]), true)

  // 手动构造含外部 CSV 的 .rgispkg ZIP 包并解析
  const pkgProject = {
    format: 2,
    name: 'Zip Pkg Test',
    active_map: 0,
    maps: [
      {
        name: 'Map',
        layers: [
          {
            id: 1,
            name: 'ExternalPoints',
            visible: true,
            dataset: { name: 'ExternalPoints', geometry_type: 'Point', fields: [], features: [], source: 'data/pts.csv' },
            renderer: { Single: { fill: [59, 130, 246, 255], stroke: [255, 255, 255, 255], stroke_width: 1, size: 10, marker: 'Circle' } },
            source: { path: 'data/pts.csv' },
          },
        ],
      },
    ],
  }
  const pkgBytes = zipSync({
    'demo.rgis': strToU8(JSON.stringify(pkgProject)),
    'data/pts.csv': strToU8('name,lon,lat\nP1,116.4,39.9\nP2,121.4,31.2\n'),
  })
  const parsed = await parseRgisProject(pkgBytes)
  assert.equal(parsed.layers.length, 1)
  assert.equal(parsed.layers[0].geojson.features.length, 2)

  // auto 模式下含 >10 万行未物化图层导出为 .rgispkg ZIP
  const st = emptyWebgisState()
  st.layers = [bigUnmaterialized]
  const autoExp = await serializeRgisProject(st, { format: 'auto', projectName: 'AutoPkg' })
  assert.equal(autoExp.format, 'rgispkg')
  assert.ok(autoExp.pkgBytes)
  const files = unzipSync(autoExp.pkgBytes)
  assert.ok(Object.keys(files).some((k) => k.endsWith('.rgis')))
})

test('兼容性与安全护栏：拒绝 format>2、未知 requires、../ 路径穿越及脱敏 URL', async () => {
  await assert.rejects(
    () => parseRgisProject(JSON.stringify({ format: 3, name: 'Future', maps: [], active_map: 0 })),
    /format 3/,
  )
  await assert.rejects(
    () => parseRgisProject(JSON.stringify({ format: 2, requires: ['future-quantum-cap'], name: 'FutureCap', maps: [], active_map: 0 })),
    /future-quantum-cap/,
  )
  assert.equal(resolveSafeExternalPath('/tmp/proj', '../secret.geojson'), null)
  assert.equal(resolveSafeExternalPath('/tmp/proj', '/etc/passwd'), null)
  assert.ok(resolveSafeExternalPath('/tmp/proj', 'data/ok.geojson')?.endsWith('/tmp/proj/data/ok.geojson'))
  assert.equal(
    sanitizeTileUrl('https://a:b@example.com/{z}/{x}/{y}.png?tk=123&key=abc&style=8'),
    'https://example.com/{z}/{x}/{y}.png?style=8',
  )
  assert.equal(cameraToNavigate(null), null)
})

test('applyRgisProjectToState：merge（追加到当前地图）与 replace（清空并重新打开）语义校验', async () => {
  const st = emptyWebgisState()
  const existing = makeResultLayer({
    id: 'old_1',
    name: 'ExistingLayer',
    source: 'import',
    geojson: { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [104, 35] }, properties: {} }] },
  })
  st.layers = [existing]

  const dir = mkdtempSync(join(tmpdir(), 'dsh-duckmap-rgis-test-'))
  try {
    writeFileSync(join(dir, 'extra.geojson'), JSON.stringify({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [113.2, 23.1] }, properties: { city: '广州' } }],
    }))
    const parsed = await parseRgisProject(
      JSON.stringify({
        format: 2,
        name: 'LocalRel',
        active_map: 0,
        maps: [{
          name: 'Map',
          layers: [{
            id: 1,
            name: 'GZ',
            visible: true,
            dataset: { name: 'GZ', geometry_type: 'Point', fields: [], features: [], source: 'extra.geojson' },
            renderer: { Single: { fill: [255, 0, 0, 255], stroke: [255, 255, 255, 255], stroke_width: 1, size: 10, marker: 'Circle' } },
          }],
        }],
      }),
      { baseDir: dir },
    )

    const dropped = []
    const deps = {
      seqs: { importSeq: 0, navigateSeq: 0 },
      dropLayerResources: (l) => dropped.push(l.id),
    }

    // 1) merge：保留旧图层并追加新图层
    const resMerge = await applyRgisProjectToState(parsed, st, 'sess-1', 'merge', deps)
    assert.equal(resMerge.mode, 'merge')
    assert.equal(dropped.length, 0)
    assert.equal(st.layers.length, 2)
    assert.equal(st.layers[0].id, 'old_1')
    assert.equal(st.layers[1].name, 'GZ')

    // 2) replace：释放旧图层资源并重新打开
    const resReplace = await applyRgisProjectToState(parsed, st, 'sess-1', 'replace', deps)
    assert.equal(resReplace.mode, 'replace')
    assert.equal(dropped.length, 2)
    assert.equal(st.layers.length, 1)
    assert.equal(st.layers[0].name, 'GZ')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


test('工程元数据：保存时间与会话来源往返，并生成「引用原会话」提示', async () => {
  const now = new Date('2026-12-03T04:00:00.000Z')
  const exported = await serializeRgisProject(emptyWebgisState(), {
    projectName: 'Meta', format: 'rgis', now,
    session: { id: 'session-abc', name: '浦东分析' },
  })
  const doc = JSON.parse(exported.rgisJson)
  assert.equal(doc.metadata.dsh.savedAt, now.toISOString())
  assert.equal(doc.metadata.dsh.sessionId, 'session-abc')
  assert.equal(doc.metadata.dsh.sessionName, '浦东分析')

  const parsed = await parseRgisProject(exported.rgisJson)
  assert.equal(parsed.dsh?.sessionId, 'session-abc')
  assert.equal(parsed.dsh?.sessionName, '浦东分析')
  // 同会话导入不提示
  assert.equal(buildSessionReferencePrompt(parsed.dsh, 'session-abc', 1), null)
  // 跨会话导入生成规范引用
  const prompt = buildSessionReferencePrompt(parsed.dsh, 'session-other', 7)
  assert.equal(prompt?.seq, 7)
  assert.match(prompt.text, /浦东分析/)
  assert.match(prompt.text, /dsh-session:[A-Za-z0-9_-]+/)
  assert.match(prompt.text, /原会话参考背景和地图数据已加载/)
})
