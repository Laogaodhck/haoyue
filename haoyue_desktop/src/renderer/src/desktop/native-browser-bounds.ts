/**
 * 把占位元素的 CSS 像素矩形换算为原生子 WebView 需要的物理像素边界。
 *
 * - 位置相对主窗口客户区左上角（`getBoundingClientRect` 即视口坐标）；
 * - 宽高按 `devicePixelRatio` 放大后取整；
 * - 面板未展开（`visible=false`）或尺寸不足 1px 时输出 0 宽高，Rust 侧据此隐藏子 WebView。
 */
export interface PhysicalBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface CssRect {
  left: number
  top: number
  width: number
  height: number
}

export function toPhysicalBounds(rect: CssRect, devicePixelRatio: number, visible: boolean): PhysicalBounds {
  const ratio = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1
  if (!visible || !(rect.width >= 1) || !(rect.height >= 1)) {
    return { x: 0, y: 0, width: 0, height: 0 }
  }
  const left = Number.isFinite(rect.left) ? rect.left : 0
  const top = Number.isFinite(rect.top) ? rect.top : 0
  return {
    x: Math.max(0, Math.round(left * ratio)),
    y: Math.max(0, Math.round(top * ratio)),
    width: Math.max(1, Math.round(rect.width * ratio)),
    height: Math.max(1, Math.round(rect.height * ratio))
  }
}
