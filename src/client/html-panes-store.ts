/**
 * 地图 iframe panes 跨 chunk 共享状态存储（挂在 globalThis 单例上，shell 与 gis chunk 共享）。
 *
 * 特性：
 * - 停靠位置（right / bottom，默认 right）与同屏最多显示数（1 / 2 / 3，默认 1）持久化到 localStorage；
 * - 停靠栏宽/高持久化到 localStorage；
 * - 按页翻页（page-by-page：1-2 → 3-4），切页时仅挂载当前页 iframe（切页即卸载，保护 WebGL 上下文上限）；
 * - 同时融合服务端会话窗格（AI 工具 webgis_open_html_pane 或工作区拖拽注册）与本地浏览器 File srcdoc 窗格；
 * - 共享全局 fileDragging 标记：拖入新文件经过已有 iframe 时自动置 pointer-events:none 防止事件被吞。
 */
import { useSyncExternalStore } from 'react'

export type IframeDockSide = 'right' | 'bottom'
export type IframeMaxVisible = 1 | 2 | 3
export type PaneMediaKind = 'html' | 'image' | 'video'

export function detectClientMediaKind(nameOrUrl: string): PaneMediaKind {
  const clean = nameOrUrl.split(/[?#]/)[0] ?? ''
  if (/\.mp4$/i.test(clean)) return 'video'
  if (/\.(png|jpe?g|gif|webp|svg)$/i.test(clean)) return 'image'
  return 'html'
}

export interface ServerHtmlPaneEntry {
  id: string
  title: string
  url: string
  mediaKind?: PaneMediaKind
  sourcePath?: string
  createdAt: number
}

export interface ClientHtmlPane {
  id: string
  title: string
  /** 服务端令牌静态地址（/webgis/html-pane/<token>/...）。 */
  url?: string
  /** 浏览器本地 File 拖入无宿主机路径时回退 srcdoc 渲染（仅 HTML）。 */
  srcDoc?: string
  /** 浏览器本地图片 / MP4 文件 ObjectURL（关闭时自动 revoke）。 */
  blobUrl?: string
  mediaKind: PaneMediaKind
  sourcePath?: string
  origin: 'server' | 'local'
  createdAt: number
}

export interface IframePanesSnapshot {
  panes: ClientHtmlPane[]
  dock: IframeDockSide
  maxVisible: IframeMaxVisible
  dockWidthPx: number
  dockHeightPx: number
  page: number
  collapsed: boolean
  /** 用户主动通过「打开 ▸ 网页HTML/多媒体」展开的空面板标记。 */
  panelOpen: boolean
  maximizedId: string | null
  fileDragging: boolean
  rev: number
}

const KEY_STORE = '__dshWebgisHtmlPanesStore'
const LS_DOCK = 'webgis.iframePanes.dock'
const LS_MAX_VISIBLE = 'webgis.iframePanes.maxVisible'
const LS_WIDTH = 'webgis.iframePanes.width'
const LS_HEIGHT = 'webgis.iframePanes.height'

const DEFAULT_WIDTH = 440
const DEFAULT_HEIGHT = 320

function readStoredDock(): IframeDockSide {
  try {
    return localStorage.getItem(LS_DOCK) === 'bottom' ? 'bottom' : 'right'
  } catch {
    return 'right'
  }
}

function readStoredMaxVisible(): IframeMaxVisible {
  try {
    const n = Number(localStorage.getItem(LS_MAX_VISIBLE))
    if (n === 1 || n === 2 || n === 3) return n
  } catch { /* ignore */ }
  return 1
}

function readStoredPx(key: string, fallback: number, min: number, max: number): number {
  try {
    const n = Number(localStorage.getItem(key))
    if (Number.isFinite(n) && n >= min && n <= max) return Math.round(n)
  } catch { /* ignore */ }
  return fallback
}

interface InternalStore {
  serverPanes: ClientHtmlPane[]
  localPanes: ClientHtmlPane[]
  dock: IframeDockSide
  maxVisible: IframeMaxVisible
  dockWidthPx: number
  dockHeightPx: number
  page: number
  collapsed: boolean
  panelOpen: boolean
  maximizedId: string | null
  fileDragging: boolean
  lastServerSeq: number
  rev: number
  snapshot: IframePanesSnapshot
  listeners: Set<() => void>
}

function rebuildSnapshot(s: InternalStore): void {
  const panes = [...s.serverPanes, ...s.localPanes]
  const totalPages = Math.max(1, Math.ceil(panes.length / s.maxVisible))
  if (s.page >= totalPages) s.page = totalPages - 1
  if (s.page < 0) s.page = 0
  if (s.maximizedId && !panes.some((p) => p.id === s.maximizedId)) {
    s.maximizedId = null
  }
  s.rev += 1
  s.snapshot = {
    panes,
    dock: s.dock,
    maxVisible: s.maxVisible,
    dockWidthPx: s.dockWidthPx,
    dockHeightPx: s.dockHeightPx,
    page: s.page,
    collapsed: s.collapsed,
    panelOpen: s.panelOpen,
    maximizedId: s.maximizedId,
    fileDragging: s.fileDragging,
    rev: s.rev,
  }
}

function emit(s: InternalStore): void {
  rebuildSnapshot(s)
  for (const fn of s.listeners) {
    try { fn() } catch { /* ignore */ }
  }
}

function getStore(): InternalStore {
  const g = globalThis as unknown as Record<string, InternalStore | undefined>
  if (!g[KEY_STORE]) {
    const init: InternalStore = {
      serverPanes: [],
      localPanes: [],
      dock: readStoredDock(),
      maxVisible: readStoredMaxVisible(),
      dockWidthPx: readStoredPx(LS_WIDTH, DEFAULT_WIDTH, 260, 1200),
      dockHeightPx: readStoredPx(LS_HEIGHT, DEFAULT_HEIGHT, 180, 900),
      page: 0,
      collapsed: false,
      panelOpen: false,
      maximizedId: null,
      fileDragging: false,
      lastServerSeq: -1,
      rev: 0,
      snapshot: null as unknown as IframePanesSnapshot,
      listeners: new Set(),
    }
    rebuildSnapshot(init)
    g[KEY_STORE] = init
  }
  return g[KEY_STORE]!
}

/** 跳转到包含指定 paneId 的那一页（按页翻页）。 */
function focusPaneById(s: InternalStore, paneId: string | null | undefined): void {
  if (!paneId) return
  const all = [...s.serverPanes, ...s.localPanes]
  const idx = all.findIndex((p) => p.id === paneId)
  if (idx >= 0) {
    s.page = Math.floor(idx / s.maxVisible)
    s.collapsed = false
    if (s.maximizedId && s.maximizedId !== paneId) s.maximizedId = null
  }
}

export const iframePanesStore = {
  subscribe(fn: () => void): () => void {
    const s = getStore()
    s.listeners.add(fn)
    return () => { s.listeners.delete(fn) }
  },
  getSnapshot(): IframePanesSnapshot {
    return getStore().snapshot
  },
  /** 从 /webgis/state 同步服务端注册的 HTML 窗格清单。 */
  syncFromServer(
    panes: ServerHtmlPaneEntry[],
    seq: number,
    focusId?: string | null,
  ): void {
    const s = getStore()
    if (seq === s.lastServerSeq && panes.length === s.serverPanes.length) return
    const prevCount = s.serverPanes.length
    s.lastServerSeq = seq
    s.serverPanes = panes.map((p) => ({
      id: p.id,
      title: p.title,
      url: p.url,
      mediaKind: p.mediaKind ?? detectClientMediaKind(p.sourcePath || p.title || p.url),
      sourcePath: p.sourcePath,
      origin: 'server' as const,
      createdAt: p.createdAt,
    }))
    if (s.serverPanes.length > 0) s.panelOpen = true
    if (focusId && (seq > 0 || s.serverPanes.length > prevCount)) {
      focusPaneById(s, focusId)
    }
    emit(s)
  },
  /** 会话切换时清空当前视图并重置序号，等待新会话 /webgis/state 回填。 */
  resetForSessionSwitch(): void {
    const s = getStore()
    for (const p of s.localPanes) {
      if (p.blobUrl) {
        try { URL.revokeObjectURL(p.blobUrl) } catch { /* ignore */ }
      }
    }
    s.serverPanes = []
    s.localPanes = []
    s.lastServerSeq = -1
    s.page = 0
    s.panelOpen = false
    s.maximizedId = null
    emit(s)
  },
  /** 用户通过「打开 ▸ 网页HTML/多媒体」主动打开面板（即使当前尚无文件）。 */
  openPanel(): void {
    const s = getStore()
    s.panelOpen = true
    s.collapsed = false
    emit(s)
  },
  /** 添加一个纯浏览器本地 srcDoc HTML 窗格（无宿主机路径时的兜底）。 */
  addLocalPane(title: string, srcDoc: string): ClientHtmlPane {
    const s = getStore()
    const id = `local_pane_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    const pane: ClientHtmlPane = {
      id,
      title: title || 'HTML',
      srcDoc,
      mediaKind: 'html',
      origin: 'local',
      createdAt: Date.now(),
    }
    s.localPanes = [...s.localPanes, pane]
    s.panelOpen = true
    focusPaneById(s, id)
    emit(s)
    return pane
  },
  /** 添加浏览器本地图片或 MP4 视频窗格（无宿主机路径时用 ObjectURL）。 */
  addLocalMediaPane(title: string, blobUrl: string, mediaKind: 'image' | 'video'): ClientHtmlPane {
    const s = getStore()
    const id = `local_media_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    const pane: ClientHtmlPane = {
      id,
      title: title || (mediaKind === 'video' ? 'video.mp4' : 'image'),
      blobUrl,
      mediaKind,
      origin: 'local',
      createdAt: Date.now(),
    }
    s.localPanes = [...s.localPanes, pane]
    s.panelOpen = true
    focusPaneById(s, id)
    emit(s)
    return pane
  },
  /** 移除本地 srcDoc / 媒体窗格（服务端窗格走 POST /webgis/html-pane/close 并乐观移除）。 */
  removePaneOptimistic(id: string): ClientHtmlPane | null {
    const s = getStore()
    const hitServer = s.serverPanes.find((p) => p.id === id)
    if (hitServer) {
      s.serverPanes = s.serverPanes.filter((p) => p.id !== id)
      emit(s)
      return hitServer
    }
    const hitLocal = s.localPanes.find((p) => p.id === id)
    if (hitLocal) {
      if (hitLocal.blobUrl) {
        try { URL.revokeObjectURL(hitLocal.blobUrl) } catch { /* ignore */ }
      }
      s.localPanes = s.localPanes.filter((p) => p.id !== id)
      emit(s)
      return hitLocal
    }
    return null
  },
  clearAllOptimistic(): void {
    const s = getStore()
    for (const p of s.localPanes) {
      if (p.blobUrl) {
        try { URL.revokeObjectURL(p.blobUrl) } catch { /* ignore */ }
      }
    }
    s.serverPanes = []
    s.localPanes = []
    s.page = 0
    s.panelOpen = false
    s.maximizedId = null
    emit(s)
  },
  setDock(dock: IframeDockSide): void {
    const s = getStore()
    if (s.dock === dock) return
    s.dock = dock
    try { localStorage.setItem(LS_DOCK, dock) } catch { /* ignore */ }
    emit(s)
  },
  setMaxVisible(maxVisible: IframeMaxVisible): void {
    const s = getStore()
    if (s.maxVisible === maxVisible) return
    // 保持当前页首项尽可能仍在可视页内
    const firstVisibleIdx = s.page * s.maxVisible
    s.maxVisible = maxVisible
    s.page = Math.floor(firstVisibleIdx / maxVisible)
    s.maximizedId = null
    try { localStorage.setItem(LS_MAX_VISIBLE, String(maxVisible)) } catch { /* ignore */ }
    emit(s)
  },
  setDockSize(side: IframeDockSide, px: number): void {
    const s = getStore()
    const rounded = Math.round(px)
    if (side === 'right') {
      const clamped = Math.max(260, Math.min(1200, rounded))
      if (s.dockWidthPx === clamped) return
      s.dockWidthPx = clamped
      try { localStorage.setItem(LS_WIDTH, String(clamped)) } catch { /* ignore */ }
    } else {
      const clamped = Math.max(180, Math.min(900, rounded))
      if (s.dockHeightPx === clamped) return
      s.dockHeightPx = clamped
      try { localStorage.setItem(LS_HEIGHT, String(clamped)) } catch { /* ignore */ }
    }
    emit(s)
  },
  setPage(nextPage: number): void {
    const s = getStore()
    const total = Math.max(1, Math.ceil((s.serverPanes.length + s.localPanes.length) / s.maxVisible))
    const clamped = Math.max(0, Math.min(total - 1, Math.floor(nextPage)))
    if (s.page === clamped) return
    s.page = clamped
    s.maximizedId = null
    emit(s)
  },
  setCollapsed(collapsed: boolean): void {
    const s = getStore()
    if (s.collapsed === collapsed) return
    s.collapsed = collapsed
    emit(s)
  },
  toggleMaximize(paneId: string): void {
    const s = getStore()
    s.maximizedId = s.maximizedId === paneId ? null : paneId
    emit(s)
  },
  setFileDragging(dragging: boolean): void {
    const s = getStore()
    if (s.fileDragging === dragging) return
    s.fileDragging = dragging
    emit(s)
  },
}

export function useIframePanes(): IframePanesSnapshot {
  return useSyncExternalStore(iframePanesStore.subscribe, iframePanesStore.getSnapshot)
}

/** 计算按页切片后的当前页窗格与分页元数据（纯函数，便于单测）。 */
export function computeIframePageSlice<T extends { id: string }>(
  panes: readonly T[],
  page: number,
  maxVisible: IframeMaxVisible,
  maximizedId: string | null = null,
): {
  visible: T[]
  page: number
  totalPages: number
  startIndex: number
  endIndex: number
} {
  const totalPages = Math.max(1, Math.ceil(panes.length / maxVisible))
  const safePage = Math.max(0, Math.min(totalPages - 1, Math.floor(page)))
  if (maximizedId) {
    const target = panes.find((p) => p.id === maximizedId)
    if (target) {
      const idx = panes.indexOf(target)
      return { visible: [target], page: safePage, totalPages, startIndex: idx, endIndex: idx }
    }
  }
  const start = safePage * maxVisible
  const visible = panes.slice(start, start + maxVisible)
  return {
    visible,
    page: safePage,
    totalPages,
    startIndex: visible.length > 0 ? start : -1,
    endIndex: visible.length > 0 ? start + visible.length - 1 : -1,
  }
}
