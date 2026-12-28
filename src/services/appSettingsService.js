const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const mysql = require("mysql2/promise");
const { normalizeDeinterlaceMode, normalizeDeinterlaceModeMap } = require("../utils/deinterlace");
const { isYoutubeUrl } = require("../utils/ytdlpUrls");

const SETTINGS_KEY = "runtime";
const VALID_LOG_LEVELS = new Set(["errors", "error", "info", "full"]);

const DEFAULT_RUNTIME_SETTINGS = {
  branding: {
    icon: ""
  },
  logging: {
    level: "info",
    retentionDays: 5
  },
  updates: {
    enabled: true,
    checkIntervalSeconds: 6 * 60 * 60,
    includePrereleases: false,
    autoInstall: false
  },
  indexScan: {
    enabled: true,
    intervalSeconds: 15 * 60,
    runOnStartup: false
  },
  backup: {
    enabled: false,
    directory: "cache/backups",
    time: "03:00",
    days: [0, 1, 2, 3, 4, 5, 6],
    retentionCount: 7
  },
  optimizer: {
    enabled: false,
    scanIntervalSeconds: 60,
    parallelJobs: 1,
    libraries: {},
    failures: [],
    retryQueue: []
  },
  skipDetection: {
    enabled: false
  },
  openMovie: {
    enabled: false,
    encryptionSecret: ""
  },
  metadata: {
    enabled: false,
    source: "providers",
    provider: "tmdb",
    tmdbApiKey: "",
    tmdbReadAccessToken: "",
    language: "en-US",
    posterSize: "w500",
    thumbnailSize: "w300",
    posterLanguages: ["en", "null", "ja"],
    preloadOnStartup: true,
    requestDelayMs: 250,
    customService: {
      baseUrl: "",
      apiKey: ""
    }
  },
  ytdlp: {
    enabled: false,
    downloadPath: "cache/yt-dlp",
    libraryTitle: "YT-DLP",
    allowPlaylists: false,
    trackProgress: true,
    subscriptionCheckIntervalSeconds: 24 * 60 * 60,
    subscriptions: []
  },
  iptv: {
    enabled: false,
    sourceType: "m3u",
    playlistUrl: "",
    hdHomeRunUrl: "",
    guideUrl: "",
    recordingLibraryKey: "",
    channelMappings: {},
    deinterlaceMode: "auto",
    channelDeinterlaceModes: {},
    refreshIntervalSeconds: 24 * 60 * 60,
    bufferSeconds: 180,
    segmentSeconds: 6
  },
  subtitles: {
    enabled: false,
    provider: "subdl",
    subdlApiKey: "",
    userAgent: "MediaBaker",
    defaultLanguage: "en",
    sync: {
      enabled: true,
      maxOffsetSeconds: 900,
      timeoutSeconds: 900
    }
  },
  playback: {
    onDeckTtlSeconds: 14 * 24 * 60 * 60,
    watchedThresholdPercent: 10
  },
  hls: {
    ttlSeconds: 24 * 60 * 60,
    segmentSeconds: 6,
    segmentWaitTimeoutSeconds: 90,
    minimumFreeSpaceMiB: 1024,
    forceTranscodeCompatibleVideo: false
  },
  fallbackStream: {
    enabled: true,
    segmentSeconds: 4
  },
  ffmpeg: {
    enableGpu: true
  },
  streaming: {
    preferredAudioLanguage: "english"
  }
};

class AppSettingsService {
  constructor(config) {
    this.config = config;
    this.pool = null;
    this.initialized = false;
    this.runtimeSettings = null;
  }

  async init() {
    if (this.initialized) {
      return;
    }

    if (this.config.mysql.enabled) {
      this.pool = mysql.createPool({
        host: this.config.mysql.host,
        port: this.config.mysql.port,
        user: this.config.mysql.user,
        password: this.config.mysql.password,
        database: this.config.mysql.database,
        waitForConnections: true,
        connectionLimit: this.config.mysql.connectionLimit
      });

      await this.pool.execute(`
        CREATE TABLE IF NOT EXISTS app_settings (
          settings_key VARCHAR(64) NOT NULL PRIMARY KEY,
          settings_json MEDIUMTEXT NOT NULL,
          updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )
      `);
    }

    this.initialized = true;
  }

