import { check, type Data } from "./secrets_vault"
export function bridge(s: Data, method: string, parts: string[], b: Data, now: number) {
  const challenges: Data[] = s.challenges
  for (const c of challenges) if (c.status === "pending" && now >= c.expires_at) c.status = "expired"
  if (!parts.length && method === "GET") return { challenges }
  check(method === "POST")
  if (!parts.length) {
    const { rp_id, origin, operation, public_key_options, user_hint, timeout_ms = 60000 } = b
    const u = new URL(origin)
    check(
      rp_id &&
        u.protocol === "https:" &&
        (u.hostname === rp_id || u.hostname.endsWith("." + rp_id)) &&
        ["get", "create"].includes(operation) &&
        Number.isFinite(timeout_ms) &&
        timeout_ms >= 0 &&
        timeout_ms <= 600000,
    )
    const challenge = {
      id: crypto.randomUUID(),
      rp_id,
      origin,
      operation,
      public_key_options,
      user_hint,
      timeout_ms,
      status: "pending",
      created_at: now,
      expires_at: now + timeout_ms,
    }
    challenges.push(challenge)
    s.challenges = challenges.slice(-100)
    return { challenge }
  }
  const challenge = challenges.find((c) => c.id === parts[0])
  const { status = "approved", assertion, attestation, error } = b
  check(
    parts.length === 2 &&
      parts[1] === "respond" &&
      challenge?.status === "pending" &&
      ["approved", "cancelled", "fallback"].includes(status),
  )
  Object.assign(challenge, { status, responded_at: now })
  s.queue.push({ type: "webauthn", challenge_id: challenge.id, status, assertion, attestation, error })
  s.audit_trail.push({ action: "webauthn", status, at: now, challenge_id: challenge.id })
  return { challenge }
}
