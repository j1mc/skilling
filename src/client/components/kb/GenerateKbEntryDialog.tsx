import { useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from "@astryxdesign/core/Layout";
import { Selector, type SelectorOptionType } from "@astryxdesign/core/Selector";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useToast } from "@astryxdesign/core/Toast";
import type {
  KbEntryPageResponse,
  KbEntrySubtype,
  KbEntryType,
} from "../../../shared/contracts.js";
import { generateKbEntry } from "../../api/client.js";

const TYPE_OPTIONS: SelectorOptionType[] = [
  { value: "concept", label: "Concept (explain how something works)" },
  { value: "task", label: "Task (step-by-step walkthrough)" },
  { value: "reference", label: "Reference (shared command / config / lookup)" },
  { value: "glossary", label: "Glossary (shared term definition)" },
];

const TASK_SUBTYPE_OPTIONS: SelectorOptionType[] = [
  { value: "troubleshooting", label: "Troubleshooting (symptom & branches)" },
  { value: "procedure", label: "Procedure (linear how-to setup)" },
];

const REF_SUBTYPE_OPTIONS: SelectorOptionType[] = [
  { value: "command", label: "Command (man-page style)" },
  { value: "config_file", label: "Config file" },
  { value: "lookup_table", label: "Lookup table" },
];

export function GenerateKbEntryDialog({
  isOpen,
  onOpenChange,
  topics,
  defaultTopicId,
  defaultSubskillId,
  onGenerated,
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  topics: Array<{ id: string; title: string }>;
  defaultTopicId?: string | null;
  defaultSubskillId?: string | null;
  onGenerated: (res: KbEntryPageResponse) => void;
}) {
  const toast = useToast();
  const [entryType, setEntryType] = useState<KbEntryType>("reference");
  const [subtype, setSubtype] = useState<KbEntrySubtype>("command");
  const [topicId, setTopicId] = useState<string>(defaultTopicId ?? "");
  const [title, setTitle] = useState("");
  const [focusPrompt, setFocusPrompt] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setTopicId(defaultTopicId ?? topics[0]?.id ?? "");
    }
  }, [isOpen, defaultTopicId, topics]);

  function handleTypeChange(next: string) {
    const typed = next as KbEntryType;
    setEntryType(typed);
    if (typed === "task") setSubtype("troubleshooting");
    if (typed === "reference") setSubtype("command");
  }

  const needsTopic = entryType === "task" || entryType === "concept";
  const topicOptions: SelectorOptionType[] = [
    ...(!needsTopic ? [{ value: "", label: "Shared library (no topic)" }] : []),
    ...topics.map((t) => ({ value: t.id, label: t.title })),
  ];

  async function handleSubmit() {
    if (!title.trim()) return;
    if (needsTopic && !topicId) {
      toast({
        type: "error",
        body: "Select a study topic for Tasks and Concepts.",
        uniqueID: "kb-gen-missing-topic",
      });
      return;
    }
    setIsSubmitting(true);
    try {
      const effectiveSubtype =
        entryType === "task" || entryType === "reference" ? subtype : null;
      const res = await generateKbEntry({
        entryType,
        subtype: effectiveSubtype,
        title: title.trim(),
        topicId: topicId || null,
        subskillIds:
          defaultSubskillId && topicId === defaultTopicId
            ? [defaultSubskillId]
            : undefined,
        focusPrompt: focusPrompt.trim() || undefined,
      });
      setTitle("");
      setFocusPrompt("");
      onOpenChange(false);
      onGenerated(res);
    } catch (err) {
      toast({
        type: "error",
        body:
          err instanceof Error
            ? err.message
            : "Could not generate Knowledgebase page",
        uniqueID: "kb-gen-error",
      });
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <Dialog
      isOpen={isOpen}
      onOpenChange={(open) => {
        if (!isSubmitting) onOpenChange(open);
      }}
      width={540}
      purpose="form"
    >
      <Layout
        header={
          <DialogHeader
            title="Generate Knowledgebase Page"
            subtitle="Created with Claude Sonnet and published directly"
            onOpenChange={(open) => {
              if (!isSubmitting) onOpenChange(open);
            }}
            hasDivider
          />
        }
        content={
          <LayoutContent>
            <VStack gap={3}>
              <FormLayout>
                <Selector
                  label="Page type"
                  options={TYPE_OPTIONS}
                  value={entryType}
                  onChange={handleTypeChange}
                  width="100%"
                />

                {entryType === "task" ? (
                  <Selector
                    label="Task kind"
                    options={TASK_SUBTYPE_OPTIONS}
                    value={subtype}
                    onChange={(v) => setSubtype(v as KbEntrySubtype)}
                    width="100%"
                  />
                ) : null}

                {entryType === "reference" ? (
                  <Selector
                    label="Reference kind"
                    options={REF_SUBTYPE_OPTIONS}
                    value={subtype}
                    onChange={(v) => setSubtype(v as KbEntrySubtype)}
                    width="100%"
                  />
                ) : null}

                {topicOptions.length > 0 ? (
                  <Selector
                    label={needsTopic ? "Study topic" : "Context topic (optional)"}
                    options={topicOptions}
                    value={topicId}
                    onChange={setTopicId}
                    width="100%"
                  />
                ) : null}

                <TextInput
                  label="Title"
                  value={title}
                  onChange={setTitle}
                  placeholder={
                    entryType === "reference"
                      ? "e.g. ip-route(8) or /etc/resolv.conf"
                      : entryType === "task"
                        ? "e.g. Fix a host that can reach the LAN but not the internet"
                        : entryType === "concept"
                          ? "e.g. How Linux chooses a route"
                          : "e.g. Longest prefix match"
                  }
                  width="100%"
                />

                <TextArea
                  label="Focus notes (optional)"
                  value={focusPrompt}
                  onChange={setFocusPrompt}
                  rows={3}
                  placeholder="Optional symptom, distro/version, or flags to emphasize..."
                  width="100%"
                />
              </FormLayout>
              <Text type="supporting" color="secondary">
                References and Glossary entries are stored in the shared library so all study topics link to one canonical page.
              </Text>
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter hasDivider>
            <HStack gap={2} hAlign="end">
              <Button
                label="Cancel"
                variant="secondary"
                isDisabled={isSubmitting}
                onClick={() => onOpenChange(false)}
              />
              <Button
                label={isSubmitting ? "Generating..." : "Generate Page"}
                variant="primary"
                isDisabled={isSubmitting || !title.trim()}
                onClick={() => void handleSubmit()}
              />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
