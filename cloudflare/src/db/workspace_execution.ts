import { failure } from "../contract"
import type { WorkspaceExecution } from "../core_service"
import type { Env } from "../index"
import { executeWorkspaceCommand } from "../workspaces"
import { withFleet } from "./request"

/** The command is already committed as running. Only the database write below can be retried. */
export async function finishWorkspaceExecution(env: Env, { record, current, source, command }: WorkspaceExecution) {
  const result = await executeWorkspaceCommand(record, env.FOREMAN_WORKSPACE_EXECUTOR!)
  const saved = await withFleet(env, ["doc:workspaces"], fleet => {
    if (!fleet.finishCommand(record.workspace_id, record.id, result, current)) return false
    const { status, stdout, stderr } = result
    fleet.trust(current, source, policy =>
      policy.audit("workspace.exec", status, command ?? {}, null, { stdout, stderr }, "high_risk"))
    return true
  }, "workspace-result")
  if (!saved) return failure(409)
  const { env: _env, ...visible } = record
  return Response.json({ ...visible, ...result })
}
