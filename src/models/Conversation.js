import mongoose from "mongoose";

const conversationSchema = new mongoose.Schema(
  {
    isGroup: { type: Boolean, default: false },
    isPrivate: { type: Boolean, default: false },
    privateFor: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    groupName: { type: String, trim: true, default: "" },
    groupAdmin: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    participants: [{ type: mongoose.Schema.Types.ObjectId, ref: "User", required: true }],
    pendingMembers: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    lastMessage: { type: mongoose.Schema.Types.ObjectId, ref: "Message", default: null },
  },
  { timestamps: true }
);

conversationSchema.index({ participants: 1, updatedAt: -1 });
conversationSchema.index({ pendingMembers: 1, updatedAt: -1 });
conversationSchema.index({ privateFor: 1 });

export default mongoose.model("Conversation", conversationSchema);