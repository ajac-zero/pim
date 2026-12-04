import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useId, useState } from "react";
import { toast } from "sonner";
import {
  ChatNew,
  ChevronDown,
  Folder,
  FolderInput,
  FolderPlus,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
} from "~/components/icons";
import { SectionToggle } from "~/components/sidebar-panels";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Input } from "~/components/ui/input";
import { attentionChats } from "~/lib/chat-list";
import { DROP_HIGHLIGHT, useDropTarget } from "~/lib/drag-drop";
import {
  type FolderNode,
  flattenFolders,
  folderTree,
  moveTargets,
  setFolderOpen,
  useCollapsedFolders,
} from "~/lib/folders";
import { pim, type Session } from "~/lib/pim-api";
import { projectsQuery } from "~/lib/queries";
import {
  sectionDragHandle,
  setSectionOpen,
  useSectionDrop,
  useSectionOpen,
} from "~/lib/sidebar-sections";
import { newChatSearch } from "~/lib/start-chat";
import { CHAT_DRAG_TYPE } from "~/lib/tabs";
import { cn } from "~/lib/utils";

/**
 * The sidebar's Folders: a tree of folders that hold chats and other folders.
 * The code and the API still call a folder a project.
 */

type Shared = {
  tree: FolderNode[];
  sessions: Session[];
  searching: boolean;
  renderChat: (session: Session) => ReactNode;
  onNavigate?: () => void;
};

/** The active chats directly in a folder; Done ones stay out of sight. */
const chatsIn = (node: FolderNode, sessions: Session[]) =>
  sessions.filter(
    (session) => session.projectId === node.folder.id && !session.done,
  );

export function ChatProjects({
  sessions,
  searching,
  awaitingApproval,
  renderChat,
  onNavigate,
}: {
  sessions: Session[];
  searching: boolean;
  awaitingApproval: ReadonlySet<string>;
  renderChat: (session: Session) => ReactNode;
  onNavigate?: () => void;
}) {
  const { data: projects, isError, refetch } = useQuery(projectsQuery());
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const create = useMutation({
    mutationFn: () => pim.createProject(name.trim()),
    onSuccess: async () => {
      setCreating(false);
      setName("");
      await queryClient.invalidateQueries({ queryKey: ["projects"] });
    },
    onError: (error) => toast.error(error.message),
  });
  const tree = folderTree(projects ?? []);
  const listId = useId();
  // Searching shows the folders' chats, so it opens the list as it does each folder.
  const expanded = useSectionOpen("folders", searching);
  const attention = attentionChats(
    sessions.filter((session) => session.projectId),
    awaitingApproval,
  );
  const drop = useSectionDrop("folders");
  return (
    <section
      aria-label="Folders"
      className={cn(
        "flex min-h-0 flex-1 flex-col",
        drop.over && DROP_HIGHLIGHT,
      )}
      {...drop.props}
    >
      <div
        className="flex shrink-0 items-center justify-between px-5 py-1"
        {...sectionDragHandle("folders")}
      >
        <SectionToggle
          section="folders"
          title="Folders"
          expanded={expanded}
          controls={listId}
          attention={
            attention.some((session) => awaitingApproval.has(session.id))
              ? "approval"
              : attention.length > 0
                ? "unread"
                : null
          }
        />
        <Button
          variant="ghost"
          size="icon"
          className="size-7 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
          title="New folder"
          aria-label="New folder"
          aria-pressed={creating}
          onClick={() => {
            // The name field is part of the list, so a hidden list opens for it.
            if (!creating) setSectionOpen("folders", true);
            setCreating(!creating);
          }}
        >
          <Plus className="size-4" />
        </Button>
      </div>
      {/* Folders scroll on their own, so scrolling Chats never moves them. */}
      <div
        id={listId}
        hidden={!expanded}
        className="min-h-0 flex-1 overflow-y-auto px-3 pb-2 scrollbar-thin"
      >
        {creating && (
          <NameForm
            label="Folder name"
            placeholder="My folder"
            name={name}
            setName={setName}
            submit="Create"
            pending={create.isPending}
            onSubmit={() => create.mutate()}
            onCancel={() => setCreating(false)}
          />
        )}
        {isError && (
          <Button variant="ghost" onClick={() => refetch()}>
            Couldn't load folders. Retry
          </Button>
        )}
        {projects?.length === 0 && !creating && (
          <p className="px-2 py-2 text-muted-foreground text-xs">
            Keep related chats together in a folder.
          </p>
        )}
        {tree.map((node) => (
          <FolderGroup
            key={node.folder.id}
            node={node}
            tree={tree}
            sessions={sessions}
            searching={searching}
            renderChat={renderChat}
            onNavigate={onNavigate}
          />
        ))}
      </div>
    </section>
  );
}

