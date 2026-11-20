import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Grid } from "@astryxdesign/core/Grid";
import { Heading } from "@astryxdesign/core/Heading";
import { useHotkeys } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import {
  Card,
  HStack,
  Layout,
  LayoutContent,
  LayoutHeader,
  StackItem,
  VStack,
} from "@astryxdesign/core/Layout";
import { Markdown } from "@astryxdesign/core/Markdown";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Switch } from "@astryxdesign/core/Switch";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import { SparklesIcon } from "@heroicons/react/24/outline";
import type { CohortSummary, FlashcardDto } from "../../shared/contracts.js";
import {
  listCohorts,
  listDueCards,
  reviewCard,
  updateCard,
} from "../api/client.js";
import { FlashcardEditorDrawer } from "../components/FlashcardEditorDrawer.js";
import { useWorkspace } from "../state/WorkspaceContext.js";

const RATINGS: Array<{
  rating: 1 | 2 | 3 | 4;
  keyLabel: string;
  label: string;
  variant: "destructive" | "secondary" | "primary";
}> = [
  { rating: 1, keyLabel: "1", label: "Again", variant: "destructive" },
  { rating: 2, keyLabel: "2", label: "Hard", variant: "secondary" },
  { rating: 3, keyLabel: "3", label: "Good", variant: "primary" },
  { rating: 4, keyLabel: "4", label: "Easy", variant: "secondary" },
];

