import type { DeviceToolSpec } from "./types";

export const READ_GLASSES_STATUS_TOOL = "read_glasses_status";
export const CAPTURE_LATEST_FRAME_INFO_TOOL = "capture_latest_frame_info";

/** On-device tools the glasses adapter offers to a model. */
export const META_GLASSES_DEVICE_TOOLS: readonly DeviceToolSpec[] = Object.freeze([
  {
    name: READ_GLASSES_STATUS_TOOL,
    description:
      "Read the glasses' current status: connection, battery level and charging, hinge (open/closed), whether they are worn, glasses and phone thermal state, where audio is routed, camera stream state and how old the latest camera frame is.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: CAPTURE_LATEST_FRAME_INFO_TOOL,
    // Metadata only: fresh frames already reach the model as image parts on
    // each user turn, and a base64 JPEG in a text tool result is 70-150 KB,
    // which overflows backend tool-result limits (HTTP 413).
    description:
      "Describe the most recent camera frame from the glasses: size, byte count, capture time and age. The image itself is already attached to the user's message.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
]);
