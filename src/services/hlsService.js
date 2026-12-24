const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const { atomicWriteJson } = require("../utils/atomicFile");
const { SUBTITLE_EXTENSIONS, isAudioFile, normalizeAudioPreference } = require("../utils/mediaParsers");
const { normalizeQualityPreference, qualityProfileForProbe } = require("./qualityProfiles");
const logger = require("../utils/logger");

const SEEK_AHEAD_THRESHOLD_SECONDS = 30;
const SEEK_PRE_ROLL_SECONDS = 24;
const SEEK_REASSERT_INTERVAL_MS = 1500;
const HLS_CACHE_FORMAT_VERSION = "synthetic-vod-multitrack-v32";
const HLS_CACHE_FORMAT_MARKER = ".hls-cache-format";
const KEYFRAME_CACHE_FORMAT_VERSION = 3;
const MAXIMUM_COPIED_SEGMENT_SECONDS = 60;
const MAXIMUM_COPIED_SEGMENTS_PER_TARGET = 4;
// Keep input timestamps when FFmpeg reinitializes the audio filter graph.
const AUDIO_TIMELINE_RESAMPLE_FILTER = "aresample=async=1000";
const MEBIBYTE = 1024 * 1024;
const STORAGE_MONITOR_INTERVAL_MS = 3000;

class HlsService {
  constructor(config, ffmpeg, progress = null, keyframes = null) {
    this.config = config;
    this.ffmpeg = ffmpeg;
    this.progress = progress;
    this.keyframes = keyframes;
    this.activeSetups = new Map();
    this.activeTranscodes = new Map();
    this.keyframeSetups = new Map();
    this.keyframeWarmQueue = new Map();
    this.keyframeWarmRunning = false;
    this.keyframeWarmCurrent = null;
    this.keyframeWarmTotal = 0;
    this.keyframeWarmProcessed = 0;
    this.subtitleSetups = new Map();
    this.cacheFormatPromise = null;
    this.cacheAccess = new Map();
    this.cacheReaders = new Map();
    this.storagePressurePromise = null;
    this.storageMonitorTimer = null;
    this.storagePressureLogged = false;
  }

  queueKeyframeIndex(mediaFiles = []) {
    if (!this.keyframeWarmRunning && this.keyframeWarmQueue.size === 0) {
      this.keyframeWarmTotal = 0;
      this.keyframeWarmProcessed = 0;
    }
    let added = 0;
    for (const mediaFile of mediaFiles) {
      if (!keyframeMediaIdentity(mediaFile)) continue;
      const queueKey = keyframeRecordKey(mediaFile);
      if (!this.keyframeWarmQueue.has(queueKey)) added += 1;
      this.keyframeWarmQueue.set(queueKey, mediaFile);
    }
    if (added > 0) {
      this.keyframeWarmTotal += added;
      logger.info(`[hls] queued background keyframe indexing files=${added} pending=${this.keyframeWarmQueue.size}`);
    }
    this.startKeyframeWarmQueue();
  }

  async queueMissingKeyframeIndex(mediaFiles = []) {
    if (!this.keyframes) return;
    const missing = await this.keyframes.missingReferences(mediaFiles);
    if (missing.length > 0) {
      logger.info(`[hls] keyframe index backfill missing=${missing.length} indexedMedia=${mediaFiles.length}`);
      this.queueKeyframeIndex(missing);
    }
  }

  startKeyframeWarmQueue() {
    if (this.keyframeWarmRunning || this.keyframeWarmQueue.size === 0) return;
    this.keyframeWarmRunning = true;
    setImmediate(() => {
      this.drainKeyframeWarmQueue()
        .catch((error) => logger.error(`[hls] background keyframe indexing stopped message="${error.message}"`, error))
        .finally(() => {
          this.keyframeWarmRunning = false;
          this.startKeyframeWarmQueue();
        });
    });
  }

  async drainKeyframeWarmQueue() {
    await this.ensureCacheFormat();
    while (this.keyframeWarmQueue.size > 0) {
      const [queueKey, mediaFile] = this.keyframeWarmQueue.entries().next().value;
      this.keyframeWarmQueue.delete(queueKey);
      this.keyframeWarmCurrent = taskMediaSummary(mediaFile);
      try {
        const probe = mediaFile.probe || await this.ffmpeg.probe(mediaFile.filePath);
        const videoStream = mediaFile.videoStream || selectVideoStream(probe);
        if (videoStream && isCompatibleH264Stream(videoStream)) {
          await this.keyframeTimelineFor(mediaFile, probe, videoStream);
        } else if (videoStream && this.keyframes) {
          const stat = await sourceFileSignature(mediaFile.filePath);
          await this.keyframes.save({
            ...this.keyframeSignature(mediaFile, videoStream, stat),
            segments: []
          });
        }
      } catch (error) {
        logger.full(`[hls] background keyframe index skipped input="${mediaFile.filePath}" message="${summarizeFfmpegOutput(error.message)}"`);
      } finally {
        this.keyframeWarmCurrent = null;
        this.keyframeWarmProcessed += 1;
      }
      await delay(25);
    }
  }

  taskStatus() {
    return {
      keyframes: {
        running: this.keyframeWarmRunning,
        pending: this.keyframeWarmQueue.size,
        total: this.keyframeWarmTotal,
        processed: this.keyframeWarmProcessed,
        current: this.keyframeWarmCurrent ? { ...this.keyframeWarmCurrent } : null
      },
      setups: [...this.activeSetups.keys()].map((cacheKey) => ({ cacheKey })),
      transcodes: [...this.activeTranscodes.entries()].map(([cacheKey, active]) => ({
        cacheKey,
        inputPath: active.inputPath,
        resumeFromSegment: active.resumeFromSegment,
        prioritySegment: active.prioritySegment,
        startedAt: active.startedAt || null,
        lastAccessAt: active.lastAccessAt ? new Date(active.lastAccessAt).toISOString() : null,
        stopReason: active.stopReason,
        completed: Boolean(active.completed)
      }))
    };
  }

  shutdown() {
    if (this.storageMonitorTimer) {
      clearInterval(this.storageMonitorTimer);
      this.storageMonitorTimer = null;
    }
    for (const active of this.activeTranscodes.values()) {
      if (active.completed || active.stopReason) continue;
      active.stopReason = "shutdown";
      if (active.child) active.child.kill("SIGTERM");
    }
  }

  taskQueue(kind, offset = 0, limit = 50) {
    if (kind !== "keyframes") return { total: 0, offset: 0, items: [] };
    const start = Math.max(0, Number.parseInt(offset, 10) || 0);
    const size = Math.max(1, Math.min(Number.parseInt(limit, 10) || 50, 200));
    const items = [...this.keyframeWarmQueue.values()];
    return {
      total: items.length,
      offset: start,
      items: items.slice(start, start + size).map(taskMediaSummary)
    };
  }

  async prepare(mediaFile, options = {}) {
    await this.ensureCacheFormat();
    const indexedMediaFile = {
      ...mediaFile,
      mediaType: options.mediaType || mediaFile.mediaType,
      id: options.mediaId || mediaFile.id
    };
    const normalizedOptions = {
      audio: normalizeAudioPreference(options.audio, this.config.streaming.preferredAudioLanguage),
      subtitle: normalizeSubtitlePreference(options.subtitle),
      audioChannels: normalizeAudioChannelPreference(options.audioChannels || options.audioMode || options.channelMode),
      quality: normalizeQualityPreference(options.quality),
      rendition: normalizeRendition(options.rendition)
    };
    logger.info(`[hls] prepare file="${indexedMediaFile.filePath}" requestedAudio=${options.audio || "default"} selectedAudio=${normalizedOptions.audio} subtitle=${normalizedOptions.subtitle} audioChannels=${normalizedOptions.audioChannels} quality=${normalizedOptions.quality}`);
    const cacheKey = await this.buildCacheKey(indexedMediaFile.filePath, normalizedOptions);
    const cacheDir = path.join(this.config.hls.cachePath, cacheKey);
    const playlistPath = path.join(cacheDir, "master.m3u8");
    this.touchCache(cacheKey);

    if (this.activeSetups.has(cacheKey)) {
      logger.info(`[hls] joining active ffmpeg setup cacheKey=${cacheKey}`);
      await this.activeSetups.get(cacheKey);
      return this.result(cacheKey, cacheDir, playlistPath);
    }

    const setup = this.prepareCache(indexedMediaFile, normalizedOptions, cacheDir, playlistPath, cacheKey)
      .finally(() => {
        if (this.activeSetups.get(cacheKey) === setup) this.activeSetups.delete(cacheKey);
      });
    this.activeSetups.set(cacheKey, setup);
    await setup;
    return this.result(cacheKey, cacheDir, playlistPath);
  }

  async prepareCache(indexedMediaFile, normalizedOptions, cacheDir, playlistPath, cacheKey) {
    if (this.activeTranscodes.has(cacheKey)) {
      this.touchTranscode(cacheKey);
      logger.info(`[hls] joining active transcode cacheKey=${cacheKey}`);
      return;
    }
    if (await this.isUsableCache(cacheKey)) {
      logger.info(`[hls] cache hit cacheKey=${cacheKey} playlist="${playlistPath}"`);
      return;
    }
    const existingManifest = await this.readManifestIfPresent(cacheKey);
    const resumeState = existingManifest ? await this.resumeState(cacheDir, existingManifest) : { complete: false, resumeFromSegment: 0 };
    if (resumeState.complete) {
      logger.info(`[hls] segment cache complete cacheKey=${cacheKey} playlist="${playlistPath}"`);
      return;
    }
    const effectiveResumeState = canResumePartialTranscode(normalizedOptions)
      ? resumeState
      : { complete: false, resumeFromSegment: 0 };
    logger.info(`[hls] cache miss cacheKey=${cacheKey}; starting ffmpeg setup`);
    await this.startHls(indexedMediaFile, normalizedOptions, cacheDir, playlistPath, cacheKey, {
      resumeFromSegment: effectiveResumeState.resumeFromSegment,
      resumeFromSeconds: existingManifest
        ? segmentStartSeconds(existingManifest, effectiveResumeState.resumeFromSegment)
        : 0,
      preserveCache: Boolean(existingManifest),
      segmentTimeline: existingManifest ? existingManifest.segments || null : undefined,
      sourceSignature: existingManifest && existingManifest.sourceSignature
    });
  }

  prepareAudioRendition(mediaFile, options = {}) {
    return this.prepare(mediaFile, { ...options, subtitle: "none", rendition: "audio" });
  }

  async prepareSubtitleRendition(mediaFile, subtitleId) {
    await this.ensureCacheFormat();
    const selectedSubtitle = normalizeSubtitlePreference(subtitleId);
    if (["none", "auto"].includes(selectedSubtitle)) {
      throw new Error("A text subtitle track is required");
    }

    const cacheKey = await this.buildCacheKey(mediaFile.filePath, {
      rendition: "subtitle",
      subtitleFormatVersion: 3,
      subtitle: selectedSubtitle
    });
    const cacheDir = path.join(this.config.hls.cachePath, cacheKey);
    const subtitlePath = path.join(cacheDir, "subtitle.vtt");
    const metadataPath = path.join(cacheDir, "subtitle.json");
    this.touchCache(cacheKey);

    if (await fileExists(subtitlePath)) {
      const metadata = await readJsonFile(metadataPath);
      if (Number.isFinite(Number(metadata && metadata.duration))) {
        return { cacheKey, subtitlePath, duration: Number(metadata.duration) };
      }
      const probe = await this.ffmpeg.probe(mediaFile.filePath, { useDefaultProbeLimits: true });
      const duration = mediaDurationSeconds(probe);
      await fs.writeFile(metadataPath, JSON.stringify({ duration }), "utf8");
      return { cacheKey, subtitlePath, duration };
    }
    if (this.subtitleSetups.has(cacheKey)) {
      return this.subtitleSetups.get(cacheKey);
    }

    const setup = this.createSubtitleRendition(mediaFile, selectedSubtitle, cacheKey, cacheDir, subtitlePath, metadataPath)
      .finally(() => this.subtitleSetups.delete(cacheKey));
    this.subtitleSetups.set(cacheKey, setup);
    return setup;
  }

