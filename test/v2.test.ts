import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../src/index"
import { harnessSharedState } from "../src/shared-state"
import { bundledSkills, SKILLS_DIR } from "../src/skills"
import { harnessToolName, ShellSessions, v1SessionEvent } from "../src/v2"
import { TOPIC_MD } from "./fixture"

/** A stand-in for v2's plugin context that records every registration. */
function fakeContext(directory: string, options: Record<string, unknown> = {}) {
  const hooks = new Map<string, (e: any) => Promise<void> | void>()
  const transforms: Record<string, ((editor: any) => void)[]> = { tool: [], command: [], skill: [] }
  const prompts: unknown[] = []
  let disposed = 0
  let subscribed: AbortSignal | undefined
  const registration = { dispose: async () => void disposed++ }
  const hook = (domain: string) => async (name: string, cb: (e: any) => void) => {
    hooks.set(`${domain}.${name}`, cb)
    return registration
  }
  const transform = (domain: string) => async (cb: (editor: any) => void) => {
    transforms[domain]!.push(cb)
    return registration
  }
  const ctx = {
    location: { directory },
    options,
    tool: { hook: hook("tool"), transform: transform("tool") },
    shell: { hook: hook("shell") },
    session: {
      hook: hook("session"),
      prompt: async (input: unknown) => void prompts.push(input),
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, parentID: sessionID.startsWith("child-") ? "s1" : undefined }),
    },
    command: { transform: transform("command") },
    skill: { transform: transform("skill") },
    event: {
      subscribe: (opts: { signal?: AbortSignal }) => {
        subscribed = opts?.signal
        return (async function* () {})()
      },
    },
  }
  /** Runs the tool transforms over a registry holding `existing`. */
  function toolRegistry(existing: { id: string; description: string; input: unknown }[] = []) {
    const tools = new Map<string, any>(existing.map((t) => [t.id, { ...t }]))
    const editor = {
      add: (t: any) => tools.set(t.name, { ...t, id: t.name }),
      list: () => [...tools.values()],
      get: (id: string) => tools.get(id),
      update: (id: string, fn: (t: any) => void) => tools.has(id) && fn(tools.get(id)),
      remove: (id: string) => tools.delete(id),
      namespace() {},
    }
    for (const cb of transforms.tool!) cb(editor)
    return tools
  }
  return {
    ctx: ctx as never,
    hooks,
    transforms,
    prompts,
    toolRegistry,
    get disposed() {
      return disposed
    },
    get subscribed() {
      return subscribed
    },
  }
}

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  harnessSharedState().loadsByDirectory.clear()
})

function workspace(withTopics: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "research-harness-v2-"))
  dirs.push(dir)
  if (withTopics) {
    mkdirSync(join(dir, "topics/alpha/findings"), { recursive: true })
    writeFileSync(join(dir, "topics/alpha/TOPIC.md"), TOPIC_MD("alpha", ["Deterministic layer"]))
  }
  return dir
}

const call = { agent: "build", messageID: "m1", signal: new AbortController().signal }

describe("dual-runtime entry", () => {
  test("the default export carries v2's id and setup next to v1's server", () => {
    expect(plugin.id).toBe("research-harness")
    expect(typeof plugin.setup).toBe("function")
    expect(typeof plugin.server).toBe("function")
  })

  test("setup is inert outside a research workspace (NFR-4)", async () => {
    const f = fakeContext(workspace(false))
    expect(await plugin.setup(f.ctx)).toBeUndefined()
    expect(f.hooks.size).toBe(0)
    expect(Object.values(f.transforms).flat()).toHaveLength(0)
    expect(f.subscribed).toBeUndefined()
  })

  test("setup registers the harness in a research workspace, and cleanup undoes it", async () => {
    const dir = workspace(true)
    const f = fakeContext(dir)
    const cleanup = await plugin.setup(f.ctx)
    expect(typeof cleanup).toBe("function")
    expect([...f.hooks.keys()].sort()).toEqual([
      "session.compaction",
      "session.context",
      "shell.create.before",
      "tool.execute.after",
      "tool.execute.before",
    ])
    const tools = f.toolRegistry()
    for (const t of ["research_topic", "ledger_upsert_claim", "ledger_challenge_claim", "ledger_status", "ledger_export"]) {
      expect(tools.get(t)?.options).toEqual({ codemode: false })
      expect(tools.get(t)?.input.type).toBe("object")
    }
    expect(f.subscribed?.aborted).toBe(false)
    await (cleanup as () => Promise<void>)()
    expect(f.subscribed?.aborted).toBe(true)
    expect(f.disposed).toBeGreaterThan(0)
    expect(harnessSharedState().loadsByDirectory.get(dir)?.size ?? 0).toBe(0)
  })

  test("a second load for the same directory registers nothing (§3.8 rule 2)", async () => {
    const dir = workspace(true)
    const first = fakeContext(dir)
    const cleanup = await plugin.setup(first.ctx)
    harnessSharedState().loadsByDirectory.get(dir)!.add("file:///other/copy/index.ts")
    const second = fakeContext(dir)
    expect(await plugin.setup(second.ctx)).toBeUndefined()
    expect(second.hooks.size).toBe(0)
    await (cleanup as () => Promise<void>)()
  })
})

