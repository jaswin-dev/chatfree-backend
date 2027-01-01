import express from "express";
import Conversation from "../models/Conversation.js";
import Message from "../models/Message.js";
import { requireAuth } from "../middleware/auth.js";

const router = express.Router();
const PARTICIPANT_FIELDS = "name phone email about avatarUrl avatarColor identityPublicKey isOnline lastSeen";

function formatConvoForUser(convo, viewerId) {
  if (!convo) return convo;
  const obj = typeof convo.toObject === "function" ? convo.toObject() : { ...convo };
  const uid = String(viewerId);
  const privateForIds = (obj.privateFor || []).map(String);
  obj.isPrivate = privateForIds.includes(uid);
  return obj;
}

async function populateConvo(id) {
  return Conversation.findById(id)
    .populate("participants", PARTICIPANT_FIELDS)
    .populate("pendingMembers", PARTICIPANT_FIELDS)
    .populate("lastMessage")
    .lean();
}

router.get("/", requireAuth, async (req, res) => {
  const filter = { $or: [{ participants: req.userId }, { pendingMembers: req.userId }] };
  if (req.query.private === "true") filter.privateFor = req.userId;
  if (req.query.private === "false") filter.privateFor = { $ne: req.userId };

  const raw = await Conversation.find(filter)
    .populate("participants", PARTICIPANT_FIELDS)
    .populate("pendingMembers", PARTICIPANT_FIELDS)
    .populate("lastMessage")
    .sort({ updatedAt: -1 })
    .lean();

  const seenPairs = new Map();
  const conversations = [];
  for (const item of raw) {
    const c = formatConvoForUser(item, req.userId);
    if (!c.isGroup && Array.isArray(c.participants) && c.participants.length === 2) {
      const key = c.participants.map((p) => String(p._id || p)).sort().join(":");
      const prevIdx = seenPairs.get(key);
      if (prevIdx !== undefined) {
        if (c.isPrivate && !conversations[prevIdx].isPrivate) {
          conversations[prevIdx] = c;
        }
        continue;
      }
      seenPairs.set(key, conversations.length);
    }
    conversations.push(c);
  }
  return res.json({ conversations });
});

