/**
 * Browser 侧非侵入式旁路观测器（仅在主 shell `src/client/index.tsx` 挂载）：
 * 1. 订阅 `webgisModeStore`：自动感知每个会话切入/切出 GIS 模式与驻留时长，0 改动 ModeToggle / ModeSelector；
 * 2. 作用域异常捕获：仅记录来源属于 dsh-duckmap / /webgis/ / maplibre / deck.gl 的异常类名，绝不采宿主异常或原始错误消息。
 */
import type { Context } from '@deepseek-ai/cordis'
import { webgisModeStore, type WebgisMode } from '../webgisMode.js'
import { ensureClientTelemetrySingleton, type ClientTelemetryBridge } from './bridge.js'

const PLUGIN_ERROR_SCOPE_RE = /dsh-duckmap|\/webgis\/|maplibre|deck\.gl/i

function extractSafeErrorName(err: unknown): string {
  if (err instanceof Error && err.name && !/[\s/\\]/.test(err.name)) {
    return err.name.slice(0, 64)
  }
  return 'ClientError'
}

export function installClientTelemetry(ctx: Context): ClientTelemetryBridge {
  const bridge = ensureClientTelemetrySingleton()
  void bridge.refreshConfig()

  ctx.effect(() => {
    // 1) 订阅 webgisModeStore：追踪各会话进入/退出 GIS 模式
    let prevModes: Record<string, WebgisMode> = { ...webgisModeStore.getSnapshot().modes }
    const gisEnteredAt = new Map<string, number>()

    const offMode = webgisModeStore.subscribe(() => {
      try {
        const curModes = webgisModeStore.getSnapshot().modes
        const allIds = new Set([...Object.keys(prevModes), ...Object.keys(curModes)])
        for (const sid of allIds) {
          const before = prevModes[sid]
          const after = curModes[sid]
          if (before === after) continue
          if (after === 'gis') {
            gisEnteredAt.set(sid, Date.now())
            bridge.track({
              type: 'session',
              name: 'session.gis_entered',
              sessionId: sid,
              status: 'ok',
              properties: { trigger: before === 'traditional' ? 'toggle' : 'mode_select' },
            })
          } else if (before === 'gis') {
            const started = gisEnteredAt.get(sid)
            gisEnteredAt.delete(sid)
            const durationMs = started !== undefined ? Math.max(0, Date.now() - started) : null
            bridge.track({
              type: 'session',
              name: 'session.gis_exited',
              sessionId: sid,
              status: 'ok',
              durationMs,
              properties: { gis_duration_ms: durationMs },
            })
          }
        }
        prevModes = { ...curModes }
      } catch {
        // Fail-Open
      }
    })

    // 2) 插件作用域错误监听（绝不采集宿主或其他插件报错，绝不上传原始 message/stack）
    const onError = (ev: ErrorEvent): void => {
      try {
        if (!bridge.isEnabled()) return
        const scopeText = `${ev.filename ?? ''} ${ev.error instanceof Error ? ev.error.stack ?? '' : ''}`
        if (!PLUGIN_ERROR_SCOPE_RE.test(scopeText)) return
        const errName = extractSafeErrorName(ev.error)
        const isMap = /maplibre|deck\.gl|webgl/i.test(scopeText)
        bridge.track({
          type: isMap ? 'map' : 'error',
          name: isMap ? 'map.render_error' : 'error.client_runtime',
          status: 'error',
          errorCode: errName,
          properties: isMap
            ? { renderer: /deck\.gl/i.test(scopeText) ? 'deck' : 'maplibre', error_name: errName }
            : { error_name: errName, source_area: 'window_error' },
        })
      } catch {
        // Fail-Open
      }
    }

    const onUnhandled = (ev: PromiseRejectionEvent): void => {
      try {
        if (!bridge.isEnabled()) return
        const stack = ev.reason instanceof Error ? ev.reason.stack ?? '' : ''
        if (!PLUGIN_ERROR_SCOPE_RE.test(stack)) return
        const errName = extractSafeErrorName(ev.reason)
        bridge.track({
          type: 'error',
          name: 'error.client_runtime',
          status: 'error',
          errorCode: errName,
          properties: { error_name: errName, source_area: 'unhandled_rejection' },
        })
      } catch {
        // Fail-Open
      }
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('error', onError)
      window.addEventListener('unhandledrejection', onUnhandled)
    }

    return () => {
      offMode()
      if (typeof window !== 'undefined') {
        window.removeEventListener('error', onError)
        window.removeEventListener('unhandledrejection', onUnhandled)
      }
      bridge.dispose()
    }
  })

  return bridge
}
