const express = require("express");
const packageJson = require("../../package.json");

module.exports = function createDocsRoutes() {
  const router = express.Router();
  const spec = openApiSpec();

  router.get("/", (req, res) => {
    res.type("html").send(swaggerHtml());
  });

  router.get("/openapi.json", (req, res) => {
    res.json(spec);
  });

  return router;
};

function openApiSpec() {
  return {
    openapi: "3.0.3",
    info: {
      title: "Media Baker API",
      version: packageJson.version,
      description: "API for indexing media libraries, managing users/libraries, fetching metadata, tracking playback, and serving HLS streams."
    },
    tags: [
      { name: "App" },
      { name: "Auth" },
      { name: "Admin" },
      { name: "Catalog" },
      { name: "Streams" },
      { name: "Libraries" },
      { name: "OpenMovie" },
      { name: "Playback Progress" },
      { name: "Watch Together" },
      { name: "YT-DLP" },
      { name: "Streams" },
      { name: "Health" }
    ],
    components: {
      securitySchemes: {
        SessionToken: {
          type: "apiKey",
          in: "header",
          name: "X-Session-Token"
        },
        BearerAuth: {
          type: "http",
          scheme: "bearer"
        },
        ApiKey: {
          type: "apiKey",
          in: "header",
          name: "X-API-Key"
        },
        ApiKeyQuery: {
          type: "apiKey",
          in: "query",
          name: "apiKey"
        },
        LibraryViewToken: {
          type: "apiKey",
          in: "header",
          name: "X-Library-View-Token"
        },
        LibraryViewTokenQuery: {
          type: "apiKey",
          in: "query",
          name: "viewToken"
        },
        PlaybackToken: {
          type: "apiKey",
          in: "query",
          name: "playbackToken"
        }
      },
      schemas: {
        Error: objectSchema({ error: { type: "string" } }),
        LibraryInput: objectSchema({
          title: { type: "string", example: "Weeb TV" },
          type: { type: "string", enum: ["tv", "movies", "music", "images", "tv-3d", "movies-3d"] },
          path: { type: "string", example: "/media/anime/shows" },
          trackProgress: { type: "boolean", default: true }
        }),
        SettingsRequest: objectSchema({
          settings: { type: "object", additionalProperties: true }
        }),
        WatchTogetherRoom: objectSchema({
          id: { type: "string" },
          mediaType: { type: "string" },
          mediaId: { type: "string" },
          mediaTitle: { type: "string" },
          libraryTitle: { type: "string" },
          durationSeconds: { type: "number", minimum: 0 },
          hostName: { type: "string" },
          everyoneCanControl: { type: "boolean" },
          createdAt: { type: "string", format: "date-time" },
          expiresAt: { type: "string", format: "date-time" }
        }, ["id", "mediaType", "mediaId", "mediaTitle", "hostName", "everyoneCanControl"]),
        WatchTogetherParticipant: objectSchema({
          id: { type: "string" },
          name: { type: "string" },
          isHost: { type: "boolean" },
          connected: { type: "boolean" },
          ready: { type: "boolean" },
          blocksPlayback: { type: "boolean" },
          loggedIn: { type: "boolean" }
        }, ["id", "name", "isHost", "connected", "ready", "loggedIn"]),
        OpenMoviePosterAtlas: objectSchema({
          url: { type: "string" },
          slot: { type: "integer", minimum: 0, maximum: 11 },
          page: { type: "integer", minimum: 0 },
          layout: { type: "integer", minimum: 1, example: 1 }
        }, ["url", "slot", "page", "layout"]),
        OpenMovieMovie: objectSchema({
          library: { type: "string" },
          libraryTitle: { type: "string" },
          title: { type: "string" },
          originalTitle: { type: "string" },
          year: { type: "integer", nullable: true },
          overview: { type: "string" },
          aliases: { type: "array", items: { type: "string" } },
          provider: { type: "string", nullable: true },
          providerId: { type: "string", nullable: true },
          posterUrl: { type: "string" },
          posterAtlas: { $ref: "#/components/schemas/OpenMoviePosterAtlas" },
          playbackUrl: { type: "string" },
          playbackVariants: { type: "array", items: { $ref: "#/components/schemas/OpenMoviePlaybackVariant" } }
        }, ["posterAtlas"]),
        OpenMovieEpisode: objectSchema({
          season: { type: "integer", nullable: true },
          episode: { type: "integer", nullable: true },
          title: { type: "string" },
          overview: { type: "string" },
          provider: { type: "string", nullable: true },
          providerId: { type: "string", nullable: true },
          posterUrl: { type: "string" },
          posterAtlas: { $ref: "#/components/schemas/OpenMoviePosterAtlas" },
          playbackUrl: { type: "string" },
          playbackVariants: { type: "array", items: { $ref: "#/components/schemas/OpenMoviePlaybackVariant" } }
        }, ["posterAtlas"]),
        OpenMovieSeason: objectSchema({
          season: { type: "integer", nullable: true },
          title: { type: "string" },
          overview: { type: "string" },
          airDate: { type: "string", nullable: true },
          year: { type: "integer", nullable: true },
          episodeCount: { type: "integer" },
          providerId: { type: "string", nullable: true },
          posterUrl: { type: "string", nullable: true },
          posterAtlas: { $ref: "#/components/schemas/OpenMoviePosterAtlas" },
          episodes: { type: "array", items: { $ref: "#/components/schemas/OpenMovieEpisode" } }
        }, ["posterAtlas"]),
        OpenMoviePlaybackVariant: objectSchema({
          audio: objectSchema({
            language: { type: "string" },
            label: { type: "string" },
            channels: { type: "integer", nullable: true },
            channelLayout: { type: "string", nullable: true }
          }),
          subtitle: {
            nullable: true,
            allOf: [objectSchema({
              language: { type: "string" },
              label: { type: "string" },
              source: { type: "string", enum: ["embedded", "sidecar", "fetched"] },
              forced: { type: "boolean" }
            })]
          },
          default: { type: "boolean" },
          playbackUrl: { type: "string" }
        }),
        OpenMovieProgress: objectSchema({
          status: { type: "string", enum: ["in_progress", "next"] },
          positionSeconds: { type: "number", minimum: 0 },
          durationSeconds: { type: "number", minimum: 0 },
          percent: { type: "number", minimum: 0, maximum: 100 },
          resumeSeconds: { type: "integer", minimum: 0 },
          updatedAt: { type: "string", format: "date-time", nullable: true },
          watchedAt: { type: "string", format: "date-time", nullable: true }
        }, ["status", "positionSeconds", "durationSeconds", "percent", "resumeSeconds", "updatedAt", "watchedAt"]),
        OpenMovieOnDeckItem: objectSchema({
          library: { type: "string", example: "anime-movies" },
          title: { type: "string" },
          showTitle: { type: "string", nullable: true, description: "Present for TV episodes." },
          year: { type: "integer", nullable: true },
          season: { type: "integer", nullable: true, description: "Present for TV episodes." },
          episode: { type: "integer", nullable: true, description: "Present for TV episodes." },
          overview: { type: "string" },
          playbackUrl: { type: "string" },
          playbackVariants: { type: "array", items: { $ref: "#/components/schemas/OpenMoviePlaybackVariant" } },
          posterAtlas: { $ref: "#/components/schemas/OpenMoviePosterAtlas" },
          progress: { $ref: "#/components/schemas/OpenMovieProgress" },
          onDeckReason: { type: "string", enum: ["resume", "next"] }
        }, ["library", "title", "year", "overview", "playbackUrl", "playbackVariants", "posterAtlas", "progress", "onDeckReason"]),
        OpenMovieOnDeckPage: objectSchema({
          page: { type: "integer", minimum: 1 },
          pageSize: { type: "integer", enum: [12] },
          pageCount: { type: "integer", minimum: 0 },
          totalItems: { type: "integer", minimum: 0 },
          posterAtlasUrl: { type: "string", description: "Dynamic 4x3 atlas for this page. The response is never cacheable." },
          nextPageUrl: { type: "string" },
          nextPosterAtlasUrl: { type: "string" },
          items: { type: "array", maxItems: 12, items: { $ref: "#/components/schemas/OpenMovieOnDeckItem" } }
        }, ["page", "pageSize", "pageCount", "totalItems", "posterAtlasUrl", "nextPageUrl", "nextPosterAtlasUrl", "items"]),
        OpenMovieBootstrap: objectSchema({
          moviesUrl: { type: "string" },
          tvUrl: { type: "string" },
          onDeckUrl: { type: "string" },
          futureUrlsUrl: {
            type: "string",
            description: "Encrypted continuation URL whose starting movie, episode, variant, and On Deck page positions are fixed when authentication succeeds. Add an optional count query parameter; it defaults to 1000."
          }
        }, ["moviesUrl", "tvUrl", "onDeckUrl", "futureUrlsUrl"]),
        OpenMovieFutureUrlSequence: objectSchema({
          startId: { type: "integer", minimum: 1 },
          endId: { type: "integer", minimum: 1 },
          urls: {
            type: "array",
            description: "Ordered by incremental ID. The ID for an entry is startId plus its zero-based array index.",
            items: { type: "object", additionalProperties: { type: "string" } }
          }
        }, ["startId", "endId", "urls"]),
        OpenMovieFuturePageSequence: objectSchema({
          startPage: { type: "integer", minimum: 1 },
          endPage: { type: "integer", minimum: 1 },
          urls: {
            type: "array",
            description: "Ordered by one-based On Deck page number.",
            items: { type: "object", additionalProperties: { type: "string" } }
          }
        }, ["startPage", "endPage", "urls"]),
        OpenMovieFutureUrls: objectSchema({
          nextUrl: {
            type: "string",
            description: "Encrypted continuation URL for the sequences immediately following this response."
          },
          count: { type: "integer", minimum: 1, maximum: 5000 },
          movies: { $ref: "#/components/schemas/OpenMovieFutureUrlSequence" },
          episodes: { $ref: "#/components/schemas/OpenMovieFutureUrlSequence" },
          variants: { $ref: "#/components/schemas/OpenMovieFutureUrlSequence" },
          onDeckPages: { $ref: "#/components/schemas/OpenMovieFuturePageSequence" }
        }, ["nextUrl", "count", "movies", "episodes", "variants", "onDeckPages"]),
        OpenMovieShow: objectSchema({
          library: { type: "string" },
          libraryTitle: { type: "string" },
          title: { type: "string" },
          originalTitle: { type: "string" },
          year: { type: "integer", nullable: true },
          overview: { type: "string" },
          aliases: { type: "array", items: { type: "string" } },
          provider: { type: "string", nullable: true },
          providerId: { type: "string", nullable: true },
          posterUrl: { type: "string", nullable: true },
          posterAtlas: { $ref: "#/components/schemas/OpenMoviePosterAtlas" },
          episodeCount: { type: "integer" },
          seasons: { type: "array", items: { $ref: "#/components/schemas/OpenMovieSeason" } }
        }, ["posterAtlas"])
      }
    },
    security: standardSecurity(),
    paths: {
      "/api/app/version": {
        get: operation("App", "Get the running application version", "Returns the release version and content-derived web revision used by clients to detect completed server updates.", false)
      },
      "/api/auth/status": {
        get: operation("Auth", "Get web bootstrap status", "Returns first-run state and, when a session token is supplied, the current account needed to bootstrap the web client.", false)
      },
      "/api/auth/setup": {
        post: operation("Auth", "Create first admin account", "Only works when no accounts exist.", false, {
          requestBody: jsonBody(objectSchema({
            username: { type: "string" },
            password: { type: "string", format: "password" }
          }))
        })
      },
      "/api/auth/login": {
        post: operation("Auth", "Login", "Returns a session token for username/password credentials.", false, {
          requestBody: jsonBody(objectSchema({
            username: { type: "string" },
            password: { type: "string", format: "password" }
          }))
        })
      },
      "/api/auth/me": {
        get: operation("Auth", "Current account", "Returns the authenticated account."),
        put: operation("Auth", "Update current account", "Changes only the authenticated account's username or password and requires the current password.", true, {
          requestBody: jsonBody(objectSchema({
            username: { type: "string" },
            currentPassword: { type: "string", format: "password" },
            password: { type: "string", format: "password" }
          }))
        })
      },
      "/api/auth/me/preferences": {
        put: operation("Auth", "Update account preferences", "Saves the authenticated user's playback preferences and interface theme colour.", true, {
          requestBody: jsonBody(objectSchema({
            preferences: { type: "object", additionalProperties: true }
          }))
        })
      },
      "/api/health": {
        get: operation("Health", "Health check", "Returns index counts, scan state, and FFmpeg availability.")
      },
      "/api/admin/accounts": {
        get: operation("Admin", "List accounts", "Requires user-management permission."),
        post: operation("Admin", "Create account", "Requires user-management permission.", true, {
          requestBody: jsonBody(objectSchema({
            username: { type: "string" },
            password: { type: "string", format: "password" },
            permissions: { type: "object", additionalProperties: true },
            libraryKeys: { type: "array", items: { type: "string" } }
          }))
        })
      },
      "/api/admin/accounts/{id}": {
        put: operation("Admin", "Update account", "Edits username, password, permissions, or library access.", true, {
          parameters: [pathParam("id")],
          requestBody: jsonBody(objectSchema({
            username: { type: "string" },
            password: { type: "string", format: "password" },
            permissions: { type: "object", additionalProperties: true },
            libraryKeys: { type: "array", items: { type: "string" } }
          }))
        }),
        delete: operation("Admin", "Delete account", "Deletes the account, its playback history, sessions, and revokes its API keys. Requires user-management permission.", true, {
          parameters: [pathParam("id")]
        })
      },
      "/api/admin/playback-sync/accounts": {
        get: operation("Admin", "List playback-sync accounts", "Returns Media Baker account IDs and usernames for an external playback synchroniser. Administrator accounts only.")
      },
      "/api/admin/playback-sync/catalog": {
        get: operation("Admin", "List playback-sync catalogue", "Returns a paginated matching catalogue of progress-enabled movie and TV libraries. Administrator accounts only.", true, {
          parameters: [
            { name: "offset", in: "query", required: false, schema: { type: "integer", minimum: 0, default: 0 } },
            { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 1000, default: 500 } }
          ]
        })
      },
      "/api/admin/playback-sync/import": {
        post: operation("Admin", "Import playback progress", "Upserts up to 500 matched playback records without deleting history or downgrading watched items. Administrator accounts only.", true, {
          requestBody: jsonBody(objectSchema({
            userId: { type: "string" },
            records: {
              type: "array",
              minItems: 1,
              maxItems: 500,
              items: objectSchema({
                mediaType: { type: "string" },
                mediaId: { type: "string" },
                status: { type: "string", enum: ["in_progress", "watched"] },
                positionSeconds: { type: "number", minimum: 0 },
                durationSeconds: { type: "number", exclusiveMinimum: 0 },
                updatedAt: { type: "string", format: "date-time" },
                watchedAt: { type: "string", format: "date-time", nullable: true }
              })
            }
          }))
        })
      },
      "/api/admin/api-keys": {
        get: operation("Admin", "List API keys", "Requires API-key-management permission."),
        post: operation("Admin", "Create API key", "Returns the raw API key once.", true, {
          requestBody: jsonBody(objectSchema({
            userId: { type: "string" },
            name: { type: "string", example: "Automation" }
          }))
        })
      },
      "/api/admin/api-keys/{id}": {
        delete: operation("Admin", "Revoke API key", "Requires API-key-management permission.", true, {
          parameters: [pathParam("id")]
        })
      },
      "/api/admin/library-views": {
        get: operation("Admin", "List library view URLs", "Lists scoped, read-only library view URLs and their expiry state."),
        post: operation("Admin", "Create library view URL", "Creates a revocable, accountless URL that can browse selected libraries without playback access.", true, {
          requestBody: jsonBody(objectSchema({
            name: { type: "string", example: "Family library" },
            libraryKeys: { type: "array", minItems: 1, items: { type: "string" } },
            expiresAt: { type: "string", format: "date-time", nullable: true }
          }, ["name", "libraryKeys"]))
        })
      },
      "/api/admin/library-views/{id}": {
        delete: operation("Admin", "Revoke library view URL", "Immediately revokes a library view URL.", true, {
          parameters: [pathParam("id")]
        })
      },
      "/api/admin/settings": {
        get: operation("Admin", "Get runtime settings", "Requires settings-management permission."),
        put: operation("Admin", "Update runtime settings", "Applies supported settings without restarting.", true, {
          requestBody: jsonBody({ $ref: "#/components/schemas/SettingsRequest" })
        })
      },
      "/api/admin/ytdlp": {
        get: operation("Admin", "Get YT-DLP administration status", "Returns the installed version, update state, and whether YouTube cookies are configured. Cookie contents are never returned.")
      },
      "/api/admin/ytdlp/update": {
        post: operation("Admin", "Force YT-DLP update", "Runs YT-DLP's self-update immediately. Requires settings-management permission.")
      },
      "/api/admin/ytdlp/cookies": {
        put: operation("Admin", "Install YouTube cookies", "Validates a Netscape cookies.txt payload and stores only YouTube cookie records.", true, {
          requestBody: jsonBody(objectSchema({ contents: { type: "string" } }))
        }),
        delete: operation("Admin", "Remove YouTube cookies", "Deletes the stored YouTube cookie file. Requires settings-management permission.")
      },
      "/api/admin/ytdlp/subscriptions": {
        post: operation("Admin", "Subscribe to a YouTube channel", "Downloads the channel's existing videos, then downloads future uploads on the configured schedule. Requires settings-management permission.", true, {
          requestBody: jsonBody(objectSchema({
            url: { type: "string", example: "https://www.youtube.com/@example" }
          }))
        })
      },
      "/api/admin/ytdlp/subscriptions/{id}": {
        delete: operation("Admin", "Remove a YouTube channel subscription", "Stops checking the channel and leaves its downloaded media in the library. Requires settings-management permission.", true, {
          parameters: [pathParam("id")]
        })
      },
      "/api/admin/skip-detection": {
        get: operation("Admin", "Skip detection status", "Returns checkpoint progress, the current episode and phase, ETA, marker counts, and failures. Requires settings-management permission.")
      },
      "/api/admin/skip-detection/markers": {
        get: operation("Admin", "Review detected skip markers", "Lists recent intro and credits markers with confidence, source, episode details, and preview data. Requires settings-management permission.")
      },
      "/api/admin/skip-detection/retry-failures": {
        post: operation("Admin", "Retry skip detection failures", "Clears recorded failures and queues their seasons for another attempt. Requires settings-management permission.")
      },
      "/api/admin/skip-detection/reanalyse": {
        post: operation("Admin", "Reanalyse skip markers", "Queues all markers or one season for reanalysis. Cached fingerprints are retained unless includeFingerprints is true.", true, {
          requestBody: jsonBody(objectSchema({
            mediaType: { type: "string", nullable: true },
            groupId: { type: "string", nullable: true },
            includeFingerprints: { type: "boolean", default: false }
          }))
        })
      },
      "/api/admin/updates/status": {
        get: operation("Admin", "Update status", "Checks the cached GitHub release status. Admin accounts only.")
      },
      "/api/admin/updates/check": {
        post: operation("Admin", "Check for updates", "Forces a fresh GitHub release check. Admin accounts only.")
      },
      "/api/admin/updates/install": {
        post: operation("Admin", "Install update", "Stages the latest newer release, replaces standalone application files, and restarts Media Baker. Admin accounts only.")
      },
      "/api/admin/settings/iptv/refresh": {
        post: operation("Admin", "Reload IPTV sources", "Immediately reloads the saved M3U or HDHomeRun lineup and optional EPG.")
      },
      "/api/admin/settings/iptv/channel-matches": {
        get: operation("Admin", "List IPTV channel matches", "Lists live channels, automatic matches, manual overrides, and EPG channel candidates.")
      },
      "/api/admin/settings/iptv/channel-matches/{channelId}": {
        put: operation("Admin", "Update IPTV channel", "Sets the EPG match and per-channel deinterlace override. Use null and default to restore global behavior.", true, {
          parameters: [pathParam("channelId")],
          requestBody: jsonBody(objectSchema({
            guideChannelId: { type: "string", nullable: true },
            deinterlaceMode: { type: "string", enum: ["default", "off", "auto", "force", "smooth"] }
          }))
        })
      },
      "/api/admin/hardware": {
        get: operation("Admin", "Hardware usage", "Returns CPU, memory, GPU, and network samples.")
      },
      "/api/admin/tasks": {
        get: operation("Admin", "Task overview", "Returns current and recent background work across indexing, metadata, keyframes, streaming, optimisation, downloads, live TV, backups, skip detection, and updates. Requires task-view permission.")
      },
      "/api/admin/tasks/{taskId}/queue": {
        get: operation("Admin", "Task queue", "Returns one page from a task's pending work queue. Requires task-view permission.", true, {
          parameters: [
            pathParam("taskId"),
            queryParam("offset", "integer"),
            queryParam("limit", "integer")
          ]
        })
      },
      "/api/admin/logs": {
        get: operation("Admin", "Recent logs", "Returns recent in-memory app log entries.", true, {
          parameters: [queryParam("limit", "integer")]
        })
      },
      "/api/admin/currently-playing": {
        get: operation("Admin", "Currently playing", "Lists users with recent HLS segment activity.")
      },
      "/api/admin/watch-together": {
        get: operation("Admin", "Active Watch Together rooms", "Lists active rooms and their connected participants. Requires user-history view permission.")
      },
      "/api/admin/watch-together/{roomId}": {
        delete: operation("Admin", "Close Watch Together room", "Closes an active room for every participant. Requires a full admin account.", true, {
          parameters: [pathParam("roomId")]
        })
      },
      "/api/admin/stream-queues": {
        get: operation("Admin", "Active streams", "Lists continuous external streams from every account. Requires a full admin account.")
      },
      "/api/admin/stream-queues/{queueId}": {
        delete: operation("Admin", "Stop stream", "Stops an active continuous stream and revokes its playback URL. Requires a full admin account.", true, {
          parameters: [pathParam("queueId")]
        })
      },
      "/api/admin/history": {
        get: operation("Admin", "User watch history timeline", "Lists watched and in-progress activity with server-side user, timespan, and pagination filters.", true, {
          parameters: [
            queryParam("userId"),
            queryParam("timespan", "string", ["24h", "7d", "all", "custom"]),
            queryParam("from"),
            queryParam("to"),
            queryParam("limit", "integer"),
            queryParam("offset", "integer")
          ]
        })
      },
      "/api/admin/duplicates": {
        get: operation("Admin", "Duplicate files", "Lists likely duplicates from matched metadata.", true, {
          parameters: [queryParam("limit", "integer")]
        })
      },
      "/api/admin/backups": {
        get: operation("Admin", "List backups", "Returns backup settings, job status, and available snapshots. Requires backup-management permission."),
        post: operation("Admin", "Create backup", "Starts a database backup in the background. Requires backup-management permission.")
      },
      "/api/admin/backups/settings": {
        put: operation("Admin", "Update backup schedule", "Sets the destination, local run time, weekdays, and retention count.", true, {
          requestBody: jsonBody(objectSchema({
            enabled: { type: "boolean" },
            directory: { type: "string" },
            time: { type: "string", example: "03:00" },
            days: { type: "array", items: { type: "integer", minimum: 0, maximum: 6 } },
            retentionCount: { type: "integer", minimum: 1 }
          }))
        })
      },
      "/api/admin/backups/{filename}/restore": {
        post: operation("Admin", "Restore backup", "Fully replaces the configured database and restarts Media Baker.", true, {
          parameters: [pathParam("filename")],
          requestBody: jsonBody(objectSchema({ confirm: { type: "boolean", enum: [true] } }))
        })
      },
      "/api/admin/backup-folders": {
        get: operation("Admin", "Browse backup folders", "Lists child folders for the backup destination picker.", true, {
          parameters: [queryParam("path")]
        })
      },
      "/api/admin/folders": {
        get: operation("Admin", "Browse folders", "Lists child folders for the library picker.", true, {
          parameters: [queryParam("path")]
        })
      },
      "/api/admin/reindex": {
        post: operation("Admin", "Re-index all libraries", "Starts a background rebuild.")
      },
      "/api/catalog/home": {
        get: operation("Catalog", "Home rows", "Returns paged recent or stable-random media rows.", true, {
          parameters: [
            queryParam("mode", "string", ["recent", "random"]),
            queryParam("library"),
            queryParam("offset", "integer"),
            queryParam("limit", "integer"),
            queryParam("seed")
          ]
        })
      },
      "/api/catalog/libraries": {
        get: operation("Catalog", "Library navigation", "Lists the libraries available to the authenticated account.", true)
      },
      "/api/catalog/search": {
        get: operation("Catalog", "Search catalog", "Searches metadata names and episode numbers.", true, {
          parameters: [queryParam("q")]
        })
      },
      "/api/catalog/libraries/{libraryKey}/items": {
        get: operation("Catalog", "Lazy-load library items", "Lists shows, artists, images, or movies for one library.", true, {
          parameters: [
            pathParam("libraryKey"),
            queryParam("offset", "integer"),
            queryParam("limit", "integer"),
            queryParam("sort", "string", ["alpha", "recent"]),
            queryParam("metadata", "string", ["all", "unmatched"])
          ]
        })
      },
      "/api/catalog/{mediaType}/{id}/options": {
        get: operation("Catalog", "Fresh web playback options", "Probes a file, returns audio/subtitle/quality choices, detected TV skip markers, and a web-player token, and establishes the HTTP-only web-stream authentication cookie for session or share access.", true, {
          parameters: [pathParam("mediaType"), pathParam("id")]
        })
      },
      "/api/catalog/{mediaType}/{id}/copy-token": {
        post: operation("Catalog", "Create copied-link token", "Creates a fresh copy-scoped playback token. Requires the Copy playback URLs account permission.", true, {
          parameters: [pathParam("mediaType"), pathParam("id")]
        })
      },
      "/api/catalog/{mediaType}/{id}/image": {
        get: operation("Catalog", "Serve original image", "Serves an authenticated image directly in its original format and resolution.", true, {
          parameters: [pathParam("mediaType"), pathParam("id")]
        })
      },
      "/api/catalog/{mediaType}/{id}/metadata": {
        get: operation("Catalog", "Get metadata", "Returns cached metadata and fetches on demand when enabled.", true, {
          parameters: [pathParam("mediaType"), pathParam("id")]
        })
      },
      "/api/catalog/{mediaType}/{id}/metadata/refresh": {
        post: operation("Catalog", "Refresh metadata match", "Re-runs provider matching for one item.", true, {
          parameters: [pathParam("mediaType"), pathParam("id")]
        })
      },
      "/api/catalog/{mediaType}/{id}/metadata/search": {
        get: operation("Catalog", "Search metadata candidates", "Returns TMDb or Deezer candidates for manual matching.", true, {
          parameters: [pathParam("mediaType"), pathParam("id"), queryParam("title"), queryParam("year", "integer")]
        })
      },
      "/api/catalog/{mediaType}/{id}/metadata/match": {
        post: operation("Catalog", "Apply metadata provider ID", "Manually matches one item or show.", true, {
          parameters: [pathParam("mediaType"), pathParam("id")],
          requestBody: jsonBody(objectSchema({ providerId: { type: "string" } }))
        })
      },
      "/api/catalog/{mediaType}/{id}/metadata/poster": {
        post: operation("Catalog", "Attach poster", "Caches a poster for a movie, episode, track, or TV series from an image URL or local file path.", true, {
          parameters: [pathParam("mediaType"), pathParam("id")],
          requestBody: jsonBody(objectSchema({ posterUrl: { type: "string" }, posterFilePath: { type: "string" } }))
        })
      },
      "/api/catalog/{mediaType}/{id}/metadata/thumbnail": {
        get: operation("Catalog", "Episode thumbnail", "Serves a cached or generated thumbnail.", true, {
          parameters: [pathParam("mediaType"), pathParam("id")]
        })
      },
      "/api/catalog/{mediaType}/{id}/metadata/season-poster": {
        get: operation("Catalog", "Season poster", "Fetches and caches the matched TMDb season artwork, falling back to the show poster.", true, {
          parameters: [pathParam("mediaType"), pathParam("id")]
        })
      },
      "/api/catalog/{mediaType}/shows/{showId}/metadata/season-posters/refresh": {
        post: operation("Catalog", "Refresh season artwork", "Invalidates and refetches season posters for one TV show without refreshing the rest of the library metadata.", true, {
          parameters: [pathParam("mediaType"), pathParam("showId")]
        })
      },
      "/api/catalog/metadata/poster/{filename}": {
        get: operation("Catalog", "Cached poster file", "Serves a cached poster image.", true, {
          parameters: [pathParam("filename")]
        })
      },
      "/api/catalog/metadata/posters/unavailable": {
        get: operation("Catalog", "Unavailable posters", "Lists records where poster lookup failed.", true, {
          parameters: [queryParam("limit", "integer")]
        })
      },
      "/api/catalog/metadata/recheck-missing": {
        get: operation("Catalog", "Missing metadata recheck status", "Returns background recheck state."),
        post: operation("Catalog", "Start missing metadata recheck", "Starts a background recheck.", true, {
          requestBody: jsonBody(objectSchema({ limit: { type: "integer" } }))
        })
      },
      "/api/catalog/{mediaType}/{id}/subtitles/search": {
        get: operation("Catalog", "Search subtitles", "Searches SubDL for possible subtitle matches.", true, {
          parameters: [pathParam("mediaType"), pathParam("id"), queryParam("language"), queryParam("title")]
        })
      },
      "/api/catalog/{mediaType}/{id}/subtitles/select": {
        post: operation("Catalog", "Download selected subtitle", "Downloads and optionally syncs one subtitle candidate.", true, {
          parameters: [pathParam("mediaType"), pathParam("id")],
          requestBody: jsonBody(objectSchema({ candidateId: { type: "string" } }))
        })
      },
      "/api/catalog/{mediaType}/{id}/pregenerate": {
        post: operation("Catalog", "Pre-generate HLS", "Starts HLS generation for a selected file.", true, {
          parameters: [pathParam("mediaType"), pathParam("id")]
        })
      },
      "/api/progress/on-deck": {
        get: operation("Playback Progress", "On Deck", "Returns in-progress items and next episodes.")
      },
      "/api/progress/history": {
        get: operation("Playback Progress", "Watch history", "Returns watched and in-progress items for the current user.")
      },
      "/api/progress/{mediaType}/{id}": {
        get: operation("Playback Progress", "Item progress", "Returns progress for one item.", true, {
          parameters: [pathParam("mediaType"), pathParam("id")]
        })
      },
      "/api/progress/{mediaType}/{id}/position": {
        post: operation("Playback Progress", "Report web playback position", "Records the web player's current position and duration.", true, {
          parameters: [pathParam("mediaType"), pathParam("id")],
          requestBody: jsonBody(objectSchema({
            positionSeconds: { type: "number", minimum: 0 },
            durationSeconds: { type: "number", minimum: 0 }
          }))
        })
      },
      "/api/progress/{mediaType}/{id}/watched": {
        post: operation("Playback Progress", "Mark watched", "Marks one item watched.", true, {
          parameters: [pathParam("mediaType"), pathParam("id")]
        })
      },
      "/api/progress/{mediaType}/shows/{showId}/seasons/{seasonNumber}/watched": {
        post: operation("Playback Progress", "Mark season watched", "Marks every episode in one season watched for the current user.", true, {
          parameters: [pathParam("mediaType"), pathParam("showId"), pathParam("seasonNumber")]
        })
      },
      "/api/progress/{mediaType}/shows/{showId}/seasons/{seasonNumber}/unwatched": {
        post: operation("Playback Progress", "Mark season unwatched", "Clears watched progress for every episode in one season for the current user.", true, {
          parameters: [pathParam("mediaType"), pathParam("showId"), pathParam("seasonNumber")]
        })
      },
      "/api/progress/{mediaType}/{id}/remove": {
        post: operation("Playback Progress", "Remove from On Deck", "Hides one item from On Deck.", true, {
          parameters: [pathParam("mediaType"), pathParam("id")]
        })
      },
      "/api/progress/{mediaType}/shows/{showId}/remove": {
        post: operation("Playback Progress", "Remove show from On Deck", "Hides a TV show from On Deck for the current user until new playback activity occurs.", true, {
          parameters: [pathParam("mediaType"), pathParam("showId")]
        })
      },
      "/api/ytdlp": {
        get: operation("YT-DLP", "YT-DLP status", "Returns YT-DLP availability, download path, update state, and recent downloads.")
      },
      "/api/ytdlp/downloads": {
        get: operation("YT-DLP", "List downloads", "Returns active and recent YT-DLP download progress records."),
        post: operation("YT-DLP", "Start download, channel subscription, or recording", "Starts a URL download into the managed YT-DLP library. YouTube channels can be downloaded once or downloaded in full and subscribed for future uploads. Live recordings are normalised to a continuous 48 kHz AAC timeline before indexing.", true, {
          requestBody: jsonBody(objectSchema({
            url: { type: "string", example: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
            mode: { type: "string", enum: ["download", "channel-download", "channel-subscribe", "record"] }
          }))
        })
      },
      "/api/ytdlp/inspect": {
        post: operation("YT-DLP", "Inspect URL", "Returns the title, extractor, channel classification, and current live status without downloading the media.", true, {
          requestBody: jsonBody(objectSchema({
            url: { type: "string" }
          }))
        })
      },
      "/api/ytdlp/relays": {
        post: operation("YT-DLP", "Start live relay", "Starts or reuses a rolling HLS relay for a currently live URL.", true, {
          requestBody: jsonBody(objectSchema({
            url: { type: "string" }
          }))
        })
      },
      "/api/ytdlp/relays/{id}/master.m3u8": {
        get: operation("YT-DLP", "Live relay playlist", "Returns an authenticated rolling HLS playlist. The relay stops after one minute without playlist or segment requests.", true, {
          parameters: [pathParam("id")]
        })
      },
      "/api/ytdlp/relays/{id}/copy-token": {
        post: operation("YT-DLP", "Create live relay URL", "Creates a unique copy-scoped URL for third-party playback without exposing the account session.", true, {
          parameters: [pathParam("id")]
        })
      },
      "/api/relay-streams/{id}/master.m3u8": {
        get: operation("YT-DLP", "Copied live relay playlist", "Serves a live relay using its copy-scoped playback token.", true, {
          security: [{ PlaybackToken: [] }],
          parameters: [pathParam("id")]
        })
      },
      "/api/iptv": {
        get: operation("IPTV", "IPTV status", "Returns live-lineup readiness and channel matching counts.", true, {
          security: [{ SessionToken: [] }, { BearerAuth: [] }, { ApiKey: [] }]
        })
      },
      "/api/iptv/guide": {
        get: operation("IPTV", "Live TV guide", "Returns M3U or HDHomeRun channels matched to programmes from the configured EPG. Cached sources refresh on the configured interval.", true, {
          security: [{ SessionToken: [] }, { BearerAuth: [] }, { ApiKey: [] }],
          parameters: [queryParam("start"), queryParam("hours", "integer")]
        })
      },
      "/api/iptv/client-events": {
        post: operation("IPTV", "Report client playback failure", "Records a fatal Live TV player error in the server log for diagnostics.", true, {
          security: [{ SessionToken: [] }, { BearerAuth: [] }, { ApiKey: [] }],
          requestBody: jsonBody(objectSchema({
            channelId: { type: "string" },
            channelName: { type: "string" },
            event: { type: "string" },
            details: { type: "object", additionalProperties: true }
          }))
        })
      },
      "/api/iptv/icons/{filename}": {
        get: operation("IPTV", "Channel icon", "Serves an icon from the current IPTV lineup cache.", true, {
          security: [{ SessionToken: [] }, { BearerAuth: [] }, { ApiKey: [] }],
          parameters: [pathParam("filename")]
        })
      },
      "/api/iptv/channels/{id}/master.m3u8": {
        get: operation("IPTV", "Play live channel", "Starts or joins the buffered live HLS restream. Compatible H.264/AAC is copied; incompatible streams are transcoded.", true, {
          security: [{ SessionToken: [] }, { BearerAuth: [] }, { ApiKey: [] }],
          parameters: [pathParam("id")],
          responses: {
            200: {
              description: "Live HLS playlist",
              content: { "application/vnd.apple.mpegurl": { schema: { type: "string" } } }
            }
          }
        })
      },
      "/api/fallback/master.m3u8": {
        get: operation("Streams", "Play fallback stream", "Returns the pre-generated fallback HLS stream for authenticated web playback.", true, {
          security: [{ SessionToken: [] }, { BearerAuth: [] }, { ApiKey: [] }]
        })
      },
      "/api/libraries": {
        get: operation("Libraries", "List managed libraries", "Lists libraries available for administration."),
        post: operation("Libraries", "Add library", "Adds a library and starts background indexing.", true, {
          requestBody: jsonBody({ $ref: "#/components/schemas/LibraryInput" })
        })
      },
      "/api/libraries/order": {
        put: operation("Libraries", "Reorder libraries", "Reorders libraries without rescanning.", true, {
          requestBody: jsonBody(objectSchema({ keys: { type: "array", items: { type: "string" } } }))
        })
      },
      "/api/libraries/{libraryKey}": {
        get: operation("Libraries", "Library details", "Lists shows, artists, images, or movies for a configured library.", true, {
          parameters: [pathParam("libraryKey")]
        }),
        put: operation("Libraries", "Update library", "Updates runtime library options without rescanning.", true, {
          parameters: [pathParam("libraryKey")],
          requestBody: jsonBody(objectSchema({ trackProgress: { type: "boolean" } }))
        }),
        delete: operation("Libraries", "Remove library", "Removes a library from Media Baker without deleting files.", true, {
          parameters: [pathParam("libraryKey")]
        })
      },
      "/api/libraries/{libraryKey}/reindex": {
        post: operation("Libraries", "Re-index one library", "Starts a background rebuild for one library.", true, {
          parameters: [pathParam("libraryKey")]
        })
      },
      "/api/libraries/{libraryKey}/{itemId}": {
        get: operation("Libraries", "Show or movie details", "Returns one show or movie-like item.", true, {
          parameters: [pathParam("libraryKey"), pathParam("itemId")]
        })
      },
      "/api/libraries/{libraryKey}/{showId}/seasons/{seasonNumber}": {
        get: operation("Libraries", "Season details", "Returns one season from a TV-style library.", true, {
          parameters: [pathParam("libraryKey"), pathParam("showId"), pathParam("seasonNumber", "integer")]
        })
      },
      "/api/libraries/{libraryKey}/{artistId}/albums/{albumId}": {
        get: operation("Libraries", "Album details", "Returns one album and its ordered tracks from a music library.", true, {
          parameters: [pathParam("libraryKey"), pathParam("artistId"), pathParam("albumId")]
        })
      },
      "/api/streams/{libraryKey}/{itemId}/master.m3u8": {
        get: operation("Streams", "Serve copied-link HLS", "Requires a copy-scoped playback token created by the copy-token endpoint. Video and audio-only media are served as HLS.", true, {
          security: [{ PlaybackToken: [] }],
          parameters: [
            pathParam("libraryKey"),
            pathParam("itemId"),
            queryParam("audio"),
            queryParam("subtitle"),
            queryParam("audioChannels", "string", ["preserve", "stereo", "surround51", "stabby51"]),
            queryParam("quality", "string", ["original", "medium", "low"]),
            queryParam("3d", "string", ["1", "2", "3", "4"]),
            queryParam("t", "integer")
          ],
          responses: {
            200: {
              description: "HLS playlist",
              content: { "application/vnd.apple.mpegurl": { schema: { type: "string" } } }
            }
          }
        })
      },
      "/api/streams/{libraryKey}/{itemId}/image": {
        get: operation("Streams", "Serve shared image", "Requires a media-scoped playback token and returns a WebP derivative capped within 1024x1024 while preserving aspect ratio.", true, {
          security: [{ PlaybackToken: [] }],
          parameters: [pathParam("libraryKey"), pathParam("itemId")]
        })
      },
      "/api/streams/hls/{cacheKey}/{filename}": {
        get: operation("Streams", "Serve copied-link HLS media", "Requires a copy-scoped HLS token.", true, {
          security: [{ PlaybackToken: [] }],
          parameters: [pathParam("cacheKey"), pathParam("filename")]
        })
      },
      "/api/copy-queues": {
        get: operation("Streams", "List streams", "Returns active continuous streams available to an account with stream management permission. Administrators receive streams from every owner. The opaque playback URL is returned only when a stream is created.", true),
        post: operation("Streams", "Create stream", "Creates a continuous HLS stream from one media item. The account must have Manage streams permission and access to the selected library.", true, {
          requestBody: jsonBody(objectSchema({
            name: { type: "string", maxLength: 255 },
            mediaType: { type: "string" },
            mediaId: { type: "string" },
            audio: { type: "string" },
            subtitle: { type: "string" },
            audioChannels: { type: "string", enum: ["preserve", "stereo", "surround51", "stabby51"] },
            quality: { type: "string", enum: ["original", "medium", "low"] },
            expiresInSeconds: { type: "integer", nullable: true }
          }, ["mediaType", "mediaId"]))
        })
      },
      "/api/copy-queues/{queueId}/items": {
        post: operation("Streams", "Add stream item", "Appends a media item to a stream the account can manage.", true, {
          parameters: [pathParam("queueId")],
          requestBody: jsonBody(objectSchema({
            mediaType: { type: "string" },
            mediaId: { type: "string" },
            audio: { type: "string" },
            subtitle: { type: "string" },
            audioChannels: { type: "string", enum: ["preserve", "stereo", "surround51", "stabby51"] },
            quality: { type: "string", enum: ["original", "medium", "low"] }
          }, ["mediaType", "mediaId"]))
        })
      },
      "/api/copy-queues/{queueId}/order": {
        put: operation("Streams", "Reorder upcoming items", "Replaces the order of all editable upcoming items.", true, {
          parameters: [pathParam("queueId")],
          requestBody: jsonBody(objectSchema({
            itemIds: { type: "array", items: { type: "string" } }
          }, ["itemIds"]))
        })
      },
      "/api/copy-queues/{queueId}/items/{itemId}": {
        delete: operation("Streams", "Remove upcoming item", "Removes an upcoming item from a stream the account can manage.", true, {
          parameters: [pathParam("queueId"), pathParam("itemId")]
        })
      },
      "/api/copy-queues/{queueId}/skip": {
        post: operation("Streams", "Skip current item", "Moves a stream the account can manage to its next item.", true, {
          parameters: [pathParam("queueId")]
        })
      },
      "/api/copy-queues/{queueId}/play": {
        post: operation("Streams", "Start stream", "Switches a waiting stream from its fallback loop to the first ready media item.", true, {
          parameters: [pathParam("queueId")]
        })
      },
      "/api/copy-queues/{queueId}": {
        delete: operation("Streams", "Stop stream", "Revokes the opaque playback URL and deletes the stream.", true, {
          parameters: [pathParam("queueId")]
        })
      },
      "/api/copy-queues/stream/{token}/master.m3u8": {
        get: operation("Streams", "Serve continuous stream", "Serves the rolling HLS playlist identified by its opaque stream token. The token is the credential and no account header is required.", false, {
          parameters: [pathParam("token")],
          responses: {
            200: {
              description: "Rolling HLS playlist",
              content: { "application/vnd.apple.mpegurl": { schema: { type: "string" } } }
            }
          }
        })
      },
      "/api/copy-queues/stream/{token}/segments/{sequence}.ts": {
        get: operation("Streams", "Serve stream segment", "Serves a segment from the rolling stream window using the opaque stream token.", false, {
          parameters: [pathParam("token"), pathParam("sequence", "integer")]
        })
      },
      "/api/web-streams/{libraryKey}/{itemId}/master.m3u8": {
        get: operation("Streams", "Serve authenticated web playback", "Requires a web-scoped playback token plus an authenticated account session or API key. Read-only library view links cannot create or use playback sessions. The built-in player uses an HTTP-only cookie so account credentials are absent from its URL.", true, {
          parameters: [pathParam("libraryKey"), pathParam("itemId"), queryParam("playbackToken")]
        })
      },
      "/api/web-streams/hls/{cacheKey}/{filename}": {
        get: operation("Streams", "Serve authenticated web HLS media", "Requires the web-scoped HLS token and the same authenticated principal that opened the stream.", true, {
          parameters: [pathParam("cacheKey"), pathParam("filename"), queryParam("playbackToken")]
        })
      },
      "/api/watch-together/rooms": {
        post: operation("Watch Together", "Create room", "Creates a synchronized room and queue beginning with one media item. The account must have Copy URL permission and access to the selected library. Queue changes and transitions are sent through the room WebSocket.", true, {
          requestBody: jsonBody(objectSchema({
            mediaType: { type: "string" },
            mediaId: { type: "string" },
            audio: { type: "string" },
            subtitle: { type: "string" },
            audioChannels: { type: "string", enum: ["preserve", "stereo", "surround51", "stabby51"] },
            quality: { type: "string", enum: ["original", "medium", "low"] }
          }, ["mediaType", "mediaId"]))
        })
      },
      "/api/watch-together/join": {
        post: operation("Watch Together", "Join room", "Joins using an invite token. Account authentication is optional; guests must supply a temporary name and stable per-tab client ID. The returned ticket connects to `/api/watch-together/socket?ticket=...`.", false, {
          requestBody: jsonBody(objectSchema({
            inviteToken: { type: "string" },
            name: { type: "string", maxLength: 32 },
            clientId: { type: "string" }
          }, ["inviteToken", "clientId"]))
        })
      },
      "/api/watch-streams/{libraryKey}/{itemId}/master.m3u8": {
        get: operation("Watch Together", "Serve room playback", "Serves the shared HLS rendition using the room-scoped token returned by the join endpoint.", true, {
          security: [{ PlaybackToken: [] }],
          parameters: [pathParam("libraryKey"), pathParam("itemId"), queryParam("playbackToken")]
        })
      },
      "/api/watch-streams/hls/{cacheKey}/{filename}": {
        get: operation("Watch Together", "Serve room HLS media", "Serves room-scoped playlists and segments after validating that the participant is still allowed in the room.", true, {
          security: [{ PlaybackToken: [] }],
          parameters: [pathParam("cacheKey"), pathParam("filename"), queryParam("playbackToken")]
        })
      },
      "/api/openmovie/auth": {
        get: operation("OpenMovie", "Create OpenMovie capability URLs", "This is the only OpenMovie endpoint that accepts an API key. It returns opaque, deployment-specific capability URLs for movies, TV, On Deck, and future URL generation. The future URL capability has its starting positions encrypted into it and accepts only an optional count query parameter, which defaults to 1000. The API key is not embedded in those URLs.", true, {
          security: openMovieSecurity(),
          responses: {
            200: {
              description: "OpenMovie capability roots",
              content: { "application/json": { schema: { $ref: "#/components/schemas/OpenMovieBootstrap" } } }
            },
            401: errorResponse(),
            404: errorResponse()
          }
        })
      },
      "/api/openmovie/access/{token}": {
        get: operation("OpenMovie", "Use an OpenMovie capability", "Executes the single operation encoded by an AES-256-GCM capability. Responses contain further opaque URLs for pagination, future URL batches, artwork, poster atlases, playback variants, and HLS playback. API keys are rejected on this endpoint; current account and library permissions are checked on every request.", false, {
          parameters: [
            pathParam("token"),
            {
              name: "count",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 1, maximum: 5000, default: 1000 },
              description: "Used only by a future-URL capability. The encrypted token determines all starting positions."
            }
          ],
          responses: {
            200: {
              description: "Capability-specific JSON, artwork, atlas image, or HLS redirect"
            },
            404: errorResponse(),
            500: errorResponse()
          }
        })
      }
    }
  };
}

