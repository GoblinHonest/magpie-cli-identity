import test from "node:test"
import assert from "node:assert/strict"
import { VersionManager, parseCliRelease, BUILTIN_CLI_VERSION } from "../src/version.mjs"

const goodRelease = (version) => ({
  name: "@anthropic-ai/claude-code",
  version,
  optionalDependencies: Object.fromEntries([
    "darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64",
    "linux-arm64-musl", "linux-x64-musl", "win32-arm64", "win32-x64",
  ].map((t) => [`@anthropic-ai/claude-code-${t}`, version])),
})

test("parseCliRelease requires all 8 platform packages at the same version", () => {
  assert.equal(parseCliRelease(goodRelease("2.1.358")), "2.1.358")
  const bad = goodRelease("2.1.358")
  bad.optionalDependencies["@anthropic-ai/claude-code-win32-x64"] = "2.1.350"
  assert.equal(parseCliRelease(bad), null)
  assert.equal(parseCliRelease({ name: "other", version: "9.9.9", optionalDependencies: {} }), null)
  assert.equal(parseCliRelease(goodRelease("not-semver")), null)
})

function fakeFetch(payload, status = 200) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "0" },
    text: async () => JSON.stringify(payload),
  })
}

test("VersionManager refreshes from npm, caches and keeps prior version on failure", async () => {
  let vm = new VersionManager({
    builtin: "2.1.354",
    refreshMs: 60_000,
    fetchImpl: fakeFetch(goodRelease("2.1.358")),
  })
  assert.equal(vm.cliVersion, "2.1.354")
  await vm.refresh(true)
  assert.equal(vm.cliVersion, "2.1.358")
  assert.equal(vm.snapshot().source, "npm")

  // npm failure must not reset to builtin
  vm.fetchImpl = fakeFetch({}, 503)
  await vm.refresh(true)
  assert.equal(vm.cliVersion, "2.1.358")
  assert.match(vm.lastError, /503/)

  // unverified metadata must not apply
  vm.fetchImpl = fakeFetch(goodRelease("2.2.0").version ? { name: "@anthropic-ai/claude-code", version: "2.2.0", optionalDependencies: {} } : {})
  await vm.refresh(true)
  assert.equal(vm.cliVersion, "2.1.358")
  vm.stop()
})

test("VersionManager fixed version overrides refresh and builtin is Aether CPA baseline", async () => {
  const vm = new VersionManager({ builtin: BUILTIN_CLI_VERSION, fixed: "2.1.400", fetchImpl: fakeFetch(goodRelease("2.1.358")) })
  await vm.refresh(true)
  assert.equal(vm.cliVersion, "2.1.400")
  assert.equal(BUILTIN_CLI_VERSION, "2.1.354")
  vm.stop()
})
