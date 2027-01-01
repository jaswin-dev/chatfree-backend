import express from "express";
import jwt from "jsonwebtoken";
import User from "../models/User.js";
import { requireAuth } from "../middleware/auth.js";
import { verifyFirebaseIdToken } from "../config/firebaseAdmin.js";

const router = express.Router();
const AVATAR_COLORS = ["#00a884", "#0284c7", "#7c3aed", "#d97706", "#e11d48"];

function signToken(userId) {
  return jwt.sign({ sub: userId }, process.env.JWT_SECRET, { expiresIn: "30d" });
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizePhone(raw) {
  return raw ? String(raw).replace(/[^\d+]/g, "").trim() : "";
}

function normalizeEmail(raw) {
  return raw ? String(raw).trim().toLowerCase() : "";
}

async function findUniqueConflict({ name, email, phone, excludeUserId = null }) {
  const exclude = excludeUserId ? { _id: { $ne: excludeUserId } } : {};
  const cleanName = name ? String(name).trim() : "";
  const cleanEmail = normalizeEmail(email);
  const cleanPhone = normalizePhone(phone);

  if (cleanName) {
    const dupName = await User.findOne({ ...exclude, name: cleanName })
      .collation({ locale: "en", strength: 2 })
      .select("_id")
      .lean();
    if (dupName) return "Name is already taken. Please choose a unique name.";
  }
  if (cleanEmail) {
    const dupEmail = await User.findOne({ ...exclude, email: cleanEmail })
      .select("_id")
      .lean();
    if (dupEmail) return "Email is already registered to another account.";
  }
  if (cleanPhone) {
    const digits = cleanPhone.replace(/\D/g, "");
    const phoneOr = [{ phone: cleanPhone }];
    if (digits.length >= 6) {
      phoneOr.push({ phone: `+${digits}` });
      phoneOr.push({ phone: new RegExp(`${escapeRegex(digits.slice(-10))}$`) });
    }
    const dupPhone = await User.findOne({ ...exclude, $or: phoneOr })
      .select("_id")
      .lean();
    if (dupPhone) return "Phone number is already registered to another account.";
  }
  return null;
}

// Check if a phone number is already registered (so returning users only enter OTP)
router.post("/check-phone", async (req, res) => {
  try {
    const raw = String(req.body.phone || "").trim();
    const digits = raw.replace(/\D/g, "");
    if (digits.length < 6) return res.json({ exists: false });

    const existing = await User.findOne({
      $or: [
        { phone: raw },
        { phone: `+${digits}` },
        { phone: new RegExp(`${escapeRegex(digits.slice(-10))}$`) },
      ],
    }).select("_id name");

    return res.json({ exists: Boolean(existing) });
  } catch {
    return res.json({ exists: false });
  }
});

// Verify Firebase Phone or Google ID token and issue ChatFree session JWT
router.post("/firebase", async (req, res) => {
  try {
    const { idToken, name, identityPublicKey } = req.body;
    if (!idToken) return res.status(400).json({ error: "Firebase idToken is required" });

    const decoded = await verifyFirebaseIdToken(idToken);
    const provider = decoded.phone_number ? "firebase_phone" : "firebase_google";

    let user = await User.findOne({ firebaseUid: decoded.uid });
    if (!user) {
      const candidateName = (name || decoded.name || decoded.phone_number || "ChatFree User").trim();
      const candidatePhone = decoded.phone_number ? normalizePhone(decoded.phone_number) : undefined;
      const candidateEmail = decoded.email ? normalizeEmail(decoded.email) : undefined;

      const conflict = await findUniqueConflict({
        name: candidateName,
        email: candidateEmail,
        phone: candidatePhone,
      });
      if (conflict) return res.status(409).json({ error: conflict });

      user = await User.create({
        firebaseUid: decoded.uid,
        name: candidateName,
        phone: candidatePhone,
        email: candidateEmail,
        authProvider: provider,
        avatarUrl: decoded.picture || "",
        avatarColor: AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)],
        identityPublicKey: identityPublicKey || null,
      });
    } else {
      let dirty = false;
      if (name && name.trim() && user.name === user.phone) {
        const conflict = await findUniqueConflict({ name: name.trim(), excludeUserId: user._id });
        if (conflict) return res.status(409).json({ error: conflict });
        user.name = name.trim();
        dirty = true;
      }
      if (identityPublicKey) {
        user.identityPublicKey = identityPublicKey;
        dirty = true;
      }
      if (dirty) await user.save();
    }

    return res.json({
      token: signToken(user._id.toString()),
      user: user.toSafeJSON(),
    });
  } catch (err) {
    return res.status(401).json({ error: "Firebase authentication failed: " + err.message });
  }
});

