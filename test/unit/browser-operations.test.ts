import { test as bunTest, expect, mock } from "bun:test";
import { EventEmitter } from "node:events";
import {
	type BrowserContext,
	errors,
	type Page,
	type Response,
} from "playwright";
import { PageDialogs } from "../../packages/core/src/browser/dialogs.ts";
import {
	driverOptions,
	optionalDriverWait,
	withCDPSession,
} from "../../packages/core/src/browser/driver.ts";
import { InputHolds } from "../../packages/core/src/browser/input-holds.ts";
import { BrowserOperations } from "../../packages/core/src/browser/operations.ts";
import { SessionStop } from "../../packages/core/src/runtime/timeout.ts";

// Each case owns its runtime and mock pages. Overlap independent driver deadlines.
const test = bunTest.concurrent;

function browserPage(
	context: BrowserContext,
	methods: Partial<Omit<Page, "keyboard" | "mouse">> & {
		keyboard?: Partial<Page["keyboard"]>;
		mouse?: Partial<Page["mouse"]>;
	} = {},
) {
	const events = new EventEmitter();
	const page = Object.assign(events, {
		context: () => context,
		mainFrame: () => undefined,
		isClosed: () => false,
		...methods,
	}) as unknown as Page;
	return { page, events, dialogs: new PageDialogs(page) };
}

test("concurrent pages use independent driver budgets and a late callback cannot borrow a new one", async () => {
	const context = {} as BrowserContext;
	const runtime = new BrowserOperations(context);
	const a = browserPage(context).page;
	const b = browserPage(context).page;
	const stop = new AbortController();
	const waiting = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const fire = Promise.withResolvers<void>();
	let stale: Promise<unknown> | undefined;
	const deadline = performance.now() + 10000;
	const first = runtime.run(
		a,
		{ signal: stop.signal, executionDeadline: deadline },
		async (signal) => {
			waiting.resolve();
			expect(driverOptions(500)).toEqual({ timeout: 500, signal });
			expect(driverOptions(0).timeout).toBeGreaterThan(0);
			await resume.promise;
			expect(driverOptions().signal).toBe(signal);
			expect(driverOptions().timeout).toBeLessThanOrEqual(9750);
			stale = fire.promise.then(() => driverOptions());
			stop.abort(new Error("gone"));
			expect(() => driverOptions()).toThrow("gone");
		},
	);
	await waiting.promise;
	await runtime.run(
		b,
		{ executionDeadline: deadline + 30000 },
		async (signal) => {
			resume.resolve();
			await first;
			expect(driverOptions().signal).toBe(signal);
			expect(signal.aborted).toBe(false);
			expect(driverOptions().timeout).toBeGreaterThan(30000);
		},
	);
	await runtime.run(a, {}, async () => {
		fire.resolve();
		await expect(stale).rejects.toMatchObject({
			code: "BROWSER_OPERATION_ENDED",
		});
	});
});

test("optional waits skip work without room for a receipt and preserve cancellation and page errors", async () => {
	const context = {} as BrowserContext;
	const runtime = new BrowserOperations(context);
	const { page } = browserPage(context);
	const probe = mock(async () => {
		throw new errors.TimeoutError("slow");
	});
	await runtime.run(
		page,
		{ executionDeadline: performance.now() + 40 },
		async () => {
			expect(await optionalDriverWait(5000, probe)).toBe(false);
			expect(probe).not.toHaveBeenCalled();
		},
	);
	const stop = new AbortController();
	await runtime.run(page, { signal: stop.signal }, async () => {
		expect(await optionalDriverWait(5000, probe)).toBe(false);
		expect(probe).toHaveBeenCalledTimes(1);
		await expect(
			optionalDriverWait(5000, async () => {
				throw new Error("closed");
			}),
		).rejects.toThrow("closed");
		await expect(
			optionalDriverWait(5000, async () => {
				stop.abort(new Error("cancelled"));
				throw new errors.TimeoutError("late");
			}),
		).rejects.toThrow("cancelled");
	});
});

test("a managed driver view cannot run under a different runtime even for the same page", async () => {
	const context = {} as BrowserContext;
	const first = new BrowserOperations(context);
	const other = new BrowserOperations(context);
	const { page } = browserPage(context, { title: async () => "ready" });
	const view = first.expose(page);
	await other.run(page, {}, async () => {
		await expect(view.title()).rejects.toMatchObject({
			code: "BROWSER_OPERATION_ENDED",
		});
	});
});

test("each CDP send uses the remaining time and closing the target preserves the result", async () => {
	const calls: ReturnType<typeof driverOptions>[] = [];
	const detach = mock(async () => {
		throw new Error("target closed");
	});
	const context = {
		newCDPSession: async () => ({
			async send(
				_method: string,
				_params: unknown,
				options: ReturnType<typeof driverOptions>,
			) {
				calls.push(options);
			},
			detach,
		}),
	} as unknown as BrowserContext;
	const runtime = new BrowserOperations(context);
	const { page } = browserPage(context);
	const result = await runtime.run(
		page,
		{ executionDeadline: performance.now() + 5000 },
		(signal) =>
			withCDPSession(page, async (cdp) => {
				await cdp.send("Page.getNavigationHistory");
				await Bun.sleep(5);
				await cdp.send("Page.getNavigationHistory");
				expect(calls.map((call) => call.signal)).toEqual([signal, signal]);
				expect(calls[1].timeout).toBeLessThan(calls[0].timeout);
				return "done";
			}),
	);
	expect(result).toBe("done");
	expect(detach).toHaveBeenCalledTimes(1);
});

