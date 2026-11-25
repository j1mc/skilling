import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import {
  ChatComposer,
  ChatLayout,
  ChatLayoutScrollButton,
  ChatMessage,
  ChatMessageBubble,
  ChatMessageList,
} from "@astryxdesign/core/Chat";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Divider } from "@astryxdesign/core/Divider";
import { Drawer, DrawerHeader } from "@astryxdesign/core/Drawer";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { useMediaQuery, useStreamingText } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import {
  HStack,
  Layout,
  LayoutContent,
  LayoutHeader,
  LayoutPanel,
  StackItem,
  VStack,
} from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { Markdown } from "@astryxdesign/core/Markdown";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@astryxdesign/core/SegmentedControl";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import { AcademicCapIcon } from "@heroicons/react/24/outline";
import type {
  CloseSessionResult,
  CohortSummary,
  FlashcardDto,
  SessionDto,
  TopicDetail,
} from "../../shared/contracts.js";
import {
  closeSession,
  getTopicDetail,
  listCohorts,
  planKbEntries,
  startTopicSession,
  streamSocraticTurn,
  updateTopic,
  type ClientSocraticStreamEvent,
} from "../api/client.js";
import {
  DeleteTopicDialog,
  TopicActionsMenu,
} from "../components/DeleteTopicDialog.js";
import { SessionWrapUpDrawer } from "../components/SessionWrapUpDrawer.js";
import {
  BOTTOM_LOCK_THRESHOLD_PX,
  createInitialChatScrollState,
  getDistanceFromBottom,
  reduceChatActivityUpdate,
  reduceChatScrollEvent,
  type ChatActivitySnapshot,
  type ChatScrollTrackerState,
} from "../chatScrollState.js";
import { useWorkspace } from "../state/WorkspaceContext.js";

const PHASE_LABELS: Record<string, string> = {
  intent_guard: "Intent Check",
  diagnostic: "Diagnostic",
  teaching: "Socratic Loop",
  final_assessment: "Final Assessment",
  completed: "Mastered",
};

const QUICK_COMMANDS = [
  "Show progress",
  "Practical exercise",
  "Save state",
];

function extractPatchBadges(metadataJson: string | null): string[] {
  if (!metadataJson) return [];
  try {
    const parsed = JSON.parse(metadataJson) as {
      patches?: Array<Extract<ClientSocraticStreamEvent, { type: "state_patch" }>>;
    };
    const patches = Array.isArray(parsed.patches) ? parsed.patches : [];
    const labels: string[] = [];
    for (const p of patches) {
      if (p.subskills && p.subskills.length > 0 && !p.subskillCheck) {
        labels.push(`Skill map updated (${p.subskills.length})`);
      }
      if (p.subskillCheck) {
        labels.push(
          `Level ${p.subskillCheck.newLevel}/5 (${p.subskillCheck.passed ? "passed" : "revisit"})`
        );
      }
      if (p.misconceptions && p.misconceptions.length > 0) {
        labels.push(`Misconceptions updated (${p.misconceptions.length})`);
      }
      if (p.tutorPhase) {
        labels.push(`Phase: ${PHASE_LABELS[p.tutorPhase] ?? p.tutorPhase}`);
      }
    }
    return labels;
  } catch {
    return [];
  }
}

