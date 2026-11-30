import { useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import {
  HStack,
  Layout,
  LayoutContent,
  LayoutFooter,
  VStack,
} from "@astryxdesign/core/Layout";
import { MoreMenu } from "@astryxdesign/core/MoreMenu";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import { BookOpenIcon, TrashIcon } from "@heroicons/react/24/outline";
import { deleteTopic } from "../api/client.js";

export interface DeleteTopicTarget {
  id: string;
  slug?: string;
  title: string;
  ownedKbEntryCount?: number;
}

/** Shared three-dot topic menu offering Knowledgebase navigation and deletion. */
export function TopicActionsMenu({
  topicSlug,
  menuLabel,
  kbLabel = "Open Knowledgebase",
  isDisabled = false,
  onDeleteClick,
}: {
  topicSlug: string;
  menuLabel: string;
  kbLabel?: string;
  isDisabled?: boolean;
  onDeleteClick: () => void;
}) {
  return (
    <MoreMenu
      size="sm"
      label={menuLabel}
      alignment="end"
      presentation="adaptive"
      isDisabled={isDisabled}
      items={[
        {
          label: kbLabel,
          icon: BookOpenIcon,
          href: `/kb/topics/${encodeURIComponent(topicSlug)}`,
        },
        { type: "divider" },
        {
          label: "Delete topic",
          icon: TrashIcon,
          variant: "destructive",
          onClick: onDeleteClick,
        },
      ]}
    />
  );
}

/**
 * Confirmation modal for deleting a topic while preserving its owned
 * Knowledgebase pages by default unless the user opts in to removing them.
 */
export function DeleteTopicDialog({
  topic,
  onOpenChange,
  onDeleted,
}: {
  topic: DeleteTopicTarget | null;
  onOpenChange: (isOpen: boolean) => void;
  onDeleted: (
    topic: DeleteTopicTarget,
    deletedKbEntries: boolean
  ) => void | Promise<void>;
}) {
  const toast = useToast();
  const [deleteKbEntries, setDeleteKbEntries] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  useEffect(() => {
    setDeleteKbEntries(false);
  }, [topic?.id]);

  const ownedKbCount = topic?.ownedKbEntryCount ?? 0;

  async function handleConfirmDelete() {
    if (!topic || isDeleting) return;
    const target = topic;
    const shouldDeleteKb = ownedKbCount > 0 && deleteKbEntries;
    setIsDeleting(true);
    try {
      await deleteTopic(target.id, { deleteKbEntries: shouldDeleteKb });
      const pageWord = ownedKbCount === 1 ? "page" : "pages";
      toast({
        body: shouldDeleteKb
          ? `Deleted "${target.title}" and its Knowledgebase ${pageWord}.`
          : ownedKbCount > 0
            ? `Deleted "${target.title}". Kept ${ownedKbCount} Knowledgebase ${pageWord} in your library.`
            : `Deleted "${target.title}".`,
        uniqueID: `topic-deleted-${target.id}`,
      });
    } catch (err) {
      toast({
        type: "error",
        body: err instanceof Error ? err.message : "Could not delete topic",
        uniqueID: `topic-delete-error-${target.id}`,
      });
      setIsDeleting(false);
      return;
    }
    setIsDeleting(false);
    onOpenChange(false);
    // The topic is already gone; a refresh failure must not read as a failed delete.
    await onDeleted(target, shouldDeleteKb);
  }

  return (
    <Dialog
      isOpen={Boolean(topic)}
      onOpenChange={(open) => {
        if (!isDeleting) onOpenChange(open);
      }}
      width={460}
      purpose={isDeleting ? "required" : "form"}
    >
      <Layout
        header={
          <DialogHeader
            title={topic ? `Delete "${topic.title}"?` : "Delete topic?"}
            subtitle="This action cannot be undone."
            onOpenChange={(open) => {
              if (!isDeleting) onOpenChange(open);
            }}
            hasDivider
          />
        }
        content={
          <LayoutContent>
            <VStack gap={4}>
              <Text type="body">
                This permanently deletes the topic, its Q&amp;A sessions, chat
                history, subskills, misconceptions, flashcards, and pending
                Knowledgebase suggestions.
              </Text>
              {ownedKbCount > 0 ? (
                <CheckboxInput
                  label={`Also delete ${ownedKbCount} topic Knowledgebase ${
                    ownedKbCount === 1 ? "page" : "pages"
                  }`}
                  description="Leave unchecked to keep Concepts and Tasks in your Knowledgebase library. Shared References and Glossary entries are always kept."
                  value={deleteKbEntries}
                  onChange={(checked) => setDeleteKbEntries(checked)}
                  isDisabled={isDeleting}
                />
              ) : (
                <Text type="supporting" color="secondary">
                  Any shared References and Glossary entries linked to this
                  topic will remain in your Knowledgebase.
                </Text>
              )}
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter hasDivider>
            <HStack gap={2} hAlign="end">
              <Button
                label="Cancel"
                variant="secondary"
                isDisabled={isDeleting}
                onClick={() => onOpenChange(false)}
              />
              <Button
                label={isDeleting ? "Deleting..." : "Delete Topic"}
                variant="destructive"
                isLoading={isDeleting}
                isDisabled={isDeleting || !topic}
                onClick={() => void handleConfirmDelete()}
              />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
