import type { Plugin, PluginInput } from "@opencode-ai/plugin"
import type {
  Event,
  EventMessageUpdated,
  EventMessagePartUpdated,
  AssistantMessage,
  TextPart,
  Part,
} from "@opencode-ai/sdk"
import { join } from "node:path"
import { homedir } from "node:os"
import { mkdirSync, appendFileSync, existsSync } from "node:fs"

function isTextPart(p: Part): p is TextPart {
  return p.type === "text"
}

function isAssistantMessage(
  msg: EventMessageUpdated["properties"]["info"],
): msg is AssistantMessage {
  return msg.role === "assistant"
}

function computeTTFB(msg: AssistantMessage, parts: Part[]): number | null {
  const firstText = parts.filter(isTextPart).find((p) => p.time?.start)
  if (firstText?.time?.start) {
    return (firstText.time.start - msg.time.created) / 1000
  }
  return null
}

function computeTPS(msg: AssistantMessage, parts: Part[]): number | null {
  const textParts = parts.filter(isTextPart)
  const firstWithTime = textParts.find((p) => p.time?.start)
  if (!firstWithTime?.time?.start) return null
  if (!msg.time.completed) return null

  const duration = (msg.time.completed - firstWithTime.time.start) / 1000
  if (duration <= 0) return null

  return msg.tokens.output / duration
}

function ensureLogDir(dir: string) {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
}

function writeJSONL(filePath: string, record: Record<string, unknown>) {
  ensureLogDir(join(filePath, ".."))
  appendFileSync(filePath, JSON.stringify(record) + "\n")
}

const metricsPlugin: Plugin = async (_input: PluginInput) => {
  const logPath = join(homedir(), ".local", "share", "opencode", "metrics-speed.jsonl")
  const processedMessages = new Set<string>()

  // 从 message.part.updated 事件实时收集 parts（API 查询的 parts 丢失了 time 字段）
  const partsByMessage = new Map<string, Part[]>()

  return {
    async event({ event }: { event: Event }) {
      if (event.type === "message.part.updated") {
        const part = (event as EventMessagePartUpdated).properties.part
        const existing = partsByMessage.get(part.messageID) ?? []
        const idx = existing.findIndex((p) => p.id === part.id)
        if (idx >= 0) {
          const prevStart =
            existing[idx].type === "text" ? existing[idx].time?.start : undefined
          if (
            prevStart &&
            part.type === "text" &&
            (!part.time?.start || part.time.start > prevStart)
          ) {
            existing[idx] = { ...part, time: { ...part.time, start: prevStart } }
          } else {
            existing[idx] = part
          }
        } else {
          existing.push(part)
        }
        partsByMessage.set(part.messageID, existing)
        return
      }

      if (event.type !== "message.updated") return

      const msg = (event as EventMessageUpdated).properties.info
      if (!isAssistantMessage(msg)) return
      if (!msg.time.completed) return
      if (msg.error) return
      if (msg.finish === "error") return

      if (processedMessages.has(msg.id)) return
      processedMessages.add(msg.id)

      const parts = partsByMessage.get(msg.id) ?? []
      partsByMessage.delete(msg.id)

      const ttfb = computeTTFB(msg, parts)
      const tps = computeTPS(msg, parts)

      const record = {
        ts: new Date().toISOString(),
        messageID: msg.id,
        sessionID: msg.sessionID,
        providerID: msg.providerID,
        modelID: msg.modelID,
        mode: msg.mode,
        ttfb: ttfb !== null ? Math.round(ttfb * 1000) / 1000 : null,
        tps: tps !== null ? Math.round(tps * 10) / 10 : null,
        tokens: {
          input: msg.tokens.input,
          output: msg.tokens.output,
          reasoning: msg.tokens.reasoning,
          cacheRead: msg.tokens.cache.read,
          cacheWrite: msg.tokens.cache.write,
        },
        cost: msg.cost,
        duration: msg.time.completed
          ? Math.round((msg.time.completed - msg.time.created) / 1000)
          : null,
        finish: msg.finish ?? null,
      }

      writeJSONL(logPath, record)
    },
  }
}

export default {
  id: "metrics-speed",
  server: metricsPlugin,
} satisfies import("@opencode-ai/plugin").PluginModule
