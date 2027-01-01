import jwt from "jsonwebtoken";
import User from "../models/User.js";
import Conversation from "../models/Conversation.js";
import Message from "../models/Message.js";

const onlineSockets = new Map();
const PARTICIPANT_FIELDS = "name phone email about avatarUrl avatarColor identityPublicKey isOnline lastSeen";

export function registerSocketHandlers(io) {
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

    await User.findByIdAndUpdate(userId, { isOnline: true });
    io.emit("presence:update", { userId, isOnline: true });

    const conversations = await Conversation.find({ participants: userId }).select("_id");
    conversations.forEach((c) => socket.join(c._id.toString()));

    socket.on("conversation:join", (conversationId) => socket.join(conversationId));

    socket.on("message:send", async ({ conversationId, isEncrypted = true, ciphertext = "", iv = "", plaintext = "", forwarded = false, replyTo = null }, ack) => {
      try {
        const convo = await Conversation.findOne({ _id: conversationId, participants: userId });
        if (!convo) return ack?.({ error: "Conversation not found" });

        const msg = await Message.create({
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
        });

        const updatedConvo = await Conversation.findByIdAndUpdate(
          conversationId,
          { lastMessage: msg._id, updatedAt: new Date() },
          { new: true }
        )
          .populate("participants", PARTICIPANT_FIELDS)
          .populate("pendingMembers", PARTICIPANT_FIELDS)
          .populate("lastMessage");

        const populated = await Message.findById(msg._id).populate(
          "senderId",
          "name phone avatarUrl avatarColor identityPublicKey"
        );

        io.to(conversationId).emit("message:new", populated);
        convo.participants.forEach((pid) => {
          const room = `user:${pid.toString()}`;
          io.to(room).emit("message:new", populated);
          io.to(room).emit("conversation:updated", updatedConvo);
        });
        return ack?.({ message: populated });
      } catch (err) {
        return ack?.({ error: err.message });
      }
    });

    // Mark messages as seen (turns sender's double-tick blue)
    socket.on("message:read", async ({ conversationId }) => {
      try {
        if (!conversationId) return;
        const convo = await Conversation.findOne({ _id: conversationId, participants: userId });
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
          io.to(conversationId).emit("messages:read", payload);
          convo.participants.forEach((pid) => {
            io.to(`user:${pid.toString()}`).emit("messages:read", payload);
          });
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
      const populated = await Message.findById(msg._id).populate(
        "senderId",
        "name phone avatarUrl avatarColor identityPublicKey"
      );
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
      const populated = await Message.findById(msg._id).populate(
        "senderId",
        "name phone avatarUrl avatarColor identityPublicKey"
      );
      io.to(msg.conversationId.toString()).emit("message:updated", populated);
    });

    // Delete message ONLY for the deleting user (remains visible to other participants)
    socket.on("message:delete", async ({ messageId }) => {
      const msg = await Message.findById(messageId);
      if (!msg) return;
      const convo = await Conversation.findOne({ _id: msg.conversationId, participants: userId });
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