test("a lost CDP reply releases a cancelled page, detaches once and cannot start another read", async () => {
	const started = Promise.withResolvers<void>();
	const pending = Promise.withResolvers<void>();
	const stop = new AbortController();
	const detach = mock(async () => {});
	const sends: ReturnType<typeof driverOptions>[] = [];
	class Session {
		async send(
			_method: string,
			_params: unknown,
			options: ReturnType<typeof driverOptions>,
		) {
			sends.push(options);
			started.resolve();
			await pending.promise;
		}
		async detach() {
			await detach();
		}
	}
	const context = Object.assign(new EventEmitter(), {
		newCDPSession: async () => new Session(),
	}) as unknown as BrowserContext;
	const runtime = new BrowserOperations(context);
	const { page } = browserPage(context, { title: async () => "usable" });
	const view = runtime.expose(page);
	const read = runtime.run(
		page,
		{ signal: stop.signal, executionDeadline: performance.now() + 5000 },
		() =>
			withCDPSession(view, async (cdp) => {
				await cdp.send("Page.getNavigationHistory");
				await cdp.send("Page.getNavigationHistory");
			}),
	);
	try {
		await started.promise;
		expect(sends[0]?.timeout).toBeLessThanOrEqual(4750);
		stop.abort(new Error("client gone"));
		await expect(read).rejects.toThrow("client gone");
		expect(sends[0]?.signal?.aborted).toBe(true);
		expect(detach).toHaveBeenCalledTimes(1);
		expect(await runtime.run(page, {}, () => view.title())).toBe("usable");
	} finally {
		pending.resolve();
	}
	await Bun.sleep(0);
	expect(sends).toHaveLength(1);
});

test("an expired driver scope cannot open a CDP session", async () => {
	const newCDPSession = mock(async () => ({}));
	const context = { newCDPSession } as unknown as BrowserContext;
	const runtime = new BrowserOperations(context);
	const { page } = browserPage(context);
	await expect(
		runtime.run(page, { executionDeadline: performance.now() - 1 }, () =>
			withCDPSession(page, (cdp) => cdp.send("Page.getNavigationHistory")),
		),
	).rejects.toThrow();
	expect(newCDPSession).not.toHaveBeenCalled();
});

test("a released browser view cannot dispatch and an outstanding call keeps its lease", async () => {
	const context = {} as BrowserContext;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const evaluate = mock(async () => {
		entered.resolve();
		await release.promise;
	});
	const left = browserPage(context, {
		async evaluate<Result>() {
			await evaluate();
			return undefined as Result;
		},
	});
	const right = browserPage(context, {
		evaluate: async () => "right" as never,
	});
	const operations = new BrowserOperations(context);
	operations.attach(left.page, left.dialogs);
	operations.attach(right.page, right.dialogs);
	const a = operations.expose(left.page);
	const b = operations.expose(right.page);
	const resume = Promise.withResolvers<void>();
	let late: Promise<unknown> | undefined;
	let finished = false;
	const running = operations
		.run(left.page, undefined, () => {
			void a.evaluate(() => undefined);
			late = resume.promise.then(() => a.evaluate(() => undefined));
		})
		.then(() => {
			finished = true;
		});
	try {
		await entered.promise;
		await operations.run(right.page, undefined, async () => {
			await expect(a.evaluate(() => undefined)).rejects.toMatchObject({
				code: "BROWSER_OPERATION_SCOPE",
			});
			expect(await b.evaluate(() => "right")).toBe("right");
		});
		expect(finished).toBe(false);
		await expect(a.evaluate(() => undefined)).rejects.toMatchObject({
			code: "BROWSER_OPERATION_ENDED",
		});
		expect(evaluate).toHaveBeenCalledTimes(1);
	} finally {
		release.resolve();
		await running;
	}
	await operations.run(left.page, undefined, async () => {
		resume.resolve();
		await expect(late).rejects.toMatchObject({
			code: "BROWSER_OPERATION_ENDED",
		});
	});
	expect(evaluate).toHaveBeenCalledTimes(1);
});

test("a stalled wheel releases the tab before its late driver failure", async () => {
	const context = {} as BrowserContext;
	const started = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>();
	class Mouse {
		async wheel() {
			started.resolve();
			await reply.promise;
		}
	}
	const { page } = browserPage(context, {
		mouse: new Mouse(),
		async title() {
			return "same page";
		},
	});
	const operations = new BrowserOperations(context);
	const view = operations.expose(page);
	const stop = new AbortController();
	const wheel = operations.run(page, { signal: stop.signal }, () =>
		view.mouse.wheel(0, 300),
	);
	await started.promise;
	stop.abort(new Error("expired"));
	try {
		await expect(wheel).rejects.toThrow("expired");
		expect(await operations.run(page, undefined, () => view.title())).toBe(
			"same page",
		);
	} finally {
		reply.reject(new Error("late wheel failure"));
	}
});

