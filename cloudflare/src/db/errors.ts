export type Fault = "revision" | "guard" | "duplicate" | "busy"

/** Another writer got there first. Reload and retry, or answer 409. */
export class Conflict extends Error {
  constructor(readonly fault: Fault, cause?: unknown) {
    super("storage conflict: " + fault, cause === undefined ? undefined : { cause })
    this.name = "Conflict"
  }
}

/** The selected database is missing or cannot answer. Never fall back to another one. */
export class StorageUnavailable extends Error {
  constructor(message = "storage unavailable", cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = "StorageUnavailable"
  }
}
