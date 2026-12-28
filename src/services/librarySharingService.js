const crypto = require("crypto");
const fs = require("fs/promises");
const { atomicWriteFile } = require("../utils/atomicFile");
const { httpError } = require("../utils/httpErrors");
const logger = require("../utils/logger");

const PEER_PATH = "/api/library-sharing/v1";
const STREAM_PATH = "/api/shared-streams";
const CHECK_INTERVAL_MS = 15_000;
const LIBRARY_TYPES = new Set(["movies", "tv", "music", "images"]);
const ID = /^[a-zA-Z0-9_-]{1,64}$/;
const SECRET = /^[a-zA-Z0-9_-]{43}$/;

class LibrarySharingService {
  constructor(config) {
    this.config = config;
    this.data = { outgoing: [], incoming: [], receiverKey: null };
    this.write = Promise.resolve();
    this.checks = new Map();
    this.availability = new Map();
  }

  async init() {
    try {
      this.data = JSON.parse(await fs.readFile(this.config.librarySharingStorePath, "utf8"));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    this.timer = setInterval(() => {
      this.refresh().catch((err) => logger.error(`[library-sharing] refresh failed: ${err.message}`, err));
    }, CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
  }

  mutate(change) {
    const operation = this.write.then(async () => {
      const updated = structuredClone(this.data);
      const result = change(updated);
      if (result === false) return;
      await atomicWriteFile(this.config.librarySharingStorePath, JSON.stringify(updated, null, 2), {
        encoding: "utf8",
        mode: 0o600
      });
      this.data = updated;
      return result;
    });
    this.write = operation.catch(() => {});
    return operation;
  }

  outgoingLibraries(share) {
    return this.config.libraries.filter((library) => share.libraryKeys.includes(library.key))
      .map(({ key, title, type, trackProgress }) => ({ key, title, type, trackProgress: type !== "images" && trackProgress !== false }));
  }

  async createOutgoing(input) {
    const name = shareName(input.name);
    const origin = serverOrigin(input.origin);
    const streamLimit = normalizeStreamLimit(input.streamLimit);
    const keys = Array.isArray(input.libraryKeys) ? [...new Set(input.libraryKeys)] : [];
    if (keys.length === 0 || keys.some((key) => !this.config.libraries.some((library) => library.key === key))) {
      throw httpError(400, "Select at least one local library");
    }
    return this.mutate((data) => {
      const share = { id: crypto.randomBytes(12).toString("hex"), name, origin, libraryKeys: keys, invite: randomSecret(), streamLimit };
      data.outgoing.push(share);
      return this.publicOutgoing(share);
    });
  }

  publicOutgoing(share) {
    return {
      id: share.id,
      name: share.name,
      libraries: this.outgoingLibraries(share),
      connected: Boolean(share.receiverHash),
      streamLimit: share.streamLimit ?? null,
      url: share.receiverHash ? null : `${share.origin}${PEER_PATH}/${share.id}#${share.invite}`
    };
  }

  async claim(id, invite, token) {
    if (typeof token !== "string" || !SECRET.test(token)) throw httpError(400, "Invalid receiving server credential");
    const receiverHash = hashSecret(token);
    await this.mutate((data) => {
      const share = data.outgoing.find((entry) => entry.id === id);
      if (!share || !secretMatches(share.invite, invite)) throw httpError(401, "Invalid share invitation");
      if (share.receiverHash === receiverHash) return false;
      if (share.receiverHash) throw httpError(409, "This share invitation has already been used");
      share.receiverHash = receiverHash;
    });
    return this.manifest(this.authorizePeer(id, token));
  }

  authorizePeer(id, token) {
    const share = this.data.outgoing.find((entry) => entry.id === id);
    if (!share || !secretMatches(share.receiverHash, token, hashSecret)) throw httpError(401, "Share access revoked or invalid");
    return share;
  }

  allowsPlayback(payload) {
    return Boolean(this.outgoingShareForPlayback(payload));
  }

  outgoingShareForPlayback(payload) {
    const share = this.data.outgoing.find((entry) => entry.id === payload.shareId && entry.receiverHash);
    return share && share.libraryKeys.includes(payload.mediaType)
      && this.config.libraries.some((library) => library.key === payload.mediaType) ? share : null;
  }

  async manifest(share) {
    const libraries = await Promise.all(this.outgoingLibraries(share).map(async (library) => {
      const source = this.config.libraries.find((entry) => entry.key === library.key);
      const stat = await fs.stat(source.path).catch(() => null);
      return { ...library, available: Boolean(stat?.isDirectory()) };
    }));
    return { name: share.name, libraries };
  }

  async addIncoming(input) {
    const { origin, id, invite } = parseInvitation(input.url);
    const name = input.name ? shareName(input.name) : null;
    if (this.data.outgoing.some((share) => share.id === id && secretMatches(share.invite, invite))) {
      throw httpError(400, "Add this invitation on another server");
    }
    await this.mutate((data) => {
      if (data.incoming.some((share) => share.id === id && share.origin === origin)) {
        throw httpError(409, "This share has already been added");
      }
      if (data.receiverKey) return false;
      data.receiverKey = randomSecret();
    });
    // Retrying a claim after a lost response uses the same receiving credential.
    const token = crypto.createHmac("sha256", this.data.receiverKey).update(`${id}:${invite}`).digest("base64url");
    const manifest = validateManifest(await peerJson({ origin, id, token: invite }, "/claim", {
      method: "POST",
      body: { token }
    }));
    const share = await this.mutate((data) => {
      if (data.incoming.some((entry) => entry.id === id && entry.origin === origin)) {
        throw httpError(409, "This share has already been added");
      }
      const incoming = {
        id, origin, token, name,
        localId: crypto.randomBytes(10).toString("hex"),
        manifest
      };
      data.incoming.push(incoming);
      return incoming;
    });
    this.setAvailability(share, "online");
    return this.publicIncoming(share);
  }

  publicIncoming(share) {
    return {
      id: share.localId,
      name: share.name || share.manifest.name,
      origin: share.origin,
      status: share.removing ? "disconnecting" : this.availability.get(share.localId)?.status || "offline",
      libraries: this.incomingLibraries(share)
    };
  }

  incomingLibraries(share) {
    return share.manifest.libraries.map((library) => ({
      ...library,
      remoteKey: library.key,
      // Progress storage limits library keys to 32 characters.
      key: `shared~${crypto.createHash("sha256").update(`${share.localId}:${library.key}`).digest("hex").slice(0, 25)}`,
      title: `${library.title} - ${share.name || share.manifest.name}`,
      shared: true
    }));
  }

  async list() {
    await this.refresh();
    return {
      localLibraries: this.config.libraries.map(({ key, title }) => ({ key, title })),
      outgoing: this.data.outgoing.map((share) => this.publicOutgoing(share)),
      incoming: this.data.incoming.map((share) => this.publicIncoming(share))
    };
  }

  async availableLibraries(req) {
    if (req.authMode === "library-view" || req.authMode === "server-share") return [];
    await this.refresh(req);
    return this.assignedLibraries(req).filter(({ share, library }) => library.available
      && this.availability.get(share.localId)?.status === "online");
  }

  assignedLibraries(req) {
    if (req.authMode === "library-view" || req.authMode === "server-share") return [];
    return this.data.incoming.filter((share) => !share.removing && this.availability.get(share.localId)?.status !== "revoked")
      .flatMap((share) => this.incomingLibraries(share).map((library) => ({ share, library })))
      .filter(({ library }) => canAccess(req, library.key));
  }

  async updateShare(direction, id, input) {
    const name = input.name === undefined ? undefined : shareName(input.name);
    const streamLimit = direction === "outgoing" && input.streamLimit !== undefined
      ? normalizeStreamLimit(input.streamLimit) : undefined;
    await this.mutate((data) => {
      const share = findShare(data, direction, id);
      if (name !== undefined) share.name = name;
      if (streamLimit !== undefined) share.streamLimit = streamLimit;
    });
  }

  async revokeOutgoing(id, token) {
    await this.mutate((data) => {
      const share = findShare(data, "outgoing", id);
      if (token !== undefined && !secretMatches(share.receiverHash, token, hashSecret)) {
        throw httpError(401, "Share access revoked or invalid");
      }
      data.outgoing = data.outgoing.filter((entry) => entry.id !== id);
    });
  }

  async revokeIncoming(id) {
    await this.mutate((data) => {
      findShare(data, "incoming", id).removing = true;
    });
    await this.check(this.data.incoming.find((share) => share.localId === id), true);
  }

  async refresh(req) {
    const allowedIds = req && new Set(this.assignedLibraries(req).map(({ share }) => share.localId));
    await Promise.all(this.data.incoming.filter((share) => !allowedIds || allowedIds.has(share.localId))
      .map((share) => this.check(share)));
  }

  check(share, force = false) {
    if (!share) return;
    const pending = this.checks.get(share.localId);
    if (pending) return force ? pending.then(() => this.check(this.data.incoming.find((entry) => entry.localId === share.localId), true)) : pending;
    const status = this.availability.get(share.localId);
    if (!force && status && Date.now() - status.checkedAt < CHECK_INTERVAL_MS) return;
    const request = this.checkPeer(share).finally(() => this.checks.delete(share.localId));
    this.checks.set(share.localId, request);
    return request;
  }

  async checkPeer(share) {
    if (share.removing) {
      try {
        await peerRequest(share, "", { method: "DELETE" });
      } catch (err) {
        if (![401, 404].includes(err.status)) {
          this.setAvailability(share, "offline");
          return;
        }
      }
      await this.mutate((data) => {
        data.incoming = data.incoming.filter((entry) => entry.localId !== share.localId);
      });
      this.availability.delete(share.localId);
      return;
    }

    let manifest;
    try {
      manifest = validateManifest(await peerJson(share, ""));
    } catch (err) {
      this.setAvailability(share, err.status === 401 ? "revoked" : "offline");
      return;
    }
    if (JSON.stringify(share.manifest) !== JSON.stringify(manifest)) {
      await this.mutate((data) => {
        const current = data.incoming.find((entry) => entry.localId === share.localId);
        if (!current || current.removing) return false;
        current.manifest = manifest;
      });
    }
    this.setAvailability(share, "online");
  }

  setAvailability(share, status) {
    this.availability.set(share.localId, { status, checkedAt: Date.now() });
  }

  peerFailed(share, err) {
    if (err.status === 401) this.setAvailability(share, "revoked");
    if (err.status === 503) this.setAvailability(share, "offline");
  }

  async request(share, endpoint, options) {
    try {
      return await peerRequest(share, endpoint, options);
    } catch (err) {
      this.peerFailed(share, err);
      throw err;
    }
  }

  async json(share, endpoint, options) {
    try {
      return await peerJson(share, endpoint, options);
    } catch (err) {
      this.peerFailed(share, err);
      throw err;
    }
  }
}

async function peerJson(share, endpoint, options) {
  const response = await peerRequest(share, endpoint, options);
  try {
    if (!response.headers.get("content-type")?.startsWith("application/json")) throw new Error();
    return await response.json();
  } catch {
    throw httpError(502, "The sharing server returned an invalid response");
  }
}

async function peerRequest(share, endpoint, { method = "GET", body, timeout = 5_000 } = {}) {
  let response;
  try {
    response = await fetch(`${share.origin}${PEER_PATH}/${share.id}${endpoint}`, {
      method,
      headers: {
        Authorization: `Bearer ${share.token}`,
        ...(body && { "Content-Type": "application/json" })
      },
      body: body && JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(timeout)
    });
  } catch {
    throw httpError(503, "The sharing server is offline or unreachable");
  }
  if (!response.ok) {
    await response.body?.cancel();
    const message = {
      400: "The sharing server rejected the request",
      401: "The share has been revoked or the invitation is invalid",
      404: "The shared content was not found",
      409: "The share invitation has already been used"
    }[response.status];
    throw httpError(message ? response.status : 502, message || "The sharing server could not complete the request");
  }
  return response;
}

function validateManifest(data) {
  if (!data || typeof data.name !== "string" || !data.name.trim() || data.name.length > 100 || !Array.isArray(data.libraries)
    || data.libraries.some((library) => !library || typeof library.key !== "string" || !ID.test(library.key)
      || typeof library.title !== "string" || !LIBRARY_TYPES.has(library.type))
    || new Set(data.libraries.map((library) => library.key)).size !== data.libraries.length) {
    throw httpError(502, "The sharing server returned an invalid library list");
  }
  return {
    name: data.name,
    libraries: data.libraries.map(({ key, title, type, trackProgress, available }) => ({
      key, title, type, trackProgress: type !== "images" && trackProgress !== false, available: available === true
    }))
  };
}

function findShare(data, direction, id) {
  const share = data[direction].find((entry) => (direction === "incoming" ? entry.localId : entry.id) === id);
  if (!share) throw httpError(404, "Share not found");
  return share;
}

function serverOrigin(value) {
  try {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password
      || url.pathname !== "/" || url.search || url.hash) throw new Error();
    return url.origin;
  } catch {
    throw httpError(400, "Enter an HTTP or HTTPS server address");
  }
}

function parseInvitation(value) {
  try {
    const url = new URL(value);
    const id = url.pathname.slice(PEER_PATH.length + 1);
    const invite = url.hash.slice(1);
    if (url.pathname !== `${PEER_PATH}/${id}` || !/^[a-f0-9]{24}$/.test(id)
      || !SECRET.test(invite) || url.username || url.password || url.search) throw new Error();
    return { origin: serverOrigin(url.origin), id, invite };
  } catch {
    throw httpError(400, "Enter a valid library sharing URL");
  }
}

function shareName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 100) throw httpError(400, "Enter a share name of up to 100 characters");
  return name;
}

function normalizeStreamLimit(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "number" && typeof value !== "string") throw httpError(400, "Enter a positive whole-number stream limit");
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw httpError(400, "Enter a positive whole-number stream limit");
  return number;
}

function randomSecret() {
  return crypto.randomBytes(32).toString("base64url");
}

function hashSecret(secret) {
  return crypto.createHash("sha256").update(secret).digest("base64url");
}

function secretMatches(expected, supplied, transform = (value) => value) {
  return Boolean(expected && typeof supplied === "string" && SECRET.test(supplied)
    && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(transform(supplied))));
}

function canAccess(req, key) {
  return (!req.allowedLibraryKey || req.allowedLibraryKey === key)
    && (!Array.isArray(req.allowedLibraryKeys) || req.allowedLibraryKeys.includes(key));
}

module.exports = { LibrarySharingService, PEER_PATH, STREAM_PATH, ID };
