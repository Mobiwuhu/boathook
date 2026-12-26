import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { t } from "@boathook/i18n";
import type { Page } from "playwright";
import { artifactDirectory, defaultArtifactPath } from "../artifacts/store.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

export async function handlePdf(
	page: Page,
	out?: string,
	json = false,
): Promise<Response> {
	try {
		const outputPath =
			out || defaultArtifactPath(artifactDirectory("exports"), "page", "pdf");

		// Ensure directory exists
		const dir = dirname(outputPath);
		if (dir) {
			mkdirSync(dir, { recursive: true });
		}

		await page.pdf({ path: outputPath });

		return {
			...(json
				? jsonResponse({ path: resolve(outputPath) })
				: {
						ok: true as const,
						data: t("commands.pdf.pdfSaved", { outputPath }),
					}),
			attachments: [
				{
					name: t("commands.pdf.attachment.pDF"),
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
