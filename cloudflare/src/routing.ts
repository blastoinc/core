type Data = Record<string, any>

const TIERS = ["low", "medium", "high"]

/** Tell whether job j would be billed on provider p, going by the model that would run. */
export function isPaid(name: string, p: Data, j: Data, auto: boolean): boolean {
  const type = p.type ?? name
  const billed = (m: string) => !m.endsWith(":free")
  const tiers: Data = p.options?.tier_models ?? {}
  if (type === "openrouter") {
    if (j.provider === name && j.model) return billed(j.model)
    if (auto && Object.keys(tiers).length) {
      const known = TIERS.includes(j.difficulty) ? j.difficulty : j.kind === "plan" ? "high" : null
      // Only workers rate difficulty, so an unrated job may get any tier.
      if (!known) return Object.values<string>(tiers).some(billed)
      // Same order as pick_tier in auto.py: exact, else next stronger, else next weaker.
      const want = TIERS.indexOf(known)
      const tier = [...TIERS.slice(want), ...TIERS.slice(0, want).reverse()].find((t) => t in tiers)!
      return billed(tiers[tier])
    }
  }
  if (p.cost) return p.cost === "paid"
  return type === "openai_compatible" ||
    (type === "openrouter" && [p.model ?? "", ...Object.values<string>(tiers)].some(billed))
}
