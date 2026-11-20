import { useEffect, useMemo, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Drawer, DrawerHeader } from "@astryxdesign/core/Drawer";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import {
  HStack,
  Layout,
  LayoutContent,
  LayoutFooter,
  StackItem,
  VStack,
} from "@astryxdesign/core/Layout";
import { Selector } from "@astryxdesign/core/Selector";
import { TextArea } from "@astryxdesign/core/TextArea";
import { useToast } from "@astryxdesign/core/Toast";
import type {
  CardStatus,
  CardType,
  CohortSummary,
  FlashcardDto,
} from "../../shared/contracts.js";
import { createCard, deleteCard, updateCard } from "../api/client.js";

export interface FlashcardEditorDrawerProps {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  mode: "create" | "edit";
  card?: FlashcardDto | null;
  cohorts: CohortSummary[];
  defaultTopicId?: string;
  defaultSubskillId?: string;
  onSaved: () => Promise<void> | void;
}

const CARD_TYPE_OPTIONS: Array<{ value: CardType; label: string }> = [
  { value: "concept", label: "Concept" },
  { value: "why_reasoning", label: "Why / Reasoning" },
  { value: "prediction", label: "Prediction" },
  { value: "misconception_trap", label: "Misconception Trap" },
  { value: "practical", label: "Practical" },
];

const CARD_STATUS_OPTIONS: Array<{ value: CardStatus; label: string }> = [
  { value: "active", label: "Active (in FSRS queue)" },
  { value: "suspended", label: "Suspended" },
  { value: "archived", label: "Archived" },
];

