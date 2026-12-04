// The skills of /workspace/skills on a real folder: the index that is kept by watching it, and the built-in skills a Pim ships being kept in place without losing anyone's edits.
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchShippedSkills, handle, type Machine, type ShippedSkill, Skills, skillFrontmatter } from "../pim-computer";

let root: string;
let skills: Skills;
let shipped: ShippedSkill[];
let offline = false;

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const ship = (name: string, body: string): ShippedSkill => {
	const content = `---\nname: ${name}\ndescription: "Ships ${name}"\n---\n\n${body}\n`;
	return { name, description: `Ships ${name}`, content, sha256: sha(content) };
};
const dir = (...parts: string[]) => path.join(root, "skills", ...parts);
const skill = async (folder: string, text: string) => {
	await fs.mkdir(dir(folder), { recursive: true });
	await fs.writeFile(dir(folder, "SKILL.md"), text);
};
const tracker = async () => JSON.parse(await fs.readFile(dir(".pim-builtins.json"), "utf8")) as Record<string, { sha256: string }>;
const names = async () => (await skills.list()).map((entry) => entry.name);
/** Waits for the watcher to have said something: the index is read again on the next call after it does. */
const until = async <T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> => {
	let value = await read();
	for (let i = 0; i < 300 && !done(value); i++) {
		await new Promise((resolve) => setTimeout(resolve, 50));
		value = await read();
	}
	return value;
};

beforeEach(async () => {
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pim-skills-")));
	shipped = [ship("computer-apps", "v1 apps"), ship("shared-documents", "v1 documents")];
	offline = false;
	skills = new Skills(root, async () => {
		if (offline) throw new Error("Pim is offline");
		return shipped;
	});
});
afterEach(async () => {
	skills.close();
	await fs.rm(root, { recursive: true, force: true });
});

it("reads the name and description of a SKILL.md's frontmatter as YAML writes them", () => {
	expect(skillFrontmatter("---\nname: tea\ndescription: How to brew tea\n---\nBody")).toEqual({ name: "tea", description: "How to brew tea" });
	expect(skillFrontmatter('---\r\nname: "tea"\r\ndescription: "Brew: hot, \\"strong\\""\r\n---\r\n')).toEqual({ name: "tea", description: 'Brew: hot, "strong"' });
	expect(skillFrontmatter("---\nname: 'it''s'\ndescription: plain # a comment\n---\n")).toEqual({ name: "it's", description: "plain" });
	// Folded and literal blocks, and a plain value that goes on over lines, become one line.
	expect(skillFrontmatter("---\nname: a\ndescription: >-\n  First line\n  second line\n\nmetadata: x\n---\n")).toEqual({ name: "a", description: "First line second line" });
	expect(skillFrontmatter("---\ndescription: |\n  one\n  two\n---\n")).toEqual({ description: "one two" });
	expect(skillFrontmatter("---\ndescription: goes on\n  over lines\nlicense: MIT\n---\n")).toEqual({ description: "goes on over lines" });
	// Nothing to read without frontmatter, or when the first line is not its start.
	expect(skillFrontmatter("# Title\nname: x\n")).toEqual({});
	expect(skillFrontmatter("text\n---\nname: x\n---\n")).toEqual({});
});

it("indexes /workspace/skills by name, with the folder's name for a skill that has none, and skips what is hidden or has no SKILL.md", async () => {
	expect(await skills.list()).toEqual([]);
	await skill("zeta", "---\nname: zeta\ndescription: Last\n---\n");
	await skill("alpha-folder", "---\ndescription: Named by its folder\n---\n# Alpha");
	await skill("beta", `---\nname: beta\ndescription: ${"x".repeat(2000)}\n---\n`);
	await skill(".hidden", "---\nname: hidden\n---\n");
	await fs.mkdir(dir("empty"));
	await fs.writeFile(dir("loose.md"), "---\nname: loose\n---\n");
	await fs.mkdir(dir("notes"));
	await fs.mkdir(dir("notes", "SKILL.md"));
	skills.invalidate();
	const listed = await skills.list();
	expect(listed.map((entry) => entry.name)).toEqual(["alpha-folder", "beta", "zeta"]);
	expect(listed[0]).toEqual({ name: "alpha-folder", description: "Named by its folder", path: "/workspace/skills/alpha-folder/SKILL.md" });
	expect(listed[1]!.description).toHaveLength(1024);
});

