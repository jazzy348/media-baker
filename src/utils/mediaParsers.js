const crypto = require("crypto");
const path = require("path");

const VIDEO_EXTENSIONS = new Set([".mp4", ".mkv", ".mov", ".m4v", ".avi", ".webm"]);
const AUDIO_EXTENSIONS = new Set([".mp3", ".m4a", ".aac", ".ogg", ".opus", ".flac", ".wav", ".wma", ".aif", ".aiff"]);
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".avif", ".heic", ".heif"]);
const SUBTITLE_EXTENSIONS = [".srt", ".ass", ".ssa", ".vtt"];

function createId(value) {
  return crypto.createHash("sha1").update(value).digest("hex").slice(0, 16);
}

function isVideoFile(filePath) {
  const filename = path.basename(filePath).toLowerCase();
  if (filename.includes(".media-baker-live.tmp.") || filename.includes(".media-baker.tmp.")) {
    return false;
  }
  return VIDEO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function isAudioFile(filePath) {
  return AUDIO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function isImageFile(filePath) {
  return IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function parseMusicFile(libraryPath, filePath) {
  const relativeParts = path.relative(libraryPath, filePath).split(path.sep).filter(Boolean);
  const directoryParts = relativeParts.slice(0, -1);
  const filename = path.basename(filePath, path.extname(filePath));
  const trackMatch = filename.match(/^\s*(?:(\d{1,2})[-_.])?(\d{1,3})(?:\s*[-_.]\s*|\s+)(.+)$/);
  const artist = directoryParts.length > 0 ? directoryParts[0] : "Unknown Artist";
  const deepestDirectory = directoryParts.length >= 2 ? directoryParts[directoryParts.length - 1] : "Unknown Album";
  const discFolder = deepestDirectory.match(/^(?:cd|disc|disk)\s*0*(\d+)$/i);
  const albumFolder = discFolder && directoryParts.length >= 2
    ? directoryParts[directoryParts.length - 2]
    : deepestDirectory;
  const album = parseMovieFolder(albumFolder);

  return {
    artist: cleanReleaseName(artist),
    album: album.title,
    year: album.year,
    disc: discFolder
      ? Number.parseInt(discFolder[1], 10)
      : trackMatch && trackMatch[1] ? Number.parseInt(trackMatch[1], 10) : 1,
    track: trackMatch ? Number.parseInt(trackMatch[2], 10) : null,
    title: cleanReleaseName(trackMatch ? trackMatch[3] : filename)
  };
}

function parseEpisodeFile(filePath) {
  const filename = path.basename(filePath, path.extname(filePath));
  const match = episodeMatch(filename);
  const parsedTitle = match ? cleanEpisodeTitle(filename.slice(match.index + match[0].length)) : "";

  return {
    season: match ? match.season : null,
    episode: match ? match.episode : null,
    title: match ? parsedTitle || defaultEpisodeTitle(match) : cleanReleaseName(filename),
    showName: match ? cleanShowName(filename.slice(0, match.index)) : null,
    matchType: match ? match.type : null
  };
}

function episodeMatch(filename) {
  const patterns = [
    { regex: /\bS\s*(\d{1,4})[\s._-]*E\s*(\d{1,3})\b/i, type: "seasonEpisode" },
    { regex: /(?:^|[\s._-])(\d{1,2})x(\d{1,3})(?=$|[\s._-])/i, type: "seasonEpisode" },
    { regex: /\bSeason\s*(\d{1,4})\s*(?:Episode|Ep)\s*(\d{1,3})\b/i, type: "seasonEpisode" },
    { regex: /\b((?:19|20)\d{2})[-_. ](\d{2})[-_. ](\d{2})(?:[ T_-]+\d{2}(?:[-_. :]\d{2}){1,2})?/i, type: "datedEpisode", dated: true },
    { regex: /(?:^|[\s._-])[-_][_\s-]*(\d{1,3})(?=$|[\s._\-[\(])/i, type: "animeNumber", season: 1 },
    { regex: /\bOVA\s*0*(\d{1,3})\b/i, type: "ova", season: 0 },
    {
      regex: /^(?:(?:creditless|non[\s._-]*credit(?:ed)?|nc)[\s._-]*)?(?:op|opening)(?:[\s._-]*0*(\d{1,3}))?(?:[\s._-]*v\d+)?$/i,
      type: "specialFeature",
      season: 0,
      defaultEpisode: 1,
      kind: "Opening"
    },
    {
      regex: /^(?:(?:creditless|non[\s._-]*credit(?:ed)?|nc)[\s._-]*)?(?:ed|ending)(?:[\s._-]*0*(\d{1,3}))?(?:[\s._-]*v\d+)?$/i,
      type: "specialFeature",
      season: 0,
      defaultEpisode: 1,
      kind: "Ending"
    }
  ];

  for (const pattern of patterns) {
    const match = filename.match(pattern.regex);
    if (match) {
      if (pattern.dated) {
        const month = Number.parseInt(match[2], 10);
        const day = Number.parseInt(match[3], 10);
        if (month < 1 || month > 12 || day < 1 || day > 31) {
          continue;
        }
      }
      return normalizeEpisodeMatch(match, pattern);
    }
  }

  return null;
}

function normalizeEpisodeMatch(match, pattern) {
  if (!match[0][0].match(/\d/)) {
    match.index += match[0].length - match[0].trimStart().length;
    match[0] = match[0].trimStart();
  }

  const season = pattern.season === undefined ? Number.parseInt(match[1], 10) : pattern.season;
  const episode = pattern.dated
    ? Number.parseInt(`${match[2]}${match[3]}`, 10)
    : Number.parseInt(pattern.season === undefined ? match[2] : match[1] || pattern.defaultEpisode, 10);
  return {
    index: match.index,
    0: match[0],
    season,
    episode,
    type: pattern.type,
    kind: pattern.kind || null,
    month: pattern.dated ? Number.parseInt(match[2], 10) : null,
    day: pattern.dated ? Number.parseInt(match[3], 10) : null
  };
}

function parseMovieFolder(folderName) {
  const normalized = normalizeSeparators(folderName);
  const wrappedYear = normalized.match(/^(.+?)\s*(?:\(((?:19|20)\d{2})\)|\[((?:19|20)\d{2})\])/);
  if (wrappedYear) {
    return {
      title: cleanReleaseName(wrappedYear[1]),
      year: Number.parseInt(wrappedYear[2] || wrappedYear[3], 10)
    };
  }

  const leadingYear = normalized.match(/^(?:\(((?:19|20)\d{2})\)|\[((?:19|20)\d{2})\]|((?:19|20)\d{2}))(?:\s*[-:]\s*|\s+)(.+)$/);
  if (leadingYear) {
    const year = leadingYear[1] || leadingYear[2] || leadingYear[3];
    return {
      title: cleanReleaseName(leadingYear[4]),
      year: Number.parseInt(year, 10)
    };
  }

  const match = normalized.match(/^(.*?)(?:\s+|\[|\()((?:19|20)\d{2})(?:\)|\]|\s+|$)/);
  const year = match ? match[2] : null;

  return {
    title: cleanReleaseName(match ? match[1] : folderName),
    year: year ? Number.parseInt(year, 10) : null
  };
}

function cleanEpisodeTitle(value) {
  const title = cleanReleaseName(String(value || "")
    .replace(/^[\s._-]+/, "")
    .replace(/\[[^\]]+\]$/g, "")
    .replace(/\([^)]+\)$/g, ""));
  return isReleaseOnlyTitle(title) ? "" : title;
}

function cleanShowName(value) {
  return cleanReleaseName(String(value || "")
    .replace(/^\[[^\]]+\]/, "")
    .replace(/(?:www\.)?[^.\s]+\.com\s*[-_]\s*/i, "")
    .replace(/[\s._-]+$/g, ""));
}

function cleanReleaseName(value) {
  const normalized = normalizeSeparators(value)
    .replace(/^\[[^\]]+\]\s*/, "")
    .replace(/\b(?:1080p|720p|480p|2160p|4k|uhd|hdr|webrip|web-dl|web|bluray|brrip|bdrip|dvdrip|hdtv|x264|x265|h264|h265|hevc|av1|aac|ac3|ddp5|dual audio|multi subs|10bit|8bit)\b.*$/i, "")
    .replace(/\[[^\]]+\]/g, " ")
    .replace(/\([^)]+\)$/g, " ")
    .replace(/^[\s._-]+|[\s._-]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  return normalized || normalizeSeparators(value).trim() || String(value || "").trim();
}

