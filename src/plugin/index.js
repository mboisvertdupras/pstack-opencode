import { readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  MODE_AGENT,
  MODE_AGENTS,
  MODE_KEY,
  MODELS_KEY,
  blockedBy,
  entryOps,
  isSkillEvent,
  modeEntry,
  modelsEntry,
  modelsReaders,
  noCodeModels,
  readAgents,
  readSkills,
  toolRules,
  withEvent,
} from "./lib.js"

const ROOT = dirname(dirname(realpathSync(fileURLToPath(import.meta.url))))

const unwrap = (result) => result?.data ?? result

export default {
  id: "pstack",
  async setup(ctx) {
    const skills = readSkills(join(ROOT, "skills"))
    const agents = readAgents(join(ROOT, "agents"))
    const configDir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode")
    const modelsFile = ctx.options?.modelsFile ?? join(configDir, "pstack-models.md")

    let models = { mtimeMs: -1, text: undefined }
    const loadModels = () => {
      let stat
      try {
        stat = statSync(modelsFile)
      } catch {
        return undefined
      }
      if (stat.mtimeMs !== models.mtimeMs) models = { mtimeMs: stat.mtimeMs, text: readFileSync(modelsFile, "utf8").trim() }
      return models.text
    }
    const readModels = () => modelsEntry(modelsFile, loadModels())

    const modeKey = (sessionID) => `mode/${sessionID}`
    const requestedMode = async (sessionID) => Boolean(await ctx.storage.get(modeKey(sessionID)))

    const inOrder = () => {
      const queues = new Map()
      return (sessionID, task) => {
        const next = (queues.get(sessionID) ?? Promise.resolve()).then(task)
        queues.set(sessionID, next.catch(() => {}))
        return next
      }
    }

    const catalog = new Map(skills.map((skill) => [skill.id, skill]))
    const skillsKey = (sessionID) => `skills/${sessionID}`
    const skillsInOrder = inOrder()
    const sessionState = (sessionID) =>
      skillsInOrder(sessionID, async () => {
        const { loaded = [] } = (await ctx.storage.get(skillsKey(sessionID))) ?? {}
        return { mode: await requestedMode(sessionID), loaded }
      })
    const record = (sessionID, event) =>
      skillsInOrder(sessionID, async () => {
        const before = await ctx.storage.get(skillsKey(sessionID))
        const after = withEvent(before, event, catalog)
        if (after !== before) await ctx.storage.set(skillsKey(sessionID), after)
      })

    const potetoMode = modeEntry(ROOT, skills)
    const synced = new Map()
    const readers = modelsReaders(skills)
    const modelsKey = (sessionID) => `models/${sessionID}`
    const usesPstack = async (sessionID, agent) =>
      MODE_AGENTS.includes(agent) || (await requestedMode(sessionID)) || Boolean(await ctx.storage.get(modelsKey(sessionID)))
    const inPstack = async (sessionID, agent) => {
      if (await usesPstack(sessionID, agent)) return true
      const parentID = unwrap(await ctx.session.get({ sessionID }))?.parentID
      if (!parentID) return false
      return inPstack(parentID, unwrap(await ctx.session.get({ sessionID: parentID }))?.agent)
    }
    const reconcileNow = async (sessionID, agent) => {
      const mode = agent === MODE_AGENT || (await requestedMode(sessionID))
      const models = (await inPstack(sessionID, agent)) ? readModels() : undefined
      const want = { [MODELS_KEY]: models, [MODE_KEY]: mode ? potetoMode : undefined }
      let have = synced.get(sessionID)
      if (!have) {
        const entries = unwrap(await ctx.session.instructions.entry.list({ sessionID })) ?? []
        have = Object.fromEntries(entries.filter((entry) => entry.key in want).map((entry) => [entry.key, entry.value]))
        synced.set(sessionID, have)
      }
      for (const { key, value } of entryOps(want, have)) {
        if (value === undefined) {
          await ctx.session.instructions.entry.remove({ sessionID, key })
          delete have[key]
        } else {
          await ctx.session.instructions.entry.put({ sessionID, key, value })
          have[key] = value
        }
      }
    }
    const reconcileInOrder = inOrder()
    const reconcile = (sessionID, agent) => reconcileInOrder(sessionID, () => reconcileNow(sessionID, agent))
    const guarded = (name, hook) => async (event) => {
      try {
        await hook(event)
      } catch (error) {
        console.error(`pstack: ${name} hook failed`, error)
      }
    }

    await ctx.skill.transform((editor) => {
      for (const skill of skills) editor.add(skill)
    })

    await ctx.agent.transform((editor) => {
      for (const agent of agents) {
        if (editor.get(agent.id)) continue
        editor.update(agent.id, (draft) => {
          draft.description = agent.description
          draft.mode = agent.mode
          if (agent.color) draft.color = agent.color
          if (agent.system) draft.system = agent.system
        })
      }
    })

    await ctx.session.hook(
      "prompt",
      guarded("prompt", async (event) => {
        const session = unwrap(await ctx.session.get({ sessionID: event.sessionID }))
        if (event.prompt.skills?.some((skill) => skill.id === MODE_AGENT)) await ctx.storage.set(modeKey(event.sessionID), true)
        if (event.prompt.skills?.some((skill) => readers.has(skill.id))) await ctx.storage.set(modelsKey(event.sessionID), true)
        await reconcile(event.sessionID, session?.agent)
        if (session?.agent !== MODE_AGENT) return
        const attachedKey = `attached/${event.sessionID}`
        if (await ctx.storage.get(attachedKey)) return
        event.prompt.skills ??= []
        if (!event.prompt.skills.some((skill) => skill.id === MODE_AGENT)) event.prompt.skills.push({ id: MODE_AGENT })
        await ctx.storage.set(attachedKey, true)
      }),
    )

    await ctx.session.hook(
      "context",
      guarded("context", (event) => reconcile(event.sessionID, event.agent)),
    )

    const pstackAgents = new Set(agents.map((agent) => agent.id))
    const ancestry = async (sessionID) => {
      const session = unwrap(await ctx.session.get({ sessionID }))
      if (!session?.parentID) return { subagents: [], root: { sessionID, agent: session?.agent } }
      const { subagents, root } = await ancestry(session.parentID)
      return { subagents: [session.agent, ...subagents], root }
    }
    const isDelegate = async (sessionID) => (await ancestry(sessionID)).subagents.some((agent) => pstackAgents.has(agent))
    const isPotetoSubagent = async (sessionID) => {
      const { subagents, root } = await ancestry(sessionID)
      if (subagents.length === 0) return false
      return subagents.some((agent) => pstackAgents.has(agent)) || root.agent === MODE_AGENT || requestedMode(root.sessionID)
    }
    const foreground = async (event) => {
      if (event.tool === "subagent" && (await isDelegate(event.sessionID))) event.input.background = false
    }

    const restrictedModel = async (sessionID) => {
      const { providerID, id } = unwrap(await ctx.session.get({ sessionID }))?.model ?? {}
      const model = `${providerID}/${id}`
      return noCodeModels(loadModels()).has(model) ? model : undefined
    }
    const rules = toolRules({ catalog, sessionState, isPotetoSubagent, restrictedModel })

    await ctx.tool.hook("execute.before", async (event) => {
      let blocked
      try {
        blocked = await blockedBy(rules, event)
      } catch (error) {
        console.error("pstack: execute.before hook failed", error)
      }
      if (blocked) throw new Error(blocked)
      await guarded("execute.before", foreground)(event)
    })

    await ctx.tool.hook(
      "execute.after",
      guarded("execute.after", async (event) => {
        if (isSkillEvent(event, catalog)) await record(event.sessionID, event)
        if (event.tool === "skill" && event.status === "completed" && readers.has(event.input.id)) {
          await reconcileInOrder(event.sessionID, async () => {
            await ctx.storage.set(modelsKey(event.sessionID), true)
            await reconcileNow(event.sessionID, event.agent)
          })
        }
      }),
    )
  },
}
