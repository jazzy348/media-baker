const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
const { CATALOG_READ, CATALOG_ART, LIBRARY_READ } = require("../utils/librarySharingPaths");
const { STREAM_PATH } = require("./librarySharingService");
const { httpError, isClientAbort } = require("../utils/httpErrors");

const SHARED_KEY = /^shared~[a-f0-9]{25}$/;
const ART_FIELDS = new Set(["posterUrl", "thumbnailUrl", "seasonPosterUrl", "artworkUrl", "collageUrl"]);
const SAFE_IMAGE = /^image\/(?:webp|jpeg|png|gif|avif|bmp|x-icon|tiff)$/i;
const QUERY_FIELDS = ["mode", "offset", "limit", "seed", "sort", "folder", "images", "items", "exclude", "after", "q", "identity"];

function sharingMiddleware(sharing, progress, surface) {
  return async (req, res, next) => {
    const [, first, second] = req.path.split("/");
    const key = surface === "catalog" && first === "libraries" ? second : first;
    if (!SHARED_KEY.test(key || "")) return next();
    req.sharedLibraryRequest = true;
    try {
      const { share, library } = await findSharedLibrary(sharing, req, key);
      const suffix = req.path.replace(key, library.remoteKey);
      if (surface === "catalog" && req.method === "GET" && second === "artwork") {
        if (req.path !== `/${key}/artwork`) throw httpError(404, "Artwork not found");
        return await sendArtwork(sharing, req, res, share, library, req.query.asset);
      }
      if (surface === "catalog" && req.method === "POST" && /^\/[\w-]+\/[\w-]+\/copy-token$/.test(suffix)) {
        if (!req.user || (!req.user.permissions.isAdmin && !req.user.permissions.canCopyStreamUrls)) {
          throw httpError(403, "Copy stream URL access required");
        }
        const options = await readShared(sharing, req, { share, library }, surface, suffix.replace(/copy-token$/, "options"), null);
        return res.json({ playbackToken: options.webPlaybackToken, playbackBaseUrl: options.playbackBaseUrl });
      }
      if (req.method !== "GET") throw httpError(403, "Shared libraries are read-only");
      if (surface === "catalog" && CATALOG_ART.test(suffix)) {
        const asset = `/api/catalog${suffix}?${forwardQuery(req.query)}`;
        return await sendArtwork(sharing, req, res, share, library, asset);
      }
      if (!(surface === "catalog" ? CATALOG_READ : LIBRARY_READ).test(suffix)) {
        throw httpError(404, "Shared content not found");
      }
      res.set("Cache-Control", "no-store");
      res.json(await readShared(sharing, req, { share, library }, surface, suffix, progress));
    } catch (err) {
      if (!isClientAbort(err)) next(err);
    }
  };
}

async function findSharedLibrary(sharing, req, key) {
  const assigned = sharing.assignedLibraries(req).find(({ library }) => library.key === key);
  if (!assigned) throw httpError(404, "Library not found");
  await sharing.check(assigned.share);
  const available = sharing.assignedLibraries(req).find(({ library }) => library.key === key);
  if (!available?.library.available || sharing.availability.get(available.share.localId)?.status !== "online") {
    throw httpError(404, "Shared library is unavailable");
  }
  return available;
}

async function readShared(sharing, req, { share, library }, surface, suffix, progress, query = req.query) {
  const params = forwardQuery(query);
  params.set("library", library.remoteKey);
  const isOptions = surface === "catalog" && suffix.endsWith("/options");
  const raw = await sharing.json(share, `/${surface}${suffix}?${params}`, { timeout: isOptions ? 40_000 : 10_000 });
  const data = translateResponse(raw, library, req);
  if (isOptions) {
    const mediaId = suffix.split("/")[2];
    data.playbackBaseUrl = `${share.origin}${STREAM_PATH}/${library.remoteKey}/${mediaId}`;
    if (data.image) {
      const url = new URL(`${data.playbackBaseUrl}/image`);
      url.searchParams.set("playbackToken", data.webPlaybackToken);
      data.originalUrl = url.toString();
    }
  }
  if (surface === "catalog" && suffix.endsWith("/items")) data.supportsMetadataMatching = false;
  if (progress && library.trackProgress) await attachProgress(data, library.key, progress, req);
  return data;
}

function translateResponse(value, library, req) {
  if (Array.isArray(value)) return value.map((entry) => translateResponse(entry, library, req));
  if (!value || typeof value !== "object") return value;
  const result = Object.fromEntries(Object.entries(value).map(([key, entry]) => [
    key,
    ART_FIELDS.has(key) && typeof entry === "string" ? localArtworkUrl(entry, library, req) : translateResponse(entry, library, req)
  ]));
  if (result.key === library.remoteKey) {
    result.key = library.key;
    result.title = library.title;
    result.shared = true;
  }
  if (result.mediaType === library.remoteKey || Object.hasOwn(result, "category")) {
    result.mediaType = library.key;
    result.category = library.title;
    result.shared = true;
  }
  return result;
}

