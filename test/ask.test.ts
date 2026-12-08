import { expect, test } from "bun:test"
import { normalizeModel, parseRoles } from "../src/ask"

test("parseRoles reads pairs and rejects malformed entries", () => {
  expect(parseRoles("review=p/reasoner, plan=p/planner\n")).toEqual({ review: "p/reasoner", plan: "p/planner" })
  expect(parseRoles("")).toEqual({})
  expect(() => parseRoles("review")).toThrow()
  expect(() => parseRoles("review=nope")).toThrow()
})

test("normalizeModel collapses a doubled provider and keeps the variant", () => {
  expect(normalizeModel("a/a/m")).toBe("a/m")
  expect(normalizeModel("a/m")).toBe("a/m")
  expect(normalizeModel("a/a/m#fast")).toBe("a/m#fast")
  expect(parseRoles("review=vzenith/vzenith/deepseek-flash")).toEqual({ review: "vzenith/deepseek-flash" })
})
