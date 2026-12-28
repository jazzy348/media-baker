const crypto = require("crypto");
const fs = require("fs/promises");
const { constants } = require("fs");
const path = require("path");
const logger = require("../utils/logger");
const { atomicWriteJson } = require("../utils/atomicFile");
const { httpError } = require("../utils/httpErrors");

class IptvRecordingService {
  constructor(config, iptv, ffmpeg, onCompleted) {
    this.config = config;
    this.iptv = iptv;
    this.ffmpeg = ffmpeg;
    this.onCompleted = onCompleted;
    this.storePath = path.join(config.iptv.cachePath, "recordings.json");
    this.records = new Map();
    this.active = new Map();
    this.operations = Promise.resolve();
    this.timer = null;
    this.ticking = false;
    this.stopping = false;
  }

  async init() {
    let records;
    try {
      records = JSON.parse(await fs.readFile(this.storePath, "utf8"));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      records = [];
    }
    this.records = new Map(records.map((record) => [record.id, record]));
    for (const record of records) {
      if (record.status !== "recording") continue;
      // A completed file may have been published just before the server stopped.
      let completed = false;
      try {
        completed = await fileExists(record.filePath);
      } catch (err) {
        logger.error(`[iptv-recording] recovery could not read output id=${record.id} message="${err.message}"`, err);
      }
      await removePartial(record);
      await this.save({ ...record, status: completed ? "completed" : "failed", error: completed ? null : "Recording was interrupted by a server restart." });
      if (completed) this.notifyCompleted(record.libraryKey);
    }
  }

