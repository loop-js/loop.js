/**
 * cron/floo.ts — the `floo` Backend: installs Entries into Floo, whose scheduled jobs run a shell
 * command on a cron expression (UTC) inside a service's container image. Floo has no "create job"
 * call — a job is a `[cron.<name>]` section in the project's `floo.app.toml`, and every deploy
 * syncs the declared jobs (creating, updating, and deleting records to match). So this backend's
 * store is that file, the way the crontab backend's store is the crontab text: `add` appends one
 * `[cron.loop-js-<id>]` section and deploys, `list` reads the sections back, `remove` deletes the
 * section and deploys — the app, its database, and its storage are never touched, because removing
 * an Entry does not destroy State.
 *
 * The project must already be a Floo app: `add` refuses without a `floo.app.toml` naming an app
 * and a service rather than inventing either (the tick runs in that service's image, so the image
 * must carry the project and its `node_modules/.bin/loop`). You bring your own Floo sign-in —
 * `floo auth login`, or a Floo API key in `FLOO_KEY` — loop.js runs no OAuth of its own. As with
 * Modal, a tick's container has no login shell to inherit the agent's credential from, so `add`
 * harvests `ANTHROPIC_API_KEY` (else `CLAUDE_CODE_OAUTH_TOKEN`) from its own environment into an
 * app secret, created only when absent and never overwritten; rotation is one
 * `floo env set … --secret` away and no Entry redeploys.
 *
 * Two platform facts shape the tick. A container's disk is wiped between runs, so State cannot
 * live in the image the way it lives on a Modal Volume: the generated tick script
 * ({@link buildTickScript}, written to `.loop-cron/tick.mjs` in the project) syncs `workspace/`,
 * `.loop/`, and `.handoff/` to Floo managed storage (`[managed.loopjs]`, added when absent)
 * before and after `loop run`, one object per file under `loop-js/<id>/state/`. And a tick cannot
 * delete its own `[cron.*]` section — that takes a config edit and a deploy — so a lifetime that
 * ends in the cloud (a settle, the run cap, the expiry) writes a `done` marker beside the State
 * and every later tick is a one-line no-op until `loop cron remove` deletes the section. The
 * Entry stays listed until then; it just never runs again. Floo caps a job at 1500 s, so that is
 * the timeout every Entry declares, and `retries = 0`: a failed tick is the next tick's to resume,
 * never an immediate platform retry of a half-finished Run.
 *
 * NOTE: this backend is not yet exercised against a real Floo account — the pure generation,
 * parsing, and validation are unit tested, but the `floo` invocations, the shape of
 * `floo env list --json`, whether the CLI reads `FLOO_KEY`, the storage env-var names, and the
 * tick script's S3 signing want a check with a real sign-in. A GitHub-backed app also needs the
 * config change committed before `floo deploy` will sync it; a hosted app deploys as-is. When a
 * deploy fails, `add` rolls its section back out and surfaces Floo's own error, which names the
 * fix.
 *
 * The pure parts are split from the one impure boundary ({@link systemFloo}) so the backend is
 * testable over an in-memory Floo, mirroring modal.ts.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import type { Backend } from "./backend.ts"
import { createBackend } from "./backend.ts"
import * as bin from "./bin.ts"
import type { Entry } from "./entry.ts"
import { formatUntil, parseUntil } from "./entry.ts"
// Named for disambiguation: this backend's own locals are called `expr`.
import * as cronExpr from "./expr.ts"
import { agentKey, type Env } from "./modal.ts"

/** Every Entry's job is named `loop-js-<id>` in `floo.app.toml`; the id is the leaf. */
const PREFIX = "loop-js-"
/** The managed-storage block State syncs to; its env vars arrive as `STORAGE_*_LOOPJS`. */
const STORAGE = "loopjs"
/** Where the generated tick script lives in the project — committed and deployed with the code. */
const TICK = ".loop-cron/tick.mjs"
/** Floo's maximum job timeout, in seconds — https://getfloo.com/docs/guides/cron-jobs. */
const MAX_TIMEOUT = 1500

/** The job an Entry's `id` declares. */
export function jobName(id: string): string {
  return PREFIX + id
}

