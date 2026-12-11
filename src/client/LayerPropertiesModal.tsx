import { useEffect, useState } from 'react'
import type { LayerSummary } from './gis-types.js'
import { sessionUrl } from './sessionUrl.js'
import { showFileEntryToast } from './file-entry.js'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

interface FieldMeta {
  name: string
  type: string
  sample: string
}

interface LayerMetaPayload {
  id: string
  name: string
  source: string
  mode: LayerSummary['mode']
  geometryTypes: string[]
  featureCount: number
  totalCount: number
  materialized: boolean
  crs: string
  bbox: [number, number, number, number] | null
  raster?: { kind: string; url: string; tileSize?: number; opacity?: number }
  tile3d?: { provider: string; url: string; ionAssetId?: number; sourcePath?: string; pointSize?: number; opacity?: number; zOffset?: number }
  fields: FieldMeta[]
}

export interface LayerPropertiesModalProps {
  layer: LayerSummary | null
  sessionId?: string
  t: WebgisT
  onClose: () => void
  onUpdated: () => void
}

/**
 * 右键「属性...」2 页签 macOS 弹窗：
 * ① 常规与源：名称、来源、几何类型、要素数、坐标系、空间范围 BBox、渲染模式；
 *    栅格层支持透明度滑块微调，3D Tiles 支持高程偏移与点大小微调；
 * ② 字段结构：字段名 / 数据类型 / 样例值只读表格。
 */