function defaultEpisodeTitle(match) {
  if (match.type === "specialFeature") {
    return match.episode > 1 ? `${match.kind} ${match.episode}` : match.kind;
  }
  if (match.type === "ova") {
    return `OVA ${String(match.episode).padStart(2, "0")}`;
  }
  if (match.type === "datedEpisode") {
    return `Episode ${String(match.month).padStart(2, "0")}-${String(match.day).padStart(2, "0")}`;
  }

  return `Episode ${String(match.episode).padStart(2, "0")}`;
}

function isReleaseOnlyTitle(value) {
  const text = String(value || "").trim();
  return !text
    || /^[()[\]\s._-]+$/.test(text)
    || /^(?:1080p|720p|480p|2160p|web|webrip|web-dl|bluray|brrip|hdtv|x264|x265|h264|h265|hevc|av1)\b/i.test(text);
}

function normalizeSeparators(value) {
  return String(value || "")
    .replace(/[._]+/g, " ")
    .replace(/\s+-\s+/g, " - ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeAudioPreference(value, fallback) {
  const selected = String(value || fallback || "english").toLowerCase();
  if (["japanese", "jpn", "ja"].includes(selected)) {
    return "japanese";
  }
  if (["english", "eng", "en"].includes(selected)) {
    return "english";
  }

  return selected;
}

module.exports = {
  SUBTITLE_EXTENSIONS,
  createId,
  isAudioFile,
  isImageFile,
  isVideoFile,
  normalizeAudioPreference,
  parseEpisodeFile,
  parseMusicFile,
  parseMovieFolder
};
