import path from "node:path";
import { fileURLToPath } from "node:url";
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";

it("imports only the public SDK and declared packages", () => {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const scan = experimental_scanPublicSdkOnly(root, { allow: [/^react$/, /^sonner$/, /^better-sqlite3$/, /^vitest(\/config)?$/, /^@testing-library\/react$/] });
  expect(scan.violations).toEqual([]);
  expect(scan.privateDependencies).toEqual([]);
  expect(scan.files).toEqual(expect.arrayContaining(["server.ts", "host.ts", "app.tsx", "ui/MediaViewer.tsx"]));
});
