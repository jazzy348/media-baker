const fs = require("fs/promises");
const path = require("path");
const { createId } = require("../utils/mediaParsers");
const { DeezerMetadataProvider, MUSIC_METADATA_VERSION } = require("./deezerMetadataProvider");
const { CachedImageService } = require("./cachedImageService");
const { StaticImageService } = require("./staticImageService");
const { CustomMetadataClient, assetIdFromPath } = require("./customMetadataClient");
const { MetadataWorkQueue } = require("./metadataWorkQueue");
const { canonicalMetadataId } = require("../utils/metadataIdentity");
const logger = require("../utils/logger");

const TMDB_API_BASE = "https://api.themoviedb.org/3";
const TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p";

class MetadataService {
  constructor(config, store, ffmpeg = null, cachedImages = null) {
    this.appConfig = config;
    this.config = config.metadata;
    this.store = store;
    this.ffmpeg = ffmpeg;
    this.cachedImages = cachedImages || new CachedImageService(config, new StaticImageService(ffmpeg));
    this.customMetadata = new CustomMetadataClient(config);
    this.posterDir = path.join(this.config.cachePath, "posters");
    this.musicMetadata = new DeezerMetadataProvider(this.posterDir, this.cachedImages, this.customMetadata);
    this.thumbnailDir = path.join(this.config.cachePath, "thumbnails");
    this.preloadInFlight = null;
    this.preloadStatus = null;
    this.preloadQueue = [];
    this.missingRecheckInFlight = null;
    this.lastMissingRecheck = null;
    this.thumbnailInFlight = new Map();
    this.work = new MetadataWorkQueue();
    this.seasonPosterInFlight = new Map();
    this.seasonPosterUnavailable = new Set();
  }

  async getForMedia(mediaType, mediaFile) {
    return this.work.run("automatic", [recordKey(mediaType, mediaFile.id)], () => this.resolveForMedia(mediaType, mediaFile));
  }

  async resolveForMedia(mediaType, mediaFile) {
    let cached = await this.store.get(mediaType, mediaFile.id);
    if (cached) {
      if (this.config.enabled
        && isMusicMediaType(this.appConfig, mediaType)
        && musicRecordNeedsIdentityRefresh(cached, mediaFile, this.musicMetadata.providerName())) {
        const query = await this.queryForMedia(mediaType, mediaFile);
        cached = await this.fetchMusicRecord(mediaType, mediaFile, query);
        await this.store.save(cached);
      }
      if (this.customMetadata.active() && cached.found && recordNeedsCoreRefresh(cached)) {
        cached = await this.refreshIncompleteCustomRecord(mediaType, mediaFile, cached);
      }
      if (cached.found && !cached.posterFilename && !cached.posterUnavailable) {
        cached = await this.repairPosterForRecord(cached);
      }
      return toPublicRecord(cached, true);
    }

    if (!this.config.enabled) {
      return { available: false, cached: false, reason: "Metadata lookup is disabled." };
    }

    if (isMusicMediaType(this.appConfig, mediaType)) {
      const query = await this.queryForMedia(mediaType, mediaFile);
      const record = await this.fetchMusicRecord(mediaType, mediaFile, query);
      await this.store.save(record);
      return toPublicRecord(record, false);
    }

    if (this.config.provider !== "tmdb") {
      return { available: false, cached: false, reason: `Unsupported metadata provider: ${this.config.provider}` };
    }

    if (!this.customMetadata.active() && !this.config.tmdbReadAccessToken && !this.config.tmdbApiKey) {
      return { available: false, cached: false, reason: "TMDb credentials are not configured." };
    }

    const query = metadataQuery(this.appConfig, mediaType, mediaFile);
    logger.info(`[metadata] cache miss mediaType=${mediaType} id=${mediaFile.id} provider=tmdb query="${query.title}" year=${query.year || "none"}`);
    const result = await this.searchTmdb(query);
    const record = result
      ? await this.createFoundRecord(mediaType, mediaFile.id, query.kind, result)
      : createMissingRecord(mediaType, mediaFile.id, "tmdb");

    await this.store.save(record);
    return toPublicRecord(record, false);
  }

  async getDetailsForMedia(mediaType, mediaFile) {
    return this.withEpisodeOverview(await this.getForMedia(mediaType, mediaFile), mediaFile);
  }

  async withEpisodeOverview(record, mediaFile) {
    if (!record.available || !isEpisodeFile(mediaFile)) {
      return record;
    }

    let overview = record.episodeOverview;
    if (overview === undefined && record.episodeMatched !== false && record.providerId
      && metadataUnavailableReason(this.config) === null) {
      try {
        const episode = await this.fetchTmdbEpisode(record.providerId, mediaFile.season, mediaFile.episode);
        overview = episode?.overview;
      } catch (err) {
        logger.full(`[metadata] episode overview lookup failed id=${mediaFile.id} providerId=${record.providerId} message="${err.message}"`);
      }
    }

    return { ...record, overview: overview || null };
  }

  async getCachedForMedia(mediaType, mediaId) {
    const cached = await this.store.get(mediaType, mediaId);
    return cached ? toPublicRecord(cached, true) : null;
  }

  async getCachedByPosterFilename(filename) {
    return this.store.getByPosterFilename(filename);
  }

  async getCustomPoster(assetId) {
    if (!this.customMetadata.active() || !/^[A-Za-z0-9._~-]{1,256}$/.test(String(assetId || ""))) {
      return null;
    }
    return this.customMetadata.artwork(assetId);
  }

  async refreshIncompleteCustomRecord(mediaType, mediaFile, cached) {
    try {
      const kind = kindForMediaType(this.appConfig, mediaType);
      let response;
      if (kind === "music") {
        response = await this.customMetadata.media("music", cached.providerId, {
          language: this.config.language,
          artworkLanguages: this.config.posterLanguages
        });
      } else {
        response = await this.customMetadata.media(kind === "tv" ? "series" : "movie", cached.providerId, {
          language: this.config.language,
          artworkLanguages: this.config.posterLanguages
        });
      }
      const item = response && response.item;
      if (!item) return cached;

      let posterPath = cached.posterPath;
      let posterFilename = cached.posterFilename;
      const customArtworkId = item.artwork && item.artwork.id;
      if (!posterFilename && customArtworkId && !isEpisodeFile(mediaFile)) {
        posterPath = `custom-asset:${customArtworkId}`;
        const filename = kind === "music"
          ? safePosterFilename(`music-album-${mediaFile.albumId || cached.providerId || mediaFile.id}-500.webp`)
          : posterFilenameFor(kind, cached.providerId, this.config.posterSize, posterPath);
        posterFilename = await this.cachePosterFile(posterPath, filename);
      }

      const source = {
        ...(parseSourceJson(cached.sourceJson) || {}),
        ...item,
        ...(kind === "music" ? {
          artistName: item.artist || mediaFile.artistName,
          albumArtist: item.albumArtist || mediaFile.albumArtist || item.artist || mediaFile.artistName,
          albumName: item.title || mediaFile.albumName,
          releaseGroupId: item.releaseGroupId || mediaFile.musicBrainzReleaseGroupId || null,
          musicBrainzReleaseId: mediaFile.musicBrainzReleaseId || null,
          musicIdentity: musicQueryIdentity(mediaFile),
          musicMetadataVersion: MUSIC_METADATA_VERSION,
          trackTitle: mediaFile.title,
          aliases: [mediaFile.artistName, mediaFile.albumName].filter(Boolean)
        } : {})
      };
      const updated = {
        ...cached,
        title: item.title || cached.title,
        releaseYear: item.releaseYear || cached.releaseYear,
        overview: item.overview || cached.overview,
        posterPath,
        posterFilename,
        posterUnavailable: posterFilename ? false : cached.posterUnavailable,
        posterUnavailableReason: posterFilename ? null : cached.posterUnavailableReason,
        sourceJson: JSON.stringify(source)
      };
      await this.store.save(updated);
      return updated;
    } catch (err) {
      logger.full(`[metadata] custom partial refresh failed mediaType=${mediaType} id=${mediaFile.id} message="${err.message}"`);
      return cached;
    }
  }

  async getCachedForMediaItems(items) {
    const records = await this.store.getMany(items);
    return new Map(records.map((record) => [
      recordKey(record.mediaType, record.mediaId),
      toPublicRecord(record, true)
    ]));
  }

  async getCachedSeasonMetadata(mediaType, show) {
    const all = await this.getCachedSeasonMetadataForShows([{ mediaType, show }]);
    return all.get(recordKey(mediaType, show && show.id)) || new Map();
  }

  async ensureSeasonMetadataForShow(mediaType, show) {
    if (!show?.id) return new Map();
    return this.work.run("automatic", [recordKey(mediaType, show.id)], () => this.resolveSeasonMetadataForShow(mediaType, show));
  }

  async resolveSeasonMetadataForShow(mediaType, show) {
    const cached = await this.getCachedSeasonMetadata(mediaType, show);
    if (cached.size > 0 || metadataUnavailableReason(this.config) !== null) return cached;

    const episodeIds = (show && show.seasons || [])
      .flatMap((season) => season.episodes || [])
      .map((episode) => episode && episode.id)
      .filter(Boolean);
    const records = await this.store.getMany(uniqueText([show && show.id, ...episodeIds])
      .map((id) => ({ mediaType, id })));
    const record = records.find((entry) => entry.mediaId === show.id && entry.found && entry.provider === "tmdb")
      || records.find((entry) => entry.found && entry.provider === "tmdb");
    if (!record || !record.providerId) return cached;

    try {
      const details = await this.fetchTmdbDetails("tv", record.providerId);
      const releaseDate = details.first_air_date || null;
      await this.store.save({
        ...record,
        mediaType,
        mediaId: show.id,
        title: details.name || record.title,
        releaseYear: releaseDate ? Number.parseInt(String(releaseDate).slice(0, 4), 10) || null : record.releaseYear,
        overview: details.overview || record.overview,
        sourceJson: JSON.stringify(details)
      });
      return seasonMetadataFromRecord({ sourceJson: JSON.stringify(details) });
    } catch (err) {
      logger.full(`[metadata] season metadata lookup failed mediaType=${mediaType} showId=${show.id} providerId=${record.providerId} message="${err.message}"`);
      return cached;
    }
  }