it("keeps the index fresh from what the watchers see: a skill added, edited and removed, and the skills folder deleted and made again", async () => {
	// No skills folder yet: the workspace itself is watched for it.
	await skills.start();
	expect(await skills.list()).toEqual([]);
	await skill("tea", "---\nname: tea\ndescription: Brew tea\n---\n");
	expect(await until(() => skills.list(), (list) => list.length === 1)).toEqual([{ name: "tea", description: "Brew tea", path: "/workspace/skills/tea/SKILL.md" }]);
	// An edit of the file inside a skill's folder, which only that folder's watcher hears.
	await fs.writeFile(dir("tea", "SKILL.md"), "---\nname: tea\ndescription: Brew tea well\n---\n");
	expect((await until(() => skills.list(), (list) => list[0]?.description === "Brew tea well"))[0]!.description).toBe("Brew tea well");
	// A skill that is made later, in the folder that exists now, and one that goes.
	await skill("coffee", "---\nname: coffee\ndescription: Brew coffee\n---\n");
	expect(await until(names, (list) => list.length === 2)).toEqual(["coffee", "tea"]);
	await fs.rm(dir("tea"), { recursive: true });
	expect(await until(names, (list) => list.length === 1)).toEqual(["coffee"]);
	// The whole folder deleted, then made again with another skill in it.
	await fs.rm(dir(), { recursive: true });
	expect(await until(names, (list) => list.length === 0)).toEqual([]);
	await skill("juice", "---\nname: juice\ndescription: Press juice\n---\n");
	expect(await until(names, (list) => list.length === 1)).toEqual(["juice"]);
	await fs.writeFile(dir("juice", "SKILL.md"), "---\nname: juice\ndescription: Press it\n---\n");
	expect((await until(() => skills.list(), (list) => list[0]?.description === "Press it"))[0]!.description).toBe("Press it");
});

it("writes the built-in skills that are missing and records what it wrote", async () => {
	expect(await skills.sync()).toEqual({ added: ["computer-apps", "shared-documents"], updated: [], kept: [] });
	expect(await fs.readFile(dir("computer-apps", "SKILL.md"), "utf8")).toBe(shipped[0]!.content);
	expect(await tracker()).toEqual({ "computer-apps": { sha256: shipped[0]!.sha256 }, "shared-documents": { sha256: shipped[1]!.sha256 } });
	expect(await names()).toEqual(["computer-apps", "shared-documents"]);
	// Nothing is left beside them, and a second sync changes nothing.
	expect((await fs.readdir(dir("computer-apps"))).sort()).toEqual(["SKILL.md"]);
	expect(await skills.sync()).toEqual({ added: [], updated: [], kept: [] });
	// One that was deleted comes back.
	await fs.rm(dir("shared-documents"), { recursive: true });
	expect(await skills.sync()).toEqual({ added: ["shared-documents"], updated: [], kept: [] });
});

it("updates a built-in skill only while its file is the one that was written, and leaves an edited one as it is", async () => {
	await skills.sync();
	// A newer release: the untouched file follows it, and the record with it.
	shipped = [ship("computer-apps", "v2 apps"), ship("shared-documents", "v2 documents")];
	await fs.writeFile(dir("shared-documents", "SKILL.md"), `${ship("shared-documents", "v1 documents").content}\nMy own rules.\n`);
	const edited = await fs.readFile(dir("shared-documents", "SKILL.md"), "utf8");
	expect(await skills.sync()).toEqual({ added: [], updated: ["computer-apps"], kept: ["shared-documents"] });
	expect(await fs.readFile(dir("computer-apps", "SKILL.md"), "utf8")).toBe(shipped[0]!.content);
	expect(await fs.readFile(dir("shared-documents", "SKILL.md"), "utf8")).toBe(edited);
	expect(await tracker()).toEqual({ "computer-apps": { sha256: shipped[0]!.sha256 }, "shared-documents": { sha256: ship("shared-documents", "v1 documents").sha256 } });
	// A skill that was there before Pim shipped its own, with no record, is the person's.
	await fs.rm(dir(".pim-builtins.json"));
	await fs.writeFile(dir("computer-apps", "SKILL.md"), "---\nname: computer-apps\ndescription: Mine\n---\n");
	expect(await skills.sync()).toMatchObject({ added: [], updated: [], kept: ["computer-apps", "shared-documents"] });
	expect(await fs.readFile(dir("computer-apps", "SKILL.md"), "utf8")).toContain("Mine");
});

it("says how each skill stands against the built-in ones, and which built-in ones are not there", async () => {
	await skills.sync();
	await skill("mine", "---\nname: mine\ndescription: Custom\n---\n");
	const standing = async () => Object.fromEntries((await skills.status()).map((entry) => [entry.name, entry.builtin]));
	expect(await standing()).toEqual({ "computer-apps": "current", "shared-documents": "current", mine: "custom" });
	shipped = [ship("computer-apps", "v2 apps"), ship("shared-documents", "v1 documents"), ship("brand-new", "new")];
	await fs.appendFile(dir("shared-documents", "SKILL.md"), "edited\n");
	expect(await standing()).toEqual({ "brand-new": "missing", "computer-apps": "outdated", "shared-documents": "modified", mine: "custom" });
	expect((await skills.status()).find((entry) => entry.name === "brand-new")).toEqual({ name: "brand-new", description: "Ships brand-new", path: "/workspace/skills/brand-new/SKILL.md", builtin: "missing" });
	// Where Pim can't be asked what it ships, what was written earlier stands for it.
	offline = true;
	expect(await standing()).toEqual({ "computer-apps": "current", "shared-documents": "modified", mine: "custom" });
	await expect(skills.sync()).rejects.toThrow("offline");
});

