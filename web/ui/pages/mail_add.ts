/**
 * The add sequence of the Mail page (S-009 REQ-018), at `#/mail/new`: the kind; the provider and the address, with the
 * server values filled in for a known provider; the sign-in or the password; and the connection test. The values stay
 * in the page until the last step, which calls `mail.accounts.create`, starts the sign-in of an account that has one,
 * and tests the connection. The service owns the rules: its refusal shows at the step that holds the box it names,
 * next to that box. A secret field is emptied right after the call that carries it.
 */
import { type ComponentChildren, h } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { isConnected } from "../components/connection_banner.ts";
import {
    AUTHS,
    actionButton,
    authFields,
    keyOf,
    RefusalAt,
    type Reload,
    SignInOutcome,
    type SignInStart,
    StatusBadge,
    selectBox,
    serverFields,
    TestOutcome,
    type TestResult,
    textBox,
    useCall,
    useForm,
} from "../components/mail_fields.ts";
import { pageClient } from "../feed_connection.ts";
import {
    ADD_STEPS,
    type AddStep,
    addStepOfKey,
    applyProvider,
    clearSecret,
    createInput,
    emptyForm,
    fieldOfKey,
    hasSignIn,
    type MailAccountView,
    type MailForm,
    type MailProvider,
} from "../model/mail.ts";
import { routeHash } from "../model/routes.ts";

/** What each kind of account is for, as the email chapter of the manual says it. */
const KIND_TEXT: Record<string, { title: string; text: string }> = {
    owned: {
        title: "Owned",
        text:
            "The Intern's own mailbox, such as intern@example.com. People write to it to ask for work: every new " +
            "email in its inbox becomes a job, and The Intern may send from it.",
    },
    monitored: {
        title: "Monitored",
        text:
            "A person's mailbox or a shared one. Agents read, sort and draft in it, and its new mail is triaged " +
            "once you switch its triage on. The Intern never sends from it.",
    },
};

const STEP_TITLES: Record<AddStep, string> = {
    kind: "Kind",
    provider: "Provider and address",
    signin: "Sign in",
    test: "Test the connection",
};

const PROVIDER_TITLES: Record<MailProvider, string> = {
    google: "Google",
    microsoft: "Microsoft",
    other: "Another provider",
};

const Steps = ({ current }: { current: AddStep }) =>
    h(
        "ol",
        { class: "mail-steps", "aria-label": "Steps" },
        ...ADD_STEPS.map((step, index) =>
            h(
                "li",
                { class: "mail-step", key: step, "aria-current": step === current ? "step" : undefined },
                `${index + 1} ${STEP_TITLES[step]}`,
            ),
        ),
    );