/** Recover an Entry id from a `[cron.<name>]` name; null for any job that is not ours. */
export function idFromJobName(name: string): string | null {
  return name.startsWith(PREFIX) ? name.slice(PREFIX.length) || null : null
}

// ---------------------------------------------------------------------------------------------------
// floo.app.toml — the store, read and edited as text (no TOML dependency; sections are line-shaped)

/** One `[section]` of the config: its header name and its `key = "value"` lines. */
type Section = { name: string; values: Record<string, string> }

function sections(text: string): Section[] {
  const out: Section[] = []
  let current: Section | null = null
  for (const line of text.split("\n")) {
    const header = line.trim().match(/^\[([^\]]+)\]$/)
    if (header) {
      current = { name: header[1]!.trim(), values: {} }
      out.push(current)
      continue
    }
    const kv = line.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"/)
    if (current && kv) current.values[kv[1]!] = kv[2]!
  }
  return out
}

/** What `add` needs from the project's config: the app, the service whose image a tick runs in,
 *  and whether the State storage block is already declared. Null when the file declares no app
 *  or no service — the teaching refusal is the caller's. */
export function parseAppConfig(text: string): { app: string; service: string; hasStorage: boolean } | null {
  const found = sections(text)
  const app = found.find((s) => s.name === "app")?.values.name
  // A service is `[services.<name>]`; `[services.<name>.env]` is its credential attachment, not one.
  const service = found
    .map((s) => s.name.match(/^services\.([^.]+)$/)?.[1])
    .find((name): name is string => name !== undefined)
  if (!app || !service) return null
  return { app, service, hasStorage: found.some((s) => s.name === `managed.${STORAGE}`) }
}

/** The `[cron.loop-js-<id>]` section an Entry declares. The lifetime rides the command as
 *  {@link formatUntil}'s words — the same text-keyed form the local stores carry — after the id
 *  and the install stamp (epoch seconds) an expiry counts from. */
export function formatCronSection(entry: Entry, service: string, installedAt: number): string {
  const command = `node ${TICK} ${entry.id} ${installedAt} ${formatUntil(entry.until)}`
  return [
    `[cron.${jobName(entry.id)}]`,
    `schedule = "${entry.expr}"`,
    `command = "${command}"`,
    `service = "${service}"`,
    `timeout = ${MAX_TIMEOUT}`,
    `retries = 0`,
    ``,
  ].join("\n")
}

/** The Entries a config declares, recovered from our `[cron.*]` sections. A section we did not
 *  write (no schedule, a foreign command) is skipped rather than half-listed; a lifetime we did
 *  not write reads as capless forever, like every other store ({@link parseUntil}). */
export function parseEntries(text: string, dir: string): Entry[] {
  const out: Entry[] = []
  for (const section of sections(text)) {
    const name = section.name.match(/^cron\.(.+)$/)?.[1]
    const id = name === undefined ? null : idFromJobName(name)
    if (!id) continue
    const { schedule, command } = section.values
    if (!schedule || !command?.startsWith(`node ${TICK} ${id} `)) continue
    const words = command.split(/\s+/).slice(4).join(" ") // past `node <tick> <id> <installedAt>`
    out.push({ id, expr: schedule, dir, until: parseUntil(words) })
  }
  return out
}

/** Append a section, keeping exactly one blank line between it and what came before. */
export function appendSection(text: string, section: string): string {
  const base = text.replace(/\n*$/, "\n")
  return base + "\n" + section
}

