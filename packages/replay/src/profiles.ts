import type { DeviceCapabilities, LiveDeviceKind } from "@glasses-live/core";

export const PROFILE_IDS = ["glasses", "audio-only", "sensor-tool"] as const;
export type ProfileId = (typeof PROFILE_IDS)[number];

export interface SimulatedToolEffect {
  /** Result returned to the model. */
  result: Record<string, unknown>;
  /** Simulated actuation time. */
  latencyMs: number;
  /** Telemetry the device publishes once the action completes. */
  telemetry?: { key: string; data: Record<string, unknown> };
}

export interface DeviceProfile {
  id: ProfileId;
  kind: LiveDeviceKind;
  name: string;
  capabilities: DeviceCapabilities;
  /** Behaviour of the simulated hardware for each device tool. */
  tools: Record<string, SimulatedToolEffect>;
}

export const DEVICE_PROFILES: Record<ProfileId, DeviceProfile> = {
  glasses: {
    id: "glasses",
    kind: "glasses",
    name: "Simulated camera glasses",
    capabilities: { audioIn: true, audioOut: true, videoIn: true, sensorIn: false },
    tools: {},
  },
  "audio-only": {
    id: "audio-only",
    kind: "audio",
    name: "Simulated audio pin",
    capabilities: { audioIn: true, audioOut: true, videoIn: false, sensorIn: false },
    tools: {},
  },
  "sensor-tool": {
    id: "sensor-tool",
    kind: "robot",
    name: "Simulated home robot",
    capabilities: {
      audioIn: true,
      audioOut: true,
      videoIn: false,
      sensorIn: true,
      deviceTools: [
        {
          name: "dock_device",
          description: "Drive the robot back to its charging dock.",
          parameters: { type: "object", properties: {}, additionalProperties: false },
        },
      ],
    },
    tools: {
      dock_device: {
        latencyMs: 300,
        result: { docked: true, dock: "kitchen dock" },
        telemetry: { key: "robot", data: { room: "kitchen", battery: 82, docked: true } },
      },
    },
  },
};

export function isProfileId(v: string): v is ProfileId {
  return (PROFILE_IDS as readonly string[]).includes(v);
}