  async get() {
    await this.init();
    const stored = await this.read();
    const base = runtimeSettingsFromConfig(this.config);
    return normalizeRuntimeSettings(stored ? deepMerge(base, stored) : base);
  }

  async getPublic() {
    const settings = await this.get();
    return {
      ...settings,
      openMovie: {
        ...settings.openMovie,
        encryptionSecret: undefined,
        encryptionReady: Boolean(settings.openMovie.encryptionSecret)
      }
    };
  }

  async save(input) {
    await this.init();
    const current = await this.read();
    const base = current ? deepMerge(runtimeSettingsFromConfig(this.config), current) : runtimeSettingsFromConfig(this.config);
    const settings = normalizeRuntimeSettings(deepMerge(base, input || {}));
    settings.openMovie.encryptionSecret = ensureOpenMovieEncryptionSecret(base.openMovie && base.openMovie.encryptionSecret);
    await this.write(settings);
    applyRuntimeSettings(this.config, settings);
    this.runtimeSettings = settings;
    return settings;
  }

  async applyToConfig() {
    await this.init();
    const stored = await this.read();
    const base = runtimeSettingsFromConfig(this.config);
    const settings = normalizeRuntimeSettings(stored ? deepMerge(base, stored) : base);
    const generatedOpenMovieSecret = !settings.openMovie.encryptionSecret;
    settings.openMovie.encryptionSecret = ensureOpenMovieEncryptionSecret(settings.openMovie.encryptionSecret);
    if (!stored || generatedOpenMovieSecret) {
      await this.write(settings);
    }
    applyRuntimeSettings(this.config, settings);
    this.runtimeSettings = settings;
    return settings;
  }

  isOpenMovieEnabled() {
    return Boolean(this.runtimeSettings && this.runtimeSettings.openMovie && this.runtimeSettings.openMovie.enabled);
  }

  openMovieEncryptionKey() {
    const encoded = this.runtimeSettings
      && this.runtimeSettings.openMovie
      && this.runtimeSettings.openMovie.encryptionSecret;
    const key = encoded ? Buffer.from(encoded, "base64url") : Buffer.alloc(0);
    if (key.length !== 32) {
      throw new Error("OpenMovie encryption secret is unavailable");
    }
    return key;
  }

  async write(settings) {
    if (this.config.mysql.enabled) {
      await this.pool.execute(
        `INSERT INTO app_settings (settings_key, settings_json)
         VALUES (?, ?)
         ON DUPLICATE KEY UPDATE settings_json = VALUES(settings_json)`,
        [SETTINGS_KEY, JSON.stringify(settings)]
      );
    } else {
      await fs.mkdir(path.dirname(this.config.settingsStorePath), { recursive: true });
      await fs.writeFile(this.config.settingsStorePath, JSON.stringify(settings, null, 2));
    }
  }

  async read() {
    if (this.config.mysql.enabled) {
      const [rows] = await this.pool.execute(
        "SELECT settings_json FROM app_settings WHERE settings_key = ?",
        [SETTINGS_KEY]
      );
      return rows[0] ? parseJson(rows[0].settings_json, null) : null;
    }

    try {
      return JSON.parse(await fs.readFile(this.config.settingsStorePath, "utf8"));
    } catch (err) {
      if (err.code === "ENOENT") {
        return null;
      }
      throw err;
    }
  }
}

