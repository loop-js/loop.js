import { describe, expect, test } from "bun:test"
import type { Entry } from "./entry.ts"
import type { Floo } from "./floo.ts"
import {
  appendSection,
  authError,
  buildTickScript,
  createFlooBackend,
  ensureStorage,
  envNamesOf,
  formatCronSection,
  idFromJobName,
  jobName,
  parseAppConfig,
  parseEntries,
  removeSection,
} from "./floo.ts"

const entry = (over: Partial<Entry> = {}): Entry => ({ id: "id-1", expr: "0 8 * * *", dir: "/proj", until: { settled: false }, ...over })

const CONFIG = `[app]
name = "my-loop"

[services.worker]
type = "worker"
`

describe("jobName / idFromJobName (pure)", () => {
  test("the id is the leaf; a foreign job is not ours", () => {
    expect(jobName("id-1")).toBe("loop-js-id-1")
    expect(idFromJobName("loop-js-id-1")).toBe("id-1")
    expect(idFromJobName("nightly-report")).toBeNull()
    expect(idFromJobName("loop-js-")).toBeNull()
  })
})

describe("parseAppConfig (pure) — what add needs from floo.app.toml", () => {
  test("the app and the first service; storage absent until declared", () => {
    expect(parseAppConfig(CONFIG)).toEqual({ app: "my-loop", service: "worker", hasStorage: false })
    expect(parseAppConfig(ensureStorage(CONFIG))?.hasStorage).toBe(true)
  })

  test("a service's .env attachment is not a service", () => {
    const text = `[app]\nname = "a"\n\n[services.web.env]\nDATABASE_URL = "x"\n\n[services.web]\ntype = "web"\n`
    expect(parseAppConfig(text)?.service).toBe("web")
  })

  test("no app or no service → null, the caller refuses with the teaching error", () => {
    expect(parseAppConfig("")).toBeNull()
    expect(parseAppConfig(`[app]\nname = "a"\n`)).toBeNull()
    expect(parseAppConfig(`[services.web]\ntype = "web"\n`)).toBeNull()
  })
})

describe("formatCronSection / parseEntries (pure, round-trip)", () => {
  test("an Entry round-trips through its [cron.*] section, lifetime included", () => {
    const e = entry({ expr: "30 9 * * 1", until: { settled: true, maxRuns: 3, expires: "24h" } })
    const text = appendSection(CONFIG, formatCronSection(e, "worker", 1_700_000_000))
    expect(parseEntries(text, "/proj")).toEqual([e])
    expect(text).toContain("[cron.loop-js-id-1]")
    expect(text).toContain('schedule = "30 9 * * 1"')
    expect(text).toContain('service = "worker"')
    expect(text).toContain("timeout = 1500") // Floo's ceiling is the outer guard on a tick
    expect(text).toContain("retries = 0") // a failed tick resumes next tick, never platform-retries
  })

  test("each lifetime rides the command and round-trips", () => {
    const shapes = [
      { settled: false },
      { settled: false, maxRuns: 10, expires: "7d" },
      { settled: true, maxRuns: 3, expires: "24h" },
    ] as const
    for (const until of shapes) {
      const e = entry({ until })
      expect(parseEntries(appendSection(CONFIG, formatCronSection(e, "worker", 1)), "/proj")).toEqual([e])
    }
  })

  test("foreign jobs and sections we did not write are skipped, never half-listed", () => {
    const text =
      CONFIG +
      `\n[cron.nightly-report]\nschedule = "0 0 * * *"\ncommand = "node report.js"\nservice = "worker"\n` +
      `\n[cron.loop-js-id-9]\nschedule = "0 0 * * *"\ncommand = "node other.js"\nservice = "worker"\n`
    expect(parseEntries(text, "/proj")).toEqual([])
  })

  test("removeSection deletes exactly the Entry's section", () => {
    const one = appendSection(CONFIG, formatCronSection(entry(), "worker", 1))
    const two = appendSection(one, formatCronSection(entry({ id: "id-2", expr: "0 9 * * *" }), "worker", 1))
    const after = removeSection(two, "id-1")
    expect(parseEntries(after, "/proj").map((e) => e.id)).toEqual(["id-2"])
    expect(after).toContain('[app]\nname = "my-loop"')
    expect(removeSection(after, "nope")).toBe(after)
  })

  test("ensureStorage declares the block once", () => {
    const once = ensureStorage(CONFIG)
    expect(once).toContain('[managed.loopjs]\ntype = "storage"')
    expect(ensureStorage(once)).toBe(once)
  })
})

describe("authError (pure) — the user brings their own sign-in, loop.js runs no OAuth", () => {
  test("FLOO_KEY is enough; the CLI's stored sign-in is enough", () => {
    expect(authError({ FLOO_KEY: "k" }, false)).toBeNull()
    expect(authError({}, true)).toBeNull()
  })

  test("neither → refuse before spawning `floo`, so it never opens a browser", () => {
    const err = authError({}, false)
    expect(err?.message).toContain("floo auth login")
    expect(err?.message).toContain("no OAuth")
  })
})

describe("envNamesOf (pure) — names only, values never read", () => {
  test("bare array, wrapped array, and string rows", () => {
    expect(envNamesOf('[{"name":"A"},{"name":"B"}]')).toEqual(["A", "B"])
    expect(envNamesOf('{"env":[{"name":"A"}]}')).toEqual(["A"])
    expect(envNamesOf('["A"]')).toEqual(["A"])
    expect(envNamesOf("not json")).toEqual([])
  })
})