export const AddAccount = ({ accounts, reload }: { accounts: readonly MailAccountView[]; reload: Reload }) => {
    const connected = useContext(isConnected);
    const { form, setForm, set } = useForm(emptyForm());
    const [step, setStep] = useState<AddStep>("kind");
    const [provider, setProvider] = useState<MailProvider>("other");
    const [created, setCreated] = useState<string | undefined>(undefined);
    const [test, setTest] = useState<TestResult | undefined>(undefined);
    const [signIn, setSignIn] = useState<SignInStart | undefined>(undefined);
    const { isCalling, failure, call, clear } = useCall();
    const container = useRef<HTMLElement>(null);
    const shownStep = useRef(step);
    const account = created === undefined ? undefined : accounts.find((candidate) => candidate.name === created);

    // A new step takes the focus to its first control, so the keyboard goes on where the sequence does.
    useEffect(() => {
        if (shownStep.current === step) return;
        shownStep.current = step;
        container.current?.querySelector<HTMLElement>(".mail-add-step :is(input, select, textarea, button)")?.focus();
    }, [step]);

    const go = (next: AddStep) => {
        clear();
        setStep(next);
    };
    const pickKind = (kind: string) => {
        setForm((held) => applyProvider({ ...held, kind }, provider, provider));
        go("provider");
    };
    const pickProvider = (next: MailProvider) => {
        setForm((held) => applyProvider(held, provider, next));
        setProvider(next);
    };
    const runTest = (name: string) =>
        call(async () => setTest((await pageClient().invoke("mail.accounts.test", { name })) as TestResult));
    const isSignedIn = signIn !== undefined && account?.status === "ready";
    // Once the account is ready, the sign-in's instructions are done with and the connection is tested.
    useEffect(() => {
        if (!isSignedIn || created === undefined) return;
        setSignIn(undefined);
        void runTest(created);
    }, [isSignedIn]);
    const create = async () => {
        const name = form.name.trim();
        const isCreated = await call(async () => {
            try {
                await pageClient().invoke("mail.accounts.create", createInput(form));
            } finally {
                setForm(clearSecret);
            }
            setCreated(name);
            await reload();
        });
        if (!isCreated) return;
        if (hasSignIn(form.auth)) {
            await call(async () =>
                setSignIn((await pageClient().invoke("mail.accounts.signin", { name })) as SignInStart),
            );
        } else {
            await runTest(name);
        }
    };
    // A refused create shows at the step that holds the box the refusal names.
    const refusedStep = failure !== undefined && created === undefined ? addStepOfKey(keyOf(failure)) : undefined;
    useEffect(() => {
        if (refusedStep !== undefined) setStep(refusedStep);
    }, [refusedStep]);

    const refusedField = fieldOfKey(keyOf(failure));
    const refusalOf = (name: keyof MailForm) => h(RefusalAt, { failure, isHere: refusedField === name });
    const isDisabled = !connected || isCalling;
    const back = (to: AddStep) => actionButton("Back", "button-secondary mail-add-back", isCalling, () => go(to));
    const next = (to: AddStep) => actionButton("Next", "mail-add-next", false, () => go(to));
    const cancel = h("a", { class: "mail-add-cancel", href: routeHash({ page: "mail" }) }, "Cancel");
    const body: Record<AddStep, () => ComponentChildren> = {
        kind: () => [
            h(
                "div",
                { class: "mail-kind-choices" },
                ...Object.entries(KIND_TEXT).map(([kind, { title, text }]) =>
                    h(
                        "button",
                        {
                            type: "button",
                            class: "card mail-kind-choice",
                            key: kind,
                            "data-kind": kind,
                            "aria-pressed": form.kind === kind ? "true" : "false",
                            onClick: () => pickKind(kind),
                        },
                        h("strong", null, title),
                        h("span", { class: "mail-kind-help" }, text),
                    ),
                ),
            ),
            h(RefusalAt, { failure, isHere: true }),
            h(
                "p",
                { class: "secondary" },
                "The new account starts with the default triage categories. Change them on its Triage tab.",
            ),
            h("div", { class: "actions" }, cancel),
        ],
        provider: () => [
            h(
                "fieldset",
                { class: "mail-providers" },
                h("legend", null, "Provider"),
                ...(Object.keys(PROVIDER_TITLES) as MailProvider[]).map((each) =>
                    h(
                        "label",
                        { class: "mail-provider", key: each },
                        h("input", {
                            type: "radio",
                            name: "provider",
                            value: each,
                            checked: provider === each,
                            onChange: () => pickProvider(each),
                        }),
                        PROVIDER_TITLES[each],
                    ),
                ),
            ),
            textBox("Name of the account", "name", form.name, set("name"), "text", refusalOf("name")),
            textBox("Address", "address", form.address, set("address"), "text", refusalOf("address")),
            ...serverFields(form, set, refusalOf),
            h("div", { class: "actions" }, back("kind"), next("signin"), cancel),
        ],
        signin: () => [
            selectBox("Sign-in", "auth", form.auth, AUTHS, set("auth"), null, refusalOf("auth")),
            ...authFields(form, set, refusalOf),
            h("div", { class: "actions" }, back("provider"), next("test"), cancel),
        ],
        test: () =>
            created === undefined
                ? [
                      h(
                          "p",
                          { class: "mail-add-summary" },
                          "Add ",
                          h("span", { "data-verbatim": "" }, form.name.trim()),
                          hasSignIn(form.auth)
                              ? " and start its sign-in. The connection is tested once you have signed in."
                              : " and test its connection.",
                      ),
                      h(RefusalAt, { failure, isHere: true }),
                      h(
                          "div",
                          { class: "actions" },
                          back("signin"),
                          actionButton("Add the account", "mail-create-submit", isDisabled, () => void create()),
                          cancel,
                      ),
                  ]
                : [
                      h(
                          "p",
                          { class: "mail-created", role: "status" },
                          h("span", { "data-verbatim": "" }, created),
                          " is added. ",
                          account === undefined ? null : h(StatusBadge, { account }),
                      ),
                      signIn === undefined ? null : h(SignInOutcome, { start: signIn }),
                      test === undefined ? null : h(TestOutcome, { result: test }),
                      h(RefusalAt, { failure, isHere: true }),
                      h(
                          "div",
                          { class: "actions" },
                          actionButton("Test the connection", "button-secondary mail-test", isDisabled, () =>
                              runTest(created),
                          ),
                          h(
                              "a",
                              {
                                  class: "mail-open-account",
                                  href: routeHash({ page: "mail_account", name: created, tab: "triage" }),
                              },
                              "Open the account",
                          ),
                          h("a", { class: "mail-add-done", href: routeHash({ page: "mail" }) }, "All accounts"),
                      ),
                  ],
    };
    return h(
        "section",
        { class: "card mail-create", "aria-labelledby": "mail-create-heading", ref: container },
        h("h3", { id: "mail-create-heading" }, "Add an account"),
        h(Steps, { current: step }),
        h("div", { class: "mail-add-step", "data-step": step }, body[step]()),
    );
};
