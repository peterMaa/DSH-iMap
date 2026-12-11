import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  pickDefaultGeometryColumn,
  type DbDataSourceView,
  type DbTableSummary,
} from '../datasources.js'
import { sessionUrl } from './sessionUrl.js'
import { showFileEntryToast } from './file-entry.js'
import type { WebgisT } from './webgis-i18n.js'
import styles from './webgis.module.css'

const ALL_GEOM_VALUE = '__ALL_GEOM__'

const SQL_OPERATORS = ['=', '<>', '>', '<', '>=', '<=', 'LIKE', 'IN', 'IS NULL', 'AND', 'OR', 'NOT'] as const

const SQL_FUNCTIONS: Array<{ label: string; snippet: string; descZh: string; descEn: string }> = [
  { label: 'LOWER(x)', snippet: 'LOWER()', descZh: '转小写', descEn: 'lowercase' },
  { label: 'UPPER(x)', snippet: 'UPPER()', descZh: '转大写', descEn: 'uppercase' },
  { label: 'LENGTH(x)', snippet: 'LENGTH()', descZh: '字符串长度', descEn: 'string length' },
  { label: 'ABS(x)', snippet: 'ABS()', descZh: '绝对值', descEn: 'absolute value' },
  { label: 'ROUND(x, n)', snippet: 'ROUND(, 0)', descZh: '四舍五入', descEn: 'round' },
  { label: 'TRIM(x)', snippet: 'TRIM()', descZh: '去首尾空格', descEn: 'trim spaces' },
  { label: 'COALESCE(x, y)', snippet: "COALESCE(, '')", descZh: '空值回退', descEn: 'fallback if null' },
]

function formatFieldIdent(name: string): string {
  if (/^[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff]*$/.test(name)) return name
  return `"${name.replace(/"/g, '""')}"`
}

export interface AddDatabaseModalProps {
  open: boolean
  sessionId?: string
  t: WebgisT
  onClose: () => void
  onAdded: () => void
}

/**
 * 图层模块「添加 ▸ 数据库源」弹窗（参照 RustGIS「从数据库添加」交互）：
 * - 与插件设置 → 「数据库源」联动，列出已保存的 PostgreSQL / DuckDB 数据源；
 * - 点击「列出表」浏览该数据源中的空间表，支持单选表或「所有含几何的表」；
 * - 可选「设置」区：
 *   1. 几何字段确认：单几何列自动回显并标明几何类型；多几何列提供下拉选择，默认优先填入带空间索引的字段；
 *   2. 查询条件：支持 RustGIS 风格 SQL WHERE 条件配置（字段胶囊 / 运算符胶囊 / 函数菜单 / 清除）。
 */
