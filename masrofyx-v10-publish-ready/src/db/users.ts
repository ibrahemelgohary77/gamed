import { db } from "./index.ts";
import { users } from "./schema.ts";

export async function getOrCreateUser(uid: string, email: string) {
  try {
    const result = await db
      .insert(users)
      .values({
        uid,
        email: email || "user@masrofy.app",
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          email: email || "user@masrofy.app",
        },
      })
      .returning();

    return result[0];
  } catch (error) {
    console.error("Database user upsert failed:", error);
    throw new Error("Failed to get or create user record.", { cause: error });
  }
}
