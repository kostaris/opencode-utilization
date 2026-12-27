// HTTPS front for the dev server: browsers need a secure context away from localhost.
// usage: node tls-proxy.mjs <bind> <port> <upstream-port> <key> <cert>
import { readFileSync } from "node:fs"
import http from "node:http"
import https from "node:https"
import net from "node:net"

const [bind, port, upstream, key, cert] = process.argv.slice(2)

const server = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
  const up = http.request({ host: "127.0.0.1", port: upstream, method: req.method, path: req.url, headers: req.headers }, (answer) => {
    res.writeHead(answer.statusCode, answer.headers)
    res.flushHeaders() // event streams must not wait for the first chunk
    answer.pipe(res)
    answer.on("error", () => res.destroy())
  })
  up.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()))
  res.on("close", () => up.destroy())
  req.pipe(up)
})

// WebSockets (terminals).
server.on("upgrade", (req, socket, head) => {
  const up = net.connect(Number(upstream), "127.0.0.1", () => {
    const headers = req.rawHeaders.reduce((out, v, i) => out + v + (i % 2 ? "\r\n" : ": "), "")
    up.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers}\r\n`)
    up.write(head)
    socket.pipe(up).pipe(socket)
  })
  up.on("error", () => socket.destroy())
  socket.on("error", () => up.destroy())
})

server.requestTimeout = 0
server.listen(Number(port), bind)
