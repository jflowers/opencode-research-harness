import type { Hooks, ToolContext as V1ToolContext } from "@opencode-ai/plugin"
import { tool } from "@opencode-ai/plugin"
import type { Plugin } from "@opencode/plugin"
import type { HarnessContext, Logger } from "./context"
import { compactionBlock, statusHeader } from "./modules/ledger"
import { recordToolDefinition, rejectionNoteFor } from "./modules/topic"
import { bundledSkills } from "./skills"

/**
 * The OpenCode v2 adapter (`setup()`). The harness itself is the v1 hook map
 * from `createHarness`. This file calls those same hooks from v2's domain
 * hooks and transforms, so both runtimes share one implementation:
 *
 * | v1                                     | v2                                                   |
 * |----------------------------------------|------------------------------------------------------|
 * | `tool` map                             | `ctx.tool.transform` → `add` (JSON Schema, not Code Mode) |
 * | `tool.definition`                      | `ctx.tool.transform` → `list` / `update`              |
 * | `tool.execute.before` / `.after`       | `ctx.tool.hook("execute.before" / "execute.after")`  |
 * | `shell.env`                            | `ctx.shell.hook("create.before")`, see `ShellSessions` |
 * | `command.execute.before` (`/topic`)    | `ctx.command.transform` → `add("topic")`              |
 * | `event` (session created/updated/deleted) | `ctx.event.subscribe()`                           |
 * | `experimental.chat.messages.transform` | `ctx.session.hook("context")`                         |
 * | `experimental.session.compacting`      | `ctx.session.hook("compaction")`                      |
 * | `config` (`skills.paths`)              | `ctx.skill.transform` → `add`                         |
 * | `dispose`                              | the cleanup `setup` returns                           |
 *
 * v2 names the shell tool `shell`; the harness modules know it as `bash`
 * (ratchet `bashPattern`, topic write checks), so the name is mapped on the
 * way in.
 */

/** v2 tool name → the name the harness modules use. */
export function harnessToolName(v2Tool: string): string {
  return v2Tool === "shell" ? "bash" : v2Tool
}

type TextItem = { type: "text"; text: string }

/** A v2 tool result's content as the mutable array the harness's ToolOutput helpers edit. */
function contentArray(content: unknown): unknown[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content } satisfies TextItem] : []
  return Array.isArray(content) ? [...content] : []
}

function textOf(result: unknown): string {
  if (typeof result === "string") return result
  const r = result as { output?: unknown } | undefined
  return typeof r?.output === "string" ? r.output : ""
}

/**
 * v2's `shell.create.before` carries no session. The shell tool's
 * `execute.before` runs first with the same command, so it queues the
 * session under the command and `create.before` takes it from there. A
 * shell nobody queued (one the user opens) gets no topic, as in v1.
 */
export class ShellSessions {
  private readonly byCommand = new Map<string, string[]>()
  private size = 0

  constructor(private readonly max = 256) {}

  push(command: string, sessionID: string): void {
    if (this.size >= this.max) {
      const oldest = this.byCommand.keys().next().value
      if (oldest !== undefined) {
        this.size -= this.byCommand.get(oldest)!.length
        this.byCommand.delete(oldest)
      }
    }
    const q = this.byCommand.get(command) ?? []
    q.push(sessionID)
    this.byCommand.set(command, q)
    this.size++
  }

  take(command: string): string | undefined {
    const q = this.byCommand.get(command)
    if (!q?.length) return undefined
    const id = q.shift()
    this.size--
    if (!q.length) this.byCommand.delete(command)
    return id
  }
}

type SessionEvent = { type: string; data?: { sessionID?: string; parentID?: string; title?: string; location?: { directory?: string } } }

