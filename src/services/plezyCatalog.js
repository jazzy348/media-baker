const { httpError } = require("../utils/httpErrors");

const TICKS = 10000000;

// Media IDs are only unique within a library. Keep the library and item kind
// in the ID so a single lookup never needs to scan the entire catalogue.
function view(library) {
  return {
    Id: Buffer.from(library.key).toString("base64url"),
    Name: library.title,
    Type: "CollectionFolder",
    CollectionType: library.type === "tv" ? "tvshows" : "movies"
  };
}

function identify(libraries, id) {
  const [key, type, mediaId, season, ...extra] = String(id).split(".");
  const library = libraries.find((entry) => view(entry).Id === key);
  const validType = library && (library.type === "movies" ? type === "Movie" : ["Series", "Season", "Episode"].includes(type));
  if (!library || extra.length || (type !== undefined && (
    !validType || !/^[0-9a-f]{16}$/.test(mediaId) ||
    (type === "Season" ? !/^\d+$/.test(season) : season !== undefined)
  ))) throw httpError(404, "Item not found");
  return { library, type, mediaId, season: Number(season) };
}

async function resolve(mediaIndex, libraries, id) {
  const { library, type, mediaId, season } = identify(libraries, id);
  let item;
  let show;
  if (type === "Movie") item = await mediaIndex.getMovie(mediaId, library.key);
  if (type === "Episode") item = await mediaIndex.getEpisode(mediaId, library.key);
  if (type === "Series" || type === "Season") {
    show = await mediaIndex.getShow(mediaId, library.key);
    item = type === "Season" ? show?.seasons.find((s) => s.season === season) : show;
  }
  if (!item) throw httpError(404, "Item not found");
  return { library, type, item, show };
}

function userData(state) {
  const played = state?.status === "watched";
  return {
    Played: played,
    PlayCount: played ? 1 : 0,
    PlaybackPositionTicks: (state?.resumeSeconds || 0) * TICKS,
    LastPlayedDate: state?.updatedAt
  };
}

function source(id, duration) {
  return { Id: id, Container: "m3u8", SupportsDirectPlay: true, RunTimeTicks: duration };
}

function describe({ library, type, item, show }, metadata, state) {
  const root = view(library).Id;
  const seriesId = root + ".Series." + (show?.id || item.showId);
  const seasonId = root + ".Season." + (show?.id || item.showId) + "." + item.season;
  const id = type === "Season" ? seasonId : root + "." + type + "." + item.id;
  const dto = {
    Id: id, Type: type, ParentId: root,
    Name: item.name || item.title,
    ImageTags: { Primary: String(item.mtimeMs || 1) },
    UserData: userData(state)
  };
  if (metadata?.available) {
    if (type !== "Episode") dto.Name = metadata.title || dto.Name;
    dto.Overview = metadata.overview;
  }
  const year = Number(metadata?.releaseYear || item.year);
  if (year) dto.ProductionYear = year;
  if (item.addedAtMs) dto.DateCreated = new Date(item.addedAtMs).toISOString();
  if (type === "Series") {
    dto.ChildCount = item.seasons.length;
    return dto;
  }
  if (type === "Season" || type === "Episode") {
    dto.SeriesId = seriesId;
    dto.SeriesName = show?.name || item.showName;
    dto.SeriesPrimaryImageTag = "1";
    if (type === "Season") {
      dto.Name ||= "Season " + item.season;
      dto.ParentId = seriesId;
      dto.IndexNumber = item.season;
      dto.ChildCount = item.episodes.length;
      return dto;
    }
    dto.ParentId = dto.SeasonId = seasonId;
    dto.SeasonName = "Season " + item.season;
    dto.SeasonPrimaryImageTag = "1";
    dto.ParentIndexNumber = item.season;
    dto.IndexNumber = item.episode;
  }
  dto.MediaType = "Video";
  if (state?.durationSeconds) dto.RunTimeTicks = Math.round(state.durationSeconds * TICKS);
  dto.MediaSources = [source(id, dto.RunTimeTicks)];
  return dto;
}

function leaves({ type, item }) {
  if (type === "Series") return item.seasons.flatMap((season) => season.episodes);
  if (type === "Season") return item.episodes;
  return [item];
}

