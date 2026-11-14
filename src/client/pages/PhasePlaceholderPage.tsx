import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon, type IconType } from "@astryxdesign/core/Icon";
import {
  HStack,
  Layout,
  LayoutContent,
  LayoutHeader,
  StackItem,
  VStack,
} from "@astryxdesign/core/Layout";
import { Text } from "@astryxdesign/core/Text";

interface PhasePlaceholderPageProps {
  title: string;
  subtitle: string;
  phaseLabel: string;
  description: string;
  icon: IconType;
}

export function PhasePlaceholderPage({
  title,
  subtitle,
  phaseLabel,
  description,
  icon,
}: PhasePlaceholderPageProps) {
  return (
    <Layout
      height="fill"
      contentWidth={1200}
      header={
        <LayoutHeader hasDivider>
          <HStack gap={4} vAlign="center">
            <StackItem size="fill">
              <VStack gap={1}>
                <Heading level={1}>{title}</Heading>
                <Text type="supporting" color="secondary">
                  {subtitle}
                </Text>
              </VStack>
            </StackItem>
            <Button label="Back to Today" variant="secondary" href="/" />
          </HStack>
        </LayoutHeader>
      }
      content={
        <LayoutContent padding={6}>
          <EmptyState
            title={`${title} (${phaseLabel})`}
            description={description}
            icon={<Icon icon={icon} size="lg" />}
            actions={
              <>
                <Button label="Back to Today" variant="secondary" href="/" />
                <Button label="Configure AI Settings" variant="primary" href="/settings" />
              </>
            }
          />
        </LayoutContent>
      }
    />
  );
}