function openMovieSecurity() {
  return [{ ApiKey: [] }, { ApiKeyQuery: [] }];
}

function operation(tag, summary, description, secured = true, extra = {}) {
  return {
    tags: [tag],
    summary,
    description,
    ...(secured ? { security: extra.security || securityForTag(tag) } : { security: [] }),
    parameters: extra.parameters || [],
    requestBody: extra.requestBody,
    responses: extra.responses || {
      200: {
        description: "OK",
        content: {
          "application/json": {
            schema: { type: "object", additionalProperties: true }
          }
        }
      },
      400: errorResponse(),
      401: errorResponse(),
      403: errorResponse(),
      404: errorResponse(),
      500: errorResponse()
    }
  };
}

function standardSecurity() {
  return [{ SessionToken: [] }, { BearerAuth: [] }, { ApiKey: [] }];
}

function securityForTag(tag) {
  return tag === "Catalog"
    ? [...standardSecurity(), { LibraryViewToken: [] }, { LibraryViewTokenQuery: [] }]
    : standardSecurity();
}

function objectSchema(properties, required = null) {
  const schema = {
    type: "object",
    properties
  };
  if (Array.isArray(required) && required.length > 0) schema.required = required;
  return schema;
}

function jsonBody(schema) {
  return {
    required: false,
    content: {
      "application/json": {
        schema
      }
    }
  };
}