function runtimeSettingsFromConfig(config) {
  return {
    branding: {
      icon: config.branding && config.branding.icon
    },
    logging: {
      level: config.logging && config.logging.level,
      retentionDays: config.logging && config.logging.retentionDays
    },
    updates: {
      enabled: config.updates && config.updates.enabled,
      checkIntervalSeconds: config.updates && config.updates.checkIntervalSeconds,
      includePrereleases: config.updates && config.updates.includePrereleases,
      autoInstall: config.updates && config.updates.autoInstall
    },
    indexScan: {
      enabled: config.indexScan && config.indexScan.enabled,
      intervalSeconds: config.indexScan && config.indexScan.intervalSeconds,
      runOnStartup: config.indexScan && config.indexScan.runOnStartup
    },
    backup: {
      enabled: config.backup && config.backup.enabled,
      directory: config.backup && config.backup.directory,
      time: config.backup && config.backup.time,
      days: config.backup && config.backup.days,
      retentionCount: config.backup && config.backup.retentionCount
    },
    optimizer: {
      enabled: config.optimizer && config.optimizer.enabled,
      scanIntervalSeconds: config.optimizer && config.optimizer.scanIntervalSeconds,
      parallelJobs: config.optimizer && config.optimizer.parallelJobs,
      libraries: config.optimizer && config.optimizer.libraries,
      failures: config.optimizer && config.optimizer.failures,
      retryQueue: config.optimizer && config.optimizer.retryQueue
    },
    skipDetection: {
      enabled: config.skipDetection && config.skipDetection.enabled
    },
    openMovie: {
      enabled: config.openMovie && config.openMovie.enabled,
      encryptionSecret: config.openMovie && config.openMovie.encryptionSecret
    },
    metadata: {
      enabled: config.metadata && config.metadata.enabled,
      source: config.metadata && config.metadata.source,
      provider: config.metadata && config.metadata.provider,
      tmdbApiKey: config.metadata && config.metadata.tmdbApiKey,
      tmdbReadAccessToken: config.metadata && config.metadata.tmdbReadAccessToken,
      language: config.metadata && config.metadata.language,
      posterSize: config.metadata && config.metadata.posterSize,
      thumbnailSize: config.metadata && config.metadata.thumbnailSize,
      posterLanguages: config.metadata && config.metadata.posterLanguages,
      preloadOnStartup: config.metadata && config.metadata.preloadOnStartup,
      requestDelayMs: config.metadata && config.metadata.requestDelayMs,
      customService: config.metadata && config.metadata.customService
    },
    ytdlp: {
      enabled: config.ytdlp && config.ytdlp.enabled,
      downloadPath: config.ytdlp && config.ytdlp.downloadPath,
      libraryTitle: config.ytdlp && config.ytdlp.libraryTitle,
      allowPlaylists: config.ytdlp && config.ytdlp.allowPlaylists,
      trackProgress: config.ytdlp && config.ytdlp.trackProgress !== false,
      subscriptionCheckIntervalSeconds: config.ytdlp && config.ytdlp.subscriptionCheckIntervalSeconds,
      subscriptions: config.ytdlp && config.ytdlp.subscriptions
    },
    iptv: {
      enabled: config.iptv && config.iptv.enabled,
      sourceType: config.iptv && config.iptv.sourceType,
      playlistUrl: config.iptv && config.iptv.playlistUrl,
      hdHomeRunUrl: config.iptv && config.iptv.hdHomeRunUrl,
      guideUrl: config.iptv && config.iptv.guideUrl,
      recordingLibraryKey: config.iptv && config.iptv.recordingLibraryKey,
      channelMappings: config.iptv && config.iptv.channelMappings,
      deinterlaceMode: config.iptv && config.iptv.deinterlaceMode,
      channelDeinterlaceModes: config.iptv && config.iptv.channelDeinterlaceModes,
      refreshIntervalSeconds: config.iptv && config.iptv.refreshIntervalSeconds,
      bufferSeconds: config.iptv && config.iptv.bufferSeconds,
      segmentSeconds: config.iptv && config.iptv.segmentSeconds
    },
    subtitles: {
      enabled: config.subtitles && config.subtitles.enabled,
      provider: config.subtitles && config.subtitles.provider,
      subdlApiKey: config.subtitles && config.subtitles.subdlApiKey,
      userAgent: config.subtitles && config.subtitles.userAgent,
      defaultLanguage: config.subtitles && config.subtitles.defaultLanguage,
      sync: {
        enabled: config.subtitles && config.subtitles.sync && config.subtitles.sync.enabled,
        maxOffsetSeconds: config.subtitles && config.subtitles.sync && config.subtitles.sync.maxOffsetSeconds,
        timeoutSeconds: config.subtitles && config.subtitles.sync && config.subtitles.sync.timeoutSeconds
      }
    },
    playback: {
      onDeckTtlSeconds: config.playback && config.playback.onDeckTtlSeconds,
      watchedThresholdPercent: config.playback && config.playback.watchedThresholdPercent
    },
    hls: {
      ttlSeconds: config.hls && config.hls.ttlSeconds,
      segmentSeconds: config.hls && config.hls.segmentSeconds,
      segmentWaitTimeoutSeconds: config.hls && config.hls.segmentWaitTimeoutSeconds,
      minimumFreeSpaceMiB: config.hls && config.hls.minimumFreeSpaceMiB,
      forceTranscodeCompatibleVideo: config.hls && config.hls.forceTranscodeCompatibleVideo
    },
    fallbackStream: {
      enabled: config.fallbackStream && config.fallbackStream.enabled,
      segmentSeconds: config.fallbackStream && config.fallbackStream.segmentSeconds
    },
    ffmpeg: {
      enableGpu: config.ffmpeg && config.ffmpeg.enableGpu
    },
    streaming: {
      preferredAudioLanguage: config.streaming && config.streaming.preferredAudioLanguage
    }
  };
}

