/**
 * The Models page (S-006 REQ-028): the default model with Change and the pi agent folder in use, then the signed-in
 * providers with Sign out and Replace, then the others with Sign in and a search. For an external folder it says the
 * folder is managed with pi and links to pi's documentation, with no action. The page reads `models.providers.list` and `models.list` on opening, after its own sign-out or change of
 * the default, on each new instance snapshot and every 10 seconds, so a change made elsewhere shows with no reload.
 * The Status page reads on opening, so it shows the change too.
 */
import { Fragment, h } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { byProvider, type ModelSummary, ProviderLogo, ProviderModels } from "../components/provider_models.ts";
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
type Loaded = { providers: ProvidersView; models: ModelSummary[] };

const readAll = async (): Promise<Loaded> => {
    const client = pageClient();
    const [providers, models] = await Promise.all([
        client.invoke("models.providers.list", {}) as Promise<ProvidersView>,
        client.invoke("models.list", {}) as Promise<ModelSummary[]>,
    ]);
    return { providers, models };
};

/** The folder, folded away when it is the own one; an external one stays in view with how to manage it. */
const Folder = ({ folder }: { folder: ProvidersView["folder"] }) =>
    folder.own
        ? h(
              "details",
              { class: "status-details models-folder" },
              h("summary", null, "pi agent folder"),
              h("p", { "data-field": "folder", "data-verbatim": "" }, folder.path),
              h("p", { class: "caption", "data-field": "folder-kind" }, "The Intern's own folder."),
          )
        : h(
              "div",
              { class: "models-folder" },
              h("h4", null, "pi agent folder"),
              h("p", { "data-field": "folder", "data-verbatim": "" }, folder.path),
              h(
                  "p",
                  { "data-field": "folder-kind" },
                  "This folder is managed with pi. See ",
                  h("a", { href: PI_DOCUMENTATION_URL, "data-field": "pi-docs" }, "pi's documentation"),
                  " to sign in, sign out or choose the default model.",
              ),
          );

/**
 * A provider's Sign out and Replace, or its Sign in; nothing on an external folder, which is managed with pi. None shows
 * while the provider's sign-in panel is open: a sign-out waits for a running sign-in of the same provider to end.
 */
const ProviderActions = ({
    provider: { name, signedIn, methods },
    isOwnFolder,
    isBusy,
    isSigningIn,
    onSignOut,
    onSignIn,
}: {
    provider: ProviderView;
    isOwnFolder: boolean;
    isBusy: boolean;
    isSigningIn: boolean;
    onSignOut: () => void;
    onSignIn: () => void;
}) =>
    isOwnFolder
        ? h(
              "div",
              { class: "models-provider-actions" },
              signedIn && !isSigningIn
                  ? h(
                        "button",
                        {
                            type: "button",
                            class: "button button-secondary models-signout",
                            disabled: isBusy,
                            "aria-label": `Sign out of ${name}`,
                            onClick: onSignOut,
                        },
                        "Sign out",
                    )
                  : null,
              methods.length > 0 && !isSigningIn
                  ? h(
                        "button",
                        {
                            type: "button",
                            class: "button button-outline models-signin",
                            "aria-label": signedIn ? `Replace the sign-in to ${name}` : `Sign in to ${name}`,
                            onClick: onSignIn,
                        },
                        signedIn ? "Replace" : "Sign in",
                    )
                  : null,
          )
        : null;

/** The models to show for a provider under the search `words`: all when its name matches, else the matching ones. */
const modelsFound = ({ id, name }: ProviderView, models: ModelSummary[], words: string): ModelSummary[] | undefined => {
    const matches = (text: string) => text.toLowerCase().includes(words);
    if (matches(name) || matches(id)) return models;
    const found = models.filter(({ model }) => matches(model));
    return found.length === 0 ? undefined : found;
};

