import {
  AnthropicVisionAdapter,
  ComposedTurnDriver,
  LiveDeviceSession,
  OpenAIRealtimeDriver,
  OpenAISpeechTts,
  OpenAITranscribeStt,
  type HostTool,
  type ModelDriver,
} from "@glasses-live/core";
import { ExamplePinAdapter, type PinSdk } from "./minimal-adapter.js";

/** Lane A: one native speech-to-speech model. */
export function realtimeDriver(openaiKey: string): ModelDriver {
  return new OpenAIRealtimeDriver({ apiKey: openaiKey });
}

/** Lane B: VAD → STT → vision LLM → clause-chunked TTS. Swap the `llm` for any provider. */
export function composedDriver(keys: { openai: string; anthropic: string }): ModelDriver {
  return new ComposedTurnDriver({
    stt: new OpenAITranscribeStt({ apiKey: keys.openai }),
    llm: new AnthropicVisionAdapter({ apiKey: keys.anthropic }),
    tts: new OpenAISpeechTts({ apiKey: keys.openai }),
  });
}

/** App tools are offered to the model as `app__<name>`, next to the device's `device__<name>` tools. */
const appTools: HostTool[] = [
  {
    name: "add_note",
    description: "Save a short note for the user.",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    execute: async (args) => ({ saved: typeof args.text === "string" }),
  },
];

/** The adapter is all a new device needs: VAD, barge-in, frames, tools and disclosure come from the session. */
export async function startPinSession(sdk: PinSdk, driver: ModelDriver): Promise<LiveDeviceSession> {
  const session = new LiveDeviceSession({ adapter: new ExamplePinAdapter(sdk), driver, hostTools: appTools });
  session.onEvent((message) => {
    if (message.type === "transcript" && message.final) console.log(`${message.role}: ${message.text}`);
  });
  await session.connect();
  await session.start(); // only after an explicit user action
  return session;
}
