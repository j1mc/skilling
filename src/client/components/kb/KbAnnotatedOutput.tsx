import { Code } from "@astryxdesign/core/Code";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { HStack, VStack } from "@astryxdesign/core/Layout";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import type { KbAnnotatedOutput } from "../../../shared/contracts.js";
import { circledNumber } from "./kbUiHelpers.js";

export function KbAnnotatedOutputView({
  output,
  title = "Expected output",
}: {
  output: KbAnnotatedOutput;
  title?: string;
}) {
  return (
    <VStack gap={2}>
      <CodeBlock
        title={title}
        code={output.text}
        language="plaintext"
        width="100%"
        size="sm"
        hasCopyButton
        isWrapped
      />
      {output.annotations.length > 0 ? (
        <VStack gap={1}>
          {output.annotations.map((ann) => (
            <HStack
              key={`${ann.marker}-${ann.token}`}
              gap={2}
              vAlign="center"
              wrap="wrap"
            >
              <Token
                size="sm"
                color="blue"
                label={`${circledNumber(ann.marker)} ${ann.token}`}
              />
              <Text type="supporting" color="secondary">
                {ann.explanation}
              </Text>
            </HStack>
          ))}
        </VStack>
      ) : null}
    </VStack>
  );
}

export function InlineCodeSnippet({ code }: { code: string }) {
  return <Code size="inherit">{code}</Code>;
}