  async getCachedSeasonMetadataForShows(entries) {
    const validEntries = (entries || []).filter((entry) => entry && entry.mediaType && entry.show && entry.show.id);
    const refs = validEntries.flatMap(({ mediaType, show }) => uniqueText([
      show.id,
      ...(show.seasons || []).flatMap((season) => (season.episodes || []).map((episode) => episode && episode.id))
    ]).map((id) => ({ mediaType, id })));
    if (refs.length === 0) return new Map();

    const uniqueRefs = [...new Map(refs.map((ref) => [recordKey(ref.mediaType, ref.id), ref])).values()];
    const records = await this.store.getMany(uniqueRefs);
    const recordsByKey = new Map(records.map((record) => [recordKey(record.mediaType, record.mediaId), record]));
    const result = new Map();
    for (const { mediaType, show } of validEntries) {
      const episodeRecords = (show.seasons || [])
        .flatMap((season) => season.episodes || [])
        .map((episode) => recordsByKey.get(recordKey(mediaType, episode.id)));
      const record = recordsByKey.get(recordKey(mediaType, show.id))
        || episodeRecords.find((entry) => entry && entry.found && entry.provider === "tmdb");
      result.set(recordKey(mediaType, show.id), seasonMetadataFromRecord(record));
    }
    return result;
  }

  async getCachedOriginalLanguage(mediaType, mediaIds) {
    const ids = uniqueText((Array.isArray(mediaIds) ? mediaIds : [mediaIds]).filter(Boolean));
    if (ids.length === 0) return null;
    const records = await this.store.getMany(ids.map((id) => ({ mediaType, id })));
    const byId = new Map(records.map((record) => [String(record.mediaId), record]));
    for (const id of ids) {
      const record = byId.get(String(id));
      const source = parseSourceJson(record && record.sourceJson);
      const language = String(source && source.original_language || "").trim();
      if (language) return language;
    }
    return null;
  }

  async searchCachedRefs(query, mediaTypes, limit) {
    return this.store.searchRefs(query, mediaTypes, limit);
  }

  async cachedMetadataIdentityRefs(kind, metadataId, mediaTypes) {
    return this.store.metadataIdentityRefs(kind, metadataId, mediaTypes);
  }

  async listPosterUnavailable(mediaIndex, limit) {
    const records = await this.store.listPosterUnavailable(limit);
    const files = mediaFileMap(await mediaIndex.snapshot());

    return records.map((record) => {
      const file = files.get(recordKey(record.mediaType, record.mediaId));
      return {
        mediaType: record.mediaType,
        id: record.mediaId,
        title: titleForMediaFile(file) || record.title || record.mediaId,
        subtitle: subtitleForMediaFile(file),
        filePath: file ? file.filePath : null,
        provider: record.provider,
        providerId: record.providerId,
        posterUnavailableReason: record.posterUnavailableReason || null,
        updatedAt: record.updatedAt || null
      };
    });
  }

  async refreshForMedia(mediaType, mediaFile) {
    return this.work.run("manual", [recordKey(mediaType, mediaFile.id)], () => this.refreshMediaRecord(mediaType, mediaFile));
  }

  async refreshMediaRecord(mediaType, mediaFile) {
    const unavailable = metadataUnavailableReason(this.config, isMusicMediaType(this.appConfig, mediaType));
    if (unavailable) {
      return unavailable;
    }

    if (isMusicMediaType(this.appConfig, mediaType)) {
      const query = await this.queryForMedia(mediaType, mediaFile);
      const record = await this.fetchMusicRecord(mediaType, mediaFile, query);
      await this.store.save(record);
      return toPublicRecord(record, false);
    }

    const query = metadataQuery(this.appConfig, mediaType, mediaFile);
    logger.info(`[metadata] refresh mediaType=${mediaType} id=${mediaFile.id} provider=tmdb query="${query.title}" year=${query.year || "none"}`);
    const result = await this.searchTmdb(query);
    const record = result
      ? await this.createFoundRecord(mediaType, mediaFile.id, query.kind, result)
      : createMissingRecord(mediaType, mediaFile.id, "tmdb");

    await this.store.save(record);
    return this.withEpisodeOverview(toPublicRecord(record, false), mediaFile);
  }

  async searchCandidatesForMedia(mediaType, mediaFile, input = {}) {
    return this.work.run("manual", [], () => this.lookupCandidatesForMedia(mediaType, mediaFile, input));
  }

  async lookupCandidatesForMedia(mediaType, mediaFile, input) {
    const music = isMusicMediaType(this.appConfig, mediaType);
    const unavailable = metadataUnavailableReason(this.config, music);
    const defaultQuery = await this.queryForMedia(mediaType, mediaFile);
    const query = normalizeManualMetadataQuery(defaultQuery, input);
    if (unavailable) {
      return {
        ...unavailable,
        query,
        candidates: []
      };
    }

    if (music) {
      const provider = this.musicMetadata.providerName();
      logger.info(`[metadata] manual search mediaType=${mediaType} id=${mediaFile.id} provider=${provider} album="${query.title}" artist="${query.artist || "unknown"}"`);
      const candidates = await this.musicMetadata.search(mediaFile, {
        ...input,
        title: query.title,
        artist: input.artist || query.artist,
        year: query.year
      });
      return {
        available: true,
        provider,
        query,
        candidates: candidates.map((candidate) => this.musicMetadata.candidate(candidate))
      };
    }

    logger.info(`[metadata] manual search mediaType=${mediaType} id=${mediaFile.id} provider=tmdb query="${query.title}" year=${query.year || "none"}`);
    const candidates = await this.searchTmdbCandidates(query);
    return {
      available: true,
      provider: "tmdb",
      query,
      candidates: candidates.map((candidate) => toPublicCandidate(candidate, query.kind))
    };
  }

  async matchProviderForMedia(mediaType, mediaFile, input = {}) {
    return this.work.run("manual", [recordKey(mediaType, mediaFile.id)], () => this.matchMediaRecord(mediaType, mediaFile, input));
  }

  async matchMediaRecord(mediaType, mediaFile, input) {
    const music = isMusicMediaType(this.appConfig, mediaType);
    const unavailable = metadataUnavailableReason(this.config, music);
    if (unavailable) {
      return unavailable;
    }

    const providerId = String(input.providerId || "").trim();
    if (!providerId) {
      throw new Error("providerId is required");
    }

    if (music) {
      const result = await this.musicMetadata.lookup(providerId);
      const record = await this.musicMetadata.createRecord(mediaType, mediaFile, result);
      await this.store.save(record);
      return toPublicRecord(record, false);
    }

    const query = metadataQuery(this.appConfig, mediaType, mediaFile);
    const result = await this.fetchTmdbDetails(query.kind, providerId);
    const record = await this.createFoundRecord(mediaType, mediaFile.id, query.kind, result);
    await this.store.save(record);
    return this.withEpisodeOverview(toPublicRecord(record, false), mediaFile);
  }

  async matchProviderForShow(mediaType, showId, episodes, input = {}) {
    const mediaFiles = Array.isArray(episodes) ? episodes.filter((episode) => episode && episode.id) : [];
    const keys = [showId, ...mediaFiles.map((episode) => episode.id)].filter(Boolean)
      .map((mediaId) => recordKey(mediaType, mediaId));
    return this.work.run("manual", keys, () => this.matchShowRecords(mediaType, showId, mediaFiles, input));
  }

  async matchShowRecords(mediaType, showId, mediaFiles, input) {
    const unavailable = metadataUnavailableReason(this.config);
    if (unavailable) {
      return unavailable;
    }

    const providerId = String(input.providerId || "").trim();
    if (!providerId) {
      throw new Error("providerId is required");
    }

    if (!showId || mediaFiles.length === 0) {
      throw new Error("TV show episodes are required");
    }

    const result = await this.fetchTmdbDetails("tv", providerId);
    const episodeMatches = await this.fetchTmdbEpisodeMatches(providerId, mediaFiles);
    const showRecord = await this.createFoundRecord(mediaType, showId, "tv", result);
    const records = [
      showRecord,
      ...mediaFiles.map((episode) => episodeRecordForShow(showRecord, episode, episodeMatches))
    ];

    for (const record of records) {
      await this.store.save(record);
    }

    const matchStatuses = records.slice(1).map((record) => episodeMatchStatus(parseSourceJson(record.sourceJson)));
    const matchedEpisodes = matchStatuses.filter((matched) => matched === true).length;
    const unmatchedEpisodes = matchStatuses.filter((matched) => matched === false).length;
    const uncheckedEpisodes = mediaFiles.length - matchedEpisodes - unmatchedEpisodes;
    logger.info(`[metadata] matched TV show mediaType=${mediaType} showId=${showId} providerId=${providerId} matchedEpisodes=${matchedEpisodes} unmatchedEpisodes=${unmatchedEpisodes} uncheckedEpisodes=${uncheckedEpisodes}`);
    return {
      ...toPublicRecord(showRecord, false),
      matchedEpisodes,
      unmatchedEpisodes,
      uncheckedEpisodes
    };
  }

  async fetchTmdbEpisodeMatches(providerId, episodes) {
    const matches = new Map();
    const resolvedSeasons = new Set();
    const seasons = [...new Set(episodes
      .map((episode) => Number.parseInt(episode.season, 10))
      .filter(Number.isFinite))];

    for (const season of seasons) {
      const params = new URLSearchParams({ language: this.config.language });
      try {
        const data = await this.fetchJson(`${TMDB_API_BASE}/tv/${encodeURIComponent(providerId)}/season/${season}?${params.toString()}`);
        resolvedSeasons.add(season);
        for (const episode of data && Array.isArray(data.episodes) ? data.episodes : []) {
          const episodeNumber = Number.parseInt(episode.episode_number, 10);
          if (Number.isFinite(episodeNumber)) {
            matches.set(`${season}:${episodeNumber}`, episode);
          }
        }
      } catch (err) {
        if (/\bHTTP 404\b/.test(err.message)) {
          resolvedSeasons.add(season);
        } else {
          logger.info(`[metadata] TV episode matching deferred providerId=${providerId} season=${season} message="${err.message}"`);
        }
      }
    }

    return { matches, resolvedSeasons };
  }

  startMissingRecheck(mediaIndex, options = {}) {
    if (this.missingRecheckInFlight) {
      return {
        started: false,
        running: true,
        last: this.lastMissingRecheck
      };
    }

    const limit = Math.max(1, Math.min(Number.parseInt(options.limit, 10) || 1000, 5000));
    this.lastMissingRecheck = {
      running: true,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      limit,
      checked: 0,
      matched: 0,
      stillMissing: 0,
      skipped: 0,
      failed: 0,
      error: null
    };

    this.missingRecheckInFlight = this.runMissingRecheck(mediaIndex, limit)
      .then((result) => {
        this.lastMissingRecheck = result;
        return result;
      })
      .catch((err) => {
        this.lastMissingRecheck = {
          ...this.lastMissingRecheck,
          running: false,
          finishedAt: new Date().toISOString(),
          error: err.message
        };
        throw err;
      })
      .finally(() => {
        this.missingRecheckInFlight = null;
      });

    this.missingRecheckInFlight.catch((err) => {
      logger.error(`[metadata] missing recheck failed message="${err.message}"`, err);
    });

    return {
      started: true,
      running: true,
      last: this.lastMissingRecheck
    };
  }

