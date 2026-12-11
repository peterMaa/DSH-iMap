/**
 * 3D Tiles 密钥配置（Cesium Ion Access Token + Google Photorealistic 3D Tiles API Key）：
 * 密钥仅存 DSH 凭据存储（GUI 配置文件仅保存引用，绝不落盘明文）。
 * /webgis/state 下发完整值给客户端 Tile3DLayer 使用；设置页 GET 仅回传脱敏掩码。
 */

export const CESIUM_ION_TOKEN_REF = 'WEBGIS_CESIUM_ION_TOKEN'
export const GOOGLE_3DTILES_KEY_REF = 'WEBGIS_GOOGLE_3DTILES_KEY'

export interface Tile3DConfig {
  cesiumIonToken: string
  googleMapsApiKey: string
}

export interface Tile3DStored {
  cesiumIonTokenRef?: string
  googleMapsApiKeyRef?: string
}

export interface Tile3DView {
  cesiumIonTokenMask: string
  cesiumIonTokenSet: boolean
  googleMapsApiKeyMask: string
  googleMapsApiKeySet: boolean
}

export function maskSecretKey(key: string): string {
  if (!key) return ''
  if (key.length <= 8) return '****'
  return `${key.slice(0, 4)}****${key.slice(-4)}`
}

export function tile3dView(cfg: Tile3DConfig): Tile3DView {
  return {
    cesiumIonTokenMask: maskSecretKey(cfg.cesiumIonToken),
    cesiumIonTokenSet: cfg.cesiumIonToken.length > 0,
    googleMapsApiKeyMask: maskSecretKey(cfg.googleMapsApiKey),
    googleMapsApiKeySet: cfg.googleMapsApiKey.length > 0,
  }
}
