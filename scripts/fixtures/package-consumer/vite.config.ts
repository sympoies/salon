import { mergeConfig } from "vite";
import { consoleViteConfig } from "@agent-console/ui/vite";

const config = consoleViteConfig({ outDir: "dist", appVersion: "0.0.0" });

export default mergeConfig(config, {
  build: { rolldownOptions: { input: ["index.html", "guide/index.html"] } },
});
