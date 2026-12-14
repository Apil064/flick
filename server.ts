import express from "express";
import http from "http";
import { Server as SocketIOServer } from "socket.io";
import { createServer as createViteServer } from "vite";
import path from "path";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";
import { fileURLToPath } from "url";
import { clerkClient } from "@clerk/clerk-sdk-node";
import type { WatchPartyRoom, RoomMediaState, ChatMessage, HostPlaybackAction } from "./src/types/watchParty";
import { WatchPartyRoomEngine } from "./src/lib/watchParty/roomEngine";

// Routes
import movieRoutes from "./src/routes/movies";
import tvRoutes from "./src/routes/tv";
import userRoutes from "./src/routes/user";
import embedRoutes from "./src/routes/embed";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ROOM_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateRoomId(existingRooms: Map<string, WatchPartyRoom>): string {
  let code = "";
  do {
    code = "";
    for (let i = 0; i < 6; i++) {
      code += ROOM_CODE_CHARS.charAt(Math.floor(Math.random() * ROOM_CODE_CHARS.length));
    }
  } while (existingRooms.has(code));
  return code;
}

async function startServer() {
  const app = express();
  const httpServer = http.createServer(app);
  const PORT = 3000;

  const rawAppUrl = process.env.APP_URL?.trim();
  let appOrigin: string | null = null;
  if (rawAppUrl) {
    try {
      appOrigin = new URL(rawAppUrl).origin;
    } catch {
      appOrigin = null;
    }
  }
  const sharedAppOrigin =
    appOrigin && appOrigin.includes("://ais-dev-")
      ? appOrigin.replace("://ais-dev-", "://ais-pre-")
      : null;

  const allowedOrigins = Array.from(
    new Set(
      [
        appOrigin,
        sharedAppOrigin,
        "http://localhost:3000",
        "http://127.0.0.1:3000",
      ].filter((v): v is string => Boolean(v))
    )
  );

  // Socket.IO for Watch Party rooms
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: allowedOrigins,
      methods: ["GET", "POST"],
      credentials: true,
    },
  });

  // Verify Clerk session token on every WebSocket handshake
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token || typeof token !== "string") {
        return next(new Error("Unauthorized: missing Clerk session token"));
      }
      const verified = await clerkClient.verifyToken(token);
      const userId = verified?.sub;
      if (!userId) {
        return next(new Error("Unauthorized: invalid Clerk session token"));
      }

      let verifiedName = "Member";
      try {
        const user = await clerkClient.users.getUser(userId);
        const full = [user.firstName, user.lastName].filter(Boolean).join(" ").trim();
        verifiedName =
          full ||
          user.username ||
          user.emailAddresses?.[0]?.emailAddress?.split("@")[0] ||
          "Member";
      } catch {
        verifiedName = "Member";
      }

      socket.data.userId = userId;
      socket.data.clientId = userId;
      socket.data.memberName = verifiedName.slice(0, 40) || "Member";
      next();
    } catch {
      next(new Error("Unauthorized: Clerk session verification failed"));
    }
  });

  const roomEngine = new WatchPartyRoomEngine();
  const rooms = roomEngine.rooms;
  // roomId -> clientId -> Set<socket.id>
  const roomClientSockets = new Map<string, Map<string, Set<string>>>();
  // `${roomId}:${clientId}` -> timeout
  const disconnectTimers = new Map<string, NodeJS.Timeout>();
  // roomId -> timeout
  const emptyRoomTimers = new Map<string, NodeJS.Timeout>();

  const GRACE_PERIOD_MS = 60_000;

  const clearDisconnectTimer = (roomId: string, clientId: string) => {
    const key = `${roomId}:${clientId}`;
    const timer = disconnectTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      disconnectTimers.delete(key);
    }
  };

  const clearEmptyRoomTimer = (roomId: string) => {
    const timer = emptyRoomTimers.get(roomId);
    if (timer) {
      clearTimeout(timer);
      emptyRoomTimers.delete(roomId);
    }
  };

  const trackClientSocket = (roomId: string, clientId: string, socketId: string) => {
    let clientMap = roomClientSockets.get(roomId);
    if (!clientMap) {
      clientMap = new Map<string, Set<string>>();
      roomClientSockets.set(roomId, clientMap);
    }
    let sockets = clientMap.get(clientId);
    if (!sockets) {
      sockets = new Set<string>();
      clientMap.set(clientId, sockets);
    }
    sockets.add(socketId);
  };

  const untrackClientSocket = (roomId: string, clientId: string, socketId: string): number => {
    const clientMap = roomClientSockets.get(roomId);
    if (!clientMap) return 0;
    const sockets = clientMap.get(clientId);
    if (!sockets) return 0;
    sockets.delete(socketId);
    if (sockets.size === 0) {
      clientMap.delete(clientId);
      return 0;
    }
    return sockets.size;
  };

  const scheduleEmptyRoomDeletion = (roomId: string) => {
    clearEmptyRoomTimer(roomId);
    const timer = setTimeout(() => {
      emptyRoomTimers.delete(roomId);
      const room = rooms.get(roomId);
      if (room && room.members.length === 0) {
        roomEngine.deleteRoom(roomId);
        roomClientSockets.delete(roomId);
      }
    }, GRACE_PERIOD_MS);
    emptyRoomTimers.set(roomId, timer);
  };

  const removeMemberFromRoom = (clientId: string, roomId: string) => {
    clearDisconnectTimer(roomId, clientId);
    const room = rooms.get(roomId);
    if (!room) return;

    const index = room.members.findIndex((m) => m.id === clientId);
    if (index === -1) return;

    const [removed] = room.members.splice(index, 1);

    if (room.members.length === 0) {
      io.to(roomId).emit("room_state", { ...room, serverNow: Date.now() });
      scheduleEmptyRoomDeletion(roomId);
      return;
    }

    // Transfer host if the host left
    const hostTransferred = room.hostId === clientId;
    if (hostTransferred) {
      room.members[0].isHost = true;
      room.hostId = room.members[0].id;
    }

    const systemMsg: ChatMessage = {
      id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      senderId: "system",
      senderName: "Watch Party",
      text: `${removed.name} left the party${hostTransferred ? `. ${room.members[0].name} is now host` : ""}.`,
      timestamp: Date.now(),
    };
    room.messages.push(systemMsg);
    if (room.messages.length > 100) room.messages.shift();

    io.to(roomId).emit("room_state", { ...room, serverNow: Date.now() });
    io.to(roomId).emit("chat_message", systemMsg);
  };

  const chatTimestampsBySocket = new Map<string, number[]>();
  const CHAT_RATE_LIMIT_MAX = 5;
  const CHAT_RATE_LIMIT_WINDOW_MS = 5_000;

  io.on("connection", (socket) => {
    socket.on(
      "create_room",
      (payload: { clientId?: string; memberName?: string; state?: Partial<RoomMediaState> }, callback) => {
        try {
          const roomId = generateRoomId(rooms);
          const clientId = String(socket.data.clientId || socket.data.userId || "");
          const memberName = String(socket.data.memberName || "Host").trim().slice(0, 40) || "Host";
          const now = Date.now();
          const room = roomEngine.createRoom(roomId, clientId, memberName, payload?.state, now);
          trackClientSocket(roomId, clientId, socket.id);
          socket.join(roomId);
          const roomPayload = { ...room, serverNow: Date.now() };
          socket.emit("room_state", roomPayload);

          if (typeof callback === "function") {
            callback({ ok: true, room: roomPayload });
          }
        } catch (err) {
          if (typeof callback === "function") {
            callback({ ok: false, error: "Failed to create room" });
          }
        }
      }
    );

    socket.on(
      "join_room",
      (payload: { roomId?: string; clientId?: string; memberName?: string }, callback) => {
        const normalizedId = String(payload?.roomId || "").trim().toUpperCase();
        const room = rooms.get(normalizedId);

        if (!room) {
          if (typeof callback === "function") {
            callback({ ok: false, error: `Room "${normalizedId || "unknown"}" not found or has ended.` });
          }
          return;
        }

        const clientId = String(socket.data.clientId || socket.data.userId || "");
        if (!clientId) {
          if (typeof callback === "function") {
            callback({ ok: false, error: "Unauthorized" });
          }
          return;
        }

        clearEmptyRoomTimer(normalizedId);
        clearDisconnectTimer(normalizedId, clientId);
        trackClientSocket(normalizedId, clientId, socket.id);

        const memberName = String(socket.data.memberName || "Member").trim().slice(0, 40) || "Member";
        const existingMember = room.members.find((m) => m.id === clientId);

        if (!existingMember) {
          const shouldBeHost = room.members.length === 0 || room.hostId === clientId;
          if (shouldBeHost) {
            room.hostId = clientId;
          }

          room.members.push({
            id: clientId,
            name: memberName,
            isHost: shouldBeHost,
            joinedAt: Date.now(),
          });

          const systemMsg: ChatMessage = {
            id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            senderId: "system",
            senderName: "Watch Party",
            text: `${memberName} joined the party.`,
            timestamp: Date.now(),
          };
          room.messages.push(systemMsg);
          if (room.messages.length > 100) room.messages.shift();
          io.to(normalizedId).emit("chat_message", systemMsg);
        } else {
          existingMember.name = memberName;
          existingMember.isHost = room.hostId === clientId;
        }

        socket.join(normalizedId);
        const roomPayload = { ...room, serverNow: Date.now() };
        io.to(normalizedId).emit("room_state", roomPayload);

        if (typeof callback === "function") {
          callback({ ok: true, room: roomPayload });
        }
      }
    );

    socket.on("leave_room", (payload: { roomId?: string; clientId?: string }) => {
      const normalizedId = String(payload?.roomId || "").trim().toUpperCase();
      if (!normalizedId) return;
      const clientId = String(socket.data.clientId || payload?.clientId || "").trim();
      socket.leave(normalizedId);
      roomEngine.removeSocketTelemetry(normalizedId, socket.id);
      if (!clientId) return;
      untrackClientSocket(normalizedId, clientId, socket.id);
      removeMemberFromRoom(clientId, normalizedId);
    });

    socket.on(
      "host_update",
      (payload: { roomId?: string; state?: Partial<RoomMediaState> }, callback?: unknown) => {
        const normalizedId = String(payload?.roomId || "").trim().toUpperCase();
        const clientId = String(socket.data.clientId || "");
        const now = Date.now();
        const result = roomEngine.applyHostUpdate(normalizedId, clientId, payload?.state, now);
        if (!result.ok) {
          if (typeof callback === "function") callback({ ok: false });
          return;
        }

        const statePayload = { ...result.state, serverNow: now, eventId: result.eventId };
        socket.to(normalizedId).emit("host_update", statePayload);
        if (typeof callback === "function") {
          callback({ ok: true, state: statePayload, serverNow: now });
        }
      }
    );

    socket.on(
      "host_playback",
      (
        payload: {
          roomId?: string;
          action?: HostPlaybackAction;
          time?: number;
          eventId?: string;
          capturedAtServer?: number;
          sampleAgeMs?: number;
        },
        callback?: unknown
      ) => {
        const normalizedId = String(payload?.roomId || "").trim().toUpperCase();
        const clientId = String(socket.data.clientId || "");
        const result = roomEngine.applyHostPlayback(
          normalizedId,
          clientId,
          payload || {},
          socket.id,
          Date.now()
        );
        if (result.ok === false) {
          if (typeof callback === "function") {
            callback({ ok: false, reason: result.reason });
          }
          return;
        }

        if (result.broadcastScope === "all") {
          io.to(normalizedId).emit("host_playback", result.event);
        } else {
          socket.to(normalizedId).emit("host_playback", result.event);
        }

        if (typeof callback === "function") {
          callback({ ok: true, event: result.event });
        }
      }
    );

    socket.on(
      "host_time",
      (payload: {
        roomId?: string;
        eventId?: string;
        hostTime?: number;
        playing?: boolean;
        duration?: number;
        capturedAtServer?: number;
        sampleAgeMs?: number;
      }) => {
        const normalizedId = String(payload?.roomId || "").trim().toUpperCase();
        const clientId = String(socket.data.clientId || "");
        const result = roomEngine.applyHostTime(
          normalizedId,
          clientId,
          payload || {},
          socket.id,
          Date.now()
        );
        if (!result.ok) return;

        socket.to(normalizedId).emit("host_time", result.payload);
      }
    );

    socket.on("sync_telemetry", (payload: { roomId?: string; rttMs?: number; prepMs?: number }) => {
      const normalizedId = String(payload?.roomId || "").trim().toUpperCase();
      if (!normalizedId) return;
      const clientId = String(socket.data.clientId || "");
      const room = rooms.get(normalizedId);
      if (!room || !clientId || !room.members.some((m) => m.id === clientId)) return;
      roomEngine.recordSocketTelemetry(normalizedId, socket.id, {
        rttMs: payload?.rttMs,
        prepMs: payload?.prepMs,
      });
    });

    socket.on("time_ping", (arg1: unknown, arg2?: unknown) => {
      const data = typeof arg1 === "object" && arg1 !== null ? (arg1 as { clientPerfMs?: number }) : null;
      const cb = typeof arg1 === "function" ? arg1 : typeof arg2 === "function" ? arg2 : null;
      if (cb) {
        cb({
          serverNow: Date.now(),
          ...(typeof data?.clientPerfMs === "number" ? { clientPerfMs: data.clientPerfMs } : {}),
        });
      }
    });

    socket.on("get_room_state", (payload: { roomId?: string }, callback) => {
      if (typeof callback !== "function") return;
      const normalizedId = String(payload?.roomId || "").trim().toUpperCase();
      const room = rooms.get(normalizedId);
      const clientId = String(socket.data.clientId || "");
      if (!room || !clientId || !room.members.some((m) => m.id === clientId)) {
        callback({ ok: false, error: "Not a member of this room" });
        return;
      }
      callback({
        ok: true,
        state: room.state,
        serverNow: Date.now(),
      });
    });

    socket.on("chat_message", (payload: { roomId?: string; text?: string }) => {
      const normalizedId = String(payload?.roomId || "").trim().toUpperCase();
      const room = rooms.get(normalizedId);
      const clientId = String(socket.data.clientId || "");
      if (!room || !clientId) return;

      const now = Date.now();
      const recent = (chatTimestampsBySocket.get(socket.id) || []).filter(
        (ts) => now - ts < CHAT_RATE_LIMIT_WINDOW_MS
      );
      if (recent.length >= CHAT_RATE_LIMIT_MAX) {
        chatTimestampsBySocket.set(socket.id, recent);
        socket.emit("chat_rate_limited", {
          error: "Too many messages. Limit is 5 messages per 5 seconds.",
        });
        return;
      }
      recent.push(now);
      chatTimestampsBySocket.set(socket.id, recent);

      const text = String(payload?.text || "").trim().slice(0, 500);
      if (!text) return;

      const member = room.members.find((m) => m.id === clientId);
      if (!member) return;

      const message: ChatMessage = {
        id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        senderId: clientId,
        senderName: member.name,
        text,
        timestamp: Date.now(),
      };

      room.messages.push(message);
      if (room.messages.length > 100) room.messages.shift();

      io.to(normalizedId).emit("chat_message", message);
    });

    socket.on("disconnecting", () => {
      chatTimestampsBySocket.delete(socket.id);
      const clientId = String(socket.data.clientId || "");
      if (!clientId) return;

      for (const roomId of socket.rooms) {
        if (roomId === socket.id) continue;
        roomEngine.removeSocketTelemetry(roomId, socket.id);
        const remainingSockets = untrackClientSocket(roomId, clientId, socket.id);
        if (remainingSockets === 0) {
          clearDisconnectTimer(roomId, clientId);
          const timer = setTimeout(() => {
            disconnectTimers.delete(`${roomId}:${clientId}`);
            removeMemberFromRoom(clientId, roomId);
          }, GRACE_PERIOD_MS);
          disconnectTimers.set(`${roomId}:${clientId}`, timer);
        }
      }
    });
  });

  // Fix express-rate-limit trust proxy warning
  app.set('trust proxy', 1);

  // Security & Middleware
  app.use(helmet({
    contentSecurityPolicy: false, // Disable for development to allow Vite & Embeds
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: false,
    frameguard: false,
  }));
  app.use(cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
  }));
  app.use(express.json());
  
  // Health Check - BEFORE auth middleware
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  // Clerk Auth Middleware (API routes only)
  const { authMiddleware } = await import("./src/middleware/auth.middleware");
  app.use("/api", authMiddleware);

  // Rate Limiting (user & search routes only)
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 300, // limit each IP to 300 requests per windowMs
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: 'rate_limited' });
    },
  });
  const searchLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 1000, // higher limit for prefix-aware typeahead search
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: 'rate_limited' });
    },
  });
  app.use("/api/user", limiter);
  app.use("/api/search", searchLimiter);

  // API Routes
  app.use("/api/movies", movieRoutes);
  app.use("/api/tv", tvRoutes);
  app.use("/api/user", userRoutes);
  app.use("/api/embed", embedRoutes);

  // Search endpoint
  app.get("/api/search", async (req, res) => {
    try {
      const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
      if (!q) {
        return res.json({
          page: 1,
          results: [],
          total_pages: 0,
          total_results: 0,
          suggestion: null,
        });
      }
      const { tmdbService } = await import("./src/services/tmdb.service");
      const data = await tmdbService.searchSmart(q);
      res.json(data);
    } catch (error) {
      res.status(500).json({ error: "Failed to search" });
    }
  });

  // Browse endpoint for "See All" / "View All" pages
  app.get("/api/browse/:category", async (req, res) => {
    try {
      const category = String(req.params.category || "").toLowerCase();
      const allowedCategories = new Set([
        "trending",
        "popular",
        "top-rated",
        "now-playing",
        "on-air",
        "genre",
        "related",
      ]);

      if (!allowedCategories.has(category)) {
        return res.status(400).json({ error: "Invalid browse category" });
      }

      const rawType = String(req.query.type || "movie").toLowerCase();
      const mediaType: "movie" | "tv" = rawType === "tv" ? "tv" : "movie";
      const page = Math.max(1, Number(req.query.page) || 1);
      const genre = typeof req.query.genre === "string" ? req.query.genre.trim() : undefined;
      const id = typeof req.query.id === "string" ? req.query.id.trim() : undefined;

      if (category === "genre" && !genre) {
        return res.status(400).json({ error: "genre query parameter is required" });
      }
      if (category === "related" && !id) {
        return res.status(400).json({ error: "id query parameter is required" });
      }

      const { tmdbService } = await import("./src/services/tmdb.service");
      const data = await tmdbService.browse(category, {
        type: mediaType,
        page,
        genre,
        id,
      });
      res.json(data);
    } catch (error) {
      res.status(500).json({ error: "Failed to browse content" });
    }
  });

  // Debug TMDB
  app.get("/api/debug/tmdb", async (req, res) => {
    try {
      const { tmdbService } = await import("./src/services/tmdb.service");
      const results = await tmdbService.getTrending('movie');
      res.json({
        keyPresent: !!process.env.TMDB_API_KEY,
        keyLength: process.env.TMDB_API_KEY?.length,
        testResultCount: results.length,
        results: results.slice(0, 2)
      });
    } catch (error: any) {
      res.status(500).json({
        error: error.message,
        details: error.response?.data
      });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    
    // Serve assets with long-term caching
    app.use('/assets', express.static(path.join(distPath, 'assets'), {
      etag: true,
      lastModified: true,
      setHeaders: (res) => {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    }));

    // General static files
    app.use(express.static(distPath, {
      etag: true,
      lastModified: true,
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
          res.setHeader('Pragma', 'no-cache');
          res.setHeader('Expires', '0');
        } else {
          res.setHeader('Cache-Control', 'public, max-age=3600');
        }
      }
    }));

    app.get("*", (req, res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`🚀 Server running on http://localhost:${PORT}`);
    console.log(`📡 API endpoints available at http://localhost:${PORT}/api`);
    console.log(`🎉 Socket.IO Watch Party server attached on port ${PORT}`);
  });

  // Initialize DB tables in background so port 3000 accepts API/page requests immediately
  import("./src/lib/db")
    .then(({ ensureDatabaseTables }) => ensureDatabaseTables())
    .catch((err) => {
      console.error("Failed to initialize database tables:", err);
    });

  // Build MiniSearch index on startup (and schedule 24h refresh) in background
  import("./src/services/tmdb.service")
    .then(({ initSearchIndex }) => initSearchIndex())
    .catch((err) => {
      console.error("Failed to initialize search index:", err);
    });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
});

