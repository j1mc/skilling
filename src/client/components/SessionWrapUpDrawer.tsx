import { useEffect, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Drawer, DrawerHeader } from "@astryxdesign/core/Drawer";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import {
  Card,
  HStack,
  Layout,
  LayoutContent,
  LayoutFooter,
  StackItem,
  VStack,
} from "@astryxdesign/core/Layout";
import { Markdown } from "@astryxdesign/core/Markdown";
import { Selector } from "@astryxdesign/core/Selector";
import { Switch } from "@astryxdesign/core/Switch";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import type {
  CardType,
  CloseSessionResult,
  FlashcardDto,
  SubskillDto,
} from "../../shared/contracts.js";
import { commitSessionCards, updateSettings } from "../api/client.js";
import { useWorkspace } from "../state/WorkspaceContext.js";

export interface SessionWrapUpDrawerProps {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  sessionId: string | null;
  topicTitle: string;
  subskills: SubskillDto[];
  initialDrafts: FlashcardDto[];
  summary: CloseSessionResult["summary"] | null;
  onCommitted: (committedCount: number) => Promise<void> | void;
}

interface DraftCardItem {
  key: string;
  id?: string;
  selected: boolean;
  editing: boolean;
  subskillId: string;
  cardType: CardType;
  front: string;
  back: string;
}

const CARD_TYPE_OPTIONS: Array<{ value: CardType; label: string }> = [
  { value: "concept", label: "Concept" },
  { value: "why_reasoning", label: "Why / Reasoning" },
  { value: "prediction", label: "Prediction" },
  { value: "misconception_trap", label: "Misconception Trap" },
  { value: "practical", label: "Practical" },
];

const CARD_TYPE_LABELS: Record<CardType, string> = {
  concept: "Concept",
  why_reasoning: "Why / Reasoning",
  prediction: "Prediction",
  misconception_trap: "Misconception Trap",
  practical: "Practical",
};

