const crypto = require("crypto");

function metadataNamespace(kind) {
  if (["movie", "show", "episode"].includes(kind)) {
    return {
      adapterKey: "video-primary",
      sourceKind: kind === "movie" ? "movie" : "tv",
      directProvider: "tmdb",
      providers: ["tmdb"]
    };
  }
  if (["artist", "album", "track"].includes(kind)) {
    return {
      adapterKey: "music-deezer",
      sourceKind: kind === "artist" ? "artist" : "album",
      directProvider: "deezer",
      providers: ["deezer", "custom"]
    };
  }
  return null;
}

function metadataIdPrefix(namespace) {
  return `${namespace.adapterKey}\0${namespace.sourceKind}\0`;
}

function canonicalMetadataId(kind, provider, providerId) {
  const namespace = metadataNamespace(kind);
  const id = String(providerId || "").trim();
  if (!namespace || !namespace.providers.includes(provider) || !id) return null;

  // The metadata cacher identifies a provider item by SHA-256 of this same tuple.
  if (/^[0-9a-f]{64}$/i.test(id)) return id.toLowerCase();
  if (provider !== namespace.directProvider || !/^\d+$/.test(id)) return null;
  return crypto.createHash("sha256").update(metadataIdPrefix(namespace) + id).digest("hex");
}

module.exports = { metadataNamespace, metadataIdPrefix, canonicalMetadataId };
