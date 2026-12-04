// How Pim reads a server's form elicitation and answers it, apart from any server: what is shown, what a decision is sent as, and what a refusal tells the agent.
import { describe, expect, it } from "vitest";
import { inputRequired, inputResponses, parseElicitation, refusalGuidance, type Elicitation } from "../src/connector-elicitation.ts";

const form = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ resultType: "input_required", requestState: "state", inputRequests: { approval_choice: { method: "elicitation/create", params: { mode: "form", message: "Send to **dana**?", requestedSchema: { type: "object", properties }, ...extra } } } });

describe("reading what the server asks", () => {
	it("takes the message and the enum with its names, and keeps the state to send back", () => {
		const asked = parseElicitation(form({ approval_choice: { type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"], enumNames: ["Allow once", "Don't allow"] } }));
		expect(asked).toEqual({ key: "approval_choice", field: "approval_choice", message: "Send to **dana**?", choices: [{ value: "ALLOW_ONCE", label: "Allow once" }, { value: "DENY_ONCE", label: "Don't allow" }], requestState: "state" });
		expect(inputRequired(form({}))).toBe(true);
		expect(inputRequired({ resultType: "complete", content: [] })).toBe(false);
	});

	it("names a choice that has no label from its value, and reads oneOf as the spec's other way to title one", () => {
		expect((parseElicitation(form({ c: { type: "string", enum: ["ALLOW_TOOL_ALWAYS"] } })) as Elicitation).choices).toEqual([{ value: "ALLOW_TOOL_ALWAYS", label: "Allow tool always" }]);
		expect((parseElicitation(form({ c: { oneOf: [{ const: "ALLOW_ONCE", title: "Yes" }, { const: "DENY_ONCE" }] } })) as Elicitation).choices).toEqual([{ value: "ALLOW_ONCE", label: "Yes" }, { value: "DENY_ONCE", label: "Deny once" }]);
	});

	it("says why a question it cannot show is not shown, instead of guessing an answer", () => {
		const why = (result: unknown) => parseElicitation(result);
		expect(why(form({ a: { enum: ["X"] }, b: { enum: ["Y"] } }))).toMatch(/more than one field/);
		expect(why(form({ a: { type: "string" } }))).toMatch(/no choices/);
		expect(why(form({ a: { enum: ["X"] } }, { mode: "url" }))).toMatch(/not a form/);
		expect(why({ resultType: "input_required", inputRequests: {} })).toMatch(/no question/);
		expect(why({ resultType: "input_required", inputRequests: { a: {}, b: {} } })).toMatch(/several questions/);
	});
});

describe("answering it", () => {
	const asked: Elicitation = { key: "approval_choice", field: "pick", message: "?", choices: [{ value: "ALLOW_ONCE", label: "" }, { value: "ALLOW_TOOL_ALWAYS", label: "" }, { value: "DENY_ONCE", label: "" }] };
	const accept = (value: string) => ({ approval_choice: { action: "accept", content: { pick: value } } });

	it("sends the choice taken, and Allow once or Don't allow for a plain Approve or Deny", () => {
		expect(inputResponses(asked, { approved: true, choice: "ALLOW_TOOL_ALWAYS" })).toEqual(accept("ALLOW_TOOL_ALWAYS"));
		expect(inputResponses(asked, { approved: true })).toEqual(accept("ALLOW_ONCE"));
		expect(inputResponses(asked, { approved: false })).toEqual(accept("DENY_ONCE"));
		expect(inputResponses(asked, { approved: false, choice: "DENY_ONCE" })).toEqual(accept("DENY_ONCE"));
	});

	it("never turns a refusal into an allowance, and declines when the server offers no way to say no", () => {
		// A deny choice with a yes behind it, or a choice the server did not offer, is not an Allow.
		expect(inputResponses(asked, { approved: true, choice: "DENY_ONCE" })).toEqual(accept("DENY_ONCE"));
		expect(inputResponses(asked, { approved: false, choice: "ALLOW_TOOL_ALWAYS" })).toEqual(accept("DENY_ONCE"));
		expect(inputResponses(asked, { approved: true, choice: "ALLOW_EVERYTHING" })).toEqual(accept("ALLOW_ONCE"));
		expect(inputResponses({ ...asked, choices: [{ value: "ALLOW_ONCE", label: "" }] }, { approved: false })).toEqual({ approval_choice: { action: "decline" } });
	});
});

describe("what a refusal means", () => {
	const reported = (reason: string) => ({ isError: true, _meta: { "google.com/error": { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason }] } } });
	it("tells the agent not to look for another way when the person said no or an administrator did", () => {
		expect(refusalGuidance(reported("UserDeniedAction"))).toMatch(/declined.*another tool/);
		expect(refusalGuidance(reported("AdminPolicyBlock"))).toMatch(/administrator.*blocks/);
		expect(refusalGuidance(reported("Other"))).toBeUndefined();
		expect(refusalGuidance({ isError: true, content: [] })).toBeUndefined();
	});
});
