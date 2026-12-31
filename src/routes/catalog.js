const express = require("express");
const crypto = require("crypto");
const path = require("path");
const { getMediaPlaybackOptions } = require("../services/mediaOptions");
const { resolveMediaFile } = require("../services/mediaResolver");
const { httpError, isClientAbort } = require("../utils/httpErrors");
const { createId } = require("../utils/mediaParsers");
const { normalizeSearchText, searchTokens } = require("../utils/searchText");
const { canonicalMetadataId } = require("../utils/metadataIdentity");
const { establishWebStreamAuthCookie } = require("../middleware/auth");
const { readShared, sharingMiddleware, SHARED_KEY } = require("../services/sharedLibraryReader");
const logger = require("../utils/logger");
const LIBRARY_VIEW_BLOCKED_FIELDS = new Set([
  "filePath",
  "path",
  "originalUrl",
  "playbackToken",
  "webPlaybackToken",
  "playlistPath"
]);

module.exports = function createCatalogRoutes({ config, mediaIndex, ffmpeg, hls, images, metadata, progress, subtitles, playbackTokens, skipDetection, openMovie, librarySharing }) {
  const router = express.Router();

  router.use((req, res, next) => {
    if (req.authMode !== "library-view") {
      next();
      return;
    }
    const sendJson = res.json.bind(res);
    res.json = (value) => sendJson(sanitizeLibraryViewResponse(value));
    next();
  });

  if (librarySharing) router.use(sharingMiddleware(librarySharing, progress, "catalog"));

  router.get("/home", async (req, res, next) => {
    try {
      const categories = categoriesForRequest(config, req);
      const mode = homeMode(req.query.mode);
      const offset = offsetValue(req.query.offset);
      const limit = homeLimitValue(req.query.limit);
      const seed = homeSeed(req.query.seed);
      const requestedLibrary = String(req.query.library || "").trim();
      const selectedCategories = requestedLibrary
        ? categories.filter((category) => category.key === requestedLibrary)
        : categories;
      const localRows = Promise.all(selectedCategories.map((category) => homeRowForCategory({
        category,
        mediaIndex,
        metadata,
        progress,
        req,
        mode,
        offset,
        limit,
        seed
      })));
      const remoteRows = librarySharing && (!requestedLibrary || SHARED_KEY.test(requestedLibrary))
        ? collectShared(librarySharing, req, progress, "/home", { mode, seed, offset: String(offset), limit: String(limit) }, "rows", requestedLibrary)
        : [];
      const [rows, sharedRows] = await Promise.all([localRows, remoteRows]);
      if (requestedLibrary && rows.length === 0 && sharedRows.length === 0) {
        next(httpError(404, "Library not found"));
        return;
      }

      res.json({
        generatedAt: mediaIndex.index.generatedAt,
        mode,
        seed,
        rows: [...rows, ...sharedRows]
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/libraries", async (req, res, next) => {
    try {
      const shared = librarySharing ? await librarySharing.availableLibraries(req) : [];
      res.json({
        libraries: [
          ...categoriesForRequest(config, req).map(({ key, title, type }) => ({ key, title, type })),
          ...shared.map(({ library: { key, title, type } }) => ({ key, title, type, shared: true }))
        ]
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/search", async (req, res, next) => {
    try {
      const startedAt = Date.now();
      const query = String(req.query.q || "").trim();
      const categories = categoriesForRequest(config, req);
      const metadataRefs = mediaIndex.databaseBacked && metadata && metadata.searchCachedRefs
        ? await metadata.searchCachedRefs(query, categories.map((category) => category.mediaType), 1200)
        : [];
      const metadataFinishedAt = Date.now();
      if (searchRequestClosed(req, res)) return;
      const metadataIdsByType = groupMetadataIds(metadataRefs);
      const libraryDurations = new Map();
      const allItems = (await Promise.all(categories.map(async (category) => {
        const libraryStartedAt = Date.now();
        const items = await searchItemsForCategory(
          mediaIndex,
          category,
          query,
          metadataIdsByType.get(category.mediaType) || []
        );
        libraryDurations.set(category.key, Date.now() - libraryStartedAt);
        return items;
      }))).flat();
      const librariesFinishedAt = Date.now();
      if (searchRequestClosed(req, res)) return;
      const enrichedItems = (await withCachedMetadata(allItems, metadata, authContext(req), { search: true })).filter(Boolean);
      const enrichmentFinishedAt = Date.now();
      if (searchRequestClosed(req, res)) return;
      const sharedItems = librarySharing
        ? await collectShared(librarySharing, req, progress, "/search", { q: query }, "results")
        : [];
      const ranked = fuzzySearch([...enrichedItems, ...sharedItems], query);
      const rankedItems = (sharedItems.length ? preferLocalSearchResults(ranked, enrichedItems) : ranked)
        .slice(0, query ? 60 : 30);
      const rankingFinishedAt = Date.now();
      const results = await withPlaybackProgress(rankedItems, progress, mediaIndex, req);
      if (searchRequestClosed(req, res)) return;

      const finishedAt = Date.now();
      logger.full([
        `[search] query="${query}" libraries=${categories.length} metadataRefs=${metadataRefs.length} candidates=${allItems.length} results=${results.length}`,
        `metadataMs=${metadataFinishedAt - startedAt}`,
        `librariesMs=${librariesFinishedAt - metadataFinishedAt}`,
        `enrichmentMs=${enrichmentFinishedAt - librariesFinishedAt}`,
        `rankingMs=${rankingFinishedAt - enrichmentFinishedAt}`,
        `progressMs=${finishedAt - rankingFinishedAt}`,
        `libraryMs=${categories.map((category) => `${category.key}:${libraryDurations.get(category.key)}`).join(",")}`,
        `durationMs=${finishedAt - startedAt}`
      ].join(" "));

      res.json({
        query,
        results
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/sources/:mediaType/:id", async (req, res, next) => {
    try {
      const sharedLibraries = librarySharing ? await librarySharing.availableLibraries(req) : [];
      if (!sharedLibraries.length) return res.json({ sources: [] });
      const { mediaType, id } = req.params;
      const peer = sharedLibraries.find(({ library }) => library.key === mediaType);
      if (!peer && !categoryForMediaType(config, req, mediaType)) throw httpError(404, "Library not found");
      const context = { config, mediaIndex, metadata, req };
      const selected = peer
        ? (await readShared(librarySharing, req, peer, "catalog", `/${peer.library.remoteKey}/${encodeURIComponent(id)}/source-item`, null)).item
        : await catalogSourceItem(context, mediaType, id);
      const identity = searchMediaIdentity(selected);
      if (!identity) return res.json({ sources: [] });

      const [local, ...remote] = await Promise.all([
        matchingCatalogSources(context, identity),
        ...sharedLibraries.map(async (entry) => {
          try {
            const data = await readShared(librarySharing, req, entry, "catalog", "/source-matches", null, {
              identity
            });
            return { entry, items: data.items };
          } catch (err) {
            if (![400, 401, 404, 502, 503].includes(err.status)) throw err;
            logger.full(`[library-sharing] source lookup failed share=${entry.share.localId} library=${entry.library.key} status=${err.status} message="${err.message}"`);
            return { entry, items: [] };
          }
        })
      ]);

      const sources = new Map();
      const addSource = (key, label, items) => {
        const item = items.find((item) => item.mediaType === mediaType && item.id === id) || items[0];
        if (!item) return;
        if (!sources.has(key) || (item.mediaType === mediaType && item.id === id)) {
          sources.set(key, { label, item });
        }
      };
      addSource("local", "Local", peer ? local : [selected, ...local]);
      for (const { entry, items } of remote) {
        const { share, library } = entry;
        addSource(share.localId, share.name || share.manifest.name, peer?.library.key === library.key ? [selected, ...items] : items);
      }
      res.json({ sources: [...sources.values()] });
    } catch (err) {
      next(err);
    }
  });

  router.get("/source-matches", async (req, res, next) => {
    try {
      const identity = parseSourceIdentity(req.query.identity);
      res.json({ items: await matchingCatalogSources({ config, mediaIndex, metadata, req }, identity) });
    } catch (err) {
      next(err);
    }
  });

  router.get("/:mediaType/:id/source-item", async (req, res, next) => {
    try {
      res.json({ item: await catalogSourceItem({ config, mediaIndex, metadata, req }, req.params.mediaType, req.params.id) });
    } catch (err) {
      next(err);
    }
  });

  router.get("/libraries/:mediaType/items", async (req, res, next) => {
    try {
      const category = categoryForMediaType(config, req, req.params.mediaType);
      if (!category) {
        next(httpError(404, "Library not found"));
        return;
      }

      const offset = offsetValue(req.query.offset);
      const limit = limitValue(req.query.limit);
      const sort = librarySortMode(req.query.sort);
      const supportsMetadataMatching = category.kind !== "image" && !category.noMetadata;
      const metadataFilter = supportsMetadataMatching
        ? metadataFilterMode(req.query.metadata || req.query.filter)
        : "all";
      const folderBrowsing = category.kind === "image" || category.folderBrowser;
      const requestedFolder = folderBrowsing ? normalizeCatalogFolder(req.query.folder) : "";
      let allItems;
      if (category.kind === "image") {
        const collection = await mediaIndex.loadCollection(category.collection, "images");
        const browser = imageFolderItems(category, collection.items, requestedFolder, authContext(req));
        allItems = [
          ...sortLibraryItems(browser.folders, sort),
          ...sortLibraryItems(browser.images, sort)
        ];
      } else if (category.folderBrowser) {
        const collection = await mediaIndex.loadCollection(category.collection, "movies");
        const browser = mediaFolderItems(category, collection.items, requestedFolder, authContext(req));
        allItems = [
          ...sortLibraryItems(browser.folders, sort, compareReleaseDates),
          ...sortLibraryItems(browser.items, sort, compareReleaseDates)
        ];
      } else {
        allItems = await libraryItemsForCategory(mediaIndex, category);
      }
      if (metadataFilter === "unmatched") {
        requireMetadataManagement(req);
        allItems = await unmatchedMetadataItems(allItems, metadata);
      }
      if (!folderBrowsing) {
        allItems = sortLibraryItems(allItems, sort);
      }
      const pageItems = allItems.slice(offset, offset + limit);

      res.json({
        key: category.key,
        title: category.title,
        total: allItems.length,
        offset,
        limit,
        sort,
        metadataFilter,
        supportsMetadataMatching,
        folder: requestedFolder,
        parentFolder: parentCatalogFolder(requestedFolder),
        nextOffset: offset + pageItems.length,
        hasMore: offset + pageItems.length < allItems.length,
        items: await withCatalogState(pageItems, metadata, progress, mediaIndex, req)
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/libraries/:mediaType/random-item", folderPlaybackItem(randomFolderItem));
  router.get("/libraries/:mediaType/recent-item", folderPlaybackItem(recentFolderItem));

  function folderPlaybackItem(selectItem) {
    return async (req, res, next) => {
      try {
        requirePlaybackAccess(req);
        const category = categoryForMediaType(config, req, req.params.mediaType);
        if (!category || !category.folderBrowser) {
          throw httpError(404, "Playable collection not found");
        }

        const folder = normalizeCatalogFolder(req.query.folder);
        if (!folder) {
          throw httpError(400, "A collection folder is required");
        }

        const collection = await mediaIndex.loadCollection(category.collection, "movies");
        const browser = mediaFolderItems(category, collection.items, folder, authContext(req));
        const selected = selectItem(browser.items, req.query);
        const enriched = selected
          ? await withCatalogState([selected], metadata, progress, mediaIndex, req)
          : [];

        res.json({ item: enriched[0] || null });
      } catch (err) {
        next(err);
      }
    };
  }

  router.get("/libraries/:mediaType/image-folder-collage", async (req, res, next) => {
    try {
      const category = categoryForMediaType(config, req, req.params.mediaType);
      if (!category || category.kind !== "image") {
        next(httpError(404, "Image folder not found"));
        return;
      }

      const folder = normalizeCatalogFolder(req.query.folder);
      if (!folder) {
        next(httpError(404, "Image folder not found"));
        return;
      }
      const imageIds = String(req.query.images || "").split(",").filter(Boolean).slice(0, 4);
      const folderImages = (await Promise.all(imageIds.map((id) => mediaIndex.getImage(id, category.collection))))
        .filter((item) => item && imageIsInFolder(item, folder));
      if (folderImages.length === 0) {
        next(httpError(404, "Image folder not found"));
        return;
      }

      const filePath = await images.collageFor(category.key, folder, folderImages);
      res.set("Cache-Control", "private, max-age=86400");
      res.type("image/webp");
      res.sendFile(filePath, (err) => {
        if (err && !isClientAbort(err)) {
          next(httpError(err.statusCode || 404, "Image collage not found"));
        }
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/libraries/:mediaType/media-folder-collage", async (req, res, next) => {
    try {
      const category = categoryForMediaType(config, req, req.params.mediaType);
      if (!category || !category.folderBrowser) {
        next(httpError(404, "Playlist artwork not found"));
        return;
      }

      const folder = normalizeCatalogFolder(req.query.folder);
      const itemIds = String(req.query.items || "").split(",").filter(Boolean).slice(0, 4);
      if (!folder || itemIds.length === 0) {
        next(httpError(404, "Playlist artwork not found"));
        return;
      }
      const mediaFiles = (await Promise.all(itemIds.map((id) => mediaIndex.getMovie(id, category.collection))))
        .filter((item) => item && mediaIsInFolder(category, item, folder));
      const thumbnailSources = (await Promise.all(mediaFiles.map(async (item) => {
        const thumbnail = await metadata.ensureThumbnailForMedia(category.mediaType, item);
        return thumbnail.available && thumbnail.filePath
          ? { ...item, filePath: thumbnail.filePath }
          : null;
      }))).filter(Boolean);
      if (thumbnailSources.length === 0) {
        next(httpError(404, "Playlist artwork not found"));
        return;
      }

      const filePath = await images.collageFor(`media-${category.key}`, folder, thumbnailSources);
      res.set("Cache-Control", "private, max-age=86400");
      res.type("image/webp");
      res.sendFile(filePath, (err) => {
        if (err && !isClientAbort(err)) {
          next(httpError(err.statusCode || 404, "Playlist artwork not found"));
        }
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/metadata/posters/unavailable", async (req, res, next) => {
    try {
      requireMetadataManagement(req);
      const items = (await metadata.listPosterUnavailable(mediaIndex, req.query.limit))
        .filter((item) => canAccessLibrary(req, item.mediaType));
      res.json({
        total: items.length,
        items
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/metadata/recheck-missing", async (req, res, next) => {
    try {
      requireMetadataManagement(req);
      res.json(metadata.missingRecheckStatus());
    } catch (err) {
      next(err);
    }
  });

  router.post("/metadata/recheck-missing", async (req, res, next) => {
    try {
      requireMetadataManagement(req);
      const body = req.body || {};
      res.status(202).json(metadata.startMissingRecheck(mediaIndex, {
        limit: body.limit || req.query.limit
      }));
    } catch (err) {
      next(err);
    }
  });

  router.get("/:mediaType/:id/options", async (req, res, next) => {
    try {
      requirePlaybackAccess(req);
      assertMediaAccess(req, req.params.mediaType);
      const mediaFile = await resolveMediaFile(mediaIndex, req.params.mediaType, req.params.id);
      const library = mediaIndex.libraryForKey(req.params.mediaType);
      const webPlaybackToken = req.serverShare
        ? playbackTokens.createShareStreamToken(req.serverShare.id, req.params.mediaType, mediaFile.id)
        : playbackTokens.createWebStreamToken(req.params.mediaType, mediaFile.id, progressUserId(req));
      establishWebStreamAuthCookie(req, res);
      if (library && library.type === "images") {
        res.json({
          item: itemFromMediaFile(req.params.mediaType, mediaFile),
          nextItem: null,
          filePath: mediaFile.filePath,
          image: true,
          originalUrl: authenticatedImageUrl(req.params.mediaType, mediaFile.id, authContext(req)),
          webPlaybackToken,
          quality: [{ id: "original", label: "Original image" }],
          audio: [{ id: "none", label: "No audio" }],
          subtitles: [{ id: "none", label: "No subtitles" }]
        });
        return;
      }
      const options = await getMediaPlaybackOptions(mediaFile, ffmpeg, {
        library,
        subtitles,
        mediaType: req.params.mediaType
      });
      res.json({
        item: itemFromMediaFile(req.params.mediaType, mediaFile),
        nextItem: itemFromMediaFile(req.params.mediaType, await mediaIndex.nextPlayable(req.params.mediaType, mediaFile.id)),
        skipMarkers: library && library.type === "tv" && skipDetection
          ? await skipDetection.getMarkers(req.params.mediaType, mediaFile)
          : [],
        webPlaybackToken,
        ...options
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/:mediaType/:id/copy-token", async (req, res, next) => {
    try {
      requireCopyStreamPermission(req);
      assertMediaAccess(req, req.params.mediaType);
      const mediaFile = await resolveMediaFile(mediaIndex, req.params.mediaType, req.params.id);
      res.json({
        playbackToken: playbackTokens.createCopyStreamToken(
          req.params.mediaType,
          mediaFile.id,
          req.user.id
        )
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/:mediaType/:id/image", async (req, res, next) => {
    try {
      assertMediaAccess(req, req.params.mediaType);
      const library = mediaIndex.libraryForKey(req.params.mediaType);
      if (!library || library.type !== "images") {
        next(httpError(404, "Image not found"));
        return;
      }
      const mediaFile = await resolveMediaFile(mediaIndex, req.params.mediaType, req.params.id);
      const filePath = await images.fileFor(mediaFile);
      res.set("Cache-Control", "private, max-age=86400");
      res.type(path.extname(filePath));
      res.sendFile(filePath, (err) => {
        if (err && !isClientAbort(err)) {
          next(httpError(err.statusCode || 404, "Image not found"));
        }
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/metadata/poster/:filename", async (req, res, next) => {
    try {
      if ((req.allowedLibraryKey || Array.isArray(req.allowedLibraryKeys)) && metadata.getCachedByPosterFilename) {
        const record = await metadata.getCachedByPosterFilename(req.params.filename);
        if (!record || !canAccessLibrary(req, record.mediaType)) {
          next(httpError(404, "Poster not found"));
          return;
        }
      }

      const filePath = await metadata.ensurePosterFile(req.params.filename);
      if (!filePath) {
        next(httpError(404, "Poster not found"));
        return;
      }

      res.type(contentTypeForPoster(filePath));
      res.sendFile(filePath, (err) => {
        if (err && !isClientAbort(err)) {
          next(httpError(err.statusCode || 404, "Poster not found"));
        }
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/metadata/custom-poster/:assetId", async (req, res, next) => {
    try {
      const buffer = await metadata.getCustomPoster(req.params.assetId);
      if (!buffer) {
        next(httpError(404, "Poster not found"));
        return;
      }
      res.set("Cache-Control", "private, max-age=86400");
      res.type("image/webp").send(buffer);
    } catch (err) {
      next(err);
    }
  });

  router.get("/:mediaType/:id/metadata/thumbnail", async (req, res, next) => {
    try {
      assertMediaAccess(req, req.params.mediaType);
      const mediaFile = await resolveMediaFile(mediaIndex, req.params.mediaType, req.params.id);
      const result = await metadata.ensureThumbnailForMedia(req.params.mediaType, mediaFile);
      if (!result.available || !result.filePath) {
        next(httpError(404, result.reason || "Thumbnail not found"));
        return;
      }

      res.type(contentTypeForImage(result.filePath));
      res.sendFile(result.filePath, (err) => {
        if (err && !isClientAbort(err)) {
          next(httpError(err.statusCode || 404, "Thumbnail not found"));
        }
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/:mediaType/:id/metadata/season-poster", async (req, res, next) => {
    try {
      assertMediaAccess(req, req.params.mediaType);
      const mediaFile = await resolveMediaFile(mediaIndex, req.params.mediaType, req.params.id);
      const show = mediaFile.showId
        ? await mediaIndex.getShow(mediaFile.showId, req.params.mediaType)
        : null;
      const showEpisodes = show
        ? (show.seasons || []).flatMap((season) => season.episodes || [])
        : [];
      const result = await metadata.ensureSeasonPosterForMedia(req.params.mediaType, mediaFile, showEpisodes);
      if (!result.available || !result.filePath) {
        next(httpError(404, result.reason || "Season poster not found"));
        return;
      }

      res.set("Cache-Control", "private, no-cache, must-revalidate");
      res.type(contentTypeForImage(result.filePath));
      res.sendFile(result.filePath, (err) => {
        if (err && !isClientAbort(err)) {
          next(httpError(err.statusCode || 404, "Season poster not found"));
        }
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/:mediaType/shows/:showId/metadata/season-posters/refresh", async (req, res, next) => {
    try {
      requireMetadataManagement(req);
      assertMediaAccess(req, req.params.mediaType);
      const show = await mediaIndex.getShow(req.params.showId, req.params.mediaType);
      if (!show) {
        next(httpError(404, "Show not found"));
        return;
      }
      const seasons = await metadata.refreshSeasonPostersForShow(req.params.mediaType, show);
      res.json({
        ok: true,
        showId: show.id,
        refreshedAt: new Date().toISOString(),
        seasons
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/:mediaType/:id/metadata", async (req, res, next) => {
    try {
      assertMediaAccess(req, req.params.mediaType);
      if (librarySkipsMetadata(mediaIndex, req.params.mediaType)) {
        const mediaFile = await resolveMediaFile(mediaIndex, req.params.mediaType, req.params.id);
        res.json({
          available: false,
          cached: false,
          provider: "local",
          providerId: null,
          title: mediaFile.title || mediaFile.filename,
          aliases: [],
          releaseYear: mediaFile.year || null,
          overview: "",
          posterFilename: null,
          posterUrl: null
        });
        return;
      }
      const mediaFile = await resolveMediaFile(mediaIndex, req.params.mediaType, req.params.id);
      const result = await metadata.getDetailsForMedia(req.params.mediaType, mediaFile);
      res.json({
        ...result,
        posterUrl: result.posterFilename ? metadata.posterUrl(result.posterFilename, req.authToken, req.authParamName) : null
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/:mediaType/:id/metadata/refresh", async (req, res, next) => {
    try {
      requireMetadataManagement(req);
      assertMediaAccess(req, req.params.mediaType);
      const mediaFile = await resolveMediaFile(mediaIndex, req.params.mediaType, req.params.id);
      const result = await metadata.refreshForMedia(req.params.mediaType, mediaFile);
      res.json({
        ...result,
        posterUrl: result.posterFilename ? metadata.posterUrl(result.posterFilename, req.authToken, req.authParamName) : null
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/:mediaType/:id/metadata/search", async (req, res, next) => {
    try {
      requireMetadataManagement(req);
      assertMediaAccess(req, req.params.mediaType);
      const target = await resolveMetadataTarget(mediaIndex, req.params.mediaType, req.params.id);
      const result = await metadata.searchCandidatesForMedia(req.params.mediaType, target.mediaFile, {
        title: req.query.title,
        year: req.query.year
      });
      res.json({
        ...result,
        target: target.publicTarget
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/:mediaType/:id/metadata/match", async (req, res, next) => {
    try {
      requireMetadataManagement(req);
      assertMediaAccess(req, req.params.mediaType);
      const providerId = stringOrNull(req.body.providerId);
      if (!providerId) {
        next(httpError(400, "providerId is required"));
        return;
      }

      const target = await resolveMetadataTarget(mediaIndex, req.params.mediaType, req.params.id);
      const result = target.publicTarget.type === "show"
        ? await metadata.matchProviderForShow(
          req.params.mediaType,
          target.publicTarget.id,
          target.mediaFiles,
          { providerId }
        )
        : await metadata.matchProviderForMedia(req.params.mediaType, target.mediaFile, { providerId });
      res.json({
        ...result,
        target: target.publicTarget,
        posterUrl: result.posterFilename ? metadata.posterUrl(result.posterFilename, req.authToken, req.authParamName) : null
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/:mediaType/:id/metadata/poster", async (req, res, next) => {
    try {
      requireMetadataManagement(req);
      assertMediaAccess(req, req.params.mediaType);
      const posterUrl = stringOrNull(req.body.posterUrl || req.body.url);
      const posterFilePath = stringOrNull(req.body.posterFilePath || req.body.posterPath || req.body.filePath);
      if (!posterUrl && !posterFilePath) {
        next(httpError(400, "posterUrl or posterFilePath is required"));
        return;
      }

      const target = await resolveMetadataTarget(mediaIndex, req.params.mediaType, req.params.id);
      const result = await metadata.setPosterForMedia(req.params.mediaType, target.mediaFile, {
        url: posterUrl,
        filePath: posterUrl ? null : posterFilePath
      }, {
        mediaId: target.publicTarget.type === "show" ? target.publicTarget.id : null,
        title: target.publicTarget.type === "show" ? target.publicTarget.title : null
      });

      res.json({
        ...result,
        posterUrl: result.posterFilename ? metadata.posterUrl(result.posterFilename, req.authToken, req.authParamName) : null
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/:mediaType/:id/subtitles/search", async (req, res, next) => {
    try {
      requirePlaybackAccess(req);
      assertMediaAccess(req, req.params.mediaType);
      const library = mediaIndex.libraryForKey(req.params.mediaType);
      if (library && library.noSubtitles) {
        res.json({ enabled: false, provider: null, candidates: [] });
        return;
      }
      const mediaFile = await resolveMediaFile(mediaIndex, req.params.mediaType, req.params.id);
      const cachedMetadata = metadata && metadata.getCachedForMedia
        ? await metadata.getCachedForMedia(req.params.mediaType, mediaFile.id)
        : null;
      const result = await subtitles.search(req.params.mediaType, mediaFile, {
        language: req.query.language,
        title: stringOrNull(req.query.title),
        metadata: cachedMetadata
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post("/:mediaType/:id/subtitles/select", async (req, res, next) => {
    try {
      requireAdmin(req);
      const candidateId = stringOrNull(req.body.candidateId);
      if (!candidateId) {
        next(httpError(400, "candidateId is required"));
        return;
      }

      const mediaFile = await resolveMediaFile(mediaIndex, req.params.mediaType, req.params.id);
      const option = await subtitles.download(req.params.mediaType, mediaFile, candidateId);
      if (openMovie) {
        try {
          await openMovie.refreshVariants(req.params.mediaType, mediaFile.id);
        } catch (err) {
          logger.error(
            `[openmovie] playback variant refresh failed after subtitle download `
            + `mediaType=${req.params.mediaType} id=${mediaFile.id} message="${err.message}"`,
            err
          );
        }
      }
      res.json({
        ok: true,
        subtitle: option
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/:mediaType/:id/pregenerate", async (req, res, next) => {
    try {
      requireAdmin(req);
      const mediaFile = await resolveMediaFile(mediaIndex, req.params.mediaType, req.params.id);
      const stream = await hls.prepare(mediaFile, {
        mediaType: req.params.mediaType,
        mediaId: req.params.id,
        audio: req.body.audio,
        subtitle: req.body.subtitle,
        audioChannels: req.body.audioChannels || req.body.audioMode || req.body.channelMode,
        quality: req.body.quality
      });

      res.json({
        ok: true,
        cacheKey: stream.cacheKey,
        playlistPath: stream.playlistPath
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
};

async function collectShared(sharing, req, progress, endpoint, query, field, requestedLibrary = "") {
  const libraries = await sharing.availableLibraries(req);
  const selected = requestedLibrary ? libraries.filter(({ library }) => library.key === requestedLibrary) : libraries;
  const pages = await Promise.all(selected.map(async (entry) => {
    try {
      const data = await readShared(sharing, req, entry, "catalog", endpoint, progress, query);
      return data[field];
    } catch (err) {
      if (![401, 404, 502, 503].includes(err.status)) throw err;
      return [];
    }
  }));
  return pages.flat();
}

async function itemsForCategory(mediaIndex, category, indexedCollection = null) {
  if (category.kind === "movie") {
    const collection = indexedCollection || await mediaIndex.loadCollection(category.collection, "movies");
    return collection.items.map((movie) => movieCatalogItem(category, movie));
  }

  if (category.kind === "track") {
    const collection = indexedCollection || await mediaIndex.loadCollection(category.collection, "music");
    const tracks = collection.tracks || Object.values(collection.tracksById || {});
    return tracks.map((track) => ({
      id: track.id,
      mediaType: category.mediaType,
      category: category.title,
      itemType: "track",
      title: track.title,
      subtitle: `${track.artistName} - ${track.albumName}`,
      artistId: track.artistId,
      artistName: track.artistName,
      albumArtist: track.albumArtist || track.artistName,
      albumId: track.albumId,
      albumName: track.albumName,
      disc: track.disc,
      track: track.track,
      filePath: track.filePath,
      addedAtMs: track.addedAtMs || track.mtimeMs || 0,
      searchText: `${track.artistName} ${(track.artists || []).join(" ")} ${track.albumArtist || ""} ${track.albumName} ${track.title}`,
      fallbackSearchText: `${track.artistName} ${(track.artists || []).join(" ")} ${track.albumArtist || ""} ${track.albumName} ${track.title}`
    }));
  }
  if (category.kind === "image") {
    const collection = indexedCollection || await mediaIndex.loadCollection(category.collection, "images");
    return collection.items.map((image) => ({
      id: image.id,
      mediaType: category.mediaType,
      category: category.title,
      itemType: "image",
      title: image.title,
      subtitle: image.folder || image.filename,
      filePath: image.filePath,
      addedAtMs: image.addedAtMs || image.mtimeMs || 0,
      searchText: image.title,
      fallbackSearchText: image.title
    }));
  }

  const collection = indexedCollection || await mediaIndex.loadCollection(category.collection, "tv");
  const episodeRows = collection.episodes || collection.shows.flatMap((show) => show.seasons.flatMap((season) => season.episodes));
  const episodes = episodeRows.map((episode) => ({
    id: episode.id,
    mediaType: category.mediaType,
    category: category.title,
    title: episode.title || episode.filename,
    subtitle: `${episode.showName} S${pad(episode.season)}E${pad(episode.episode)}`,
    showId: episode.showId,
    showName: episode.showName,
    season: episode.season,
    episode: episode.episode,
    filePath: episode.filePath,
    localThumbnail: Boolean(category.localThumbnails),
    addedAtMs: episode.addedAtMs || episode.mtimeMs || 0,
    searchText: uniqueText([
      episode.showName,
      episodeNumberSearchText(episode)
    ]).join(" "),
    fallbackSearchText: ""
  }));

  return episodes;
}

async function searchItemsForCategory(mediaIndex, category, query, metadataIds) {
  const collection = await mediaIndex.searchCollection(category.collection, query, metadataIds);
  if (category.kind === "movie" || category.kind === "image") {
    return itemsForCategory(mediaIndex, category, collection);
  }
  if (category.kind === "track") {
    return [
      ...await libraryItemsForCategory(mediaIndex, category, collection),
      ...await musicAlbumItems(mediaIndex, category, collection),
      ...await itemsForCategory(mediaIndex, category, collection)
    ];
  }

  return [
    ...await libraryItemsForCategory(mediaIndex, category, collection),
    ...await itemsForCategory(mediaIndex, category, collection)
  ];
}

async function musicAlbumItems(mediaIndex, category, indexedCollection = null) {
  const collection = indexedCollection || await mediaIndex.loadCollection(category.collection, "music");
  if (collection.albums) {
    return collection.albums.map((album) => ({
      id: album.id,
      mediaType: category.mediaType,
      category: category.title,
      itemType: "album",
      kind: "album",
      title: album.name,
      subtitle: `${album.artistName} - ${album.trackCount} tracks`,
      artistId: album.artistId,
      artistName: album.artistName,
      albumId: album.id,
      albumName: album.name,
      metadataId: album.metadataId,
      metadataIds: album.metadataId ? [album.metadataId] : [],
      addedAtMs: album.addedAtMs || 0,
      searchText: `${album.artistName} ${album.name}`,
      fallbackSearchText: `${album.artistName} ${album.name}`
    }));
  }
  return collection.artists.flatMap((artist) => artist.albums.map((album) => ({
    id: album.id,
    mediaType: category.mediaType,
    category: category.title,
    itemType: "album",
    kind: "album",
    title: album.name,
    subtitle: `${artist.name} - ${album.tracks.length} tracks`,
    artistId: artist.id,
    artistName: artist.name,
    albumId: album.id,
    albumName: album.name,
    metadataId: album.tracks[0] ? album.tracks[0].id : null,
    metadataIds: album.tracks.map((track) => track.id),
    addedAtMs: album.tracks.reduce((latest, track) => Math.max(latest, track.addedAtMs || track.mtimeMs || 0), 0),
    searchText: `${artist.name} ${album.name}`,
    fallbackSearchText: `${artist.name} ${album.name}`
  })));
}

async function libraryItemsForCategory(mediaIndex, category, indexedCollection = null) {
  if (category.kind === "movie" || category.kind === "image") {
    return itemsForCategory(mediaIndex, category, indexedCollection);
  }

  if (category.kind === "track") {
    const collection = indexedCollection || await mediaIndex.loadCollection(category.collection, "music");
    return collection.artists.map((artist) => {
      const tracks = (artist.albums || []).flatMap((album) => album.tracks);
      const albumCount = artist.albumCount === undefined ? artist.albums.length : artist.albumCount;
      const trackCount = artist.trackCount === undefined ? tracks.length : artist.trackCount;
      return {
        id: artist.id,
        mediaType: category.mediaType,
        category: category.title,
        itemType: "artist",
        kind: "artist",
        title: artist.name,
        subtitle: `${albumCount} albums - ${trackCount} tracks`,
        artistId: artist.id,
        artistName: artist.name,
        metadataId: artist.id,
        metadataIds: tracks.map((track) => track.id),
        addedAtMs: artist.addedAtMs || tracks.reduce((latest, track) => Math.max(latest, track.addedAtMs || track.mtimeMs || 0), 0),
        searchText: artist.name,
        fallbackSearchText: artist.name
      };
    });
  }

  const collection = indexedCollection || await mediaIndex.loadCollection(category.collection, "tv");
  const shows = collection.shows.map((show) => {
    const episodes = (show.seasons || []).flatMap((season) => season.episodes);
    const seasonCount = show.seasonCount === undefined ? show.seasons.length : show.seasonCount;
    const episodeCount = show.episodeCount === undefined ? episodes.length : show.episodeCount;
    const firstEpisode = episodes[0] || null;
    const addedAtMs = episodes.reduce((latest, episode) => Math.max(latest, episode.addedAtMs || episode.mtimeMs || 0), 0);
    return {
      id: show.id,
      mediaType: category.mediaType,
      category: category.title,
      itemType: "show",
      kind: "show",
      title: show.name,
      subtitle: `${seasonCount} seasons - ${episodeCount} episodes`,
      showId: show.id,
      showName: show.name,
      metadataId: show.metadataId || (firstEpisode ? firstEpisode.id : null),
      metadataIds: uniqueText([
        show.metadataId,
        ...episodes.map((episode) => episode.id)
      ]),
      addedAtMs: show.addedAtMs || addedAtMs,
      localThumbnail: Boolean(category.localThumbnails),
      searchText: "",
      fallbackSearchText: show.name
    };
  });
  return shows;
}

function itemFromMediaFile(mediaType, mediaFile) {
  if (!mediaFile) {
    return null;
  }
  return {
    id: mediaFile.id,
    mediaType,
    title: mediaFile.title || mediaFile.filename,
    showId: mediaFile.showId,
    showName: mediaFile.showName,
    season: mediaFile.season,
    episode: mediaFile.episode,
    artistId: mediaFile.artistId,
    artistName: mediaFile.artistName,
    albumArtist: mediaFile.albumArtist || mediaFile.artistName,
    albumId: mediaFile.albumId,
    albumName: mediaFile.albumName,
    disc: mediaFile.disc,
    track: mediaFile.track,
    itemType: mediaFile.artistId ? "track" : undefined,
    subtitle: mediaFile.artistName
      ? `${mediaFile.artistName} - ${mediaFile.albumName}`
      : mediaFile.showName
      ? `${mediaFile.showName} S${pad(mediaFile.season)}E${pad(mediaFile.episode)}`
      : mediaFile.year ? String(mediaFile.year) : mediaFile.filename
  };
}

function randomItems(items, limit) {
  return [...items]
    .map((item) => ({ item, sort: Math.random() }))
    .sort((a, b) => a.sort - b.sort)
    .slice(0, limit)
    .map(({ item }) => item);
}

async function homeRowForCategory({ category, mediaIndex, metadata, progress, req, mode, offset, limit, seed }) {
  let allItems;
  let total;
  let totalItems;
  if (mode === "recent" && !category.folderBrowser && mediaIndex.databaseBacked) {
    const candidates = await recentHomeCandidates(mediaIndex, category, offset, limit);
    allItems = candidates.items;
    total = candidates.total;
    totalItems = candidates.totalItems;
  } else {
    const collection = await mediaIndex.loadCollection(category.collection);
    allItems = category.folderBrowser
      ? rootMediaFolderItems(category, collection.items, authContext(req))
      : await itemsForCategory(mediaIndex, category, collection);
    total = category.kind === "episode" ? collection.shows.length : allItems.length;
    totalItems = allItems.length;
  }
  const page = await homePageItems({
    allItems,
    totalItems,
    category,
    mediaIndex,
    metadata,
    progress,
    req,
    mode,
    offset,
    limit,
    seed
  });

  return {
    key: category.key,
    title: category.title,
    type: category.type,
    total,
    offset,
    nextOffset: offset + page.items.length,
    hasMore: page.hasMore,
    items: page.items
  };
}

async function recentHomeCandidates(mediaIndex, category, offset, limit) {
  const requiredDisplayItems = offset + limit + 1;
  let candidateLimit = category.kind === "episode"
    ? Math.max(requiredDisplayItems * 20, 72) : requiredDisplayItems;
  const items = [];
  while (true) {
    const page = await mediaIndex.loadRecentCollection(category.collection, candidateLimit - items.length, items.length);
    const additionalItems = await itemsForCategory(mediaIndex, category, page.collection);
    for (const item of additionalItems) items.push(item);
    if (category.kind !== "episode" || candidateLimit >= page.totalItems
      || additionalItems.length === 0 || bundleRecentEpisodes(items).length >= requiredDisplayItems) {
      return { items, total: page.total, totalItems: page.totalItems };
    }
    candidateLimit = Math.min(page.totalItems, candidateLimit * 2);
  }
}

async function homePageItems({ allItems, totalItems, category, mediaIndex, metadata, progress, req, mode, offset, limit, seed }) {
  if (mode === "random") {
    const candidates = seededRandomItems(allItems, seed).slice(offset, offset + limit + 1);
    const enriched = await withCatalogState(candidates, metadata, progress, mediaIndex, req);
    const items = enriched.slice(0, limit);
    return {
      items,
      hasMore: items.length > 0 && (enriched.length > limit || offset + candidates.length < allItems.length)
    };
  }

  const ordered = recentlyAddedItems(allItems, allItems.length);
  if (category.kind !== "episode") {
    const candidates = ordered.slice(offset, offset + limit + 1);
    const enriched = await withCatalogState(candidates, metadata, progress, mediaIndex, req);
    const items = enriched.slice(0, limit);
    return {
      items,
      hasMore: items.length > 0 && (enriched.length > limit || offset + candidates.length < totalItems)
    };
  }

  const requiredDisplayItems = offset + limit + 1;
  let candidateLimit = Math.min(ordered.length, Math.max(requiredDisplayItems * 20, 72));
  while (candidateLimit < ordered.length
    && bundleRecentEpisodes(ordered.slice(0, candidateLimit)).length < requiredDisplayItems) {
    candidateLimit = Math.min(ordered.length, candidateLimit * 2);
  }
  const enriched = await withCatalogState(
    ordered.slice(0, candidateLimit),
    metadata,
    progress,
    mediaIndex,
    req
  );
  const displayItems = bundleRecentEpisodes(enriched);
  const items = displayItems.slice(offset, offset + limit);
  return {
    items,
    hasMore: items.length > 0 && (displayItems.length > offset + limit || candidateLimit < totalItems)
  };
}

function seededRandomItems(items, seed) {
  return [...items]
    .map((item) => ({
      item,
      sort: deterministicHomeScore(seed, `${item.mediaType || ""}:${item.id || item.filePath || item.title || ""}`)
    }))
    .sort((a, b) => a.sort - b.sort || String(a.item.title || "").localeCompare(String(b.item.title || "")))
    .map(({ item }) => item);
}

function deterministicHomeScore(seed, value) {
  const text = `${seed}\0${value}`;
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function recentlyAddedItems(items, limit) {
  return [...items]
    .sort((a, b) => (b.addedAtMs || 0) - (a.addedAtMs || 0) || a.title.localeCompare(b.title))
    .slice(0, limit);
}

function bundleRecentEpisodes(items) {
  const groups = new Map();
  const groupedEpisodeKeys = new Set();
  for (const item of items) {
    if (!isEpisodeCatalogItem(item) || !item.showId) {
      continue;
    }
    const key = `${item.mediaType}:${item.showId}`;
    const group = groups.get(key) || {
      key,
      items: [],
      latestAddedAtMs: 0
    };
    group.items.push(item);
    group.latestAddedAtMs = Math.max(group.latestAddedAtMs, item.addedAtMs || 0);
    groups.set(key, group);
  }

  const bundles = new Map();
  for (const group of groups.values()) {
    if (group.items.length < 2) {
      continue;
    }
    for (const item of group.items) {
      groupedEpisodeKeys.add(`${item.mediaType}:${item.id}`);
    }
    const newest = [...group.items].sort((a, b) => (b.addedAtMs || 0) - (a.addedAtMs || 0))[0];
    const newCount = group.items.filter((item) => !isWatchedProgress(item.progress)).length;
    bundles.set(group.key, {
      id: newest.showId,
      mediaType: newest.mediaType,
      category: newest.category,
      itemType: "episode-bundle",
      kind: "show",
      title: newest.showName || newest.title,
      subtitle: newCount > 0
        ? `${newCount} new episode${newCount === 1 ? "" : "s"}`
        : `${group.items.length} recent episodes`,
      showId: newest.showId,
      showName: newest.showName,
      posterUrl: newest.seasonPosterUrl || newest.posterUrl || null,
      thumbnailUrl: null,
      seasonPosterUrl: newest.seasonPosterUrl || null,
      addedAtMs: group.latestAddedAtMs,
      newEpisodeCount: newCount,
      bundledEpisodeCount: group.items.length,
      bundledEpisodeIds: group.items.map((item) => item.id),
      bundledWatchedEpisodeIds: group.items.filter((item) => isWatchedProgress(item.progress)).map((item) => item.id),
      searchText: newest.showName || newest.title,
      fallbackSearchText: newest.showName || newest.title
    });
  }

  const result = [];
  const emittedBundles = new Set();
  for (const item of items) {
    const itemKey = `${item.mediaType}:${item.id}`;
    if (!groupedEpisodeKeys.has(itemKey)) {
      result.push(item);
      continue;
    }
    const bundleKey = `${item.mediaType}:${item.showId}`;
    if (emittedBundles.has(bundleKey)) {
      continue;
    }
    const bundle = bundles.get(bundleKey);
    if (bundle) {
      result.push(bundle);
      emittedBundles.add(bundleKey);
    }
  }
  return result;
}

function isWatchedProgress(progress) {
  return Boolean(progress && progress.status === "watched");
}

function homeMode(value) {
  return String(value || "").toLowerCase() === "random" ? "random" : "recent";
}

function sortLibraryItems(items, mode = "alpha", compareDates = compareAddedDates) {
  if (mode === "recent") {
    return [...items].sort((a, b) => compareDates(a, b)
      || a.title.localeCompare(b.title)
      || a.id.localeCompare(b.id));
  }

  return [...items].sort((a, b) => {
    if (a.showName || b.showName) {
      return String(a.showName || "").localeCompare(String(b.showName || ""))
        || (a.season || 0) - (b.season || 0)
        || (a.episode || 0) - (b.episode || 0)
        || a.title.localeCompare(b.title);
    }

    return a.title.localeCompare(b.title)
      || String(a.subtitle || "").localeCompare(String(b.subtitle || ""));
  });
}

function compareAddedDates(a, b) {
  return (b.addedAtMs || 0) - (a.addedAtMs || 0);
}

function compareReleaseDates(a, b) {
  return (b.releaseDate || "").localeCompare(a.releaseDate || "") || compareAddedDates(a, b);
}

async function unmatchedMetadataItems(items, metadata) {
  if (!metadata || !metadata.getCachedForMediaItems) {
    return [];
  }

  const refs = items.flatMap((item) => metadataIdsForItem(item).map((id) => ({
    mediaType: item.mediaType,
    id
  })));
  const cachedByKey = await metadata.getCachedForMediaItems(refs);

  return items.filter((item) => {
    const ids = metadataIdsForItem(item);
    if (ids.length === 0) {
      return false;
    }

    const cachedRecords = ids
      .map((id) => cachedByKey.get(`${item.mediaType}:${id}`))
      .filter(Boolean);
    return cachedRecords.length > 0 && cachedRecords.every((record) => !record.available);
  });
}

function librarySortMode(value) {
  return String(value || "").toLowerCase() === "recent" ? "recent" : "alpha";
}

function metadataFilterMode(value) {
  return String(value || "").toLowerCase() === "unmatched" ? "unmatched" : "all";
}

function offsetValue(value) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function limitValue(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) {
    return 72;
  }

  return Math.max(1, Math.min(parsed, 120));
}

function homeLimitValue(value) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? Math.max(1, Math.min(parsed, 72)) : 18;
}

function homeSeed(value) {
  const seed = String(value || "").trim();
  return /^[a-zA-Z0-9_-]{1,64}$/.test(seed)
    ? seed
    : crypto.randomBytes(12).toString("base64url");
}

function fuzzySearch(items, query) {
  if (!query) {
    return randomItems(items, items.length);
  }

  const tokens = searchTokens(query);
  return items
    .map((item) => ({ item, score: searchScore(item, tokens) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title))
    .map((entry) => entry.item);
}

function preferLocalSearchResults(items, localItems) {
  const local = searchIdentityIndex();
  const shared = searchIdentityIndex();
  for (const item of localItems) local.add(item);
  const rankedLocal = new Set(items.filter((item) => !item.shared));
  return items.flatMap((item) => {
    if (!item.shared) return [item];
    const localMatch = local.find(item);
    if (localMatch) {
      if (rankedLocal.has(localMatch)) return [];
      rankedLocal.add(localMatch);
      return [localMatch];
    }
    if (shared.find(item)) return [];
    shared.add(item);
    return [item];
  });
}

function searchIdentityIndex() {
  const matches = new Map();
  return {
    add(item) {
      const identity = searchMediaIdentity(item);
      if (identity && !matches.has(identity)) matches.set(identity, item);
    },
    find(item) {
      return matches.get(searchMediaIdentity(item));
    }
  };
}

function searchMediaIdentity(item) {
  if (!item) return null;
  const metadata = item.searchIdentity || {};
  const kind = isEpisodeCatalogItem(item) ? "episode" : item.itemType || "movie";
  if (kind === "artist" && metadata.musicEntityType !== "artist") return null;
  if (["track", "album"].includes(kind) && metadata.musicEntityType === "artist") return null;
  const metadataId = canonicalMetadataId(kind, metadata.provider, metadata.providerId);
  if (!metadataId) return null;
  if (kind === "episode") {
    const season = Number(item.season);
    const episode = Number(item.episode);
    if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode < 0) return null;
    return JSON.stringify([kind, metadataId, season, episode]);
  }
  if (kind === "track") {
    const disc = Number(item.disc || 1);
    const track = Number(item.track);
    if (!Number.isInteger(disc) || disc < 1 || !Number.isInteger(track) || track < 1) return null;
    return JSON.stringify([kind, metadataId, disc, track]);
  }
  return JSON.stringify([kind, metadataId]);
}

function parseSourceIdentity(value) {
  try {
    if (typeof value !== "string" || value.length > 180) throw new Error();
    const parts = JSON.parse(value);
    if (!Array.isArray(parts) || !["movie", "episode", "track"].includes(parts[0])
      || typeof parts[1] !== "string" || !/^[0-9a-f]{64}$/.test(parts[1])) throw new Error();
    const expectedLength = parts[0] === "movie" ? 2 : 4;
    const minimumNumber = parts[0] === "track" ? 1 : 0;
    if (parts.length !== expectedLength || parts.slice(2).some((number) => !Number.isInteger(number) || number < minimumNumber)) throw new Error();
    return JSON.stringify(parts);
  } catch {
    throw httpError(400, "Invalid media identity");
  }
}

async function catalogSourceItem({ config, mediaIndex, metadata, req }, mediaType, id) {
  const category = categoryForMediaType(config, req, mediaType);
  if (!category) throw httpError(404, "Library not found");
  const files = await mediaIndex.getMediaFiles([{ mediaType, mediaId: id }]);
  const file = files.get(`${mediaType}:${id}`);
  if (!file) throw httpError(404, "Item not found");
  const card = sourceCard(category, file);
  let [item] = await withCachedMetadata([card], metadata, authContext(req), { search: true });
  if (item && !searchMediaIdentity(item) && metadata?.getForMedia && !category.noMetadata && category.kind !== "image") {
    await metadata.getForMedia(mediaType, file);
    [item] = await withCachedMetadata([card], metadata, authContext(req), { search: true });
  }
  if (!item) throw httpError(404, "Item not found");
  return item;
}

function sourceCard(category, file) {
  return {
    ...itemFromMediaFile(category.key, file),
    category: category.title,
    localThumbnail: category.localThumbnails,
    filePath: file.filePath,
    ...(category.kind === "image" && { itemType: "image" })
  };
}

async function matchingCatalogSources({ config, mediaIndex, metadata, req }, identity) {
  const [kind, metadataId, first, second] = JSON.parse(identity);
  const categories = categoriesForRequest(config, req).filter((category) => kind === "movie"
    ? ["movie", "episode"].includes(category.kind) : category.kind === kind);
  if (!categories.length || !metadata?.cachedMetadataIdentityRefs) return [];
  const categoriesByKey = new Map(categories.map((category) => [category.key, category]));
  const refs = await metadata.cachedMetadataIdentityRefs(kind, metadataId, [...categoriesByKey.keys()]);
  const files = await mediaIndex.getMediaFiles(refs);
  if (kind === "episode") {
    // A matched show can identify its indexed episodes even before their individual metadata is cached.
    await Promise.all(refs.filter((ref) => !files.has(`${ref.mediaType}:${ref.mediaId}`)).map(async (ref) => {
      const season = await mediaIndex.getSeason(ref.mediaId, first, ref.mediaType);
      for (const episode of season?.episodes || []) {
        if (Number(episode.episode) === second) files.set(`${ref.mediaType}:${episode.id}`, episode);
      }
    }));
  }
  const candidates = [...files].flatMap(([key, file]) => {
    const category = categoriesByKey.get(key.split(":")[0]);
    if (!category) return [];
    const card = sourceCard(category, file);
    const rawKind = isEpisodeCatalogItem(card) ? "episode" : card.itemType || "movie";
    if (rawKind !== kind) return [];
    if (kind === "episode" && (Number(card.season) !== first || Number(card.episode) !== second)) return [];
    if (kind === "track" && (Number(card.disc || 1) !== first || Number(card.track) !== second)) return [];
    return [card];
  });
  const enriched = await withCachedMetadata(candidates, metadata, authContext(req), { search: true });
  return enriched.filter((item) => searchMediaIdentity(item) === identity);
}

function searchScore(item, tokens) {
  const typeBoost = searchTypeBoost(item);
  const metadataScore = weightedFuzzyScore(item.metadataTitle, tokens, 1000000);
  if (metadataScore > 0) {
    return metadataScore + typeBoost;
  }

  const aliasScore = weightedFuzzyScore((item.metadataAliases || []).join(" "), tokens, 500000);
  if (aliasScore > 0) {
    return aliasScore + typeBoost;
  }

  const canUseParsedTitle = item.itemType === "show"
    || (!item.metadataTitle && (!item.metadataAliases || item.metadataAliases.length === 0));
  if (canUseParsedTitle) {
    const fallbackScore = weightedFuzzyScore(item.fallbackSearchText, tokens, 100000);
    if (fallbackScore > 0) {
      return fallbackScore + typeBoost;
    }
  }

  const textScore = fuzzyScore(String(item.searchText || "").toLowerCase(), tokens);
  return textScore > 0 ? textScore + typeBoost : 0;
}

function searchTypeBoost(item) {
  if (item.itemType === "artist") {
    return 3000000;
  }
  if (item.itemType === "show") {
    return 2000000;
  }
  return 0;
}

function weightedFuzzyScore(text, tokens, boost) {
  const score = fuzzyScore(String(text || "").toLowerCase(), tokens);
  return score > 0 ? score + boost : 0;
}

function fuzzyScore(text, tokens) {
  const normalized = normalizeSearchText(text);
  if (!normalized || tokens.length === 0) {
    return 0;
  }

  const words = normalized.split(" ");
  let score = 0;
  for (const token of tokens) {
    const tokenScore = tokenWordScore(words, token);
    if (tokenScore === 0) {
      return 0;
    }

    score += tokenScore;
  }

  const phrase = tokens.join(" ");
  if (normalized.includes(phrase)) {
    score += phrase.length * 10;
  }
  return score;
}

function tokenWordScore(words, token) {
  if (words.includes(token)) {
    return token.length * 8;
  }

  if (token.length >= 2 && words.some((word) => word.startsWith(token))) {
    return token.length * 5;
  }

  if (token.length >= 3 && words.some((word) => word.includes(token))) {
    return token.length * 3;
  }

  return 0;
}

function groupMetadataIds(refs) {
  const grouped = new Map();
  for (const ref of refs || []) {
    const ids = grouped.get(ref.mediaType) || [];
    ids.push(ref.id);
    grouped.set(ref.mediaType, ids);
  }
  return grouped;
}

function searchRequestClosed(req, res) {
  return Boolean(req.aborted || res.destroyed);
}

function pad(value) {
  return String(value || 0).padStart(2, "0");
}

function stringOrNull(value) {
  const text = String(value || "").trim();
  return text || null;
}

async function withCachedMetadata(items, metadata, authContextValue, { search = false } = {}) {
  if (!metadata || !metadata.getCachedForMediaItems) {
    return items;
  }

  const metadataItems = items.filter((item) => (search || !item.localThumbnail)
    && !["image", "image-folder", "media-folder", "playlist"].includes(item.itemType));
  const refs = metadataItems.flatMap((item) => uniqueText([
    ...metadataIdsForItem(item),
    item.showId
  ]).map((id) => ({
    mediaType: item.mediaType,
    id
  })));
  const cachedByKey = await metadata.getCachedForMediaItems(refs);
  const showPosterRecords = new Map();
  for (const item of metadataItems) {
    if (!item.showId) {
      continue;
    }
    const showKey = `${item.mediaType}:${item.showId}`;
    if (showPosterRecords.has(showKey)) {
      continue;
    }
    const record = uniqueText([
      item.showId,
      ...metadataIdsForItem(item)
    ])
      .map((id) => cachedByKey.get(`${item.mediaType}:${id}`))
      .find((entry) => entry && entry.available && entry.posterFilename);
    if (record) {
      showPosterRecords.set(showKey, record);
    }
  }
  const auth = typeof authContextValue === "object"
    ? authContextValue
    : { token: authContextValue, paramName: "authToken" };
  return items.map((item) => {
    if (["image-folder", "media-folder", "playlist"].includes(item.itemType)) {
      return item;
    }
    if (item.itemType === "image") {
      return {
        ...item,
        thumbnailUrl: authenticatedImageUrl(item.mediaType, item.id, auth)
      };
    }
    if (item.localThumbnail) {
      const record = cachedByKey.get(`${item.mediaType}:${item.id}`);
      const series = isEpisodeCatalogItem(item) && cachedByKey.get(`${item.mediaType}:${item.showId}`);
      return {
        ...item,
        ...(search && { searchIdentity: catalogSearchMetadata(record?.providerId ? record : series) }),
        thumbnailUrl: thumbnailUrlForItem(item, auth)
      };
    }
    const episodeItem = isEpisodeCatalogItem(item);
    const episodeRecord = episodeItem
      ? cachedByKey.get(`${item.mediaType}:${item.id}`)
      : null;
    if (episodeRecord && episodeRecord.episodeMatched === false) {
      return null;
    }
    const metadataLookupEnabled = Boolean(metadata.config && metadata.config.enabled);
    const showKey = item.showId ? `${item.mediaType}:${item.showId}` : null;
    const directSeriesRecord = showKey ? cachedByKey.get(showKey) : null;
    const seriesRecord = directSeriesRecord && directSeriesRecord.available && directSeriesRecord.posterFilename
      ? directSeriesRecord
      : (showKey && showPosterRecords.get(showKey)) || null;
    const seriesSearchRecord = directSeriesRecord && directSeriesRecord.available
      ? directSeriesRecord
      : seriesRecord;
    const seriesPosterUrl = seriesRecord && seriesRecord.available && seriesRecord.posterFilename
      ? metadata.posterUrl(seriesRecord.posterFilename, auth.token, auth.paramName)
      : null;
    const thumbnailUrl = episodeItem && metadataLookupEnabled
      ? metadata.thumbnailUrl(item.mediaType, item.id, auth.token, auth.paramName)
      : item.thumbnailUrl;
    const seasonPosterUrl = episodeItem && Number(item.season) !== 0 && metadataLookupEnabled
      ? metadata.seasonPosterUrl(item.mediaType, item.id, auth.token, auth.paramName)
      : seriesPosterUrl;
    const cachedRecords = metadataIdsForItem(item)
      .map((id) => cachedByKey.get(`${item.mediaType}:${id}`))
      .filter((record) => record && record.available);
    const cached = cachedRecords[0];
    const posterRecord = cachedRecords.find((record) => record.posterFilename);
    const searchRecord = item.itemType === "artist"
      ? cachedRecords.find((record) => record.musicEntityType === "artist")
      : cached?.providerId ? cached : episodeItem ? seriesSearchRecord : cached;
    if (!cached || !cached.available) {
      return {
        ...item,
        ...(search && { searchIdentity: catalogSearchMetadata(searchRecord) }),
        posterUrl: seriesPosterUrl || item.posterUrl,
        thumbnailUrl,
        seasonPosterUrl
      };
    }

    const title = ["artist", "album"].includes(item.itemType) ? item.title : cached.title || item.title;
    return {
      ...item,
      title,
      subtitle: !item.showId && !item.itemType && cached.releaseYear ? String(cached.releaseYear) : item.subtitle,
      ...(search && { searchIdentity: catalogSearchMetadata(searchRecord) }),
      metadataTitle: item.itemType === "artist" ? item.title : cached.title || null,
      metadataAliases: item.itemType === "artist" ? [] : cached.aliases || [],
      posterUrl: seriesPosterUrl || (posterRecord ? metadata.posterUrl(posterRecord.posterFilename, auth.token, auth.paramName) : item.posterUrl),
      thumbnailUrl,
      seasonPosterUrl,
      searchText: uniqueText([
        ...(episodeItem ? [
          seriesSearchRecord && seriesSearchRecord.title,
          ...(seriesSearchRecord && seriesSearchRecord.aliases || []),
          cached.title,
          ...(cached.aliases || [])
        ] : []),
        item.searchText
      ]).join(" ")
    };
  });
}

function catalogSearchMetadata(record) {
  return record?.available && record.providerId ? {
    provider: record.provider,
    providerId: record.providerId,
    musicEntityType: record.musicEntityType || null
  } : null;
}

async function withCatalogState(items, metadata, progress, mediaIndex, req) {
  const withMetadata = (await withCachedMetadata(items, metadata, authContext(req))).filter(Boolean);
  return withPlaybackProgress(withMetadata, progress, mediaIndex, req);
}

async function withPlaybackProgress(items, progress, mediaIndex, req) {
  if (req.authMode === "library-view" || !progress || !progress.getMany) {
    return items;
  }

  const refs = items
    .filter((item) => tracksProgressForItem(mediaIndex, item))
    .map((item) => ({ mediaType: item.mediaType, mediaId: item.id }));
  if (refs.length === 0) {
    return items;
  }

  const records = await progress.getMany(progressUserId(req), refs);
  return items.map((item) => {
    const itemProgress = records.get(`${item.mediaType}:${item.id}`);
    return itemProgress ? { ...item, progress: itemProgress } : item;
  });
}

function tracksProgressForItem(mediaIndex, item) {
  if (!item || !item.mediaType || !item.id) {
    return false;
  }
  if (["show", "artist", "album", "image", "image-folder", "media-folder", "playlist"].includes(item.itemType)) {
    return false;
  }
  const library = mediaIndex.libraryForKey(item.mediaType);
  return Boolean(library && library.trackProgress !== false && library.type !== "images");
}

function isEpisodeCatalogItem(item) {
  return item
    && item.itemType !== "show"
    && item.showId
    && item.season !== null
    && item.season !== undefined
    && item.episode !== null
    && item.episode !== undefined;
}

function progressUserId(req) {
  return req.progressUserId || req.user && req.user.id || "global";
}

function metadataIdsForItem(item) {
  if (item && item.itemType === "show") {
    return uniqueText([
      item.id,
      item.metadataId,
      ...(Array.isArray(item.metadataIds) ? item.metadataIds : [])
    ]);
  }
  return uniqueText([
    item.metadataId,
    item.id,
    ...(Array.isArray(item.metadataIds) ? item.metadataIds : [])
  ]);
}

function episodeNumberSearchText(item) {
  if (item.season === null || item.season === undefined || item.episode === null || item.episode === undefined) {
    return "";
  }

  const season = Number.parseInt(item.season, 10);
  const episode = Number.parseInt(item.episode, 10);
  if (!Number.isFinite(season) || !Number.isFinite(episode)) {
    return "";
  }

  return uniqueText([
    `S${pad(season)}E${pad(episode)}`,
    `S${season}E${episode}`,
    `${season}x${episode}`,
    `${pad(season)}x${pad(episode)}`,
    `${season}${pad(episode)}`,
    `season ${season} episode ${episode}`,
    `season ${pad(season)} episode ${pad(episode)}`,
    `episode ${episode}`,
    `episode ${pad(episode)}`
  ]).join(" ");
}

function uniqueText(values) {
  const seen = new Set();
  return values
    .map((value) => String(value || "").trim())
    .filter((value) => {
      const key = value.toLowerCase();
      if (!value || seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
}

function categoriesForRequest(config, req) {
  return config.libraries
    .filter((library) => canAccessLibrary(req, library.key))
    .map((library) => ({
      key: library.key,
      mediaType: library.key,
      title: library.title,
      type: library.type,
      collection: library.key,
      kind: library.type === "tv" ? "episode" : library.type === "music" ? "track" : library.type === "images" ? "image" : "movie",
      localThumbnails: Boolean(library.localThumbnails),
      noMetadata: Boolean(library.noMetadata),
      noSubtitles: Boolean(library.noSubtitles),
      path: library.path,
      folderBrowser: library.rawType === "yt-dlp"
    }));
}

function categoryForMediaType(config, req, mediaType) {
  return categoriesForRequest(config, req).find((entry) => entry.mediaType === mediaType) || null;
}

function assertMediaAccess(req, mediaType) {
  if (!canAccessLibrary(req, mediaType)) {
    throw httpError(404, "Library not found");
  }
}

function requireAdmin(req) {
  if (req.authMode !== "admin") {
    throw httpError(403, "Admin access required");
  }
}

function requireMetadataManagement(req) {
  const permissions = req.user && req.user.permissions || {};
  if (req.authMode !== "admin" && !permissions.canManageMetadata) {
    throw httpError(403, "Metadata management access required");
  }
}

function requireCopyStreamPermission(req) {
  const permissions = req.user && req.user.permissions || {};
  if (!req.user || (!permissions.isAdmin && !permissions.canCopyStreamUrls)) {
    throw httpError(403, "Copy stream URL access required");
  }
}

function requirePlaybackAccess(req) {
  if (req.authMode === "library-view") {
    throw httpError(403, "Playback is not available through a library view link");
  }
}

function sanitizeLibraryViewResponse(value) {
  if (Array.isArray(value)) {
    return value.map(sanitizeLibraryViewResponse);
  }
  if (!value || typeof value !== "object" || Buffer.isBuffer(value)) {
    return value;
  }
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !LIBRARY_VIEW_BLOCKED_FIELDS.has(key))
    .map(([key, entry]) => [key, sanitizeLibraryViewResponse(entry)]));
}

function librarySkipsMetadata(mediaIndex, mediaType) {
  const library = mediaIndex.libraryForKey(mediaType);
  return Boolean(library && (library.noMetadata || library.type === "images"));
}

function authenticatedImageUrl(mediaType, mediaId, auth) {
  const params = new URLSearchParams({ [auth.paramName]: auth.token });
  return `/api/catalog/${encodeURIComponent(mediaType)}/${encodeURIComponent(mediaId)}/image?${params.toString()}`;
}

function imageFolderItems(category, items, currentFolder, auth) {
  const folders = new Map();
  const directImages = [];
  for (const item of items) {
    const itemFolder = normalizeCatalogFolder(item.folder);
    if (itemFolder === currentFolder) {
      directImages.push(imageCatalogItem(category, item));
      continue;
    }

    const prefix = currentFolder ? `${currentFolder}/` : "";
    if (!itemFolder.startsWith(prefix)) {
      continue;
    }
    const remainder = itemFolder.slice(prefix.length);
    const childName = remainder.split("/")[0];
    if (!childName) {
      continue;
    }
    const folderPath = prefix + childName;
    const folder = folders.get(folderPath) || {
      id: `folder:${folderPath}`,
      mediaType: category.mediaType,
      category: category.title,
      itemType: "image-folder",
      title: childName,
      folderPath,
      imageCount: 0,
      addedAtMs: 0,
      collageImageIds: []
    };
    folder.imageCount += 1;
    folder.addedAtMs = Math.max(folder.addedAtMs, item.addedAtMs || item.mtimeMs || 0);
    if (folder.collageImageIds.length < 4) {
      folder.collageImageIds.push(item.id);
    }
    folders.set(folderPath, folder);
  }

  return {
    folders: [...folders.values()].map((folder) => {
      const { collageImageIds, ...publicFolder } = folder;
      return {
        ...publicFolder,
        collageUrl: authenticatedImageCollageUrl(category.mediaType, folder.folderPath, collageImageIds, auth),
        subtitle: `${folder.imageCount} image${folder.imageCount === 1 ? "" : "s"}`,
        searchText: folder.title,
        fallbackSearchText: folder.title
      };
    }),
    images: directImages
  };
}

function rootMediaFolderItems(category, items, auth) {
  const browser = mediaFolderItems(category, items, "", auth);
  return [...browser.folders, ...browser.items];
}

function randomFolderItem(items, query) {
  const excludeId = String(query.exclude || "").trim();
  const candidates = items.length > 1 ? items.filter((item) => item.id !== excludeId) : items;
  return candidates.length > 0 ? candidates[crypto.randomInt(candidates.length)] : null;
}

function recentFolderItem(items, query) {
  const ordered = sortLibraryItems(items, "recent", compareReleaseDates);
  const afterId = String(query.after || "").trim();
  if (!afterId) {
    return ordered[0] || null;
  }

  const currentIndex = ordered.findIndex((item) => item.id === afterId);
  return currentIndex >= 0 ? ordered[currentIndex + 1] || null : null;
}

function mediaFolderItems(category, items, currentFolder, auth) {
  const folders = new Map();
  const directItems = [];
  for (const item of items) {
    const itemFolder = catalogFolderForMedia(category, item);
    if (itemFolder === currentFolder) {
      directItems.push({
        ...movieCatalogItem(category, item),
        releaseDate: releaseDateFromFilename(item.filename),
        ...(currentFolder ? {
          shuffleCollection: {
            type: "folder",
            id: currentFolder,
            title: path.basename(currentFolder)
          }
        } : {})
      });
      continue;
    }

    const prefix = currentFolder ? `${currentFolder}/` : "";
    if (!itemFolder.startsWith(prefix)) {
      continue;
    }
    const childName = itemFolder.slice(prefix.length).split("/")[0];
    if (!childName) {
      continue;
    }
    const folderPath = prefix + childName;
    const folder = folders.get(folderPath) || {
      id: `folder:${folderPath}`,
      mediaType: category.mediaType,
      category: category.title,
      itemType: "playlist",
      title: childName,
      folderPath,
      itemCount: 0,
      addedAtMs: 0,
      releaseDate: null,
      itemIds: []
    };
    folder.itemCount += 1;
    folder.addedAtMs = Math.max(folder.addedAtMs, item.addedAtMs || item.mtimeMs || 0);
    const releaseDate = releaseDateFromFilename(item.filename);
    if (releaseDate && releaseDate > (folder.releaseDate || "")) {
      folder.releaseDate = releaseDate;
    }
    folder.itemIds.push(item.id);
    folders.set(folderPath, folder);
  }

  return {
    folders: [...folders.values()].map((folder) => {
      const { itemIds, ...publicFolder } = folder;
      const collageItemIds = stableFolderSample(folder.folderPath, itemIds, 4);
      return {
        ...publicFolder,
        subtitle: `${folder.itemCount} video${folder.itemCount === 1 ? "" : "s"}`,
        collageUrl: authenticatedMediaFolderCollageUrl(category.mediaType, folder.folderPath, collageItemIds, auth),
        searchText: folder.title,
        fallbackSearchText: folder.title
      };
    }),
    items: directItems
  };
}

function releaseDateFromFilename(filename) {
  const match = /^(\d{4}-\d{2}-\d{2}) - /.exec(filename);
  if (!match) return null;

  const date = new Date(match[1]);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === match[1] ? match[1] : null;
}

function catalogFolderForMedia(category, item) {
  const relativeDirectory = path.relative(category.path, path.dirname(item.filePath));
  return relativeDirectory && relativeDirectory !== "." ? normalizeCatalogFolder(relativeDirectory) : "";
}

function mediaIsInFolder(category, item, folder) {
  const itemFolder = catalogFolderForMedia(category, item);
  return itemFolder === folder || itemFolder.startsWith(`${folder}/`);
}

function stableFolderSample(folder, itemIds, limit) {
  return [...itemIds]
    .sort((left, right) => createId(`${folder}:${left}`).localeCompare(createId(`${folder}:${right}`)))
    .slice(0, limit);
}

function movieCatalogItem(category, movie) {
  return {
    id: movie.id,
    mediaType: category.mediaType,
    category: category.title,
    title: movie.title,
    subtitle: movie.year ? String(movie.year) : movie.filename,
    filePath: movie.filePath,
    localThumbnail: Boolean(category.localThumbnails),
    addedAtMs: movie.addedAtMs || movie.mtimeMs || 0,
    searchText: "",
    fallbackSearchText: movie.title
  };
}

function imageCatalogItem(category, image) {
  return {
    id: image.id,
    mediaType: category.mediaType,
    category: category.title,
    itemType: "image",
    title: image.title,
    subtitle: image.filename,
    filePath: image.filePath,
    addedAtMs: image.addedAtMs || image.mtimeMs || 0,
    searchText: image.title,
    fallbackSearchText: image.title
  };
}

function normalizeCatalogFolder(value) {
  const parts = String(value || "")
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part && part !== ".");
  if (parts.includes("..")) {
    throw httpError(400, "Invalid folder");
  }
  return parts.join("/");
}

function parentCatalogFolder(folder) {
  const parts = normalizeCatalogFolder(folder).split("/").filter(Boolean);
  parts.pop();
  return parts.join("/");
}

function imageIsInFolder(item, folder) {
  const itemFolder = normalizeCatalogFolder(item.folder);
  return itemFolder === folder || itemFolder.startsWith(`${folder}/`);
}

function authenticatedImageCollageUrl(mediaType, folder, imageIds, auth) {
  const params = new URLSearchParams({ folder, images: imageIds.join(","), [auth.paramName]: auth.token });
  return `/api/catalog/libraries/${encodeURIComponent(mediaType)}/image-folder-collage?${params.toString()}`;
}

function authenticatedMediaFolderCollageUrl(mediaType, folder, itemIds, auth) {
  const params = new URLSearchParams({ folder, items: itemIds.join(","), [auth.paramName]: auth.token });
  return `/api/catalog/libraries/${encodeURIComponent(mediaType)}/media-folder-collage?${params.toString()}`;
}

async function resolveMetadataTarget(mediaIndex, mediaType, id) {
  const library = mediaIndex.libraryForKey(mediaType);
  if (!library) {
    throw httpError(404, "Library not found");
  }

  if (library.type === "images") {
    throw httpError(400, "Image libraries do not use metadata matching");
  }

  if (library.type === "music") {
    const track = await resolveMediaFile(mediaIndex, mediaType, id);
    return {
      mediaFile: track,
      publicTarget: {
        id: track.id,
        type: "track",
        title: track.title,
        artistName: track.artistName,
        albumName: track.albumName
      }
    };
  }

  if (library.type !== "tv") {
    const mediaFile = await resolveMediaFile(mediaIndex, mediaType, id);
    return {
      mediaFile,
      publicTarget: {
        id: mediaFile.id,
        type: "movie",
        title: mediaFile.title || mediaFile.filename
      }
    };
  }

  const episode = await mediaIndex.getEpisode(id, library.key);
  if (episode) {
    return {
      mediaFile: episode,
      publicTarget: {
        id: episode.id,
        type: "episode",
        title: episode.title || episode.filename,
        showId: episode.showId,
        showName: episode.showName
      }
    };
  }

  const looseItem = await mediaIndex.getMovie(id, library.key);
  if (looseItem) {
    return {
      mediaFile: looseItem,
      publicTarget: {
        id: looseItem.id,
        type: "movie",
        title: looseItem.title || looseItem.filename
      }
    };
  }

  const show = await mediaIndex.getShow(id, library.key);
  const episodes = show && show.seasons
    .flatMap((season) => season.episodes || [])
    .sort((a, b) => (a.season || 0) - (b.season || 0) || (a.episode || 0) - (b.episode || 0) || a.filename.localeCompare(b.filename));
  const firstEpisode = episodes && episodes[0];
  if (!firstEpisode) {
    throw httpError(404, `${library.title} show not found`);
  }

  return {
    mediaFile: firstEpisode,
    mediaFiles: episodes,
    publicTarget: {
      id: show.id,
      metadataId: firstEpisode.id,
      type: "show",
      title: show.name
    }
  };
}

function canAccessLibrary(req, libraryKey) {
  if (req.allowedLibraryKey) {
    return req.allowedLibraryKey === libraryKey;
  }
  if (Array.isArray(req.allowedLibraryKeys)) {
    return req.allowedLibraryKeys.includes(libraryKey);
  }
  return true;
}

function authContext(req) {
  return {
    token: req.authToken,
    paramName: req.authParamName || "authToken"
  };
}

function thumbnailUrlForItem(item, auth) {
  const url = new URL(`/api/catalog/${encodeURIComponent(item.mediaType)}/${encodeURIComponent(item.id)}/metadata/thumbnail`, "http://localhost");
  url.searchParams.set(auth.paramName, auth.token);
  return `${url.pathname}${url.search}`;
}

function contentTypeForPoster(filePath) {
  return contentTypeForImage(filePath);
}

function contentTypeForImage(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".png") {
    return "image/png";
  }
  if (extension === ".webp") {
    return "image/webp";
  }

  return "image/jpeg";
}
