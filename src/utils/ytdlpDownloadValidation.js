const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const DOWNLOAD_STAGING_DIRECTORY = ".media-baker-downloads";
const VALIDATION_MARKER = "__MEDIA_BAKER_VALIDATING__";
const VALIDATION_FAILURE_FILE = "validation-failure.json";

function validateDownload(id, filePath) {
  const { MEDIA_BAKER_VERIFY_STAGE: stage, MEDIA_BAKER_VERIFY_FFMPEG: ffmpeg } = process.env;
  const relativePath = path.relative(stage, filePath);
  if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    return;
  }

  console.log(VALIDATION_MARKER);
  try {
    execFileSync(ffmpeg, [
      "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror",
      "-err_detect", "explode", "-threads", "2", "-i", filePath,
      "-map", "0:v?", "-map", "0:a?", "-f", "null", "-"
    ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" });
  } catch (err) {
    const message = String(err.stderr || err.message).trim().split(/\r?\n/)[0];
    if (Number.isInteger(err.status)) {
      fs.writeFileSync(path.join(stage, VALIDATION_FAILURE_FILE), JSON.stringify({ id, message }));
    }
    console.error(`Media Baker could not validate the download: ${message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  validateDownload(process.argv[2], process.argv[3]);
}

module.exports = { DOWNLOAD_STAGING_DIRECTORY, VALIDATION_MARKER, VALIDATION_FAILURE_FILE };
