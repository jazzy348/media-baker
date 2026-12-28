const crypto = require("crypto");
const { httpError } = require("../utils/httpErrors");

const INACTIVITY_MS = 120_000;
const SESSION_ID = /^[a-f0-9]{32}$/;

class SharedPlaybackService {
  constructor(librarySharing) {
    this.librarySharing = librarySharing;
    this.sessions = new Map();
    this.ended = new Map();
  }

  beginMaster(payload, clientSession, res) {
    const streamId = payload.streamId || (clientSession
      ? this.clientStreamId(payload, clientSession)
      : crypto.randomBytes(16).toString("hex"));
    return this.beginRequest({ ...payload, streamId }, res);
  }

  beginRequest(payload, res) {
    const share = this.librarySharing.outgoingShareForPlayback(payload);
    if (!share || !SESSION_ID.test(payload.streamId || "")) throw httpError(401, "Invalid shared playback session");
    this.prune();
    if (this.ended.has(payload.streamId)) throw httpError(410, "Shared playback session has ended");

    let session = this.sessions.get(payload.streamId);
    if (!session) {
      if (share.streamLimit != null && this.count(share.id) >= share.streamLimit) {
        throw httpError(429, "Concurrent stream limit reached for this share");
      }
      session = {
        streamId: payload.streamId,
        shareId: share.id,
        mediaType: payload.mediaType,
        mediaId: payload.mediaId,
        positionSeconds: 0,
        durationSeconds: 0,
        lastActivityAt: Date.now(),
        activeRequests: 0,
        started: false
      };
      this.sessions.set(session.streamId, session);
    }
    if (session.shareId !== share.id || session.mediaType !== payload.mediaType || session.mediaId !== payload.mediaId) {
      throw httpError(401, "Invalid shared playback session");
    }
    session.activeRequests += 1;
    session.lastActivityAt = Date.now();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      session.activeRequests -= 1;
      if (this.sessions.get(session.streamId) !== session) return;
      if (res.writableFinished && res.statusCode < 400) {
        session.started = true;
        session.lastActivityAt = Date.now();
      } else if (!session.started && session.activeRequests === 0) {
        this.sessions.delete(session.streamId);
      }
    };
    res.once("finish", release);
    res.once("close", release);
    return session;
  }

  clientStreamId(payload, clientSession) {
    if (payload.scope !== "share-stream" || typeof clientSession !== "string" || !SESSION_ID.test(clientSession)) {
      throw httpError(400, "Invalid shared playback session");
    }
    return crypto.createHash("sha256").update(`${payload.jti}:${clientSession}`).digest("hex").slice(0, 32);
  }

  recordClientActivity(payload, clientSession, body) {
    if (!this.librarySharing.outgoingShareForPlayback(payload)) throw httpError(401, "Invalid shared playback session");
    const streamId = this.clientStreamId(payload, clientSession);
    this.prune();
    const session = this.sessions.get(streamId);
    if (body?.ended === true) {
      this.ended.set(streamId, (payload.exp + 1) * 1000);
      this.sessions.delete(streamId);
      return;
    }
    if (!session || session.shareId !== payload.shareId
      || session.mediaType !== payload.mediaType || session.mediaId !== payload.mediaId) return;
    const position = Number(body?.positionSeconds);
    const duration = Number(body?.durationSeconds);
    if (!Number.isFinite(position) || !Number.isFinite(duration) || duration <= 0) return;
    session.positionSeconds = Math.max(0, Math.min(position, duration));
    session.durationSeconds = duration;
    session.lastActivityAt = session.clientReportedAt = Date.now();
  }

  recordSegment(session, segment) {
    if (!segment || this.sessions.get(session.streamId) !== session) return;
    session.lastActivityAt = Date.now();
    const segmentStart = Math.max(0, Number(segment.startSeconds) || 0);
    session.durationSeconds = Math.max(session.durationSeconds, Number(segment.mediaDurationSeconds) || 0,
      segmentStart + (Number(segment.durationSeconds) || 0));
    if (!session.clientReportedAt || Date.now() - session.clientReportedAt > 30_000) {
      session.positionSeconds = segmentStart;
    }
  }

  prune() {
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      if (!this.librarySharing.outgoingShareForPlayback(session)
        || (!session.activeRequests && now - session.lastActivityAt >= INACTIVITY_MS)) {
        this.sessions.delete(id);
      }
    }
    for (const [id, expiresAt] of this.ended) {
      if (expiresAt <= now) this.ended.delete(id);
    }
  }

  count(shareId) {
    this.prune();
    return [...this.sessions.values()].filter((session) => session.shareId === shareId).length;
  }

  async currentlyPlaying(mediaIndex, progress, metadata, req) {
    this.prune();
    const sessions = [...this.sessions.values()].filter((session) =>
      (!req.allowedLibraryKey || req.allowedLibraryKey === session.mediaType)
      && (!Array.isArray(req.allowedLibraryKeys) || req.allowedLibraryKeys.includes(session.mediaType)));
    const files = await mediaIndex.getMediaFiles(sessions);
    const now = Date.now();
    const items = await Promise.all(sessions.map(async (session) => {
      const share = this.librarySharing.outgoingShareForPlayback(session);
      const file = files.get(`${session.mediaType}:${session.mediaId}`);
      if (!share || !file || this.sessions.get(session.streamId) !== session) return null;
      const record = {
        mediaType: session.mediaType,
        mediaId: session.mediaId,
        status: "in_progress",
        positionSeconds: session.positionSeconds,
        durationSeconds: session.durationSeconds,
        updatedAt: new Date(session.lastActivityAt).toISOString()
      };
      return {
        ...await progress.cardForRecord(mediaIndex, metadata, req.authToken, req.authParamName || "authToken", record, file, "active"),
        user: { id: share.id, username: share.name },
        sharedPlayback: true,
        shareId: share.id,
        activeAgoSeconds: Math.max(0, Math.round((now - session.lastActivityAt) / 1000))
      };
    }));
    return items.filter(Boolean);
  }
}

module.exports = { SharedPlaybackService };
