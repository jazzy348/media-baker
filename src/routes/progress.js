const express = require("express");
const { resolveMediaFile } = require("../services/mediaResolver");
const { httpError } = require("../utils/httpErrors");
const { createProgressLibraryIndex, SHARED_KEY } = require("../services/sharedLibraryReader");

module.exports = function createProgressRoutes({ mediaIndex, metadata, progress, skipDetection, librarySharing }) {
  const router = express.Router();

  router.use((req, res, next) => {
    if (req.authMode === "library-view") {
      next(httpError(403, "Playback progress is not available through a library view link"));
      return;
    }
    next();
  });

  async function userLibraryIndex(req) {
    const libraries = librarySharing ? await librarySharing.availableLibraries(req) : [];
    return createProgressLibraryIndex(mediaIndex, librarySharing, req, libraries);
  }

  router.use("/:mediaType/:id", async (req, res, next) => {
    try {
      const key = req.params.mediaType;
      const shared = librarySharing && SHARED_KEY.test(key);
      if (shared) req.sharedLibraryRequest = true;
      assertMediaAccess(req, key);
      if (shared) {
        req.sharedProgressIndex = await userLibraryIndex(req);
        if (!req.sharedProgressIndex.libraryForKey(key)) throw httpError(404, "Shared library is unavailable");
      }
      next();
    } catch (err) {
      next(err);
    }
  });

  function resolveProgressMedia(req, includeCompletion = false) {
    const { mediaType, id } = req.params;
    return req.sharedProgressIndex
      ? req.sharedProgressIndex.resolveMedia(mediaType, id, includeCompletion)
      : resolveMediaFile(mediaIndex, mediaType, id);
  }

  function requestLibrary(req) {
    return (req.sharedProgressIndex || mediaIndex).libraryForKey(req.params.mediaType);
  }

  function requestSeason(req, library) {
    const { showId, seasonNumber } = req.params;
    return req.sharedProgressIndex
      ? req.sharedProgressIndex.readLibrary(library.key, `/${encodeURIComponent(showId)}/seasons/${encodeURIComponent(seasonNumber)}`)
      : mediaIndex.getSeason(showId, seasonNumber, library.key);
  }

  router.get("/on-deck", async (req, res, next) => {
    try {
      res.json({
        items: await progress.onDeck(await userLibraryIndex(req), metadata, req.authToken, req.authParamName || "authToken", allowedLibraries(req), progressUserId(req))
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/history", async (req, res, next) => {
    try {
      res.json({
        items: await progress.history(await userLibraryIndex(req), metadata, req.authToken, req.authParamName || "authToken", allowedLibraries(req), progressUserId(req))
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/:mediaType/:id", async (req, res, next) => {
    try {
      assertMediaAccess(req, req.params.mediaType);
      if (!tracksProgress(requestLibrary(req))) {
        res.json(emptyProgress(req.params.mediaType, req.params.id));
        return;
      }
      res.json(await progress.get(progressUserId(req), req.params.mediaType, req.params.id));
    } catch (err) {
      next(err);
    }
  });

  router.post("/:mediaType/:id/position", async (req, res, next) => {
    try {
      assertMediaAccess(req, req.params.mediaType);
      const library = requestLibrary(req);
      requireProgressTracking(library);
      const mediaFile = await resolveProgressMedia(req, true);
      let completionStartSeconds = mediaFile.completionStartSeconds || null;
      if (!library.shared && library.type === "tv" && typeof skipDetection?.completionStartSeconds === "function") {
        completionStartSeconds = await skipDetection.completionStartSeconds(req.params.mediaType, mediaFile);
      }
      await progress.recordPlaybackPosition(
        progressUserId(req),
        req.params.mediaType,
        mediaFile.id,
        req.body && req.body.positionSeconds,
        req.body && req.body.durationSeconds,
        { completionStartSeconds }
      );
      res.json(await progress.get(progressUserId(req), req.params.mediaType, mediaFile.id));
    } catch (err) {
      next(err);
    }
  });

  router.post("/:mediaType/shows/:showId/seasons/:seasonNumber/watched", async (req, res, next) => {
    try {
      requireAuthenticatedUser(req);
      const library = requestLibrary(req);
      requireProgressTracking(library);
      if (!library || library.type !== "tv") {
        next(httpError(404, "Season not found"));
        return;
      }

      const season = await requestSeason(req, library);
      if (!season) {
        next(httpError(404, "Season not found"));
        return;
      }

      const progressById = {};
      for (const episode of season.episodes || []) {
        const record = await progress.markWatched(progressUserId(req), req.params.mediaType, episode.id, episode.durationSeconds);
        progressById[episode.id] = await progress.get(progressUserId(req), record.mediaType, record.mediaId);
      }
      res.json({
        ok: true,
        showId: req.params.showId,
        season: Number.parseInt(req.params.seasonNumber, 10),
        progress: progressById
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/:mediaType/shows/:showId/seasons/:seasonNumber/unwatched", async (req, res, next) => {
    try {
      requireAuthenticatedUser(req);
      const library = requestLibrary(req);
      requireProgressTracking(library);
      if (!library || library.type !== "tv") {
        next(httpError(404, "Season not found"));
        return;
      }

      const season = await requestSeason(req, library);
      if (!season) {
        next(httpError(404, "Season not found"));
        return;
      }

      const progressById = {};
      for (const episode of season.episodes || []) {
        const record = await progress.markUnwatched(progressUserId(req), req.params.mediaType, episode.id);
        progressById[episode.id] = await progress.get(progressUserId(req), record.mediaType, record.mediaId);
      }
      res.json({
        ok: true,
        showId: req.params.showId,
        season: Number.parseInt(req.params.seasonNumber, 10),
        progress: progressById
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/:mediaType/:id/watched", async (req, res, next) => {
    try {
      requireAuthenticatedUser(req);
      requireProgressTracking(requestLibrary(req));
      const mediaFile = await resolveProgressMedia(req);
      const record = await progress.markWatched(progressUserId(req), req.params.mediaType, mediaFile.id, req.body && req.body.durationSeconds);
      res.json({
        ok: true,
        progress: await progress.get(progressUserId(req), record.mediaType, record.mediaId)
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/:mediaType/shows/:showId/remove", async (req, res, next) => {
    try {
      requireAuthenticatedUser(req);
      assertMediaAccess(req, req.params.mediaType);
      const library = requestLibrary(req);
      requireProgressTracking(library);
      if (!library || library.type !== "tv") {
        next(httpError(404, "Show not found"));
        return;
      }
      const show = req.sharedProgressIndex
        ? await req.sharedProgressIndex.readLibrary(library.key, `/${encodeURIComponent(req.params.showId)}`)
        : await mediaIndex.getShow(req.params.showId, library.key);
      if (!show) {
        next(httpError(404, "Show not found"));
        return;
      }
      await progress.markShowOnDeckRemoved(progressUserId(req), req.params.mediaType, show.id);
      res.json({ ok: true, showId: show.id });
    } catch (err) {
      next(err);
    }
  });

  router.post("/:mediaType/:id/remove", async (req, res, next) => {
    try {
      requireAuthenticatedUser(req);
      requireProgressTracking(requestLibrary(req));
      const mediaFile = await resolveProgressMedia(req);
      const record = await progress.markRemoved(progressUserId(req), req.params.mediaType, mediaFile.id);
      res.json({
        ok: true,
        progress: await progress.get(progressUserId(req), record.mediaType, record.mediaId)
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/:mediaType/:id/unwatched", async (req, res, next) => {
    try {
      requireAuthenticatedUser(req);
      requireProgressTracking(requestLibrary(req));
      const mediaFile = await resolveProgressMedia(req);
      const record = await progress.markUnwatched(progressUserId(req), req.params.mediaType, mediaFile.id);
      res.json({
        ok: true,
        progress: await progress.get(progressUserId(req), record.mediaType, record.mediaId)
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
};

function assertMediaAccess(req, mediaType) {
  if (req.allowedLibraryKey && req.allowedLibraryKey !== mediaType) {
    throw httpError(404, "Library not found");
  }
  if (Array.isArray(req.allowedLibraryKeys) && !req.allowedLibraryKeys.includes(mediaType)) {
    throw httpError(404, "Library not found");
  }
}

function requireAuthenticatedUser(req) {
  if (!req.user) {
    throw httpError(403, "User access required");
  }
}

function tracksProgress(library) {
  return Boolean(library && library.trackProgress !== false);
}

function requireProgressTracking(library) {
  if (!tracksProgress(library)) {
    throw httpError(409, "Playback progress is disabled for this library");
  }
}

function emptyProgress(mediaType, mediaId) {
  return {
    mediaType,
    mediaId,
    status: "none",
    positionSeconds: 0,
    durationSeconds: 0,
    percent: 0,
    resumeSeconds: 0,
    updatedAt: null,
    watchedAt: null
  };
}

function progressUserId(req) {
  return req.progressUserId || req.user && req.user.id || "global";
}

function allowedLibraries(req) {
  if (req.allowedLibraryKey) {
    return req.allowedLibraryKey;
  }
  return Array.isArray(req.allowedLibraryKeys) ? req.allowedLibraryKeys : null;
}
