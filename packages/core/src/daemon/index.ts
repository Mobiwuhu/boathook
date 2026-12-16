// The retention worker needs session storage, never a browser or command catalog.
export { runSessionRetention } from "../session/supervisor.ts";

export async function runSessionDaemon() {
	const daemon = await import("./main.ts");
	await daemon.runSessionDaemon();
}
