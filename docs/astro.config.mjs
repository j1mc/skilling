import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";

export default defineConfig({
  site: "https://j1mc.github.io",
  base: "/skilling",
  integrations: [
    starlight({
      title: "Skilling",
      description:
        "Personal Socratic tutoring, FSRS flashcards, and Knowledgebase reference documentation.",
      social: [
        {
          icon: "github",
          label: "GitHub",
          href: "https://github.com/j1mc/skilling",
        },
      ],
      sidebar: [
        {
          label: "Getting Started",
          items: [
            {
              label: "Study Workflow Overview",
              slug: "getting-started/overview",
            },
          ],
        },
        {
          label: "Deployment",
          items: [
            {
              label: "Local Development & Self-Hosting",
              slug: "deployment/local",
            },
            {
              label: "AWS Serverless Production",
              slug: "deployment/aws",
            },
          ],
        },
        {
          label: "Guides",
          items: [
            {
              label: "Models, Providers & Credentials",
              slug: "guides/models-and-providers",
            },
          ],
        },
        {
          label: "Reference",
          items: [
            {
              label: "Architecture & Operations",
              slug: "reference/architecture-and-operations",
            },
          ],
        },
      ],
    }),
  ],
});
