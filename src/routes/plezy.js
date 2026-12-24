const crypto = require("crypto");
const express = require("express");
const { version } = require("../../package.json");
const { httpError } = require("../utils/httpErrors");
const catalog = require("../services/plezyCatalog");

function handle(action) {
  return (req, res, next) => action(req, res, next).catch(next);
}

function userInfo(user) {
  // Server administration is outside the Plezy API.
  return { Id: String(user.id), Name: user.username, Policy: { IsAdministrator: false }, Configuration: {} };
}

module.exports = function createPlezyRoutes(services) {
  const { accountService, appSettings, mediaIndex, openMovieArtwork, playbackTokens, progress } = services;
  const router = express.Router();
  const serverId = crypto.createHmac("sha256", appSettings.openMovieEncryptionKey())
    .update("plezy-server-id").digest("hex").slice(0, 32);

  router.use((req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  });

  router.get("/System/Info/Public", (req, res) => {
    res.json({ Id: serverId, ServerName: "Media Baker", ProductName: "Media Baker", Version: version });
  });

  router.post("/Users/AuthenticateByName", handle(async (req, res) => {
    if (typeof req.body?.Username !== "string" || typeof req.body?.Pw !== "string") {
      throw httpError(400, "Username and password required");
    }
    const session = await accountService.authenticate(req.body.Username, req.body.Pw, "plezy");
    res.json({ AccessToken: session.token, User: userInfo(session.user), ServerId: serverId });
  }));

  router.use(handle(async (req, res, next) => {
    const token = req.get("X-Emby-Token") || req.query.ApiKey || req.query.api_key;
    const user = typeof token === "string" && await accountService.verifySession(token, "plezy");
    if (!user) throw httpError(401, "Unauthorized");
    const userId = req.query.userId || req.query.UserId;
    if (userId && userId !== String(user.id)) throw httpError(403, "Access denied");
    req.user = user;
    req.authToken = token;
    req.libraries = mediaIndex.config.libraries.filter((library) =>
      ["movies", "tv"].includes(library.type) &&
      (user.permissions.isAdmin || user.permissions.libraries.includes(library.key))
    );
    next();
  }));

  router.param("userId", (req, res, next, id) => {
    next(id === String(req.user.id) ? undefined : httpError(403, "Access denied"));
  });
  router.get("/Users/Me", (req, res) => res.json(userInfo(req.user)));
  router.get("/DisplayPreferences/:id", (req, res) => res.json({ Id: req.params.id, CustomPrefs: {} }));
  router.post("/Sessions/Logout", handle(async (req, res) => {
    await accountService.logout(req.authToken, "plezy");
    res.sendStatus(204);
  }));

  router.get("/Users/:userId/Views", (req, res) => res.json(catalog.page(req.libraries.map(catalog.view), req.query)));

  function listing(mode) {
    return handle(async (req, res) => {
      const query = { ...req.query };
      if (Object.values(query).some((value) => typeof value !== "string")) throw httpError(400, "Invalid query");
      if (req.params.id) {
        if (catalog.identify(req.libraries, req.params.id).type !== "Series") throw httpError(404, "Series not found");
        query.ParentId = req.params.id;
        query.IncludeItemTypes = mode === "seasons" ? "Season" : "Episode";
      }
      const results = await catalog.browse(services, req.user, req.libraries, query, mode);
      if (mode === "filters") {
        const years = new Set(results.map((item) => item.ProductionYear).filter(Boolean));
        return res.json({ Years: [...years], Genres: [], Tags: [], OfficialRatings: [] });
      }
      const page = catalog.page(results, query);
      res.json(mode === "latest" ? page.Items : page);
    });
  }

  router.get("/Items", listing("items"));
  router.get("/Items/Filters", listing("filters"));
  router.get("/Users/:userId/Items/Latest", listing("latest"));
  router.get("/UserItems/Resume", listing("resume"));
  router.get("/Shows/NextUp", listing("next"));
  router.get("/Shows/:id/Seasons", listing("seasons"));
  router.get("/Shows/:id/Episodes", listing("episodes"));

  router.get("/Items/:id/Ancestors", (req, res) => {
    const { library } = catalog.identify(req.libraries, req.params.id);
    res.json([catalog.view(library)]);
  });

  router.get("/Users/:userId/Items/:id", handle(async (req, res) => {
    const row = await catalog.resolve(mediaIndex, req.libraries, req.params.id);
    const [item] = await catalog.describeRows(services, req.user, [row]);
    res.json(item);
  }));

  router.get("/Items/:id/Images/Primary", handle(async (req, res, next) => {
    const row = await catalog.resolve(mediaIndex, req.libraries, req.params.id);
    const { library, item, show, type } = row;
    let file;
    if (type === "Movie") file = await openMovieArtwork.movie(library, item);
    if (type === "Series") file = await openMovieArtwork.show(library, show);
    if (type === "Season") file = await openMovieArtwork.season(library, show, item);
    if (type === "Episode") file = await openMovieArtwork.resolvedEpisode(row);
    if (!file) throw httpError(404, "Artwork not found");
    res.sendFile(file, (err) => { if (err) next(err); });
  }));

  async function playable(req, id) {
    const row = await catalog.resolve(mediaIndex, req.libraries, id);
    if (!["Movie", "Episode"].includes(row.type)) throw httpError(404, "Video not found");
    return row;
  }

  function requirePlayback(req) {
    const permissions = req.user.permissions;
    if (!permissions.isAdmin && !permissions.canCopyStreamUrls) throw httpError(403, "Copy playback URLs permission required");
  }

  router.post("/Items/:id/PlaybackInfo", handle(async (req, res) => {
    requirePlayback(req);
    await playable(req, req.params.id);
    res.json({ MediaSources: [catalog.source(req.params.id)], PlaySessionId: crypto.randomUUID() });
  }));

  router.get(["/Videos/:id/stream", "/Videos/:id/stream.:extension"], handle(async (req, res) => {
    requirePlayback(req);
    const { library, item } = await playable(req, req.params.id);
    const params = new URLSearchParams({
      playbackToken: playbackTokens.createCopyStreamToken(library.key, item.id, req.user.id)
    });
    res.redirect(307, "/api/streams/" + encodeURIComponent(library.key) + "/" + item.id + "/master.m3u8?" + params);
  }));

  router.post(["/Sessions/Playing", "/Sessions/Playing/Progress", "/Sessions/Playing/Stopped"], handle(async (req, res) => {
    requirePlayback(req);
    const { library, item } = await playable(req, req.body?.ItemId);
    // HLS delivery records the duration and tracks progress even for external players.
    // Refine that estimate with the player's actual position once segments have arrived.
    if (library.trackProgress !== false && Number.isFinite(req.body.PositionTicks) && req.body.PositionTicks > 0) {
      const state = await progress.get(req.user.id, library.key, item.id);
      if (state.durationSeconds) {
        await progress.recordPlaybackPosition(req.user.id, library.key, item.id,
          req.body.PositionTicks / catalog.TICKS, state.durationSeconds);
      }
    }
    res.sendStatus(204);
  }));

  const setPlayed = handle(async (req, res) => {
    const row = await catalog.resolve(mediaIndex, req.libraries, req.params.id);
    const { library } = row;
    if (library.trackProgress === false) throw httpError(409, "Playback progress is disabled for this library");
    for (const item of catalog.leaves(row)) {
      if (req.method === "POST") await progress.markWatched(req.user.id, library.key, item.id);
      else await progress.markUnwatched(req.user.id, library.key, item.id);
    }
    const [updated] = await catalog.describeRows(services, req.user, [row]);
    res.json(updated.UserData);
  });
  router.route("/UserPlayedItems/:id").post(setPlayed).delete(setPlayed);

  router.use((req, res) => res.status(404).json({ error: "Not found" }));
  return router;
};
