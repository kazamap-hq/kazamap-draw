/** What is returned with a reason, instead of throwing, for input that is not accepted or an operation that cannot be done (never fail silently) */
export type Result<T, Reason extends string = string> = { ok: true; value: T } | { ok: false; reason: Reason; detail?: unknown };
