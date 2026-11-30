export * as WardProxy from "./proxy.js"

import http from "node:http"
import https from "node:https"
import net from "node:net"
import tls from "node:tls"
import { appendFile, mkdir } from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode/util/global"
import * as WardCA from "./ca.js"
import * as WardRules from "./rules.js"

// The ward's local proxy. Shells are pointed here through HTTP(S)_PROXY, and every outbound
// request — plain or CONNECT-tunneled — passes through one judgment. HTTPS is terminated with a
// per-host leaf signed by the local CA, so rules see request paths, not just hosts.
//
// The ward inspects what leaves through it; it does not weaken where certificates are checked:
// upstream TLS is verified with the system's own trust roots. A client that bypasses proxies
// entirely (hard-coded --noproxy, raw sockets) is out of the ward's reach — the ward is a
// tripwire and filter for well-behaved tools, not a prison. Use the OS sandbox for the rest.

const HOP_BY_HOP = new Set([
  "connection",
  "proxy-connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-authenticate",
  "transfer-encoding",
  "te",
  "upgrade",
])

export interface Ward {
  readonly port: number
  readonly proxy: string
  readonly caPath: string
  /**
   * Whether proxy-form requests (absolute-form HTTP and CONNECT) actually reach the ward on this
   * runtime. Bun's node:http shipped without them on some builds (notably Android/proot): the ward
   * still arms and judges anything that arrives, but shells' tools may bypass it there.
   */
  readonly transport: "verified" | "unsupported"
  /** The environment a warded shell runs with; set forcibly so the ward cannot be pre-emptied. */
  readonly environment: Readonly<Record<string, string>>
  readonly close: () => void
}

let started: Promise<Ward> | undefined

/** The process's ward; the first call starts it, later calls share it. */
export const start = () => (started ??= begin())

