import { CommandError } from "@boathook/plugin-sdk";
import type { BrowserContext, CDPSession, Page } from "playwright";

export type GeoLocation = {
	latitude: number;
	longitude: number;
	accuracy: number;
};
export type GeoSetting = { origin: string; location: GeoLocation };
type Permission = "prompt" | "denied" | "granted";

export function applyGeolocation(
	client: CDPSession,
	location?: GeoLocation,
): Promise<unknown> {
	return location
		? client.send("Emulation.setGeolocationOverride", location)
		: client.send("Emulation.clearGeolocationOverride");
}

// CDP geolocation is target-local. Chrome's permission changes belong to the
// browser context and origin, where several managed tabs can share one grant.
export class LocationPermissions {
	private readonly granted = new Map<
		string,
		{ prior: Permission; owners: Set<Page> }
	>();
	private session?: CDPSession;
	private contextId?: string;

	constructor(private readonly context?: BrowserContext) {}

	private async set(origin: string, setting: Permission) {
		if (!this.session)
			throw new Error("Geo permission connection is unavailable.");
		await this.session.send("Browser.setPermission", {
			permission: { name: "geolocation" },
			origin,
			setting,
			browserContextId: this.contextId,
		});
	}

	async acquire(page: Page, client: CDPSession, origin: string) {
		const grant = this.granted.get(origin);
		if (grant) {
			grant.owners.add(page);
			return;
		}
		if (!this.session) {
			const browser = this.context?.browser();
			if (!browser)
				throw new Error("Geo permission connection is unavailable.");
			const { targetInfo } = await client.send("Target.getTargetInfo");
			this.contextId = targetInfo.browserContextId;
			this.session = await browser.newBrowserCDPSession();
		}
		const prior = await page.evaluate(async () => {
			if (!isSecureContext) return null;
			return (await navigator.permissions.query({ name: "geolocation" })).state;
		});
		if (!prior || new URL(page.url()).origin !== origin)
			throw new CommandError(
				"GEO_ORIGIN_REQUIRED",
				"Select a stable, secure HTTP or HTTPS page to set geolocation.",
				2,
			);
		await this.set(origin, "granted");
		this.granted.set(origin, { prior, owners: new Set([page]) });
	}

	async release(page: Page, origin: string) {
		const grant = this.granted.get(origin);
		if (!grant?.owners.has(page)) return;
		if (grant.owners.size > 1) {
			grant.owners.delete(page);
			return;
		}
		await this.set(origin, grant.prior);
		this.granted.delete(origin);
	}
}
