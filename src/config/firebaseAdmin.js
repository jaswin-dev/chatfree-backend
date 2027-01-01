import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import admin from "firebase-admin";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(__dirname, "../..");

export function initFirebaseAdmin() {
  if (admin.apps.length > 0) return admin;
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
  } else {
    const credEnv = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    const resolvedPath = credEnv
      ? path.resolve(serverRoot, credEnv)
      : path.join(serverRoot, "firebase-service-account.json");
    if (fs.existsSync(resolvedPath)) {
      const serviceAccount = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      });
    } else {
      delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      admin.initializeApp({
        projectId: process.env.FIREBASE_PROJECT_ID || "chatfree-d9e7b",
      });
    }
  }
  console.log("[ChatFree Auth] Firebase Admin initialized");
  return admin;
}

export async function verifyFirebaseIdToken(idToken) {
  const fb = initFirebaseAdmin();
  return fb.auth().verifyIdToken(idToken);
}