export function AddDatabaseModal({
  open,
  sessionId,
  t,
  onClose,
  onAdded,
}: AddDatabaseModalProps): JSX.Element | null {
  const isEn = t('meta.lang') === 'en'

  const [sources, setSources] = useState<DbDataSourceView[]>([])
  const [sourceId, setSourceId] = useState('')
  const [loadingSources, setLoadingSources] = useState(false)

  const [tables, setTables] = useState<DbTableSummary[]>([])
  const [loadingTables, setLoadingTables] = useState(false)
  const [selectedTable, setSelectedTable] = useState<string>(ALL_GEOM_VALUE)
  const [sridOverride, setSridOverride] = useState('')

  // 可选「设置」区状态
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [geometryColumn, setGeometryColumn] = useState('')
  const [whereExpr, setWhereExpr] = useState('')
  const [fnMenuOpen, setFnMenuOpen] = useState(false)

  const [adding, setAdding] = useState(false)
  const [err, setErr] = useState('')

  const whereTextareaRef = useRef<HTMLTextAreaElement>(null)
  const fnMenuRef = useRef<HTMLDivElement>(null)

  const applyTableDefaults = useCallback((tb: DbTableSummary | null) => {
    if (!tb) {
      setGeometryColumn('')
      setSridOverride('')
      return
    }
    const defGeom = pickDefaultGeometryColumn(tb.geometryColumns)
    setGeometryColumn(defGeom?.column ?? '')
    setSridOverride(defGeom?.srid && defGeom.srid > 0 ? String(defGeom.srid) : '')
    // 多几何字段时自动展开「设置」，便于用户立即确认选中的空间索引几何列
    if (tb.geometryColumns.length > 1) {
      setSettingsOpen(true)
    }
  }, [])

  const fetchTables = useCallback(async (sid: string, refresh = false) => {
    if (!sid) return
    setLoadingTables(true)
    setErr('')
    try {
      const res = await fetch('/webgis/datasources/tables', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sourceId: sid, refresh }),
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        tables?: DbTableSummary[]
        message?: string
      }
      if (!res.ok || body.ok === false) throw new Error(body.message ?? `HTTP ${res.status}`)
      const list = Array.isArray(body.tables) ? body.tables : []
      setTables(list)
      const geomList = list.filter((x) => x.hasGeometry)
      if (geomList.length > 1) {
        setSelectedTable(ALL_GEOM_VALUE)
        const firstGeom = pickDefaultGeometryColumn(geomList[0]?.geometryColumns ?? [])
        setGeometryColumn('')
        setSridOverride(firstGeom?.srid && firstGeom.srid > 0 ? String(firstGeom.srid) : '')
      } else {
        const only = geomList[0] ?? null
        setSelectedTable(only?.fullName ?? '')
        applyTableDefaults(only)
      }
      setWhereExpr('')
      setFnMenuOpen(false)
    } catch (e) {
      setTables([])
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setLoadingTables(false)
    }
  }, [applyTableDefaults])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoadingSources(true)
    setErr('')
    setSettingsOpen(false)
    setWhereExpr('')
    setFnMenuOpen(false)
    fetch('/webgis/datasources', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((body: { defaultSourceId?: string; sources?: DbDataSourceView[] }) => {
        if (cancelled) return
        const list = Array.isArray(body.sources) ? body.sources : []
        setSources(list)
        const chosen = body.defaultSourceId && list.some((s) => s.id === body.defaultSourceId)
          ? body.defaultSourceId
          : (list[0]?.id ?? '')
        setSourceId(chosen)
        if (chosen) void fetchTables(chosen, false)
        else setTables([])
      })
      .catch((e: unknown) => {
        if (!cancelled) setErr(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (!cancelled) setLoadingSources(false)
      })
    return () => { cancelled = true }
  }, [open, fetchTables])

  useEffect(() => {
    if (!fnMenuOpen) return
    const onDocDown = (e: MouseEvent): void => {
      if (fnMenuRef.current && !fnMenuRef.current.contains(e.target as Node)) {
        setFnMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocDown)
    return () => document.removeEventListener('mousedown', onDocDown)
  }, [fnMenuOpen])

  const activeSource = sources.find((s) => s.id === sourceId) ?? null
  const geomTables = useMemo(() => tables.filter((x) => x.hasGeometry), [tables])
  const selectedObj = useMemo(
    () => (selectedTable === ALL_GEOM_VALUE ? null : (geomTables.find((x) => x.fullName === selectedTable) ?? null)),
    [geomTables, selectedTable],
  )
  const activeGeomMeta = useMemo(() => {
    if (!selectedObj) return null
    if (geometryColumn) {
      const hit = selectedObj.geometryColumns.find((g) => g.column === geometryColumn)
      if (hit) return hit
    }
    return pickDefaultGeometryColumn(selectedObj.geometryColumns)
  }, [selectedObj, geometryColumn])

  const queryFields = useMemo(() => {
    if (!selectedObj) return []
    const geomNames = new Set(selectedObj.geometryColumns.map((g) => g.column))
    return selectedObj.columns.filter((c) => !geomNames.has(c.name))
  }, [selectedObj])

  if (!open) return null

  const insertToken = (token: string, moveCursorBack = 0): void => {
    const ta = whereTextareaRef.current
    if (!ta) {
      setWhereExpr((prev) => (prev ? `${prev} ${token}` : token))
      return
    }
    const start = ta.selectionStart ?? whereExpr.length
    const end = ta.selectionEnd ?? whereExpr.length
    const before = whereExpr.slice(0, start)
    const after = whereExpr.slice(end)
    const needLeftSpace = before.length > 0 && !/[\s(]$/.test(before)
    const needRightSpace = after.length > 0 && !/^[\s),;]/.test(after)
    const inserted = `${needLeftSpace ? ' ' : ''}${token}${needRightSpace ? ' ' : ''}`
    const next = `${before}${inserted}${after}`
    setWhereExpr(next)
    const caret = before.length + (needLeftSpace ? 1 : 0) + token.length - moveCursorBack
    window.requestAnimationFrame(() => {
      ta.focus()
      ta.setSelectionRange(caret, caret)
    })
  }

  const submitAdd = async (): Promise<void> => {
    if (!sourceId || !selectedTable) return
    setAdding(true)
    setErr('')
    try {
      const isSingle = selectedTable !== ALL_GEOM_VALUE
      const payload: Record<string, unknown> = {
        sourceId,
        tables: isSingle ? [selectedTable] : 'all',
        ...(sridOverride.trim() ? { sridOverride: Number(sridOverride.trim()) } : {}),
        ...(isSingle && geometryColumn ? { geometryColumn } : {}),
        ...(isSingle && whereExpr.trim() ? { where: whereExpr.trim() } : {}),
      }
      const res = await fetch(sessionUrl(sessionId, '/webgis/datasources/add-table'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string }
      if (!res.ok || body.ok === false) {
        setErr(body.message ?? `HTTP ${res.status}`)
        return
      }
      showFileEntryToast('ok', body.message ?? t('addDb.addedOk'), 4500)
      onAdded()
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setAdding(false)
    }
  }

  const geomSummaryChip = selectedObj
    ? (activeGeomMeta
      ? `${activeGeomMeta.column} (${activeGeomMeta.type})`
      : selectedObj.coordColumns
        ? `${selectedObj.coordColumns.lon}/${selectedObj.coordColumns.lat} (Point)`
        : '')
    : ''

  return (
    <div
      className={styles.projectModalBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={t('addDb.dialogTitle')}
      onPointerDown={onClose}
    >
      <div
        className={`${styles.projectModalCard} ${styles.addDbModal}`}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className={styles.saveModalHead}>
          <div className={styles.projectModalTitle}>{t('addDb.dialogTitle')}</div>
          <button
            type="button"
            className={styles.attrDrawerClose}
            onClick={onClose}
            aria-label={t('attr.close')}
          >
            ×
          </button>
        </div>

        <p className={styles.tile3dHint} style={{ margin: 0 }}>{t('addDb.desc')}</p>

        {sources.length === 0 && !loadingSources ? (
          <div className={styles.tile3dInfoBox}>{t('addDb.noSources')}</div>
        ) : (
          <>
            <label className={styles.saveNameField}>
              <span className={styles.saveNameLabel}>{t('addDb.savedSourceLabel')}</span>
              <select
                className={styles.saveNameInput}
                value={sourceId}
                disabled={loadingSources}
                onChange={(e) => {
                  const nextId = e.target.value
                  setSourceId(nextId)
                  setTables([])
                  setSelectedTable('')
                  setGeometryColumn('')
                  setWhereExpr('')
                  if (nextId) void fetchTables(nextId, false)
                }}
              >
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.type === 'duckdb' ? 'DuckDB' : 'PostgreSQL'})
                  </option>
                ))}
              </select>
            </label>

            {activeSource && (
              <div className={styles.tile3dInfoBox}>
                <b>{activeSource.type === 'duckdb' ? 'DuckDB' : 'PostgreSQL'}</b> · {activeSource.summary}
              </div>
            )}

            <div className={styles.tile3dRow2}>
              <label className={styles.saveNameField}>
                <span className={styles.saveNameLabel}>{t('addDb.tableLabel')}</span>
                <select
                  className={styles.saveNameInput}
                  value={selectedTable}
                  disabled={loadingTables || geomTables.length === 0}
                  onChange={(e) => {
                    const val = e.target.value
                    setSelectedTable(val)
                    setWhereExpr('')
                    setFnMenuOpen(false)
                    if (val === ALL_GEOM_VALUE) {
                      setGeometryColumn('')
                      const firstGeom = pickDefaultGeometryColumn(geomTables[0]?.geometryColumns ?? [])
                      setSridOverride(firstGeom?.srid && firstGeom.srid > 0 ? String(firstGeom.srid) : '')
                    } else {
                      const hit = geomTables.find((x) => x.fullName === val) ?? null
                      applyTableDefaults(hit)
                    }
                  }}
                >
                  {geomTables.length === 0 ? (
                    <option value="">{loadingTables ? t('addDb.loadingTables') : t('addDb.noGeomTables')}</option>
                  ) : (
                    <>
                      {geomTables.length > 1 && (
                        <option value={ALL_GEOM_VALUE}>{t('addDb.allGeomTables')}</option>
                      )}
                      {geomTables.map((tb) => {
                        const defG = pickDefaultGeometryColumn(tb.geometryColumns)
                        const gInfo = defG
                          ? `${defG.type}${tb.geometryColumns.length > 1 ? ` ×${tb.geometryColumns.length}` : ''}${defG.srid ? ` · EPSG:${defG.srid}` : ''}`
                          : 'Lon/Lat Point'
                        return (
                          <option key={tb.fullName} value={tb.fullName}>
                            {tb.fullName} ({gInfo})
                          </option>
                        )
                      })}
                    </>
                  )}
                </select>
              </label>
              <button
                type="button"
                className={styles.projectModalBtn}
                disabled={loadingTables || !sourceId}
                style={{ height: 34, alignSelf: 'flex-end' }}
                onClick={() => void fetchTables(sourceId, true)}
              >
                {loadingTables ? t('addDb.loadingShort') : t('addDb.listTablesBtn')}
              </button>
            </div>

            <label className={styles.saveNameField}>
              <span className={styles.saveNameLabel}>{t('addDb.crsLabel')}</span>
              <input
                type="number"
                className={styles.saveNameInput}
                value={sridOverride}
                placeholder={activeGeomMeta?.srid ? `EPSG:${activeGeomMeta.srid}` : '4326（留空自动识别）'}
                onChange={(e) => setSridOverride(e.target.value)}
              />
            </label>

            {/* 可选「设置」折叠区（几何字段确认 + 查询条件 SQL WHERE） */}
            <div className={styles.addDbSettingsBox}>
              <button
                type="button"
                className={styles.addDbSettingsToggle}
                aria-expanded={settingsOpen}
                onClick={() => setSettingsOpen((v) => !v)}
              >
                <span className={styles.addDbSettingsToggleLeft}>
                  <span className={styles.addDbSettingsArrow} aria-hidden="true">
                    {settingsOpen ? '▾' : '▸'}
                  </span>
                  <span>{t('addDb.settingsToggle')}</span>
                </span>
                <span className={styles.addDbSettingsBadges}>
                  {selectedObj && selectedObj.geometryColumns.length > 1 && (
                    <span className={styles.addDbWarnBadge}>{t('addDb.multiGeomBadge')}</span>
                  )}
                  {geomSummaryChip && (
                    <span className={styles.addDbInfoBadge}>{geomSummaryChip}</span>
                  )}
                  {whereExpr.trim() && (
                    <span className={styles.addDbActiveBadge}>{t('addDb.whereActiveBadge')}</span>
                  )}
                </span>
              </button>

              {settingsOpen && (
                <div className={styles.addDbSettingsBody}>
                  {selectedTable === ALL_GEOM_VALUE ? (
                    <p className={styles.tile3dHint} style={{ margin: 0 }}>
                      {t('addDb.batchSettingsHint')}
                    </p>
                  ) : !selectedObj ? (
                    <p className={styles.tile3dHint} style={{ margin: 0 }}>
                      {t('addDb.noGeomTables')}
                    </p>
                  ) : (
                    <>
                      {/* 1. 几何字段确认 */}
                      <div className={styles.saveNameField}>
                        <span className={styles.saveNameLabel}>{t('addDb.geomFieldLabel')}</span>
                        {selectedObj.geometryColumns.length > 1 ? (
                          <>
                            <select
                              className={styles.saveNameInput}
                              value={geometryColumn}
                              onChange={(e) => {
                                const nextCol = e.target.value
                                setGeometryColumn(nextCol)
                                const hit = selectedObj.geometryColumns.find((g) => g.column === nextCol)
                                if (hit) setSridOverride(hit.srid > 0 ? String(hit.srid) : '')
                              }}
                            >
                              {selectedObj.geometryColumns.map((g) => (
                                <option key={g.column} value={g.column}>
                                  {g.column} · {g.type}
                                  {g.srid > 0 ? ` · EPSG:${g.srid}` : ''}
                                  {g.hasSpatialIndex ? ` · ${t('addDb.spatialIdxTag')}` : ''}
                                </option>
                              ))}
                            </select>
                            <span className={styles.tile3dHint}>{t('addDb.multiGeomHint')}</span>
                          </>
                        ) : activeGeomMeta ? (
                          <div className={styles.addDbGeomReadonly}>
                            <span className={styles.addDbGeomColName}>{activeGeomMeta.column}</span>
                            <span className={styles.addDbInfoBadge}>{activeGeomMeta.type}</span>
                            {activeGeomMeta.srid > 0 && (
                              <span className={styles.addDbInfoBadge}>EPSG:{activeGeomMeta.srid}</span>
                            )}
                            {activeGeomMeta.hasSpatialIndex && (
                              <span className={styles.addDbActiveBadge}>{t('addDb.spatialIdxTag')}</span>
                            )}
                          </div>
                        ) : selectedObj.coordColumns ? (
                          <div className={styles.addDbGeomReadonly}>
                            <span className={styles.addDbGeomColName}>
                              {selectedObj.coordColumns.lon} / {selectedObj.coordColumns.lat}
                            </span>
                            <span className={styles.addDbInfoBadge}>Point (Lon/Lat)</span>
                          </div>
                        ) : null}
                      </div>

                      {/* 2. 查询条件（SQL WHERE 构造器） */}
                      <div className={styles.saveNameField}>
                        <div className={styles.addDbWhereHead}>
                          <span className={styles.saveNameLabel}>{t('addDb.whereLabel')}</span>
                          {whereExpr.trim() && (
                            <button
                              type="button"
                              className={styles.resMiniBtn}
                              onClick={() => setWhereExpr('')}
                            >
                              {t('addDb.whereClear')}
                            </button>
                          )}
                        </div>
                        <span className={styles.tile3dHint}>{t('addDb.whereHint')}</span>
                        <textarea
                          ref={whereTextareaRef}
                          className={styles.addDbWhereTextarea}
                          rows={2}
                          value={whereExpr}
                          placeholder={t('addDb.wherePh')}
                          spellCheck={false}
                          onChange={(e) => setWhereExpr(e.target.value)}
                          onKeyDown={(e) => {
                            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                              e.preventDefault()
                              void submitAdd()
                            }
                          }}
                        />

                        {/* 字段胶囊栏 */}
                        {queryFields.length > 0 && (
                          <div className={styles.addDbChipRow}>
                            <span className={styles.addDbChipPrefix}>{t('addDb.fieldsPrefix')}</span>
                            {queryFields.slice(0, 24).map((col) => (
                              <button
                                key={col.name}
                                type="button"
                                className={styles.addDbChip}
                                title={`${col.name} (${col.type})`}
                                onClick={() => insertToken(formatFieldIdent(col.name))}
                              >
                                {col.name}
                              </button>
                            ))}
                          </div>
                        )}

                        {/* 运算符胶囊栏 + 函数菜单 */}
                        <div className={styles.addDbChipRow}>
                          {SQL_OPERATORS.map((op) => (
                            <button
                              key={op}
                              type="button"
                              className={styles.addDbChip}
                              onClick={() => insertToken(op)}
                            >
                              {op}
                            </button>
                          ))}
                          <div className={styles.addDbFnWrap} ref={fnMenuRef}>
                            <button
                              type="button"
                              className={styles.addDbChip}
                              onClick={() => setFnMenuOpen((v) => !v)}
                            >
                              {t('addDb.fnBtn')} ▾
                            </button>
                            {fnMenuOpen && (
                              <div className={styles.addDbFnPopover}>
                                {SQL_FUNCTIONS.map((fn) => (
                                  <button
                                    key={fn.label}
                                    type="button"
                                    className={styles.addDbFnItem}
                                    onClick={() => {
                                      const back = fn.snippet.includes(',') ? fn.snippet.length - fn.snippet.indexOf(',') : 1
                                      insertToken(fn.snippet, back)
                                      setFnMenuOpen(false)
                                    }}
                                  >
                                    <span>{fn.label}</span>
                                    <span className={styles.addDbFnDesc}>{isEn ? fn.descEn : fn.descZh}</span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          </>
        )}

        {err && <div className={styles.tile3dErr}>{err}</div>}

        <div className={styles.addDbFooter}>
          <span className={styles.resStatusOk}>
            {geomTables.length > 0 ? t('addDb.geomCount', { n: String(geomTables.length) }) : ''}
          </span>
          <div className={styles.projectModalActions} style={{ marginTop: 0 }}>
            <button type="button" className={styles.projectModalBtn} onClick={onClose}>
              {t('project.cancelBtn')}
            </button>
            <button
              type="button"
              className={`${styles.projectModalBtn} ${styles.projectModalBtnPrimary}`}
              disabled={adding || !sourceId || geomTables.length === 0 || !selectedTable}
              onClick={() => void submitAdd()}
            >
              {adding ? t('layer.importBusy') : t('overlay.add')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
