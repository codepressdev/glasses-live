import { CAMERA_PAUSED_NOTE } from "@glasses-live/core";

/**
 * The deterministic "model" behind both mock lanes. It answers only from
 * what actually reached it — the transcript, the frame it was given (read
 * from the fixture's JPEG label), the `[camera paused]` note, the sensor
 * JSON and tool results — so a pipeline fault shows up as a wrong answer.
 */
export interface BrainInput {
  userText: string;
  /** Label of the newest frame the model was given for this turn, if any. */
  imageLabel: string | null;
  cameraPaused: boolean;
  /** Raw `[device sensors] {...}` text, if any. */
  sensorsText?: string;
  /** Tool names the model may call. */
  tools: string[];
  /** Tool results already returned in this turn. */
  toolResults: Array<{ name: string; result: unknown }>;
}

export type BrainOutput = { text: string } | { toolCall: { name: string; arguments: Record<string, unknown> } };

export const LONG_ANSWER_TAIL =
  "The main breaker sits at the top and feeds both bus bars. Each branch breaker is labelled with its circuit number. " +
  "The neutral bar runs down the right side and the ground bar sits below it. " +
  "Before touching anything, switch off the main breaker and confirm the panel is dead with a tester. " +
  "Keep one hand behind your back and never work on a wet floor.";

export function think(input: BrainInput): BrainOutput {
  const text = input.userText.toLowerCase();
  const dockTool = input.tools.find((t) => t.endsWith("dock_device"));
  const docked = input.toolResults.find((r) => r.name.endsWith("dock_device"));
  if (/\bdock\b/.test(text) && dockTool && !docked) return { toolCall: { name: dockTool, arguments: {} } };

  const out: string[] = [];
  if (docked) {
    const r = (docked.result ?? {}) as { ok?: boolean; result?: { dock?: string }; dock?: string };
    const where = r.result?.dock ?? r.dock;
    out.push(r.ok === false ? "I could not reach the dock." : `Done, I am docked${where ? ` at the ${where}` : ""}.`);
  }

  const sight = input.imageLabel
    ? `I can see a ${input.imageLabel.replace(" · ", " labelled ")}.`
    : input.cameraPaused
      ? "Your camera is paused, so I cannot see anything right now."
      : null;

  const telemetry = parseSensors(input.sensorsText);
  const robot = telemetry?.robot;

  if (!docked) {
    if (/everything|in detail/.test(text)) {
      out.push(sight ?? "Here is the full rundown.", LONG_ANSWER_TAIL);
    } else if (/look|see|circuit|what is this/.test(text)) {
      out.push(sight ?? "I have no camera view on this device.");
    } else if (/room|battery/.test(text) && robot) {
      out.push(`I am in the ${String(robot.room)} with ${String(robot.battery)} percent battery.`);
    } else if (/hear me/.test(text)) {
      out.push("Yes, I can hear you clearly.");
    } else if (/dinner|cook/.test(text)) {
      out.push("How about a quick vegetable stir fry for dinner?");
    } else if (/how long/.test(text)) {
      out.push("It takes about twenty minutes from start to finish.");
    } else {
      out.push(`You said: ${input.userText}`);
    }
  }
  return { text: out.join(" ") };
}

export function parseSensors(sensorsText: string | undefined): Record<string, Record<string, unknown>> | null {
  if (!sensorsText?.startsWith("[device sensors] ")) return null;
  try {
    const snap = JSON.parse(sensorsText.slice("[device sensors] ".length)) as Record<string, { data?: Record<string, unknown> }>;
    const out: Record<string, Record<string, unknown>> = {};
    for (const [k, v] of Object.entries(snap)) out[k] = v.data ?? {};
    return out;
  } catch {
    return null;
  }
}

export function isCameraPausedNote(text: string): boolean {
  return text === CAMERA_PAUSED_NOTE;
}