export function ReviewStudyPage() {
  const [searchParams] = useSearchParams();
  const topicFilter = searchParams.get("topicId") ?? undefined;
  const subskillFilter = searchParams.get("subskillId") ?? undefined;

  const { refreshAll } = useWorkspace();
  const toast = useToast();

  const [queue, setQueue] = useState<FlashcardDto[]>([]);
  const [cohorts, setCohorts] = useState<CohortSummary[]>([]);
  const [totalInitial, setTotalInitial] = useState(0);
  const [completedCount, setCompletedCount] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [isFlipped, setIsFlipped] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [hotkeysEnabled, setHotkeysEnabled] = useState(true);
  const [editorOpen, setEditorOpen] = useState(false);

  const cardShownAtRef = useRef<number>(Date.now());

  const loadStudySession = useCallback(async () => {
    try {
      setError(null);
      const [dueRes, cohortRes] = await Promise.all([
        listDueCards({ topicId: topicFilter, subskillId: subskillFilter }),
        listCohorts(topicFilter),
      ]);
      setQueue(dueRes.cards);
      setTotalInitial(dueRes.cards.length);
      setCompletedCount(0);
      setCohorts(cohortRes.cohorts);
      setIsFlipped(false);
      cardShownAtRef.current = Date.now();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not load study queue"
      );
    } finally {
      setIsLoading(false);
    }
  }, [topicFilter, subskillFilter]);

  useEffect(() => {
    void loadStudySession();
  }, [loadStudySession]);

  const currentCard = queue[0] ?? null;

  const cohortBySubskill = useMemo(
    () => new Map(cohorts.map((c) => [c.subskillId, c])),
    [cohorts]
  );
  const activeCohort = currentCard
    ? cohortBySubskill.get(currentCard.subskillId)
    : undefined;

  const advanceCard = useCallback(() => {
    setQueue((prev) => prev.slice(1));
    setCompletedCount((c) => c + 1);
    setIsFlipped(false);
    cardShownAtRef.current = Date.now();
  }, []);

  const handleRate = useCallback(
    async (rating: 1 | 2 | 3 | 4) => {
      if (!currentCard || isSubmitting) return;
      setIsSubmitting(true);
      const elapsedMs = Math.max(0, Date.now() - cardShownAtRef.current);

      try {
        const res = await reviewCard(currentCard.id, { rating, elapsedMs });
        if (res.cohort) {
          setCohorts((prev) => {
            const exists = prev.some(
              (c) => c.subskillId === res.cohort!.subskillId
            );
            return exists
              ? prev.map((c) =>
                  c.subskillId === res.cohort!.subskillId ? res.cohort! : c
                )
              : [...prev, res.cohort!];
          });
        }

        if (res.graduatedSection) {
          toast({
            body: `Graduated "${res.graduatedSection.sectionTitle}" into Knowledgebase!`,
            endContent: (
              <Button
                label="View in KB"
                size="sm"
                variant="secondary"
                href={`/kb/${res.graduatedSection.articleSlug}?section=${res.graduatedSection.sectionId}`}
              />
            ),
            uniqueID: `graduated-${res.graduatedSection.sectionId}`,
          });
        } else if (res.graduationError) {
          toast({
            type: "error",
            body: res.graduationError,
            uniqueID: `grad-err-${currentCard.subskillId}`,
          });
        }

        advanceCard();
        void refreshAll();
      } catch (err) {
        toast({
          type: "error",
          body:
            err instanceof Error ? err.message : "Could not record FSRS review",
          uniqueID: "review-card-error",
        });
      } finally {
        setIsSubmitting(false);
      }
    },
    [advanceCard, currentCard, isSubmitting, refreshAll, toast]
  );

  const handleSuspendCurrent = useCallback(async () => {
    if (!currentCard || isSubmitting) return;
    setIsSubmitting(true);
    try {
      await updateCard(currentCard.id, { status: "suspended" });
      toast({
        body: "Card suspended from active queue",
        uniqueID: `study-suspend-${currentCard.id}`,
      });
      advanceCard();
      void refreshAll();
    } catch (err) {
      toast({
        type: "error",
        body: err instanceof Error ? err.message : "Could not suspend card",
        uniqueID: "study-suspend-error",
      });
    } finally {
      setIsSubmitting(false);
    }
  }, [advanceCard, currentCard, isSubmitting, refreshAll, toast]);

  const hotkeysDisabled =
    !hotkeysEnabled || editorOpen || isSubmitting || !currentCard;

  useHotkeys([
    {
      keys: "space",
      onPress: () => {
        if (!isFlipped) setIsFlipped(true);
      },
      isDisabled: hotkeysDisabled || isFlipped,
    },
    {
      keys: "enter",
      onPress: () => {
        if (!isFlipped) setIsFlipped(true);
      },
      isDisabled: hotkeysDisabled || isFlipped,
    },
    {
      keys: "1",
      onPress: () => void handleRate(1),
      isDisabled: hotkeysDisabled || !isFlipped,
    },
    {
      keys: "2",
      onPress: () => void handleRate(2),
      isDisabled: hotkeysDisabled || !isFlipped,
    },
    {
      keys: "3",
      onPress: () => void handleRate(3),
      isDisabled: hotkeysDisabled || !isFlipped,
    },
    {
      keys: "4",
      onPress: () => void handleRate(4),
      isDisabled: hotkeysDisabled || !isFlipped,
    },
    {
      keys: "e",
      onPress: () => setEditorOpen(true),
      isDisabled: hotkeysDisabled,
    },
    {
      keys: "s",
      onPress: () => void handleSuspendCurrent(),
      isDisabled: hotkeysDisabled,
    },
  ]);

  const remainingCount = queue.length;
  const totalCount = Math.max(totalInitial, completedCount + remainingCount);
  const progressPct =
    totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 100;

  return (
    <>
      <Layout
        height="fill"
        contentWidth={820}
        header={
          <LayoutHeader hasDivider>
            <HStack gap={4} vAlign="center" wrap="wrap">
              <Button label="Back to Deck" variant="secondary" href="/review" />
              <StackItem size="fill">
                <ProgressBar
                  label={`Study progress (${completedCount} of ${totalCount} reviewed)`}
                  value={progressPct}
                  max={100}
                  hasValueLabel
                />
              </StackItem>
              <Switch
                size="sm"
                label="Hotkeys"
                value={hotkeysEnabled}
                onChange={setHotkeysEnabled}
              />
            </HStack>
          </LayoutHeader>
        }
        content={
          <LayoutContent padding={6}>
            <VStack gap={5}>
              {error ? (
                <Banner
                  status="error"
                  collapsible={false}
                  title="Could not load study session"
                  description={error}
                />
              ) : null}

              {isLoading ? (
                <Card padding={6}>
                  <Text color="secondary">Loading FSRS study queue...</Text>
                </Card>
              ) : !currentCard ? (
                <Card padding={6}>
                  <EmptyState
                    title={
                      totalInitial > 0
                        ? "Study session complete!"
                        : "No due cards right now"
                    }
                    description={
                      totalInitial > 0
                        ? `Reviewed ${completedCount} flashcard${completedCount === 1 ? "" : "s"}. Cohorts reaching 100% threshold graduate automatically to your Topic Knowledgebase.`
                        : "All active flashcards are scheduled ahead. Explore your Knowledgebase or open Socratic Studio."
                    }
                    icon={<Icon icon={SparklesIcon} size="lg" />}
                    actions={
                      <HStack gap={2} wrap="wrap">
                        <Button
                          label="Back to Review Deck"
                          variant="secondary"
                          href="/review"
                        />
                        <Button
                          label="Browse Knowledgebase"
                          variant="primary"
                          href="/kb"
                        />
                        <Button
                          label="Socratic Studio"
                          variant="ghost"
                          href="/learn"
                        />
                      </HStack>
                    }
                  />
                </Card>
              ) : (
                <Card padding={6}>
                  <VStack gap={5}>
                    <HStack gap={2} hAlign="between" vAlign="center" wrap="wrap">
                      <HStack gap={1.5} wrap="wrap">
                        <Token
                          size="sm"
                          color="blue"
                          label={currentCard.topicTitle}
                        />
                        <Token
                          size="sm"
                          color="purple"
                          label={currentCard.subskillTitle}
                        />
                        {activeCohort ? (
                          <Token
                            size="sm"
                            color={
                              activeCohort.kbStatus === "migrated"
                                ? "green"
                                : "teal"
                            }
                            label={`Cohort ${activeCohort.passedCards}/${activeCohort.totalActiveCards} at threshold`}
                          />
                        ) : null}
                      </HStack>
                      <HStack gap={1.5}>
                        <Button
                          label="Edit (E)"
                          variant="ghost"
                          size="sm"
                          isDisabled={isSubmitting}
                          onClick={() => setEditorOpen(true)}
                        />
                        <Button
                          label="Suspend (S)"
                          variant="ghost"
                          size="sm"
                          isDisabled={isSubmitting}
                          onClick={() => void handleSuspendCurrent()}
                        />
                      </HStack>
                    </HStack>

                    <Divider />

                    <VStack gap={2}>
                      <Text type="supporting" color="secondary">
                        PROMPT
                      </Text>
                      <Markdown contentWidth="100%">
                        {currentCard.front}
                      </Markdown>
                    </VStack>

                    {!isFlipped ? (
                      <HStack hAlign="center" paddingBlockStart={2}>
                        <Button
                          label="Show Answer (Space)"
                          variant="primary"
                          size="lg"
                          onClick={() => setIsFlipped(true)}
                        />
                      </HStack>
                    ) : (
                      <VStack gap={5}>
                        <Divider />

                        <VStack gap={2}>
                          <Text type="supporting" color="secondary">
                            ANSWER
                          </Text>
                          <Markdown contentWidth="100%">
                            {currentCard.back}
                          </Markdown>
                        </VStack>

                        <Divider />

                        <Grid columns={{ minWidth: 140, max: 4 }} gap={3}>
                          {RATINGS.map((opt) => {
                            const key = String(opt.rating) as
                              | "1"
                              | "2"
                              | "3"
                              | "4";
                            const preview = currentCard.intervalPreviews?.[key];
                            return (
                              <VStack key={opt.rating} gap={1.5} hAlign="center">
                                <Button
                                  label={`${opt.keyLabel} · ${opt.label}${
                                    preview ? ` (${preview.label})` : ""
                                  }`}
                                  variant={opt.variant}
                                  width="100%"
                                  isLoading={isSubmitting}
                                  onClick={() => void handleRate(opt.rating)}
                                />
                                {preview?.graduatesCohort ? (
                                  <Token
                                    size="sm"
                                    color="green"
                                    label="Graduates Cohort!"
                                  />
                                ) : null}
                              </VStack>
                            );
                          })}
                        </Grid>
                      </VStack>
                    )}
                  </VStack>
                </Card>
              )}
            </VStack>
          </LayoutContent>
        }
      />

      {currentCard ? (
        <FlashcardEditorDrawer
          isOpen={editorOpen}
          onOpenChange={setEditorOpen}
          mode="edit"
          card={currentCard}
          cohorts={cohorts}
          onSaved={async () => {
            await loadStudySession();
            await refreshAll();
          }}
        />
      ) : null}
    </>
  );
}
