import { defineConfig } from "oxfmt";
import ultracite from "ultracite/oxfmt";

const generatedIgnorePatterns = [
  ".output/**",
  ".wxt/**",
  ".vitest/**",
  "docs/**",
];

export default defineConfig({
  ...ultracite,
  ignorePatterns: [...ultracite.ignorePatterns, ...generatedIgnorePatterns],
});