export function FlashcardEditorDrawer({
  isOpen,
  onOpenChange,
  mode,
  card,
  cohorts,
  defaultTopicId,
  defaultSubskillId,
  onSaved,
}: FlashcardEditorDrawerProps) {
  const toast = useToast();

  const [topicId, setTopicId] = useState("");
  const [subskillId, setSubskillId] = useState("");
  const [cardType, setCardType] = useState<CardType>("concept");
  const [status, setStatus] = useState<CardStatus>("active");
  const [front, setFront] = useState("");
  const [back, setBack] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const topicOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const c of cohorts) {
      if (!seen.has(c.topicId)) {
        seen.set(c.topicId, c.topicTitle);
      }
    }
    return Array.from(seen.entries()).map(([value, label]) => ({
      value,
      label,
    }));
  }, [cohorts]);

  const effectiveTopicId = mode === "edit" && card ? card.topicId : topicId;

  const subskillOptions = useMemo(() => {
    return cohorts
      .filter((c) => c.topicId === effectiveTopicId)
      .map((c) => ({
        value: c.subskillId,
        label: `${c.subskillTitle} (${c.level}/${c.targetLevel})`,
      }));
  }, [cohorts, effectiveTopicId]);

  useEffect(() => {
    if (!isOpen) return;
    setFormError(null);
    setConfirmDelete(false);

    if (mode === "edit" && card) {
      setTopicId(card.topicId);
      setSubskillId(card.subskillId);
      setCardType(card.cardType);
      setStatus(card.status);
      setFront(card.front);
      setBack(card.back);
      return;
    }

    const initialTopic =
      defaultTopicId &&
      cohorts.some((c) => c.topicId === defaultTopicId)
        ? defaultTopicId
        : (cohorts[0]?.topicId ?? "");
    const topicSubs = cohorts.filter((c) => c.topicId === initialTopic);
    const initialSub =
      defaultSubskillId &&
      topicSubs.some((c) => c.subskillId === defaultSubskillId)
        ? defaultSubskillId
        : (topicSubs[0]?.subskillId ?? "");

    setTopicId(initialTopic);
    setSubskillId(initialSub);
    setCardType("concept");
    setStatus("active");
    setFront("");
    setBack("");
  }, [isOpen, mode, card, cohorts, defaultTopicId, defaultSubskillId]);

  function handleTopicChange(nextTopicId: string) {
    setTopicId(nextTopicId);
    const matchingSubs = cohorts.filter((c) => c.topicId === nextTopicId);
    setSubskillId(matchingSubs[0]?.subskillId ?? "");
  }

  async function handleSave(addAnother: boolean) {
    if (!subskillId || !front.trim() || !back.trim()) {
      setFormError("Subskill, Front, and Back are required.");
      return;
    }

    setIsSaving(true);
    setFormError(null);
    try {
      if (mode === "create") {
        await createCard({
          topicId: effectiveTopicId,
          subskillId,
          cardType,
          front: front.trim(),
          back: back.trim(),
          status: "active",
        });
        toast({
          body: "Flashcard added to active cohort queue",
          uniqueID: "card-created",
        });
        await onSaved();
        if (addAnother) {
          setFront("");
          setBack("");
        } else {
          onOpenChange(false);
        }
      } else if (card) {
        await updateCard(card.id, {
          subskillId,
          cardType,
          status,
          front: front.trim(),
          back: back.trim(),
        });
        toast({
          body: "Flashcard updated",
          uniqueID: "card-updated",
        });
        onOpenChange(false);
        await onSaved();
      }
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Could not save flashcard";
      setFormError(msg);
      toast({
        type: "error",
        body: msg,
        uniqueID: "card-save-error",
      });
    } finally {
      setIsSaving(false);
    }
  }

  async function handleDelete() {
    if (!card || isSaving) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setIsSaving(true);
    try {
      await deleteCard(card.id);
      toast({
        body: "Flashcard deleted",
        uniqueID: "card-deleted",
      });
      onOpenChange(false);
      await onSaved();
    } catch (err) {
      toast({
        type: "error",
        body:
          err instanceof Error ? err.message : "Could not delete flashcard",
        uniqueID: "card-delete-error",
      });
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <Drawer
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      width={540}
      purpose="form"
      label={mode === "create" ? "Create Flashcard" : "Edit Flashcard"}
    >
      <Layout
        header={
          <DrawerHeader
            title={
              mode === "create"
                ? "New Subskill Flashcard"
                : "Edit Flashcard"
            }
            subtitle={
              mode === "edit" && card
                ? `${card.topicTitle} · ${card.subskillTitle}`
                : "Scoped to an existing topic subskill cohort"
            }
            onOpenChange={onOpenChange}
            hasDivider
          />
        }
        content={
          <LayoutContent padding={4}>
            <VStack gap={4}>
              {formError ? (
                <Banner
                  status="error"
                  collapsible={false}
                  title="Validation error"
                  description={formError}
                />
              ) : null}

              <FormLayout direction="vertical">
                {mode === "create" ? (
                  <Selector
                    label="Topic"
                    options={topicOptions}
                    value={topicId}
                    onChange={handleTopicChange}
                    width="100%"
                    isRequired
                  />
                ) : null}

                <Selector
                  label="Subskill Cohort"
                  options={subskillOptions}
                  value={subskillId}
                  onChange={setSubskillId}
                  width="100%"
                  isRequired
                />

                <Selector
                  label="Card Type"
                  options={CARD_TYPE_OPTIONS}
                  value={cardType}
                  onChange={(val) => setCardType(val as CardType)}
                  width="100%"
                />

                {mode === "edit" ? (
                  <Selector
                    label="Deck Status"
                    options={CARD_STATUS_OPTIONS}
                    value={status}
                    onChange={(val) => setStatus(val as CardStatus)}
                    width="100%"
                  />
                ) : null}

                <TextArea
                  label="Front (Markdown supported)"
                  placeholder="Write the active recall prompt or diagnostic question..."
                  rows={4}
                  value={front}
                  onChange={setFront}
                  width="100%"
                  isRequired
                />

                <TextArea
                  label="Back (Markdown supported)"
                  placeholder="Write the concise answer, core invariant, and any key edge case..."
                  rows={6}
                  value={back}
                  onChange={setBack}
                  width="100%"
                  isRequired
                />
              </FormLayout>
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter hasDivider>
            <HStack gap={2} hAlign="between" vAlign="center" width="100%" wrap="wrap">
              <StackItem>
                {mode === "edit" && card ? (
                  <Button
                    label={confirmDelete ? "Confirm Delete" : "Delete Card"}
                    variant="destructive"
                    isDisabled={isSaving}
                    onClick={() => void handleDelete()}
                  />
                ) : (
                  <Button
                    label="Cancel"
                    variant="ghost"
                    isDisabled={isSaving}
                    onClick={() => onOpenChange(false)}
                  />
                )}
              </StackItem>
              <HStack gap={2}>
                {mode === "create" ? (
                  <Button
                    label="Save & Add Another"
                    variant="secondary"
                    isLoading={isSaving}
                    isDisabled={!subskillId || !front.trim() || !back.trim()}
                    onClick={() => void handleSave(true)}
                  />
                ) : (
                  <Button
                    label="Cancel"
                    variant="secondary"
                    isDisabled={isSaving}
                    onClick={() => onOpenChange(false)}
                  />
                )}
                <Button
                  label={mode === "create" ? "Create Card" : "Save Changes"}
                  variant="primary"
                  isLoading={isSaving}
                  isDisabled={!subskillId || !front.trim() || !back.trim()}
                  onClick={() => void handleSave(false)}
                />
              </HStack>
            </HStack>
          </LayoutFooter>
        }
      />
    </Drawer>
  );
}