function applyRuntimeSettings(config, settings) {
  const normalized = normalizeRuntimeSettings(settings);
  config.branding = normalized.branding;
  config.logging.level = normalized.logging.level;
  config.logging.retentionDays = normalized.logging.retentionDays;
  const updateWorkPath = config.updates && config.updates.workPath;
  Object.assign(config.updates, normalized.updates);
  if (updateWorkPath) {
    config.updates.workPath = updateWorkPath;
  }
  Object.assign(config.indexScan, normalized.indexScan);
  Object.assign(config.backup, normalized.backup);
  config.backup.directory = path.resolve(config.backup.directory);
  config.optimizer = normalized.optimizer;
  config.skipDetection = normalized.skipDetection;
  config.openMovie = normalized.openMovie;
  Object.assign(config.metadata, normalized.metadata);
  const ytdlpBinaryPath = config.ytdlp && config.ytdlp.binaryPath;
  Object.assign(config.ytdlp, normalized.ytdlp);
  if (ytdlpBinaryPath) {
    config.ytdlp.binaryPath = ytdlpBinaryPath;
  }
  config.ytdlp.downloadPath = path.resolve(config.ytdlp.downloadPath);
  const iptvCachePath = config.iptv && config.iptv.cachePath;
  Object.assign(config.iptv, normalized.iptv);
  if (iptvCachePath) {
    config.iptv.cachePath = iptvCachePath;
  }
  const ffsubsyncPath = config.subtitles.sync && config.subtitles.sync.ffsubsyncPath;
  Object.assign(config.subtitles, normalized.subtitles);
  Object.assign(config.subtitles.sync, normalized.subtitles.sync);
  if (ffsubsyncPath) {
    config.subtitles.sync.ffsubsyncPath = ffsubsyncPath;
  }
  Object.assign(config.playback, normalized.playback);
  Object.assign(config.hls, normalized.hls);
  Object.assign(config.fallbackStream, normalized.fallbackStream);
  config.ffmpeg.enableGpu = normalized.ffmpeg.enableGpu;
  config.streaming.preferredAudioLanguage = normalized.streaming.preferredAudioLanguage;
  return config;
}