  missingRecheckStatus() {
    return {
      running: Boolean(this.missingRecheckInFlight),
      last: this.lastMissingRecheck
    };
  }

  taskStatus() {
    return {
      preload: this.preloadStatus ? { ...this.preloadStatus, current: cloneTaskMedia(this.preloadStatus.current) } : null,
      missingRecheck: this.missingRecheckStatus()
    };
  }

  taskQueue(kind, offset = 0, limit = 50) {
    if (kind !== "preload") return { total: 0, offset: 0, items: [] };
    const start = Math.max(0, Number.parseInt(offset, 10) || 0);
    const size = Math.max(1, Math.min(Number.parseInt(limit, 10) || 50, 200));
    const processed = Math.max(0, Number(this.preloadStatus && this.preloadStatus.processed) || 0);
    const pending = this.preloadQueue.slice(processed);
    return {
      total: pending.length,
      offset: start,
      items: pending.slice(start, start + size).map(taskMediaSummary)
    };
  }

  async setPosterForMedia(mediaType, mediaFile, source, options = {}) {
    const mediaId = options.mediaId || mediaFile.id;
    return this.work.run("manual", [recordKey(mediaType, mediaId)], () => this.updatePosterForMedia(mediaType, mediaFile, source, options));
  }

  async updatePosterForMedia(mediaType, mediaFile, source, options) {
    const mediaId = options.mediaId || mediaFile.id;
    const posterFilename = await this.cacheManualPoster(mediaType, mediaId, source);
    const cached = await this.store.get(mediaType, mediaId);
    const record = cached || {
      ...createManualRecord(mediaType, { ...mediaFile, id: mediaId }),
      title: options.title || titleForMediaFile(mediaFile)
    };
    const updated = {
      ...record,
      mediaType,
      mediaId,
      found: true,
      title: record.title || options.title || titleForMediaFile(mediaFile),
      posterPath: source.url || source.filePath,
      posterFilename,
      posterUnavailable: false,
      posterUnavailableReason: null
    };

    await this.store.save(updated);
    return toPublicRecord(updated, true);
  }

  posterUrl(filename, token, paramName = "authToken") {
    return filename
      ? `/api/catalog/metadata/poster/${encodeURIComponent(filename)}?${encodeURIComponent(paramName)}=${encodeURIComponent(token)}`
      : null;
  }

  thumbnailUrl(mediaType, mediaId, token, paramName = "authToken") {
    return `/api/catalog/${encodeURIComponent(mediaType)}/${encodeURIComponent(mediaId)}/metadata/thumbnail?${encodeURIComponent(paramName)}=${encodeURIComponent(token)}`;
  }

  seasonPosterUrl(mediaType, mediaId, token, paramName = "authToken") {
    const params = new URLSearchParams({
      [paramName]: token,
      cache: "revalidate"
    });
    return `/api/catalog/${encodeURIComponent(mediaType)}/${encodeURIComponent(mediaId)}/metadata/season-poster?${params.toString()}`;
  }

  startBackgroundPreload(mediaIndex, options = {}) {
    if (!this.config.enabled || !this.config.preloadOnStartup) {
      return;
    }

    setImmediate(() => {
      this.preloadAll(mediaIndex, options).catch((err) => {
        logger.error(`[metadata] background preload failed message="${err.message}"`, err);
      });
    });
  }

  async preloadAll(mediaIndex, options = {}) {
    if (this.preloadInFlight) {
      logger.info("[metadata] background preload already running; joining existing task");
      return this.preloadInFlight;
    }

    this.preloadInFlight = this.runPreload(mediaIndex, options);
    try {
      return await this.preloadInFlight;
    } finally {
      this.preloadInFlight = null;
    }
  }

  async runPreload(mediaIndex, options = {}) {
    const hasMusic = (this.appConfig.libraries || []).some((library) => library.type === "music" && !library.noMetadata);
    if (!hasMusic && !this.customMetadata.active() && !this.config.tmdbReadAccessToken && !this.config.tmdbApiKey) {
      logger.info("[metadata] background preload skipped: TMDb credentials are not configured");
      return;
    }

    const mediaFiles = listIndexedMediaFiles(await mediaIndex.snapshot())
      .filter((media) => !options.mediaType || media.mediaType === options.mediaType);
    const recordsByQuery = new Map();
    let cachedCount = 0;
    let fetchedCount = 0;
    let posterRepairedCount = 0;
    let posterUnavailableCount = 0;
    let copiedCount = 0;
    let missingCount = 0;
    let failedCount = 0;
    let consecutiveTransientFailures = 0;
    let stoppedForBackendFailure = false;

    this.preloadQueue = mediaFiles;
    this.preloadStatus = {
      running: true,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      total: mediaFiles.length,
      processed: 0,
      current: null,
      cached: 0,
      fetched: 0,
      copied: 0,
      missing: 0,
      failed: 0
    };

    logger.info(`[metadata] background preload starting files=${mediaFiles.length}`);

    for (const media of mediaFiles) {
      this.preloadStatus.current = taskMediaSummary(media);
      try {
        const paced = await this.work.run("background", [recordKey(media.mediaType, media.file.id)], async () => {
          const cached = await this.store.get(media.mediaType, media.file.id);
          const staleMusic = isMusicMediaType(this.appConfig, media.mediaType)
            && musicRecordNeedsIdentityRefresh(cached, media.file, this.musicMetadata.providerName());
          if (cached && !cached.found && !options.retryMissing && !staleMusic) {
            cachedCount += 1;
            return false;
          }

          if (cached && cached.found && (cached.posterFilename || cached.posterUnavailable) && !staleMusic) {
            cachedCount += 1;
            return false;
          }

          if (cached && cached.found && !cached.posterFilename && !staleMusic) {
            const repaired = await this.repairPosterForRecord(cached);
            if (repaired.posterFilename) {
              posterRepairedCount += 1;
            } else if (repaired.posterUnavailable) {
              posterUnavailableCount += 1;
            } else {
              cachedCount += 1;
            }
            return true;
          }

          const query = await this.queryForMedia(media.mediaType, media.file);
          const queryKey = metadataQueryKey(query);
          const sharedRecord = recordsByQuery.get(queryKey);
          if (sharedRecord) {
            await this.store.save(copyRecordForMedia(sharedRecord, media.mediaType, media.file.id, media.file));
            copiedCount += 1;
            return false;
          }

          logger.full(`[metadata] preload fetch mediaType=${media.mediaType} id=${media.file.id} query="${query.title}" year=${query.year || "none"}`);
          const record = await this.fetchRecordForMedia(media.mediaType, media.file, query);
          consecutiveTransientFailures = 0;

          await this.store.save(record);
          recordsByQuery.set(queryKey, record);
          if (record.found) {
            fetchedCount += 1;
          } else {
            missingCount += 1;
          }
          return true;
        });
        if (paced) await delay(this.config.requestDelayMs);
      } catch (err) {
        failedCount += 1;
        logger.error(`[metadata] preload item failed mediaType=${media.mediaType} id=${media.file.id} message="${err.message}"`, err);
        if (isTransientMetadataBackendError(err)) {
          consecutiveTransientFailures += 1;
          if (consecutiveTransientFailures >= 3) {
            stoppedForBackendFailure = true;
            logger.error(`[metadata] background preload paused after ${consecutiveTransientFailures} consecutive metadata backend failures; remaining items will be retried by the next preload`);
          }
        } else {
          consecutiveTransientFailures = 0;
        }
      } finally {
        this.preloadStatus = {
          ...this.preloadStatus,
          processed: this.preloadStatus.processed + 1,
          cached: cachedCount,
          fetched: fetchedCount,
          copied: copiedCount,
          missing: missingCount,
          failed: failedCount
        };
      }
      if (stoppedForBackendFailure) break;
    }

    this.preloadStatus = {
      ...this.preloadStatus,
      running: false,
      finishedAt: new Date().toISOString(),
      current: null
    };
    this.preloadQueue = [];
    const deferredCount = Math.max(0, mediaFiles.length - this.preloadStatus.processed);
    logger.info(`[metadata] background preload complete cached=${cachedCount} fetched=${fetchedCount} posterRepaired=${posterRepairedCount} posterUnavailable=${posterUnavailableCount} copied=${copiedCount} missing=${missingCount} failed=${failedCount} deferred=${deferredCount}`);
  }

  async runMissingRecheck(mediaIndex, limit) {
    const unavailable = !this.config.enabled
      ? { reason: "Metadata lookup is disabled." }
      : null;
    if (unavailable) {
      return {
        running: false,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        limit,
        checked: 0,
        matched: 0,
        stillMissing: 0,
        skipped: 0,
        failed: 0,
        error: unavailable.reason
      };
    }

    const startedAt = new Date().toISOString();
    const missingMedia = await this.indexedMissingMedia(mediaIndex, limit);
    let checked = 0;
    let matched = 0;
    let stillMissing = 0;
    let skipped = 0;
    let failed = 0;

    logger.info(`[metadata] missing recheck starting records=${missingMedia.length} limit=${limit}`);
    for (const media of missingMedia) {
      try {
        const fetched = await this.work.run("background", [recordKey(media.mediaType, media.file.id)], async () => {
          const current = await this.store.get(media.mediaType, media.file.id);
          if (!current || current.found) {
            skipped += 1;
            return false;
          }
          checked += 1;
          const query = await this.queryForMedia(media.mediaType, media.file);
          logger.full(`[metadata] missing recheck fetch mediaType=${media.mediaType} id=${media.file.id} query="${query.title}" year=${query.year || "none"}`);
          const updated = await this.fetchRecordForMedia(media.mediaType, media.file, query);
          await this.store.save(updated);

          if (updated.found) {
            matched += 1;
          } else {
            stillMissing += 1;
          }
          return true;
        });
        if (fetched) await delay(this.config.requestDelayMs);
      } catch (err) {
        failed += 1;
        logger.error(`[metadata] missing recheck item failed mediaType=${media.mediaType} id=${media.file.id} message="${err.message}"`, err);
      }
    }

    const result = {
      running: false,
      startedAt,
      finishedAt: new Date().toISOString(),
      limit,
      checked,
      matched,
      stillMissing,
      skipped,
      failed,
      error: null
    };
    logger.info(`[metadata] missing recheck complete checked=${checked} matched=${matched} stillMissing=${stillMissing} skipped=${skipped} failed=${failed}`);
    return result;
  }

  async indexedMissingMedia(mediaIndex, limit) {
    const mediaFiles = listIndexedMediaFiles(await mediaIndex.snapshot());
    const records = await this.store.getMany(mediaFiles.map((media) => ({
      mediaType: media.mediaType,
      id: media.file.id
    })));
    const missingKeys = new Set(records
      .filter((record) => !record.found)
      .map((record) => recordKey(record.mediaType, record.mediaId)));

    return interleaveByMediaType(mediaFiles
      .filter((media) => missingKeys.has(recordKey(media.mediaType, media.file.id))))
      .slice(0, limit);
  }