router.put("/profile", requireAuth, async (req, res) => {
  try {
    const { name, email, phone, about, avatarUrl, identityPublicKey } = req.body;
    const conflict = await findUniqueConflict({
      name: typeof name === "string" && name.trim() ? name.trim() : undefined,
      email: typeof email === "string" && email.trim() ? email.trim() : undefined,
      phone: typeof phone === "string" && phone.trim() ? phone.trim() : undefined,
      excludeUserId: req.userId,
    });
    if (conflict) return res.status(409).json({ error: conflict });

    const update = {};
    if (typeof name === "string" && name.trim()) update.name = name.trim();
    if (typeof email === "string" && email.trim()) update.email = normalizeEmail(email);
    if (typeof phone === "string" && phone.trim()) update.phone = normalizePhone(phone);
    if (typeof about === "string") update.about = about.trim();
    if (typeof avatarUrl === "string") update.avatarUrl = avatarUrl;
    if (identityPublicKey) update.identityPublicKey = identityPublicKey;

    const user = await User.findByIdAndUpdate(req.userId, update, { new: true });
    return res.json({ user: user.toSafeJSON() });
  } catch (err) {
    if (err.code === 11000) {
      const field = Object.keys(err.keyPattern || {})[0] || "Field";
      return res.status(409).json({ error: `${field} must be unique.` });
    }
    return res.status(500).json({ error: err.message });
  }
});

router.get("/me", requireAuth, async (req, res) => {
  const user = await User.findById(req.userId);
  if (!user) return res.status(404).json({ error: "User not found" });
  return res.json({ user: user.toSafeJSON() });
});

// Return ONLY manually added contacts (never auto-list all users)
router.get("/contacts", requireAuth, async (req, res) => {
  const me = await User.findById(req.userId).populate(
    "contacts.userId",
    "name phone email about avatarUrl avatarColor identityPublicKey isOnline lastSeen"
  );
  if (!me) return res.status(404).json({ error: "User not found" });

  const q = (req.query.q || "").trim().toLowerCase();
  const list = (me.contacts || [])
    .filter((entry) => entry.userId)
    .map((entry) => {
      const u = entry.userId;
      return {
        id: u._id.toString(),
        name: entry.nickname || u.name,
        originalName: u.name,
        nickname: entry.nickname || "",
        phone: u.phone || "",
        email: u.email || "",
        about: u.about || "",
        avatarUrl: u.avatarUrl || "",
        avatarColor: u.avatarColor || "#00a884",
        identityPublicKey: u.identityPublicKey || null,
        isOnline: Boolean(u.isOnline),
        lastSeen: u.lastSeen,
      };
    })
    .filter((c) => {
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.originalName.toLowerCase().includes(q) ||
        c.phone.toLowerCase().includes(q) ||
        c.email.toLowerCase().includes(q)
      );
    });

  return res.json({ contacts: list });
});

// Manually add a contact by email, phone number, or exact name/nickname
router.post("/contacts", requireAuth, async (req, res) => {
  try {
    const rawIdentifier = String(req.body.identifier || "").trim();
    const nickname = String(req.body.nickname || "").trim();
    if (!rawIdentifier) {
      return res.status(400).json({ error: "Enter an email, phone number, or name." });
    }

    const digits = rawIdentifier.replace(/\D/g, "");
    const orFilters = [
      { email: rawIdentifier.toLowerCase() },
      { name: new RegExp(`^${escapeRegex(rawIdentifier)}$`, "i") },
    ];
    if (digits.length >= 6) {
      orFilters.push({ phone: rawIdentifier });
      orFilters.push({ phone: `+${digits}` });
      orFilters.push({ phone: new RegExp(`${escapeRegex(digits.slice(-10))}$`) });
    }

    const target = await User.findOne({ _id: { $ne: req.userId }, $or: orFilters });
    if (!target) {
      return res.status(404).json({ error: "No ChatFree user found with that email, number, or name." });
    }

    const me = await User.findById(req.userId);
    const existing = me.contacts.find((c) => c.userId.toString() === target._id.toString());
    if (existing) {
      if (nickname) existing.nickname = nickname;
    } else {
      me.contacts.push({ userId: target._id, nickname });
    }
    await me.save();

    return res.status(201).json({
      contact: {
        id: target._id.toString(),
        name: existing?.nickname || nickname || target.name,
        originalName: target.name,
        nickname: existing?.nickname || nickname || "",
        phone: target.phone || "",
        email: target.email || "",
        about: target.about || "",
        avatarUrl: target.avatarUrl || "",
        avatarColor: target.avatarColor || "#00a884",
        identityPublicKey: target.identityPublicKey || null,
        isOnline: Boolean(target.isOnline),
        lastSeen: target.lastSeen,
      },
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});


// Return all registered users for Group Create / Group Invite modal (keeps Contacts tab manual-only)
router.get("/group-candidates", requireAuth, async (req, res) => {
  try {
    const me = await User.findById(req.userId).select("contacts");
    const nickMap = new Map(
      (me?.contacts || []).map((c) => [c.userId.toString(), c.nickname || ""])
    );
    const users = await User.find({ _id: { $ne: req.userId } })
      .select("name phone email about avatarUrl avatarColor isOnline lastSeen")
      .sort({ name: 1 })
      .limit(200);
    const list = users.map((u) => {
      const id = u._id.toString();
      const nick = nickMap.get(id) || "";
      return {
        id,
        name: nick || u.name,
        originalName: u.name,
        nickname: nick,
        phone: u.phone || "",
        email: u.email || "",
        about: u.about || "",
        avatarUrl: u.avatarUrl || "",
        avatarColor: u.avatarColor || "#00a884",
        isOnline: Boolean(u.isOnline),
      };
    });
    return res.json({ users: list });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;