export function SocraticStudioPage() {
  const { topicId } = useParams<{ topicId: string }>();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const isNarrow = useMediaQuery("(max-width: 960px)");
  const { settings, refreshAll } = useWorkspace();
  const toast = useToast();

  const [detail, setDetail] = useState<TopicDetail | null>(null);
  const [cohorts, setCohorts] = useState<CohortSummary[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [composerValue, setComposerValue] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [pendingUserPrompt, setPendingUserPrompt] = useState<string | null>(
    null
  );
  const [streamingText, setStreamingText] = useState("");
  const [streamError, setStreamError] = useState<string | null>(null);

  const [isClosing, setIsClosing] = useState(false);
  const [wrapUpOpen, setWrapUpOpen] = useState(false);
  const [wrapUpSessionId, setWrapUpSessionId] = useState<string | null>(null);
  const [wrapUpDrafts, setWrapUpDrafts] = useState<FlashcardDto[]>([]);
  const [wrapUpSummary, setWrapUpSummary] = useState<
    CloseSessionResult["summary"] | null
  >(null);

  const [mobileMapOpen, setMobileMapOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [synthesizingId, setSynthesizingId] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const kickoffTopicRef = useRef<string | null>(null);
  const isSendingRef = useRef(false);
  const chatLayoutRef = useRef<HTMLDivElement | null>(null);
  const [chatScrollEl, setChatScrollEl] = useState<HTMLDivElement | null>(null);
  const handleChatLayoutRef = useCallback((node: HTMLDivElement | null) => {
    chatLayoutRef.current = node;
    setChatScrollEl(node);
  }, []);

  const scrollTrackerRef = useRef<ChatScrollTrackerState>(
    createInitialChatScrollState()
  );
  const [scrollUi, setScrollUi] = useState<{
    isScrolledUp: boolean;
    hasUnreadBelow: boolean;
  }>({
    isScrolledUp: false,
    hasUnreadBelow: false,
  });

  const applyTrackerState = useCallback((next: ChatScrollTrackerState) => {
    scrollTrackerRef.current = next;
    setScrollUi((prev) =>
      prev.isScrolledUp === next.isScrolledUp &&
      prev.hasUnreadBelow === next.hasUnreadBelow
        ? prev
        : {
            isScrolledUp: next.isScrolledUp,
            hasUnreadBelow: next.hasUnreadBelow,
          }
    );
  }, []);

  const displayedStreamText = useStreamingText(streamingText, isStreaming, {
    speed: "fast",
  });

  const currentActivity = useMemo<ChatActivitySnapshot>(
    () => ({
      messageCount: detail?.messages.length ?? 0,
      streamLen: streamingText.length,
    }),
    [detail?.messages.length, streamingText.length]
  );
  const activityRef = useRef<ChatActivitySnapshot>(currentActivity);

  useEffect(() => {
    if (!chatScrollEl) return;

    scrollTrackerRef.current.lastScrollTop = chatScrollEl.scrollTop;

    const onScroll = () => {
      applyTrackerState(
        reduceChatScrollEvent(
          scrollTrackerRef.current,
          chatScrollEl,
          activityRef.current
        )
      );
    };

    const onScrollEnd = () => {
      const prev = scrollTrackerRef.current;
      const atBottom =
        getDistanceFromBottom(chatScrollEl) <= BOTTOM_LOCK_THRESHOLD_PX;
      const next: ChatScrollTrackerState = {
        ...prev,
        lastScrollTop: chatScrollEl.scrollTop,
        isProgrammaticScroll: false,
        userDetached: atBottom ? false : prev.userDetached,
        isScrolledUp: atBottom ? false : prev.isScrolledUp,
        hasUnreadBelow: atBottom ? false : prev.hasUnreadBelow,
        seenActivity: atBottom ? { ...activityRef.current } : prev.seenActivity,
      };
      applyTrackerState(next);
    };

    chatScrollEl.addEventListener("scroll", onScroll, { passive: true });
    chatScrollEl.addEventListener("scrollend", onScrollEnd);
    return () => {
      chatScrollEl.removeEventListener("scroll", onScroll);
      chatScrollEl.removeEventListener("scrollend", onScrollEnd);
    };
  }, [applyTrackerState, chatScrollEl]);

  useEffect(() => {
    activityRef.current = currentActivity;
    applyTrackerState(
      reduceChatActivityUpdate(
        scrollTrackerRef.current,
        chatLayoutRef.current,
        currentActivity
      )
    );
  }, [
    applyTrackerState,
    currentActivity,
    displayedStreamText,
    pendingUserPrompt,
  ]);

  const refreshTopicState = useCallback(async () => {
    if (!topicId) return;
    try {
      setLoadError(null);
      const [nextDetail, nextCohorts] = await Promise.all([
        getTopicDetail(topicId),
        listCohorts(topicId),
      ]);
      setDetail(nextDetail);
      setCohorts(nextCohorts.cohorts);
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : "Could not load Socratic topic"
      );
    } finally {
      setIsLoading(false);
    }
  }, [topicId]);

  useEffect(() => {
    setIsLoading(true);
    setDetail(null);
    setCohorts([]);
    setStreamError(null);
    applyTrackerState(createInitialChatScrollState());
    void refreshTopicState();
    return () => {
      abortRef.current?.abort();
    };
  }, [applyTrackerState, refreshTopicState]);

  const ensureActiveSession = useCallback(
    async (
      currentDetail: TopicDetail,
      focusSubskillId?: string | null
    ): Promise<SessionDto> => {
      if (
        currentDetail.activeSession &&
        currentDetail.activeSession.status === "active"
      ) {
        return currentDetail.activeSession;
      }
      const res = await startTopicSession(
        currentDetail.topic.id,
        focusSubskillId
      );
      setDetail((prev) =>
        prev ? { ...prev, activeSession: res.session } : prev
      );
      return res.session;
    },
    []
  );

  const handleSendMessage = useCallback(
    async (rawText: string, explicitSubskillId?: string | null) => {
      const content = rawText.trim();
      if (!content || !detail || isSendingRef.current) {
        return;
      }

      const el = chatLayoutRef.current;
      const shouldSnapToBottom =
        el !== null &&
        (scrollTrackerRef.current.userDetached ||
          getDistanceFromBottom(el) > BOTTOM_LOCK_THRESHOLD_PX);

      isSendingRef.current = true;
      setStreamError(null);
      setPendingUserPrompt(content);
      setComposerValue("");
      setStreamingText("");
      setIsStreaming(true);

      const initialActivity: ChatActivitySnapshot = {
        messageCount: detail.messages.length,
        streamLen: 0,
      };
      activityRef.current = initialActivity;
      applyTrackerState(createInitialChatScrollState(initialActivity));

      if (shouldSnapToBottom) {
        requestAnimationFrame(() => {
          const node = chatLayoutRef.current;
          if (node) {
            node.scrollTop = node.scrollHeight - node.clientHeight;
            scrollTrackerRef.current.lastScrollTop = node.scrollTop;
            node.dispatchEvent(new Event("scrollend"));
          }
        });
      }

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const session = await ensureActiveSession(detail, explicitSubskillId);

        for await (const event of streamSocraticTurn(
          session.id,
          { content, subskillId: explicitSubskillId },
          { signal: controller.signal }
        )) {
          if (event.type === "text_delta") {
            setStreamingText((prev) => prev + event.delta);
          } else if (event.type === "state_patch") {
            setDetail((prev) => {
              if (!prev) return prev;
              let nextTopic = prev.topic;
              let nextSubskills = prev.subskills;
              if (event.tutorPhase) {
                nextTopic = { ...nextTopic, tutorPhase: event.tutorPhase };
              }
              if (event.currentSubskillId !== undefined) {
                nextTopic = {
                  ...nextTopic,
                  currentSubskillId: event.currentSubskillId ?? null,
                };
              }
              if (event.difficultyBias !== undefined) {
                nextTopic = { ...nextTopic, difficultyBias: event.difficultyBias };
              }
              if (event.subskills && event.subskills.length > 0 && !event.subskillCheck) {
                nextSubskills = event.subskills.map((item, idx) => ({
                  id: item.id ?? `temp-${idx}`,
                  topicId: prev.topic.id,
                  parentSubskillId: null,
                  sortOrder: idx,
                  title: item.title,
                  level: item.level,
                  independentChecks: 0,
                  unpromptedRecallPassed: false,
                  kbStatus: "locked",
                  updatedAt: new Date().toISOString(),
                }));
              }
              if (event.subskillCheck) {
                const check = event.subskillCheck;
                nextSubskills = nextSubskills.map((s) =>
                  s.id === check.subskillId
                    ? { ...s, level: check.newLevel }
                    : s
                );
              }
              return { ...prev, topic: nextTopic, subskills: nextSubskills };
            });
          } else if (event.type === "done") {
            if (event.topicDetail) {
              setDetail(event.topicDetail);
            } else {
              await refreshTopicState();
            }
          }
        }
      } catch (err) {
        if (controller.signal.aborted) {
          toast({
            body: "Stopped streaming response",
            uniqueID: "socratic-stream-stopped",
          });
        } else {
          const msg =
            err instanceof Error ? err.message : "Streaming turn failed";
          setStreamError(msg);
          toast({
            type: "error",
            body: msg,
            uniqueID: "socratic-stream-error",
          });
        }
      } finally {
        abortRef.current = null;
        isSendingRef.current = false;
        setIsStreaming(false);
        setPendingUserPrompt(null);
        setStreamingText("");
        if (detail) {
          void listCohorts(detail.topic.id)
            .then((res) => setCohorts(res.cohorts))
            .catch(() => {});
          void refreshAll();
        }
      }
    },
    [
      applyTrackerState,
      detail,
      ensureActiveSession,
      refreshAll,
      refreshTopicState,
      toast,
    ]
  );

  const handleScrollToBottomClick = useCallback(() => {
    const el = chatLayoutRef.current;
    const activity = activityRef.current;
    applyTrackerState({
      lastScrollTop: el?.scrollTop ?? 0,
      userDetached: false,
      isProgrammaticScroll: Boolean(el),
      isScrolledUp: false,
      hasUnreadBelow: false,
      seenActivity: { ...activity },
    });
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [applyTrackerState]);

  // Auto-kickoff when entering from Learn intake or Today quick-create
  useEffect(() => {
    if (!detail || !topicId) return;
    if (kickoffTopicRef.current === topicId) return;

    const initialPrompt = searchParams.get("initialPrompt");
    const autostart = searchParams.get("autostart") === "1";

    if (initialPrompt && initialPrompt.trim()) {
      kickoffTopicRef.current = topicId;
      setSearchParams({}, { replace: true });
      void handleSendMessage(initialPrompt.trim());
    } else if (autostart && detail.messages.length === 0) {
      kickoffTopicRef.current = topicId;
      setSearchParams({}, { replace: true });
      void handleSendMessage(
        `I want to master ${detail.topic.title} (target ${detail.topic.targetLevel}/5). Assess my goal and start the diagnostic placement.`
      );
    }
  }, [detail, handleSendMessage, searchParams, setSearchParams, topicId]);

  async function handleFocusSubskill(subskillId: string) {
    if (!detail) return;
    try {
      const updated = await updateTopic(detail.topic.id, {
        currentSubskillId: subskillId,
      });
      setDetail(updated);
      toast({
        body: "Updated active subskill focus",
        uniqueID: "focus-subskill-updated",
      });
    } catch (err) {
      toast({
        type: "error",
        body:
          err instanceof Error ? err.message : "Could not switch subskill focus",
        uniqueID: "focus-subskill-error",
      });
    }
  }

  async function handleTargetLevelChange(val: string) {
    if (!detail) return;
    const nextLevel = val === "5" ? 5 : 4;
    if (detail.topic.targetLevel === nextLevel) return;
    try {
      const updated = await updateTopic(detail.topic.id, {
        targetLevel: nextLevel,
      });
      setDetail(updated);
      await refreshAll();
    } catch (err) {
      toast({
        type: "error",
        body:
          err instanceof Error
            ? err.message
            : "Could not update mastery target",
        uniqueID: "target-level-error",
      });
    }
  }

  async function handlePlanSubskillKb(subskillId: string) {
    if (!detail) return;
    setSynthesizingId(subskillId);
    try {
      const res = await planKbEntries({
        topicId: detail.topic.id,
        subskillId,
      });
      await Promise.all([refreshTopicState(), refreshAll()]);
      toast({
        body:
          res.createdCount > 0
            ? `Suggested ${res.createdCount} Knowledgebase page${res.createdCount === 1 ? "" : "s"} for this subskill.`
            : "KB plan refreshed for this subskill.",
        endContent: (
          <Button
            label="Open Topic Hub"
            variant="secondary"
            size="sm"
            href={`/kb/topics/${detail.topic.slug}`}
          />
        ),
        uniqueID: `plan-kb-${subskillId}`,
      });
    } catch (err) {
      toast({
        type: "error",
        body:
          err instanceof Error
            ? err.message
            : "Could not plan Knowledgebase pages",
        uniqueID: `plan-kb-error-${subskillId}`,
      });
    } finally {
      setSynthesizingId(null);
    }
  }

  async function handleCloseSession(
    autoCommit: boolean,
    forceOpenDrawer: boolean
  ) {
    if (!detail || !detail.activeSession || isClosing || isStreaming) return;
    setIsClosing(true);
    try {
      const res = await closeSession(detail.activeSession.id, { autoCommit });
      if (res.autoCommitted) {
        toast({
          body: `Auto-approved ${res.committedCards.length} flashcard${res.committedCards.length === 1 ? "" : "s"} into your Due queue.`,
          endContent: (
            <Button
              label="Review"
              size="sm"
              variant="secondary"
              href="/review"
            />
          ),
          uniqueID: "session-auto-committed",
        });
        await Promise.all([refreshTopicState(), refreshAll()]);
        return;
      }

      if (res.summary.skippedEarlyExit && !forceOpenDrawer) {
        toast({
          body: "Session paused (fewer than 2 user turns — skipped flashcard extraction).",
          uniqueID: "session-early-exit",
        });
        await refreshTopicState();
        return;
      }

      setWrapUpSessionId(res.session.id);
      setWrapUpDrafts(res.draftCards);
      setWrapUpSummary(res.summary);
      setWrapUpOpen(true);
    } catch (err) {
      toast({
        type: "error",
        body:
          err instanceof Error
            ? err.message
            : "Could not close session and extract cards",
        uniqueID: "session-close-error",
      });
    } finally {
      setIsClosing(false);
    }
  }

  const cohortBySubskill = useMemo(
    () => new Map(cohorts.map((c) => [c.subskillId, c])),
    [cohorts]
  );

  if (isLoading && !detail) {
    return (
      <Layout
        height="fill"
        header={
          <LayoutHeader hasDivider>
            <Heading level={1}>Loading Socratic Studio...</Heading>
          </LayoutHeader>
        }
        content={
          <LayoutContent padding={6}>
            <Text color="secondary">Loading topic workspace and subskills...</Text>
          </LayoutContent>
        }
      />
    );
  }

  if (loadError || !detail) {
    return (
      <Layout
        height="fill"
        header={
          <LayoutHeader hasDivider>
            <HStack gap={3} vAlign="center">
              <Heading level={1}>Topic Not Found</Heading>
              <Button label="Back to Studio" href="/learn" variant="secondary" />
            </HStack>
          </LayoutHeader>
        }
        content={
          <LayoutContent padding={6}>
            <Banner
              status="error"
              collapsible={false}
              title="Could not open topic"
              description={loadError ?? "This topic may have been deleted."}
              endContent={
                <Button label="All Topics" href="/learn" variant="secondary" />
              }
            />
          </LayoutContent>
        }
      />
    );
  }

  const {
    topic,
    subskills,
    misconceptions,
    activeSession,
    messages,
    kbEntryCount,
    pendingKbSuggestionCount,
  } = detail;
  const target = topic.targetLevel;
  const masteredCount = subskills.filter((s) => s.level >= target).length;
  const masteryPct =
    subskills.length > 0
      ? Math.round(
          (subskills.reduce(
            (sum, s) => sum + Math.min(s.level, target),
            0
          ) /
            (subskills.length * target)) *
            100
        )
      : 0;
  const openMisconceptions = misconceptions.filter((m) => !m.resolved);
  const resolvedMisconceptions = misconceptions.filter((m) => m.resolved);
  const autoCommitDefault = settings?.autoCommitCards ?? false;
  const hasClosableSession =
    Boolean(activeSession) && activeSession?.status === "active";
  const hasConversationContent =
    messages.length > 0 ||
    Boolean(pendingUserPrompt) ||
    isStreaming ||
    Boolean(streamError);

  function renderSkillMapContent() {
    return (
      <VStack gap={4}>
        <VStack gap={2}>
          <HStack gap={2} hAlign="between" vAlign="center">
            <Heading level={3}>Skill Map</Heading>
            <Text type="supporting" color="secondary">
              {masteredCount}/{subskills.length} at target
            </Text>
          </HStack>
          <ProgressBar
            label={`Overall mastery (${target}/5 target)`}
            value={masteryPct}
            max={100}
            hasValueLabel
            variant={masteryPct >= 100 ? "success" : "accent"}
          />
        </VStack>

        <SegmentedControl
          label="Mastery target"
          value={String(target)}
          onChange={(val) => void handleTargetLevelChange(val)}
        >
          <SegmentedControlItem value="4" label="4/5 Target" />
          <SegmentedControlItem value="5" label="5/5 Target" />
        </SegmentedControl>

        <Divider />

        {subskills.length === 0 ? (
          <EmptyState
            isCompact
            title="No subskills mapped yet"
            description="Start the diagnostic conversation and the tutor will decompose this topic into trackable 0–5 subskills."
          />
        ) : (
          <List density="compact" hasDividers>
            {subskills.map((s) => {
              const cohort = cohortBySubskill.get(s.id);
              const isFocus = s.id === topic.currentSubskillId;
              const isMastered = s.level >= target;
              const canPlanKb =
                (cohort?.canSynthesizeNow ?? s.level >= 1) &&
                s.kbStatus !== "migrated";
              const hasTopicKbActivity =
                (cohort?.kbEntryCount ?? 0) > 0 || s.kbStatus === "migrated";

              return (
                <ListItem
                  key={s.id}
                  itemKey={s.id}
                  label={s.title}
                  description={`L${s.level}/5 · ${s.independentChecks} checks · ${s.kbStatus.replace(/_/g, " ")}`}
                  isSelected={isFocus}
                  onClick={() => void handleFocusSubskill(s.id)}
                  startContent={
                    <StatusDot
                      variant={
                        isMastered
                          ? "success"
                          : isFocus
                            ? "accent"
                            : "neutral"
                      }
                      label={`Level ${s.level} of 5`}
                    />
                  }
                  endContent={
                    canPlanKb ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        label={
                          s.kbStatus === "update_pending"
                            ? "Plan KB Update"
                            : "Plan KB"
                        }
                        isLoading={synthesizingId === s.id}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handlePlanSubskillKb(s.id);
                        }}
                      />
                    ) : hasTopicKbActivity ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        label="KB"
                        href={`/kb/topics/${topic.slug}`}
                      />
                    ) : undefined
                  }
                />
              );
            })}
          </List>
        )}

        <Divider />

        <Collapsible
          trigger={`Misconceptions (${openMisconceptions.length} open)`}
          defaultIsOpen={openMisconceptions.length > 0}
        >
          {misconceptions.length === 0 ? (
            <Text type="supporting" color="secondary">
              No misconceptions logged yet.
            </Text>
          ) : (
            <List density="compact" hasDividers>
              {openMisconceptions.map((m) => (
                <ListItem
                  key={m.id}
                  itemKey={m.id}
                  label={m.description}
                  description="Open — will be tested again"
                  startContent={
                    <StatusDot variant="warning" label="Open misconception" />
                  }
                />
              ))}
              {resolvedMisconceptions.map((m) => (
                <ListItem
                  key={m.id}
                  itemKey={m.id}
                  label={m.description}
                  description="Resolved"
                  startContent={
                    <StatusDot
                      variant="success"
                      label="Resolved misconception"
                    />
                  }
                />
              ))}
            </List>
          )}
        </Collapsible>

        <Button
          label={
            kbEntryCount > 0 || pendingKbSuggestionCount > 0
              ? `Open Topic Knowledgebase (${kbEntryCount} pages${
                  pendingKbSuggestionCount > 0
                    ? ` · ${pendingKbSuggestionCount} suggested`
                    : ""
                })`
              : "Open Topic Knowledgebase"
          }
          variant="secondary"
          width="100%"
          href={`/kb/topics/${topic.slug}`}
        />
      </VStack>
    );
  }

  return (
    <>
      <Layout
        height="fill"
        header={
          <LayoutHeader hasDivider>
            <HStack gap={3} vAlign="center" wrap="wrap">
              <StackItem size="fill">
                <VStack gap={1}>
                  <Heading level={1}>{topic.title}</Heading>
                  <HStack gap={1.5} vAlign="center" wrap="wrap">
                    <Token
                      size="sm"
                      color={
                        topic.tutorPhase === "completed" ? "green" : "blue"
                      }
                      label={
                        PHASE_LABELS[topic.tutorPhase] ?? topic.tutorPhase
                      }
                    />
                    <Token
                      size="sm"
                      color="purple"
                      label={`Target ${topic.targetLevel}/5`}
                    />
                    {topic.difficultyBias !== 0 ? (
                      <Token
                        size="sm"
                        color="orange"
                        label={`Difficulty ${topic.difficultyBias > 0 ? `+${topic.difficultyBias}` : topic.difficultyBias}`}
                      />
                    ) : null}
                  </HStack>
                </VStack>
              </StackItem>

              <HStack gap={2} vAlign="center" wrap="wrap">
                {isNarrow ? (
                  <Button
                    label="Skill Map"
                    variant="secondary"
                    size="sm"
                    onClick={() => setMobileMapOpen(true)}
                  />
                ) : null}
                <Button
                  label="Easier"
                  variant="ghost"
                  size="sm"
                  isDisabled={isStreaming}
                  onClick={() => void handleSendMessage("easier")}
                />
                <Button
                  label="Harder"
                  variant="ghost"
                  size="sm"
                  isDisabled={isStreaming}
                  onClick={() => void handleSendMessage("harder")}
                />
                <Button
                  label="Just Tell Me"
                  variant="secondary"
                  size="sm"
                  isDisabled={isStreaming}
                  onClick={() => void handleSendMessage("just tell me")}
                />
                <Button
                  label={
                    autoCommitDefault
                      ? "End & Review Drafts"
                      : "End & Auto-Approve"
                  }
                  variant="secondary"
                  size="sm"
                  isLoading={isClosing}
                  isDisabled={isStreaming || !hasClosableSession}
                  onClick={() =>
                    void handleCloseSession(
                      !autoCommitDefault,
                      autoCommitDefault
                    )
                  }
                />
                <Button
                  label={
                    autoCommitDefault
                      ? "End & Auto-Approve"
                      : "End Session & Extract Cards"
                  }
                  variant="primary"
                  size="sm"
                  isLoading={isClosing}
                  isDisabled={isStreaming || !hasClosableSession}
                  onClick={() =>
                    void handleCloseSession(autoCommitDefault, false)
                  }
                />
                <TopicActionsMenu
                  topicSlug={topic.slug}
                  menuLabel="Topic actions"
                  kbLabel="Open Topic Knowledgebase"
                  isDisabled={isStreaming || isClosing}
                  onDeleteClick={() => setDeleteDialogOpen(true)}
                />
              </HStack>
            </HStack>
          </LayoutHeader>
        }
        content={
          <LayoutContent padding={0} isScrollable={false}>
            <VStack height="100%" minHeight={0} width="100%">
              <ChatLayout
                ref={handleChatLayoutRef}
                density="balanced"
                scrollButton={
                  <ChatLayoutScrollButton
                    isVisible={scrollUi.isScrolledUp}
                    label={scrollUi.hasUnreadBelow ? "New messages" : undefined}
                    onClick={handleScrollToBottomClick}
                  />
                }
                composer={
                  <ChatComposer
                    value={composerValue}
                    onChange={setComposerValue}
                    onSubmit={(val) => void handleSendMessage(val)}
                    onStop={() => abortRef.current?.abort()}
                    isStopShown={isStreaming}
                    isDisabled={isClosing}
                    placeholder="Answer the tutor's question, ask for hints, or type 'just tell me'..."
                    footerActions={
                      <HStack gap={1.5} wrap="wrap">
                        {QUICK_COMMANDS.map((cmd) => (
                          <Token
                            key={cmd}
                            size="sm"
                            label={cmd}
                            isDisabled={isStreaming}
                            onClick={() => void handleSendMessage(cmd)}
                          />
                        ))}
                      </HStack>
                    }
                  />
                }
                emptyState={
                  <EmptyState
                    isCompact
                    title="Ready to begin Socratic tutoring"
                    description="Answer questions one turn at a time to map your knowledge from 0 to 5, or jump right in below."
                    icon={<Icon icon={AcademicCapIcon} size="lg" />}
                    actions={
                      <Button
                        label="Begin Diagnostic Session"
                        variant="primary"
                        onClick={() =>
                          void handleSendMessage(
                            `I want to master ${topic.title} (target ${topic.targetLevel}/5). Assess my goal and start the diagnostic placement.`
                          )
                        }
                      />
                    }
                  />
                }
              >
                {hasConversationContent ? (
                  <ChatMessageList align="top" isStreaming={isStreaming}>
                    {messages.map((m) => {
                      const sender = m.role === "user" ? "user" : "assistant";
                      const patches =
                        m.role === "assistant"
                          ? extractPatchBadges(m.metadataJson)
                          : [];
                      return (
                        <ChatMessage key={m.id} sender={sender}>
                          <ChatMessageBubble
                            variant={sender === "user" ? "filled" : "ghost"}
                            width={sender === "user" ? undefined : "100%"}
                          >
                            <VStack gap={2}>
                              <Markdown contentWidth="100%">{m.content}</Markdown>
                              {patches.length > 0 ? (
                                <HStack gap={1.5} wrap="wrap">
                                  {patches.map((label, idx) => (
                                    <Token
                                      key={`${m.id}-p-${idx}`}
                                      size="sm"
                                      color="teal"
                                      label={label}
                                    />
                                  ))}
                                </HStack>
                              ) : null}
                            </VStack>
                          </ChatMessageBubble>
                        </ChatMessage>
                      );
                    })}

                    {pendingUserPrompt ? (
                      <ChatMessage sender="user">
                        <ChatMessageBubble variant="filled">
                          <Markdown contentWidth="100%">
                            {pendingUserPrompt}
                          </Markdown>
                        </ChatMessageBubble>
                      </ChatMessage>
                    ) : null}

                    {isStreaming ? (
                      <ChatMessage sender="assistant">
                        <ChatMessageBubble variant="ghost" width="100%">
                          {displayedStreamText ? (
                            <Markdown contentWidth="100%" isStreaming>
                              {displayedStreamText}
                            </Markdown>
                          ) : (
                            <Text type="supporting" color="secondary">
                              Thinking and syncing skill map...
                            </Text>
                          )}
                        </ChatMessageBubble>
                      </ChatMessage>
                    ) : null}

                    {streamError ? (
                      <Banner
                        status="error"
                        collapsible={false}
                        title="Streaming turn error"
                        description={streamError}
                      />
                    ) : null}
                  </ChatMessageList>
                ) : null}
              </ChatLayout>
            </VStack>
          </LayoutContent>
        }
        end={
          isNarrow ? undefined : (
            <LayoutPanel
              hasDivider
              width={340}
              padding={4}
              role="complementary"
              label="Skill Map"
            >
              {renderSkillMapContent()}
            </LayoutPanel>
          )
        }
      />

      {isNarrow ? (
        <Drawer
          isOpen={mobileMapOpen}
          onOpenChange={setMobileMapOpen}
          side="end"
          width={360}
          label="Skill Map"
        >
          <Layout
            header={
              <DrawerHeader
                title="Skill Map"
                subtitle={topic.title}
                onOpenChange={setMobileMapOpen}
                hasDivider
              />
            }
            content={
              <LayoutContent padding={4}>
                {renderSkillMapContent()}
              </LayoutContent>
            }
          />
        </Drawer>
      ) : null}

      <SessionWrapUpDrawer
        isOpen={wrapUpOpen}
        onOpenChange={setWrapUpOpen}
        sessionId={wrapUpSessionId}
        topicTitle={topic.title}
        subskills={subskills}
        initialDrafts={wrapUpDrafts}
        summary={wrapUpSummary}
        onCommitted={async (count) => {
          toast({
            body:
              count > 0
                ? `Added ${count} flashcard${count === 1 ? "" : "s"} to your Due queue.`
                : "Session closed cleanly with no new cards.",
            endContent:
              count > 0 ? (
                <Button
                  label="Study Now"
                  size="sm"
                  variant="secondary"
                  href="/review/study"
                />
              ) : undefined,
            uniqueID: "session-cards-committed",
          });
          await Promise.all([refreshTopicState(), refreshAll()]);
        }}
      />

      <DeleteTopicDialog
        topic={
          deleteDialogOpen
            ? {
                id: topic.id,
                slug: topic.slug,
                title: topic.title,
                ownedKbEntryCount: detail.ownedKbEntryCount,
              }
            : null
        }
        onOpenChange={setDeleteDialogOpen}
        onDeleted={async () => {
          abortRef.current?.abort();
          await refreshAll();
          navigate("/learn", { replace: true });
        }}
      />
    </>
  );
}
