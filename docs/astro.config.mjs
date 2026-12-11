/*
 * Copyright (c) 2026 Nathan Keynes <nkeynes@deadcoderemoval.net>
 *
 * This file is part of Fabr.
 *
 * Fabr is free software: you can redistribute it and/or modify it under the
 * terms of the GNU General Public License as published by the Free Software
 * Foundation, either version 3 of the License, or (at your option) any later
 * version.
 *
 * Fabr is distributed in the hope that it will be useful, but WITHOUT ANY
 * WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
 * FOR A PARTICULAR PURPOSE. See the GNU General Public License for more
 * details.
 *
 * You should have received a copy of the GNU General Public License along with
 * Fabr. If not, see <https://www.gnu.org/licenses/>.
 */

// @ts-check
import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import fs from "node:fs";

// The generated reference pages, by sidebar section (see docs/BUILD.fabr's
// `reference_docs`): absent where the site is built without them.
const manifest = new URL("./reference-pages.json", import.meta.url);
/** @type {{ section: string; label: string; link: string }[]} */
const generatedPages = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, "utf8")) : [];

/** The sidebar entries of the generated pages listed under `section`. */
function generated(section) {
  return generatedPages.filter(page => page.section === section).map(({ label, link }) => ({ label, link }));
}

// Fabr's own documentation site. Built by fabr itself (`fabr build docs`), not
// yarn/npm: the astro CLI is wrapped as an opaque passthrough target — see
// PROJECT.fabr's `docs_build_tool` / `docs` targets.
export default defineConfig({
  site: "https://fabr.build",
  integrations: [
    starlight({
      title: "Fabr",
      description: "A dataflow-based build tool for fast, accurate, deterministic builds.",
      customCss: ["./src/styles/theme.css"],
      logo: {
        light: "./src/assets/fabr-mark-light.svg",
        dark: "./src/assets/fabr-mark-dark.svg",
      },
      // IBM Plex Sans/Mono are the design's typefaces, wired in as the site's
      // --sl-font / --sl-font-mono by theme.css.
      head: [
        { tag: "link", attrs: { rel: "preconnect", href: "https://fonts.googleapis.com" } },
        {
          tag: "link",
          attrs: { rel: "preconnect", href: "https://fonts.gstatic.com", crossorigin: true },
        },
        {
          tag: "link",
          attrs: {
            rel: "stylesheet",
            href: "https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600;700&display=swap",
          },
        },
      ],
      social: [{ icon: "github", label: "GitHub", href: "https://github.com/fabr/fabr" }],
      // The header's right-hand slot carries the section nav ahead of the social
      // icons — see src/components/HeaderNav.astro.
      components: { SocialIcons: "./src/components/HeaderNav.astro" },
      sidebar: [
        { label: "Introduction", link: "/introduction/" },
        {
          label: "Quick start",
          items: [
            { label: "JavaScript / TypeScript", link: "/quickstart-js/" },
            { label: "Java", link: "/quickstart-java/" },
            { label: "Go", link: "/quickstart-go/" },
          ],
        },
        {
          label: "Guides",
          items: [
            { label: "Conceptual model", link: "/guides/concepts" },
            { label: "Projects with several packages", link: "/guides/multi-package/" },
            { label: "Migrating an npm, Yarn or pnpm project", link: "/guides/migrating-js/" },
            { label: "Migrating a Maven or Gradle project", link: "/guides/migrating-java/" },
            { label: "Running your own tools", link: "/guides/tools/" },
            { label: "Watch mode & dev servers", link: "/guides/watch/" },
            { label: "VS Code support", link: "/guides/vscode/" },
            { label: "Continuous integration", link: "/guides/ci/" },
            { label: "Auditing dependencies", link: "/guides/auditing/" },
            { label: "Writing your own rules", link: "/guides/rules/" },
          ],
        },
        {
          label: "Examples",
          items: [
            { label: "Spring Boot with a React front end", link: "/examples/spring-boot-react/" },
          ],
        },
        {
          label: "Reference",
          items: [
            { label: "Command line", link: "/reference/command-line/" },
            { label: "Language syntax", link: "/reference/syntax/" },
            { label: "The fabr socket", link: "/reference/fabr-socket/" },
            ...generated("Reference"),
          ],
        },
        {
          label: "JavaScript reference",
          items: [
            { label: "Dependencies", link: "/reference/js/dependencies/" },
            { label: "Module resolution", link: "/reference/js/module-resolution/" },
            { label: "TypeScript compilation", link: "/reference/js/typescript/" },
            { label: "Stylesheets", link: "/reference/js/stylesheets/" },
            { label: "Testing", link: "/reference/js/testing/" },
            { label: "Browser tests", link: "/reference/js/browser-testing/" },
            { label: "Bundling", link: "/reference/js/bundling/" },
            { label: "Publishing packages", link: "/reference/js/publishing/" },
            ...generated("JavaScript reference"),
          ],
        },
        {
          label: "Java reference",
          items: [
            { label: "Dependencies", link: "/reference/java/dependencies/" },
            { label: "Compiling", link: "/reference/java/compiling/" },
            { label: "Testing", link: "/reference/java/testing/" },
            { label: "Running programs", link: "/reference/java/running/" },
            { label: "Packaging", link: "/reference/java/packaging/" },
            { label: "Publishing", link: "/reference/java/publishing/" },
            ...generated("Java reference"),
          ],
        },
        {
          label: "Go reference",
          items: [
            { label: "Dependencies", link: "/reference/go/dependencies/" },
            { label: "Building and running", link: "/reference/go/building/" },
            { label: "Testing", link: "/reference/go/testing/" },
            ...generated("Go reference"),
          ],
        },
        {
          label: "Container reference",
          items: [
            { label: "Building images", link: "/reference/container/images/" },
            { label: "Registries", link: "/reference/container/registries/" },
            { label: "Running containers", link: "/reference/container/running/" },
            ...generated("Container reference"),
          ],
        },
        {
          label: "AWS reference",
          items: [
            { label: "Accounts and credentials", link: "/reference/aws/accounts/" },
            { label: "Amazon S3", link: "/reference/aws/s3/" },
            { label: "SSM Parameter Store", link: "/reference/aws/ssm/" },
            { label: "AWS Secrets Manager", link: "/reference/aws/secretsmanager/" },
            { label: "Amazon ECR", link: "/reference/aws/ecr/" },
            { label: "AWS CodeArtifact", link: "/reference/aws/codeartifact/" },
            ...generated("AWS reference"),
          ],
        },
        {
          label: "Developer docs",
          items: [
            { label: "Writing a plugin", link: "/developer/writing-a-plugin/" },
            { label: "Plugin reference", link: "/developer/plugins/" },
          ],
        },
        { label: "Known limitations", link: "/known-limitations/" },
        { label: "Release notes", link: "/release-notes/" },
        { label: "Getting involved", link: "/contributing/" },
      ],
    }),
  ],
});
