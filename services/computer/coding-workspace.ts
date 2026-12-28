// The coding-workspace engine lives in pim-computer.ts: that file is installed on people's machines
// alone, so it can import only Node's own modules. This shim keeps the engine's import path for tests.
export {
	buildLinuxCodingChildEnv,
	CodingWorkspaceEngine,
	CodingWorkspaceError,
	defaultCodingConfigFile,
	defaultCodingProjectsDir,
	defaultCodingStateDir,
	expandHomeDir,
	readCodingConfigFile,
	validateCodingProjectsRoot,
	writeCodingConfigFile,
} from "./pim-computer.ts";
export type {
	CodingCreateOptions,
	CodingDeviceStat,
	CodingExecEvent,
	CodingExecHandle,
	CodingExecInput,
	CodingSessionInfo,
	CodingSourceOwnership,
	CodingVerifiedSiblingWorktrees,
	CodingWorkspaceConfig,
	CodingWorkspaceEngineOptions,
} from "./pim-computer.ts";
