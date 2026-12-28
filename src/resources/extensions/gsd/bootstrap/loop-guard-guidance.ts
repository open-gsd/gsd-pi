// The guard appends one of these instructions. The auto hook replaces the
// entire instruction with the recovery path, including any advice about saves.
const read = "Do not call this tool again now. Use its last result. Other tools stay open.";

export const INTERACTIVE_LOOP_GUIDANCE = {
  read,
  sessionRead: read + ' If a save failed with "stale view", send that save again now. Otherwise answer in text.',
  identical: "Do not retry this tool or call other tools this turn — stop and respond to the user in text.",
  repeated: "Do not retry this tool or pivot to other tools this turn — stop and respond to the user in text.",
};
