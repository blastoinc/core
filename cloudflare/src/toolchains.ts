import profiles from "../../agent_foreman/toolchains.json"

type Profile = typeof profiles[number]
type Data = Record<string, any>

export class ToolchainRegistry {
  profiles = new Map(profiles.map(p => [p.id, p]))

  register(profile: Profile) {
    if (typeof profile.id !== "string" || !/^[a-z0-9][\w.-]*$/i.test(profile.id) ||
        typeof profile.label !== "string" || !profile.label || typeof profile.default_image !== "string" || !profile.default_image ||
        !profile.binaries.length || !profile.version_cmd.length ||
        ![profile.binaries, profile.version_cmd, profile.capabilities].every(
          values => Array.isArray(values) && values.every(v => typeof v === "string" && v)))
      throw Error("Invalid toolchain")
    this.profiles.set(profile.id, profile)
  }

  fallbackImage(required: string[]) {
    if (required.length) return [...this.profiles.values()].find(p =>
      required.every(id => id === p.id || p.capabilities.includes(id)))?.default_image
  }
}

export const registry = new ToolchainRegistry()

export function advertisement(data: Data) {
  const result: Data = {}
  for (const key of ["workspace_slots", "active_workspaces"]) {
    if (!(key in data)) continue
    if (!Number.isSafeInteger(data[key]) || data[key] < 0) throw Error("Invalid capacity")
    result[key] = data[key]
  }
  if ("toolchains" in data) {
    if (!Array.isArray(data.toolchains) || !data.toolchains.every((v: unknown) =>
      typeof v === "string" && /^[a-z0-9][\w.-]*$/i.test(v))) throw Error("Invalid toolchains")
    result.toolchains = data.toolchains
  }
  const versions = data.toolchain_versions
  if (versions !== undefined) {
    if (!versions || typeof versions !== "object" || Array.isArray(versions) ||
        Object.values(versions).some(v => typeof v !== "string")) throw Error("Invalid versions")
    result.toolchain_versions = versions
  }
  return result
}

export function matches(worker: Data, required: string[]) {
  return !worker.revoked && (worker.status ?? "online") === "online" &&
    (worker.active_workspaces ?? 0) < (worker.workspace_slots ?? worker.max_concurrency ?? 1) &&
    required.every(id => worker.toolchains?.includes(id) || Object.hasOwn(worker.capabilities?.toolchains ?? {}, id))
}
