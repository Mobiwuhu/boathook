import {
	noScreenshots,
	type ScreenshotImage,
	screenshotImages,
} from "../artifacts/screenshots.ts";
import { writeArtifact } from "../artifacts/store.ts";
import type { Response } from "../ipc/protocol.ts";

function formatTimestamp(date: Date): string {
	return date
		.toISOString()
		.replace("T", " ")
		.replace(/\.\d+Z$/, " UTC");
}

function generateHtml(title: string, screenshots: ScreenshotImage[]): string {
	const now = new Date();

	const screenshotCards = screenshots
		.map(
			(s) => `
      <div class="card">
        <a href="${s.base64}" target="_blank">
          <img src="${s.base64}" alt="${Bun.escapeHTML(s.name)}" loading="lazy" />
        </a>
        <div class="card-info">
          <span class="filename">${Bun.escapeHTML(s.name)}</span>
          <span class="timestamp">${formatTimestamp(s.mtime)}</span>
        </div>
      </div>`,
		)
		.join("\n");

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${Bun.escapeHTML(title)}</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    background: #1a1a2e;
    color: #e0e0e0;
    min-height: 100vh;
    padding: 2rem;
  }
  header {
    max-width: 1200px;
    margin: 0 auto 2rem;
    padding-bottom: 1.5rem;
    border-bottom: 1px solid #333;
  }
  header h1 {
    font-size: 1.75rem;
    font-weight: 600;
    color: #f0f0f0;
    margin-bottom: 0.5rem;
  }
  header .meta {
    font-size: 0.875rem;
    color: #888;
  }
  .summary {
    max-width: 1200px;
    margin: 0 auto 2rem;
    padding: 1rem 1.25rem;
    background: #16213e;
    border-radius: 8px;
    font-size: 0.9rem;
    color: #ccc;
  }
  .summary strong { color: #f0f0f0; }
  .grid {
    max-width: 1200px;
    margin: 0 auto;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
    gap: 1.5rem;
  }
  .card {
    background: #0f3460;
    border-radius: 8px;
    overflow: hidden;
    transition: transform 0.15s ease;
  }
  .card:hover { transform: translateY(-2px); }
  .card a { display: block; }
  .card img {
    width: 100%;
    height: auto;
    display: block;
    border-bottom: 1px solid #1a1a2e;
  }
  .card-info {
    padding: 0.75rem 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }
  .filename {
    font-size: 0.8rem;
    font-weight: 500;
    color: #e0e0e0;
    word-break: break-all;
  }
  .timestamp {
    font-size: 0.75rem;
    color: #888;
  }
</style>
</head>
<body>
  <header>
    <h1>${Bun.escapeHTML(title)}</h1>
    <div class="meta">Generated ${formatTimestamp(now)}</div>
  </header>
  <div class="summary">
    <strong>${screenshots.length}</strong> screenshot${screenshots.length === 1 ? "" : "s"} included
  </div>
  <div class="grid">${screenshotCards}</div>
</body>
</html>`;
}

export async function handleReport(
	{
		out,
		title = "boathook QA Report",
		screenshots: dir,
	}: { out: string; title?: string; screenshots?: string },
	signal?: AbortSignal,
): Promise<Response> {
	const screenshots = screenshotImages(dir);
	if (!screenshots.length) return noScreenshots;
	await writeArtifact(
		out,
		Buffer.from(generateHtml(title, screenshots)),
		signal,
	);
	return {
		ok: true,
		data: `Report written to ${out} (${screenshots.length} screenshot${screenshots.length === 1 ? "" : "s"})`,
	};
}
