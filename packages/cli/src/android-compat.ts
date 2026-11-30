// Android runs a Linux kernel: when Sigil's process reports platform "android" (Bun does there,
// and Bun-compiled executables bake their platform detection in at build time), the native
// package ecosystem — OpenTUI's render library first among them — has no android-arm64 targets
// and refuses to start. The Linux binaries are the correct ones for these environments (this is
// exactly how the glibc Bun runs on Android), so the platform is normalized before anything
// loads. OpenTUI's own platform reads are normalized the same way by
// patches/@opentui%2Fcore@0.9.9.patch.
//
// This must stay the first import of the CLI entry: OpenTUI evaluates its target at module load.
// The comparison reads `platform` through an indirection: bundlers constant-fold the member
// expression `process.platform` at build time (on a Linux build host the check would fold to
// false and vanish from compiled binaries), and this code must run at runtime.
const dynamic = process as unknown as Record<string, unknown>
if (dynamic["platform"] === "android") {
  Object.defineProperty(process, "platform", { value: "linux", configurable: true })
}

export const platformNormalized = true
