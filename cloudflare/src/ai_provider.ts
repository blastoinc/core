import { ask, verdict } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"
import { compressMessages, expandMessage } from "./prompt_compression"

type Data = Record<string, any>
export type ChatResult = { message: Data; usage?: Data }
export type ChatAnswer = ChatResult | number

/** The database provides a committed admission before it sends a model request. */
export interface WorkerModelScope {
  node: string
  token: string
  claim?: { project: string; task: string; lease: string }
}

export interface ModelMetering {
  job: Data
  reserve: () => Data
  worker?: WorkerModelScope
}

export interface ModelEffects {
  signal(timeoutMs?: number): AbortSignal
  call(step: string, fingerprint: string, user: string, metering: ModelMetering, perform: () => Promise<ChatAnswer>): Promise<ChatAnswer>
  reportFailure(step: string): boolean
}

/** The network and response parsing half of a chat. The caller owns usage and audit. */
export async function fetchChat(url: string, token: string, payload: Data, mode: string,
    redact: (message: Data) => Data, signal?: AbortSignal): Promise<ChatAnswer> {
  try {
    const headers = new Headers({ "Content-Type": "application/json", Authorization: "Bearer " + token })
    const speed = ask("aiChatSpeed", typeof mode === "string" ? mode : "")
    if (speed) headers.set("X-Blasto-Speed-Mode", speed)
    // Only the provider's copy is shorter. Usage, audit and limits see the original messages.
    const { messages, aliases } = compressMessages(payload.messages as Data[])
    const response = await fetch(url, {
      method: "POST", redirect: "manual", headers, signal,
      body: JSON.stringify({ ...payload, messages }),
    })
    const result = response.ok ? await response.json<Data>() : undefined
    const reply = result?.choices?.[0]?.message, textContent = typeof reply?.content === "string"
    const message = textContent ? expandMessage<Data>(reply, aliases) : undefined
    const tokenMatch = !!message && JSON.stringify(message).includes(JSON.stringify(token).slice(1, -1))
    const refusal = verdict<number>("aiChatReply", { status: response.status, text_content: textContent, token_match: tokenMatch })
    return refusal || { message: redact(message!), usage: result?.usage }
  } catch (error) {
    if (isBlastoRuntimeError(error)) throw error
    return 502
  }
}
