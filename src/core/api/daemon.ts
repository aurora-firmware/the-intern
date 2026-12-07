/** What a component reads of the daemon itself: its logger, its directories, its durations and their defaults. */
export { MAIL_CONNECTION_TIMEOUT_MS, STOP_BOUND_MS, type Timings } from "../../daemon/constants.ts";
export type { Logger } from "../../daemon/logger.ts";
export type { InstanceDirs } from "../../daemon/state_layout.ts";