  posterFilePath(filename) {
    const safeName = path.basename(filename);
    const filePath = path.join(this.posterDir, safeName);
    if (!filePath.startsWith(this.posterDir)) {
      return null;
    }
    return filePath;
  }

  async ensurePosterFile(filename) {
    const filePath = this.posterFilePath(filename);
    if (!filePath) {
      return null;
    }

    try {
      await fs.access(filePath);
      return filePath;
    } catch (err) {
      if (err.code !== "ENOENT") {
        throw err;
      }
    }

    const record = await this.store.getByPosterFilename(path.basename(filename));
    if (!record) {
      return null;
    }

    return this.work.run("automatic", [recordKey(record.mediaType, record.mediaId)], async () => {
      const current = await this.store.get(record.mediaType, record.mediaId);
      if (!current || current.posterFilename !== path.basename(filename)) return null;
      return this.restorePosterFile(current, filename, filePath);
    });
  }

  async restorePosterFile(record, filename, filePath) {
    logger.full(`[metadata] poster cache miss filename="${path.basename(filename)}" provider=${record.provider} mediaType=${record.mediaType} id=${record.mediaId}`);
    if (isStoredMusicRecord(record)) {
      if (!isCurrentMusicRecord(record, this.musicMetadata.providerName())) return null;
      const repaired = await this.musicMetadata.ensurePoster({ ...record, posterFilename: null });
      await this.store.save(repaired);
      return repaired.posterFilename ? this.posterFilePath(repaired.posterFilename) : null;
    }
    const posterPath = await this.resolvePosterPathForRecord(record);
    if (!posterPath) {
      return null;
    }

    await this.cachePosterFile(posterPath, path.basename(filename));
    return filePath;
  }

  async ensureThumbnailForMedia(mediaType, mediaFile) {
    if (!isEpisodeFile(mediaFile) && !isLocalThumbnailLibrary(this.appConfig, mediaType)) {
      return { available: false, reason: "Thumbnails are only generated for TV episodes." };
    }

    const key = recordKey(mediaType, mediaFile.id);
    if (this.thumbnailInFlight.has(key)) {
      return this.thumbnailInFlight.get(key);
    }

    const task = this.work.run("automatic", [key], () => this.resolveThumbnailForMedia(mediaType, mediaFile))
      .finally(() => {
        this.thumbnailInFlight.delete(key);
      });
    this.thumbnailInFlight.set(key, task);
    return task;
  }

  async ensureShowPosterForShow(mediaType, show) {
    if (!show || !show.id) {
      return { available: false, source: "placeholder", reason: "Parent show is unavailable." };
    }

    const episodes = (show.seasons || []).flatMap((season) => season.episodes || []);
    const refs = uniqueText([show.id, ...episodes.map((episode) => episode && episode.id)])
      .map((id) => ({ mediaType, id }));
    let records = await this.store.getMany(refs);
    let selection = selectParentShowPosterRecord(records, show.id);

    if (!selection.record && episodes.length > 0 && metadataUnavailableReason(this.config) === null) {
      await this.getForMedia(mediaType, episodes[0]);
      records = await this.store.getMany(refs);
      selection = selectParentShowPosterRecord(records, show.id);
    }

    if (!selection.record) {
      return {
        available: false,
        source: "placeholder",
        reason: "Matched parent-show metadata is unavailable.",
        provider: null,
        providerId: null
      };
    }

    const resolved = selection.record.posterFilename
      ? selection.record
      : await this.ensurePosterForRecord(selection.record);
    const filePath = resolved.posterFilename
      ? await this.ensurePosterFile(resolved.posterFilename)
      : null;
    if (!filePath) {
      return {
        available: false,
        source: "placeholder",
        reason: resolved.posterUnavailableReason || "Show poster is unavailable.",
        provider: resolved.provider || null,
        providerId: resolved.providerId || null,
        recordMediaId: resolved.mediaId || null
      };
    }

    return {
      available: true,
      filePath,
      filename: resolved.posterFilename,
      source: resolved.mediaId === show.id ? "show-metadata" : "parent-show-metadata",
      provider: resolved.provider || null,
      providerId: resolved.providerId || null,
      recordMediaId: resolved.mediaId || null
    };
  }

  async ensureSeasonPosterForMedia(mediaType, mediaFile, showEpisodes = [], options = {}) {
    if (!isEpisodeFile(mediaFile)) {
      return { available: false, reason: "Season posters are only available for TV episodes." };
    }

    const refs = uniqueText([
      mediaFile.showId,
      ...showEpisodes.map((episode) => episode && episode.id),
      mediaFile.id
    ]).map((id) => ({ mediaType, id }));
    const records = await this.store.getMany(refs);
    const recordsById = new Map(records.map((entry) => [entry.mediaId, entry]));
    let { record } = selectParentShowPosterRecord(
      refs.map(({ id }) => recordsById.get(id)).filter((entry) => entry && entry.providerId),
      mediaFile.showId
    );
    if (!record && metadataUnavailableReason(this.config) === null) {
      await this.getForMedia(mediaType, mediaFile);
      record = await this.store.get(mediaType, mediaFile.id);
    }
    if (!record || !record.found) {
      return { available: false, reason: "Matched show metadata is unavailable." };
    }

    const season = Number.parseInt(mediaFile.season, 10);
    if (!Number.isFinite(season)) {
      return { available: false, reason: "Season number is unavailable." };
    }
    if (!record.providerId) {
      return { available: false, reason: "Matched show metadata is unavailable." };
    }

    const resolved = await this.seasonPosterMetadataRecord(record, records);
    if (!resolved) {
      return {
        ...await this.resolveShowPoster(record),
        reason: "The matched show could not be resolved by the configured metadata service."
      };
    }
    record = resolved;

    const key = `${record.providerId}:${season}`;
    const filename = seasonPosterFilenameFor(record.providerId, season, this.config.posterSize);
    const filePath = this.posterFilePath(filename);
    if (options.refresh) {
      const inFlight = this.seasonPosterInFlight.get(key);
      if (inFlight) {
        await inFlight.catch(() => {});
      }
      this.seasonPosterUnavailable.delete(key);
      if (filePath) {
        await fs.rm(filePath, { force: true });
      }
    }
    if (filePath && await fileExists(filePath)) {
      return { available: true, filePath, filename, source: "season" };
    }
    if (this.seasonPosterInFlight.has(key)) {
      return this.seasonPosterInFlight.get(key);
    }

    const task = this.resolveSeasonPoster(record, season, filename)
      .finally(() => this.seasonPosterInFlight.delete(key));
    this.seasonPosterInFlight.set(key, task);
    return task;
  }

  async seasonPosterMetadataRecord(record, records) {
    if (!this.customMetadata.active()) return record;

    const identity = canonicalMetadataId("show", record.provider, record.providerId);
    if (!identity || identity === record.providerId) return record;

    const matched = records.find((entry) => entry.found && entry.providerId === identity);
    if (matched) return matched;

    try {
      const candidates = await this.searchTmdbCandidates({ kind: "tv", title: record.title, year: record.releaseYear });
      const candidate = candidates.find(({ result }) => String(result.id) === identity);
      return candidate ? { ...record, providerId: String(candidate.result.id) } : null;
    } catch (err) {
      logger.full(`[metadata] season poster identity lookup failed id=${record.mediaId} message="${err.message}"`);
      return null;
    }
  }

  async refreshSeasonPostersForShow(mediaType, show) {
    return this.work.run("manual", [], () => this.updateSeasonPostersForShow(mediaType, show));
  }

  async updateSeasonPostersForShow(mediaType, show) {
    const seasons = show && show.seasons || [];
    const showEpisodes = seasons.flatMap((season) => season.episodes || []);
    const results = [];
    for (const season of seasons) {
      const representativeEpisode = (season.episodes || [])[0];
      if (!representativeEpisode) {
        results.push({ season: Number(season.season), available: false, reason: "Season has no episodes." });
        continue;
      }
      const result = await this.ensureSeasonPosterForMedia(mediaType, representativeEpisode, showEpisodes, { refresh: true });
      results.push({
        season: Number(season.season),
        available: Boolean(result.available),
        source: result.source || null,
        reason: result.reason || null
      });
    }
    return results;
  }

  async resolveShowPoster(record) {
    const fallback = record.posterFilename ? record : await this.ensurePosterForRecord(record);
    const filePath = fallback.posterFilename && await this.ensurePosterFile(fallback.posterFilename);
    return filePath
      ? { available: true, filePath, filename: fallback.posterFilename, source: "show" }
      : { available: false, reason: "Show poster is unavailable." };
  }

  async resolveSeasonPoster(record, season, filename) {
    const key = `${record.providerId}:${season}`;
    let reason = "Season-specific artwork is unavailable.";
    if (!this.seasonPosterUnavailable.has(key) && metadataUnavailableReason(this.config) === null) {
      try {
        const params = new URLSearchParams({ language: this.config.language });
        const data = await this.fetchJson(`${TMDB_API_BASE}/tv/${encodeURIComponent(record.providerId)}/season/${season}?${params.toString()}`);
        if (data && data.poster_path) {
          await this.cachePosterFile(data.poster_path, filename);
          return {
            available: true,
            filePath: this.posterFilePath(filename),
            filename,
            source: "season"
          };
        }
        this.seasonPosterUnavailable.add(key);
      } catch (err) {
        reason = err.message;
        logger.full(`[metadata] season poster lookup failed mediaType=${record.mediaType} id=${record.mediaId} providerId=${record.providerId} season=${season} message="${err.message}"`);
      }
    }

    return { ...await this.resolveShowPoster(record), reason };
  }

  async resolveThumbnailForMedia(mediaType, mediaFile) {
    const cached = await this.store.get(mediaType, mediaFile.id);
    if (cached && cached.thumbnailFilename) {
      const filePath = this.thumbnailFilePath(cached.thumbnailFilename);
      if (filePath && await fileExists(filePath)) {
        return { available: true, filePath, filename: cached.thumbnailFilename };
      }
    }

    let record = cached;
    if (!record && metadataUnavailableReason(this.config) === null) {
      await this.resolveForMedia(mediaType, mediaFile);
      record = await this.store.get(mediaType, mediaFile.id);
    }

    const providerResult = record && record.found
      ? await this.tryProviderThumbnail(mediaType, mediaFile, record)
      : null;
    if (providerResult && providerResult.available) {
      return providerResult;
    }

    return this.generateLocalThumbnail(mediaType, mediaFile, record);
  }

