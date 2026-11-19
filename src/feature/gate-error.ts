export type GateErrorCode = "unlisted_stage" | "invalid_audit" | "missing_status" | "missing_author_run" |
  "store_busy" | "verdict_not_eligible" | "stale_hash" | "gate_evidence" | "pre_opt_in_classification";

export type GateErrorFields = {
  path?: string;
  current_revision_hash?: string;
  verdict_revision_hash?: string;
};

export class GateError extends Error {
  readonly code: GateErrorCode;
  readonly path?: string;
  readonly current_revision_hash?: string;
  readonly verdict_revision_hash?: string;

  constructor(code: GateErrorCode, message: string, fields: GateErrorFields = {}) {
    super(message);
    this.name = "GateError";
    this.code = code;
    this.path = fields.path;
    this.current_revision_hash = fields.current_revision_hash;
    this.verdict_revision_hash = fields.verdict_revision_hash;
  }
}

export function serializeGateError(error: GateError): { error: {
  code: GateErrorCode; message: string; path?: string;
  current_revision_hash?: string; verdict_revision_hash?: string;
} } {
  return { error: {
    code: error.code, message: error.message,
    ...(error.path === undefined ? {} : { path: error.path }),
    ...(error.current_revision_hash === undefined ? {} : { current_revision_hash: error.current_revision_hash }),
    ...(error.verdict_revision_hash === undefined ? {} : { verdict_revision_hash: error.verdict_revision_hash }),
  } };
}
