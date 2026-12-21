import { inflateSync } from 'node:zlib'

interface DecodedImage {
  width: number
  height: number
  channels: number
  data: Uint8Array
}

/** Decode an 8-bit non-interlaced PNG (grey/RGB/RGBA/palette) without native deps. */
function decodePng(buffer: Uint8Array): DecodedImage | undefined {
  if (buffer.length < 32) return undefined
  if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) return undefined
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  const idat: Uint8Array[] = []
  let palette: Uint8Array | undefined
  while (offset + 8 <= buffer.length) {
    const length = view.getUint32(offset)
    const type = String.fromCharCode(buffer[offset + 4], buffer[offset + 5], buffer[offset + 6], buffer[offset + 7])
    const start = offset + 8
    const end = start + length
    if (end > buffer.length) break
    if (type === 'IHDR') {
      width = view.getUint32(start)
      height = view.getUint32(start + 4)
      bitDepth = buffer[start + 8]
      colorType = buffer[start + 9]
      interlace = buffer[start + 12]
    } else if (type === 'PLTE') {
      palette = buffer.subarray(start, end)
    } else if (type === 'IDAT') {
      idat.push(buffer.subarray(start, end))
    } else if (type === 'IEND') {
      break
    }
    offset = end + 4
  }
  if (width <= 0 || height <= 0 || width * height > 12_000_000) return undefined
  if (interlace !== 0 || bitDepth !== 8) return undefined
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 3 ? 1 : 0
  if (channels === 0) return undefined

  let raw: Buffer
  try {
    raw = inflateSync(Buffer.concat(idat.map(chunk => Buffer.from(chunk))))
  } catch {
    return undefined
  }
  const stride = width * channels
  if (raw.length < (stride + 1) * height) return undefined
  const pixels = Buffer.alloc(stride * height)
  let pos = 0
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos]
    pos += 1
    const rowStart = y * stride
    const prevStart = (y - 1) * stride
    for (let x = 0; x < stride; x += 1) {
      const value = raw[pos + x]
      const left = x >= channels ? pixels[rowStart + x - channels] : 0
      const up = y > 0 ? pixels[prevStart + x] : 0
      const upLeft = y > 0 && x >= channels ? pixels[prevStart + x - channels] : 0
      let out = value
      if (filter === 1) out = (value + left) & 0xff
      else if (filter === 2) out = (value + up) & 0xff
      else if (filter === 3) out = (value + ((left + up) >> 1)) & 0xff
      else if (filter === 4) {
        const p = left + up - upLeft
        const pa = Math.abs(p - left)
        const pb = Math.abs(p - up)
        const pc = Math.abs(p - upLeft)
        out = (value + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft)) & 0xff
      }
      pixels[rowStart + x] = out
    }
    pos += stride
  }
  if (colorType === 3) {
    if (palette === undefined) return undefined
    const rgb = Buffer.alloc(width * height * 3)
    for (let i = 0; i < width * height; i += 1) {
      const index = pixels[i]
      rgb[i * 3] = palette[index * 3] ?? 0
      rgb[i * 3 + 1] = palette[index * 3 + 1] ?? 0
      rgb[i * 3 + 2] = palette[index * 3 + 2] ?? 0
    }
    return { width, height, channels: 3, data: rgb }
  }
  return { width, height, channels, data: pixels }
}

const HUE_NAMES: Array<[number, string]> = [
  [15, '红'],
  [45, '橙'],
  [70, '黄'],
  [160, '绿'],
  [200, '青'],
  [260, '蓝'],
  [290, '紫'],
  [330, '洋红'],
  [361, '红'],
]

function hueName(hue: number): string {
  for (const [limit, name] of HUE_NAMES) {
    if (hue < limit) return name
  }
  return '红'
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)]
}

function compressRanges(values: number[]): string {
  const first = values[0]
  if (first === undefined) return '无'
  const parts: string[] = []
  let start = first
  let previous = first
  for (let i = 1; i <= values.length; i += 1) {
    const current = values[i]
    if (i === values.length || current !== previous + 1) {
      parts.push(start === previous ? String(start) : `${start}-${previous}`)
      start = current ?? previous
    }
    previous = current ?? previous
  }
  return parts.join(', ')
}

