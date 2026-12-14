import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test from "node:test";
import { runCli } from "../apps/cli/src/index.js";

const projectPath = resolve("cli-mobile-package-fixture");
const destinationPath = resolve("cli-mobile-package-fixture.zip");
const validArguments = ["package", projectPath, "--destination", destinationPath, "--version-code", "1"];

test("package requires a project, destination and version code before opening a workspace", async () => {
  const incompleteArguments = [
    ["package"],
    ["package", projectPath],
    ["package", projectPath, "--destination", destinationPath],
    ["package", projectPath, "--version-code", "1"],
    ["package", "--destination", destinationPath, "--version-code", "1"],
  ];
  for (const commandArguments of incompleteArguments) {
    await assert.rejects(runCli(commandArguments), /Usage: dimina-studio package/, JSON.stringify(commandArguments));
  }
});

test("package rejects duplicate options, unknown options and extra positional arguments", async () => {
  for (const optionName of ["--destination", "--version-code", "--version-name", "--output"]) {
    const firstArguments = optionName === "--version-name" || optionName === "--output"
      ? [...validArguments, optionName, "first"]
      : validArguments;
    await assert.rejects(runCli([...firstArguments, optionName, "second"]), /Duplicate package option/, optionName);
  }
  for (const extraArguments of [["--unknown", "value"], ["--destination=other.zip"], ["extra-project"], ["-x"]]) {
    await assert.rejects(runCli([...validArguments, ...extraArguments]), /Unknown package option/, JSON.stringify(extraArguments));
  }
});

test("package rejects absent and empty option values instead of consuming another option", async () => {
  for (const optionName of ["--destination", "--version-code", "--version-name", "--output"]) {
    for (const missingValueArguments of [[], [""], ["--unknown"], ["--output", "build-data"]]) {
      await assert.rejects(
        runCli(["package", projectPath, optionName, ...missingValueArguments]),
        /Missing value for package option/,
        JSON.stringify([optionName, ...missingValueArguments]),
      );
    }
  }
});

test("package only accepts decimal nonnegative int32 version codes and bounded version names", async () => {
  for (const invalidVersionCode of ["-1", "-0", "+1", "1.5", "1e3", "0x10", "2147483648", "9".repeat(400), "NaN", "Infinity", " 1", "1 ", "1\n", "1\r\n"]) {
    await assert.rejects(
      runCli(["package", projectPath, "--destination", destinationPath, "--version-code", invalidVersionCode]),
      /--version-code must be a decimal integer from 0 to 2147483647/,
      invalidVersionCode,
    );
  }
  await assert.rejects(runCli([...validArguments, "--version-name", "a".repeat(101)]), /Invalid package options/);
});

test("package rejects non-ZIP destinations and source destinations before compilation", async () => {
  for (const invalidDestination of [resolve("package.tar"), `${destinationPath}\0`]) {
    await assert.rejects(
      runCli(["package", projectPath, "--destination", invalidDestination, "--version-code", "1"]),
      /--destination must be a valid \.zip file path/,
    );
  }
  for (const versionCode of ["0", "0001", "2147483647"]) {
    await assert.rejects(
      runCli(["package", projectPath, "--destination", join(projectPath, "main", "package.zip"), "--version-code", versionCode]),
      /--destination must be outside the project or inside an excluded directory/,
      versionCode,
    );
  }
});