it("resets a built-in skill to what Pim ships over an edited one, and refuses any other name", async () => {
	await skills.sync();
	await fs.writeFile(dir("computer-apps", "SKILL.md"), "ruined");
	await fs.writeFile(dir("computer-apps", "helper.sh"), "echo kept");
	await expect(skills.reset("computer-apps")).resolves.toEqual({ name: "computer-apps", description: "Ships computer-apps", path: "/workspace/skills/computer-apps/SKILL.md", builtin: "current" });
	expect(await fs.readFile(dir("computer-apps", "SKILL.md"), "utf8")).toBe(shipped[0]!.content);
	expect(await fs.readFile(dir("computer-apps", "helper.sh"), "utf8")).toBe("echo kept");
	expect((await tracker())["computer-apps"]).toEqual({ sha256: shipped[0]!.sha256 });
	// The same goes for one that was deleted, and the record then lets it follow the next release again.
	await fs.rm(dir("computer-apps"), { recursive: true });
	await skills.reset("computer-apps");
	shipped = [ship("computer-apps", "v2 apps"), shipped[1]!];
	expect((await skills.sync()).updated).toEqual(["computer-apps"]);
	await expect(skills.reset("mine")).rejects.toMatchObject({ code: "EINVAL", message: "mine is not a built-in skill" });
	await expect(skills.reset("../escape")).rejects.toMatchObject({ code: "EINVAL" });
	// A name from Pim that would leave the folder is not written.
	shipped = [{ ...ship("x", "x"), name: "../escape" }];
	await expect(skills.sync()).resolves.toEqual({ added: [], updated: [], kept: [] });
	await expect(fs.stat(path.join(root, "escape"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("answers the space's skills calls, and says a computer without skills doesn't know them", async () => {
	const machine: Machine = { root, skills, exec: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false }) };
	expect(await handle(machine, "skills_sync", {})).toEqual({ added: ["computer-apps", "shared-documents"], updated: [], kept: [] });
	expect(await handle(machine, "skills_list", {})).toEqual({
		skills: [
			{ name: "computer-apps", description: "Ships computer-apps", path: "/workspace/skills/computer-apps/SKILL.md" },
			{ name: "shared-documents", description: "Ships shared-documents", path: "/workspace/skills/shared-documents/SKILL.md" },
		],
	});
	expect(((await handle(machine, "skills_status", {})) as { skills: { builtin: string }[] }).skills.map((entry) => entry.builtin)).toEqual(["current", "current"]);
	// A skill an agent writes with the file tools is in the index at once, without waiting for the watcher.
	await handle(machine, "mkdir", { path: "/workspace/skills/poems" });
	await handle(machine, "write", { path: "/workspace/skills/poems/SKILL.md", data: Buffer.from("---\nname: poems\ndescription: Verse\n---\n").toString("base64") });
	expect(((await handle(machine, "skills_list", {})) as { skills: { name: string }[] }).skills.map((entry) => entry.name)).toEqual(["computer-apps", "poems", "shared-documents"]);
	await handle(machine, "skills_reset", { name: "computer-apps" });
	await expect(handle(machine, "skills_reset", { name: "poems" })).rejects.toMatchObject({ code: "EINVAL" });
	await expect(handle({ ...machine, skills: undefined }, "skills_list", {})).rejects.toMatchObject({ code: "ENOSYS" });
});

it("fetches the built-in skills from the Pim's public route and checks each against its own text", async () => {
	const body = { skills: [{ name: "computer-apps", description: "d", content: "# apps\n", sha256: "ignored" }, { name: 3 }, { name: "no-content" }] };
	const serve = vi.fn(async () => Response.json(body)) as unknown as typeof fetch;
	expect(await fetchShippedSkills("https://pim.example/", serve)).toEqual([{ name: "computer-apps", description: "d", content: "# apps\n", sha256: sha("# apps\n") }]);
	expect(serve).toHaveBeenCalledWith("https://pim.example/api/skills/builtins", expect.anything());
	await expect(fetchShippedSkills("https://pim.example", (async () => new Response("no", { status: 503 })) as unknown as typeof fetch)).rejects.toThrow("503");
	await expect(fetchShippedSkills("https://pim.example", (async () => Response.json({ nothing: true })) as unknown as typeof fetch)).rejects.toThrow("not a list");
});
