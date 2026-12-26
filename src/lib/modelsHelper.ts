export interface MappedModelOption {
  name: string;
  desc: string;
  api_key: string;
  provider: "kilo";
  isFree?: boolean;
  requiresUpgrade?: boolean;
  isFavourite: boolean;
}

export const mapModelsList = (apiModels: any[], favs: string[] = []): MappedModelOption[] => {
  const favSet = new Set(favs || []);

  return (apiModels || []).map((m: any) => {
    if (typeof m === "string") {
      const isFree = m.endsWith(":free") || m.endsWith("-free") || m === "kilo-auto/free";
      return {
        name: m,
        desc: isFree ? "Free Model" : "Kilo Code model",
        api_key: m,
        provider: "kilo",
        isFree,
        requiresUpgrade: !isFree,
        isFavourite: favSet.has(m),
      };
    }

    const apiKey = m.api_key || m.id || m.name;
    const name = m.name || apiKey;
    const isFree =
      typeof m.isFree === "boolean"
        ? m.isFree
        : Boolean(apiKey.endsWith(":free") || apiKey.endsWith("-free") || apiKey === "kilo-auto/free");

    return {
      name,
      desc: m.desc || m.description || (isFree ? "Free Model" : "Paid Model"),
      api_key: apiKey,
      provider: "kilo",
      isFree,
      requiresUpgrade: typeof m.requiresUpgrade === "boolean" ? m.requiresUpgrade : !isFree,
      isFavourite: favSet.has(apiKey) || favSet.has(name),
    };
  });
};
