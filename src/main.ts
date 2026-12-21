import { createGateway } from "./server.ts";
import { providerConfig } from "./providers.ts";

const port = Number(process.env.PORT || 3000);
const server = createGateway(providerConfig(process.env));
server.listen(port, "127.0.0.1", () => console.info("Gateway listening on http://127.0.0.1:" + port));
