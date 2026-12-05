import type { Api, Model } from "@mariozechner/pi-ai";

function isOpenAiCompletionsModel(model: Model<Api>): model is Model<"openai-completions"> {
  return model.api === "openai-completions";
}

export function normalizeModelCompat(model: Model<Api>): Model<Api> {
  const baseUrl = model.baseUrl ?? "";
  if (!isOpenAiCompletionsModel(model)) return model;

  const isZai = model.provider === "zai" || baseUrl.includes("api.z.ai");
  const isNvidiaNim =
    model.provider === "nvidia-nim" ||
    model.provider === "nvidia" ||
    baseUrl.includes("integrate.api.nvidia.com");
  if (!isZai && !isNvidiaNim) return model;

  const openaiModel = model as Model<"openai-completions">;
  const compat = openaiModel.compat ?? undefined;

  if (isNvidiaNim) {
    openaiModel.compat = {
      ...compat,
      supportsStore: compat?.supportsStore ?? false,
      supportsDeveloperRole: compat?.supportsDeveloperRole ?? false,
      maxTokensField: compat?.maxTokensField ?? "max_tokens",
    };
    return openaiModel;
  }

  if (compat?.supportsDeveloperRole === false) return model;

  openaiModel.compat = compat
    ? { ...compat, supportsDeveloperRole: false }
    : { supportsDeveloperRole: false };
  return openaiModel;
}
