/**
 * A model provider as a folded row that opens to its models: its logo, its name, how many models it has and the
 * default marks. The Status page (S-006 REQ-011) and the Models page (REQ-028) both list providers with it.
 */
import { h } from "preact";
import { providerLogo, providerOf } from "../model/provider_logos.ts";

export type ModelSummary = { model: string; thinkingLevels: string[] };

/** The models grouped by provider, in the order each provider first appears in `models.list`. */
export const byProvider = (models: ModelSummary[]): Map<string, ModelSummary[]> => {
    const groups = new Map<string, ModelSummary[]>();
    for (const summary of models) {
        const provider = providerOf(summary.model);
        groups.set(provider, [...(groups.get(provider) ?? []), summary]);
    }
    return groups;
};

const DefaultMark = ({ of }: { of: string }) =>
    h("span", { class: "status-default-mark", "data-default": of }, "default");

/** A provider's logo, or, with none in the map, its initial in a circle of the same size; no file is requested then. */
export const ProviderLogo = ({ provider }: { provider: string }) => {
    const logo = providerLogo(provider);
    return logo === undefined
        ? h(
              "span",
              { class: "status-provider-logo status-provider-initial", "aria-hidden": "true" },
              provider.charAt(0).toUpperCase(),
          )
        : h("img", { class: "status-provider-logo", src: logo, alt: "" });
};

/** `name` is the row's text, the provider's id when left out. */
export const ProviderModels = ({
    provider,
    name = provider,
    models,
    defaultModel,
}: {
    provider: string;
    name?: string;
    models: ModelSummary[];
    defaultModel: string | null;
}) =>
    h(
        "details",
        { class: "status-provider", "data-provider": provider },
        h(
            "summary",
            null,
            h(ProviderLogo, { provider }),
            h("span", { class: "status-provider-name" }, name),
            h("span", { class: "status-provider-count" }, String(models.length)),
            defaultModel !== null && providerOf(defaultModel) === provider ? h(DefaultMark, { of: provider }) : null,
        ),
        models.length === 0
            ? h("p", { class: "status-provider-empty" }, "pi lists no models for this provider.")
            : h(
                  "ul",
                  null,
                  models.map(({ model, thinkingLevels }) =>
                      h(
                          "li",
                          { class: "status-model", "data-model": model, key: model },
                          h("code", null, model),
                          " ",
                          h("span", { class: "status-model-levels" }, thinkingLevels.join(", ")),
                          model === defaultModel ? h(DefaultMark, { of: model }) : null,
                      ),
                  ),
              ),
    );
