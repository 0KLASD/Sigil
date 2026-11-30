export * as WardCA from "./ca.js"

import forge from "node-forge"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode/util/global"

// The ward's certificate authority, on disk under the sigil data directory, minted on first use.
// Leaf certificates are per-host, signed by the CA, and cached for the process lifetime. The
// CA's private key never leaves this machine; shells only receive the certificate as a trusted
// root so their TLS clients accept the ward's per-host leaves.

export const caDirectory = () => path.join(Global.Path.data, "ward")

type RuntimeCertificate = {
  setExtensions: (extensions: Array<Record<string, unknown>>) => void
  sign: (key: forge.pki.PrivateKey, digest: forge.md.MessageDigest) => void
}

// node-forge's runtime certificate takes extensions through setExtensions, which resolves each
// name to its OID, and a MessageDigest object at sign-time; these wrappers keep each call
// type-checked.
const runtime = (cert: forge.pki.Certificate): RuntimeCertificate => cert as unknown as RuntimeCertificate

const sha256 = () => (forge.md as unknown as { sha256: { create: () => forge.md.MessageDigest } }).sha256.create()

export interface CA {
  readonly key: forge.pki.PrivateKey
  readonly cert: forge.pki.Certificate
  readonly keyPath: string
  readonly certPath: string
}

export const ensure = async (): Promise<CA> => {
  const directory = caDirectory()
  const keyPath = path.join(directory, "ca.key")
  const certPath = path.join(directory, "ca.crt")
  await mkdir(directory, { recursive: true })
  const [keyText, certText] = await Promise.all([
    readFile(keyPath, "utf8").catch(() => undefined),
    readFile(certPath, "utf8").catch(() => undefined),
  ])
  if (keyText && certText) {
    try {
      return {
        key: forge.pki.privateKeyFromPem(keyText),
        cert: forge.pki.certificateFromPem(certText),
        keyPath,
        certPath,
      }
    } catch {
      // A corrupt pair is regenerated below.
    }
  }
  const pair = forge.pki.rsa.generateKeyPair({ bits: 2048 })
  const cert = forge.pki.createCertificate()
  cert.publicKey = pair.publicKey
  cert.serialNumber = `0${crypto.randomUUID().replaceAll("-", "").slice(0, 39)}`
  cert.validity.notBefore = new Date(Date.now() - 24 * 60 * 60 * 1000)
  cert.validity.notAfter = new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000)
  const name = [
    { name: "commonName", value: "Sigil Ward CA" },
    { name: "organizationName", value: "Sigil" },
  ]
  cert.setSubject(name)
  cert.setIssuer(name)
  runtime(cert).setExtensions([
    { name: "basicConstraints", cA: true, critical: true },
    { name: "keyUsage", keyCertSign: true, cRLSign: true, critical: true },
  ])
  runtime(cert).sign(pair.privateKey, sha256())
  await Promise.all([
    writeFile(keyPath, forge.pki.privateKeyToPem(pair.privateKey), { mode: 0o600 }),
    writeFile(certPath, forge.pki.certificateToPem(cert), { mode: 0o644 }),
  ])
  return { key: pair.privateKey, cert, keyPath, certPath }
}

const leaves = new Map<string, { key: string; cert: string }>()

/** A per-host leaf certificate signed by the CA, cached for the process lifetime. */
export const mint = (ca: CA, host: string) => {
  const cached = leaves.get(host)
  if (cached) return cached
  const pair = forge.pki.rsa.generateKeyPair({ bits: 2048 })
  const cert = forge.pki.createCertificate()
  cert.publicKey = pair.publicKey
  cert.serialNumber = `0${crypto.randomUUID().replaceAll("-", "").slice(0, 39)}`
  cert.validity.notBefore = new Date(Date.now() - 24 * 60 * 60 * 1000)
  cert.validity.notAfter = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)
  cert.setSubject([{ name: "commonName", value: host }])
  cert.setIssuer(ca.cert.subject.attributes)
  runtime(cert).setExtensions([
    { name: "subjectAltName", altNames: [{ type: 2, value: host }] },
    { name: "basicConstraints", cA: false, critical: true },
    { name: "keyUsage", digitalSignature: true, keyEncipherment: true, critical: true },
    { name: "extKeyUsage", serverAuth: true, clientAuth: true },
  ])
  runtime(cert).sign(ca.key, sha256())
  const leaf = { key: forge.pki.privateKeyToPem(pair.privateKey), cert: forge.pki.certificateToPem(cert) }
  leaves.set(host, leaf)
  return leaf
}
