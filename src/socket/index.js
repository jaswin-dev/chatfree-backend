import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import User from "../models/User.js";
import Conversation from "../models/Conversation.js";
import Message from "../models/Message.js";

const onlineSockets = new Map();
const PARTICIPANT_FIELDS = "name phone email about avatarUrl avatarColor identityPublicKey isOnline lastSeen";
const SENDER_FIELDS = "name phone avatarUrl avatarColor identityPublicKey";

const pendingPairings = new Map();
const PAIR_TTL_MS = 3 * 60 * 1000;

function generatePairCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "CF-";
  for (let i = 0; i < 6; i += 1) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

export function registerSocketHandlers(io) {
  // Unauthenticated namespace strictly for Web/TV QR & Code login waiting room
  const pairNs = io.of("/pair");
  pairNs.on("connection", (pairSocket) => {
    pairSocket.on("pair:request", (ack) => {
      // Remove any old code belonging to this socket
      for (const [k, v] of pendingPairings.entries()) {
        if (v.socketId === pairSocket.id || Date.now() - v.createdAt > PAIR_TTL_MS) {
          pendingPairings.delete(k);
        }
      }
      let code = generatePairCode();
      while (pendingPairings.has(code)) code = generatePairCode();
      pendingPairings.set(code, {
        socketId: pairSocket.id,
        createdAt: Date.now(),
        ua: pairSocket.handshake.headers?.["user-agent"] || "",
      });
      ack?.({ code, expiresInMs: PAIR_TTL_MS });
    });

    pairSocket.on("disconnect", () => {
      for (const [k, v] of pendingPairings.entries()) {
        if (v.socketId === pairSocket.id) pendingPairings.delete(k);
      }
    });
  });

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error("Unauthorized"));
    try {
      const payload = jwt.verify(token, process.env.JWT_SECRET);
      socket.userId = payload.sub;
      return next();
    } catch {
      return next(new Error("Invalid token"));
    }
  });

  io.on("connection", async (socket) => {
    const userId = socket.userId;
    socket.join(`user:${userId}`);
    if (!onlineSockets.has(userId)) onlineSockets.set(userId, new Set());
    onlineSockets.get(userId).add(socket.id);

    // Cache sender info once per socket connection to avoid populate() on every message
    const [senderDoc, conversations] = await Promise.all([
      User.findByIdAndUpdate(userId, { isOnline: true }, { new: true }).select(SENDER_FIELDS).lean(),
      Conversation.find({ participants: userId }).select("_id").lean(),
    ]);
    socket.senderInfo = senderDoc || { _id: userId, name: "User" };
    io.emit("presence:update", { userId, isOnline: true });
    conversations.forEach((c) => socket.join(c._id.toString()));

    socket.on("conversation:join", (conversationId) => {
      if (conversationId) socket.join(String(conversationId));
    });

    // Real QR / Code Device Linking: logged-in phone approves waiting Web/TV socket
    socket.on("device:link", async ({ code = "" } = {}, ack) => {
      try {
        const normalized = String(code || "").trim().toUpperCase();
        const entry = pendingPairings.get(normalized);
        if (!entry || Date.now() - entry.createdAt > PAIR_TTL_MS) {
          pendingPairings.delete(normalized);
          return ack?.({ error: "Invalid or expired pairing code" });
        }
        pendingPairings.delete(normalized);

        const userDoc = await User.findById(userId).select(PARTICIPANT_FIELDS).lean();
        if (!userDoc) return ack?.({ error: "Account not found" });

        const signedToken = jwt.sign({ sub: String(userId) }, process.env.JWT_SECRET, {
          expiresIn: "30d",
        });

        const safeUser = {
          id: String(userDoc._id),
          name: userDoc.name,
          phone: userDoc.phone || "",
          email: userDoc.email || "",
          about: userDoc.about || "",
          avatarUrl: userDoc.avatarUrl || "",
          avatarColor: userDoc.avatarColor || "#00a884",
          identityPublicKey: userDoc.identityPublicKey || "",
        };

        const ua = entry.ua || "";
        const deviceLabel = /tv|smarttv|googletv|appletv/i.test(ua)
          ? "ChatFree Smart TV"
          : /electron/i.test(ua)
          ? "ChatFree Desktop"
          : "ChatFree Web";

        pairNs.to(entry.socketId).emit("pair:approved", {
          token: signedToken,
          user: safeUser,
        });

        return ack?.({ ok: true, deviceLabel });
      } catch (err) {
        return ack?.({ error: err.message || "Could not link device" });
      }
    });

    // Rapid-fast message delivery: pre-generate _id, broadcast immediately, persist in background
    socket.on("message:send", async ({ conversationId, isEncrypted = true, ciphertext = "", iv = "", plaintext = "", forwarded = false, replyTo = null }, ack) => {
      try {
        const convo = await Conversation.findOne({ _id: conversationId, participants: userId })
          .select("participants")
          .lean();
        if (!convo) return ack?.({ error: "Conversation not found" });

        const msgId = new mongoose.Types.ObjectId();
        const now = new Date();
        const liveMessage = {
          _id: msgId.toString(),
          conversationId,
          senderId: socket.senderInfo,
          isEncrypted,
          ciphertext,
          iv,
          plaintext: isEncrypted ? "" : plaintext,
          forwarded,
          replyTo: replyTo || null,
          reactions: [],
          status: "delivered",
          readBy: [userId],
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        };

        // 1. Broadcast immediately to all participant rooms + convo room (Socket.IO deduplicates per socket)
        let emitter = io.to(String(conversationId));
        convo.participants.forEach((pid) => {
          emitter = emitter.to(`user:${pid.toString()}`);
        });
        emitter.emit("message:new", liveMessage);
        ack?.({ message: liveMessage });

        // 2. Persist in DB & update conversation preview in parallel without delaying delivery
        await Message.create({
          _id: msgId,
          conversationId,
          senderId: userId,
          isEncrypted,
          ciphertext,
          iv,
          plaintext: isEncrypted ? "" : plaintext,
          forwarded,
          replyTo: replyTo || null,
          status: "delivered",
          readBy: [userId],
          createdAt: now,
          updatedAt: now,
        });

        const updatedConvo = await Conversation.findByIdAndUpdate(
          conversationId,
          { lastMessage: msgId, updatedAt: now },
          { new: true }
        )
          .populate("participants", PARTICIPANT_FIELDS)
          .populate("pendingMembers", PARTICIPANT_FIELDS)
          .populate("lastMessage")
          .lean();

        if (updatedConvo) {
          let convoEmitter = io.to(`user:${userId}`);
          convo.participants.forEach((pid) => {
            convoEmitter = convoEmitter.to(`user:${pid.toString()}`);
          });
          convoEmitter.emit("conversation:updated", updatedConvo);
        }
      } catch (err) {
        return ack?.({ error: err.message });
      }
    });

    // Mark messages as seen (turns sender's double-tick blue)
    socket.on("message:read", async ({ conversationId }) => {
      try {
        if (!conversationId) return;
        const convo = await Conversation.findOne({ _id: conversationId, participants: userId })
          .select("participants")
          .lean();
        if (!convo) return;

        const res = await Message.updateMany(
          {
            conversationId,
            senderId: { $ne: userId },
            readBy: { $ne: userId },
          },
          {
            $addToSet: { readBy: userId },
            $set: { status: "read" },
          }
        );

        if (res.modifiedCount > 0) {
          const payload = { conversationId, readerId: userId };
          let emitter = io.to(String(conversationId));
          convo.participants.forEach((pid) => {
            emitter = emitter.to(`user:${pid.toString()}`);
          });
          emitter.emit("messages:read", payload);
        }
      } catch {
        // ignore read receipt error
      }
    });

    socket.on("message:edit", async ({ messageId, isEncrypted = true, ciphertext = "", iv = "", plaintext = "" }) => {
      const msg = await Message.findOne({ _id: messageId, senderId: userId });
      if (!msg) return;
      msg.isEncrypted = isEncrypted;
      msg.ciphertext = ciphertext;
      msg.iv = iv;
      msg.plaintext = isEncrypted ? "" : plaintext;
      msg.edited = true;
      await msg.save();
      const populated = await Message.findById(msg._id).populate("senderId", SENDER_FIELDS).lean();
      io.to(msg.conversationId.toString()).emit("message:updated", populated);
    });

    socket.on("message:react", async ({ messageId, emoji }) => {
      const msg = await Message.findById(messageId);
      if (!msg) return;
      const idx = msg.reactions.findIndex(
        (r) => r.userId.toString() === userId && r.emoji === emoji
      );
      if (idx >= 0) {
        msg.reactions.splice(idx, 1);
      } else {
        msg.reactions.push({ userId, emoji });
      }
      await msg.save();
      const populated = await Message.findById(msg._id).populate("senderId", SENDER_FIELDS).lean();
      io.to(msg.conversationId.toString()).emit("message:updated", populated);
    });

    // Delete message ONLY for the deleting user (remains visible to other participants)
    socket.on("message:delete", async ({ messageId }) => {
      const msg = await Message.findById(messageId).select("conversationId").lean();
      if (!msg) return;
      const convo = await Conversation.findOne({ _id: msg.conversationId, participants: userId })
        .select("_id")
        .lean();
      if (!convo) return;
      await Message.updateOne({ _id: messageId }, { $addToSet: { deletedFor: userId } });
      io.to(`user:${userId}`).emit("message:deleted", { messageId, conversationId: msg.conversationId.toString() });
    });

    // ==================== REAL-TIME VOICE / VIDEO CALL SIGNALING ====================
    socket.on("call:invite", ({ callId, conversationId, type, targetUserIds = [], fromUser }) => {
      targetUserIds.forEach((tid) => {
        if (tid && tid !== userId) {
          io.to(`user:${tid}`).emit("call:incoming", {
            callId,
            conversationId,
            type,
            fromUser: { ...(fromUser || {}), id: userId },
          });
        }
      });
    });

    socket.on("call:accept", ({ callId, toUserId, fromUser, type = "Voice", conversationId = null }) => {
      if (!toUserId) return;
      io.to(`user:${toUserId}`).emit("call:accepted", {
        callId,
        type,
        conversationId,
        fromUser: { ...(fromUser || {}), id: userId },
      });
    });

    socket.on("call:decline", ({ callId, toUserId }) => {
      if (!toUserId) return;
      io.to(`user:${toUserId}`).emit("call:declined", { callId, fromUserId: userId });
    });

    socket.on("call:signal", ({ callId, toUserId, data }) => {
      if (!toUserId) return;
      io.to(`user:${toUserId}`).emit("call:signal", { callId, fromUserId: userId, data });
    });

    socket.on("call:end", ({ callId, targetUserIds = [] }) => {
      targetUserIds.forEach((tid) => {
        if (tid && tid !== userId) {
          io.to(`user:${tid}`).emit("call:ended", { callId, fromUserId: userId });
        }
      });
    });

    socket.on("disconnect", async () => {
      const sockets = onlineSockets.get(userId);
      if (sockets) {
        sockets.delete(socket.id);
        if (sockets.size === 0) {
          onlineSockets.delete(userId);
          const lastSeen = new Date();
          await User.findByIdAndUpdate(userId, { isOnline: false, lastSeen });
          io.emit("presence:update", { userId, isOnline: false, lastSeen });
        }
      }
    });
  });
}