function normalizeRuntimeSettings(input = {}) {
  const merged = deepMerge(DEFAULT_RUNTIME_SETTINGS, input || {});
  return {
    branding: {
      icon: stringValue(merged.branding.icon, DEFAULT_RUNTIME_SETTINGS.branding.icon)
    },
    logging: {
      level: normalizeLogLevel(merged.logging.level),
      retentionDays: intValue(merged.logging.retentionDays, DEFAULT_RUNTIME_SETTINGS.logging.retentionDays)
    },
    updates: {
      enabled: boolValue(merged.updates.enabled, DEFAULT_RUNTIME_SETTINGS.updates.enabled),
      checkIntervalSeconds: intValue(merged.updates.checkIntervalSeconds, DEFAULT_RUNTIME_SETTINGS.updates.checkIntervalSeconds, 60 * 60),
      includePrereleases: boolValue(merged.updates.includePrereleases, DEFAULT_RUNTIME_SETTINGS.updates.includePrereleases),
      autoInstall: boolValue(merged.updates.autoInstall, DEFAULT_RUNTIME_SETTINGS.updates.autoInstall)
    },
    indexScan: {
      enabled: boolValue(merged.indexScan.enabled, DEFAULT_RUNTIME_SETTINGS.indexScan.enabled),
      intervalSeconds: intValue(merged.indexScan.intervalSeconds, DEFAULT_RUNTIME_SETTINGS.indexScan.intervalSeconds),
      runOnStartup: boolValue(merged.indexScan.runOnStartup, DEFAULT_RUNTIME_SETTINGS.indexScan.runOnStartup)
    },
    backup: {
      enabled: boolValue(merged.backup.enabled, DEFAULT_RUNTIME_SETTINGS.backup.enabled),
      directory: stringValue(merged.backup.directory, DEFAULT_RUNTIME_SETTINGS.backup.directory),
      time: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(merged.backup.time || "")) ? String(merged.backup.time) : DEFAULT_RUNTIME_SETTINGS.backup.time,
      days: dayListValue(merged.backup.days, DEFAULT_RUNTIME_SETTINGS.backup.days),
      retentionCount: intValue(merged.backup.retentionCount, DEFAULT_RUNTIME_SETTINGS.backup.retentionCount)
    },
    optimizer: {
      enabled: boolValue(merged.optimizer.enabled, DEFAULT_RUNTIME_SETTINGS.optimizer.enabled),
      scanIntervalSeconds: intValue(merged.optimizer.scanIntervalSeconds, DEFAULT_RUNTIME_SETTINGS.optimizer.scanIntervalSeconds, 10),
      parallelJobs: Math.min(intValue(merged.optimizer.parallelJobs, DEFAULT_RUNTIME_SETTINGS.optimizer.parallelJobs, 1), 8),
      libraries: optimizerLibrarySettingsValue(merged.optimizer.libraries),
      failures: optimizerFailureListValue(merged.optimizer.failures),
      retryQueue: optimizerRetryListValue(merged.optimizer.retryQueue)
    },
    skipDetection: {
      enabled: boolValue(merged.skipDetection.enabled, DEFAULT_RUNTIME_SETTINGS.skipDetection.enabled)
    },
    openMovie: {
      enabled: boolValue(merged.openMovie.enabled, DEFAULT_RUNTIME_SETTINGS.openMovie.enabled),
      encryptionSecret: encryptionSecretValue(merged.openMovie.encryptionSecret)
    },
    metadata: {
      enabled: boolValue(merged.metadata.enabled, DEFAULT_RUNTIME_SETTINGS.metadata.enabled),
      source: merged.metadata.source === "custom" ? "custom" : "providers",
      provider: stringValue(merged.metadata.provider, DEFAULT_RUNTIME_SETTINGS.metadata.provider),
      tmdbApiKey: stringValue(merged.metadata.tmdbApiKey, ""),
      tmdbReadAccessToken: stringValue(merged.metadata.tmdbReadAccessToken, ""),
      language: stringValue(merged.metadata.language, DEFAULT_RUNTIME_SETTINGS.metadata.language),
      posterSize: stringValue(merged.metadata.posterSize, DEFAULT_RUNTIME_SETTINGS.metadata.posterSize),
      thumbnailSize: stringValue(merged.metadata.thumbnailSize, DEFAULT_RUNTIME_SETTINGS.metadata.thumbnailSize),
      posterLanguages: listValue(merged.metadata.posterLanguages, DEFAULT_RUNTIME_SETTINGS.metadata.posterLanguages),
      preloadOnStartup: boolValue(merged.metadata.preloadOnStartup, DEFAULT_RUNTIME_SETTINGS.metadata.preloadOnStartup),
      requestDelayMs: intValue(merged.metadata.requestDelayMs, DEFAULT_RUNTIME_SETTINGS.metadata.requestDelayMs, 0),
      customService: {
        baseUrl: stringValue(merged.metadata.customService && merged.metadata.customService.baseUrl, ""),
        apiKey: stringValue(merged.metadata.customService && merged.metadata.customService.apiKey, "")
      }
    },
    ytdlp: {
      enabled: boolValue(merged.ytdlp.enabled, DEFAULT_RUNTIME_SETTINGS.ytdlp.enabled),
      downloadPath: stringValue(merged.ytdlp.downloadPath, DEFAULT_RUNTIME_SETTINGS.ytdlp.downloadPath),
      libraryTitle: stringValue(merged.ytdlp.libraryTitle, DEFAULT_RUNTIME_SETTINGS.ytdlp.libraryTitle),
      allowPlaylists: boolValue(merged.ytdlp.allowPlaylists, DEFAULT_RUNTIME_SETTINGS.ytdlp.allowPlaylists),
      trackProgress: boolValue(merged.ytdlp.trackProgress, DEFAULT_RUNTIME_SETTINGS.ytdlp.trackProgress),
      subscriptionCheckIntervalSeconds: intValue(
        merged.ytdlp.subscriptionCheckIntervalSeconds,
        DEFAULT_RUNTIME_SETTINGS.ytdlp.subscriptionCheckIntervalSeconds,
        60 * 60
      ),
      subscriptions: ytdlpSubscriptionListValue(merged.ytdlp.subscriptions)
    },
    iptv: {
      enabled: boolValue(merged.iptv.enabled, DEFAULT_RUNTIME_SETTINGS.iptv.enabled),
      sourceType: merged.iptv.sourceType === "hdhomerun" ? "hdhomerun" : "m3u",
      playlistUrl: stringValue(merged.iptv.playlistUrl, ""),
      hdHomeRunUrl: stringValue(merged.iptv.hdHomeRunUrl, ""),
      guideUrl: stringValue(merged.iptv.guideUrl, ""),
      recordingLibraryKey: stringValue(merged.iptv.recordingLibraryKey, ""),
      channelMappings: stringMapValue(merged.iptv.channelMappings),
      deinterlaceMode: normalizeDeinterlaceMode(merged.iptv.deinterlaceMode, DEFAULT_RUNTIME_SETTINGS.iptv.deinterlaceMode),
      channelDeinterlaceModes: normalizeDeinterlaceModeMap(merged.iptv.channelDeinterlaceModes),
      refreshIntervalSeconds: intValue(merged.iptv.refreshIntervalSeconds, DEFAULT_RUNTIME_SETTINGS.iptv.refreshIntervalSeconds),
      bufferSeconds: intValue(merged.iptv.bufferSeconds, DEFAULT_RUNTIME_SETTINGS.iptv.bufferSeconds, 10),
      segmentSeconds: intValue(merged.iptv.segmentSeconds, DEFAULT_RUNTIME_SETTINGS.iptv.segmentSeconds, 2)
    },
    subtitles: {
      enabled: boolValue(merged.subtitles.enabled, DEFAULT_RUNTIME_SETTINGS.subtitles.enabled),
      provider: stringValue(merged.subtitles.provider, DEFAULT_RUNTIME_SETTINGS.subtitles.provider),
      subdlApiKey: stringValue(merged.subtitles.subdlApiKey, ""),
      userAgent: stringValue(merged.subtitles.userAgent, DEFAULT_RUNTIME_SETTINGS.subtitles.userAgent),
      defaultLanguage: stringValue(merged.subtitles.defaultLanguage, DEFAULT_RUNTIME_SETTINGS.subtitles.defaultLanguage),
      sync: {
        enabled: boolValue(merged.subtitles.sync.enabled, DEFAULT_RUNTIME_SETTINGS.subtitles.sync.enabled),
        maxOffsetSeconds: intValue(merged.subtitles.sync.maxOffsetSeconds, DEFAULT_RUNTIME_SETTINGS.subtitles.sync.maxOffsetSeconds),
        timeoutSeconds: intValue(merged.subtitles.sync.timeoutSeconds, DEFAULT_RUNTIME_SETTINGS.subtitles.sync.timeoutSeconds)
      }
    },
    playback: {
      onDeckTtlSeconds: intValue(merged.playback.onDeckTtlSeconds, DEFAULT_RUNTIME_SETTINGS.playback.onDeckTtlSeconds),
      watchedThresholdPercent: intValue(merged.playback.watchedThresholdPercent, DEFAULT_RUNTIME_SETTINGS.playback.watchedThresholdPercent, 1)
    },
    hls: {
      ttlSeconds: intValue(merged.hls.ttlSeconds, DEFAULT_RUNTIME_SETTINGS.hls.ttlSeconds),
      segmentSeconds: intValue(merged.hls.segmentSeconds, DEFAULT_RUNTIME_SETTINGS.hls.segmentSeconds),
      segmentWaitTimeoutSeconds: intValue(merged.hls.segmentWaitTimeoutSeconds, DEFAULT_RUNTIME_SETTINGS.hls.segmentWaitTimeoutSeconds),
      minimumFreeSpaceMiB: intValue(merged.hls.minimumFreeSpaceMiB, DEFAULT_RUNTIME_SETTINGS.hls.minimumFreeSpaceMiB, 0),
      forceTranscodeCompatibleVideo: boolValue(merged.hls.forceTranscodeCompatibleVideo, DEFAULT_RUNTIME_SETTINGS.hls.forceTranscodeCompatibleVideo)
    },
    fallbackStream: {
      enabled: boolValue(merged.fallbackStream.enabled, DEFAULT_RUNTIME_SETTINGS.fallbackStream.enabled),
      segmentSeconds: intValue(merged.fallbackStream.segmentSeconds, DEFAULT_RUNTIME_SETTINGS.fallbackStream.segmentSeconds)
    },
    ffmpeg: {
      enableGpu: boolValue(merged.ffmpeg.enableGpu, DEFAULT_RUNTIME_SETTINGS.ffmpeg.enableGpu)
    },
    streaming: {
      preferredAudioLanguage: stringValue(merged.streaming.preferredAudioLanguage, DEFAULT_RUNTIME_SETTINGS.streaming.preferredAudioLanguage)
    }
  };
}

