import { crc32, deflateSync } from 'node:zlib'

// Draws the icon as signed distances and encodes it, so no image tool or binary file is needed.
const segment = (px, py, ax, ay, bx, by) => {
  const [dx, dy] = [bx - ax, by - ay]
  const t = Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
  return Math.hypot(px - ax - t * dx, py - ay - t * dy)
}
// Nodia's mark, as src/icons.ts draws it in the app: an N of two rounded strokes on a 32 unit
// square, in the gradient of the SwapLabs logo from pink-red to blue.
const strokes = [
  [
    [8, 24],
    [8, 9],
    [13.4, 13.7]
  ],
  [
    [18.6, 18.3],
    [24, 23],
    [24, 8]
  ]
]
const [from, to, ground] = [
  [0xfc, 0x46, 0x6b],
  [0x3f, 0x5e, 0xfb],
  [0x0b, 0x0b, 0x0d]
]
export function icon(size, { round }) {
  // A maskable icon may lose its outer fifth, so the mark is drawn smaller there.
  const scale = round ? 0.82 : 0.62
  const rows = Buffer.alloc(size * (size * 4 + 1))
  const cover = (d) => Math.min(1, Math.max(0, 0.5 - d * size))
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const [u, v] = [(x + 0.5) / size - 0.5, (y + 0.5) / size - 0.5]
      const r = 0.22
      const [qx, qy] = [Math.abs(u) - 0.5 + r, Math.abs(v) - 0.5 + r]
      const box = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r
      // The same point in the mark's own 32 units.
      const [mx, my] = [(u / scale) * 32 + 16, (v / scale) * 32 + 16]
      let line = Infinity
      for (const stroke of strokes)
        for (let i = 1; i < stroke.length; i++)
          line = Math.min(line, segment(mx, my, ...stroke[i - 1], ...stroke[i]))
      const ink = cover(((line - 2.25) / 32) * scale)
      const along = Math.min(1, Math.max(0, (mx + my - 12) / 40))
      const at = y * (size * 4 + 1) + 1 + x * 4
      const mix = (i) =>
        Math.round(ground[i] + (from[i] + (to[i] - from[i]) * along - ground[i]) * ink)
      rows.set([mix(0), mix(1), mix(2), round ? Math.round(255 * cover(box)) : 255], at)
    }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length)
    body.copy(out, 4)
    out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size)
  header.writeUInt32BE(size, 4)
  header.set([8, 6, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}