test("an expired physical press settles before its owner sends the matching release", async () => {
	const context = {} as BrowserContext;
	const started = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>();
	const sequence: string[] = [];
	class Keyboard {
		async down() {
			started.resolve();
			await reply.promise;
			sequence.push("down");
		}
		async up() {
			sequence.push("up");
		}
	}
	const { page } = browserPage(context, {
		keyboard: new Keyboard(),
	});
	const operations = new BrowserOperations(context);
	const holds = new InputHolds(
		() => {},
		(run) => operations.withOrderedInput(run),
	);
	const stop = new AbortController();
	const pressing = holds.run(page, undefined, stop.signal, (signal) =>
		operations.run(page, { signal: signal }, (current) =>
			holds
				.forPage(page, operations.expose(page), "a", current)
				.down({ kind: "keyboard", value: "Shift" }),
		),
	);
	await started.promise;
	stop.abort(new Error("expired"));
	const failed = expect(pressing).rejects.toThrow("expired");
	try {
		await Bun.sleep(0);
		expect(sequence).toEqual([]);
	} finally {
		reply.resolve();
		await failed;
	}
	expect(sequence).toEqual(["down", "up"]);
});

test("a lost drag move releases the reservation without dropping or reusing the held button", async () => {
	const context = {} as BrowserContext;
	const started = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>();
	const up = mock(async () => {});
	class Mouse {
		async down() {}
		async move() {
			started.resolve();
			await reply.promise;
		}
		async up() {
			await up();
		}
	}
	const pressEscape = mock(async () => {});
	const { page } = browserPage(context, {
		mouse: new Mouse(),
		keyboard: { press: pressEscape },
	});
	const operations = new BrowserOperations(context);
	const holds = new InputHolds(
		() => {},
		(run) => operations.withOrderedInput(run),
	);
	const view = operations.expose(page);
	const stop = new AbortController();
	const work = holds.run(page, undefined, stop.signal, (signal) =>
		operations.run(page, { signal: signal }, async (current) => {
			const input = holds.forPage(page, view, "a", current);
			await input.down({ kind: "mouse", value: "left" });
			await input.move(() => view.mouse.move(42, 30));
		}),
	);
	await started.promise;
	stop.abort(new Error("expired"));
	try {
		await expect(work).rejects.toMatchObject({ code: "INPUT_CLEANUP_FAILED" });
		await expect(
			holds.run(page, undefined, new AbortController().signal, async () => 1),
		).rejects.toMatchObject({ code: "INPUT_CLEANUP_FAILED" });
		const peer = browserPage(context).page;
		expect(
			await holds.run(peer, undefined, new AbortController().signal, (signal) =>
				operations.run(peer, { signal: signal }, () => 42),
			),
		).toBe(42);
		expect(() => holds.assertIdle()).toThrow();
	} finally {
		reply.resolve();
		await Bun.sleep(0);
		holds.closed(page);
	}
	holds.assertIdle();
	expect(up).not.toHaveBeenCalled();
	expect(pressEscape).not.toHaveBeenCalled();
}, 3500);

test("a late document result cannot release the next command on the same tab", async () => {
	const context = {} as BrowserContext;
	const started = [
		Promise.withResolvers<void>(),
		Promise.withResolvers<void>(),
	];
	const replies = [
		Promise.withResolvers<void>(),
		Promise.withResolvers<void>(),
	];
	let index = 0;
	const { page, dialogs } = browserPage(context, {
		async evaluate<Result>() {
			const call = index++;
			started[call].resolve();
			await replies[call].promise;
			return undefined as Result;
		},
	});
	const operations = new BrowserOperations(context);
	operations.attach(page, dialogs);
	const exposed = operations.expose(page);
	const stop = new AbortController();
	const evaluate = () => exposed.evaluate(() => undefined);
	const first = operations.run(page, { signal: stop.signal }, evaluate);
	await started[0].promise;
	stop.abort(new Error("expired"));
	await expect(first).rejects.toThrow("expired");
	const second = operations.run(page, undefined, evaluate);
	await started[1].promise;
	try {
		replies[0].resolve();
		await Bun.sleep(0);
		await expect(operations.run(page, undefined, () => {})).rejects.toThrow();
	} finally {
		replies[1].resolve();
		await second;
	}
	await expect(
		operations.run(page, undefined, () => "available"),
	).resolves.toBe("available");
});

test.each([
	"cancel",
	"stop",
	"delivered",
])("CDP attachment on %s has exactly one owner", async (mode) => {
	const reply = Promise.withResolvers<void>();
	const detach = mock(async () => {});
	const context = {
		async newCDPSession() {
			await reply.promise;
			return { detach };
		},
	} as unknown as BrowserContext;
	const { page } = browserPage(context);
	const ops = new BrowserOperations(context);
	const stop = new AbortController();
	const run = mock(async () => {
		if (mode === "delivered") stop.abort();
		return "received";
	});
	const running = ops.run(page, { signal: stop.signal }, () =>
		withCDPSession(ops.expose(page), run),
	);
	if (mode === "cancel") {
		stop.abort(new Error("expired"));
		await expect(running).rejects.toThrow("expired");
		expect(run).not.toHaveBeenCalled();
		reply.resolve();
		await Bun.sleep(0);
	} else {
		if (mode === "stop") stop.abort(new SessionStop());
		reply.resolve();
		expect(await running).toBe("received");
		expect(run).toHaveBeenCalledTimes(1);
	}
	expect(detach).toHaveBeenCalledTimes(1);
});

