/** What The Intern tells a team member to do about a pi agent error (S-002 REQ-024), one text for each kind. */
import type { ModelFailureKind } from "../host/model_failure.ts";

const WHAT_TO_DO: Readonly<Record<ModelFailureKind, string>> = {
    failed:
        "Check the sign-in to the model's provider, the account's usage limit and whether the provider still offers " +
        "the model, or move the conversation to another model.",
    unknown:
        "The Intern doesn't know this model. Choose a model it knows for the conversation, or for the role or the " +
        "default that names it.",
};

export const whatToDo = (kind: ModelFailureKind): string => WHAT_TO_DO[kind];