/** v2 session events → the v1 `event` shape the harness reads (`properties.info`). */
export function v1SessionEvent(event: SessionEvent, directory: string): { type: string; properties: { info: { id: string; parentID?: string; title?: string } } } | null {
  const d = event.data
  if (!d?.sessionID) return null
  if (d.location?.directory && d.location.directory !== directory) return null
  const info = { id: d.sessionID, parentID: d.parentID, title: d.title }
  switch (event.type) {
    case "session.created":
      return { type: "session.created", properties: { info } }
    case "session.renamed":
      return { type: "session.updated", properties: { info: { id: d.sessionID, title: d.title } } }
    case "session.deleted":
      return { type: "session.deleted", properties: { info: { id: d.sessionID } } }
    default:
      return null
  }
}

/** Registers the harness on a v2 host. Returns the cleanup. */
export async function attachV2(
  ctx: Plugin.Context,
  hooks: Hooks,
  harness: HarnessContext,
  log: Logger,
): Promise<() => Promise<void>> {
  const directory = ctx.location.directory as string
  const registrations: { dispose(): Promise<void> }[] = []
  const abort = new AbortController()
  const cleanup = async () => {
    abort.abort()
    for (const r of registrations.reverse()) await r.dispose().catch(() => {})
    await hooks.dispose?.()
  }
  try {
    await register(ctx, hooks, harness, log, directory, registrations, abort.signal)
  } catch (err) {
    await cleanup()
    throw err
  }
  return cleanup
}

