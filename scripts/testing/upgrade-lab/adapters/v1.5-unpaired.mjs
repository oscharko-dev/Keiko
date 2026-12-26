// Upgrade lab (#4956): Keiko 1.5.15. The launcher secret still travels in the environment (the
// standard-input channel came with 1.5.16), and BFF routes did not yet require a paired browser
// (#4673): the bench pairs where the endpoint answers and records which way it went. Knowledge
// Pods still live in the older "Local Knowledge" window, and Settings › Models shows one card for
// the gateway and its models.
import * as localKnowledge from "./local-knowledge-ui.mjs";
import * as modelCard from "./model-card-ui.mjs";
import { STORE_DAMAGE } from "./store-damage.mjs";
import * as workspace from "./workspace-ui.mjs";

export default Object.freeze({
  id: "v1.5-unpaired",
  range: Object.freeze({ from: "1.5.15", below: "1.5.16" }),
  secretChannel: "env",
  pairingRequired: false,
  missing: Object.freeze({}),
  // Its window functions seed and read; using every item needs a newer version's interface.
  usableAsTarget: false,
  ui: Object.freeze({ ...workspace, ...localKnowledge, ...modelCard }),
  damage: STORE_DAMAGE,
});