function NameForm({
  label,
  placeholder,
  name,
  setName,
  submit,
  pending,
  onSubmit,
  onCancel,
}: {
  label: string;
  placeholder?: string;
  name: string;
  setName: (name: string) => void;
  submit: string;
  pending: boolean;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  return (
    <form
      className="flex gap-1 py-2"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <Input
        aria-label={label}
        placeholder={placeholder}
        maxLength={100}
        value={name}
        onChange={(event) => setName(event.target.value)}
        autoFocus
        onKeyDown={(event) => {
          if (event.key === "Escape") onCancel();
        }}
      />
      <Button type="submit" size="sm" disabled={!name.trim() || pending}>
        {submit}
      </Button>
      <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
        Cancel
      </Button>
    </form>
  );
}

function FolderGroup({
  node,
  tree,
  sessions,
  searching,
  renderChat,
  onNavigate,
}: Shared & { node: FolderNode }) {
  const { folder } = node;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const collapsed = useCollapsedFolders();
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(folder.name);
  const [adding, setAdding] = useState(false);
  const [subfolder, setSubfolder] = useState("");
  const [deleting, setDeleting] = useState(false);
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ["projects"] });
    await queryClient.invalidateQueries({ queryKey: ["sessions"] });
  };
  const change = useMutation({
    mutationFn: (action: "rename" | "delete") =>
      action === "delete"
        ? pim.deleteProject(folder.id)
        : pim.renameProject(folder.id, name.trim()),
    onSuccess: async () => {
      setRenaming(false);
      setDeleting(false);
      await refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  const addSubfolder = useMutation({
    mutationFn: () => pim.createProject(subfolder.trim(), folder.id),
    onSuccess: async () => {
      setAdding(false);
      setSubfolder("");
      setFolderOpen(folder.id, true);
      await refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  const move = useMutation({
    mutationFn: (parentId: string | null) =>
      pim.moveProject(folder.id, parentId),
    onSuccess: async (_, parentId) => {
      if (parentId) setFolderOpen(parentId, true);
      await refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  // A chat dropped on the folder moves into it, and the folder opens to show it.
  const moveChat = useMutation({
    mutationFn: (sessionId: string) => pim.moveSession(sessionId, folder.id),
    onSuccess: async () => {
      setFolderOpen(folder.id, true);
      await queryClient.invalidateQueries({ queryKey: ["sessions"] });
    },
    onError: (error) => toast.error(error.message),
  });
  const drop = useDropTarget(
    (type) => type === CHAT_DRAG_TYPE,
    (_, sessionId) => {
      const filed = sessions.find((session) => session.id === sessionId);
      if (filed?.projectId !== folder.id) moveChat.mutate(sessionId);
    },
  );
  const own = chatsIn(node, sessions);
  const count = flattenFolders([node]).reduce(
    (total, n) => total + chatsIn(n, sessions).length,
    0,
  );
  const targets = moveTargets(tree, node);
  const expanded = !collapsed.has(folder.id) || searching;
  const parent = flattenFolders(tree).find(
    (n) => n.folder.id === folder.parentId,
  );
  return (
    <section
      aria-label={folder.name}
      className={cn(
        node.depth === 0 ? "mb-2" : "mt-px",
        drop.over && DROP_HIGHLIGHT,
      )}
      {...drop.props}
    >
      <div
        className="flex items-center"
        style={{ paddingLeft: `${node.depth * 0.75}rem` }}
      >
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-2 py-2 text-sm hover:bg-sidebar-accent"
          aria-expanded={expanded}
          onClick={() => setFolderOpen(folder.id, !expanded)}
        >
          <ChevronDown
            className={
              expanded ? "size-3.5 shrink-0" : "size-3.5 shrink-0 -rotate-90"
            }
          />
          <Folder className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{folder.name}</span>
          <span className="text-muted-foreground text-xs">{count}</span>
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label={`Options for ${folder.name}`}
            >
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem
              onClick={() => {
                navigate({
                  to: ".",
                  search: (prev) => ({
                    ...newChatSearch()(prev),
                    project: folder.id,
                  }),
                });
                onNavigate?.();
              }}
            >
              <ChatNew className="size-4" />
              New chat in folder
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => setAdding(true)}>
              <FolderPlus className="size-4" />
              New subfolder
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => {
                setName(folder.name);
                setRenaming(true);
              }}
            >
              <Pencil className="size-4" />
              Rename folder
            </DropdownMenuItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <FolderInput className="size-4" />
                Move to…
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-72 overflow-y-auto">
                {folder.parentId && (
                  <DropdownMenuItem
                    disabled={move.isPending}
                    onClick={() => move.mutate(null)}
                  >
                    Top level
                  </DropdownMenuItem>
                )}
                {targets.map((target) => (
                  <DropdownMenuItem
                    key={target.folder.id}
                    disabled={
                      move.isPending || target.folder.id === folder.parentId
                    }
                    style={{ paddingLeft: `${0.5 + target.depth * 0.75}rem` }}
                    onClick={() => move.mutate(target.folder.id)}
                  >
                    {target.folder.name}
                    {target.folder.id === folder.parentId ? " ✓" : ""}
                  </DropdownMenuItem>
                ))}
                {targets.length === 0 && !folder.parentId && (
                  <DropdownMenuItem disabled>
                    No other folder to move into
                  </DropdownMenuItem>
                )}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuItem onClick={() => setDeleting(true)}>
              <Trash2 className="size-4" />
              Delete folder
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {renaming && (
        <NameForm
          label="Folder name"
          name={name}
          setName={setName}
          submit="Save"
          pending={change.isPending}
          onSubmit={() => change.mutate("rename")}
          onCancel={() => setRenaming(false)}
        />
      )}
      {adding && (
        <NameForm
          label="Subfolder name"
          placeholder="New subfolder"
          name={subfolder}
          setName={setSubfolder}
          submit="Create"
          pending={addSubfolder.isPending}
          onSubmit={() => addSubfolder.mutate()}
          onCancel={() => setAdding(false)}
        />
      )}
      {deleting && (
        <div className="rounded-lg border p-2 text-sm" role="alert">
          <p>
            Delete “{folder.name}”?{" "}
            {parent
              ? `Its chats and folders move up to “${parent.folder.name}”.`
              : "Its chats return to the Chats list and its folders move to the top level."}{" "}
            Done chats stay Done. No chats or history will be deleted.
          </p>
          <div className="mt-2 flex gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={change.isPending}
              onClick={() => change.mutate("delete")}
            >
              Delete folder
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setDeleting(false)}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
      {expanded && (
        <>
          {node.children.map((child) => (
            <FolderGroup
              key={child.folder.id}
              node={child}
              tree={tree}
              sessions={sessions}
              searching={searching}
              renderChat={renderChat}
              onNavigate={onNavigate}
            />
          ))}
          {own.length ? (
            <ul
              className="space-y-px"
              style={{ paddingLeft: `${node.depth * 0.75}rem` }}
            >
              {own.map(renderChat)}
            </ul>
          ) : (
            node.children.length === 0 && (
              <p
                className="py-2 pr-2 text-muted-foreground text-xs"
                style={{ paddingLeft: `${0.5 + node.depth * 0.75}rem` }}
              >
                {searching
                  ? "No chats match"
                  : "No chats yet. Move a chat here from its options menu."}
              </p>
            )
          )}
        </>
      )}
    </section>
  );
}
