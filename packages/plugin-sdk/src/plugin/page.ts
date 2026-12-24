// The public page contract is owned by the SDK. Only lifecycle hooks expose native types.
type Box = { x: number; y: number; width: number; height: number };
export type PluginElement = {
	boundingBox(): Promise<Box | null>;
	dispose(): Promise<void>;
};
export type PluginHandle = {
	asElement(): PluginElement | null;
	dispose(): Promise<void>;
};
type PageFunction<Result, Arg> =
	| string
	| ((arg: Arg) => Result | Promise<Result>);
type Delay = { delay?: number };
type Button = { button?: "left" | "right" | "middle" };
type Press = Button & { clickCount?: number };

/** Operations bound to one managed tab. */
export type PluginPage = Readonly<{
	url(): string;
	title(): Promise<string>;
	evaluate<Result, Arg>(
		fn: PageFunction<Result, Arg>,
		arg: Arg,
		isolatedContext?: boolean,
	): Promise<Result>;
	evaluate<Result>(
		fn: PageFunction<Result, void>,
		arg?: unknown,
		isolatedContext?: boolean,
	): Promise<Result>;
	evaluateHandle<Result, Arg>(
		fn: PageFunction<Result, Arg>,
		arg: Arg,
		isolatedContext?: boolean,
	): Promise<PluginHandle>;
	evaluateHandle<Result>(
		fn: PageFunction<Result, void>,
		arg?: unknown,
		isolatedContext?: boolean,
	): Promise<PluginHandle>;
	screenshot(options?: {
		animations?: "disabled" | "allow";
		caret?: "hide" | "initial";
		clip?: Box;
		fullPage?: boolean;
		maskColor?: string;
		omitBackground?: boolean;
		path?: string;
		quality?: number;
		scale?: "css" | "device";
		signal?: AbortSignal;
		style?: string;
		timeout?: number;
		type?: "png" | "jpeg" | "webp";
	}): Promise<Buffer>;
	mouse: Readonly<{
		click(x: number, y: number, options?: Press & Delay): Promise<void>;
		dblclick(x: number, y: number, options?: Button & Delay): Promise<void>;
		down(options?: Press): Promise<void>;
		move(x: number, y: number, options?: { steps?: number }): Promise<void>;
		up(options?: Press): Promise<void>;
		wheel(deltaX: number, deltaY: number): Promise<void>;
	}>;
	keyboard: Readonly<{
		down(key: string): Promise<void>;
		insertText(text: string): Promise<void>;
		press(key: string, options?: Delay): Promise<void>;
		type(text: string, options?: Delay): Promise<void>;
		up(key: string): Promise<void>;
	}>;
}>;
