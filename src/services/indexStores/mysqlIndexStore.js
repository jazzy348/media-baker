const mysql = require("mysql2/promise");
const logger = require("../../utils/logger");
const { searchTokens } = require("../../utils/searchText");

class MysqlIndexStore {
  constructor(config) {
    this.rootConfig = config;
    this.config = config.mysql;
    this.pool = null;
    this.initialized = false;
    this.type = "mysql";
  }

  async load() {
    await this.init();

    const [[meta]] = await this.pool.execute("SELECT generated_at, libraries_json FROM media_index_meta WHERE id = 1");
    if (!meta) {
      logger.info("[index] MySQL index missing; will reindex");
      return null;
    }

    logger.info("[index] loaded MySQL index metadata");
    return {
      generatedAt: toIsoString(meta.generated_at),
      libraries: JSON.parse(meta.libraries_json)
    };
  }

  async loadSnapshot() {
    const index = await this.load();
    if (!index) {
      return null;
    }
    for (const library of this.rootConfig.libraries) {
      index[library.key] = library.type === "tv"
        ? await this.loadTvCollection(library.key)
        : library.type === "music"
          ? await this.loadMusicCollection(library.key)
          : await this.loadMovieCollection(library.key);
    }

    return index;
  }

  async save(index) {
    await this.init();

    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.query("DELETE FROM media_episodes");
      await connection.query("DELETE FROM media_seasons");
      await connection.query("DELETE FROM media_shows");
      await connection.query("DELETE FROM media_movies");
      await connection.query("DELETE FROM media_tracks");
      await connection.query("DELETE FROM media_albums");
      await connection.query("DELETE FROM media_artists");

      await connection.execute(
        `INSERT INTO media_index_meta (id, generated_at, libraries_json)
         VALUES (1, ?, ?)
         ON DUPLICATE KEY UPDATE generated_at = VALUES(generated_at), libraries_json = VALUES(libraries_json)`,
        [new Date(index.generatedAt), JSON.stringify(index.libraries)]
      );

      for (const library of this.rootConfig.libraries) {
        if (library.type === "tv") {
          await this.insertTvCollection(connection, library.key, index[library.key]);
        } else if (library.type === "music") {
          await this.insertMusicCollection(connection, library.key, index[library.key]);
        } else {
          await this.insertMovieCollection(connection, library.key, index[library.key]);
        }
      }

      await connection.commit();
    } catch (err) {
      await connection.rollback();
      throw err;
    } finally {
      connection.release();
    }