  async createSubtitleRendition(mediaFile, subtitleId, cacheKey, cacheDir, subtitlePath, metadataPath) {
    const probe = await this.ffmpeg.probe(mediaFile.filePath, { useDefaultProbeLimits: true });
    let source = await this.subtitleRenditionSource(mediaFile.filePath, probe, subtitleId);
    await fs.rm(cacheDir, { recursive: true, force: true });
    await fs.mkdir(cacheDir, { recursive: true });
    const temporarySubtitlePath = path.join(cacheDir, "subtitle.tmp.vtt");
    const temporaryAssPath = path.join(cacheDir, "subtitle.tmp.ass");
    try {
      if (["ass", "ssa"].includes(source.codec)) {
        const extractArgs = [
          "-hide_banner", "-y", "-copyts", "-i", source.path,
          "-map", source.map, "-c:s", "ass", temporaryAssPath
        ];
        logger.full(`[ffmpeg] subtitle extraction ${quoteCommand(this.ffmpeg.ffmpegPath, extractArgs)}`);
        await waitForFfmpeg(this.ffmpeg.spawn(extractArgs), "subtitle extraction");
        const ass = await fs.readFile(temporaryAssPath, "utf8");
        await fs.writeFile(temporaryAssPath, prepareAssForWebVtt(ass), "utf8");
        source = { path: temporaryAssPath, map: "0:0" };
      }
      const args = [
        "-hide_banner", "-y", "-copyts", "-i", source.path,
        "-map", source.map, "-c:s", "webvtt", temporarySubtitlePath
      ];
      logger.full(`[ffmpeg] subtitle rendition ${quoteCommand(this.ffmpeg.ffmpegPath, args)}`);
      await waitForFfmpeg(this.ffmpeg.spawn(args), "subtitle rendition");
      await prepareWebVtt(temporarySubtitlePath);
      await fs.rename(temporarySubtitlePath, subtitlePath);
    } catch (err) {
      await fs.rm(temporarySubtitlePath, { force: true }).catch(() => {});
      throw err;
    } finally {
      await fs.rm(temporaryAssPath, { force: true }).catch((err) => {
        logger.error(`[hls] temporary subtitle cleanup failed cacheKey=${cacheKey} message="${err.message}"`);
      });
    }
    const duration = mediaDurationSeconds(probe);
    await fs.writeFile(metadataPath, JSON.stringify({ duration }), "utf8");
    this.touchCache(cacheKey);
    return { cacheKey, subtitlePath, duration };
  }

  async subtitleRenditionSource(inputPath, probe, subtitleId) {
    const externalName = externalSubtitleName(subtitleId);
    if (externalName) {
      const externalPath = await findExternalSubtitleByName(inputPath, externalName);
      if (!externalPath) throw new Error(`Requested sidecar subtitle was not found: ${externalName}`);
      return { path: externalPath, map: "0:0", codec: path.extname(externalPath).slice(1).toLowerCase() };
    }

    const cachedName = cachedSubtitleName(subtitleId);
    if (cachedName) {
      const cachedPath = this.cachedSubtitlePath(cachedName);
      if (!cachedPath || !await fileExists(cachedPath)) {
        throw new Error(`Requested cached subtitle was not found: ${cachedName}`);
      }
      return { path: cachedPath, map: "0:0", codec: path.extname(cachedPath).slice(1).toLowerCase() };
    }

    const requestedIndex = streamIndex(subtitleId);
    const stream = (probe.streams || []).find((candidate) => (
      candidate.codec_type === "subtitle" && candidate.index === requestedIndex
    ));
    if (!stream) throw new Error(`Requested subtitle stream was not found: ${subtitleId}`);
    if (!isTextSubtitleCodec(String(stream.codec_name || "").toLowerCase())) {
      throw new Error(`Subtitle stream ${requestedIndex} cannot be converted to switchable WebVTT`);
    }
    return { path: inputPath, map: `0:${requestedIndex}`, codec: String(stream.codec_name).toLowerCase() };
  }

  getCachedFilePath(cacheKey, filename) {
    if (!/^[a-f0-9]{24}$/.test(cacheKey) || filename.includes("/") || filename.includes("\\") || filename.includes("..")) {
      return null;
    }

    return path.join(this.config.hls.cachePath, cacheKey, filename);
  }

  async getPlaylist(cacheKey) {
    await this.ensureCacheFormat();
    this.touchCache(cacheKey);
    const manifest = await this.readManifest(cacheKey);
    const publishedPlaylist = await readPublishedPlaylist(cacheKey, this.config.hls.cachePath);
    if (!manifest.transcodeFailed && (!publishedPlaylist || !isCompletePlaylist(publishedPlaylist))) {
      const cacheDir = path.join(this.config.hls.cachePath, cacheKey);
      const resumeState = await this.resumeState(cacheDir, manifest);
      if (!resumeState.complete) {
        await this.ensureActiveForCache(cacheKey, manifest, resumeState);
      }
    }

    return buildVodPlaylist(manifest);
  }

  async waitForCachedFile(cacheKey, filename, options = {}) {
    await this.ensureCacheFormat();
    this.touchCache(cacheKey);
    const signal = options.signal || null;
    const filePath = this.getCachedFilePath(cacheKey, filename);
    if (!filePath) {
      return null;
    }

    if (signal && signal.aborted) {
      return { status: "aborted", reason: "client-aborted" };
    }

    const timeoutMs = this.config.hls.segmentWaitTimeoutSeconds * 1000;
    const startedAt = Date.now();
    const segmentIndex = segmentFilenameIndex(filename);
    const manifestPath = path.join(path.dirname(filePath), "stream.json");
    let lastActivationAt = 0;
    while (Date.now() - startedAt < timeoutMs) {
      if (signal && signal.aborted) {
        return { status: "aborted", reason: "client-aborted" };
      }
      const manifest = segmentIndex === null ? null : await this.readManifestIfPresent(cacheKey);
      if (segmentIndex !== null && !manifest) {
        return { status: "missing", reason: "manifest-removed" };
      }
      if (manifest && segmentIndex >= manifest.segmentCount) {
        return { status: "missing", reason: "outside-manifest" };
      }

      this.touchTranscode(cacheKey);
      if (await isPublishedSegment(cacheKey, filename, this.config.hls.cachePath)) {
        this.touchTranscode(cacheKey);
        this.touchCache(cacheKey);
        return {
          status: "ready",
          filePath
        };
      }

      const active = this.activeTranscodes.get(cacheKey);
      if (manifest && (manifest.transcodeFailed || active?.failed)) {
        return { status: "failed", reason: "transcode-failed" };
      }
      if (manifest && Date.now() - lastActivationAt >= SEEK_REASSERT_INTERVAL_MS) {
        await this.ensureActiveForSegment(cacheKey, manifest, segmentIndex);
        lastActivationAt = Date.now();
        continue;
      }
      if (segmentIndex === null && !await fileExists(manifestPath)) {
        return { status: "missing", reason: "manifest-removed" };
      }

      const publishedPlaylist = await readPublishedPlaylist(cacheKey, this.config.hls.cachePath);
      if (publishedPlaylist && isCompletePlaylist(publishedPlaylist)
        && !this.activeTranscodes.has(cacheKey)) {
        return {
          status: "missing",
          reason: "completed-playlist-missing-segment"
        };
      }

      await abortableDelay(300, signal);
    }

    return {
      status: "pending",
      reason: "not-ready"
    };
  }

