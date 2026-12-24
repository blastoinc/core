import { textKinds } from "../../src/blasto-facts"
import type { Allows } from "./keys"
import { check, type Data } from "./store"

const kindsOf = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
  ? Object.fromEntries(Object.entries(value).map(([k,v])=>[k,textKinds(v)])) : value

/** The broker and Core both check a client policy, each with its own Blasto program. */
export function validatePolicy(p: Data, allows: Allows) {
  check(allows("clientPolicy",{ providers:p.providers, domains:textKinds(p.domains), members:textKinds(p.members),
    provider_domains:kindsOf(p.provider_domains) }))
}
