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

test("failed verification retries after 15 minutes and only successful checks reset refreshMs", async (t) => {
  const clock = t.mock.timers
  clock.enable({ apis: ["Date"], now: 1_000_000 })
  const retryMs = 15 * 60_000
  const refreshMs = 24 * 60 * 60_000
  let calls = 0
  const vm = new VersionManager({
    refreshMs,
    fetchImpl: async () => {
      calls++
      if (calls === 1) return fakeFetch({})()
      if (calls === 3) return fakeFetch({}, 503)()
      return fakeFetch(goodRelease("2.1.358"))()
    },
  })
  await vm.refresh()
  assert.equal(vm.checkedAt, 0)
  assert.equal(vm.lastAttemptAt, Date.now())
  assert.match(vm.lastError, /verification/)
  clock.tick(retryMs - 1)
  await vm.refresh()
  assert.equal(calls, 1)
  clock.tick(1)
  assert.equal(await vm.refresh(), "2.1.358")
  const verified = Date.now()
  assert.equal(vm.checkedAt, verified)
  assert.equal(vm.lastError, "")
  clock.tick(refreshMs - 1)
  await vm.refresh()
  assert.equal(calls, 2)
  clock.tick(1)
  await vm.refresh()
  assert.equal(vm.checkedAt, verified)
  assert.match(vm.lastError, /503/)
  clock.tick(retryMs - 1)
  await vm.refresh()
  assert.equal(calls, 3)
  clock.tick(1)
  await vm.refresh()
  assert.equal(vm.checkedAt, Date.now())
  assert.equal(vm.lastError, "")
})

test("background refresh retries a failure without waiting for the daily timer", async (t) => {
  const clock = t.mock.timers
  clock.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_000_000 })
  const vm = new VersionManager({ fetchImpl: fakeFetch({}, 503) })
  t.after(() => vm.stop())
  vm.start()
  clock.tick(1500)
  await vm.inflight
  assert.match(vm.lastError, /503/)
  vm.fetchImpl = fakeFetch(goodRelease("2.1.358"))
  clock.tick(15 * 60_000 - 1)
  assert.equal(vm.cliVersion, BUILTIN_CLI_VERSION)
  clock.tick(1)
  await vm.inflight
  assert.equal(vm.cliVersion, "2.1.358")
  assert.equal(vm.checkedAt, Date.now())
})
