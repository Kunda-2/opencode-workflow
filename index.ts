import { Plugin } from "@opencode/plugin"
import { register } from "./src/register"

export default Plugin.define({
  id: "workflow",
  setup: register,
})
