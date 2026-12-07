import { expect, test } from "bun:test"
import { parseRoles } from "../src/ask"

test("parseRoles reads pairs and rejects malformed entries", () => {
  expect(parseRoles("review=p/reasoner, plan=p/planner\n")).toEqual({ review: "p/reasoner", plan: "p/planner" })
  expect(parseRoles("")).toEqual({})
  expect(() => parseRoles("review")).toThrow()
  expect(() => parseRoles("review=nope")).toThrow()
})