    logger.info("[index] saved MySQL index");
  }

  async saveMeta(index) {
    await this.init();
    await this.pool.execute(
      `INSERT INTO media_index_meta (id, generated_at, libraries_json)
       VALUES (1, ?, ?)
       ON DUPLICATE KEY UPDATE generated_at = VALUES(generated_at), libraries_json = VALUES(libraries_json)`,
      [new Date(index.generatedAt || Date.now()), JSON.stringify(index.libraries || [])]
    );
  }

  async saveLibrary(library, collection, indexMeta) {
    await this.init();
    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      for (const table of collectionTables(library.type)) {
        await connection.execute(`DELETE FROM ${table} WHERE collection = ?`, [library.key]);
      }
      if (library.type === "tv") {
        await this.insertTvCollection(connection, library.key, collection);
      } else if (library.type === "music") {
        await this.insertMusicCollection(connection, library.key, collection);
      } else {
        await this.insertMovieCollection(connection, library.key, collection);
      }
      await connection.execute(
        `INSERT INTO media_index_meta (id, generated_at, libraries_json)
         VALUES (1, ?, ?)
         ON DUPLICATE KEY UPDATE generated_at = VALUES(generated_at), libraries_json = VALUES(libraries_json)`,
        [new Date(indexMeta.generatedAt), JSON.stringify(indexMeta.libraries)]
      );
      await connection.commit();
    } catch (err) {
      await connection.rollback();
      throw err;
    } finally {
      connection.release();
    }
    logger.info(`[index] saved MySQL library collection=${library.key}`);
  }

  async getGeneratedCounts() {
    await this.init();
    const counts = {};
    for (const library of this.rootConfig.libraries) {
      const table = library.type === "tv" ? "media_episodes" : library.type === "music" ? "media_tracks" : "media_movies";
      const [[row]] = await this.pool.execute(`SELECT COUNT(*) AS count FROM ${table} WHERE collection = ?`, [library.key]);
      let count = Number(row.count) || 0;
      if (library.type === "tv") {
        const [[loose]] = await this.pool.execute("SELECT COUNT(*) AS count FROM media_movies WHERE collection = ?", [library.key]);
        count += Number(loose.count) || 0;
      }
      counts[library.key] = count;
    }
    return counts;
  }

  async hasFileStats() {
    await this.init();
    for (const table of ["media_episodes", "media_movies", "media_tracks"]) {
      const [[row]] = await this.pool.execute(
        `SELECT COUNT(*) AS count FROM ${table} WHERE size_bytes IS NULL OR mtime_ms IS NULL`
      );
      if (Number(row.count) > 0) {
        return false;
      }
    }
    return true;
  }

  async getMovie(collection, id) {
    await this.init();
    const [rows] = await this.pool.execute(
      "SELECT id, title, release_year, filename, folder, file_path, added_at_ms, mtime_ms FROM media_movies WHERE collection = ? AND id = ? LIMIT 1",
      [collection, id]
    );
    return rows[0] ? movieFromRow(rows[0]) : null;
  }

  async getEpisode(collection, id) {
    await this.init();
    const [rows] = await this.pool.execute(
      "SELECT id, show_id, show_name, season, episode, title, filename, file_path, added_at_ms, mtime_ms FROM media_episodes WHERE collection = ? AND id = ? LIMIT 1",
      [collection, id]
    );
    return rows[0] ? episodeFromRow(rows[0]) : null;
  }

  async getTrack(collection, id) {
    await this.init();
    const [rows] = await this.pool.execute(
      `SELECT id, artist_id, artist_name, album_id, album_name, release_year, disc_number, disc_total,
              track_number, track_total, title, filename, file_path, added_at_ms, mtime_ms, size_bytes,
              artists_json, album_artist, compilation, musicbrainz_artist_ids_json, musicbrainz_album_artist_id,
              musicbrainz_release_id, musicbrainz_release_group_id, musicbrainz_recording_id, musicbrainz_track_id,
              has_embedded_artwork, local_artwork_path, music_tags_read
       FROM media_tracks WHERE collection = ? AND id = ? LIMIT 1`,
      [collection, id]
    );
    return rows[0] ? trackFromRow(rows[0]) : null;
  }

  async getShow(collection, id) {
    await this.init();
    const [rows] = await this.pool.execute("SELECT id, name, path FROM media_shows WHERE collection = ? AND id = ? LIMIT 1", [collection, id]);
    if (!rows[0]) {
      return null;
    }
    const [seasonRows] = await this.pool.execute("SELECT season, name FROM media_seasons WHERE collection = ? AND show_id = ? ORDER BY season", [collection, id]);
    const [episodeRows] = await this.pool.execute(
      "SELECT id, show_id, show_name, season, episode, title, filename, file_path, added_at_ms, mtime_ms FROM media_episodes WHERE collection = ? AND show_id = ? ORDER BY season, episode, filename",
      [collection, id]
    );
    return showFromRows(rows[0], seasonRows, episodeRows);
  }

  async getMediaFiles(collection, type, ids) {
    await this.init();
    const mediaIds = [...new Set(ids)];
    const files = new Map();
    const table = type === "tv" ? "media_episodes" : type === "music" ? "media_tracks" : "media_movies";
    const fromRow = type === "tv" ? episodeFromRow : type === "music" ? trackFromRow : movieFromRow;
    for (let offset = 0; offset < mediaIds.length; offset += 500) {
      const chunk = mediaIds.slice(offset, offset + 500);
      const placeholders = chunk.map(() => "?").join(", ");
      const [rows] = await this.pool.execute(
        `SELECT * FROM ${table} WHERE collection = ? AND id IN (${placeholders})`,
        [collection, ...chunk]
      );
      for (const row of rows) files.set(row.id, fromRow(row));
    }
    if (type === "tv") {
      // TV libraries can also contain standalone videos.
      const missingIds = mediaIds.filter((id) => !files.has(id));
      const movies = await this.getMediaFiles(collection, "movies", missingIds);
      for (const [id, movie] of movies) files.set(id, movie);
    }
    return files;
  }

  async getEpisodesForShows(collection, showIds) {
    await this.init();
    const ids = [...new Set(showIds)];
    const episodes = [];
    for (let offset = 0; offset < ids.length; offset += 500) {
      const chunk = ids.slice(offset, offset + 500);
      const placeholders = chunk.map(() => "?").join(", ");
      const [rows] = await this.pool.execute(
        `SELECT e.id, e.show_id, e.show_name, e.season, e.episode, e.title, e.filename,
                e.file_path, e.added_at_ms, e.mtime_ms
         FROM media_episodes e
         JOIN media_shows s ON s.collection = e.collection AND s.id = e.show_id
         JOIN media_seasons r ON r.collection = e.collection AND r.show_id = e.show_id AND r.season = e.season
         WHERE e.collection = ? AND e.show_id IN (${placeholders})
         ORDER BY e.season, e.episode, e.filename`,
        [collection, ...chunk]
      );
      for (const row of rows) episodes.push(episodeFromRow(row));
    }
    return episodes;
  }

  async getSeason(collection, showId, seasonNumber) {
    await this.init();
    const season = Number(seasonNumber);
    const [seasonRows] = await this.pool.execute(
      "SELECT season, name FROM media_seasons WHERE collection = ? AND show_id = ? AND season = ? LIMIT 1",
      [collection, showId, season]
    );
    if (!seasonRows[0]) {
      return null;
    }
    const [episodeRows] = await this.pool.execute(
      `SELECT id, show_id, show_name, season, episode, title, filename, file_path, added_at_ms, mtime_ms
       FROM media_episodes WHERE collection = ? AND show_id = ? AND season = ?
       ORDER BY episode, filename`,
      [collection, showId, season]
    );
    return {
      season: seasonRows[0].season,
      name: seasonRows[0].name,
      episodes: episodeRows.map(episodeFromRow)
    };
  }

  async getArtist(collection, id) {
    await this.init();
    const [rows] = await this.pool.execute("SELECT id, name, path, musicbrainz_artist_id FROM media_artists WHERE collection = ? AND id = ? LIMIT 1", [collection, id]);
    if (!rows[0]) {
      return null;
    }
    const music = await this.loadMusicCollectionForArtist(collection, id);
    return { id: rows[0].id, name: rows[0].name, path: rows[0].path, musicBrainzArtistId: rows[0].musicbrainz_artist_id || null, albums: music };
  }

  async getAlbum(collection, artistId, albumId) {
    await this.init();
    const [albumRows] = await this.pool.execute(
      "SELECT id, artist_id, name, release_year, path, local_artwork_path, has_embedded_artwork, musicbrainz_release_id, musicbrainz_release_group_id FROM media_albums WHERE collection = ? AND artist_id = ? AND id = ? LIMIT 1",
      [collection, artistId, albumId]
    );
    if (!albumRows[0]) {
      return null;
    }
    const [trackRows] = await this.pool.execute(
      `SELECT id, artist_id, artist_name, album_id, album_name, release_year, disc_number, disc_total,
              track_number, track_total, title, filename, file_path, added_at_ms, mtime_ms, size_bytes,
              artists_json, album_artist, compilation, musicbrainz_artist_ids_json, musicbrainz_album_artist_id,
              musicbrainz_release_id, musicbrainz_release_group_id, musicbrainz_recording_id, musicbrainz_track_id,
              has_embedded_artwork, local_artwork_path, music_tags_read
       FROM media_tracks WHERE collection = ? AND artist_id = ? AND album_id = ?
       ORDER BY disc_number, track_number, filename`,
      [collection, artistId, albumId]
    );
    return albumsFromRows(albumRows, trackRows)[0];
  }

  async loadMusicCollectionForArtist(collection, artistId) {
    const [albumRows] = await this.pool.execute(
      "SELECT id, artist_id, name, release_year, path, local_artwork_path, has_embedded_artwork, musicbrainz_release_id, musicbrainz_release_group_id FROM media_albums WHERE collection = ? AND artist_id = ? ORDER BY release_year, name",
      [collection, artistId]
    );
    const [trackRows] = await this.pool.execute(
      `SELECT id, artist_id, artist_name, album_id, album_name, release_year, disc_number, disc_total,
              track_number, track_total, title, filename, file_path, added_at_ms, mtime_ms, size_bytes,
              artists_json, album_artist, compilation, musicbrainz_artist_ids_json, musicbrainz_album_artist_id,
              musicbrainz_release_id, musicbrainz_release_group_id, musicbrainz_recording_id, musicbrainz_track_id,
              has_embedded_artwork, local_artwork_path, music_tags_read
       FROM media_tracks WHERE collection = ? AND artist_id = ? ORDER BY disc_number, track_number, filename`,
      [collection, artistId]
    );
    return albumsFromRows(albumRows, trackRows);
  }

  async loadCollection(collection, type) {
    await this.init();
    if (type === "tv") {
      return this.loadTvCollection(collection);
    }
    if (type === "music") {
      return this.loadMusicCollection(collection);
    }
    return this.loadMovieCollection(collection);
  }

  async loadFileIdentities(collection, type) {
    await this.init();
    const table = type === "music" ? "media_tracks" : "media_movies";
    const musicColumns = type === "music"
      ? `, artist_id, artist_name, album_id, album_name, release_year, disc_number, disc_total,
           track_number, track_total, title, filename, artists_json, album_artist, compilation,
           musicbrainz_artist_ids_json, musicbrainz_album_artist_id, musicbrainz_release_id,
           musicbrainz_release_group_id, musicbrainz_recording_id, musicbrainz_track_id,
           has_embedded_artwork, local_artwork_path, music_tags_read`
      : "";
    const [rows] = await this.pool.execute(
      `SELECT id, file_path, added_at_ms, mtime_ms, size_bytes${musicColumns} FROM ${table} WHERE collection = ?`,
      [collection]
    );
    if (type !== "tv") {
      return type === "music" ? rows.map(trackFromRow) : rows.map(fileIdentityFromRow);
    }

    const [episodeRows] = await this.pool.execute(
      "SELECT id, file_path, added_at_ms, mtime_ms, size_bytes FROM media_episodes WHERE collection = ?",
      [collection]
    );
    return [...rows, ...episodeRows].map(fileIdentityFromRow);
  }

  async loadRecentCollection(collection, type, limit, offset = 0) {
    await this.init();
    const safeLimit = Math.max(1, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(limit) || 1));
    const safeOffset = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(offset) || 0));
    const table = type === "tv" ? "media_episodes" : type === "music" ? "media_tracks" : "media_movies";
    const columns = type === "tv"
      ? "id, show_id, show_name, season, episode, title, filename, file_path, added_at_ms, mtime_ms"
      : type === "music"
        ? "id, artist_id, artist_name, album_id, album_name, disc_number, track_number, title, filename, file_path, added_at_ms, mtime_ms, artists_json, album_artist"
        : "id, title, release_year, filename, folder, file_path, added_at_ms, mtime_ms";
    const [rows] = await this.pool.execute(
      `SELECT ${columns} FROM ${table} WHERE collection = ?
       ORDER BY COALESCE(NULLIF(added_at_ms, 0), mtime_ms, 0) DESC,
                COALESCE(NULLIF(title, ''), filename), id
       LIMIT ${safeLimit} OFFSET ${safeOffset}`,
      [collection]
    );
    const [[counts]] = await this.pool.execute(
      `SELECT COUNT(*) AS item_count${type === "tv"
        ? ", (SELECT COUNT(*) FROM media_shows WHERE collection = ?) AS show_count" : ""}
       FROM ${table} WHERE collection = ?`,
      type === "tv" ? [collection, collection] : [collection]
    );
    const totalItems = Number(counts.item_count);
    return {
      collection: type === "tv" ? { episodes: rows.map(episodeFromRow) }
        : type === "music" ? { tracks: rows.map(trackFromRow) } : { items: rows.map(movieFromRow) },
      totalItems,
      total: type === "tv" ? Number(counts.show_count) : totalItems
    };
  }

  async searchCollection(collection, type, query, metadataIds = [], limit = 240) {
    await this.init();
    const tokens = searchTokens(query);
    const safeLimit = Math.max(1, Math.min(Number.parseInt(limit, 10) || 240, 500));
    if (type === "tv") {
      return this.searchTvCollection(collection, tokens, metadataIds, safeLimit);
    }
    if (type === "music") {
      return this.searchMusicCollection(collection, tokens, metadataIds, safeLimit);
    }
    return this.searchMovieCollection(collection, tokens, metadataIds, safeLimit);
  }

  async searchMovieCollection(collection, tokens, metadataIds, limit) {
    const where = tokenWhere(["title"], tokens);
    const metadataClause = idClause(metadataIds);
    const [rows] = await this.pool.execute(
      `SELECT id, title, release_year, filename, folder, file_path, added_at_ms, mtime_ms
       FROM media_movies
       WHERE collection = ? AND ((${where.sql})${metadataClause.sql})
       ORDER BY title LIMIT ${limit}`,
      [collection, ...where.params, ...metadataClause.params]
    );
    return { items: rows.map(movieFromRow) };
  }

  async searchTvCollection(collection, tokens, metadataIds, limit) {
    const showWhere = tokenWhere(["s.name"], tokens);
    const episodeWhere = tokenWhere([
      "e.title",
      "e.show_name",
      "CONCAT('s', LPAD(COALESCE(e.season, 0), 2, '0'), 'e', LPAD(COALESCE(e.episode, 0), 2, '0'))",
      "CONCAT(COALESCE(e.season, 0), 'x', COALESCE(e.episode, 0))",
      "CONCAT('season ', COALESCE(e.season, 0), ' episode ', COALESCE(e.episode, 0))",
      "CONCAT('episode ', COALESCE(e.episode, 0))"
    ], tokens);
    const metadataClause = idClause(metadataIds, "e.id");
    const [[showRows], [episodeRows], movies] = await Promise.all([
      this.pool.execute(
        `SELECT s.id, s.name, s.path,
                COUNT(DISTINCT e.season) AS season_count,
                COUNT(e.id) AS episode_count,
                MAX(COALESCE(e.added_at_ms, e.mtime_ms, 0)) AS added_at_ms,
                MIN(e.id) AS metadata_id
         FROM media_shows s
         LEFT JOIN media_episodes e ON e.collection = s.collection AND e.show_id = s.id
         WHERE s.collection = ? AND (${showWhere.sql})
         GROUP BY s.id, s.name, s.path
         ORDER BY s.name LIMIT ${limit}`,
        [collection, ...showWhere.params]
      ),
      this.pool.execute(
        `SELECT e.id, e.show_id, e.show_name, e.season, e.episode, e.title, e.filename,
                e.file_path, e.added_at_ms, e.mtime_ms
         FROM media_episodes e
         WHERE e.collection = ? AND ((${episodeWhere.sql})${metadataClause.sql})
         ORDER BY e.show_name, e.season, e.episode LIMIT ${limit}`,
        [collection, ...episodeWhere.params, ...metadataClause.params]
      ),
      this.searchMovieCollection(collection, tokens, metadataIds, limit)
    ]);
    const matchedShowIds = [...new Set(episodeRows.map((row) => row.show_id))];
    const existingShowIds = new Set(showRows.map((row) => row.id));
    const missingShowIds = matchedShowIds.filter((id) => !existingShowIds.has(id));
    if (missingShowIds.length > 0) {
      const placeholders = missingShowIds.map(() => "?").join(", ");
      const [derivedShows] = await this.pool.execute(
        `SELECT s.id, s.name, s.path,
                COUNT(DISTINCT e.season) AS season_count,
                COUNT(e.id) AS episode_count,
                MAX(COALESCE(e.added_at_ms, e.mtime_ms, 0)) AS added_at_ms,
                MIN(e.id) AS metadata_id
         FROM media_shows s
         LEFT JOIN media_episodes e ON e.collection = s.collection AND e.show_id = s.id
         WHERE s.collection = ? AND s.id IN (${placeholders})
         GROUP BY s.id, s.name, s.path`,
        [collection, ...missingShowIds]
      );
      showRows.push(...derivedShows);
    }
    const shows = showRows.map(showSummaryFromRow);
    for (const show of shows) {
      const matchedEpisode = episodeRows.find((row) => row.show_id === show.id && metadataIds.includes(row.id));
      if (matchedEpisode) {
        show.metadataId = matchedEpisode.id;
      }
    }
    return {
      shows,
      episodes: episodeRows.map(episodeFromRow),
      items: movies.items
    };
  }

  async searchMusicCollection(collection, tokens, metadataIds, limit) {
    const artistWhere = tokenWhere(["a.name"], tokens);
    const albumWhere = tokenWhere(["a.name", "r.name"], tokens);
    const trackWhere = tokenWhere(["t.artist_name", "t.album_artist", "t.artists_json", "t.album_name", "t.title"], tokens);
    const metadataClause = idClause(metadataIds, "t.id");
    const [artistRows, [albumRows], [trackRows]] = await Promise.all([
      this.loadMusicArtistRows(collection, artistWhere, limit),
      this.pool.execute(
        `SELECT r.id, r.artist_id, a.name AS artist_name, r.name, r.release_year, r.path,
                COUNT(t.id) AS track_count, MAX(COALESCE(t.added_at_ms, t.mtime_ms, 0)) AS added_at_ms,
                MIN(t.id) AS metadata_id
         FROM media_albums r
         JOIN media_artists a ON a.collection = r.collection AND a.id = r.artist_id
         LEFT JOIN media_tracks t ON t.collection = r.collection AND t.album_id = r.id
         WHERE r.collection = ? AND (${albumWhere.sql})
         GROUP BY r.id, r.artist_id, a.name, r.name, r.release_year, r.path
         ORDER BY a.name, r.release_year, r.name LIMIT ${limit}`,
        [collection, ...albumWhere.params]
      ),
      this.pool.execute(
        `SELECT t.id, t.artist_id, t.artist_name, t.album_id, t.album_name, t.release_year,
                t.disc_number, t.track_number, t.title, t.filename, t.file_path, t.added_at_ms, t.mtime_ms
         FROM media_tracks t
         WHERE t.collection = ? AND ((${trackWhere.sql})${metadataClause.sql})
         ORDER BY t.artist_name, t.album_name, t.disc_number, t.track_number LIMIT ${limit}`,
        [collection, ...trackWhere.params, ...metadataClause.params]
      )
    ]);
    const matchedArtistIds = [...new Set(trackRows.map((row) => row.artist_id))];
    const missingArtistIds = matchedArtistIds.filter((id) => !artistRows.some((row) => row.id === id));
    if (missingArtistIds.length > 0) {
      const placeholders = missingArtistIds.map(() => "?").join(", ");
      const derivedArtists = await this.loadMusicArtistRows(collection, {
        sql: `a.id IN (${placeholders})`,
        params: missingArtistIds
      });
      artistRows.push(...derivedArtists);
    }
    const matchedAlbumIds = [...new Set(trackRows.map((row) => row.album_id))];
    const missingAlbumIds = matchedAlbumIds.filter((id) => !albumRows.some((row) => row.id === id));
    if (missingAlbumIds.length > 0) {
      const placeholders = missingAlbumIds.map(() => "?").join(", ");
      const [derivedAlbums] = await this.pool.execute(
        `SELECT r.id, r.artist_id, a.name AS artist_name, r.name, r.release_year, r.path,
                COUNT(t.id) AS track_count, MAX(COALESCE(t.added_at_ms, t.mtime_ms, 0)) AS added_at_ms,
                MIN(t.id) AS metadata_id
         FROM media_albums r
         JOIN media_artists a ON a.collection = r.collection AND a.id = r.artist_id
         LEFT JOIN media_tracks t ON t.collection = r.collection AND t.album_id = r.id
         WHERE r.collection = ? AND r.id IN (${placeholders})
         GROUP BY r.id, r.artist_id, a.name, r.name, r.release_year, r.path`,
        [collection, ...missingAlbumIds]
      );
      albumRows.push(...derivedAlbums);
    }
    const artists = artistRows.map(artistSummaryFromRow);
    const albums = albumRows.map(albumSummaryFromRow);
    for (const artist of artists) {
      const matchedTrack = trackRows.find((row) => row.artist_id === artist.id && metadataIds.includes(row.id));
      if (matchedTrack) {
        artist.metadataId = matchedTrack.id;
      }
    }
    for (const album of albums) {
      const matchedTrack = trackRows.find((row) => row.album_id === album.id && metadataIds.includes(row.id));
      if (matchedTrack) {
        album.metadataId = matchedTrack.id;
      }
    }
    return {
      artists,
      albums,
      tracks: trackRows.map(trackFromRow)
    };
  }

  async loadMusicArtistRows(collection, where, limit = null) {
    // Count albums separately so each track is joined only once per artist.
    const [rows] = await this.pool.execute(
      `SELECT a.id, a.name, a.path,
              (SELECT COUNT(*) FROM media_albums r
               WHERE r.collection = a.collection AND r.artist_id = a.id) AS album_count,
              COUNT(t.id) AS track_count,
              MAX(COALESCE(t.added_at_ms, t.mtime_ms, 0)) AS added_at_ms,
              MIN(t.id) AS metadata_id
       FROM media_artists a
       LEFT JOIN media_tracks t ON t.collection = a.collection AND t.artist_id = a.id
       WHERE a.collection = ? AND (${where.sql})
       GROUP BY a.collection, a.id, a.name, a.path
       ORDER BY a.name${limit === null ? "" : ` LIMIT ${limit}`}`,
      [collection, ...where.params]
    );
    return rows;
  }

  async init() {
    if (this.initialized) {
      return;
    }

    this.pool = mysql.createPool({
      host: this.config.host,
      port: this.config.port,
      user: this.config.user,
      password: this.config.password,
      database: this.config.database,
      waitForConnections: true,
      connectionLimit: this.config.connectionLimit
    });

    try {
      await this.pool.execute("DROP TABLE IF EXISTS media_index");
    } catch (err) {
      logger.full(`[index] old media_index table cleanup skipped: ${err.message}`);
    }

    await this.pool.execute(`
      CREATE TABLE IF NOT EXISTS media_index_meta (
        id TINYINT NOT NULL PRIMARY KEY,
        generated_at DATETIME NOT NULL,
        libraries_json TEXT NOT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);

    await this.pool.execute(`
      CREATE TABLE IF NOT EXISTS media_shows (
        collection VARCHAR(32) NOT NULL,
        id VARCHAR(64) NOT NULL,
        name VARCHAR(512) NOT NULL,
        path TEXT NOT NULL,
        PRIMARY KEY (collection, id),
        INDEX idx_media_shows_name (name)
      )
    `);

    await this.pool.execute(`
      CREATE TABLE IF NOT EXISTS media_seasons (
        collection VARCHAR(32) NOT NULL,
        show_id VARCHAR(64) NOT NULL,
        season INT NOT NULL,
        name VARCHAR(255) NOT NULL,
        PRIMARY KEY (collection, show_id, season)
      )
    `);

    await this.pool.execute(`
      CREATE TABLE IF NOT EXISTS media_episodes (
        collection VARCHAR(32) NOT NULL,
        id VARCHAR(64) NOT NULL,
        show_id VARCHAR(64) NOT NULL,
        show_name VARCHAR(512) NOT NULL,
        season INT NULL,
        episode INT NULL,
        title VARCHAR(512) NOT NULL,
        filename VARCHAR(512) NOT NULL,
        file_path TEXT NOT NULL,
        added_at_ms DOUBLE NULL,
        mtime_ms DOUBLE NULL,
        size_bytes DOUBLE NULL,
        PRIMARY KEY (collection, id),
        INDEX idx_media_episodes_show (collection, show_id),
        INDEX idx_media_episodes_title (title)
      )
    `);

    await this.pool.execute(`
      CREATE TABLE IF NOT EXISTS media_movies (
        collection VARCHAR(32) NOT NULL,
        id VARCHAR(64) NOT NULL,
        title VARCHAR(512) NOT NULL,
        release_year INT NULL,
        filename VARCHAR(512) NOT NULL,
        folder VARCHAR(512) NOT NULL,
        file_path TEXT NOT NULL,
        added_at_ms DOUBLE NULL,
        mtime_ms DOUBLE NULL,
        size_bytes DOUBLE NULL,
        PRIMARY KEY (collection, id),
        INDEX idx_media_movies_title (title)
      )
    `);

    await this.pool.execute(`
      CREATE TABLE IF NOT EXISTS media_artists (
        collection VARCHAR(32) NOT NULL,
        id VARCHAR(64) NOT NULL,
        name VARCHAR(512) NOT NULL,
        path TEXT NOT NULL,
        musicbrainz_artist_id VARCHAR(64) NULL,
        PRIMARY KEY (collection, id),
        INDEX idx_media_artists_name (name)
      )
    `);

    await this.pool.execute(`
      CREATE TABLE IF NOT EXISTS media_albums (
        collection VARCHAR(32) NOT NULL,
        id VARCHAR(64) NOT NULL,
        artist_id VARCHAR(64) NOT NULL,
        name VARCHAR(512) NOT NULL,
        release_year INT NULL,
        path TEXT NOT NULL,
        local_artwork_path TEXT NULL,
        has_embedded_artwork BOOLEAN NOT NULL DEFAULT FALSE,
        musicbrainz_release_id VARCHAR(64) NULL,
        musicbrainz_release_group_id VARCHAR(64) NULL,
        PRIMARY KEY (collection, id),
        INDEX idx_media_albums_artist (collection, artist_id)
      )
    `);

    await this.pool.execute(`
      CREATE TABLE IF NOT EXISTS media_tracks (
        collection VARCHAR(32) NOT NULL,
        id VARCHAR(64) NOT NULL,
        artist_id VARCHAR(64) NOT NULL,
        artist_name VARCHAR(512) NOT NULL,
        album_id VARCHAR(64) NOT NULL,
        album_name VARCHAR(512) NOT NULL,
        release_year INT NULL,
        disc_number INT NULL,
        track_number INT NULL,
        disc_total INT NULL,
        track_total INT NULL,
        title VARCHAR(512) NOT NULL,
        filename VARCHAR(512) NOT NULL,
        file_path TEXT NOT NULL,
        added_at_ms DOUBLE NULL,
        mtime_ms DOUBLE NULL,
        size_bytes DOUBLE NULL,
        artists_json TEXT NULL,
        album_artist VARCHAR(512) NULL,
        compilation BOOLEAN NOT NULL DEFAULT FALSE,
        musicbrainz_artist_ids_json TEXT NULL,
        musicbrainz_album_artist_id VARCHAR(64) NULL,
        musicbrainz_release_id VARCHAR(64) NULL,
        musicbrainz_release_group_id VARCHAR(64) NULL,
        musicbrainz_recording_id VARCHAR(64) NULL,
        musicbrainz_track_id VARCHAR(64) NULL,
        has_embedded_artwork BOOLEAN NOT NULL DEFAULT FALSE,
        local_artwork_path TEXT NULL,
        music_tags_read BOOLEAN NOT NULL DEFAULT FALSE,
        PRIMARY KEY (collection, id),
        INDEX idx_media_tracks_artist (collection, artist_id),
        INDEX idx_media_tracks_album (collection, album_id),
        INDEX idx_media_tracks_title (title)
      )
    `);

    await ensureColumn(this.pool, "media_episodes", "added_at_ms", "DOUBLE NULL");
    await ensureColumn(this.pool, "media_episodes", "mtime_ms", "DOUBLE NULL");
    await ensureColumn(this.pool, "media_movies", "added_at_ms", "DOUBLE NULL");
    await ensureColumn(this.pool, "media_movies", "mtime_ms", "DOUBLE NULL");
    await ensureColumn(this.pool, "media_episodes", "size_bytes", "DOUBLE NULL");
    await ensureColumn(this.pool, "media_movies", "size_bytes", "DOUBLE NULL");
    await ensureColumn(this.pool, "media_tracks", "size_bytes", "DOUBLE NULL");
    await ensureColumn(this.pool, "media_artists", "musicbrainz_artist_id", "VARCHAR(64) NULL");
    await ensureColumn(this.pool, "media_albums", "local_artwork_path", "TEXT NULL");
    await ensureColumn(this.pool, "media_albums", "has_embedded_artwork", "BOOLEAN NOT NULL DEFAULT FALSE");
    await ensureColumn(this.pool, "media_albums", "musicbrainz_release_id", "VARCHAR(64) NULL");
    await ensureColumn(this.pool, "media_albums", "musicbrainz_release_group_id", "VARCHAR(64) NULL");
    await ensureColumn(this.pool, "media_tracks", "disc_total", "INT NULL");
    await ensureColumn(this.pool, "media_tracks", "track_total", "INT NULL");
    await ensureColumn(this.pool, "media_tracks", "artists_json", "TEXT NULL");
    await ensureColumn(this.pool, "media_tracks", "album_artist", "VARCHAR(512) NULL");
    await ensureColumn(this.pool, "media_tracks", "compilation", "BOOLEAN NOT NULL DEFAULT FALSE");
    await ensureColumn(this.pool, "media_tracks", "musicbrainz_artist_ids_json", "TEXT NULL");
    await ensureColumn(this.pool, "media_tracks", "musicbrainz_album_artist_id", "VARCHAR(64) NULL");
    await ensureColumn(this.pool, "media_tracks", "musicbrainz_release_id", "VARCHAR(64) NULL");
    await ensureColumn(this.pool, "media_tracks", "musicbrainz_release_group_id", "VARCHAR(64) NULL");
    await ensureColumn(this.pool, "media_tracks", "musicbrainz_recording_id", "VARCHAR(64) NULL");
    await ensureColumn(this.pool, "media_tracks", "musicbrainz_track_id", "VARCHAR(64) NULL");
    await ensureColumn(this.pool, "media_tracks", "has_embedded_artwork", "BOOLEAN NOT NULL DEFAULT FALSE");
    await ensureColumn(this.pool, "media_tracks", "local_artwork_path", "TEXT NULL");
    await ensureColumn(this.pool, "media_tracks", "music_tags_read", "BOOLEAN NOT NULL DEFAULT FALSE");
    await ensureIndex(this.pool, "media_tracks", "idx_media_tracks_artist", "INDEX idx_media_tracks_artist (collection, artist_id)");

    this.initialized = true;
    logger.info(`[index] MySQL index store ready host=${this.config.host} database=${this.config.database}`);
  }

  async loadTvCollection(collection) {
    const [showRows] = await this.pool.execute(
      "SELECT id, name, path FROM media_shows WHERE collection = ? ORDER BY name",
      [collection]
    );
    const [seasonRows] = await this.pool.execute(
      "SELECT show_id, season, name FROM media_seasons WHERE collection = ? ORDER BY season",
      [collection]
    );
    const [episodeRows] = await this.pool.execute(
      "SELECT id, show_id, show_name, season, episode, title, filename, file_path, added_at_ms, mtime_ms, size_bytes FROM media_episodes WHERE collection = ? ORDER BY season, episode, filename",
      [collection]
    );
    const movieCollection = await this.loadMovieCollection(collection);

    const episodesById = {};
    const seasonsByShow = new Map();

    for (const row of seasonRows) {
      const seasons = seasonsByShow.get(row.show_id) || [];
      seasons.push({
        season: row.season,
        name: row.name,
        episodes: []
      });
      seasonsByShow.set(row.show_id, seasons);
    }

    for (const row of episodeRows) {
      const episode = {
        id: row.id,
        showId: row.show_id,
        showName: row.show_name,
        season: row.season,
        episode: row.episode,
        title: row.title,
        filename: row.filename,
        filePath: row.file_path,
        addedAtMs: numberOrNull(row.added_at_ms),
        mtimeMs: numberOrNull(row.mtime_ms),
        sizeBytes: numberOrNull(row.size_bytes)
      };
      episodesById[episode.id] = episode;

      const seasons = seasonsByShow.get(episode.showId) || [];
      let season = seasons.find((entry) => entry.season === episode.season);
      if (!season) {
        season = { season: episode.season || 0, name: `Season ${episode.season || 0}`, episodes: [] };
        seasons.push(season);
        seasonsByShow.set(episode.showId, seasons);
      }
      season.episodes.push(episode);
    }

    return {
      shows: showRows.map((row) => ({
        id: row.id,
        name: row.name,
        path: row.path,
        seasons: (seasonsByShow.get(row.id) || [])
          .map((season) => ({
            ...season,
            episodes: season.episodes.sort(sortEpisodes)
          }))
          .sort((a, b) => a.season - b.season)
      })),
      items: movieCollection.items,
      byId: movieCollection.byId,
      episodesById
    };
  }

  async loadMovieCollection(collection) {
    const [rows] = await this.pool.execute(
      "SELECT id, title, release_year, filename, folder, file_path, added_at_ms, mtime_ms, size_bytes FROM media_movies WHERE collection = ? ORDER BY title, release_year",
      [collection]
    );

    const items = rows.map((row) => ({
      id: row.id,
      title: row.title,
      year: row.release_year,
      filename: row.filename,
      folder: row.folder,
      filePath: row.file_path,
      addedAtMs: numberOrNull(row.added_at_ms),
      mtimeMs: numberOrNull(row.mtime_ms),
      sizeBytes: numberOrNull(row.size_bytes)
    }));
    const byId = Object.fromEntries(items.map((movie) => [movie.id, movie]));

    return { items, byId };
  }

  async loadMusicCollection(collection) {
    const [artistRows] = await this.pool.execute(
      "SELECT id, name, path, musicbrainz_artist_id FROM media_artists WHERE collection = ? ORDER BY name",
      [collection]
    );
    const [albumRows] = await this.pool.execute(
      "SELECT id, artist_id, name, release_year, path, local_artwork_path, has_embedded_artwork, musicbrainz_release_id, musicbrainz_release_group_id FROM media_albums WHERE collection = ? ORDER BY release_year, name",
      [collection]
    );
    const [trackRows] = await this.pool.execute(
      `SELECT id, artist_id, artist_name, album_id, album_name, release_year, disc_number, disc_total,
              track_number, track_total, title, filename, file_path, added_at_ms, mtime_ms, size_bytes,
              artists_json, album_artist, compilation, musicbrainz_artist_ids_json, musicbrainz_album_artist_id,
              musicbrainz_release_id, musicbrainz_release_group_id, musicbrainz_recording_id, musicbrainz_track_id,
              has_embedded_artwork, local_artwork_path, music_tags_read
       FROM media_tracks WHERE collection = ? ORDER BY disc_number, track_number, filename`,
      [collection]
    );
    const albumsByArtist = new Map();
    const albumsById = new Map();
    const tracksById = {};

    for (const row of albumRows) {
      const album = {
        id: row.id,
        name: row.name,
        year: row.release_year,
        path: row.path,
        localArtworkPath: row.local_artwork_path || null,
        hasEmbeddedArtwork: Boolean(row.has_embedded_artwork),
        musicBrainzReleaseId: row.musicbrainz_release_id || null,
        musicBrainzReleaseGroupId: row.musicbrainz_release_group_id || null,
        tracks: []
      };
      const albums = albumsByArtist.get(row.artist_id) || [];
      albums.push(album);
      albumsByArtist.set(row.artist_id, albums);
      albumsById.set(row.id, album);
    }
    for (const row of trackRows) {
      const track = {
        id: row.id,
        artistId: row.artist_id,
        artistName: row.artist_name,
        albumId: row.album_id,
        albumName: row.album_name,
        year: row.release_year,
        disc: row.disc_number,
        discTotal: row.disc_total,
        track: row.track_number,
        trackTotal: row.track_total,
        title: row.title,
        artists: jsonArray(row.artists_json),
        albumArtist: row.album_artist || row.artist_name,
        compilation: Boolean(row.compilation),
        musicBrainzArtistIds: jsonArray(row.musicbrainz_artist_ids_json),
        musicBrainzAlbumArtistId: row.musicbrainz_album_artist_id || null,
        musicBrainzReleaseId: row.musicbrainz_release_id || null,
        musicBrainzReleaseGroupId: row.musicbrainz_release_group_id || null,
        musicBrainzRecordingId: row.musicbrainz_recording_id || null,
        musicBrainzTrackId: row.musicbrainz_track_id || null,
        hasEmbeddedArtwork: Boolean(row.has_embedded_artwork),
        localArtworkPath: row.local_artwork_path || null,
        musicTagsRead: Boolean(row.music_tags_read),
        filename: row.filename,
        filePath: row.file_path,
        addedAtMs: numberOrNull(row.added_at_ms),
        mtimeMs: numberOrNull(row.mtime_ms),
        sizeBytes: numberOrNull(row.size_bytes)
      };
      tracksById[track.id] = track;
      const album = albumsById.get(track.albumId);
      if (album) {
        album.tracks.push(track);
      }
    }

    return {
      artists: artistRows.map((row) => ({
        id: row.id,
        name: row.name,
        path: row.path,
        musicBrainzArtistId: row.musicbrainz_artist_id || null,
        albums: albumsByArtist.get(row.id) || []
      })),
      tracksById
    };
  }

  async insertTvCollection(connection, collection, tvIndex) {
    const shows = [];
    const seasons = [];
    const episodes = [];

    for (const show of tvIndex.shows) {
      shows.push([collection, show.id, show.name, show.path]);
      const seasonsByNumber = new Map();
      for (const season of show.seasons) {
        const seasonNumber = season.season || 0;
        if (!seasonsByNumber.has(seasonNumber)) {
          seasonsByNumber.set(seasonNumber, [collection, show.id, seasonNumber, season.name]);
        }
        for (const episode of season.episodes) {
          episodes.push([
            collection,
            episode.id,
            episode.showId,
            episode.showName,
            episode.season,
            episode.episode,
            episode.title,
            episode.filename,
            episode.filePath,
            episode.addedAtMs || null,
            episode.mtimeMs || null,
            episode.sizeBytes ?? null
          ]);
        }
      }
      seasons.push(...seasonsByNumber.values());
    }

    await bulkInsert(connection, "media_shows", ["collection", "id", "name", "path"], shows);
    await bulkInsert(connection, "media_seasons", ["collection", "show_id", "season", "name"], seasons);
    await bulkInsert(connection, "media_episodes", ["collection", "id", "show_id", "show_name", "season", "episode", "title", "filename", "file_path", "added_at_ms", "mtime_ms", "size_bytes"], episodes);
    await this.insertMovieCollection(connection, collection, {
      items: tvIndex.items || []
    });
  }

  async insertMovieCollection(connection, collection, movieIndex) {
    const rows = movieIndex.items.map((movie) => [
      collection,
      movie.id,
      movie.title,
      movie.year,
      movie.filename,
      movie.folder,
      movie.filePath,
      movie.addedAtMs || null,
      movie.mtimeMs || null,
      movie.sizeBytes ?? null
    ]);

    await bulkInsert(connection, "media_movies", ["collection", "id", "title", "release_year", "filename", "folder", "file_path", "added_at_ms", "mtime_ms", "size_bytes"], rows);
  }

  async insertMusicCollection(connection, collection, musicIndex) {
    const artists = [];
    const albums = [];
    const tracks = [];
    for (const artist of musicIndex.artists || []) {
      artists.push([collection, artist.id, artist.name, artist.path, artist.musicBrainzArtistId || null]);
      for (const album of artist.albums || []) {
        albums.push([collection, album.id, artist.id, album.name, album.year, album.path,
          album.localArtworkPath || null, album.hasEmbeddedArtwork ? 1 : 0,
          album.musicBrainzReleaseId || null, album.musicBrainzReleaseGroupId || null]);
        for (const track of album.tracks || []) {
          tracks.push([
            collection, track.id, artist.id, track.artistName || artist.name, album.id, album.name, album.year,
            track.disc, track.track, track.title, track.filename, track.filePath,
            track.addedAtMs || null, track.mtimeMs || null, track.sizeBytes ?? null,
            track.discTotal || null, track.trackTotal || null, JSON.stringify(track.artists || []),
            track.albumArtist || artist.name, track.compilation ? 1 : 0,
            JSON.stringify(track.musicBrainzArtistIds || []), track.musicBrainzAlbumArtistId || null,
            track.musicBrainzReleaseId || null, track.musicBrainzReleaseGroupId || null,
            track.musicBrainzRecordingId || null, track.musicBrainzTrackId || null,
            track.hasEmbeddedArtwork ? 1 : 0, track.localArtworkPath || null, track.musicTagsRead ? 1 : 0
          ]);
        }
      }
    }
    await bulkInsert(connection, "media_artists", ["collection", "id", "name", "path", "musicbrainz_artist_id"], artists);
    await bulkInsert(connection, "media_albums", ["collection", "id", "artist_id", "name", "release_year", "path", "local_artwork_path", "has_embedded_artwork", "musicbrainz_release_id", "musicbrainz_release_group_id"], albums);
    await bulkInsert(connection, "media_tracks", ["collection", "id", "artist_id", "artist_name", "album_id", "album_name", "release_year", "disc_number", "track_number", "title", "filename", "file_path", "added_at_ms", "mtime_ms", "size_bytes", "disc_total", "track_total", "artists_json", "album_artist", "compilation", "musicbrainz_artist_ids_json", "musicbrainz_album_artist_id", "musicbrainz_release_id", "musicbrainz_release_group_id", "musicbrainz_recording_id", "musicbrainz_track_id", "has_embedded_artwork", "local_artwork_path", "music_tags_read"], tracks);
  }
}

async function ensureColumn(pool, table, column, definition) {
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS count
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = ?
       AND COLUMN_NAME = ?`,
    [table, column]
  );

  if (Number(rows[0].count) > 0) {
    return;
  }

  await pool.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

async function ensureIndex(pool, table, indexName, definition) {
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS count
     FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = ?
       AND INDEX_NAME = ?`,
    [table, indexName]
  );
  if (Number(rows[0].count) > 0) {
    return;
  }
  await pool.execute(`ALTER TABLE ${table} ADD ${definition}`);
}

async function bulkInsert(connection, table, columns, rows) {
  if (rows.length === 0) {
    return;
  }

  await connection.query(
    `INSERT INTO ${table} (${columns.join(", ")}) VALUES ?`,
    [rows]
  );
}

function toIsoString(value) {
  if (value instanceof Date) {
    return value.toISOString();
  }

  return new Date(value).toISOString();
}

function numberOrNull(value) {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function fileIdentityFromRow(row) {
  return {
    id: row.id,
    filePath: row.file_path,
    addedAtMs: numberOrNull(row.added_at_ms),
    mtimeMs: numberOrNull(row.mtime_ms),
    sizeBytes: numberOrNull(row.size_bytes)
  };
}

function collectionTables(type) {
  if (type === "tv") {
    return ["media_episodes", "media_seasons", "media_shows", "media_movies"];
  }
  if (type === "music") {
    return ["media_tracks", "media_albums", "media_artists"];
  }
  return ["media_movies"];
}

function movieFromRow(row) {
  return {
    id: row.id,
    title: row.title,
    year: row.release_year,
    filename: row.filename,
    folder: row.folder,
    filePath: row.file_path,
    addedAtMs: numberOrNull(row.added_at_ms),
    mtimeMs: numberOrNull(row.mtime_ms)
  };
}

function episodeFromRow(row) {
  return {
    id: row.id,
    showId: row.show_id,
    showName: row.show_name,
    season: row.season,
    episode: row.episode,
    title: row.title,
    filename: row.filename,
    filePath: row.file_path,
    addedAtMs: numberOrNull(row.added_at_ms),
    mtimeMs: numberOrNull(row.mtime_ms)
  };
}

function trackFromRow(row) {
  return {
    id: row.id,
    artistId: row.artist_id,
    artistName: row.artist_name,
    albumId: row.album_id,
    albumName: row.album_name,
    year: row.release_year,
    disc: row.disc_number,
    discTotal: row.disc_total,
    track: row.track_number,
    trackTotal: row.track_total,
    title: row.title,
    artists: jsonArray(row.artists_json),
    albumArtist: row.album_artist || row.artist_name,
    compilation: Boolean(row.compilation),
    musicBrainzArtistIds: jsonArray(row.musicbrainz_artist_ids_json),
    musicBrainzAlbumArtistId: row.musicbrainz_album_artist_id || null,
    musicBrainzReleaseId: row.musicbrainz_release_id || null,
    musicBrainzReleaseGroupId: row.musicbrainz_release_group_id || null,
    musicBrainzRecordingId: row.musicbrainz_recording_id || null,
    musicBrainzTrackId: row.musicbrainz_track_id || null,
    hasEmbeddedArtwork: Boolean(row.has_embedded_artwork),
    localArtworkPath: row.local_artwork_path || null,
    musicTagsRead: Boolean(row.music_tags_read),
    filename: row.filename,
    filePath: row.file_path,
    addedAtMs: numberOrNull(row.added_at_ms),
    mtimeMs: numberOrNull(row.mtime_ms),
    sizeBytes: numberOrNull(row.size_bytes)
  };
}

function showFromRows(row, seasonRows, episodeRows) {
  const episodesBySeason = new Map();
  for (const episodeRow of episodeRows) {
    const episode = episodeFromRow(episodeRow);
    const episodes = episodesBySeason.get(episode.season) || [];
    episodes.push(episode);
    episodesBySeason.set(episode.season, episodes);
  }
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    seasons: seasonRows.map((season) => ({
      season: season.season,
      name: season.name,
      episodes: episodesBySeason.get(season.season) || []
    }))
  };
}

function albumsFromRows(albumRows, trackRows) {
  const tracksByAlbum = new Map();
  for (const row of trackRows) {
    const track = trackFromRow(row);
    const tracks = tracksByAlbum.get(track.albumId) || [];
    tracks.push(track);
    tracksByAlbum.set(track.albumId, tracks);
  }
  return albumRows.map((row) => ({
    id: row.id,
    name: row.name,
    year: row.release_year,
    path: row.path,
    localArtworkPath: row.local_artwork_path || null,
    hasEmbeddedArtwork: Boolean(row.has_embedded_artwork),
    musicBrainzReleaseId: row.musicbrainz_release_id || null,
    musicBrainzReleaseGroupId: row.musicbrainz_release_group_id || null,
    tracks: tracksByAlbum.get(row.id) || []
  }));
}

function jsonArray(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function showSummaryFromRow(row) {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    seasonCount: Number(row.season_count) || 0,
    episodeCount: Number(row.episode_count) || 0,
    addedAtMs: numberOrNull(row.added_at_ms) || 0,
    metadataId: row.metadata_id || null
  };
}

function artistSummaryFromRow(row) {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    albumCount: Number(row.album_count) || 0,
    trackCount: Number(row.track_count) || 0,
    addedAtMs: numberOrNull(row.added_at_ms) || 0,
    metadataId: row.metadata_id || null
  };
}

function albumSummaryFromRow(row) {
  return {
    id: row.id,
    artistId: row.artist_id,
    artistName: row.artist_name,
    name: row.name,
    year: row.release_year,
    path: row.path,
    trackCount: Number(row.track_count) || 0,
    addedAtMs: numberOrNull(row.added_at_ms) || 0,
    metadataId: row.metadata_id || null
  };
}

function tokenWhere(columns, tokens) {
  if (tokens.length === 0) {
    return { sql: "1 = 0", params: [] };
  }
  return {
    sql: tokens.map(() => `(${columns.map((column) => `${apostropheInsensitiveSql(column)} LIKE ?`).join(" OR ")})`).join(" AND "),
    params: tokens.flatMap((token) => columns.map(() => `%${token}%`))
  };
}

function apostropheInsensitiveSql(column) {
  return `LOWER(REPLACE(REPLACE(REPLACE(REPLACE(${column}, CHAR(39), ''), '’', ''), '‘', ''), 'ʼ', ''))`;
}

function idClause(ids, column = "id") {
  const values = [...new Set((ids || []).filter(Boolean))].slice(0, 1000);
  if (values.length === 0) {
    return { sql: "", params: [] };
  }
  return {
    sql: ` OR ${column} IN (${values.map(() => "?").join(", ")})`,
    params: values
  };
}

function sortEpisodes(a, b) {
  return (a.season || 0) - (b.season || 0) || (a.episode || 0) - (b.episode || 0) || a.filename.localeCompare(b.filename);
}

module.exports = { MysqlIndexStore };
