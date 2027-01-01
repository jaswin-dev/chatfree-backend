import mongoose from "mongoose";

export async function connectDB(uri) {
  if (!uri) throw new Error("MONGODB_URI is required in server/.env");
  mongoose.set("strictQuery", true);
  await mongoose.connect(uri);
  console.log("[ChatFree DB] Connected to MongoDB");
}
