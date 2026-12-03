import { expect, it } from "vitest";
import {
  type FolderNode,
  flattenFolders,
  folderTree,
  MAX_FOLDER_DEPTH,
  moveTargets,
  type Project,
} from "~/lib/folders";

const folder = (id: string, parentId: string | null = null): Project => ({
  id,
  name: id,
  parentId,
});
const at = (tree: FolderNode[], id: string) => {
  const found = flattenFolders(tree).find((n) => n.folder.id === id);
  if (!found) throw new Error(`No folder ${id}`);
  return found;
};
const ids = (nodes: { folder: Project; depth: number }[]) =>
  nodes.map((n) => `${n.depth}:${n.folder.id}`);

it("builds the tree in the order given and keeps a folder whose parent is missing at the top", () => {
  const tree = folderTree([
    folder("a"),
    folder("a1", "a"),
    folder("b"),
    folder("a1x", "a1"),
    folder("lost", "gone"),
  ]);
  expect(ids(flattenFolders(tree))).toEqual([
    "0:a",
    "1:a1",
    "2:a1x",
    "0:b",
    "0:lost",
  ]);
});

it("offers every folder but the moved one, what is in it, and places that would nest its subtree too deep", () => {
  const tree = folderTree([
    folder("a"),
    folder("a1", "a"),
    folder("a2", "a1"),
    folder("b"),
  ]);
  expect(ids(moveTargets(tree, at(tree, "a")))).toEqual(["0:b"]);
  expect(ids(moveTargets(tree, at(tree, "b")))).toEqual([
    "0:a",
    "1:a1",
    "2:a2",
  ]);

  const chain = Array.from({ length: MAX_FOLDER_DEPTH }, (_, i) =>
    folder(`c${i}`, i ? `c${i - 1}` : null),
  );
  const deep = folderTree([...chain, folder("x"), folder("x1", "x")]);
  const x = at(deep, "x");
  const x1 = at(deep, "x1");
  // A folder alone fits under the seventh level, but one with a folder inside it does not.
  expect(moveTargets(deep, x1).map((n) => n.folder.id)).toContain(
    `c${MAX_FOLDER_DEPTH - 2}`,
  );
  expect(moveTargets(deep, x1).map((n) => n.folder.id)).not.toContain(
    `c${MAX_FOLDER_DEPTH - 1}`,
  );
  expect(moveTargets(deep, x).map((n) => n.folder.id)).not.toContain(
    `c${MAX_FOLDER_DEPTH - 2}`,
  );
});