  async tryProviderThumbnail(mediaType, mediaFile, record) {
    const kind = kindForMediaType(this.appConfig, mediaType);
    if (kind !== "tv" || !record.providerId || metadataUnavailableReason(this.config)) {
      return null;
    }

    if (record.thumbnailUnavailable && record.thumbnailUnavailableReason === "no-tmdb-still") {
      return null;
    }

    try {
      const episode = await this.fetchTmdbEpisode(record.providerId, mediaFile.season, mediaFile.episode);
      const stillPath = episode?.still_path;
      if (!stillPath) {
        await this.saveThumbnailState(record, {
          thumbnailUnavailable: true,
          thumbnailUnavailableReason: "no-tmdb-still"
        });
        return null;
      }

      const filename = await this.cacheThumbnailFile(stillPath, thumbnailFilenameFor("tmdb-tv-episode", record.providerId, this.config.thumbnailSize, stillPath, mediaFile));
      const filePath = this.thumbnailFilePath(filename);
      await this.saveThumbnailState(record, {
        thumbnailPath: stillPath,
        thumbnailFilename: filename,
        thumbnailUnavailable: false,
        thumbnailUnavailableReason: null
      });
      return { available: true, filePath, filename };
    } catch (err) {
      logger.full(`[metadata] episode still lookup failed mediaType=${mediaType} id=${mediaFile.id} providerId=${record.providerId} message="${err.message}"`);
      return null;
    }
  }

  async fetchTmdbEpisode(providerId, season, episode) {
    const seasonNumber = Number.parseInt(season, 10);
    const episodeNumber = Number.parseInt(episode, 10);
    if (!Number.isFinite(seasonNumber) || !Number.isFinite(episodeNumber)) {
      return null;
    }

    const params = new URLSearchParams({
      language: this.config.language
    });
    return this.fetchJson(`${TMDB_API_BASE}/tv/${encodeURIComponent(providerId)}/season/${seasonNumber}/episode/${episodeNumber}?${params.toString()}`);
  }

  async generateLocalThumbnail(mediaType, mediaFile, record) {
    if (!this.ffmpeg || !mediaFile.filePath) {
      return { available: false, reason: "Local thumbnail generation is unavailable." };
    }

    const filename = safePosterFilename(`local-${mediaType}-${mediaFile.id}-${createId(`${mediaFile.filePath}:${mediaFile.mtimeMs || ""}`)}.webp`);
    const filePath = path.join(this.thumbnailDir, filename);
    if (!filePath.startsWith(this.thumbnailDir)) {
      return { available: false, reason: "Invalid thumbnail path." };
    }

    if (!await fileExists(filePath)) {
      await fs.mkdir(this.thumbnailDir, { recursive: true });
      try {
        await this.ffmpeg.generateThumbnail(mediaFile.filePath, filePath);
      } catch (err) {
        if (record) {
          await this.saveThumbnailState(record, {
            thumbnailUnavailable: true,
            thumbnailUnavailableReason: "ffmpeg-thumbnail-failed"
          });
        }
        logger.full(`[metadata] local thumbnail failed mediaType=${mediaType} id=${mediaFile.id} file="${mediaFile.filePath}" message="${err.message}"`);
        return { available: false, reason: "Local thumbnail generation failed." };
      }
    }

    if (record) {
      await this.saveThumbnailState(record, {
        thumbnailPath: mediaFile.filePath,
        thumbnailFilename: filename,
        thumbnailUnavailable: false,
        thumbnailUnavailableReason: null
      });
    }
    return { available: true, filePath, filename };
  }

  async saveThumbnailState(record, changes) {
    const updated = {
      ...record,
      ...changes
    };
    await this.store.save(updated);
    return updated;
  }

  thumbnailFilePath(filename) {
    const safeName = path.basename(filename);
    const filePath = path.join(this.thumbnailDir, safeName);
    if (!filePath.startsWith(this.thumbnailDir)) {
      return null;
    }
    return filePath;
  }

  async searchTmdb(query) {
    const results = await this.searchTmdbCandidates(query);
    if (results.length === 0) {
      return null;
    }

    const best = results[0];
    return best.score >= 250 ? best.result : null;
  }

  async searchTmdbCandidates(query) {
    const endpoint = query.kind === "tv" ? "search/tv" : "search/movie";
    const searchTitles = uniqueText([
      query.title,
      movieTitleWithoutSpecialSuffix(query)
    ]);
    const searches = [];
    for (const title of searchTitles) {
      const baseParams = {
        query: title,
        include_adult: "false",
        language: this.config.language,
        page: "1"
      };
      searches.push(baseParams);
      if (query.year) {
        searches.push({
          ...baseParams,
          [query.kind === "tv" ? "first_air_date_year" : "primary_release_year"]: String(query.year)
        });
      }
    }

    const resultsById = new Map();
    for (const search of searches) {
      const params = new URLSearchParams(search);
      const url = `${TMDB_API_BASE}/${endpoint}?${params.toString()}`;
      const data = await this.fetchJson(url);
      for (const result of Array.isArray(data.results) ? data.results : []) {
        if (result.id && !resultsById.has(result.id)) {
          resultsById.set(result.id, result);
        }
      }
    }

    const results = [...resultsById.values()];
    return rankedMatches(results, query).slice(0, 12);
  }

  async fetchTmdbDetails(kind, providerId) {
    const endpoint = kind === "tv" ? "tv" : "movie";
    const params = new URLSearchParams({
      language: this.config.language
    });
    return this.fetchJson(`${TMDB_API_BASE}/${endpoint}/${encodeURIComponent(providerId)}?${params.toString()}`);
  }

  async createFoundRecord(mediaType, mediaId, kind, result) {
    let resolvedResult = result;
    const providerId = result.id ? String(result.id) : null;
    if (providerId && (this.customMetadata.active() || (kind === "tv" && !Array.isArray(result.seasons)))) {
      try {
        resolvedResult = await this.fetchTmdbDetails(kind, providerId);
      } catch (err) {
        logger.full(`[metadata] TMDb details lookup failed kind=${kind} mediaType=${mediaType} id=${mediaId} providerId=${providerId} message="${err.message}"`);
      }
    }
    const title = kind === "tv" ? resolvedResult.name : resolvedResult.title;
    const releaseDate = kind === "tv" ? resolvedResult.first_air_date : resolvedResult.release_date;
    let posterPath = resolvedResult.poster_path || await this.findPosterPath(kind, providerId);
    let posterFilename = null;
    if (posterPath) {
      try {
        posterFilename = await this.cachePoster(kind, providerId, posterPath);
      } catch (err) {
        logger.full(`[metadata] primary poster failed mediaType=${mediaType} id=${mediaId} providerId=${providerId || "none"} posterPath="${posterPath}" message="${err.message}"`);
        const fallbackPath = await this.findPosterPath(kind, providerId, posterPath);
        if (fallbackPath) {
          posterPath = fallbackPath;
          posterFilename = await this.cachePoster(kind, providerId, posterPath);
        } else {
          throw err;
        }
      }
    }

    return {
      mediaType,
      mediaId,
      found: true,
      provider: "tmdb",
      providerId,
      title: title || null,
      releaseYear: releaseDate ? Number.parseInt(String(releaseDate).slice(0, 4), 10) || null : null,
      overview: resolvedResult.overview || null,
      posterPath,
      posterFilename,
      posterUnavailable: !posterPath,
      posterUnavailableReason: posterPath ? null : "no-poster-path",
      sourceJson: JSON.stringify(resolvedResult)
    };
  }

  async queryForMedia(mediaType, mediaFile) {
    let query = metadataQuery(this.appConfig, mediaType, mediaFile);
    if (query.kind !== "music" || !musicQueryNeedsTagFallback(query) || !this.ffmpeg) {
      return query;
    }

    try {
      const probe = await this.ffmpeg.probe(mediaFile.filePath, { analyzeduration: "1M", probesize: "1M" });
      query = musicQueryFromTags(query, probe);
    } catch (err) {
      logger.full(`[metadata] music tag fallback failed file="${mediaFile.filePath}" message="${err.message}"`);
    }
    return query;
  }

  async fetchMusicRecord(mediaType, mediaFile, query = metadataQuery(this.appConfig, mediaType, mediaFile)) {
    if (!isSearchableMusicQuery(query)) {
      if (mediaFile.localArtworkPath || mediaFile.hasEmbeddedArtwork) {
        return this.createLocalMusicRecord(mediaType, mediaFile);
      }
      return createMissingRecord(mediaType, mediaFile.id, this.musicMetadata.providerName(), JSON.stringify({
        musicIdentity: musicQueryIdentity(mediaFile),
        musicMetadataVersion: MUSIC_METADATA_VERSION
      }));
    }
    const result = await this.musicMetadata.find(mediaFile, {
      ...query,
      language: this.config.language,
      artworkLanguages: this.config.posterLanguages
    });
    if (result) return this.musicMetadata.createRecord(mediaType, mediaFile, result);
    if (mediaFile.localArtworkPath || mediaFile.hasEmbeddedArtwork) {
      return this.createLocalMusicRecord(mediaType, mediaFile);
    }
    return createMissingRecord(mediaType, mediaFile.id, this.musicMetadata.providerName(), JSON.stringify({
      musicIdentity: musicQueryIdentity(mediaFile),
      musicMetadataVersion: MUSIC_METADATA_VERSION
    }));
  }

  createLocalMusicRecord(mediaType, mediaFile) {
    return this.musicMetadata.createRecord(mediaType, mediaFile, {
      id: "",
      title: mediaFile.albumName || "Unknown Album",
      artist: mediaFile.albumArtist || mediaFile.artistName || "Unknown Artist",
      releaseDate: mediaFile.year ? `${mediaFile.year}-01-01` : null,
      releaseYear: Number.parseInt(mediaFile.year, 10) || null,
      overview: null,
      coverUrl: null,
      customPosterPath: null,
      details: true,
      raw: {}
    });
  }

  async fetchRecordForMedia(mediaType, mediaFile, query = metadataQuery(this.appConfig, mediaType, mediaFile)) {
    if (query.kind === "music") {
      return this.fetchMusicRecord(mediaType, mediaFile, query);
    }
    if (!this.customMetadata.active() && !this.config.tmdbReadAccessToken && !this.config.tmdbApiKey) {
      return createMissingRecord(mediaType, mediaFile.id, "tmdb");
    }
    const result = await this.searchTmdb(query);
    return result
      ? this.createFoundRecord(mediaType, mediaFile.id, query.kind, result)
      : createMissingRecord(mediaType, mediaFile.id, "tmdb");
  }

  async ensurePosterForRecord(record) {
    return this.work.run("automatic", [recordKey(record.mediaType, record.mediaId)], async () => {
      const current = await this.store.get(record.mediaType, record.mediaId);
      return current ? this.repairPosterForRecord(current) : record;
    });
  }

