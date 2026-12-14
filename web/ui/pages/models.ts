/**
 * The Models page (S-006 REQ-028): the pi agent folder in use, the providers with Sign out, and the default model with
 * Change. For an external folder it shows the folder, says it is managed with pi and links to pi's documentation, with
 * no action. The page reads `models.providers.list` and `models.list` on opening, after its own sign-out or change of
 * the default, on each new instance snapshot and every 10 seconds, so a change made elsewhere shows with no reload.
 * The Status page reads on opening, so it shows the change too.
 */
import { type ComponentChild, h } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { RefusalMessage } from "../components/refusal.ts";
import { type SignInMethodChoice, SignInPanel } from "../components/signin_panel.ts";
import { type FeedConnection, pageClient } from "../feed_connection.ts";
import { providerOf } from "../model/provider_logos.ts";

/** pi's documentation, where an external folder's sign-in is managed. */
const PI_DOCUMENTATION_URL = "https://docs.pi.dev";
const PERIODIC_READ_MS = 10_000;

type ProviderView = { id: string; name: string; signedIn: boolean; methods: SignInMethodChoice[] };
type DefaultModel = { model: string; thinkingLevel: string };
type ProvidersView = {
    folder: { path: string; own: boolean };
    defaultModel: DefaultModel | null;
    providers: ProviderView[];
};
type ModelSummary = { model: string; thinkingLevels: string[] };
type Loaded = { providers: ProvidersView; models: ModelSummary[] };

const readAll = async (): Promise<Loaded> => {
    const client = pageClient();
    const [providers, models] = await Promise.all([
        client.invoke("models.providers.list", {}) as Promise<ProvidersView>,
        client.invoke("models.list", {}) as Promise<ModelSummary[]>,
    ]);
    return { providers, models };
};

const Folder = ({ folder }: { folder: ProvidersView["folder"] }) =>
    h(
        "section",
        { class: "card models-folder" },
        h("h3", null, "pi agent folder"),
        h("p", { "data-field": "folder", "data-verbatim": "" }, folder.path),
        folder.own
            ? h("p", { class: "caption", "data-field": "folder-kind" }, "The Intern's own folder.")
            : h(
                  "p",
                  { "data-field": "folder-kind" },
                  "This folder is managed with pi. See ",
                  h("a", { href: PI_DOCUMENTATION_URL, "data-field": "pi-docs" }, "pi's documentation"),
                  " to sign in, sign out or choose the default model.",
              ),
    );

const Providers = ({
    view,
    isBusy,
    onSignOut,
    onSignInEnded,
}: {
    view: ProvidersView;
    isBusy: boolean;
    onSignOut: (provider: string) => void;
    onSignInEnded: () => void;
}) => {
    const [signingIn, setSigningIn] = useState<string | undefined>();
    return h(
        "section",
        { class: "models-providers" },
        h("header", { class: "status-section-heading" }, h("h3", null, "Providers")),
        h(
            "ul",
            { class: "card" },
            view.providers.map(({ id, name, signedIn, methods }) =>
                h(
                    "li",
                    { key: id, "data-provider": id, "data-signed-in": String(signedIn) },
                    h("strong", null, name),
                    " ",
                    h("span", { class: "caption" }, signedIn ? "Signed in" : "Not signed in"),
                    signedIn && view.folder.own
                        ? h(
                              "button",
                              {
                                  type: "button",
                                  class: "button button-secondary models-signout",
                                  disabled: isBusy,
                                  "aria-label": `Sign out of ${name}`,
                                  onClick: () => onSignOut(id),
                              },
                              "Sign out",
                          )
                        : null,
                    view.folder.own && methods.length > 0 && signingIn !== id
                        ? h(
                              "button",
                              {
                                  type: "button",
                                  class: "button button-outline models-signin",
                                  "aria-label": `Sign in to ${name}`,
                                  onClick: () => setSigningIn(id),
                              },
                              "Sign in",
                          )
                        : null,
                    signingIn === id
                        ? h(SignInPanel, {
                              provider: id,
                              name,
                              methods,
                              onEnded: onSignInEnded,
                              onClose: () => setSigningIn(undefined),
                          })
                        : null,
                ),
            ),
        ),
    );
};

const choiceOf = (models: ModelSummary[], model: string, thinkingLevel: string): DefaultModel => {
    const summary = models.find((each) => each.model === model) ?? models[0];
    return {
        model: summary?.model ?? model,
        thinkingLevel: summary?.thinkingLevels.includes(thinkingLevel)
            ? thinkingLevel
            : (summary?.thinkingLevels[0] ?? thinkingLevel),
    };
};

const select = (label: string, name: string, value: string, options: string[], onChange: (value: string) => void) =>
    h(
        "label",
        null,
        label,
        " ",
        h(
            "select",
            { name, value, onChange: (event: Event) => onChange((event.target as HTMLSelectElement).value) },
            options.map((each) => h("option", { key: each, value: each }, each)),
        ),
    );

