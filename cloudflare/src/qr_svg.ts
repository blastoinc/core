/** Byte-mode QR codes as SVG. Versions 1 to 15, error correction M. Keep in sync with blasto_node/qr_svg.py. */

const ECC_M: Array<[number, number, number, number, number] | null> = [
  null,
  [10, 1, 16, 0, 0], [16, 1, 28, 0, 0], [26, 1, 44, 0, 0], [18, 2, 32, 0, 0], [24, 2, 43, 0, 0],
  [16, 4, 27, 0, 0], [18, 4, 31, 0, 0], [22, 2, 38, 2, 39], [22, 3, 36, 2, 37], [26, 4, 43, 1, 44],
  [30, 1, 50, 4, 51], [22, 6, 36, 2, 37], [22, 8, 37, 1, 38], [24, 4, 40, 5, 41], [24, 5, 41, 5, 42],
]
const ALIGN: Array<number[] | null> = [
  null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46],
  [6, 28, 50], [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66], [6, 26, 48, 70],
]
const EXP = new Array<number>(512).fill(0)
const LOG = new Array<number>(256).fill(0)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    EXP[i] = x
    LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]
}

const mul = (a: number, b: number) => a && b ? EXP[LOG[a] + LOG[b]] : 0

function rsGenerator(degree: number) {
  let poly = [1]
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0)
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= mul(poly[j], EXP[i])
    }
    poly = next
  }
  return poly
}

function rsEncode(data: number[], degree: number) {
  const gen = rsGenerator(degree)
  const ecc = new Array(degree).fill(0)
  for (const byte of data) {
    const factor = byte ^ ecc[0]
    ecc.shift()
    ecc.push(0)
    if (factor) for (let i = 0; i < degree; i++) ecc[i] ^= mul(gen[i + 1], factor)
  }
  return ecc
}

const capacity = (version: number) => {
  const [, g1, d1, g2, d2] = ECC_M[version]!
  return g1 * d1 + g2 * d2
}

function versionFor(nbytes: number) {
  for (let version = 1; version <= 15; version++) {
    const countBits = version < 10 ? 8 : 16
    if (4 + countBits + 8 * nbytes <= capacity(version) * 8) return version
  }
  throw new Error("QR payload is too long")
}

function bitsToBytes(bits: string, size: number) {
  bits += "0".repeat((8 - bits.length % 8) % 8)
  const data = []
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8), 2))
  const pad = [0xec, 0x11]
  for (let i = 0; data.length < size; i++) data.push(pad[i % 2])
  return data.slice(0, size)
}

function codewords(payload: string, version: number) {
  const data = new TextEncoder().encode(payload)
  const countBits = version < 10 ? 8 : 16
  let bits = "0100" + data.length.toString(2).padStart(countBits, "0") +
    Array.from(data, b => b.toString(2).padStart(8, "0")).join("")
  const cap = capacity(version) * 8
  bits += "0".repeat(Math.min(4, cap - bits.length))
  const raw = bitsToBytes(bits, capacity(version))
  const [ec, g1, d1, g2, d2] = ECC_M[version]!
  const blocks: number[][] = [], eccs: number[][] = []
  let offset = 0
  for (const [count, size] of [[g1, d1], [g2, d2]] as const) {
    for (let i = 0; i < count; i++) {
      const block = raw.slice(offset, offset + size)
      offset += size
      blocks.push(block)
      eccs.push(rsEncode(block, ec))
    }
  }
  const out: number[] = []
  for (let i = 0; i < Math.max(...blocks.map(b => b.length)); i++)
    for (const block of blocks) if (i < block.length) out.push(block[i])
  for (let i = 0; i < ec; i++) for (const block of eccs) out.push(block[i])
  return out
}

const sizeOf = (version: number) => 21 + 4 * (version - 1)

function finder(grid: boolean[][], reserved: boolean[][], row: number, col: number) {
  for (let r = -1; r < 8; r++) for (let c = -1; c < 8; c++) {
    const rr = row + r, cc = col + c
    if (rr >= 0 && rr < grid.length && cc >= 0 && cc < grid.length) {
      grid[rr][cc] = r >= 0 && r <= 6 && c >= 0 && c <= 6 &&
        (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4))
      reserved[rr][cc] = true
    }
  }
}

function align(grid: boolean[][], reserved: boolean[][], version: number) {
  const centers = ALIGN[version]!
  const last = sizeOf(version) - 7
  for (const r of centers) for (const c of centers) {
    if ((r === 6 && c === 6) || (r === 6 && c === last) || (r === last && c === 6)) continue
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
      grid[r + dr][c + dc] = Math.max(Math.abs(dr), Math.abs(dc)) !== 1
      reserved[r + dr][c + dc] = true
    }
  }
}

function formatBits(mask: number) {
  const data = mask
  let bits = data << 10
  const poly = 0b10100110111
  for (let i = 14; i >= 10; i--) if (bits & (1 << i)) bits ^= poly << (i - 10)
  return ((data << 10) | bits) ^ 0b101010000010010
}

function versionBits(version: number) {
  let bits = version << 12
  const poly = 0b1111100100101
  for (let i = 17; i >= 12; i--) if (bits & (1 << i)) bits ^= poly << (i - 12)
  return (version << 12) | bits
}

