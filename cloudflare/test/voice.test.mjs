import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import "./fixtures/program.mjs"
import { alias } from "./fixtures/sql.mjs"

const source = buildSync({ entryPoints: ["src/voice.ts"], bundle: true, alias, format: "esm", write: false }).outputFiles[0].text
const { resolveVoice, updateVoice } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"))

test("Built-in voice models resolve provider, model, family and speed", () => {
  const settings = resolveVoice()
  assert.deepEqual(settings.models.map(m => m.family), ["Codex / OpenAI", "Gemini", "Grok"])
  assert.equal(settings.resolved.id, settings.default_model)
  for (const key of ["provider", "model", "family", "speed"]) assert.ok(settings.resolved[key], key)
  assert.equal(settings.conversation_mode.enabled, false)
  const { resolved, ...saved } = settings
  assert.deepEqual(resolveVoice(saved), settings)
})

test("Overrides, partial updates and validation", () => {
  const saved = updateVoice(undefined, { models: [{ id: "grok-voice", voice: "Eve" },
    { id: "mine", provider: "local", model: "tts-large" }], default_model: "mine" })
  const merged = updateVoice(saved, { conversation_mode: { enabled: true },
    models: [{ id: "grok-voice", voice: "Eve" }, { id: "mine", provider: "local", model: "tts-large", voice: "Sage" }] })
  const { resolved, models } = resolveVoice(merged)
  assert.deepEqual(resolved, { id: "mine", provider: "local", model: "tts-large", family: "Other", speed: "deep",
    voice: "Sage" })
  assert.deepEqual([models[0].provider, models[0].voice], ["xai", "Eve"])
  for (const bad of [[], { other: 1 }, { default_model: "nope" }, { models: [] }, { models: [{ id: "x" }] },
    { models: [{ id: "grok-voice" }, { id: "grok-voice" }] }, { models: [{ id: "grok-voice", speed: "warp" }] },
    { models: [{ id: "grok-voice", model: "--flag" }] }, { conversation_mode: { enabled: 1 } }])
    assert.throws(() => resolveVoice(bad), undefined, JSON.stringify(bad))
})