  async repairPosterForRecord(record) {
    if (!record.found || record.posterFilename) {
      return record;
    }

    if (isStoredMusicRecord(record)) {
      if (!isCurrentMusicRecord(record, this.musicMetadata.providerName())) return record;
      const updated = await this.musicMetadata.ensurePoster(record);
      await this.store.save(updated);
      return updated;
    }

    const kind = kindForMediaType(this.appConfig, record.mediaType);
    if (!kind || !record.providerId) {
      return this.markPosterUnavailable(record, "missing-provider-id");
    }

    const posterPath = await this.resolvePosterPathForRecord(record);
    if (!posterPath) {
      return this.markPosterUnavailable(record, "no-poster-path");
    }

    logger.full(`[metadata] poster fallback found mediaType=${record.mediaType} id=${record.mediaId} providerId=${record.providerId} posterPath="${posterPath}"`);
    const updated = {
      ...record,
      posterPath,
      posterFilename: await this.cachePoster(kind, record.providerId, posterPath),
      posterUnavailable: false,
      posterUnavailableReason: null
    };
    await this.store.save(updated);
    return updated;
  }

  async markPosterUnavailable(record, reason) {
    if (record.posterUnavailable) {
      return record;
    }

    const updated = {
      ...record,
      posterUnavailable: true,
      posterUnavailableReason: reason
    };
    logger.full(`[metadata] poster unavailable mediaType=${record.mediaType} id=${record.mediaId} reason=${reason}`);
    await this.store.save(updated);
    return updated;
  }

  async resolvePosterPathForRecord(record) {
    const kind = kindForMediaType(this.appConfig, record.mediaType);
    if (!kind || !record.providerId) {
      return record.posterPath || null;
    }

    if (!record.posterPath) {
      const fallbackPath = await this.findPosterPath(kind, record.providerId);
      if (!fallbackPath) {
        return null;
      }

      const updated = {
        ...record,
        posterPath: fallbackPath,
        posterFilename: await this.cachePoster(kind, record.providerId, fallbackPath),
        posterUnavailable: false,
        posterUnavailableReason: null
      };
      await this.store.save(updated);
      return fallbackPath;
    }

    try {
      await this.cachePosterFile(record.posterPath, posterFilenameFor(kind, record.providerId, this.config.posterSize, record.posterPath));
      return record.posterPath;
    } catch (err) {
      logger.full(`[metadata] saved poster failed mediaType=${record.mediaType} id=${record.mediaId} posterPath="${record.posterPath}" message="${err.message}"`);
      const fallbackPath = await this.findPosterPath(kind, record.providerId, record.posterPath);
      if (!fallbackPath) {
        throw err;
      }

      const updated = {
        ...record,
        posterPath: fallbackPath,
        posterFilename: await this.cachePoster(kind, record.providerId, fallbackPath),
        posterUnavailable: false,
        posterUnavailableReason: null
      };
      await this.store.save(updated);
      return fallbackPath;
    }
  }

  async findPosterPath(kind, providerId, excludedPath = null) {
    if (!providerId) {
      return null;
    }

    const endpoint = kind === "tv" ? `tv/${providerId}/images` : `movie/${providerId}/images`;
    const params = new URLSearchParams({
      include_image_language: this.config.posterLanguages.join(",")
    });
    const data = await this.fetchJson(`${TMDB_API_BASE}/${endpoint}?${params.toString()}`);
    const posters = (Array.isArray(data.posters) ? data.posters : [])
      .filter((poster) => poster.file_path && poster.file_path !== excludedPath);
    const selected = selectPoster(posters, this.config.posterLanguages);
    return selected ? selected.file_path : null;
  }

  async cachePoster(kind, providerId, posterPath) {
    const filename = posterFilenameFor(kind, providerId, this.config.posterSize, posterPath);
    await this.cachePosterFile(posterPath, filename);
    return filename;
  }

  async cachePosterFile(posterPath, filename) {
    const safeName = this.cachedImages.filename(safePosterFilename(filename));
    const filePath = path.join(this.posterDir, safeName);

    try {
      await fs.access(filePath);
      return safeName;
    } catch (err) {
      if (err.code !== "ENOENT") {
        throw err;
      }
    }

    const customAssetId = assetIdFromPath(posterPath);
    if (customAssetId) {
      return this.cachedImages.cacheBuffer(await this.customMetadata.artwork(customAssetId), this.posterDir, safeName, ".webp");
    }

    const response = await fetch(`${TMDB_IMAGE_BASE}/${this.config.posterSize}${posterPath}`);
    if (!response.ok) {
      throw new Error(`TMDb poster download failed with HTTP ${response.status}`);
    }

    return this.cachedImages.cacheBuffer(Buffer.from(await response.arrayBuffer()), this.posterDir, safeName, path.extname(posterPath) || ".jpg");
  }

  async cacheThumbnailFile(thumbnailPath, filename) {
    const safeName = this.cachedImages.filename(safePosterFilename(filename));
    const filePath = path.join(this.thumbnailDir, safeName);

    try {
      await fs.access(filePath);
      return safeName;
    } catch (err) {
      if (err.code !== "ENOENT") {
        throw err;
      }
    }

    const customAssetId = assetIdFromPath(thumbnailPath);
    if (customAssetId) {
      return this.cachedImages.cacheBuffer(await this.customMetadata.artwork(customAssetId), this.thumbnailDir, safeName, ".webp");
    }

    const response = await fetch(`${TMDB_IMAGE_BASE}/${this.config.thumbnailSize}${thumbnailPath}`);
    if (!response.ok) {
      throw new Error(`TMDb thumbnail download failed with HTTP ${response.status}`);
    }

    return this.cachedImages.cacheBuffer(Buffer.from(await response.arrayBuffer()), this.thumbnailDir, safeName, path.extname(thumbnailPath) || ".jpg");
  }

  async cacheManualPoster(mediaType, mediaId, source) {
    const sourceValue = source.url || source.filePath;
    const filename = safePosterFilename(`manual-${mediaType}-${mediaId}-${createId(sourceValue)}.webp`);

    if (source.url) {
      const response = await fetch(source.url);
      if (!response.ok) {
        throw new Error(`Manual poster download failed with HTTP ${response.status}`);
      }

      return this.cachedImages.cacheBuffer(Buffer.from(await response.arrayBuffer()), this.posterDir, filename, imageExtension(source.url));
    }

    return this.cachedImages.cacheFile(source.filePath, this.posterDir, filename);
  }

  async fetchJson(url) {
    if (this.customMetadata.active()) {
      return this.customMetadata.fetchVideoUrl(url);
    }
    const headers = {
      Accept: "application/json"
    };

    if (this.config.tmdbReadAccessToken) {
      headers.Authorization = `Bearer ${this.config.tmdbReadAccessToken}`;
    }

    const requestUrl = this.config.tmdbApiKey && !this.config.tmdbReadAccessToken
      ? withApiKey(url, this.config.tmdbApiKey)
      : url;
    const response = await fetch(requestUrl, { headers });
    if (!response.ok) {
      throw new Error(`TMDb metadata lookup failed with HTTP ${response.status}`);
    }

    return response.json();
  }
}

function metadataQuery(config, mediaType, mediaFile) {
  if (kindForMediaType(config, mediaType) === "music") {
    if (mediaFile.musicEntityType === "artist") {
      const artist = cleanMetadataSearchText(mediaFile.artistName || mediaFile.title || "Unknown Artist");
      return {
        kind: "music",
        searchType: "artist",
        title: artist,
        artist,
        year: null,
        artistId: mediaFile.musicBrainzArtistId || mediaFile.musicBrainzAlbumArtistId || null
      };
    }
    return {
      kind: "music",
      searchType: "album",
      title: cleanMetadataSearchText(mediaFile.albumName || "Unknown Album"),
      artist: cleanMetadataSearchText(mediaFile.albumArtist || mediaFile.artistName || "Unknown Artist"),
      year: mediaFile.year || null,
      releaseId: mediaFile.musicBrainzReleaseId || null,
      releaseGroupId: mediaFile.musicBrainzReleaseGroupId || null
    };
  }
  if (kindForMediaType(config, mediaType) === "movie") {
    const parsed = mediaFile.title && mediaFile.year
      ? { title: mediaFile.title, year: mediaFile.year }
      : splitTitleYear(mediaFile.title || mediaFile.folder || mediaFile.filename);
    return {
      kind: "movie",
      title: cleanMovieMetadataTitle(parsed.title),
      year: mediaFile.year || parsed.year
    };
  }

  const parsed = splitTitleYear(mediaFile.showName || mediaFile.title || mediaFile.filename);
  return {
    kind: "tv",
    title: cleanMetadataSearchText(parsed.title),
    year: parsed.year
  };
}

function kindForMediaType(config, mediaType) {
  const library = (config.libraries || []).find((entry) => entry.key === mediaType);
  return library && library.type === "movies"
    ? "movie"
    : library && library.type === "tv"
      ? "tv"
      : library && library.type === "music" ? "music" : null;
}

function isMusicMediaType(config, mediaType) {
  return kindForMediaType(config, mediaType) === "music";
}

function isLocalThumbnailLibrary(config, mediaType) {
  const library = (config.libraries || []).find((entry) => entry.key === mediaType);
  return Boolean(library && library.localThumbnails);
}

function selectPoster(posters, preferredLanguages) {
  if (posters.length === 0) {
    return null;
  }

  const languageRank = new Map(preferredLanguages.map((language, index) => [language.toLowerCase(), index]));
  return [...posters].sort((a, b) => (
    posterLanguageRank(a, languageRank) - posterLanguageRank(b, languageRank)
    || (b.vote_average || 0) - (a.vote_average || 0)
    || (b.vote_count || 0) - (a.vote_count || 0)
    || (b.width || 0) - (a.width || 0)
  ))[0];
}

function posterLanguageRank(poster, languageRank) {
  const language = poster.iso_639_1 === null || poster.iso_639_1 === undefined
    ? "null"
    : String(poster.iso_639_1).toLowerCase();
  return languageRank.has(language) ? languageRank.get(language) : languageRank.size + 1;
}

function metadataQueryKey(query) {
  return [
    query.kind,
    query.searchType || "",
    query.title.toLowerCase(),
    String(query.artist || "").toLowerCase(),
    query.year || "",
    query.releaseId || "",
    query.releaseGroupId || ""
  ].join(":");
}

function listIndexedMediaFiles(index) {
  return (index.libraries || []).flatMap((library) => (
    library.noMetadata || library.type === "images"
      ? []
      :
    library.type === "movies"
      ? movieFiles(index[library.key], library.key)
      : library.type === "music"
        ? musicFiles(index[library.key], library.key)
        : [...movieFiles(index[library.key], library.key), ...episodeFiles(index[library.key], library.key)]
  ));
}

