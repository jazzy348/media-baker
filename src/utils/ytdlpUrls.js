const { httpError } = require("./httpErrors");

function validInputUrl(value) {
  const supplied = String(value || "").trim();
  const markdownLink = supplied.match(/^\[[^\]]*\]\((https?:\/\/[^\s)]+)\)$/i);
  const inputUrl = markdownLink ? markdownLink[1] : supplied.replace(/^<(https?:\/\/[^>]+)>$/i, "$1");
  let parsed;
  try {
    parsed = new URL(inputUrl);
  } catch (err) {
    throw httpError(400, "A valid http(s) URL is required.");
  }
  if (!isHttpUrl(parsed)) {
    throw httpError(400, "A valid http(s) URL is required.");
  }
  return parsed.toString();
}

function isYoutubeUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^www\./, "");
    return isHttpUrl(url) && (host === "youtube.com" || host === "youtu.be" || host.endsWith(".youtube.com"));
  } catch (err) {
    return false;
  }
}

function isHttpUrl(url) {
  return url.protocol === "http:" || url.protocol === "https:";
}

module.exports = { isYoutubeUrl, validInputUrl };