test("cancelled collection releases distinct handles independently even with modifiers and broken cleanup", async () => {
	const context = {} as BrowserContext;
	const delayed = Promise.withResolvers<void>();
	const stalled = Promise.withResolvers<void>();
	const bad = {
		dispose: mock(() => {
			throw new Error("closed");
		}),
	};
	const slow = { dispose: mock(() => stalled.promise) };
	const last = { dispose: mock(async () => {}) };
	const { page } = browserPage(context);
	Object.assign(page, {
		async $$() {
			await delayed.promise;
			return [slow, bad, last, last];
		},
	});
	const ops = new BrowserOperations(context);
	const stop = new AbortController();
	const running = ops.run(page, { signal: stop.signal }, () =>
		ops.withOrderedInput(() => ops.expose(page).$$("option")),
	);
	stop.abort(new Error("expired"));
	delayed.resolve();
	try {
		await expect(running).rejects.toThrow("expired");
		await ops.run(page, {}, () => {});
		await Bun.sleep(0);
		for (const entry of [bad, slow, last])
			expect(entry.dispose).toHaveBeenCalledTimes(1);
	} finally {
		stalled.resolve();
	}
});

test("a failed handle wrap preserves the error and releases the entire batch", async () => {
	const context = {} as BrowserContext;
	const first = { dispose: mock(async () => {}) };
	const broken = {
		get cookies(): never {
			throw new Error("broken wrapper");
		},
		pages() {},
		dispose: mock(async () => {
			throw new Error("cleanup failed");
		}),
	};
	const { page } = browserPage(context);
	Object.assign(page, {
		async $$() {
			return [first, broken];
		},
	});
	const ops = new BrowserOperations(context);
	await expect(
		ops.run(page, {}, () => ops.expose(page).$$("div")),
	).rejects.toThrow("broken wrapper");
	expect(first.dispose).toHaveBeenCalledTimes(1);
	expect(broken.dispose).toHaveBeenCalledTimes(1);
});

test("a cancelled lookup does not dispose a borrowed response", async () => {
	const context = {} as BrowserContext;
	const { page } = browserPage(context);
	const reply = Promise.withResolvers<void>();
	const dispose = mock(async () => {});
	Object.assign(page, {
		async waitForResponse() {
			await reply.promise;
			return { dispose };
		},
	});
	const ops = new BrowserOperations(context);
	const stop = new AbortController();
	const running = ops.run(page, { signal: stop.signal }, () =>
		ops.expose(page).waitForResponse("**"),
	);
	stop.abort(new Error("expired"));
	await expect(running).rejects.toThrow("expired");
	reply.resolve();
	await Bun.sleep(0);
	expect(dispose).not.toHaveBeenCalled();
});

test("one owner disposes a handle when cancellation races the resolved driver reply", async () => {
	const context = {} as BrowserContext;
	const runtime = new BrowserOperations(context);
	// Exercise both sides of the handoff without prescribing which turn must win.
	for (let depth = 0; depth <= 5; depth++) {
		const { page } = browserPage(context);
		const stop = new AbortController();
		const cancel = (left: number): void =>
			left
				? queueMicrotask(() => cancel(left - 1))
				: stop.abort(new Error("expired"));
		const dispose = mock(async () => {});
		Object.assign(page, {
			async evaluateHandle() {
				await Promise.resolve();
				cancel(depth);
				return { dispose };
			},
		});
		await runtime
			.run(page, { signal: stop.signal }, async () => {
				const handle = await runtime
					.expose(page)
					.evaluateHandle(() => document);
				await handle.dispose();
			})
			.catch((error) => expect(error).toBe(stop.signal.reason));
		await Bun.sleep(0);
		expect(dispose).toHaveBeenCalledTimes(1);
	}
});

test("a late scratch page closes without replacing the next cached page", async () => {
	const context = {} as BrowserContext;
	const late = browserPage(context).page;
	const current = browserPage(context).page;
	const opening = Promise.withResolvers<Page>();
	const create = mock(async () => current).mockImplementationOnce(
		() => opening.promise,
	);
	const close = mock(async (_page: Page) => {});
	const runtime = new BrowserOperations(context, {
		newScratchPage: create,
		closePage: close,
	});
	const read = mock(async (page: Page) => page);
	const scratch = () => runtime.withScratchPage(read, { reuse: true });
	const stop = new AbortController();
	const cancelled = runtime.run(context, { signal: stop.signal }, scratch);
	stop.abort(new Error("expired"));
	await expect(cancelled).rejects.toThrow("expired");
	expect(read).not.toHaveBeenCalled();
	const cached = await runtime.run(context, {}, scratch);
	opening.resolve(late);
	await Bun.sleep(0);
	expect(await runtime.run(context, {}, scratch)).toBe(cached);
	expect(cached).toBe(runtime.expose(current));
	expect(create).toHaveBeenCalledTimes(2);
	expect(close).toHaveBeenCalledTimes(1);
	expect(close.mock.calls[0]?.[0]).toBe(late);
});

test("a late snapshot handle is released after its reader has left", async () => {
	const context = {} as BrowserContext;
	const { page, dialogs } = browserPage(context);
	const started = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>();
	const dispose = mock(async () => {});
	Object.assign(page, {
		async evaluateHandle() {
			started.resolve();
			await reply.promise;
			return { dispose };
		},
	});
	const operations = new BrowserOperations(context);
	operations.attach(page, dialogs);
	const stop = new AbortController();
	const read = operations.run(page, { signal: stop.signal }, () =>
		operations.expose(page).evaluateHandle(() => document),
	);
	await started.promise;
	stop.abort(new Error("expired"));
	await expect(read).rejects.toThrow("expired");
	await operations.run(page, undefined, () => {});
	reply.resolve();
	await Bun.sleep(0);
	expect(dispose).toHaveBeenCalledTimes(1);
});

