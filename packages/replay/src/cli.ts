#!/usr/bin/env node
import { realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Lane } from "@glasses-live/core";
import { PROVIDER_CHOICES, type ProviderChoice } from "./live.js";
import { isProfileId, PROFILE_IDS, type ProfileId } from "./profiles.js";
import { formatLine, renderReport, summarize } from "./report.js";
import { runMatrix, type RunResult } from "./runner.js";
import { listScenarios, loadScenario } from "./scenario.js";

export const LIVE_SCENARIOS = ["scene-change", "non-glasses-devices"];
export const LIVE_PROVIDERS: Array<Exclude<ProviderChoice, "mock">> = ["openai", "anthropic", "gemini"];

const HELP = `glasses-live-replay — hardware-free end-to-end replays

Usage:
  glasses-live-replay <scenario.yaml | name | all> [options]
  glasses-live-replay live [--report replay-live-report.md]
  glasses-live-replay --list

Options:
  --device-profile <p>  glasses | audio-only | sensor-tool (default: every profile the scenario covers)
  --lane <l>            realtime | composed (default: both)
  --provider <p>        mock | openai | anthropic | gemini (default: mock).
                        Anything but mock calls the real model with simulated input; keys come from the
                        environment (OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY).
  --freeze-frames       Fault injection: the camera freezes at the first scene change.
  --report <file>       Also write a Markdown report.
  --expect-failure      Exit 0 only if at least one run fails (for negative tests in CI).

Commands:
  live                  Smoke matrix: ${LIVE_SCENARIOS.join(", ")} × {${LIVE_PROVIDERS.join(", ")}} × {realtime, composed}.
                        Rows whose key is missing are reported as "Could not verify", never guessed.

Built-in scenarios: ${listScenarios().join(", ")}
Exit status: 0 all runs passed (or could not verify), 1 a run failed, 2 usage error.
`;

export interface CliArgs {
  target: string | null;
  live: boolean;
  list: boolean;
  help: boolean;
  profile?: ProfileId;
  lane?: Lane;
  provider: ProviderChoice;
  freezeFrames: boolean;
  report?: string;
  expectFailure: boolean;
}

export function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = { target: null, live: false, list: false, help: false, provider: "mock", freezeFrames: false, expectFailure: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    switch (a) {
      case "-h":
      case "--help":
        args.help = true;
        break;
      case "--list":
        args.list = true;
        break;
      case "--device-profile": {
        const v = value();
        if (!isProfileId(v)) throw new Error(`--device-profile must be one of ${PROFILE_IDS.join(", ")}`);
        args.profile = v;
        break;
      }
      case "--lane": {
        const v = value();
        if (v !== "realtime" && v !== "composed") throw new Error("--lane must be realtime or composed");
        args.lane = v;
        break;
      }
      case "--provider": {
        const v = value();
        if (!(PROVIDER_CHOICES as readonly string[]).includes(v)) throw new Error(`--provider must be one of ${PROVIDER_CHOICES.join(", ")}`);
        args.provider = v as ProviderChoice;
        break;
      }
      case "--freeze-frames":
        args.freezeFrames = true;
        break;
      case "--report":
        args.report = value();
        break;
      case "--expect-failure":
        args.expectFailure = true;
        break;
      default:
        if (a.startsWith("-")) throw new Error(`Unknown option: ${a}`);
        if (args.target) throw new Error(`Only one scenario argument is allowed (got ${args.target} and ${a})`);
        if (a === "live") args.live = true;
        else args.target = a;
    }
  }
  return args;
}

export async function runCli(argv: string[], out: (line: string) => void = (l) => process.stdout.write(`${l}\n`)): Promise<number> {
  let args: CliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    out(`${(err as Error).message}\n\n${HELP}`);
    return 2;
  }
  if (args.help || (!args.target && !args.live && !args.list)) {
    out(HELP);
    return args.help ? 0 : 2;
  }
  if (args.list) {
    for (const name of listScenarios()) {
      const s = loadScenario(name);
      out(`${name.padEnd(22)} ${s.transport.padEnd(7)} ${s.runs.map((r) => r.profile).join(", ")}`);
    }
    return 0;
  }

  const results: RunResult[] = [];
  const onResult = (r: RunResult) => {
    results.push(r);
    out(formatLine(r));
  };
  try {
    if (args.live) {
      for (const name of LIVE_SCENARIOS) {
        const scenario = loadScenario(name);
        for (const provider of LIVE_PROVIDERS) {
          for (const lane of ["realtime", "composed"] as const) {
            await runMatrix(scenario, { provider, lane, ...(args.profile ? { profile: args.profile } : {}), onResult });
          }
        }
      }
      args.report ??= "replay-live-report.md";
    } else {
      const names = args.target === "all" ? listScenarios() : [args.target as string];
      for (const name of names) {
        const scenario = loadScenario(name);
        if (args.target === "all" && args.profile && !scenario.runs.some((r) => r.profile === args.profile)) continue;
        await runMatrix(scenario, {
          provider: args.provider,
          freezeFrames: args.freezeFrames,
          ...(args.profile ? { profile: args.profile } : {}),
          ...(args.lane ? { lane: args.lane } : {}),
          onResult: (r) => onResult(r),
        });
      }
    }
  } catch (err) {
    out(`error: ${(err as Error).message}`);
    return 2;
  }

  const s = summarize(results);
  out(`\n${s.pass} passed, ${s.fail} failed, ${s.notVerified} could not verify`);
  if (args.report) {
    writeFileSync(args.report, renderReport(results, { live: args.live || args.provider !== "mock" }));
    out(`report: ${args.report}`);
  }
  if (args.expectFailure) {
    out(s.fail > 0 ? "expected failure observed" : "expected a failure, but every run passed");
    return s.fail > 0 ? 0 : 1;
  }
  return s.fail > 0 ? 1 : 0;
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