  async cleanupExpired() {
    await this.ensureCacheFormat();
    await fs.mkdir(this.config.hls.cachePath, { recursive: true });
    const entries = await fs.readdir(this.config.hls.cachePath, { withFileTypes: true });
    const now = Date.now();
    const ttlMs = this.config.hls.ttlSeconds * 1000;
    const protectedCacheKeys = this.progress && typeof this.progress.protectedCacheKeys === "function"
      ? await this.progress.protectedCacheKeys()
      : new Set();

    await Promise.all(entries.map(async (entry) => {
      if (!entry.isDirectory()) {
        return;
      }

      const dirPath = path.join(this.config.hls.cachePath, entry.name);
      if (protectedCacheKeys.has(entry.name) || this.isCacheBusy(entry.name)) {
        return;
      }

      const stat = await fs.stat(dirPath);
      const releaseBaseMs = this.progress ? await this.progress.cacheReleaseBaseMs(entry.name) : 0;
      const ageBaseMs = Math.max(stat.mtimeMs, releaseBaseMs);
      if (now - ageBaseMs > ttlMs) {
        await fs.rm(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        this.cacheAccess.delete(entry.name);
      }
    }));
  }

  touchCache(cacheKey) {
    if (cacheKey) {
      this.cacheAccess.set(cacheKey, Date.now());
    }
  }

  beginCacheRead(cacheKey) {
    if (!cacheKey) return () => {};
    this.touchCache(cacheKey);
    this.cacheReaders.set(cacheKey, (this.cacheReaders.get(cacheKey) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.cacheReaders.get(cacheKey) || 1) - 1;
      if (remaining > 0) {
        this.cacheReaders.set(cacheKey, remaining);
      } else {
        this.cacheReaders.delete(cacheKey);
      }
      this.touchCache(cacheKey);
    };
  }

  isCacheBusy(cacheKey, includeRecentAccess = true) {
    if (this.activeSetups.has(cacheKey)
      || this.activeTranscodes.has(cacheKey)
      || (this.cacheReaders.get(cacheKey) || 0) > 0) {
      return true;
    }
    if (!includeRecentAccess) return false;
    const lastAccessAt = this.cacheAccess.get(cacheKey) || 0;
    return Date.now() - lastAccessAt < this.cacheActiveWindowMs();
  }

  cacheActiveWindowMs() {
    const segmentSeconds = Math.max(1, Number(this.config.hls.segmentSeconds) || 6);
    return Math.max(60, segmentSeconds * 10) * 1000;
  }

  minimumFreeSpaceBytes() {
    const mebibytes = Number(this.config.hls.minimumFreeSpaceMiB);
    return Number.isFinite(mebibytes) && mebibytes > 0 ? Math.floor(mebibytes * MEBIBYTE) : 0;
  }

  async ensureStorageAvailable(cacheKey) {
    const reserveBytes = this.minimumFreeSpaceBytes();
    if (reserveBytes <= 0) return;
    await fs.mkdir(this.config.hls.cachePath, { recursive: true });
    const initial = await cacheFilesystemStats(this.config.hls.cachePath);
    if (!initial || initial.availableBytes >= reserveBytes) return;

    const finalStats = await this.relieveStoragePressure(reserveBytes, cacheKey);
    if (finalStats && finalStats.availableBytes >= reserveBytes) return;

    const availableBytes = finalStats ? finalStats.availableBytes : initial.availableBytes;
    throw storagePressureError(reserveBytes, availableBytes);
  }

  async relieveStoragePressure(reserveBytes, requestedCacheKey = null) {
    if (this.storagePressurePromise) {
      await this.storagePressurePromise;
      const current = await cacheFilesystemStats(this.config.hls.cachePath);
      if (!current || current.availableBytes >= reserveBytes) return current;
    }

    this.storagePressurePromise = this.evictInactiveCaches(reserveBytes, requestedCacheKey)
      .finally(() => {
        this.storagePressurePromise = null;
      });
    return this.storagePressurePromise;
  }

  async evictInactiveCaches(reserveBytes, requestedCacheKey = null) {
    const cachePath = this.config.hls.cachePath;
    let storage = await cacheFilesystemStats(cachePath);
    if (!storage || storage.availableBytes >= reserveBytes) return storage;

    const protectedCacheKeys = this.progress && typeof this.progress.protectedCacheKeys === "function"
      ? await this.progress.protectedCacheKeys()
      : new Set();
    const entries = await fs.readdir(cachePath, { withFileTypes: true });
    const candidates = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === requestedCacheKey || this.isCacheBusy(entry.name)) continue;
      const dirPath = path.join(cachePath, entry.name);
      try {
        const stat = await fs.stat(dirPath);
        candidates.push({
          cacheKey: entry.name,
          dirPath,
          protected: protectedCacheKeys.has(entry.name),
          lastAccessAt: this.cacheAccess.get(entry.name) || stat.mtimeMs
        });
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }

    candidates.sort((left, right) => Number(left.protected) - Number(right.protected)
      || left.lastAccessAt - right.lastAccessAt);

    let removed = 0;
    for (const candidate of candidates) {
      await fs.rm(candidate.dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      this.cacheAccess.delete(candidate.cacheKey);
      removed += 1;
      logger.info(`[hls] storage pressure evicted cacheKey=${candidate.cacheKey} onDeck=${candidate.protected}`);
      storage = await cacheFilesystemStats(cachePath);
      if (!storage || storage.availableBytes >= reserveBytes) break;
    }

    if (storage) {
      logger.info(`[hls] storage pressure cleanup removed=${removed} availableMiB=${formatMiB(storage.availableBytes)} reserveMiB=${formatMiB(reserveBytes)}`);
    }
    return storage;
  }

  async ensureCacheFormat() {
    if (!this.cacheFormatPromise) {
      this.cacheFormatPromise = this.initializeCacheFormat().catch((error) => {
        this.cacheFormatPromise = null;
        throw error;
      });
    }

    await this.cacheFormatPromise;
  }

  async initializeCacheFormat() {
    const cachePath = this.config.hls.cachePath;
    const markerPath = path.join(cachePath, HLS_CACHE_FORMAT_MARKER);
    await fs.mkdir(cachePath, { recursive: true });

    let previousVersion = null;
    try {
      previousVersion = (await fs.readFile(markerPath, "utf8")).trim();
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }

    if (previousVersion === HLS_CACHE_FORMAT_VERSION) {
      return;
    }

    const entries = await fs.readdir(cachePath, { withFileTypes: true });
    await Promise.all(entries.map((entry) => fs.rm(path.join(cachePath, entry.name), {
        recursive: true,
        force: true
      })));
    this.cacheAccess.clear();
    this.cacheReaders.clear();
    await fs.writeFile(markerPath, `${HLS_CACHE_FORMAT_VERSION}\n`, "utf8");
    logger.info(`[hls] cache format changed previous=${previousVersion || "none"} current=${HLS_CACHE_FORMAT_VERSION}; cleared generated HLS cache="${cachePath}"`);
  }

  async segmentProgress(cacheKey, filename) {
    const segmentIndex = segmentFilenameIndex(filename);
    if (segmentIndex === null) {
      return null;
    }

    const manifest = await this.readManifestIfPresent(cacheKey);
    if (!manifest || segmentIndex >= manifest.segmentCount) {
      return null;
    }

    return {
      index: segmentIndex,
      startSeconds: segmentStartSeconds(manifest, segmentIndex),
      durationSeconds: segmentDuration(manifest, segmentIndex),
      mediaDurationSeconds: Number(manifest.duration) || 0,
      segmentCount: manifest.segmentCount,
      remainingSegments: manifest.segmentCount - segmentIndex - 1,
      isFinalSegment: segmentIndex === manifest.segmentCount - 1
    };
  }

  result(cacheKey, cacheDir, playlistPath) {
    return {
      cacheKey,
      cacheDir,
      playlistPath
    };
  }

  async buildCacheKey(filePath, options) {
    const stat = await sourceFileSignature(filePath);
    return crypto
      .createHash("sha1")
      .update(JSON.stringify({
        hlsFormatVersion: HLS_CACHE_FORMAT_VERSION,
        filePath,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        segmentSeconds: this.config.hls.segmentSeconds,
        options
      }))
      .digest("hex")
      .slice(0, 24);
  }

  async isUsableCache(cacheKey) {
    const playlistPath = path.join(this.config.hls.cachePath, cacheKey, "master.m3u8");
    try {
      const stat = await fs.stat(playlistPath);
      const ttlMs = this.config.hls.ttlSeconds * 1000;
      if (Date.now() - stat.mtimeMs > ttlMs) {
        return false;
      }

      const manifest = await this.readManifestIfPresent(cacheKey);
      if (!manifest) return false;
      const cacheDir = path.join(this.config.hls.cachePath, cacheKey);
      return (await this.resumeState(cacheDir, manifest)).complete;
    } catch (err) {
      if (err.code === "ENOENT") {
        return false;
      }

      throw err;
    }
  }

  async ensureActiveForCache(cacheKey, manifest = null, knownResumeState = null) {
    if (this.activeTranscodes.has(cacheKey)) {
      this.touchTranscode(cacheKey);
      return true;
    }

    if (this.activeSetups.has(cacheKey)) {
      logger.info(`[hls] joining active ffmpeg setup cacheKey=${cacheKey}`);
      await this.activeSetups.get(cacheKey);
      this.touchTranscode(cacheKey);
      return true;
    }

    const currentManifest = manifest || await this.readManifestIfPresent(cacheKey);
    if (!currentManifest || !currentManifest.inputPath || !currentManifest.options) {
      return false;
    }

    const cacheDir = path.join(this.config.hls.cachePath, cacheKey);
    const playlistPath = path.join(cacheDir, "master.m3u8");
    const resumeState = knownResumeState || await this.resumeState(cacheDir, currentManifest);
    if (resumeState.complete) {
      return true;
    }
    const effectiveResumeState = canResumePartialTranscode(currentManifest.options)
      ? resumeState
      : { complete: false, resumeFromSegment: 0 };

    logger.info(`[hls] restarting partial transcode cacheKey=${cacheKey} input="${currentManifest.inputPath}" resumeSegment=${effectiveResumeState.resumeFromSegment}`);
    const setup = this.startHls(
      {
        filePath: currentManifest.inputPath,
        mediaType: currentManifest.mediaType,
        id: currentManifest.mediaId
      },
      currentManifest.options,
      cacheDir,
      playlistPath,
      cacheKey,
      {
        resumeFromSegment: effectiveResumeState.resumeFromSegment,
        resumeFromSeconds: segmentStartSeconds(currentManifest, effectiveResumeState.resumeFromSegment),
        preserveCache: true,
        segmentTimeline: currentManifest.segments || null,
        sourceSignature: currentManifest.sourceSignature
      }
    ).finally(() => this.activeSetups.delete(cacheKey));
    this.activeSetups.set(cacheKey, setup);
    await setup;
    this.touchTranscode(cacheKey);
    return true;
  }

  async ensureActiveForSegment(cacheKey, manifest, targetSegment) {
    const segmentIndex = Math.max(0, Number.parseInt(targetSegment, 10) || 0);
    const cacheDir = path.join(this.config.hls.cachePath, cacheKey);
    const filename = `segment_${String(segmentIndex).padStart(5, "0")}.ts`;
    if (await isPublishedSegment(cacheKey, filename, this.config.hls.cachePath)) {
      this.touchTranscode(cacheKey);
      return true;
    }

    if (this.activeSetups.has(cacheKey)) {
      logger.info(`[hls] joining active ffmpeg setup cacheKey=${cacheKey} requestedSegment=${segmentIndex}`);
      await this.activeSetups.get(cacheKey);
      if (await isPublishedSegment(cacheKey, filename, this.config.hls.cachePath)) return true;
    }

    const active = this.activeTranscodes.get(cacheKey);
    if (active?.failed) return false;
    if (active) {
      const prioritySegment = Number.isInteger(active.prioritySegment) ? active.prioritySegment : null;
      const priorityPending = prioritySegment !== null
        && !await isPublishedSegment(cacheKey, `segment_${String(prioritySegment).padStart(5, "0")}.ts`, this.config.hls.cachePath);
      const bounds = await publishedSegmentBounds(cacheDir);
      const shouldReposition = shouldRepositionTranscode(active, bounds, segmentIndex, manifest);
      if (priorityPending && segmentIndex === prioritySegment) {
        this.touchTranscode(cacheKey);
        return true;
      }
      if (priorityPending && active.supersededPrioritySegments.has(segmentIndex)) {
        logger.full(`[hls] ignoring superseded seek request cacheKey=${cacheKey} requestedSegment=${segmentIndex} prioritySegment=${prioritySegment}`);
        this.touchTranscode(cacheKey);
        return true;
      }
      if (priorityPending && !shouldReposition) {
        logger.full(`[hls] joining active priority seek cacheKey=${cacheKey} requestedSegment=${segmentIndex} prioritySegment=${prioritySegment}`);
        this.touchTranscode(cacheKey);
        return true;
      }
      if (!shouldReposition) {
        active.prioritySegment = segmentIndex;
        this.touchTranscode(cacheKey);
        return true;
      }
      if (priorityPending) {
        logger.info(`[hls] superseding pending seek cacheKey=${cacheKey} requestedSegment=${segmentIndex} prioritySegment=${prioritySegment}`);
        active.supersededPrioritySegments.add(prioritySegment);
      }
      active.prioritySegment = segmentIndex;
    }

    return this.restartTranscodeForSeek(cacheKey, manifest, segmentIndex);
  }

  async restartTranscodeForSeek(cacheKey, manifest, targetSegment) {
    if (this.activeSetups.has(cacheKey)) {
      await this.activeSetups.get(cacheKey);
      return true;
    }

    const targetStartSeconds = segmentStartSeconds(manifest, targetSegment);
    const startSegment = seekPreRollSegment(manifest, targetSegment, SEEK_PRE_ROLL_SECONDS);
    const startSeconds = segmentStartSeconds(manifest, startSegment);
    const cacheDir = path.join(this.config.hls.cachePath, cacheKey);
    const playlistPath = path.join(cacheDir, "master.m3u8");
    const setup = (async () => {
      const active = this.activeTranscodes.get(cacheKey);
      if (active?.failed || (!active && (await this.readManifestIfPresent(cacheKey))?.transcodeFailed)) return;
      const supersededPrioritySegments = active
        ? [...active.supersededPrioritySegments]
        : [];
      if (active) await this.stopTranscodeForSeek(cacheKey, active, targetSegment);
      const targetFilename = `segment_${String(targetSegment).padStart(5, "0")}.ts`;
      if (await isPublishedSegment(cacheKey, targetFilename, this.config.hls.cachePath)) return;
      await removeTemporarySegments(cacheDir);
      logger.info(`[hls] repositioning transcode cacheKey=${cacheKey} input="${manifest.inputPath}" requestedSegment=${targetSegment} startSegment=${startSegment} requestedSeconds=${formatFfmpegSeconds(targetStartSeconds)} startSeconds=${formatFfmpegSeconds(startSeconds)}`);
      await this.startHls(
        {
          filePath: manifest.inputPath,
          mediaType: manifest.mediaType,
          id: manifest.mediaId
        },
        manifest.options,
        cacheDir,
        playlistPath,
        cacheKey,
        {
          resumeFromSegment: startSegment,
          resumeFromSeconds: startSeconds,
          requestedSegment: targetSegment,
          supersededPrioritySegments,
          preserveCache: true,
          segmentTimeline: manifest.segments || null,
          sourceSignature: manifest.sourceSignature
        }
      );
    })();
    const trackedSetup = setup.finally(() => {
      if (this.activeSetups.get(cacheKey) === trackedSetup) this.activeSetups.delete(cacheKey);
    });
    this.activeSetups.set(cacheKey, trackedSetup);
    await trackedSetup;
    this.touchTranscode(cacheKey);
    return true;
  }

  async resumeState(cacheDir, manifest) {
    if (!manifest || !Number.isFinite(Number(manifest.segmentCount))) {
      return { complete: false, resumeFromSegment: 0 };
    }

    let entries;
    try {
      entries = await fs.readdir(cacheDir);
    } catch (err) {
      if (err.code === "ENOENT") {
        return { complete: false, resumeFromSegment: 0 };
      }

      throw err;
    }

    const existingSegments = new Set(entries
      .map(segmentFilenameIndex)
      .filter((index) => index !== null));
    let resumeFromSegment = 0;
    while (existingSegments.has(resumeFromSegment)) {
      resumeFromSegment += 1;
    }

    const segmentCount = Number(manifest.segmentCount);
    return {
      complete: resumeFromSegment >= segmentCount,
      resumeFromSegment: Math.min(resumeFromSegment, Math.max(0, segmentCount - 1))
    };
  }

  touchTranscode(cacheKey) {
    this.touchCache(cacheKey);
    const active = this.activeTranscodes.get(cacheKey);
    if (!active) {
      return;
    }

    active.lastAccessAt = Date.now();
    this.armTranscodeIdleTimer(cacheKey, active);
  }

  registerTranscode(cacheKey, state, armTimer = true) {
    this.activeTranscodes.set(cacheKey, state);
    this.touchCache(cacheKey);
    this.startStorageMonitor();
    if (armTimer) {
      this.armTranscodeIdleTimer(cacheKey, state);
    }
  }

  startStorageMonitor() {
    if (this.storageMonitorTimer || this.minimumFreeSpaceBytes() <= 0) return;
    this.storageMonitorTimer = setInterval(() => {
      this.monitorStoragePressure().catch((error) => {
        logger.error(`[hls] storage pressure monitor failed message="${error.message}"`, error);
      });
    }, STORAGE_MONITOR_INTERVAL_MS);
    this.storageMonitorTimer.unref?.();
  }

  stopStorageMonitorIfIdle() {
    if (this.activeTranscodes.size > 0 || !this.storageMonitorTimer) return;
    clearInterval(this.storageMonitorTimer);
    this.storageMonitorTimer = null;
    this.storagePressureLogged = false;
  }

  async monitorStoragePressure() {
    if (this.activeTranscodes.size === 0) {
      this.stopStorageMonitorIfIdle();
      return;
    }
    const reserveBytes = this.minimumFreeSpaceBytes();
    if (reserveBytes <= 0) {
      this.stopStorageMonitorIfIdle();
      return;
    }
    const initial = await cacheFilesystemStats(this.config.hls.cachePath);
    if (!initial || initial.availableBytes >= reserveBytes) {
      this.storagePressureLogged = false;
      return;
    }

    const finalStats = await this.relieveStoragePressure(reserveBytes);
    if (!finalStats || finalStats.availableBytes >= reserveBytes) {
      this.storagePressureLogged = false;
      return;
    }

    if (!this.storagePressureLogged) {
      this.storagePressureLogged = true;
      logger.error(`[hls] storage reserve exhausted availableMiB=${formatMiB(finalStats.availableBytes)} reserveMiB=${formatMiB(reserveBytes)}; pausing active HLS generation`);
    }
    for (const [cacheKey, active] of this.activeTranscodes) {
      this.stopTranscodeForStoragePressure(cacheKey, active);
    }
  }

  stopTranscodeForStoragePressure(cacheKey, active = this.activeTranscodes.get(cacheKey)) {
    if (!active || active.completed || active.stopReason) return false;
    active.stopReason = "storage-pressure";
    if (active.idleTimer) clearTimeout(active.idleTimer);
    logger.info(`[hls] stopping transcode for storage pressure cacheKey=${cacheKey} input="${active.inputPath}"`);
    try {
      active.child.kill("SIGTERM");
    } catch (error) {
      logger.full(`[hls] storage pressure stop ignored cacheKey=${cacheKey} message="${error.message}"`);
    }
    const killTimer = setTimeout(() => {
      if (!active.completed) {
        try {
          active.child.kill("SIGKILL");
        } catch (error) {
          logger.full(`[hls] storage pressure force-stop ignored cacheKey=${cacheKey} message="${error.message}"`);
        }
      }
    }, 5000);
    killTimer.unref?.();
    return true;
  }

  armTranscodeIdleTimer(cacheKey, active = this.activeTranscodes.get(cacheKey)) {
    if (!active || active.completed) {
      return;
    }

    if (active.idleTimer) {
      clearTimeout(active.idleTimer);
    }

    const timeoutMs = this.transcodeIdleTimeoutMs();
    active.idleTimer = setTimeout(() => {
      const current = this.activeTranscodes.get(cacheKey);
      if (!current || current !== active || current.completed) {
        return;
      }

      if (Date.now() - current.lastAccessAt >= timeoutMs) {
        this.stopTranscodeForIdle(cacheKey, current);
        return;
      }

      this.armTranscodeIdleTimer(cacheKey, current);
    }, timeoutMs);
    active.idleTimer.unref && active.idleTimer.unref();
  }

  stopTranscodeForIdle(cacheKey, active = this.activeTranscodes.get(cacheKey)) {
    if (!active || active.completed || active.stoppedForIdle) {
      return false;
    }

    active.stoppedForIdle = true;
    active.stopReason = "idle";
    logger.info(`[hls] stopping idle transcode cacheKey=${cacheKey} input="${active.inputPath}" idleSeconds=${Math.round((Date.now() - active.lastAccessAt) / 1000)}`);
    try {
      active.child.kill("SIGTERM");
    } catch (err) {
      logger.full(`[hls] idle transcode stop ignored cacheKey=${cacheKey} message="${err.message}"`);
    }
    const killTimer = setTimeout(() => {
      if (!active.completed) {
        try {
          active.child.kill("SIGKILL");
        } catch (err) {
          logger.full(`[hls] idle transcode force-stop ignored cacheKey=${cacheKey} message="${err.message}"`);
        }
      }
    }, 5000);
    killTimer.unref && killTimer.unref();
    return true;
  }

  async stopTranscodeForSeek(cacheKey, active, targetSegment) {
    if (!active || active.completed) return;
    active.stoppedForSeek = true;
    active.stopReason = "seek";
    if (active.idleTimer) clearTimeout(active.idleTimer);
    logger.info(`[hls] stopping transcode for seek cacheKey=${cacheKey} input="${active.inputPath}" currentStartSegment=${active.resumeFromSegment} requestedSegment=${targetSegment}`);
    try {
      active.child.kill("SIGTERM");
    } catch (err) {
      logger.full(`[hls] seek transcode stop ignored cacheKey=${cacheKey} message="${err.message}"`);
    }

    await Promise.race([
      active.exitPromise.catch(() => {}),
      delay(5000)
    ]);
    if (!active.completed) {
      try {
        active.child.kill("SIGKILL");
      } catch (err) {
        logger.full(`[hls] seek transcode force-stop ignored cacheKey=${cacheKey} message="${err.message}"`);
      }
      await Promise.race([
        active.exitPromise.catch(() => {}),
        delay(2000)
      ]);
    }
    if (!active.completed) {
      throw new Error(`Timed out stopping the active HLS transcode before seeking to segment ${targetSegment}`);
    }
  }

  transcodeIdleTimeoutMs() {
    const configuredSeconds = Number(this.config.hls.inactiveTranscodeTimeoutSeconds);
    if (Number.isFinite(configuredSeconds) && configuredSeconds > 0) {
      return Math.max(15, configuredSeconds) * 1000;
    }

    const segmentSeconds = Number(this.config.hls.segmentSeconds) || 6;
    return Math.max(30, segmentSeconds * 8) * 1000;
  }

  async startHls(mediaFile, options, cacheDir, playlistPath, cacheKey = path.basename(cacheDir), resume = {}) {
    const inputPath = mediaFile.filePath;
    let resumeFromSegment = Math.max(0, Number.parseInt(resume.resumeFromSegment, 10) || 0);
    let resumeFromSeconds = Math.max(0, Number(resume.resumeFromSeconds) || 0);
    let preserveCache = Boolean(resume.preserveCache);
    let reusableSegmentTimeline = resume.segmentTimeline;
    const initialSourceSignature = await sourceFileSignature(inputPath);
    if (resume.sourceSignature && !sourceSignaturesMatch(resume.sourceSignature, initialSourceSignature)) {
      logger.info(`[hls] source changed since its cached timeline was created; discarding partial HLS input="${inputPath}"`);
      resumeFromSegment = 0;
      resumeFromSeconds = 0;
      preserveCache = false;
      reusableSegmentTimeline = undefined;
    }
    logger.info(`[hls] start input="${inputPath}" cacheDir="${cacheDir}" playlist="${playlistPath}" audio=${options.audio} audioChannels=${options.audioChannels} quality=${options.quality} resumeSegment=${resumeFromSegment}`);
    await this.cleanupExpired();
    await this.ensureStorageAvailable(cacheKey);
    if (resumeFromSegment > 0 || preserveCache) {
      await fs.mkdir(cacheDir, { recursive: true });
    } else {
      await fs.rm(cacheDir, { recursive: true, force: true });
      await fs.mkdir(cacheDir, { recursive: true });
    }

    let probe = null;
    let hlsBuild = null;
    let verifiedSourceSignature = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const beforeSignature = await sourceFileSignature(inputPath);
      if (!sourceSignaturesMatch(resume.sourceSignature, beforeSignature)) {
        reusableSegmentTimeline = undefined;
      }
      try {
        probe = await this.ffmpeg.probe(inputPath, isAudioFile(inputPath)
          ? { analyzeduration: "1M", probesize: "1M" }
          : {});
        hlsBuild = await this.buildFfmpegArgs(inputPath, probe, options, playlistPath, {
          resumeFromSegment,
          resumeFromSeconds,
          segmentTimeline: reusableSegmentTimeline,
          sourceSignature: beforeSignature,
          mediaFile
        });
      } catch (error) {
        if (error.code !== "MEDIA_BAKER_SOURCE_CHANGED" || attempt === 3) throw error;
        logger.info(`[hls] source changed while indexing keyframes; re-checking before FFmpeg input="${inputPath}" attempt=${attempt + 1}`);
        if (preserveCache || resumeFromSegment > 0) {
          await fs.rm(cacheDir, { recursive: true, force: true });
          await fs.mkdir(cacheDir, { recursive: true });
          preserveCache = false;
          resumeFromSegment = 0;
          resumeFromSeconds = 0;
        }
        reusableSegmentTimeline = undefined;
        await delay(250);
        continue;
      }
      const afterSignature = await sourceFileSignature(inputPath);
      if (sourceSignaturesMatch(beforeSignature, afterSignature)) {
        verifiedSourceSignature = afterSignature;
        break;
      }
      if (attempt === 3) {
        throw new Error(`Media file kept changing while preparing HLS: ${inputPath}`);
      }
      logger.info(`[hls] source changed during HLS setup; probing replacement before FFmpeg input="${inputPath}" attempt=${attempt + 1}`);
      if (preserveCache || resumeFromSegment > 0) {
        await fs.rm(cacheDir, { recursive: true, force: true });
        await fs.mkdir(cacheDir, { recursive: true });
        preserveCache = false;
        resumeFromSegment = 0;
        resumeFromSeconds = 0;
      }
      reusableSegmentTimeline = undefined;
      await delay(250);
    }
    const manifest = buildManifest(probe, hlsBuild.segmentSeconds || this.config.hls.segmentSeconds, {
      independentSegments: hlsBuild.independentSegments,
      splitByTime: hlsBuild.splitByTime,
      segmentTimeline: hlsBuild.segmentTimeline,
      transcodedVideoStream: hlsBuild.transcodedVideoStream,
      sourceSignature: verifiedSourceSignature,
      inputPath,
      mediaType: mediaFile.mediaType,
      mediaId: mediaFile.id,
      options
    });
    const manifestPath = path.join(cacheDir, "stream.json");
    if (resumeFromSegment >= manifest.segmentCount && (await this.resumeState(cacheDir, manifest)).complete) {
      await atomicWriteJson(manifestPath, manifest);
      return;
    }
    await fs.rm(playlistPath, { force: true });
    await atomicWriteJson(manifestPath, manifest);
    const args = hlsBuild.args;
    logger.full(`[ffmpeg] command ${quoteCommand(this.ffmpeg.ffmpegPath, args)}`);
    const child = this.ffmpeg.spawn(args);
    let stderr = "";

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderr += text;
      if (stderr.length > 20000) {
        stderr = stderr.slice(-20000);
      }
    });

    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });

    const exitPromise = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => {
        logger.full(`[ffmpeg] exit code=${code} input="${inputPath}"`);
        if (code === 0) {
          resolve();
          return;
        }

        reject(new Error(`ffmpeg exited with code ${code}: ${summarizeFfmpegOutput(stderr)}`));
      });
    });

    logger.info(`[hls] transcode launched input="${inputPath}" playlist="${playlistPath}"`);
    const active = {
      child,
      exitPromise,
      inputPath,
      cacheDir,
      startedAt: new Date().toISOString(),
      resumeFromSegment,
      prioritySegment: Number.isInteger(resume.requestedSegment) ? resume.requestedSegment : null,
      supersededPrioritySegments: new Set(
        Array.isArray(resume.supersededPrioritySegments)
          ? resume.supersededPrioritySegments.filter(Number.isInteger)
          : []
      ),
      lastAccessAt: Date.now(),
      stoppedForIdle: false,
      stoppedForSeek: false,
      stopReason: null,
      completed: false,
      failed: false,
      idleTimer: null
    };
    this.registerTranscode(cacheKey, active, false);
    const cleanupActiveTranscode = () => {
      active.completed = true;
      if (active.idleTimer) {
        clearTimeout(active.idleTimer);
      }
      if (this.activeTranscodes.get(cacheKey) === active) {
        this.activeTranscodes.delete(cacheKey);
      }
      this.stopStorageMonitorIfIdle();
    };
    try {
      await waitForInitialHlsSegment(
        path.join(cacheDir, `segment_${String(resumeFromSegment).padStart(5, "0")}.ts`),
        exitPromise,
        this.config.hls.segmentWaitTimeoutSeconds * 1000
      );
      active.lastAccessAt = Date.now();
      this.armTranscodeIdleTimer(cacheKey, active);
      logger.info(`[hls] playback ready input="${inputPath}" playlist="${playlistPath}" firstSegment=${resumeFromSegment}`);
      monitorTranscodeExit(active, cleanupActiveTranscode, cacheKey, manifestPath, manifest)
        .catch((err) => logger.error(`[hls] failed to record transcode exit cacheKey=${cacheKey} input="${inputPath}" message="${err.message}"`, err));
    } catch (err) {
      active.stopReason = "startup-failed";
      if (!active.completed) {
        try {
          child.kill("SIGTERM");
        } catch (killErr) {
          logger.full(`[hls] startup stop ignored cacheKey=${cacheKey} message="${killErr.message}"`);
        }
        await Promise.race([
          exitPromise.catch(() => {}),
          delay(2000)
        ]);
        if (!active.completed) {
          try {
            child.kill("SIGKILL");
          } catch (killErr) {
            logger.full(`[hls] startup force-stop ignored cacheKey=${cacheKey} message="${killErr.message}"`);
          }
          await Promise.race([
            exitPromise.catch(() => {}),
            delay(1000)
          ]);
        }
      }
      cleanupActiveTranscode();
      if (hlsBuild && hlsBuild.hardwareDecodeEnabled && !resume.disableHardwareDecode) {
        logger.info(
          `[hls] hardware decode failed before playback input="${inputPath}" `
          + `error="${summarizeFfmpegOutput(err.message)}"; retrying with software decode`
        );
        if (preserveCache) await removeTemporarySegments(cacheDir);
        const fallbackResult = await this.startHls(mediaFile, options, cacheDir, playlistPath, cacheKey, {
          ...resume,
          resumeFromSegment,
          resumeFromSeconds,
          preserveCache,
          segmentTimeline: hlsBuild.segmentTimeline,
          sourceSignature: verifiedSourceSignature,
          disableHardwareDecode: true
        });
        this.ffmpeg.markHardwareDecodeFailed(
          hlsBuild.hardwareProfile,
          selectVideoStream(probe),
          err.message
        );
        return fallbackResult;
      }
      logger.error(`[hls] ffmpeg failed to start input="${inputPath}" error="${summarizeFfmpegOutput(err.message)}"`);
      if (preserveCache) {
        await recordTranscodeFailure(manifestPath, manifest);
      } else {
        await fs.rm(cacheDir, { recursive: true, force: true });
      }
      throw err;
    }
  }

  async keyframeTimelineFor(mediaFile, probe, videoStream) {
    const identity = keyframeMediaIdentity(mediaFile);
    if (!identity || !this.keyframes) return null;
    const stat = await sourceFileSignature(mediaFile.filePath);
    const signature = this.keyframeSignature(mediaFile, videoStream, stat);
    const cached = await this.keyframes.get(identity.mediaType, identity.mediaId);
    if (cached && keyframeCacheMatches(cached, signature) && Array.isArray(cached.segments)) {
      logger.full(`[hls] keyframe timeline cache hit input="${mediaFile.filePath}" segments=${cached.segments.length}`);
      return cached.segments;
    }
    const setupKey = keyframeRecordKey(mediaFile);
    if (this.keyframeSetups.has(setupKey)) {
      logger.info(`[hls] joining keyframe scan input="${mediaFile.filePath}"`);
      return this.keyframeSetups.get(setupKey);
    }

    const setup = (async () => {
      const startedAt = Date.now();
      logger.info(`[hls] indexing source keyframes input="${mediaFile.filePath}"`);
      const keyframes = await this.ffmpeg.probeVideoKeyframes(mediaFile.filePath, videoStream.index, {
        inactivityTimeoutMs: Math.max(
          30000,
          Number(this.config.hls.segmentWaitTimeoutSeconds) * 1000 || 0
        )
      });
      const segments = buildKeyframeSegmentTimeline(
        keyframes,
        probe,
        videoStream,
        signature.targetSeconds
      );
      const afterSignature = await sourceFileSignature(mediaFile.filePath);
      if (!sourceSignaturesMatch(stat, afterSignature)) {
        const error = new Error(`Media file changed while indexing keyframes: ${mediaFile.filePath}`);
        error.code = "MEDIA_BAKER_SOURCE_CHANGED";
        throw error;
      }
      await this.keyframes.save({ ...signature, segments });
      logger.info(`[hls] source keyframes indexed input="${mediaFile.filePath}" keyframes=${keyframes.length} segments=${segments.length} durationMs=${Date.now() - startedAt}`);
      return segments;
    })().finally(() => this.keyframeSetups.delete(setupKey));
    this.keyframeSetups.set(setupKey, setup);
    return setup;
  }

  keyframeSignature(mediaFile, videoStream, sourceSignature) {
    const identity = keyframeMediaIdentity(mediaFile);
    const targetSeconds = Math.max(1, Number(this.config.hls.segmentSeconds) || 6);
    return {
      version: KEYFRAME_CACHE_FORMAT_VERSION,
      mediaType: identity.mediaType,
      mediaId: identity.mediaId,
      filePath: mediaFile.filePath,
      size: sourceSignature.size,
      mtimeMs: sourceSignature.mtimeMs,
      streamIndex: videoStream.index,
      targetSeconds
    };
  }

  async cachedKeyframeTimelineFor(mediaFile, videoStream, sourceSignature) {
    const identity = keyframeMediaIdentity(mediaFile);
    if (!identity || !this.keyframes) return null;
    const checkedSignature = sourceSignature || await sourceFileSignature(mediaFile.filePath);
    const signature = this.keyframeSignature(mediaFile, videoStream, checkedSignature);
    const cached = await this.keyframes.get(identity.mediaType, identity.mediaId);
    if (!cached || !keyframeCacheMatches(cached, signature) || !Array.isArray(cached.segments)) {
      return null;
    }
    logger.full(`[hls] keyframe timeline cache hit input="${mediaFile.filePath}" segments=${cached.segments.length}`);
    return cached.segments;
  }

  async buildFfmpegArgs(inputPath, probe, options, playlistPath, resume = {}) {
    const videoStream = isAudioFile(inputPath) ? null : selectVideoStream(probe);
    const audioStream = selectAudioStream(probe, options.audio);
    const audioMode = selectAudioMode(audioStream, options.audioChannels);
    if (!videoStream || options.rendition === "audio") {
      return this.buildAudioOnlyFfmpegArgs(inputPath, audioStream, audioMode, playlistPath, resume, {
        alternateRendition: options.rendition === "audio"
      });
    }
    const videoOnly = options.rendition === "video";
    const subtitle = await this.selectSubtitle(inputPath, probe, options, audioStream);
    const qualityProfile = qualityProfileForProbe(probe, options.quality);
    const scaleFilter = transcodeScaleFilter(videoStream, qualityProfile.targetHeight);
    const compatibleH264 = isCompatibleH264Stream(videoStream);
    const forceCompatibleTranscode = this.config.hls.forceTranscodeCompatibleVideo
      && compatibleH264
      && !scaleFilter;
    const needsTranscode = {
      video: !compatibleH264 || Boolean(scaleFilter) || forceCompatibleTranscode || qualityProfile.forceTranscode,
      audio: !videoOnly
    };
    const hardwareProfile = await this.ffmpeg.detectHardwareProfile();
    const hardwareEncoder = hardwareProfile.encoder;
    let videoCodec = needsTranscode.video || subtitle
      ? hardwareEncoder || "libx264"
      : "copy";
    let segmentTimeline = videoCodec === "copy" ? resume.segmentTimeline : null;
    // A resumed cache keeps the segmentation mode selected at its first launch.
    if (videoCodec === "copy" && segmentTimeline === undefined) {
      segmentTimeline = await this.cachedKeyframeTimelineFor(
        resume.mediaFile,
        videoStream,
        resume.sourceSignature
      );
      if (!segmentTimeline) {
        this.queueKeyframeIndex([{ ...resume.mediaFile, probe, videoStream }]);
        logger.info(`[hls] source keyframe index is not ready; using video transcode while background indexing continues input="${inputPath}"`);
      }
    }
    if (videoCodec === "copy" && !isSafeCopiedSegmentTimeline(segmentTimeline)) {
      logger.info(`[hls] source keyframe spacing is unsuitable for responsive HLS; using video transcode input="${inputPath}"`);
      videoCodec = hardwareEncoder || "libx264";
      segmentTimeline = null;
      needsTranscode.video = true;
    }
    // MPEG-TS segments must carry independently usable AAC configuration. Some
    // container AAC tracks only provide that configuration in their first frame.
    const audioCodec = "aac";
    const hardwareDecodeEnabled = !resume.disableHardwareDecode
      && videoCodec === hardwareProfile.encoder
      && await this.ffmpeg.canHardwareDecode(hardwareProfile, inputPath, videoStream);
    const requiresSoftwareFrames = Boolean(scaleFilter || subtitle || isTenBitVideo(videoStream));
    const hardwareDownloadFilter = hardwareDecodeEnabled && requiresSoftwareFrames
      ? hardwareFrameDownloadFilter(hardwareProfile.hardwareFrames, videoStream)
      : null;
    const hardwareUploadFilter = videoCodec === hardwareProfile.encoder
      && (!hardwareDecodeEnabled || requiresSoftwareFrames)
      ? hardwareProfile.uploadFilter
      : null;
    logger.full(`[hls] selected video=${streamLog(videoStream)} compatibleH264=${compatibleH264} audio=${streamLog(audioStream)} audioMode=${audioMode.id} subtitle=${subtitleLog(subtitle)} quality=${qualityProfile.id} targetHeight=${qualityProfile.targetHeight || "original"} targetBitrate=${qualityProfile.targetBitrate || "auto"} scale=${scaleFilter || "none"} needsTranscode=${JSON.stringify(needsTranscode)} forceCompatibleTranscode=${Boolean(forceCompatibleTranscode)} hardwareVendor=${hardwareProfile.vendor || "none"} hardwareEncoder=${hardwareEncoder || "none"} hardwareDecoder=${hardwareDecodeEnabled ? hardwareProfile.decoder : "software"} videoCodec=${videoCodec} audioCodec=${audioCodec} hardwareFrames=${hardwareDecodeEnabled ? hardwareProfile.hardwareFrames || "none" : "none"} hardwareDownloadFilter=${hardwareDownloadFilter || "none"} hardwareUploadFilter=${hardwareUploadFilter || "none"} variableSegments=${Boolean(segmentTimeline)}`);
    const args = [
      "-hide_banner",
      "-y",
      "-fflags",
      "+genpts",
      "-analyzeduration",
      "100M",
      "-probesize",
      "100M"
    ];

    const preserveSourceTimestamps = videoOnly && !(resume.resumeFromSeconds > 0);
    if (preserveSourceTimestamps) {
      args.push("-copyts");
    }

    if (subtitle && subtitle.needsSubtitleDurationFix) {
      args.push("-fix_sub_duration");
    }

    if (videoCodec === hardwareProfile.encoder && hardwareProfile.inputArgs.length > 0) {
      args.push(...hardwareProfile.inputArgs);
    }

    if (hardwareDecodeEnabled) {
      args.push(...hardwareProfile.hwaccelArgs);
    }

    const seekSeconds = resume.resumeFromSeconds > 0
      ? formatFfmpegSeconds(resume.resumeFromSeconds, videoCodec === "copy" ? 6 : 3)
      : null;
    if (seekSeconds) {
      args.push("-ss", seekSeconds);
    }

    args.push("-i", inputPath);

    const bitmapSubtitleFilter = subtitle && subtitle.bitmapSubtitleIndex !== undefined
      ? bitmapSubtitleFilterComplex(subtitle.bitmapSubtitleIndex, scaleFilter, hardwareDownloadFilter, hardwareUploadFilter)
      : null;

    if (bitmapSubtitleFilter) {
      args.push(
        "-filter_complex",
        bitmapSubtitleFilter,
        "-map",
        "[v]"
      );
    } else {
      args.push(
        "-map",
        "0:v:0"
      );
    }

    if (videoOnly) {
      args.push("-an", "-sn", "-c:v", videoCodec);
    } else {
      args.push(
        "-map",
        `0:${audioStream.index}`,
        "-sn",
        "-c:v",
        videoCodec,
        "-c:a",
        audioCodec
      );
    }

    const subtitleSeekSeconds = subtitle && subtitle.videoFilter && resume.resumeFromSeconds > 0
      ? Number(resume.resumeFromSeconds)
      : 0;
    const videoFilter = bitmapSubtitleFilter ? null : composeFilters([
      hardwareDecodeEnabled && requiresSoftwareFrames ? hardwareDownloadFilter : null,
      scaleFilter,
      hardwareDecodeEnabled && requiresSoftwareFrames ? "format=yuv420p" : null,
      subtitleSeekSeconds > 0 ? `setpts=PTS+${formatFfmpegSeconds(subtitleSeekSeconds)}/TB` : null,
      subtitle && subtitle.videoFilter,
      subtitleSeekSeconds > 0 ? `setpts=PTS-${formatFfmpegSeconds(subtitleSeekSeconds)}/TB` : null,
      hardwareUploadFilter
    ]);
    if (videoFilter) {
      args.push("-vf", videoFilter);
    }

    if (subtitle && subtitle.type === "embedded" && !subtitle.burnable) {
      throw new Error(`English subtitle stream ${subtitle.index} uses unsupported codec ${subtitle.codecName}`);
    }

    if (!videoOnly && audioCodec === "aac") {
      args.push("-af", composeFilters([
        audioMode.filter,
        AUDIO_TIMELINE_RESAMPLE_FILTER
      ]));
      if (audioMode.channels) {
        args.push("-ac", String(audioMode.channels));
      }
      args.push("-b:a", audioBitrate(audioMode));
    }

    if (videoCodec === "copy" && String(videoStream.codec_name || "").toLowerCase() === "h264") {
      // MP4 and Matroska commonly store AVC using length-prefixed NAL units.
      // MPEG-TS requires Annex B start codes; relying on the muxer's implicit
      // conversion is inconsistent across FFmpeg builds.
      args.push("-bsf:v", "h264_mp4toannexb");
      if (seekSeconds) {
        // The demuxer can seek to an earlier keyframe than requested.
        args.push("-copypriorss:v", "0");
      }
    }

    if (videoCodec === "libx264") {
      args.push("-preset", "veryfast");
      if (qualityProfile.targetBitrate) {
        args.push(...videoBitrateArgs(qualityProfile.targetBitrate));
      } else {
        args.push("-crf", "21");
      }
    }

    args.push(...hardwareEncoderArgs(videoCodec, qualityProfile.targetBitrate));

    if (videoCodec !== "copy") {
      const gopSize = outputGopSize(videoStream, this.config.hls.segmentSeconds);
      if (videoCodec !== "h264_vaapi" && !(hardwareDecodeEnabled && !requiresSoftwareFrames)) {
        args.push("-pix_fmt", "yuv420p");
      }
      args.push(
        "-profile:v",
        "high",
        "-g",
        String(gopSize),
        "-keyint_min",
        String(gopSize),
        "-sc_threshold",
        "0",
        "-force_key_frames",
        `expr:gte(t,n_forced*${this.config.hls.segmentSeconds})`
      );
    }

    const hlsFlags = ["independent_segments", "temp_file"];

    if (seekSeconds) {
      args.push("-output_ts_offset", seekSeconds);
    } else if (videoOnly) {
      args.push("-avoid_negative_ts", "disabled");
    } else {
      args.push("-avoid_negative_ts", "make_zero");
    }

    args.push(
      "-max_interleave_delta",
      "0",
      // Keep the MPEG-TS timeline aligned with the zero-based WebVTT rendition.
      // FFmpeg otherwise adds its default 1.4 second mux delay to combined A/V.
      "-muxpreload", "0",
      "-muxdelay", "0",
      "-f",
      "hls",
      "-hls_time",
      // Copied video uses the same keyframe boundaries before and after a seek.
      videoCodec === "copy" ? "0" : String(this.config.hls.segmentSeconds),
      "-hls_list_size",
      "0",
      "-hls_flags",
      hlsFlags.join("+"),
      "-start_number",
      String(Math.max(0, Number.parseInt(resume.resumeFromSegment, 10) || 0)),
      "-hls_segment_filename",
      path.join(path.dirname(playlistPath), "segment_%05d.ts"),
      playlistPath
    );

    return {
      args,
      hardwareProfile,
      hardwareDecodeEnabled,
      independentSegments: hlsFlags.includes("independent_segments"),
      splitByTime: hlsFlags.includes("split_by_time"),
      segmentTimeline,
      transcodedVideoStream: videoCodec === "copy" ? null : videoStream
    };
  }

  buildAudioOnlyFfmpegArgs(inputPath, audioStream, audioMode, playlistPath, resume = {}, options = {}) {
    const alternateRendition = Boolean(options.alternateRendition);
    const audioCodec = !alternateRendition && audioStream.codec_name === "aac" && !audioMode.forceTranscode
      ? "copy"
      : "aac";
    const segmentSeconds = alternateRendition
      ? this.config.hls.segmentSeconds
      : Math.min(2, this.config.hls.segmentSeconds);
    const args = [
      "-hide_banner", "-y",
      "-fflags", "+genpts",
      "-analyzeduration", "1M",
      "-probesize", "1M"
    ];
    const preserveSourceTimestamps = alternateRendition && !(resume.resumeFromSeconds > 0);
    if (preserveSourceTimestamps) {
      args.push("-copyts");
    }
    if (resume.resumeFromSeconds > 0) {
      args.push("-ss", formatFfmpegSeconds(resume.resumeFromSeconds));
    }
    args.push(
      "-i", inputPath,
      "-map", `0:${audioStream.index}`,
      "-vn", "-sn",
      "-c:a", audioCodec
    );
    if (audioCodec === "aac") {
      args.push("-af", composeFilters([
        audioMode.filter,
        AUDIO_TIMELINE_RESAMPLE_FILTER
      ]));
      if (audioMode.channels) {
        args.push("-ac", String(audioMode.channels));
      }
      args.push("-b:a", audioBitrate(audioMode));
    }
    if (resume.resumeFromSeconds > 0) {
      args.push("-output_ts_offset", formatFfmpegSeconds(resume.resumeFromSeconds));
    } else if (alternateRendition) {
      args.push("-avoid_negative_ts", "disabled");
    } else {
      args.push("-avoid_negative_ts", "make_zero");
    }
    args.push(
      "-muxpreload", "0",
      "-muxdelay", "0",
      "-f", "hls",
      "-hls_time", String(segmentSeconds),
      "-hls_list_size", "0",
      "-hls_flags", "split_by_time+temp_file",
      "-start_number", String(Math.max(0, Number.parseInt(resume.resumeFromSegment, 10) || 0)),
      "-hls_segment_filename", path.join(path.dirname(playlistPath), "segment_%05d.ts"),
      playlistPath
    );
    logger.full(`[hls] selected audio-only audio=${streamLog(audioStream)} audioMode=${audioMode.id} audioCodec=${audioCodec} segmentSeconds=${segmentSeconds} alternateRendition=${alternateRendition}`);
    return { args, independentSegments: false, splitByTime: true, segmentSeconds, audioOnly: true };
  }

  async selectSubtitle(inputPath, probe, options, audioStream) {
    if (options.subtitle === "none") {
      logger.full("[hls] subtitles skipped because subtitle=none");
      return null;
    }

    const explicitExternal = externalSubtitleName(options.subtitle);
    if (explicitExternal) {
      const external = await findExternalSubtitleByName(inputPath, explicitExternal);
      if (!external) {
        throw new Error(`Requested sidecar subtitle was not found: ${explicitExternal}`);
      }

      logger.full(`[hls] selected requested external subtitle="${external}"`);
      return {
        type: "external",
        path: external,
        videoFilter: `subtitles=${escapeSubtitleFilterPath(external)}`
      };
    }

    const explicitCached = cachedSubtitleName(options.subtitle);
    if (explicitCached) {
      const cached = this.cachedSubtitlePath(explicitCached);
      if (!cached || !await fileExists(cached)) {
        throw new Error(`Requested cached subtitle was not found: ${explicitCached}`);
      }

      logger.full(`[hls] selected cached subtitle="${cached}"`);
      return {
        type: "cached",
        path: cached,
        videoFilter: `subtitles=${escapeSubtitleFilterPath(cached)}`
      };
    }

    const subtitles = (probe.streams || []).filter((stream) => stream.codec_type === "subtitle");
    const explicitSubtitle = streamIndex(options.subtitle);
    if (explicitSubtitle !== null) {
      const subtitleIndex = subtitles.findIndex((stream) => stream.index === explicitSubtitle);
      if (subtitleIndex === -1) {
        throw new Error(`Requested subtitle stream was not found: ${explicitSubtitle}`);
      }

      return subtitleFromStream(inputPath, subtitles[subtitleIndex], subtitleIndex);
    }

    if (options.subtitle === "auto" && !isJapaneseStream(audioStream)) {
      logger.full(`[hls] subtitles skipped because selected audio is not Japanese: ${streamLog(audioStream)}`);
      return null;
    }

    const external = await findEnglishExternalSubtitle(inputPath);
    if (external) {
      logger.full(`[hls] selected external English subtitle="${external}"`);
      return {
        type: "external",
        path: external,
        videoFilter: `subtitles=${escapeSubtitleFilterPath(external)}`
      };
    }

    const subtitleIndex = selectEnglishSubtitleIndex(subtitles);
    if (subtitleIndex === -1) {
      logger.full(`[hls] no English subtitle found; subtitleStreams=${JSON.stringify(subtitles.map(streamLog))}`);
      if (subtitles.length > 0) {
        throw new Error("Japanese audio was requested, but no English subtitle stream was found.");
      }

      throw new Error("Japanese audio was requested, but this media has no subtitles.");
    }

    const subtitleStream = subtitles[subtitleIndex];
    return subtitleFromStream(inputPath, subtitleStream, subtitleIndex);
  }

  async readManifest(cacheKey) {
    if (!/^[a-f0-9]{24}$/.test(cacheKey)) {
      throw new Error("Invalid HLS cache key");
    }

    const raw = await fs.readFile(path.join(this.config.hls.cachePath, cacheKey, "stream.json"), "utf8");
    return JSON.parse(raw);
  }

  async readManifestIfPresent(cacheKey) {
    try {
      return await this.readManifest(cacheKey);
    } catch (err) {
      if (err.code === "ENOENT") {
        return null;
      }

      throw err;
    }
  }

  cachedSubtitlePath(filename) {
    if (!filename || filename.includes("/") || filename.includes("\\") || filename.includes("..")) {
      return null;
    }

    return path.join(this.config.subtitles.cachePath, path.basename(filename));
  }
}