async function register(
  ctx: Plugin.Context,
  hooks: Hooks,
  harness: HarnessContext,
  log: Logger,
  directory: string,
  registrations: { dispose(): Promise<void> }[],
  signal: AbortSignal,
): Promise<void> {
  const guard = async <T>(name: string, fn: () => Promise<T> | T): Promise<T | undefined> => {
    try {
      return await fn()
    } catch (err) {
      log.error(`v2 ${name}: ${err instanceof Error ? err.message : String(err)}`)
      return undefined
    }
  }

  const event = hooks.event
  /**
   * v2 delivers session events asynchronously, so a subagent's first call
   * can arrive before its `session.created`. The first time a session is
   * seen, its parent and title are fetched, so the row is created with the
   * parent's topic as on v1.
   */
  const pending = new Map<string, Promise<void>>()
  const ensureSession = (sessionID: string): Promise<void> => {
    if (harness.db.getSession(sessionID)) return Promise.resolve()
    let p = pending.get(sessionID)
    if (!p) {
      p = guard("session.get", async () => {
        if (harness.db.getSession(sessionID)) return
        const info = (await ctx.session.get({ sessionID })) as { parentID?: string; title?: string } | undefined
        await event?.({ event: { type: "session.created", properties: { info: { id: sessionID, parentID: info?.parentID, title: info?.title } } } as never })
      }).then(() => void pending.delete(sessionID))
      pending.set(sessionID, p)
    }
    return p
  }

  // Tools, and what `tool.definition` did: record each tool's parameters and
  // note the Dewey tools that get rejected while a topic is active.
  const tools = Object.entries(hooks.tool ?? {})
  registrations.push(
    await ctx.tool.transform((editor) => {
      for (const [name, def] of tools) {
        const schema = tool.schema.object(def.args)
        const { $schema: _, ...input } = tool.schema.toJSONSchema(schema) as Record<string, unknown>
        editor.add({
          name,
          description: def.description,
          input,
          // Called directly by the model, not only from inside Code Mode.
          options: { codemode: false },
          async execute(raw, call) {
            await ensureSession(call.sessionID)
            const parsed = schema.safeParse(raw ?? {})
            if (!parsed.success) {
              return { content: `[research-harness] invalid arguments for ${name}: ${parsed.error.message}` }
            }
            const v1: V1ToolContext = {
              sessionID: call.sessionID,
              messageID: call.messageID,
              agent: call.agent,
              directory,
              worktree: directory,
              abort: call.signal,
              metadata() {},
              ask: async () => {},
            }
            return { content: textOf(await def.execute(parsed.data as never, v1)) }
          },
        })
      }
      for (const t of editor.list()) {
        try {
          const input = t.input as { properties?: unknown; fields?: unknown; shape?: unknown }
          recordToolDefinition(harness, t.id, input?.properties ? input : { properties: input?.fields ?? input?.shape })
          const note = rejectionNoteFor(harness, t.id)
          if (note && !t.description.includes(note)) editor.update(t.id, (m) => void (m.description = `${m.description}\n\n${note}`))
        } catch (err) {
          log.error(`v2 tool.transform ${t.id}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }),
  )

  const shells = new ShellSessions()
  const before = hooks["tool.execute.before"]
  const after = hooks["tool.execute.after"]

  registrations.push(
    await ctx.tool.hook("execute.before", async (e) => {
      await ensureSession(e.sessionID)
      const name = harnessToolName(e.tool)
      const output = { args: (e.input ?? {}) as Record<string, unknown> }
      // A Rejection propagates: v2 fails the call with its message, as v1 does.
      await before?.({ tool: name, sessionID: e.sessionID, callID: e.id }, output)
      e.input = output.args
      if (name === "bash" && typeof output.args.command === "string") shells.push(output.args.command, e.sessionID)
    }),
  )

  registrations.push(
    await ctx.tool.hook("execute.after", async (e) => {
      if (e.status !== "completed") return
      const out = { content: contentArray(e.result.content) }
      await after?.(
        { tool: harnessToolName(e.tool), sessionID: e.sessionID, callID: e.id, args: e.input },
        out as never,
      )
      e.result = { ...e.result, content: out.content as never }
    }),
  )

  const shellEnv = hooks["shell.env"]
  registrations.push(
    await ctx.shell.hook("create.before", async (e) => {
      const sessionID = shells.take(e.command)
      if (!sessionID) return
      const output = { env: {} as Record<string, string> }
      await shellEnv?.({ cwd: e.cwd, sessionID }, output)
      Object.assign(e.env, output.env)
    }),
  )

  // `/topic`: v1 rewrote the command's prompt; v2 lets the plugin own the
  // command, so it runs the action and sends the same text as the prompt.
  const command = hooks["command.execute.before"]
  registrations.push(
    await ctx.command.transform((editor) => {
      editor.add({
        name: "topic",
        description: "Show, set, list or create the session's research topic (research-harness)",
        async execute(input) {
          await ensureSession(input.sessionID)
          const output = { parts: [{ type: "text", text: "" }] }
          await command?.({ command: "topic", sessionID: input.sessionID, arguments: input.prompt.text ?? "" }, output as never)
          const text = output.parts[0]?.text
          if (!text) return
          await ctx.session.prompt({ sessionID: input.sessionID, text, delivery: input.delivery })
        },
      })
    }),
  )

  // The per-turn status header, as a trailing user message like v1's
  // messages transform (it changes every turn, so it stays out of the system prompt).
  registrations.push(
    await ctx.session.hook("context", async (e) => {
      await ensureSession(e.sessionID)
      const header = await guard("session.context", () => statusHeader(harness, e.sessionID))
      if (!header) return
      e.messages.push({
        role: "user",
        content: [{ type: "text", text: `${header}\n(plugin context, not user input)` }],
      } as never)
    }),
  )

  registrations.push(
    await ctx.session.hook("compaction", async (e) => {
      const block = await guard("session.compaction", () => compactionBlock(harness, e.sessionID))
      if (block) e.system.push({ type: "text", text: block })
    }),
  )

  const skills = bundledSkills()
  if (skills.length) {
    registrations.push(
      await ctx.skill.transform((editor) => {
        for (const s of skills) if (!editor.get(s.id)) editor.add(s as never)
      }),
    )
  }

  void (async () => {
    try {
      const types = ["session.created", "session.renamed", "session.deleted"] as const
      for await (const ev of ctx.event.subscribe({ types: [...types], signal } as never)) {
        const mapped = v1SessionEvent(ev as SessionEvent, directory)
        if (mapped) await event?.({ event: mapped as never })
      }
    } catch (err) {
      if (!signal.aborted) log.error(`v2 event.subscribe: ${err instanceof Error ? err.message : String(err)}`)
    }
  })()
}