test("missing driver internals fail the script without retaining the session", async () => {
	const context = {} as BrowserContext;
	const { page } = browserPage(context);
	const operations = new BrowserOperations(context);
	await expect(
		operations.run(context, undefined, () =>
			operations.scriptChannel(page, () => {}),
		),
	).rejects.toThrow(/in-process connection/);
	await expect(
		operations.run(page, undefined, () => "available"),
	).resolves.toBe("available");
});

test("the clock exposed by a Page can only be used by Context work", async () => {
	const pause = mock(() => {});
	class Clock {
		async pauseAt() {
			pause();
		}
	}
	const clock = new Clock() as unknown as BrowserContext["clock"];
	const context = { clock } as BrowserContext;
	const { page, dialogs } = browserPage(context, { clock });
	const operations = new BrowserOperations(context);
	operations.attach(page, dialogs);
	const exposed = operations.expose(page);
	const shared = operations.expose(context);
	expect(exposed.clock).toBe(shared.clock);
	await operations.run(page, undefined, async () => {
		await expect(exposed.clock.pauseAt(0)).rejects.toMatchObject({
			code: "BROWSER_OPERATION_SCOPE",
		});
	});
	await operations.run(context, undefined, () => exposed.clock.pauseAt(0));
	expect(pause).toHaveBeenCalledTimes(1);
});

test.each([
	false,
	true,
])("browser-initiated page close owns disposal even if the command stops waiting (cancel=%s)", async (cancel) => {
	const context = {} as BrowserContext;
	const controller = new AbortController();
	const disposed = mock(() => {});
	let cleanup: Promise<void> | undefined;
	const closed = Promise.withResolvers<void>();
	const dispose = Promise.withResolvers<void>();
	const tab = browserPage(context, {
		async evaluate<Result>() {
			tab.events.emit("close");
			closed.resolve();
			return undefined as Result;
		},
	});
	const operations = new BrowserOperations(context);
	operations.attach(tab.page, tab.dialogs);
	tab.events.once("close", () => {
		cleanup = operations
			.lifecycle(tab.page, () => dispose.promise)
			.then(disposed);
	});
	const page = operations.expose(tab.page);
	const running = operations.run(tab.page, { signal: controller.signal }, () =>
		page.evaluate(() => window.close()),
	);
	try {
		await closed.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));
		await expect(
			operations.run(context, undefined, () => undefined),
		).rejects.toThrow("Overlapping browser operations");
		if (cancel) {
			controller.abort();
			await running;
			await operations.run(context, undefined, () => undefined);
			expect(disposed).not.toHaveBeenCalled();
		}
	} finally {
		dispose.resolve();
		await cleanup;
		await running;
	}
	expect(disposed).toHaveBeenCalledTimes(1);
	await operations.run(context, undefined, () => undefined);
});

test("a Context owns a newly enrolled Page's dialog until the answer settles", async () => {
	const context = {} as BrowserContext;
	const opened = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<string | undefined>();
	const settled = Promise.withResolvers<void>();
	const tab = browserPage(context, {
		async evaluate<Result>() {
			tab.events.emit("dialog", {
				type: () => "prompt",
				message: () => "Second Page",
				async accept(text: string) {
					answer.resolve(text);
					await settled.promise;
				},
			});
			opened.resolve();
			return (await answer.promise) as Result;
		},
	});
	context.newPage = async () => tab.page;
	const operations = new BrowserOperations(context, {
		adoptPage(page) {
			operations.attach(page, tab.dialogs);
		},
	});
	const exposed = operations.expose(context);
	let finished = false;
	const running = operations
		.run(context, undefined, async () => {
			const page = await exposed.newPage();
			expect(page).toBe(operations.expose(tab.page));
			return page.evaluate(() => "Second Page");
		})
		.then((result) => {
			finished = true;
			return result;
		});
	try {
		await opened.promise;
		const pending = tab.dialogs.pending;
		expect(pending?.waiting).toBe(true);
		const reply = pending?.answer({ action: "accept", text: "accepted" });
		expect(pending?.answer({ action: "dismiss" })).toBeUndefined();
		await answer.promise;
		expect(finished).toBe(false);
		settled.resolve();
		await reply;
		expect(await running).toBe("accepted");
	} finally {
		answer.resolve(undefined);
		settled.resolve();
		await running;
	}
});

test.each([
	"page",
	"context",
])("%s work refuses a pre-existing dialog without dispatching or dismissing it", async (resource) => {
	const context = {} as BrowserContext;
	const evaluate = mock(() => {});
	const tab = browserPage(context, {
		async evaluate<Result>() {
			evaluate();
			return 83 as Result;
		},
	});
	const operations = new BrowserOperations(context);
	operations.attach(tab.page, tab.dialogs);
	const exposed = operations.expose(tab.page);
	const dismiss = mock(async () => {});
	tab.events.emit("dialog", {
		type: () => "confirm",
		message: () => "Opened before admission",
		dismiss,
	});
	const pending = tab.dialogs.pending;
	if (!pending) throw new Error("The idle dialog was not observed");
	const run = () =>
		operations.run(resource === "page" ? tab.page : context, undefined, () =>
			exposed.evaluate(() => 83),
		);
	await expect(run()).rejects.toMatchObject({ code: "DIALOG_OPEN" });
	expect(tab.dialogs.pending).toBe(pending);
	expect(evaluate).not.toHaveBeenCalled();
	expect(dismiss).not.toHaveBeenCalled();
	await pending.answer({ action: "dismiss" });
	expect(dismiss).toHaveBeenCalledTimes(1);
	expect(await run()).toBe(83);
});

