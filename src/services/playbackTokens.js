const crypto = require("crypto");

const TOKEN_VERSION = 1;
const DEFAULT_TTL_SECONDS = 24 * 60 * 60;

class PlaybackTokenService {
  constructor(secret, ttlSeconds = DEFAULT_TTL_SECONDS) {
    this.secret = Buffer.from(secret);
    this.ttlSeconds = ttlSeconds;
  }

  createCopyStreamToken(mediaType, mediaId, userId = null) {
    return this.sign({
      scope: "copy-stream",
      mediaType,
      mediaId,
      userId
    });
  }

  createCopyHlsToken(cacheKey, mediaType = null, mediaId = null, userId = null, completionStartSeconds = null) {
    const payload = {
      scope: "copy-hls",
      cacheKey,
      mediaType,
      mediaId,
      userId
    };
    const completionStart = Number(completionStartSeconds);
    if (Number.isFinite(completionStart) && completionStart > 0) {
      payload.completionStartSeconds = completionStart;
    }
    return this.sign(payload);
  }

  createWebStreamToken(mediaType, mediaId, userId = null) {
    return this.sign({
      scope: "web-stream",
      mediaType,
      mediaId,
      userId
    });
  }

  createWebHlsToken(cacheKey, mediaType = null, mediaId = null, userId = null) {
    return this.sign({
      scope: "web-hls",
      cacheKey,
      mediaType,
      mediaId,
      userId
    });
  }

  createShareStreamToken(shareId, mediaType, mediaId) {
    return this.sign({ scope: "share-stream", shareId, mediaType, mediaId });
  }

  createShareSessionToken(shareId, mediaType, mediaId, streamId, expiresAt) {
    return this.sign({ scope: "share-stream", shareId, mediaType, mediaId, streamId, exp: expiresAt });
  }

  createShareHlsToken(shareId, cacheKey, mediaType, mediaId, streamId, expiresAt) {
    return this.sign({ scope: "share-hls", shareId, cacheKey, mediaType, mediaId, streamId, exp: expiresAt });
  }

  createWatchStreamToken(roomId, participantId, mediaType, mediaId) {
    return this.sign({
      scope: "watch-stream",
      roomId,
      participantId,
      mediaType,
      mediaId
    });
  }

  createWatchHlsToken(cacheKey, roomId, participantId, mediaType, mediaId) {
    return this.sign({
      scope: "watch-hls",
      cacheKey,
      roomId,
      participantId,
      mediaType,
      mediaId
    });
  }

  createRelayToken(relayId, userId = null) {
    return this.sign({
      scope: "relay-hls",
      relayId,
      userId
    });
  }

  verify(token) {
    const parts = String(token || "").split(".");
    if (parts.length !== 2) {
      return null;
    }

    const [payloadText, signature] = parts;
    const expected = this.signature(payloadText);
    if (!timingSafeTextEqual(signature, expected)) {
      return null;
    }

    let payload;
    try {
      payload = JSON.parse(Buffer.from(payloadText, "base64url").toString("utf8"));
    } catch (err) {
      return null;
    }

    if (payload.v !== TOKEN_VERSION || !payload.exp || payload.exp < unixTime()) {
      return null;
    }

    return payload;
  }

  sign(payload) {
    const body = {
      v: TOKEN_VERSION,
      iat: unixTime(),
      exp: unixTime() + this.ttlSeconds,
      jti: crypto.randomBytes(12).toString("hex"),
      ...payload
    };
    const payloadText = Buffer.from(JSON.stringify(body)).toString("base64url");
    return `${payloadText}.${this.signature(payloadText)}`;
  }

  signature(payloadText) {
    return crypto
      .createHmac("sha256", this.secret)
      .update(payloadText)
      .digest("base64url");
  }
}

function unixTime() {
  return Math.floor(Date.now() / 1000);
}

function timingSafeTextEqual(provided, expected) {
  const providedBuffer = Buffer.from(String(provided || ""));
  const expectedBuffer = Buffer.from(String(expected || ""));
  return providedBuffer.length === expectedBuffer.length
    && crypto.timingSafeEqual(providedBuffer, expectedBuffer);
}

module.exports = { PlaybackTokenService };
