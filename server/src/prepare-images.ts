// SPDX-License-Identifier: AGPL-3.0-only
// Get the browser and the search engine onto this machine before anybody needs them.
//   node server/src/prepare-images.ts
// For hosting scripts that prepare a server ahead of its first person. It needs Docker only: no
// workspace, no vault key. Without it the app does the same by itself while people already wait.
import { pathToFileURL } from "node:url";
import { DockerBrowserBackend } from "./browser/docker.ts";
import { SearxngContainer } from "./websearch.ts";

export async function prepareImages(
  parts: Record<string, () => Promise<unknown>> = {
    browser: () => new DockerBrowserBackend({ scope: "prepare" }).buildImages({ lowPriority: false }),
    search: () => new SearxngContainer("prepare").prepare(),
  },
): Promise<string[]> {
  const failed: string[] = [];
  // one after another: a small server builds the agents at this time too
  for (const [name, run] of Object.entries(parts)) {
    try {
      await run();
      console.log(`${name}: ready`);
    } catch (e) {
      failed.push(name);
      console.error(`${name}: ${String((e as Error).message).slice(0, 300)}`);
    }
  }
  return failed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit((await prepareImages()).length ? 1 : 0);
