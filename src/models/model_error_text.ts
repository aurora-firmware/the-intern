/** What The Intern tells a team member to do about a pi agent error (S-002 REQ-024), one text for each kind. */
import type { ModelFailureKind } from "../host/model_failure.ts";

const WHAT_TO_DO: Readonly<Record<ModelFailureKind, string>> = {
    failed:
        "Check the sign-in to the model's provider, the account's usage limit and whether the provider still offers " +
        "the model, or move the conversation to another model. Then check the connection on the Status page.",
    unknown:
        "Choose a model The Intern knows for the conversation, or for the role or the default that names it, in " +
        "place of this one, which it doesn't know. The error then clears by itself.",
};

export const whatToDo = (kind: ModelFailureKind): string => WHAT_TO_DO[kind];
