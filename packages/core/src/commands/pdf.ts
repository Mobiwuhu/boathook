import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Page } from "playwright";
import { artifactDirectory, defaultArtifactPath } from "../artifacts/store.ts";
import type { Response } from "../ipc/protocol.ts";

export async function handlePdf(page: Page, args: string[]): Promise<Response> {
	try {
		const outputPath =
			args[0] ||
			defaultArtifactPath(artifactDirectory("exports"), "page", "pdf");

		// Ensure directory exists
		const dir = dirname(outputPath);
		if (dir) {
			mkdirSync(dir, { recursive: true });
		}

		await page.pdf({ path: outputPath });

		return {
			ok: true,
			data: `PDF saved to ${outputPath}`,
			attachments: [
				{
					name: "PDF",
					path: resolve(outputPath),
					contentType: "application/pdf",
				},
			],
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}
