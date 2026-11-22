import { Banner } from "@astryxdesign/core/Banner";
import type { KbCallout, KbCalloutSeverity } from "../../../shared/contracts.js";

const SEVERITY_STATUS: Record<
  KbCalloutSeverity,
  "info" | "warning" | "error"
> = {
  note: "info",
  important: "info",
  warning: "warning",
  caution: "error",
};

const SEVERITY_PREFIX: Record<KbCalloutSeverity, string> = {
  note: "Note",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};

export function KbCalloutBanner({ callout }: { callout: KbCallout }) {
  return (
    <Banner
      status={SEVERITY_STATUS[callout.severity]}
      title={`${SEVERITY_PREFIX[callout.severity]}: ${callout.title}`}
      description={callout.body}
      collapsible={false}
    />
  );
}
