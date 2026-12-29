/**
 * The front desk's mail settings tools (S-001 REQ-022, S-009 REQ-020): it lists and reads mail accounts, creates,
 * changes, tests and removes one, and reads and sets the notice settings, as a team member does with `bob mail`. Each
 * tool acts through its `mail.*` operation of the catalogue, so the desk component doesn't import the mail component.
 *
 * No tool takes a password, a client secret or a password command, and none starts a sign-in: a password command is a
 * command the daemon runs, and the `desk` agent runs no command (CR-013 decision 19). Every parameter object refuses a
 * key it doesn't list, so a call that carries one is an error result, and each tool builds the operation's input from
 * the keys it lists and nothing else. A change leaves the password command an account already has.
 *
 * Only the three reads declare `replay: "safe"`. The operations take no key, so a create, a change, a removal and a
 * set are wrapped in `settingsResultOnce`: a repeated call id acts once. A test changes nothing and is never repeated.
 */
import { type TSchema, Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { settingsResultOnce } from "../host/idempotency.ts";
import { acting, agentCaller, refusable } from "./desk_schedule_tools.ts";
import type { DeskToolsOptions } from "./desk_tools_extension.ts";

const CLOSED = { additionalProperties: false } as const;
const NAME_FIELD = Type.String({ description: "The name of the mail account." });
const SECURITY = (description: string) =>
    Type.Union([Type.Literal("tls"), Type.Literal("starttls"), Type.Literal("none")], { description });
const SENDERS = (description: string) => Type.Array(Type.String(), { description });

const categoryParameters = Type.Object(
    {
        name: Type.String({ description: "The category's name, unique in the account." }),
        description: Type.String({ description: "What mail belongs in the category, for the triage agent." }),
        action: Type.String({
            description:
                "What happens to its mail: discard, record, hand_off or ask_sender for an owned account; discard, " +
                "record or draft for a monitored account.",
        }),
        role: Type.Optional(Type.String({ description: "With hand_off only: the role the job is handed to." })),
        folder: Type.Optional(Type.String({ description: "The mailbox folder its mail is moved to." })),
    },
    CLOSED,
);

// The keys a create needs. A change can't remove them, and can't change the kind.
const neededFields = {
    kind: Type.Union([Type.Literal("owned"), Type.Literal("monitored")], {
        description: "owned: The Intern's own mailbox. monitored: a team member's mailbox it watches.",
    }),
    address: Type.String({ description: "The account's email address." }),
    imap_host: Type.String({ description: "The IMAP server." }),
    auth: Type.String({
        description:
            "How The Intern logs in: password, google, microsoft or microsoft_app. The team member enters the " +
            "password or the client secret, or signs in, on the Mail page or with `bob mail`. An account whose " +
            "password comes from a command is created there too: you can't set a password command.",
    }),
};

// The keys a create may leave out, and a change removes with null.
const optionalFields = {
    imap_port: Type.Integer({ description: "The IMAP port; by default 993, or 143 without tls." }),
    imap_security: SECURITY("The IMAP connection security; tls by default."),
    smtp_host: Type.String({
        description: "The SMTP server, for an owned account only; without it, it sends nothing.",
    }),
    smtp_port: Type.Integer({ description: "The SMTP port; by default 465, or 587 without tls." }),
    smtp_security: SECURITY("The SMTP connection security; tls by default."),
    login: Type.String({ description: "The login name, when it isn't the address." }),
    client_id: Type.String({ description: "The OAuth client ID, with auth google, microsoft or microsoft_app." }),
    tenant: Type.String({ description: "The tenant, with auth microsoft or microsoft_app." }),
    check_interval_seconds: Type.Integer({ description: "How often to look for new mail: 10 to 3600; 60 by default." }),
    triage_role: Type.String({ description: "The role that triages the account's mail; `triage` by default." }),
    allow: SENDERS(
        "For an owned account only: the whole list of addresses and @domain entries The Intern may send to. An " +
            "empty list allows anyone.",
    ),
    triage: Type.Boolean({ description: "For a monitored account only: true switches its triage on." }),
    blocked: SENDERS("The whole list of senders whose mail is skipped: addresses and @domain entries."),
    trusted: SENDERS(
        "The whole list of senders who may ask for work through an owned account. An empty list lets anyone ask.",
    ),
    categories: Type.Array(categoryParameters, {
        description:
            "The whole list of the account's triage categories, in their order. An empty list means no " +
            "categories; without the key the account uses the default set of its kind.",
    }),
};

const INSTRUCTIONS_FIELD = Type.String({
    description: "The account's instructions for the triage agent, as the whole text.",
});

const optional = (fields: Record<string, TSchema>): Record<string, TSchema> =>
    Object.fromEntries(Object.entries(fields).map(([key, schema]) => [key, Type.Optional(schema)]));

const clearable = (fields: Record<string, TSchema & { description?: string }>): Record<string, TSchema> =>
    Object.fromEntries(
        Object.entries(fields).map(([key, schema]) => {
            const description = `${schema.description} Null removes the setting, which returns it to its default.`;
            return [key, Type.Optional(Type.Union([schema, Type.Null()], { description }))];
        }),
    );

const createParameters = Type.Object(
    { name: NAME_FIELD, ...neededFields, ...optional(optionalFields), instructions: Type.Optional(INSTRUCTIONS_FIELD) },
    CLOSED,
);

const { kind: _kind, ...changeableNeededFields } = neededFields;

const changeParameters = Type.Object(
    {
        name: NAME_FIELD,
        ...optional(changeableNeededFields),
        ...clearable(optionalFields),
        instructions: Type.Optional(INSTRUCTIONS_FIELD),
        instructionsVersion: Type.Optional(
            Type.String({
                description:
                    "With instructions: the instructionsVersion read_mail_account returned, when it returned one.",
            }),
        ),
    },
    CLOSED,
);

const nameParameters = Type.Object({ name: NAME_FIELD }, CLOSED);

const noticeParameters = Type.Object(
    {
        to: Type.Optional(Type.String({ description: "The notice address: where The Intern writes about its work." })),
        from: Type.Optional(Type.String({ description: "The name of the owned account that sends the notice mail." })),
    },
    CLOSED,
);

// The operation's input holds the keys the parameters list and nothing else, whatever the call carried.
function inputOf(parameters: { properties: Record<string, unknown> }, args: object): Record<string, unknown> {
    const given = args as Record<string, unknown>;
    return Object.fromEntries(
        Object.keys(parameters.properties).flatMap((key) => (given[key] === undefined ? [] : [[key, given[key]]])),
    );
}

type Spec = { tool: string; operation: string; description: string; parameters: ReturnType<typeof Type.Object> };

const READS: readonly Spec[] = [
    {
        tool: "list_mail_accounts",
        operation: "mail.accounts.list",
        description:
            "List the mail accounts with each one's settings, its status, its last error and the emails it skipped.",
        parameters: Type.Object({}, CLOSED),
    },
    {
        tool: "read_mail_account",
        operation: "mail.accounts.get",
        description:
            "Read a mail account: its settings and status, its categories and whether they are the default set, " +
            "and its instructions with instructionsVersion, the token a change of the instructions needs.",
        parameters: nameParameters,
    },
    {
        tool: "read_mail_notices",
        operation: "mail.notices.get",
        description: "Read the notice settings: the notice address and the account that sends the notice mail.",
        parameters: Type.Object({}, CLOSED),
    },
];

// A create, a change, a removal and a set: each acts once for a call id and returns the first result to a repeat.
const WRITES: readonly Spec[] = [
    {
        tool: "create_mail_account",
        operation: "mail.accounts.create",
        description:
            "Create a mail account for the team member you are answering. It takes no password and no client " +
            "secret: the account connects once the team member has entered the secret, or signed in, on the Mail " +
            "page or with `bob mail`. Repeating the same call returns the first result.",
        parameters: createParameters,
    },
    {
        tool: "change_mail_account",
        operation: "mail.accounts.change",
        description:
            "Change a mail account: name only what changes. Null removes a setting that has a default. A list " +
            "replaces the whole list. To change the instructions, give instructionsVersion as read_mail_account " +
            "returned it. It takes no password and no client secret. Repeating the same call returns the first " +
            "result.",
        parameters: changeParameters,
    },
    {
        tool: "remove_mail_account",
        operation: "mail.accounts.remove",
        description:
            "Remove a mail account. The result names the jobs whose result reply is held because the account is " +
            "gone. The account that sends the notice mail can't be removed. Repeating the same call returns the " +
            "first result.",
        parameters: nameParameters,
    },
    {
        tool: "set_mail_notices",
        operation: "mail.notices.set",
        description:
            "Set the notice settings: give `to` and `from` together. A call with neither clears the notice " +
            "settings. Repeating the same call returns the first result.",
        parameters: noticeParameters,
    },
];

const TEST: Spec = {
    tool: "test_mail_account",
    operation: "mail.accounts.test",
    description:
        "Test a mail account's logins now: the result says whether the IMAP server, and the SMTP server when it " +
        "has one, accepted the login. It changes nothing.",
    parameters: nameParameters,
};

const readTool = (options: DeskToolsOptions, spec: Spec) =>
    defineTool({
        name: spec.tool,
        description: spec.description,
        parameters: spec.parameters,
        replay: "safe",
        execute: (args, api) =>
            refusable(spec.tool, () =>
                options.catalogue().invoke(spec.operation, inputOf(spec.parameters, args), agentCaller(api)),
            ),
    });

const writeTool = (options: DeskToolsOptions, spec: Spec) =>
    defineTool({
        name: spec.tool,
        description: spec.description,
        parameters: spec.parameters,
        execute: (args, api) =>
            acting(options, spec.tool, api, (caller, key) =>
                settingsResultOnce(options.host(), { scope: `desk.${spec.tool}`, key }, () =>
                    options.catalogue().invoke(spec.operation, inputOf(spec.parameters, args), caller),
                ),
            ),
    });

const testTool = (options: DeskToolsOptions) =>
    defineTool({
        name: TEST.tool,
        description: TEST.description,
        parameters: TEST.parameters,
        execute: (args, api) =>
            acting(options, TEST.tool, api, (caller) =>
                options.catalogue().invoke(TEST.operation, inputOf(TEST.parameters, args), caller),
            ),
    });

export function deskMailTools(options: DeskToolsOptions) {
    return [
        ...READS.map((spec) => readTool(options, spec)),
        ...WRITES.map((spec) => writeTool(options, spec)),
        testTool(options),
    ];
}