/**
 * Pick the arithmetic progression of integers inside OCR text whose length
 * matches the number of tick marks, e.g. "0 5 10 15 20 25 30" for 7 ticks.
 * A vertical axis often leaves a longer run of numbers behind ("95 90 .. 60"),
 * so length alone is not enough: prefer a run that reads left to right in the
 * text and that starts at zero.
 */
/**
 * Axis labels sit on the last non-empty line; earlier lines hold the plot's
 * numeric annotations (value labels, legends), which would otherwise pollute
 * the arithmetic search.
 */
function parseAxisLabels(text: string, tickCount: number): { start: number; step: number } | undefined {
  const lines = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const parsed = parseAxisLabelsFromLine(lines[index] as string, tickCount)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

function parseAxisLabelsFromLine(text: string, tickCount: number): { start: number; step: number } | undefined {
  if (tickCount < 2) return undefined
  const positions = new Map<number, number>()
  for (const match of text.matchAll(/(?<![\d.])-?\d+(?![\d.])/g)) {
    const value = Number(match[0])
    if (!Number.isFinite(value) || Math.abs(value) >= 1_000_000) continue
    if (!positions.has(value)) positions.set(value, match.index ?? 0)
  }
  const numbers = [...positions.keys()].sort((left, right) => left - right)
  let best: { start: number; step: number; score: number } | undefined
  for (const start of numbers) {
    for (const second of numbers) {
      const step = second - start
      if (step <= 0) continue
      // OCR regularly drops a tick (25 read as "p"), so count how many grid
      // positions are present instead of requiring an unbroken run.
      const values: number[] = []
      for (let index = 0; index < tickCount; index += 1) {
        const candidate = start + index * step
        if (positions.has(candidate)) values.push(candidate)
      }
      const missing = tickCount - values.length
      if (values.length < 2 || missing > 2) continue
      const last = start + (tickCount - 1) * step
      let ascending = true
      for (let index = 1; index < values.length; index += 1) {
        const previous = positions.get(values[index - 1] as number) ?? -1
        const current = positions.get(values[index] as number) ?? -1
        if (current < previous) ascending = false
      }
      let score = 0
      if (ascending) score += 3
      if (start === 0) score += 3
      else if (start < 0 && last > 0) score += 2
      if (Math.abs(start) <= 5_000 && Math.abs(last) <= 50_000) score += 1
      if (missing === 1) score -= 1
      const better = best === undefined
        || score > best.score
        || (score === best.score && Math.abs(start) < Math.abs(best.start))
      if (better) best = { start, step, score }
    }
  }
  if (best === undefined || best.score < 3) return undefined
  return { start: best.start, step: best.step }
}

interface SeriesColor { name: string; hue: number; pixels: number }

/**
 * Read a two-line chart out of a PNG and describe how the curves relate at each
 * integer x position, so the model compares numbers instead of eyeballing.
 * `ocrText` supplies the axis tick labels (positions come from the tick marks).
 */
export function describeChartPng(bytes: Uint8Array, ocrText = ''): string | undefined {
  const image = decodePng(bytes)
  if (image === undefined) return undefined
  const { width, height, channels, data } = image
  const rgbAt = (x: number, y: number): [number, number, number] => {
    const index = (y * width + x) * channels
    return [data[index], data[index + 1], data[index + 2]]
  }
  const isDark = (x: number, y: number): boolean => {
    const [r, g, b] = rgbAt(x, y)
    return r < 140 && g < 140 && b < 140
  }

  const darkRow = new Int32Array(height)
  const darkCol = new Int32Array(width)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (isDark(x, y)) {
        darkRow[y] += 1
        darkCol[x] += 1
      }
    }
  }
  const rows: number[] = []
  for (let y = 0; y < height; y += 1) if (darkRow[y] > width * 0.5) rows.push(y)
  const cols: number[] = []
  for (let x = 0; x < width; x += 1) if (darkCol[x] > height * 0.5) cols.push(x)
  if (rows.length < 2 || cols.length < 2) return undefined
  const top = rows[0] ?? 0
  const bottom = rows[rows.length - 1] ?? 0
  const left = cols[0] ?? 0
  const right = cols[cols.length - 1] ?? 0
  if (bottom - top < 40 || right - left < 60) return undefined

  const tickRows = [bottom + 2, bottom + 3, bottom + 4, bottom + 5]
  const tickColumns: number[] = []
  for (let x = left; x <= right; x += 1) {
    for (const y of tickRows) {
      if (y < height && isDark(x, y)) { tickColumns.push(x); break }
    }
  }
  const xTicks: number[] = []
  let runStart = -1
  for (let i = 0; i <= tickColumns.length; i += 1) {
    const current = tickColumns[i]
    const previous = tickColumns[i - 1]
    if (i === 0) { runStart = current; continue }
    if (i === tickColumns.length || current - previous > 1) {
      xTicks.push((runStart + previous) / 2)
      runStart = current
    }
  }
  if (xTicks.length < 2) return undefined

  const bins = new Map<number, number>()
  for (let y = top + 1; y < bottom; y += 1) {
    for (let x = left + 1; x < right; x += 1) {
      const [r, g, b] = rgbAt(x, y)
      const max = Math.max(r, g, b)
      const min = Math.min(r, g, b)
      if (max < 64 || (max - min) / max < 0.25) continue
      const delta = max - min
      let hue = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4
      hue *= 60
      if (hue < 0) hue += 360
      const bin = Math.floor(hue / 15)
      bins.set(bin, (bins.get(bin) ?? 0) + 1)
    }
  }
  const area = (bottom - top) * (right - left)
  const minPixels = Math.max(80, Math.round(area * 0.0008))
  const ordered = [...bins.entries()].filter(([, count]) => count >= minPixels).sort((a, b) => b[1] - a[1])
  if (ordered.length < 2) return undefined
  const series: SeriesColor[] = ordered.slice(0, 2).map(([bin, pixels]) => {
    const hue = bin * 15 + 7.5
    return { name: hueName(hue), hue, pixels }
  })
  const leading = series[0]
  const runnerUp = series[1]
  if (leading === undefined || runnerUp === undefined) return undefined
  if (leading.name === runnerUp.name) runnerUp.name = `${runnerUp.name}2`

  const matchSeries = (r: number, g: number, b: number): number => {
    const max = Math.max(r, g, b)
    const min = Math.min(r, g, b)
    if (max < 64 || (max - min) / max < 0.25) return -1
    const delta = max - min
    let hue = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4
    hue *= 60
    if (hue < 0) hue += 360
    let best = -1
    let bestDistance = 22
    for (let i = 0; i < series.length; i += 1) {
      const raw = Math.abs(hue - series[i].hue)
      const distance = Math.min(raw, 360 - raw)
      if (distance < bestDistance) { bestDistance = distance; best = i }
    }
    return best
  }

  const tracks: Array<Array<number | undefined>> = series.map(() => [])
  for (let x = left + 1; x < right; x += 1) {
    const perSeries: number[][] = series.map(() => [])
    for (let y = top + 1; y < bottom; y += 1) {
      const [r, g, b] = rgbAt(x, y)
      const index = matchSeries(r, g, b)
      if (index >= 0) perSeries[index].push(y)
    }
    for (let i = 0; i < series.length; i += 1) {
      const positions = perSeries[i]
      const groups: number[] = []
      let start = 0
      for (let k = 1; k <= positions.length; k += 1) {
        if (k === positions.length || positions[k] - positions[k - 1] > 2) {
          const slice = positions.slice(start, k)
          if (slice.length > 0) groups.push(median(slice))
          start = k
        }
      }
      const previous = tracks[i][tracks[i].length - 1]
      let chosen: number | undefined
      if (previous === undefined) {
        chosen = groups.length > 0 ? median(groups) : undefined
      } else if (groups.length > 0) {
        let best = Number.POSITIVE_INFINITY
        for (const center of groups) {
          const distance = Math.abs(center - previous)
          if (distance < best) { best = distance; chosen = center }
        }
        if (best > 45) chosen = undefined
      }
      tracks[i].push(chosen)
    }
  }

  const columnOffset = left + 1
  const definedColumns: number[] = []
  const paintedColumns: number[] = []
  for (let i = 0; i < tracks[0].length; i += 1) {
    if (tracks.every(track => track[i] !== undefined)) definedColumns.push(i + columnOffset)
    if (tracks.some(track => track[i] !== undefined)) paintedColumns.push(i + columnOffset)
  }
  if (definedColumns.length < 8 || paintedColumns.length < 10) return undefined

  const valueAt = (track: Array<number | undefined>, column: number): number | undefined => {
    const center = Math.round(column)
    const collected: number[] = []
    for (let x = center - 1; x <= center + 1; x += 1) {
      const value = track[x - columnOffset]
      if (value !== undefined) collected.push(value)
    }
    if (collected.length === 0) return undefined
    return median(collected)
  }

  const labels = parseAxisLabels(ocrText, xTicks.length)
  const firstColumn = paintedColumns[0] ?? 0
  const lastColumn = paintedColumns[paintedColumns.length - 1] ?? 0
  if (labels === undefined) {
    return [
      `折线图 ${width}x${height}：坐标框 x ${left}..${right}, y ${top}..${bottom}，纵轴像素越小数值越高`,
      `两条曲线：${leading.name}（${leading.pixels} 像素）与 ${runnerUp.name}（${runnerUp.pixels} 像素）`,
      '横轴刻度标签未能识别，无法把这些曲线换算成整数坐标；只能说明图里有两条曲线，不要凭空给出具体取值。',
    ].join('\n')
  }

  const samples: Array<{ key: number; values: Array<number | undefined> }> = []
  const tickOrigin = xTicks[0] ?? left
  const pixelPerStep = ((xTicks[xTicks.length - 1] ?? right) - tickOrigin) / (xTicks.length - 1)
  const valuePerPixel = labels.step / pixelPerStep
  const valueAtColumn = (column: number): number => labels.start + (column - tickOrigin) * valuePerPixel
  const firstValue = Math.ceil(valueAtColumn(firstColumn) - 0.2)
  const lastValue = Math.floor(valueAtColumn(lastColumn) + 0.2)
  if (lastValue - firstValue < 2) return undefined
  for (let value = firstValue; value <= lastValue; value += 1) {
    const column = tickOrigin + (value - labels.start) / valuePerPixel
    samples.push({ key: value, values: tracks.map(track => valueAt(track, column)) })
  }
  const calibration = `横轴刻度 ${labels.start}..${labels.start + labels.step * (xTicks.length - 1)}（步长 ${labels.step}），数据点落在 ${firstValue}..${lastValue}`

  const first = leading
  const second = runnerUp
  const firstHigher: number[] = []
  const secondHigher: number[] = []
  const tied: number[] = []
  for (const sample of samples) {
    const [a, b] = sample.values
    if (a === undefined || b === undefined) continue
    if (Math.abs(a - b) <= 1) tied.push(sample.key)
    else if (a < b) firstHigher.push(sample.key)
    else secondHigher.push(sample.key)
  }
  const detail = samples
    .slice(0, 12)
    .map(sample => {
      const [a, b] = sample.values
      if (a === undefined || b === undefined) return `${sample.key}:?`
      const sign = Math.abs(a - b) <= 1 ? '=' : a < b ? '>' : '<'
      return `${sample.key}:${sign}`
    })
    .join(' ')

  return [
    `折线图 ${width}x${height}：坐标框 x ${left}..${right}, y ${top}..${bottom}，纵轴像素越小数值越高`,
    `两条曲线：${first.name}（${first.pixels} 像素）与 ${second.name}（${second.pixels} 像素）`,
    calibration,
    `${first.name} 高于 ${second.name} 的整数点：${compressRanges(firstHigher)}`,
    `${second.name} 高于 ${first.name} 的整数点：${compressRanges(secondHigher)}`,
    `基本重合（±1px）：${compressRanges(tied)}`,
    `前 ${Math.min(12, samples.length)} 个点符号（${first.name} 相对 ${second.name}，> 表示 ${first.name} 更高，? 表示该点两线重叠或其中一条未绘出、无法判定）：${detail}`,
  ].join('\n')
}
