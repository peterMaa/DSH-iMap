/**
 * tile3d 懒 chunk 入口（assets/tile3d.js，id: dsh-duckmap/tile3d）。
 * 仅在会话出现 Tile3DLayer 图层时按需加载，不增加 deck.js 与 gis.js 体积。
 */
import { registerChunk } from '../chunk-loader.js'
import { createTile3DController } from '../deck/tile3d-controller.js'

const api = { createTile3DController }
registerChunk('tile3d', api)

export { createTile3DController }
export default api
