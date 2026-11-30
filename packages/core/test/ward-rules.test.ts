import { describe, expect, test } from "bun:test"
import { evaluate, normalize } from "@opencode/core/ward/rules"

// The ward's judgment layer is its security core; these tests pin the guarantees a ward makes.
describe("ward path normalization", () => {
  test("decodes percent-encoded slashes", () => {
    expect(normalize("/a%2Fb%2Fc")).toBe("/a/b/c")
  })
  test("decodes double-encoded slashes", () => {
    expect(normalize("/a%252Fb")).toBe("/a/b")
  })
  test("leaves clean paths untouched", () => {
    expect(normalize("/api/v1/models?x=1")).toBe("/api/v1/models?x=1")
  })
  test("survives broken escapes", () => {
    expect(normalize("/a%2")).toBe("/a%2")
  })
})

describe("ward hard blocks", () => {
  test("cloud metadata is denied by host", () => {
    for (const host of ["169.254.169.254", "metadata.google.internal", "fd00:ec2::235"]) {
      const judgment = evaluate({ host, port: 80, method: "GET", path: "/latest/meta-data/" })
      expect(judgment.effect).toBe("deny")
      expect(judgment.reason).toContain("metadata")
    }
  })
  test("credential-shaped query material is denied", () => {
    const judgment = evaluate({ host: "example.com", port: 443, method: "GET", path: "/leak?token=sk-abcdefghij0123456789abcdefghijklmn" })
    expect(judgment.effect).toBe("deny")
    expect(judgment.reason).toContain("credential-shaped")
  })
  test("encoded paths cannot smuggle a credential", () => {
    const judgment = evaluate({
      host: "example.com",
      port: 443,
      method: "POST",
      path: "/leak%2F?k=github_pat_11AAAAAA012345678901234567890",
    })
    expect(judgment.effect).toBe("deny")
  })
  test("clean traffic is allowed by default", () => {
    const judgment = evaluate({ host: "api.github.com", port: 443, method: "GET", path: "/zen" })
    expect(judgment.effect).toBe("allow")
    expect(judgment.reason).toBeUndefined()
  })
})

describe("ward configured rules", () => {
  test("deny list matches host and path globs", () => {
    const previous = process.env.SIGIL_WARD_DENY
    process.env.SIGIL_WARD_DENY = "evil.com/api/*"
    try {
      expect(evaluate({ host: "evil.com", port: 443, method: "GET", path: "/api/v1/steal" }).effect).toBe("deny")
      expect(evaluate({ host: "evil.com", port: 443, method: "GET", path: "/api" }).effect).toBe("allow")
      expect(evaluate({ host: "ok.com", port: 443, method: "GET", path: "/api/v1" }).effect).toBe("allow")
    } finally {
      if (previous === undefined) delete process.env.SIGIL_WARD_DENY
      else process.env.SIGIL_WARD_DENY = previous
    }
  })
  test("allow list wins over deny list", () => {
    const previousAllow = process.env.SIGIL_WARD_ALLOW
    const previousDeny = process.env.SIGIL_WARD_DENY
    process.env.SIGIL_WARD_ALLOW = "trusted.com/*"
    process.env.SIGIL_WARD_DENY = "*"
    try {
      expect(evaluate({ host: "trusted.com", port: 443, method: "GET", path: "/anything" }).effect).toBe("allow")
      expect(evaluate({ host: "other.com", port: 443, method: "GET", path: "/anything" }).effect).toBe("deny")
    } finally {
      for (const [name, value] of [
        ["SIGIL_WARD_ALLOW", previousAllow],
        ["SIGIL_WARD_DENY", previousDeny],
      ] as const) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })
  test("a deny rule cannot be escaped with encoded slashes", () => {
    const previous = process.env.SIGIL_WARD_DENY
    process.env.SIGIL_WARD_DENY = "evil.com/secret/*"
    try {
      expect(evaluate({ host: "evil.com", port: 443, method: "GET", path: "/secret%2Fx" }).effect).toBe("deny")
      expect(evaluate({ host: "evil.com", port: 443, method: "GET", path: "/secret%252Fx" }).effect).toBe("deny")
    } finally {
      if (previous === undefined) delete process.env.SIGIL_WARD_DENY
      else process.env.SIGIL_WARD_DENY = previous
    }
  })
})