export function LayerPropertiesModal({
  layer,
  sessionId,
  t,
  onClose,
  onUpdated,
}: LayerPropertiesModalProps): JSX.Element | null {
  const [tab, setTab] = useState<'general' | 'fields'>('general')
  const [meta, setMeta] = useState<LayerMetaPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState('')

  // 可编辑参数（栅格透明度 / 3D Tiles 高程偏移 & 点大小）
  const [opacity, setOpacity] = useState(0.9)
  const [zOffset, setZOffset] = useState('0')
  const [pointSize, setPointSize] = useState('2')

  useEffect(() => {
    if (!layer) return
    let cancelled = false
    setTab('general')
    setLoading(true)
    setErr('')
    fetch(sessionUrl(sessionId, `/webgis/layer-meta?id=${encodeURIComponent(layer.id)}`), { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((body: { ok?: boolean; meta?: LayerMetaPayload }) => {
        if (cancelled || !body.meta) return
        setMeta(body.meta)
        if (body.meta.raster) setOpacity(body.meta.raster.opacity ?? 0.9)
        if (body.meta.tile3d) {
          setOpacity(body.meta.tile3d.opacity ?? 1)
          setZOffset(String(body.meta.tile3d.zOffset ?? 0))
          setPointSize(String(body.meta.tile3d.pointSize ?? 2))
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) setErr(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [layer, sessionId])

  if (!layer) return null

  const canEditProps = meta?.mode === 'raster' || meta?.mode === 'tile3d'
  const showFieldsTab = layer.mode !== 'raster' && layer.mode !== 'tile3d'

  const saveProps = async (): Promise<void> => {
    if (!canEditProps) return
    setSaving(true)
    setErr('')
    try {
      const payload: Record<string, unknown> = {
        id: layer.id,
        action: 'update-props',
        opacity,
        ...(meta?.mode === 'tile3d' ? { zOffset: Number(zOffset) || 0, pointSize: Number(pointSize) || 2 } : {}),
      }
      const res = await fetch(sessionUrl(sessionId, '/webgis/layer-action'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string }
      if (!res.ok || body.ok === false) throw new Error(body.message ?? `HTTP ${res.status}`)
      showFileEntryToast('ok', t('settings.saved'), 2500)
      onUpdated()
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className={styles.projectModalBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={t('layerProps.title')}
      onPointerDown={onClose}
    >
      <div
        className={`${styles.projectModalCard} ${styles.layerPropsModal}`}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className={styles.saveModalHead}>
          <div className={styles.projectModalTitle}>{t('layerProps.title')} · {layer.name}</div>
          <button type="button" className={styles.attrDrawerClose} onClick={onClose} aria-label={t('attr.close')}>
            ×
          </button>
        </div>

        {showFieldsTab && (
          <div className={styles.tile3dSeg} style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }} role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'general'}
              className={`${styles.tile3dSegBtn}${tab === 'general' ? ` ${styles.tile3dSegBtnActive}` : ''}`}
              onClick={() => setTab('general')}
            >
              {t('layerProps.tabGeneral')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'fields'}
              className={`${styles.tile3dSegBtn}${tab === 'fields' ? ` ${styles.tile3dSegBtnActive}` : ''}`}
              onClick={() => setTab('fields')}
            >
              {t('layerProps.tabFields')} ({meta?.fields.length ?? 0})
            </button>
          </div>
        )}

        {loading && <div className={styles.tile3dHint}>{t('attr.loading')}</div>}

        {!loading && meta && tab === 'general' && (
          <div className={styles.layerPropsGrid}>
            <div className={styles.layerPropsRow}><span>{t('layerProps.name')}</span><b>{meta.name}</b></div>
            <div className={styles.layerPropsRow}><span>{t('layerProps.source')}</span><code>{meta.source}</code></div>
            {meta.raster?.url && (
              <div className={styles.layerPropsRow}><span>URL</span><code className={styles.layerPropsBreak}>{meta.raster.url}</code></div>
            )}
            {meta.tile3d && (
              <div className={styles.layerPropsRow}><span>3D Tiles</span><code className={styles.layerPropsBreak}>{meta.tile3d.sourcePath || meta.tile3d.url}</code></div>
            )}
            <div className={styles.layerPropsRow}><span>{t('layerProps.geomType')}</span><span>{meta.geometryTypes.join(' / ') || '—'}</span></div>
            {meta.mode !== 'raster' && meta.mode !== 'tile3d' && (
              <div className={styles.layerPropsRow}>
                <span>{t('layerProps.featureCount')}</span>
                <span>{meta.totalCount}{!meta.materialized ? ` (${t('layerProps.sampled')} ${meta.featureCount})` : ''}</span>
              </div>
            )}
            <div className={styles.layerPropsRow}><span>{t('layerProps.crs')}</span><span>{meta.crs}</span></div>
            <div className={styles.layerPropsRow}><span>{t('layerProps.mode')}</span><span>{meta.mode}</span></div>
            {meta.bbox && (
              <div className={styles.layerPropsRow}>
                <span>{t('layerProps.bbox')}</span>
                <code className={styles.layerPropsBreak}>
                  {meta.bbox.map((v) => v.toFixed(5)).join(', ')}
                </code>
              </div>
            )}

            {meta.mode === 'raster' && (
              <label className={styles.saveNameField} style={{ marginTop: 6 }}>
                <span className={styles.saveNameLabel}>{t('addOnline.opacityLabel')}: {Math.round(opacity * 100)}%</span>
                <input
                  type="range"
                  min={0.05}
                  max={1}
                  step={0.05}
                  value={opacity}
                  onChange={(e) => setOpacity(Number(e.target.value))}
                />
              </label>
            )}

            {meta.mode === 'tile3d' && (
              <div className={styles.tile3dRow2} style={{ marginTop: 6 }}>
                <label className={styles.saveNameField}>
                  <span className={styles.saveNameLabel}>{t('tile3d.zOffsetLabel')}</span>
                  <input type="number" className={styles.saveNameInput} value={zOffset} onChange={(e) => setZOffset(e.target.value)} />
                </label>
                <label className={styles.saveNameField}>
                  <span className={styles.saveNameLabel}>{t('tile3d.pointSizeLabel')}</span>
                  <input type="number" min={0.5} max={24} step={0.5} className={styles.saveNameInput} value={pointSize} onChange={(e) => setPointSize(e.target.value)} />
                </label>
              </div>
            )}
          </div>
        )}

        {!loading && meta && tab === 'fields' && (
          <div className={styles.layerPropsTableWrap}>
            {meta.fields.length === 0 ? (
              <div className={styles.tile3dHint}>{t('attr.empty')}</div>
            ) : (
              <table className={styles.layerPropsTable}>
                <thead>
                  <tr>
                    <th>{t('layerProps.colName')}</th>
                    <th>{t('layerProps.colType')}</th>
                    <th>{t('layerProps.colSample')}</th>
                  </tr>
                </thead>
                <tbody>
                  {meta.fields.map((f) => (
                    <tr key={f.name}>
                      <td>{f.name}</td>
                      <td><span className={styles.settingsListRowKind}>{f.type}</span></td>
                      <td title={f.sample}>{f.sample || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}

        {err && <div className={styles.tile3dErr}>{err}</div>}

        <div className={styles.projectModalActions}>
          <button type="button" className={styles.projectModalBtn} onClick={onClose}>
            {t('attr.close')}
          </button>
          {canEditProps && (
            <button
              type="button"
              className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
              disabled={saving}
              onClick={() => void saveProps()}
            >
              {saving ? t('settings.saving') : t('settings.save')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
