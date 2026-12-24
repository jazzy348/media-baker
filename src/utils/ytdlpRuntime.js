const YTDLP_BASE_ARGS = ["--ignore-config"];

function ytdlpUrlArgs(options, url) {
  return [...YTDLP_BASE_ARGS, "--js-runtimes", `node:${process.execPath}`, ...options, "--", url];
}

module.exports = { YTDLP_BASE_ARGS, ytdlpUrlArgs };