function interleaveByMediaType(mediaFiles) {
  const groups = new Map();
  for (const media of mediaFiles) {
    const items = groups.get(media.mediaType) || [];
    items.push(media);
    groups.set(media.mediaType, items);
  }

  const result = [];
  while (groups.size > 0) {
    for (const [mediaType, items] of [...groups.entries()]) {
      const item = items.shift();
      if (item) {
        result.push(item);
      }
      if (items.length === 0) {
        groups.delete(mediaType);
      }
    }
  }

  return result;
}

function movieFiles(collection, mediaType) {
  return (collection && collection.items || []).map((file) => ({ mediaType, file }));
}

function episodeFiles(collection, mediaType) {
  return (collection && collection.shows || []).flatMap((show) => show.seasons.flatMap((season) => (
    season.episodes.map((file) => ({ mediaType, file }))
  )));
}

function musicFiles(collection, mediaType) {
  const artists = (collection && collection.artists || []).map((artist) => ({
    mediaType,
    file: {
      id: artist.id,
      title: artist.name,
      artistId: artist.id,
      artistName: artist.name,
      filePath: artist.path || null,
      musicBrainzArtistId: artist.musicBrainzArtistId || null,
      musicEntityType: "artist"
    }
  }));
  const tracks = Object.values(collection && collection.tracksById || {}).map((file) => ({ mediaType, file }));
  return [...artists, ...tracks];
}

function copyRecordForMedia(record, mediaType, mediaId, mediaFile = null) {
  const copied = {
    ...record,
    mediaType,
    mediaId
  };
  if (isStoredMusicRecord(record) && mediaFile) {
    const source = parseSourceJson(record.sourceJson) || {};
    copied.title = mediaFile.musicEntityType === "artist"
      ? mediaFile.artistName || mediaFile.title
      : mediaFile.title || mediaFile.filename;
    copied.sourceJson = JSON.stringify({
      ...source,
      ...(mediaFile.musicEntityType === "artist" ? { artistName: copied.title } : { trackTitle: copied.title }),
      musicIdentity: musicQueryIdentity(mediaFile),
      musicMetadataVersion: MUSIC_METADATA_VERSION,
      aliases: uniqueText([...(source.aliases || []), mediaFile.artistName, mediaFile.albumName])
    });
  }
  return copied;
}

function episodeRecordForShow(showRecord, episode, episodeMatches) {
  const season = Number.parseInt(episode.season, 10);
  const episodeNumber = Number.parseInt(episode.episode, 10);
  const seasonChecked = episodeMatches.resolvedSeasons.has(season);
  const matchedEpisode = seasonChecked
    ? episodeMatches.matches.get(`${season}:${episodeNumber}`) || null
    : null;
  const source = parseSourceJson(showRecord.sourceJson) || {};

  return {
    ...showRecord,
    mediaId: episode.id,
    sourceJson: JSON.stringify({
      ...source,
      mediaBakerEpisode: {
        matched: seasonChecked ? Boolean(matchedEpisode) : null,
        season,
        episode: episodeNumber,
        name: matchedEpisode && matchedEpisode.name || null,
        providerId: matchedEpisode && matchedEpisode.id ? String(matchedEpisode.id) : null,
        overview: seasonChecked ? matchedEpisode?.overview || null : undefined
      }
    })
  };
}

function episodeMatchStatus(source) {
  const matched = source?.mediaBakerEpisode?.matched;
  return typeof matched === "boolean" ? matched : null;
}

function mediaFileMap(index) {
  return new Map(listIndexedMediaFiles(index).map(({ mediaType, file }) => [
    recordKey(mediaType, file.id),
    file
  ]));
}

function recordKey(mediaType, mediaId) {
  return `${mediaType}:${mediaId}`;
}

function titleForMediaFile(file) {
  if (!file) {
    return null;
  }

  return file.title || file.showName || file.folder || file.filename || null;
}

function subtitleForMediaFile(file) {
  if (!file) {
    return null;
  }

  if (file.showName) {
    return `${file.showName} S${pad(file.season)}E${pad(file.episode)}`;
  }

  return file.year ? String(file.year) : file.filename || null;
}

