import program from "#blasto-services"
import { run } from "../generated/blasto/services/host.mjs"
import { serviceCaller } from "../../src/service-caller"
import { BlastoRuntimeError } from "./blasto-runtime"

/** blasto/services makes the call. Check an address with https() before it goes here. */
export const callService = serviceCaller(run, program, BlastoRuntimeError)