function deepMerge(base, override) {
  const output = Array.isArray(base) ? [...base] : { ...base };
  Object.entries(override || {}).forEach(([key, value]) => {
    if (value && typeof value === "object" && !Array.isArray(value) && base && base[key] && typeof base[key] === "object" && !Array.isArray(base[key])) {
      output[key] = deepMerge(base[key], value);
    } else if (value !== undefined) {
      output[key] = value;
    }
  });
  return output;
}

function encryptionSecretValue(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  try {
    return Buffer.from(text, "base64url").length === 32 ? text : "";
  } catch (err) {
    return "";
  }
}

function ensureOpenMovieEncryptionSecret(value) {
  return encryptionSecretValue(value) || crypto.randomBytes(32).toString("base64url");
}

function normalizeLogLevel(value) {
  const level = String(value || "info").toLowerCase();
  return VALID_LOG_LEVELS.has(level) ? level : "info";
}

function boolValue(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}

function intValue(value, fallback, minimum = 1) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= minimum ? parsed : fallback;
}

function stringValue(value, fallback) {
  const text = String(value === undefined || value === null ? "" : value).trim();
  return text || fallback;
}

function listValue(value, fallback) {
  if (Array.isArray(value)) {
    const items = value.map((item) => String(item).trim()).filter(Boolean);
    return items.length > 0 ? items : [...fallback];
  }

  if (typeof value === "string") {
    const items = value.split(",").map((item) => item.trim()).filter(Boolean);
    return items.length > 0 ? items : [...fallback];
  }

  return [...fallback];
}