/** The config without an Entry's section — header through the line before the next header. */
export function removeSection(text: string, id: string): string {
  const lines = text.split("\n")
  const start = lines.findIndex((line) => line.trim() === `[cron.${jobName(id)}]`)
  if (start < 0) return text
  let end = start + 1
  while (end < lines.length && !/^\s*\[/.test(lines[end]!)) end++
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n").replace(/\n{3,}/g, "\n\n")
}

/** The config with the State storage block declared, when it is not already. */
export function ensureStorage(text: string): string {
  if (sections(text).some((s) => s.name === `managed.${STORAGE}`)) return text
  return appendSection(text, `[managed.${STORAGE}]\ntype = "storage"\n`)
}

// ---------------------------------------------------------------------------------------------------
// Credentials

const BRING_YOUR_OWN =
  "loop.js runs no OAuth of its own — sign in with `floo auth login`, or set FLOO_KEY to a Floo API key."

/** Refuse before spawning `floo` unless a credential is already there; null when one is. */
export function authError(env: Env, hasConfigFile: boolean): Error | null {
  if (env.FLOO_KEY || env.FLOO_API_KEY || hasConfigFile) return null
  return new Error(`no Floo credentials found. ${BRING_YOUR_OWN}`)
}

const KEYLESS =
  `no agent credential to ship — a Floo tick runs \`loop run\` in a container with no login shell, ` +
  `so \`add\` copies the key into an app secret up front. Set ANTHROPIC_API_KEY or ` +
  `CLAUDE_CODE_OAUTH_TOKEN in the environment \`loop cron add\` runs in.`

const NO_CONFIG =
  "no floo.app.toml here — the floo backend installs into a project that is already a Floo app. " +
  "Run `floo init <app-name>` (and give the app a service whose image carries this project), " +
  "then add the Entry again."

// ---------------------------------------------------------------------------------------------------
// The generated tick script

/**
 * The tick program every Entry's command runs: sync State down from managed storage, run
 * `loop run`, sync State back up, and enforce the lifetime the command's words declare — a done
 * marker in storage, because a tick cannot delete its own `[cron.*]` section (module doc). Node
 * builtins only: the project's image owes it no dependency, so S3 requests are signed by hand
 * (SigV4) against the `STORAGE_*_LOOPJS` env vars Floo injects for `[managed.loopjs]`.
 */
export function buildTickScript(): string {
  return `// generated by loop.js — \`loop cron add --backend floo\` wrote this; every Floo Entry's job runs it.
// A container's disk is wiped between ticks, so State (workspace/, .loop/, .handoff/) syncs to
// Floo managed storage around \`loop run\`, one object per file under loop-js/<id>/state/. A
// lifetime that ends here writes loop-js/<id>/done; later ticks no-op until \`loop cron remove\`.
import { createHash, createHmac } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { spawnSync } from "node:child_process"

const [id, installedAt, ...words] = process.argv.slice(2)
const until = words.join(" ")
const settledLifetime = until.startsWith("until-settled")
const maxRuns = Number(until.match(/max-runs=(\\d+)/)?.[1] ?? 0) || undefined
const expires = until.match(/expires=(\\d+)([smhd])/)
const deadline = expires
  ? Number(installedAt) + Number(expires[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[expires[2]]
  : undefined

const bucket = process.env.STORAGE_BUCKET_LOOPJS
const endpoint = process.env.STORAGE_S3_ENDPOINT_LOOPJS
const accessKey = process.env.STORAGE_S3_ACCESS_KEY_ID_LOOPJS
const secretKey = process.env.STORAGE_S3_SECRET_ACCESS_KEY_LOOPJS
const region = process.env.STORAGE_S3_REGION_LOOPJS || "us-east-1"
if (!bucket || !endpoint || !accessKey || !secretKey) {
  console.error("loop-js: STORAGE_*_LOOPJS env vars are missing — is [managed.loopjs] attached to this service? State cannot persist without it, so this tick does not run.")
  process.exit(1)
}
const prefix = "loop-js/" + id + "/"
const sha256 = (data) => createHash("sha256").update(data).digest("hex")
const hmac = (key, data) => createHmac("sha256", key).update(data).digest()

async function s3(method, key, body, query) {
  const url = new URL(endpoint.replace(/\\/$/, "") + "/" + bucket + (key ? "/" + key.split("/").map(encodeURIComponent).join("/") : "") + (query ? "?" + query : ""))
  const now = new Date()
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\\.\\d+Z$/, "Z")
  const date = stamp.slice(0, 8)
  const payloadHash = sha256(body ?? "")
  const headers = { host: url.host, "x-amz-content-sha256": payloadHash, "x-amz-date": stamp }
  const signed = Object.keys(headers).sort().join(";")
  const canonical = [method, url.pathname, url.search.slice(1), Object.keys(headers).sort().map((h) => h + ":" + headers[h]).join("\\n") + "\\n", signed, payloadHash].join("\\n")
  const scope = date + "/" + region + "/s3/aws4_request"
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256(canonical)].join("\\n")
  const signingKey = hmac(hmac(hmac(hmac("AWS4" + secretKey, date), region), "s3"), "aws4_request")
  headers.authorization = "AWS4-HMAC-SHA256 Credential=" + accessKey + "/" + scope + ", SignedHeaders=" + signed + ", Signature=" + createHmac("sha256", signingKey).update(toSign).digest("hex")
  return fetch(url, { method, headers, body })
}
const get = async (key) => {
  const r = await s3("GET", key)
  return r.ok ? Buffer.from(await r.arrayBuffer()) : null
}
const put = async (key, body) => {
  const r = await s3("PUT", key, body)
  if (!r.ok) throw new Error("storage PUT " + key + " failed: " + r.status)
}
async function listState() {
  // ListObjectsV2 under the State prefix; keys come back XML-escaped.
  const r = await s3("GET", "", undefined, "list-type=2&prefix=" + encodeURIComponent(prefix + "state/"))
  if (!r.ok) return []
  const xml = await r.text()
  return [...xml.matchAll(/<Key>([^<]+)<\\/Key>/g)].map((m) =>
    m[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&"),
  )
}

const STATE_DIRS = ["workspace", ".loop", ".handoff"]
function* stateFiles(dir) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* stateFiles(path)
    else if (entry.isFile()) yield path
  }
}

if (await get(prefix + "done")) {
  console.log("loop-js: this Entry's lifetime has ended; remove it with \\`loop cron remove " + id + " --backend floo\\`")
  process.exit(0)
}
if (deadline !== undefined && Math.floor(Date.now() / 1000) >= deadline) {
  // Past the expiry: this tick ends the Entry instead of running — the cap bounds cost.
  await put(prefix + "done", "expired\\n")
  console.log("loop-js: past the expiry; this Entry is done")
  process.exit(0)
}

for (const key of await listState()) {
  const path = key.slice((prefix + "state/").length)
  const body = await get(key)
  if (body === null) continue
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}

const rc = spawnSync(join("node_modules", ".bin", "loop"), ["run"], { stdio: "inherit" }).status ?? 1

const runsFile = join(".loop", "cron", id + ".runs")
const runs = (existsSync(runsFile) ? Number(readFileSync(runsFile, "utf8")) || 0 : 0) + 1
mkdirSync(dirname(runsFile), { recursive: true })
writeFileSync(runsFile, String(runs) + "\\n")

for (const dir of STATE_DIRS)
  for (const path of stateFiles(dir)) await put(prefix + "state/" + relative(".", path), readFileSync(path))

const settled = rc === 0 || rc === 2 // settled ok / give-up (the MVP exit table)
if ((settledLifetime && settled) || (maxRuns !== undefined && runs >= maxRuns)) {
  await put(prefix + "done", "done\\n")
  console.log("loop-js: this Entry's job is done; remove it with \\`loop cron remove " + id + " --backend floo\\`")
}
process.exit(rc)
`
}

// ---------------------------------------------------------------------------------------------------
// The impure boundary

/** The impure boundary: the project's config file, and Floo driven through its CLI. */
export type Floo = {
  /** `floo.app.toml` in the project dir; null when absent. */
  readConfig(): string | null
  writeConfig(text: string): void
  /** Write the generated tick script into the project (creating `.loop-cron/`). */
  writeTickScript(text: string): void
  /** Env var names already set on the app (`floo env list --json`); values are never read. */
  envNames(app: string): string[]
  /** Store a secret on the app (`floo env set --stdin --secret`); the value rides stdin, not argv. */
  setSecret(app: string, name: string, value: string): void
  /** Deploy the project (`floo deploy`), syncing the declared cron jobs. */
  deploy(): void
}

const NEEDS = "the floo backend needs Floo's CLI on PATH (curl -fsSL https://getfloo.com/install.sh | bash)"

/** Env var names from `floo env list --json`, whatever envelope the CLI wraps them in. */
export function envNamesOf(json: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return []
  }
  const rows = Array.isArray(parsed)
    ? parsed
    : ((parsed as Record<string, unknown>)?.env ?? (parsed as Record<string, unknown>)?.variables ?? [])
  if (!Array.isArray(rows)) return []
  return rows
    .map((row) => (typeof row === "string" ? row : (row as Record<string, unknown>)?.name))
    .filter((name): name is string => typeof name === "string")
}