export function SessionWrapUpDrawer({
  isOpen,
  onOpenChange,
  sessionId,
  topicTitle,
  subskills,
  initialDrafts,
  summary,
  onCommitted,
}: SessionWrapUpDrawerProps) {
  const { settings, applySettings } = useWorkspace();
  const toast = useToast();

  const [drafts, setDrafts] = useState<DraftCardItem[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isUpdatingAutoCommit, setIsUpdatingAutoCommit] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setDrafts(
      initialDrafts.map((d) => ({
        key: d.id,
        id: d.id,
        selected: true,
        editing: false,
        subskillId: d.subskillId,
        cardType: d.cardType,
        front: d.front,
        back: d.back,
      }))
    );
  }, [isOpen, initialDrafts]);

  const subskillOptions = subskills.map((s) => ({
    value: s.id,
    label: `${s.title} (${s.level}/5)`,
  }));
  const subskillTitleById = new Map(subskills.map((s) => [s.id, s.title]));

  const selectedDrafts = drafts.filter((d) => d.selected);
  const selectedCount = selectedDrafts.length;

  function handleAddManualCard() {
    const firstSubskill = subskills[0];
    if (!firstSubskill) return;
    const key = `manual-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setDrafts((prev) => [
      {
        key,
        selected: true,
        editing: true,
        subskillId: firstSubskill.id,
        cardType: "concept",
        front: "",
        back: "",
      },
      ...prev,
    ]);
  }

  function updateDraft(key: string, patch: Partial<DraftCardItem>) {
    setDrafts((prev) =>
      prev.map((item) => (item.key === key ? { ...item, ...patch } : item))
    );
  }

  function removeDraft(key: string) {
    setDrafts((prev) => prev.filter((item) => item.key !== key));
  }

  async function handleToggleAutoCommit(checked: boolean) {
    setIsUpdatingAutoCommit(true);
    try {
      const updated = await updateSettings({ autoCommitCards: checked });
      applySettings(updated);
      toast({
        body: checked
          ? "Future sessions will auto-approve AI flashcards into your Due queue."
          : "Future sessions will pause on this Curation Drawer before activating cards.",
        uniqueID: "auto-commit-toggle",
      });
    } catch (err) {
      toast({
        type: "error",
        body:
          err instanceof Error
            ? err.message
            : "Could not update auto-approve setting",
        uniqueID: "auto-commit-toggle-error",
      });
    } finally {
      setIsUpdatingAutoCommit(false);
    }
  }

  async function handleCommit(commitSelected: boolean) {
    if (!sessionId || isSubmitting) return;

    const chosen = commitSelected ? selectedDrafts : [];
    const invalid = chosen.find(
      (c) => !c.subskillId || !c.front.trim() || !c.back.trim()
    );
    if (invalid) {
      toast({
        type: "error",
        body: "Each selected flashcard must have both Front and Back content.",
        uniqueID: "curation-validation-error",
      });
      return;
    }

    setIsSubmitting(true);
    try {
      const payload = chosen.map((c) => ({
        id: c.id,
        subskillId: c.subskillId,
        cardType: c.cardType,
        front: c.front.trim(),
        back: c.back.trim(),
      }));
      const res = await commitSessionCards(sessionId, { cards: payload });
      onOpenChange(false);
      await onCommitted(res.committedCards.length);
    } catch (err) {
      toast({
        type: "error",
        body:
          err instanceof Error
            ? err.message
            : "Could not commit session flashcards",
        uniqueID: "curation-commit-error",
      });
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <Drawer
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      width={580}
      purpose="form"
      label="Session Wrap-Up and Flashcard Curation"
    >
      <Layout
        header={
          <DrawerHeader
            title="Session Wrap-Up"
            subtitle={topicTitle}
            onOpenChange={onOpenChange}
            hasDivider
          />
        }
        content={
          <LayoutContent padding={4}>
            <VStack gap={4}>
              <Banner
                status="info"
                collapsible={false}
                title="Review AI-extracted flashcards before adding to FSRS queue"
                description={`${summary?.turnsAnalyzed ?? 0} turns analyzed across ${summary?.subskillCount ?? subskills.length} subskills · ${selectedCount} of ${drafts.length} card${drafts.length === 1 ? "" : "s"} selected.`}
              />

              <HStack gap={2} hAlign="between" vAlign="center" wrap="wrap">
                <HStack gap={2}>
                  <Button
                    label="Select All"
                    variant="ghost"
                    size="sm"
                    isDisabled={drafts.length === 0}
                    onClick={() =>
                      setDrafts((prev) =>
                        prev.map((d) => ({ ...d, selected: true }))
                      )
                    }
                  />
                  <Button
                    label="Clear Selection"
                    variant="ghost"
                    size="sm"
                    isDisabled={drafts.length === 0}
                    onClick={() =>
                      setDrafts((prev) =>
                        prev.map((d) => ({ ...d, selected: false }))
                      )
                    }
                  />
                </HStack>
                <Button
                  label="+ Add Manual Card"
                  variant="secondary"
                  size="sm"
                  isDisabled={subskills.length === 0 || isSubmitting}
                  tooltip={
                    subskills.length === 0
                      ? "Decompose subskills in Socratic Studio first"
                      : "Add a manual flashcard linked to an existing subskill"
                  }
                  onClick={handleAddManualCard}
                />
              </HStack>

              {drafts.length === 0 ? (
                <EmptyState
                  isCompact
                  title="No draft cards extracted"
                  description="You can add a manual card linked to one of this topic's subskills above, or close the session without adding cards."
                />
              ) : (
                <VStack gap={3}>
                  {drafts.map((item) => {
                    const subskillTitle =
                      subskillTitleById.get(item.subskillId) ?? "Subskill";
                    return (
                      <Card key={item.key} padding={4}>
                        <VStack gap={3}>
                          <HStack gap={2} hAlign="between" vAlign="center" wrap="wrap">
                            <StackItem size="fill">
                              <CheckboxInput
                                label={
                                  item.front.trim()
                                    ? item.front.trim().slice(0, 72)
                                    : "New manual card"
                                }
                                value={item.selected}
                                onChange={(checked) =>
                                  updateDraft(item.key, { selected: checked })
                                }
                              />
                            </StackItem>
                            <HStack gap={1.5} vAlign="center">
                              <Button
                                label={item.editing ? "Done" : "Edit"}
                                variant="secondary"
                                size="sm"
                                onClick={() =>
                                  updateDraft(item.key, {
                                    editing: !item.editing,
                                  })
                                }
                              />
                              <Button
                                label="Discard"
                                variant="ghost"
                                size="sm"
                                onClick={() => removeDraft(item.key)}
                              />
                            </HStack>
                          </HStack>

                          <HStack gap={2} wrap="wrap">
                            <Token
                              size="sm"
                              color="purple"
                              label={subskillTitle}
                            />
                            <Token
                              size="sm"
                              color="blue"
                              label={CARD_TYPE_LABELS[item.cardType]}
                            />
                          </HStack>

                          {item.editing ? (
                            <VStack gap={3}>
                              <Selector
                                label="Subskill cohort"
                                options={subskillOptions}
                                value={item.subskillId}
                                onChange={(val) =>
                                  updateDraft(item.key, { subskillId: val })
                                }
                                width="100%"
                              />
                              <Selector
                                label="Card type"
                                options={CARD_TYPE_OPTIONS}
                                value={item.cardType}
                                onChange={(val) =>
                                  updateDraft(item.key, {
                                    cardType: val as CardType,
                                  })
                                }
                                width="100%"
                              />
                              <TextArea
                                label="Front (Prompt)"
                                rows={3}
                                value={item.front}
                                onChange={(val) =>
                                  updateDraft(item.key, { front: val })
                                }
                                width="100%"
                              />
                              <TextArea
                                label="Back (Answer & Explanation)"
                                rows={4}
                                value={item.back}
                                onChange={(val) =>
                                  updateDraft(item.key, { back: val })
                                }
                                width="100%"
                              />
                            </VStack>
                          ) : (
                            <VStack gap={2}>
                              <VStack gap={0.5}>
                                <Text type="supporting" color="secondary">
                                  Front
                                </Text>
                                <Markdown contentWidth="100%">
                                  {item.front || "_(empty)_"}
                                </Markdown>
                              </VStack>
                              <VStack gap={0.5}>
                                <Text type="supporting" color="secondary">
                                  Back
                                </Text>
                                <Markdown contentWidth="100%">
                                  {item.back || "_(empty)_"}
                                </Markdown>
                              </VStack>
                            </VStack>
                          )}
                        </VStack>
                      </Card>
                    );
                  })}
                </VStack>
              )}
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter hasDivider>
            <VStack gap={3} width="100%">
              <Switch
                size="sm"
                label="Auto-approve future session cards straight into Due queue"
                value={settings?.autoCommitCards ?? false}
                isDisabled={isUpdatingAutoCommit}
                onChange={(checked) => void handleToggleAutoCommit(checked)}
              />
              <HStack gap={2} hAlign="end" vAlign="center" wrap="wrap">
                <Button
                  label="Close Without Cards"
                  variant="secondary"
                  isDisabled={isSubmitting}
                  onClick={() => void handleCommit(false)}
                />
                <Button
                  label={`Commit ${selectedCount} Card${selectedCount === 1 ? "" : "s"} to Deck`}
                  variant="primary"
                  isLoading={isSubmitting}
                  isDisabled={selectedCount === 0}
                  onClick={() => void handleCommit(true)}
                />
              </HStack>
            </VStack>
          </LayoutFooter>
        }
      />
    </Drawer>
  );
}
