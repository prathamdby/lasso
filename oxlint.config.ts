import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";
import solid from "ultracite/oxlint/solid";
import vitest from "ultracite/oxlint/vitest";

const generatedIgnorePatterns = [
  ".output/**",
  ".wxt/**",
  ".vitest/**",
  "docs/**",
];

export default defineConfig({
  env: core.env,
  extends: [core, solid, vitest],
  ignorePatterns: [...core.ignorePatterns, ...generatedIgnorePatterns],
});