function subtitleFromStream(inputPath, subtitleStream, subtitleIndex) {
    const codecName = subtitleStream.codec_name || "unknown";
    if (isTextSubtitleCodec(codecName)) {
      logger.full(`[hls] selected embedded text English subtitle=${streamLog(subtitleStream)} relativeIndex=${subtitleIndex}`);
      return {
        type: "embedded",
        index: subtitleStream.index,
        relativeIndex: subtitleIndex,
        codecName,
        burnable: true,
        videoFilter: `subtitles=${escapeSubtitleFilterPath(inputPath)}:si=${subtitleIndex}`
      };
    }

    if (isBitmapSubtitleCodec(codecName)) {
      logger.full(`[hls] selected embedded bitmap English subtitle=${streamLog(subtitleStream)} relativeIndex=${subtitleIndex}`);
      return {
        type: "embedded",
        index: subtitleStream.index,
        relativeIndex: subtitleIndex,
        codecName,
        burnable: true,
        bitmapSubtitleIndex: subtitleIndex,
        needsSubtitleDurationFix: true
      };
    }

    logger.full(`[hls] selected English subtitle has unsupported codec=${codecName} stream=${streamLog(subtitleStream)}`);
    return {
      type: "embedded",
      index: subtitleStream.index,
      relativeIndex: subtitleIndex,
      codecName,
      burnable: false
    };
}

