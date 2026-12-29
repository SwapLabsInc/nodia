import { crc32, deflateSync } from 'node:zlib'

// Draws the icon as signed distances and encodes it, so no image tool or binary file is needed.
const segment = (px, py, ax, ay, bx, by) => {
  const [dx, dy] = [bx - ax, by - ay]
  const t = Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
  return Math.hypot(px - ax - t * dx, py - ay - t * dy)
}
export function icon(size, { round }) {
  const scale = round ? 1 : 0.8
  const rows = Buffer.alloc(size * (size * 4 + 1))
  const cover = (d) => Math.min(1, Math.max(0, 0.5 - d * size))
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const [u, v] = [(x + 0.5) / size - 0.5, (y + 0.5) / size - 0.5]
      const r = 0.22
      const [qx, qy] = [Math.abs(u) - 0.5 + r, Math.abs(v) - 0.5 + r]
      const box = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r
      const [su, sv] = [u / scale, v / scale]
      const line = Math.min(
        segment(su, sv, -0.2, -0.17, -0.02, 0),
        segment(su, sv, -0.02, 0, -0.2, 0.17),
        segment(su, sv, 0.05, 0.17, 0.22, 0.17)
      )
      const ink = cover((line - 0.042) * scale)
      const at = y * (size * 4 + 1) + 1 + x * 4
      const mix = (a, b) => Math.round(a + (b - a) * ink)
      rows.set(
        [
          mix(0x16, 0xf5),
          mix(0x32, 0xf7),
          mix(0x5c, 0xfa),
          round ? Math.round(255 * cover(box)) : 255
        ],
        at
      )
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
