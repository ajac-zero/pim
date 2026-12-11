// The coding-workspace engine lives in pim-computer.ts: that file is installed on people's machines
// alone, so it can import only Node's own modules. This shim keeps the engine's import path for tests.
export { CodingWorkspaceEngine, CodingWorkspaceError } from "./pim-computer.ts";
export type { CodingDeviceStat, CodingExecEvent, CodingExecHandle, CodingExecInput, CodingSessionInfo } from "./pim-computer.ts";