  start() {
    this.timer = setInterval(() => this.runTick(), 1000);
    this.timer.unref?.();
    this.runTick();
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.timer);
    await this.enqueue(() => {
      for (const run of this.active.values()) {
        this.stopCapture(run, "Recording was interrupted by server shutdown.");
      }
    });
    await Promise.all([...this.active.values()].map((run) => run.completion));
  }

  available() {
    return this.config.iptv.enabled && Boolean(recordingLibrary(this.config));
  }

  list(user, isAdmin) {
    return [...this.records.values()].reverse().map((record) => publicRecording(record, user, isAdmin));
  }

  schedule(channelId, start, user, isAdmin) {
    return this.enqueue(async () => {
      const library = recordingLibrary(this.config);
      if (!this.config.iptv.enabled || !library) throw httpError(409, "Configure a recordings library in IPTV settings first.");
      const startMs = typeof start === "string" ? Date.parse(start) : NaN;
      const channel = this.iptv.channelForRecording(channelId);
      const programme = this.iptv.programmeForRecording(channelId, startMs);
      if (!channel || !programme) throw httpError(404, "Programme not found in the TV guide.");
      if (Date.parse(programme.stop) <= Date.now()) throw httpError(400, "This programme has already ended.");

      const existing = [...this.records.values()].find((record) => record.channelId === channelId && record.start === programme.start
        && ["scheduled", "recording", "completed"].includes(record.status));
      if (existing) return publicRecording(existing, user, isAdmin);

      try {
        await prepareLibrary(library);
      } catch (err) {
        logger.error(`[iptv-recording] library unavailable key=${library.key} message="${err.message}"`, err);
        throw httpError(409, "The recordings library is unavailable or is not writable.");
      }

      const record = {
        id: crypto.randomUUID(),
        userId: user.id,
        channelId,
        channelName: channel.name,
        title: programme.title,
        start: programme.start,
        stop: programme.stop,
        status: "scheduled",
        error: null
      };
      await this.save(record);
      return publicRecording(record, user, isAdmin);
    });
  }

  cancel(id, user, isAdmin) {
    return this.enqueue(async () => {
      const record = this.records.get(id);
      if (!record) throw httpError(404, "Recording not found.");
      if (record.userId !== user.id && !isAdmin) throw httpError(403, "Only the person who scheduled this recording or an administrator can cancel it.");
      if (record.status !== "scheduled") throw httpError(409, "Only scheduled recordings can be cancelled.");
      const cancelled = { ...record, status: "cancelled" };
      await this.save(cancelled);
      return publicRecording(cancelled, user, isAdmin);
    });
  }

  runTick() {
    if (this.ticking || this.stopping) return;
    this.ticking = true;
    this.enqueue(() => this.tick())
      .catch((err) => logger.error(`[iptv-recording] scheduler failed message="${err.message}"`, err))
      .finally(() => { this.ticking = false; });
  }

  async tick() {
    if (this.stopping) return;
    for (const run of this.active.values()) {
      if (run.result) {
        await this.finishCapture(run);
      } else if (Date.parse(run.record.stop) <= Date.now()) {
        this.stopCapture(run);
      }
    }
    for (const record of this.records.values()) {
      if (record.status !== "scheduled" || Date.parse(record.start) > Date.now()) continue;
      if (Date.parse(record.stop) <= Date.now()) {
        await this.fail(record, "The recording start was missed.");
        continue;
      }
      const library = recordingLibrary(this.config);
      if (!this.config.iptv.enabled || !library) {
        await this.fail(record, "IPTV or the recordings library is unavailable.");
        continue;
      }
      const channel = this.iptv.channelForRecording(record.channelId);
      if (!channel) {
        if (this.iptv.status().ready) await this.fail(record, "The channel is unavailable.");
        continue;
      }
      await this.startCapture(record, channel, library);
    }
  }

  async startCapture(record, channel, library) {
    const timestamp = record.start.replace(/:/g, "-").replace(/\.000Z$/, "Z");
    const filename = `${safeFilename(record.title, 70)} - ${safeFilename(record.channelName, 35)} - ${timestamp} - ${record.id.slice(0, 8)}.mkv`;
    const recording = { ...record, status: "recording", libraryKey: library.key, filePath: path.join(library.path, filename) };
    try {
      await prepareLibrary(library);
    } catch (err) {
      logger.error(`[iptv-recording] cannot open recordings library id=${record.id} message="${err.message}"`, err);
      await this.fail(record, "The recordings library could not be opened.");
      return;
    }
    await this.save(recording);
    const args = ["-hide_banner", "-loglevel", "error", "-n", "-fflags", "+genpts+discardcorrupt"];
    if (/^https?:\/\//i.test(channel.url)) {
      args.push("-rw_timeout", "15000000", "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "10");
    }
    args.push("-i", channel.url, "-map", "0:v:0?", "-map", "0:a?", "-c", "copy", "-metadata", `title=${record.title}`, "-f", "matroska", `${recording.filePath}.part`);
    let child;
    try {
      child = this.ffmpeg.spawn(args, { stdin: "pipe" });
    } catch (err) {
      await this.fail(recording, "FFmpeg could not start the recording.");
      return;
    }
    const run = { record: recording, child, deadlineTimer: null, stopTimer: null, stopRequested: false, error: null, result: null };
    child.stderr.resume();
    child.stdin.on("error", () => {});
    child.once("error", (err) => {
      run.error = "FFmpeg could not start the recording.";
      logger.error(`[iptv-recording] FFmpeg failed id=${record.id} message="${err.message}"`);
    });
    run.completion = new Promise((resolve) => {
      child.once("close", (code) => {
        clearTimeout(run.deadlineTimer);
        clearTimeout(run.stopTimer);
        run.result = { code, endedAt: Date.now() };
        this.enqueue(() => this.finishCapture(run))
          .catch((err) => logger.error(`[iptv-recording] completion failed id=${record.id} message="${err.message}"`, err))
          .finally(resolve);
      });
    });
    this.active.set(record.id, run);
    const remaining = Date.parse(record.stop) - Date.now();
    if (remaining <= 2147483647) {
      run.deadlineTimer = setTimeout(() => this.stopCapture(run), Math.max(0, remaining));
      run.deadlineTimer.unref?.();
    }
    logger.info(`[iptv-recording] started id=${record.id} channel="${record.channelName}" programme="${record.title}"`);
  }

  stopCapture(run, error = null) {
    if (run.stopRequested || run.result) return;
    run.stopRequested = true;
    run.error = run.error || error;
    run.child.stdin.write("q\n");
    run.stopTimer = setTimeout(() => run.child.kill("SIGKILL"), 3000);
    run.stopTimer.unref?.();
  }

  async finishCapture(run) {
    const record = run.record;
    if (this.active.get(record.id) !== run) return;
    const temporaryPath = `${record.filePath}.part`;
    let error = run.error;
    if (!error && (run.result.code !== 0 || run.result.endedAt < Date.parse(record.stop) - 2000)) {
      error = "The live stream ended before the recording finished.";
      logger.info(`[iptv-recording] FFmpeg exited early id=${record.id} code=${run.result.code}`);
    }
    if (!error) {
      try {
        if (!await fileExists(record.filePath)) {
          if ((await fs.stat(temporaryPath)).size === 0) throw new Error("Empty recording");
          await fs.rename(temporaryPath, record.filePath);
        }
      } catch (err) {
        logger.error(`[iptv-recording] publish failed id=${record.id} message="${err.message}"`, err);
        error = "The recording file could not be saved.";
      }
    }
    if (error) {
      await removePartial(record);
      await this.fail(record, error);
    } else {
      await this.save({ ...record, status: "completed" });
      this.notifyCompleted(record.libraryKey);
      logger.info(`[iptv-recording] completed id=${record.id}`);
    }
    this.active.delete(record.id);
  }

  notifyCompleted(libraryKey) {
    Promise.resolve().then(() => this.onCompleted(libraryKey))
      .catch((err) => logger.error(`[iptv-recording] library scan failed library=${libraryKey} message="${err.message}"`, err));
  }

  async fail(record, error) {
    await this.save({ ...record, status: "failed", error });
    logger.info(`[iptv-recording] failed id=${record.id} message="${error}"`);
  }

  async save(record) {
    const next = new Map(this.records);
    next.set(record.id, record);
    await atomicWriteJson(this.storePath, [...next.values()]);
    this.records = next;
  }

  enqueue(operation) {
    const result = this.operations.then(operation);
    this.operations = result.catch(() => {});
    return result;
  }
}

function recordingLibraries(config) {
  return config.libraries.filter((library) => !library.managed && ["tv", "movies"].includes(library.type));
}

function recordingLibrary(config) {
  return recordingLibraries(config).find((library) => library.key === config.iptv.recordingLibraryKey);
}

function publicRecording(record, user, isAdmin) {
  const { id, channelId, channelName, title, start, stop, status, error } = record;
  return { id, channelId, channelName, title, start, stop, status, error, canCancel: status === "scheduled" && (isAdmin || record.userId === user.id) };
}

function safeFilename(value, limit) {
  return String(value || "Recording").replace(/[<>:"/\\|?*\x00-\x1f]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit).replace(/[. ]+$/, "") || "Recording";
}

async function prepareLibrary(library) {
  await fs.mkdir(library.path, { recursive: true });
  await fs.access(library.path, constants.W_OK);
}

async function removePartial(record) {
  try {
    await fs.rm(`${record.filePath}.part`, { force: true });
  } catch (err) {
    logger.error(`[iptv-recording] could not remove partial recording id=${record.id} message="${err.message}"`, err);
  }
}

async function fileExists(filePath) {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
}

module.exports = { IptvRecordingService, recordingLibraries };
