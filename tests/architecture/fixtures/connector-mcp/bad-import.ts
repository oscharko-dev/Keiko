// The standalone composition cannot depend on the product host, model runtime or raw egress.
import "../../../../packages/keiko-server/src/index.js";
import "@oscharko-dev/keiko-model-gateway/internal/http";
import "node:https";
