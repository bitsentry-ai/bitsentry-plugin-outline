import js from "@eslint/js";
import { createPluginEslintConfig } from "@bitsentry/plugin-sdk/eslint";
import globals from "globals";

export default [
  ...createPluginEslintConfig({
    tsconfigRootDir: import.meta.dirname,
    ignores: ["build/**"],
  }),
  {
    ...js.configs.recommended,
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: globals.node,
    },
    rules: {
      ...js.configs.recommended.rules,
      "no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
    },
  },
];