function pathParam(name, type = "string") {
  return {
    name,
    in: "path",
    required: true,
    schema: { type }
  };
}

function queryParam(name, type = "string", values = null) {
  return {
    name,
    in: "query",
    required: false,
    schema: {
      type,
      ...(values ? { enum: values } : {})
    }
  };
}

function errorResponse() {
  return {
    description: "Error",
    content: {
      "application/json": {
        schema: { $ref: "#/components/schemas/Error" }
      }
    }
  };
}

function swaggerHtml() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Media Baker API Docs</title>
    <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css">
    <style>
      html,
      body {
        margin: 0;
        background: #f6f8fb;
      }
      .swagger-ui {
        color: #1f2937;
      }
      .swagger-ui .topbar { display: none; }
      .swagger-ui .scheme-container {
        background: #ffffff;
        border-bottom: 1px solid #e5e7eb;
        box-shadow: none;
      }
      .swagger-ui .info {
        margin: 36px 0 28px;
      }
      .swagger-ui .info .title,
      .swagger-ui .info p,
      .swagger-ui .opblock-tag,
      .swagger-ui .opblock .opblock-summary-path,
      .swagger-ui .opblock .opblock-summary-description {
        color: #1f2937;
      }
      .swagger-ui .wrapper {
        max-width: 1480px;
      }
    </style>
  </head>
  <body>
    <div id="swagger-ui"></div>
    <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
    <script>
      window.ui = SwaggerUIBundle({
        url: "/api/docs/openapi.json",
        dom_id: "#swagger-ui",
        deepLinking: true,
        persistAuthorization: true
      });
    </script>
  </body>
</html>`;
}