function placeFormat(grid: boolean[][], reserved: boolean[][], mask: number) {
  const bits = formatBits(mask), n = grid.length
  const positions: [number, number][] = [
    ...Array.from({ length: 6 }, (_, i) => [8, i] as [number, number]),
    [8, 7], [8, 8], [7, 8],
    ...Array.from({ length: 6 }, (_, i) => [5 - i, 8] as [number, number]),
  ]
  const other: [number, number][] = [
    ...Array.from({ length: 7 }, (_, i) => [n - 1 - i, 8] as [number, number]),
    ...Array.from({ length: 8 }, (_, i) => [8, n - 8 + i] as [number, number]),
  ]
  for (let i = 0; i < 15; i++) {
    const dark = !!(bits & (1 << (14 - i)))
    grid[positions[i][0]][positions[i][1]] = dark
    reserved[positions[i][0]][positions[i][1]] = true
    grid[other[i][0]][other[i][1]] = dark
    reserved[other[i][0]][other[i][1]] = true
  }
  grid[n - 8][8] = true
  reserved[n - 8][8] = true
}

function placeVersion(grid: boolean[][], reserved: boolean[][], version: number) {
  if (version < 7) return
  const bits = versionBits(version), n = grid.length
  for (let i = 0; i < 18; i++) {
    const dark = !!(bits & (1 << i)), r = Math.floor(i / 3), c = i % 3
    grid[r][n - 11 + c] = dark
    reserved[r][n - 11 + c] = true
    grid[n - 11 + c][r] = dark
    reserved[n - 11 + c][r] = true
  }
}

function maskFn(mask: number, r: number, c: number) {
  return [
    (r + c) % 2 === 0, r % 2 === 0, c % 3 === 0, (r + c) % 3 === 0,
    (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r * c) % 2 + (r * c) % 3 === 0,
    ((r * c) % 2 + (r * c) % 3) % 2 === 0,
    ((r + c) % 2 + (r * c) % 3) % 2 === 0,
  ][mask]
}

function penalty(grid: boolean[][]) {
  const n = grid.length
  let score = 0
  const runScore = (cells: boolean[]) => {
    let run = 1, last = cells[0], add = 0
    for (const cell of cells.slice(1)) {
      if (cell === last) run++
      else {
        if (run >= 5) add += run - 2
        run = 1
        last = cell
      }
    }
    return add + (run >= 5 ? run - 2 : 0)
  }
  for (const row of grid) score += runScore(row)
  for (let c = 0; c < n; c++) score += runScore(grid.map(row => row[c]))
  for (let r = 0; r < n - 1; r++) for (let c = 0; c < n - 1; c++)
    if (grid[r][c] === grid[r][c + 1] && grid[r][c] === grid[r + 1][c] && grid[r][c] === grid[r + 1][c + 1]) score += 3
  const pattern = [true, false, true, true, true, false, true, false, false, false, false]
  const reverse = [...pattern].reverse()
  const match = (seq: boolean[], want: boolean[]) => seq.every((v, i) => v === want[i])
  for (let r = 0; r < n; r++) for (let c = 0; c < n - 10; c++) {
    const seq = grid[r].slice(c, c + 11)
    if (match(seq, pattern) || match(seq, reverse)) score += 40
  }
  for (let c = 0; c < n; c++) for (let r = 0; r < n - 10; r++) {
    const seq = Array.from({ length: 11 }, (_, i) => grid[r + i][c])
    if (match(seq, pattern) || match(seq, reverse)) score += 40
  }
  const dark = grid.reduce((sum, row) => sum + row.filter(Boolean).length, 0)
  score += Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n)) * 10
  return score
}

export function matrix(text: string) {
  const version = versionFor(new TextEncoder().encode(text).length)
  const n = sizeOf(version)
  const reserved = Array.from({ length: n }, () => Array<boolean>(n).fill(false))
  const base = Array.from({ length: n }, () => Array<boolean>(n).fill(false))
  finder(base, reserved, 0, 0)
  finder(base, reserved, 0, n - 7)
  finder(base, reserved, n - 7, 0)
  align(base, reserved, version)
  for (let i = 0; i < n; i++) {
    if (!reserved[6][i]) { base[6][i] = i % 2 === 0; reserved[6][i] = true }
    if (!reserved[i][6]) { base[i][6] = i % 2 === 0; reserved[i][6] = true }
  }
  placeVersion(base, reserved, version)
  const dummy = base.map(row => row.slice()), dummyRes = reserved.map(row => row.slice())
  placeFormat(dummy, dummyRes, 0)
  const bits0 = codewords(text, version).map(b => b.toString(2).padStart(8, "0")).join("")
  const leftover = n * n - dummyRes.flat().filter(Boolean).length
  const bits = bits0 + "0".repeat(Math.max(0, leftover - bits0.length))
  let best: boolean[][] | null = null, bestScore: number | null = null
  for (let mask = 0; mask < 8; mask++) {
    const grid = base.map(row => row.slice())
    placeFormat(grid, dummyRes.map(row => row.slice()), mask)
    let index = 0, upward = true, col = n - 1
    while (col > 0) {
      if (col === 6) col--
      const rows = upward ? Array.from({ length: n }, (_, i) => n - 1 - i) : Array.from({ length: n }, (_, i) => i)
      for (const row of rows) for (const dc of [0, -1]) {
        const c = col + dc
        if (dummyRes[row][c]) continue
        let dark = index < bits.length && bits[index] === "1"
        index++
        if (maskFn(mask, row, c)) dark = !dark
        grid[row][c] = dark
      }
      upward = !upward
      col -= 2
    }
    const score = penalty(grid)
    if (bestScore === null || score < bestScore) { best = grid; bestScore = score }
  }
  return best!
}

export function svg(text: string, scale = 6, border = 4) {
  const grid = matrix(text), n = grid.length, dim = (n + border * 2) * scale
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" role="img">`,
    `<rect width="${dim}" height="${dim}" fill="#fff"/>`]
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (grid[r][c])
    parts.push(`<rect x="${(c + border) * scale}" y="${(r + border) * scale}" width="${scale}" height="${scale}" fill="#000"/>`)
  parts.push("</svg>")
  return parts.join("")
}
