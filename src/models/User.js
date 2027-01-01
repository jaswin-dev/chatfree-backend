import mongoose from "mongoose";

const contactEntrySchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    nickname: { type: String, trim: true, maxlength: 60, default: "" },
  },
  { _id: false }
);

const userSchema = new mongoose.Schema(
  {
    firebaseUid: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    phone: { type: String, sparse: true, unique: true, trim: true },
    email: { type: String, sparse: true, unique: true, trim: true, lowercase: true },
    authProvider: { type: String, enum: ["firebase_phone", "firebase_google"], required: true },
    about: { type: String, default: "Available", maxlength: 140 },
    avatarUrl: { type: String, default: "" },
    avatarColor: { type: String, default: "#00a884" },
    identityPublicKey: { type: Object, default: null },
    contacts: [contactEntrySchema],
    isOnline: { type: Boolean, default: false },
    lastSeen: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

userSchema.index({ name: 1 }, { unique: true, collation: { locale: "en", strength: 2 } });

userSchema.methods.toSafeJSON = function () {
  return {
    id: this._id.toString(),
    firebaseUid: this.firebaseUid,
    name: this.name,
    phone: this.phone || "",
    email: this.email || "",
    authProvider: this.authProvider,
    about: this.about,
    avatarUrl: this.avatarUrl,
    avatarColor: this.avatarColor,
    identityPublicKey: this.identityPublicKey,
    isOnline: this.isOnline,
    lastSeen: this.lastSeen,
  };
};

export default mongoose.model("User", userSchema);