function stringMapValue(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(Object.entries(value)
    .map(([key, entry]) => [String(key).trim(), String(entry || "").trim()])
    .filter(([key, entry]) => key && entry));
}

function optimizerLibrarySettingsValue(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
    const settings = entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {};
    return [String(key), {
      enabled: Boolean(settings.enabled),
      downmixToStereo: Boolean(settings.downmixToStereo),
      preserveHdr: Boolean(settings.preserveHdr),
      preserveSubtitles: Boolean(settings.preserveSubtitles),
      allDay: Boolean(settings.allDay),
      additionalAudioLanguages: optimizerLanguageListValue(settings.additionalAudioLanguages),
      startTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(settings.startTime || "")) ? String(settings.startTime) : "01:00",
      endTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(settings.endTime || "")) ? String(settings.endTime) : "06:00",
      lastCheckedMs: nonNegativeNumber(settings.lastCheckedMs, 0)
    }];
  }));
}

function optimizerFailureListValue(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((entry) => {
      const failure = entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {};
      const filePath = stringValue(failure.filePath, "");
      const message = stringValue(failure.message, "");
      if (!filePath || !message) {
        return null;
      }
      return {
        id: stringValue(failure.id, `${Date.now()}-${Math.random().toString(16).slice(2)}`),
        at: validIsoDate(failure.at) || new Date().toISOString(),
        libraryKey: stringValue(failure.libraryKey, ""),
        libraryTitle: stringValue(failure.libraryTitle, failure.libraryKey || ""),
        title: stringValue(failure.title, path.basename(filePath)),
        filePath,
        message
      };
    })
    .filter(Boolean)
    .slice(0, 200);
}

