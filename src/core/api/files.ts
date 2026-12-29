/**
 * The instruction files a component keeps in the internal folder (ADR-009 decision 6): the file store's refusal, and
 * the path of a mail account's instruction file.
 */
export { FileRefusedError, type FileText } from "../../skills/file_store.ts";
export { accountInstructionPath } from "../../skills/internal_folder.ts";
