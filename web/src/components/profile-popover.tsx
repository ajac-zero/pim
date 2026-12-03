import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Popover } from "radix-ui";
import { type FormEvent, type ReactNode, useState } from "react";
import { toast } from "sonner";
import { useI18n } from "~/components/i18n";
import {
  ArrowUpRight,
  Compass,
  Contact,
  LogOut,
  Pencil,
  Settings,
  Users,
} from "~/components/icons";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { auth } from "~/lib/auth";
import type { Account, Profile } from "~/lib/pim-api";
import { pim } from "~/lib/pim-api";
import { cn } from "~/lib/utils";

/** What opens the profile popover; it goes inside `ProfilePopover`. */
export const ProfilePopoverTrigger = Popover.Trigger;

/**
 * Your profile, from the rail or the mobile navigation's More sheet: how
 * others on this Pim see you, editable in place, with a link to your page.
 */
export function ProfilePopover({
  account,
  profile,
  side = "right",
  onNavigate,
  children,
}: {
  account: Account;
  profile?: Profile;
  /** Which side of its trigger it opens on. */
  side?: "right" | "top";
  onNavigate?: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      {children}
      <Popover.Portal>
        <Popover.Content
          side={side}
          align="end"
          sideOffset={12}
          collisionPadding={8}
          // Focus the popover, not the name field, so opening it to look selects nothing.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement).focus();
          }}
          className="z-50 w-80 rounded-2xl outline-none border bg-popover p-4 text-popover-foreground shadow-[0_8px_30px_-6px_rgb(0_0_0/0.18)] data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95"
        >
          <ProfileHeader
            account={account}
            profile={profile}
            onNavigate={() => {
              setOpen(false);
              onNavigate?.();
            }}
          />
          {profile && (
            <ProfileForm
              account={account}
              profile={profile}
              onSaved={() => setOpen(false)}
            />
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function ProfileHeader({
  account,
  profile,
  onNavigate,
}: {
  account: Account;
  profile?: Profile;
  onNavigate: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="mb-4 flex items-center gap-3">
      <span
        className="flex size-10 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground uppercase"
        aria-hidden="true"
      >
        {(profile?.displayName ?? account.username).slice(0, 1)}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">
          {profile?.displayName ?? `@${account.username}`}
        </p>
        <p className="truncate text-muted-foreground text-[13px]">
          @{account.username}
        </p>
      </div>
      <Link
        to="/people/$username"
        params={{ username: account.username }}
        onClick={onNavigate}
        className="flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-[13px] text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        {t("yourPage")}
        <ArrowUpRight className="size-3.5" />
      </Link>
    </div>
  );
}

const MENU_ITEM_CLASS =
  "flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-[15px] transition-colors hover:bg-muted focus-visible:bg-muted focus-visible:outline-none";

/** A menu row that opens one of the dialogs over the page. */
function DialogItem({
  dialog,
  icon,
  label,
  count = 0,
  onSelect,
}: {
  dialog: "agents" | "settings" | "discover" | "sharing";
  icon: ReactNode;
  label: string;
  count?: number;
  onSelect: () => void;
}) {
  return (
    <Link
      to="."
      search={(prev) => ({ ...prev, dialog, tab: undefined, agent: undefined })}
      onClick={onSelect}
      className={MENU_ITEM_CLASS}
    >
      {icon}
      {label}
      {count > 0 && (
        <span className="ml-auto text-[13px] text-muted-foreground">
          {count}
        </span>
      )}
    </Link>
  );
}

/**
 * Your account, from the sidebar's footer: your initial, which opens a menu
 * above it with Agents and Settings (and Discover and Sharing, among others on
 * this Pim), editing your profile in place, and signing out. A dot on the
 * initial marks requests waiting in Sharing. Escape or a click outside closes it.
 */
export function ProfileMenu({
  account,
  profile,
  withOthers,
  guestRequests,
}: {
  account: Account;
  profile?: Profile;
  /** Whether there are others on this Pim, to share with and discover. */
  withOthers: boolean;
  /** Requests from people in your circles, waiting in Sharing. */
  guestRequests: number;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const signOut = useMutation({
    mutationFn: auth.signOut,
    onSuccess: () => queryClient.invalidateQueries(),
    onError: (error) => toast.error(error.message),
  });
  const name = profile?.displayName ?? `@${account.username}`;
  const close = () => setOpen(false);
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setEditing(false);
      }}
    >
      <Popover.Trigger
        className="relative flex size-9 shrink-0 items-center justify-center rounded-xl transition-colors hover:bg-sidebar-accent aria-expanded:bg-sidebar-accent"
        aria-label={
          guestRequests > 0
            ? `${t("profile")} (${guestRequests})`
            : t("profile")
        }
        title={name}
      >
        <span className="flex size-7 items-center justify-center rounded-full bg-background font-medium text-foreground text-xs uppercase">
          {name.replace(/^@/, "").slice(0, 1)}
        </span>
        {guestRequests > 0 && (
          <span className="absolute top-1 right-1 size-2 rounded-full bg-primary" />
        )}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={8}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement).focus();
          }}
          className="z-50 w-72 rounded-2xl border bg-popover p-3 text-popover-foreground shadow-[0_8px_30px_-6px_rgb(0_0_0/0.18)] outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95"
        >
          <ProfileHeader
            account={account}
            profile={profile}
            onNavigate={close}
          />
          {editing && profile ? (
            <ProfileForm account={account} profile={profile} onSaved={close} />
          ) : (
            <nav aria-label={t("profile")} className="space-y-px">
              <DialogItem
                dialog="agents"
                icon={<Contact className="size-4 text-muted-foreground" />}
                label={t("agents")}
                onSelect={close}
              />
              {withOthers && (
                <DialogItem
                  dialog="discover"
                  icon={<Compass className="size-4 text-muted-foreground" />}
                  label={t("discover")}
                  onSelect={close}
                />
              )}
              {withOthers && (
                <DialogItem
                  dialog="sharing"
                  icon={<Users className="size-4 text-muted-foreground" />}
                  label={t("sharing")}
                  count={guestRequests}
                  onSelect={close}
                />
              )}
              <DialogItem
                dialog="settings"
                icon={<Settings className="size-4 text-muted-foreground" />}
                label={t("settings")}
                onSelect={close}
              />
              {profile && (
                <button
                  type="button"
                  className={MENU_ITEM_CLASS}
                  onClick={() => setEditing(true)}
                >
                  <Pencil className="size-4 text-muted-foreground" />
                  {t("editProfile")}
                </button>
              )}
              <div className="mx-3 my-1 h-px bg-border" />
              <button
                type="button"
                className={cn(MENU_ITEM_CLASS, "disabled:opacity-50")}
                disabled={signOut.isPending}
                onClick={() => signOut.mutate()}
              >
                <LogOut className="size-4 text-muted-foreground" />
                {t("signOut")}
              </button>
            </nav>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function ProfileForm({
  account,
  profile,
  onSaved,
}: {
  account: Account;
  profile: Profile;
  onSaved: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState({
    displayName: profile.displayName ?? "",
    bio: profile.bio ?? "",
  });
  const changed =
    draft.displayName !== (profile.displayName ?? "") ||
    draft.bio !== (profile.bio ?? "");
  const save = useMutation({
    mutationFn: pim.setProfile,
    onSuccess: (next) => {
      queryClient.setQueryData(["profile"], next);
      queryClient.invalidateQueries({ queryKey: ["people", next.username] });
      toast.success(t("settingsSaved"));
      onSaved();
    },
    onError: (error) => toast.error(error.message),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate({
      displayName: draft.displayName.trim() || null,
      bio: draft.bio.trim() || null,
    });
  };
  return (
    <form onSubmit={submit} className="space-y-3">
      <p className="text-[13px] text-muted-foreground">
        {t("profileDescription")}
      </p>
      <label className="block space-y-1">
        <span className="text-muted-foreground text-[13px]">
          {t("displayName")}
        </span>
        <Input
          value={draft.displayName}
          onChange={(event) =>
            setDraft({ ...draft, displayName: event.target.value })
          }
          placeholder={`@${account.username}`}
          maxLength={50}
        />
      </label>
      <label className="block space-y-1">
        <span className="text-muted-foreground text-[13px]">{t("bio")}</span>
        <Input
          value={draft.bio}
          onChange={(event) => setDraft({ ...draft, bio: event.target.value })}
          placeholder={t("bioPlaceholder")}
          maxLength={280}
        />
      </label>
      <div className="flex justify-end">
        <Button type="submit" disabled={!changed || save.isPending}>
          {t("save")}
        </Button>
      </div>
    </form>
  );
}