function optimizerLanguageListValue(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set();
  return value
    .map((language) => String(language || "").trim())
    .filter((language) => {
      const key = language.toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 20);
}

function optimizerRetryListValue(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  const seen = new Set();
  return value
    .map((entry) => {
      const retry = entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {};
      const libraryKey = stringValue(retry.libraryKey, "");
      const filePath = stringValue(retry.filePath, "");
      if (!libraryKey || !filePath) {
        return null;
      }
      const key = `${libraryKey}\0${filePath}`;
      if (seen.has(key)) {
        return null;
      }
      seen.add(key);
      return {
        libraryKey,
        filePath,
        queuedAt: validIsoDate(retry.queuedAt) || new Date().toISOString()
      };
    })
    .filter(Boolean)
    .slice(0, 200);
}

function ytdlpSubscriptionListValue(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  const seen = new Set();
  return value.map((entry) => {
    const subscription = entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {};
    const id = stringValue(subscription.id, "");
    const url = stringValue(subscription.url, "");
    const channelId = stringValue(subscription.channelId, "");
    if (!id || !isYoutubeUrl(url) || !channelId || seen.has(channelId)) {
      return null;
    }
    seen.add(channelId);
    return {
      id,
      url,
      channelId,
      title: stringValue(subscription.title, channelId),
      folderName: stringValue(subscription.folderName, channelId),
      createdAt: validIsoDate(subscription.createdAt) || new Date().toISOString(),
      lastAttemptAt: validIsoDate(subscription.lastAttemptAt),
      lastCheckedAt: validIsoDate(subscription.lastCheckedAt),
      lastDownloadedAt: validIsoDate(subscription.lastDownloadedAt),
      lastError: stringValue(subscription.lastError, "") || null,
      backfillComplete: boolValue(subscription.backfillComplete, true)
    };
  }).filter(Boolean);
}

function validIsoDate(value) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function nonNegativeNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function dayListValue(value, fallback) {
  if (!Array.isArray(value)) return [...fallback];
  const days = [...new Set(value.map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))];
  return days.length > 0 ? days : [...fallback];
}

function parseJson(value, fallback) {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch (err) {
    return fallback;
  }
}

module.exports = {
  AppSettingsService,
  applyRuntimeSettings,
  normalizeRuntimeSettings,
  runtimeSettingsFromConfig
};
