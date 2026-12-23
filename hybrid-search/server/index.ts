import { Plugin } from "@opencode/plugin"
import { createRouter } from "./core.js"
// Hybrid Search server plugin. setup runs once per project location, each with its own ctx: nothing here
// may live in module scope, or one project would search through another's connection.

export default Plugin.define({
  id: "hybrid-search",
  async setup(ctx) {
    const { query, providers } = ctx.websearch
    const router = createRouter({ query, providers })
    await ctx.websearch.transform((editor) => {
      editor.add({ id: "hybrid", name: "Hybrid Search", execute: router.execute })
      editor.add({ id: "brave", name: "Brave Search", execute: router.braveExecute })
      editor.default.set("hybrid")
    })
  },
})
