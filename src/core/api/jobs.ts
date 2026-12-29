/** The job, conversation and role types a component handles, and the core's refusals it tells apart. */
export { HostInvalidKeyError } from "../../host/idempotency.ts";
export { ConversationClosedError, JobDoneError, JobHeldError } from "../../host/job_section.ts";
export type { SteerInput } from "../../host/steering.ts";
export {
    JobChangeRefusedError,
    type JobReadHook,
    type JobStatusChange,
    type JobStatusChangeWork,
    type JobStatusHook,
    type JobTransaction,
    type LeadMarkChange,
    type LeadMarkHook,
} from "../../jobs/job_hooks.ts";
export type { JobAuthor, JobOriginOnDemand, JobStatus } from "../../jobs/job_model.ts";
export { FIRED_INSTANT_SQL, type Job, type MailHistoryEntry } from "../../jobs/job_store.ts";
export { RoleRefusedError } from "../../roles/role_catalog.ts";
export type { Seat } from "../../roles/role_model.ts";
export { DEFAULT_LEAD_ROLE } from "../../roles/shipped_roles.ts";
export { type CreateJobRequest, type JobView, ScheduledRunBusyError } from "../../service/job_operations.ts";