export function systemFloo(dir: string, env: Env = process.env): Floo {
  const denied = authError(env, existsSync(join(homedir(), ".floo", "config.json")))
  if (denied) throw denied

  const run = (args: string[], input?: string) => bin.run("floo", args, { needs: NEEDS, env, input })
  const configPath = join(dir, "floo.app.toml")

  return {
    readConfig: () => (existsSync(configPath) ? readFileSync(configPath, "utf8") : null),
    writeConfig: (text) => writeFileSync(configPath, text, "utf8"),
    writeTickScript(text) {
      const path = join(dir, TICK)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, text, "utf8")
    },
    envNames(app) {
      const r = run(["env", "list", "--json", "--app", app])
      if (r.status !== 0) throw bin.failure("floo env list", r)
      return envNamesOf(r.stdout)
    },
    setSecret(app, name, value) {
      const r = run(["env", "set", name, "--stdin", "--secret", "--app", app], value)
      if (r.status !== 0) throw bin.failure("floo env set", r)
    },
    deploy() {
      const r = run(["deploy", "--json", dir])
      if (r.status !== 0) throw bin.failure("floo deploy", r)
    },
  }
}

export type FlooOptions = {
  /** The project dir — a Floo app whose image carries the project a tick runs `loop run` in. */
  dir: string
  /** Where the agent key is harvested from (and `floo` spawned with) — `process.env`, or a fake. */
  env?: Env
  /** The clock the install stamp is read from (ms since epoch); `Date.now` outside tests. */
  now?: () => number
  floo?: Floo
  randomId?: () => string
}