test("cancellation blocks new browser actions, dismisses owned dialogs and waits for cleanup", async () => {
	const context = {} as BrowserContext;
	const entered = Promise.withResolvers<void>();
	const dismissed = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const tab = browserPage(context, {
		async evaluate<Result>() {
			tab.events.emit("dialog", {
				type: () => "confirm",
				message: () => "Cancel",
				async dismiss() {
					dismissed.resolve();
					await finish.promise;
				},
			});
			entered.resolve();
			return (await dismissed.promise) as Result;
		},
	});
	const operations = new BrowserOperations(context);
	operations.attach(tab.page, tab.dialogs);
	const page = operations.expose(tab.page);
	const controller = new AbortController();
	let returned = false;
	const running = operations
		.run(tab.page, { signal: controller.signal }, async () => {
			await expect(page.evaluate(() => undefined)).rejects.toMatchObject({
				name: "AbortError",
			});
			await expect(page.evaluate(() => undefined)).rejects.toMatchObject({
				name: "AbortError",
			});
		})
		.then(() => {
			returned = true;
		});
	try {
		await entered.promise;
		controller.abort();
		await dismissed.promise;
		expect(returned).toBe(false);
	} finally {
		finish.resolve();
		await running;
	}
});

test("an unanswered dismissal cannot hold the page or overwrite a later dialog", async () => {
	const context = {} as BrowserContext;
	const opened = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>();
	const dismiss = mock(() => reply.promise);
	const tab = browserPage(context, {
		async evaluate<Result>() {
			tab.events.emit("dialog", {
				type: () => "alert",
				message: () => "old",
				dismiss,
			});
			opened.resolve();
			return (await reply.promise) as Result;
		},
	});
	const operations = new BrowserOperations(context);
	operations.attach(tab.page, tab.dialogs);
	const controller = new AbortController();
	const running = operations.run(tab.page, { signal: controller.signal }, () =>
		operations.expose(tab.page).evaluate(() => 0),
	);
	await opened.promise;
	controller.abort();
	try {
		await expect(running).rejects.toMatchObject({ name: "AbortError" });
		await operations.run(context, undefined, () => undefined);
		tab.events.emit("dialog", {
			type: () => "alert",
			message: () => "new",
			dismiss: async () => {},
		});
	} finally {
		reply.resolve();
	}
	await Bun.sleep(0);
	expect(tab.dialogs.pending?.message).toBe("new");
	expect(dismiss).toHaveBeenCalledTimes(1);
	await tab.dialogs.pending?.answer({ action: "dismiss" });
}, 2600);

test("removing exposed Page listeners preserves runtime observations", async () => {
	const context = {} as BrowserContext;
	const { page, events, dialogs } = browserPage(context);
	const operations = new BrowserOperations(context);
	operations.attach(page, dialogs);
	const exposed = operations.expose(page);
	const witness = mock(() => {});
	const prepared = mock(() => {});
	await operations.lifecycle(page, () => {
		exposed.on("dialog", prepared);
	});
	await operations.run(page, undefined, async () => {
		exposed.on("dialog", witness);
		exposed.on("close", witness);
		exposed.off("close", witness);
		await exposed.removeAllListeners("dialog", { behavior: "wait" });
	});
	const dialog = { type: () => "alert", message: () => "Still observed" };
	events.emit("dialog", dialog);
	expect(dialogs.pending?.message).toBe("Still observed");
	events.emit("close");
	expect(dialogs.pending).toBeUndefined();
	expect(witness).not.toHaveBeenCalled();
	expect(prepared).toHaveBeenCalledTimes(1);
});

test("a detached Playwright wait can inspect its response while the operation drains", async () => {
	class BrowserResponse {
		url() {
			return "https://example.com/result";
		}
	}
	const context = {} as BrowserContext;
	const entered = Promise.withResolvers<void>();
	const respond = Promise.withResolvers<void>();
	const { page, dialogs } = browserPage(context, {
		waitForResponse: (async (
			predicate: (response: Response) => Promise<boolean>,
		) => {
			entered.resolve();
			await respond.promise;
			const response = new BrowserResponse() as unknown as Response;
			expect(await predicate(response)).toBe(true);
			return response;
		}) as Page["waitForResponse"],
		async evaluate<Result>() {
			return true as Result;
		},
	});
	const operations = new BrowserOperations(context);
	operations.attach(page, dialogs);
	const exposed = operations.expose(page);
	let waited: Promise<Response> | undefined;
	const running = operations.run(page, undefined, () => {
		waited = exposed.waitForResponse(async (response) => {
			await expect(exposed.evaluate(() => true)).rejects.toMatchObject({
				code: "BROWSER_OPERATION_ENDED",
			});
			return response.url().endsWith("/result");
		});
	});
	await entered.promise;
	respond.resolve();
	await Promise.all([running, waited]);
});

