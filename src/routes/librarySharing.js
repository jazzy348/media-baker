const express = require("express");
const createCatalogRoutes = require("./catalog");
const createLibraryRoutes = require("./libraries");
const { httpError } = require("../utils/httpErrors");
const { ID } = require("../services/librarySharingService");
const { CATALOG_READ, CATALOG_ART, LIBRARY_READ } = require("../utils/librarySharingPaths");
const PRIVATE_FIELDS = new Set(["filePath", "path", "originalUrl", "playlistPath", "subtitleSearch", "progress"]);

function createShareAdminRoutes({ librarySharing, sharedPlayback }) {
  const router = express.Router();
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (req.authMode !== "admin" || !req.user?.permissions.isAdmin) return next(httpError(403, "Admin access required"));
    next();
  });
  router.get("/", json(async () => {
    const data = await librarySharing.list();
    return {
      ...data,
      outgoing: data.outgoing.map((share) => ({ ...share, activeStreams: sharedPlayback.count(share.id) }))
    };
  }));
  router.post("/outgoing", json((req) => librarySharing.createOutgoing(req.body || {}), 201));
  router.post("/incoming", json((req) => librarySharing.addIncoming(req.body || {}), 201));
  for (const direction of ["outgoing", "incoming"]) {
    router.put(`/${direction}/:id`, json(async (req) => {
      await librarySharing.updateShare(direction, req.params.id, req.body || {});
      return { ok: true };
    }));
  }
  router.delete("/outgoing/:id", json(async (req) => {
    await librarySharing.revokeOutgoing(req.params.id);
    return { ok: true };
  }));
  router.delete("/incoming/:id", json(async (req) => {
    await librarySharing.revokeIncoming(req.params.id);
    return { ok: true };
  }));
  return router;
}

function createSharePeerRoutes(services) {
  const { librarySharing, mediaIndex, skipDetection } = services;
  const router = express.Router();
  const peer = express.Router({ mergeParams: true });
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.post("/:id/claim", json((req) => librarySharing.claim(req.params.id, peerToken(req), req.body?.token)));
  router.use("/:id", (req, res, next) => {
    try {
      req.serverShare = librarySharing.authorizePeer(req.params.id, peerToken(req));
      req.authMode = "server-share";
      req.allowedLibraryKeys = librarySharing.outgoingLibraries(req.serverShare).map((library) => library.key);
      const send = res.json.bind(res);
      res.json = (data) => send(stripPrivateFields(data));
      next();
    } catch (err) {
      next(err);
    }
  }, peer);
  peer.get("/", json((req) => librarySharing.manifest(req.serverShare)));
  peer.delete("/", json(async (req) => {
    await librarySharing.revokeOutgoing(req.serverShare.id, peerToken(req));
    return { ok: true };
  }));
  peer.post("/progress/:key", json(async (req) => {
    const key = req.params.key;
    const library = mediaIndex.libraryForKey(key);
    if (!library || !req.allowedLibraryKeys.includes(key)) throw httpError(404, "Library not found");
    const references = req.body?.references;
    if (!Array.isArray(references) || references.length > 200 || references.some((ref) => !ref
      || typeof ref.mediaId !== "string" || !ID.test(ref.mediaId)
      || (ref.showId !== undefined && (typeof ref.showId !== "string" || !ID.test(ref.showId))))) {
      throw httpError(400, "Invalid media references");
    }
    const refs = references.map(({ mediaId, showId }) => ({ mediaType: key, mediaId, showId }));
    const next = req.body.next === true;
    const files = next
      ? library.type === "tv" ? await mediaIndex.getNextEpisodes(refs) : new Map()
      : await mediaIndex.getMediaFiles(refs);
    const items = await Promise.all(refs.map(async ({ mediaId }) => {
      const file = files.get(`${key}:${mediaId}`);
      if (!file) return null;
      return {
        mediaId,
        file: req.body.includeCompletion === true && file.showId && skipDetection
          ? { ...file, completionStartSeconds: await skipDetection.completionStartSeconds(key, file) }
          : file
      };
    }));
    return { items: items.filter(Boolean) };
  }));
  const peerServices = { ...services, librarySharing: null, progress: null };
  peer.use("/catalog", (req, res, next) => {
    if (req.method !== "GET" || (!CATALOG_READ.test(req.path) && !CATALOG_ART.test(req.path))) {
      return next(httpError(404, "Shared content not found"));
    }
    if (req.query.library !== undefined) {
      if (!req.allowedLibraryKeys.includes(req.query.library)) return next(httpError(404, "Library not found"));
      req.allowedLibraryKeys = [req.query.library];
    }
    next();
  }, createCatalogRoutes(peerServices));
  peer.use("/libraries", (req, res, next) => {
    if (req.method !== "GET" || !LIBRARY_READ.test(req.path)) return next(httpError(404, "Shared content not found"));
    next();
  }, createLibraryRoutes(peerServices));
  router.use((req, res, next) => next(httpError(404, "Shared content not found")));
  return router;
}

function stripPrivateFields(value) {
  if (Array.isArray(value)) return value.map(stripPrivateFields);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !PRIVATE_FIELDS.has(key))
    .map(([key, entry]) => [key, stripPrivateFields(entry)]));
}

function peerToken(req) {
  return req.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1] || "";
}

function json(action, status = 200) {
  return async (req, res, next) => {
    try {
      res.status(status).json(await action(req));
    } catch (err) {
      next(err);
    }
  };
}

module.exports = { createShareAdminRoutes, createSharePeerRoutes };
