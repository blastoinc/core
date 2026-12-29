import program from "#blasto-services"
import { run, useConnect } from "../generated/blasto/services/host.mjs"
import { BlastoRuntimeError } from "./blasto-runtime"
import { ServiceError, serviceCaller } from "./service-caller"

export { ServiceError, useConnect }
export const callService = serviceCaller(run, program, BlastoRuntimeError)