describe("buildTickScript (pure) — State syncs to storage; a done marker ends the lifetime", () => {
  const script = buildTickScript()

  test("syncs the State dirs around `loop run`, keyed by Entry id", () => {
    expect(script).toContain('const STATE_DIRS = ["workspace", ".loop", ".handoff"]')
    expect(script).toContain('join("node_modules", ".bin", "loop"), ["run"]')
    expect(script).toContain('prefix + "state/"')
    expect(script).toContain("STORAGE_BUCKET_LOOPJS")
  })

  test("a settle, the run cap, and the expiry all end on the done marker", () => {
    expect(script).toContain('get(prefix + "done")')
    expect(script).toContain("rc === 0 || rc === 2")
    expect(script).toContain("runs >= maxRuns")
    expect(script).toContain("deadline")
  })
})

/** An in-memory Floo so the backend is testable without an account or a sign-in. */
function fakeFloo(initial: string | null = CONFIG): Floo & {
  config: string | null
  tick: string | null
  secrets: Map<string, string>
  deploys: number
} {
  let config = initial
  let tick: string | null = null
  let deploys = 0
  const secrets = new Map<string, string>()
  return {
    get config() {
      return config
    },
    get tick() {
      return tick
    },
    get deploys() {
      return deploys
    },
    secrets,
    readConfig: () => config,
    writeConfig(text) {
      config = text
    },
    writeTickScript(text) {
      tick = text
    },
    envNames: () => [...secrets.keys()],
    setSecret(_app, name, value) {
      secrets.set(name, value)
    },
    deploy() {
      deploys++
    },
  }
}

describe("createFlooBackend (add → list → remove round-trip)", () => {
  const env = { ANTHROPIC_API_KEY: "sk-test" }
  const backend = (io: Floo, ids = ["id-1", "id-2", "id-3"]) => {
    let i = 0
    return createFlooBackend({ dir: "/proj", env, floo: io, randomId: () => ids[i++]!, now: () => 1_700_000_000_000 })
  }

  test("add declares the job, ships the tick script and secret, and deploys; remove reverses it", () => {
    const io = fakeFloo()
    const cron = backend(io)

    const until = { settled: true, maxRuns: 3, expires: "24h" }
    const added = cron.add("0 8 * * *", until)
    expect(added).toEqual({ id: "id-1", expr: "0 8 * * *", dir: "/proj", until })
    expect(io.config).toContain("[cron.loop-js-id-1]")
    expect(io.config).toContain("[managed.loopjs]") // State storage declared with the first Entry
    expect(io.tick).toBe(buildTickScript())
    expect(io.secrets.get("ANTHROPIC_API_KEY")).toBe("sk-test")
    expect(io.deploys).toBe(1)
    expect(cron.list()).toEqual([{ id: "id-1", expr: "0 8 * * *", dir: "/proj", until }])

    expect(cron.remove("id-1")).toBe(true)
    expect(io.config).not.toContain("[cron.loop-js-id-1]")
    expect(io.config).toContain("[managed.loopjs]") // removing an Entry never destroys State
    expect(io.deploys).toBe(2) // the deploy is what deletes the job record on Floo
    expect(cron.list()).toEqual([])
  })

  test("an existing secret is the truth — add never overwrites a rotated value", () => {
    const io = fakeFloo()
    io.secrets.set("ANTHROPIC_API_KEY", "sk-rotated")
    backend(io).add("0 8 * * *", { settled: false })
    expect(io.secrets.get("ANTHROPIC_API_KEY")).toBe("sk-rotated")
  })

  test("a keyless environment is refused before anything is written", () => {
    const io = fakeFloo()
    const cron = createFlooBackend({ dir: "/proj", env: {}, floo: io, randomId: () => "id-1" })
    expect(() => cron.add("0 8 * * *", { settled: false })).toThrow(/ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN/)
    expect(io.config).toBe(CONFIG)
    expect(io.deploys).toBe(0)
  })

  test("an unacceptable cron-expr is refused before anything is written", () => {
    const io = fakeFloo()
    expect(() => backend(io).add("@daily", { settled: false })).toThrow(/not one Floo is documented to accept/)
    expect(io.config).toBe(CONFIG)
    expect(io.deploys).toBe(0)
  })

  test("a project that is not a Floo app is refused, teaching `floo init`", () => {
    const io = fakeFloo(null)
    expect(() => backend(io).add("0 8 * * *", { settled: false })).toThrow(/floo init/)
    expect(io.deploys).toBe(0)
  })

  test("a failed deploy rolls the section back out — no Entry list shows but Floo never fires", () => {
    const io = fakeFloo()
    io.deploy = () => {
      throw new Error("floo deploy failed: commit your changes first")
    }
    expect(() => backend(io).add("0 8 * * *", { settled: false })).toThrow(/commit your changes/)
    expect(io.config).not.toContain("[cron.loop-js-id-1]")
    expect(backend(io).list()).toEqual([])
  })

  test("several Entries coexist in one config; a colliding id is redrawn", () => {
    const io = fakeFloo()
    const cron = backend(io)
    cron.add("0 8 * * *", { settled: false })
    cron.add("30 9 * * 1", { settled: false })
    expect(cron.list().map((e) => e.id)).toEqual(["id-1", "id-2"])
    expect(backend(io, ["id-1", "id-3"]).add("0 10 * * *", { settled: false }).id).toBe("id-3")
    expect(cron.remove("id-1")).toBe(true)
    expect(cron.list().map((e) => e.id)).toEqual(["id-2", "id-3"])
  })

  test("remove on an unknown id returns false and deploys nothing", () => {
    const io = fakeFloo()
    backend(io).add("0 8 * * *", { settled: false })
    const deploys = io.deploys
    expect(backend(io, ["id-2"]).remove("nope")).toBe(false)
    expect(io.deploys).toBe(deploys)
  })
})
