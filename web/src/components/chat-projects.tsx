import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useState } from "react";
import { toast } from "sonner";
import {
  ChevronDown,
  Folder,
  MoreHorizontal,
  Pencil,
  Plus,
  SquarePen,
  Trash2,
} from "~/components/icons";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Input } from "~/components/ui/input";
import { pim, type Session } from "~/lib/pim-api";
import { projectsQuery } from "~/lib/queries";
import { newChatSearch } from "~/lib/start-chat";

export function ChatProjects({
  sessions,
  searching,
  renderChat,
  onNavigate,
}: {
  sessions: Session[];
  searching: boolean;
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
  return (
    <section
      aria-label="Projects"
      className="flex max-h-[40%] shrink-0 flex-col border-sidebar-border border-b pb-2"
    >
      <div className="flex shrink-0 items-center justify-between px-5 py-1">
        <h2 className="font-medium text-muted-foreground text-xs">Projects</h2>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
          title="New project"
          aria-label="New project"
          aria-pressed={creating}
          onClick={() => setCreating(!creating)}
        >
          <Plus className="size-4" />
        </Button>
      </div>
      {/* Projects scroll on their own, so scrolling Chats never moves them. */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 scrollbar-thin">
        {creating && (
          <form
            className="flex gap-1 py-2"
            onSubmit={(event) => {
              event.preventDefault();
              create.mutate();
            }}
          >
            <Input
              aria-label="Project name"
              placeholder="My project"
              maxLength={100}
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoFocus
              onKeyDown={(event) => {
                if (event.key === "Escape") setCreating(false);
              }}
            />
            <Button
              type="submit"
              size="sm"
              disabled={!name.trim() || create.isPending}
            >
              Create
            </Button>
          </form>
        )}
        {isError && (
          <Button variant="ghost" onClick={() => refetch()}>
            Couldn't load projects. Retry
          </Button>
        )}
        {projects?.length === 0 && !creating && (
          <p className="px-2 py-2 text-muted-foreground text-xs">
            Keep related chats together in a project.
          </p>
        )}
        {projects?.map((project) => (
          <ProjectGroup
            key={project.id}
            project={project}
            sessions={sessions.filter(
              (session) =>
                session.projectId === project.id && !session.archived,
            )}
            searching={searching}
            renderChat={renderChat}
            onNavigate={onNavigate}
          />
        ))}
      </div>
    </section>
  );
}

function ProjectGroup({
  project,
  sessions,
  searching,
  renderChat,
  onNavigate,
}: {
  project: { id: string; name: string };
  sessions: Session[];
  searching: boolean;
  renderChat: (session: Session) => ReactNode;
  onNavigate?: () => void;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(true);
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(project.name);
  const [deleting, setDeleting] = useState(false);
  const change = useMutation({
    mutationFn: (action: "rename" | "delete") =>
      action === "delete"
        ? pim.deleteProject(project.id)
        : pim.renameProject(project.id, name.trim()),
    onSuccess: async () => {
      setRenaming(false);
      setDeleting(false);
      await queryClient.invalidateQueries({ queryKey: ["projects"] });
      await queryClient.invalidateQueries({ queryKey: ["sessions"] });
    },
    onError: (error) => toast.error(error.message),
  });
  const expanded = open || searching;
  return (
    <section aria-label={project.name} className="mb-2">
      <div className="flex items-center">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-2 py-2 text-sm hover:bg-sidebar-accent"
          aria-expanded={expanded}
          onClick={() => setOpen(!expanded)}
        >
          <ChevronDown
            className={
              expanded ? "size-3.5 shrink-0" : "size-3.5 shrink-0 -rotate-90"
            }
          />
          <Folder className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{project.name}</span>
          <span className="text-muted-foreground text-xs">
            {sessions.length}
          </span>
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label={`Options for ${project.name}`}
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
                    project: project.id,
                  }),
                });
                onNavigate?.();
              }}
            >
              <SquarePen className="size-4" />
              New chat in project
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => {
                setName(project.name);
                setRenaming(true);
              }}
            >
              <Pencil className="size-4" />
              Rename project
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => setDeleting(true)}>
              <Trash2 className="size-4" />
              Delete project
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {renaming && (
        <form
          className="flex gap-1 py-2"
          onSubmit={(event) => {
            event.preventDefault();
            change.mutate("rename");
          }}
        >
          <Input
            aria-label="Project name"
            value={name}
            maxLength={100}
            onChange={(event) => setName(event.target.value)}
            autoFocus
          />
          <Button
            type="submit"
            size="sm"
            disabled={!name.trim() || change.isPending}
          >
            Save
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setRenaming(false)}>
            Cancel
          </Button>
        </form>
      )}
      {deleting && (
        <div className="rounded-lg border p-2 text-sm" role="alert">
          <p>
            Delete “{project.name}”? Chats will return to the Chats list.
            Archived chats stay archived. No chats or history will be deleted.
          </p>
          <div className="mt-2 flex gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={change.isPending}
              onClick={() => change.mutate("delete")}
            >
              Delete project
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
      {expanded &&
        (sessions.length ? (
          <ul className="space-y-px">{sessions.map(renderChat)}</ul>
        ) : (
          <p className="px-2 py-2 text-muted-foreground text-xs">
            {searching
              ? "No chats match"
              : "No chats yet. Move a chat here from its options menu."}
          </p>
        ))}
    </section>
  );
}
