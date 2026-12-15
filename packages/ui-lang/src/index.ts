/**
 * The ```ui language: what an agent's message draws in the chat, written in
 * OpenUI Lang (@openuidev/lang-core). One module serves both sides: the
 * server checks a block when the message is sent and keeps its state, and
 * the web app parses it again with the same library to draw it with its own
 * components. It is all pure TypeScript usable in Node and in the browser —
 * expressions are OpenUI Lang's, worked out by its runtime, never run as
 * JavaScript of the model's own.
 */

export { ACTIONS, CATALOG, CATALOG_VERSION, COMPONENT_SPECS, copyAction, uiBlockReference, UI_EXAMPLE } from "./catalog";
export type { ComponentSpec } from "./catalog";
export { compile } from "./compile";
export { closedUiSources, uiFences } from "./fences";
export type { UiFence } from "./fences";
export { createOpenUiParser, createUiStreamParser, uiLibrary, uiParser } from "./library";
export {
	actionPropOf,
	actionPropsOf,
	componentDirOf,
	componentManifestPathOf,
	componentPropsZod,
	isComponentName,
	jsonSchemaToZod,
	MAX_COMPONENT_HEIGHT,
	MIN_COMPONENT_HEIGHT,
	parseComponentManifest,
	validateComponentManifest,
	zodObjectOf,
} from "./components";
export type { OpenUiComponentEvent, OpenUiComponentManifest } from "./components";
export {
	isInShareScope,
	isOpenUiPath,
	isUnderRoot,
	normalizeWorkspacePath,
	OPENUI_COMPONENTS_ROOT,
	OPENUI_FILES_ROOT,
	openUiShouldReload,
	parentDirOf,
	shareModeAllows,
	shareModeOf,
	shareRootsOf,
} from "./openui-file";
export type { OpenUiShareAction, OpenUiShareMode } from "./openui-file";
export type { UiStreamParser } from "./library";
export {
	MAX_CHART_POINTS,
	MAX_DEPTH,
	MAX_NODES,
	MAX_RESPONSE_STATE_BYTES,
	MAX_SOURCE_BYTES,
	MAX_STATE_BYTES,
	MAX_TEXT_CHARS,
	MAX_TURN_BYTES,
} from "./limits";
export { fieldsOf } from "./program";
export type { ControlSpec, Diagnostic, Field, FormSpec, UiProgram, UiState, Value } from "./program";
export { extraState, splitUiResponse, stateSummary, turnFits, uiResponseOf, uiTurn } from "./response";
export type { UiResponse } from "./response";
export { checkUiState, isStorable, MAX_STORED_LIST, storableState, uiBlockId, uiBlockIds } from "./state";
export { httpUrlOf, MAX_URL_CHARS } from "./url";
export { coerceControl, controlValueOk, formReady, formSummary, gradeField, gradeForm, initialUiState, numberOf, stringOf } from "./value";
