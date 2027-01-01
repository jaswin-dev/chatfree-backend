import "dotenv/config";
import http from "http";
import express from "express";
import cors from "cors";
import { Server } from "socket.io";
import { connectDB } from "./config/db.js";
import authRoutes from "./routes/auth.js";
import chatRoutes from "./routes/chats.js";
import { registerSocketHandlers } from "./socket/index.js";

const app = express();
const allowedOrigins = (process.env.CLIENT_ORIGINS || "http://localhost:5173")
  .split(",")
  .map((s) => s.trim());

app.use(cors({ origin: allowedOrigins, credentials: true }));
app.use(express.json({ limit: "12mb" }));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "chatfree-server", timestamp: new Date().toISOString() });
});

app.use("/api/auth", authRoutes);
app.use("/api/chats", chatRoutes);

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: allowedOrigins, credentials: true } });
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
