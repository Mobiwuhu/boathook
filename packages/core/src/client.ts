// Terminal parsing and socket calls do not need browser implementations.
export {
	BUILTIN_COMMANDS,
	bindFields,
	builtinContracts,
	type CommandContract,
	type CommandInput,
	flagsOf,
	matchCommandContract,
	readBuiltinCliInput,
	suppliedByOption,
} from "./commands/call.ts";
export { unknownFlagsError } from "./commands/flags.ts";
export { longFlag, schemaFields } from "./commands/prepare.ts";
export {
	defaultTarget,
	enabledByDefault,
	type TargetRule,
	targetError,
	targetFor,
} from "./commands/target.ts";
export { inputHoldId, videoLabel } from "./ipc/protocol.ts";
export {
	type CommandSuccess,
	commandText,
	type Response,
} from "./ipc/result.ts";
export type { PluginManifest } from "./plugins/manifest.ts";
export { MAX_TIMEOUT_MS } from "./runtime/timeout.ts";
export { parseProfileName, profileNameSchema } from "./session/name.ts";
export { sessionRequest } from "./session/request.ts";
export { SessionStopError } from "./session/stop-error.ts";