describe("v2 adapter behaviour", () => {
  async function loaded() {
    const dir = workspace(true)
    const f = fakeContext(dir)
    const cleanup = (await plugin.setup(f.ctx)) as () => Promise<void>
    dirs.push(dir)
    return { dir, f, tools: f.toolRegistry(), cleanup }
  }

  test("tools run with the v2 call's session and validate their input", async () => {
    const { tools, cleanup } = await loaded()
    const set = await tools.get("research_topic").execute({ action: "set", slug: "alpha" }, { ...call, sessionID: "s1" })
    expect(set.content).toContain("alpha")
    const status = await tools.get("ledger_status").execute({}, { ...call, sessionID: "s1" })
    expect(status.content).toContain("Research ledger — topic `alpha`")
    const bad = await tools.get("research_topic").execute({ action: "nope" }, { ...call, sessionID: "s1" })
    expect(bad.content).toContain("invalid arguments for research_topic")
    await cleanup()
  })

  test("execute.before scopes, and rejects by throwing; execute.after edits the result content", async () => {
    const { dir, f, tools, cleanup } = await loaded()
    await tools.get("research_topic").execute({ action: "set", slug: "alpha" }, { ...call, sessionID: "s1" })
    const before = f.hooks.get("tool.execute.before")!
    const outside = { tool: "write", sessionID: "s1", id: "v2-c1", input: { path: join(dir, "topics/beta/x.md"), content: "x" } }
    await expect(before(outside)).rejects.toThrow(/outside the active topic|read-only/i)

    // An out-of-topic read gets a cross-topic note added to its result after it runs.
    mkdirSync(join(dir, "topics/beta"), { recursive: true })
    writeFileSync(join(dir, "topics/beta/TOPIC.md"), TOPIC_MD("beta", ["Deterministic layer"]))
    const read = { tool: "read", sessionID: "s1", id: "v2-c2", input: { path: "topics/beta/TOPIC.md" } }
    await before(read)
    const after = { ...read, status: "completed", result: { content: "file text" as unknown } }
    await f.hooks.get("tool.execute.after")!(after)
    const content = after.result.content as { type: string; text: string }[]
    expect(content.map((c) => c.type)).toEqual(["text", "text"])
    expect(content[0]!.text).toContain("cross-topic source: topics/beta/TOPIC.md")
    expect(content[1]!.text).toBe("file text")
    await cleanup()
  })

  test("the shell tool's session reaches shell.create.before, which sets RESEARCH_TOPIC", async () => {
    const { f, tools, cleanup } = await loaded()
    await tools.get("research_topic").execute({ action: "set", slug: "alpha" }, { ...call, sessionID: "s1" })
    await f.hooks.get("tool.execute.before")!({ tool: "shell", sessionID: "s1", id: "v2-c1", input: { command: "echo hi" } })
    const shell = { command: "echo hi", cwd: "/", timeout: 1, shell: "bash", env: {} as Record<string, string> }
    await f.hooks.get("shell.create.before")!(shell)
    expect(shell.env.RESEARCH_TOPIC).toBe("alpha")
    const other = { command: "ls", cwd: "/", timeout: 1, shell: "bash", env: {} as Record<string, string> }
    await f.hooks.get("shell.create.before")!(other)
    expect(other.env.RESEARCH_TOPIC).toBeUndefined()
    await cleanup()
  })

  test("a subagent seen before its session.created event still inherits the parent's topic", async () => {
    const { dir, tools, cleanup } = await loaded()
    mkdirSync(join(dir, "topics/beta"), { recursive: true })
    writeFileSync(join(dir, "topics/beta/TOPIC.md"), TOPIC_MD("beta", ["Deterministic layer"]))
    await tools.get("research_topic").execute({ action: "set", slug: "alpha" }, { ...call, sessionID: "s1" })
    // Another session moves the workspace default to beta; the child must follow its parent instead.
    await tools.get("research_topic").execute({ action: "set", slug: "beta" }, { ...call, sessionID: "s2" })
    const status = await tools.get("ledger_status").execute({}, { ...call, sessionID: "child-1" })
    expect(status.content).toContain("Research ledger — topic `alpha`")
    await cleanup()
  })

  test("the context hook appends the status header; compaction adds the ledger block", async () => {
    const { f, tools, cleanup } = await loaded()
    const ctxEvent = { sessionID: "s1", system: [], messages: [] as { role: string; content: { text: string }[] }[] }
    await f.hooks.get("session.context")!(ctxEvent)
    expect(ctxEvent.messages.at(-1)?.role).toBe("user")
    expect(ctxEvent.messages.at(-1)?.content[0]?.text).toContain("No research topic is active")
    await tools.get("research_topic").execute({ action: "set", slug: "alpha" }, { ...call, sessionID: "s1" })
    const compaction = { sessionID: "s1", system: [] as { text: string }[], messages: [] }
    await f.hooks.get("session.compaction")!(compaction)
    expect(compaction.system[0]?.text).toContain("Research ledger (topic: alpha)")
    await cleanup()
  })

  test("/topic is a plugin command that sends the result as the prompt", async () => {
    const { f, cleanup } = await loaded()
    const added: { name: string; execute: (i: unknown) => Promise<void> }[] = []
    for (const cb of f.transforms.command!) cb({ add: (d: (typeof added)[number]) => added.push(d) })
    expect(added.map((d) => d.name)).toEqual(["topic"])
    await added[0]!.execute({ sessionID: "s1", prompt: { text: "alpha" }, delivery: "steer" })
    expect(f.prompts).toHaveLength(1)
    expect((f.prompts[0] as { text: string }).text).toContain("/topic handled by the plugin")
    expect(f.prompts[0]).toMatchObject({ sessionID: "s1", delivery: "steer" })
    await cleanup()
  })

  test("tool definitions: Dewey read tools without source_id get the rejection note", async () => {
    const { f, cleanup } = await loaded()
    const tools = f.toolRegistry([
      { id: "dewey_semantic_search", description: "Search", input: { type: "object", properties: { query: {} } } },
      { id: "dewey_semantic_search_filtered", description: "Filtered", input: { type: "object", properties: { source_id: {} } } },
    ])
    expect(tools.get("dewey_semantic_search").description).toContain("Rejected while a research topic is active")
    expect(tools.get("dewey_semantic_search_filtered").description).toBe("Filtered")
    await cleanup()
  })

  test("the bundled skill is added once", async () => {
    const { f, cleanup } = await loaded()
    const skills = new Map<string, unknown>()
    for (let i = 0; i < 2; i++) {
      for (const cb of f.transforms.skill!) cb({ get: (id: string) => skills.get(id), add: (s: { id: string }) => skills.set(s.id, s) })
    }
    expect([...skills.keys()]).toEqual(["research-ledger"])
    await cleanup()
  })
})

