import {
	noScreenshots,
	type ScreenshotImage,
	screenshotImages,
} from "../artifacts/screenshots.ts";
import {
	artifactDirectory,
	defaultArtifactPath,
	listArtifactFiles,
	writeArtifact,
} from "../artifacts/store.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

export async function createReplay(
	label = "Session",
	out = defaultArtifactPath(artifactDirectory("replays"), "replay", "html"),
	signal?: AbortSignal,
): Promise<Response> {
	const screenshots = screenshotImages().reverse();
	if (!screenshots.length) return noScreenshots;
	await writeArtifact(
		out,
		Buffer.from(generateReplayHtml(screenshots, Bun.escapeHTML(label))),
		signal,
	);
	return {
		ok: true,
		data: `Screenshot timeline generated: ${out} (${screenshots.length} screenshots)`,
	};
}

export function listReplays(json = false): Response {
	const files = listArtifactFiles(artifactDirectory("replays"), {
		singular: "replay",
		plural: "replays",
		extensions: new Set([".html"]),
	});
	if (json)
		return jsonResponse(files.map(({ name, path }) => ({ name, path })));
	return {
		ok: true,
		data: files.length
			? files.map((f) => f.path).join("\n")
			: "No screenshot timelines found.",
	};
}

function generateReplayHtml(entries: ScreenshotImage[], sessionName: string) {
	const entriesJson = JSON.stringify(entries).replaceAll("<", "\\u003c");
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>boathook Screenshot Timeline — ${sessionName}</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #0d1117; color: #c9d1d9; }
  .header { padding: 20px 30px; background: #161b22; border-bottom: 1px solid #30363d; display: flex; align-items: center; gap: 16px; }
  .header h1 { font-size: 20px; font-weight: 600; }
  .header .meta { color: #8b949e; font-size: 14px; }
  .container { display: flex; height: calc(100vh - 65px); }
  .timeline { width: 350px; overflow-y: auto; border-right: 1px solid #30363d; background: #0d1117; }
  .timeline-entry { padding: 12px 16px; border-bottom: 1px solid #21262d; cursor: pointer; transition: background 0.15s; }
  .timeline-entry:hover { background: #161b22; }
  .timeline-entry.active { background: #1f6feb22; border-left: 3px solid #58a6ff; }
  .timeline-entry .time { font-size: 11px; color: #8b949e; font-family: monospace; }
  .timeline-entry .cmd { font-size: 14px; font-weight: 500; margin-top: 2px; }
  .viewer { flex: 1; overflow: auto; padding: 24px; display: flex; flex-direction: column; align-items: center; }
  .viewer img { max-width: 100%; border: 1px solid #30363d; border-radius: 8px; box-shadow: 0 4px 12px rgba(0,0,0,0.4); }
  .viewer .detail { margin-top: 16px; background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 16px; width: 100%; max-width: 900px; }
  .controls { padding: 12px 16px; background: #161b22; border-top: 1px solid #30363d; display: flex; gap: 8px; align-items: center; }
  .controls button { background: #21262d; color: #c9d1d9; border: 1px solid #30363d; padding: 6px 14px; border-radius: 6px; cursor: pointer; font-size: 13px; }
  .controls button:hover { background: #30363d; }
  .controls .counter { color: #8b949e; font-size: 13px; margin-left: auto; }
  .empty { color: #8b949e; text-align: center; padding: 60px; font-size: 16px; }
</style>
</head>
<body>
<div class="header">
  <h1>boathook Screenshot Timeline</h1>
  <span class="meta">${sessionName} — ${entries.length} screenshots</span>
</div>
<div class="container">
  <div class="timeline" id="timeline"></div>
  <div class="viewer" id="viewer">
    <div class="empty">Select a screenshot from the timeline to view details</div>
  </div>
</div>
<div class="controls">
  <button onclick="prev()">← Prev</button>
  <button onclick="next()">Next →</button>
  <button onclick="autoPlay()">▶ Auto-play</button>
  <span class="counter" id="counter"></span>
</div>
<script>
const entries = ${entriesJson};
let current = 0;
let playing = false;
let playInterval = null;

function render() {
  const timeline = document.getElementById('timeline');
  timeline.replaceChildren(...entries.map((entry,i)=>{
    const item=document.createElement('div');
    item.className='timeline-entry' + (current===i?' active':'');
    item.onclick=()=>select(i);
    const stamp=document.createElement('time');
    stamp.className='time';
    stamp.dateTime=entry.mtime;
    stamp.textContent=new Date(entry.mtime).toLocaleString();
    const filename=document.createElement('div');
    filename.className='cmd';
    filename.textContent=entry.name;
    item.append(stamp,filename);
    return item;
  }));

  const viewer = document.getElementById('viewer');
  const counter = document.getElementById('counter');

  if (current < 0 || current >= entries.length) {
    viewer.innerHTML = '<div class="empty">Select a screenshot from the timeline to view details</div>';
    counter.textContent = '';
    return;
  }

  const e = entries[current];
  counter.textContent = (current + 1) + ' / ' + entries.length;

  const image=document.createElement('img');
  image.src=e.base64;
  image.alt=e.name;
  const caption=document.createElement('div');
  caption.className='detail';
  caption.textContent=e.name+'  ·  '+e.mtime;
  viewer.replaceChildren(image,caption);

  // Scroll timeline entry into view
  const activeEl = timeline.querySelector('.active');
  if (activeEl) activeEl.scrollIntoView({ block: 'nearest' });
}

function select(i) { current = i; render(); }
function prev() { if (current > 0) { current--; render(); } }
function next() { if (current < entries.length - 1) { current++; render(); } }
function autoPlay() {
  if (playing) { clearInterval(playInterval); playing = false; return; }
  playing = true;
  current = 0;
  render();
  playInterval = setInterval(() => {
    if (current >= entries.length - 1) { clearInterval(playInterval); playing = false; return; }
    current++;
    render();
  }, 1500);
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowLeft') prev();
  if (e.key === 'ArrowRight') next();
  if (e.key === ' ') { e.preventDefault(); autoPlay(); }
});

render();
</script>
</body>
</html>`;
}