function pad(value) {
  return String(value || 0).padStart(2, "0");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function splitTitleYear(value, allowBareYear = true) {
  const text = String(value || "").trim();
  const wrappedMatch = text.match(/^(.*)\s+(?:\((\d{4})\)|\[(\d{4})\])$/);
  if (wrappedMatch) {
    const year = wrappedMatch[2] || wrappedMatch[3];
    return {
      title: wrappedMatch[1].trim(),
      year: Number.parseInt(year, 10)
    };
  }

  const bareMatch = text.match(/^(.*?)\s+((?:18|19|20)\d{2})$/);
  const bareYear = bareMatch ? Number.parseInt(bareMatch[2], 10) : null;
  const bareTitle = bareMatch ? bareMatch[1].trim() : "";
  const plausibleBareYear = bareYear >= 1878 && bareYear <= new Date().getFullYear() + 1;
  const titleTreatsYearAsName = /(?:\b(?:of|in)|:)$/i.test(bareTitle);
  const useBareYear = Boolean(allowBareYear && bareTitle && plausibleBareYear && !titleTreatsYearAsName);

  return {
    title: useBareYear ? bareTitle : text,
    year: useBareYear ? bareYear : null
  };
}

function rankedMatches(results, query) {
  return [...results]
    .map((result, index) => ({
      result,
      score: tmdbMatchScore(result, query) - index
    }))
    .sort((a, b) => b.score - a.score);
}

function tmdbMatchScore(result, query) {
  const queryTitle = normalizeTitle(query.title);
  const candidateTitles = uniqueText([
    result.title,
    result.name,
    result.original_title,
    result.original_name
  ]).map(normalizeTitle).filter(Boolean);
  let score = 0;

  for (const title of candidateTitles) {
    if (title === queryTitle) {
      score = Math.max(score, 1000);
    } else if (title.startsWith(queryTitle) || queryTitle.startsWith(title)) {
      score = Math.max(score, 700);
    } else if (title.includes(queryTitle) || queryTitle.includes(title)) {
      score = Math.max(score, 450);
    } else {
      score = Math.max(score, sharedTokenScore(title, queryTitle));
    }
  }

  if (query.year) {
    const candidateYear = resultYear(result, query.kind);
    if (candidateYear) {
      const delta = Math.abs(candidateYear - query.year);
      if (delta === 0) {
        score += 180;
      } else if (delta <= 2) {
        score += 120;
      } else if (delta <= 5) {
        score += 70;
      } else {
        score += Math.max(0, 30 - delta);
      }
    }
  }

  score += Math.min(Number(result.vote_count) || 0, 1000) / 100;
  score += Math.min(Number(result.popularity) || 0, 200) / 20;
  return score;
}

function sharedTokenScore(left, right) {
  const leftTokens = new Set(left.split(" ").filter(Boolean));
  const rightTokens = right.split(" ").filter(Boolean);
  if (leftTokens.size === 0 || rightTokens.length === 0) {
    return 0;
  }

  const matches = rightTokens.filter((token) => leftTokens.has(token)).length;
  if (matches === 0) {
    return 0;
  }

  return Math.floor((matches / rightTokens.length) * 300);
}

function resultYear(result, kind) {
  const date = kind === "tv" ? result.first_air_date : result.release_date;
  return date ? Number.parseInt(String(date).slice(0, 4), 10) || null : null;
}

function normalizeManualMetadataQuery(defaultQuery, input = {}) {
  const rawTitle = String(input.title || "").trim();
  const rawYear = input.year === null || input.year === undefined ? "" : String(input.year).trim();
  const split = rawTitle
    ? splitTitleYear(rawTitle, !(defaultQuery.kind === "movie" && rawYear))
    : { title: defaultQuery.title, year: defaultQuery.year };
  const parsedYear = rawYear ? Number.parseInt(rawYear, 10) : split.year;

  return {
    ...defaultQuery,
    title: defaultQuery.kind === "movie"
      ? cleanMovieMetadataTitle(split.title || defaultQuery.title)
      : cleanMetadataSearchText(split.title || defaultQuery.title),
    artist: cleanMetadataSearchText(input.artist || defaultQuery.artist || ""),
    year: Number.isFinite(parsedYear) && parsedYear > 0 ? parsedYear : null
  };
}

function toPublicCandidate(candidate, kind) {
  const result = candidate.result;
  const title = kind === "tv" ? result.name : result.title;
  const originalTitle = kind === "tv" ? result.original_name : result.original_title;
  const date = kind === "tv" ? result.first_air_date : result.release_date;
  const year = date ? Number.parseInt(String(date).slice(0, 4), 10) || null : null;

  return {
    provider: "tmdb",
    providerId: result.id ? String(result.id) : null,
    title: title || originalTitle || "Untitled",
    originalTitle: originalTitle || null,
    year,
    overview: result.overview || "",
    posterPath: result.poster_path || null,
    posterUrl: customPosterUrl(result.poster_path) || (result.poster_path ? `${TMDB_IMAGE_BASE}/w185${result.poster_path}` : null),
    score: Math.round(candidate.score),
    popularity: Number(result.popularity) || 0,
    voteCount: Number(result.vote_count) || 0
  };
}

function customPosterUrl(value) {
  const assetId = assetIdFromPath(value);
  return assetId ? `/api/catalog/metadata/custom-poster/${encodeURIComponent(assetId)}` : null;
}

function normalizeTitle(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function metadataUnavailableReason(config, music = false) {
  if (!config.enabled) {
    return { available: false, cached: false, reason: "Metadata lookup is disabled." };
  }
  if (config.source === "custom") {
    if (!config.customService.baseUrl || !config.customService.apiKey) {
      return { available: false, cached: false, reason: "Custom metadata cacher URL and API key are required." };
    }
    return null;
  }
  if (music) {
    return null;
  }
  if (config.provider !== "tmdb") {
    return { available: false, cached: false, reason: `Unsupported metadata provider: ${config.provider}` };
  }
  if (!config.tmdbReadAccessToken && !config.tmdbApiKey) {
    return { available: false, cached: false, reason: "TMDb credentials are not configured." };
  }

  return null;
}

function createMissingRecord(mediaType, mediaId, provider, sourceJson = null) {
  return {
    mediaType,
    mediaId,
    found: false,
    provider,
    providerId: null,
    title: null,
    releaseYear: null,
    overview: null,
    posterPath: null,
    posterFilename: null,
    posterUnavailable: false,
    posterUnavailableReason: null,
    thumbnailPath: null,
    thumbnailFilename: null,
    thumbnailUnavailable: false,
    thumbnailUnavailableReason: null,
    sourceJson
  };
}

function recordNeedsCoreRefresh(record) {
  const source = parseSourceJson(record && record.sourceJson) || {};
  if (source.musicEntityType === "artist") return !record.title;
  return !record.title || !record.releaseYear || !record.overview;
}

function musicQueryIdentity(mediaFile) {
  if (mediaFile.musicEntityType === "artist") {
    return {
      entityType: "artist",
      artistName: String(mediaFile.artistName || mediaFile.title || "Unknown Artist").trim(),
      artistId: mediaFile.musicBrainzArtistId || mediaFile.musicBrainzAlbumArtistId || null
    };
  }
  return {
    entityType: "album",
    artistName: String(mediaFile.albumArtist || mediaFile.artistName || "Unknown Artist").trim(),
    albumName: String(mediaFile.albumName || "Unknown Album").trim(),
    year: Number.parseInt(mediaFile.year, 10) || null,
    releaseId: mediaFile.musicBrainzReleaseId || null,
    releaseGroupId: mediaFile.musicBrainzReleaseGroupId || null
  };
}

function musicRecordNeedsIdentityRefresh(record, mediaFile, provider) {
  if (!record) return false;
  if (record.provider !== provider) return true;
  const source = parseSourceJson(record.sourceJson) || {};
  if (source.musicMetadataVersion !== MUSIC_METADATA_VERSION) return true;
  const cachedIdentity = source.musicIdentity || {
    artistName: source.artistName,
    albumName: source.albumName,
    year: source.year,
    releaseId: source.releaseId || source.musicBrainzReleaseId,
    releaseGroupId: source.releaseGroupId
  };
  return JSON.stringify(cachedIdentity) !== JSON.stringify(musicQueryIdentity(mediaFile));
}

function isStoredMusicRecord(record) {
  if (!record) return false;
  if (["deezer", "musicbrainz"].includes(record.provider)) return true;
  const source = parseSourceJson(record.sourceJson) || {};
  return Boolean(source.musicIdentity);
}

function isCurrentMusicRecord(record, provider) {
  if (!isStoredMusicRecord(record) || record.provider !== provider) return false;
  const source = parseSourceJson(record.sourceJson) || {};
  return source.musicMetadataVersion === MUSIC_METADATA_VERSION;
}

function musicQueryNeedsTagFallback(query) {
  return !isSearchableMusicQuery(query)
    || /^unknown artist$/i.test(String(query.artist || "").trim());
}

function isSearchableMusicQuery(query) {
  const title = cleanMetadataSearchText(query && query.title);
  if (query && query.searchType === "artist") {
    return Boolean(title) && !/^unknown artist$/i.test(title);
  }
  return Boolean(title)
    && !/^unknown album$/i.test(title)
    && !/^(?:cd|disc|disk)\s*\d+$/i.test(title);
}

function musicQueryFromTags(fallback, probe) {
  const tags = normalizedProbeTags(probe);
  const taggedYear = Number.parseInt(String(tags.date || tags.year || "").slice(0, 4), 10) || null;
  return {
    ...fallback,
    title: cleanMetadataSearchText(tags.album || fallback.title),
    artist: cleanMetadataSearchText(tags.album_artist || tags.albumartist || tags.artist || fallback.artist),
    year: taggedYear || fallback.year || null
  };
}

function normalizedProbeTags(probe) {
  const sources = [
    probe && probe.format && probe.format.tags,
    ...(probe && Array.isArray(probe.streams) ? probe.streams.map((stream) => stream.tags) : [])
  ];
  const tags = {};
  for (const source of sources) {
    for (const [key, value] of Object.entries(source || {})) {
      const normalizedKey = String(key || "").toLowerCase();
      if (normalizedKey && tags[normalizedKey] === undefined && value !== undefined && value !== null) {
        tags[normalizedKey] = String(value).trim();
      }
    }
  }
  return tags;
}

function cleanMetadataSearchText(value) {
  return String(value || "")
    .normalize("NFKC")
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanMovieMetadataTitle(value) {
  const original = String(value || "").trim();
  const cleaned = original
    .replace(/\[[^\]]*]/g, " ")
    .replace(/\{[^}]*}/g, " ")
    .replace(/^\s*0\d{1,2}(?:\s*[-.:_]\s*|\s+)/u, "")
    .replace(/\b(?:complete|full)\s+(?:movie|film)\b/giu, " ")
    .replace(/\b(?:movie|film)\s+complete\b/giu, " ");
  return cleanMetadataSearchText(cleaned) || cleanMetadataSearchText(original);
}

function movieTitleWithoutSpecialSuffix(query) {
  if (!query || query.kind !== "movie") return null;
  const title = String(query.title || "").trim();
  const stripped = title.replace(/\s+special$/i, "").trim();
  return stripped !== title && stripped.split(/\s+/).filter(Boolean).length >= 2
    ? stripped
    : null;
}

function createManualRecord(mediaType, mediaFile) {
  return {
    mediaType,
    mediaId: mediaFile.id,
    found: true,
    provider: "manual",
    providerId: null,
    title: titleForMediaFile(mediaFile),
    releaseYear: mediaFile.year || null,
    overview: null,
    posterPath: null,
    posterFilename: null,
    posterUnavailable: false,
    posterUnavailableReason: null,
    thumbnailPath: null,
    thumbnailFilename: null,
    thumbnailUnavailable: false,
    thumbnailUnavailableReason: null,
    sourceJson: null
  };
}

function toPublicRecord(record, cached) {
  if (!record.found) {
    return {
      available: false,
      cached,
      provider: record.provider
    };
  }

  const source = parseSourceJson(record.sourceJson);
  return {
    available: true,
    cached,
    provider: record.provider,
    providerId: record.providerId,
    musicEntityType: source?.musicEntityType || source?.musicIdentity?.entityType || null,
    title: record.title,
    aliases: metadataAliases(record, source),
    releaseYear: record.releaseYear,
    overview: record.overview,
    posterFilename: record.posterFilename,
    posterUnavailable: Boolean(record.posterUnavailable),
    posterUnavailableReason: record.posterUnavailableReason || null,
    episodeMatched: episodeMatchStatus(source),
    episodeOverview: source?.mediaBakerEpisode?.overview
  };
}

function seasonMetadataFromRecord(record) {
  const source = parseSourceJson(record && record.sourceJson);
  const seasons = source && Array.isArray(source.seasons) ? source.seasons : [];
  return new Map(seasons.map((season) => {
    const seasonNumber = Number.parseInt(season.season_number, 10);
    if (!Number.isFinite(seasonNumber)) return null;
    const airDate = season.air_date || null;
    return [seasonNumber, {
      season: seasonNumber,
      providerId: season.id ? String(season.id) : null,
      name: season.name || null,
      overview: season.overview || "",
      airDate,
      year: airDate ? Number.parseInt(String(airDate).slice(0, 4), 10) || null : null,
      providerEpisodeCount: Number.parseInt(season.episode_count, 10) || null
    }];
  }).filter(Boolean));
}

function isEpisodeFile(mediaFile) {
  return mediaFile
    && mediaFile.showId
    && mediaFile.season !== null
    && mediaFile.season !== undefined
    && mediaFile.episode !== null
    && mediaFile.episode !== undefined;
}

function metadataAliases(record, source) {
  return uniqueText([
    source && source.title,
    source && source.name,
    source && source.original_title,
    source && source.original_name,
    source && source.artistName,
    source && source.albumName,
    ...(source && Array.isArray(source.aliases) ? source.aliases : [])
  ].filter((value) => value && value !== record.title));
}

function parseSourceJson(value) {
  if (!value) {
    return null;
  }

  try {
    return JSON.parse(value);
  } catch (err) {
    return null;
  }
}

function selectParentShowPosterRecord(records, showId) {
  const found = (records || []).filter((record) => record && record.found);
  const direct = found.find((record) => record.mediaId === showId) || null;
  const canonical = direct || mostCommonParentShowRecord(found);
  if (!canonical) return { record: null };

  const matching = found.filter((record) => sameParentMetadata(record, canonical));
  const record = [direct, canonical, ...matching]
    .filter(Boolean)
    .find((candidate) => candidate.posterFilename)
    || canonical;
  return { record };
}

function mostCommonParentShowRecord(records) {
  const groups = new Map();
  for (const record of records) {
    const key = parentMetadataKey(record);
    if (!key) continue;
    const group = groups.get(key) || [];
    group.push(record);
    groups.set(key, group);
  }
  return [...groups.values()]
    .sort((first, second) => second.length - first.length)[0]?.[0]
    || records[0]
    || null;
}

function sameParentMetadata(first, second) {
  const firstKey = parentMetadataKey(first);
  const secondKey = parentMetadataKey(second);
  return firstKey && secondKey ? firstKey === secondKey : first.mediaId === second.mediaId;
}

function parentMetadataKey(record) {
  const provider = String(record && record.provider || "").trim().toLowerCase();
  const providerId = String(record && record.providerId || "").trim();
  return provider && providerId ? `${provider}:${providerId}` : null;
}

function uniqueText(values) {
  const seen = new Set();
  return values.filter((value) => {
    const text = String(value || "").trim();
    const key = text.toLowerCase();
    if (!text || seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function withApiKey(url, apiKey) {
  const requestUrl = new URL(url);
  requestUrl.searchParams.set("api_key", apiKey);
  return requestUrl.toString();
}

function posterFilenameFor(kind, providerId, posterSize, posterPath) {
  return safePosterFilename(`tmdb-${kind}-${providerId || createId(posterPath)}-${posterSize}.webp`);
}

function seasonPosterFilenameFor(providerId, season, posterSize) {
  return safePosterFilename(`tmdb-tv-${providerId}-season-${pad(season)}-${posterSize}.webp`);
}

function thumbnailFilenameFor(kind, providerId, thumbnailSize, thumbnailPath, mediaFile) {
  return safePosterFilename(`${kind}-${providerId || createId(thumbnailPath)}-s${pad(mediaFile.season)}e${pad(mediaFile.episode)}-${thumbnailSize}.webp`);
}

function safePosterFilename(value) {
  return value.replace(/[^a-z0-9._-]/gi, "_");
}

function imageExtension(value) {
  try {
    return path.extname(new URL(value).pathname) || ".jpg";
  } catch (err) {
    return path.extname(String(value || "")) || ".jpg";
  }
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch (err) {
    if (err.code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

function taskMediaSummary(media) {
  const file = media && media.file || media || {};
  return {
    id: file.id || null,
    mediaType: media && media.mediaType || null,
    title: file.title || file.name || file.filename || path.basename(file.filePath || "") || "Media item",
    filePath: file.filePath || null
  };
}

function cloneTaskMedia(media) {
  return media ? { ...media } : null;
}

function isTransientMetadataBackendError(err) {
  const status = Number(err && err.status);
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

module.exports = { MetadataService };
