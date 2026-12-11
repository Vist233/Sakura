import { defineConfig } from "vitest/config";

// The public offline suites check packages and repository rules:
//   unit      one package at a time, in packages/<name>/test
//   contract  one suite run against every implementation of an interface (*.contract.test.ts)
//   tools     dev tooling: repo-wide checks (scripts/test)
const shared = { testTimeout: 20_000, setupFiles: ["scripts/test/isolate-jobs.ts"] };
export default defineConfig({
  test: {
    projects: [
      { test: { ...shared, name: "unit", include: ["packages/**/test/**/*.test.ts"], exclude: ["**/*.contract.test.ts", "**/*.perf.test.ts", "**/node_modules/**"] } },
      { test: { ...shared, name: "contract", include: ["packages/**/test/**/*.contract.test.ts"] } },
      { test: { ...shared, name: "tools", include: ["scripts/test/**/*.test.ts"] } },
      // speed and memory: budgets that are about ten times what a quiet machine measures, so only a change that makes something an order of magnitude worse fails; not in the
      // default run (the load of the machine would make them flaky, and a run of the tests of one package must not start them): only with PERF=1, as `npm run test:perf` does; the release tier
      { test: { ...shared, name: "perf", testTimeout: 180_000, include: process.env.PERF ? ["packages/**/test/**/*.perf.test.ts"] : [], fileParallelism: false, pool: "forks", poolOptions: { forks: { execArgv: ["--expose-gc"], singleFork: true } } } },
    ],
  },
});