const begin = async (): Promise<Ward> => {
  const ca = await WardCA.ensure()
  const directory = path.join(Global.Path.data, "ward")
  const logPath = path.join(directory, "log.jsonl")
  await mkdir(directory, { recursive: true })
  const log = (entry: Record<string, unknown>) => {
    if ((process.env.SIGIL_WARD_LOG ?? "").toLowerCase() === "off") return
    void appendFile(logPath, JSON.stringify({ at: Date.now(), ...entry }) + "\n").catch(() => {})
  }

  // HTTPS inside the ward: the terminated tunnel hands this server origin-form HTTP, and the
  // SNI the client named in CONNECT is the destination every request inside is forwarded to.
  const httpsJudge = http.createServer((request, response) => {
    const socket = request.socket as tls.TLSSocket
    const host = socket.servername
    if (typeof host !== "string" || host === "") {
      response.writeHead(400).end("Sigil ward: tunnel without a server name")
      return
    }
    proxy(request, response, { host, port: 443, secure: true, pathPrefix: "" })
  })

  // Plain HTTP arrives with an absolute URL.
  const server = http.createServer((request, response) => {
    const url = URL.parse(request.url ?? "/")
    if (!url || url.protocol !== "http:") {
      response.writeHead(404).end("Sigil ward: only proxy requests are served here")
      return
    }
    proxy(request, response, {
      host: url.hostname,
      port: Number(url.port) || 80,
      secure: false,
      pathPrefix: "",
    })
  })

  // The TLS terminator for CONNECT tunnels. It must be a real listening server: a socket
  // injected into a listener-less TLS server makes some runtimes answer NO_CERTIFICATE_SET,
  // while piping onto a listener terminates cleanly. One shared listener serves every CONNECT;
  // SNI selects the per-host leaf.
  const tunnel = tls.createServer({
    SNICallback: (servername, callback) => {
      try {
        const leaf = WardCA.mint(ca, servername)
        callback(null, tls.createSecureContext({ key: leaf.key, cert: leaf.cert }))
      } catch (error) {
        callback(error as Error, undefined)
      }
    },
  })
  tunnel.on("secureConnection", (tlsClient: tls.TLSSocket) => {
    // The decoded HTTP inside the tunnel goes through the same judgment as plain HTTP.
    httpsJudge.emit("connection", tlsClient)
  })
  tunnel.on("tlsClientError", () => {})
  const tunnelListening = new Promise<number>((resolve, reject) => {
    tunnel.once("error", reject)
    tunnel.listen(0, "127.0.0.1", () => {
      const address = tunnel.address()
      if (address && typeof address === "object") resolve(address.port)
      else reject(new Error("The ward could not pick a tunnel port"))
    })
  })
  const tunnelPort = await tunnelListening

  server.on("connect", (request, clientSocket, head) => {
    const [rawHost, rawPort] = (request.url ?? "").split(":")
    const host = rawHost ?? ""
    const port = rawPort ? Number(rawPort) : 443
    if (!host || !Number.isFinite(port)) return refuse(clientSocket, "Sigil ward: malformed CONNECT")
    const judgment = WardRules.evaluate({ host, port, method: request.method ?? "CONNECT", path: "/" })
    if (judgment.effect === "deny") {
      log({ kind: "CONNECT", host, port, effect: judgment.effect, reason: judgment.reason })
      return refuse(clientSocket, `Sigil ward denied ${host}: ${judgment.reason ?? ""}`)
    }
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
    // Pipe the upgraded socket onto the tunnel listener; the TLS handshake happens there, with
    // the per-host leaf chosen by SNI, and the decoded HTTP lands in httpsJudge.
    const toTunnel = net.connect(tunnelPort, "127.0.0.1")
    toTunnel.on("connect", () => {
      if (head && head.length > 0) toTunnel.write(head)
      clientSocket.pipe(toTunnel)
      toTunnel.pipe(clientSocket)
    })
    const drop = () => {
      clientSocket.destroy()
      toTunnel.destroy()
    }
    toTunnel.on("error", drop)
    clientSocket.on("error", drop)
    toTunnel.on("close", () => clientSocket.destroy())
    clientSocket.on("close", () => toTunnel.destroy())
  })

  type Forward = { host: string; port: number; secure: boolean; pathPrefix: string }

  const proxy = (request: http.IncomingMessage, response: http.ServerResponse, target: Forward) => {
    const host = target.host.replace(/^\[|\]$/g, "")
    const url = URL.parse(request.url ?? "/")
    // Origin-form inside a tunnel; absolute-form outside one.
    const originForm = url === null || url.protocol === null
    const requestPath = originForm
      ? (request.url ?? "/")
      : `${url.pathname}${url.search}`
    const judgment = WardRules.evaluate({
      host,
      port: target.port,
      method: request.method ?? "GET",
      path: requestPath,
    })
    log({ kind: "request", host, port: target.port, method: request.method, path: requestPath, effect: judgment.effect, reason: judgment.reason })
    if (judgment.effect === "deny") {
      response.writeHead(403, { "content-type": "text/plain" }).end(
        `Sigil ward denied ${request.method} ${host}${requestPath}: ${judgment.reason ?? ""}\n`,
      )
      request.resume()
      return
    }
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(request.headers)) {
      if (HOP_BY_HOP.has(name.toLowerCase())) continue
      if (typeof value === "string") headers[name] = value
      else if (Array.isArray(value)) headers[name] = value.join(", ")
    }
    headers.host = target.host
    const options: import("node:http").RequestOptions = {
      host,
      port: `${target.port}`,
      method: request.method ?? "GET",
      path: originForm ? requestPath : request.url,
      headers,
    }
    if (target.secure) {
      ;(options as { servername?: string }).servername = host
    }
    // Bun's http.request rejects protocol:"https:"; the secure leg uses https.request.
    const upstreamRequest = (target.secure ? https.request : http.request)(options, (upstreamResponse) => {
        const responseHeaders: Record<string, string> = {}
        for (const [name, value] of Object.entries(upstreamResponse.headers)) {
          if (HOP_BY_HOP.has(name.toLowerCase())) continue
          if (typeof value === "string") responseHeaders[name] = value
          else if (Array.isArray(value)) responseHeaders[name] = value.join(", ")
        }
        response.writeHead(upstreamResponse.statusCode ?? 502, responseHeaders)
        upstreamResponse.pipe(response)
    })
    upstreamRequest.on("error", (error) => {
      if (!response.headersSent) response.writeHead(502, { "content-type": "text/plain" })
      response.end(`Sigil ward could not reach ${target.host}: ${error.message}\n`)
    })
    request.pipe(upstreamRequest)
  }

  const refuse = (socket: net.Socket | import("node:stream").Duplex, message: string) => {
    socket.end(
      `HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
    )
  }

  const listening = new Promise<number>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (address && typeof address === "object") resolve(address.port)
      else reject(new Error("The ward could not pick a port"))
    })
  })
  const port = await listening
  // Proxy-form self-test: speak to ourselves the way a proxied tool would. Any response means
  // the runtime's HTTP stack delivers proxy traffic to the ward; silence means it swallows it.
  const transport = await new Promise<"verified" | "unsupported">((resolve) => {
    const probe = net.connect(port, "127.0.0.1")
    const finish = (result: "verified" | "unsupported") => {
      probe.destroy()
      resolve(result)
    }
    let answered = false
    probe.setTimeout(4000)
    probe.on("connect", () => {
      probe.write("GET http://ward.invalid/selftest HTTP/1.1\r\nHost: ward.invalid\r\nConnection: close\r\n\r\n")
    })
    probe.on("data", () => {
      answered = true
      finish("verified")
    })
    probe.on("timeout", () => finish("unsupported"))
    probe.on("error", () => finish("unsupported"))
    probe.on("close", () => finish(answered ? "verified" : "unsupported"))
  })
  return {
    port,
    transport,
    proxy: `http://127.0.0.1:${port}`,
    caPath: ca.certPath,
    environment: wardEnvironment(`http://127.0.0.1:${port}`, ca.certPath),
    close: () => {
      server.close()
      tunnel.close()
      httpsJudge.close()
    },
  }
}

const wardEnvironment = (proxyURL: string, caPath: string) => {
  const noProxy = "localhost,127.0.0.1,::1"
  return {
    HTTP_PROXY: proxyURL,
    HTTPS_PROXY: proxyURL,
    ALL_PROXY: proxyURL,
    http_proxy: proxyURL,
    https_proxy: proxyURL,
    all_proxy: proxyURL,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    SSL_CERT_FILE: caPath,
    SSL_CA_BUNDLE: caPath,
    REQUESTS_CA_BUNDLE: caPath,
    NODE_EXTRA_CA_CERTS: caPath,
    GIT_SSL_CAINFO: caPath,
  }
}
