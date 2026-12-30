/** Built-in daemon limits. No configuration file, flag or environment variable changes them. */

export const WORKER_THREAD_COUNT = 32;

export const INVOCATION_DEPTH_CAP = 10;

/** Upper bound on shutdown and on the handling of a storage failure (S-002 REQ-005). */
export const STOP_BOUND_MS = 10_000;

/** How often the daemon reads the pi agent folder again (S-001 REQ-027, ADR-014 decision 6). */
export const PI_AGENT_READ_PERIOD_MS = 10_000;

/** How long the mail clients wait for a connection, a greeting or an answer on a quiet socket. */
export const MAIL_CONNECTION_TIMEOUT_MS = 30_000;

/** How long a sign-in to a model provider waits with no step and no answer before it ends cancelled (S-002 REQ-023). */
export const SIGN_IN_IDLE_MS = 600_000;

/** How long the check of the connection waits for a model's answer (S-002 REQ-024, ADR-019 decision 6). */
export const MODEL_CHECK_TIMEOUT_MS = 60_000;

/** Longest a submission wait operation blocks: 5 minutes. */
export const MAX_SUBMISSION_WAIT_MS = 300_000;

/**
 * The durations the daemon is started with. `bob serve` always starts it with `DEFAULT_TIMINGS`; only a test starts it
 * with shorter ones, so that it waits for an outcome instead of a length of time (S-001 AC-027.8, S-002 AC-005.3,
 * S-009 AC-005.1, S-002 AC-024.5).
 */
export type Timings = {
    /** The reading period of the pi agent folder. */
    readonly piAgentReadPeriodMs: number;
    /** The stop bound, of the daemon and of the mail senders it waits for. */
    readonly stopBoundMs: number;
    /** The mail clients' connection timeout. */
    readonly mailConnectionTimeoutMs: number;
    /** The idle limit of a sign-in session. */
    readonly signInIdleMs: number;
    /** The bound of a request of `models.check`. */
    readonly modelCheckTimeoutMs: number;
};

export const DEFAULT_TIMINGS: Timings = {
    piAgentReadPeriodMs: PI_AGENT_READ_PERIOD_MS,
    stopBoundMs: STOP_BOUND_MS,
    mailConnectionTimeoutMs: MAIL_CONNECTION_TIMEOUT_MS,
    signInIdleMs: SIGN_IN_IDLE_MS,
    modelCheckTimeoutMs: MODEL_CHECK_TIMEOUT_MS,
};