const ChangeForm = ({
    models,
    current,
    isBusy,
    onSave,
    onCancel,
}: {
    models: ModelSummary[];
    current: DefaultModel | null;
    isBusy: boolean;
    onSave: (choice: DefaultModel) => void;
    onCancel: () => void;
}) => {
    const [choice, setChoice] = useState(() => choiceOf(models, current?.model ?? "", current?.thinkingLevel ?? ""));
    const levels = models.find((each) => each.model === choice.model)?.thinkingLevels ?? [];
    return h(
        "form",
        {
            class: "models-change-form",
            onSubmit: (event: Event) => {
                event.preventDefault();
                onSave(choice);
            },
        },
        select(
            "Model",
            "model",
            choice.model,
            models.map((each) => each.model),
            (model) => setChoice(choiceOf(models, model, choice.thinkingLevel)),
        ),
        select("Thinking level", "thinkingLevel", choice.thinkingLevel, levels, (thinkingLevel) =>
            setChoice({ ...choice, thinkingLevel }),
        ),
        h("button", { type: "submit", class: "button", disabled: isBusy }, "Save"),
        h("button", { type: "button", class: "button button-secondary", onClick: onCancel }, "Cancel"),
    );
};

const DefaultModelSection = ({
    view,
    models,
    isBusy,
    onSave,
}: {
    view: ProvidersView;
    models: ModelSummary[];
    isBusy: boolean;
    onSave: (choice: DefaultModel) => Promise<boolean>;
}) => {
    const [isChanging, setIsChanging] = useState(false);
    const signedIn = new Set(view.providers.filter((each) => each.signedIn).map((each) => each.id));
    const offered = models.filter((each) => signedIn.has(providerOf(each.model)));
    const current = view.defaultModel;
    const body: ComponentChild[] = [
        h(
            "p",
            { "data-field": "default-model" },
            current === null ? "None" : h("code", null, current.model),
            current === null ? null : h("span", { class: "caption" }, ` thinking ${current.thinkingLevel}`),
        ),
    ];
    if (view.folder.own && !isChanging && offered.length > 0)
        body.push(
            h(
                "button",
                { type: "button", class: "button button-outline models-change", onClick: () => setIsChanging(true) },
                "Change",
            ),
        );
    if (isChanging)
        body.push(
            h(ChangeForm, {
                models: offered,
                current,
                isBusy,
                onSave: async (choice) => {
                    if (await onSave(choice)) setIsChanging(false);
                },
                onCancel: () => setIsChanging(false),
            }),
        );
    return h(
        "section",
        { class: "models-default" },
        h("header", { class: "status-section-heading" }, h("h3", null, "Default model")),
        h("div", { class: "card" }, body),
    );
};

/** The folder, the providers and the default model, kept current. */
export const ModelsPage = ({ feed }: { feed: FeedConnection | null | undefined }) => {
    const [loaded, setLoaded] = useState<Loaded | undefined>();
    const [failure, setFailure] = useState<{ error: unknown } | undefined>();
    const [isBusy, setIsBusy] = useState(false);
    const reload = useRef<() => Promise<void>>(async () => undefined);

    useEffect(() => {
        // `undefined` means the tab is still connecting: the first read waits for the feed.
        if (feed === undefined) return;
        let isClosed = false;
        // Reads overlap and finish in any order: only the one that started last may show what it read.
        let latestRead = 0;
        const load = async () => {
            const thisRead = ++latestRead;
            try {
                const value = await readAll();
                if (isClosed || thisRead !== latestRead) return;
                setLoaded(value);
                setFailure(undefined);
            } catch (error) {
                if (!isClosed && thisRead === latestRead) setFailure({ error });
            }
        };
        reload.current = load;
        feed?.onInstanceSnapshot(() => void load());
        void load();
        const periodicRead = setInterval(() => void load(), PERIODIC_READ_MS);
        return () => {
            isClosed = true;
            clearInterval(periodicRead);
        };
    }, [feed]);

    /** Runs an action, shows its refusal, and reads again so the page shows the change. Answers whether it succeeded. */
    const act = async (call: () => Promise<unknown>): Promise<boolean> => {
        setIsBusy(true);
        try {
            await call();
            await reload.current();
            return true;
        } catch (error) {
            setFailure({ error });
            return false;
        } finally {
            setIsBusy(false);
        }
    };

    return h(
        "div",
        { class: "models" },
        h(
            "p",
            { class: "page-intro" },
            "Which pi agent folder The Intern uses, the model providers and the default model.",
        ),
        failure === undefined ? null : h(RefusalMessage, { error: failure.error }),
        loaded === undefined
            ? failure === undefined
                ? h("p", { role: "status" }, "Reading…")
                : null
            : [
                  h(Folder, { key: "folder", folder: loaded.providers.folder }),
                  h(Providers, {
                      key: "providers",
                      view: loaded.providers,
                      isBusy,
                      onSignOut: (provider) => void act(() => pageClient().invoke("models.signout", { provider })),
                      onSignInEnded: () => void reload.current(),
                  }),
                  h(DefaultModelSection, {
                      key: "default",
                      view: loaded.providers,
                      models: loaded.models,
                      isBusy,
                      onSave: (choice) => act(() => pageClient().invoke("models.default.set", choice)),
                  }),
              ],
    );
};
