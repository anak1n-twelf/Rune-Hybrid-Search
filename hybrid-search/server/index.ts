import { Plugin } from "@opencode/plugin"
import { createRouter } from "./core.js"
// Hybrid Search server plugin.

let wsQuery: ((args: { query: string; providerID?: string }) => Promise<any>) | undefined
let wsProviders: (() => Promise<any>) | undefined

export default Plugin.define({
  id: "hybrid-search",
  async setup(ctx) {
    wsQuery = ctx.websearch.query
    wsProviders = ctx.websearch.providers
    const router = createRouter({
      query: (args) => {
        if (!wsQuery) throw new Error("websearch.query is not available")
        return wsQuery(args)
      },
      providers: () => (wsProviders ? wsProviders() : undefined),
    })
    await ctx.websearch.transform((editor) => {
      editor.add({ id: "hybrid", name: "Hybrid Search", execute: router.execute })
      editor.add({ id: "brave", name: "Brave Search", execute: router.braveExecute })
      editor.default.set("hybrid")
    })
  },
})