test("cancellation releases a pending listener and revokes its next action", async () => {
	const context = {} as BrowserContext;
	const title = mock(() => "available");
	const { page, events } = browserPage(context, {
		async title() {
			return title();
		},
	});
	const operations = new BrowserOperations(context);
	const view = operations.expose(page);
	const resume = Promise.withResolvers<void>();
	const attempted = Promise.withResolvers<unknown>();
	const stop = new AbortController();
	const running = operations.run(page, { signal: stop.signal }, () => {
		view.on("console", async () => {
			await resume.promise;
			attempted.resolve(view.title().catch((error) => error));
		});
		events.emit("console");
	});
	stop.abort(new Error("expired"));
	try {
		await running;
		expect(await operations.run(page, undefined, () => view.title())).toBe(
			"available",
		);
		expect(events.listenerCount("console")).toBe(0);
	} finally {
		resume.resolve();
	}
	expect(await attempted.promise).toMatchObject({
		code: "BROWSER_OPERATION_ENDED",
	});
	expect(title).toHaveBeenCalledTimes(1);
});

test("an expired listener cannot return a late rejection to the Playwright emitter", async () => {
	const context = {} as BrowserContext;
	const { page, events } = browserPage(context);
	const operations = new BrowserOperations(context);
	const view = operations.expose(page);
	const resume = Promise.withResolvers<void>();
	const stop = new AbortController();
	let emitted: Promise<unknown> | undefined;
	const running = operations.run(page, { signal: stop.signal }, () => {
		view.on("console", async () => {
			await resume.promise;
			throw new Error("late listener failure");
		});
		// Patchright rethrows rejections returned by its event listeners.
		emitted = Promise.resolve(events.listeners("console")[0]()).catch(
			(error) => error,
		);
	});
	stop.abort();
	resume.resolve();
	await running;
	expect(await emitted).toBeUndefined();
});

test("a listener failure reaches the active command without throwing into the emitter", async () => {
	const context = {} as BrowserContext;
	const { page, events } = browserPage(context);
	const operations = new BrowserOperations(context);
	const view = operations.expose(page);
	let dispatched = false;
	const running = operations.run(page, undefined, () => {
		view.on("console", () => {
			throw new Error("listener failure");
		});
		events.emit("console");
		dispatched = true;
	});
	await expect(running).rejects.toThrow("listener failure");
	expect(dispatched).toBe(true);
});

test("a cancelled predicate releases its tab without changing what the driver awaits", async () => {
	const context = {} as BrowserContext;
	const entered = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<boolean>();
	const observed = Promise.withResolvers<boolean>();
	const { page } = browserPage(context, {
		waitForResponse: (async (
			predicate: (response: Response) => Promise<boolean>,
		) => {
			const response = {} as Response;
			observed.resolve(predicate(response));
			return response;
		}) as Page["waitForResponse"],
	});
	const operations = new BrowserOperations(context);
	const stop = new AbortController();
	const running = operations
		.run(page, { signal: stop.signal }, () =>
			operations.expose(page).waitForResponse(() => {
				entered.resolve();
				return reply.promise;
			}),
		)
		.catch(() => {});
	await entered.promise;
	stop.abort();
	try {
		await running;
		await operations.run(page, undefined, () => {});
	} finally {
		reply.resolve(true);
	}
	expect(await observed.promise).toBe(true);
});

test("explicit session stop still drains started listeners", async () => {
	const context = {} as BrowserContext;
	const { page, events } = browserPage(context);
	const operations = new BrowserOperations(context);
	const resume = Promise.withResolvers<void>();
	const stop = new AbortController();
	const running = operations.run(page, { signal: stop.signal }, () => {
		operations.expose(page).on("console", () => resume.promise);
		events.emit("console");
	});
	stop.abort(new SessionStop());
	try {
		await Bun.sleep(0);
		await expect(operations.run(page, undefined, () => {})).rejects.toThrow(
			"Overlapping browser operations",
		);
	} finally {
		resume.resolve();
		await running;
	}
});

test.each([
	"wait",
	"ignoreErrors",
] as const)("explicit listener removal owns pending errors with behavior %s", async (behavior) => {
	const context = {} as BrowserContext;
	const { page, events } = browserPage(context);
	const operations = new BrowserOperations(context);
	const view = operations.expose(page);
	const finished = Promise.withResolvers<void>();
	await operations.run(page, undefined, async () => {
		view.on("console", () => finished.promise);
		events.emit("console");
		const cleared = view.removeAllListeners("console", { behavior });
		finished.reject(new Error("listener failed"));
		if (behavior === "wait")
			await expect(cleared).rejects.toThrow("listener failed");
		else await cleared;
	});
});

test("command listeners expire without removing page lifetime subscriptions", async () => {
	const context = {} as BrowserContext;
	const { page, events } = browserPage(context);
	const operations = new BrowserOperations(context);
	const view = operations.expose(page);
	const permanent = mock(() => {});
	const scoped = mock(() => {});
	await operations.run(page, undefined, async () => {
		await operations.withPageLifetime(page, () =>
			view.on("console", permanent),
		);
		view.on("console", scoped);
	});
	expect(events.listenerCount("console")).toBe(1);
	events.emit("console");
	expect(permanent).toHaveBeenCalledTimes(1);
	expect(scoped).not.toHaveBeenCalled();
});

