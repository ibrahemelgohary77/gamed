import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { initializeApp, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const configPath = path.resolve(__dirname, "../../firebase-applet-config.json");

let projectId = process.env.FIREBASE_PROJECT_ID;
if (!projectId && fs.existsSync(configPath)) {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as { projectId?: string };
    projectId = raw.projectId;
  } catch (err) {
    console.warn("Could not parse firebase-applet-config.json:", err);
  }
}

if (!getApps().length) {
  initializeApp(projectId ? { projectId } : undefined);
}

export const adminAuth = getAuth();
