/**
 * Loads the installed package in a real OpenCode v2 binary and exercises it.
 *
 *   bun scripts/v2-smoke.ts <opencode-v2-binary> <installed-package-dir>
 *
 * A scripted OpenAI-compatible model (served here) makes the tool calls, so
 * no provider or network is needed. Each scenario runs `opencode run
 * --standalone` in a fresh workspace with a private HOME, then checks what
 * reached the model (tool results, the status header) and what the plugin
 * wrote to disk. Exits non-zero on the first failed check.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const [binArg, pkgArg] = process.argv.slice(2)
if (!binArg || !pkgArg) {
  console.error("usage: bun scripts/v2-smoke.ts <opencode-v2-binary> <installed-package-dir>")
  process.exit(2)
}
const BIN = resolve(binArg)
const PKG = resolve(pkgArg)

type Step = { tool: string; args?: Record<string, unknown> } | { text: string }
type Request = { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] }

/** One scripted model: each agent-loop request takes the next step; title requests (no tools) get a title. */
function mockModel(script: Step[]) {
  const requests: Request[] = []
  let i = 0
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname.endsWith("/models")) return Response.json({ object: "list", data: [{ id: "mock", object: "model" }] })
      const body = (await req.json()) as Request
      const agentLoop = !!body.tools?.length
      if (agentLoop) requests.push(body)
      const step: Step = agentLoop ? (script[i++] ?? { text: "done" }) : { text: "Smoke test" }
      const base = { id: `c${requests.length}`, object: "chat.completion.chunk", created: 1, model: "mock" }
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      const chunks =
        "tool" in step
          ? [
              { ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `call_${i}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args ?? {}) } }] }, finish_reason: null }] },
              { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage },
            ]
          : [
              { ...base, choices: [{ index: 0, delta: { role: "assistant", content: step.text }, finish_reason: null }] },
              { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
            ]
      const sse = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n"
      return new Response(sse, { headers: { "content-type": "text/event-stream" } })
    },
  })
  return { requests, url: `http://127.0.0.1:${server.port}/v1`, stop: () => server.stop(true) }
}

const TOPIC_MD = (slug: string) => `# Topic: ${slug}

- **Slug:** \`${slug}\`

## Research question

What about ${slug}?

## Required synthesis dimensions

- Deterministic layer

## Harness

\`\`\`json
{ "ratchetBudget": 1 }
\`\`\`
`

function text(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) return content.map((c) => (typeof c === "string" ? c : ((c as { text?: string }).text ?? JSON.stringify(c)))).join("\n")
  return JSON.stringify(content)
}

/** Tool results the model saw, in order. */
function toolResults(requests: Request[]): string[] {
  const last = requests.at(-1)
  return (last?.messages ?? []).filter((m) => m.role === "tool").map((m) => text(m.content))
}

const roots: string[] = []
let failed = false