router.post("/", requireAuth, async (req, res) => {
  try {
    const { participantIds = [], isGroup = false, isPrivate = false, groupName = "" } = req.body;
    const invitedIds = Array.from(new Set(participantIds.filter((id) => id && id !== req.userId)));
    const uniqueIds = Array.from(new Set([req.userId, ...invitedIds]));

    if (!isGroup && uniqueIds.length === 2) {
      const allMatches = await Conversation.find({
        isGroup: false,
        participants: { $all: uniqueIds, $size: 2 },
      })
        .populate("participants", PARTICIPANT_FIELDS)
        .populate("pendingMembers", PARTICIPANT_FIELDS)
        .populate("lastMessage")
        .sort({ updatedAt: -1 });

      if (allMatches.length > 0) {
        const existing = allMatches[0];
        if (isPrivate) {
          await Conversation.updateOne(
            { _id: existing._id },
            { $addToSet: { privateFor: req.userId }, $set: { isPrivate: false } }
          );
          const refreshed = await populateConvo(existing._id);
          return res.json({ conversation: formatConvoForUser(refreshed, req.userId) });
        }
        return res.json({ conversation: formatConvoForUser(existing, req.userId) });
      }
    }

    const convo = await Conversation.create({
      isGroup,
      isPrivate: false,
      privateFor: isPrivate ? [req.userId] : [],
      groupName: isGroup ? (groupName.trim() || "New Group") : "",
      groupAdmin: isGroup ? req.userId : null,
      participants: isGroup ? [req.userId] : uniqueIds,
      pendingMembers: isGroup ? invitedIds : [],
    });
    const populated = await populateConvo(convo._id);

    const io = req.app.get("io");
    if (io) {
      uniqueIds.forEach((pid) =>
        io.to(`user:${pid}`).emit("conversation:new", formatConvoForUser(populated, pid))
      );
    }

    return res.status(201).json({ conversation: formatConvoForUser(populated, req.userId) });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post("/:conversationId/accept", requireAuth, async (req, res) => {
  try {
    const { conversationId } = req.params;
    const convo = await Conversation.findOneAndUpdate(
      { _id: conversationId, isGroup: true, $or: [{ pendingMembers: req.userId }, { participants: req.userId }] },
      { $pull: { pendingMembers: req.userId }, $addToSet: { participants: req.userId } },
      { new: true }
    );
    if (!convo) return res.status(404).json({ error: "Group invitation not found" });

    const populated = await populateConvo(convo._id);
    const io = req.app.get("io");
    if (io) {
      const allIds = [
        ...convo.participants.map((p) => p.toString()),
        ...(convo.pendingMembers || []).map((p) => p.toString()),
      ];
      allIds.forEach((pid) =>
        io.to(`user:${pid}`).emit("conversation:updated", formatConvoForUser(populated, pid))
      );
    }
    return res.json({ conversation: formatConvoForUser(populated, req.userId) });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post("/:conversationId/members", requireAuth, async (req, res) => {
  try {
    const { conversationId } = req.params;
    const { memberIds = [] } = req.body;
    const convo = await Conversation.findOne({ _id: conversationId, isGroup: true, participants: req.userId });
    if (!convo) return res.status(404).json({ error: "Group not found" });

    const existingSet = new Set([
      ...convo.participants.map((p) => p.toString()),
      ...(convo.pendingMembers || []).map((p) => p.toString()),
    ]);
    const newInvites = memberIds.filter((id) => id && !existingSet.has(String(id)));
    if (newInvites.length > 0) {
      await Conversation.updateOne(
        { _id: conversationId },
        { $addToSet: { pendingMembers: { $each: newInvites } } }
      );
    }

    const populated = await populateConvo(conversationId);
    const io = req.app.get("io");
    if (io) {
      newInvites.forEach((pid) =>
        io.to(`user:${pid}`).emit("conversation:new", formatConvoForUser(populated, pid))
      );
      convo.participants.forEach((pid) =>
        io.to(`user:${pid.toString()}`).emit("conversation:updated", formatConvoForUser(populated, pid))
      );
    }
    return res.json({ conversation: formatConvoForUser(populated, req.userId) });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post("/:conversationId/exit", requireAuth, async (req, res) => {
  try {
    const { conversationId } = req.params;
    const convo = await Conversation.findOne({
      _id: conversationId,
      isGroup: true,
      $or: [{ participants: req.userId }, { pendingMembers: req.userId }],
    });
    if (!convo) return res.status(404).json({ error: "Group not found" });

    await Conversation.updateOne(
      { _id: conversationId },
      { $pull: { participants: req.userId, pendingMembers: req.userId, privateFor: req.userId } }
    );

    const updated = await populateConvo(conversationId);
    const io = req.app.get("io");
    if (io) {
      io.to(`user:${req.userId}`).emit("conversation:deleted", { conversationId });
      if (updated) {
        const remaining = [
          ...updated.participants.map((p) => p._id.toString()),
          ...(updated.pendingMembers || []).map((p) => p._id.toString()),
        ];
        remaining.forEach((pid) =>
          io.to(`user:${pid}`).emit("conversation:updated", formatConvoForUser(updated, pid))
        );
      }
    }

    return res.json({ exited: true, conversationId });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Toggle Private ONLY for the requesting user (never affects the other participant)
router.patch("/:conversationId/private", requireAuth, async (req, res) => {
  try {
    const { conversationId } = req.params;
    const makePrivate = Boolean(req.body.isPrivate);
    const updateOp = makePrivate
      ? { $addToSet: { privateFor: req.userId }, $set: { isPrivate: false } }
      : { $pull: { privateFor: req.userId }, $set: { isPrivate: false } };

    const convo = await Conversation.findOneAndUpdate(
      { _id: conversationId, participants: req.userId },
      updateOp,
      { new: true }
    )
      .populate("participants", PARTICIPANT_FIELDS)
      .populate("pendingMembers", PARTICIPANT_FIELDS)
      .populate("lastMessage")
      .lean();

    if (!convo) return res.status(404).json({ error: "Conversation not found" });
    return res.json({ conversation: formatConvoForUser(convo, req.userId) });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.delete("/:conversationId", requireAuth, async (req, res) => {
  try {
    const { conversationId } = req.params;
    const convo = await Conversation.findOne({
      _id: conversationId,
      $or: [{ participants: req.userId }, { pendingMembers: req.userId }],
    });
    if (!convo) return res.status(404).json({ error: "Conversation not found" });

    if (convo.isGroup) {
      await Conversation.updateOne(
        { _id: conversationId },
        { $pull: { participants: req.userId, pendingMembers: req.userId, privateFor: req.userId } }
      );
      const io = req.app.get("io");
      if (io) io.to(`user:${req.userId}`).emit("conversation:deleted", { conversationId });
      return res.json({ deleted: true, conversationId });
    }

    const participantIds = convo.participants.map((p) => p.toString());
    await Message.deleteMany({ conversationId });
    await Conversation.deleteOne({ _id: conversationId });

    const io = req.app.get("io");
    if (io) {
      participantIds.forEach((pid) => io.to(`user:${pid}`).emit("conversation:deleted", { conversationId }));
    }

    return res.json({ deleted: true, conversationId });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.get("/:conversationId/messages", requireAuth, async (req, res) => {
  const { conversationId } = req.params;
  const convo = await Conversation.findOne({ _id: conversationId, participants: req.userId });
  if (!convo) return res.status(404).json({ error: "Conversation not found" });

  const messages = await Message.find({ conversationId, deletedFor: { $ne: req.userId } })
    .populate("senderId", "name phone avatarUrl avatarColor identityPublicKey")
    .sort({ createdAt: -1 })
    .limit(150)
    .lean();
  messages.reverse();
  return res.json({ messages });
});

export default router;