async function attachProgress(data, key, progress, req) {
  const items = [];
  function collect(value) {
    if (!value || typeof value !== "object") return;
    if (value.id && !["show", "artist", "album", "image", "image-folder", "media-folder", "playlist"].includes(value.itemType)) {
      items.push(value);
    }
    Object.values(value).forEach(collect);
  }
  collect(data);
  if (!items.length) return;
  const records = await progress.getMany(req.progressUserId || req.user?.id || "global",
    [...new Set(items.map((item) => item.id))].map((mediaId) => ({ mediaType: key, mediaId })));
  for (const item of items) {
    const record = records.get(`${key}:${item.id}`);
    if (record) item.progress = record;
  }
}

function forwardQuery(query) {
  const params = new URLSearchParams();
  for (const name of QUERY_FIELDS) {
    if (typeof query?.[name] === "string") params.set(name, query[name]);
  }
  return params;
}

function artworkTarget(value, library) {
  if (typeof value !== "string" || !value.startsWith("/api/catalog/")) return null;
  const url = new URL(value, "http://localhost");
  const target = url.pathname.slice("/api/catalog".length);
  if (url.origin !== "http://localhost" || !CATALOG_ART.test(target)) return null;
  const [, first, second] = target.split("/");
  if (first !== "metadata" && (first === "libraries" ? second : first) !== library.remoteKey) return null;
  const params = forwardQuery(Object.fromEntries(url.searchParams));
  params.set("library", library.remoteKey);
  return `/catalog${target}?${params}`;
}

function localArtworkUrl(value, library, req) {
  const target = artworkTarget(value, library);
  if (!target) return null;
  const query = new URLSearchParams({ asset: `/api${target}` });
  if (req.authToken) query.set(req.authParamName || "authToken", req.authToken);
  return `/api/catalog/${library.key}/artwork?${query}`;
}

async function sendArtwork(sharing, req, res, share, library, value) {
  const target = artworkTarget(value, library);
  if (!target) throw httpError(404, "Artwork not found");
  const response = await sharing.request(share, target, { timeout: 20_000 });
  const type = response.headers.get("content-type")?.split(";")[0];
  if (!SAFE_IMAGE.test(type) || !response.body) {
    await response.body?.cancel();
    throw httpError(502, "The sharing server returned invalid artwork");
  }
  res.set({ "Content-Type": type, "Cache-Control": "private, no-cache", "X-Content-Type-Options": "nosniff" });
  await pipeline(Readable.fromWeb(response.body), res);
}

function createProgressLibraryIndex(mediaIndex, sharing, req, sharedLibraries) {
  const entries = new Map(sharedLibraries.map((entry) => [entry.library.key, entry]));
  const getMedia = async (refs, options = {}) => {
    const grouped = new Map();
    const local = [];
    for (const ref of refs) {
      if (SHARED_KEY.test(ref.mediaType)) {
        if (!entries.has(ref.mediaType)) continue;
        const batch = grouped.get(ref.mediaType) || [];
        batch.push(ref);
        grouped.set(ref.mediaType, batch);
      } else {
        local.push(ref);
      }
    }
    const lookUpLocal = options.next ? mediaIndex.getNextEpisodes(local) : mediaIndex.getMediaFiles(local);
    const lookedUp = await Promise.all([...grouped].map(async ([key, refs]) => {
      const { share, library } = entries.get(key);
      const items = [];
      for (let offset = 0; offset < refs.length; offset += 200) {
        try {
          const data = await sharing.json(share, `/progress/${library.remoteKey}`, {
            method: "POST", body: { ...options, references: refs.slice(offset, offset + 200) }
          });
          items.push(...data.items.map(({ mediaId, file }) => [`${key}:${mediaId}`, {
            ...file,
            thumbnailUrl: localArtworkUrl(`/api/catalog/${library.remoteKey}/${file.id}/metadata/thumbnail`, library, req)
          }]));
        } catch (err) {
          if (![401, 404, 502, 503].includes(err.status)) throw err;
          break;
        }
      }
      return items;
    }));
    const result = await lookUpLocal;
    for (const [key, file] of lookedUp.flat()) result.set(key, file);
    return result;
  };
  return {
    libraryForKey(key) {
      return entries.get(key)?.library || mediaIndex.libraryForKey(key);
    },
    getMediaFiles: getMedia,
    getNextEpisodes: (refs) => getMedia(refs, { next: true }),
    async resolveMedia(key, mediaId, includeCompletion) {
      const files = await getMedia([{ mediaType: key, mediaId }], { includeCompletion });
      const file = files.get(`${key}:${mediaId}`);
      if (!file) throw httpError(404, "Shared item not found");
      return file;
    },
    async readLibrary(key, suffix) {
      const entry = entries.get(key);
      if (!entry) throw httpError(404, "Shared library is unavailable");
      return readShared(sharing, req, entry, "libraries", `/${entry.library.remoteKey}${suffix}`, null);
    }
  };
}

module.exports = { sharingMiddleware, readShared, createProgressLibraryIndex, SHARED_KEY };
