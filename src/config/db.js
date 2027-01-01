import mongoose from "mongoose";

export async function connectDB(uri) {
  if (!uri) throw new Error("MONGODB_URI is required in server/.env");
  mongoose.set("strictQuery", true);
  await mongoose.connect(uri, {
    maxPoolSize: 20,
    minPoolSize: 5,
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 45000,
  });
  console.log("[ChatFree DB] Connected to MongoDB");

  // Ensure fast query & uniqueness indexes in background without blocking startup
  const db = mongoose.connection.db;
  Promise.allSettled([
    db.collection("messages").createIndex({ conversationId: 1, createdAt: -1 }),
    db.collection("conversations").createIndex({ participants: 1, updatedAt: -1 }),
    db.collection("users").createIndex(
      { name: 1 },
      { unique: true, sparse: true, collation: { locale: "en", strength: 2 } }
    ),
    db.collection("users").createIndex({ email: 1 }, { unique: true, sparse: true }),
    db.collection("users").createIndex({ phone: 1 }, { unique: true, sparse: true }),
  ]).catch(() => {});
}
