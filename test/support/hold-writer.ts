import { Database } from "bun:sqlite";

// Only for cross-process fault injection. A reserved writer still permits
// readers, so a real daemon can reject a save and accept a later retry.
export function holdWriter(path: string) {
	const db = new Database(path, { readwrite: true, create: false });
	try {
		db.run("BEGIN IMMEDIATE");
		return () => db.close();
	} catch (error) {
		db.close();
		throw error;
	}
}
