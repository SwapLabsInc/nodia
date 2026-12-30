import { createServer, request as ask, type IncomingMessage } from 'node:http'
import { connect, type AddressInfo } from 'node:net'

// Stands between an address on this computer and the server behind it, and hears what the proxy in
// front says about each caller. Tailscale puts the caller's account in a header and takes away any
// that the caller sent itself. Something on this computer that comes straight to the port can
// claim anything, so what is heard here is told to a person and decides nothing.
export async function frontDoor(inner: number, heard: (login: string | undefined) => void) {
  const login = (request: IncomingMessage) => {
    const value = request.headers['tailscale-user-login']
    heard(typeof value === 'string' && value ? value : undefined)
  }
  const server = createServer((request, response) => {
    login(request)
    const { method, url: path, headers } = request
    const onward = ask({ host: '127.0.0.1', port: inner, method, path, headers }, (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.headers)
      reply.pipe(response)
    })
    onward.on('error', () => response.destroy())
    response.on('close', () => onward.destroy())
    request.pipe(onward)
  })
  server.on('upgrade', (request, socket, head) => {
    login(request)
    const lines = [`${request.method} ${request.url} HTTP/1.1`]
    for (let i = 0; i < request.rawHeaders.length; i += 2)
      lines.push(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`)
    const onward = connect(inner, '127.0.0.1', () => {
      onward.write(lines.join('\r\n') + '\r\n\r\n')
      onward.write(head)
      socket.pipe(onward).pipe(socket)
    })
    const hangUp = () => {
      socket.destroy()
      onward.destroy()
    }
    for (const side of [socket, onward]) side.on('error', hangUp).on('close', hangUp)
  })
  server.headersTimeout = 10_000
  server.requestTimeout = 30_000
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    port: (server.address() as AddressInfo).port,
    async close() {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}
