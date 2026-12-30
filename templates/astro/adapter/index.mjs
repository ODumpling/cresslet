// Astro's adapter for Cresslet: `astro build` writes dist/client (static files) and dist/server/entry.mjs, whose default
// export is the `{ fetch }` handler Cresslet runs (./server.mjs). cresslet.json `build` points at both.
export default function cressletAdapter() {
  return {
    name: "cresslet",
    hooks: {
      "astro:config:done": ({ setAdapter }) => {
        setAdapter({
          name: "cresslet",
          entrypointResolution: "auto",
          serverEntrypoint: new URL("./server.mjs", import.meta.url),
          adapterFeatures: { buildOutput: "server" },
          supportedAstroFeatures: { serverOutput: "stable", hybridOutput: "stable", staticOutput: "stable" },
        });
      },
    },
  };
}