function quoteCommand(binaryPath, args) {
  return [binaryPath, ...args].map(quoteArg).join(" ");
}

function quoteArg(value) {
  const text = String(value);
  if (!text || /[\s"'[\];,()]/.test(text)) {
    return `"${text.replace(/"/g, '\\"')}"`;
  }

  return text;
}

function streamLog(stream) {
  if (!stream) {
    return "none";
  }

  const tags = stream.tags || {};
  const parts = [
    `index=${stream.index}`,
    `type=${stream.codec_type}`,
    `codec=${stream.codec_name || "unknown"}`
  ];

  if (tags.language) {
    parts.push(`lang=${tags.language}`);
  }
  if (tags.title) {
    parts.push(`title="${tags.title}"`);
  }
  if (stream.width && stream.height) {
    parts.push(`size=${stream.width}x${stream.height}`);
  }
  if (stream.pix_fmt) {
    parts.push(`pix_fmt=${stream.pix_fmt}`);
  }
  if (stream.bits_per_raw_sample) {
    parts.push(`bits=${stream.bits_per_raw_sample}`);
  }
  if (stream.profile) {
    parts.push(`profile="${stream.profile}"`);
  }

  return parts.join(" ");
}

function summarizeFfmpegOutput(output) {
  return String(output || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("frame="))
    .slice(-12)
    .join(" | ");
}

function subtitleLog(subtitle) {
  if (!subtitle) {
    return "none";
  }

  if (subtitle.type === "external") {
    return `external path="${subtitle.path}"`;
  }

  return `embedded index=${subtitle.index} relativeIndex=${subtitle.relativeIndex} codec=${subtitle.codecName} burnable=${subtitle.burnable}`;
}

function selectVideoStream(probe) {
  return (probe.streams || []).find((stream) => (
    stream.codec_type === "video"
    && Number(stream.disposition && stream.disposition.attached_pic) !== 1
  ));
}

function isCompatibleH264Stream(stream) {
  if (!stream || stream.codec_name !== "h264") {
    return false;
  }

  const pixelFormat = String(stream.pix_fmt || "").toLowerCase();
  const bitsPerRawSample = Number.parseInt(stream.bits_per_raw_sample || "8", 10);
  const compatiblePixelFormat = pixelFormat === "yuv420p" || pixelFormat === "nv12";
  const compatibleBitDepth = !Number.isFinite(bitsPerRawSample) || bitsPerRawSample <= 8;

  return compatiblePixelFormat && compatibleBitDepth;
}

function selectAudioStream(probe, preference) {
  const audioStreams = (probe.streams || []).filter((stream) => stream.codec_type === "audio");
  if (audioStreams.length === 0) {
    throw new Error("No audio stream found");
  }

  const requestedStream = streamIndex(preference);
  if (requestedStream !== null) {
    const audioStream = audioStreams.find((stream) => stream.index === requestedStream);
    if (!audioStream) {
      throw new Error(`Requested audio stream was not found: ${requestedStream}`);
    }

    return audioStream;
  }

  const languageAliases = preference === "japanese" ? ["jpn", "ja", "japanese"] : ["eng", "en", "english"];
  return audioStreams.find((stream) => languageAliases.includes(String(stream.tags && stream.tags.language || "").toLowerCase()))
    || audioStreams[0];
}

function normalizeSubtitlePreference(value) {
  if (!value || value === "auto") {
    return "auto";
  }

  const selected = String(value);
  if (["none", "off", "false", "0"].includes(selected.toLowerCase())) {
    return "none";
  }

  return selected;
}

function normalizeRendition(value) {
  return ["video", "audio"].includes(value) ? value : "muxed";
}

function normalizeAudioChannelPreference(value) {
  const selected = String(value || "preserve").toLowerCase();
  if (["stereo", "mixdown", "stereo-mixdown", "stereomixdown"].includes(selected)) {
    return "stereo";
  }
  if (["5.1", "51", "surround", "surround51", "surround-5.1", "six-channel"].includes(selected)) {
    return "surround51";
  }
  if (["stabby", "stabby51", "stabby-5.1", "stabby5.1"].includes(selected)) {
    return "stabby51";
  }

  return "preserve";
}

function selectAudioMode(audioStream, preference) {
  if (preference === "stereo") {
    const channelLayout = String(audioStream.channel_layout || "").toLowerCase();
    const isSurround51 = Number(audioStream.channels) === 6
      && (!channelLayout || channelLayout.startsWith("5.1"));
    // FFmpeg's 5.1 channel order is FL, FR, FC, LFE, then the rear or side pair.
    return {
      id: "stereo",
      forceTranscode: true,
      channels: 2,
      filter: isSurround51
        ? "pan=stereo|c0<c0+0.707*c2+0.5*c3+0.707*c4|c1<c1+0.707*c2+0.5*c3+0.707*c5"
        : null
    };
  }

  if (preference === "surround51") {
    return {
      id: "surround51",
      forceTranscode: false,
      channels: audioStream.codec_name === "aac" ? null : 6,
      filter: null
    };
  }

  if (preference === "stabby51") {
    return {
      id: "stabby51",
      forceTranscode: true,
      channels: null,
      filter: "channelmap=0|1|4|5|2|3"
    };
  }

  return {
    id: "preserve",
    forceTranscode: false,
    channels: null,
    filter: null
  };
}

function audioBitrate(audioMode) {
  return audioMode.id === "stereo" ? "160k" : "384k";
}

function streamIndex(value) {
  const match = String(value || "").match(/^stream:(\d+)$/);
  return match ? Number.parseInt(match[1], 10) : null;
}

function externalSubtitleName(value) {
  const match = String(value || "").match(/^external:(.+)$/);
  if (!match || match[1].includes("/") || match[1].includes("\\") || match[1].includes("..")) {
    return null;
  }

  return match[1];
}

function cachedSubtitleName(value) {
  const match = String(value || "").match(/^cached:(.+)$/);
  if (!match || match[1].includes("/") || match[1].includes("\\") || match[1].includes("..")) {
    return null;
  }

  return match[1];
}

function isJapaneseStream(stream) {
  if (!stream) {
    return false;
  }

  const tags = stream.tags || {};
  return /(^|[^a-z])(jpn|ja|japanese)([^a-z]|$)/i.test(`${tags.language || ""} ${tags.title || ""} ${tags.handler_name || ""}`);
}

function hardwareEncoderArgs(videoCodec, targetBitrate) {
  if (videoCodec === "h264_nvenc") {
    const args = [
      "-forced-idr",
      "1",
      "-no-scenecut",
      "1",
      "-preset",
      "p1",
      "-tune",
      "ll",
      "-rc",
      "vbr",
      "-cq",
      "24"
    ];
    if (targetBitrate) {
      args.push(...videoBitrateArgs(targetBitrate));
    } else {
      args.push(
        "-b:v",
        "0",
        "-maxrate",
        "16M",
        "-bufsize",
        "32M"
      );
    }

    args.push("-spatial-aq", "1");
    return args;
  }

  if (videoCodec === "h264_vaapi") {
    return ["-qp", vaapiQpForTargetBitrate(targetBitrate)];
  }

  if (videoCodec === "h264_qsv" || videoCodec === "h264_amf") {
    return targetBitrate ? videoBitrateArgs(targetBitrate) : ["-b:v", "5M", "-maxrate", "7M", "-bufsize", "10M"];
  }

  if (videoCodec === "h264_videotoolbox") {
    return targetBitrate ? ["-b:v", bitrateValue(targetBitrate)] : ["-b:v", "5M"];
  }

  return [];
}

function videoBitrateArgs(targetBitrate) {
  return [
    "-b:v",
    bitrateValue(targetBitrate),
    "-maxrate",
    bitrateValue(Math.round(targetBitrate * 1.4)),
    "-bufsize",
    bitrateValue(Math.round(targetBitrate * 2))
  ];
}

function vaapiQpForTargetBitrate(targetBitrate) {
  if (!targetBitrate) {
    return "24";
  }

  if (targetBitrate >= 10_000_000) {
    return "22";
  }
  if (targetBitrate >= 5_000_000) {
    return "24";
  }
  if (targetBitrate >= 2_500_000) {
    return "27";
  }
  return "30";
}

function bitrateValue(bitsPerSecond) {
  return `${Math.max(1, Math.round(bitsPerSecond / 1000))}k`;
}

function transcodeScaleFilter(videoStream, maxHeight) {
  if (!videoStream || !maxHeight || !videoStream.height || videoStream.height <= maxHeight) {
    return null;
  }

  return `scale=-2:${maxHeight}`;
}

function outputGopSize(videoStream, segmentSeconds) {
  const fps = frameRate(videoStream);
  return Math.max(1, Math.round(fps * segmentSeconds));
}

function frameRate(videoStream) {
  if (!videoStream) {
    return 24;
  }

  return parseFrameRate(videoStream.avg_frame_rate)
    || parseFrameRate(videoStream.r_frame_rate)
    || 24;
}

function parseFrameRate(value) {
  const text = String(value || "");
  const fraction = text.match(/^(\d+)\/(\d+)$/);
  if (fraction) {
    const numerator = Number.parseInt(fraction[1], 10);
    const denominator = Number.parseInt(fraction[2], 10);
    return denominator > 0 ? numerator / denominator : null;
  }

  const parsed = Number.parseFloat(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function composeFilters(filters) {
  return filters.filter(Boolean).join(",") || null;
}

function hardwareFrameDownloadFilter(frameType, videoStream) {
  return frameType ? `hwdownload,format=${hardwareDownloadPixelFormat(videoStream)}` : null;
}

function hardwareDownloadPixelFormat(videoStream) {
  return isTenBitVideo(videoStream) ? "p010le" : "nv12";
}

function isTenBitVideo(stream) {
  const pixelFormat = String(stream && stream.pix_fmt || "").toLowerCase();
  const bitsPerRawSample = Number.parseInt(stream && stream.bits_per_raw_sample || "", 10);
  const profile = String(stream && stream.profile || "").toLowerCase();

  return pixelFormat.includes("10") || pixelFormat.includes("p010") || bitsPerRawSample > 8 || profile.includes("10");
}

function bitmapSubtitleFilterComplex(subtitleIndex, scaleFilter, frameDownloadFilter, frameUploadFilter) {
  const uploadFilter = frameUploadFilter ? `,${frameUploadFilter}` : "";
  if (!scaleFilter && !frameDownloadFilter && !frameUploadFilter) {
    return `[0:v:0][0:s:${subtitleIndex}]overlay[v]`;
  }

  const baseFilter = composeFilters([
    frameDownloadFilter,
    scaleFilter,
    frameDownloadFilter ? "format=yuv420p" : null
  ]);

  if (!baseFilter) {
    return `[0:v:0][0:s:${subtitleIndex}]overlay${uploadFilter}[v]`;
  }

  if (!scaleFilter) {
    return `[0:v:0]${baseFilter}[base];[base][0:s:${subtitleIndex}]overlay${uploadFilter}[v]`;
  }

  return `[0:v:0]${baseFilter}[base];[0:s:${subtitleIndex}]${scaleFilter}[sub];[base][sub]overlay${uploadFilter}[v]`;
}

function isEnglishStream(stream) {
  const tags = stream.tags || {};
  return isEnglishText(tags.language) || isEnglishText(tags.title) || isEnglishText(tags.handler_name);
}

function selectEnglishSubtitleIndex(subtitles) {
  const scored = subtitles
    .map((stream, index) => ({ index, score: englishSubtitleScore(stream) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index);

  return scored.length > 0 ? scored[0].index : -1;
}

function englishSubtitleScore(stream) {
  if (!isEnglishStream(stream)) {
    return 0;
  }

  const tags = stream.tags || {};
  const text = `${tags.language || ""} ${tags.title || ""} ${tags.handler_name || ""}`;
  let score = 10;

  if (/\b(full|dialogue|dialog|sdh|cc)\b/i.test(text)) {
    score += 5;
  }

  if (/\b(forced|signs?|songs?)\b/i.test(text)) {
    score -= 7;
  }

  return score;
}

function isTextSubtitleCodec(codecName) {
  return ["ass", "ssa", "subrip", "webvtt", "mov_text", "text"].includes(codecName);
}

function isBitmapSubtitleCodec(codecName) {
  return ["dvd_subtitle", "dvb_subtitle", "hdmv_pgs_subtitle", "xsub"].includes(codecName);
}

async function findEnglishExternalSubtitle(inputPath) {
  const parsed = path.parse(inputPath);
  const subtitleDir = parsed.dir || ".";
  const entries = await fs.readdir(subtitleDir, { withFileTypes: true });
  const candidates = entries
    .filter((entry) => entry.isFile() && SUBTITLE_EXTENSIONS.includes(path.extname(entry.name).toLowerCase()))
    .map((entry) => subtitleCandidate(parsed, entry.name))
    .filter(Boolean);

  const english = candidates
    .filter((candidate) => candidate.language === "english")
    .sort((a, b) => b.score - a.score)[0];
  if (english) {
    return english.path;
  }

  const exact = candidates.filter((candidate) => candidate.language === "unknown" && candidate.exactBasename);
  if (candidates.length === 1 && exact.length === 1) {
    return exact[0].path;
  }

  return null;
}

async function findExternalSubtitleByName(inputPath, filename) {
  const parsed = path.parse(inputPath);
  const subtitleDir = parsed.dir || ".";
  const candidate = path.join(subtitleDir, filename);

  if (!SUBTITLE_EXTENSIONS.includes(path.extname(candidate).toLowerCase())) {
    return null;
  }

  try {
    await fs.access(candidate);
    return candidate;
  } catch (err) {
    if (err.code === "ENOENT") {
      return null;
    }

    throw err;
  }
}

function subtitleCandidate(video, filename) {
  const videoDir = video.dir || ".";
  const extension = path.extname(filename);
  const basename = path.basename(filename, extension);

  if (basename.toLowerCase() === video.name.toLowerCase()) {
    return {
      path: path.join(videoDir, filename),
      language: "unknown",
      score: 1,
      exactBasename: true
    };
  }

  const prefix = `${video.name}`.toLowerCase();
  if (!basename.toLowerCase().startsWith(prefix)) {
    return null;
  }

  const suffix = basename.slice(video.name.length);
  if (!/^[ ._-]+/.test(suffix)) {
    return null;
  }

  return {
    path: path.join(videoDir, filename),
    language: isEnglishText(suffix) ? "english" : "other",
    score: englishSubtitleTextScore(suffix),
    exactBasename: false
  };
}

function isEnglishText(value) {
  return /(^|[^a-z])(eng|en|english)([^a-z]|$)/i.test(String(value || ""));
}

function englishSubtitleTextScore(value) {
  let score = 10;
  const text = String(value || "");

  if (/\b(full|dialogue|dialog|sdh|cc)\b/i.test(text)) {
    score += 5;
  }

  if (/\b(forced|signs?|songs?)\b/i.test(text)) {
    score -= 7;
  }

  return score;
}

function buildManifest(probe, segmentSeconds, options = {}) {
  // FFmpeg cuts these segments on video keyframes, even if the audio track lasts longer.
  const videoDuration = Number(options.transcodedVideoStream?.duration);
  const duration = Number.isFinite(videoDuration) && videoDuration > 0
    ? videoDuration
    : mediaDurationSeconds(probe);
  if (!duration) {
    throw new Error("Unable to determine media duration for synthetic HLS playlist");
  }

  const segments = normalizeSegmentTimeline(options.segmentTimeline, duration);
  const segmentCount = segments
    ? segments.length
    : estimateSegmentCount(duration, segmentSeconds, options.transcodedVideoStream);
  const targetDuration = segments
    ? Math.max(...segments.map((segment) => segment.durationSeconds))
    : Math.max(segmentSeconds, roundSeconds(duration - (segmentCount - 1) * segmentSeconds));
  return {
    version: 2,
    type: "synthetic-vod",
    duration,
    segmentSeconds,
    segmentCount,
    targetDuration: Math.ceil(targetDuration),
    independentSegments: Boolean(options.independentSegments),
    splitByTime: Boolean(options.splitByTime),
    ...(segments ? { segments } : {}),
    sourceSignature: options.sourceSignature || null,
    inputPath: options.inputPath || null,
    mediaType: options.mediaType || null,
    mediaId: options.mediaId || null,
    options: options.options || null
  };
}

function estimateSegmentCount(duration, segmentSeconds, video) {
  const frameCount = Number(video?.nb_frames);
  const fps = parseFrameRate(video?.avg_frame_rate);
  if (Number.isInteger(frameCount) && frameCount > 0 && fps > 0
    && fps === parseFrameRate(video.r_frame_rate)
    && Math.abs(frameCount / fps - duration) <= 0.000001) {
    // FFmpeg needs a video frame at or after the boundary to start a new segment.
    const lastFrameSeconds = roundSeconds((frameCount - 1) / fps);
    return Math.floor(lastFrameSeconds / segmentSeconds) + 1;
  }

  return Math.ceil(duration / segmentSeconds);
}

function buildVodPlaylist(manifest) {
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    ...(manifest.independentSegments ? ["#EXT-X-INDEPENDENT-SEGMENTS"] : []),
    `#EXT-X-TARGETDURATION:${Math.ceil(manifest.targetDuration || manifest.segmentSeconds)}`,
    "#EXT-X-MEDIA-SEQUENCE:0"
  ];

  for (let index = 0; index < manifest.segmentCount; index += 1) {
    lines.push(`#EXTINF:${segmentDuration(manifest, index).toFixed(6)},`);
    lines.push(`segment_${String(index).padStart(5, "0")}.ts`);
  }

  lines.push("#EXT-X-ENDLIST");
  return lines.join("\n");
}

function segmentDuration(manifest, index) {
  const timelineDuration = Number(manifest && manifest.segments && manifest.segments[index] && manifest.segments[index].durationSeconds);
  if (Number.isFinite(timelineDuration) && timelineDuration > 0) {
    return timelineDuration;
  }
  const segmentSeconds = Number(manifest.segmentSeconds) || 6;
  const duration = Number(manifest.duration) || segmentSeconds;
  const elapsed = index * segmentSeconds;
  const remaining = duration - elapsed;
  if (remaining <= 0) {
    return segmentSeconds;
  }

  return index === manifest.segmentCount - 1 ? remaining : Math.min(segmentSeconds, remaining);
}

function segmentStartSeconds(manifest, index) {
  const timelineStart = Number(manifest && manifest.segments && manifest.segments[index] && manifest.segments[index].startSeconds);
  if (Number.isFinite(timelineStart) && timelineStart >= 0) {
    return timelineStart;
  }
  return Math.max(0, index) * (Number(manifest && manifest.segmentSeconds) || 6);
}

function normalizeSegmentTimeline(segments, duration) {
  if (!Array.isArray(segments) || segments.length === 0) return null;
  return segments.map((segment, index) => {
    const startSeconds = Math.max(0, Number(segment.startSeconds) || 0);
    const nextStart = Number(segments[index + 1] && segments[index + 1].startSeconds);
    const durationSeconds = Number.isFinite(nextStart)
      ? nextStart - startSeconds
      : duration - startSeconds;
    return {
      startSeconds: roundSeconds(startSeconds),
      durationSeconds: roundSeconds(Math.max(0.001, durationSeconds))
    };
  });
}

function buildKeyframeSegmentTimeline(keyframes, probe, videoStream, targetSeconds) {
  const duration = mediaDurationSeconds(probe);
  if (!duration || !Array.isArray(keyframes) || keyframes.length === 0) return [];
  const streamStart = Number.parseFloat(videoStream && videoStream.start_time);
  const formatStart = Number.parseFloat(probe && probe.format && probe.format.start_time);
  const origin = Number.isFinite(formatStart)
    ? formatStart
    : Number.isFinite(streamStart) ? streamStart : keyframes[0];
  const starts = keyframes.map((timestamp) => roundSeconds(timestamp - origin));
  const targetCount = Math.ceil(duration / targetSeconds);
  if (!Number.isFinite(starts[0]) || Math.abs(starts[0]) > 0.5
    || starts.length > Math.min(100000, MAXIMUM_COPIED_SEGMENTS_PER_TARGET * targetCount)) {
    return [];
  }
  starts[0] = 0;
  if (starts.some((timestamp, index) => !Number.isFinite(timestamp)
    || timestamp >= duration
    || (index > 0 && timestamp <= starts[index - 1]))) return [];
  return starts.map((startSeconds, index) => ({
    startSeconds: roundSeconds(startSeconds),
    durationSeconds: roundSeconds((starts[index + 1] || duration) - startSeconds)
  }));
}

function isSafeCopiedSegmentTimeline(segments) {
  return Array.isArray(segments)
    && segments.length > 0
    && segments.every((segment, index) => Number.isFinite(Number(segment.startSeconds))
      && Number.isFinite(Number(segment.durationSeconds))
      && Number(segment.durationSeconds) > 0
      && Number(segment.durationSeconds) <= MAXIMUM_COPIED_SEGMENT_SECONDS
      && (index > 0 || Number(segment.startSeconds) <= 0.5));
}

function seekPreRollSegment(manifest, targetSegment, preRollSeconds) {
  const targetStart = segmentStartSeconds(manifest, targetSegment);
  let startSegment = Math.max(0, targetSegment);
  while (startSegment > 0
    && targetStart - segmentStartSeconds(manifest, startSegment) < preRollSeconds) {
    startSegment -= 1;
  }
  return startSegment;
}

function roundSeconds(value) {
  return Math.round(Number(value) * 1000000) / 1000000;
}

function mediaDurationSeconds(probe) {
  const candidates = [
    probe && probe.format && probe.format.duration,
    ...(probe && Array.isArray(probe.streams)
      ? probe.streams.filter((stream) => stream.codec_type === "video" || stream.codec_type === "audio")
        .map((stream) => stream.duration)
      : [])
  ];
  const durations = candidates.map(Number.parseFloat).filter((value) => Number.isFinite(value) && value > 0);
  return durations.length > 0 ? Math.max(...durations) : null;
}

function escapeSubtitleFilterPath(filePath) {
  return filePath
    .replace(/\\/g, "/")
    .replace(/:/g, "\\\\:")
    .replace(/'/g, `${"\\".repeat(3)}'`)
    .replace(/([,;[\]])/g, "\\$1");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function abortableDelay(ms, signal) {
  if (!signal) return delay(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    const onAbort = () => finish();
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function formatFfmpegSeconds(seconds, precision = 3) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) {
    return "0";
  }

  return value.toFixed(precision).replace(/\.?0+$/, "");
}

function shouldRepositionTranscode(active, bounds, targetSegment, manifest) {
  if (!active || active.completed || active.stopReason) return true;
  if (targetSegment < active.resumeFromSegment) return true;
  if (bounds.maximum !== null && targetSegment <= bounds.maximum) return true;
  const frontier = bounds.maximum === null ? active.resumeFromSegment : bounds.maximum;
  const frontierEnd = segmentStartSeconds(manifest, frontier) + segmentDuration(manifest, frontier);
  return segmentStartSeconds(manifest, targetSegment) > frontierEnd + SEEK_AHEAD_THRESHOLD_SECONDS;
}

async function publishedSegmentBounds(cacheDir) {
  let entries;
  try {
    entries = await fs.readdir(cacheDir);
  } catch (err) {
    if (err.code === "ENOENT") return { minimum: null, maximum: null };
    throw err;
  }
  const indexes = entries.map(segmentFilenameIndex).filter((index) => index !== null);
  return indexes.length === 0
    ? { minimum: null, maximum: null }
    : { minimum: Math.min(...indexes), maximum: Math.max(...indexes) };
}

async function removeTemporarySegments(cacheDir) {
  let entries;
  try {
    entries = await fs.readdir(cacheDir);
  } catch (err) {
    if (err.code === "ENOENT") return;
    throw err;
  }
  await Promise.all(entries
    .filter((filename) => filename.endsWith(".tmp"))
    .map((filename) => fs.rm(path.join(cacheDir, filename), { force: true })));
}

function canResumePartialTranscode(options) {
  return options && options.subtitle === "none";
}

async function waitForFfmpeg(child, description) {
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
    if (stderr.length > 20000) stderr = stderr.slice(-20000);
  });
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`FFmpeg ${description} failed with code ${code}: ${summarizeFfmpegOutput(stderr)}`));
    });
  });
}

function prepareAssForWebVtt(content) {
  let section = "";
  let fields = [];
  const invisibleStyles = new Set();
  return content.split(/\r?\n/).map((line) => {
    if (/^\[.*\]$/.test(line)) {
      section = line.toLowerCase();
      fields = [];
    }
    if (line.startsWith("Format:")) {
      fields = line.slice(7).split(",").map((field) => field.trim().toLowerCase());
    }
    if (section === "[v4+ styles]" && line.startsWith("Style:")) {
      const values = line.slice(6).split(",").map((value) => value.trim());
      if (["primarycolour", "secondarycolour", "outlinecolour", "backcolour"].every((field) => (
        /^&HFF[0-9A-F]{6}&?$/i.test(values[fields.indexOf(field)] || "")
      ))) invisibleStyles.add(values[fields.indexOf("name")]);
    }
    if (section !== "[events]" || !line.startsWith("Dialogue:")) return line;
    if (fields.at(-1) !== "text") throw new Error("Unexpected ASS event format");
    // FFmpeg normalises ASS fields; only the final Text field may contain commas.
    const values = line.slice(9).split(",");
    const prefix = values.slice(0, fields.length - 1);
    const text = values.slice(fields.length - 1).join(",");
    const style = prefix[fields.indexOf("style")].trim();
    if (invisibleStyles.has(style) && !/\\(?:alpha|[1-4]a|r)/i.test(text)) return "";
    const cleaned = stripAssDrawings(text);
    const visible = cleaned.replace(/\{[^{}]*\}/g, "").replace(/\\[Nnh]/g, " ").trim();
    return visible ? `Dialogue:${prefix.join(",")},${cleaned}` : "";
  }).filter((line) => line !== "").join("\n") + "\n";
}

function stripAssDrawings(text) {
  let drawing = false;
  return text.split(/(\{[^{}]*\})/g).map((part) => {
    if (part.startsWith("{")) {
      // Drawing coordinates are outside override blocks, until a p0/reset tag.
      for (const match of part.matchAll(/\\(?:p(-?\d+)|r[^\\}]*)/g)) {
        drawing = match[1] !== undefined && Number(match[1]) > 0;
      }
      return part;
    }
    return drawing ? "" : part;
  }).join("");
}

async function prepareWebVtt(filePath) {
  const content = await fs.readFile(filePath, "utf8");
  if (!content.startsWith("WEBVTT")) throw new Error("Invalid WebVTT subtitle rendition");
  // Only clean cue payloads; timing, cue settings, and header metadata stay intact.
  let updated = content.replace(/\r\n/g, "\n").split(/\n{2,}/).map((block) => {
    const lines = block.split("\n");
    const timingIndex = lines.findIndex((line) => /^\S+\s+-->\s+\S+/.test(line));
    if (timingIndex < 0) return block;
    const text = lines.slice(timingIndex + 1).join("\n")
      .replace(/\{[^{}]*\}/g, "")
      .split("\n").filter((line) => line.trim()).join("\n");
    return text.trim() ? [...lines.slice(0, timingIndex + 1), text].join("\n") : "";
  }).filter(Boolean).join("\n\n");
  if (!updated.includes("X-TIMESTAMP-MAP=")) {
    updated = updated.replace(
      /^WEBVTT(?:\n)?/,
      "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0\n"
    );
  }
  updated += "\n\n";
  await fs.writeFile(filePath, updated);
}

async function monitorTranscodeExit(active, cleanup, cacheKey, manifestPath, manifest) {
  const { inputPath } = active;
  try {
    await active.exitPromise;
  } catch (err) {
    if (!active.stopReason) {
      active.failed = true;
      logger.error(`[hls] ffmpeg failed after playback started cacheKey=${cacheKey} input="${inputPath}" error="${summarizeFfmpegOutput(err.message)}"; keeping published segments`);
      await recordTranscodeFailure(manifestPath, manifest).finally(cleanup);
      return;
    }
  }

  cleanup();
  if (active.stopReason) {
    logger.info(`[hls] transcode stopped reason=${active.stopReason} cacheKey=${cacheKey} input="${inputPath}"`);
  } else {
    logger.info(`[hls] transcode process reached input end cacheKey=${cacheKey} input="${inputPath}"`);
  }
}

function recordTranscodeFailure(manifestPath, manifest) {
  return atomicWriteJson(manifestPath, { ...manifest, transcodeFailed: true });
}

async function waitForInitialHlsSegment(filePath, exitPromise, timeoutMs) {
  const exitState = { settled: false, error: null };
  exitPromise.then(
    () => { exitState.settled = true; },
    (err) => {
      exitState.settled = true;
      exitState.error = err;
    }
  );

  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await fileExists(filePath)) {
      return;
    }
    if (exitState.error) {
      throw exitState.error;
    }
    if (exitState.settled) {
      throw new Error("FFmpeg exited without publishing an HLS segment");
    }
    await delay(50);
  }

  throw new Error("Timed out waiting for the first HLS segment");
}

async function readJsonFile(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT" || err instanceof SyntaxError) return null;
    throw err;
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

async function sourceFileSignature(filePath) {
  const stat = await fs.stat(filePath);
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs
  };
}

function sourceSignaturesMatch(left, right) {
  return Boolean(left && right)
    && Number(left.size) === Number(right.size)
    && Number(left.mtimeMs) === Number(right.mtimeMs);
}

function keyframeMediaIdentity(mediaFile) {
  if (!mediaFile || !mediaFile.filePath || !mediaFile.mediaType || !mediaFile.id) return null;
  return {
    mediaType: String(mediaFile.mediaType),
    mediaId: String(mediaFile.id)
  };
}

function keyframeRecordKey(mediaFile) {
  const identity = keyframeMediaIdentity(mediaFile);
  return identity ? `${identity.mediaType}:${identity.mediaId}` : "";
}

function taskMediaSummary(mediaFile) {
  if (!mediaFile) return null;
  return {
    mediaType: mediaFile.mediaType || null,
    id: mediaFile.id || null,
    title: mediaFile.title || mediaFile.showTitle || mediaFile.filename || path.basename(mediaFile.filePath || ""),
    filePath: mediaFile.filePath || null
  };
}

function keyframeCacheMatches(cached, signature) {
  return cached.version === signature.version
    && cached.mediaType === signature.mediaType
    && cached.mediaId === signature.mediaId
    && Number(cached.size) === Number(signature.size)
    && Number(cached.mtimeMs) === Number(signature.mtimeMs)
    && Number(cached.streamIndex) === Number(signature.streamIndex)
    && Number(cached.targetSeconds) === Number(signature.targetSeconds);
}

async function isPublishedSegment(cacheKey, filename, hlsCachePath) {
  return fileExists(path.join(hlsCachePath, cacheKey, filename));
}

async function readPublishedPlaylist(cacheKey, hlsCachePath) {
  try {
    return await fs.readFile(path.join(hlsCachePath, cacheKey, "master.m3u8"), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") {
      return null;
    }

    throw err;
  }
}

function isCompletePlaylist(playlist) {
  return String(playlist || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .includes("#EXT-X-ENDLIST");
}

function segmentFilenameIndex(filename) {
  const match = String(filename || "").match(/^segment_(\d{5})\.ts$/);
  return match ? Number.parseInt(match[1], 10) : null;
}

async function cacheFilesystemStats(cachePath) {
  if (typeof fs.statfs !== "function") return null;
  try {
    const stat = await fs.statfs(cachePath);
    const blockSize = Number(stat.bsize) || 0;
    const availableBlocks = Number(stat.bavail);
    if (!blockSize || !Number.isFinite(availableBlocks)) return null;
    return {
      availableBytes: Math.max(0, blockSize * availableBlocks)
    };
  } catch (error) {
    logger.full(`[hls] free space check unavailable cache="${cachePath}" message="${error.message}"`);
    return null;
  }
}

function storagePressureError(reserveBytes, availableBytes) {
  const error = new Error(`Not enough free storage to generate HLS (available ${formatMiB(availableBytes)} MiB, reserve ${formatMiB(reserveBytes)} MiB)`);
  error.status = 507;
  error.code = "MEDIA_BAKER_INSUFFICIENT_STORAGE";
  return error;
}

function formatMiB(bytes) {
  return Math.max(0, Number(bytes) || 0) / MEBIBYTE < 10
    ? (Math.max(0, Number(bytes) || 0) / MEBIBYTE).toFixed(1)
    : String(Math.round(Math.max(0, Number(bytes) || 0) / MEBIBYTE));
}

module.exports = { HlsService };
