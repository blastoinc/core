import program from "#blasto-services"
import { run, useConnect } from "../generated/blasto/services/host.mjs"
import { BlastoRuntimeError } from "./blasto-runtime"
import { serviceCaller } from "./service-caller"

export { useConnect }
export const callService = serviceCaller(run, program, BlastoRuntimeError)