test("late listener failure cannot affect a new registration of the same callback", async () => {
	const context = {} as BrowserContext;
	const { page, events } = browserPage(context);
	const operations = new BrowserOperations(context);
	const view = operations.expose(page);
	const stop = new AbortController();
	const first = Promise.withResolvers<void>();
	const listener = mock(() => {}).mockImplementationOnce(() => first.promise);
	const running = operations.run(page, { signal: stop.signal }, () => {
		view.on("console", listener);
		events.emit("console");
	});
	stop.abort();
	try {
		await running;
		await operations.run(page, undefined, async () => {
			view.on("console", listener);
			first.reject(new Error("expired callback"));
			await Bun.sleep(0);
			expect(events.listenerCount("console")).toBe(1);
			events.emit("console");
		});
	} finally {
		first.resolve();
	}
	expect(listener).toHaveBeenCalledTimes(2);
});

test("a wrapped mouse call waits for adoption and checks the dialog before dispatch", async () => {
	const context = {} as BrowserContext;
	const events: string[] = [];
	class Mouse {
		// Patchright's API decorator returns a non-async function.
		dblclick() {
			events.push("double");
			return Promise.resolve();
		}
	}
	const tab = browserPage(context, { mouse: new Mouse() });
	const operations = new BrowserOperations(context, {
		adoptPage() {
			events.push("ready");
		},
	});
	operations.attach(tab.page, tab.dialogs);
	const { dblclick } = operations.expose(tab.page).mouse;
	const double = () =>
		operations.run(tab.page, {}, () =>
			operations.withPageDispatch(
				() => events.push("dispatch"),
				() => dblclick(1, 2),
			),
		);
	await double();
	expect(events).toEqual(["ready", "dispatch", "double"]);
	tab.events.emit("dialog", { type: () => "alert", message: () => "open" });
	await expect(double()).rejects.toMatchObject({ code: "DIALOG_OPEN" });
	expect(events).toHaveLength(3);
	await tab.dialogs.pending?.answer();
	await expect(dblclick(1, 2)).rejects.toMatchObject({
		code: "BROWSER_OPERATION_ENDED",
	});
});

test("late predicates can read dialog and console types but cannot type into any target", async () => {
	const context = {} as BrowserContext;
	let late!: () => Promise<boolean>;
	const writes: string[] = [];
	class Input {
		async type(text: string) {
			writes.push(text);
		}
	}
	const { page } = browserPage(context, {
		keyboard: new Input(),
		async type(selector) {
			writes.push(selector);
		},
		async waitForResponse(predicate) {
			late = predicate as () => Promise<boolean>;
			return {} as Response;
		},
	});
	const operations = new BrowserOperations(context);
	const exposed = operations.expose(
		Object.assign(page, {
			frameTarget: new Input(),
			locatorTarget: new Input(),
			elementTarget: new Input(),
			dialog: new (class {
				page() {
					return page;
				}
				dismiss() {}
				accept() {}
				type() {
					return "prompt";
				}
			})(),
			message: new (class {
				args() {
					return [];
				}
				location() {
					return {};
				}
				text() {
					return "hello";
				}
				type() {
					return "log";
				}
			})(),
			unknown: new (class {
				type() {
					writes.push("unknown");
				}
			})(),
		}),
	);
	await operations.run(page, {}, () => {
		const {
			keyboard,
			frameTarget,
			locatorTarget,
			elementTarget,
			dialog,
			message,
			unknown,
		} = exposed;
		return exposed.waitForResponse(async () => {
			expect(dialog.type()).toBe("prompt");
			expect(message.type()).toBe("log");
			const attempts = await Promise.allSettled([
				keyboard.type("keyboard"),
				exposed.type("page", "value"),
				frameTarget.type("frame"),
				locatorTarget.type("locator"),
				elementTarget.type("element"),
			]);
			expect(writes).toEqual([]);
			for (const attempt of attempts)
				expect(attempt).toMatchObject({
					status: "rejected",
					reason: { code: "BROWSER_OPERATION_ENDED" },
				});
			expect(() => unknown.type()).toThrow();
			return true;
		});
	});
	expect(await late()).toBe(true);
	expect(writes).toEqual([]);
});

test("listener removal selects the overload on every call without a page dispatch", async () => {
	const context = {} as BrowserContext;
	const { page } = browserPage(context);
	const operations = new BrowserOperations(context);
	const view = operations.expose(page);
	const { removeAllListeners: clear } = view;
	const dispatch = mock(() => {});
	await operations.run(page, {}, () =>
		operations.withPageDispatch(dispatch, async () => {
			expect(clear("dialog")).toBe(view);
			await expect(clear("dialog", {})).resolves.toBeUndefined();
			await expect(
				clear("dialog", { behavior: "wait" }),
			).resolves.toBeUndefined();
			expect(clear()).toBe(view);
		}),
	);
	expect(dispatch).not.toHaveBeenCalled();
	expect(() => clear()).toThrow();
	await expect(clear("dialog", {})).rejects.toMatchObject({
		code: "BROWSER_OPERATION_ENDED",
	});
});

test("managed page close rejects beforeunload and forwards ordinary close once", async () => {
	const context = {} as BrowserContext;
	const raw = mock(async () => {});
	const { page } = browserPage(context, {
		async close() {
			await raw();
		},
	});
	const closePage = mock(async () => {});
	const operations = new BrowserOperations(context, { closePage });
	const view = operations.expose(page);
	await operations.run(page, {}, async () => {
		await expect(view.close({ runBeforeUnload: true })).rejects.toMatchObject({
			code: "BROWSER_OPERATION_SCOPE",
		});
		await view.close({ reason: "done" });
	});
	expect(closePage).toHaveBeenCalledTimes(1);
	expect(closePage).toHaveBeenCalledWith(page, { reason: "done" });
	expect(raw).not.toHaveBeenCalled();
});
