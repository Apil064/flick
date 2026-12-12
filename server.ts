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
import type { WatchPartyRoom, RoomMediaState, ChatMessage } from "./src/types/watchParty";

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

  // Socket.IO for Watch Party rooms
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: "*",
      methods: ["GET", "POST"],
    },
  });

  const rooms = new Map<string, WatchPartyRoom>();

  const removeMemberFromRoom = (socketId: string, roomId: string) => {
    const room = rooms.get(roomId);
    if (!room) return;

    const index = room.members.findIndex((m) => m.id === socketId);
    if (index === -1) return;

    const [removed] = room.members.splice(index, 1);

    if (room.members.length === 0) {
      rooms.delete(roomId);
      return;
    }

    // Transfer host if the host left
    if (room.hostId === socketId) {
      room.members[0].isHost = true;
      room.hostId = room.members[0].id;
    }

    const systemMsg: ChatMessage = {
      id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      senderId: "system",
      senderName: "Watch Party",
      text: `${removed.name} left the party${room.hostId === room.members[0]?.id && removed.isHost ? `. ${room.members[0].name} is now host` : ""}.`,
      timestamp: Date.now(),
    };
    room.messages.push(systemMsg);
    if (room.messages.length > 100) room.messages.shift();

    io.to(roomId).emit("room_state", room);
    io.to(roomId).emit("chat_message", systemMsg);
  };

  io.on("connection", (socket) => {
    socket.on("create_room", (payload: { memberName?: string; state?: Partial<RoomMediaState> }, callback) => {
      try {
        const roomId = generateRoomId(rooms);
        const memberName = (payload?.memberName || "Host").trim().slice(0, 40) || "Host";
        const initialState: RoomMediaState = {
          tmdbId: String(payload?.state?.tmdbId || ""),
          type: payload?.state?.type === "tv" ? "tv" : "movie",
          season: Number(payload?.state?.season) || 1,
          episode: Number(payload?.state?.episode) || 1,
          server: payload?.state?.server === "server2" ? "server2" : "server1",
          title: String(payload?.state?.title || "Untitled"),
          posterPath: payload?.state?.posterPath,
          backdropPath: payload?.state?.backdropPath,
          hostTime: Math.max(0, Number(payload?.state?.hostTime) || 0),
          updatedAt: Date.now(),
        };

        const room: WatchPartyRoom = {
          roomId,
          hostId: socket.id,
          members: [
            {
              id: socket.id,
              name: memberName,
              isHost: true,
              joinedAt: Date.now(),
            },
          ],
          state: initialState,
          messages: [
            {
              id: `sys-${Date.now()}`,
              senderId: "system",
              senderName: "Watch Party",
              text: `${memberName} created room ${roomId}.`,
              timestamp: Date.now(),
            },
          ],
        };

        rooms.set(roomId, room);
        socket.join(roomId);
        socket.emit("room_state", room);

        if (typeof callback === "function") {
          callback({ ok: true, room });
        }
      } catch (err) {
        if (typeof callback === "function") {
          callback({ ok: false, error: "Failed to create room" });
        }
      }
    });

    socket.on("join_room", (payload: { roomId?: string; memberName?: string }, callback) => {
      const normalizedId = String(payload?.roomId || "").trim().toUpperCase();
      const room = rooms.get(normalizedId);

      if (!room) {
        if (typeof callback === "function") {
          callback({ ok: false, error: `Room "${normalizedId || "unknown"}" not found or has ended.` });
        }
        return;
      }

      const memberName = (payload?.memberName || "Guest").trim().slice(0, 40) || "Guest";
      const existingMember = room.members.find((m) => m.id === socket.id);

      if (!existingMember) {
        room.members.push({
          id: socket.id,
          name: memberName,
          isHost: room.hostId === socket.id,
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
      }

      socket.join(normalizedId);
      io.to(normalizedId).emit("room_state", room);

      if (typeof callback === "function") {
        callback({ ok: true, room });
      }
    });

    socket.on("leave_room", (payload: { roomId?: string }) => {
      const normalizedId = String(payload?.roomId || "").trim().toUpperCase();
      if (!normalizedId) return;
      socket.leave(normalizedId);
      removeMemberFromRoom(socket.id, normalizedId);
    });

    socket.on("host_update", (payload: { roomId?: string; state?: Partial<RoomMediaState> }) => {
      const normalizedId = String(payload?.roomId || "").trim().toUpperCase();
      const room = rooms.get(normalizedId);
      if (!room || room.hostId !== socket.id || !payload?.state) return;

      const s = payload.state;
      room.state = {
        ...room.state,
        ...(s.tmdbId !== undefined ? { tmdbId: String(s.tmdbId) } : {}),
        ...(s.type !== undefined ? { type: s.type === "tv" ? "tv" : "movie" } : {}),
        ...(s.season !== undefined ? { season: Number(s.season) || 1 } : {}),
        ...(s.episode !== undefined ? { episode: Number(s.episode) || 1 } : {}),
        ...(s.server !== undefined ? { server: s.server === "server2" ? "server2" : "server1" } : {}),
        ...(s.title !== undefined ? { title: String(s.title) } : {}),
        ...(s.posterPath !== undefined ? { posterPath: s.posterPath } : {}),
        ...(s.backdropPath !== undefined ? { backdropPath: s.backdropPath } : {}),
        ...(s.hostTime !== undefined ? { hostTime: Math.max(0, Number(s.hostTime) || 0) } : {}),
        updatedAt: Date.now(),
      };

      socket.to(normalizedId).emit("host_update", room.state);
      io.to(normalizedId).emit("room_state", room);
    });

    socket.on("host_time", (payload: { roomId?: string; hostTime?: number }) => {
      const normalizedId = String(payload?.roomId || "").trim().toUpperCase();
      const room = rooms.get(normalizedId);
      if (!room || room.hostId !== socket.id) return;

      const hostTime = Math.max(0, Number(payload?.hostTime) || 0);
      room.state.hostTime = hostTime;
      room.state.updatedAt = Date.now();

      io.to(normalizedId).emit("host_time", {
        hostTime: room.state.hostTime,
        updatedAt: room.state.updatedAt,
      });
    });

    socket.on("chat_message", (payload: { roomId?: string; text?: string }) => {
      const normalizedId = String(payload?.roomId || "").trim().toUpperCase();
      const room = rooms.get(normalizedId);
      if (!room) return;

      const text = String(payload?.text || "").trim().slice(0, 500);
      if (!text) return;

      const member = room.members.find((m) => m.id === socket.id);
      if (!member) return;

      const message: ChatMessage = {
        id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        senderId: socket.id,
        senderName: member.name,
        text,
        timestamp: Date.now(),
      };

      room.messages.push(message);
      if (room.messages.length > 100) room.messages.shift();

      io.to(normalizedId).emit("chat_message", message);
    });

    socket.on("disconnecting", () => {
      for (const roomId of socket.rooms) {
        if (roomId !== socket.id) {
          removeMemberFromRoom(socket.id, roomId);
        }
      }
    });
  });

  // Fix express-rate-limit trust proxy warning
  app.set('trust proxy', 1);

  // Security & Middleware
  app.use(helmet({
    contentSecurityPolicy: false, // Disable for development to allow Vite & Embeds
  }));
  app.use(cors());
  app.use(express.json());
  
  // Health Check - BEFORE auth middleware
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  // Clerk Auth Middleware
  const { authMiddleware } = await import("./src/middleware/auth.middleware");
  app.use(authMiddleware);

  // Rate Limiting
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 100, // limit each IP to 100 requests per windowMs
  });
  app.use("/api/", limiter);

  // API Routes
  app.use("/api/movies", movieRoutes);
  app.use("/api/tv", tvRoutes);
  app.use("/api/user", userRoutes);
  app.use("/api/embed", embedRoutes);

  // Search endpoint
  app.get("/api/search", async (req, res) => {
    try {
      const { q, page } = req.query;
      const { tmdbService } = await import("./src/services/tmdb.service");
      const data = await tmdbService.searchMulti(q as string, Number(page) || 1);
      res.json(data);
    } catch (error) {
      res.status(500).json({ error: "Failed to search" });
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

  httpServer.listen(PORT, "0.0.0.0", async () => {
    console.log(`🚀 Server running on http://localhost:${PORT}`);
    console.log(`📡 API endpoints available at http://localhost:${PORT}/api`);
    console.log(`🎉 Socket.IO Watch Party server attached on port ${PORT}`);
    
    // Check DB Connection
    try {
      const { query } = await import("./src/lib/db");
      await query("SELECT 1");
      console.log("✅ Database connection successful");
    } catch (err: any) {
      console.error("⚠️ Database connection failed. Watchlist and History features may not work.");
      console.error("   Error:", err.message);
    }
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
});

