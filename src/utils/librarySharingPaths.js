const CATALOG_READ = /^\/(?:home|search|source-matches|libraries\/[\w-]+\/(?:items|(?:random|recent)-item)|[\w-]+\/[\w-]+\/(?:options|metadata|source-item))$/;
const CATALOG_ART = /^\/(?:metadata\/poster\/[\w.%~-]+|[\w-]+\/[\w-]+\/(?:image|metadata\/(?:thumbnail|season-poster))|libraries\/[\w-]+\/(?:image|media)-folder-collage)$/;
const LIBRARY_READ = /^\/[\w-]+(?:\/[\w-]+(?:\/(?:seasons|albums)\/[\w-]+)?)?$/;

module.exports = { CATALOG_READ, CATALOG_ART, LIBRARY_READ };