const Providers = ({
    view,
    models,
    isBusy,
    onSignOut,
    onSignInEnded,
}: {
    view: ProvidersView;
    models: ModelSummary[];
    isBusy: boolean;
    onSignOut: (provider: string) => void;
    onSignInEnded: () => void;
}) => {
    // A row with an open panel stays in the list it was opened in: moving it would remount the panel, which cancels a
    // sign-in still running after its credential was saved.
    const [signingIn, setSigningIn] = useState<{ id: string; wasSignedIn: boolean } | undefined>();
    const [search, setSearch] = useState("");
    const words = search.trim().toLowerCase();
    const modelsOf = byProvider(models);
    const isListedSignedIn = ({ id, signedIn }: ProviderView) =>
        signingIn?.id === id ? signingIn.wasSignedIn : signedIn;

    const row = (provider: ProviderView, shown: ModelSummary[]) => {
        const { id, name, signedIn, methods } = provider;
        const isSigningIn = signingIn?.id === id;
        return h(
            "li",
            { key: id, class: "models-provider", "data-provider-row": id, "data-signed-in": String(signedIn) },
            h(ProviderModels, {
                provider: id,
                name,
                models: shown,
                defaultModel: view.defaultModel?.model ?? null,
            }),
            h(ProviderActions, {
                provider,
                isOwnFolder: view.folder.own,
                isBusy,
                isSigningIn,
                onSignOut: () => onSignOut(id),
                onSignIn: () => setSigningIn({ id, wasSignedIn: signedIn }),
            }),
            isSigningIn
                ? h(SignInPanel, {
                      provider: id,
                      name,
                      methods,
                      onEnded: onSignInEnded,
                      onClose: () => setSigningIn(undefined),
                  })
                : null,
        );
    };

    const signedInRows = view.providers
        .filter(isListedSignedIn)
        .map((provider) => row(provider, modelsOf.get(provider.id) ?? []));
    const otherRows = view.providers
        .filter((provider) => !isListedSignedIn(provider))
        .flatMap((provider) => {
            const own = modelsOf.get(provider.id) ?? [];
            // The search never takes away a row whose panel is open.
            const shown = modelsFound(provider, own, words) ?? (signingIn?.id === provider.id ? own : undefined);
            return shown === undefined ? [] : [row(provider, shown)];
        });
    const heading = (title: string, count: number) =>
        h("h3", null, title, " ", h("span", { class: "models-count caption" }, String(count)));

    return h(
        Fragment,
        null,
        h(
            "section",
            { class: "models-providers", "data-providers": "signed-in" },
            h("header", { class: "status-section-heading" }, heading("Signed in", signedInRows.length)),
            signedInRows.length === 0
                ? h("p", { class: "card models-none" }, "No provider is signed in.")
                : h("ul", null, signedInRows),
        ),
        h(
            "section",
            { class: "models-providers", "data-providers": "other" },
            h(
                "header",
                { class: "status-section-heading" },
                heading("Other providers", otherRows.length),
                h("input", {
                    type: "search",
                    class: "models-search",
                    "aria-label": "Find a provider or model",
                    placeholder: "Find a provider or model",
                    value: search,
                    onInput: (event: Event) => setSearch((event.target as HTMLInputElement).value),
                }),
            ),
            otherRows.length === 0
                ? h("p", { class: "card models-none", role: "status" }, "No other provider or model matches.")
                : h("ul", null, otherRows),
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
    return h(
        "section",
        { class: "models-default" },
        h("header", { class: "status-section-heading" }, h("h3", null, "Default model")),
        h(
            "div",
            { class: "card" },
            h(
                "div",
                { class: "models-default-row" },
                current === null ? null : h(ProviderLogo, { provider: providerOf(current.model) }),
                h(
                    "p",
                    { "data-field": "default-model" },
                    current === null ? "None" : h("code", null, current.model),
                    current === null ? null : h("span", { class: "caption" }, ` thinking ${current.thinkingLevel}`),
                ),
                view.folder.own && !isChanging && offered.length > 0
                    ? h(
                          "button",
                          { type: "button", class: "button models-change", onClick: () => setIsChanging(true) },
                          "Change",
                      )
                    : null,
            ),
            isChanging
                ? h(ChangeForm, {
                      models: offered,
                      current,
                      isBusy,
                      onSave: async (choice) => {
                          if (await onSave(choice)) setIsChanging(false);
                      },
                      onCancel: () => setIsChanging(false),
                  })
                : null,
            h(Folder, { folder: view.folder }),
        ),
    );
};

/** The default model, the folder and the providers, kept current. */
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
        h("p", { class: "page-intro" }, "The model The Intern works with, and the providers it can sign in to."),
        failure === undefined ? null : h(RefusalMessage, { error: failure.error }),
        loaded === undefined
            ? failure === undefined
                ? h("p", { role: "status" }, "Reading…")
                : null
            : [
                  h(DefaultModelSection, {
                      key: "default",
                      view: loaded.providers,
                      models: loaded.models,
                      isBusy,
                      onSave: (choice) => act(() => pageClient().invoke("models.default.set", choice)),
                  }),
                  h(Providers, {
                      key: "providers",
                      view: loaded.providers,
                      models: loaded.models,
                      isBusy,
                      onSignOut: (provider) => void act(() => pageClient().invoke("models.signout", { provider })),
                      onSignInEnded: () => void reload.current(),
                  }),
              ],
    );
};