describe("v2 helpers", () => {
  test("v2's shell tool is the harness's bash", () => {
    expect(harnessToolName("shell")).toBe("bash")
    expect(harnessToolName("read")).toBe("read")
  })

  test("session events map to the v1 shape, and other locations are skipped", () => {
    expect(v1SessionEvent({ type: "session.created", data: { sessionID: "c", parentID: "p", title: "t" } }, "/w")).toEqual({
      type: "session.created",
      properties: { info: { id: "c", parentID: "p", title: "t" } },
    })
    expect(v1SessionEvent({ type: "session.renamed", data: { sessionID: "c", title: "t2" } }, "/w")?.type).toBe("session.updated")
    expect(v1SessionEvent({ type: "session.deleted", data: { sessionID: "c" } }, "/w")?.type).toBe("session.deleted")
    expect(v1SessionEvent({ type: "session.created", data: { sessionID: "c", location: { directory: "/other" } } }, "/w")).toBeNull()
    expect(v1SessionEvent({ type: "session.step.started", data: { sessionID: "c" } }, "/w")).toBeNull()
  })

  test("ShellSessions hands out sessions per command in order, bounded", () => {
    const s = new ShellSessions(2)
    s.push("ls", "a")
    s.push("ls", "b")
    expect(s.take("ls")).toBe("a")
    expect(s.take("ls")).toBe("b")
    expect(s.take("ls")).toBeUndefined()
    s.push("x", "1")
    s.push("y", "2")
    s.push("z", "3")
    expect(s.take("x")).toBeUndefined()
    expect(s.take("z")).toBe("3")
  })

  test("bundledSkills reads name, description and body from SKILL.md", () => {
    const [skill] = bundledSkills()
    expect(skill?.name).toBe("research-ledger")
    expect(skill?.description).toContain("opencode-research-harness")
    expect(skill?.path).toBe(join(SKILLS_DIR, "research-ledger/SKILL.md"))
    expect(skill?.content.startsWith("---")).toBe(false)
    expect(skill?.content).toContain("# Research ledger")
    expect(existsSync(skill!.path)).toBe(true)
  })
})