async function describeRows({ metadata, progress }, user, rows) {
  const refs = rows.filter((r) => r.item.id).map(({ library, item }) => ({
    mediaType: library.key, mediaId: item.id
  }));
  const progressRefs = rows.filter((row) => row.library.trackProgress !== false)
    .flatMap((row) => leaves(row).map((item) => ({ mediaType: row.library.key, mediaId: item.id })));
  const [details, states] = await Promise.all([
    metadata.getCachedForMediaItems(refs),
    progress.getMany(user.id, progressRefs)
  ]);
  return rows.map((row) => {
    const key = row.library.key + ":" + row.item.id;
    const dto = describe(row, details.get(key), states.get(key));
    if (row.type === "Season" || row.type === "Series") {
      const episodes = leaves(row);
      const remaining = episodes.filter((item) => states.get(row.library.key + ":" + item.id)?.status !== "watched");
      dto.UserData.UnplayedItemCount = remaining.length;
      dto.UserData.Played = episodes.length > 0 && remaining.length === 0;
      dto.RecursiveItemCount = episodes.length;
      const added = episodes.reduce((latest, item) => Math.max(latest, item.addedAtMs || 0), 0);
      if (added) dto.DateCreated = new Date(added).toISOString();
    }
    return dto;
  });
}

async function browse(services, user, libraries, query, mode) {
  const { mediaIndex, progress } = services;
  const parentId = query.SeasonId || query.seriesId || query.ParentId;
  const parent = parentId && identify(libraries, parentId);
  const scope = parent ? [parent.library] : libraries;
  if (mode === "resume" || mode === "next") {
    const cards = await progress.onDeck(mediaIndex, services.metadata, null, "authToken", scope.map((l) => l.key), user.id);
    return cards.filter((card) => card.onDeckReason === mode && (!parent?.mediaId || parent.mediaId === card.showId))
      .map((item) => describe({
        library: scope.find((l) => l.key === item.mediaType),
        type: item.showId ? "Episode" : "Movie", item
      }, null, item.progress));
  }

  const types = query.IncludeItemTypes?.split(",") || (parent?.type === "Series" ? ["Season"]
    : parent?.type === "Season" ? ["Episode"] : ["Movie", "Series"]);
  const rows = [];
  for (const library of scope) {
    if (library.type === "movies") {
      if (!types.includes("Movie")) continue;
      for (const item of await mediaIndex.listMovies(library.key)) rows.push({ library, item, type: "Movie" });
      continue;
    }
    if (!types.some((type) => ["Series", "Season", "Episode"].includes(type))) continue;
    const shows = parent?.mediaId ? [await mediaIndex.getShow(parent.mediaId, library.key)]
      : (await mediaIndex.loadCollection(library.key, "tv")).shows;
    for (const show of shows) {
      if (!show) continue;
      if (types.includes("Series")) rows.push({ library, item: show, show, type: "Series" });
      for (const season of show.seasons) {
        if (parent?.type === "Season" && season.season !== parent.season) continue;
        if (types.includes("Season")) rows.push({ library, item: season, show, type: "Season" });
        if (types.includes("Episode")) {
          for (const item of season.episodes) rows.push({ library, item, show, type: "Episode" });
        }
      }
    }
  }
  const items = await describeRows(services, user, rows);
  const term = query.SearchTerm?.toLowerCase();
  const ids = query.Ids?.split(",");
  const years = query.Years?.split(",");
  const filters = query.Filters?.split(",") || [];
  const result = items.filter((item) =>
    (!term || item.Name.toLowerCase().includes(term)) &&
    (!ids || ids.includes(item.Id)) &&
    (!years || years.includes(String(item.ProductionYear))) &&
    (!query.NameStartsWith || item.Name.toLowerCase().startsWith(query.NameStartsWith.toLowerCase())) &&
    (!query.NameLessThan || item.Name.toUpperCase() < query.NameLessThan.toUpperCase()) &&
    (!filters.includes("IsPlayed") || item.UserData.Played) &&
    (!filters.includes("IsUnplayed") || !item.UserData.Played) &&
    !filters.includes("IsFavorite")
  );
  const sort = mode === "latest" ? "DateCreated" : query.SortBy?.split(",")[0];
  const direction = mode === "latest" || query.SortOrder?.split(",")[0] === "Descending" ? -1 : 1;
  const value = {
    SortName: (item) => item.Name,
    DateCreated: (item) => item.DateCreated,
    DateLastContentAdded: (item) => item.DateCreated,
    DatePlayed: (item) => item.UserData.LastPlayedDate,
    ProductionYear: (item) => item.ProductionYear
  };
  if (Object.hasOwn(value, sort)) {
    const collator = new Intl.Collator(undefined, { numeric: true });
    result.sort((a, b) => direction * collator.compare(value[sort](a) || "", value[sort](b) || ""));
  }
  return result;
}

function page(items, query) {
  const start = Math.max(0, Number(query.StartIndex) || 0);
  const limit = Math.max(0, Number(query.Limit ?? items.length));
  return { Items: items.slice(start, start + limit), TotalRecordCount: items.length, StartIndex: start };
}

module.exports = { view, identify, resolve, describeRows, browse, page, leaves, source, TICKS };