export function createFlooBackend(opts: FlooOptions): Backend {
  const env = opts.env ?? process.env
  const io = opts.floo ?? systemFloo(opts.dir, env)
  const now = opts.now ?? Date.now

  /** The config text and what `add` needs from it, or the teaching refusal. */
  const config = () => {
    const text = io.readConfig()
    const parsed = text === null ? null : parseAppConfig(text)
    if (text === null || parsed === null) throw new Error(NO_CONFIG)
    return { text, ...parsed }
  }

  return createBackend(
    {
      dir: opts.dir,
      ids: () => parseEntries(io.readConfig() ?? "", opts.dir).map((e) => e.id),
      list: () => parseEntries(io.readConfig() ?? "", opts.dir),
      install(entry) {
        cronExpr.floo.assert(entry.expr) // judged here, before anything is written or deployed
        const key = agentKey(env)
        if (!key) throw new Error(KEYLESS) // refused before anything lands — a keyless Entry ticks to fail
        const { text, app, service } = config()
        const declared = appendSection(
          ensureStorage(text),
          formatCronSection(entry, service, Math.floor(now() / 1000)),
        )
        return [
          // The declaration lands first, so a fired tick never points at a missing script; the
          // storage block and tick script stay on rollback — shared, harmless, and State-adjacent.
          {
            do() {
              io.writeTickScript(buildTickScript())
              io.writeConfig(declared)
            },
            undo: () => io.writeConfig(removeSection(io.readConfig() ?? declared, entry.id)),
          },
          // A secret that already exists is left as the truth — so there is nothing to undo.
          {
            do() {
              if (!io.envNames(app).includes(key.name)) io.setSecret(app, key.name, key.value)
            },
            undo() {},
          },
          // The deploy syncs the declared job into Floo; a failure rolls the section back out
          // (the step above) rather than leave an Entry `list` shows but Floo never fires.
          { do: () => io.deploy(), undo() {} },
        ]
      },
      uninstall(id) {
        const { text } = config()
        io.writeConfig(removeSection(text, id))
        // The deploy deletes the job record; the app and its storage — State — stay. If the
        // deploy fails the section is already gone locally, so the error surfaces as itself and
        // a redeploy finishes the removal.
        io.deploy()
      },
    },
    opts.randomId,
  )
}
