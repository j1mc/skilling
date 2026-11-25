import { useMemo, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { AppShell } from "@astryxdesign/core/AppShell";
import { Badge } from "@astryxdesign/core/Badge";
import { CommandPalette } from "@astryxdesign/core/CommandPalette";
import { Divider } from "@astryxdesign/core/Divider";
import { useHotkeys } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import { NavIcon } from "@astryxdesign/core/NavIcon";
import {
  SideNav,
  SideNavHeading,
  SideNavItem,
  SideNavSection,
} from "@astryxdesign/core/SideNav";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { createStaticSource, type SearchableItem } from "@astryxdesign/core/Typeahead";
import {
  AcademicCapIcon,
  ArrowRightStartOnRectangleIcon,
  BookOpenIcon,
  Cog6ToothIcon,
  HomeIcon,
  RectangleStackIcon,
  SparklesIcon,
} from "@heroicons/react/24/outline";
import {
  AcademicCapIcon as AcademicCapSolidIcon,
  BookOpenIcon as BookOpenSolidIcon,
  Cog6ToothIcon as Cog6ToothSolidIcon,
  HomeIcon as HomeSolidIcon,
  RectangleStackIcon as RectangleStackSolidIcon,
} from "@heroicons/react/24/solid";
import {
  isCognitoAuthEnabled,
  signOutCognito,
} from "../auth/cognitoAuth.js";
import {
  DeleteTopicDialog,
  TopicActionsMenu,
  type DeleteTopicTarget,
} from "../components/DeleteTopicDialog.js";
import { useWorkspace } from "../state/WorkspaceContext.js";

const SIGN_OUT_PALETTE_ID = "__sign_out__";

export function AppShellFrame({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const { overview, refreshAll } = useWorkspace();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [topicToDelete, setTopicToDelete] = useState<DeleteTopicTarget | null>(
    null
  );

  const cognitoEnabled = isCognitoAuthEnabled();

  async function handleSignOut() {
    if (isSigningOut) return;
    setIsSigningOut(true);
    try {
      await signOutCognito();
    } finally {
      setIsSigningOut(false);
    }
  }

  useHotkeys([
    {
      keys: "mod+k",
      onPress: () => setPaletteOpen((open) => !open),
      allowInInputs: true,
    },
  ]);

  const dueCardsCount = overview?.dueCardsCount ?? 0;
  const recentTopics = overview?.recentTopics ?? [];
  const llmConfigured = overview?.llmConfigured ?? false;

  const paletteSource = useMemo(() => {
    const items: SearchableItem[] = [
      {
        id: "/",
        label: "Today — Workspace Overview",
        auxiliaryData: { group: "Navigation", aliases: ["home", "dashboard"] },
      },
      {
        id: "/learn",
        label: "Socratic Studio",
        auxiliaryData: { group: "Navigation", aliases: ["tutor", "study", "chat"] },
      },
      {
        id: "/review",
        label: "Review Deck & Cohorts",
        auxiliaryData: { group: "Navigation", aliases: ["flashcards", "fsrs", "spaced repetition"] },
      },
      {
        id: "/kb",
        label: "Topic Knowledgebase",
        auxiliaryData: {
          group: "Navigation",
          aliases: ["notes", "docs", "concepts", "tasks"],
        },
      },
      {
        id: "/kb?type=reference",
        label: "Shared References",
        auxiliaryData: {
          group: "Navigation",
          aliases: ["man", "commands", "cli", "reference"],
        },
      },
      {
        id: "/kb?type=glossary",
        label: "Shared Glossary",
        auxiliaryData: {
          group: "Navigation",
          aliases: ["terms", "definitions", "glossary"],
        },
      },
      {
        id: "/settings",
        label: "Settings — AI Provider & Retention",
        auxiliaryData: { group: "Navigation", aliases: ["api", "bedrock", "gemini", "claude", "ollama"] },
      },
      {
        id: "/settings?section=appearance",
        label: "Settings — Appearance & Themes",
        auxiliaryData: {
          group: "Navigation",
          aliases: [
            "theme",
            "themes",
            "appearance",
            "dark mode",
            "light mode",
            "neutral",
            "stone",
            "gothic",
            "matcha",
            "y2k",
            "butter",
            "chocolate",
          ],
        },
      },
      ...recentTopics.flatMap((topic) => [
        {
          id: `/learn/${topic.id}`,
          label: topic.title,
          auxiliaryData: { group: "Topics", aliases: [topic.slug] },
        },
        {
          id: `/kb/topics/${topic.slug}`,
          label: `${topic.title} — Knowledgebase`,
          auxiliaryData: { group: "Knowledgebase", aliases: [topic.slug, "kb"] },
        },
      ]),
    ];

    if (cognitoEnabled) {
      items.push({
        id: SIGN_OUT_PALETTE_ID,
        label: "Sign out of Skilling",
        auxiliaryData: { group: "System", aliases: ["logout", "sign out", "lock"] },
      });
    }

    return createStaticSource(items, {
      keywords: (item) => {
        const aux = item.auxiliaryData as { aliases?: string[] } | undefined;
        return Array.isArray(aux?.aliases) ? aux.aliases : [];
      },
    });
  }, [cognitoEnabled, recentTopics]);

  const pathname = location.pathname;

  return (
    <>
      <AppShell
        height="fill"
        contentPadding={0}
        sideNav={
          <SideNav
            aria-label="Primary navigation"
            collapsible
            resizable={{
              defaultWidth: 276,
              minWidth: 220,
              maxWidth: 380,
              autoSaveId: "skilling-sidenav",
            }}
            header={
              <SideNavHeading
                heading="Skilling"
                subheading={overview ? `${overview.activeProvider} · ${overview.activeModel}` : undefined}
                icon={<NavIcon icon={<Icon icon={SparklesIcon} size="sm" />} />}
                headingHref="/"
              />
            }
            footer={
              <SideNavSection title="System" isHeaderHidden>
                <SideNavItem
                  label="Quick Jump (⌘K)"
                  icon="search"
                  onClick={() => setPaletteOpen(true)}
                />
                <SideNavItem
                  label="Settings"
                  href="/settings"
                  icon={Cog6ToothIcon}
                  selectedIcon={Cog6ToothSolidIcon}
                  isSelected={pathname === "/settings"}
                  endContent={
                    <StatusDot
                      variant={llmConfigured ? "success" : "warning"}
                      label={llmConfigured ? "AI provider ready" : "AI setup needed"}
                    />
                  }
                />
                {cognitoEnabled ? (
                  <SideNavItem
                    label={isSigningOut ? "Signing out..." : "Sign out"}
                    icon={ArrowRightStartOnRectangleIcon}
                    isDisabled={isSigningOut}
                    onClick={() => void handleSignOut()}
                  />
                ) : null}
              </SideNavSection>
            }
          >
            <SideNavSection title="Workspace" isHeaderHidden>
              <SideNavItem
                label="Today"
                href="/"
                icon={HomeIcon}
                selectedIcon={HomeSolidIcon}
                isSelected={pathname === "/"}
              />
              <SideNavItem
                label="Socratic Studio"
                href="/learn"
                icon={AcademicCapIcon}
                selectedIcon={AcademicCapSolidIcon}
                isSelected={pathname.startsWith("/learn")}
              />
              <SideNavItem
                label="Review Deck"
                href="/review"
                icon={RectangleStackIcon}
                selectedIcon={RectangleStackSolidIcon}
                isSelected={pathname.startsWith("/review")}
                endContent={
                  dueCardsCount > 0 ? (
                    <Badge variant="warning" label={String(dueCardsCount)} />
                  ) : undefined
                }
              />
              <SideNavItem
                label="Knowledgebase"
                href="/kb"
                icon={BookOpenIcon}
                selectedIcon={BookOpenSolidIcon}
                isSelected={pathname.startsWith("/kb")}
              />
            </SideNavSection>

            <Divider />

            <SideNavSection title="Recent Topics">
              {recentTopics.length === 0 ? (
                <Text type="supporting" color="secondary">
                  No topics started yet.
                </Text>
              ) : (
                recentTopics.map((topic) => (
                  <SideNavItem
                    key={topic.id}
                    label={topic.title}
                    href={`/learn/${topic.id}`}
                    isSelected={pathname === `/learn/${topic.id}`}
                    endContent={
                      <StatusDot
                        variant={topic.tutorPhase === "completed" ? "success" : "accent"}
                        label={
                          topic.tutorPhase === "completed" ? "Mastered" : "In progress"
                        }
                      />
                    }
                    actions={
                      <TopicActionsMenu
                        topicSlug={topic.slug}
                        menuLabel={`Topic actions for ${topic.title}`}
                        onDeleteClick={() =>
                          setTopicToDelete({
                            id: topic.id,
                            slug: topic.slug,
                            title: topic.title,
                            ownedKbEntryCount: topic.ownedKbEntryCount,
                          })
                        }
                      />
                    }
                  />
                ))
              )}
            </SideNavSection>
          </SideNav>
        }
      >
        {children}
      </AppShell>

      <CommandPalette
        isOpen={paletteOpen}
        onOpenChange={setPaletteOpen}
        searchSource={paletteSource}
        label="Jump to destination"
        onValueChange={(target) => {
          setPaletteOpen(false);
          if (target === SIGN_OUT_PALETTE_ID) {
            void handleSignOut();
            return;
          }
          if (target) {
            navigate(target);
          }
        }}
      />

      <DeleteTopicDialog
        topic={topicToDelete}
        onOpenChange={(open) => {
          if (!open) setTopicToDelete(null);
        }}
        onDeleted={async (deleted) => {
          await refreshAll();
          const decodedPath = (() => {
            try {
              return decodeURIComponent(pathname);
            } catch {
              return pathname;
            }
          })();
          if (decodedPath === `/learn/${deleted.id}`) {
            navigate("/learn", { replace: true });
          } else if (deleted.slug && decodedPath === `/kb/topics/${deleted.slug}`) {
            navigate("/kb", { replace: true });
          }
        }}
      />
    </>
  );
}
