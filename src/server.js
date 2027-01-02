import "dotenv/config";
import http from "http";
import zlib from "zlib";
import express from "express";
import cors from "cors";
import { Server } from "socket.io";
import { connectDB } from "./config/db.js";
import authRoutes from "./routes/auth.js";
import chatRoutes from "./routes/chats.js";
import { registerSocketHandlers } from "./socket/index.js";

const app = express();
const DEFAULT_ORIGINS = [
  "https://chatfree-frontend.vercel.app",
  "http://localhost:5173",
  "http://localhost",
  "https://localhost",
  "capacitor://localhost",
  "ionic://localhost",
];
const allowedOrigins = Array.from(
  new Set([
    ...(process.env.CLIENT_ORIGINS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    ...DEFAULT_ORIGINS,
  ])
);

const corsOptions = {
  origin: (origin, cb) => {
    // Allow Electron file:// ("null"), native requests (no origin), and all allowed origins
    if (!origin || origin === "null" || allowedOrigins.includes(origin)) {
      return cb(null, true);
    }
    return cb(null, false);
  },
  credentials: true,
};

app.use(cors(corsOptions));
app.use(express.json({ limit: "12mb" }));

// Zero-dependency gzip compression for JSON API responses (rapid-fast payload delivery)
app.use((req, res, next) => {
  const accept = req.headers["accept-encoding"] || "";
  if (!accept.includes("gzip")) return next();
  const origJson = res.json.bind(res);
  res.json = (body) => {
    try {
      const str = JSON.stringify(body);
      if (str.length < 1024) return origJson(body);
      const gz = zlib.gzipSync(str, { level: 6 });
      res.setHeader("Content-Encoding", "gzip");
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Length", gz.length);
      return res.send(gz);
    } catch {
      return origJson(body);
    }
  };
  next();
});

app.get("/health", (_req, res) => res.status(200).send("ok"));
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "chatfree-server", timestamp: new Date().toISOString() });
});

app.use("/api/auth", authRoutes);
app.use("/api/chats", chatRoutes);

const server = http.createServer(app);
const io = new Server(server, {
  cors: corsOptions,
  transports: ["websocket", "polling"],
  perMessageDeflate: false,
  pingInterval: 10000,
  pingTimeout: 5000,
});
app.set("io", io);
registerSocketHandlers(io);

const PORT = Number(process.env.PORT || 5000);
connectDB(process.env.MONGODB_URI)
  .then(() => {
    server.listen(PORT, () => console.log(`[ChatFree API] Listening on http://localhost:${PORT}`));
  })
  .catch((err) => {
    console.error("[ChatFree API] Startup failed:", err.message);
    process.exit(1);
  });
