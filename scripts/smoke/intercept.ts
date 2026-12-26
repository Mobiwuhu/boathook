import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import type { Harness } from "./targets.ts";

export async function checkInterception({
	command,
	run,
	scratch,
	sessions,
}: Harness) {
	const name = "interception";
	sessions.add(name);
	const calls: string[] = [];
	const rewritten: unknown[] = [];
	let opens = 0;
	const sent: string[] = [];
	const ordered: string[] = [];
	const ended = new Set<string>();
	let refused = 0;
	const html = `<!doctype html><title>Plans</title><button id=save>Save</button><p id=detail></p><p id=notice></p><button id=go>Connect</button><p id=messages></p><p id=closed></p>
 <button id=pair>Pair</button><p id=replies></p><button id=again>Send again</button>
 <button id="stream">Stream</button>
 <script>
 stream.onclick=()=>{
  const mode=stream.dataset.mode;
  messages.textContent='';
  const socket=new WebSocket('ws://'+location.host+'/stream/'+mode);
  const received=[];
  socket.onopen=()=>{
   if(mode==='echo'){socket.send('probe');return}
   if(mode==='blob'){
    socket.send(new Blob([new Uint8Array([7,8,9])]));
    socket.send('tail');
    const bytes=new Uint8Array([0,4,5,0]);socket.send(bytes.subarray(1,3));bytes.fill(0);
   }
   socket.send('last');socket.close(1000,'done');
  };
  socket.onmessage=e=>{received.push(e.data);if(e.data==='probe')socket.close(1000)};
  socket.onclose=()=>messages.textContent='done:'+mode+':'+received.join('|');
 };
 pair.onclick=()=>{
  for(const tag of ['left','right']){
   const socket=new WebSocket('ws://'+location.host+'/ws');
   socket.onopen=()=>socket.send(tag);
   const order=[];
   socket.onmessage=e=>{
    order.push(e.data instanceof Blob ? 'blob' : e.data);
    if(e.data==='echo:'+tag) replies.textContent+=order.join('|')+'!';
   };
  }
 };
 fetch('/api/plan/detail?id=42').then(r=>r.json()).then(d=>detail.textContent=d.title+' / '+d.owner);
 save.onclick=async()=>{notice.textContent='';const r=await fetch('/api/plan/save',{method:'POST',body:JSON.stringify({id:42,title:'Updated'})});setTimeout(()=>notice.textContent=r.ok?'Saved':'Retry save',r.ok?0:2500)};
 go.onclick=()=>{
  messages.textContent='';document.querySelector('#closed').textContent='';
  const socket=new WebSocket('ws://'+location.host+'/ws');socket.binaryType='arraybuffer';
  again.onclick=()=>socket.send('next');
  socket.onopen=()=>socket.send('ping');
  socket.onmessage=e=>messages.textContent+=(typeof e.data==='string'?e.data:new Uint8Array(e.data).join(','))+'|';
  socket.onclose=()=>document.querySelector('#closed').textContent='closed';
 };
 </script>`;
	const site = Bun.serve<string>({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			const { pathname } = new URL(request.url);
			if (pathname === "/stream/denied") {
				refused++;
				return new Response("denied", { status: 403 });
			}
			if (
				(pathname === "/ws" || pathname.startsWith("/stream/")) &&
				server.upgrade(request, { data: pathname })
			)
				return;
			if (pathname.startsWith("/api/")) {
				calls.push(`${request.method} ${pathname}`);
				if (pathname.startsWith("/api/rewrite/")) {
					return request.arrayBuffer().then((bytes) => {
						rewritten.push([
							pathname,
							request.method,
							request.headers.get("x-test"),
							request.headers.get("x-remove"),
							Buffer.from(bytes).toString("hex"),
						]);
						return new Response("ok", { status: 202 });
					});
				}
				if (pathname === "/api/guard/redirect")
					return new Response(null, {
						status: 302,
						headers: { location: "/api/guard/destination" },
					});
				if (pathname === "/api/guard/cookie")
					return new Response("original", {
						headers: {
							"content-type": "text/plain",
							"set-cookie": "guarded=1; Path=/",
						},
					});
				return new Response(
					Bun.gzipSync(JSON.stringify({ title: "Original", owner: "Alex" })),
					{
						headers: {
							"content-type": "application/json",
							"content-encoding": "gzip",
							"cache-control": "no-store",
						},
					},
				);
			}
			return new Response(html, {
				headers: { "content-type": "text/html", "cache-control": "no-store" },
			});
		},
		websocket: {
			open() {
				opens++;
			},
			close(ws) {
				ended.add(ws.data);
			},
			message(ws, message) {
				if (ws.data !== "/ws") {
					const value =
						typeof message === "string"
							? message
							: Buffer.from(message).toString("hex");
					ordered.push(value);
					if (ws.data === "/stream/echo") ws.send(value);
					return;
				}
				sent.push(String(message));
				ws.send("fixture:miss-once");
				ws.send("first");
				ws.send("fixture:miss-once");
				ws.send(Buffer.from([255, 0, 1]));
				ws.send(`echo:${message}`);
			},
		},
	});
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const data = async (...args: string[]) => {
		const r = JSON.parse(await run("--json", ...scope, ...args));
		if (["intercept", "network"].includes(args[0] ?? ""))
			assert.equal(r.command, args.slice(0, 2).join(" "));
		return r.data;
	};
	const fail = async (...args: string[]) => {
		const result = await command(["--json", ...scope, ...args]);
		assert.notEqual(result.code, 0, JSON.stringify(result));
		return JSON.parse(result.out || result.err).error.code;
	};
	const wait = (text: string) => cli("wait", "--text", text);
	const file = (path: string, contents: string) =>
		Bun.write(join(scratch, path), contents);
	const plan = "**/api/plan/{save,detail}{,?*}";
	const saves = () =>
		data(
			"network",
			"requests",
			"--filter",
			"/api/plan/save$",
			"--method",
			"POST",
		);
	const getSockets = () => data("network", "requests", "--type", "websocket");
	const connect = async (text: string) => {
		await cli("click", "#go");
		await wait(text);
		return (await getSockets()).at(-1);
	};
	const addSocket = (...options: string[]) =>
		data("intercept", "add", "**/ws", "--type", "websocket", ...options);
	try {
		await file(
			"interception-config.json",
			JSON.stringify({ commands: { timeout: "5s" }, plugins: [] }),
		);
		await run(
			"session",
			"start",
			name,
			"--config",
			"interception-config.json",
			"--url",
			site.url.href,
		);
		await wait("Original / Alex");
		const registration = await data(
			"intercept",
			"add",
			plan,
			"--handler",
			resolve(import.meta.dir, "../../examples/plan.js"),
		);
		assert.equal(registration.state, "active");
		assert.equal(registration.action, "handler");
		assert.equal(registration.replacedRuleId, null);
		await cli("tab", "rename", "edit");
		assert.equal(
			(await data("--tab", "edit", "intercept", "list"))[0].ruleId,
			registration.ruleId,
		);
		assert.equal(
			await fail("intercept", "add", plan, "--method", "GET", "--abort"),
			"INTERCEPT_CONFLICT",
		);
		await file("bad.ts", "export default 123");
		assert.equal(
			await fail("intercept", "add", plan, "--handler", "bad.ts"),
			"HANDLER_LOAD_FAILED",
		);
		assert.equal(
			await fail("intercept", "add", plan, "--handler", "missing.ts"),
			"HANDLER_LOAD_FAILED",
		);
		assert.equal(
			await cli("eval", "fetch('/api/plan/save').then(r=>r.status)"),
			"405",
		);
		assert.equal(
			await cli(
				"eval",
				`fetch('/api/plan/detail',{method:'POST'}).then(r=>r.status)`,
			),
			"405",
		);
		assert.equal(
			await cli(
				"eval",
				`fetch('/api/plan/save',{method:'POST',body:'{}'}).then(r=>r.status)`,
			),
			"400",
		);
		await cli("click", "#save");
		await wait("Retry save");
		const first = (await saves()).at(-1);
		assert.equal(first.status, 503);
		const trace = await data("network", "request", first.id);
		assert.deepEqual(trace.interceptions, [
			{ ruleId: registration.ruleId, outcome: "mocked", upstream: "not_sent" },
		]);
		await cli("reload");
		await wait("Original / Alex");
		await cli("click", "#save");
		await wait("Saved");
		assert.equal((await saves()).at(-1).status, 200);
		await cli("reload");
		await wait("Updated / Alex");
		const [rule] = await data("intercept", "list");
		assert.equal(rule.mocked, 5);
		assert.equal(rule.fetched, 1);
		assert.equal(rule.fallback, 1);
		assert.equal(
			(await data("network", "request", rule.lastRequestId)).interceptions[0]
				.upstream,
			"sent",
		);
		assert.equal(calls.filter((c) => c.startsWith("POST")).length, 0);
		assert.equal(
			await cli(
				"eval",
				"fetch('/api/plan/detail?id=43').then(r=>r.json()).then(d=>d.title)",
			),
			"Original",
		);
		assert.equal(await fail("network", "frames", first.id), "NOT_WEBSOCKET");
		await cli("tab", "new", site.url.href, "--name", "other");
		await wait("Original / Alex");
		assert.deepEqual(await data("intercept", "list"), []);
		await cli("--tab", registration.tabId, "tab", "switch");
		await cli("intercept", "remove", plan);
		await cli("reload");
		await wait("Original / Alex");
		console.log(
			"PASS: handler state across commands, 400/405 then 503/200, GET rewrite, no POST, tab isolation and rollback",
		);
		await file(
			"guard.ts",
			`let attempts=0;
 export default async (route,request)=>{
 const path=new URL(request.url()).pathname;
 if(path.endsWith('/throw'))throw new Error('private-data');
 if(path.endsWith('/empty'))return;
 if(path.endsWith('/hang'))await new Promise(()=>{});
 if(path.endsWith('/abort'))return route.abort('timedout');
 if(path.endsWith('/through'))return route.fallback();
 if(path.endsWith('/redirect')){const response=await route.fetch();return route.fulfill({status:response.status()===302?409:500})}
 if(path.endsWith('/cookie')){const response=await route.fetch();return route.fulfill({response,body:(await response.text())+'!'})}
 if(path.endsWith('/twice'))await Promise.all([route.fetch(),route.fetch()]);
 if(path.endsWith('/fetch')){await route.fetch();return route.fallback()}
 if(path.endsWith('/cors'))return route.fulfill({headers:{'Access-Control-Allow-Origin':'*'}});
 const attempt=++attempts;
 if(attempt===1)await Bun.sleep(100);
 return route.fulfill({status:attempt===1?503:200,json:{attempt}})
 }`,
		);
		const guard = "**/api/guard/*";
		const probe = (path: string, method = "POST") =>
			cli(
				"eval",
				`fetch('/api/guard/${path}',{method:'${method}'}).then(r=>r.status,()=> 'blocked')`,
			);
		await data(
			"intercept",
			"add",
			"**/guard/through",
			"--status",
			"409",
			"--method",
			"post",
		);
		await data("intercept", "add", guard, "--handler", "guard.ts");
		assert.equal(await probe("through"), "409");
		const through = (
			await data("network", "requests", "--filter", "/guard/through$")
		)[0];
		assert.deepEqual(
			(await data("network", "request", through.id)).interceptions.map(
				(r: { outcome: string }) => r.outcome,
			),
			["fallback", "mocked"],
		);
		assert.equal(await probe("through", "GET"), "200");
		assert.equal(await probe("redirect", "GET"), "409");
		assert(!calls.includes("GET /api/guard/destination"));
		assert.equal(
			await cli("eval", "fetch('/api/guard/cookie').then(r=>r.text())"),
			"original!",
		);
		assert.equal(await cli("eval", "document.cookie"), "guarded=1");
		const cookieId = (await data("intercept", "list")).at(-1).lastRequestId;
		const cookie = await data("network", "request", cookieId);
		assert(
			!cookie.responseHeaders.some(
				({ name }: { name: string }) => name.toLowerCase() === "set-cookie",
			),
		);
		assert.equal(
			await cli(
				"eval",
				`Promise.all([1,2].map(()=>fetch('/api/guard/value',{method:'POST'}).then(r=>r.status))).then(s=>s.sort().join(','))`,
			),
			"200,503",
		);
		for (const [path, code] of [
			["throw", "HANDLER_THROWN"],
			["empty", "NO_DECISION"],
			["fetch", "FETCH_NOT_ALLOWED"],
			["cors", "INVALID_HEADERS"],
		] as const) {
			assert.equal(await probe(path), "blocked");
			const last = (await data("intercept", "list")).at(-1);
			assert.equal(last.lastError.code, code);
			assert.equal(last.lastError.requestId, last.lastRequestId);
			assert(!JSON.stringify(last).includes("private-data"));
		}
		assert.equal(await probe("abort"), "blocked");
		for (const path of ["twice", "fetch"]) {
			assert.equal(await probe(path, "GET"), "blocked");
			assert.equal(
				calls.filter((c) => c === `GET /api/guard/${path}`).length,
				1,
			);
			const last = (await data("intercept", "list")).at(-1);
			assert.equal(last.lastError.code, "ALREADY_SENT");
		}
		// The page starts the request, then releases the CLI. Its callback still owns the old rule.
		const hang = () =>
			cli(
				"eval",
				`void fetch('/api/guard/hang',{method:'POST'}).catch(()=>document.querySelector('#notice').textContent='cancelled')`,
			);
		await hang();
		assert.equal((await data("intercept", "list")).at(-1).pending, 1);
		await data("intercept", "add", guard, "--handler", "guard.ts");
		await wait("cancelled");
		await cli("eval", "document.querySelector('#notice').textContent=''");
		await hang();
		assert.equal(await cli("--tab", "other", "title"), "Plans");
		assert.equal((await data("intercept", "list")).at(-1).pending, 1);
		await cli("--timeout", "15000", "wait", "--text", "cancelled");
		const fault = (await data("intercept", "list")).at(-1);
		assert.equal(fault.state, "faulted");
		assert.equal(fault.lastError.code, "TIMEOUT");
		assert.equal(await probe("value"), "blocked");
		assert.equal(calls.filter((c) => c.startsWith("POST")).length, 0);
		await data("network", "requests", "--clear");
		const retained = (await data("intercept", "list")).at(-1);
		assert.equal(retained.lastRequestId, null);
		assert.equal(retained.matched, 2);
		await data("intercept", "clear");
		// Removing the last handler must not release a paused POST to the server.
		for (const removal of [["remove", guard], ["clear"]]) {
			await cli("eval", "document.querySelector('#notice').textContent=''");
			await data("intercept", "add", guard, "--handler", "guard.ts");
			await hang();
			const [active] = await data("intercept", "list");
			assert.equal(active.pending, 1);
			await data("intercept", ...removal);
			await wait("cancelled");
			const request = await data("network", "request", active.lastRequestId);
			assert.equal(request.state, "failed");
			assert.deepEqual(request.interceptions, [
				{
					ruleId: active.ruleId,
					outcome: "failed",
					upstream: "not_sent",
					error: "REMOVED",
				},
			]);
			assert(!calls.includes("POST /api/guard/hang"));
		}
		console.log(
			"PASS: remove and clear abort the last paused POST before Chromium resumes network traffic",
		);
		const scoped = "**/api/guard/scoped";
		const mockRule = await data(
			"intercept",
			"add",
			scoped,
			"--method",
			"POST",
			"--type",
			"fetch",
			"--status",
			"423",
		);
		assert.equal(mockRule.action, "mock");
		assert.equal(mockRule.status, 423);
		assert.equal(mockRule.pattern, scoped);
		assert.equal(await probe("scoped"), "423");
		assert.equal(await probe("scoped", "GET"), "200");
		assert.equal(
			await cli(
				"eval",
				"new Promise(resolve=>{const x=new XMLHttpRequest();x.open('POST','/api/guard/scoped');x.onload=()=>resolve(x.status);x.send()})",
			),
			"200",
		);
		assert.equal(
			await cli(
				"--tab",
				"other",
				"eval",
				"fetch('/api/guard/scoped',{method:'POST'}).then(r=>r.status)",
			),
			"200",
		);
		assert.equal((await data("intercept", "list"))[0].matched, 1);
		assert.deepEqual(
			calls.filter((c) => c.endsWith("/scoped")),
			[
				"GET /api/guard/scoped",
				"POST /api/guard/scoped",
				"POST /api/guard/scoped",
			],
		);
		await cli("intercept", "remove", scoped);
		assert.equal(
			await fail("intercept", "add", scoped, "--method", "POST"),
			"INVALID_ARGUMENTS",
		);
		assert.equal(
			await fail("intercept", "add", `ws://${site.url.host}/ws`, "--abort"),
			"INVALID_ARGUMENTS",
		);
		const blockedRule = await data(
			"intercept",
			"add",
			scoped,
			"--type",
			"fetch",
			"--abort",
		);
		assert.equal(
			await fail("intercept", "add", scoped, "--type", "xhr", "--abort"),
			"INTERCEPT_CONFLICT",
		);
		assert.equal(blockedRule.action, "abort");
		assert.equal(await probe("scoped"), "blocked");
		assert.equal(
			(await data("intercept", "list"))[0].ruleId,
			blockedRule.ruleId,
		);
		assert.equal(calls.filter((c) => c === "POST /api/guard/scoped").length, 2);
		await cli("intercept", "remove", scoped);
		console.log(
			"PASS: same-URL concurrency, chained fallback, single GET dispatch, guarded writes, replacement and timeout",
		);
		const example = "**/api/rewrite/save";
		await data(
			"intercept",
			"add",
			example,
			"--method",
			"POST",
			"--handler",
			resolve(import.meta.dir, "../../examples/rewrite.js"),
		);
		const savePriority = (id: number) =>
			cli(
				"eval",
				`fetch('/api/rewrite/save',{method:'POST',body:JSON.stringify({id:${id},priority:'P1'})}).then(r=>r.status,()=> 'blocked')`,
			);
		assert.equal(await savePriority(43), "blocked");
		assert.equal(await savePriority(42), "202");
		assert.deepEqual(rewritten.splice(0), [
			[
				"/api/rewrite/save",
				"POST",
				null,
				null,
				Buffer.from(JSON.stringify({ id: 42, priority: "P0" })).toString("hex"),
			],
		]);
		await cli("intercept", "remove", example);
		const pattern = "**/api/rewrite/*";
		const original = JSON.stringify({ priority: "P1" });
		const changed = JSON.stringify({ priority: "P0" });
		const post = (path: string) =>
			cli(
				"eval",
				`fetch('/api/rewrite/${path}',{method:'POST',headers:{'x-remove':'delete','content-type':'application/json'},body:${JSON.stringify(original)}}).then(r=>r.status,()=> 'blocked')`,
			);
		await file(
			"target.js",
			`export default (route,req)=>route.fulfill({status:
 req.method()==='PATCH' && req.headers()['x-test']==='rewritten' && !req.headers()['x-remove'] && req.postDataJSON().priority==='P0' ? 410 : 400})`,
		);
		await file(
			"rewrite.ts",
			`export default async (route,req)=>{
 const path=new URL(req.url()).pathname.split('/').pop();
 if(path==='binary')return route.fallback({postData:Buffer.from([255,0,1])});
 if(path==='protocol')return route.continue({url:req.url().replace('http:', 'https:')});
 if(path==='bad')return route.fallback({headers:{'x-test':'bad\\nheader'}});
 if(path==='typo')return route.continue({body:'not postData'});
 if(path==='twice'){await route.fetch();return route.continue()}
 if(path==='duplicate'){await route.continue({postData:'first'});return route.continue({postData:'second'})}
 if(path==='hold'){
   while (!await Bun.file(${JSON.stringify(join(scratch, "gate"))}).exists()) await Bun.sleep(5);
   return route.fallback();
 }
 return route[path]({url:new URL('/api/rewrite/changed',req.url()).href,method:'PATCH',
   headers:{...req.headers(),'x-test':'rewritten','x-remove':undefined},postData:{...req.postDataJSON(),priority:'P0'}})
}`,
		);
		const target = await data(
			"intercept",
			"add",
			"**/api/rewrite/changed",
			"--method",
			"PATCH",
			"--handler",
			"target.js",
		);
		const hold = "**/rewrite/hold";
		const stale = await data(
			"intercept",
			"add",
			hold,
			"--method",
			"POST",
			"--status",
			"409",
		);
		const rewrite = await data(
			"intercept",
			"add",
			pattern,
			"--handler",
			"rewrite.ts",
		);
		assert.equal(await post("continue"), "202");
		assert.deepEqual(rewritten, [
			[
				"/api/rewrite/changed",
				"PATCH",
				"rewritten",
				null,
				Buffer.from(changed).toString("hex"),
			],
		]);
		const current = (await data("intercept", "list")).at(-1);
		assert.equal(current.continued, 1);
		assert.match(await cli("intercept", "list"), /continued=1/);
		const continued = await data("network", "request", current.lastRequestId);
		assert.equal(continued.method, "POST");
		assert(continued.url.endsWith("/api/rewrite/continue"));
		assert.equal(
			await data("network", "request-body", current.lastRequestId),
			original,
		);
		assert.deepEqual(continued.interceptions, [
			{
				ruleId: rewrite.ruleId,
				outcome: "continued",
				upstream: "sent",
				overrides: ["url", "method", "headers", "postData"],
			},
		]);
		assert.equal(await post("fallback"), "410");
		const via = await data(
			"network",
			"request",
			(await data("intercept", "list"))[0].lastRequestId,
		);
		assert.deepEqual(
			via.interceptions.map((t: { ruleId: string }) => t.ruleId),
			[rewrite.ruleId, target.ruleId],
		);
		for (const name of ["protocol", "bad", "typo"]) {
			assert.equal(await post(name), "blocked");
			assert.equal(
				(await data("intercept", "list")).at(-1).lastError.code,
				"INVALID_OPTIONS",
			);
		}
		assert.equal(rewritten.length, 1);
		assert.equal(await post("binary"), "202");
		assert.deepEqual(rewritten.at(-1), [
			"/api/rewrite/binary",
			"POST",
			null,
			"delete",
			"ff0001",
		]);
		assert.equal(await post("duplicate"), "202");
		assert.deepEqual(rewritten.at(-1), [
			"/api/rewrite/duplicate",
			"POST",
			null,
			"delete",
			Buffer.from("first").toString("hex"),
		]);
		assert.equal(
			await cli(
				"eval",
				"fetch('/api/rewrite/twice').then(r=>r.status,()=> 'blocked')",
			),
			"blocked",
		);
		assert.equal(
			(await data("intercept", "list")).at(-1).lastError.code,
			"ALREADY_SENT",
		);
		assert.equal(rewritten.length, 4);
		console.log(
			"PASS: browser rewrites URL, method, deleted/added headers and JSON or binary body once, fallback passes edits, fetch cannot dispatch again",
		);
		// Pause in a newer rule, replace an older rule before fallback. Neither
		// version should allow that POST to reach the server.
		await cli(
			"eval",
			"void fetch('/api/rewrite/hold',{method:'POST'}).catch(()=>document.querySelector('#notice').textContent='swap blocked')",
		);
		const pending = (await data("intercept", "list")).at(-1);
		assert.equal(pending.pending, 1);
		await data("intercept", "add", hold, "--method", "POST", "--status", "410");
		await file("gate", "resume");
		await wait("swap blocked");
		const cancelled = await data("network", "request", pending.lastRequestId);
		assert.deepEqual(cancelled.interceptions.at(-1), {
			ruleId: stale.ruleId,
			outcome: "failed",
			upstream: "not_sent",
			error: "REMOVED",
		});
		assert.equal(await post("hold"), "410");
		assert.equal(rewritten.length, 4);
		await data("intercept", "clear");
		console.log(
			"PASS: replacing a fallback target aborts the paused POST, next request sees 410, zero origin writes",
		);
		const wire = await connect("echo:ping");
		assert.equal(wire.status, 101);
		assert.equal(wire.socket.source, "wire");
		const all = await data("network", "frames", wire.id, "--content", "all");
		assert.equal(all.frames[0].direction, "sent");
		assert.equal(all.frames[0].content, "ping");
		assert.equal(all.frames[4].content, "/wAB");
		assert.equal(all.frames[4].encoding, "base64");
		assert.equal(
			(await data("network", "frames", wire.id, "--direction", "received"))
				.frames[3].content,
			undefined,
		);
		const block = await addSocket("--abort");
		const denied = await connect("closed");
		assert.equal(denied.socket.ruleId, block.ruleId);
		assert.equal(denied.state, "failed");
		assert.equal(opens, 1);
		await file("prefix.ts", "export const prefix='mock:'");
		await file(
			"echo.ts",
			"import {prefix} from './prefix.ts';export default ws=>ws.onMessage((m:string)=>{ws.send(prefix+m);setTimeout(()=>ws.send('delayed'),50)})",
		);
		const mock = await addSocket("--handler", "echo.ts");
		assert.equal(mock.replacedRuleId, block.ruleId);
		const local = await connect("mock:ping");
		await wait("delayed");
		assert.equal(local.status, undefined);
		assert.equal(local.socket.ruleId, mock.ruleId);
		assert.equal(opens, 1);
		const proxy = await addSocket(
			"--handler",
			resolve(import.meta.dir, "../../examples/events.ts"),
		);
		assert.deepEqual(proxy.closedConnectionIds, [local.id]);
		const routed = await connect("echo:ping");
		assert.equal((await getSockets()).length, 4);
		assert.equal(routed.status, 101);
		assert.equal(routed.socket.ruleId, proxy.ruleId);
		const frames = await data(
			"network",
			"frames",
			routed.id,
			"--direction",
			"received",
		);
		assert.equal(frames.received, 4);
		assert.equal(frames.dropped, 1);
		assert.deepEqual(
			frames.frames.map((f: { action: string }) => f.action),
			["dropped", "forwarded", "forwarded", "forwarded", "forwarded"],
		);
		assert.equal(
			await cli("eval", "document.querySelector('#messages').textContent"),
			"first|fixture:miss-once|255,0,1|echo:ping|",
		);
		await cli("reload");
		assert.equal((await data("network", "frames", wire.id)).state, "closed");
		const second = await connect("echo:ping");
		assert.notEqual(second.id, routed.id);
		assert.equal(second.socket.dropped, 1);
		assert.deepEqual(sent, ["ping", "ping", "ping"]);
		// Two page-created connections race on the same URL and each drops its first push.
		await cli("click", "#pair");
		await wait("first|fixture:miss-once|blob|echo:left!");
		await wait("first|fixture:miss-once|blob|echo:right!");
		const sockets = await getSockets();
		assert.equal(sockets.length, 7);
		const pair = sockets.slice(-2);
		const inputs = [];
		for (const socket of pair) {
			assert.equal(socket.status, 101);
			assert.equal(socket.socket.ruleId, proxy.ruleId);
			const events = await data("network", "frames", socket.id);
			assert.equal(events.dropped, 1);
			assert.equal(events.received, 4);
			inputs.push(events.frames[0].content);
			assert.equal(
				events.frames.at(-1).content,
				`echo:${events.frames[0].content}`,
			);
		}
		assert.deepEqual(inputs.sort(), ["left", "right"]);
		const removed = await data("intercept", "clear");
		assert.deepEqual(removed.closedConnectionIds, [
			second.id,
			pair[0].id,
			pair[1].id,
		]);
		const clearAndSend = async (source: string) => {
			const active = await connect("echo:ping");
			assert.equal(active.socket.source, source);
			assert.deepEqual(await data("network", "requests", "--clear"), []);
			assert.deepEqual((await data("network", "frames", active.id)).frames, []);
			await cli("click", "#again");
			await wait("echo:next");
			const fresh = await data(
				"network",
				"frames",
				active.id,
				"--direction",
				"sent",
			);
			assert.deepEqual(
				fresh.frames.map((f: { content: string }) => f.content),
				["next"],
			);
			assert.equal(fresh.sent, 1);
			assert.equal(sent.at(-1), "next");
			return active.id;
		};
		await clearAndSend("wire");
		assert.equal(await fail("network", "frames", wire.id), "REQUEST_EVICTED");
		await cli(
			"run-code",
			`async page=>{await page.routeWebSocket('**/ws',ws=>ws.onMessage(m=>ws.send('temporary:'+m)));await page.reload();await page.locator('#go').click();await page.getByText('temporary:ping').waitFor({timeout:5000});return true}`,
		);
		assert.equal((await connect("echo:ping")).socket.source, "wire");
		// The earlier rewrite.ts must not be loaded when a same-stem JS entry appears.
		await file(
			"rewrite.js",
			`export default ws=>{const server=ws.connectToServer();ws.onMessage(m=>server.send('edited'));server.onMessage(m=>{if(m==='echo:edited')ws.send('rewritten')})}`,
		);
		await addSocket("--handler", "rewrite.js");
		const edited = await connect("rewritten");
		const editedFrames = (await data("network", "frames", edited.id)).frames;
		assert.equal(editedFrames[0].action, "modified");
		assert.equal(editedFrames.at(-1).action, "modified");
		assert.equal(sent.at(-1), "edited");
		const beforeFailure = sent.length;
		await file(
			"ws-error.js",
			`export default ws=>{ws.connectToServer();ws.onMessage(()=>{throw Error('fixture error')})}`,
		);
		await addSocket("--handler", "ws-error.js");
		const failed = await connect("closed");
		assert.equal(failed.failure, "HANDLER_THROWN");
		assert.equal(sent.length, beforeFailure);
		assert.equal((await data("intercept", "list"))[0].messages.failed, 1);
		await file(
			"ws-hang.ts",
			"export default ws=>ws.onMessage(()=>new Promise(()=>{}))",
		);
		await addSocket("--handler", "ws-hang.ts");
		await cli("click", "#go");
		await cli("--timeout", "15000", "wait", "--text", "closed");
		const failedSocket = (await getSockets()).at(-1);
		assert.equal(failedSocket.failure, "TIMEOUT");
		assert.equal((await data("intercept", "list"))[0].state, "faulted");
		assert.equal(sent.length, beforeFailure);
		await cli("intercept", "clear");
		console.log(
			"PASS: WebSocket 101, binary, blocked and mock without upstream, one dropped push, refresh, clear and reconnect",
		);
		const stream = async (mode: string) => {
			const path = `/stream/${mode}`;
			await cli(
				"eval",
				`document.querySelector('#stream').dataset.mode='${mode}'`,
			);
			await cli("click", "#stream");
			await wait(`done:${mode}`);
			if (mode !== "denied") {
				const deadline = performance.now() + 5000;
				while (!ended.has(path) && performance.now() < deadline)
					await Bun.sleep(10);
				assert(ended.has(path), mode);
			}
			const info = (await getSockets()).at(-1);
			assert(info.url.endsWith(path));
			assert.equal(info.socket.source, "proxy");
			return info;
		};
		await file(
			"ordered.ts",
			`export default ws=>{
   const server=ws.connectToServer();
   ws.onMessage(async m=>{
    if(m==='probe')ws.send('ack');
    else await Bun.sleep(60);
    server.send(m);
   });
  }`,
		);
		await data(
			"intercept",
			"add",
			"**/stream/*",
			"--type",
			"websocket",
			"--handler",
			"ordered.ts",
		);
		const last = await stream("close");
		assert.deepEqual(ordered.splice(0), ["last"]);
		assert.equal(last.socket.closeCode, 1000);
		const blob = await stream("blob");
		assert.deepEqual(ordered.splice(0), ["070809", "tail", "0405", "last"]);
		const output = await data(
			"network",
			"frames",
			blob.id,
			"--direction",
			"sent",
			"--content",
			"all",
		);
		assert.deepEqual(
			output.frames.map((x: { content: string }) => x.content),
			["BwgJ", "tail", "BAU=", "last"],
		);
		const echo = await stream("echo");
		assert.deepEqual(ordered.splice(0), ["probe"]);
		await wait("done:echo:ack|probe");
		const events = await data("network", "frames", echo.id);
		assert.deepEqual(
			events.frames.map((x: { action: string }) => x.action),
			["injected", "forwarded", "forwarded"],
		);
		assert.equal(events.dropped, 0);
		const deniedStream = await stream("denied");
		assert.equal(deniedStream.state, "failed");
		assert.equal(deniedStream.failure, "HANDSHAKE_FAILED");
		assert.equal(refused, 1);
		const [streamStats] = await data("intercept", "list");
		assert.equal(streamStats.matched, 4);
		assert.equal(streamStats.fetched, 3);
		assert.equal(streamStats.pending, 0);
		assert.equal(streamStats.failed, 1);
		assert.equal(streamStats.lastError.requestId, deniedStream.id);
		assert.equal(streamStats.lastError.code, deniedStream.failure);
		assert.equal(streamStats.messages.dropped, 0);
		await cli("intercept", "clear");
		console.log(
			"PASS: ordered Blob, view snapshot and text before close, async final send, acknowledgement and rejected handshake",
		);
		ended.delete("/stream/blob");
		const forwarding = await data(
			"intercept",
			"add",
			"**/stream/*",
			"--type",
			"websocket",
			"--passthrough",
		);
		assert.equal(forwarding.passthrough, true);
		assert.equal(forwarding.handler, undefined);
		const forwarded = await stream("blob");
		assert.deepEqual(ordered.splice(0), ["070809", "tail", "0405", "last"]);
		const snapshot = await data(
			"network",
			"frames",
			forwarded.id,
			"--content",
			"all",
		);
		assert.deepEqual(
			snapshot.frames.map((f: { content: string }) => f.content),
			["BwgJ", "tail", "BAU=", "last"],
		);
		assert(
			snapshot.frames.every(
				(f: { action: string }) => f.action === "forwarded",
			),
		);
		await cli("intercept", "remove", "**/stream/*");
		assert.equal((await addSocket("--passthrough")).action, "passthrough");
		const kept = await clearAndSend("proxy");
		assert.equal((await data("intercept", "list"))[0].passthrough, true);
		assert.deepEqual(
			(await data("intercept", "remove", "**/ws")).closedConnectionIds,
			[kept],
		);
		await wait("closed");
		assert.equal((await connect("echo:ping")).socket.source, "wire");
		console.log(
			"PASS: explicit WebSocket passthrough, Blob order, live history reset, removal and direct reconnect",
		);
		await addSocket("--handler", "echo.ts");
		await connect("mock:ping");
		await cli("tab", "close");
		await cli("tab", "new", site.url.href, "--name", "edit");
		assert.deepEqual(await data("intercept", "list"), []);
		await data("intercept", "add", guard, "--handler", "guard.ts");
		await run("session", "stop", name);
		await run("session", "start", name);
		assert.deepEqual(await data("--tab", "edit", "intercept", "list"), []);
		console.log(
			"PASS: same-URL WebSockets stay distinct and tab rename, close and session reopen preserve rule ownership",
		);
	} finally {
		await command(["session", "stop", name]);
		site.stop(true);
	}
}