function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`)
  if (!ok) {
    failed = true
    if (detail !== undefined) console.log(typeof detail === "string" ? detail : JSON.stringify(detail, null, 2))
  }
}

async function scenario(opts: {
  research: boolean
  script: Step[]
  prompt?: string
  command?: { name: string; text: string }
  harnessConfig?: Record<string, unknown>
}) {
  const root = mkdtempSync(join(tmpdir(), "research-harness-v2-"))
  roots.push(root)
  const ws = join(root, "ws")
  const home = join(root, "home")
  mkdirSync(ws, { recursive: true })
  mkdirSync(home, { recursive: true })
  if (opts.research) {
    mkdirSync(join(ws, "topics/alpha/findings"), { recursive: true })
    writeFileSync(join(ws, "topics/alpha/TOPIC.md"), TOPIC_MD("alpha"))
  }
  if (opts.harnessConfig) {
    mkdirSync(join(ws, ".opencode"), { recursive: true })
    writeFileSync(join(ws, ".opencode/research-harness.json"), JSON.stringify(opts.harnessConfig))
  }
  const model = mockModel(opts.script)
  writeFileSync(
    join(ws, "opencode.json"),
    JSON.stringify({
      providers: {
        mock: { package: "@ai-sdk/openai-compatible", settings: { baseURL: model.url, apiKey: "x" }, models: { mock: { name: "mock", capabilities: { tools: true } } } },
      },
      model: "mock/mock",
      plugins: [PKG],
    }),
  )
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_STATE_HOME: join(home, ".local/state"),
    XDG_CACHE_HOME: join(home, ".cache"),
  }
  const result = opts.command ? await viaCommand(ws, env, opts.command) : await viaRun(ws, env, opts.prompt ?? "start")
  model.stop()
  return { ws, ...result, requests: model.requests }
}

type Env = Record<string, string | undefined>

async function finish(proc: Bun.Subprocess<"ignore", "pipe", "pipe">) {
  const timer = setTimeout(() => proc.kill(), 120_000)
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  clearTimeout(timer)
  return { stdout, stderr, code }
}

/** `opencode run` with one prompt. */
function viaRun(ws: string, env: Env, prompt: string) {
  const proc = Bun.spawn([BIN, "run", "--standalone", "--auto", "--format", "json", "-m", "mock/mock", prompt], { cwd: ws, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  return finish(proc)
}

/** A slash command through the server API (`opencode run` sends `/name` as text). */
async function viaCommand(ws: string, env: Env, command: { name: string; text: string }) {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = probe.port
  probe.stop(true)
  const proc = Bun.spawn([BIN, "serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: ws, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  let out = ""
  const reader = proc.stdout.getReader()
  const deadline = Date.now() + 60_000
  while (!/server password (\S+)/.test(out) && Date.now() < deadline) {
    const { value, done } = await reader.read()
    if (done) break
    out += new TextDecoder().decode(value)
  }
  reader.releaseLock()
  const password = /server password (\S+)/.exec(out)?.[1]
  const headers = {
    authorization: `Basic ${btoa(`opencode:${password}`)}`,
    "x-opencode-directory": ws,
    "content-type": "application/json",
  }
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`)
    return text ? JSON.parse(text) : undefined
  }
  let code = 0
  let stderr = ""
  try {
    if (!password) throw new Error(`opencode serve did not start: ${out}`)
    const session = await api("POST", "/api/session", {})
    const id = (session.data ?? session).id as string
    await api("POST", `/api/session/${id}/command`, command)
    await api("POST", `/api/experimental/session/${id}/wait`, {})
  } catch (err) {
    code = 1
    stderr = err instanceof Error ? err.message : String(err)
  } finally {
    proc.kill()
    stderr = `${stderr}\n${await new Response(proc.stderr).text()}`
    await proc.exited
  }
  return { stdout: out, stderr, code }
}

const HARNESS_TOOLS = ["research_topic", "ledger_upsert_claim", "ledger_challenge_claim", "ledger_status", "ledger_export"]

