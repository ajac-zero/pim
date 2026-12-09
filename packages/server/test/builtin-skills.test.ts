// The skills that come with Pim: what a computer is given to write into /workspace/skills, and how the prompt tells an agent of the skills there.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BUILTIN_SKILLS, shippedSkills } from "../src/builtin-skills.ts";
import { ASSISTANT_INSTRUCTIONS, skillsSection } from "../src/agent-prompts.ts";

describe("the built-in skills a computer is given", () => {
	it("are each a SKILL.md with frontmatter naming it, and the SHA-256 of that text", () => {
		const shipped = shippedSkills();
		expect(shipped.map((skill) => skill.name)).toEqual(["computer-apps", "shared-documents"]);
		for (const skill of shipped) {
			const source = BUILTIN_SKILLS.find((candidate) => candidate.name === skill.name)!;
			expect(skill.sha256).toBe(createHash("sha256").update(skill.content).digest("hex"));
			// The description is a quoted scalar, so it reads back as it was written even with colons or quotes in it.
			const frontmatter = /^---\nname: (.+)\ndescription: (".*")\n---\n\n([\s\S]*)$/.exec(skill.content)!;
			expect(frontmatter[1]).toBe(skill.name);
			expect(JSON.parse(frontmatter[2]!)).toBe(source.description);
			expect(frontmatter[3]).toBe(`${source.instructions}\n`);
		}
		expect(shipped[1]!.content).toContain("pim files write");
		expect(shipped[1]!.content).toContain("/workspace/skills/computer-apps/SKILL.md");
	});

	it("are the ones the instructions send every agent to, by the file they are read from", () => {
		for (const { name } of BUILTIN_SKILLS) expect(ASSISTANT_INSTRUCTIONS).toContain(`/workspace/skills/${name}/SKILL.md`);
		expect(ASSISTANT_INSTRUCTIONS).toContain("file_read");
	});
});

describe("the skills in the prompt", () => {
	const index = [
		{ name: "computer-apps", description: "Build apps", path: "/workspace/skills/computer-apps/SKILL.md" },
		{ name: "tea", description: "", path: "/workspace/skills/tea/SKILL.md" },
		{ name: "weekly-report", description: "Write the report", path: "/workspace/skills/weekly-report/SKILL.md" },
	];

	it("lists each skill with the file to read, all of them when the agent names none", () => {
		const expected = "Skills in /workspace/skills (read SKILL.md via codemode tools.file_read when relevant):\n- computer-apps (/workspace/skills/computer-apps/SKILL.md): Build apps\n- tea (/workspace/skills/tea/SKILL.md)\n- weekly-report (/workspace/skills/weekly-report/SKILL.md): Write the report";
		expect(skillsSection(index)).toBe(expected);
		expect(skillsSection(index, [])).toBe(expected);
		expect(skillsSection(index, undefined)).toBe(expected);
		expect(skillsSection(index, "tea")).toBe(expected);
	});

	it("narrows to the skills an agent names, and says nothing when none is left", () => {
		expect(skillsSection(index, ["weekly-report", "not-written-yet"])).toBe("Skills in /workspace/skills (read SKILL.md via codemode tools.file_read when relevant):\n- weekly-report (/workspace/skills/weekly-report/SKILL.md): Write the report");
		expect(skillsSection(index, ["not-written-yet"])).toBeUndefined();
		expect(skillsSection([])).toBeUndefined();
	});
});
