import { describe, expect, it } from 'vitest'
import { toPhysicalBounds } from './native-browser-bounds'

describe('toPhysicalBounds', () => {
  it('按 devicePixelRatio 把占位元素矩形换算为物理像素整数边界', () => {
    expect(toPhysicalBounds({ left: 100.4, top: 80.6, width: 640.2, height: 480.7 }, 1.5, true)).toEqual({
      x: 151,
      y: 121,
      width: 960,
      height: 721
    })
  })

  it('1x 屏直接取整并夹到非负坐标', () => {
    expect(toPhysicalBounds({ left: -24, top: 12.4, width: 300.5, height: 200.4 }, 1, true)).toEqual({
      x: 0,
      y: 12,
      width: 301,
      height: 200
    })
  })

  it('面板收起或尺寸不足 1px 时输出零边界（Rust 侧隐藏子 WebView）', () => {
    const rect = { left: 10, top: 20, width: 500, height: 400 }
    expect(toPhysicalBounds(rect, 2, false)).toEqual({ x: 0, y: 0, width: 0, height: 0 })
    expect(toPhysicalBounds({ ...rect, width: 0.4 }, 2, true)).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0
    })
    expect(toPhysicalBounds({ ...rect, height: 0 }, 2, true)).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0
    })
  })

  it('非法缩放比例回退为 1，非法坐标按 0 处理', () => {
    expect(toPhysicalBounds({ left: Number.NaN, top: 15, width: 320, height: 240 }, 0, true)).toEqual({
      x: 0,
      y: 15,
      width: 320,
      height: 240
    })
    expect(toPhysicalBounds({ left: 5, top: 5, width: 320, height: 240 }, Number.NaN, true)).toEqual({
      x: 5,
      y: 5,
      width: 320,
      height: 240
    })
  })
})