try {
  // 1. A research workspace: tools, hooks, the status header, the ledger, and shell env.
  const claim = {
    id: "smoke-claim",
    layer: "deterministic-layer",
    assertion: "The harness runs on OpenCode v2",
    mechanism: "setup() registers the same hooks through v2 domain APIs",
    status: "verified",
    confidence: "likely",
    confidenceBasis: "A second v2 release would raise it",
    evidence: [{ source: "TOPIC.md", locator: "topics/alpha/TOPIC.md:1", observation: "the topic exists", relation: "supports" }],
  }
  const r = await scenario({
    research: true,
    prompt: "start",
    script: [
      { tool: "ledger_status" },
      { tool: "research_topic", args: { action: "set", slug: "alpha" } },
      { tool: "ledger_upsert_claim", args: claim },
      { tool: "shell", args: { command: "echo topic=$RESEARCH_TOPIC" } },
      { tool: "read", args: { path: "topics/alpha/TOPIC.md" } },
      { tool: "write", args: { path: "topics/beta/notes.md", content: "outside the topic" } },
      { tool: "ledger_status" },
      { text: "done" },
    ],
  })
  check("opencode run exits 0", r.code === 0, r.stderr.slice(-4000))
  const toolNames = r.requests[0]?.tools?.map((t) => t.function.name) ?? []
  check("the model is offered the harness tools directly", HARNESS_TOOLS.every((t) => toolNames.includes(t)), toolNames)
  const first = r.requests[0]?.messages ?? []
  check(
    "the status header reaches the model before a topic is set (session context hook)",
    first.some((m) => m.role === "user" && text(m.content).includes("No research topic is active")),
    first.map((m) => `${m.role}: ${text(m.content).slice(0, 200)}`),
  )
  const results = toolResults(r.requests)
  check("ledger_status without a topic asks for one", /No research topic is active/.test(results[0] ?? ""), results[0])
  check("research_topic set alpha", /alpha/.test(results[1] ?? "") && !/error/i.test(results[1] ?? ""), results[1])
  check("ledger_upsert_claim records the claim", /Recorded \[claim:smoke-claim\]/.test(results[2] ?? ""), results[2])
  check("the shell gets RESEARCH_TOPIC (shell create.before hook)", /topic=alpha/.test(results[3] ?? ""), results[3])
  check(
    "an exploratory read at budget gets the ratchet reminder (tool execute.after hook)",
    /Exploratory budget reached/.test(results[4] ?? ""),
    results[4],
  )
  check(
    "a write outside the active topic is rejected (tool execute.before hook)",
    /outside the active topic|read-only/i.test(results[5] ?? "") && !existsSync(join(r.ws, "topics/beta/notes.md")),
    results[5],
  )
  check("ledger_status lists the claim", /smoke-claim/.test(results[6] ?? ""), results[6])
  check(
    "the research-ledger skill is registered (skill transform)",
    JSON.stringify(r.requests[0] ?? {}).includes("research-ledger"),
  )
  const last = r.requests.at(-1)?.messages ?? []
  check(
    "the status header names the topic once set",
    last.some((m) => m.role === "user" && /\[research-harness\].*alpha/s.test(text(m.content))),
    last.filter((m) => m.role === "user").map((m) => text(m.content).slice(0, 300)),
  )
  const claims = join(r.ws, "topics/alpha/claims.jsonl")
  check("the claim is written to topics/alpha/claims.jsonl", existsSync(claims) && readFileSync(claims, "utf8").includes("smoke-claim"))

  // 2. `/topic` is a plugin command on v2: it sets the topic and sends the result as the prompt.
  const cmd = await scenario({ research: true, command: { name: "topic", text: "alpha" }, script: [{ text: "done" }] })
  check("/topic: the command completes", cmd.code === 0, cmd.stderr.slice(-4000))
  const cmdUser = (cmd.requests[0]?.messages ?? []).filter((m) => m.role === "user").map((m) => text(m.content))
  check(
    "/topic alpha is handled by the plugin",
    cmdUser.some((t) => t.includes("/topic handled by the plugin")) && cmdUser.some((t) => /\[research-harness\].*alpha/s.test(t)),
    cmdUser,
  )

  // 3. A subagent inherits its parent's topic. With no workspace default
  // written on set, the parent link is the only way the child gets it.
  const sub = await scenario({
    research: true,
    prompt: "start",
    harnessConfig: { writeWorkspaceDefaultOnSet: false },
    script: [
      { tool: "research_topic", args: { action: "set", slug: "alpha" } },
      { tool: "subagent", args: { agent: "general", description: "Check the topic", prompt: "Show the ledger status" } },
      { tool: "ledger_status" }, // the child's first step
      { text: "child done" },
      { text: "done" },
    ],
  })
  check("subagent: opencode run exits 0", sub.code === 0, sub.stderr.slice(-4000))
  const childStatus = sub.requests
    .flatMap((q) => q.messages)
    .filter((m) => m.role === "tool")
    .map((m) => text(m.content))
    .find((t) => t.includes("Research ledger") || t.includes("No research topic"))
  check("subagent: the child session has the parent's topic", /topic `alpha`/.test(childStatus ?? ""), childStatus ?? sub.requests.map((q) => q.messages.map((m) => `${m.role}: ${text(m.content).slice(0, 160)}`)))

  // 4. Outside a research workspace the plugin stays inert.
  const inert = await scenario({ research: false, prompt: "start", script: [{ text: "done" }] })
  check("inert: opencode run exits 0", inert.code === 0, inert.stderr.slice(-4000))
  const inertTools = inert.requests[0]?.tools?.map((t) => t.function.name) ?? []
  check("inert: no harness tools", inertTools.length > 0 && !inertTools.some((t) => HARNESS_TOOLS.includes(t)), inertTools)
  check(
    "inert: no status header",
    !(inert.requests[0]?.messages ?? []).some((m) => text(m.content).includes("[research-harness]")),
  )
  check("inert: nothing written", !existsSync(join(inert.ws, ".research")))
} finally {
  if (!process.env.KEEP) for (const r of roots) rmSync(r, { recursive: true, force: true })
}

if (failed) {
  console.error("v2 smoke test failed")
  process.exit(1)
}
console.log("v2 smoke test passed")
